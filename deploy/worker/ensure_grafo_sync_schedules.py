"""Asegura la única tarea programada de la memoria del negocio y saca las de antes — idempotente.

`grafo-barrido` corre cada `COPILOTO_GRAFO_SYNC_MINUTOS` (default 15) y sincroniza sólo las cuentas
con novedades (E1.24b). Primero se crea (o repara su horario, sin tocar la pausa) y después se borran
las tareas `grafo-sync-` por cuenta y se terminan sus corridas abiertas. Ids y horarios viven en
`apps/copiloto/tareas_del_tenant.py`.

Uso:
    PYTHONPATH=apps/copiloto TEMPORAL_TARGET=127.0.0.1:7233 \
        python deploy/worker/ensure_grafo_sync_schedules.py

Se corre DESPUÉS de reiniciar el worker: tiene que estar registrando `GrafoBarridoWorkflow` y
`cuentas_con_novedades`.
"""
from __future__ import annotations

import asyncio
import os

from tareas_del_tenant import (INTERVALO_GRAFO_MINUTOS, asegurar_grafo_barrido,
                               borrar_tareas_viejas_del_grafo)


async def main() -> None:
    from temporalio.client import Client

    target = os.environ.get("TEMPORAL_TARGET", "localhost:7233")
    namespace = os.environ.get("TEMPORAL_NAMESPACE", "default")
    task_queue = os.environ.get("AGENT_B_TASK_QUEUE", "agent-emprendedor")

    client = await Client.connect(target, namespace=namespace)
    resultado = await asegurar_grafo_barrido(client, task_queue)
    print(f"grafo-barrido: {resultado} (cada {INTERVALO_GRAFO_MINUTOS}min, task_queue={task_queue})",
          flush=True)
    borradas = await borrar_tareas_viejas_del_grafo(client)
    print(f"tareas viejas por cuenta borradas: {borradas}", flush=True)


if __name__ == "__main__":
    asyncio.run(main())
