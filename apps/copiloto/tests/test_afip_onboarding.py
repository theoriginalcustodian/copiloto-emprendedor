"""Tests del alta ante ARCA (F3): endpoints, activities y workflow.

El test que manda en este archivo es `test_la_clave_fiscal_no_viaja_al_workflow`: el criterio del DoD
no es "la clave está cifrada en la DB", es que **no exista en el event history de Temporal**. Ese
historial es permanente e inmutable — si el secreto entra ahí, no se puede borrar después.
"""
from __future__ import annotations

import base64
import json
import uuid
from datetime import date

import pytest
import pytest_asyncio
from fastapi import FastAPI
from fastapi.testclient import TestClient
from temporalio.testing import WorkflowEnvironment

import afip_onboarding_activities as acts
from afip_credential_store import ClaveFiscal
from afip_web import create_afip_app
from test_certificado_por_vencer import _certificado

CUIT = "20409378472"
CLAVE = "mi-clave-fiscal-secreta-42"
TENANT = "tenant-de-prueba"


# ---------------------------------------------------------------------------
# Dobles
# ---------------------------------------------------------------------------


class HandoffFake:
    def __init__(self):
        self.guardados: dict[str, str] = {}

    def stash(self, clave, *, ttl_segundos=900) -> str:
        handle = f"handle-{len(self.guardados)}"
        self.guardados[handle] = clave.revelar() if isinstance(clave, ClaveFiscal) else clave
        return handle

    def consume(self, handle):
        valor = self.guardados.pop(handle, None)
        return ClaveFiscal(valor) if valor is not None else None

    def purgar_vencidos(self) -> int:
        return 0

    def descartar(self, handle) -> None:
        self.guardados.pop(handle, None)


class PerfilStoreFake:
    def __init__(self):
        self.datos = {}
        self.activo = {}

    def save(self, cuit, **kw):
        self.datos[cuit] = {"cuit": cuit, **kw}

    def get(self, cuit):
        return self.datos.get(cuit)

    def set_punto_venta(self, cuit, punto_venta, *, esperado) -> bool:
        if (self.datos.get(cuit) or {}).get("punto_venta") != esperado:
            return False
        self.datos[cuit]["punto_venta"] = punto_venta
        return True


def _guardar_perfil(perfil):
    perfil.save(CUIT, razon_social="X", domicilio_comercial="Y", condicion_iva="monotributo",
                ingresos_brutos="1", inicio_actividades=date(2020, 1, 1), punto_venta=1)
    return perfil


class CredStoreFake:
    def __init__(self):
        self.datos = {}
        self.comprobaciones = []
        self.activo = {}   # cuit -> ambiente activo (en el real lo garantiza un índice único parcial)

    def save(self, cuit, *, cert, key, ambiente="dev", ws_autorizados=None):
        nueva = (cuit, ambiente) not in self.datos
        self.datos[(cuit, ambiente)] = {"cert": cert, "key": key, "ambiente": ambiente,
                                        "ws_autorizados": ws_autorizados or []}
        if nueva:       # igual que el real: renovar no toca el activo
            self.activo[cuit] = ambiente

    def activar(self, cuit, ambiente) -> bool:
        if (cuit, ambiente) not in self.datos:
            return False
        self.activo[cuit] = ambiente
        return True

    def get(self, cuit, ambiente=None):
        amb = ambiente if ambiente is not None else self.activo.get(cuit)
        return self.datos.get((cuit, amb)) if amb else None

    def anotar_comprobacion(self, cuit, ambiente, punto_venta, *, cert, sirve, resultado=None, preguntado=None):
        self.comprobaciones.append(((cuit, ambiente, punto_venta, cert), resultado, sirve))

    def comprobacion(self, cuit, creds, punto_venta):
        suyas = [c for c in self.comprobaciones if c[0] == (cuit, creds["ambiente"], punto_venta or 0, creds["cert"])]
        sirve = [s for _, _, s in suyas if s is not None]
        return {"confirmado": bool(sirve and sirve[-1]), "resultado": suyas[-1][1] if suyas else None}

    def ambientes_vinculados(self, cuit):
        return sorted(a for (c, a) in self.datos if c == cuit)

    def primer_cuit(self):
        return next((c for (c, _a) in self.datos), None)


class GatewayFake:
    def __init__(self, *, cert=("CERT", "KEY"), falla_cert=False, falla_auth=False, estado_ok=True):
        self._cert = cert
        self.falla_cert = falla_cert
        self.falla_auth = falla_auth
        self.estado_ok = estado_ok
        self.claves_vistas: list[str] = []

    def crear_certificado(self, *, usuario, clave, alias):
        self.claves_vistas.append(clave)
        if self.falla_cert:
            raise RuntimeError("boom")
        return {"cert": self._cert[0], "key": self._cert[1]}

    def autorizar_web_service(self, *, usuario, clave, alias, wsid="wsfe"):
        if self.falla_auth:
            raise RuntimeError("no autorizado")
        return {"status": "complete"}

    def estado_servicio(self):
        v = "OK" if self.estado_ok else "DOWN"
        return {"AppServer": v, "DbServer": v, "AuthServer": v}

    def ultimo_comprobante(self, *, punto_venta, tipo_cbte):
        if not self.estado_ok:
            raise RuntimeError("timeout: ARCA no responde")
        return 0

    def listar_puntos_de_venta(self, *, usuario, clave):
        return [{"numero": 1, "nombre": "Odobi", "activo": True,
                 "sistema": "Factura Electronica - Monotributo - Web Services"}]


@pytest.fixture
def piezas():
    handoff, perfil, cred, gateway = HandoffFake(), PerfilStoreFake(), CredStoreFake(), GatewayFake()
    acts.set_onboarding_deps(lambda cuit, ambiente="dev", cert=None, key=None: gateway,
                             lambda cid: cred, lambda cid: handoff, lambda cid: perfil)
    return handoff, perfil, cred, gateway


@pytest.fixture
def cliente(piezas):
    handoff, perfil, cred, _ = piezas
    arranques: list[tuple] = []

    app_afip = create_afip_app(
        es_admin_dep=lambda: True,   # el gate D6 vive en test_afip_homologacion_solo_admin.py
        require_tenant=lambda: TENANT,
        perfil_store_factory=lambda cid: perfil,
        cred_store_factory=lambda cid: cred,
        handoff_factory=lambda cid: handoff,
        start_onboarding=lambda cid, cuit, handle, ambiente="dev": (arranques.append((cid, cuit, handle, ambiente)), "wf-1")[1],
        consultar_onboarding=lambda cid, cuit: {"paso": "habilitado", "ok": True},
    )
    app = FastAPI()
    app.include_router(app_afip.router)
    return TestClient(app), arranques


# ---------------------------------------------------------------------------
# EL test del DoD
# ---------------------------------------------------------------------------


def test_la_clave_fiscal_no_viaja_al_workflow(cliente, piezas):
    """ADVERSARIAL: lo que se le pasa al workflow debe ser un handle opaco, nunca el secreto.

    Los argumentos de un workflow quedan grabados en claro en el event history de Temporal, de forma
    permanente. Si la clave entra ahí, no hay borrado posterior que la saque.
    """
    client, arranques = cliente
    r = client.post("/afip/conectar", json={"cuit": CUIT, "usuario": CUIT, "clave_fiscal": CLAVE})
    assert r.status_code == 200

    assert len(arranques) == 1
    cid, cuit, handle, _ambiente = arranques[0]
    assert CLAVE not in str(arranques), "FUGA: la clave fiscal viajó como argumento del workflow"
    assert handle.startswith("handle-")
    assert cuit == CUIT and cid == TENANT


def test_la_clave_fiscal_no_vuelve_en_la_respuesta(cliente):
    client, _ = cliente
    r = client.post("/afip/conectar", json={"cuit": CUIT, "usuario": CUIT, "clave_fiscal": CLAVE})
    assert CLAVE not in r.text


def test_la_clave_queda_en_el_claim_check_y_se_consume_una_vez(cliente, piezas):
    handoff, *_ = piezas
    client, arranques = cliente
    client.post("/afip/conectar", json={"cuit": CUIT, "usuario": CUIT, "clave_fiscal": CLAVE})

    _, _, handle, _ambiente = arranques[0]
    assert handoff.consume(handle).revelar() == CLAVE
    assert handoff.consume(handle) is None, "el claim-check no es one-shot"


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------


def test_conectar_rechaza_cuit_invalido(cliente):
    client, arranques = cliente
    r = client.post("/afip/conectar", json={"cuit": "12345678901", "usuario": "x", "clave_fiscal": CLAVE})
    assert r.status_code == 422
    assert arranques == [], "no se arranca el workflow con un CUIT inválido"


def test_conectar_rechaza_clave_vacia(cliente):
    client, _ = cliente
    r = client.post("/afip/conectar", json={"cuit": CUIT, "usuario": "x", "clave_fiscal": "   "})
    assert r.status_code == 422


def test_guardar_perfil_valida_con_las_mismas_reglas_que_la_emision(cliente):
    """Un perfil incompleto se rechaza en Ajustes, no recién al intentar facturar."""
    client, _ = cliente
    r = client.post("/afip/perfil", json={
        "cuit": CUIT, "razon_social": "", "domicilio_comercial": "Calle 1",
        "condicion_iva": "monotributo", "ingresos_brutos": "20-1-2",
        "inicio_actividades": "2020-01-01", "punto_venta": 1})
    assert r.status_code == 422
    assert any(d["codigo"] == "razon_social_vacio" for d in r.json()["detail"])


def test_guardar_perfil_valido(cliente):
    client, _ = cliente
    r = client.post("/afip/perfil", json={
        "cuit": CUIT, "razon_social": "Mi Emprendimiento", "domicilio_comercial": "Calle 1",
        "condicion_iva": "monotributo", "ingresos_brutos": "20-1-2",
        "inicio_actividades": "2020-01-01", "punto_venta": 1})
    assert r.status_code == 200
    assert client.get(f"/afip/perfil?cuit={CUIT}").json()["perfil"]["razon_social"] == "Mi Emprendimiento"


def test_condicion_iva_invalida_se_rechaza(cliente):
    client, _ = cliente
    r = client.post("/afip/perfil", json={
        "cuit": CUIT, "razon_social": "X", "domicilio_comercial": "Y",
        "condicion_iva": "inventada", "ingresos_brutos": "1",
        "inicio_actividades": "2020-01-01", "punto_venta": 1})
    assert r.status_code == 422


def test_estado_sin_conectar(cliente):
    client, _ = cliente
    estado = client.get(f"/afip/estado?cuit={CUIT}").json()
    assert estado["conectado"] is False
    assert estado["puede_facturar"] is False


def test_puede_facturar_exige_certificado_Y_perfil(cliente, piezas):
    """Fail-closed: con certificado pero sin perfil fiscal, todavía no se puede emitir (regla R7)."""
    _, perfil, cred, _ = piezas
    client, _ = cliente
    cred.save(CUIT, cert="c", key="k", ws_autorizados=["wsfe"])

    assert client.get(f"/afip/estado?cuit={CUIT}").json()["puede_facturar"] is False

    perfil.save(CUIT, razon_social="X", domicilio_comercial="Y", condicion_iva="monotributo",
                ingresos_brutos="1", inicio_actividades=date(2020, 1, 1), punto_venta=1)
    assert client.get(f"/afip/estado?cuit={CUIT}").json()["puede_facturar"] is False    # falta que ARCA conteste

    cred.anotar_comprobacion(CUIT, cred.get(CUIT)["ambiente"], 1, cert="c", sirve=True)
    assert client.get(f"/afip/estado?cuit={CUIT}").json()["puede_facturar"] is True


# ---------------------------------------------------------------------------
# Activities
# ---------------------------------------------------------------------------


def test_alta_guarda_el_certificado_cifrado_y_no_devuelve_secretos(piezas):
    handoff, perfil, cred, _ = piezas
    _guardar_perfil(perfil)
    handle = handoff.stash(ClaveFiscal(CLAVE))

    res = acts._dar_de_alta_sync(TENANT, CUIT, handle)

    assert res == {"ok": True, "motivo": None, "ambiente": "dev", "ws_autorizados": ["wsfe"]}
    assert CLAVE not in str(res), "el retorno de la activity va al history: no puede traer la clave"
    assert "CERT" not in str(res) and "KEY" not in str(res), "el certificado tampoco va al history"
    assert cred.get(CUIT)["cert"] == "CERT"


def test_alta_con_handle_vencido_no_explota_y_reporta_el_motivo(piezas):
    res = acts._dar_de_alta_sync(TENANT, CUIT, "handle-que-no-existe")
    assert res["ok"] is False
    assert res["motivo"] == "handle_invalido_o_vencido"


def test_el_alta_usa_la_clave_para_ambas_llamadas_de_afipsdk(piezas):
    """AfipSDK pide la clave tanto para el certificado como para autorizar el WS: un solo consume."""
    handoff, perfil, _, gateway = piezas
    _guardar_perfil(perfil)
    handle = handoff.stash(ClaveFiscal(CLAVE))
    acts._dar_de_alta_sync(TENANT, CUIT, handle)
    assert gateway.claves_vistas == [CLAVE]


def test_verificacion_falla_si_no_hay_certificado(piezas):
    res = acts._verificar_habilitacion_sync(TENANT, CUIT)
    assert res == {"habilitado": False, "motivo": "sin_certificado"}


def test_verificacion_falla_si_wsfe_no_esta_autorizado(piezas):
    _, _, cred, _ = piezas
    cred.save(CUIT, cert="c", key="k", ws_autorizados=[])
    assert acts._verificar_habilitacion_sync(TENANT, CUIT)["motivo"] == "wsfe_no_autorizado"


def test_verificacion_ok(piezas):
    _, perfil, cred, _ = piezas
    _guardar_perfil(perfil)
    cred.save(CUIT, cert="c", key="k", ws_autorizados=["wsfe"])
    assert acts._verificar_habilitacion_sync(TENANT, CUIT)["habilitado"] is True


def test_verificacion_detecta_ws_degradado(piezas):
    _, perfil, cred, gateway = piezas
    _guardar_perfil(perfil)
    cred.save(CUIT, cert="c", key="k", ws_autorizados=["wsfe"])
    gateway.estado_ok = False
    assert acts._verificar_habilitacion_sync(TENANT, CUIT)["habilitado"] is False


# ---------------------------------------------------------------------------
# Workflow contra Temporal REAL
# ---------------------------------------------------------------------------


@pytest_asyncio.fixture
async def temporal():
    """Un servidor propio, como en `test_tareas_del_tenant.py`. Si no levanta, el test falla."""
    async with await WorkflowEnvironment.start_local() as env:
        yield env.client


@pytest.mark.asyncio
async def test_el_history_del_workflow_no_contiene_la_clave_fiscal(temporal):
    """El criterio duro del DoD, verificado contra el event history REAL de Temporal.

    Se corre el workflow completo con activities falsas y después se lee su historial entero,
    serializado, buscando el secreto. Si aparece, el claim-check no sirvió de nada.
    """
    from temporalio.worker import Worker
    from temporalio import activity as act_api

    from afip_onboarding_workflow import AfipOnboardingWorkflow

    handle_opaco = f"handle-{uuid.uuid4()}"

    @act_api.defn(name="dar_de_alta_afip")
    async def alta_fake(cliente_id: str, cuit: str, handle: str,
                        ambiente: str = "dev") -> dict:
        return {"ok": True, "motivo": None, "ws_autorizados": ["wsfe"]}

    @act_api.defn(name="verificar_habilitacion_afip")
    async def verif_fake(cliente_id: str, cuit: str, ambiente: str = "dev") -> dict:
        return {"habilitado": True, "motivo": None}

    cola = f"afip-test-{uuid.uuid4()}"
    async with Worker(temporal, task_queue=cola, workflows=[AfipOnboardingWorkflow],
                      activities=[alta_fake, verif_fake]):
        wf_id = f"afip-onboarding-test-{uuid.uuid4()}"
        resultado = await temporal.execute_workflow(
            AfipOnboardingWorkflow.run,
            args=[TENANT, CUIT, handle_opaco],
            id=wf_id, task_queue=cola,
        )
        assert resultado["ok"] is True
        assert resultado["paso"] == "habilitado"

        historial = await temporal.get_workflow_handle(wf_id).fetch_history()
        texto = str(historial)

    assert CLAVE not in texto, "FUGA CRÍTICA: la clave fiscal quedó en el event history de Temporal"
    assert handle_opaco in texto, "el handle sí debe estar: es lo que reemplaza al secreto"


@pytest.mark.asyncio
async def test_el_workflow_termina_en_fallido_si_el_alta_falla(temporal):
    from temporalio import activity as act_api
    from temporalio.worker import Worker

    from afip_onboarding_workflow import AfipOnboardingWorkflow

    @act_api.defn(name="dar_de_alta_afip")
    async def alta_fake(cliente_id: str, cuit: str, handle: str,
                        ambiente: str = "dev") -> dict:
        return {"ok": False, "motivo": "handle_invalido_o_vencido"}

    @act_api.defn(name="verificar_habilitacion_afip")
    async def verif_fake(cliente_id: str, cuit: str, ambiente: str = "dev") -> dict:
        raise AssertionError("no se debe verificar si el alta falló")

    cola = f"afip-test-{uuid.uuid4()}"
    async with Worker(temporal, task_queue=cola, workflows=[AfipOnboardingWorkflow],
                      activities=[alta_fake, verif_fake]):
        res = await temporal.execute_workflow(
            AfipOnboardingWorkflow.run, args=[TENANT, CUIT, "h"],
            id=f"afip-fail-{uuid.uuid4()}", task_queue=cola)

    assert res["ok"] is False
    assert res["paso"] == "fallido"
    # ⚠️ Antes esto afirmaba `motivo == "handle_invalido_o_vencido"`, o sea que el CÓDIGO crudo de la
    # activity llegaba tal cual a `progreso()["motivo"]` — que la pantalla de Ajustes pinta sin
    # traducir. Eso no era el contrato, era el defecto: el emprendedor leía un identificador de
    # máquina que no le dice qué hacer. Ahora se traduce con la MISMA tabla que los errores por
    # excepción, y lo que se vigila es que el texto sea accionable.
    assert res["motivo"] == ("La sesión de vinculación venció. Volvé a ingresar tu clave fiscal.")
    assert "handle_invalido" not in res["motivo"], "el código crudo no puede llegar al usuario"
    assert res["causa"] == "dato", "SM-K3: el dato mal cargado se nombra como tal"


# ── El certificado huérfano: el peor desenlace del alta ──────────────────────────────────────────

def test_el_certificado_no_se_guarda_si_falla_la_autorizacion_y_el_reintento_no_se_traba():
    """Un certificado sin autorizar no se guarda ni se reusa: el reintento crea otro con un alias nuevo,
    así que el que quedó en ARCA no traba el alta."""
    gateway = GatewayContador("timeout del RPA de AfipSDK")
    handoff, cred = _montar(gateway)

    with pytest.raises(RuntimeError, match="timeout del RPA"):
        _alta(handoff)
    assert cred.guardados == [] and cred.get(CUIT, "dev") is None

    assert _alta(handoff)["ok"] is True
    assert (gateway.certificados, gateway.autorizaciones) == (2, 2)
    assert len(set(gateway.alias)) == 2, "cada intento usa un alias nuevo"


def test_control_el_camino_feliz_guarda_wsfe_autorizado():
    """Control diferencial: sin `ws_autorizados=["wsfe"]` el tenant no podría facturar nunca."""
    handoff, cred = _montar(GatewayContador())

    res = _alta(handoff)

    assert [g["ws_autorizados"] for g in cred.guardados] == [["wsfe"]], "este save es el que habilita"
    assert res["ok"] is True


# --- K-02 (BL-C6): el CUIT del perfil tiene que estar vinculado a ESTE tenant -----------------

_PERFIL_K02 = {"razon_social": "Mi Emprendimiento", "domicilio_comercial": "Calle 1",
               "condicion_iva": "monotributo", "ingresos_brutos": "20-1-2",
               "inicio_actividades": "2020-01-01", "punto_venta": 1}


def test_K02_cuit_no_vinculado_es_409_cuit_no_vinculado_y_no_guarda(cliente, piezas):
    client, _ = cliente
    _, perfil, cred, _ = piezas
    cred.save(CUIT, cert="c", key="k")                       # el tenant YA vinculó un CUIT
    r = client.post("/afip/perfil", json={**_PERFIL_K02, "cuit": "20111111112"})
    assert r.status_code == 409
    assert r.json()["detail"]["codigo"] == "cuit_no_vinculado"
    assert "vinculado" in r.json()["detail"]["mensaje"]
    assert perfil.get("20111111112") is None                 # no escribió nada


def test_K02_compatibilidad_el_cuit_ya_vinculado_sigue_guardando_200(cliente, piezas):
    client, _ = cliente
    _, _, cred, _ = piezas
    cred.save(CUIT, cert="c", key="k", ambiente="prod")      # otro ambiente también cuenta
    r = client.post("/afip/perfil", json={**_PERFIL_K02, "cuit": CUIT})
    assert (r.status_code, r.json()) == (200, {"ok": True})


def test_K02_alta_original_sin_ninguna_credencial_sigue_pasando(cliente):
    """El primer alta guarda el perfil ANTES de `/afip/conectar`: el chequeo no puede bloquearla."""
    client, _ = cliente
    assert client.post("/afip/perfil", json={**_PERFIL_K02, "cuit": CUIT}).status_code == 200


# --- SM-E1: un Responsable Inscripto no lee «ya podés facturar» sobre una emisión que explota ------

def test_SME1_estado_responsable_inscripto_no_puede_facturar_y_dice_por_que(cliente, piezas):
    _, perfil, cred, _ = piezas
    client, _ = cliente
    cred.save(CUIT, cert="c", key="k", ws_autorizados=["wsfe"])
    perfil.save(CUIT, razon_social="X", domicilio_comercial="Y", condicion_iva="responsable_inscripto",
                ingresos_brutos="1", inicio_actividades=date(2020, 1, 1), punto_venta=1)
    estado = client.get(f"/afip/estado?cuit={CUIT}").json()
    assert estado["perfil_completo"] is True          # el perfil existe: lo que falta es la emisión
    assert estado["puede_facturar"] is False
    assert estado["motivo_no_puede_facturar"] == "condicion_iva_no_soportada"


def test_SME1_control_positivo_monotributo_con_certificado_y_perfil_puede_facturar(cliente, piezas):
    _, perfil, cred, _ = piezas
    client, _ = cliente
    cred.save(CUIT, cert="c", key="k", ws_autorizados=["wsfe"])
    perfil.save(CUIT, razon_social="X", domicilio_comercial="Y", condicion_iva="monotributo",
                ingresos_brutos="1", inicio_actividades=date(2020, 1, 1), punto_venta=1)
    cred.anotar_comprobacion(CUIT, cred.get(CUIT)["ambiente"], 1, cert="c", sirve=True)
    estado = client.get(f"/afip/estado?cuit={CUIT}").json()
    assert estado["puede_facturar"] is True
    assert estado["motivo_no_puede_facturar"] is None


def test_SME1_guardar_perfil_responsable_inscripto_es_422_con_codigo(cliente):
    client, _ = cliente
    r = client.post("/afip/perfil", json={
        "cuit": CUIT, "razon_social": "X", "domicilio_comercial": "Y",
        "condicion_iva": "responsable_inscripto", "ingresos_brutos": "1",
        "inicio_actividades": "2020-01-01", "punto_venta": 1})
    assert r.status_code == 422
    assert any(d["codigo"] == "condicion_iva_no_soportada" for d in r.json()["detail"])


# ── SM-K3: el error nombra CUÁL de las dos causas es ────────────────────────────────────────────


@pytest.mark.parametrize("codigo,causa", [
    ("clave o usuario incorrecto", "dato"),
    ("handle_invalido_o_vencido", "dato"),
    ("Tu clave fue bloqueada", "dato"),
    ("certificado_ok_falta_autorizar_wsfe", "servicio"),
    ("timeout esperando a ARCA", "servicio"),
    ("sin_certificado", "servicio"),
    ("wsfe_no_autorizado", "servicio"),
    ("ws_degradado: down", "servicio"),
    ("algo que nadie previó", "desconocida"),
])
def test_K3_cada_codigo_declara_su_causa(codigo, causa):
    from afip_onboarding_workflow import _causa_de_codigo
    assert _causa_de_codigo(codigo) == causa


def test_K3_dato_y_servicio_NO_comparten_mensaje():
    """El defecto de raíz: dos causas con el mismo texto hacen diagnosticar la equivocada."""
    from afip_onboarding_workflow import _motivo_de_codigo
    assert _motivo_de_codigo("clave incorrecta") != _motivo_de_codigo("ws_inaccesible: boom")


def test_K3_el_motivo_de_verificacion_no_filtra_el_texto_crudo_de_la_excepcion():
    """`ws_inaccesible: <exc>` llegaba tal cual a la pantalla; la excepción puede traer detalle interno."""
    from afip_onboarding_workflow import _motivo_de_codigo
    texto = _motivo_de_codigo(f"ws_inaccesible: 401 body={CLAVE}")
    assert CLAVE not in texto and "ws_inaccesible" not in texto and "body" not in texto


def test_K3_estado_muestra_el_alta_del_tenant_sin_deducir_el_ambiente(piezas):
    """Cuál de las altas se muestra lo decide `make_consultar_onboarding`: `test_alta_arca_se_ve.py`."""
    handoff, perfil, cred, _ = piezas
    cred.save(CUIT, cert="C", key="K", ambiente="prod", ws_autorizados=["wsfe"])
    vistos = []

    def consultar(cid, cuit):
        vistos.append((cid, cuit))
        return {"paso": "fallido", "causa": "dato"}

    app_afip = create_afip_app(
        es_admin_dep=lambda: True, require_tenant=lambda: TENANT,
        perfil_store_factory=lambda cid: perfil, cred_store_factory=lambda cid: cred,
        handoff_factory=lambda cid: handoff,
        start_onboarding=lambda *a, **k: "wf-1", consultar_onboarding=consultar)
    app = FastAPI()
    app.include_router(app_afip.router)
    r = TestClient(app).get("/afip/estado")
    assert r.status_code == 200
    assert vistos == [(TENANT, CUIT)]
    assert r.json()["onboarding"]["causa"] == "dato"


def test_K3_alta_interrumpida_declara_causa_servicio():
    import asyncio

    import web

    class _Desc:
        status = type("S", (), {"name": "TERMINATED"})()
        start_time = 0

    class _Handle:
        async def describe(self):
            return _Desc()

        async def query(self, nombre):
            raise RuntimeError("replay roto")

    class _Cli:
        def get_workflow_handle(self, wf_id):
            return _Handle()

    r = asyncio.run(web.make_consultar_onboarding(_Cli())("t1", CUIT))
    assert r["paso"] == "fallido" and r["causa"] == "servicio"


# --- SM-N35 (defensa en profundidad; la causa raíz es de la UI): el 422 de pydantic sale como `[{codigo,campo,mensaje}]` ---

_PERFIL_OK = {"cuit": CUIT, "razon_social": "Ana", "domicilio_comercial": "Calle 1", "condicion_iva": "monotributo",
              "ingresos_brutos": "CM", "inicio_actividades": "2020-01-01", "punto_venta": 1}


@pytest.mark.parametrize("fecha", ["", "01", "01012020", "2020-13-45"])
def test_N35_fecha_incompleta_o_invalida_da_422_con_la_forma_que_el_cliente_parsea(cliente, fecha):
    client, _ = cliente
    r = client.post("/afip/perfil", json={**_PERFIL_OK, "inicio_actividades": fecha})
    assert r.status_code == 422
    detail = r.json()["detail"]
    assert isinstance(detail, list) and len(detail) == 1
    [f] = detail
    # Las TRES claves que lee `faltantesDeDetail` (packages/core/src/api/afip.ts), todas string y no vacías:
    assert set(f) == {"codigo", "campo", "mensaje"}
    assert f["campo"] == "inicio_actividades" and f["codigo"].startswith("inicio_actividades_")
    assert all(isinstance(v, str) and v.strip() for v in f.values())
    assert "inicio de actividades" in f["mensaje"]


def test_N35_control_negativo_el_default_de_pydantic_NO_trae_las_claves_del_cliente(cliente):
    """El control que hace significativo al anterior: en otra ruta el 422 conserva la forma `{type,loc,msg}`
    (sin `campo`), es decir, la que el cliente degradaba a strings vacíos. Si este test pasara a verde con
    `campo`, el handler se habría vuelto global."""
    client, _ = cliente
    r = client.post("/afip/ajustes", json={})
    assert r.status_code == 422
    assert all("campo" not in e and "type" in e for e in r.json()["detail"])


def test_N35_campo_faltante_se_marca_faltante_y_el_perfil_valido_sigue_en_200(cliente):
    client, _ = cliente
    sin_fecha = {k: v for k, v in _PERFIL_OK.items() if k != "inicio_actividades"}
    [f] = client.post("/afip/perfil", json=sin_fecha).json()["detail"]
    assert (f["codigo"], f["campo"]) == ("inicio_actividades_faltante", "inicio_actividades")
    assert client.post("/afip/perfil", json=_PERFIL_OK).status_code == 200


# ---------------------------------------------------------------------------
# E1.3: reintentar el alta con el certificado que ya está guardado
# ---------------------------------------------------------------------------

class GatewayContador(GatewayFake):
    """Cuenta las llamadas; `error_auth` es la lista de errores que devuelve la autorización, en orden."""

    def __init__(self, *errores_auth: str, **kw):
        super().__init__(**kw)
        self.errores_auth = list(errores_auth)
        self.certificados = 0
        self.autorizaciones = 0
        self.alias = []

    def crear_certificado(self, **kw):
        self.alias.append(kw["alias"])
        self.certificados += 1
        return super().crear_certificado(**kw)

    def autorizar_web_service(self, **kw):
        self.autorizaciones += 1
        if self.errores_auth:
            raise RuntimeError(self.errores_auth.pop(0))
        return super().autorizar_web_service(**kw)


class CredStoreEspia(CredStoreFake):
    def __init__(self):
        super().__init__()
        self.guardados = []

    def save(self, cuit, **kw):
        self.guardados.append(kw)
        super().save(cuit, **kw)


def _montar(gateway, cred=None):
    handoff, cred = HandoffFake(), cred or CredStoreEspia()
    perfil = _guardar_perfil(PerfilStoreFake())
    acts.set_onboarding_deps(lambda cuit, ambiente="dev", cert=None, key=None: gateway,
                             lambda cid: cred, lambda cid: handoff, lambda cid: perfil)
    return handoff, cred


def _alta(handoff, clave=CLAVE, ambiente="dev"):
    return acts._dar_de_alta_sync(TENANT, CUIT, handoff.stash(ClaveFiscal(clave)), ambiente)


def test_E13_el_reintento_no_se_traba_ni_reusa_el_certificado_a_medias():
    cert = _certificado(365)
    gateway = GatewayContador("timeout del RPA", cert=(cert, "KEY-1"))
    handoff, cred = _montar(gateway)

    with pytest.raises(RuntimeError, match="timeout del RPA"):
        _alta(handoff)
    res = _alta(handoff, clave="otra-clave")

    assert res["ok"] is True
    assert (gateway.certificados, gateway.autorizaciones) == (2, 2)
    assert len(set(gateway.alias)) == 2
    guardado = cred.get(CUIT, "dev")
    assert (guardado["cert"], guardado["key"], guardado["ws_autorizados"]) == (cert, "KEY-1", ["wsfe"])
    assert [g["ws_autorizados"] for g in cred.guardados] == [["wsfe"]]


@pytest.mark.parametrize("cert_guardado,autorizados", [
    (lambda: _certificado(-1), []),            # (b) vencido
    (lambda: "esto no es un PEM", []),         # (c) ilegible
])
def test_E13_no_reusa_un_certificado_vencido_o_ilegible(cert_guardado, autorizados):
    nuevo = _certificado(700)
    gateway = GatewayContador(cert=(nuevo, "KEY-NUEVA"))
    handoff, cred = _montar(gateway)
    cred.save(CUIT, cert=cert_guardado(), key="KEY-VIEJA", ws_autorizados=autorizados)

    assert _alta(handoff)["ok"] is True

    assert gateway.certificados == 1
    assert (cred.get(CUIT, "dev")["cert"], cred.get(CUIT, "dev")["key"]) == (nuevo, "KEY-NUEVA")


def test_E176_un_certificado_que_anda_no_se_toca():
    """(d) ya autorizado, vigente y ARCA contesta con él: no se crea ni se guarda nada (E1.176)."""
    gateway = GatewayContador(cert=(_certificado(700), "KEY-NUEVA"))
    handoff, cred = _montar(gateway)
    viejo = _certificado(365)
    cred.save(CUIT, cert=viejo, key="KEY-VIEJA", ws_autorizados=["wsfe"])

    assert _alta(handoff)["ok"] is True

    assert (gateway.certificados, gateway.autorizaciones) == (0, 0)
    assert (cred.get(CUIT, "dev")["cert"], cred.get(CUIT, "dev")["key"]) == (viejo, "KEY-VIEJA")


def test_E13_sin_nada_guardado_el_camino_es_el_de_siempre():
    gateway = GatewayContador(cert=(_certificado(365), "K"))
    handoff, cred = _montar(gateway)

    assert _alta(handoff)["ok"] is True

    assert gateway.certificados == 1
    assert [g["ws_autorizados"] for g in cred.guardados] == [["wsfe"]]


def test_E13_no_reusa_el_certificado_de_otro_ambiente():
    gateway = GatewayContador(cert=(_certificado(700), "KEY-PROD"))
    handoff, cred = _montar(gateway)
    cred.save(CUIT, cert=_certificado(365), key="KEY-DEV", ambiente="dev")

    assert _alta(handoff, ambiente="prod")["ok"] is True

    assert gateway.certificados == 1
    assert cred.get(CUIT, "prod")["key"] == "KEY-PROD"


@pytest.mark.asyncio
async def test_E13_reintento_con_clave_mala_se_dice_como_dato_y_no_traba_el_siguiente(temporal):
    from temporalio.worker import Worker

    from afip_onboarding_workflow import AfipOnboardingWorkflow

    cert = _certificado(365)
    gateway = GatewayContador("timeout", "falló la autorización: clave o usuario incorrecto",
                              cert=(cert, "KEY-1"))
    handoff, cred = _montar(gateway)
    cola = f"afip-test-{uuid.uuid4()}"

    async with Worker(temporal, task_queue=cola, workflows=[AfipOnboardingWorkflow],
                      activities=[acts.dar_de_alta_afip, acts.verificar_habilitacion_afip]):
        async def correr():
            return await temporal.execute_workflow(
                AfipOnboardingWorkflow.run,
                args=[TENANT, CUIT, handoff.stash(ClaveFiscal(CLAVE))],
                id=f"afip-e13-{uuid.uuid4()}", task_queue=cola)

        primero = await correr()
        clave_mala = await correr()
        tercero = await correr()

    assert (primero["ok"], primero["causa"]) == (False, "servicio")
    assert (clave_mala["causa"], clave_mala["motivo"]) == (
        "dato", "La clave fiscal o el usuario no son correctos. Revisalos y probá de nuevo.")
    assert tercero["ok"] is True
    assert gateway.certificados == 3
    assert len(set(gateway.alias)) == 3
    assert [g["ws_autorizados"] for g in cred.guardados] == [["wsfe"]]
    assert cred.get(CUIT, "dev")["cert"] == cert


def _app_sin_autorizar(cred, perfil, borradores):
    app_afip = create_afip_app(
        require_tenant=lambda: TENANT,
        perfil_store_factory=lambda cid: perfil,
        cred_store_factory=lambda cid: cred,
        handoff_factory=lambda cid: HandoffFake(),
        start_onboarding=lambda *a, **k: "wf",
        consultar_onboarding=lambda *a, **k: {"paso": "fallido", "motivo": "motivo-del-alta"},
        iniciar_factura=lambda *a: borradores.append(a) or "factura-1",
    )
    app = FastAPI()
    app.include_router(app_afip.router)
    return TestClient(app)


def _cuenta_sin_autorizar():
    cred, perfil, borradores = CredStoreFake(), PerfilStoreFake(), []
    cred.save(CUIT, cert=_certificado(365), key="k")
    perfil.save(CUIT, razon_social="X", domicilio_comercial="Y", condicion_iva="monotributo",
                ingresos_brutos="1", inicio_actividades=date(2020, 1, 1), punto_venta=1)
    return _app_sin_autorizar(cred, perfil, borradores), borradores


def test_E13_estado_sin_wsfe_no_dice_conectado():
    client, _ = _cuenta_sin_autorizar()

    estado = client.get("/afip/estado").json()

    assert (estado["conectado"], estado["puede_facturar"]) == (False, False)
    assert estado["ambientes_vinculados"] == ["dev"]
    assert estado["onboarding"]["motivo"] == "motivo-del-alta"


def test_E13_crear_factura_sin_wsfe_es_409_y_no_abre_borrador():
    client, borradores = _cuenta_sin_autorizar()

    r = client.post("/afip/facturas", json={"cuit": CUIT, "idem_key": "idem-e13-1"})

    assert (r.status_code, r.json()["detail"]["codigo"]) == (409, "sin_certificado_afip"), r.text
    assert borradores == []


@pytest.mark.parametrize("codigo,texto", [
    ("certificado_ok_falta_autorizar_wsfe",
     "Tu certificado quedó creado, pero no llegamos a habilitar la facturación electrónica. Volvé a "
     "ingresar tu clave fiscal para terminar: no la guardamos."),
    ("wsfe_no_autorizado",
     "El certificado se creó, pero ARCA todavía no habilita la facturación electrónica. Probá de "
     "nuevo en unos minutos: te vamos a pedir la clave fiscal otra vez, porque no la guardamos."),
])
def test_E13_los_textos_dicen_que_la_clave_se_vuelve_a_pedir(codigo, texto):
    from afip_onboarding_workflow import _causa_de_codigo, _motivo_de_codigo

    assert _motivo_de_codigo(codigo) == texto
    assert _causa_de_codigo(codigo) == "servicio"
    assert "no hace falta" not in texto


def _textos(nodo):
    """Todos los textos del historial, con los payloads (base64) decodificados."""
    if isinstance(nodo, dict):
        for clave, valor in nodo.items():
            if clave == "data" and isinstance(valor, str):
                yield base64.b64decode(valor).decode("utf-8", "replace")
            yield from _textos(valor)
    elif isinstance(nodo, list):
        for valor in nodo:
            yield from _textos(valor)
    elif isinstance(nodo, str):
        yield nodo


@pytest.mark.asyncio
@pytest.mark.parametrize("falla", ["create-cert-dev", "auth-web-service-dev"], ids=["crear", "autorizar"])
async def test_E13_la_clave_escapada_en_json_no_llega_al_history_ni_al_log(temporal, caplog, falla):
    """ARCA devuelve el pedido en el cuerpo del error: la clave vuelve escapada, no literal."""
    from temporalio.worker import Worker

    from afip_gateway import AfipGateway
    from afip_onboarding_workflow import AfipOnboardingWorkflow

    clave = 'inventada-ñ-"comillas"-\\barra'
    formas = [clave, json.dumps(clave)[1:-1], json.dumps(clave, ensure_ascii=False)[1:-1]]
    assert len(set(formas)) == 3

    class Cliente:
        def _fallar(self, password):
            pedido = {"password": password}
            raise Exception(f"400 {json.dumps(pedido)} {json.dumps(pedido, ensure_ascii=False)} {password}")

        def createAutomation(self, automatizacion, params, wait=True):
            if automatizacion == falla:
                self._fallar(params["password"])
            return {"id": "1", "status": "complete", "data": {"cert": "CERT", "key": "KEY"}}

    handoff, _ = _montar(AfipGateway(cuit=CUIT, access_token="token-de-test", cliente_factory=Cliente))
    cola = f"afip-test-{uuid.uuid4()}"
    wf_id = f"afip-e13-{uuid.uuid4()}"

    async with Worker(temporal, task_queue=cola, workflows=[AfipOnboardingWorkflow],
                      activities=[acts.dar_de_alta_afip, acts.verificar_habilitacion_afip]):
        res = await temporal.execute_workflow(
            AfipOnboardingWorkflow.run, args=[TENANT, CUIT, handoff.stash(ClaveFiscal(clave))],
            id=wf_id, task_queue=cola)
        historial = await temporal.get_workflow_handle(wf_id).fetch_history()

    textos = [str(res), caplog.text, *_textos(historial.to_json_dict())]
    assert any("***" in t for t in textos), "control: el error reflejado tiene que haber pasado por acá"
    for forma in formas:
        assert not any(forma in t for t in textos), f"FUGA de la clave fiscal: {falla}"
