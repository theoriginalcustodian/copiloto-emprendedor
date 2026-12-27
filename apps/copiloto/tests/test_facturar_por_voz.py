"""HITO 9 — `emitir_factura`, la tool que traduce un dictado a los MISMOS signals que usa la pantalla.

No re-implementa las reglas fiscales: el gate de "completa" es `validar_factura_completa` (afip_rules),
la MISMA función que usa `FacturaWorkflow.estado()`. El fake de acá simula abrir/señalizar/consultar el
workflow reusando esas MISMAS dataclasses puras, para que `faltantes`/`items`/`total` sean fieles a lo
que produciría el workflow real — lo que se ejercita es la DECISIÓN de la tool, no la aritmética fiscal
(ya cubierta en `test_afip_rules.py`).
"""
from datetime import date
from decimal import Decimal

import pytest

import tool_catalog
from afip_rules import (BorradorFactura, CondicionEmisor, CondicionIVA, Concepto, DatosVenta, Item,
                        PerfilFiscal, Receptor, TipoDoc, validar_factura_completa)

HOY_ISO = "2026-07-21T10:00:00"
CUIT_EMISOR = "20409378472"  # dígito verificador real (mismo CUIT de testing que test_afip_rules.py)


class _Ctx:
    composio_user_id = "42"
    cliente_id = "tenant-a"


def _perfil(**kw) -> PerfilFiscal:
    base = dict(cuit=CUIT_EMISOR, razon_social="Emprendimiento de Prueba",
               domicilio_comercial="Calle Falsa 123, CABA", condicion_iva=CondicionEmisor.MONOTRIBUTO,
               ingresos_brutos="20-40937847-2", inicio_actividades=date(2020, 1, 1), punto_venta=1)
    base.update(kw)
    return PerfilFiscal(**base)  # type: ignore[arg-type]


class _CredFake:
    def __init__(self, cuit=CUIT_EMISOR):
        self._cuit = cuit

    def primer_cuit(self):
        return self._cuit


class _PerfilStoreFake:
    """D12 (2026-08-13): devuelve el MISMO shape que el `AfipPerfilStore.get()` real -- un `dict`
    plano de la fila SQL, nunca un `PerfilFiscal` ya armado. El fake viejo devolvía el dataclass
    directo y por eso nunca ejercitó el paso `perfil_desde_dict()` que faltaba en `_run_emitir_factura`
    (`AttributeError: 'dict' object has no attribute 'cuit'`, 5/5 en producción)."""

    def __init__(self, perfil):
        self._perfil = perfil

    def get(self, cuit):
        p = self._perfil
        if p is None:
            return None
        return {"cuit": p.cuit, "razon_social": p.razon_social,
                "domicilio_comercial": p.domicilio_comercial,
                "condicion_iva": p.condicion_iva.value, "ingresos_brutos": p.ingresos_brutos,
                "inicio_actividades": p.inicio_actividades, "punto_venta": p.punto_venta}


class _FacturaBackendFake:
    """Simula `abrir_borrador`/`consultar_factura`/`signal_factura`/`buscar_borrador_dictado` sobre un
    dict en memoria, keyeado por `(cliente_id, factura_id)`. Recorre `validar_factura_completa` REAL
    contra el `BorradorFactura` acumulado — así `faltantes` sale de la MISMA fuente que el workflow."""

    def __init__(self, *, perfil=None):
        self._perfil = perfil
        self.borradores: dict[tuple, BorradorFactura] = {}
        self.emitidas: set[str] = set()
        self.llamadas_abrir: list[tuple] = []
        self.llamadas_signal: list[tuple] = []

    async def abrir(self, cliente_id, cuit, factura_id):
        self.llamadas_abrir.append((cliente_id, factura_id))
        self.borradores.setdefault((cliente_id, factura_id), BorradorFactura())
        return True

    async def signal(self, cliente_id, factura_id, nombre, payload):
        self.llamadas_signal.append((factura_id, nombre))
        b = self.borradores.setdefault((cliente_id, factura_id), BorradorFactura())
        if nombre == "cargar_datos_venta":
            b.datos_venta = DatosVenta(fecha=date.fromisoformat(payload["fecha"]),
                                       concepto=Concepto(payload["concepto"]),
                                       condicion_venta=payload["condicion_venta"])
        elif nombre == "agregar_item":
            b.items.append(Item(descripcion=payload["descripcion"],
                                cantidad=Decimal(payload["cantidad"]),
                                precio_unitario=Decimal(payload["precio_unitario"]),
                                clave=payload["clave"]))
        elif nombre == "quitar_item_por_clave":
            b.items = [i for i in b.items if i.clave != payload]
        elif nombre == "cargar_cliente":
            b.receptor = Receptor(condicion_iva=CondicionIVA(payload["condicion_iva"]),
                                  tipo_doc=TipoDoc(payload["tipo_doc"]), nro_doc=payload["nro_doc"],
                                  nombre=payload["nombre"])

    async def consultar(self, cliente_id, factura_id):
        clave = (cliente_id, factura_id)
        if clave not in self.borradores:
            return None
        b = self.borradores[clave]
        errores = validar_factura_completa(self._perfil, b, hoy=date(2026, 7, 21))
        total = str(sum((i.precio_unitario * i.cantidad for i in b.items), Decimal("0")))
        resultado = {"cae": "7000000"} if factura_id in self.emitidas else None
        return {"faltantes": [{"codigo": e.codigo, "campo": e.campo, "mensaje": e.mensaje}
                              for e in errores],
                "items": [{"descripcion": i.descripcion, "cantidad": str(i.cantidad),
                          "precio_unitario": str(i.precio_unitario), "clave": i.clave} for i in b.items],
                "total": total, "resultado": resultado}

    async def buscar_abierto(self, cliente_id):
        abiertos = [fid for (cid, fid) in self.borradores if cid == cliente_id and fid not in self.emitidas]
        return abiertos[-1] if abiertos else None


def _ex(backend, *, perfil=None, cuit=CUIT_EMISOR):
    return tool_catalog.make_tool_executor(
        None, now_iso_provider=lambda: HOY_ISO,
        afip_cred_store_factory=lambda cid: _CredFake(cuit),
        afip_perfil_store_factory=lambda cid: _PerfilStoreFake(perfil),
        abrir_borrador_dictado=backend.abrir, consultar_factura_dictado=backend.consultar,
        signal_factura_dictado=backend.signal, buscar_borrador_dictado=backend.buscar_abierto)


def _correr(backend, args, *, perfil=None, idem_key="w1-1-0"):
    return _ex(backend, perfil=perfil)("emitir_factura", args, _Ctx(), confirmed=False, idem_key=idem_key)


ITEM = {"descripcion": "el service", "cantidad": "1", "precio_unitario": "50000"}


# ── está en el catálogo ──────────────────────────────────────────────────────────────────────────

def test_emitir_factura_esta_en_el_catalogo():
    nombres = [s["function"]["name"] for s in tool_catalog.build_tool_catalog()]
    assert "emitir_factura" in nombres


# ── sin perfil fiscal: mensaje de negocio, no card (DoD §5.5) ──────────────────────────────────────

def test_sin_perfil_fiscal_da_mensaje_de_negocio_sin_card():
    backend = _FacturaBackendFake(perfil=None)
    res = _correr(backend, {"cliente_nombre": "Juan", "items": [ITEM]}, perfil=None)
    assert res.status == "ok"
    assert res.artifact is None
    assert "ajustes" in res.observation["result"].lower()
    assert not backend.llamadas_abrir   # no tocó Temporal: nunca llegó a intentar abrir nada


# ── 1ª vez incompleta: pregunta, SIN card — pero el borrador se abre silencioso (DoD §5.1) ─────────

def test_primera_vez_incompleta_pregunta_sin_card_pero_abre_el_borrador():
    perfil = _perfil()
    backend = _FacturaBackendFake(perfil=perfil)
    res = _correr(backend, {"cliente_nombre": "Juan"}, perfil=perfil)   # sin items: incompleto
    assert res.status == "ok"
    assert res.artifact is None                       # DoD §5.1: sin card
    assert backend.llamadas_abrir                      # pero SÍ abrió (para que el turno 2 lo encuentre)


# ── 2ª vez (hay borrador abierto) sigue incompleta → CARD, sin repreguntar (DoD §5.2) ──────────────

def test_segunda_vez_incompleta_da_card_no_repregunta():
    perfil = _perfil()
    backend = _FacturaBackendFake(perfil=perfil)
    _correr(backend, {"cliente_nombre": "Juan"}, perfil=perfil, idem_key="w1-1-0")   # turno 1
    res = _correr(backend, {"cliente_nombre": "Juan"}, perfil=perfil, idem_key="w1-2-0")  # turno 2, sigue sin items
    assert res.status == "ok"
    assert res.artifact is not None
    assert res.artifact.kind == "factura_propuesta"
    assert res.artifact.data["faltantes"]              # sigue incompleta
    assert "revisala" in res.observation["result"] or "completala" in res.observation["result"]


# ── dictado completo desde el arranque → card con faltantes=[] (Emitir) ────────────────────────────

def test_dictado_completo_da_card_lista_para_emitir():
    perfil = _perfil()
    backend = _FacturaBackendFake(perfil=perfil)
    res = _correr(backend, {"cliente_nombre": "Juan", "items": [ITEM]}, perfil=perfil)
    assert res.status == "ok"
    assert res.artifact is not None
    assert res.artifact.data["faltantes"] == []
    assert res.artifact.data["items"] and res.artifact.data["items"][0]["descripcion"] == "el service"
    assert "TODAVÍA NO está emitida" in res.observation["result"]


# ── SM-H4: «consumidor final» explícito no pide identificar (el tope lo guarda R5, no esta tool) ───

def test_H4_la_descripcion_de_la_tool_declara_consumidor_final_como_destinatario_completo():
    """Lo que el LLM lee para decidir si pregunta. Medido en prod (2026-11-02, canónico): 4/8 dictados
    «a consumidor final» terminaron en «¿cómo se llama el cliente?» porque `cliente_nombre` es required
    y nada decía que «consumidor final» lo satisface."""
    schema = next(s for s in tool_catalog.build_tool_catalog() if s["function"]["name"] == "emitir_factura")
    desc = schema["function"]["parameters"]["properties"]["cliente_nombre"]["description"]
    assert "Consumidor Final" in desc and "NO le pidas" in desc
    # el monto del tope sale de la constante, no de un literal en el texto (comentario de afip_rules)
    assert "10000000" not in desc and "10.000.000" not in desc


def test_H4_consumidor_final_bajo_el_tope_da_card_lista_sin_pedir_documento():
    perfil = _perfil()
    backend = _FacturaBackendFake(perfil=perfil)
    res = _correr(backend, {"cliente_nombre": "Consumidor Final", "items": [ITEM]}, perfil=perfil)
    assert res.status == "ok" and res.artifact is not None
    assert res.artifact.data["faltantes"] == []


def test_H4_consumidor_final_sobre_el_tope_lo_frena_R5_no_se_duplica_la_regla():
    from afip_rules import TOPE_CONSUMIDOR_FINAL_SIN_IDENTIFICAR
    perfil = _perfil()
    backend = _FacturaBackendFake(perfil=perfil)
    grande = {"descripcion": "obra", "cantidad": "1",
              "precio_unitario": str(TOPE_CONSUMIDOR_FINAL_SIN_IDENTIFICAR + 1)}
    r1 = _correr(backend, {"cliente_nombre": "Consumidor Final", "items": [grande]}, perfil=perfil, idem_key="w1-1-0")
    # el 1er turno pregunta con el mensaje de R5 y NO le prohíbe pedir el documento (sería contradecirse)
    assert "NO le pidas" not in r1.observation["result"]
    # 2ª vez (la 1ª incompleta pregunta sin card, DoD §5.1): la card trae lo que falta
    res = _correr(backend, {"cliente_nombre": "Consumidor Final", "items": [grande]}, perfil=perfil, idem_key="w1-2-0")
    assert res.artifact is not None
    assert "supera_tope_sin_identificar" in str(res.artifact.data["faltantes"])


# ── el doble dictado NO duplica items en la continuación (control explícito del contrato §0) ───────

def test_doble_dictado_no_duplica_items():
    perfil = _perfil()
    backend = _FacturaBackendFake(perfil=perfil)
    _correr(backend, {"cliente_nombre": "Juan", "items": [ITEM]}, perfil=perfil, idem_key="w1-1-0")
    res = _correr(backend, {"cliente_nombre": "Juan", "items": [ITEM]}, perfil=perfil, idem_key="w1-2-0")
    assert len(res.artifact.data["items"]) == 1        # NO 2 — agregar_item acumula, no reemplaza
    assert len(backend.llamadas_abrir) == 1             # UN solo borrador, no dos


# ── FHMONTO (2026-09-28, hallazgo FE1): un dictado NUEVO y distinto dentro de la ventana de 15 min ──
# de un borrador previo sin confirmar reemplaza sus items, no los mezcla ni los pierde en silencio ──

def test_dictado_distinto_dentro_de_la_ventana_reemplaza_los_items_del_anterior():
    """Repro exacta del hallazgo: "servicios varios" $10.000 (turno 1, sin confirmar) seguido de
    "mercadería varia" $5.000 (turno 2, mismo cliente, dentro de los 15 min). La card tiene que
    mostrar el pedido NUEVO, no el viejo ni una mezcla de los dos."""
    perfil = _perfil()
    backend = _FacturaBackendFake(perfil=perfil)
    item_1 = {"descripcion": "servicios varios", "cantidad": "1", "precio_unitario": "10000"}
    item_2 = {"descripcion": "mercadería varia", "cantidad": "1", "precio_unitario": "5000"}
    _correr(backend, {"cliente_nombre": "Juan", "items": [item_1]}, perfil=perfil, idem_key="w1-1-0")
    res = _correr(backend, {"cliente_nombre": "Juan", "items": [item_2]}, perfil=perfil, idem_key="w1-2-0")
    assert len(backend.llamadas_abrir) == 1             # sigue siendo el MISMO borrador (turno 2)
    assert len(res.artifact.data["items"]) == 1          # ni 0 (perdido) ni 2 (mezclado)
    assert res.artifact.data["items"][0]["descripcion"] == "mercadería varia"
    assert res.artifact.data["items"][0]["precio_unitario"] == "5000"


# ── segunda red: ya emitida (CAE) → error, no reabre (id_reuse_policy default es ALLOW_DUPLICATE) ──

def test_factura_ya_emitida_no_se_reabre():
    perfil = _perfil()
    backend = _FacturaBackendFake(perfil=perfil)
    factura_id = tool_catalog.factura_id_del_dictado("w1-1-0")
    backend.borradores[("tenant-a", factura_id)] = BorradorFactura()
    backend.emitidas.add(factura_id)
    res = _correr(backend, {"cliente_nombre": "Juan", "items": [ITEM]}, perfil=perfil, idem_key="w1-1-0")
    assert res.status == "error"
    assert len(backend.llamadas_signal) == 0            # no le mandó signals a una factura ya emitida


# ── sin wiring (client=None en el composition root) degrada, no explota ────────────────────────────

def test_sin_wiring_degrada_con_error_de_negocio():
    ex = tool_catalog.make_tool_executor(None, now_iso_provider=lambda: HOY_ISO)
    res = ex("emitir_factura", {"cliente_nombre": "Juan", "items": [ITEM]}, _Ctx(),
             confirmed=False, idem_key="w1-1-0")
    assert res.status == "error"


# ── factura_id_del_dictado — determinístico, deriva del idem_key completo ──────────────────────────

def test_factura_id_del_dictado_es_determinístico():
    assert (tool_catalog.factura_id_del_dictado("wf-1-2-0")
           == tool_catalog.factura_id_del_dictado("wf-1-2-0"))
    assert (tool_catalog.factura_id_del_dictado("wf-1-2-0")
           != tool_catalog.factura_id_del_dictado("wf-1-3-0"))


# ── Visibility (web.py): cliente_id hostil se rechaza fail-closed, no se interpola en la query ─────
# La Visibility de Temporal no toma parámetros -- la defensa es validar la entrada antes de armar el
# string, no bindear (hallazgo de planificación, `la-query-de-visibility-se-blinda`). Test adversarial
# porque un control sin ejercitar el caso hostil es indistinguible de uno ausente (CLAUDE.md §Seguridad).

from fastapi import HTTPException  # noqa: E402

from web import make_buscar_borrador_dictado_abierto  # noqa: E402


class _TemporalClientVisibilityFake:
    def __init__(self):
        self.queries: list[str] = []

    def list_workflows(self, query):
        self.queries.append(query)

        async def _vacio():
            return
            yield  # pragma: no cover

        return _vacio()


@pytest.mark.asyncio
async def test_cliente_id_hostil_se_rechaza_sin_tocar_la_query():
    client = _TemporalClientVisibilityFake()
    buscar = make_buscar_borrador_dictado_abierto(client)
    with pytest.raises(HTTPException) as exc:
        await buscar("tenant-a' OR '1'='1")
    assert exc.value.status_code == 400
    assert not client.queries          # fail-closed: ni siquiera arma la query


@pytest.mark.asyncio
async def test_cliente_id_valido_no_se_rechaza():
    client = _TemporalClientVisibilityFake()
    buscar = make_buscar_borrador_dictado_abierto(client)
    resultado = await buscar("tenant-a")
    assert resultado is None
    assert client.queries              # sí llegó a construir/mandar la query


def test_H5_la_frase_que_el_LLM_relaya_lleva_el_importe_formateado_no_el_crudo():
    """SM-H5: «Decile exactamente: Te armé la factura por $X» con X crudo (`50000.00`) lo reescribía el LLM
    como «$50,000.00». El importe llega ya como `$50.000` y el crudo no viaja en la frase."""
    perfil = _perfil()
    backend = _FacturaBackendFake(perfil=perfil)
    res = _correr(backend, {"cliente_nombre": "Consumidor Final",
                            "items": [{"descripcion": "tortas", "cantidad": "1", "precio_unitario": "50000"}]},
                  perfil=perfil)
    frase = res.observation["result"]
    assert "$50.000" in frase and "50000" not in frase and "50,000" not in frase


def test_N2_servicio_sin_periodo_arma_la_card_en_la_1a_vez_no_pregunta_el_periodo():
    """Medido en prod: concepto=servicios + R6 ⇒ la 1ª vez devolvía «ARCA exige el período… Pedí SÓLO
    eso» y el LLM lo preguntaba en el chat. El período lo completa la card."""
    perfil = _perfil()
    backend = _FacturaBackendFake(perfil=perfil)
    res = _correr(backend, {"cliente_nombre": "Consumidor Final", "concepto": "servicios",
                            "items": [{"descripcion": "service", "cantidad": "1", "precio_unitario": "30000"}]},
                  perfil=perfil)
    assert res.artifact is not None, "armó la card en vez de preguntar"
    assert "fecha_servicio_faltante" in str(res.artifact.data["faltantes"])   # la card lo pide, editable


def test_N2_si_ademas_falta_otra_cosa_sigue_preguntando_pero_sin_mencionar_el_periodo():
    perfil = _perfil()
    backend = _FacturaBackendFake(perfil=perfil)
    res = _correr(backend, {"cliente_nombre": "Consumidor Final", "concepto": "servicios"}, perfil=perfil)  # sin ítems
    assert res.artifact is None
    assert "período" not in res.observation["result"]


def test_N2_el_faltante_de_periodo_solo_existe_cuando_el_concepto_lo_muestra_en_la_card():
    """Acople con la app (`PasoDatosVenta.requiereFechasServicio`: concepto 2 o 3): con productos R6 no
    dispara, así que la card nunca pide un período que no tiene dónde escribirse."""
    perfil = _perfil()
    backend = _FacturaBackendFake(perfil=perfil)
    res = _correr(backend, {"cliente_nombre": "Consumidor Final", "concepto": "productos", "items": [ITEM]},
                  perfil=perfil)
    assert res.artifact is not None
    assert "fecha_servicio_faltante" not in str(res.artifact.data["faltantes"])


def test_H4_primera_vez_incompleta_le_dice_al_LLM_que_falta_y_que_no_pida_documento_al_consumidor_final():
    perfil = _perfil()
    backend = _FacturaBackendFake(perfil=perfil)
    res = _correr(backend, {"cliente_nombre": "Consumidor Final"}, perfil=perfil)   # sin ítems
    assert res.artifact is None
    assert "NO le pidas nombre, CUIT ni DNI" in res.observation["result"]


def test_N21_emitir_factura_con_flag_deja_la_frase_de_la_card_como_literal(monkeypatch):
    """SM-N21: la factura armada es de las que mueven plata; el literal es EXACTAMENTE el texto de la card."""
    perfil = _perfil()
    args = {"cliente_nombre": "Consumidor Final",
            "items": [{"descripcion": "tortas", "cantidad": "1", "precio_unitario": "50000"}]}
    monkeypatch.delenv("UC_REPLY_LITERAL", raising=False)
    apagado = _correr(_FacturaBackendFake(perfil=perfil), args, perfil=perfil)
    assert "reply_literal" not in apagado.observation
    monkeypatch.setenv("UC_REPLY_LITERAL", "1")
    res = _correr(_FacturaBackendFake(perfil=perfil), args, perfil=perfil)
    lit = res.observation["reply_literal"]
    assert lit.startswith("Te armé la factura por $50.000") and "50000" not in lit
    assert lit in res.observation["result"], "el literal tiene que ser la misma frase que la tool pedía relayar"
