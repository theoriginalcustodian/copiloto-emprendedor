"""Recorre las cuentas activas y asegura el Temporal Schedule diario de "Mi día" (hito 7) — idempotente.

El alta ya crea las tareas de cada cuenta; este script es la red que repara: crea las que falten y
corrige el horario de las viejas sin tocar la pausa.

Ids y horarios viven en `apps/copiloto/tareas_del_tenant.py`. La hora de "Mi día" es UTC
(`COPILOTO_MI_DIA_HORA`, default 9 = 6 de la mañana en Argentina); el minuto es propio de cada cuenta.

Uso:
    PYTHONPATH=apps/copiloto DATABASE_URL=... TEMPORAL_TARGET=127.0.0.1:7233 \
        python deploy/worker/ensure_mi_dia_schedules.py

Se corre después de `provision.py` (necesita la tabla `tenants`) y con el worker YA registrando
`MiDiaDetectorWorkflow`/`avanzar_tablero_mi_dia` (si el Schedule dispara antes de que el worker
sepa el workflow, la ejecución queda encolada hasta que el worker levante — no se pierde).
"""
from __future__ import annotations

import asyncio
import os

from tareas_del_tenant import HORA_MI_DIA, asegurar_mi_dia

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
        resultado = await asegurar_mi_dia(client, cliente_id, task_queue)
        print(f"  {cliente_id}: {resultado} (dispara a las {HORA_MI_DIA:02d} h UTC, task_queue={task_queue})",
              flush=True)


if __name__ == "__main__":
    asyncio.run(main())
