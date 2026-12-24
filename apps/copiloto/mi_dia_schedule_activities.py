"""Activity del Schedule diario de Mi día — hito 7 (`contrato_mi-dia-y-el-detector-proactivo` §1.1).

Corre fuera del sandbox de Temporal (mismo criterio que `afip_factura_activities.py`), así que puede
importar `mi_dia_orquestador` y abrir conexiones psycopg2 de verdad.
"""
from __future__ import annotations

import asyncio
from typing import Callable

from temporalio import activity
from temporalio.service import RPCError, RPCStatusCode

from contexto_tenant import conexion_con_tenant
from tareas_del_tenant import id_mi_dia

_conn_factory: Callable | None = None


def _cuenta_existe(conn_factory: Callable, cliente_id: str) -> bool:
    with conexion_con_tenant(conn_factory)() as conn, conn.cursor() as cur:
        cur.execute("SELECT 1 FROM uc_factory.tenants WHERE cliente_id=%s", (cliente_id,))
        return cur.fetchone() is not None


def set_mi_dia_deps(conn_factory: Callable) -> None:
    """Inyecta la fábrica de conexión compartida. SYNC, se llama en el composition root del worker
    (`worker_b.py::build_worker_config`) — el MISMO `conn_factory` que usa el resto de los stores,
    nunca uno nuevo: `conn_factory` no cruza el boundary de Temporal como argumento (no es
    serializable), así que vive en una variable de módulo fijada una vez al arrancar el worker."""
    global _conn_factory
    _conn_factory = conn_factory


@activity.defn
async def avanzar_tablero_mi_dia(cliente_id: str) -> dict:
    """Corre el pipeline completo (DETECTAR→PRIORIZAR→REDACTAR→ENTREGAR) para UN tenant.

    Wrapper delgado sobre `mi_dia_orquestador.avanzar_tablero` — la MISMA función que llama
    `GET /mi-dia/tablero` (`mi_dia_web.py`), para que el Schedule y el endpoint nunca diverjan en
    qué hace "avanzar el tablero" (un solo lugar que lo define, dos disparadores).

    Si la cuenta ya no existe (un borrado que corrió mientras el alta creaba sus tareas), la tarea se
    borra sola.
    """
    from mi_dia_orquestador import avanzar_tablero
    assert _conn_factory is not None, "set_mi_dia_deps() no se llamó — ver worker_b.py"
    if not await asyncio.to_thread(_cuenta_existe, _conn_factory, cliente_id):
        try:
            await activity.client().get_schedule_handle(id_mi_dia(cliente_id)).delete()
        except RPCError as exc:    # por estado y no por texto: ya borrada
            if exc.status != RPCStatusCode.NOT_FOUND:
                raise
        return {"omitida": "cuenta_borrada"}
    return await asyncio.to_thread(avanzar_tablero, _conn_factory, cliente_id)
