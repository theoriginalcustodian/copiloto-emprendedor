"""E1.172: si ARCA no atiende, la factura cargada sigue ahí y se emite recién cuando la persona lo confirma otra vez."""
from __future__ import annotations

import asyncio
import uuid

import pytest
from temporalio import activity
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer, Worker

import afip_factura_activities as act
from afip_factura_workflow import FacturaWorkflow
from afip_rules import motivo_de_no_iniciada
from test_dos_notas_de_credito import CUIT, emitir, factura, mundo  # noqa: F401 - fixture
from test_factura_en_duda import HOY, PERFIL, facturas


class Flujo:
    def __init__(self, h):
        self.h = h

    async def ver(self, cond):
        for _ in range(600):
            e = await self.h.query("estado")
            if cond(e):
                return e
            await asyncio.sleep(0.02)
        raise AssertionError(e)

    async def confirmar(self, token):
        return await self.h.execute_update("confirmar", token)

    def espera(self, intentos=0):
        return self.ver(lambda e: e["estado"] == "esperando_confirmacion" and e["intentos_sin_salir"] == intentos)

    def fin(self):
        return self.ver(lambda e: e["terminado"])


async def con_factura(guion, reserva=act.reservar_numero_comprobante):
    @activity.defn(name="cargar_contexto_factura")
    async def contexto(*a) -> dict:
        return {"tiene_certificado": True, "perfil": PERFIL}

    @activity.defn(name="generar_pdf_comprobante")
    async def pdf(*a) -> dict:
        return {}

    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue="q", workflows=[FacturaWorkflow],
                          activities=[contexto, pdf, act.emitir_comprobante, reserva,
                                      act.buscar_emision_registrada]):
            i = uuid.uuid4().hex
            h = await env.client.start_workflow(FacturaWorkflow.run, args=["t", CUIT, i], id=i, task_queue="q")
            await h.signal("cargar_cliente", {"nombre": "X", "tipo_doc": 96, "nro_doc": "30111222"})
            await h.signal("cargar_datos_venta", {"fecha": HOY.isoformat(), "concepto": 1, "condicion_venta": "contado"})
            await h.signal("agregar_item", {"descripcion": "a", "cantidad": "1", "precio_unitario": "100"})
            f = Flujo(h)
            await guion(f)
            await Replayer(workflows=[FacturaWorkflow]).replay_workflow(await h.fetch_history())


CARGADO = ("items", "receptor", "datos_venta", "total")


@pytest.mark.asyncio
async def test_a_queda_lo_cargado_y_sale_una_sola_al_confirmar_de_nuevo(mundo):
    arca, _, _ = mundo

    async def guion(f):
        antes = await f.espera()
        for n in (1, 2):
            arca.caida = 99
            e = await f.espera(n - 1)
            assert (await f.confirmar(e["token_confirmacion"]))["aceptado"]
            e = await f.espera(n)
            assert [e[c] for c in CARGADO] == [antes[c] for c in CARGADO]
            assert e["aviso_no_salio"].startswith("No pudimos comunicarnos") and "minutos" not in e["aviso_no_salio"]
            assert e["motivo"] is None and not e["terminado"]
        arca.caida = 0
        await asyncio.sleep(1)
        assert facturas(arca) == []                     # volvió ARCA y nadie confirmó: no sale
        for viejo in (antes["token_confirmacion"],):    # un toque de antes que llega tarde
            r = await f.confirmar(viejo)
            assert (r["aceptado"], r["motivo_codigo"]) == (False, "token_desactualizado")
        assert (await f.h.query("estado"))["aviso_no_salio"]        # un toque viejo no tapa por qué no salió
        assert (await f.confirmar(e["token_confirmacion"]))["aceptado"]
        fin = await f.fin()
        assert (fin["estado"], fin["aviso_no_salio"], facturas(arca)) == ("entregada", None, [1])
    await con_factura(guion)


@pytest.mark.asyncio
async def test_b_se_puede_cancelar_o_corregir_despues_del_corte(mundo):
    arca, _, _ = mundo

    async def guion(f):
        arca.caida = 99
        e = await f.espera()
        await f.confirmar(e["token_confirmacion"])
        await f.espera(1)
        await f.h.signal("agregar_item", {"descripcion": "b", "cantidad": "1", "precio_unitario": "5"})
        e = await f.ver(lambda x: len(x["items"]) == 2)
        assert e["estado"] == "esperando_confirmacion"
        assert (await f.h.execute_update("cancelar"))["aceptado"]
        fin = await f.fin()
        assert (fin["estado"], fin["motivo"], fin["aviso_no_salio"], facturas(arca)) == ("cancelada", None, None, [])
    await con_factura(guion)


@pytest.mark.asyncio
async def test_d_con_la_pregunta_de_repetida_el_corte_se_cuenta_y_la_pregunta_sigue(mundo):
    arca, _, _ = mundo
    emitir({**factura(), "CbteFch": HOY.strftime("%Y%m%d")}, "la-primera")

    async def guion(f):
        await f.confirmar((await f.espera())["token_confirmacion"])
        e = await f.ver(lambda x: x["repetida"])
        arca.caida = 99
        assert (await f.confirmar(e["repetida"]["token"]))["aceptado"]
        e = await f.espera(1)
        assert e["repetida"] and (e["motivo_codigo"], e["aviso_no_salio"][:10]) == ("factura_repetida", "No pudimos")
        arca.caida = 0
        assert (await f.confirmar(e["repetida"]["token"]))["aceptado"]
        assert (await f.fin())["estado"] == "entregada" and facturas(arca) == [1, 2]
    await con_factura(guion)


@pytest.mark.asyncio
async def test_d_al_confirmar_de_nuevo_el_aviso_se_va_aunque_despues_la_frene_otra_cosa(mundo):
    arca, _, _ = mundo
    emitir({**factura(), "CbteFch": HOY.strftime("%Y%m%d")}, "la-primera")

    async def guion(f):
        arca.caida = 99
        await f.confirmar((await f.espera())["token_confirmacion"])
        e = await f.espera(1)
        arca.caida = 0
        await f.confirmar(e["token_confirmacion"])
        e = await f.ver(lambda x: x["repetida"])
        assert (e["aviso_no_salio"], e["intentos_sin_salir"], facturas(arca)) == (None, 1, [1])
        await f.h.execute_update("cancelar")
    await con_factura(guion)


@pytest.mark.parametrize("detalle,dice", [
    ("no se pudo obtener el último comprobante: (11002) No habilitado\n<html>resto", "no se emitió nada: (11002) No habilitado"),
    ("no se pudo obtener el último comprobante: <html>Ref (48213) gateway</html>", "No pudimos comunicarnos"),
    ('no se pudo obtener el último comprobante: {"message": "(11002) x", "Auth": "y"}', "No pudimos comunicarnos"),
    ("no se pudo obtener el último comprobante: (502) Error interno", "No pudimos comunicarnos")])
def test_d_el_codigo_cuenta_solo_si_abre_el_mensaje_de_arca(detalle, dice):
    aviso = motivo_de_no_iniciada(None, detalle)
    assert dice in aviso and "html" not in aviso and "Auth" not in aviso


@pytest.mark.asyncio
async def test_e_doble_toque_y_dato_que_cambia_tras_el_corte(mundo):
    arca, _, _ = mundo

    async def guion(f):
        arca.caida = 99
        await f.confirmar((await f.espera())["token_confirmacion"])
        e = await f.espera(1)
        arca.caida = 0
        await f.h.signal("agregar_item", {"descripcion": "b", "cantidad": "1", "precio_unitario": "5"})
        nueva = await f.ver(lambda x: len(x["items"]) == 2)
        assert not (await f.confirmar(e["token_confirmacion"]))["aceptado"]     # lo que mostraba ya no es
        t = nueva["token_confirmacion"]
        r = await asyncio.gather(f.confirmar(t), f.confirmar(t), return_exceptions=True)
        assert any(isinstance(x, dict) and x["aceptado"] for x in r), r
        assert (await f.fin())["estado"] == "entregada" and facturas(arca) == [1]
    await con_factura(guion)


@pytest.mark.asyncio
@pytest.mark.parametrize("falla,dice", [("(11002) El punto de venta no está habilitado", "no aceptó el pedido y no se emitió nada: (11002)"),
                                        (None, "ya no está vinculada")])
async def test_c_si_no_es_un_corte_lo_dice_y_tampoco_pierde_lo_cargado(mundo, falla, dice):
    arca, _, cred = mundo
    sano, valor = arca.getLastVoucher, cred.valor

    def rechaza(*a):
        raise Exception(falla)

    async def guion(f):
        antes = await f.espera()
        if falla:
            arca.getLastVoucher = rechaza
        else:
            cred.valor = None
        await f.confirmar(antes["token_confirmacion"])
        e = await f.espera(1)
        assert dice in e["aviso_no_salio"] and [e[c] for c in CARGADO] == [antes[c] for c in CARGADO]
        arca.getLastVoucher, cred.valor = sano, valor
        await f.confirmar(e["token_confirmacion"])
        assert (await f.fin())["estado"] == "entregada" and facturas(arca) == [1]
    await con_factura(guion)


@pytest.mark.asyncio
async def test_f_si_el_worker_se_corta_mientras_espera_sigue_igual(mundo):
    arca, _, _ = mundo

    @activity.defn(name="cargar_contexto_factura")
    async def contexto(*a) -> dict:
        return {"tiene_certificado": True, "perfil": PERFIL}

    @activity.defn(name="generar_pdf_comprobante")
    async def pdf(*a) -> dict:
        return {}

    def worker(env):        # sin caché: el que vuelve rearma la factura repitiendo su historia
        return Worker(env.client, task_queue="q", workflows=[FacturaWorkflow], max_cached_workflows=0,
                      activities=[contexto, pdf, act.emitir_comprobante, act.reservar_numero_comprobante,
                                  act.buscar_emision_registrada])

    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with worker(env):
            i = uuid.uuid4().hex
            h = await env.client.start_workflow(FacturaWorkflow.run, args=["t", CUIT, i], id=i, task_queue="q")
            await h.signal("cargar_cliente", {"nombre": "X", "tipo_doc": 96, "nro_doc": "30111222"})
            await h.signal("cargar_datos_venta", {"fecha": HOY.isoformat(), "concepto": 1, "condicion_venta": "contado"})
            await h.signal("agregar_item", {"descripcion": "a", "cantidad": "1", "precio_unitario": "100"})
            f = Flujo(h)
            arca.caida = 99
            await f.confirmar((await f.espera())["token_confirmacion"])
            antes = await f.espera(1)
        arca.caida = 0
        async with worker(env):
            assert await f.espera(1) == antes and facturas(arca) == []
            assert (await f.confirmar(antes["token_confirmacion"]))["aceptado"]
            assert (await f.fin())["estado"] == "entregada" and facturas(arca) == [1]
