"""Tests del router de PRESUPUESTOS y PERFIL DEL NEGOCIO.

Deps FAKE (mismo criterio que test_connect_endpoints.py): sin DB, sin Temporal, sin Composio. Los
stores falsos guardan en memoria POR TENANT — eso es lo que permite escribir el caso adversarial de
verdad y no una imitación: si el router dejara pasar un id ajeno, el fake se lo devolvería.
"""
from __future__ import annotations

import asyncio
import datetime
import os
import uuid
from types import SimpleNamespace

import httpx
import psycopg2
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from temporalio import activity
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

from afip_factura_workflow import FacturaWorkflow
from gasto_store import hoy_del_negocio
from importes import decimal_exacto
from paginado import formatear_cursor
from presupuesto_store import (APROBADO, DESESTIMADO, PENDIENTE, TRANSICIONES, PresupuestoFacturado,
                               PresupuestoStore, TransicionInvalida)
from presupuestos_web import create_presupuestos_app
from test_afip_libro_por_ambiente import m  # noqa: F401 - fixture
from test_afip_stores_integracion import tenant_a  # noqa: F401 - fixture
from test_confirmar_devuelve_si_valio import COLA, _actividades
from test_factura_en_duda import HOY
from test_factura_repetida import Borrador, mundo_temporal
from tool_catalog import _run_registrar_presupuesto
from trauma_store import TraumaStore
from web import _wf_id_factura, make_abrir_borrador_de_presupuesto, make_signal_factura

necesita_pg = pytest.mark.skipif(not os.environ.get("DATABASE_URL"),
                                 reason="requiere Postgres real (DATABASE_URL)")


# --- fakes ---------------------------------------------------------------------

def _require_tenant_fixed(cliente_id: str):
    def _dep() -> str:
        return cliente_id
    return _dep


def _require_tenant_401():
    def _dep() -> str:
        raise HTTPException(status_code=401, detail="sin token")
    return _dep


class _FakePerfilStore:
    def __init__(self, datos: dict, cid: str) -> None:
        self._datos, self._cid = datos, cid

    def get(self):
        return self._datos.get(self._cid)

    def upsert(self, cambios: dict) -> dict:
        actual = self._datos.setdefault(self._cid, {
            "que_vende": "", "a_quien": "ambos", "nombre_comercial": "", "horario_atencion": "",
            "formalidad": "cercano", "largo_respuesta": "breve", "nombre_copiloto": ""})
        actual.update(cambios)
        return actual


class _FakePresupuestoStore:
    """`datos` = {cliente_id: {id: presupuesto}}. El aislamiento es real: cada tenant sólo ve su dict."""

    def __init__(self, datos: dict, cid: str) -> None:
        self._datos, self._cid = datos, cid
        self.marcadas: list[tuple] = []

    def _mios(self) -> dict:
        return self._datos.setdefault(self._cid, {})

    def crear(self, *, concepto, receptor, items, moneda="ARS", reemplaza_a=None,
              idem_key=None) -> dict:
        return self.crear_idem(concepto=concepto, receptor=receptor, items=items, moneda=moneda,
                               reemplaza_a=reemplaza_a, idem_key=idem_key)[0]

    def crear_idem(self, *, concepto, receptor, items, moneda="ARS", reemplaza_a=None,
                   idem_key=None):
        mios = self._mios()
        if idem_key:
            previo = next((p for p in mios.values() if p.get("_idem_key") == idem_key), None)
            if previo:
                return previo, True
        pid = max(mios) + 1 if mios else 1
        total = sum(float(i["cantidad"]) * float(i["precio_unitario"]) for i in items)
        p = {"id": pid, "numero": len(mios) + 1, "fecha": "2026-07-21T00:00:00Z",
             "concepto": concepto, "receptor": receptor, "total": f"{total:.2f}", "moneda": moneda,
             "doc_id": None, "doc_link": None, "reemplaza_a": reemplaza_a,
             "reemplazado_por": None, "factura_id": None, "facturado": False,
             "cantidad_items": len(items),
             "estado": PENDIENTE, "estado_actualizado_en": None, "sin_respuesta": False,
             "items": [{"orden": n, "descripcion": i["descripcion"],
                        "cantidad": decimal_exacto(i["cantidad"]),
                        "precio_unitario": decimal_exacto(i["precio_unitario"]),
                        "codigo": i.get("codigo", "")} for n, i in enumerate(items)]}
        if idem_key:
            p["_idem_key"] = idem_key
        mios[pid] = p
        return p, False

    def detalle(self, presupuesto_id: int):
        return self._mios().get(presupuesto_id)

    def _vivos(self, incluir_reemplazados):
        vivos = list(self._mios().values())
        if not incluir_reemplazados:
            vivos = [p for p in vivos if p.get("reemplazado_por") is None]
        return vivos

    def listar(self, *, limit=50, incluir_reemplazados=False, estado=None):
        vivos = self._vivos(incluir_reemplazados)
        if estado is not None:
            vivos = [p for p in vivos if p.get("estado") == estado]
        return vivos if limit is None else vivos[:limit]

    def contar(self, *, incluir_reemplazados=False):
        return len(self._vivos(incluir_reemplazados))

    def pagina(self, *, limit=50, incluir_reemplazados=False, desde=None):
        return {"presupuestos": self.listar(limit=limit, incluir_reemplazados=incluir_reemplazados),
                "total": self.contar(incluir_reemplazados=incluir_reemplazados), "cursor": None}

    def adjuntar_doc(self, presupuesto_id, *, doc_id, doc_link) -> None:
        p = self._mios().get(presupuesto_id)
        if p:
            p.update({"doc_id": doc_id, "doc_link": doc_link})

    def proxima_factura_id(self, presupuesto_id) -> str:
        return f"presu-{presupuesto_id}"

    def marcar_factura(self, presupuesto_id, factura_id) -> bool:
        self.marcadas.append((presupuesto_id, factura_id))
        p = self._mios().get(presupuesto_id)
        if p:
            p["factura_id"] = factura_id
        return p is not None

    def cambiar_estado(self, presupuesto_id: int, nuevo: str):
        """El fake respeta las MISMAS transiciones que el store real.

        Si acá aceptara cualquier salto, el endpoint podría revivir un presupuesto desestimado al
        facturarlo y los tests seguirían verdes: un fake más permisivo que el original no prueba el
        camino, lo tapa.
        """
        p = self._mios().get(presupuesto_id)
        if p is None:
            return None
        actual = p.get("estado") or PENDIENTE
        if nuevo == actual:
            return p
        if nuevo not in TRANSICIONES.get(actual, ()):
            raise TransicionInvalida(actual, nuevo)
        p["estado"] = nuevo
        p["estado_actualizado_en"] = "2026-07-22T00:00:00Z"
        return p


class _FakeCredStore:
    def __init__(self, cuit: str | None) -> None:
        self._cuit = cuit

    def primer_cuit(self):
        return self._cuit


class _EspiaFactura:
    """Simula a Temporal lo justo para que los tests digan la verdad.

    Registra las señales —es lo que permite afirmar QUÉ se transfirió del presupuesto a la factura,
    no sólo que el endpoint devolvió 200— y **modela el rechazo del segundo arranque**: un doble
    (cliente, factura_id) devuelve `False` en vez de abrir otro borrador, igual que
    `WorkflowAlreadyStartedError` del servidor real. Un espía que aceptara siempre haría pasar el
    test de idempotencia sin que la idempotencia exista.
    """

    def __init__(self) -> None:
        self.aperturas: list[tuple] = []      # todos los intentos, hayan abierto o no
        self.contenidos: list[dict] = []      # con qué se cargó cada borrador abierto
        self.senales: list[tuple] = []
        self._corriendo: set[tuple] = set()
        self._estados: dict[tuple, dict] = {}

    def abrir(self, cliente_id, cuit, factura_id, contenido) -> bool:
        self.aperturas.append((cliente_id, cuit, factura_id))
        clave = (cliente_id, factura_id)
        if clave in self._corriendo:
            return False
        self._corriendo.add(clave)
        self.contenidos.append(contenido)
        return True

    def consultar(self, cliente_id, factura_id):
        return self._estados.get((cliente_id, factura_id))

    def signal(self, cliente_id, factura_id, nombre, payload) -> None:
        self.senales.append((cliente_id, factura_id, nombre, payload))

    # -- helpers para armar el escenario --
    def cerrar(self, cliente_id, factura_id, resultado=None) -> None:
        """El workflow terminó (cancelado, rechazado o emitido). Como en Temporal, el id vuelve a
        quedar libre: es lo que permite reintentar un presupuesto cuyo borrador se canceló."""
        self._corriendo.discard((cliente_id, factura_id))
        self._estados[(cliente_id, factura_id)] = {"resultado": resultado, "terminado": True}


def _app(*, cliente_id="cid-A", perfiles=None, presupuestos=None, cuit="20111111112",
         espia=None, generar_doc=None, require_tenant=None, traumas=None):
    perfiles = perfiles if perfiles is not None else {}
    presupuestos = presupuestos if presupuestos is not None else {}
    espia = espia or _EspiaFactura()
    app = create_presupuestos_app(
        require_tenant=require_tenant or _require_tenant_fixed(cliente_id),
        perfil_negocio_store_factory=lambda cid: _FakePerfilStore(perfiles, cid),
        presupuesto_store_factory=lambda cid: _FakePresupuestoStore(presupuestos, cid),
        afip_cred_store_factory=lambda cid: _FakeCredStore(cuit),
        abrir_borrador=espia.abrir, consultar_factura=espia.consultar,
        signal_factura=espia.signal, generar_doc=generar_doc, traumas=traumas)
    return TestClient(app), espia, presupuestos, perfiles


_ITEMS = [{"descripcion": "Mano de obra", "cantidad": "1", "precio_unitario": "30000"},
          {"descripcion": "Materiales", "cantidad": "1", "precio_unitario": "15000"}]
_BODY = {"concepto": "Instalación", "receptor": {"nombre": "Juan Pérez"}, "items": _ITEMS}


# --- perfil del negocio -------------------------------------------------------

def test_perfil_sin_configurar_devuelve_200_con_null_no_404():
    """El estado del PRIMER DÍA. Un 404 acá haría que el cliente trate "todavía no lo llenó" como un
    error, y encima colisiona con el 404 semántico del resto del router."""
    cli, *_ = _app()
    r = cli.get("/perfil-negocio")
    assert r.status_code == 200
    assert r.json() == {"perfil": None}


@pytest.mark.parametrize("formalidad,largo", [(f, l) for f in ("formal", "cercano") for l in ("breve", "detallado")])
def test_K15_ejemplo_de_tono_devuelve_el_texto_de_la_combinacion(formalidad, largo):
    from perfil_negocio_prompt import ejemplo_de_tono
    cli, *_ = _app()
    r = cli.get("/perfil-negocio/ejemplo", params={"formalidad": formalidad, "largo_respuesta": largo})
    assert r.status_code == 200
    assert r.json() == {"ejemplo": ejemplo_de_tono(formalidad, largo)}


@pytest.mark.parametrize("params", [{}, {"formalidad": "formal"}, {"formalidad": "x", "largo_respuesta": "breve"},
                                    {"formalidad": "formal", "largo_respuesta": "eterno"}])
def test_K15_ejemplo_de_tono_valor_invalido_o_faltante_es_400(params):
    cli, *_ = _app()
    assert cli.get("/perfil-negocio/ejemplo", params=params).status_code == 400


def test_K15_ejemplo_de_tono_sin_token_es_401():
    cli, *_ = _app(require_tenant=_require_tenant_401())
    assert cli.get("/perfil-negocio/ejemplo",
                   params={"formalidad": "formal", "largo_respuesta": "breve"}).status_code == 401


def test_perfil_sin_token_es_401():
    cli, *_ = _app(require_tenant=_require_tenant_401())
    assert cli.get("/perfil-negocio").status_code == 401
    assert cli.post("/perfil-negocio", json={"formalidad": "formal"}).status_code == 401


def test_perfil_body_vacio_es_400_y_NO_escribe():
    """Es el CONTROL de despliegue que usa el frontend (`POST {}` → 400 = vivo, 405 = no desplegado).
    Tiene que rechazar ANTES de tocar la base: si escribiera, chequear si el endpoint existe crearía
    un perfil vacío en cada chequeo."""
    cli, _, _, perfiles = _app()
    r = cli.post("/perfil-negocio", json={})
    assert r.status_code == 400
    assert perfiles == {}, "el control de despliegue no puede escribir nada"


@pytest.mark.parametrize("campo,valor", [
    ("a_quien", "cualquier_cosa"), ("formalidad", "gritado"), ("largo_respuesta", "medio")])
def test_perfil_enum_invalido_es_400_con_el_motivo(campo, valor):
    cli, *_ = _app()
    r = cli.post("/perfil-negocio", json={campo: valor})
    assert r.status_code == 400
    assert campo in r.json()["detail"]          # accionable, no "value is not a valid enum member"


def test_perfil_actualizacion_es_PARCIAL_no_pisa_lo_otro():
    """Las dos secciones de Ajustes (negocio y personalidad) se guardan por separado. Con reemplazo
    total, guardar una borraría la otra."""
    cli, _, _, perfiles = _app()
    cli.post("/perfil-negocio", json={"nombre_comercial": "Electricidad Pérez",
                                      "que_vende": "Instalaciones"})
    r = cli.post("/perfil-negocio", json={"formalidad": "formal"})
    perfil = r.json()["perfil"]
    assert perfil["formalidad"] == "formal"
    assert perfil["nombre_comercial"] == "Electricidad Pérez"     # NO se borró
    assert perfil["que_vende"] == "Instalaciones"


def test_perfil_cadena_vacia_SI_vacia_el_campo():
    """Ausente = no tocar; `""` = vaciar. Son cosas distintas y el cliente necesita las dos."""
    cli, *_ = _app()
    cli.post("/perfil-negocio", json={"nombre_comercial": "Algo"})
    r = cli.post("/perfil-negocio", json={"nombre_comercial": ""})
    assert r.json()["perfil"]["nombre_comercial"] == ""


def test_perfil_texto_demasiado_largo_es_400():
    cli, *_ = _app()
    assert cli.post("/perfil-negocio", json={"que_vende": "x" * 501}).status_code == 400


@pytest.mark.parametrize("campo,valor,msg", [
    ("telefono", "590-63", "al menos 8 dígitos"),
    ("telefono", "abc", "al menos 8 dígitos"),
    ("email", "contacto.elgalpon.com.ar", "falta el @ o el dominio"),
    ("email", "contacto@sinpunto", "falta el @ o el dominio"),
    ("email", "con tacto@x.com", "falta el @ o el dominio"),
])
def test_K05_contacto_invalido_es_400_accionable_y_NO_escribe(campo, valor, msg):
    cli, _, _, perfiles = _app()
    r = cli.post("/perfil-negocio", json={campo: valor})
    assert r.status_code == 400 and msg in r.json()["detail"]
    assert perfiles == {}


def test_K05_contacto_valido_se_guarda_recortado_y_un_POST_viejo_no_lo_toca():
    cli, *_ = _app()
    r = cli.post("/perfil-negocio", json={"telefono": " 341 590 6309 ", "email": "contacto@elgalpon.com.ar"})
    assert r.json()["perfil"]["telefono"] == "341 590 6309"
    # Cliente viejo: no manda los campos nuevos -> siguen intactos.
    r = cli.post("/perfil-negocio", json={"formalidad": "formal"})
    assert r.json()["perfil"]["telefono"] == "341 590 6309"
    assert r.json()["perfil"]["email"] == "contacto@elgalpon.com.ar"
    # `""` explícito vacía (y no se valida el formato de un vacío).
    assert cli.post("/perfil-negocio", json={"telefono": ""}).json()["perfil"]["telefono"] == ""


# --- presupuestos: creación ---------------------------------------------------

def test_crear_presupuesto_calcula_el_total_e_ignora_el_que_mande_el_cliente():
    """Una sola fuente para la aritmética: si el cliente pudiera fijar el total, dos capas empezarían
    a discrepar por redondeo y la factura saldría por un monto distinto al presupuesto."""
    cli, *_ = _app()
    r = cli.post("/presupuestos", json={**_BODY, "total": "999999.00"})
    assert r.status_code == 201
    assert r.json()["presupuesto"]["total"] == "45000.00"


def test_crear_presupuesto_body_vacio_es_422_y_NO_crea():
    """El control de despliegue del frontend. 422 (pydantic: faltan campos requeridos) = vivo."""
    cli, _, presupuestos, _ = _app()
    assert cli.post("/presupuestos", json={}).status_code == 422
    assert presupuestos == {}


def test_crear_presupuesto_sin_items_es_422():
    cli, *_ = _app()
    r = cli.post("/presupuestos", json={**_BODY, "items": []})
    assert r.status_code == 422


def test_crear_presupuesto_con_monto_no_numerico_es_400_nombrando_el_campo():
    cli, *_ = _app()
    r = cli.post("/presupuestos", json={
        **_BODY, "items": [{"descripcion": "x", "cantidad": "1", "precio_unitario": "cero pesos"}]})
    assert r.status_code == 400
    assert "precio_unitario" in r.json()["detail"]


def test_crear_presupuesto_con_monto_negativo_es_400():
    cli, *_ = _app()
    r = cli.post("/presupuestos", json={
        **_BODY, "items": [{"descripcion": "x", "cantidad": "1", "precio_unitario": "-5"}]})
    assert r.status_code == 400


def test_el_presupuesto_se_crea_AUNQUE_falle_el_doc():
    """Regla dura: el Doc es una proyección. Que Google se caiga no puede dejar al usuario sin
    presupuesto — es el mismo criterio del archivado del PDF en Drive."""
    def _doc_que_explota(cid, presupuesto):
        raise RuntimeError("Google dijo que no")

    cli, *_ = _app(generar_doc=_doc_que_explota)
    r = cli.post("/presupuestos", json=_BODY)
    assert r.status_code == 201
    assert r.json()["presupuesto"]["doc_link"] is None


def test_el_doc_cuando_funciona_queda_pegado_al_presupuesto():
    cli, *_ = _app(generar_doc=lambda cid, p: {"doc_id": "doc-1", "doc_link": "https://docs/x"})
    p = cli.post("/presupuestos", json=_BODY).json()["presupuesto"]
    assert (p["doc_id"], p["doc_link"]) == ("doc-1", "https://docs/x")


def test_K07_con_doc_ofrece_mandar_por_mail_y_sin_doc_es_null():
    cli, *_ = _app(generar_doc=lambda cid, p: {"doc_id": "doc-1", "doc_link": "https://docs/x"})
    r = cli.post("/presupuestos", json=_BODY).json()
    assert r["sugerencias"] == {"mandar_por_mail": {"doc_link": "https://docs/x"}}
    assert r["presupuesto"]["doc_link"] == "https://docs/x"          # los campos existentes siguen iguales
    cli, *_ = _app()
    assert cli.post("/presupuestos", json=_BODY).json()["sugerencias"] is None


def test_K07_doc_que_falla_no_ofrece_mandar_por_mail():
    def _rota(cid, p):
        raise RuntimeError("google caído")
    cli, *_ = _app(generar_doc=_rota)
    r = cli.post("/presupuestos", json=_BODY)
    assert r.status_code == 201 and r.json()["sugerencias"] is None


@necesita_pg
def test_D2_el_fallo_del_doc_queda_depositado_en_la_dlq(conn_de_tenant):
    """D2 (auditoría lote C, C3): el fallo del Doc se atrapaba y se logueaba, pero como el endpoint
    NUNCA re-lanza (a propósito — el presupuesto ya existe), la costura global C2 nunca lo veía y
    nunca depositaba. Con `traumas` cableado, el mismo `except` que ya logueaba también deposita —
    misma DLQ real que usa la costura C2, no un doble."""
    cid = str(uuid.uuid4())
    conn_factory = conn_de_tenant(cid)

    def _doc_que_explota(cid_, presupuesto):
        raise RuntimeError("Google dijo que no")

    from deposito_traumas import fabrica_desde
    cli, *_ = _app(cliente_id=cid, generar_doc=_doc_que_explota, traumas=fabrica_desde(conn_factory))
    r = cli.post("/presupuestos", json=_BODY)
    assert r.status_code == 201, "el presupuesto se crea igual — el Doc es accesorio"

    (trauma,) = TraumaStore(conn_factory, cid).listar()
    assert trauma["error_type"] == "RuntimeError"
    assert trauma["costura"] == "presupuesto_doc_degradado"

    conn = conn_factory()
    with conn.cursor() as cur:
        cur.execute("DELETE FROM uc_factory.copiloto_traumas WHERE cliente_id = %s", (cid,))
    conn.close()


def test_CONTROL_sin_traumas_el_presupuesto_se_crea_igual_sin_depositar():
    """El depósito es una mejora del registro, nunca una condición para crear — mismo criterio que
    `deposito_traumas`. `traumas=None` es el default de `_app`, así que esto ya lo cubre
    `test_el_presupuesto_se_crea_AUNQUE_falle_el_doc`; este test lo deja explícito para D2."""
    def _doc_que_explota(cid, presupuesto):
        raise RuntimeError("Google dijo que no")

    cli, *_ = _app(generar_doc=_doc_que_explota, traumas=None)
    r = cli.post("/presupuestos", json=_BODY)
    assert r.status_code == 201


# --- presupuestos: lectura ----------------------------------------------------

def test_listado_vacio_es_200_con_lista_vacia_no_404():
    cli, *_ = _app()
    r = cli.get("/presupuestos")
    assert r.status_code == 200
    assert r.json() == {"presupuestos": [], "total": 0, "cursor": None}


def test_el_total_del_listado_es_el_del_TENANT_no_el_de_la_pagina():
    """El defecto que cerró SM-D2/3: la página se corta en `limit` y el cliente no lo sabía. Con 51
    filas y el default de 50 la lista trae 50 y `total` dice 51 — y con el código previo (que no
    devolvía `total`) `r["total"]` es KeyError, o sea que este test FALLA sin el fix."""
    cli, *_ = _app()
    for _ in range(51):
        assert cli.post("/presupuestos", json=_BODY).status_code == 201
    r = cli.get("/presupuestos").json()
    assert len(r["presupuestos"]) == 50 and r["total"] == 51
    # El total ignora el limit pedido: pedir 3 no lo baja.
    r3 = cli.get("/presupuestos?limit=3").json()
    assert len(r3["presupuestos"]) == 3 and r3["total"] == 51
    # Y `llegó al tope` es decidible sin heurística: faltan filas cuando len < total.
    assert len(r["presupuestos"]) < r["total"]


def test_detalle_inexistente_es_404():
    cli, *_ = _app()
    r = cli.get("/presupuestos/999999")
    assert r.status_code == 404


def test_detalle_con_id_no_entero_es_422():
    """Declarado en el contrato: basura en el path es 422 de pydantic, no 404 — el cliente tiene que
    poder distinguir "no existe" de "mandé cualquier cosa"."""
    cli, *_ = _app()
    assert cli.get("/presupuestos/abc").status_code == 422


# --- 🔴 adversarial: aislamiento cross-tenant ---------------------------------

def test_ADVERSARIAL_un_tenant_no_lee_el_presupuesto_de_otro():
    """Regla dura del repo: un control de aislamiento sin caso hostil ejercitado queda [UNVERIFIED].

    B crea el suyo; A pide ESE id. Tiene que ser 404 — y 404, no 403: confirmar que el recurso existe
    ya filtra información."""
    presupuestos: dict = {}
    cli_b, *_ = _app(cliente_id="cid-B", presupuestos=presupuestos)
    id_de_b = cli_b.post("/presupuestos", json=_BODY).json()["presupuesto"]["id"]

    cli_a, *_ = _app(cliente_id="cid-A", presupuestos=presupuestos)
    assert cli_a.get(f"/presupuestos/{id_de_b}").status_code == 404
    assert cli_a.get("/presupuestos").json()["presupuestos"] == []


def test_ADVERSARIAL_un_tenant_no_factura_el_presupuesto_de_otro():
    """El caso caro: facturar lo ajeno emitiría un comprobante fiscal con datos de otra persona."""
    presupuestos: dict = {}
    espia = _EspiaFactura()
    cli_b, *_ = _app(cliente_id="cid-B", presupuestos=presupuestos, espia=espia)
    id_de_b = cli_b.post("/presupuestos", json=_BODY).json()["presupuesto"]["id"]

    cli_a, *_ = _app(cliente_id="cid-A", presupuestos=presupuestos, espia=espia)
    r = cli_a.post(f"/presupuestos/{id_de_b}/facturar")
    assert r.status_code == 404
    assert espia.aperturas == [], "no se armó NINGÚN borrador con datos ajenos"


def test_ADVERSARIAL_un_tenant_no_cambia_el_estado_del_presupuesto_de_otro():
    """D5: `PATCH /presupuestos/{id}/estado` sólo tenía adversarial a nivel STORE
    (`test_presupuesto_store.py`, contra Postgres real con RLS FORCE) -- nada lo probaba a nivel HTTP,
    a diferencia de `/facturar` (arriba). Marcar `aprobado`/`desestimado` es la decisión que dispara
    facturar o archivar: que A pudiera resolverle el presupuesto a B sería tan grave como facturarlo."""
    presupuestos: dict = {}
    cli_b, *_ = _app(cliente_id="cid-B", presupuestos=presupuestos)
    id_de_b = cli_b.post("/presupuestos", json=_BODY).json()["presupuesto"]["id"]

    cli_a, *_ = _app(cliente_id="cid-A", presupuestos=presupuestos)
    r = cli_a.patch(f"/presupuestos/{id_de_b}/estado", json={"estado": APROBADO})
    assert r.status_code == 404, "no es 403: confirmar que el recurso existe ya filtra información"

    detalle_b = cli_b.get(f"/presupuestos/{id_de_b}").json()["presupuesto"]
    assert detalle_b["estado"] == PENDIENTE, "el estado de B no se movió por el intento de A"


def test_CONTROL_el_test_adversarial_puede_fallar():
    """Control del par de arriba: si el store NO aislara por tenant, ¿lo cazaríamos?

    Se simula el store permeable (los dos tenants comparten el mismo bucket) y se verifica que A SÍ
    ve lo de B. Sin esto, los adversariales podrían estar pasando porque el fake no ejercita nada —
    que es el modo en que un control se vuelve decorativo."""
    compartido: dict = {}
    permeable = _FakePresupuestoStore(compartido, "MISMO-BUCKET")
    permeable.crear(concepto="de B", receptor={"nombre": "B"},
                    items=[{"descripcion": "x", "cantidad": "1", "precio_unitario": "1"}])
    otro = _FakePresupuestoStore(compartido, "MISMO-BUCKET")
    assert otro.detalle(1) is not None, "el fake tiene que poder mostrar la fuga si existiera"


# --- facturar -----------------------------------------------------------------

def test_facturar_arma_el_borrador_y_NO_emite():
    """Emitir es un acto fiscal: el botón deposita al usuario en el gate de confirmación que ya
    existe. Acá se verifica QUÉ se transfirió, no sólo que respondió 200."""
    cli, espia, *_ = _app()
    pid = cli.post("/presupuestos", json=_BODY).json()["presupuesto"]["id"]
    r = cli.post(f"/presupuestos/{pid}/facturar")
    assert r.status_code == 200
    factura_id = r.json()["factura_id"]

    assert espia.aperturas == [("cid-A", "20111111112", factura_id)]
    assert r.json()["borrador_nuevo"] is True
    assert espia.senales == [], "el botón NUNCA emite, y el contenido viaja en el arranque"

    [contenido] = espia.contenidos
    assert contenido["cliente"]["nombre"] == "Juan Pérez"
    items = contenido["items"]
    assert [i["descripcion"] for i in items] == ["Mano de obra", "Materiales"]
    # Las claves son EXACTAMENTE las que consume FacturaWorkflow.agregar_item: si alguien renombra
    # una acá, la factura saldría con ítems vacíos y CON CAE.
    assert set(items[0]) == {"descripcion", "cantidad", "precio_unitario", "codigo"}


def test_E1123_el_contenido_lleva_el_domicilio_y_el_codigo():
    cli, espia, *_ = _app()
    body = {"concepto": "Obra",
            "receptor": {"nombre": "Juana", "doc_tipo": 96, "doc_nro": "30111222", "condicion_iva": 5,
                         "domicilio": "Calle Falsa 123"},
            "items": [{"descripcion": "Materiales", "cantidad": "2", "precio_unitario": "150",
                       "codigo": "MAT-1"}]}
    pid = cli.post("/presupuestos", json=body).json()["presupuesto"]["id"]
    assert cli.post(f"/presupuestos/{pid}/facturar").status_code == 200

    [contenido] = espia.contenidos
    assert contenido["cliente"] == {"nombre": "Juana", "tipo_doc": 96, "nro_doc": "30111222",
                                    "condicion_iva": 5, "domicilio": "Calle Falsa 123"}
    [item] = contenido["items"]
    assert (item["descripcion"], item["codigo"]) == ("Materiales", "MAT-1")
    assert (float(item["cantidad"]), float(item["precio_unitario"])) == (2.0, 150.0)


def test_facturar_presupuesto_inexistente_es_404():
    cli, espia, *_ = _app()
    assert cli.post("/presupuestos/999999/facturar").status_code == 404
    assert espia.aperturas == []


def test_facturar_sin_perfil_fiscal_es_409():
    cli, espia, *_ = _app(cuit=None)
    pid = cli.post("/presupuestos", json=_BODY).json()["presupuesto"]["id"]
    r = cli.post(f"/presupuestos/{pid}/facturar")
    assert r.status_code == 409
    assert espia.aperturas == []


def test_facturar_dos_veces_un_presupuesto_YA_FACTURADO_es_409():
    """Bloquea por `facturado` (el comprobante con CAE), NO por `factura_id`: un borrador que el
    usuario canceló deja `factura_id` puesto, y bloquear por eso dejaría el presupuesto imposible de
    facturar para siempre."""
    presupuestos: dict = {}
    cli, espia, _, _ = _app(presupuestos=presupuestos)
    pid = cli.post("/presupuestos", json=_BODY).json()["presupuesto"]["id"]
    presupuestos["cid-A"][pid]["facturado"] = True
    r = cli.post(f"/presupuestos/{pid}/facturar")
    assert r.status_code == 409
    assert espia.aperturas == []


def test_facturar_un_borrador_CANCELADO_se_puede_reintentar():
    """El complemento del anterior: `factura_id` puesto pero `facturado` False (el usuario canceló)
    DEBE dejar facturar de nuevo. En Temporal el id queda libre al cerrarse el workflow; el fake lo
    modela con `cerrar()`."""
    presupuestos: dict = {}
    cli, espia, _, _ = _app(presupuestos=presupuestos)
    pid = cli.post("/presupuestos", json=_BODY).json()["presupuesto"]["id"]
    cli.post(f"/presupuestos/{pid}/facturar")
    espia.cerrar("cid-A", f"presu-{pid}", resultado=None)     # cancelado: sin CAE
    r = cli.post(f"/presupuestos/{pid}/facturar")
    assert r.status_code == 200
    assert r.json()["borrador_nuevo"] is True, "tras cancelar tiene que abrirse un borrador NUEVO"
    assert len(espia.aperturas) == 2


# --- 🔴 idempotencia: el bug que medió FRONTEND el 2026-07-21 ------------------
# Dos toques de "Facturar" devolvían 200 con OTRO `factura_id` cada vez. Cada llamada dejaba un
# borrador vivo del mismo trabajo y ninguno protestaba; confirmando dos, el emprendedor emitía dos
# facturas con CAE — irreversibles salvo nota de crédito.

def test_facturar_DOS_VECES_devuelve_el_MISMO_borrador():
    cli, espia, *_ = _app()
    pid = cli.post("/presupuestos", json=_BODY).json()["presupuesto"]["id"]
    r1 = cli.post(f"/presupuestos/{pid}/facturar")
    r2 = cli.post(f"/presupuestos/{pid}/facturar")
    assert r1.status_code == r2.status_code == 200
    assert r1.json()["factura_id"] == r2.json()["factura_id"], "dos borradores del mismo trabajo"
    assert r1.json()["borrador_nuevo"] is True and r2.json()["borrador_nuevo"] is False


def test_el_SEGUNDO_toque_no_duplica_los_items_del_borrador():
    """🔴 El modo de fallo que introduciría "reusar el borrador" hecho a medias.

    Si el endpoint reusara el workflow existente pero igual le mandara los signals de carga, el
    borrador terminaría con los ítems por duplicado — y una factura con el doble de todo se ve
    perfectamente normal, así que nadie la frena antes del CAE."""
    cli, espia, *_ = _app()
    pid = cli.post("/presupuestos", json=_BODY).json()["presupuesto"]["id"]
    cli.post(f"/presupuestos/{pid}/facturar")
    cli.post(f"/presupuestos/{pid}/facturar")
    assert len(espia.contenidos) == 1 and espia.senales == [], "el segundo toque volvió a cargar el borrador"


def test_dos_presupuestos_DISTINTOS_tienen_borradores_distintos():
    """El control del test anterior: si `factura_id` fuera constante, "no duplica" pasaría igual y
    además todo presupuesto compartiría un único borrador. Este test lo cazaría."""
    cli, espia, *_ = _app()
    p1 = cli.post("/presupuestos", json=_BODY).json()["presupuesto"]["id"]
    p2 = cli.post("/presupuestos", json=_BODY).json()["presupuesto"]["id"]
    f1 = cli.post(f"/presupuestos/{p1}/facturar").json()["factura_id"]
    f2 = cli.post(f"/presupuestos/{p2}/facturar").json()["factura_id"]
    assert f1 != f2


def test_si_el_borrador_anterior_YA_EMITIO_es_409_aunque_facturado_sea_false():
    """El hueco que `facturado` no ve: el workflow emitió con CAE pero su comprobante no llegó a
    `afip_comprobantes` (falló el guardado). Sin esta red se abriría un borrador nuevo sobre una
    factura que AFIP **ya tiene** — la fuente más cercana al hecho es el propio workflow."""
    cli, espia, *_ = _app()
    pid = cli.post("/presupuestos", json=_BODY).json()["presupuesto"]["id"]
    cli.post(f"/presupuestos/{pid}/facturar")
    espia.cerrar("cid-A", f"presu-{pid}", resultado={"cae": "75123456789012"})
    r = cli.post(f"/presupuestos/{pid}/facturar")
    assert r.status_code == 409
    assert len(espia.aperturas) == 1, "no se abrió un borrador sobre una factura ya emitida"


def test_el_borrador_de_un_tenant_no_colisiona_con_el_del_otro():
    """`presu-N` es adivinable, y es a propósito: el workflow real lleva el `cliente_id` del token
    adelante. Dos tenants con el mismo número de presupuesto NO se pisan el borrador."""
    espia = _EspiaFactura()
    presupuestos: dict = {}
    cli_a, *_ = _app(cliente_id="cid-A", espia=espia, presupuestos=presupuestos)
    cli_b, *_ = _app(cliente_id="cid-B", espia=espia, presupuestos=presupuestos)
    pa = cli_a.post("/presupuestos", json=_BODY).json()["presupuesto"]["id"]
    pb = cli_b.post("/presupuestos", json=_BODY).json()["presupuesto"]["id"]
    assert cli_a.post(f"/presupuestos/{pa}/facturar").json()["borrador_nuevo"] is True
    # mismo factura_id lógico, distinto tenant: tiene que abrir el SUYO, no reusar el de A
    assert cli_b.post(f"/presupuestos/{pb}/facturar").json()["borrador_nuevo"] is True


def test_facturar_sin_token_es_401():
    cli, *_ = _app(require_tenant=_require_tenant_401())
    assert cli.post("/presupuestos/1/facturar").status_code == 401


def test_K01_misma_idem_key_devuelve_el_mismo_presupuesto_y_repetido_true():
    cli, *_ = _app()
    clave = "c3f1e2a0-0000-4000-8000-000000000001"
    r1 = cli.post("/presupuestos", json={**_BODY, "idem_key": clave})
    r2 = cli.post("/presupuestos", json={**_BODY, "idem_key": clave})
    assert (r1.status_code, r2.status_code) == (201, 201)
    assert r1.json()["repetido"] is False and r2.json()["repetido"] is True
    assert r1.json()["presupuesto"]["id"] == r2.json()["presupuesto"]["id"]
    assert len(cli.get("/presupuestos").json()["presupuestos"]) == 1


def test_K01_compatibilidad_sin_idem_key_sigue_creando_una_fila_por_alta():
    cli, *_ = _app()
    assert cli.post("/presupuestos", json=_BODY).json()["repetido"] is False
    assert cli.post("/presupuestos", json=_BODY).json()["repetido"] is False
    assert len(cli.get("/presupuestos").json()["presupuestos"]) == 2


# --- E1.20a: paginado -----------------------------------------------------------

def test_un_cursor_roto_es_400_no_una_lista_desde_el_principio():
    cli, *_ = _app()
    r = cli.get("/presupuestos?cursor=basura")
    assert r.status_code == 400
    assert r.json() == {"detail": "cursor inválido: pedí la lista de nuevo desde el principio"}


def test_el_limite_sigue_recortado_a_200():
    cli, *_ = _app()
    for _ in range(201):
        assert cli.post("/presupuestos", json=_BODY).status_code == 201
    r = cli.get("/presupuestos?limit=999")
    assert r.status_code == 200
    assert len(r.json()["presupuestos"]) == 200 and r.json()["total"] == 201


def test_el_cursor_de_presupuestos_llega_al_store(monkeypatch):
    recibido = []

    def pagina(self, *, limit=50, incluir_reemplazados=False, desde=None):
        recibido.append(desde)
        return {"presupuestos": [], "total": 0, "cursor": None}

    monkeypatch.setattr(_FakePresupuestoStore, "pagina", pagina)
    cli, _, _, _ = _app()
    par = (datetime.datetime(2026, 7, 21, 10, 30, 15, 123456, tzinfo=datetime.timezone.utc), 42)
    r = cli.get("/presupuestos", params={"cursor": formatear_cursor(*par)})
    assert r.status_code == 200, r.text
    assert recibido == [par]


# --- E1.109: se factura la cantidad que dice el presupuesto -------------------------------------
# Con el `PresupuestoStore` real: el de mentira no pasa por la columna ni por `detalle`.

@pytest.fixture
def tenant_real(conn_de_tenant):
    cid = str(uuid.uuid4())
    yield cid
    conn = conn_de_tenant(cid)()
    with conn.cursor() as cur:
        for tabla in ("copiloto_presupuesto_items", "copiloto_presupuestos", "copiloto_eventos"):
            cur.execute(f"DELETE FROM uc_factory.{tabla} WHERE cliente_id = %s", (cid,))
    conn.close()


def _app_real(conn_de_tenant, cid, **temporal):
    return create_presupuestos_app(
        require_tenant=_require_tenant_fixed(cid),
        perfil_negocio_store_factory=lambda c: _FakePerfilStore({}, c),
        presupuesto_store_factory=lambda c: PresupuestoStore(conn_de_tenant(c), c),
        afip_cred_store_factory=lambda c: _FakeCredStore("20111111112"), **temporal)


_CONSUMIDOR = {"nombre": "Consumidor", "doc_tipo": 99, "doc_nro": "0", "condicion_iva": 5}


def _por_peso(cantidad="0.125", precio="1000"):
    return {"concepto": "Venta por peso", "receptor": _CONSUMIDOR,
            "items": [{"descripcion": "Azafrán", "cantidad": cantidad, "precio_unitario": precio}]}


@necesita_pg
def test_E1109_la_factura_lleva_la_cantidad_presupuestada(conn_de_tenant, tenant_real):
    impreso: list = []

    @activity.defn(name="generar_pdf_comprobante")
    async def generar_pdf(cliente_id: str, cuit: str, template: str, params: dict, nro: int,
                          tipo_cbte: int, punto_venta: int) -> dict:
        impreso.append(params)
        return {"ok": False}

    actividades = [a for a in _actividades([]) if a.__name__ != "generar_pdf_comprobante"] + [generar_pdf]

    async def correr():
        async with await WorkflowEnvironment.start_time_skipping() as env:
            async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                              activities=actividades):
                app = _app_real(
                    conn_de_tenant, tenant_real,
                    abrir_borrador=make_abrir_borrador_de_presupuesto(env.client, task_queue=COLA),
                    signal_factura=make_signal_factura(env.client))
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                             base_url="http://t") as cli:
                    creado = (await cli.post("/presupuestos", json=_por_peso())).json()["presupuesto"]
                    r = await cli.post(f"/presupuestos/{creado['id']}/facturar")
                    assert r.status_code == 200, r.text
                h = env.client.get_workflow_handle(_wf_id_factura(tenant_real, r.json()["factura_id"]))
                await h.signal("cargar_datos_venta", {
                    "fecha": hoy_del_negocio(await env.get_current_time()).isoformat(),
                    "concepto": 1, "condicion_venta": "contado"})
                for _ in range(100):
                    estado = await h.query("estado")
                    if estado["contexto_cargado"] and estado["token_confirmacion"]:
                        break
                    await asyncio.sleep(0.05)
                item = estado["items"][0]
                assert (item["cantidad"], item["subtotal"], estado["total"]) == ("0.125", "125.00", "125.00")
                assert creado["total"] == "125.00"
                assert (await h.execute_update("confirmar", estado["token_confirmacion"]))["aceptado"]
                await h.result()

    asyncio.run(correr())
    [linea] = impreso[0]["items"]
    assert (linea["quantity"], linea["unit_price"], linea["subtotal"]) == (0.125, 1000.0, 125.0)


@necesita_pg
def test_E1109_corregir_y_guardar_sin_cambios_no_cambia_cantidad_ni_precio(conn_de_tenant, tenant_real):
    cli = TestClient(_app_real(conn_de_tenant, tenant_real))
    primero = cli.post("/presupuestos", json=_por_peso("0.125", "10.125")).json()["presupuesto"]
    leido = cli.get(f"/presupuestos/{primero['id']}").json()["presupuesto"]
    # Lo que hace «Corregir»: manda de vuelta los ítems tal como los leyó.
    segundo = cli.post("/presupuestos", json={**_por_peso(), "items": leido["items"],
                                             "reemplaza_a": primero["id"]}).json()["presupuesto"]

    assert segundo["id"] != primero["id"]
    for p in (leido, segundo):
        assert (p["items"][0]["cantidad"], p["items"][0]["precio_unitario"]) == ("0.125", "10.125")
    assert segundo["total"] == primero["total"]


@necesita_pg
def test_E1109_lo_que_propone_el_chat_se_guarda_igual(conn_de_tenant, tenant_real):
    propuesta = _run_registrar_presupuesto(
        {"concepto": "Venta por peso", "cliente_nombre": "Juan",
         "items": [{"descripcion": "Azafrán", "cantidad": "0,125 kg", "precio_unitario": "1000"}]},
        SimpleNamespace(cliente_id=tenant_real, composio_user_id=tenant_real), "idem-1").artifact.data
    assert propuesta["items"][0]["cantidad"] == "0.125"

    cli = TestClient(_app_real(conn_de_tenant, tenant_real))
    guardado = cli.post("/presupuestos", json={**_por_peso(), "items": propuesta["items"]}).json()["presupuesto"]

    assert guardado["items"][0]["cantidad"] == "0.125"
    assert guardado["total"] == "125.00"


# --- E1.106: un presupuesto con factura vigente no se marca «no me lo tomaron» -------------------

_CUIT = "20111111112"
_NO_TOMADO = "El presupuesto ya tiene una factura emitida: no se puede marcar como no tomado."


@pytest.fixture
def facturable(conn_de_tenant, tenant_real):
    """`(cliente_http, cid, id)` de un presupuesto ya atado a su borrador, sobre la base real."""
    cli = TestClient(_app_real(conn_de_tenant, tenant_real))
    pid = cli.post("/presupuestos", json=_BODY).json()["presupuesto"]["id"]
    PresupuestoStore(conn_de_tenant(tenant_real), tenant_real).marcar_factura(pid, f"presu-{pid}")
    yield cli, tenant_real, pid
    conn = conn_de_tenant(tenant_real)()
    with conn.cursor() as cur:
        for tabla in ("afip_comprobantes", "afip_credentials"):
            cur.execute(f"DELETE FROM uc_factory.{tabla} WHERE cliente_id = %s", (tenant_real,))
    conn.close()


_INSERT_COMPROBANTE = (
    "INSERT INTO uc_factory.afip_comprobantes (cliente_id, cuit, tipo_cbte, punto_venta, nro, cae, total, "
    "estado, ambiente, workflow_id) VALUES (%s, %s, 11, 1, 1, 'C-1', 100, %s, %s, %s)")


def _facturar(conn_de_tenant, cid, pid, *, estado="emitida", ambiente=None, de=None):
    """Deja el comprobante del presupuesto `pid` de `cid` en el libro (de la cuenta `de`, si es otra)."""
    de = de or cid
    with conn_de_tenant(de)() as conn, conn.cursor() as cur:
        cur.execute(_INSERT_COMPROBANTE, (de, _CUIT, estado, ambiente, _wf_id_factura(cid, f"presu-{pid}")))


def _marcar(cli, pid, estado="desestimado"):
    return cli.patch(f"/presupuestos/{pid}/estado", json={"estado": estado})


def _leer(conn_de_tenant, cid, pid):
    return PresupuestoStore(conn_de_tenant(cid), cid).detalle(pid)


@necesita_pg
def test_E1106_con_factura_vigente_es_409_y_la_fila_no_cambia(conn_de_tenant, facturable):
    cli, cid, pid = facturable
    _facturar(conn_de_tenant, cid, pid)
    antes = _leer(conn_de_tenant, cid, pid)

    r = _marcar(cli, pid)

    assert r.status_code == 409
    assert r.json()["detail"] == {"codigo": "presupuesto_ya_facturado", "mensaje": _NO_TOMADO, "estado": "pendiente"}
    assert _leer(conn_de_tenant, cid, pid) == antes
    assert PresupuestoStore(conn_de_tenant(cid), cid).ids_con_factura_vigente() == {pid}


@necesita_pg
@pytest.mark.parametrize("comprobante", [{"estado": "anulada"}, {"ambiente": "dev"}])
def test_E1106_una_factura_anulada_o_de_prueba_no_bloquea(conn_de_tenant, facturable, comprobante):
    cli, cid, pid = facturable
    with conn_de_tenant(cid)() as conn, conn.cursor() as cur:
        cur.execute("INSERT INTO uc_factory.afip_credentials (cliente_id, cuit, cert_enc, key_enc, ambiente, "
                    "activo, ws_autorizados) VALUES (%s,%s,'x','y','prod',true,'[]')", (cid, _CUIT))
    _facturar(conn_de_tenant, cid, pid, **comprobante)
    assert PresupuestoStore(conn_de_tenant(cid), cid).ids_con_factura_vigente() == set()

    r = _marcar(cli, pid)

    assert r.status_code == 200, r.text
    assert r.json()["presupuesto"]["estado"] == "desestimado"


@necesita_pg
def test_E1106_ya_desestimado_y_facturado_es_200_sin_tocar_nada(conn_de_tenant, facturable):
    cli, cid, pid = facturable
    primero = _marcar(cli, pid).json()["presupuesto"]
    _facturar(conn_de_tenant, cid, pid)

    r = _marcar(cli, pid)

    assert r.status_code == 200
    assert r.json()["presupuesto"]["estado_actualizado_en"] == primero["estado_actualizado_en"]


@necesita_pg
def test_E1106_ADVERSARIAL_el_presupuesto_ajeno_es_404_y_la_factura_ajena_no_bloquea(conn_de_tenant, facturable):
    cli, cid, pid = facturable
    otro = str(uuid.uuid4())
    _facturar(conn_de_tenant, cid, pid, de=otro)
    try:
        assert _marcar(TestClient(_app_real(conn_de_tenant, otro)), pid).status_code == 404

        # En producción el rol saltea RLS. Acá se imita en una transacción que se revierte: así la conexión ve las
        # dos cuentas y sólo queda el filtro del SQL.
        duena = psycopg2.connect(os.environ["DATABASE_URL"])
        try:
            with duena.cursor() as cur:
                for tabla in ("copiloto_presupuestos", "afip_comprobantes", "copiloto_eventos"):
                    cur.execute(f"ALTER TABLE uc_factory.{tabla} NO FORCE ROW LEVEL SECURITY")
                cur.execute("SELECT count(*) FROM uc_factory.afip_comprobantes WHERE cliente_id=%s", (otro,))
                assert cur.fetchone()[0] == 1, "la conexión tiene que ver la factura ajena"
            sin_cerrar = SimpleNamespace(cursor=duena.cursor, close=lambda: None, autocommit=False)
            store = PresupuestoStore(lambda: sin_cerrar, cid)
            store.detalle = lambda _pid: {"estado": "desestimado"}
            assert store.ids_con_factura_vigente() == set()
            assert store.cambiar_estado(pid, "desestimado") == {"estado": "desestimado"}
            with duena.cursor() as cur:
                cur.execute("SELECT estado FROM uc_factory.copiloto_presupuestos WHERE id=%s", (pid,))
                assert cur.fetchone()[0] == "desestimado"
        finally:
            duena.rollback()
            duena.close()
    finally:
        with conn_de_tenant(otro)() as conn, conn.cursor() as cur:
            cur.execute("DELETE FROM uc_factory.afip_comprobantes WHERE cliente_id = %s", (otro,))


@necesita_pg
def test_E1106_ADVERSARIAL_los_ids_con_factura_no_traen_los_de_otra_cuenta(conn_de_tenant, facturable):
    """La otra cuenta tiene SU presupuesto facturado: sin el filtro del SQL, aparece."""
    _, cid, _ = facturable
    otro = str(uuid.uuid4())
    ajeno = TestClient(_app_real(conn_de_tenant, otro)).post("/presupuestos", json=_BODY).json()["presupuesto"]["id"]
    PresupuestoStore(conn_de_tenant(otro), otro).marcar_factura(ajeno, f"presu-{ajeno}")
    _facturar(conn_de_tenant, otro, ajeno)
    duena = psycopg2.connect(os.environ["DATABASE_URL"])
    try:
        with duena.cursor() as cur:  # como en producción: sin RLS, en una transacción que se revierte
            for tabla in ("copiloto_presupuestos", "afip_comprobantes"):
                cur.execute(f"ALTER TABLE uc_factory.{tabla} NO FORCE ROW LEVEL SECURITY")
        sin_cerrar = SimpleNamespace(cursor=duena.cursor, close=lambda: None, autocommit=False)
        assert PresupuestoStore(lambda: sin_cerrar, cid).ids_con_factura_vigente() == set()
    finally:
        duena.rollback()
        duena.close()
        with conn_de_tenant(otro)() as conn, conn.cursor() as cur:
            for tabla in ("afip_comprobantes", "copiloto_presupuesto_items", "copiloto_presupuestos",
                          "copiloto_eventos"):
                cur.execute(f"DELETE FROM uc_factory.{tabla} WHERE cliente_id = %s", (otro,))


@necesita_pg
def test_E1106_aprobar_uno_facturado_sigue_igual(conn_de_tenant, facturable):
    cli, cid, pid = facturable
    _facturar(conn_de_tenant, cid, pid)
    assert _marcar(cli, pid, "aprobado").status_code == 200


class _Cursor:
    """El cursor real, que antes del `UPDATE` del estado mete la factura en el libro."""

    def __init__(self, cur, antes_del_update):
        self._cur, self._antes = cur, antes_del_update

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self._cur.close()

    def __getattr__(self, nombre):
        return getattr(self._cur, nombre)

    def execute(self, sql, params=None):
        if "UPDATE" in sql and "SET estado=" in sql:
            self._antes(self._cur)
        self._cur.execute(sql, params)


def _con_antes_del_update(factory, antes_del_update):
    class _Conn:
        def __init__(self):
            self._conn = factory()

        def cursor(self):
            return _Cursor(self._conn.cursor(), antes_del_update)

        def close(self):
            self._conn.close()

    return _Conn


@necesita_pg
def test_E1106_la_factura_que_entra_entre_la_lectura_y_la_escritura_tambien_frena(conn_de_tenant, facturable):
    _, cid, pid = facturable

    def emitir(cur):
        cur.execute(_INSERT_COMPROBANTE, (cid, _CUIT, "emitida", None, _wf_id_factura(cid, f"presu-{pid}")))

    with pytest.raises(PresupuestoFacturado):
        PresupuestoStore(_con_antes_del_update(conn_de_tenant(cid), emitir), cid).cambiar_estado(pid, "desestimado")
    assert _leer(conn_de_tenant, cid, pid)["estado"] == "pendiente"


def test_E1106_el_simulado_devuelve_la_cantidad_entera_como_el_store_real():
    cli, *_ = _app()
    creado = cli.post("/presupuestos", json=_por_peso("1.125", "1000")).json()["presupuesto"]
    assert (creado["items"][0]["cantidad"], creado["total"]) == ("1.125", "1125.00")


# --- E1.106 (i) y (j): el borrador que nace de «Facturar» ----------------------------------------

_DOS_ITEMS = {"concepto": "Obra", "receptor": _CONSUMIDOR,
              "items": [{"descripcion": "Mano de obra", "cantidad": "1", "precio_unitario": "300"},
                        {"descripcion": "Materiales", "cantidad": "1", "precio_unitario": "150"}]}


def _borrador_tras(conn_de_tenant, cid, facturar, envolver_abrir=lambda a: a, tocar=None):
    """Corre `facturar(cli_http, id)` contra Temporal y devuelve `(respuestas, items del borrador)`."""
    async def correr():
        async with await WorkflowEnvironment.start_time_skipping() as env:
            async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                              activities=_actividades([])):
                app = _app_real(
                    conn_de_tenant, cid,
                    abrir_borrador=envolver_abrir(
                        make_abrir_borrador_de_presupuesto(env.client, task_queue=COLA)),
                    signal_factura=make_signal_factura(env.client))
                async with httpx.AsyncClient(
                        transport=httpx.ASGITransport(app=app, raise_app_exceptions=False),
                        base_url="http://t") as cli:
                    pid = (await cli.post("/presupuestos", json=_DOS_ITEMS)).json()["presupuesto"]["id"]
                    h = env.client.get_workflow_handle(_wf_id_factura(cid, f"presu-{pid}"))
                    respuestas = await (facturar(cli, pid, h) if tocar else facturar(cli, pid))
                estado = await h.query("estado")
                return respuestas, [i["descripcion"] for i in estado["items"]]

    return asyncio.run(correr())


@necesita_pg
def test_E1106_dos_facturar_a_la_vez_dejan_un_borrador_y_cada_item_una_vez(conn_de_tenant, tenant_real):
    async def dos_a_la_vez(cli, pid):
        return await asyncio.gather(*[cli.post(f"/presupuestos/{pid}/facturar") for _ in range(2)])

    respuestas, items = _borrador_tras(conn_de_tenant, tenant_real, dos_a_la_vez)

    assert [r.status_code for r in respuestas] == [200, 200]
    assert sorted(r.json()["borrador_nuevo"] for r in respuestas) == [False, True]
    assert len({r.json()["factura_id"] for r in respuestas}) == 1
    assert items == ["Mano de obra", "Materiales"]


def _corte(antes: bool):
    """La red se corta una vez al abrir: `antes` de que Temporal reciba el pedido, o después."""
    cortes = [1]

    def envolver(abrir):
        async def abrir_borrador(*args):
            corta = bool(cortes) and cortes.pop()
            if corta and antes:
                raise ConnectionError("corte")
            nuevo = await abrir(*args)
            if corta:
                raise ConnectionError("corte")
            return nuevo
        return abrir_borrador
    return envolver


@necesita_pg
@pytest.mark.parametrize("antes", [True, False])
def test_E1123_un_corte_al_abrir_y_reintentar_deja_el_borrador_entero(conn_de_tenant, tenant_real, antes):
    async def cortar_y_reintentar(cli, pid):
        return [await cli.post(f"/presupuestos/{pid}/facturar") for _ in range(2)]

    respuestas, items = _borrador_tras(conn_de_tenant, tenant_real, cortar_y_reintentar, _corte(antes))

    assert [r.status_code for r in respuestas] == [500, 200]
    assert respuestas[1].json()["borrador_nuevo"] is antes
    assert items == ["Mano de obra", "Materiales"]


@necesita_pg
def test_E1123_repetir_facturar_no_pisa_lo_que_la_persona_ya_cambio(conn_de_tenant, tenant_real):
    async def cambiar_y_repetir(cli, pid, h):
        primera = await cli.post(f"/presupuestos/{pid}/facturar")
        await h.signal("quitar_item", 1)
        await h.signal("cargar_cliente", {"nombre": "Otra persona", "tipo_doc": 99, "nro_doc": "0",
                                          "condicion_iva": 5, "domicilio": ""})
        segunda = await cli.post(f"/presupuestos/{pid}/facturar")
        assert (await h.query("estado"))["receptor"]["nombre"] == "Otra persona"
        return [primera, segunda]

    respuestas, items = _borrador_tras(conn_de_tenant, tenant_real, cambiar_y_repetir, tocar=True)

    assert [r.status_code for r in respuestas] == [200, 200]
    assert items == ["Mano de obra"]


@necesita_pg
def test_E1123_cancelar_y_volver_a_facturar_con_un_corte_deja_el_borrador_entero(conn_de_tenant, tenant_real):
    """El segundo borrador del mismo presupuesto: `factura_id` ya está puesto desde el primero."""
    cortar = [False]

    def envolver(abrir):
        async def abrir_borrador(*args):
            nuevo = await abrir(*args)
            if cortar[0]:
                cortar[0] = False
                raise ConnectionError("corte")
            return nuevo
        return abrir_borrador

    async def cancelar_y_repetir(cli, pid, h):
        respuestas = [await cli.post(f"/presupuestos/{pid}/facturar")]
        await h.signal("cancelar")
        await h.result()
        cortar[0] = True
        return respuestas + [await cli.post(f"/presupuestos/{pid}/facturar") for _ in range(2)]

    respuestas, items = _borrador_tras(conn_de_tenant, tenant_real, cancelar_y_repetir, envolver, tocar=True)

    assert [r.status_code for r in respuestas] == [200, 500, 200]
    assert items == ["Mano de obra", "Materiales"]


@pytest.mark.asyncio
async def test_E1123_una_correccion_que_llega_antes_que_el_worker_no_se_pierde():
    contenido = {"cliente": {"nombre": "Juan", "tipo_doc": 99, "nro_doc": "0", "condicion_iva": 5,
                             "domicilio": ""},
                 "items": [dict(i, codigo="") for i in _ITEMS]}
    async with await WorkflowEnvironment.start_time_skipping() as env:
        assert await make_abrir_borrador_de_presupuesto(env.client, task_queue=COLA)(
            "t1", "20111111112", "presu-1", contenido) is True
        h = env.client.get_workflow_handle(_wf_id_factura("t1", "presu-1"))
        await h.signal("quitar_item", 0)
        await h.signal("cargar_cliente", dict(contenido["cliente"], nombre="Otra persona"))
        await h.signal("agregar_item", {"descripcion": "Flete", "cantidad": "1", "precio_unitario": "10"})
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=_actividades([])):
            estado = await h.query("estado")
    assert [i["descripcion"] for i in estado["items"]] == ["Materiales", "Flete"]
    assert estado["receptor"]["nombre"] == "Otra persona"


@necesita_pg
@pytest.mark.parametrize("del_otro, espera", [("aprobado", "aprobado"), ("desestimado", None)])
def test_E1123_dos_aprobados_a_la_vez_no_son_un_conflicto(conn_de_tenant, facturable, del_otro, espera):
    """El otro pedido escribe entre la lectura y la escritura. Un cambio distinto sí es conflicto."""
    _, cid, pid = facturable

    def otro_pedido(cur):
        cur.execute("UPDATE uc_factory.copiloto_presupuestos SET estado=%s WHERE id=%s", (del_otro, pid))

    store = PresupuestoStore(_con_antes_del_update(conn_de_tenant(cid), otro_pedido), cid)
    if espera is None:
        with pytest.raises(TransicionInvalida):
            store.cambiar_estado(pid, "aprobado")
    else:
        assert store.cambiar_estado(pid, "aprobado")["estado"] == espera
    with conn_de_tenant(cid)() as conn, conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM uc_factory.copiloto_eventos WHERE cliente_id=%s AND "
                    "evento='estado_cambiado'", (cid,))
        assert cur.fetchone()[0] == 0, "sólo quien movió la fila anota el cambio"


# --- E1.123: el borrador nace entero, y lo que se emite es lo presupuestado ----------------------

_TRES_ITEMS = {"concepto": "Obra",
               "receptor": {"nombre": "Juana", "doc_tipo": 96, "doc_nro": "30111222", "condicion_iva": 5},
               "items": [{"descripcion": "Mano de obra", "cantidad": "1", "precio_unitario": "100"},
                         {"descripcion": "Materiales", "cantidad": "2", "precio_unitario": "150"},
                         {"descripcion": "Flete", "cantidad": "0.5", "precio_unitario": "30"}]}


@necesita_pg
@pytest.mark.asyncio
async def test_E1123_se_emite_el_total_del_presupuesto_y_otro_igual_frena(conn_de_tenant, m):
    """Tres ítems hasta ARCA simulado; el segundo presupuesto igual se frena por repetido (E1.118)."""
    try:
        async with mundo_temporal(m.cid) as abrir:
            temporal = (await abrir()).env
            app = _app_real(
                conn_de_tenant, m.cid,
                abrir_borrador=make_abrir_borrador_de_presupuesto(temporal.client, task_queue="e118"),
                signal_factura=make_signal_factura(temporal.client))
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as cli:

                async def facturar():
                    creado = (await cli.post("/presupuestos", json=_TRES_ITEMS)).json()["presupuesto"]
                    r = await cli.post(f"/presupuestos/{creado['id']}/facturar")
                    assert r.status_code == 200, r.text
                    h = temporal.client.get_workflow_handle(_wf_id_factura(m.cid, r.json()["factura_id"]))
                    await h.signal("cargar_datos_venta",
                                   {"fecha": HOY.isoformat(), "concepto": 1, "condicion_venta": "contado"})
                    return creado, await Borrador(temporal, h).emitir()

                creado, estado = await facturar()
                assert estado["estado"] == "entregada", estado
                assert [i["descripcion"] for i in estado["items"]] == ["Mano de obra", "Materiales", "Flete"]
                [enviado] = m.arca["prod"].comprobantes.values()
                assert creado["total"] == "415.00"
                assert enviado["ImpTotal"] == 415.0

                _, frenado = await facturar()
                assert frenado["motivo_codigo"] == "factura_repetida" and frenado["repetida"], frenado
                assert len(m.arca["prod"].comprobantes) == 1
    finally:
        with conn_de_tenant(m.cid)() as conn, conn.cursor() as cur:
            for tabla in ("copiloto_presupuesto_items", "copiloto_presupuestos", "afip_comprobantes",
                          "copiloto_eventos"):
                cur.execute(f"DELETE FROM uc_factory.{tabla} WHERE cliente_id = %s", (m.cid,))


@necesita_pg
def test_E1123_adversarial_otra_cuenta_recibe_404_y_no_abre_nada(conn_de_tenant, tenant_real):
    pid = TestClient(_app_real(conn_de_tenant, tenant_real)).post(
        "/presupuestos", json=_TRES_ITEMS).json()["presupuesto"]["id"]
    abiertos: list = []

    async def abrir_borrador(*args):
        abiertos.append(args)
        return True

    intrusa = TestClient(_app_real(conn_de_tenant, str(uuid.uuid4()), abrir_borrador=abrir_borrador,
                                   signal_factura=lambda *a: abiertos.append(a)))

    assert intrusa.post(f"/presupuestos/{pid}/facturar").status_code == 404
    assert abiertos == []
