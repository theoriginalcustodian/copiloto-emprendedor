"""E1.174: de un mismo presupuesto no salen dos facturas, aunque se cancele, venza o cambie en el medio.

Workflow y activities reales, la base real y el ARCA simulado de `test_dos_notas_de_credito`.
"""
from __future__ import annotations

import asyncio
from datetime import timedelta
from types import SimpleNamespace

import httpx
import pytest
from temporalio.exceptions import ApplicationError
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

import afip_factura_activities as act
import web
from afip_comprobante_store import AfipComprobanteStore, operacion_de
from afip_factura_workflow import FacturaWorkflow
from afip_gateway import AfipGateway, ErrorAfip, NumeroOcupado
from test_afip_libro_por_ambiente import m  # noqa: F401 - fixture
from test_afip_stores_integracion import limpiar, tenant_a, tenant_b  # noqa: F401 - fixtures
from test_dos_notas_de_credito import CUIT, FACTURA, Arca, factura, nota
from test_factura_en_duda import HOY, afip, facturas, perder_y_caer
from test_factura_repetida import Borrador, contexto, pdf
from test_presupuestos_web import _BODY, _app_real
from test_refacturar_presupuesto import anular, credencial, libre  # noqa: F401 - fixture

CARGA = {"fecha": HOY.isoformat(), "concepto": 1, "condicion_venta": "contado"}
OTRO_CUIT = "20222222223"


# -- La tabla del encargo, por el camino de la app ---------------------------------------------------

def _con_presupuesto(m, conn_de_tenant, guion):  # noqa: F811
    async def correr():
        async with await WorkflowEnvironment.start_time_skipping() as env:
            async with Worker(env.client, task_queue="e174", workflows=[FacturaWorkflow],
                              activities=[contexto, pdf, act.emitir_comprobante, act.reservar_numero_comprobante,
                                          act.buscar_emision_registrada]):
                app = _app_real(conn_de_tenant, m.cid,
                                abrir_borrador=web.make_abrir_borrador_de_presupuesto(env.client, task_queue="e174"),
                                consultar_factura=web.make_consultar_factura(env.client),
                                signal_factura=web.make_signal_factura(env.client),
                                cancelar_factura=web.make_cancelar_factura(env.client))
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as cli:
                    pid = (await cli.post("/presupuestos", json=_BODY)).json()["presupuesto"]["id"]

                    async def abrir():
                        """«Facturar»: el borrador nuevo, o el que sigue abierto."""
                        fid = (await cli.post(f"/presupuestos/{pid}/facturar")).json()["factura_id"]
                        b = Borrador(env, env.client.get_workflow_handle(web._wf_id_factura(m.cid, fid)))
                        await b.esperar(lambda e: e["contexto_cargado"])
                        return fid, b

                    async def leer():
                        return (await cli.get(f"/presupuestos/{pid}")).json()["presupuesto"]
                    await guion(env, abrir, leer)
    asyncio.run(correr())


async def _emitir(b):
    await b.h.signal("cargar_datos_venta", CARGA)
    return await b.emitir()


async def _corregir(b, precio, nombre, documento):
    antes = await b.estado()
    await b.h.signal("cargar_datos_venta", CARGA)
    await b.h.signal("agregar_item", {**antes["items"][0], "precio_unitario": precio})
    await b.h.signal("cargar_cliente", {**antes["receptor"], "nombre": nombre, "tipo_doc": 96, "nro_doc": documento})
    return await b.esperar(lambda e: e["receptor"]["nombre"] == nombre and e["estado"] == "esperando_confirmacion")


CASOS = ["continua", "cancela", "cancela_dos", "cancela_con_arca_caida", "arca_caida_antes_de_cancelar",
         "cambia_a_mano", "vence_y_cambia", "homologacion", "doble_toque", "nunca_salio"]


@pytest.mark.parametrize("caso", CASOS)
def test_a_de_un_presupuesto_sale_una_sola(libre, conn_de_tenant, caso):  # noqa: F811
    credencial(libre, conn_de_tenant, "prod")

    async def guion(env, abrir, leer):
        arca = libre.arca["prod"]
        _, b = await abrir()
        original_total = (await b.estado())["total"]
        corregida = await _corregir(b, "777", "Ana", "30111222")
        assert corregida["total"] != original_total
        original = arca.createVoucher
        levantar = perder_y_caer(arca)
        if caso == "nunca_salio":
            def no_sale(data):
                arca.caida = 99
                raise Exception("read timeout")
            arca.createVoucher = no_sale
        assert (await _emitir(b))["motivo_codigo"] == "emision_sin_confirmar"
        levantar()
        assert arca.createVoucher == original

        _, b = await abrir()                                 # la que continúa trae lo corregido
        assert (await b.estado())["total"] == corregida["total"]

        async def cancelar_y_reabrir(b):
            assert (await b.h.execute_update("cancelar"))["aceptado"]
            await b.h.result()
            _, b = await abrir()
            assert (await b.estado())["total"] == original_total      # volvió al importe del presupuesto
            return b

        if caso in ("cancela", "nunca_salio", "homologacion"):
            b = await cancelar_y_reabrir(b)
        elif caso == "cancela_dos":
            b = await cancelar_y_reabrir(b)
            b = await cancelar_y_reabrir(b)
        elif caso == "cancela_con_arca_caida":
            b = await cancelar_y_reabrir(b)
            consultar = arca.getVoucherInfo

            def caida(*a):
                raise Exception("timeout")
            arca.getVoucherInfo = caida
            assert (await _emitir(b))["motivo_codigo"] == "emision_sin_confirmar" and facturas(arca) == [1]
            arca.getVoucherInfo = consultar
            _, b = await abrir()
        elif caso == "arca_caida_antes_de_cancelar":          # la variante de la auditoría (E1.172)
            await b.h.signal("cargar_datos_venta", CARGA)
            await b.listo()
            arca.caida = 99
            await b.confirmar()
            await b.esperar(lambda e: e["intentos_sin_salir"])
            arca.caida = 0
            b = await cancelar_y_reabrir(b)
        elif caso == "cambia_a_mano":
            await _corregir(b, "999", "Beto", "28999888")
        elif caso == "vence_y_cambia":
            await env.sleep(timedelta(hours=25))
            await b.esperar(lambda e: e["terminado"])
            _, b = await abrir()
            await _corregir(b, "999", "Beto", "28999888")

        if caso == "homologacion":
            credencial(libre, conn_de_tenant, "dev")
            await b.h.signal("cargar_datos_venta", CARGA)
            await b.listo()
            await b.confirmar()                               # se abrió en producción: lo avisa y vuelve a preguntar
            otra_vez = await b.esperar(lambda e: e["intentos_sin_salir"])
            assert otra_vez["ambiente"] == "dev" and not facturas(libre.arca["dev"])
            assert (await _emitir(b))["estado"] == "entregada" and len(facturas(libre.arca["dev"])) == 1
            credencial(libre, conn_de_tenant, "prod")
            fid, b = await abrir()
            assert "-r" in fid                                # otra clave, la misma operación

        if caso == "doble_toque":
            await b.h.signal("cargar_datos_venta", CARGA)
            token = (await b.listo())["token_confirmacion"]
            await asyncio.gather(b.confirmar(token), b.confirmar(token))
            r = await b.fin_o_freno()
        else:
            r = await _emitir(b)

        assert facturas(arca) == [1], r
        assert (await leer())["facturado"] is True
        if caso == "nunca_salio":
            assert r["estado"] == "entregada" and str(arca.comprobantes[(1, FACTURA, 1)]["ImpTotal"]) != "15777.0"
            return
        if caso in ("continua", "doble_toque"):
            assert r["estado"] == "entregada", r
        else:
            assert r["motivo_codigo"] == "factura_recuperada", r
            assert "1-1 del " in r["motivo"] and "por $15777.00 a Ana" in r["motivo"], r["motivo"]
        fila = libre.libro.get(cuit=CUIT, tipo_cbte=FACTURA, punto_venta=1, nro=1, ambiente="prod")
        assert (str(fila["total"]), fila["doc_nro"], fila["receptor_nombre"]) == ("15777.00", "30111222", "Ana")

        anular(libre, 1)                                     # anulada la recuperada, se factura de nuevo
        _, b = await abrir()
        assert (await _emitir(b))["estado"] == "entregada" and facturas(arca) == [1, 2]

    _con_presupuesto(libre, conn_de_tenant, guion)


# -- Los cortes y los cruces, sobre la activity ------------------------------------------------------

def _perdida(m, payload=None, clave="presu-1", ambiente="prod"):  # noqa: F811
    """ARCA la autoriza y la respuesta se pierde."""
    m.arca[ambiente].perder = 1
    with pytest.raises(ErrorAfip):
        m.emitir(payload or factura(), clave, ambiente)


def _sin_salir(m, payload=None, clave="presu-1"):  # noqa: F811
    """El pedido no llega a ARCA y no se sabe."""
    arca = m.arca["prod"]
    original = arca.createVoucher

    def corte(data):
        arca.createVoucher = original
        raise Exception("read timeout")
    arca.createVoucher = corte
    with pytest.raises(ErrorAfip):
        m.emitir(payload or factura(), clave)


def _falla(fn) -> ApplicationError:
    with pytest.raises(ApplicationError) as exc:
        fn()
    return exc.value


def test_b_si_arca_no_contesta_al_consultar_no_se_emite(m):  # noqa: F811
    arca = m.arca["prod"]
    _perdida(m)
    consultar = arca.getVoucherInfo

    def caida(*a):                          # falla una vez: nada de lo que venga después lo tapa
        arca.getVoucherInfo = consultar
        raise Exception("timeout")
    arca.getVoucherInfo = caida
    with pytest.raises(Exception, match="timeout"):
        m.emitir(factura(7.0), "presu-1")
    assert facturas(arca) == [1] and m.filas() == []
    assert _falla(lambda: m.emitir(factura(7.0), "presu-1")).type == "FacturaRecuperadaDistinta"
    assert facturas(arca) == [1] and len(m.filas()) == 1


def test_c_si_se_corta_despues_de_registrar_el_reintento_avisa_igual(m, monkeypatch):  # noqa: F811
    _perdida(m)
    avisar = act._avisar_si_es_recuperada

    def corte(*a, **k):
        monkeypatch.setattr(act, "_avisar_si_es_recuperada", avisar)
        raise RuntimeError("corte")
    monkeypatch.setattr(act, "_avisar_si_es_recuperada", corte)
    with pytest.raises(RuntimeError, match="corte"):
        m.emitir(factura(7.0), "presu-1")
    assert len(m.filas()) == 1
    assert _falla(lambda: m.emitir(factura(7.0), "presu-1")).type == "FacturaRecuperadaDistinta"


def test_d_el_primer_pedido_llega_tarde_mientras_se_emite_el_segundo(m):  # noqa: F811
    arca, demorado = m.arca["prod"], []
    original = arca.createVoucher

    def demorar(data):
        demorado.append(dict(data))
        arca.createVoucher = llega_primero
        raise Exception("read timeout")

    def llega_primero(data):
        arca.createVoucher = original
        original(demorado[0])
        return original(data)
    arca.createVoucher = demorar
    with pytest.raises(ErrorAfip):
        m.emitir(factura(), "presu-1")
    with pytest.raises(NumeroOcupado):
        m.emitir(factura(7.0), "presu-1")
    assert _falla(lambda: m.emitir(factura(7.0), "presu-1")).type == "FacturaRecuperadaDistinta"
    assert facturas(arca) == [1]


def test_e_un_pedido_rechazado_no_hace_tomar_la_factura_de_otro_sistema(m):  # noqa: F811
    arca = m.arca["prod"]
    arca.rechazo = "(10048) El importe no cierra"
    with pytest.raises((ApplicationError, ErrorAfip)):
        m.emitir(factura(), "presu-1")
    arca.rechazo = None
    arca.cargar(FACTURA, 1, CbteFch=str(factura()["CbteFch"]))        # igual a la rechazada
    r = m.emitir(factura(7.0), "presu-1")
    assert (r["duplicado"], r["nro"], facturas(arca)) == (False, 2, [1, 2])


def test_f_si_el_numero_lo_ocupo_otra_venta_se_emite(m):  # noqa: F811
    _sin_salir(m)
    m.arca["prod"].cargar(FACTURA, 1, DocNro=1)
    r = m.emitir(factura(7.0), "presu-1")
    assert (r["duplicado"], r["nro"]) == (False, 2)


def test_g_adversarial_la_misma_clave_en_otra_cuenta_no_ve_nada(conn_de_tenant, tenant_a, tenant_b):  # noqa: F811
    venta = {"cuit": CUIT, "tipo_cbte": FACTURA, "punto_venta": 1, "ambiente": "prod", "doc_tipo": 96,
             "doc_nro": "30111222", "total": 100.0}
    a = AfipComprobanteStore(conn_de_tenant(tenant_a), tenant_a)
    a.anotar_pedido(nro=7, idem_key="presu-1-r3", receptor_nombre="Ana", **venta)
    pedido = a.pedidos_sin_resolver(ambiente="prod")
    assert [(p["nro"], p["receptor_nombre"], p["total"], p["operacion"], p["idem_key"]) for p in pedido] \
        == [(7, "Ana", "100.00", "presu-1", "presu-1-r3")]
    salio = SimpleNamespace(ultimo_comprobante=lambda **_: 7, info_comprobante=lambda **_: {
        "CodAutorizacion": "CAE", "DocTipo": 96, "DocNro": 30111222, "ImpTotal": 100.0})
    de = lambda clave: act._pedido_de_esta_operacion(tenant_a, salio, a, pedido, CUIT, clave, ambiente="prod")  # noqa: E731
    assert (de("presu-1-r4")[0]["nro"], de("presu-12")) == (7, None)   # presu-12 no toma la de presu-1
    for conn in (tenant_b, tenant_a):                                   # el segundo, sin RLS que lo tape
        ajena = AfipComprobanteStore(conn_de_tenant(conn), tenant_b)
        assert ajena.pedidos_sin_resolver(ambiente="prod") == []
    assert a.pedidos_sin_resolver(ambiente="dev") == []
    a.anotar_pedido(nro=7, idem_key="presu-1", rechazado=True, **venta)
    assert a.pedidos_sin_resolver(ambiente="prod") == []


def test_la_operacion_es_el_presupuesto_y_no_el_borrador():
    assert [operacion_de(k) for k in ("presu-1", "presu-1-r8", "presu-12", "ab-r2")] \
        == ["presu-1", "presu-1", "presu-12", "ab-r2"]


def test_h_homologacion_y_produccion_no_se_cruzan(m):  # noqa: F811
    _perdida(m)
    m.arca["dev"].cargar(FACTURA, 1, CbteFch=str(factura()["CbteFch"]))
    r = m.emitir(factura(7.0), "presu-1", "dev")             # la de allá es igual a la pedida en producción
    assert (r["duplicado"], r["nro"]) == (False, 2)


def test_j_una_duda_de_mas_de_20_dias_con_otros_datos_se_reconoce(m):  # noqa: F811
    arca = m.arca["prod"]
    _perdida(m, {**factura(), "CbteFch": afip(HOY - timedelta(days=25))})
    for n in range(2, 42):
        arca.cargar(FACTURA, n, DocNro=1)
    arca.consultas = 0
    exc = _falla(lambda: m.emitir({**factura(7.0), "CbteFch": afip(HOY)}, "presu-1"))
    assert exc.type == "FacturaRecuperadaDistinta" and "$100.00" in str(exc)
    assert len(facturas(arca)) == 41 and arca.consultas == 1


@pytest.mark.parametrize("caso", ["no_salio", "salio", "desvinculado"])
def test_k_si_cambia_el_cuit_solo_frena_cuando_salio_o_no_se_puede_saber(m, monkeypatch, caso):  # noqa: F811
    arcas = {CUIT: m.arca["prod"], OTRO_CUIT: Arca()}
    monkeypatch.setattr(act, "_gateway_factory", lambda cuit, cert, key, ambiente: AfipGateway(
        cuit=cuit, access_token="t",
        cliente_factory=lambda: type("C", (), {"ElectronicBilling": arcas[cuit]})()))
    (_sin_salir if caso == "no_salio" else _perdida)(m)
    if caso == "desvinculado":
        credenciales = act._cred_store_factory(m.cid)
        get = credenciales.get
        credenciales.get = lambda cuit, ambiente=None: None if cuit == CUIT else get(cuit, ambiente)
        monkeypatch.setattr(act, "_cred_store_factory", lambda c: credenciales)

    def con_el_otro():
        reservado = act._reservar_numero_sync(m.cid, OTRO_CUIT, 1, FACTURA)
        return act._emitir_sync(m.cid, OTRO_CUIT, factura(), "presu-1", "presu-1", "x", reservado)

    if caso == "no_salio":
        assert con_el_otro()["nro"] == 1 and facturas(arcas[OTRO_CUIT]) == [1]
        return
    exc = _falla(con_el_otro)
    assert exc.type == "ComprobantePorRevisar" and CUIT in str(exc)
    assert facturas(arcas[OTRO_CUIT]) == [] and m.filas() == []


@pytest.mark.parametrize("total", [100.0, 7.0], ids=["mismos-datos", "otros-datos"])
@pytest.mark.parametrize("campo,nuevo", [("PtoVta", 2), ("CbteTipo", 6)], ids=["punto-de-venta", "tipo"])
def test_m_si_cambio_el_punto_de_venta_o_el_tipo_avisa_y_registra_la_que_salio(m, campo, nuevo, total):  # noqa: F811
    """Sin el aviso, el PDF del borrador llevaría el número de otro comprobante con el CAE de ésta."""
    _perdida(m)
    otro = {**factura(total), campo: nuevo}
    reservado = act._reservar_numero_sync(m.cid, CUIT, otro["PtoVta"], otro["CbteTipo"])
    for _ in range(2):                                              # al recuperarla y al reintentar
        exc = _falla(lambda: act._emitir_sync(m.cid, CUIT, otro, "presu-1", "presu-1", "x", reservado))
        assert exc.type == "FacturaRecuperadaDistinta" and "1-1 del " in str(exc) and "$100.00" in str(exc)
    assert list(m.arca["prod"].comprobantes) == [(1, FACTURA, 1)]
    assert m.libro.get(cuit=CUIT, tipo_cbte=FACTURA, punto_venta=1, nro=1, ambiente="prod")
    assert [(f[0], f[1]) for f in m.filas()] == [(FACTURA, 1)]


def test_n_un_numero_ocupado_no_deja_el_pedido_como_pendiente(m):  # noqa: F811
    arca = m.arca["prod"]
    original = arca.createVoucher

    def otro_llega_primero(data):
        arca.createVoucher = original
        arca.cargar(FACTURA, 1, CbteFch=str(factura()["CbteFch"]))      # igual a la que se está pidiendo
        return original(data)
    arca.createVoucher = otro_llega_primero
    with pytest.raises(NumeroOcupado):
        m.emitir(factura(), "presu-1")
    r = m.emitir(factura(7.0), "presu-1")
    assert (r["duplicado"], r["nro"], facturas(arca)) == (False, 2, [1, 2])


def test_l_no_avisan_de_mas_un_reintento_normal_ni_una_nota_de_credito(m):  # noqa: F811
    primera = m.emitir(factura(), "presu-1")
    assert m.emitir(factura(), "presu-1")["id"] == primera["id"]
    nc = m.emitir(nota(1), "nc-1")
    assert m.emitir(nota(1), "nc-1")["id"] == nc["id"]
    _perdida(m, clave="presu-2")
    assert m.emitir(factura(), "presu-2")["duplicado"] is True
