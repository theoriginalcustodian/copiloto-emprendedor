"""E1.47a. Agregar, corregir o quitar un ítem de una factura se puede repetir sin duplicar.

Con Temporal de verdad (servidor de pruebas que saltea el tiempo).
"""
from __future__ import annotations

import asyncio
import uuid

import pytest
from fastapi import HTTPException
from temporalio import activity
from temporalio.service import RPCError, RPCStatusCode
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

from afip_factura_workflow import FacturaWorkflow
from gasto_store import hoy_del_negocio
from test_confirmar_devuelve_si_valio import COLA, _actividades
from web import _wf_id_factura, make_signal_factura

CUIT = "20111111112"
ITEM = {"descripcion": "Servicio", "cantidad": "1", "precio_unitario": "100.00"}
CLAVE, OTRA, TERCERA = (str(uuid.UUID(int=n)) for n in (1, 2, 3))


def _item(clave: str | None = None, **campos) -> dict:
    return {**ITEM, **campos, **({} if clave is None else {"clave": clave})}


def _worker(env, actividades: list, **opciones) -> Worker:
    return Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                  activities=actividades, **opciones)


async def _abrir(env, cliente_id: str = "t1", factura_id: str | None = None):
    factura_id = factura_id or uuid.uuid4().hex
    return await env.client.start_workflow(
        FacturaWorkflow.run, args=[cliente_id, CUIT, "i"],
        id=_wf_id_factura(cliente_id, factura_id), task_queue=COLA)


async def _completar(env, handle) -> str:
    """Cliente y fecha cargados: devuelve el token de confirmación."""
    await handle.signal("cargar_cliente", {"tipo_doc": 99, "nro_doc": "0"})
    await handle.signal("cargar_datos_venta", {
        "fecha": hoy_del_negocio(await env.get_current_time()).isoformat(),
        "concepto": 1, "condicion_venta": "contado"})
    for _ in range(100):
        estado = await handle.query("estado")
        if estado["contexto_cargado"] and estado["token_confirmacion"]:
            return estado["token_confirmacion"]
        await asyncio.sleep(0.05)
    raise AssertionError(f"la factura no quedó para confirmar: {estado}")


async def _items(handle, *senales) -> list[dict]:
    """Manda las señales en orden y devuelve los ítems que quedan."""
    for nombre, valor in senales:
        await handle.signal(nombre, valor)
    estado = await asyncio.wait_for(handle.query("estado"), 10)
    return estado["items"]


def _alta(clave: str | None = None, **campos) -> tuple:
    return ("agregar_item", _item(clave, **campos))


def _baja(clave: str) -> tuple:
    return ("quitar_item_por_clave", clave)


def _con_factura(caso):
    """Corre `caso(handle)` sobre una factura recién abierta."""
    async def correr():
        async with await WorkflowEnvironment.start_time_skipping() as env:
            async with _worker(env, _actividades([])):
                await caso(await _abrir(env))
    asyncio.run(correr())


def _resumen(items: list[dict]) -> list[tuple]:
    return [(i["clave"], i["precio_unitario"]) for i in items]


def test_la_misma_alta_dos_veces_deja_un_item():
    async def caso(h):
        assert _resumen(await _items(h, _alta(CLAVE), _alta(CLAVE))) == [(CLAVE, "100.00")]

    _con_factura(caso)


def test_la_misma_clave_corrige_en_su_lugar_y_recalcula_el_total():
    async def correr():
        async with await WorkflowEnvironment.start_time_skipping() as env:
            async with _worker(env, _actividades([])):
                h = await _abrir(env)
                await _items(h, _alta(CLAVE), _alta(OTRA))
                await _completar(env, h)
                items = await _items(h, _alta(CLAVE, precio_unitario="250.00"))
                assert _resumen(items) == [(CLAVE, "250.00"), (OTRA, "100.00")]
                assert (await h.query("estado"))["total"] == "350.00"

    asyncio.run(correr())


def test_quitar_por_clave_dos_veces_saca_solo_ese():
    async def caso(h):
        items = await _items(h, _alta(CLAVE), _alta(OTRA), _alta(TERCERA), _baja(CLAVE), _baja(CLAVE))
        assert [i["clave"] for i in items] == [OTRA, TERCERA]

    _con_factura(caso)


def test_una_clave_quitada_no_vuelve():
    async def caso(h):
        assert await _items(h, _alta(CLAVE), _baja(CLAVE), _alta(CLAVE)) == []
        # La baja puede llegar antes que su alta.
        assert await _items(h, _baja(OTRA), _alta(OTRA)) == []

    _con_factura(caso)


def test_dos_items_iguales_con_claves_distintas_son_dos():
    async def caso(h):
        assert [i["clave"] for i in await _items(h, _alta(CLAVE), _alta(OTRA))] == [CLAVE, OTRA]

    _con_factura(caso)


def test_sin_clave_el_servidor_pone_una_distinta_y_sirve_para_corregir_y_quitar():
    async def caso(h):
        items = await _items(h, _alta(), _alta())
        primera, segunda = [i["clave"] for i in items]
        assert primera != segunda and primera.startswith("srv-") and segunda.startswith("srv-")
        items = await _items(h, _alta(primera, precio_unitario="7.00"))
        assert _resumen(items) == [(primera, "7.00"), (segunda, "100.00")]
        assert _resumen(await _items(h, _baja(primera))) == [(segunda, "100.00")]

    _con_factura(caso)


@pytest.mark.parametrize("antes", [
    [_alta("srv-1")],
    [_alta("srv-1"), _baja("srv-1")],
], ids=["en_uso", "quitada"])
def test_la_clave_del_servidor_no_pisa_una_que_mando_quien_llama(antes):
    async def caso(h):
        claves = [i["clave"] for i in await _items(h, *antes, _alta())]
        assert claves[-1] == "srv-2"
        assert claves.count("srv-1") == len(antes) % 2

    _con_factura(caso)


def test_quitar_por_posicion_tambien_anota_la_clave():
    async def caso(h):
        assert await _items(h, _alta(CLAVE), ("quitar_item", 0), _alta(CLAVE)) == []

    _con_factura(caso)


def test_un_precio_invalido_al_corregir_deja_el_anterior():
    async def caso(h):
        items = await _items(h, _alta(CLAVE), _alta(CLAVE, precio_unitario="abc"))
        assert _resumen(items) == [(CLAVE, "100.00")]
        assert (await h.query("estado"))["motivo_codigo"] == "item_invalido"

    _con_factura(caso)


@pytest.mark.parametrize("clave", [5, ["x"]], ids=["numero", "lista"])
def test_una_clave_que_no_es_texto_no_traba_la_factura(clave):
    async def caso(h):
        await h.signal("agregar_item", {**ITEM, "clave": clave})
        items = await _items(h, _alta(CLAVE))
        assert CLAVE in [i["clave"] for i in items]

    _con_factura(caso)


def test_corregir_cambia_el_token_y_el_anterior_no_confirma():
    emisiones: list = []

    async def correr():
        async with await WorkflowEnvironment.start_time_skipping() as env:
            async with _worker(env, _actividades(emisiones)):
                h = await _abrir(env)
                await _items(h, _alta(CLAVE))
                viejo = await _completar(env, h)
                await _items(h, _alta(CLAVE, precio_unitario="250.00"))
                respuesta = await asyncio.wait_for(h.execute_update("confirmar", viejo), 10)
                assert respuesta["aceptado"] is False
                assert emisiones == []

    asyncio.run(correr())


def test_corregir_sin_codigo_conserva_el_que_tenia():
    codigos: list = []
    base = _actividades([])

    @activity.defn(name="generar_pdf_comprobante")
    async def generar_pdf(cliente_id: str, cuit: str, template: str, params: dict, *resto) -> dict:
        codigos.extend(i["code"] for i in params["items"])
        return {"ok": False}

    actividades = [a for a in base
                   if a.__temporal_activity_definition.name != "generar_pdf_comprobante"]

    async def correr():
        async with await WorkflowEnvironment.start_time_skipping() as env:
            async with _worker(env, [*actividades, generar_pdf]):
                h = await _abrir(env)
                await _items(h, _alta(CLAVE, codigo="A-7"), _alta(CLAVE, codigo="", precio_unitario="9"))
                token = await _completar(env, h)
                assert (await h.execute_update("confirmar", token))["aceptado"] is True
                await asyncio.wait_for(h.result(), 30)

    asyncio.run(correr())
    assert codigos == ["A-7"]


@pytest.mark.parametrize("cambio", [_alta(CLAVE, precio_unitario="999"), _alta(OTRA), _baja(CLAVE)],
                         ids=["corregir", "agregar", "quitar"])
def test_confirmada_ningun_cambio_con_clave_altera_lo_emitido(cambio):
    pedidos: list = []
    base = _actividades([])

    @activity.defn(name="emitir_comprobante")
    async def emitir(cliente_id: str, cuit: str, payload: dict, idem_key: str, workflow_id: str,
                     receptor_nombre: str = "", nro_reservado: int | None = None,
                     control_repetida: dict | None = None) -> dict:
        pedidos.append(payload["ImpTotal"])
        return {"ok": True, "cae": "CAE-11", "nro": 11, "tipo_cbte": 11, "punto_venta": 1}

    actividades = [a for a in base
                   if a.__temporal_activity_definition.name != "emitir_comprobante"] + [emitir]

    async def correr():
        async with await WorkflowEnvironment.start_time_skipping() as env:
            # Sin memoria: al volver a levantar el worker la ejecución se reanuda.
            async with _worker(env, actividades, max_cached_workflows=0):
                h = await _abrir(env)
                await _items(h, _alta(CLAVE))
                token = await _completar(env, h)
            await h.signal("confirmar", token)
            await h.signal(*cambio)
            async with _worker(env, actividades, max_cached_workflows=0):
                await asyncio.wait_for(h.result(), 30)

    asyncio.run(correr())
    assert pedidos == [100.0]


def test_la_clave_del_servidor_se_repite_en_el_replay_y_se_lee_terminada():
    async def correr():
        async with await WorkflowEnvironment.start_time_skipping() as env:
            async with _worker(env, _actividades([]), max_cached_workflows=0):
                h = await _abrir(env)
                await _items(h, _alta(), _alta())
                primera = await h.query("estado")
                segunda = await h.query("estado")
                assert primera["items"] == segunda["items"]
                assert [i["clave"] for i in primera["items"]] == ["srv-1", "srv-2"]
                assert (await h.execute_update("cancelar"))["aceptado"] is True
                await asyncio.wait_for(h.result(), 30)
                assert (await h.query("estado"))["items"] == primera["items"]

    asyncio.run(correr())


def test_ADVERSARIAL_otra_cuenta_o_factura_terminada_contestan_404():
    async def correr():
        async with await WorkflowEnvironment.start_time_skipping() as env:
            signal = make_signal_factura(env.client)
            async with _worker(env, _actividades([])):
                factura_id = uuid.uuid4().hex
                h = await _abrir(env, "cuenta-a", factura_id)
                await signal("cuenta-a", factura_id, "agregar_item", _item(CLAVE))

                for nombre, valor in (_baja(CLAVE), _alta(OTRA)):
                    with pytest.raises(HTTPException) as error:
                        await signal("cuenta-b", factura_id, nombre, valor)
                    assert error.value.status_code == 404
                    assert error.value.detail == "Esa factura no está abierta."
                assert [i["clave"] for i in (await h.query("estado"))["items"]] == [CLAVE]

                await signal("cuenta-a", factura_id, "cancelar", None)
                await asyncio.wait_for(h.result(), 30)
                with pytest.raises(HTTPException) as error:
                    await signal("cuenta-a", factura_id, *_baja(CLAVE))
                assert error.value.status_code == 404

    asyncio.run(correr())


def _signal_que_falla(error: Exception):
    """`make_signal_factura` sobre un cliente cuya señal termina en `error`."""
    class _Handle:
        async def signal(self, *args):
            raise error

    class _Cliente:
        def get_workflow_handle(self, workflow_id):
            return _Handle()

    return make_signal_factura(_Cliente())


@pytest.mark.parametrize("error", [
    RPCError("temporal caído", RPCStatusCode.UNAVAILABLE, b""),
    RuntimeError("falló otra cosa"),
], ids=["sin_servicio", "otro_error"])
def test_un_error_que_no_es_no_existe_pasa_como_esta(error):
    with pytest.raises(type(error)) as visto:
        asyncio.run(_signal_que_falla(error)("t1", "f1", "cancelar", None))
    assert visto.value is error


def test_no_existe_contesta_404():
    error = RPCError("no está", RPCStatusCode.NOT_FOUND, b"")
    with pytest.raises(HTTPException) as visto:
        asyncio.run(_signal_que_falla(error)("t1", "f1", "cancelar", None))
    assert visto.value.status_code == 404
