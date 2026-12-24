"""Las tareas programadas: "Mi día" (una por cuenta) y la memoria del negocio (una sola para todas).

Fuente ÚNICA de ids, horarios y creación. La usan el alta (`web.py`, sólo "Mi día") y los scripts de
publicación (`deploy/worker/ensure_mi_dia_schedules.py` y `ensure_grafo_sync_schedules.py`), que son la
red que repara lo que falte.

Las tareas viven en Temporal. El minuto de cada cuenta sale de un sha256 de su `cliente_id` (no de
`hash()`, que cambia en cada proceso), así que no hay estado que guardar: dos procesos calculan lo mismo.

Al reparar una tarea existente sólo se toca el `spec`: la pausa hecha a mano sobrevive.
"""
from __future__ import annotations

import hashlib
import os
import re
from datetime import timedelta

from temporalio.client import (Client, Schedule, ScheduleActionStartWorkflow,
                               ScheduleAlreadyRunningError, ScheduleCalendarSpec,
                               ScheduleIntervalSpec, ScheduleRange, ScheduleSpec, ScheduleUpdate)
from temporalio.service import RPCError, RPCStatusCode

#: Hora de "Mi día". Temporal la lee en UTC: el default 9 son las 6 de la mañana en Argentina.
HORA_MI_DIA = int(os.environ.get("COPILOTO_MI_DIA_HORA", "9"))
INTERVALO_GRAFO_MINUTOS = int(os.environ.get("COPILOTO_GRAFO_SYNC_MINUTOS", "15"))

CREADO = "creado"
YA_EXISTIA = "ya existía"
ACTUALIZADO = "spec actualizado"

ID_GRAFO_BARRIDO = "grafo-barrido"
#: Tope de un barrido entero. Sin él, uno trabado dejaría sin memoria a todas las cuentas.
MAX_BARRIDO = timedelta(hours=6)
#: Las tareas por cuenta de antes de E1.24b: el prefijo y un identificador de cuenta, nada más.
_TAREA_VIEJA_DEL_GRAFO = re.compile(r"grafo-sync-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")


def id_mi_dia(cliente_id: str) -> str:
    return f"mi-dia-{cliente_id}"


def _reparto(cliente_id: str) -> int:
    return int(hashlib.sha256(cliente_id.encode("utf-8")).hexdigest(), 16)


def spec_mi_dia(cliente_id: str) -> ScheduleSpec:
    return ScheduleSpec(calendars=[ScheduleCalendarSpec(
        hour=[ScheduleRange(HORA_MI_DIA)], minute=[ScheduleRange(_reparto(cliente_id) % 60)])])


def spec_grafo_barrido() -> ScheduleSpec:
    return ScheduleSpec(intervals=[ScheduleIntervalSpec(
        every=timedelta(minutes=INTERVALO_GRAFO_MINUTOS))])


def _expandir(rangos) -> set[int]:
    return {n for r in rangos for n in range(r.start, max(r.start, r.end) + 1, r.step or 1)}


def _efecto(spec: ScheduleSpec) -> tuple:
    """Cuándo dispara un spec. Se compara esto y no los objetos: el server los devuelve normalizados."""
    horarios = {(h, m) for cal in spec.calendars or []
                for h in _expandir(cal.hour) for m in _expandir(cal.minute)}
    intervalos = {(i.every, i.offset or timedelta(0)) for i in spec.intervals or []}
    return frozenset(horarios), frozenset(intervalos)


async def _asegurar(client: Client, schedule_id: str, workflow: str, arg: str | None,
                    run_id: str, spec: ScheduleSpec, task_queue: str,
                    execution_timeout: timedelta | None = None) -> str:
    try:
        await client.create_schedule(schedule_id, Schedule(
            action=ScheduleActionStartWorkflow(
                workflow, args=[] if arg is None else [arg], id=run_id, task_queue=task_queue,
                execution_timeout=execution_timeout),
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


async def asegurar_grafo_barrido(client: Client, task_queue: str) -> str:
    """`"creado"` | `"ya existía"` | `"spec actualizado"`."""
    return await _asegurar(client, ID_GRAFO_BARRIDO, "GrafoBarridoWorkflow", None,
                           f"{ID_GRAFO_BARRIDO}-run", spec_grafo_barrido(), task_queue, MAX_BARRIDO)


async def borrar_tareas_viejas_del_grafo(client: Client) -> int:
    """Borra las tareas por cuenta de la memoria y termina sus corridas abiertas. Devuelve cuántas
    tareas borró; repetirlo da 0.

    Borrar la tarea no frena su corrida, y Temporal le agrega la hora al identificador: no chocaría
    con la del barrido y las dos escribirían a la vez."""
    ids = [s.id async for s in await client.list_schedules()
           if _TAREA_VIEJA_DEL_GRAFO.fullmatch(s.id)]
    borradas = 0
    for schedule_id in ids:
        handle = client.get_schedule_handle(schedule_id)
        try:
            corriendo = (await handle.describe()).info.running_actions
            await handle.delete()
            borradas += 1
        except RPCError as exc:    # la lista se actualiza con demora: puede traer una ya borrada
            if exc.status != RPCStatusCode.NOT_FOUND:
                raise
            continue
        for accion in corriendo:
            try:
                await client.get_workflow_handle(accion.workflow_id).terminate(
                    reason="E1.24b: la memoria pasa a un solo barrido")
            except RPCError as exc:    # ya había terminado
                if exc.status != RPCStatusCode.NOT_FOUND:
                    raise
    return borradas


async def asegurar_tareas(client: Client, cliente_id: str, *, task_queue: str) -> dict[str, str]:
    """La tarea de la cuenta. El error se propaga."""
    return {"mi_dia": await asegurar_mi_dia(client, cliente_id, task_queue)}
