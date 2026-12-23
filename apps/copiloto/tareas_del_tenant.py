"""Las dos tareas programadas de cada cuenta: "Mi día" y la memoria del negocio (grafo).

Fuente ÚNICA de ids, horarios y creación. La usan el alta (`web.py`) y los scripts de publicación
(`deploy/worker/ensure_mi_dia_schedules.py` y `ensure_grafo_sync_schedules.py`), que son la red que
repara lo que el alta no haya podido crear.

Las tareas viven en Temporal. El minuto de cada cuenta sale de un sha256 de su `cliente_id` (no de
`hash()`, que cambia en cada proceso), así que no hay estado que guardar: dos procesos calculan lo mismo.

Al reparar una tarea existente sólo se toca el `spec`: la pausa hecha a mano sobrevive.
"""
from __future__ import annotations

import hashlib
import os
from datetime import timedelta

from temporalio.client import (Client, Schedule, ScheduleActionStartWorkflow,
                               ScheduleAlreadyRunningError, ScheduleCalendarSpec,
                               ScheduleIntervalSpec, ScheduleRange, ScheduleSpec, ScheduleUpdate)

#: Hora de "Mi día". Temporal la lee en UTC: el default 9 son las 6 de la mañana en Argentina.
HORA_MI_DIA = int(os.environ.get("COPILOTO_MI_DIA_HORA", "9"))
INTERVALO_GRAFO_MINUTOS = int(os.environ.get("COPILOTO_GRAFO_SYNC_MINUTOS", "15"))

CREADO = "creado"
YA_EXISTIA = "ya existía"
ACTUALIZADO = "spec actualizado"


def id_mi_dia(cliente_id: str) -> str:
    return f"mi-dia-{cliente_id}"


def id_grafo(cliente_id: str) -> str:
    return f"grafo-sync-{cliente_id}"


def _reparto(cliente_id: str) -> int:
    return int(hashlib.sha256(cliente_id.encode("utf-8")).hexdigest(), 16)


def spec_mi_dia(cliente_id: str) -> ScheduleSpec:
    return ScheduleSpec(calendars=[ScheduleCalendarSpec(
        hour=[ScheduleRange(HORA_MI_DIA)], minute=[ScheduleRange(_reparto(cliente_id) % 60)])])


def spec_grafo(cliente_id: str) -> ScheduleSpec:
    every = timedelta(minutes=INTERVALO_GRAFO_MINUTOS)
    offset = timedelta(seconds=_reparto(cliente_id) % int(every.total_seconds()))
    return ScheduleSpec(intervals=[ScheduleIntervalSpec(every=every, offset=offset)])


def _expandir(rangos) -> set[int]:
    return {n for r in rangos for n in range(r.start, max(r.start, r.end) + 1, r.step or 1)}


def _efecto(spec: ScheduleSpec) -> tuple:
    """Cuándo dispara un spec. Se compara esto y no los objetos: el server los devuelve normalizados."""
    horarios = {(h, m) for cal in spec.calendars or []
                for h in _expandir(cal.hour) for m in _expandir(cal.minute)}
    intervalos = {(i.every, i.offset or timedelta(0)) for i in spec.intervals or []}
    return frozenset(horarios), frozenset(intervalos)


async def _asegurar(client: Client, schedule_id: str, workflow: str, cliente_id: str,
                    run_id: str, spec: ScheduleSpec, task_queue: str) -> str:
    try:
        await client.create_schedule(schedule_id, Schedule(
            action=ScheduleActionStartWorkflow(workflow, cliente_id, id=run_id, task_queue=task_queue),
            spec=spec))
        return CREADO
    except ScheduleAlreadyRunningError:
        pass  # no es un error: la tarea ya está y abajo se compara su horario

    handle = client.get_schedule_handle(schedule_id)
    vivo = (await handle.describe()).schedule.spec
    if _efecto(vivo) == _efecto(spec):
        return YA_EXISTIA

    def _cambiar_solo_el_spec(entrada):
        schedule = entrada.description.schedule
        schedule.spec = spec      # `state` queda como estaba: la pausa sobrevive
        return ScheduleUpdate(schedule=schedule)

    await handle.update(_cambiar_solo_el_spec)
    return ACTUALIZADO


async def asegurar_mi_dia(client: Client, cliente_id: str, task_queue: str) -> str:
    """`"creado"` | `"ya existía"` | `"spec actualizado"`."""
    return await _asegurar(client, id_mi_dia(cliente_id), "MiDiaDetectorWorkflow", cliente_id,
                           f"mi-dia-run-{cliente_id}", spec_mi_dia(cliente_id), task_queue)


async def asegurar_grafo(client: Client, cliente_id: str, task_queue: str) -> str:
    """`"creado"` | `"ya existía"` | `"spec actualizado"`."""
    return await _asegurar(client, id_grafo(cliente_id), "GrafoSyncWorkflow", cliente_id,
                           f"grafo-sync-run-{cliente_id}", spec_grafo(cliente_id), task_queue)


async def asegurar_tareas(client: Client, cliente_id: str, *, task_queue: str) -> dict[str, str]:
    """Las dos tareas de la cuenta. Si una falla igual se intenta la otra, y el error se propaga."""
    resultados: dict[str, str] = {}
    error: Exception | None = None
    for nombre, asegurar in (("mi_dia", asegurar_mi_dia), ("grafo", asegurar_grafo)):
        try:
            resultados[nombre] = await asegurar(client, cliente_id, task_queue)
        except Exception as exc:
            error = error or exc  # no se traga: se intenta la otra tarea y se relanza abajo
    if error is not None:
        raise error
    return resultados
