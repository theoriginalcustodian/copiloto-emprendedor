"""Cuánto trabajo atiende a la vez un worker, leído del entorno (lo usan `worker_b` y `worker_soporte`)."""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from typing import Mapping

from backend.agent.cupo_modelo import POR_CUENTA_DEFAULT, TOTAL_DEFAULT, configurar_cupo

# Menos que `COPILOTO_DB_POOL_MAX` (10): algunas operaciones de los stores retienen una conexión mientras piden
# otra, y con tantos hilos como conexiones ninguno consigue la segunda (bloqueo mutuo, `TimeoutError`).
HILOS_TRABAJO_DEFAULT = 8
# Más que las llamadas al modelo en curso: las que esperan turno también ocupan cupo de Temporal.
ACTIVIDADES_MAX_DEFAULT = 200

_VARIABLES = {
    "COPILOTO_LLM_A_LA_VEZ": TOTAL_DEFAULT,
    "COPILOTO_LLM_POR_CUENTA": POR_CUENTA_DEFAULT,
    "COPILOTO_HILOS_TRABAJO": HILOS_TRABAJO_DEFAULT,
    "COPILOTO_ACTIVIDADES_MAX": ACTIVIDADES_MAX_DEFAULT,
}


def _entero(env: Mapping[str, str], nombre: str, default: int) -> int:
    crudo = env.get(nombre)
    if crudo is None:
        return default
    try:
        valor = int(crudo)
    except ValueError:
        valor = 0   # no es un entero: cae en el ValueError de abajo, que nombra la variable
    if valor < 1:
        raise ValueError(f"{nombre} tiene que ser un entero mayor que 0 (vino {crudo!r})")
    return valor


def aplicar_capacidad(env: Mapping[str, str]) -> dict[str, int]:
    """Configura el cupo del modelo y los hilos comunes del loop en curso, y devuelve los argumentos de
    capacidad para `Worker(...)`. Valida las cuatro variables antes de configurar nada."""
    valores = {nombre: _entero(env, nombre, default) for nombre, default in _VARIABLES.items()}
    configurar_cupo(valores["COPILOTO_LLM_A_LA_VEZ"], valores["COPILOTO_LLM_POR_CUENTA"])
    asyncio.get_running_loop().set_default_executor(
        ThreadPoolExecutor(max_workers=valores["COPILOTO_HILOS_TRABAJO"], thread_name_prefix="trabajo"))
    print("CAPACIDAD " + " ".join(f"{nombre}={valor}" for nombre, valor in valores.items()), flush=True)
    return {"max_concurrent_activities": valores["COPILOTO_ACTIVIDADES_MAX"]}
