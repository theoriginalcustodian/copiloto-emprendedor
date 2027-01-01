"""E1.34. Toda confirmación recibe respuesta y ninguna deja la ejecución reintentando.

Con Temporal de verdad (servidor de pruebas que saltea el tiempo).
"""
from __future__ import annotations

import asyncio
import uuid
from datetime import timedelta

import pytest
from temporalio import activity, workflow
from temporalio.testing import ActivityEnvironment, WorkflowEnvironment
from temporalio.worker import Replayer, UnsandboxedWorkflowRunner, Worker

from afip_anulacion_workflow import AnulacionWorkflow, MOTIVO_ANULACION_VENCIDA
from afip_factura_workflow import FacturaWorkflow
from gasto_store import ZONA_DEL_NEGOCIO, hoy_del_negocio
from test_afip_anulacion_workflow import CUIT, ORIGINAL, _actividades as _actividades_nc
from test_confirmar_devuelve_si_valio import COLA, _actividades

ITEM = {"descripcion": "Servicio", "cantidad": "1", "precio_unitario": "100.00"}
CONSUMIDOR = {"tipo_doc": 99, "nro_doc": "0"}


def _sin(actividades: list, *nombres: str) -> list:
    return [a for a in actividades if a.__temporal_activity_definition.name not in nombres]


def _contexto_lento(emisiones: list) -> list:
    """Los signals llegan antes de que termine `cargar_contexto_factura`."""
    base = _actividades(emisiones)
    original = base[0]

    @activity.defn(name="cargar_contexto_factura")
    async def cargar_contexto_factura(cliente_id: str, cuit: str) -> dict:
        await asyncio.sleep(0.5)
        return await original(cliente_id, cuit)

    return [cargar_contexto_factura, *base[1:]]


def _venta(fecha) -> dict:
    return {"fecha": fecha.isoformat(), "concepto": 1, "condicion_venta": "contado"}


async def _hoy(env):
    return hoy_del_negocio(await env.get_current_time())


async def _factura(env, *, dias: int = 0, cliente: dict = CONSUMIDOR):
    """Arranca una factura con fecha de hace `dias` y devuelve el handle y su estado ya cargado."""
    h = await env.client.start_workflow(
        FacturaWorkflow.run, args=["t1", CUIT, "i"], id=f"f-{uuid.uuid4()}", task_queue=COLA)
    await h.signal("agregar_item", ITEM)
    await h.signal("cargar_cliente", cliente)
    await h.signal("cargar_datos_venta", _venta(await _hoy(env) - timedelta(days=dias)))
    for _ in range(100):
        estado = await h.query("estado")
        if estado["contexto_cargado"]:
            return h, estado
        await asyncio.sleep(0.05)
    raise AssertionError(f"el contexto no se cargó: {estado}")


async def al_mediodia(env) -> None:
    """Hasta el próximo mediodía de Argentina, antes de arrancar el borrador: así las 00:01 siguientes quedan
    a 12 horas. Arrancando cerca de la medianoche quedaban a 24 o más, el borrador vencía y el `update`
    contestaba `not found`."""
    ahora = (await env.get_current_time()).astimezone(ZONA_DEL_NEGOCIO)
    await env.sleep((ahora + timedelta(days=1)).replace(hour=12, minute=0) - ahora)


async def _al_dia_siguiente(env) -> None:
    """Hasta las 00:01 de Argentina (03:01 UTC): dentro de las 24 horas del borrador."""
    ahora = (await env.get_current_time()).astimezone(ZONA_DEL_NEGOCIO)
    await env.sleep((ahora + timedelta(days=1)).replace(hour=0, minute=1) - ahora)


@pytest.mark.asyncio
async def test_la_fecha_vencida_se_dice_y_se_puede_corregir():
    emisiones: list = []
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=_contexto_lento(emisiones)):
            await al_mediodia(env)
            h, estado = await _factura(env, dias=10)
            assert estado["estado"] == "esperando_confirmacion"
            await _al_dia_siguiente(env)
            r = await asyncio.wait_for(h.execute_update("confirmar", estado["token_confirmacion"]), 10)
            assert (r["aceptado"], r["motivo_codigo"]) == (False, "faltan_datos")
            assert "±10 días" in r["motivo"], r
            assert (await h.query("estado"))["estado"] == "borrador"
            assert emisiones == []

            await h.signal("cargar_datos_venta", _venta(await _hoy(env)))
            token = (await h.query("estado"))["token_confirmacion"]
            assert (await h.execute_update("confirmar", token))["aceptado"] is True
            final = await h.result()
    assert emisiones == [11]
    assert final["motivo"] is None and final["motivo_codigo"] is None


@pytest.mark.asyncio
async def test_la_fecha_vencida_por_signal_no_emite_y_estado_responde():
    emisiones: list = []
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=_contexto_lento(emisiones)):
            await al_mediodia(env)
            h, estado = await _factura(env, dias=10)
            await _al_dia_siguiente(env)
            await h.signal("confirmar", estado["token_confirmacion"])
            estado = await asyncio.wait_for(h.query("estado"), 10)
    assert estado["estado"] == "borrador" and emisiones == []


@pytest.mark.asyncio
async def test_una_fecha_todavia_valida_al_dia_siguiente_se_emite():
    emisiones: list = []
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=_actividades(emisiones)):
            await al_mediodia(env)
            h, estado = await _factura(env, dias=9)
            await _al_dia_siguiente(env)
            r = await asyncio.wait_for(h.execute_update("confirmar", estado["token_confirmacion"]), 10)
            assert r["aceptado"] is True, r
            await h.result()
    assert emisiones == [11]


# -- (e) el comprobante que ARCA ya tenía -------------------------------------------------------

@pytest.mark.asyncio
@pytest.mark.parametrize("campos,esperado", [
    ({"CodAutorizacion": "CAE-1", "FchVto": "20270105"}, "2027-01-05"),
    ({"CAE": "CAE-1", "CAEFchVto": "20270105"}, "2027-01-05"),
    ({"CAE": "CAE-1"}, None),
])
async def test_el_comprobante_adoptado_devuelve_su_vencimiento_de_cae(monkeypatch, campos, esperado):
    import afip_factura_activities as act

    class Store:
        def por_idem_key(self, k, *, ambiente=None):
            return None

        def registrar(self, **kw):
            return 1

        def nros_pedidos(self, **kw):
            return []

        def facturas_de_la_familia(self, *a, **kw):
            return []

        def recuperadas_sin_ver(self, **kw):
            return []

        def pedidos_sin_resolver(self, *a, **kw):
            return []

        def anotar_pedido(self, **kw):
            pass

        def nros_sin_registrar(self, **kw):
            return []

        def get(self, **kw):
            return None

    class Gateway:
        def ultimo_comprobante(self, **kw):
            return 7

        def info_comprobante(self, **kw):
            return campos

    monkeypatch.setattr(act, "_comprobante_store_factory", lambda cid: Store())
    monkeypatch.setattr(act, "_cred_store_factory",
                        lambda cid: type("C", (), {"get": lambda self, c: {"cert": "x", "key": "y"}})())
    monkeypatch.setattr(act, "_gateway_factory", lambda *a, **k: Gateway())

    r = await ActivityEnvironment().run(
        act.emitir_comprobante, "t1", CUIT, {"PtoVta": 1, "CbteTipo": 11}, "idem", "wf", "", 7)

    assert r["duplicado"] is True and r["cae_vto"] == esperado


# -- (f) el PDF recibe ese vencimiento ----------------------------------------------------------

@pytest.mark.asyncio
async def test_el_pdf_de_la_factura_muestra_el_vencimiento_del_cae():
    pdfs: list = []

    @activity.defn(name="emitir_comprobante")
    async def emitir(cliente_id: str, cuit: str, payload: dict, idem_key: str, workflow_id: str,
                     receptor_nombre: str = "", nro_reservado: int | None = None,
                                 control_repetida: dict | None = None) -> dict:
        return {"ok": True, "duplicado": True, "id": 1, "cae": "CAE-11", "nro": 11, "tipo_cbte": 11,
                "punto_venta": 1, "cae_vto": "2027-01-05"}

    @activity.defn(name="generar_pdf_comprobante")
    async def pdf(cliente_id: str, cuit: str, template: str, params: dict, nro: int, tipo_cbte: int,
                  punto_venta: int) -> dict:
        pdfs.append(params)
        return {}

    actividades = _sin(_actividades([]), "emitir_comprobante", "generar_pdf_comprobante")
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=[*actividades, emitir, pdf]):
            h, estado = await _factura(env)
            await h.execute_update("confirmar", estado["token_confirmacion"])
            await h.result()
    assert [p["cae_due_date"] for p in pdfs] == ["05/01/2027"]


ORIGINAL_CON_PDF = {**ORIGINAL, "params_pdf_json": {
    "voucher_number": 6, "cae": "CAE-6", "items": [], "total_amount": 200.0}}


async def _anulacion(env, *, id_wf: str | None = None):
    h = await env.client.start_workflow(
        AnulacionWorkflow.run, args=["t1", CUIT, 11, 1, 6, f"idem-{uuid.uuid4()}"],
        id=id_wf or f"a-{uuid.uuid4()}", task_queue=COLA)
    return h


async def _hasta_el_gate(h) -> None:
    for _ in range(200):
        estado = await h.query("estado")
        if estado["paso"] == "esperando_confirmacion":
            return
        await asyncio.sleep(0.02)
    raise AssertionError(f"no llegó al gate: {estado}")


@pytest.mark.asyncio
async def test_el_pdf_de_la_nota_de_credito_muestra_el_vencimiento_del_cae():
    pdfs: list = []

    @activity.defn(name="emitir_comprobante")
    async def emitir(cliente_id: str, cuit: str, payload: dict, idem_key: str, workflow_id: str,
                     receptor_nombre: str = "", nro_reservado: int | None = None,
                                 control_repetida: dict | None = None) -> dict:
        return {"ok": True, "cae": "CAE-NC", "nro": 7, "tipo_cbte": 13, "punto_venta": 1,
                "cae_vto": "2027-01-05"}

    actividades = _sin(_actividades_nc(marcar_falla=False, marcados=[], original=ORIGINAL_CON_PDF,
                                       pdfs=pdfs), "emitir_comprobante")
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[AnulacionWorkflow],
                          activities=[*actividades, emitir]):
            h = await _anulacion(env)
            await _hasta_el_gate(h)
            await h.execute_update("confirmar")
            await h.result()
    assert [p["params"]["cae_due_date"] for p in pdfs] == ["05/01/2027"]


# -- (g) (h) (i) la anulación vence -------------------------------------------------------------

@pytest.mark.asyncio
async def test_la_anulacion_sin_confirmar_vence_y_se_puede_empezar_otra():
    emisiones: list = []
    id_wf = f"a-{uuid.uuid4()}"
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[AnulacionWorkflow],
                          activities=_actividades_nc(marcar_falla=False, marcados=[],
                                                     emisiones=emisiones)):
            h = await _anulacion(env, id_wf=id_wf)
            await _hasta_el_gate(h)
            await env.sleep(timedelta(hours=24, minutes=1))
            estado = await asyncio.wait_for(h.query("estado"), 10)
            assert (estado["paso"], estado["terminado"]) == ("cancelada", True), estado
            assert estado["motivo"] == MOTIVO_ANULACION_VENCIDA and emisiones == []

            otra = await _anulacion(env, id_wf=id_wf)
            await _hasta_el_gate(otra)
            assert (await otra.execute_update("confirmar"))["aceptado"] is True
            assert (await otra.result())["paso"] == "anulada"
    assert len(emisiones) == 1


@pytest.mark.asyncio
async def test_confirmada_a_las_23_horas_se_anula():
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[AnulacionWorkflow],
                          activities=_actividades_nc(marcar_falla=False, marcados=[])):
            h = await _anulacion(env)
            await _hasta_el_gate(h)
            await env.sleep(timedelta(hours=23))
            assert (await h.execute_update("confirmar"))["aceptado"] is True
            assert (await h.result())["paso"] == "anulada"


# -- (j) (k) confirmar recién arrancado el worker o recién abierta la anulación -----------------

@pytest.mark.asyncio
async def test_sin_nada_en_memoria_se_confirma_a_la_primera():
    emisiones: list = []
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[AnulacionWorkflow],
                          activities=_actividades_nc(marcar_falla=False, marcados=[],
                                                     emisiones=emisiones),
                          max_cached_workflows=0):
            h = await _anulacion(env)
            await _hasta_el_gate(h)
            r = await asyncio.wait_for(h.execute_update("confirmar"), 10)
            assert r["aceptado"] is True, r
            await h.result()
        historia = await h.fetch_history()
    assert len(emisiones) == 1
    await Replayer(workflows=[AnulacionWorkflow]).replay_workflow(historia)


def _lectura_lenta(original: dict, emisiones: list, *, falla: bool = False) -> list:
    @activity.defn(name="buscar_comprobante")
    async def buscar(cliente_id: str, cuit: str, tipo_cbte: int, punto_venta: int,
                     nro: int) -> dict:
        await asyncio.sleep(0.5)
        if falla:
            raise RuntimeError("la base no responde")
        return dict(original)

    base = _actividades_nc(marcar_falla=False, marcados=[], emisiones=emisiones)
    return [buscar, *_sin(base, "buscar_comprobante")]


@pytest.mark.asyncio
@pytest.mark.parametrize("cache", [0, 1000])
@pytest.mark.parametrize("anulable", [True, False])
async def test_confirmar_mientras_se_lee_la_factura_espera_y_contesta(cache, anulable):
    emisiones: list = []
    original = ORIGINAL if anulable else {**ORIGINAL, "estado": "anulada"}
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[AnulacionWorkflow],
                          activities=_lectura_lenta(original, emisiones),
                          max_cached_workflows=cache):
            h = await _anulacion(env)
            r = await asyncio.wait_for(h.execute_update("confirmar"), 10)
            final = await h.result()
    if anulable:
        assert r["aceptado"] is True, r
        assert final["paso"] == "anulada" and len(emisiones) == 1
    else:
        assert (r["aceptado"], r["motivo_codigo"]) == (False, "fuera_de_gate"), r
        assert r["motivo"] == final["motivo"]
        assert final["paso"] == "fallida" and emisiones == []


@pytest.mark.asyncio
async def test_si_la_lectura_falla_siempre_no_queda_aceptado_ni_se_emite():
    emisiones: list = []
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[AnulacionWorkflow],
                          activities=_lectura_lenta(ORIGINAL, emisiones, falla=True)):
            h = await _anulacion(env)
            try:
                r = await asyncio.wait_for(h.execute_update("confirmar"), 30)
            except asyncio.TimeoutError:
                raise
            except Exception:       # la ejecución falló con la confirmación pendiente
                r = {"aceptado": False}
    assert r["aceptado"] is False and emisiones == []


# -- (k2) las historias grabadas antes del cambio -----------------------------------------------

@workflow.defn(name="AnulacionWorkflow")
class _AnulacionDeMain:
    """Los comandos y el `update` de `main` antes de E1.34, para grabar historias reales."""

    def __init__(self) -> None:
        self._paso = "iniciado"
        self._confirmado = False

    @workflow.query
    def estado(self) -> dict:
        return {"paso": self._paso}

    @workflow.update(name="confirmar")
    async def confirmar(self) -> dict:
        if self._paso == "esperando_confirmacion":
            self._confirmado = True
        return {"aceptado": self._confirmado}

    @workflow.run
    async def run(self, cliente_id: str, cuit: str, tipo_cbte: int, punto_venta: int,
                  nro: int, idem_key: str) -> None:
        tope = {"start_to_close_timeout": timedelta(seconds=60)}
        await workflow.execute_activity(
            "buscar_comprobante", args=[cliente_id, cuit, tipo_cbte, punto_venta, nro], **tope)
        self._paso = "esperando_confirmacion"
        await workflow.wait_condition(lambda: self._confirmado)
        assert workflow.patched("reservar-nro-nc-antes-de-emitir")
        reservado = await workflow.execute_activity(
            "reservar_numero_comprobante", args=[cliente_id, cuit, 1, 13], **tope)
        nc = await workflow.execute_activity(
            "emitir_comprobante",
            args=[cliente_id, cuit, {}, idem_key, workflow.info().workflow_id, "", reservado], **tope)
        await workflow.execute_activity(
            "marcar_comprobante_anulado",
            args=[cliente_id, cuit, tipo_cbte, punto_venta, nro, nc["nro"]], **tope)


@pytest.mark.asyncio
@pytest.mark.parametrize("grabado_con", [_AnulacionDeMain, AnulacionWorkflow])
async def test_una_historia_con_un_confirmar_temprano_se_repite(grabado_con):
    """Abierta (con el `confirmar` ya contestado en `iniciado`) y cerrada."""
    viejo = grabado_con is _AnulacionDeMain
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[grabado_con],
                          activities=_lectura_lenta(ORIGINAL, []),
                          workflow_runner=UnsandboxedWorkflowRunner()):
            h = await env.client.start_workflow(
                "AnulacionWorkflow", args=["t1", CUIT, 11, 1, 6, "idem"],
                id=f"a-{uuid.uuid4()}", task_queue=COLA)
            r = await asyncio.wait_for(h.execute_update("confirmar"), 10)
            assert r["aceptado"] is (not viejo)
            historias = []
            if viejo:
                historias.append(await h.fetch_history())      # abierta
                await _hasta_el_gate(h)
                await h.execute_update("confirmar")
            await h.result()
            historias.append(await h.fetch_history())
    for historia in historias:
        await Replayer(workflows=[AnulacionWorkflow]).replay_workflow(historia)


# -- (n) lo que llega después de confirmar ------------------------------------------------------

@pytest.mark.asyncio
@pytest.mark.parametrize("cambio", [("agregar_item", {**ITEM, "precio_unitario": "999"}),
                                    ("quitar_item", 0),
                                    ("cargar_cliente", {"tipo_doc": 96, "nro_doc": "30111222"}),
                                    ("cargar_datos_venta", "otra fecha")],
                         ids=["agregar", "quitar", "cliente", "datos_venta"])
async def test_un_cambio_pegado_a_la_confirmacion_no_altera_lo_confirmado(cambio):
    emisiones: list = []
    pedidos: list = []

    @activity.defn(name="emitir_comprobante")
    async def emitir(cliente_id: str, cuit: str, payload: dict, idem_key: str, workflow_id: str,
                     receptor_nombre: str = "", nro_reservado: int | None = None,
                                 control_repetida: dict | None = None) -> dict:
        pedidos.append(payload)
        return {"ok": True, "cae": "CAE-11", "nro": 11, "tipo_cbte": 11, "punto_venta": 1}

    actividades = [*_sin(_actividades(emisiones), "emitir_comprobante"), emitir]

    def worker(env):
        return Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                      activities=actividades, max_cached_workflows=0)

    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with worker(env):
            h, estado = await _factura(env)
            hoy = await _hoy(env)
        nombre, valor = cambio
        if nombre == "cargar_datos_venta":
            valor = _venta(hoy - timedelta(days=3))
        await h.signal("confirmar", estado["token_confirmacion"])
        await h.signal(nombre, valor)
        async with worker(env):
            await asyncio.wait_for(h.result(), 30)
    assert [(p["ImpTotal"], p["DocTipo"], int(p["DocNro"]), str(p["CbteFch"])) for p in pedidos] == [
        (100.0, 99, 0, hoy.strftime("%Y%m%d"))]


# -- (o) un documento que Python no puede convertir ---------------------------------------------

@pytest.mark.asyncio
@pytest.mark.parametrize("tipo,documento", [(t, "1" * 5000) for t in (96, 99, 86, 80)] + [(99, "   ")],
                         ids=["dni", "final", "cuil", "cuit", "espacios"])
async def test_un_documento_que_no_se_puede_convertir_no_traba_la_factura(tipo, documento):
    emisiones: list = []
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=_actividades(emisiones)):
            h, estado = await _factura(env, cliente={"tipo_doc": tipo, "nro_doc": documento})
            assert "documento_no_numerico" in [f["codigo"] for f in estado["faltantes"]]
            r = await asyncio.wait_for(
                h.execute_update("confirmar", estado["token_confirmacion"] or "x"), 8)
            assert r["motivo_codigo"] == "faltan_datos"
            await h.signal("cargar_cliente", {"tipo_doc": 96, "nro_doc": "12345678"})
            assert (await h.query("estado"))["estado"] == "esperando_confirmacion"
            assert (await asyncio.wait_for(h.execute_update("cancelar"), 8))["aceptado"] is True
    assert emisiones == []


# -- (p) E1.105: un DNI o un CUIL imposible -----------------------------------------------------

@pytest.mark.asyncio
@pytest.mark.parametrize("tipo,documento", [(96, "123"), (96, "123456789"), (96, "00000000"),
                                            (86, "123"), (86, "20111111113"), (80, "00000000000")])
async def test_un_documento_imposible_no_se_emite(tipo, documento):
    emisiones: list = []
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=_actividades(emisiones)):
            h, estado = await _factura(env, cliente={
                "tipo_doc": tipo, "nro_doc": documento, "condicion_iva": 6 if tipo == 80 else 5})
            assert estado["estado"] == "items_ok" and estado["token_confirmacion"] is None
            assert [(f["codigo"], f["campo"]) for f in estado["faltantes"]] == [
                ("documento_receptor_invalido", "receptor.nro_doc")]
            r = await asyncio.wait_for(h.execute_update("confirmar", "x"), 8)
            assert (r["aceptado"], r["motivo_codigo"]) == (False, "faltan_datos")
            await h.signal("cargar_cliente", {"tipo_doc": 96, "nro_doc": "1234567"})
            token = (await h.query("estado"))["token_confirmacion"]
            assert (await h.execute_update("confirmar", token))["aceptado"] is True
            await h.result()
    assert emisiones == [11]


@pytest.mark.asyncio
async def test_un_borrador_abierto_con_la_regla_anterior_se_confirma_y_emite(monkeypatch):
    """El código anterior a E1.105 es éste con `patched("documento-del-receptor")` en falso y sin marca."""
    emisiones: list = []
    real = workflow.patched

    def worker(env):
        return Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                      activities=_actividades(emisiones), workflow_runner=UnsandboxedWorkflowRunner(),
                      max_cached_workflows=0)

    async with await WorkflowEnvironment.start_time_skipping() as env:
        with monkeypatch.context() as viejo:
            viejo.setattr(workflow, "patched",
                          lambda marca: False if marca == "documento-del-receptor" else real(marca))
            async with worker(env):
                h, estado = await _factura(env, cliente={"tipo_doc": 96, "nro_doc": "123"})
                assert estado["estado"] == "esperando_confirmacion" and estado["faltantes"] == []
        async with worker(env):
            r = await asyncio.wait_for(h.execute_update("confirmar", estado["token_confirmacion"]), 30)
            assert r["aceptado"] is True, r
            final = await asyncio.wait_for(h.result(), 30)
        historia = await h.fetch_history()
    assert emisiones == [11] and final["resultado"]["cae"] == "CAE-11"
    await Replayer(workflows=[FacturaWorkflow]).replay_workflow(historia)


@pytest.mark.asyncio
async def test_una_factura_vieja_con_un_documento_imposible_se_puede_anular():
    emisiones: list = []
    pedidos: list = []
    original = {**ORIGINAL, "doc_tipo": 96, "doc_nro": "123"}
    async with await WorkflowEnvironment.start_time_skipping() as env:
        actividades = _actividades_nc(marcar_falla=False, marcados=[], original=original,
                                      emisiones=emisiones, payloads=pedidos)
        async with Worker(env.client, task_queue=COLA, workflows=[AnulacionWorkflow],
                          activities=actividades):
            h = await env.client.start_workflow(
                AnulacionWorkflow.run, args=["t1", CUIT, 11, 1, 6, "i"], id=f"a-{uuid.uuid4()}",
                task_queue=COLA)
            for _ in range(300):
                if (await h.query("estado"))["paso"] == "esperando_confirmacion":
                    break
            await h.signal("confirmar")
            final = await asyncio.wait_for(h.result(), 30)
    assert final["paso"] == "anulada" and [int(p["DocNro"]) for p in pedidos] == [123]
