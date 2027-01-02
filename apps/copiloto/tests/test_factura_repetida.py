"""E1.118: antes de pedir el CAE se avisa si ya salió una factura igual; la persona decide.

Temporal y activities reales, base real y el ARCA simulado de `test_dos_notas_de_credito`.
"""
from __future__ import annotations

import asyncio
import threading
import uuid
from contextlib import asynccontextmanager

import pytest
from temporalio import activity
from temporalio.testing import ActivityEnvironment, WorkflowEnvironment
from temporalio.worker import Replayer, Worker

import afip_factura_activities as act
from afip_factura_workflow import FacturaWorkflow
from test_afip_libro_por_ambiente import m  # noqa: F401 - fixture
from test_afip_stores_integracion import limpiar, tenant_a, tenant_b  # noqa: F401 - fixtures
from test_dos_notas_de_credito import CUIT, factura
from test_factura_en_duda import HOY, PERFIL, facturas

CON_DOC = {"nombre": "X", "tipo_doc": 96, "nro_doc": "30111222"}
SIN_DOC = {"nombre": "", "tipo_doc": 99, "nro_doc": "0"}
ITEM = {"descripcion": "a", "cantidad": "1", "precio_unitario": "100", "clave": "k1"}


@activity.defn(name="cargar_contexto_factura")
async def contexto(*a) -> dict:
    return {"tiene_certificado": True, "ambiente": act._ambiente_activo(*a[:2]) or "dev", "perfil": PERFIL}


@activity.defn(name="generar_pdf_comprobante")
async def pdf(*a) -> dict:
    return {}


class Borrador:
    def __init__(self, env, h):
        self.env, self.h = env, h

    async def estado(self):
        return await self.h.query("estado")

    async def esperar(self, condicion):
        for _ in range(500):
            e = await self.estado()
            if condicion(e):
                return e
            await asyncio.sleep(0.02)
        raise AssertionError(e)

    async def listo(self):
        return await self.esperar(lambda e: e["estado"] == "esperando_confirmacion")

    async def confirmar(self, token=None):
        if not token:
            e = await self.listo()
            token = e["repetida"]["token"] if e["repetida"] else e["token_confirmacion"]
        return await self.h.execute_update("confirmar", token)

    async def fin_o_freno(self):
        return await self.esperar(lambda e: e["terminado"] or e["motivo_codigo"] == "factura_repetida")

    async def emitir(self):
        await self.confirmar()
        return await self.fin_o_freno()


@asynccontextmanager
async def mundo_temporal(cid, **worker):
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue="e118", workflows=[FacturaWorkflow],
                          activities=[contexto, pdf, act.emitir_comprobante,
                                      act.reservar_numero_comprobante, act.buscar_emision_registrada], **worker):
            async def abrir(receptor=CON_DOC, item=ITEM, cuenta=cid):
                i = uuid.uuid4().hex
                h = await env.client.start_workflow(FacturaWorkflow.run, args=[cuenta, CUIT, i], id=i,
                                                    task_queue="e118")
                await h.signal("cargar_cliente", receptor)
                await h.signal("cargar_datos_venta",
                               {"fecha": HOY.isoformat(), "concepto": 1, "condicion_venta": "contado"})
                await h.signal("agregar_item", item)
                return Borrador(env, h)
            yield abrir


def envejecer(m, intervalo):
    with m.conn().cursor() as cur:
        cur.execute("UPDATE uc_factory.afip_comprobantes SET created_at = now() - %s::interval "
                    "WHERE cliente_id=%s", (intervalo, m.cid))
        assert cur.rowcount


@pytest.mark.asyncio
async def test_frena_no_emite_y_con_el_token_nuevo_emite_otra(m):
    async with mundo_temporal(m.cid) as abrir:
        assert (await (await abrir()).emitir())["estado"] == "entregada"
        b = await abrir()
        previo = (await b.listo())["token_confirmacion"]
        e = await b.emitir()
        assert (e["estado"], e["terminado"], e["motivo_codigo"]) == (
            "esperando_confirmacion", False, "factura_repetida")
        r = e["repetida"]
        assert set(r) == {"id", "punto_venta", "nro", "emitida_at", "token"} and (r["punto_venta"], r["nro"]) == (1, 1)
        assert r["emitida_at"].endswith("+00:00")
        assert "00001-00000001" in e["motivo"]
        assert e["token_confirmacion"] is None and r["token"] != previo
        assert facturas(m.arca["prod"]) == [1]
        viejo = await b.confirmar(previo)
        assert (viejo["aceptado"], viejo["motivo_codigo"]) == (False, "token_desactualizado")
        assert facturas(m.arca["prod"]) == [1]
        await b.confirmar(r["token"])
        e = await b.esperar(lambda e: e["terminado"])
        assert (e["estado"], e["repetida"], e["motivo"]) == ("entregada", None, None)
        assert facturas(m.arca["prod"]) == [1, 2]


@pytest.mark.asyncio
async def test_una_tercera_igual_mientras_espera_vuelve_a_frenar(m):
    async with mundo_temporal(m.cid) as abrir:
        await (await abrir()).emitir()
        b = await abrir()
        primera = await b.emitir()
        c = await abrir()
        await c.emitir()
        await c.confirmar()
        await c.esperar(lambda e: e["terminado"])
        assert facturas(m.arca["prod"]) == [1, 2]
        await b.confirmar(primera["repetida"]["token"])
        e = await b.esperar(lambda e: (e["repetida"] or {}).get("nro") == 2)
        assert e["repetida"]["token"] != primera["repetida"]["token"]
        assert facturas(m.arca["prod"]) == [1, 2]
        await b.confirmar()
        await b.esperar(lambda e: e["terminado"])
        assert facturas(m.arca["prod"]) == [1, 2, 3]


@pytest.mark.parametrize("receptor,edad,frena", [
    (SIN_DOC, "5 minutes", True), (SIN_DOC, "20 minutes", False),
    (CON_DOC, "11 hours", True), (CON_DOC, "13 hours", False),
], ids=["sin-doc-5m", "sin-doc-20m", "con-doc-11h", "con-doc-13h"])
@pytest.mark.asyncio
async def test_ventanas(m, receptor, edad, frena):
    async with mundo_temporal(m.cid) as abrir:
        await (await abrir(receptor)).emitir()
        envejecer(m, edad)
        e = await (await abrir(receptor)).emitir()
        assert (e["motivo_codigo"] == "factura_repetida") is frena
        assert facturas(m.arca["prod"]) == ([1] if frena else [1, 2])


@pytest.mark.parametrize("como", ["estado", "nota_sin_marca"])
@pytest.mark.asyncio
async def test_anulada_no_frena(m, como):
    async with mundo_temporal(m.cid) as abrir:
        await (await abrir()).emitir()
        if como == "estado":
            m.libro.marcar_anulada(cuit=CUIT, tipo_cbte=11, punto_venta=1, nro=1, nro_nota_credito=1,
                                   ambiente="prod")
        else:                               # la nota se registró y la marca falló
            m.fila_vieja(1, "NC", tipo=13, asoc=1, ambiente="prod")
        assert (await (await abrir()).emitir())["estado"] == "entregada"
        assert facturas(m.arca["prod"]) == [1, 2]


def otra_cosa_emitida(m, **cambios):
    datos = {"cuit": CUIT, "tipo_cbte": 11, "punto_venta": 1, "nro": 500, "cae": "Z", "cae_vto": None,
             "fecha_emision": HOY, "doc_tipo": 96, "doc_nro": "30111222", "total": 100, "ambiente": "prod"}
    m.libro.registrar(**{**datos, **cambios})


@pytest.mark.parametrize("cambios,frena", [
    ({}, True), ({"ambiente": "dev"}, False), ({"total": 100.01}, False), ({"doc_nro": "30111223"}, False),
    ({"doc_tipo": 80}, False), ({"cuit": "20999999998"}, False), ({"tipo_cbte": 13}, False),
], ids=["igual", "otro-ambiente", "otro-total", "otro-doc", "otro-tipo-doc", "otro-cuit", "nota-de-credito"])
@pytest.mark.asyncio
async def test_que_se_considera_igual(m, cambios, frena):
    otra_cosa_emitida(m, **cambios)
    async with mundo_temporal(m.cid) as abrir:
        e = await (await abrir()).emitir()
        assert (e["motivo_codigo"] == "factura_repetida") is frena, e


@pytest.mark.asyncio
async def test_adversarial_la_factura_de_otra_cuenta_no_frena_ni_se_muestra(m, conn_de_tenant, tenant_b):
    from afip_comprobante_store import AfipComprobanteStore
    AfipComprobanteStore(conn_de_tenant(tenant_b), tenant_b).registrar(
        cuit=CUIT, tipo_cbte=11, punto_venta=1, nro=500, cae="Z", cae_vto=None, fecha_emision=HOY,
        doc_tipo=96, doc_nro="30111222", total=100, ambiente="prod")
    async with mundo_temporal(m.cid) as abrir:
        e = await (await abrir()).emitir()
        assert (e["estado"], e["repetida"]) == ("entregada", None)


@pytest.mark.parametrize("senal,arg", [
    ("agregar_item", {**ITEM, "precio_unitario": "60", "descripcion": "b"}),
    ("cargar_cliente", {**CON_DOC, "nombre": "Y"}),
    ("quitar_item", 1),
    ("quitar_item_por_clave", "k2"),
])
@pytest.mark.asyncio
async def test_editar_borra_repetida_y_se_vuelve_a_controlar(m, senal, arg):
    async with mundo_temporal(m.cid) as abrir:
        await (await abrir()).emitir()
        b = await abrir(item={**ITEM, "precio_unitario": "60"})
        await b.h.signal("agregar_item", {**ITEM, "clave": "k2", "precio_unitario": "40"})
        congelada = await b.emitir()
        assert congelada["repetida"]
        await b.h.signal(senal, arg)
        e = await b.estado()
        assert (e["repetida"], e["motivo_codigo"]) == (None, None), e
        if not senal.startswith("quitar"):             # mismo total y documento: sigue siendo igual
            e = await b.emitir()
            assert e["motivo_codigo"] == "factura_repetida"
            assert facturas(m.arca["prod"]) == [1]


@pytest.mark.asyncio
async def test_repetir_la_misma_carga_no_borra_el_aviso(m):
    async with mundo_temporal(m.cid) as abrir:
        await (await abrir()).emitir()
        b = await abrir()
        congelada = await b.emitir()
        await b.h.signal("cargar_cliente", CON_DOC)
        await b.h.signal("agregar_item", ITEM)
        assert (await b.estado())["repetida"] == congelada["repetida"]


@pytest.mark.asyncio
async def test_cancelar_despues_de_frenar(m):
    async with mundo_temporal(m.cid) as abrir:
        await (await abrir()).emitir()
        b = await abrir()
        await b.emitir()
        assert (await b.h.execute_update("cancelar"))["aceptado"] is True
        e = await b.h.result()
        assert (e["estado"], e["repetida"]) == ("cancelada", None)
        assert facturas(m.arca["prod"]) == [1]


@pytest.mark.asyncio
async def test_frenada_vence_con_la_ventana_de_vida(m):
    async with mundo_temporal(m.cid) as abrir:
        await (await abrir()).emitir()
        b = await abrir()
        await b.emitir()
        e = await b.h.result()                      # el servidor de pruebas salta las 24 h
        assert (e["estado"], e["motivo_codigo"], e["repetida"]) == ("cancelada", "dictado_vencido", None)
        assert facturas(m.arca["prod"]) == [1]


@pytest.mark.asyncio
async def test_confirmar_dos_veces_el_mismo_borrador_emite_una(m):
    async with mundo_temporal(m.cid) as abrir:
        b = await abrir()
        token = (await b.listo())["token_confirmacion"]
        await asyncio.gather(b.confirmar(token), b.confirmar(token))
        assert (await b.esperar(lambda e: e["terminado"]))["estado"] == "entregada"
        assert facturas(m.arca["prod"]) == [1]


def test_reintentar_la_activity_despues_de_emitir_devuelve_la_misma(m):
    pedido, control = factura(), {"aceptada": None}
    reservado = act._reservar_numero_sync(m.cid, CUIT, 1, 11)
    args = (m.cid, CUIT, pedido, "k", "k", "x", reservado)
    env = ActivityEnvironment()
    primera = asyncio.run(env.run(act.emitir_comprobante, *args, control))
    otra = asyncio.run(env.run(act.emitir_comprobante, *args, control))
    assert (otra["duplicado"], otra["nro"]) == (True, primera["nro"])
    assert facturas(m.arca["prod"]) == [1]


@pytest.mark.asyncio
async def test_la_historia_con_freno_y_aceptacion_se_puede_repetir(m):
    async with mundo_temporal(m.cid) as abrir:
        await (await abrir()).emitir()
        b = await abrir()
        await b.emitir()
        await b.confirmar()
        await b.h.result()
        historia = await b.h.fetch_history()
    await Replayer(workflows=[FacturaWorkflow]).replay_workflow(historia)


# -- la fila propia ----------------------------------------------------------

@pytest.mark.parametrize("hay_otra", [False, True], ids=["sola", "con-una-mas-nueva"])
def test_la_factura_que_registro_este_mismo_pedido_se_devuelve_sin_frenar(m, monkeypatch, hay_otra):
    """Otro intento del pedido registró mientras éste miraba: ni freno ni otra emisión."""
    otra_cosa_emitida(m, idem_key="k", cae="PROPIA", nro=500)
    if hay_otra:
        otra_cosa_emitida(m, idem_key="otro", cae="AJENA", nro=501)
    monkeypatch.setattr(act, "_ya_registrado", lambda *a: None)
    reservado = act._reservar_numero_sync(m.cid, CUIT, 1, 11)
    pedido = {**factura(), "CbteFch": int(HOY.strftime("%Y%m%d"))}
    r = act._emitir_sync(m.cid, CUIT, pedido, "k", "k", "x", reservado, None, {"aceptada": None})
    assert (r["duplicado"], r["cae"], r["nro"]) == (True, "PROPIA", 500)
    assert facturas(m.arca["prod"]) == []


def test_adversarial_la_consulta_filtra_por_cuenta_aunque_la_conexion_vea_la_fila(m, conn_de_tenant, tenant_b):
    """Sin apoyarse en RLS: el libro de B sobre la conexión de A, que sí ve la fila de A."""
    from datetime import timedelta

    from afip_comprobante_store import AfipComprobanteStore
    otra_cosa_emitida(m)
    pedido = dict(cuit=CUIT, ambiente="prod", doc_tipo=96, doc_nro="30111222", total=100,
                  ventana=timedelta(hours=1))
    assert m.libro.igual_reciente(**pedido)                                       # control: la fila está
    assert AfipComprobanteStore(conn_de_tenant(m.cid), tenant_b).igual_reciente(**pedido) is None


# -- frenada, nada cambia la pregunta ----------------------------------------

@pytest.mark.asyncio
async def test_frenada_un_rechazo_no_pisa_la_pregunta(m):
    async with mundo_temporal(m.cid) as abrir:
        await (await abrir()).emitir()
        b = await abrir()
        previo = (await b.listo())["token_confirmacion"]
        e = await b.emitir()
        pregunta = (e["motivo"], "factura_repetida")

        async def sigue():
            ahora = await b.estado()
            assert (ahora["motivo"], ahora["motivo_codigo"]) == pregunta, ahora
            return ahora

        viejo = await b.confirmar(previo)
        assert (viejo["aceptado"], viejo["motivo_codigo"]) == (False, "token_desactualizado")
        assert "resumen" in viejo["motivo"]
        await sigue()
        await b.h.signal("confirmar", previo)
        await sigue()
        for senal, malo in (("agregar_item", {**ITEM, "precio_unitario": "nada"}),
                            ("cargar_cliente", {**CON_DOC, "tipo_doc": "x"}),
                            ("cargar_datos_venta", {"fecha": "no es fecha"})):
            await b.h.signal(senal, malo)
            assert (await sigue())["repetida"] == e["repetida"]
        # La fecha vencida saca el borrador de la confirmación, no la pregunta.
        datos = {"fecha": HOY.replace(year=HOY.year - 1).isoformat(), "concepto": 1,
                 "condicion_venta": "contado"}
        await b.h.signal("cargar_datos_venta", datos)
        vencida = await sigue()
        assert (vencida["estado"], vencida["repetida"], vencida["token_confirmacion"]) == ("borrador", None, None)
        no = await b.confirmar(e["repetida"]["token"])
        assert (no["aceptado"], no["motivo_codigo"]) == (False, "faltan_datos")
        await sigue()
        assert facturas(m.arca["prod"]) == [1]


# -- las puertas de entrada: HTTP, presupuesto y dictado ---------------------

@pytest.mark.asyncio
async def test_por_http_el_token_para_decir_que_si_va_solo_en_repetida(m):
    import httpx

    import web
    from afip_web import create_afip_app
    async with mundo_temporal(m.cid) as abrir:
        await (await abrir()).emitir()
        fid = uuid.uuid4().hex
        env = (await abrir()).env
        app = create_afip_app(
            require_tenant=lambda: m.cid, perfil_store_factory=None, cred_store_factory=None,
            handoff_factory=None, start_onboarding=None,
            consultar_factura=web.make_consultar_factura(env.client),
            confirmar_factura=web.make_confirmar_factura(env.client))
        await env.client.start_workflow(FacturaWorkflow.run, args=[m.cid, CUIT, fid],
                                        id=web._wf_id_factura(m.cid, fid), task_queue="e118")
        b = Borrador(env, env.client.get_workflow_handle(web._wf_id_factura(m.cid, fid)))
        await b.h.signal("cargar_cliente", CON_DOC)
        await b.h.signal("cargar_datos_venta",
                         {"fecha": HOY.isoformat(), "concepto": 1, "condicion_venta": "contado"})
        await b.h.signal("agregar_item", ITEM)
        previo = (await b.listo())["token_confirmacion"]
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            url = f"/afip/facturas/{fid}"
            assert (await c.get(url)).json()["repetida"] is None
            assert (await c.post(url + "/confirmar", json={"token": previo})).status_code == 200
            await b.fin_o_freno()
            visto = (await c.get(url)).json()
            assert visto["token_confirmacion"] is None and visto["repetida"]["token"] != previo
            viejo = await c.post(url + "/confirmar", json={"token": previo})
            assert viejo.status_code == 409 and "token_desactualizado" in viejo.text, viejo.text
            assert facturas(m.arca["prod"]) == [1]
            si = await c.post(url + "/confirmar", json={"token": visto["repetida"]["token"]})
            assert si.status_code == 200, si.text
            await b.esperar(lambda e: e["terminado"])
        assert facturas(m.arca["prod"]) == [1, 2]


@pytest.mark.asyncio
async def test_un_presupuesto_facturado_tambien_frena(m):
    import web
    async with mundo_temporal(m.cid) as abrir:
        await (await abrir()).emitir()
        env = (await abrir()).env
        assert await web.make_abrir_borrador_de_presupuesto(env.client, task_queue="e118")(m.cid, CUIT, "presu-7")
        senal = web.make_signal_factura(env.client)
        await senal(m.cid, "presu-7", "cargar_cliente", CON_DOC)
        await senal(m.cid, "presu-7", "cargar_datos_venta",
                    {"fecha": HOY.isoformat(), "concepto": 1, "condicion_venta": "contado"})
        await senal(m.cid, "presu-7", "agregar_item", ITEM)
        e = await Borrador(env, env.client.get_workflow_handle(web._wf_id_factura(m.cid, "presu-7"))).emitir()
        assert e["motivo_codigo"] == "factura_repetida" and e["repetida"], e
        assert facturas(m.arca["prod"]) == [1]


@pytest.mark.asyncio
async def test_un_dictado_tambien_frena(m, monkeypatch):
    import web
    import test_dictado_factura_no_emite as dictado
    monkeypatch.setattr(dictado, "COLA", "e118")
    monkeypatch.setattr(dictado._Ctx, "cliente_id", m.cid)
    async with mundo_temporal(m.cid) as abrir:
        env = (await abrir()).env

        async def dictar():
            res = await dictado._dictar_factura(env)
            wf = web._wf_id_factura(m.cid, res.artifact.data["factura_id"])
            return await Borrador(env, env.client.get_workflow_handle(wf)).emitir()

        assert (await dictar())["estado"] == "entregada"
        e = await dictar()
        assert e["motivo_codigo"] == "factura_repetida" and e["repetida"], e
        assert facturas(m.arca["prod"]) == [1]


def cuenta(a, b):
    return [(e["estado"], e["motivo_codigo"]) for e in (a, b)]


@pytest.mark.parametrize("cruce", ["libre", "las-dos-pasan-el-control", "la-segunda-mira-arca-antes-del-registro"])
@pytest.mark.asyncio
async def test_dos_borradores_iguales_confirmados_a_la_vez(m, monkeypatch, cruce):
    arca = m.arca["prod"]
    if cruce == "las-dos-pasan-el-control":
        barrera, crear = threading.Barrier(2, timeout=10), arca.createVoucher

        de_a_una = threading.Lock()          # ARCA numera de a un pedido por vez

        def juntas(data):
            barrera.wait()
            with de_a_una:
                return crear(data)
        arca.createVoucher = juntas
    elif cruce == "la-segunda-mira-arca-antes-del-registro":
        registrar, autorizada, segunda = m.libro.registrar, threading.Event(), threading.Event()

        def lento(**kw):
            if not autorizada.is_set():
                autorizada.set()
                segunda.wait(3)
            else:
                segunda.set()
            return registrar(**kw)
        m.libro.registrar = lento
    async with mundo_temporal(m.cid) as abrir:
        a, b = await abrir(), await abrir()
        ta, tb = (await a.listo())["token_confirmacion"], (await b.listo())["token_confirmacion"]
        await a.confirmar(ta)
        if cruce == "la-segunda-mira-arca-antes-del-registro":
            await asyncio.to_thread(autorizada.wait, 10)
        await b.confirmar(tb)
        ea, eb = await a.fin_o_freno(), await b.fin_o_freno()
    print("CONCURRENCIA", cruce, "comprobantes:", len(facturas(arca)), "filas:", len(m.filas()), cuenta(ea, eb),
          [e["motivo"] for e in (ea, eb)])
    assert len(facturas(arca)) == 1
