"""E1.42. Un importe que no se puede calcular se rechaza al entrar: no traba la factura ni la lista."""
import asyncio
import uuid
from datetime import timedelta
from decimal import Decimal

import pytest
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

from afip_factura_workflow import FacturaWorkflow
from gasto_store import ZONA_DEL_NEGOCIO, hoy_del_negocio
from importes import CANTIDAD_MAXIMA, MONTO_MAXIMO, ImporteInvalido, leer_decimal
from presupuestos_web import _decimal_o_400
from test_afip_web_facturas import armar
from test_confirmar_no_cuelga import al_mediodia
from test_confirmar_devuelve_si_valio import COLA, CUIT, _actividades
from test_presupuestos_web import _app

MALOS = ["abc", "1.500,00", "", None, "NaN", "Infinity", "-Infinity", "1e30", "1000000000000", "1e-999999",
         "1e999999999"]
BUENO = {"descripcion": "Servicio", "cantidad": "1", "precio_unitario": "100.00"}
SENIALES = [("agregar_item", {**BUENO, "precio_unitario": v}) for v in MALOS] + [
    ("agregar_item", {**BUENO, "cantidad": v}) for v in ("abc", None, "NaN", "1000001")] + [
    ("cargar_datos_venta", {"fecha": "2026-01-15", "concepto": float("inf")}),
    ("cargar_datos_venta", {"fecha": None, "concepto": 1}),
    ("cargar_datos_venta", {"fecha": 5, "concepto": 1}),
    ("cargar_datos_venta", {}),
    ("cargar_datos_venta", {"fecha": "2026-01-15", "concepto": "x"}),
    ("cargar_cliente", {"tipo_doc": float("inf")}),
    ("cargar_cliente", {"tipo_doc": 80, "nro_doc": "x" * 50}),
    ("cargar_cliente", {"tipo_doc": 80, "nro_doc": ["1"]}),
    ("cargar_cliente", {"tipo_doc": 96, "nro_doc": "٣٤٥"}),
    ("quitar_item", -1)]


@pytest.mark.asyncio
async def test_ninguna_senial_mala_deja_la_factura_trabada():
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=_actividades([])):
            async def una(nombre, payload):
                h = await env.client.start_workflow(
                    FacturaWorkflow.run, args=["t1", CUIT, "i"], id=f"f-{uuid.uuid4()}", task_queue=COLA)
                await h.signal(nombre, payload)
                try:
                    r = await asyncio.wait_for(h.execute_update("cancelar"), 8)
                    return None if r["aceptado"] else (nombre, payload)
                except (asyncio.TimeoutError, Exception) as exc:
                    return (nombre, str(payload)[:60], type(exc).__name__)
            trabadas = [t for t in await asyncio.gather(*(una(*s) for s in SENIALES)) if t]
    assert trabadas == []


@pytest.mark.asyncio
async def test_despues_de_un_item_malo_la_factura_sigue_y_el_motivo_se_entiende():
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=_actividades([])):
            h = await env.client.start_workflow(
                FacturaWorkflow.run, args=["t1", CUIT, "i"], id=f"f-{uuid.uuid4()}", task_queue=COLA)
            await h.signal("agregar_item", {**BUENO, "precio_unitario": "1.500,00"})
            estado = await h.query("estado")
            assert estado["motivo_codigo"] == "item_invalido"
            assert "el precio no es un número" in estado["motivo"]
            hoy = (await env.get_current_time()).date().isoformat()
            await h.signal("agregar_item", BUENO)
            await h.signal("cargar_datos_venta", {"fecha": hoy, "concepto": 1, "condicion_venta": "contado"})
            await h.signal("cargar_cliente", {"tipo_doc": 99, "nro_doc": "0"})
            for _ in range(100):
                estado = await h.query("estado")
                if estado["estado"] == "esperando_confirmacion":
                    break
            assert (estado["estado"], estado["total"]) == ("esperando_confirmacion", "100.00")


async def _lista(env, *, dias=0, cliente=None, item=BUENO):
    h = await env.client.start_workflow(
        FacturaWorkflow.run, args=["t1", CUIT, "i"], id=f"f-{uuid.uuid4()}", task_queue=COLA)
    fecha = hoy_del_negocio(await env.get_current_time()) - timedelta(days=dias)
    await h.signal("agregar_item", item)
    await h.signal("cargar_datos_venta", {"fecha": fecha.isoformat(), "concepto": 1, "condicion_venta": "contado"})
    await h.signal("cargar_cliente", cliente or {"tipo_doc": 99, "nro_doc": "0"})
    for _ in range(100):
        estado = await h.query("estado")
        if estado["contexto_cargado"]:
            break
    return h, estado


@pytest.mark.asyncio
@pytest.mark.parametrize("cliente", [{"tipo_doc": 96, "nro_doc": "12.345.678"}, {"tipo_doc": 99, "nro_doc": "abc"},
                                     {"tipo_doc": 86, "nro_doc": "20-1"}])
async def test_un_documento_con_puntos_o_letras_no_llega_a_confirmarse(cliente):
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=_actividades([])):
            h, _ = await _lista(env, cliente=cliente)
            estado = await h.query("estado")
            assert "documento_no_numerico" in [f["codigo"] for f in estado["faltantes"]]
            r = await asyncio.wait_for(h.execute_update("confirmar", "x"), 8)
            assert r["motivo_codigo"] == "faltan_datos"
            await h.signal("cargar_cliente", {"tipo_doc": 96, "nro_doc": "12345678"})
            assert (await h.query("estado"))["estado"] == "esperando_confirmacion"


@pytest.mark.asyncio
@pytest.mark.parametrize("arranque", [(0, 0, 30), (0, 1, 30), (15, 0, 0)])     # hora de Argentina
async def test_si_la_fecha_vence_esperando_confirmar_contesta_y_no_emite(arranque):
    emisiones = []
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=_actividades(emisiones)):
            ahora = (await env.get_current_time()).astimezone(ZONA_DEL_NEGOCIO)
            hora, minuto, segundo = arranque
            await env.sleep((ahora + timedelta(days=1)).replace(hour=hora, minute=minuto, second=segundo) - ahora)
            await al_mediodia(env)
            h, estado = await _lista(env, dias=10)
            assert estado["estado"] == "esperando_confirmacion"
            ahora = (await env.get_current_time()).astimezone(ZONA_DEL_NEGOCIO)
            manana = (ahora + timedelta(days=1)).replace(hour=0, minute=1)      # siempre dentro de las 24 horas
            await env.sleep(manana - ahora)
            r = await asyncio.wait_for(h.execute_update("confirmar", estado["token_confirmacion"]), 8)
            assert (r["aceptado"], r["motivo_codigo"]) == (False, "faltan_datos")
    assert emisiones == []


@pytest.mark.asyncio
async def test_tres_decimales_no_se_redondean_antes_de_multiplicar():
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=_actividades([])):
            _, estado = await _lista(env, item={**BUENO, "precio_unitario": "1234.567", "cantidad": "0.125"})
            assert estado["total"] == "154.32"
    assert _decimal_o_400("1234.567", "x") == Decimal("1234.567")


@pytest.mark.parametrize("campo,valor", [("precio_unitario", v) for v in MALOS]
                         + [("cantidad", v) for v in ("abc", None, "NaN", "1000001")])
def test_la_ruta_de_items_contesta_400_y_no_manda_la_senial(campo, valor):
    client, espia = armar()
    r = client.post("/afip/facturas/f1/items", json={**BUENO, campo: valor})
    assert r.status_code == 400
    assert espia.signals == []


@pytest.mark.parametrize("item", [
    BUENO, {**BUENO, "precio_unitario": 100}, {**BUENO, "precio_unitario": "999999999999.99"},
    {**BUENO, "precio_unitario": "1234.567", "cantidad": "0.125"}])
def test_la_ruta_de_items_deja_pasar_lo_valido_sin_cambiarlo(item):
    client, espia = armar()
    assert client.post("/afip/facturas/f1/items", json=item).status_code == 200
    assert espia.signals[-1][3] == item


@pytest.mark.parametrize("campo,valor", [("precio_unitario", v) for v in MALOS if v is not None]
                         + [("cantidad", v) for v in ("abc", "NaN", "Infinity", "1000001")])
def test_un_presupuesto_con_un_numero_malo_da_400_y_no_se_guarda(campo, valor):
    presupuestos: dict = {}
    client = _app(presupuestos=presupuestos)[0]
    r = client.post("/presupuestos", json={"concepto": "x", "receptor": {"nombre": "n"},
                                           "items": [{**BUENO, campo: valor}]})
    assert r.status_code == 400, r.text
    assert f"items[0].{campo}" in r.json()["detail"]
    assert client.get("/presupuestos").json()["presupuestos"] == []


def test_el_maximo_exacto_pasa_y_uno_mas_no():
    assert leer_decimal("999999999999.99", "x") == MONTO_MAXIMO
    assert leer_decimal("1000000", "x", maximo=CANTIDAD_MAXIMA) == CANTIDAD_MAXIMA
    for valor in ("1000000000000.00", "-1000000000000", "1." + "0" * 31):
        with pytest.raises(ImporteInvalido):
            leer_decimal(valor, "x")


# -- E1.105: el aviso de un dato mal cargado se borra cuando ese dato llega bien ----------------

VENTA_MALA = ("cargar_datos_venta", {"fecha": None, "concepto": 1}, "datos_venta_invalidos")
ITEM_MALO = ("agregar_item", {**BUENO, "precio_unitario": "abc"}, "item_invalido")
CLIENTE_MALO = ("cargar_cliente", {"tipo_doc": 80, "nro_doc": "1", "condicion_iva": "x"}, "cliente_invalido")
CLIENTE_BUENO = ("cargar_cliente", {"tipo_doc": 99, "nro_doc": "0"})


@pytest.mark.asyncio
async def test_el_aviso_se_va_con_su_dato_y_no_con_otro():
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=_actividades([])):
            h = await env.client.start_workflow(
                FacturaWorkflow.run, args=["t1", CUIT, "i"], id=f"f-{uuid.uuid4()}", task_queue=COLA)
            hoy = hoy_del_negocio(await env.get_current_time()).isoformat()
            buenos = {"cargar_datos_venta": {"fecha": hoy, "concepto": 1, "condicion_venta": "contado"},
                      "agregar_item": BUENO, "cargar_cliente": CLIENTE_BUENO[1]}

            async def aviso():
                estado = await h.query("estado")
                return estado["motivo_codigo"], estado["motivo"] is None

            for senial, malo, codigo in (VENTA_MALA, ITEM_MALO, CLIENTE_MALO):
                await h.signal(senial, malo)
                assert await aviso() == (codigo, False)
                for otra, bueno in buenos.items():
                    if otra != senial:
                        await h.signal(otra, bueno)
                        assert await aviso() == (codigo, False), (senial, otra)
                await h.signal(senial, buenos[senial])
                assert await aviso() == (None, True), senial
