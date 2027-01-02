"""E1.174, ampliación 1: antes de pedir una factura nueva se resuelve con ARCA todo lo que la cuenta tiene pedido
sin respuesta. Lo que salió entra al libro; si ésta puede ser la misma venta, se pregunta antes de emitir.

El caso de una sola operación está en `test_factura_una_por_operacion.py`; acá, la misma venta cargada por otro
camino: presupuesto corregido, otro presupuesto, factura suelta, chat, otro CUIT u otro punto de venta.
"""
from __future__ import annotations

import asyncio
import sys
import threading
import uuid
from contextlib import closing
from datetime import date

import httpx
import pytest
from temporalio import activity
from temporalio.exceptions import ApplicationError
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer, Worker

import afip_factura_activities as act
import web
from afip_comprobante_store import AfipComprobanteStore
from afip_factura_workflow import FacturaWorkflow
from afip_gateway import AfipGateway, ErrorAfip
from presupuesto_store import PresupuestoStore
from test_afip_libro_por_ambiente import m  # noqa: F401 - fixture
from test_afip_stores_integracion import limpiar, tenant_a, tenant_b  # noqa: F401 - fixtures
from test_dos_notas_de_credito import CUIT, FACTURA, Arca, factura
from test_factura_en_duda import PERFIL, facturas, perder_y_caer
from test_factura_repetida import CON_DOC, Borrador, pdf
from test_factura_una_por_operacion import OTRO_CUIT, _corregir, _emitir, _perdida, _sin_salir
from test_presupuestos_web import _BODY, _app_real
from test_refacturar_presupuesto import anular, credencial, libre  # noqa: F401 - fixture


# -- Ayudas -------------------------------------------------------------------------------------------

def pedir(m, payload, clave, aceptada=None, pv=1, cuit=CUIT, intentos=3):  # noqa: F811
    """Como el workflow: reserva una vez y reintenta con el mismo número."""
    p = {**payload, "PtoVta": pv}
    res = act._reservar_numero_sync(m.cid, cuit, pv, p["CbteTipo"])
    for i in range(intentos):
        try:
            return act._emitir_sync(m.cid, cuit, p, clave, f"factura-{m.cid}-{clave}", "x", res, None,
                                    {"aceptada": aceptada})
        except ApplicationError as exc:
            if exc.non_retryable or i == intentos - 1:
                raise
        except Exception:
            if i == intentos - 1:
                raise


def pregunta(m, *args, **kw) -> dict:  # noqa: F811
    """El detalle de la pregunta con la que frenó."""
    with pytest.raises(ApplicationError) as exc:
        pedir(m, *args, **kw)
    assert exc.value.type == "FacturaRepetida", exc.value
    return exc.value.details[0]


def si_a_todo(m, *args, **kw) -> list[int]:  # noqa: F811
    """Contesta «es otra venta» a cada pregunta hasta que emite. Devuelve los `id` preguntados."""
    ids, aceptada = [], None
    for _ in range(8):
        try:
            pedir(m, *args, aceptada=aceptada, **kw)
            return ids
        except ApplicationError as exc:
            if exc.type != "FacturaRepetida":
                raise
            aceptada = exc.details[0]["id"]
            ids.append(aceptada)
    pytest.fail(f"pregunta sin fin {ids}")


def frena(m, *args, **kw) -> str:  # noqa: F811
    """El tipo de la falla con la que NO emitió."""
    with pytest.raises(ApplicationError) as exc:
        pedir(m, *args, **kw)
    return exc.value.type


def muda(arca, *numeros, punto=1):
    """ARCA deja de mostrar esos comprobantes de ese punto de venta."""
    real = arca.getVoucherInfo
    arca.getVoucherInfo = lambda nro, pv, t: None if pv == punto and nro in numeros else real(nro, pv, t)
    return lambda: setattr(arca, "getVoucherInfo", real)


class DosCuits:
    """Dos CUIT, cada uno con su ARCA; `sueltos` son los desvinculados."""

    def __init__(self, m, monkeypatch):  # noqa: F811
        self.a, self.b, self.sueltos, real = m.arca["prod"], Arca(), set(), act._conexion
        arcas = {CUIT: self.a, OTRO_CUIT: self.b}
        monkeypatch.setattr(act, "_gateway_factory", lambda cuit, cert, key, amb: AfipGateway(
            cuit=cuit, access_token="t", cliente_factory=lambda: type("C", (), {"ElectronicBilling": arcas[cuit]})()))

        def conexion(cid, cuit, *amb):
            if cuit in self.sueltos:
                raise ApplicationError("sin credencial", type="SinCertificado", non_retryable=True)
            return real(cid, cuit, *amb)
        monkeypatch.setattr(act, "_conexion", conexion)


@pytest.fixture
def cuits(m, monkeypatch):  # noqa: F811
    return DosCuits(m, monkeypatch)


def por_la_app(m, conn_de_tenant, guion):  # noqa: F811
    """Corre `guion(w)` contra la app y el workflow. Al terminar, cada historia se vuelve a reproducir."""
    credencial(m, conn_de_tenant, "prod")

    @activity.defn(name="cargar_contexto_factura")
    async def contexto(*_):
        return {"tiene_certificado": True, "ambiente": act._ambiente_activo(*_[:2]) or "dev", "perfil": dict(PERFIL)}

    async def correr():
        async with await WorkflowEnvironment.start_time_skipping() as env:
            async with Worker(env.client, task_queue="misma", workflows=[FacturaWorkflow],
                              activities=[contexto, pdf, act.emitir_comprobante, act.reservar_numero_comprobante,
                                          act.buscar_emision_registrada]):
                abrir_borrador = web.make_abrir_borrador_de_presupuesto(env.client, task_queue="misma")
                app = _app_real(conn_de_tenant, m.cid, abrir_borrador=abrir_borrador,
                                consultar_factura=web.make_consultar_factura(env.client),
                                signal_factura=web.make_signal_factura(env.client),
                                cancelar_factura=web.make_cancelar_factura(env.client))
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as cli:
                    usados = []

                    def borrador(fid):
                        b = Borrador(env, env.client.get_workflow_handle(web._wf_id_factura(m.cid, fid)))
                        usados.append(b)
                        return b

                    async def nuevo(precio=None, **campos):
                        """Un presupuesto; con `reemplaza_a=`, el que corrige a otro."""
                        item = {**_BODY["items"][0], **({"precio_unitario": precio} if precio else {})}
                        r = await cli.post("/presupuestos", json={**_BODY, "items": [item], **campos})
                        return r.json()["presupuesto"]["id"]

                    async def abrir(pid):
                        """«Facturar»: el borrador, o el código con el que la app lo rechaza."""
                        r = await cli.post(f"/presupuestos/{pid}/facturar")
                        if r.status_code != 200:
                            return r.status_code
                        b = borrador(r.json()["factura_id"])
                        await b.esperar(lambda e: e["contexto_cargado"])
                        return b

                    async def suelta(precio="333", chat=False):
                        if chat:
                            fid = f"dictado-{uuid.uuid4().hex}"
                            await abrir_borrador(m.cid, CUIT, fid)
                        else:
                            fid = await web.make_iniciar_factura(env.client, task_queue="misma")(m.cid, CUIT, None)
                        b = borrador(fid)
                        await b.h.signal("cargar_cliente", CON_DOC)
                        await b.h.signal("agregar_item", {"descripcion": "a", "cantidad": "1", "precio_unitario": precio})
                        return b

                    async def en_duda(b, salio=True):
                        """Se confirma, se pierde la respuesta y no se puede averiguar; `salio` dice si ARCA la emitió."""
                        arca = m.arca["prod"]
                        original = arca.createVoucher
                        levantar = perder_y_caer(arca)
                        if not salio:
                            def no_sale(data):
                                arca.caida = 99
                                raise Exception("read timeout")
                            arca.createVoucher = no_sale
                        r = await _emitir(b)
                        levantar()
                        arca.createVoucher = original
                        assert r["motivo_codigo"] == "emision_sin_confirmar", r

                    w = type("W", (), {})()
                    w.cli, w.arca, w.nuevo, w.abrir, w.suelta, w.en_duda = cli, m.arca["prod"], nuevo, abrir, suelta, en_duda
                    await guion(w)
                    for b in usados:
                        await Replayer(workflows=[FacturaWorkflow]).replay_workflow(await b.h.fetch_history())
    asyncio.run(correr())


def pregunta_por_la_recuperada(r: dict) -> bool:
    return r["motivo_codigo"] == "factura_repetida" and not r["terminado"] and "Había salido" in r["motivo"]


async def cancelar(b):
    assert (await b.h.execute_update("cancelar"))["aceptado"]
    await b.h.result()


# -- La primera queda en duda y la venta se carga por otro camino ------------------------------------

CAMINOS = ["corregido", "corregido_dos_veces", "vuelve_al_viejo", "presupuesto_nuevo", "suelta", "chat",
           "desestimado", "duda_suelta_y_presupuesto", "duda_chat_y_suelta"]


@pytest.mark.parametrize("salio", [True, False])
@pytest.mark.parametrize("camino", CAMINOS)
def test_la_misma_venta_por_otro_camino(libre, conn_de_tenant, camino, salio):  # noqa: F811
    async def guion(w):
        pid = None
        if camino in ("duda_suelta_y_presupuesto", "duda_chat_y_suelta"):
            await w.en_duda(await w.suelta("111", chat=camino == "duda_chat_y_suelta"), salio)
        else:
            pid = await w.nuevo()
            await w.en_duda(await w.abrir(pid), salio)

        if camino == "vuelve_al_viejo":                   # corrige, ve la pregunta, cancela y vuelve al primero
            b = await w.abrir(await w.nuevo("500", reemplaza_a=pid))
            r = await _emitir(b)
            if not salio:
                assert r["estado"] == "entregada"
                return
            assert pregunta_por_la_recuperada(r)
            await cancelar(b)
            assert await w.abrir(pid) == 409 and facturas(w.arca) == [1]
            return

        if camino in ("suelta", "chat", "duda_chat_y_suelta"):
            def otra():
                return w.suelta(chat=camino == "chat")
        else:
            if camino == "corregido":
                k = await w.nuevo("500", reemplaza_a=pid)
            elif camino == "corregido_dos_veces":
                k = await w.nuevo("600", reemplaza_a=await w.nuevo("500", reemplaza_a=pid))
            else:
                if camino == "desestimado":
                    await cancelar(await w.abrir(pid))
                    await w.cli.post(f"/presupuestos/{pid}/estado", json={"estado": "desestimado"})
                k = await w.nuevo("500")

            def otra():
                return w.abrir(k)

        b = await otra()
        r = await _emitir(b)
        if not salio:
            assert r["estado"] == "entregada" and len(facturas(w.arca)) == 1, r
            return
        assert pregunta_por_la_recuperada(r) and facturas(w.arca) == [1], r
        assert len(libre.filas()) == 1
        await cancelar(b)                                  # «era la misma»: si la vuelve a cargar, pregunta otra vez
        b = await otra()
        assert pregunta_por_la_recuperada(await _emitir(b)) and facturas(w.arca) == [1]
        r = await b.emitir()                               # «es otra»
        assert r["estado"] == "entregada" and facturas(w.arca) == [1, 2], r
        r = await _emitir(await w.suelta("888"))           # ya la vio: la siguiente no pregunta
        assert r["estado"] == "entregada", r
    por_la_app(libre, conn_de_tenant, guion)


def test_la_propia_recuperada_y_despues_se_corrige(libre, conn_de_tenant):  # noqa: F811
    async def guion(w):
        pid = await w.nuevo()
        b = await w.abrir(pid)
        await _corregir(b, "777", "Ana", "30111222")
        await w.en_duda(b)
        await cancelar(await w.abrir(pid))
        assert (await _emitir(await w.abrir(pid)))["motivo_codigo"] == "factura_recuperada"
        r = await _emitir(await w.abrir(await w.nuevo("500", reemplaza_a=pid)))
        assert pregunta_por_la_recuperada(r) and facturas(w.arca) == [1], r
    por_la_app(libre, conn_de_tenant, guion)


def test_el_si_en_otra_venta_no_calla_al_corregido(libre, conn_de_tenant):  # noqa: F811
    async def guion(w):
        pid = await w.nuevo()
        await w.en_duda(await w.abrir(pid))
        otra = await w.suelta("888")
        assert (await _emitir(otra))["motivo_codigo"] == "factura_repetida"
        assert (await otra.emitir())["estado"] == "entregada"
        r = await _emitir(await w.abrir(await w.nuevo("500", reemplaza_a=pid)))
        assert r["motivo_codigo"] == "factura_repetida" and facturas(w.arca) == [1, 2], r
    por_la_app(libre, conn_de_tenant, guion)


# -- Presupuestos que se corrigen ---------------------------------------------------------------------

@pytest.mark.parametrize("primero_el_ultimo", [False, True])
def test_corregir_uno_ya_facturado_pregunta_y_el_si_emite(libre, conn_de_tenant, primero_el_ultimo):  # noqa: F811
    async def guion(w):
        pid = await w.nuevo()
        k = await w.nuevo("600", reemplaza_a=await w.nuevo("500", reemplaza_a=pid))
        primero, segundo = (k, pid) if primero_el_ultimo else (pid, k)
        b = await w.abrir(primero)
        if b == 409:
            return
        assert (await _emitir(b))["estado"] == "entregada"
        r = await _emitir(await w.suelta("888"))
        assert r["estado"] == "entregada", r                # una venta ajena a la familia no pregunta
        b = await w.abrir(segundo)
        if b == 409:
            assert primero_el_ultimo
            return
        r = await _emitir(b)
        assert r["motivo_codigo"] == "factura_repetida" and "se corrigió" in r["motivo"], r
        assert len(facturas(w.arca)) == 2
        assert (await b.emitir())["estado"] == "entregada" and len(facturas(w.arca)) == 3
    por_la_app(libre, conn_de_tenant, guion)


def test_corregir_uno_anulado_no_pregunta(libre, conn_de_tenant):  # noqa: F811
    async def guion(w):
        pid = await w.nuevo()
        assert (await _emitir(await w.abrir(pid)))["estado"] == "entregada"
        anular(libre, 1)
        r = await _emitir(await w.abrir(await w.nuevo("500", reemplaza_a=pid)))
        assert r["estado"] == "entregada", r
    por_la_app(libre, conn_de_tenant, guion)


def test_anulada_la_recuperada_no_pregunta(libre, conn_de_tenant):  # noqa: F811
    async def guion(w):
        pid = await w.nuevo()
        await w.en_duda(await w.abrir(pid))
        k = await w.nuevo("500", reemplaza_a=pid)
        b = await w.abrir(k)
        assert pregunta_por_la_recuperada(await _emitir(b))
        await cancelar(b)
        anular(libre, 1)
        r = await _emitir(await w.abrir(k))
        assert r["estado"] == "entregada" and facturas(w.arca) == [1, 2], r
    por_la_app(libre, conn_de_tenant, guion)


# -- Cortes, simultaneidad y ARCA que no contesta ------------------------------------------------------

@pytest.mark.parametrize("cuando", ["antes", "despues"])
@pytest.mark.parametrize("donde", ["anotar_recuperada", "registrar", "recuperadas_sin_ver"])
def test_un_corte_en_cada_escritura_nueva_no_pierde_la_pregunta(m, monkeypatch, donde, cuando):  # noqa: F811
    _perdida(m)
    real, cortado = getattr(AfipComprobanteStore, donde), []

    def corte(self, *a, **kw):
        if not cortado:
            cortado.append(1)
            if cuando == "despues":
                real(self, *a, **kw)
            raise RuntimeError("corte")
        return real(self, *a, **kw)
    monkeypatch.setattr(AfipComprobanteStore, donde, corte)
    with pytest.raises(RuntimeError, match="corte"):
        pedir(m, factura(7.0), "otra", intentos=1)
    d = pregunta(m, factura(7.0), "otra")
    assert facturas(m.arca["prod"]) == [1] and len(m.filas()) == 1
    assert pedir(m, factura(7.0), "otra", d["id"])["nro"] == 2


@pytest.mark.parametrize("vez", range(3))
def test_dos_ventas_a_la_vez_preguntan_las_dos(m, conn_de_tenant, monkeypatch, vez):  # noqa: F811
    monkeypatch.setattr(act, "_comprobante_store_factory", lambda c: AfipComprobanteStore(conn_de_tenant(c), c))
    _perdida(m, factura(100.0), "presu-1")
    barrera, salidas = threading.Barrier(2), {}

    def vender(clave, total):
        barrera.wait()
        try:
            salidas[clave] = pedir(m, factura(total), clave)
        except ApplicationError as exc:
            salidas[clave] = exc.type
        except Exception as exc:  # noqa: BLE001
            salidas[clave] = repr(exc)
    hilos = [threading.Thread(target=vender, args=p) for p in (("a", 7.0), ("b", 8.0))]
    for h in hilos:
        h.start()
    for h in hilos:
        h.join()
    assert salidas == {"a": "FacturaRepetida", "b": "FacturaRepetida"} and facturas(m.arca["prod"]) == [1]


def test_arca_no_contesta_no_emite(m):  # noqa: F811
    _perdida(m)
    arca = m.arca["prod"]

    def caida(*_):
        raise Exception("timeout")
    arca.getVoucherInfo = caida
    with pytest.raises(ErrorAfip):
        pedir(m, factura(7.0), "otra")
    assert facturas(arca) == [1]


def test_un_rechazo_al_consultar_la_serie_en_la_que_se_va_a_emitir_no_emite(m):  # noqa: F811
    _perdida(m)
    arca = m.arca["prod"]
    real = arca.getVoucherInfo

    def rechazo_una_vez(*_):                                 # si no frenara, la consulta siguiente contestaría
        arca.getVoucherInfo = real
        raise Exception("(10015) algo")
    arca.getVoucherInfo = rechazo_una_vez
    with pytest.raises(ErrorAfip):
        pedir(m, factura(7.0), "otra", intentos=1)
    assert facturas(arca) == [1]


def test_una_falla_de_comunicacion_en_otra_serie_no_emite(m):  # noqa: F811
    _perdida(m)
    arca = m.arca["prod"]
    ultimo = arca.getLastVoucher

    def ultimo_de(pv, t):
        if pv == 1:
            raise Exception("timeout")
        return ultimo(pv, t)                                 # la consulta por el número solo sí contestaría
    arca.getLastVoucher = ultimo_de
    with pytest.raises(ErrorAfip):
        pedir(m, factura(7.0), "otra", pv=2)
    assert facturas(arca) == [1]


# -- Pedidos por los que ARCA ya no contesta: una pregunta, el «sí» emite y la siguiente no pregunta ----

@pytest.mark.parametrize("error,pregunta_una_vez", [
    ("(11002) El punto de venta no se encuentra habilitado", True),
    ("(602) No existen datos en nuestros registros", True),
    ("timeout", False)])
def test_punto_de_venta_que_arca_ya_no_deja_ver(m, error, pregunta_una_vez):  # noqa: F811
    _sin_salir(m)
    arca = m.arca["prod"]
    ultimo, ver = arca.getLastVoucher, arca.getVoucherInfo

    def ultimo_de(pv, t):
        if pv == 1:
            raise Exception(error)
        return ultimo(pv, t)

    def info_de(nro, pv, t):
        if pv == 1:
            raise Exception(error)
        return ver(nro, pv, t)
    arca.getLastVoucher, arca.getVoucherInfo = ultimo_de, info_de
    if not pregunta_una_vez:                                 # falla de comunicación: no se sabe, no se emite
        with pytest.raises(ErrorAfip):
            pedir(m, factura(7.0), "otra", pv=2)
        return
    d = pregunta(m, factura(7.0), "otra", pv=2)
    assert d["id"] < 0 and "consultarla" in d["motivo"]
    assert pedir(m, factura(7.0), "otra", d["id"], pv=2)["nro"] == 1
    assert pedir(m, factura(8.0), "otra2", pv=2)["nro"] == 2


def test_cuit_desvinculado_pregunta_una_vez(m, cuits):  # noqa: F811
    _perdida(m, factura(100.0), "presu-1")
    cuits.sueltos.add(CUIT)
    d = pregunta(m, factura(7.0), "k", cuit=OTRO_CUIT, pv=2)
    assert d["id"] < 0 and "consultarla" in d["motivo"]
    assert pedir(m, factura(7.0), "k", d["id"], cuit=OTRO_CUIT, pv=2)["nro"] == 1
    assert pedir(m, factura(8.0), "k2", cuit=OTRO_CUIT, pv=2)["nro"] == 2


def test_cuit_desvinculado_por_la_app(libre, conn_de_tenant, monkeypatch):  # noqa: F811
    cuits = DosCuits(libre, monkeypatch)
    libre.libro.anotar_pedido(nro=1, cuit=OTRO_CUIT, tipo_cbte=FACTURA, punto_venta=1, ambiente="prod", doc_tipo=96,
                              doc_nro=1, total=5, idem_key="presu-999", workflow_id="x", receptor_nombre="Ana")
    cuits.sueltos.add(OTRO_CUIT)

    async def guion(w):
        b = await w.suelta("70")
        r = await _emitir(b)
        assert r["motivo_codigo"] == "factura_repetida" and "consultarla" in r["motivo"]
        assert r["repetida"]["id"] < 0 and r["token_confirmacion"] is None
        assert not (await b.h.execute_update("confirmar", "viejo"))["aceptado"]
        assert (await b.emitir())["estado"] == "entregada" and facturas(w.arca) == [1]
        assert (await _emitir(await w.suelta("80")))["estado"] == "entregada"
    por_la_app(libre, conn_de_tenant, guion)


def test_un_numero_que_ya_es_de_otra_factura_no_se_vuelve_a_preguntar(m):  # noqa: F811
    _sin_salir(m)
    m.arca["prod"].cargar(FACTURA, 1, DocNro=1)
    assert pedir(m, factura(7.0), "otra")["nro"] == 2
    assert m.libro.pedidos_sin_resolver(ambiente="prod") == []


# -- El «sí» de otra venta no borra la duda para su propio presupuesto ---------------------------------

def test_el_si_de_otra_venta_no_destraba_al_presupuesto_en_duda(m, cuits):  # noqa: F811
    _perdida(m, factura(100.0), "presu-1")
    cuits.sueltos.add(CUIT)
    assert frena(m, factura(100.0), "presu-1", cuit=OTRO_CUIT) == "ComprobantePorRevisar"
    si_a_todo(m, factura(7.0), "suelta", cuit=OTRO_CUIT)
    assert frena(m, factura(100.0), "presu-1", cuit=OTRO_CUIT) == "ComprobantePorRevisar"


def test_con_el_cuit_vuelto_a_vincular_se_recupera_lo_suyo(m, cuits):  # noqa: F811
    _perdida(m, factura(100.0), "presu-1")
    cuits.sueltos.add(CUIT)
    si_a_todo(m, factura(7.0), "k", cuit=OTRO_CUIT)
    cuits.sueltos.clear()
    d = pregunta(m, factura(8.0), "k2", cuit=OTRO_CUIT)
    assert d["id"] > 0 and "100.00" in d["motivo"]
    assert frena(m, factura(90.0), "presu-1") == "FacturaRecuperadaDistinta"
    assert facturas(cuits.a) == [1]


def test_un_pedido_repetido_despues_del_si_se_vuelve_a_preguntar(m, cuits):  # noqa: F811
    """El «ya sabe que ARCA no contesta» deja de valer si ese número se vuelve a pedir."""
    _sin_salir(m, factura(100.0), "presu-1")
    cuits.sueltos.add(CUIT)
    si_a_todo(m, factura(7.0), "suelta", cuit=OTRO_CUIT)
    cuits.sueltos.clear()
    _perdida(m, factura(100.0), "presu-1")                   # el mismo número, que esta vez sí salió
    cuits.sueltos.add(CUIT)
    d = pregunta(m, factura(8.0), "k2", cuit=OTRO_CUIT)
    assert d["id"] < 0


def test_el_si_no_alcanza_a_un_pedido_que_la_pregunta_no_nombro(m):  # noqa: F811
    _perdida(m, factura(100.0), "presu-1")
    _perdida(m, factura(50.0), "presu-2")
    volver = muda(m.arca["prod"], 2)
    d = pregunta(m, factura(7.0), "presu-3", pv=2)
    assert "00000002" in d["motivo"] and "00000001" not in d["motivo"]
    volver()
    _perdida(m, factura(60.0), "presu-4")                    # otra duda, que aparece después de la pregunta
    muda(m.arca["prod"], 2, 3)
    d2 = pregunta(m, factura(7.0), "presu-3", d["id"], pv=2)
    assert "00000003" in d2["motivo"] and d2["id"] != d["id"]


# -- Qué nombra la pregunta y qué queda en el libro -----------------------------------------------------

def test_dos_recuperadas_y_una_igual_se_nombran_juntas_y_un_si_alcanza(m):  # noqa: F811
    assert pedir(m, factura(7.0), "s0")["nro"] == 1
    _perdida(m, factura(10.0), "a")
    _perdida(m, factura(11.0), "b")
    d = pregunta(m, factura(7.0), "c")
    assert all(n in d["motivo"] for n in ("00000001", "00000002", "00000003")), d["motivo"]
    assert pedir(m, factura(7.0), "c", d["id"])["nro"] == 4


def test_la_recuperada_queda_completa_y_a_nombre_de_su_operacion(m):  # noqa: F811
    _perdida(m, factura(100.0), "presu-1-r2")
    pregunta(m, factura(7.0), "k")
    with closing(m.conn()) as conn, conn.cursor() as cur:
        cur.execute("SELECT idem_key, fecha_emision, cae_vto, total FROM uc_factory.afip_comprobantes "
                    "WHERE cliente_id=%s", (m.cid,))
        filas = cur.fetchall()
    assert [f[:3] for f in filas] == [("presu-1-r2", date(2026, 12, 20), date(2027, 1, 5))] and filas[0][3] == 100


def test_la_de_otro_cuit_se_nombra_con_su_cuit(m, cuits):  # noqa: F811
    _perdida(m, factura(100.0), "presu-1")
    assert f"con el CUIT {CUIT}" in pregunta(m, factura(7.0), "k", cuit=OTRO_CUIT)["motivo"]


def test_anulada_entre_la_pregunta_y_el_si_igual_emite(m):  # noqa: F811
    _perdida(m, factura(100.0), "presu-1")
    d = pregunta(m, factura(7.0), "k")
    anular(m, 1)
    assert pedir(m, factura(7.0), "k", d["id"])["nro"] == 2


# -- Aislamiento, con una conexión a la que RLS no le aplica --------------------------------------------

@pytest.fixture
def sin_rls(conn_de_tenant, tenant_a, tenant_b):  # noqa: F811
    """RLS tapa un filtro de cuenta que falte en una subconsulta. La app es la dueña de las tablas: se les saca
    `FORCE` mientras dura el test, y así cada consulta ve las dos cuentas."""
    tablas = ("uc_factory.copiloto_eventos", "uc_factory.afip_comprobantes", "uc_factory.copiloto_presupuestos")

    def poner(forzado):
        with closing(conn_de_tenant(tenant_a)()) as conn, conn.cursor() as cur:
            cur.execute("SET lock_timeout = '10s'")
            for t in tablas:
                cur.execute(f"ALTER TABLE {t} {'' if forzado else 'NO '}FORCE ROW LEVEL SECURITY")
            cur.execute("SET lock_timeout = 0")
            conn.commit()

    def store(cid):
        return AfipComprobanteStore(conn_de_tenant(cid), cid)
    with closing(conn_de_tenant(tenant_a)()) as conn, conn.cursor() as cur:
        cur.execute("SELECT bool_and(relforcerowsecurity) FROM pg_class WHERE oid = ANY(%s::regclass[])", (list(tablas),))
        assert cur.fetchone()[0], "la base de pruebas tiene que forzar RLS"
    poner(False)
    try:
        yield store(tenant_a), store(tenant_b)
    finally:
        poner(True)


SERIE = {"cuit": CUIT, "tipo_cbte": FACTURA, "punto_venta": 1, "ambiente": "prod"}
VENTA = {**SERIE, "doc_tipo": 96, "doc_nro": "1", "total": 1}


def fila(nro, **campos):
    return {**VENTA, "nro": nro, "cae": str(nro), "cae_vto": None, "fecha_emision": None, **campos}


def test_aislamiento_de_los_pedidos_y_su_aviso(sin_rls):
    a, b = sin_rls
    for store in (a, b):
        store.anotar_pedido(nro=1, idem_key="presu-1", **VENTA)
    with closing(b._conn_factory()) as conn, conn.cursor() as cur:        # control: de verdad se ven las dos
        cur.execute("SELECT count(DISTINCT cliente_id) FROM uc_factory.copiloto_eventos "
                    "WHERE cliente_id::text = ANY(%s)", ([str(a._cid), str(b._cid)],))
        assert cur.fetchone()[0] == 2
    assert [p["avisado"] for p in b.pedidos_sin_resolver(ambiente="prod")] == [[]]
    a.anotar_avisado(nro=1, operacion="presu-1", por="k", **VENTA)
    assert [p["avisado"] for p in a.pedidos_sin_resolver(ambiente="prod")] == [["k"]]
    a.registrar(**fila(1))
    assert [p["avisado"] for p in b.pedidos_sin_resolver(ambiente="prod")] == [[]]
    assert a.pedidos_sin_resolver(ambiente="prod") == []


def test_aislamiento_de_las_recuperadas_y_las_vistas(sin_rls):
    a, b = sin_rls
    a.anotar_recuperada(**SERIE, nro=1)
    a.registrar(**fila(1))
    b.registrar(**fila(1))                                   # la misma factura en B, que nunca se recuperó
    assert b.recuperadas_sin_ver(ambiente="prod") == [] and len(a.recuperadas_sin_ver(ambiente="prod")) == 1
    b.anotar_recuperada(**SERIE, nro=1)
    a.anotar_vistas(hasta_id=10 ** 12, ambiente="prod")
    assert [f["nro"] for f in b.recuperadas_sin_ver(ambiente="prod")] == [1]
    a.registrar(**fila(1, tipo_cbte=13, cae="n", cbte_asoc_nro=1))      # A la anula: la de B sigue vigente
    assert [f["nro"] for f in b.recuperadas_sin_ver(ambiente="prod")] == [1]


def test_la_marca_de_vistas_y_la_nota_de_credito_son_por_ambiente(conn_de_tenant, tenant_a):  # noqa: F811
    a = AfipComprobanteStore(conn_de_tenant(tenant_a), tenant_a)
    for nro in (1, 2):
        a.anotar_recuperada(**SERIE, nro=nro)
        a.registrar(**fila(nro))
    a.registrar(**fila(1, tipo_cbte=13, cae="n", cbte_asoc_nro=1))
    assert [f["nro"] for f in a.recuperadas_sin_ver(ambiente="prod")] == [2]
    assert a.recuperadas_sin_ver(ambiente="dev") == []
    a.anotar_vistas(hasta_id=10 ** 12, ambiente="dev")
    assert a.recuperadas_sin_ver(ambiente="prod")


def test_aislamiento_de_la_familia_de_un_presupuesto(sin_rls):
    a, b = sin_rls
    presupuestos = PresupuestoStore(b._conn_factory, b._cid)
    datos = {"concepto": "c", "receptor": {"nombre": "x"},
             "items": [{"descripcion": "a", "cantidad": "1", "precio_unitario": "1"}]}
    viejo = presupuestos.crear(**datos)["id"]
    nuevo = presupuestos.crear(**datos, reemplaza_a=viejo)["id"]
    a.registrar(**fila(1, idem_key=f"presu-{viejo}-r2"))      # de otra cuenta, con la clave de un presupuesto de B
    assert b.facturas_de_la_familia(f"presu-{nuevo}", ambiente="prod") == []
    b.registrar(**fila(2, idem_key=f"presu-{viejo}-r2"))
    assert [f["nro"] for f in b.facturas_de_la_familia(f"presu-{nuevo}-r1", ambiente="prod")] == [2]
    assert a.facturas_de_la_familia(f"presu-{nuevo}", ambiente="prod") == []
    assert b.facturas_de_la_familia(f"presu-{nuevo}", ambiente="dev") == []
    assert b.facturas_de_la_familia(f"presu-{viejo}", ambiente="prod") == []           # la propia no es de otro
    assert b.facturas_de_la_familia("suelta", ambiente="prod") == []
    assert b.familia(f"presu-{nuevo}-r1") == {f"presu-{viejo}"} and b.familia("suelta") == set()
    assert a.familia(f"presu-{nuevo}") == set()


def test_aislamiento_de_la_factura_de_un_presupuesto(sin_rls):
    a, b = sin_rls
    for clave in ("presu-7", "presu-7-r3"):
        a.registrar(**fila(1, idem_key=clave, punto_venta=len(clave)))
    assert b.por_idem_key("presu-7", ambiente="prod") is None and b.por_idem_key("presu-7-r9", ambiente="prod") is None


# -- Otra venta resuelve la duda de ésta mientras ésta sigue abierta o se corrige ------------------------

ANA = {"nombre": "Ana", "doc_tipo": 96, "doc_nro": "30111222", "condicion_iva": 5}


@pytest.fixture
def pdfs(monkeypatch):
    hechos = []

    @activity.defn(name="generar_pdf_comprobante")
    async def anotar(cid, cuit, tpl, params, nro, tipo, pv, ambiente=None):
        hechos.append((cuit, pv, nro))
        return {}
    monkeypatch.setattr(sys.modules[__name__], "pdf", anotar)
    return hechos


async def otra_venta_la_recupera(w):
    otra = await w.suelta("888")
    assert pregunta_por_la_recuperada(await _emitir(otra))
    assert (await otra.emitir())["estado"] == "entregada"


@pytest.mark.parametrize("cambia", [True, False])
def test_el_borrador_abierto_no_entrega_la_anulada(libre, conn_de_tenant, pdfs, cambia):  # noqa: F811
    async def guion(w):
        pid = await w.nuevo(receptor=ANA)
        await w.en_duda(await w.abrir(pid))
        abierto = await w.abrir(pid)
        await otra_venta_la_recupera(w)
        anular(libre, 1)
        if cambia:
            await _corregir(abierto, "777", "Ana", "30111222")
        r = await _emitir(abierto)
        assert (r["estado"], r["motivo_codigo"]) == ("rechazada", "factura_recuperada") and "se anuló" in r["motivo"], r
        assert facturas(w.arca) == [1, 2] and [p[2] for p in pdfs] == [2]
        assert (await _emitir(await w.abrir(pid)))["estado"] == "entregada"         # y no queda trabado
        assert facturas(w.arca) == [1, 2, 3]
    por_la_app(libre, conn_de_tenant, guion)


@pytest.mark.parametrize("cambia", [True, False])
def test_recuperada_por_otra_venta_y_la_clave_cambio_en_homologacion(libre, conn_de_tenant, pdfs, cambia):  # noqa: F811
    async def guion(w):
        pid = await w.nuevo(receptor=ANA)
        await w.en_duda(await w.abrir(pid))
        credencial(libre, conn_de_tenant, "dev")
        assert (await _emitir(await w.abrir(pid)))["estado"] == "entregada"
        credencial(libre, conn_de_tenant, "prod")
        abierto = await w.abrir(pid)
        if cambia:
            await _corregir(abierto, "777", "Ana", "30111222")
        await otra_venta_la_recupera(w)
        r = await _emitir(abierto)
        assert facturas(w.arca) == [1, 2], r
        assert (r["estado"], r["motivo_codigo"]) == ("rechazada", "factura_recuperada"), r
        assert len(pdfs) == 2                                       # la de prueba y la otra venta
    por_la_app(libre, conn_de_tenant, guion)


def test_el_borrador_con_otro_cuit_no_entrega_la_recuperada(m, cuits):  # noqa: F811
    _perdida(m, factura(100.0), "presu-1")
    d = pregunta(m, factura(7.0), "x", cuit=OTRO_CUIT)
    pedir(m, factura(7.0), "x", d["id"], cuit=OTRO_CUIT)
    assert frena(m, factura(100.0), "presu-1", cuit=OTRO_CUIT) == "ComprobantePorRevisar"
    assert facturas(cuits.a) == [1] and facturas(cuits.b) == [1]


@pytest.mark.parametrize("quien", ["corrige", "la_corrigen"])
def test_el_si_de_otra_venta_no_alcanza_a_la_familia(m, cuits, conn_de_tenant, quien):  # noqa: F811
    presupuestos = PresupuestoStore(conn_de_tenant(m.cid), m.cid)
    datos = {"concepto": "c", "receptor": {"nombre": "x"},
             "items": [{"descripcion": "a", "cantidad": "1", "precio_unitario": "1"}]}
    viejo = presupuestos.crear(**datos)["id"]
    nuevo = presupuestos.crear(**datos, reemplaza_a=viejo)["id"]
    duda, sigue = (viejo, nuevo) if quien == "corrige" else (nuevo, viejo)
    _perdida(m, factura(100.0), f"presu-{duda}")
    cuits.sueltos.add(CUIT)
    d = pregunta(m, factura(7.0), "x", cuit=OTRO_CUIT)
    pedir(m, factura(7.0), "x", d["id"], cuit=OTRO_CUIT)
    pedir(m, factura(8.0), "y", cuit=OTRO_CUIT)                                         # una ajena ya no pregunta
    d = pregunta(m, factura(90.0), f"presu-{sigue}", cuit=OTRO_CUIT)
    pedir(m, factura(90.0), f"presu-{sigue}", d["id"], cuit=OTRO_CUIT)
    m.libro.marcar_anulada(cuit=OTRO_CUIT, tipo_cbte=FACTURA, punto_venta=1, nro=3, nro_nota_credito=1, ambiente="prod")
    pedir(m, factura(91.0), f"presu-{sigue}-r9", cuit=OTRO_CUIT)                        # ya contestó: no se le pregunta otra vez


def test_una_suelta_cargada_igual_con_otro_cuit_pregunta(m, cuits):  # noqa: F811
    _perdida(m, factura(100.0), "a")
    d = pregunta(m, factura(100.0), "b", cuit=OTRO_CUIT)
    assert facturas(cuits.b) == [] and CUIT in d["motivo"]


# -- A y B numeran cada una desde 1: la nota de una letra no anula a la otra -------------------------------

def _de(tipo, total=100.0):
    return {**factura(total), "CbteTipo": tipo}


def _a1_anulada(m):  # noqa: F811
    pedir(m, _de(1, 500.0), "otra")
    nota = {**_de(3), "CbtesAsoc": [{"Tipo": 1, "PtoVta": 1, "Nro": 1}]}
    act._emitir_sync(m.cid, CUIT, nota, "nc", "nc", "x", act._reservar_numero_sync(m.cid, CUIT, 1, 3))


def test_la_nota_de_la_otra_letra_no_anula_a_esta(m):  # noqa: F811
    _a1_anulada(m)
    pedir(m, _de(6), "presu-1")
    r = pedir(m, _de(6), "presu-1")                                 # la activity se reintenta
    assert (r["duplicado"], r["tipo_cbte"], r["nro"]) == (True, 6, 1)
    assert frena(m, _de(6, 90.0), "presu-1-r9") == "FacturaRecuperadaDistinta"
    assert frena(m, _de(6), "suelta") == "FacturaRepetida"


def test_la_nota_de_la_otra_letra_no_calla_la_pregunta(m, conn_de_tenant):  # noqa: F811
    presupuestos = PresupuestoStore(conn_de_tenant(m.cid), m.cid)
    datos = {"concepto": "c", "receptor": {"nombre": "x"},
             "items": [{"descripcion": "a", "cantidad": "1", "precio_unitario": "1"}]}
    viejo = presupuestos.crear(**datos)["id"]
    nuevo = presupuestos.crear(**datos, reemplaza_a=viejo)["id"]
    _a1_anulada(m)
    _perdida(m, _de(6), f"presu-{viejo}")
    assert "Había salido" in pregunta(m, _de(6, 7.0), "x")["motivo"]
    pregunta(m, _de(6, 90.0), f"presu-{nuevo}")


def test_la_familia_cuenta_la_que_no_dice_su_ambiente(m, conn_de_tenant):  # noqa: F811
    presupuestos = PresupuestoStore(conn_de_tenant(m.cid), m.cid)
    datos = {"concepto": "c", "receptor": {"nombre": "x"},
             "items": [{"descripcion": "a", "cantidad": "1", "precio_unitario": "1"}]}
    viejo = presupuestos.crear(**datos)["id"]
    nuevo = presupuestos.crear(**datos, reemplaza_a=viejo)["id"]
    m.fila_vieja(1, "REAL-1", clave=f"presu-{viejo}")
    assert "se corrigió" in pregunta(m, factura(90.0), f"presu-{nuevo}")["motivo"]


def test_del_mismo_numero_la_recuperada_es_de_quien_lo_pidio_ultimo(m):  # noqa: F811
    _sin_salir(m, factura(100.0), "presu-1")
    _sin_salir(m, factura(100.0), "s")
    _perdida(m, factura(100.0), "presu-1")
    pregunta(m, factura(7.0), "x")
    assert m.libro.por_idem_key("presu-1", ambiente="prod") and not m.libro.por_idem_key("s", ambiente="prod")


def test_el_si_de_otra_venta_no_alcanza_a_una_igual_reciente(m, cuits):  # noqa: F811
    _perdida(m, factura(100.0), "s1")
    cuits.sueltos.add(CUIT)
    d = pregunta(m, factura(7.0), "x", cuit=OTRO_CUIT)
    pedir(m, factura(7.0), "x", d["id"], cuit=OTRO_CUIT)
    d = pregunta(m, factura(100.0), "s2", cuit=OTRO_CUIT)
    pedir(m, factura(100.0), "s2", d["id"], cuit=OTRO_CUIT)
    with closing(m.conn()) as conn, conn.cursor() as cur:               # pasado el plazo, es otra cuota
        cur.execute("UPDATE uc_factory.copiloto_eventos SET created_at = created_at - interval '60 days' "
                    "WHERE cliente_id=%s", (m.cid,))
        cur.execute("UPDATE uc_factory.afip_comprobantes SET created_at = created_at - interval '60 days' "
                    "WHERE cliente_id=%s", (m.cid,))
        conn.commit()
    pedir(m, factura(100.0), "s3", cuit=OTRO_CUIT)


def test_una_igual_reciente_con_otro_cuit_pregunta_y_lo_nombra(m, cuits):  # noqa: F811
    _perdida(m, factura(100.0), "s1")
    d = pregunta(m, factura(7.0), "x", cuit=OTRO_CUIT)
    pedir(m, factura(7.0), "x", d["id"], cuit=OTRO_CUIT)
    d = pregunta(m, factura(100.0), "s2", cuit=OTRO_CUIT)
    assert CUIT in d["motivo"] and "igual" in d["motivo"]
    pedir(m, factura(100.0), "s2", d["id"], cuit=OTRO_CUIT)


def test_la_pendiente_de_otro_borrador_se_avisa_aunque_coincida(m):  # noqa: F811
    _perdida(m, factura(100.0), "presu-1")
    assert frena(m, factura(100.0), "presu-1-r9") == "FacturaRecuperadaDistinta"
    assert facturas(m.arca["prod"]) == [1]
