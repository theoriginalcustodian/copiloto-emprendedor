"""Sync evento→grafo (BETA-G0): `GrafoBarridoWorkflow` y `GrafoSyncWorkflow`.

Una sola tarea programada (`grafo-barrido`, ver `tareas_del_tenant.py`) dispara el barrido, que busca
las cuentas con novedades y corre un `GrafoSyncWorkflow` hijo por cada una (E1.24b). El de una cuenta es
deliberadamente CORTO — llama la activity (una vez por tanda, hasta ponerse al día) y termina; cada
corrida es su propia ejecución con su propio historial en la Visibility de Temporal (se puede ver por
qué una corrida no sincronizó nada).

Determinismo: todo el I/O (SQL, HTTP a Graphity) vive en `sincronizar_grafo_negocio` (activity,
`grafo_sync_activities.py`) — el workflow sólo orquesta.
"""
from __future__ import annotations

import asyncio
from datetime import timedelta

from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ChildWorkflowError, WorkflowAlreadyStartedError

TIMEOUT = timedelta(seconds=120)   # el POST no corre LLM (encola), pero el poll del writer puede tardar
REINTENTO = RetryPolicy(maximum_attempts=3, initial_interval=timedelta(seconds=5))
#: Tandas por corrida. Lo que falte sigue en la próxima, desde el cursor.
MAX_VUELTAS = 50
#: Cuentas a la vez dentro de un barrido: comparten los hilos del worker con el chat.
CUENTAS_A_LA_VEZ = 5
#: Tope por cuenta: una atrasada o trabada se corta, no frena a las demás y sigue desde su cursor.
MAX_POR_CUENTA = timedelta(minutes=10)


@workflow.defn
class GrafoSyncWorkflow:
    @workflow.run
    async def run(self, cliente_id: str) -> dict:
        sincronizados = 0
        for _ in range(MAX_VUELTAS):
            resultado = await workflow.execute_activity(
                "sincronizar_grafo_negocio", cliente_id,
                start_to_close_timeout=TIMEOUT, retry_policy=REINTENTO)
            sincronizados += resultado["sincronizados"]
            # `.get`: una ejecución empezada antes de las tandas tiene en su historia un resultado sin
            # esta clave, y así termina igual que antes (sin `patched`).
            if not resultado.get("quedan"):
                break
        return {**resultado, "sincronizados": sincronizados}


@workflow.defn
class GrafoBarridoWorkflow:
    @workflow.run
    async def run(self, desde: str | None = None) -> dict:
        tanda = await workflow.execute_activity(
            "cuentas_con_novedades", desde, start_to_close_timeout=TIMEOUT, retry_policy=REINTENTO)
        semaforo = asyncio.Semaphore(CUENTAS_A_LA_VEZ)
        resultado = {"ok": 0, "en_curso": 0, "error": 0}

        async def una(cliente_id: str) -> None:
            async with semaforo:
                try:
                    # El id lleva la cuenta: así el borrado de la cuenta encuentra la corrida.
                    await workflow.execute_child_workflow(
                        GrafoSyncWorkflow.run, cliente_id, id=f"grafo-sync-run-{cliente_id}",
                        execution_timeout=MAX_POR_CUENTA)
                    resultado["ok"] += 1
                except WorkflowAlreadyStartedError:
                    # La corrida anterior de la cuenta sigue: el próximo barrido la vuelve a mirar.
                    resultado["en_curso"] += 1
                except ChildWorkflowError as exc:
                    workflow.logger.error("sync de grafo: falló la cuenta %s: %s", cliente_id, exc.cause)
                    resultado["error"] += 1

        await asyncio.gather(*(una(c) for c in tanda["cuentas"]))
        if tanda["siguiente"]:
            workflow.continue_as_new(tanda["siguiente"])
        return resultado
