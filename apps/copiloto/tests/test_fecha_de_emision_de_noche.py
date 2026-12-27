"""El día de un comprobante es el de Argentina, no el de UTC.

Entre las 21 y las 24 de Argentina el reloj de Temporal (UTC) ya está en el día siguiente: la nota de
crédito salía fechada mañana, el PDF de la factura no decía la fecha enviada a ARCA y el día más viejo
que ofrece la pantalla se rechazaba. Cada test adelanta el servidor de pruebas hasta las 22:30 de
Argentina; los de control, hasta las 12:00.
"""
from __future__ import annotations

import uuid
from datetime import date, datetime, time, timedelta, timezone

import pytest
from temporalio import activity, workflow
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer, Worker

from afip_anulacion_workflow import AnulacionWorkflow
from afip_factura_workflow import FacturaWorkflow
from afip_rules import rango_fechas_permitido
from gasto_store import ZONA_DEL_NEGOCIO, hoy_del_negocio
from test_afip_anulacion_workflow import ORIGINAL
from test_afip_anulacion_workflow import _actividades as _actividades_anulacion
from test_confirmar_devuelve_si_valio import PERFIL
from test_confirmar_devuelve_si_valio import _actividades as _actividades_factura

COLA = "fecha-de-noche-test"
CUIT = "20111111112"
DE_NOCHE = time(1, 30, tzinfo=timezone.utc)  # 22:30 de Argentina del día anterior
DE_DIA = time(15, 0, tzinfo=timezone.utc)    # 12:00 de Argentina
ORIGINAL_CON_PDF = {**ORIGINAL, "cuit": CUIT, "params_pdf_json": {
    "voucher_number": 6, "cae": "CAE-6", "total_amount": 200.0,
    "items": [{"code": "001", "description": "x", "quantity": 1.0, "unit_price": 200.0,
               "subtotal": 200.0}]}}


async def _adelantar(env, hora: time, *, fin_de_mes: bool = False) -> date:
    """Adelanta el reloj hasta la próxima `hora` UTC y devuelve el día de Argentina en ese momento.

    Con `fin_de_mes`, hasta la primera en la que ese día es el último de su mes.
    """
    ahora = await env.get_current_time()
    meta = datetime.combine(ahora.date(), hora)
    while meta <= ahora or (
            fin_de_mes and (hoy_del_negocio(meta) + timedelta(days=1)).day != 1):
        meta += timedelta(days=1)
    await env.sleep(meta - ahora)
    llegada = await env.get_current_time()
    assert llegada.astimezone(ZONA_DEL_NEGOCIO).hour == meta.astimezone(ZONA_DEL_NEGOCIO).hour
    return hoy_del_negocio(llegada)


def _cbte_fch(dia: date) -> int:
    return int(dia.strftime("%Y%m%d"))


def _issue_date(dia: date) -> str:
    return dia.strftime("%d/%m/%Y")


def _mirando(actividades: list, payloads: list, pdfs: list) -> list:
    """Las mismas activities, pero guardando el payload que va a ARCA y los params del PDF."""

    @activity.defn(name="emitir_comprobante")
    async def emitir_comprobante(cliente_id: str, cuit: str, payload: dict, idem_key: str,
                                 workflow_id: str, receptor_nombre: str = "",
                                 nro_reservado: int | None = None,
                                 control_repetida: dict | None = None) -> dict:
        payloads.append(payload)
        return {"ok": True, "duplicado": False, "id": 1, "cae": "CAE-11", "nro": 11,
                "cae_vto": "2026-08-01", "tipo_cbte": 11, "punto_venta": 1, "total": "100.00",
                "estado": "emitida"}

    @activity.defn(name="generar_pdf_comprobante")
    async def generar_pdf_comprobante(cliente_id: str, cuit: str, template: str, params: dict,
                                      nro: int, tipo_cbte: int, punto_venta: int) -> dict:
        pdfs.append(params)
        return {"ok": False}

    propias = [emitir_comprobante, generar_pdf_comprobante]
    nombres = {"emitir_comprobante", "generar_pdf_comprobante"}
    return [a for a in actividades
            if activity._Definition.must_from_callable(a).name not in nombres] + propias


# -- nota de crédito --------------------------------------------------------

async def _anular(hora: time, *, fin_de_mes: bool = False) -> tuple[date, dict, dict]:
    payloads: list = []
    pdfs: list = []
    actividades = _mirando(
        _actividades_anulacion(marcar_falla=False, marcados=[], original=ORIGINAL_CON_PDF),
        payloads, pdfs)
    async with await WorkflowEnvironment.start_time_skipping() as env:
        dia = await _adelantar(env, hora, fin_de_mes=fin_de_mes)
        async with Worker(env.client, task_queue=COLA, workflows=[AnulacionWorkflow],
                          activities=actividades):
            handle = await env.client.start_workflow(
                AnulacionWorkflow.run, args=["t1", CUIT, 11, 1, 6, f"idem-{uuid.uuid4()}"],
                id=f"anul-{uuid.uuid4()}", task_queue=COLA)
            for _ in range(300):
                estado = await handle.query(AnulacionWorkflow.estado)
                if estado["paso"] == "esperando_confirmacion":
                    break
            else:
                raise AssertionError(f"la anulación no llegó al gate: {estado}")
            await handle.signal(AnulacionWorkflow.confirmar)
            assert (await handle.result())["paso"] == "anulada"
    assert len(payloads) == 1 and len(pdfs) == 1
    return dia, payloads[0], pdfs[0]


@pytest.mark.asyncio
async def test_la_nota_de_credito_de_noche_sale_con_el_dia_de_argentina():
    dia, payload, pdf = await _anular(DE_NOCHE)

    assert payload["CbteFch"] == _cbte_fch(dia)
    assert pdf["issue_date"] == _issue_date(dia)


@pytest.mark.asyncio
async def test_la_nota_de_credito_del_ultimo_dia_del_mes_no_salta_al_mes_siguiente():
    dia, payload, pdf = await _anular(DE_NOCHE, fin_de_mes=True)

    assert (dia + timedelta(days=1)).day == 1, "control: el escenario tiene que ser fin de mes"
    assert payload["CbteFch"] == _cbte_fch(dia)
    assert pdf["issue_date"] == _issue_date(dia)


# -- factura ----------------------------------------------------------------

async def _cargar_borrador(handle, fecha: date) -> dict:
    await handle.signal("cargar_datos_venta", {"fecha": fecha.isoformat(), "concepto": 1,
                                               "condicion_venta": "contado"})
    await handle.signal("agregar_item", {"descripcion": "Servicio", "cantidad": "1",
                                         "precio_unitario": "100.00"})
    await handle.signal("cargar_cliente", {"tipo_doc": 99, "nro_doc": "0", "nombre": "Consumidor"})
    # Las señales pueden llegar antes de que carguen los datos fiscales: se espera a eso.
    for _ in range(300):
        estado = await handle.query("estado")
        if estado["contexto_cargado"]:
            return estado
    raise AssertionError(f"la factura no cargó sus datos fiscales: {estado}")


async def _arrancar(env, workflow_run):
    return await env.client.start_workflow(
        workflow_run, args=["t1", CUIT, f"idem-{uuid.uuid4()}"],
        id=f"fact-{uuid.uuid4()}", task_queue=COLA)


async def _facturar(hora: time, *, dias: int) -> tuple[date, dict, list, list]:
    """Factura fechada `dias` atrás. Confirma sólo si llegó al gate."""
    payloads: list = []
    pdfs: list = []
    actividades = _mirando(_actividades_factura([]), payloads, pdfs)
    async with await WorkflowEnvironment.start_time_skipping() as env:
        fecha = await _adelantar(env, hora) - timedelta(days=dias)
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=actividades):
            handle = await _arrancar(env, FacturaWorkflow.run)
            estado = await _cargar_borrador(handle, fecha)
            if estado["estado"] == "esperando_confirmacion":
                confirmacion = await handle.execute_update("confirmar", estado["token_confirmacion"])
                assert confirmacion["aceptado"] is True, confirmacion
                await handle.result()
            else:
                await handle.signal("cancelar")
                await handle.result()
    return fecha, estado, payloads, pdfs


def _assert_emitida_con(fecha: date, estado: dict, payloads: list, pdfs: list) -> None:
    assert estado["estado"] == "esperando_confirmacion", estado["faltantes"]
    assert [p["CbteFch"] for p in payloads] == [_cbte_fch(fecha)]
    assert [p["issue_date"] for p in pdfs] == [_issue_date(fecha)]


@pytest.mark.asyncio
@pytest.mark.parametrize("dias", [0, 3, 10], ids=["hoy", "hace-3-dias", "hace-10-dias"])
async def test_de_noche_la_factura_y_su_pdf_dicen_la_fecha_elegida(dias):
    _assert_emitida_con(*await _facturar(DE_NOCHE, dias=dias))


def test_control_hace_10_dias_es_el_dia_mas_viejo_que_ofrece_la_pantalla():
    dia = date(2026, 1, 20)
    assert rango_fechas_permitido(dia)[0] == dia - timedelta(days=10)


@pytest.mark.asyncio
async def test_de_noche_hace_11_dias_sigue_fuera_de_rango():
    _, estado, payloads, _ = await _facturar(DE_NOCHE, dias=11)

    assert estado["estado"] == "borrador"
    assert "fecha_fuera_de_rango" in [f["codigo"] for f in estado["faltantes"]]
    assert payloads == []


@pytest.mark.asyncio
async def test_de_dia_la_nota_y_la_factura_salen_como_antes():
    dia, payload, pdf = await _anular(DE_DIA)
    assert payload["CbteFch"] == _cbte_fch(dia)
    assert pdf["issue_date"] == _issue_date(dia)

    _assert_emitida_con(*await _facturar(DE_DIA, dias=0))


# -- facturas abiertas desde antes del cambio -------------------------------

@workflow.defn(name="FacturaWorkflow")
class FacturaDeAntes(FacturaWorkflow):
    """El `FacturaWorkflow` previo al cambio: el día es el de UTC y no hay marca `patched`."""

    def _hoy(self) -> date:
        return workflow.now().date()

    @workflow.run
    async def run(self, cliente_id: str, cuit: str, idem_key: str,
                  contenido: dict | None = None) -> dict:
        return await super().run(cliente_id, cuit, idem_key, contenido)


@pytest.mark.asyncio
async def test_la_factura_que_rechazo_una_confirmacion_antes_del_cambio_se_repite_sin_error():
    async with await WorkflowEnvironment.start_time_skipping() as env:
        fecha = await _adelantar(env, DE_NOCHE) - timedelta(days=10)
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaDeAntes],
                          activities=_actividades_factura([])):
            handle = await _arrancar(env, FacturaDeAntes.run)
            estado = await _cargar_borrador(handle, fecha)
            assert estado["estado"] == "borrador", "control: con el día UTC queda fuera de rango"
            # El mismo formato que `FacturaWorkflow._token()`: acá `estado()` no llega a publicarlo.
            token = f"1:100.00:99:0:{fecha.isoformat()}"
            confirmacion = await handle.execute_update("confirmar", token)
            assert confirmacion["motivo_codigo"] == "faltan_datos", confirmacion
            await handle.signal("cancelar")
            assert (await handle.result())["estado"] == "cancelada"
            historia = await handle.fetch_history()

    await Replayer(workflows=[FacturaWorkflow]).replay_workflow(historia)
