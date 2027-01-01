"""E1.180: la factura sale en el ambiente de ARCA que se mostró al confirmar, o no sale.

Ruta, workflow, activities y base reales; un ARCA simulado por ambiente (`m`, de `test_afip_libro_por_ambiente`).
"""
from __future__ import annotations

import asyncio
import uuid
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from temporalio import activity
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer, Worker

import afip_factura_activities as act
import afip_factura_workflow as wf
from afip_anulacion_workflow import AnulacionWorkflow
from afip_factura_workflow import FacturaWorkflow
from afip_web import create_afip_app
from test_afip_libro_por_ambiente import m  # noqa: F401 - fixture
from test_afip_stores_integracion import limpiar, tenant_a, tenant_b  # noqa: F401 - fixtures
from test_arca_no_atiende import Flujo
from test_dos_notas_de_credito import CUIT, FACTURA, factura
from test_factura_en_duda import HOY, PERFIL

OTRO = {"dev": "prod", "prod": "dev"}
DICE = {"prod": "sale una factura real", "dev": "sale una factura de prueba"}


@pytest.fixture
def mundo2(m, monkeypatch):  # noqa: F811
    monkeypatch.setattr(act, "_perfil_store_factory", lambda c: SimpleNamespace(get=lambda cuit: dict(PERFIL)))
    gw = act._gateway_factory

    def con_pdf(cuit, cert, key, ambiente):
        g = gw(cuit, cert, key, ambiente)
        g.generar_pdf = lambda **k: SimpleNamespace(url=f"https://pdf/{ambiente}", nombre="n", expira_at=None)
        return g
    monkeypatch.setattr(act, "_gateway_factory", con_pdf)
    return m


def salieron(m):  # noqa: F811
    return {a: len(m.arca[a].comprobantes) for a in ("dev", "prod")}


async def con(m, guion, *, contexto=act.cargar_contexto_factura, reserva=act.reservar_numero_comprobante,  # noqa: F811
              pdf=act.generar_pdf_comprobante, clave=None):
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue="q", workflows=[FacturaWorkflow],
                          activities=[contexto, reserva, pdf, act.emitir_comprobante, act.buscar_emision_registrada,
                                      act.archivar_factura_en_drive]):
            i = clave or uuid.uuid4().hex
            h = await env.client.start_workflow(FacturaWorkflow.run, args=[m.cid, CUIT, i], id=i, task_queue="q")
            await h.signal("cargar_cliente", {"nombre": "X", "tipo_doc": 96, "nro_doc": "30111222"})
            await h.signal("cargar_datos_venta", {"fecha": HOY.isoformat(), "concepto": 1, "condicion_venta": "contado"})
            await h.signal("agregar_item", {"descripcion": "a", "cantidad": "1", "precio_unitario": "100"})
            f = Flujo(h)

            async def confirmar(cid, fid, token):
                return await f.confirmar(token)
            app = FastAPI()
            app.include_router(create_afip_app(
                require_tenant=lambda: m.cid, perfil_store_factory=lambda c: None, cred_store_factory=lambda c: None,
                handoff_factory=lambda c: None, start_onboarding=lambda *a: "wf", confirmar_factura=confirmar).router)
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as http:
                f.emite = lambda e: http.post("/afip/facturas/b/confirmar", json={
                    "token": (e.get("repetida") or {}).get("token") or e["token_confirmacion"]})
                await guion(f)
            await Replayer(workflows=[FacturaWorkflow]).replay_workflow(await h.fetch_history())


@pytest.mark.asyncio
@pytest.mark.parametrize("cuando", ["antes-de-confirmar", "entre-confirmar-y-reservar"])
@pytest.mark.parametrize("visto", ["dev", "prod"])
async def test_a_si_el_ambiente_cambio_no_sale_nada_y_se_pregunta_de_nuevo(mundo2, visto, cuando):
    m = mundo2  # noqa: F811
    m.activo, otro = visto, OTRO[visto]
    cambiar = cuando == "entre-confirmar-y-reservar"

    @activity.defn(name="reservar_numero_comprobante")
    async def reserva(cid, cuit, pv, tipo):
        if cambiar:
            m.activo = otro
        return await act.reservar_numero_comprobante(cid, cuit, pv, tipo)

    async def guion(f):
        e = await f.espera()
        assert e.get("ambiente") == visto
        if not cambiar:
            m.activo = otro
        assert (await f.emite(e)).status_code == 200
        nuevo = await f.ver(lambda x: x["intentos_sin_salir"] == 1 or x["terminado"])
        assert salieron(m) == {"dev": 0, "prod": 0}
        assert (nuevo["ambiente"], nuevo["terminado"], nuevo["items"]) == (otro, False, e["items"])
        assert DICE[otro] in nuevo["aviso_no_salio"] and "No se emitió nada" in nuevo["aviso_no_salio"]
        r = await f.emite(e)                                    # el toque de antes, que llega tarde
        assert r.status_code == 409 and salieron(m) == {"dev": 0, "prod": 0}
        assert (await f.emite(nuevo)).status_code == 200
        assert (await f.fin())["estado"] == "entregada"
        assert salieron(m) == {visto: 0, otro: 1}
    await con(m, guion, reserva=reserva)


@pytest.mark.asyncio
@pytest.mark.parametrize("visto", ["dev", "prod"])
async def test_b_sin_cambio_sale_al_primer_toque_y_el_doble_toque_no_suma(mundo2, visto):
    mundo2.activo = visto

    async def guion(f):
        e = await f.espera()
        rs = await asyncio.gather(f.emite(e), f.emite(e), return_exceptions=True)
        assert any(getattr(r, "status_code", 0) == 200 for r in rs)
        fin = await f.fin()
        assert (fin["estado"], fin["ambiente"], fin["intentos_sin_salir"]) == ("entregada", visto, 0)
        assert salieron(mundo2) == {visto: 1, OTRO[visto]: 0}
    await con(mundo2, guion)


@pytest.mark.asyncio
async def test_c_una_igual_del_otro_ambiente_no_tapa_la_igual_de_este(mundo2):
    """El «sí, es otra venta» se dio por una de prueba: en producción se vuelve a preguntar por la real."""
    m = mundo2  # noqa: F811
    hoy = {**factura(), "CbteFch": HOY.strftime("%Y%m%d")}
    m.emitir(hoy, "real", "prod")
    m.emitir(hoy, "prueba", "dev")                              # id más alto que la real

    async def guion(f):
        assert (await f.emite(await f.espera())).status_code == 200
        e = await f.ver(lambda x: x["repetida"])
        m.activo = "prod"
        assert (await f.emite(e)).status_code == 200
        e = await f.espera(1)
        assert (e["ambiente"], e["repetida"], e["motivo"]) == ("prod", None, None) and e["token_confirmacion"]
        assert (await f.emite(e)).status_code == 200
        e = await f.ver(lambda x: x["repetida"] or x["terminado"])
        assert e["repetida"] and salieron(m) == {"dev": 1, "prod": 1}
        await f.h.execute_update("cancelar")
    await con(m, guion)


@pytest.mark.asyncio
async def test_d_un_borrador_de_antes_pregunta_una_vez(mundo2):
    @activity.defn(name="cargar_contexto_factura")
    async def sin_ambiente(cid, cuit):
        return {"tiene_certificado": True, "perfil": PERFIL}

    async def guion(f):
        e = await f.espera()
        assert e["ambiente"] is None
        assert (await f.emite(e)).status_code == 200
        e = await f.espera(1)
        assert e["ambiente"] == "prod" and salieron(mundo2) == {"dev": 0, "prod": 0}
        assert (await f.emite(e)).status_code == 200
        assert (await f.fin())["estado"] == "entregada" and salieron(mundo2) == {"dev": 0, "prod": 1}
    await con(mundo2, guion, contexto=sin_ambiente)


@pytest.mark.asyncio
@pytest.mark.parametrize("salio", ["dev", "prod"])
async def test_e_el_pdf_va_a_la_que_salio_aunque_el_ambiente_cambie_despues(mundo2, salio):
    """Los dos ambientes numeran desde 1: el PDF de la de prueba no puede quedar en la real."""
    m = mundo2  # noqa: F811
    m.emitir(factura(), "la-del-otro", OTRO[salio])             # la 1 del otro ambiente
    m.activo = salio

    @activity.defn(name="generar_pdf_comprobante")
    async def pdf(*a):
        m.activo = OTRO[salio]
        return await act.generar_pdf_comprobante(*a)

    async def guion(f):
        await f.emite(await f.espera())
        assert (await f.fin())["estado"] == "entregada"
    await con(m, guion, pdf=pdf)
    assert {f[2]: f[6] for f in m.filas()} == {salio: f"https://pdf/{salio}", OTRO[salio]: None}


@pytest.mark.asyncio
@pytest.mark.parametrize("salio", ["dev", "prod"])
async def test_f_anular_marca_la_de_su_ambiente(mundo2, salio):
    m = mundo2  # noqa: F811
    m.emitir(factura(), "k", salio)
    m.arca[salio].comprobantes[(1, FACTURA, 1)].update(Concepto=1, CondicionIVAReceptorId=5)

    @activity.defn(name="marcar_comprobante_anulado")
    async def marcar(*a):
        m.activo = OTRO[salio]
        return await act.marcar_comprobante_anulado(*a)

    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue="q", workflows=[AnulacionWorkflow],
                          activities=[act.buscar_comprobante, act.emitir_comprobante, act.reservar_numero_comprobante,
                                      act.generar_pdf_comprobante, marcar]):
            h = await env.client.start_workflow(AnulacionWorkflow.run, args=[m.cid, CUIT, FACTURA, 1, 1, "nc"],
                                                id=uuid.uuid4().hex, task_queue="q")
            for _ in range(300):
                e = await h.query("estado")
                if e["paso"] != "iniciado":
                    break
                await asyncio.sleep(0.02)
            assert e["paso"] == "esperando_confirmacion", e
            await h.signal("confirmar")
            e = await h.result()
            assert e["paso"] == "anulada", e
    assert {f[2]: f[5] for f in m.filas() if f[0] == FACTURA} == {salio: "anulada"}
