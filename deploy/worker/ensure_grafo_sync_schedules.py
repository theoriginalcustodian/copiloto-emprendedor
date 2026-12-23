"""Recorre las cuentas activas y asegura el Temporal Schedule de sync evento→grafo (BETA-G0) — idempotente.

Es INCREMENTAL (cada `COPILOTO_GRAFO_SYNC_MINUTOS`, default 15) porque el disparador es "hay eventos
nuevos que todavía no llegaron al grafo", no "una vez por jornada alcanza".

El alta ya crea las tareas de cada cuenta; este script es la red que repara: crea las que falten y
corrige el horario de las viejas sin tocar la pausa. Ids y horarios viven en
`apps/copiloto/tareas_del_tenant.py`. Los horarios de Temporal son UTC (la hora de "Mi día",
9 = 6 de la mañana en Argentina, se define en ese mismo módulo).

Uso:
    PYTHONPATH=apps/copiloto DATABASE_URL=... TEMPORAL_TARGET=127.0.0.1:7233 \
        python deploy/worker/ensure_grafo_sync_schedules.py

Se corre después de `provision.py` (necesita la tabla `tenants`) y con el worker YA registrando
`GrafoSyncWorkflow`/`sincronizar_grafo_negocio` (si el Schedule dispara antes de que el worker sepa el
workflow, la ejecución queda encolada hasta que el worker levante — no se pierde).
"""
from __future__ import annotations

import asyncio
import os

from tareas_del_tenant import INTERVALO_GRAFO_MINUTOS, asegurar_grafo

SCHEMA = "uc_factory"


def _tenants_activos(database_url: str) -> list[str]:
    import psycopg2

    conn = psycopg2.connect(database_url)
    try:
        with conn.cursor() as cur:
            cur.execute(f"SELECT cliente_id::text FROM {SCHEMA}.tenants WHERE status = 'active'")
            return [r[0] for r in cur.fetchall()]
    finally:
        conn.close()


async def main() -> None:
    from temporalio.client import Client

    database_url = os.environ["DATABASE_URL"]
    target = os.environ.get("TEMPORAL_TARGET", "localhost:7233")
    namespace = os.environ.get("TEMPORAL_NAMESPACE", "default")
    task_queue = os.environ.get("AGENT_B_TASK_QUEUE", "agent-emprendedor")

    tenants = _tenants_activos(database_url)
    print(f"{len(tenants)} tenant(s) activo(s)", flush=True)

    client = await Client.connect(target, namespace=namespace)
    for cliente_id in tenants:
        resultado = await asegurar_grafo(client, cliente_id, task_queue)
        print(f"  {cliente_id}: {resultado} (cada {INTERVALO_GRAFO_MINUTOS}min, task_queue={task_queue})",
              flush=True)


if __name__ == "__main__":
    asyncio.run(main())
