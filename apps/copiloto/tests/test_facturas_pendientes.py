"""E1.178: la factura cargada que no salió se encuentra, se reintenta tocando y no sale dos veces."""
from __future__ import annotations

import asyncio
import re
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta

import pytest
from fastapi import HTTPException
from temporalio import activity
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import UnsandboxedWorkflowRunner, Worker

import afip_factura_activities as act
import afip_factura_workflow as wf
import web
from afip_factura_workflow import FacturaWorkflow
from afip_rules import motivo_puede_ser_la_misma
from test_afip_libro_por_ambiente import m  # noqa: F401 - fixture
from test_afip_stores_integracion import limpiar, tenant_a, tenant_b  # noqa: F401 - fixtures
from test_dos_notas_de_credito import CUIT, mundo  # noqa: F401 - fixture
from test_factura_en_duda import HOY, PERFIL, facturas

SIN_DOC = {"nombre": "", "tipo_doc": 99, "nro_doc": "0"}
CON_CUIL = {"nombre": "Ana", "tipo_doc": 86, "nro_doc": "27222222228"}
BETO = {"nombre": "Beto", "tipo_doc": 96, "nro_doc": "30111223"}
CLIENTE = {"nombre": "Ana", "tipo_doc": 96, "nro_doc": "22222222"}


class Casa:
    def __init__(self, client):
        self.client, self.listar = client, web.make_listar_facturas_pendientes(client)
        self.ver, self.confirmar = web.make_consultar_factura(client), web.make_confirmar_factura(client)
        self.cancelar = web.make_cancelar_factura(client)

    async def abrir(self, cuenta="t", cargar=True, precio="100", cliente=CLIENTE, i=None):
        i = i or uuid.uuid4().hex
        h = await self.client.start_workflow("FacturaWorkflow", args=[cuenta, CUIT, i],
                                             id=web._wf_id_factura(cuenta, i), task_queue="q")
        if cargar:
            await h.signal("cargar_cliente", cliente)
            await h.signal("cargar_datos_venta", {"fecha": HOY.isoformat(), "concepto": 1, "condicion_venta": "contado"})
            await h.signal("agregar_item", {"descripcion": "a", "cantidad": "1", "precio_unitario": precio})
        return i

    async def hasta(self, i, cond, cuenta="t"):
        for _ in range(400):
            e = await self.ver(cuenta, i)
            if cond(e):
                return e
            await asyncio.sleep(0.02)
        raise AssertionError(e)

    async def emitir(self, i, cond, cuenta="t"):
        e = await self.hasta(i, lambda x: x["estado"] == "esperando_confirmacion", cuenta)
        assert (await self.confirmar(cuenta, i, e["token_confirmacion"]))["aceptado"]
        return await self.hasta(i, cond, cuenta)

    async def lista(self, cond, cuenta="t"):
        """La lista de Temporal se actualiza un instante después."""
        for _ in range(100):
            r = await self.listar(cuenta)
            if cond(r["facturas"]):
                return r
            await asyncio.sleep(0.1)
        raise AssertionError(r)


@asynccontextmanager
async def casa(abierta=None, **del_worker):
    @activity.defn(name="cargar_contexto_factura")
    async def contexto(*a) -> dict:
        if abierta:
            await abierta.wait()
        return {"tiene_certificado": True, "ambiente": act._ambiente_activo(*a[:2]) or "dev", "perfil": PERFIL}

    @activity.defn(name="generar_pdf_comprobante")
    async def pdf(*a) -> dict:
        return {}

    async with await WorkflowEnvironment.start_local() as env:
        async with Worker(env.client, task_queue="q", workflows=[FacturaWorkflow],
                          workflow_runner=UnsandboxedWorkflowRunner(),
                          activities=[contexto, pdf, act.emitir_comprobante, act.reservar_numero_comprobante,
                                      act.buscar_emision_registrada], **del_worker):
            yield Casa(env.client)


no_salio = lambda e: e["intentos_sin_salir"] and e["estado"] == "esperando_confirmacion"  # noqa: E731


@pytest.mark.asyncio
@pytest.mark.parametrize("otra", [None, timedelta(hours=24)], ids=["el-plazo-de-verdad", "otro-plazo"])
async def test_la_que_no_salio_se_lista_sale_solo_al_confirmar_y_deja_la_lista(mundo, monkeypatch, otra):
    if otra:
        monkeypatch.setattr(wf, "VENTANA_SIN_SALIR", otra)
    ventana = otra or timedelta(days=5)       # lo que eligió el dueño para la que no salió
    arca, _, _ = mundo
    async with casa() as c:
        a, b, vacia, otra = (await c.abrir(), await c.abrir(precio="7"), await c.abrir(cargar=False),
                             await c.abrir("t-2"))
        cancelada = await c.abrir()
        await c.cancelar("t", cancelada)
        arca.caida = 99
        antes = await c.emitir(a, no_salio)
        r = await c.lista(lambda f: len(f) == 2)
        por_id = {f["factura_id"]: f for f in r["facturas"]}
        assert set(por_id) == {a, b} and (r["sin_leer"], r["hay_mas"]) == (0, False)
        f = por_id[a]
        assert (f["situacion"], f["cliente"], f["total"], f["aviso"]) == (
            "no_salio", "Ana", "100.00", antes["aviso_no_salio"])
        falta = datetime.fromisoformat(f["vence"]) - datetime.now().astimezone()
        assert ventana - timedelta(minutes=1) < falta <= ventana
        assert por_id[b]["situacion"] == "sin_terminar" and por_id[b]["aviso"] is None
        falta = datetime.fromisoformat(por_id[b]["vence"]) - datetime.now().astimezone()
        assert timedelta(hours=23) < falta <= timedelta(hours=24)    # la que se dejó a medias no cambia
        assert [x["factura_id"] for x in (await c.listar("t-2"))["facturas"]] == [otra]
        arca.caida = 0
        await asyncio.sleep(1)
        await c.listar("t")
        assert facturas(arca) == []                                   # mirar la lista no emite
        await c.emitir(a, lambda e: e["terminado"])
        assert facturas(arca) == [1]
        await c.lista(lambda f: [x["factura_id"] for x in f] == [b])


@pytest.mark.asyncio
async def test_la_que_vence_se_dice_y_una_emitida_no_aparece(mundo, monkeypatch):
    for m in (wf, web):
        monkeypatch.setattr(m, "VENTANA_SIN_SALIR", timedelta(seconds=2))
    arca, _, _ = mundo
    async with casa() as c:
        sale = await c.abrir(precio="7")
        await c.emitir(sale, lambda e: e["terminado"])
        a = await c.abrir()
        arca.caida = 99
        await c.emitir(a, no_salio)
        r = await c.lista(lambda f: [x["situacion"] for x in f] == ["vencida"])
        assert (r["facturas"][0]["factura_id"], r["facturas"][0]["cliente"]) == (a, "Ana")


@pytest.mark.asyncio
@pytest.mark.parametrize("fallo", [True, False], ids=["no-salio", "sin-terminar"])
async def test_si_la_misma_venta_salio_aparte_pregunta_aunque_hayan_pasado_las_12_horas(m, monkeypatch, fallo):
    """Quedó pendiente, se cargó de nuevo y salió; días después se toca «Reintentar» en la vieja. Con el libro real."""
    monkeypatch.setattr(act, "VENTANA_REPETIDA", timedelta(0))        # ya pasó
    arca = m.arca[act._ambiente_activo(m.cid, CUIT)]
    async with casa() as c:
        sale = lambda e: e["terminado"] or e["repetida"]  # noqa: E731
        await c.emitir(await c.abrir(m.cid), sale, m.cid)             # una igual de antes de cargar ésta: no cuenta
        vieja = await c.abrir(m.cid)
        if fallo:
            arca.caida = 99
            await c.emitir(vieja, no_salio, m.cid)
            arca.caida = 0
        nueva = await c.emitir(await c.abrir(m.cid), sale, m.cid)
        assert nueva["estado"] == "entregada" and facturas(arca) == [1, 2]
        e = await c.emitir(vieja, sale, m.cid)
        assert e["repetida"] and facturas(arca) == [1, 2]


@pytest.mark.asyncio
async def test_la_que_no_se_puede_leer_se_cuenta(mundo, monkeypatch):
    monkeypatch.setattr(web, "_TOPE_LECTURA_PENDIENTE", timedelta(seconds=1))
    async with await WorkflowEnvironment.start_local() as env:        # sin worker: nadie contesta
        c = Casa(env.client)
        await c.abrir()
        for _ in range(50):
            r = await c.listar("t")
            if r["sin_leer"]:
                break
            await asyncio.sleep(0.1)
        assert (r["facturas"], r["sin_leer"]) == ([], 1)


@pytest.mark.asyncio
async def test_sin_cliente_no_se_inventa_un_total_y_la_que_se_esta_emitiendo_se_ve(mundo):
    arca, _, _ = mundo
    async with casa() as c:
        sola = await c.abrir(cargar=False)
        await c.client.get_workflow_handle(web._wf_id_factura("t", sola)).signal(
            "agregar_item", {"descripcion": "a", "cantidad": "1", "precio_unitario": "3"})
        r = await c.lista(lambda f: len(f) == 1)
        assert (r["facturas"][0]["cliente"], r["facturas"][0]["total"]) == (None, None)
        await c.cancelar("t", sola)
        a = await c.abrir()
        arca.antes_de_emitir = lambda: time.sleep(4)
        await c.emitir(a, lambda e: e["estado"] == "emitiendo")
        r = await c.lista(lambda f: len(f) == 1)
        assert r["facturas"][0]["situacion"] == "emitiendo" and r["facturas"][0]["vence"] is None
        await c.hasta(a, lambda e: e["terminado"])


@pytest.mark.asyncio
@pytest.mark.parametrize("vieja,aparte,pregunta", [
    ({}, {"cliente": SIN_DOC}, True), ({"cliente": SIN_DOC}, {}, True), ({}, {"precio": "100.50"}, True),
    ({"cliente": SIN_DOC}, {"cliente": SIN_DOC}, True),
    ({}, {"cliente": CON_CUIL}, True), ({"cliente": CON_CUIL}, {}, True),
    ({}, {"cliente": BETO}, False), ({}, {"cliente": BETO, "precio": "7"}, False)],
    ids=["aparte-sin-documento", "vieja-sin-documento", "otro-importe", "las-dos-sin-documento", "aparte-con-cuil",
         "vieja-con-cuil", "otro-cliente",
         "otra-venta"])
async def test_la_pendiente_pregunta_si_mientras_tanto_salio_una_parecida(m, monkeypatch, vieja, aparte, pregunta):
    for v in ("VENTANA_REPETIDA", "VENTANA_REPETIDA_SIN_DOCUMENTO"):
        monkeypatch.setattr(act, v, timedelta(0))
    arca = m.arca[act._ambiente_activo(m.cid, CUIT)]
    sale = lambda e: e["terminado"] or e["repetida"]  # noqa: E731
    async with casa() as c:
        a = await c.abrir(m.cid, **vieja)
        arca.caida = 99
        await c.emitir(a, no_salio, m.cid)
        arca.caida = 0
        await c.emitir(await c.abrir(m.cid, **aparte), sale, m.cid)
        e = await c.emitir(a, sale, m.cid)
        assert (bool(e["repetida"]), facturas(arca)) == (pregunta, [1] if pregunta else [1, 2])
        if pregunta:                        # contestar que es otra la emite, sin volver a preguntar
            assert "00001-00000001" in e["motivo"]
            assert (await c.confirmar(m.cid, a, e["repetida"]["token"]))["aceptado"]
            assert (await c.hasta(a, lambda x: x["terminado"], m.cid))["estado"] == "entregada"
            assert facturas(arca) == [1, 2]


@pytest.mark.asyncio
async def test_si_hay_mas_que_el_tope_se_dice_y_las_emitidas_no_tapan_a_la_vencida(mundo, monkeypatch):
    monkeypatch.setattr(web, "TOPE_FACTURAS_ABIERTAS", 2)
    monkeypatch.setattr(web, "TOPE_FACTURAS_VENCIDAS", 1)
    for mod in (wf, web):
        monkeypatch.setattr(mod, "VENTANA_SIN_SALIR", timedelta(seconds=3))
    arca, _, _ = mundo
    async with casa() as c:
        a = await c.abrir()
        arca.caida = 99
        await c.emitir(a, no_salio)
        arca.caida = 0
        await c.lista(lambda f: [x["situacion"] for x in f] == ["vencida"])
        for p in ("7", "8", "9"):
            await c.emitir(await c.abrir(precio=p), lambda e: e["terminado"])
        r = await c.lista(lambda f: [x["factura_id"] for x in f] == [a])
        assert r["hay_mas"] is False
        for p in ("1", "2", "3"):
            await c.abrir(precio=p)
        for _ in range(50):
            r = await c.listar("t")
            if r["hay_mas"]:
                break
            await asyncio.sleep(0.1)
        assert r["hay_mas"] is True and len(r["facturas"]) == 3


@pytest.mark.asyncio
async def test_si_tardan_contesta_a_tiempo_con_lo_que_pudo(mundo, monkeypatch):
    monkeypatch.setattr(web, "_TOPE_LEER_TODAS", timedelta(seconds=1))
    async with await WorkflowEnvironment.start_local() as env:        # sin worker
        c = Casa(env.client)
        for _ in range(15):
            await c.abrir()
        for _ in range(20):
            antes = time.monotonic()
            r = await c.listar("t")
            if r["sin_leer"] == 15:
                break
        assert r["sin_leer"] == 15 and time.monotonic() - antes < 3


@pytest.mark.asyncio
async def test_mientras_carga_la_cuenta_lo_cargado_ya_se_ve(mundo):
    abierta = asyncio.Event()
    async with casa(abierta) as c:
        i = await c.abrir()
        r = await c.lista(lambda f: len(f) == 1)
        assert (r["facturas"][0]["situacion"], r["facturas"][0]["vence"]) == ("sin_terminar", None)
        abierta.set()
        await c.hasta(i, lambda e: e["vence"])


@pytest.mark.asyncio
@pytest.mark.parametrize("origen", ["presu-900", "dictado-abc123"], ids=["desde-un-presupuesto", "desde-el-chat"])
async def test_la_pendiente_pregunta_contra_la_hecha_desde_otro_lado(m, monkeypatch, origen):
    monkeypatch.setattr(act, "VENTANA_REPETIDA", timedelta(0))
    arca = m.arca[act._ambiente_activo(m.cid, CUIT)]
    sale = lambda e: e["terminado"] or e["repetida"]  # noqa: E731
    async with casa() as c:
        vieja = await c.abrir(m.cid)
        arca.caida = 99
        await c.emitir(vieja, no_salio, m.cid)
        arca.caida = 0
        await c.emitir(await c.abrir(m.cid, i=origen), sale, m.cid)
        e = await c.emitir(vieja, sale, m.cid)
        assert e["repetida"] and facturas(arca) == [1]


@pytest.mark.asyncio
async def test_con_solo_la_fecha_cargada_ya_se_ve(mundo):
    async with casa() as c:
        i = await c.abrir(cargar=False)
        await c.client.get_workflow_handle(web._wf_id_factura("t", i)).signal(
            "cargar_datos_venta", {"fecha": HOY.isoformat(), "concepto": 1, "condicion_venta": "contado"})
        r = await c.lista(lambda f: len(f) == 1)
        assert (r["facturas"][0]["situacion"], r["facturas"][0]["total"]) == ("sin_terminar", None)


@pytest.mark.asyncio
async def test_si_temporal_no_contesta_al_listar_es_503():
    class Caido:
        async def list_workflows(self, *a, **k):
            raise RuntimeError("sin conexión")
            yield  # lo vuelve un generador asíncrono, como el real

    with pytest.raises(HTTPException) as e:
        await web.make_listar_facturas_pendientes(Caido())("t")
    assert e.value.status_code == 503


async def _sacar(c, cid, **k):
    """Carga y emite contestando «es otra» a lo que pregunte."""
    b = await c.abrir(cid, **k)
    e = await c.emitir(b, lambda x: x["terminado"] or x["repetida"], cid)
    while not e["terminado"]:
        t = e["repetida"]["token"]
        assert (await c.confirmar(cid, b, t))["aceptado"]
        e = await c.hasta(b, lambda x: x["terminado"] or x["repetida"] and x["repetida"]["token"] != t, cid)
    assert e["estado"] == "entregada", e


def _nombradas(motivo):
    return [int(n) for n in re.findall(r"00001-(\d{8})", motivo)]


async def _pendiente_que_no_salio(c, m, arca):
    a = await c.abrir(m.cid)
    arca.caida = 99
    await c.emitir(a, no_salio, m.cid)
    arca.caida = 0
    return a


@pytest.mark.asyncio
async def test_con_una_igual_y_mas_de_cinco_parecidas_tambien_dice_que_hay_mas(m, monkeypatch):
    for v in ("VENTANA_REPETIDA", "VENTANA_REPETIDA_SIN_DOCUMENTO"):
        monkeypatch.setattr(act, v, timedelta(0))
    arca = m.arca[act._ambiente_activo(m.cid, CUIT)]
    async with casa() as c:
        a = await _pendiente_que_no_salio(c, m, arca)
        for precio in ("200", "201", "202", "203", "204", "205", "100"):     # seis parecidas y, la última, una igual
            await _sacar(c, m.cid, precio=precio)
        e = await c.emitir(a, lambda x: x["terminado"] or x["repetida"], m.cid)
        assert sorted(_nombradas(e["motivo"])) == [2, 3, 4, 5, 6, 7] and "Hay más" in e["motivo"], e["motivo"]


@pytest.mark.asyncio
async def test_una_igual_que_ademas_es_recuperada_se_nombra_una_vez(m, monkeypatch):
    """Una parecida salió bien y una igual quedó sin respuesta: se recupera al confirmar la pendiente."""
    for v in ("VENTANA_REPETIDA", "VENTANA_REPETIDA_SIN_DOCUMENTO"):
        monkeypatch.setattr(act, v, timedelta(0))
    arca = m.arca[act._ambiente_activo(m.cid, CUIT)]
    async with casa() as c:
        a = await _pendiente_que_no_salio(c, m, arca)
        await _sacar(c, m.cid, precio="200")
        real = arca.createVoucher

        def crear_y_cortar(data):
            arca.perder = 1
            try:
                return real(data)
            finally:
                arca.caida = 99

        arca.createVoucher = crear_y_cortar
        e = await c.emitir(await c.abrir(m.cid), lambda x: x["terminado"] or x["repetida"], m.cid)
        assert e["estado"] == "rechazada", e
        del arca.createVoucher
        arca.caida = arca.perder = 0
        x = await c.abrir(m.cid, cliente=BETO, precio="7")            # al emitir otra se recupera la que quedó en duda
        assert (await c.emitir(x, lambda y: y["terminado"] or y["repetida"], m.cid))["repetida"]
        await c.cancelar(m.cid, x)
        e = await c.emitir(a, lambda y: y["terminado"] or y["repetida"], m.cid)
        assert sorted(_nombradas(e["motivo"])) == [1, 2] and len(facturas(arca)) == 2, e["motivo"]


def test_si_hay_mas_de_cinco_parecidas_lo_dice():
    f = [{"punto_venta": 1, "nro": n} for n in range(6, 0, -1)]
    assert "Hay más: fijate en Mis comprobantes." in motivo_puede_ser_la_misma([], [], None, CUIT, f)
    assert "Hay más" not in motivo_puede_ser_la_misma([], [], None, CUIT, f[:5])
