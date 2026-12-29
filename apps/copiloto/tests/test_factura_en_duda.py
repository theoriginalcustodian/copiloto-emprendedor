"""E1.43: una factura que quedó en duda no se emite dos veces, y se dice por qué no salió.

Con Temporal y activities reales, el ARCA simulado de `test_dos_notas_de_credito` y, para los dos
ambientes, la base real de `test_afip_libro_por_ambiente`.
"""
from __future__ import annotations

import asyncio
import uuid
from datetime import date, timedelta
from types import SimpleNamespace

import pytest
from temporalio import activity
from temporalio.exceptions import ApplicationError
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

import afip_factura_activities as act
from afip_comprobante_store import ComprobanteDeOtroPedido
from afip_factura_workflow import FacturaWorkflow
from afip_gateway import ErrorAfip
from gasto_store import hoy_del_negocio
from test_afip_libro_por_ambiente import m  # noqa: F401 - fixture
from test_afip_stores_integracion import limpiar, tenant_a, tenant_b  # noqa: F401 - fixtures
from test_dos_notas_de_credito import CUIT, FACTURA, emitir, factura, mundo  # noqa: F401 - fixture

PERFIL = {"cuit": CUIT, "razon_social": "P", "condicion_iva": "monotributo", "domicilio_comercial": "D 1",
          "ingresos_brutos": "1", "punto_venta": 1, "inicio_actividades": "2020-01-01"}
HOY = hoy_del_negocio()


def afip(d: date) -> int:
    return int(d.strftime("%Y%m%d"))


async def facturar(cid="t", *, fecha=HOY, sin_documento=False, emision=act.emitir_comprobante,
                   otra_venta=None):
    """`otra_venta`: la factura TIENE que frenar por repetida; se llama con ella frenada y se dice que sí."""
    @activity.defn(name="cargar_contexto_factura")
    async def contexto(*a) -> dict:
        return {"tiene_certificado": True, "perfil": PERFIL}

    @activity.defn(name="generar_pdf_comprobante")
    async def pdf(*a) -> dict:
        return {}

    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue="e143", workflows=[FacturaWorkflow],
                          activities=[contexto, pdf, emision, act.reservar_numero_comprobante,
                                      act.buscar_emision_registrada]):
            i = uuid.uuid4().hex
            h = await env.client.start_workflow(FacturaWorkflow.run, args=[cid, CUIT, i], id=i, task_queue="e143")
            await h.signal("cargar_cliente", {"nombre": "", "tipo_doc": 99, "nro_doc": "0"} if sin_documento
                           else {"nombre": "X", "tipo_doc": 96, "nro_doc": "30111222"})
            await h.signal("cargar_datos_venta",
                           {"fecha": fecha.isoformat(), "concepto": 1, "condicion_venta": "contado"})
            await h.signal("agregar_item", {"descripcion": "a", "cantidad": "1", "precio_unitario": "100"})
            for _ in range(200):
                e = await h.query("estado")
                if e["estado"] == "esperando_confirmacion":
                    break
                await asyncio.sleep(0.02)
            else:
                raise AssertionError(e)
            await h.signal("confirmar", e["token_confirmacion"])
            if otra_venta:
                for _ in range(500):
                    e = await h.query("estado")
                    if e["repetida"] or e["terminado"]:
                        break
                    await asyncio.sleep(0.02)
                assert e["motivo_codigo"] == "factura_repetida" and e["repetida"], e
                otra_venta()
                await h.signal("confirmar", e["repetida"]["token"])
            return await asyncio.wait_for(h.result(), 30)


def facturas(arca):
    return sorted(n for (_, t, n) in arca.comprobantes if t == FACTURA)


def perder_y_caer(arca):
    """ARCA autoriza, la respuesta se pierde y deja de contestar. Devuelve cómo levantarlo."""
    original = arca.createVoucher

    def cv(data):
        original(data)
        arca.caida = 99
        raise Exception("read timeout")
    arca.createVoucher = cv

    def levantar():
        arca.createVoucher, arca.caida = original, 0
    return levantar


def en_duda(arca, fecha, **campos):
    """La que ARCA autorizó y Odobi nunca supo."""
    arca.perder = 1
    with pytest.raises(ErrorAfip):
        emitir({**factura(), "CbteFch": afip(fecha), **campos}, "perdida", intentos=1)


@pytest.mark.asyncio
async def test_a_la_que_quedo_en_duda_se_recupera_al_cargarla_de_nuevo(mundo):
    arca, _, _ = mundo
    levantar = perder_y_caer(arca)
    e = await facturar()
    assert (e["estado"], e["motivo_codigo"]) == ("rechazada", "emision_sin_confirmar")
    assert e["motivo"] == ("ARCA no nos confirmó la factura. Cargala de nuevo con el mismo cliente e importe: "
                           "si ya salió, la recuperamos y no se emite otra.")
    levantar()

    e = await facturar()
    assert (e["estado"], e["resultado"]["cae"], facturas(arca)) == ("entregada", "CAE11-1", [1])
    frenada = []                            # la primera ya está en el libro: una igual se pregunta
    e = await facturar(otra_venta=lambda: frenada.append(facturas(arca)))
    assert frenada == [[1]]
    assert (e["estado"], facturas(arca)) == ("entregada", [1, 2])


@pytest.mark.asyncio
@pytest.mark.parametrize("de,a", [(-1, 0), (-10, 10)], ids=["al-dia-siguiente", "veinte-dias"])
async def test_b_i_con_otra_fecha_se_registra_y_se_avisa(mundo, de, a):
    arca, libro, _ = mundo
    en_duda(arca, HOY + timedelta(days=de))

    e = await facturar(fecha=HOY + timedelta(days=a))
    assert (e["estado"], e["motivo_codigo"]) == ("rechazada", "factura_recuperada")
    assert f"1-1 del {HOY + timedelta(days=de):%d/%m/%Y}" in e["motivo"]
    assert facturas(arca) == [1] and len(libro.filas) == 1
    frenada = []
    e = await facturar(fecha=HOY + timedelta(days=a), otra_venta=lambda: frenada.append(facturas(arca)))
    assert frenada == [[1]]
    assert (e["estado"], facturas(arca)) == ("entregada", [1, 2])


@pytest.mark.asyncio
@pytest.mark.parametrize("falla,codigo", [("caida", "emision_no_iniciada"), ("rechazo", "rechazo_afip")])
async def test_c_el_motivo_dice_que_paso(mundo, falla, codigo):
    arca, _, _ = mundo
    if falla == "caida":
        arca.caida = 99
    else:
        arca.rechazo = "(10048) El importe no cierra"
    e = await facturar()
    assert (e["estado"], e["motivo_codigo"], facturas(arca)) == ("rechazada", codigo, [])
    assert "Activity" not in e["motivo"]
    assert falla == "caida" or "no cierra" in e["motivo"]


def test_d_otro_sistema_en_el_mismo_punto_de_venta_no_frena(mundo):
    arca, _, _ = mundo
    for n in range(1, 60):
        arca.cargar(FACTURA, n, DocNro=1, CbteFch="20261220")
    assert emitir(factura(), "f")["nro"] == 60
    assert arca.consultas <= act.MAX_SIN_REGISTRAR


@pytest.mark.asyncio
@pytest.mark.parametrize("sin_documento", [False, True], ids=["otra-fecha", "sin-documento"])
async def test_e_si_se_corta_despues_de_registrar_la_recuperada_avisa_igual(mundo, sin_documento):
    arca, libro, _ = mundo
    if sin_documento:
        en_duda(arca, HOY, DocTipo=99, DocNro=0)
    else:
        en_duda(arca, HOY - timedelta(days=1))
    intentos = []

    @activity.defn(name="emitir_comprobante")
    async def emision(*a) -> dict:
        intentos.append(1)
        try:
            return await act.emitir_comprobante(*a)
        except ApplicationError:
            if len(intentos) == 1:
                raise RuntimeError("se cayó el proceso") from None
            raise

    e = await facturar(emision=emision, sin_documento=sin_documento)
    assert (e["motivo_codigo"], len(intentos), facturas(arca)) == ("factura_recuperada", 2, [1])
    assert len(libro.filas) == 1


def test_g_varias_ajenas_iguales_no_se_toman(mundo):
    arca, _, _ = mundo
    for n in range(1, 6):
        arca.cargar(FACTURA, n, DocTipo=99, DocNro=0, CbteFch="20261220")
    r = emitir({**factura(), "DocTipo": 99, "DocNro": 0}, "f")
    assert (r["duplicado"], r["nro"]) == (False, 6)


def test_g_una_igual_de_hace_dos_meses_no_se_toma(mundo):
    arca, _, _ = mundo
    arca.cargar(FACTURA, 1, CbteFch="20261020")
    r = emitir(factura(), "f")
    assert (r["duplicado"], r["nro"]) == (False, 2)


@pytest.mark.asyncio
async def test_h_sin_documento_se_avisa_aunque_la_fecha_sea_la_misma(mundo):
    arca, _, _ = mundo
    en_duda(arca, HOY, DocTipo=99, DocNro=0)
    e = await facturar(sin_documento=True)
    assert (e["motivo_codigo"], facturas(arca)) == ("factura_recuperada", [1])
    frenada = []
    e = await facturar(sin_documento=True, otra_venta=lambda: frenada.append(facturas(arca)))
    assert frenada == [[1]]
    assert (e["estado"], facturas(arca)) == ("entregada", [1, 2])


def test_j_dos_ventas_iguales_a_la_vez_terminan_siendo_dos(mundo):
    """La segunda se carga mientras la primera reintenta: toma la que salió, y la primera emite otra."""
    arca, libro, _ = mundo
    arca.perder = 1
    with pytest.raises(ErrorAfip):
        act._emitir_sync("t", CUIT, factura(), "A", "A", "x", 1)

    b = act._emitir_sync("t", CUIT, factura(), "B", "B", "x", 2)
    a = act._emitir_sync("t", CUIT, factura(), "A", "A", "x", 1)

    assert (a["nro"], b["nro"], facturas(arca), len(libro.filas)) == (2, 1, [1, 2], 2)


# -- los dos ambientes: base real ----------------------------------------------------------------

@pytest.mark.parametrize("viejas", [False, True], ids=["con-ambiente", "sin-saber"])
def test_k_los_numeros_de_homologacion_no_tapan_la_que_quedo_en_duda(m, viejas):
    for i in (1, 2, 3):
        if viejas:
            m.fila_vieja(i, f"HOMO-{i}", clave=f"h{i}")
        else:
            m.emitir(factura(i), f"h{i}", "dev")
    m.arca["prod"].perder = 1
    with pytest.raises(ErrorAfip):
        m.emitir(factura(), "perdida")

    r = m.emitir(factura(), "de-nuevo")

    assert (r["duplicado"], r["cae"], facturas(m.arca["prod"])) == (True, "CAE11-1", [1])
    assert m.filas()[3][:5] == (FACTURA, 1, "prod", "CAE11-1", "de-nuevo")


def test_l_la_que_quedo_en_duda_en_un_ambiente_no_frena_ni_se_toma_en_el_otro(m):
    m.arca["dev"].perder = 1
    with pytest.raises(ErrorAfip):
        m.emitir(factura(), "perdida", "dev")
    assert (r := m.emitir(factura(), "real"))["duplicado"] is False and r["cae"] == "CAE11-1"
    r = m.emitir(factura(), "de-nuevo", "dev")
    assert (r["duplicado"], r["nro"]) == (True, 1)
    assert [f[2] for f in m.filas()] == ["prod", "dev"]
    assert [len(a.comprobantes) for a in m.arca.values()] == [1, 1]


@pytest.mark.parametrize("ambiente", ["prod", None], ids=["con-ambiente", "sin-saber"])
def test_m_muchas_facturas_propias_no_frenan_ni_se_confunden(m, ambiente):
    """Con ambiente no se pregunta por ninguna; las viejas se comprueban por su CAE, 30 como máximo."""
    for n in range(1, 41):
        m.arca["prod"].cargar(FACTURA, n, CodAutorizacion=f"REAL-{n}", CbteFch="20261220")
        m.fila_vieja(n, f"REAL-{n}", ambiente=ambiente)
    m.arca["prod"].consultas = 0
    r = m.emitir(factura(), "otra-venta")
    assert (r["duplicado"], r["nro"], len(m.filas())) == (False, 41, 41)
    assert m.arca["prod"].consultas == (0 if ambiente else act.MAX_SIN_REGISTRAR)


def test_j_dos_ventas_iguales_a_la_vez_terminan_siendo_dos_tambien_en_la_base(m):
    m.arca["prod"].perder = 1
    with pytest.raises(ErrorAfip):
        act._emitir_sync(m.cid, CUIT, factura(), "A", "A", "x", {"nro": 1, "ambiente": "prod"})
    b = act._emitir_sync(m.cid, CUIT, factura(), "B", "B", "x", {"nro": 2, "ambiente": "prod"})
    a = act._emitir_sync(m.cid, CUIT, factura(), "A", "A", "x", {"nro": 1, "ambiente": "prod"})
    assert (a["nro"], b["nro"], facturas(m.arca["prod"]), len(m.filas())) == (2, 1, [1, 2], 2)


def test_n_dos_pedidos_no_se_quedan_con_la_misma_factura(m, monkeypatch):
    """Los dos la encuentran a la vez; el otro la registra justo antes que éste."""
    m.arca["prod"].cargar(FACTURA, 1, CbteFch="20261220")
    reserva = {"nro": 2, "ambiente": "prod"}
    registrar = m.libro.registrar

    def llega_segundo(**kw):
        monkeypatch.setattr(m.libro, "registrar", registrar)
        registrar(**{**kw, "idem_key": "B"})
        return registrar(**kw)
    monkeypatch.setattr(m.libro, "registrar", llega_segundo)

    with pytest.raises(ComprobanteDeOtroPedido):
        act._emitir_sync(m.cid, CUIT, factura(), "A", "A", "x", reserva)
    assert act._emitir_sync(m.cid, CUIT, factura(), "A", "A", "x", reserva)["nro"] == 2
    assert [(f[1], f[4]) for f in m.filas()] == [(1, "B"), (2, "A")]


def test_o_demasiadas_desde_el_numero_reservado_frenan(mundo):
    """Entre la reserva y la emisión no pueden aparecer 40: no se sabe si alguna es de este pedido."""
    arca, _, _ = mundo
    for n in range(1, 41):
        arca.cargar(FACTURA, n, DocNro=1, CbteFch="20261220")
    with pytest.raises(ApplicationError) as exc:
        act._emitir_sync("t", CUIT, factura(), "k", "k", "x", 1)
    assert exc.value.type == "ComprobantePorRevisar" and len(facturas(arca)) == 40


# -- E1.141: el número que se pidió queda anotado y se pregunta por ése -----------------------------

@pytest.mark.parametrize("ajenas", [0, 29, 30, 400])
@pytest.mark.parametrize("dias", [0, 25, 120])
def test_E1141_se_recupera_sin_importar_cuantas_hubo_despues_ni_cuanto_hace(m, ajenas, dias):
    arca = m.arca["prod"]
    arca.perder = 1
    with pytest.raises(ErrorAfip):
        m.emitir({**factura(), "CbteFch": afip(HOY - timedelta(days=dias))}, "perdida")
    for n in range(2, ajenas + 2):
        arca.cargar(FACTURA, n, DocNro=1, CbteFch=str(afip(HOY)))
    antes, arca.consultas = facturas(arca), 0

    try:
        assert m.emitir({**factura(), "CbteFch": afip(HOY)}, "de-nuevo")["nro"] == 1
    except ApplicationError as exc:         # con otra fecha se registra y se avisa
        assert dias and exc.type == "FacturaRecuperada"

    assert facturas(arca) == antes and arca.consultas == 1
    assert [(f[1], f[4]) for f in m.filas()] == [(1, "de-nuevo")]


def test_E1141_si_el_numero_lo_tiene_otra_factura_la_pedida_no_salio(m):
    arca = m.arca["prod"]
    original = arca.createVoucher

    def otro_llega_primero(data):
        arca.createVoucher = original
        arca.cargar(FACTURA, 1, DocNro=1)
        raise Exception("read timeout")
    arca.createVoucher = otro_llega_primero
    with pytest.raises(ErrorAfip):
        m.emitir(factura(), "perdida")
    r = m.emitir(factura(), "de-nuevo")
    assert (r["duplicado"], r["nro"], facturas(arca)) == (False, 2, [1, 2])


@pytest.mark.parametrize("ocupado", [False, True], ids=["rechazo", "numero-ocupado"])
@pytest.mark.parametrize("campos", [{}, {"DocTipo": 99, "DocNro": 0}], ids=["con-documento", "sin-documento"])
@pytest.mark.parametrize("cuantas,dias", [(2, 0), (1, 25)])
def test_E1141_un_pedido_rechazado_no_hace_tomar_la_factura_de_otro_sistema(m, ocupado, campos, cuantas, dias):
    arca, original = m.arca["prod"], m.arca["prod"].createVoucher
    fecha = str(afip(HOY - timedelta(days=dias)))

    def rechazar(data):
        if ocupado:
            arca.cargar(FACTURA, 1, CbteFch=fecha, **campos)
            return original(data)
        raise Exception("(10048) El importe no cierra")
    arca.createVoucher = rechazar
    with pytest.raises((ApplicationError, ErrorAfip)):
        m.emitir({**factura(), **campos}, "rechazada")
    arca.createVoucher = original
    for n in range(1, cuantas + 1):
        arca.cargar(FACTURA, n, CbteFch=fecha, **campos)

    r = m.emitir({**factura(), "CbteFch": afip(HOY), **campos}, "de-nuevo")
    assert (r["duplicado"], r["nro"]) == (False, cuantas + 1)


def test_E1141_un_rechazo_no_tapa_al_intento_que_quedo_sin_respuesta(m):
    """El primer pedido llega tarde; el segundo, con el mismo número, se rechaza porque ya salió."""
    arca, original, demorado = m.arca["prod"], m.arca["prod"].createVoucher, []

    def primero_se_demora(data):
        if not demorado:
            demorado.append(dict(data))
            raise Exception("read timeout")
        original(demorado[0])
        return original(data)
    arca.createVoucher = primero_se_demora
    for _ in range(2):
        with pytest.raises(ErrorAfip):
            act._emitir_sync(m.cid, CUIT, factura(), "A", "A", "x", {"nro": 1, "ambiente": "prod"})
    for n in range(2, 42):
        arca.cargar(FACTURA, n, DocNro=1)
    assert m.emitir(factura(), "B")["nro"] == 1


def test_E1141_si_no_se_puede_anotar_el_rechazo_se_contesta_el_rechazo(m, monkeypatch):
    m.arca["prod"].rechazo = "(10048) El importe no cierra"
    anotar = m.libro.anotar_pedido

    def falla(*, rechazado=False, **kw):
        if rechazado:
            raise RuntimeError("base caída")
        anotar(**kw)
    monkeypatch.setattr(m.libro, "anotar_pedido", falla)
    with pytest.raises(ApplicationError) as exc:
        m.emitir(factura(), "k")
    assert exc.value.type == "RechazoAfip"


def test_E1141_sin_poder_anotar_no_se_le_pide_nada_a_arca(m, monkeypatch):
    def falla(**kw):
        raise RuntimeError("base caída")
    monkeypatch.setattr(m.libro, "anotar_pedido", falla)
    with pytest.raises(RuntimeError):
        m.emitir(factura(), "k")
    assert facturas(m.arca["prod"]) == []


def test_E1141_adversarial_el_pedido_de_otra_cuenta_ambiente_cliente_o_importe_no_cuenta(
        conn_de_tenant, tenant_a, tenant_b):
    from afip_comprobante_store import AfipComprobanteStore
    venta = {"cuit": CUIT, "tipo_cbte": FACTURA, "punto_venta": 1, "ambiente": "prod", "doc_tipo": 96,
             "doc_nro": "30111222", "total": 100.0}
    a, b = (AfipComprobanteStore(conn_de_tenant(t), t) for t in (tenant_a, tenant_b))
    a.anotar_pedido(nro=7, **venta)
    a.anotar_pedido(nro=7, **venta)
    a.anotar_pedido(nro=3, **{**venta, "doc_nro": 30111222, "total": "100"})
    assert a.nros_pedidos(**venta) == [3, 7]
    assert b.nros_pedidos(**venta) == []
    sobre_la_de_a = AfipComprobanteStore(conn_de_tenant(tenant_a), tenant_b)    # sin RLS que lo tape
    assert sobre_la_de_a.nros_pedidos(**venta) == []
    for otro in ({"ambiente": "dev"}, {"doc_nro": "1"}, {"total": 100.01}, {"punto_venta": 2}, {"tipo_cbte": 6},
                 {"cuit": "20222222223"}, {"doc_tipo": 80}):
        assert a.nros_pedidos(**{**venta, **otro}) == [], otro


@pytest.mark.parametrize("sin_ambiente", [False, True], ids=["fila-con-ambiente", "fila-sin-ambiente"])
def test_E1141_un_numero_pedido_que_ya_esta_en_el_libro_no_se_vuelve_a_tomar(m, conn_de_tenant, sin_ambiente):
    arca = m.arca["prod"]
    m.emitir(factura(), "primera")
    if sin_ambiente:        # una fila que no dice su ambiente: la reconoce el CAE, no el filtro del pedido
        with conn_de_tenant(m.cid)().cursor() as cur:
            cur.execute("UPDATE uc_factory.afip_comprobantes SET ambiente=NULL WHERE cliente_id=%s", (m.cid,))
    arca.consultas = 0

    r = m.emitir(factura(), "segunda")

    assert (r["duplicado"], r["nro"], facturas(arca)) == (False, 2, [1, 2])
    if not sin_ambiente:    # con la fila en el libro no hay nada que preguntarle a ARCA
        assert arca.consultas == 0


@pytest.mark.parametrize("campos", [{"DocNro": 1}, {"ImpTotal": 7.0}, {"DocTipo": 80}])
def test_E1144_un_solo_dato_distinto_no_es_la_pedida(m, campos):
    arca, original = m.arca["prod"], m.arca["prod"].createVoucher

    def otro_llega_primero(data):
        arca.createVoucher = original
        arca.cargar(FACTURA, 1, **campos)
        raise Exception("read timeout")
    arca.createVoucher = otro_llega_primero
    with pytest.raises(ErrorAfip):
        m.emitir(factura(), "perdida")
    r = m.emitir(factura(), "de-nuevo")
    assert (r["duplicado"], r["nro"], facturas(arca)) == (False, 2, [1, 2])


def _perdida_y_40_ajenas(m):
    arca = m.arca["prod"]
    arca.perder = 1
    with pytest.raises(ErrorAfip):
        m.emitir(factura(), "perdida")
    for n in range(2, 42):
        arca.cargar(FACTURA, n, DocNro=1)
    return arca


def test_E1144_si_arca_contesta_sin_cae_por_el_numero_pedido_no_se_emite(m):
    arca = _perdida_y_40_ajenas(m)
    leer = arca.getVoucherInfo
    arca.getVoucherInfo = lambda n, pv, t: {} if n == 1 else leer(n, pv, t)
    with pytest.raises(RuntimeError, match="no devolvió el comprobante"):
        m.emitir(factura(), "de-nuevo")
    assert len(facturas(arca)) == 41


def test_E1144_el_mismo_numero_de_homologacion_no_tapa_al_pedido(m):
    m.emitir(factura(), "prueba", "dev")
    m.activo = "prod"
    arca = _perdida_y_40_ajenas(m)
    assert m.emitir(factura(), "de-nuevo")["nro"] == 1
    assert len(facturas(arca)) == 41


def test_E1144_numero_ocupado_sin_poder_consultar_el_ultimo_no_toma_la_ajena(m):
    arca, original = m.arca["prod"], m.arca["prod"].createVoucher

    def ocupado_y_se_cae(data):
        arca.cargar(FACTURA, 1, CbteFch=str(afip(HOY)))
        try:
            return original(data)
        finally:
            arca.caida = 1
    arca.createVoucher = ocupado_y_se_cae
    with pytest.raises(ErrorAfip):          # reintentable: no es un rechazo de negocio
        m.emitir(factura(), "ocupada")
    arca.createVoucher, arca.caida = original, 0
    arca.cargar(FACTURA, 2, CbteFch=str(afip(HOY)))

    r = m.emitir(factura(), "de-nuevo")
    assert (r["duplicado"], r["nro"]) == (False, 3)


def test_E1144_un_intento_que_vence_mientras_anota_no_pide_ni_toma_la_ajena(m, monkeypatch):
    arca, anotar, reloj = m.arca["prod"], m.libro.anotar_pedido, [0.0]
    monkeypatch.setattr(act, "time", SimpleNamespace(monotonic=lambda: reloj[0]))

    def demora(**kw):
        anotar(**kw)
        reloj[0] = 100.0
    monkeypatch.setattr(m.libro, "anotar_pedido", demora)
    with pytest.raises(RuntimeError, match="se terminó el tiempo"):
        act._emitir_sync(m.cid, CUIT, factura(), "a", "a", "x", {"nro": 1, "ambiente": "prod"}, 50.0)
    assert facturas(arca) == []
    for n in (1, 2):
        arca.cargar(FACTURA, n, CbteFch=str(afip(HOY)))

    r = m.emitir(factura(), "de-nuevo")
    assert (r["duplicado"], r["nro"]) == (False, 3)


def test_E1144_un_intento_que_vence_despues_de_emitir_queda_en_duda_y_se_recupera(m, monkeypatch):
    """Acá la factura SÍ salió: anotar que no salió haría emitir otra."""
    arca, original, reloj = m.arca["prod"], m.arca["prod"].createVoucher, [0.0]
    monkeypatch.setattr(act, "time", SimpleNamespace(monotonic=lambda: reloj[0]))

    def autoriza_y_demora(data):
        res = original(data)
        reloj[0] = 100.0
        return res
    arca.createVoucher = autoriza_y_demora
    with pytest.raises(RuntimeError, match="se terminó el tiempo"):
        act._emitir_sync(m.cid, CUIT, factura(), "a", "a", "x", {"nro": 1, "ambiente": "prod"}, 50.0)
    arca.createVoucher = original
    for n in range(2, 42):
        arca.cargar(FACTURA, n, DocNro=1)

    assert m.emitir(factura(), "de-nuevo")["nro"] == 1
    assert len(facturas(arca)) == 41
