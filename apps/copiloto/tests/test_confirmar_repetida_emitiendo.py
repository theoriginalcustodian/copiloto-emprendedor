"""B106: repetir `confirmar` mientras se emite no deja un motivo de rechazo en una factura que salió."""
from __future__ import annotations

import asyncio

import pytest
from temporalio import activity
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

from afip_factura_workflow import FacturaWorkflow
from test_confirmar_devuelve_si_valio import COLA, _actividades, _borrador_listo


def _emision_que_espera(llego: asyncio.Event, seguir: asyncio.Event, emisiones: list):
    original = _actividades(emisiones)
    emitir = original[2]

    @activity.defn(name="emitir_comprobante")
    async def emitir_comprobante(cliente_id: str, cuit: str, payload: dict, idem_key: str,
                                 workflow_id: str, receptor_nombre: str = "",
                                 nro_reservado: int | None = None,
                                 control_repetida: dict | None = None) -> dict:
        llego.set()
        await seguir.wait()
        return await emitir(cliente_id, cuit, payload, idem_key, workflow_id, receptor_nombre, nro_reservado)

    return [*original[:2], emitir_comprobante, *original[3:]]


@pytest.mark.asyncio
@pytest.mark.parametrize("antes", [(), ("cancelar",)], ids=["solo_confirmar", "despues_de_cancelar"])
async def test_confirmar_repetida_mientras_emite_no_deja_motivo(antes):
    emisiones, llego, seguir = [], asyncio.Event(), asyncio.Event()
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=_emision_que_espera(llego, seguir, emisiones)):
            h = await _borrador_listo(env, emisiones)
            token = (await h.query("estado"))["token_confirmacion"]
            await h.signal("confirmar", token)
            await asyncio.wait_for(llego.wait(), 10)
            for senial in antes:
                await h.signal(senial)
            await h.signal("confirmar", token)
            durante = await h.query("estado")
            seguir.set()
            final = await h.result()

    assert (durante["estado"], durante["motivo_codigo"], durante["motivo"]) == ("emitiendo", None, None)
    assert emisiones == [11]
    assert final["motivo_codigo"] is None
