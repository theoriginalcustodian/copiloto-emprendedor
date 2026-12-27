"""HITO 3 — las cuatro tools que hacen que la plata se registre HABLANDO.

`registrar_ingreso` · `completar_ingreso` · `marcar_factura_cobrada` · `marcar_presupuesto`.

Los endpoints de las tres funciones ya viven (PRs #14/#15/#16) y tienen su E2E contra la base real.
Lo que se ejercita acá es **la decisión de cada tool**: qué guarda, qué se niega a elegir, y qué le
dice al LLM — que es lo único que el emprendedor va a escuchar.

Los stores van falsos a propósito: la SQL ya está probada contra Postgres, y lo que puede romperse
en esta capa es el criterio, no el `UPDATE`.
"""
import pytest

import tool_catalog
from cobro_store import ORIGEN_FACTURA, ORIGEN_MANUAL


class _Ctx:
    composio_user_id = "42"
    mp_gateway = None
    mp_cred_store = None
    mp_seller_user_id = None
    mp_webhook_base = None
    cliente_id = "tenant-a"


class _CobroFake:
    """Lo mínimo del `CobroStore` que estas tools tocan, con memoria para poder contar filas."""

    def __init__(self, cliente_id="tenant-a", *, impagas=None, duplicado=None):
        self.cliente_id = cliente_id
        self.ingresos = []
        self.cobros_de_factura = []
        self._impagas = impagas if impagas is not None else []
        self._duplicado = duplicado
        self.completados = []

    # — ingresos dictados —
    def posible_duplicado(self, *, monto, cliente_nombre="", dias=5):
        return self._duplicado

    def registrar_suelto(self, *, monto, medio="", fecha=None, cliente_ref=None,
                         presupuesto_ref=None, idem_key=None, cliente_nombre="", concepto=""):
        for previo in self.ingresos:                      # el índice único parcial, en memoria
            if idem_key and previo["idem_key"] == idem_key:
                return previo
        falta = [c for c, v in (("cliente", cliente_nombre), ("medio", medio),
                                ("concepto", concepto)) if not v]
        fila = {"id": len(self.ingresos) + 1, "monto": f"{monto}.00" if "." not in str(monto) else str(monto),
                "medio": medio, "fecha": str(fecha), "origen": ORIGEN_MANUAL,
                "cliente_nombre": cliente_nombre, "concepto": concepto, "idem_key": idem_key,
                "falta": falta, "borrable": True}
        self.ingresos.append(fila)
        return fila

    def listar_ingresos(self, *, limite=100):
        return {"ingresos": list(reversed(self.ingresos)), "total": "0.00"}

    def completar(self, ingreso_id, datos):
        for fila in self.ingresos:
            if fila["id"] == ingreso_id:
                self.completados.append((ingreso_id, dict(datos)))
                fila.update(datos)
                fila["falta"] = [c for c, v in (("cliente", fila["cliente_nombre"]),
                                                ("medio", fila["medio"]),
                                                ("concepto", fila["concepto"])) if not v]
                return fila
        return None

    # — cobros contra factura —
    def impagos(self):
        return {"comprobantes": list(self._impagas), "total_adeudado": "0.00"}

    def registrar(self, comprobante_id, *, monto=None, medio="", fecha=None, idem_key=None):
        factura = next(c for c in self._impagas if c["id"] == comprobante_id)
        cobrado = monto if monto is not None else factura["saldo"]
        self.cobros_de_factura.append({"comprobante_id": comprobante_id, "monto": str(cobrado),
                                       "idem_key": idem_key})
        saldo = float(factura["saldo"]) - float(cobrado)
        return ({"id": 1, "monto": str(cobrado), "origen": ORIGEN_FACTURA},
                # La forma REAL de `CobroStore._resumen`: `estado` es el del COMPROBANTE y `estado_cobro` el derivado.
                # (Antes este fake devolvía `estado:"cobrada"`, un contrato que el store no cumple: verde falso.)
                {"estado": "emitida", "estado_cobro": "cobrada" if saldo <= 0 else "parcial",
                 "saldo": f"{saldo:.2f}"})


class _PresupuestoFake:
    def __init__(self, cliente_id="tenant-a", *, filas=None, facturados=()):
        self.cliente_id = cliente_id
        self._filas = filas if filas is not None else []
        self._facturados = set(facturados)
        self.cambios = []

    def ids_con_factura_vigente(self):
        return set(self._facturados)

    def listar(self, *, limit=50, incluir_reemplazados=False):
        return list(self._filas)

    def proxima_factura_id(self, presupuesto_id):
        return f"presu-{presupuesto_id}"

    def detalle(self, presupuesto_id):
        return next((f for f in self._filas if f["id"] == presupuesto_id), None)

    def cambiar_estado(self, presupuesto_id, nuevo):
        for fila in self._filas:
            if fila["id"] == presupuesto_id:
                self.cambios.append((presupuesto_id, nuevo))
                return {**fila, "estado": nuevo}
        return None


def _presu(pid, numero, nombre, total="100000.00", estado="pendiente", concepto=""):
    return {"id": pid, "numero": numero, "total": total, "estado": estado, "concepto": concepto,
            "factura_id": None, "facturado": False, "receptor": {"nombre": nombre}}


def _ex(cobro=None, presupuesto=None):
    return tool_catalog.make_tool_executor(
        None, now_iso_provider=lambda: "2026-07-22T10:00:00",
        cobro_store_factory=(lambda cid: cobro) if cobro is not None else None,
        presupuesto_store_factory=(lambda cid: presupuesto) if presupuesto is not None else None)


def _correr(nombre, args, *, cobro=None, presupuesto=None, idem_key="tc-1"):
    return _ex(cobro, presupuesto)(nombre, args, _Ctx(), confirmed=False, idem_key=idem_key)


# ── el catálogo ──────────────────────────────────────────────────────────────────────────────────

def test_las_cuatro_estan_en_el_catalogo():
    nombres = [s["function"]["name"] for s in tool_catalog.build_tool_catalog()]
    for tool in ("registrar_ingreso", "completar_ingreso", "marcar_factura_cobrada",
                 "marcar_presupuesto"):
        assert tool in nombres, f"{tool} no llegó al catálogo que ve el LLM"


def test_NINGUNA_pide_confirmacion_si_no():
    """El confirm-gate re-ejecuta los MISMOS argumentos: no protege de «¿a cuál?», que es el único
    riesgo real acá, y sí agrega la fricción que el addendum §2 prohíbe para anotar plata que entró."""
    for tool in ("registrar_ingreso", "completar_ingreso", "marcar_factura_cobrada",
                 "marcar_presupuesto"):
        assert tool not in tool_catalog.WRITE_TOOLS


def test_registrar_ingreso_pide_SOLO_el_monto():
    """El backend acepta un ingreso con sólo el monto; si el schema exigiera más, el camino por voz
    sería más estricto que el HTTP y «me pagaron 85 mil» —el caso que la función existe para cubrir—
    no se podría anotar hablando."""
    schema = next(s for s in tool_catalog.build_tool_catalog()
                  if s["function"]["name"] == "registrar_ingreso")
    assert schema["function"]["parameters"]["required"] == ["monto"]


def test_marcar_presupuesto_solo_ofrece_los_dos_estados_reales():
    """El enum sale de `presupuesto_store`, no de literales: si el estado se renombrara allá y acá
    quedara el viejo, el copiloto marcaría y no pasaría nada — sin error que mirar."""
    schema = next(s for s in tool_catalog.build_tool_catalog()
                  if s["function"]["name"] == "marcar_presupuesto")
    assert schema["function"]["parameters"]["properties"]["estado"]["enum"] == \
        ["aprobado", "desestimado"]


# ── registrar_ingreso (hito 8 §1: propone, igual que registrar_gasto) ──────────────────────────────

def test_solo_el_monto_arma_la_card_y_NO_guarda():
    """🔴 El DoD del contrato hito 8: revierte el guarda-primero. Si esto persistiera, una card
    mostrada != dato guardado se rompería justo para la acción que más plata mueve."""
    store = _CobroFake()
    res = _correr("registrar_ingreso", {"monto": "85000"}, cobro=store)
    assert res.status == "ok"
    assert store.ingresos == [], "no persiste hasta el POST /ingresos al Guardar la card"
    assert res.artifact.kind == "ingreso_propuesto"
    assert res.artifact.data["monto"] == "85000.00"
    assert "TODAVÍA NO está guardado" in res.observation["result"]
    assert "anoté" not in res.observation["result"].lower().split("no digas")[0]


def test_dice_el_monto_en_la_propuesta():
    """Mismo criterio que gasto: el monto viaja en el texto que el LLM relaya, para que el
    emprendedor pueda oír si entendió mal — antes de que exista una card que mirar."""
    res = _correr("registrar_ingreso", {"monto": "85000"}, cobro=_CobroFake())
    assert "$85.000" in res.observation["result"]
    assert "85000" not in res.observation["result"], "SM-N21 mitad A: el crudo no viaja al modelo"


def test_los_datos_opcionales_viajan_en_la_card_sin_perseguirlos():
    """Ya no hay aviso verbal de «lo que faltó»: cliente/medio/concepto quedan editables en la card,
    mismo criterio que proveedor/medio_pago/descripción en `registrar_gasto` — no se chasean por chat."""
    res = _correr("registrar_ingreso", {"monto": "85000"}, cobro=_CobroFake())
    assert res.artifact.data["cliente_nombre"] is None
    assert res.artifact.data["medio"] is None
    assert res.artifact.data["concepto"] is None
    assert "de quién" not in res.observation["result"], "eso era el aviso verbal viejo, ya no existe"


def test_los_datos_opcionales_dictados_SI_llegan_a_la_card():
    res = _correr("registrar_ingreso",
                  {"monto": "85000", "cliente": "Panadería", "medio_pago": "efectivo",
                   "concepto": "torta"}, cobro=_CobroFake())
    assert res.artifact.data["cliente_nombre"] == "Panadería"
    assert res.artifact.data["medio"] == "efectivo"
    assert res.artifact.data["concepto"] == "torta"


def test_sin_monto_repregunta_y_NO_arma_card():
    store = _CobroFake()
    res = _correr("registrar_ingreso", {"cliente": "Panadería"}, cobro=store)
    assert res.status == "ok", "no falló nada: falta un dato, y con `error` el loop se disculpa"
    assert store.ingresos == []
    assert res.artifact is None
    assert "monto" in res.observation["result"].lower()


def test_el_duplicado_probable_NO_arma_card_y_pregunta_antes():
    """🔴 Al revés que un dato faltante: el duplicado se pregunta ANTES de mostrar la card, porque
    una card ya prellenada es fácil de confirmar sin mirar — no protege como protege un campo vacío."""
    store = _CobroFake(duplicado={"id": 7, "monto": "85000.00", "fecha": "2026-07-20",
                                  "origen": "mercadopago", "cliente_nombre": "Panadería"})
    res = _correr("registrar_ingreso", {"monto": "85000", "cliente": "Panadería"}, cobro=store)
    assert res.artifact is None, "preguntó y armó la card igual: la card ya prellenada se confirma sin mirar"
    assert "todavía NO lo anoté" in res.observation["result"]
    assert "ingreso de $85.000 " in res.observation["result"], "SM-N21 (a): monto previo formateado"
    assert "85000" not in res.observation["result"]
    assert "confirmar_duplicado" in res.observation["result"], \
        "el LLM tiene que saber CÓMO insistir, no adivinarlo"


def test_confirmando_el_duplicado_SI_arma_la_card():
    """Avisa, no prohíbe: dos cobros iguales del mismo cliente son un caso real y él lo sabe mejor."""
    store = _CobroFake(duplicado={"id": 7, "monto": "85000.00", "fecha": "2026-07-20",
                                  "origen": "mercadopago", "cliente_nombre": "Panadería"})
    res = _correr("registrar_ingreso",
                  {"monto": "85000", "cliente": "Panadería", "confirmar_duplicado": True}, cobro=store)
    assert res.artifact.kind == "ingreso_propuesto"
    assert store.ingresos == [], "propone, no persiste — ni siquiera confirmado el duplicado"


def test_ayer_se_resuelve_contra_el_reloj_inyectado():
    res = _correr("registrar_ingreso", {"monto": "1000", "fecha_raw": "ayer"}, cobro=_CobroFake())
    assert res.artifact.data["fecha"] == "2026-07-21"


def test_quince_mil_dictado_con_punto_no_se_vuelve_quince_pesos():
    res = _correr("registrar_ingreso", {"monto": "$ 15.000"}, cobro=_CobroFake())
    assert res.artifact.data["monto"].startswith("15000")


# ── completar_ingreso ────────────────────────────────────────────────────────────────────────────
# `registrar_ingreso` ya no persiste (hito 8 §1), así que estos tests siembran el ingreso directo en
# el store (`store.registrar_suelto`, sin pasar por la tool) — `completar_ingreso` sigue viva sólo
# para el modo automático (contrato §4), y su lógica (completar UN ingreso ya guardado) no cambió.

def test_completar_toca_EL_MISMO_ingreso_y_no_crea_otro():
    """🔴 El DoD: contestar el aviso completa, no duplica. Si creara otro, el mecanismo que existe
    para mejorar la calidad del dato sería el que infla la caja."""
    store = _CobroFake()
    store.registrar_suelto(monto="85000", idem_key="seed-1")
    res = _correr("completar_ingreso", {"cliente": "Panadería", "medio_pago": "efectivo"},
                  cobro=store)
    assert len(store.ingresos) == 1
    assert store.ingresos[0]["cliente_nombre"] == "Panadería"
    assert "MISMO" in res.observation["result"]


def test_completar_sin_id_toma_el_ULTIMO_dictado():
    """El id viaja en la observación del turno anterior y el historial no garantiza conservarlo. Si
    esta tool dependiera de que el modelo lo recuerde, fallaría justo en el caso que el DoD mide."""
    store = _CobroFake()
    store.registrar_suelto(monto="1000", idem_key="seed-a")
    store.registrar_suelto(monto="2000", idem_key="seed-b")
    _correr("completar_ingreso", {"medio_pago": "efectivo"}, cobro=store)
    assert store.completados == [(2, {"medio": "efectivo"})]


def test_completar_NO_pisa_lo_que_ya_estaba():
    """Parcial de verdad: aclarar sólo el medio no puede borrar el cliente que ya se había puesto."""
    store = _CobroFake()
    store.registrar_suelto(monto="1000", cliente_nombre="Panadería", idem_key="seed-c")
    _correr("completar_ingreso", {"medio_pago": "efectivo"}, cobro=store)
    assert store.ingresos[0]["cliente_nombre"] == "Panadería"


def test_completar_sin_datos_no_borra_nada():
    store = _CobroFake()
    store.registrar_suelto(monto="1000", cliente_nombre="Panadería", idem_key="seed-d")
    _correr("completar_ingreso", {"cliente": "   "}, cobro=store)
    assert store.completados == []
    assert store.ingresos[0]["cliente_nombre"] == "Panadería"


# ── marcar_factura_cobrada ───────────────────────────────────────────────────────────────────────

_UNA_IMPAGA = [{"id": 10, "nro": "0001-00000042", "receptor_nombre": "Panadería Los Tilos",
                "saldo": "50000.00", "total": "50000.00"}]


def test_marcar_cobrada_por_nombre_parcial():
    store = _CobroFake(impagas=list(_UNA_IMPAGA))
    res = _correr("marcar_factura_cobrada", {"factura": "panadería"}, cobro=store)
    assert store.cobros_de_factura[0]["comprobante_id"] == 10
    assert "0001-00000042" in res.observation["result"]


_DOS_PANADERIAS = [
    {"id": 10, "nro": "0001-00000042", "receptor_nombre": "Panadería Los Tilos", "saldo": "50000.00", "total": "50000.00"},
    {"id": 11, "nro": "0001-00000043", "receptor_nombre": "Panadería Don Pepe", "saldo": "50000.00", "total": "50000.00"},
    {"id": 12, "nro": "0001-00000142", "receptor_nombre": "Ferretería Sur", "saldo": "9000.00", "total": "9000.00"},
]


@pytest.mark.parametrize("frase", ["42 de la panadería", "la de Los Tilos por 50000", "la 42 de 50000"])
def test_marcar_cobrada_resuelve_frases_con_dos_datos(frase):
    """Misma clase que SM-N46: `_coincide` es UNA función con 4 call-sites; acá la referencia con dos datos
    (número+cliente, cliente+importe) daba 0 candidatos. El importe es el `saldo` de la impaga."""
    store = _CobroFake(impagas=[dict(f) for f in _DOS_PANADERIAS])
    _correr("marcar_factura_cobrada", {"factura": frase}, cobro=store)
    assert [c["comprobante_id"] for c in store.cobros_de_factura] == [10]


@pytest.mark.parametrize("frase", ["panadería", "50000", "la de 50000 de la panadería"])
def test_marcar_cobrada_con_dato_ambiguo_pregunta_y_NO_cobra(frase):
    """La mitad que importa: ensanchar candidatas no puede ensanchar a quién se le registra plata."""
    store = _CobroFake(impagas=[dict(f) for f in _DOS_PANADERIAS])
    res = _correr("marcar_factura_cobrada", {"factura": frase}, cobro=store)
    assert store.cobros_de_factura == []
    assert "Hay var" in res.observation["result"]


def test_marcar_cobrada_por_numero_corto():
    """Dice «la 42», no `0001-00000042`. Si sólo matcheara el número completo, la tool existiría
    para una forma de hablar que nadie usa."""
    store = _CobroFake(impagas=list(_UNA_IMPAGA))
    _correr("marcar_factura_cobrada", {"factura": "42"}, cobro=store)
    assert store.cobros_de_factura[0]["comprobante_id"] == 10


def test_con_UNA_sola_impaga_no_hace_falta_nombrarla():
    store = _CobroFake(impagas=list(_UNA_IMPAGA))
    _correr("marcar_factura_cobrada", {}, cobro=store)
    assert len(store.cobros_de_factura) == 1


def test_si_hay_VARIAS_no_elige_y_devuelve_la_lista():
    """🔴 Marcar cobrada la factura equivocada se parece exactamente a haber hecho lo correcto: no
    hay síntoma. Preguntar es más barato que un «te deben» que miente."""
    store = _CobroFake(impagas=[
        {"id": 10, "nro": "0001-00000042", "receptor_nombre": "Panadería", "saldo": "50000.00"},
        {"id": 11, "nro": "0001-00000043", "receptor_nombre": "Panadería", "saldo": "70000.00"}])
    res = _correr("marcar_factura_cobrada", {"factura": "panadería"}, cobro=store)
    assert store.cobros_de_factura == []
    assert "NO elijas vos" in res.observation["result"]
    assert len(res.observation["candidatos"]) == 2


def test_sin_impagas_no_inventa():
    store = _CobroFake(impagas=[])
    res = _correr("marcar_factura_cobrada", {"factura": "panadería"}, cobro=store)
    assert store.cobros_de_factura == []
    assert "No encontré" in res.observation["result"]


def test_pago_parcial_avisa_lo_que_queda():
    store = _CobroFake(impagas=list(_UNA_IMPAGA))
    res = _correr("marcar_factura_cobrada", {"factura": "42", "monto": "20000"}, cobro=store)
    assert "$30.000" in res.observation["result"]


def test_reintento_del_mismo_turno_no_cobra_dos_veces_la_factura():
    store = _CobroFake(impagas=list(_UNA_IMPAGA))
    _correr("marcar_factura_cobrada", {"factura": "42"}, cobro=store, idem_key="tc-x")
    assert store.cobros_de_factura[0]["idem_key"] == "tc-x", \
        "sin idem_key el retry at-least-once registra el cobro dos veces"


# ── marcar_presupuesto ───────────────────────────────────────────────────────────────────────────

def test_aprobar_por_nombre_del_cliente():
    store = _PresupuestoFake(filas=[_presu(1, "P-0001", "Panadería Los Tilos")])
    res = _correr("marcar_presupuesto", {"presupuesto": "panadería", "estado": "aprobado"},
                  presupuesto=store)
    assert store.cambios == [(1, "aprobado")]
    assert "aprobado" in res.observation["result"]


def _cartera_del_87():
    """El caso medido en device (2026-11-03): el N° 87 de ClienteJ4 por $50.000, con vecinos que un
    matching flojo confundiría — el 187 y el 870 contienen «87», y el 870 comparte el importe."""
    return _PresupuestoFake(filas=[
        _presu(1, 87, "ClienteJ4", total="50000.00", concepto="Pintura de local"),
        _presu(2, 187, "Kiosco Don Ramón", total="20000.00", concepto="Cartelería"),
        _presu(3, 870, "Panadería Los Tilos", total="50000.00", concepto="Mostrador"),
    ])


@pytest.mark.parametrize("frase", ["87 de ClienteJ4", "el de ClienteJ4 por 50000", "presupuesto 87",
                                   "el 87", "ClienteJ4 50000", "el de la pintura"])
def test_aprobar_resuelve_frases_con_dos_datos_y_cae_en_el_87_y_solo_en_el_87(frase):
    """Las dos primeras son LITERALES las que el agente le pasó a la tool en device y dieron «no encontré»:
    la referencia tenía que aparecer entera dentro de UN campo. Ahora vale cada palabra en algún campo,
    y un número exige límite de dígitos (87 no es 187 ni 870)."""
    store = _cartera_del_87()
    res = _correr("marcar_presupuesto", {"presupuesto": frase, "estado": "aprobado"}, presupuesto=store)
    assert store.cambios == [(1, "aprobado")], res.observation


def test_aprobar_con_un_dato_ambiguo_pregunta_y_NO_elige():
    """Ensanchar quién es candidato no puede ensanchar quién se aprueba: «50000» es el 87 Y el 870."""
    store = _cartera_del_87()
    res = _correr("marcar_presupuesto", {"presupuesto": "50000", "estado": "aprobado"}, presupuesto=store)
    assert store.cambios == []
    assert "Hay varios" in res.observation["result"]


def test_aprobar_con_una_palabra_que_no_esta_en_ningun_campo_no_aprueba_nada():
    """Control negativo: AND entre palabras. «87 de OtroCliente» no cae en el 87 sólo por el número."""
    store = _cartera_del_87()
    res = _correr("marcar_presupuesto", {"presupuesto": "87 de OtroCliente", "estado": "aprobado"},
                  presupuesto=store)
    assert store.cambios == [] and res.observation["candidatos"] == []


def test_K07_aprobar_ofrece_armar_la_factura_y_descartar_no():
    """K-07: el chip «Armá la factura» sólo aparece al APROBAR; el resto de la observación no cambia."""
    store = _PresupuestoFake(filas=[_presu(1, "P-0001", "Panadería Los Tilos")])
    res = _correr("marcar_presupuesto", {"presupuesto": "panadería", "estado": "aprobado"}, presupuesto=store)
    assert res.observation["sugerencia"] == {"kind": "armar_factura", "presupuesto_id": 1,
                                             "texto": "Armá la factura"}
    assert "aprobado" in res.observation["result"] and res.observation["presupuesto"]["id"] == 1
    store = _PresupuestoFake(filas=[_presu(1, "P-0001", "Panadería Los Tilos")])
    res = _correr("marcar_presupuesto", {"presupuesto": "panadería", "estado": "desestimado"}, presupuesto=store)
    assert "sugerencia" not in res.observation


def test_H5_el_importe_viaja_formateado_sin_centavos_en_cero_y_con_centavos_reales():
    """SM-H5: el mapa pide `$50.000`. Con centavos reales NO se omiten."""
    from datos_card import plata_corta
    assert plata_corta("50000.00") == "$50.000" and plata_corta("50000.50") == "$50.000,50"
    assert plata_corta("0.00") == "$0"
    store = _PresupuestoFake(filas=[_presu(1, "P-0001", "Panadería Los Tilos")])
    res = _correr("marcar_presupuesto", {"presupuesto": "panadería", "estado": "aprobado"}, presupuesto=store)
    assert "$" in res.observation["result"] and ",00" not in res.observation["result"]


def test_N8_la_observacion_de_marcar_presupuesto_no_lleva_consigna_al_modelo():
    """SM-N8: una orden al modelo («Confirmáselo en una línea corta») al final de la observación la
    repetía el LLM al emprendedor (7/12 en prod). La observación son hechos, nunca imperativos."""
    import re
    for estado in ("aprobado", "desestimado"):
        store = _PresupuestoFake(filas=[_presu(1, "P-0001", "Panadería Los Tilos")])
        res = _correr("marcar_presupuesto", {"presupuesto": "panadería", "estado": estado}, presupuesto=store)
        txt = res.observation["result"]
        assert "Marqué el presupuesto" in txt
        assert not re.search(r"confirm[aá]m?(el|se|lo)|l[ií]nea corta", txt, re.I), txt


_CONSIGNA = r"confirm[aá](?:me|se)(?:lo|la)?|confirm[aá]l[oa] en una l[ií]nea|l[ií]nea corta"


def _consignas_en(fuente: str) -> list:
    """Literales de string (no comentarios) del código con una orden al modelo tipo «Confirmáselo…»."""
    import ast
    import re
    return [n.value for n in ast.walk(ast.parse(fuente))
            if isinstance(n, ast.Constant) and isinstance(n.value, str) and re.search(_CONSIGNA, n.value, re.I)]


def test_N13_ninguna_observacion_de_tool_catalog_lleva_consigna_al_modelo():
    """SM-N13: el fix de SM-N8 viajó a TODOS los call-sites. Se barre el AST de `tool_catalog.py`, así que
    es rojo si la consigna vuelve a CUALQUIER observación (no sólo a las que hoy conocemos)."""
    import pathlib
    import tool_catalog
    assert _consignas_en(pathlib.Path(tool_catalog.__file__).read_text(encoding="utf-8")) == []


def test_N13_control_positivo_el_barrido_ve_la_consigna_en_sus_formas_reales():
    for frase in ("Moví «x» a hecho. Confirmáselo en una línea corta.", "Listo. Confirmáselo en una línea.",
                  "Cancelé la factura. Confirmalo en una línea corta.", "Anoté «x». Confirmámelo."):
        assert _consignas_en(f"X = {frase!r}"), frase
    assert _consignas_en("X = 'Marqué el presupuesto 3 como aprobado.'") == []


def test_K07B_aprobar_deja_la_card_sugerencia_armar_factura_y_descartar_no():
    """K-07-B: al APROBAR la observación lleva `gate_card` (el motor la adjunta al reply); al descartar, no."""
    store = _PresupuestoFake(filas=[_presu(1, "P-0001", "Panadería Los Tilos")])
    res = _correr("marcar_presupuesto", {"presupuesto": "panadería", "estado": "aprobado"}, presupuesto=store)
    assert res.observation["gate_card"] == {"kind": "sugerencia_armar_factura", "presupuesto_id": 1,
                                            "texto": "Armá la factura", "bloquea": False}
    store = _PresupuestoFake(filas=[_presu(1, "P-0001", "Panadería Los Tilos")])
    res = _correr("marcar_presupuesto", {"presupuesto": "panadería", "estado": "desestimado"}, presupuesto=store)
    assert "gate_card" not in res.observation
    # ambigua / sin candidato: tampoco hay card (nada se aprobó)
    vacio = _PresupuestoFake(filas=[])
    res = _correr("marcar_presupuesto", {"presupuesto": "x", "estado": "aprobado"}, presupuesto=vacio)
    assert "gate_card" not in res.observation


def test_K07B_la_card_de_A_apunta_al_presupuesto_de_A_y_B_no_puede_aprobarlo():
    """Adversarial: el `presupuesto_id` de la card sale del store DEL TENANT; B, con su propio store, no ve el
    presupuesto de A -> ni lo aprueba ni recibe una card que lo apunte."""
    a = _PresupuestoFake(filas=[_presu(7, "P-0007", "Panadería de A")])
    b = _PresupuestoFake(filas=[_presu(9, "P-0009", "Kiosco de B")])
    ra = _correr("marcar_presupuesto", {"presupuesto": "panadería", "estado": "aprobado"}, presupuesto=a)
    rb = _correr("marcar_presupuesto", {"presupuesto": "panadería", "estado": "aprobado"}, presupuesto=b)
    assert ra.observation["gate_card"]["presupuesto_id"] == 7
    assert "gate_card" not in rb.observation and b.cambios == []


def test_desestimar_dice_descartado_no_desestimado():
    """«Desestimado» es la palabra del schema, no la del emprendedor."""
    store = _PresupuestoFake(filas=[_presu(1, "P-0001", "Panadería")])
    res = _correr("marcar_presupuesto", {"presupuesto": "panadería", "estado": "desestimado"},
                  presupuesto=store)
    assert "descartado" in res.observation["result"]


def test_los_YA_resueltos_no_entran_en_la_busqueda():
    """Si entraran, «la panadería» podría resolverse al que aprobó el mes pasado y el copiloto
    devolvería un error de transición en vez de trabajar sobre el que espera respuesta."""
    store = _PresupuestoFake(filas=[
        _presu(1, "P-0001", "Panadería", estado="aprobado"),
        _presu(2, "P-0002", "Panadería", estado="pendiente")])
    _correr("marcar_presupuesto", {"presupuesto": "panadería", "estado": "aprobado"},
            presupuesto=store)
    assert store.cambios == [(2, "aprobado")]


def test_desestimar_alcanza_tambien_a_los_aprobados():
    """`TRANSICIONES` permite aprobado→desestimado: un trabajo aprobado que después se cae es un
    caso real, y si la tool lo excluyera habría que ir a la pantalla justo para la peor noticia."""
    store = _PresupuestoFake(filas=[_presu(1, "P-0001", "Panadería", estado="aprobado")])
    _correr("marcar_presupuesto", {"presupuesto": "panadería", "estado": "desestimado"},
            presupuesto=store)
    assert store.cambios == [(1, "desestimado")]


def test_varios_pendientes_no_elige():
    store = _PresupuestoFake(filas=[_presu(1, "P-0001", "Panadería"), _presu(2, "P-0002", "Panadería")])
    res = _correr("marcar_presupuesto", {"presupuesto": "panadería", "estado": "aprobado"},
                  presupuesto=store)
    assert store.cambios == []
    assert "NO elijas vos" in res.observation["result"]


def test_sin_estado_claro_pregunta():
    store = _PresupuestoFake(filas=[_presu(1, "P-0001", "Panadería")])
    res = _correr("marcar_presupuesto", {"presupuesto": "panadería", "estado": "quizás"},
                  presupuesto=store)
    assert store.cambios == []
    assert "aprobaron" in res.observation["result"]


def test_la_transicion_invalida_NO_explota_el_loop():
    """Una excepción acá dispara los retries del loop contra algo que reintentar no arregla — y sin
    try/except que la contenga se lleva puesta la sesión entera (PR #114)."""
    class _Carrera(_PresupuestoFake):
        def cambiar_estado(self, presupuesto_id, nuevo):
            # La firma REAL: `(desde, hacia)`. La primera versión de este test la levantó con un
            # solo argumento y lo que viajó fue un `TypeError` — que el `except Exception` del
            # executor atrapa igual, así que el test daba rojo por el motivo equivocado y habría
            # dado verde sin probar el `except` que dice probar.
            from presupuesto_store import TransicionInvalida
            raise TransicionInvalida("aprobado", nuevo)

    store = _Carrera(filas=[_presu(1, "P-0001", "Panadería")])
    res = _correr("marcar_presupuesto", {"presupuesto": "panadería", "estado": "aprobado"},
                  presupuesto=store)
    assert res.status == "ok"
    assert "movió recién" in res.observation["result"]


# ── E1.106: lo facturado no se marca «no me lo tomaron» ──────────────────────────────────────────

_MOTIVO = "El presupuesto ya tiene una factura emitida: no se puede marcar como no tomado."


def _dos_de_la_panaderia(**kw):
    return _PresupuestoFake(filas=[_presu(1, 87, "Panadería Los Tilos", total="50000.00"),
                                   _presu(2, 90, "Panadería Los Tilos", total="20000.00")], **kw)


@pytest.mark.parametrize("args", [{"presupuesto": "panadería"}, {}])
def test_E1106_si_se_saco_uno_facturado_pregunta_aunque_quede_uno_solo(args):
    store = _dos_de_la_panaderia(facturados={1})
    res = _correr("marcar_presupuesto", {**args, "estado": "desestimado"}, presupuesto=store)
    assert store.cambios == [], "descartar no tiene vuelta: no elige el chat"
    assert [c["numero"] for c in res.observation["candidatos"]] == [90], "el facturado no se ofrece"
    assert "Preguntale" in res.observation["result"]


@pytest.mark.parametrize("numero, cambios", [("1", []), ("2", [(2, "desestimado")])])
def test_E1106_el_numero_exacto_no_se_confunde_con_un_importe(numero, cambios):
    store = _PresupuestoFake(filas=[_presu(1, 1, "Kiosco", total="12000.00"),
                                    _presu(2, 2, "Panadería", total="11500.00")], facturados={1})
    res = _correr("marcar_presupuesto", {"presupuesto": numero, "estado": "desestimado"}, presupuesto=store)
    assert store.cambios == cambios
    assert cambios or res.observation == {"result": _MOTIVO}


@pytest.mark.parametrize("frase", ["87", "el de la panadería"])
def test_E1106_si_lo_nombrado_esta_facturado_dice_el_motivo(frase):
    store = _dos_de_la_panaderia(facturados={1, 2})
    res = _correr("marcar_presupuesto", {"presupuesto": frase, "estado": "desestimado"}, presupuesto=store)
    assert store.cambios == [] and res.observation == {"result": _MOTIVO}


def test_E1106_aprobar_un_facturado_sigue_igual():
    store = _dos_de_la_panaderia(facturados={1})
    _correr("marcar_presupuesto", {"presupuesto": "87", "estado": "aprobado"}, presupuesto=store)
    assert store.cambios == [(1, "aprobado")]


def test_E1106_la_factura_que_entra_al_escribir_tambien_dice_el_motivo():
    class _Carrera(_PresupuestoFake):
        def cambiar_estado(self, presupuesto_id, nuevo):
            from presupuesto_store import PresupuestoFacturado
            raise PresupuestoFacturado("pendiente", nuevo)

    store = _Carrera(filas=[_presu(1, 87, "Panadería")])
    res = _correr("marcar_presupuesto", {"presupuesto": "87", "estado": "desestimado"}, presupuesto=store)
    assert res.status == "ok" and res.observation == {"result": _MOTIVO}


# ── el aislamiento, con control ──────────────────────────────────────────────────────────────────

def test_el_store_se_construye_con_el_tenant_del_turno():
    """La barrera de aislamiento de este repo es el `cliente_id` fijado en el constructor. Un store
    compartido entre turnos anotaría el ingreso de un emprendedor en la caja de otro."""
    vistos = []

    def factory(cid):
        vistos.append(cid)
        return _CobroFake(cid)

    ex = tool_catalog.make_tool_executor(None, now_iso_provider=lambda: "2026-07-22T10:00:00",
                                         cobro_store_factory=factory)

    class _Otro(_Ctx):
        cliente_id = "tenant-b"

    ex("registrar_ingreso", {"monto": "1"}, _Ctx(), confirmed=False, idem_key="a")
    ex("registrar_ingreso", {"monto": "1"}, _Otro(), confirmed=False, idem_key="b")
    assert vistos == ["tenant-a", "tenant-b"]


@pytest.mark.parametrize("tool,args", [
    ("registrar_ingreso", {"monto": "1000"}),
    ("completar_ingreso", {"medio_pago": "efectivo"}),
    ("marcar_factura_cobrada", {}),
    ("marcar_presupuesto", {"presupuesto": "x", "estado": "aprobado"}),
])
def test_sin_store_cableado_degrada_a_error_y_no_explota(tool, args):
    """El control del control: si el composition root no inyecta la factory, la tool tiene que decir
    que no puede — nunca reventar el turno con un `AttributeError` sobre `None`."""
    res = _correr(tool, args)
    assert res.status == "error"


# ── la fecha dictada: lo que NO se entiende se dice ──────────────────────────────────────────────
#
# Medido contra el vivo el 2026-07-22: el gasto quedaba con fecha de HOY y nadie se enteraba —sin
# error, sin hueco, con el número prolijo. Coherente y falso.
#
# 🔴 El ejemplo de esta sección ERA «hace dos dias», y ya no sirve: **ahora se entiende bien** (mismo
# día, más tarde). Estos tests fijaban una LIMITACIÓN como si fuera la conducta deseada, así que al
# arreglar el resolvedor se pusieron rojos por la razón correcta. El ejemplo pasa a «hace un rato»,
# que no se resuelve a un día y no debería poder nunca: lo que se prueba acá es la CONDUCTA ante lo
# no entendido —avisar y no perder el registro—, no qué frases entra el parser.

def test_una_fecha_que_no_se_entiende_no_falla_y_queda_en_hoy():
    """Con card (hito 8), el ⚠️ va pegado al campo — no pierde el dictado por una fecha ambigua ni
    inventa una fecha distinta de hoy."""
    res = _correr("registrar_ingreso", {"monto": "5000", "fecha_raw": "hace un rato"}, cobro=_CobroFake())
    assert res.artifact.data["fecha"] == "2026-07-22", "cae a hoy, no a una fecha inventada"
    assert res.artifact.data["fecha_entendida"] is False
    assert res.artifact.data["fecha_dictada"] == "hace un rato"


def test_una_fecha_que_SI_se_entiende_no_marca_nada():
    """El control. Si el aviso saliera siempre, el copiloto preguntaría por la fecha en cada dictado
    y en dos días el emprendedor dejaría de leerlo — justo cuando importa."""
    res = _correr("registrar_ingreso", {"monto": "5000", "fecha_raw": "ayer"}, cobro=_CobroFake())
    assert res.artifact.data["fecha"] == "2026-07-21"
    assert res.artifact.data["fecha_entendida"] is True
    assert "OJO" not in res.observation["result"]


def test_sin_fecha_dictada_tampoco_avisa():
    """No dictar fecha no es un fallo de comprensión: hoy es lo correcto, no una suposición."""
    res = _correr("registrar_ingreso", {"monto": "5000"}, cobro=_CobroFake())
    assert "OJO" not in res.observation["result"]


def test_la_factura_cobrada_tambien_avisa():
    store = _CobroFake(impagas=list(_UNA_IMPAGA))
    res = _correr("marcar_factura_cobrada", {"factura": "42", "fecha_raw": "el martes pasado"},
                  cobro=store)
    assert len(store.cobros_de_factura) == 1
    assert "el martes pasado" in res.observation["result"]


# ── la guía es una proyección, no una lista a mano ───────────────────────────────────────────────

def test_la_guia_NO_promete_una_tool_que_no_existe():
    """🔴 El test que evita repetir el caso de Apps.

    La guía que bajó planificación prometía «facturale 80 mil a la panadería» y `emitir_factura` NO
    EXISTE — la guía se escribió a la vez que el hito que la haría cierta, y esa simultaneidad es la
    que la hace fácil de no ver. Acá una capacidad se publica sólo si su tool está viva.
    """
    # Contra el CATALOGO, no TOOL_INDEX: este test miraba la MISMA lista que el bug no movia,
    # asi que estaba verde mientras la guia publicaba una tool podada. Lo cazo un control vivo.
    ofrecidas = {s["function"]["name"] for s in tool_catalog.build_tool_catalog()}
    vivas = tool_catalog.capacidades_vivas()
    for cap in vivas["capacidades"]:
        assert cap["tool"] in ofrecidas, \
            f"la guía promete «{cap['ejemplos'][0]}» y {cap['tool']} no esta en el catalogo del agente"


def test_las_fechas_de_la_guia_son_las_MEDIDAS():
    """Una sola constante alimenta la guía, las descriptions y el aviso. Si la guía tuviera su propia
    lista, el DoD «los ejemplos coinciden con la tabla medida» dependería de que alguien lo revise —
    y funciona una vez."""
    vivas = tool_catalog.capacidades_vivas()
    assert vivas["fechas"]["entiendo"] == list(tool_catalog.FECHAS_QUE_ENTIENDO)
    assert "el lunes" not in vivas["fechas"]["entiendo"], \
        "«el lunes» NO lo entiende el resolvedor: prometerlo es el bug original"


def test_la_card_del_gasto_lleva_el_aviso_de_fecha():
    """El aviso se mudó del chat a la card: preguntarlo por chat costaba dos turnos y mandaba la
    respuesta al MISMO resolvedor que acababa de fallar."""
    ex = tool_catalog.make_tool_executor(None, now_iso_provider=lambda: "2026-07-22T10:00:00")
    r = ex("registrar_gasto", {"monto": "8000", "fecha_raw": "hace un rato"}, _Ctx(),
           confirmed=False, idem_key="tc-g")
    assert r.artifact.data["fecha_entendida"] is False
    assert r.artifact.data["fecha_dictada"] == "hace un rato"
    assert r.artifact.data["fecha"] == "2026-07-22", "cae a hoy, y la card lo muestra"
    assert "OJO" not in r.observation["result"], \
        "con card, el copiloto NO pregunta por chat: el ⚠️ va pegado al campo que lo arregla"


def test_el_gasto_con_fecha_ENTENDIDA_no_marca_nada():
    ex = tool_catalog.make_tool_executor(None, now_iso_provider=lambda: "2026-07-22T10:00:00")
    r = ex("registrar_gasto", {"monto": "8000", "fecha_raw": "ayer"}, _Ctx(),
           confirmed=False, idem_key="tc-g2")
    assert r.artifact.data["fecha_entendida"] is True
    assert r.artifact.data["fecha"] == "2026-07-21"


def test_la_card_del_ingreso_lleva_el_aviso_de_fecha():
    """Hito 8: `registrar_ingreso` ya tiene card, así que sigue el MISMO criterio que gasto — el ⚠️
    se muda del chat a la card. Antes de la card, éste era el caso que avisaba por chat porque no
    tenía dónde más pintarlo; ahora sí tiene."""
    res = _correr("registrar_ingreso", {"monto": "5000", "fecha_raw": "hace un rato"}, cobro=_CobroFake())
    assert res.artifact.data["fecha_entendida"] is False
    assert res.artifact.data["fecha_dictada"] == "hace un rato"
    assert "no ubiqué" not in res.observation["result"], \
        "con card, el copiloto NO pregunta por chat: el ⚠️ va pegado al campo que lo arregla"


# ── 'hace N ...': lo que el resolvedor entendia MAL sin protestar ──────────────────────────────

_AHORA_MIERCOLES = "2026-07-22T12:00:00+00:00"       # miercoles 22 de julio de 2026


def _reloj_fijo():
    return _AHORA_MIERCOLES


def test_hace_una_semana_ya_no_devuelve_el_lunes_de_ESTA_semana():
    """🔴 El caso que medi el 2026-07-22 y era el peor de todos: **un dato falso que no protesta**.

    Antes devolvia **2026-07-20** —el lunes de esta semana— y encima con `entendida=True`, asi que ni
    la card ni el chat mostraban el ⚠️. El emprendedor veia una fecha plausible y no tenia motivo para
    mirarla dos veces.

    La causa era la rama ancha 'esta semana' del resolvedor, que se tragaba CUALQUIER frase con la
    palabra «semana» que no matcheara antes.
    """
    fecha, entendida = tool_catalog._fecha_dictada("hace una semana", _reloj_fijo)

    assert str(fecha) == "2026-07-15", "siete dias antes del miercoles 22 es el miercoles 15"
    assert entendida is True
    # Control: que NO sea la respuesta vieja. Sin esto el test pasaria igual si alguien reintrodujera
    # la rama ancha y por casualidad diera la misma fecha.
    assert str(fecha) != "2026-07-20", "volvio a caer en el lunes de esta semana"


def test_hace_N_dias_semanas_y_meses():
    """La familia completa, en digitos y en palabras — las dos formas se dictan igual de seguido."""
    casos = {"hace tres dias": "2026-07-19", "hace 3 dias": "2026-07-19",
             "hace 2 semanas": "2026-07-08", "hace un mes": "2026-06-22"}
    for dictado, esperado in casos.items():
        fecha, entendida = tool_catalog._fecha_dictada(dictado, _reloj_fijo)
        assert str(fecha) == esperado, f"{dictado!r} dio {fecha}, se esperaba {esperado}"
        assert entendida is True, f"{dictado!r} se entendio pero quedo marcado como dudoso"


def test_un_hace_QUE_NO_SE_ENTIENDE_avisa__en_vez_de_inventar():
    """🔴 La otra mitad del arreglo, y la que importa cuando aparezca una forma que nadie previo.

    «hace un rato» no se puede resolver a un dia, y esta bien que no se resuelva. Lo que NO puede
    pasar es que caiga en 'esta semana' y salga con `entendida=True`: **un fallo honesto se corrige en
    la card; uno silencioso queda en la base**.
    """
    for dictado in ("hace un rato", "hace bastante", "hace 2 quincenas"):
        fecha, entendida = tool_catalog._fecha_dictada(dictado, _reloj_fijo)
        assert entendida is False, f"{dictado!r} salio como entendido y no lo es"
        assert str(fecha) == "2026-07-22", "sin entender, la fecha cae en hoy"


def test_lo_que_YA_andaba_sigue_andando():
    """Control de no-regresion: el fail-closed nuevo corta por «hace», y estas frases no lo llevan."""
    for dictado, esperado in {"hoy": "2026-07-22", "ayer": "2026-07-21", "anteayer": "2026-07-20",
                              "la semana pasada": "2026-07-13", "el mes pasado": "2026-06-01",
                              "a principios de mes": "2026-07-01",
                              "el 5 de julio": "2026-07-05"}.items():
        fecha, entendida = tool_catalog._fecha_dictada(dictado, _reloj_fijo)
        assert (str(fecha), entendida) == (esperado, True), f"{dictado!r} se rompio: {fecha}/{entendida}"


def test_las_formas_que_PUBLICAMOS_son_las_que_entendemos():
    """`FECHAS_QUE_ENTIENDO` viaja en el schema de las tools: es lo que el LLM lee y le repite al
    emprendedor. Publicar una forma que el resolvedor no entiende es prometer algo que falla — y el
    aviso de fecha usa esta MISMA lista para decir «decilo asi». Si divergen, la ayuda miente."""
    for forma in tool_catalog.FECHAS_QUE_ENTIENDO:
        _fecha, entendida = tool_catalog._fecha_dictada(forma, _reloj_fijo)
        assert entendida is True, f"publicamos {forma!r} pero el resolvedor no la entiende"


def test_N20_las_ramas_ambiguas_no_le_pasan_al_modelo_el_total_crudo():
    """Con 2 candidatos la observation lleva `candidatos[].total/saldo`: crudo («50000.0000») el LLM lo escribe en
    inglés («$50,000.00») y, ya en el historial, lo contagia a las respuestas siguientes (medido en prod 2026-11-02:
    3/3 borradores de la sesión). Formateado, no hay crudo que reescribir."""
    import re
    crudo = re.compile(r"(?<![\d.$])\d{4,}\.\d{2,}")
    p = _PresupuestoFake(filas=[_presu(1, 41, "Panadería", total="50000.0000"),
                                _presu(2, 42, "Panadería", total="70000.0000")])
    r = _correr("marcar_presupuesto", {"presupuesto": "panadería", "estado": "aprobado"}, presupuesto=p)
    assert [c["total"] for c in r.observation["candidatos"]] == ["$50.000", "$70.000"]
    store = _CobroFake(impagas=[
        {"id": 10, "nro": "0001-00000042", "receptor_nombre": "Panadería", "saldo": "50000.00"},
        {"id": 11, "nro": "0001-00000043", "receptor_nombre": "Panadería", "saldo": "70000.00"}])
    c = _correr("marcar_factura_cobrada", {"factura": "panadería"}, cobro=store)
    assert [x["saldo"] for x in c.observation["candidatos"]] == ["$50.000", "$70.000"]
    # control positivo del patrón: el crudo que se evita SÍ lo caza
    assert crudo.search("50000.0000") and not crudo.search(str(r.observation) + str(c.observation))

def test_N21_registrar_gasto_dice_el_monto_formateado_no_el_crudo():
    res = _correr("registrar_gasto", {"monto": "50000", "categoria": "otros"})
    assert "$50.000" in res.observation["result"]
    assert "50000" not in res.observation["result"]


# ── SM-N21 (opción C): `reply_literal` en las tools que MUEVEN PLATA ─────────────────────────────

def _con_flag(monkeypatch, valor="1"):
    monkeypatch.setenv("UC_REPLY_LITERAL", valor)


def _cinco_que_mueven_plata():
    """(nombre, resultado) de las tools de este archivo que escriben/confirman un monto."""
    cobro = _CobroFake()
    cobro.registrar_suelto(monto="85000", idem_key="seed-1")
    return [
        ("registrar_gasto", _correr("registrar_gasto", {"monto": "50000", "categoria": "otros"})),
        ("registrar_ingreso", _correr("registrar_ingreso", {"monto": "85000"}, cobro=_CobroFake())),
        ("completar_ingreso", _correr("completar_ingreso", {"cliente": "Panadería"}, cobro=cobro)),
        ("marcar_factura_cobrada", _correr("marcar_factura_cobrada", {"factura": "panadería"},
                                           cobro=_CobroFake(impagas=list(_UNA_IMPAGA)))),
        ("marcar_presupuesto", _correr(
            "marcar_presupuesto", {"presupuesto": "panadería", "estado": "aprobado"},
            presupuesto=_PresupuestoFake(filas=[_presu(1, "P-0001", "Panadería Los Tilos",
                                                       total="50000.0000")]))),
    ]


def test_N21_con_el_flag_las_que_mueven_plata_dejan_el_texto_exacto_y_formateado():
    import os
    import re
    crudo = re.compile(r"(?<![\d.$-])\d{4,}\.\d{2,}|\$\s?\d{4,}(?![.\d])|(?<![\d-])(?:50|85)000")
    os.environ["UC_REPLY_LITERAL"] = "1"
    try:
        for nombre, res in _cinco_que_mueven_plata():
            lit = res.observation.get("reply_literal")
            assert isinstance(lit, str) and lit.strip(), f"{nombre}: no dejó reply_literal"
            assert "$" in lit, f"{nombre}: el literal no lleva el importe"
            assert not crudo.search(lit), f"{nombre}: crudo en el literal: {lit!r}"
            assert "decile" not in lit.lower() and "no digas" not in lit.lower(), \
                f"{nombre}: el literal es para el USUARIO, no una consigna al modelo: {lit!r}"
    finally:
        os.environ.pop("UC_REPLY_LITERAL", None)


def test_N21_sin_el_flag_ninguna_deja_reply_literal():
    for nombre, res in _cinco_que_mueven_plata():
        assert "reply_literal" not in res.observation, f"{nombre}: flag apagado y dejó literal"


def test_N21_NEGATIVO_las_que_no_mueven_plata_siguen_redactando_libres_aun_con_el_flag(monkeypatch):
    """Sin esta mitad, «apliqué C» y «apliqué B de más» salen igual de verdes: el flag prendido NO puede
    tocar candidatos (el usuario elige), duplicado (pregunta abierta) ni consultas."""
    _con_flag(monkeypatch)
    p = _PresupuestoFake(filas=[_presu(1, 41, "Panadería", total="50000.0000"),
                                _presu(2, 42, "Panadería", total="70000.0000")])
    amb_p = _correr("marcar_presupuesto", {"presupuesto": "panadería", "estado": "aprobado"}, presupuesto=p)
    amb_c = _correr("marcar_factura_cobrada", {"factura": "panadería"}, cobro=_CobroFake(impagas=[
        {"id": 10, "nro": "0001-00000042", "receptor_nombre": "Panadería", "saldo": "50000.00"},
        {"id": 11, "nro": "0001-00000043", "receptor_nombre": "Panadería", "saldo": "70000.00"}]))
    dup = _correr("registrar_ingreso", {"monto": "85000", "cliente": "Panadería"}, cobro=_CobroFake(
        duplicado={"id": 7, "monto": "85000.00", "fecha": "2026-07-20", "origen": "mercadopago",
                   "cliente_nombre": "Panadería"}))
    cli = _correr("registrar_cliente", {"nombre": "Panadería Nueva"})
    for etiqueta, res in (("candidatos presupuesto", amb_p), ("candidatos cobro", amb_c),
                          ("duplicado de ingreso", dup), ("registrar_cliente", cli)):
        assert "reply_literal" not in res.observation, f"{etiqueta}: B aplicado de más"
