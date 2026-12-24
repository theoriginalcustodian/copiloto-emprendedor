"""CONS2 · A1 — Salud del front-door, workers y Schedules. Read-only, cross-tenant por diseño (la
consola opera la APP, no los datos de un tenant — specs §2).

## Lo verificado empíricamente antes de escribir esto (no asumido de la doc)

Contra el Temporal real del VPS, con el SDK instalado (no la doc genérica, que no cubre
`list_schedules`/`describe_task_queue` para ningún lenguaje):

- `client.list_schedules()` es una CORRUTINA que devuelve un iterador -- hace falta
  `async for s in await client.list_schedules():`, no `async for s in client.list_schedules():`.
  El segundo no tira error de sintaxis, tira `TypeError` en runtime.
- `describe_task_queue` NO vive en `Client` (alto nivel): vive en el stub gRPC crudo
  (`client.workflow_service.describe_task_queue(...)`), con `report_pollers=True` en el request.
- El namespace `default` es COMPARTIDO con otras apps del VPS (`documed-drenaje-grafo` apareció
  en `list_schedules()` real). Sin filtrar por los prefijos propios, la salud de OTRA app se
  reportaría como si fuera nuestra.

## Las tareas propias, calcadas de `deploy/worker/ensure_*_schedules.py`

`autosanacion-global` y `grafo-barrido` (exactas, una sola) · `mi-dia-` · `soporte-feedback-`
(prefijos, uno por tenant) · `grafo-sync-` (las tareas por cuenta de antes de E1.24b). Si alguien
agrega un `ensure_*_schedules.py`, este archivo queda
desactualizado a propósito -- mejor un prefijo faltante detectable a ojo que adivinar por regex
genérico y arrastrar schedules ajenos.

## Borrados de cuenta demorados (E1.32)

El borrado reintenta sin límite, así que uno trabado no falla nunca: hay que mirar los que siguen
corriendo. Se le pregunta a Temporal; no se guarda nada aparte.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from temporalio.api.taskqueue.v1 import TaskQueue
from temporalio.api.workflowservice.v1 import DescribeTaskQueueRequest
from temporalio.client import Client

from tenant_erasure_workflow import PREFIJO_WORKFLOW

BORRADO_DEMORADO = timedelta(hours=1)
BORRADOS_A_MOSTRAR = 50
#: Tareas únicas, que se comparan exactas.
TAREAS_PROPIAS = ("autosanacion-global", "grafo-barrido")
PREFIJOS_PROPIOS = ("grafo-sync-", "mi-dia-", "soporte-feedback-")


def _es_propio(schedule_id: str) -> bool:
    return schedule_id in TAREAS_PROPIAS or schedule_id.startswith(PREFIJOS_PROPIOS)


async def borrados_demorados(client: Client, *, ahora: datetime | None = None) -> dict:
    """Borrados de cuenta que empezaron hace más de `BORRADO_DEMORADO` y siguen corriendo. Como mucho
    `BORRADOS_A_MOSTRAR`; el detalle se pide sólo por esos. No devuelve el mensaje del error: puede
    traer datos."""
    corte = ((ahora or datetime.now(timezone.utc)) - BORRADO_DEMORADO).astimezone(timezone.utc)
    consulta = ("WorkflowType='TenantErasureWorkflow' AND ExecutionStatus='Running' "
                f"AND StartTime < '{corte:%Y-%m-%dT%H:%M:%SZ}'")
    cuentas = []
    async for wf in client.list_workflows(consulta, limit=BORRADOS_A_MOSTRAR):
        desc = await client.get_workflow_handle(wf.id, run_id=wf.run_id).describe()
        pendientes = desc.raw_description.pending_activities
        paso, intentos = None, 0
        if pendientes:
            paso = pendientes[0].activity_type.name.removeprefix("tenant_erasure_")
            intentos = pendientes[0].attempt
        cuentas.append({"cliente_id": wf.id.removeprefix(PREFIJO_WORKFLOW),
                        "desde": wf.start_time.isoformat(), "paso": paso, "intentos": intentos})
    return {"demorados": len(cuentas), "cuentas": cuentas, "ok": not cuentas}


async def estado_salud(client: Client, *, namespace: str, task_queue: str) -> dict:
    """Un solo round-trip por pieza: 1 `describe_task_queue` + 1 `list_schedules` (paginado por el
    SDK). No es una llamada por schedule -- con cientos de tenants seguiría siendo barato."""
    req = DescribeTaskQueueRequest(
        namespace=namespace, task_queue=TaskQueue(name=task_queue), report_pollers=True)
    resp = await client.workflow_service.describe_task_queue(req)
    pollers = len(resp.pollers)

    total = pausados = sin_proxima_corrida = 0
    async for s in await client.list_schedules():
        if not _es_propio(s.id):
            continue
        total += 1
        if s.schedule.state.paused:
            pausados += 1
        # Un schedule ACTIVO (no pausado) sin próxima corrida es la señal de que algo se rompió --
        # Temporal dejó de poder calcular/despachar la siguiente acción.
        elif not s.info.next_action_times:
            sin_proxima_corrida += 1

    borrados = await borrados_demorados(client)

    return {
        "ok": pollers > 0 and sin_proxima_corrida == 0 and borrados["ok"],
        "workers": {"task_queue": task_queue, "pollers": pollers, "ok": pollers > 0},
        "schedules": {
            "total": total,
            "pausados": pausados,
            "sin_proxima_corrida": sin_proxima_corrida,
            "ok": sin_proxima_corrida == 0,
        },
        "borrados": borrados,
    }
