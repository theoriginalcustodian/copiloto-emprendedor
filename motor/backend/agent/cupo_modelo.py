"""Cupo de las llamadas al modelo (capa PLANTILLA): hilos propios, con un tope total y uno por cuenta.

Una respuesta lenta del modelo ocupa un hilo hasta que termina. En los hilos comunes del proceso, unas pocas
respuestas lentas dejaban en cola todo lo demás (guardar un gasto incluido). Acá las llamadas al modelo
tienen sus propios hilos, y una sola cuenta no puede ocuparlos todos.

REQUIRES: `total` y `por_cuenta` >= 1; `correr` se llama desde un event loop.
ENSURES: a la vez no corren más de `total` llamadas, ni más de `por_cuenta` de una misma cuenta; `fn` ve el
contexto (contextvars) del llamador; el lugar se libera cuando `fn` TERMINA (cancelar la espera no frena el
hilo); el resultado o la excepción de `fn` llegan tal cual; no queda nada guardado de cuentas sin llamadas.

Límites:
- El tope es POR PROCESO: con dos copias del worker es el doble.
- La espera de turno cuenta dentro del tiempo máximo de la activity (120 segundos).
- El resumen que llama al modelo adentro de una herramienta (`activity_summary.py`) no pasa por acá: sigue en
  los hilos comunes.
- El audio y las fotos corren en el proceso web y tampoco pasan por acá.
- Los valores por defecto son un punto de partida; se ajustan con una medición de carga.
"""
from __future__ import annotations

import asyncio
import contextvars
import functools
import weakref
from concurrent.futures import Future, ThreadPoolExecutor
from typing import Any, Callable

TOTAL_DEFAULT = 40
POR_CUENTA_DEFAULT = 3


class CupoDelModelo:
    def __init__(self, total: int, por_cuenta: int) -> None:
        if total < 1 or por_cuenta < 1:
            raise ValueError(f"el cupo del modelo necesita valores >= 1: total={total}, por_cuenta={por_cuenta}")
        self._hilos = ThreadPoolExecutor(max_workers=total, thread_name_prefix="modelo")
        self._por_cuenta = por_cuenta
        # Débil: el lugar de una cuenta vive mientras alguien lo espera o lo ocupa, y después se va solo.
        self._lugares: weakref.WeakValueDictionary[str, asyncio.Semaphore] = weakref.WeakValueDictionary()

    async def correr(self, cuenta: str | None, fn: Callable[..., Any], /, *args: Any, **kwargs: Any) -> Any:
        """Corre `fn(*args, **kwargs)` en un hilo del modelo. Sin `cuenta` sólo vale el tope total."""
        loop = asyncio.get_running_loop()
        # Primero el lugar de la cuenta, después el hilo: la que ya está en su tope espera sin ocupar hilo.
        lugar = None
        if cuenta:
            lugar = self._lugares.get(cuenta)
            if lugar is None:
                lugar = self._lugares[cuenta] = asyncio.Semaphore(self._por_cuenta)
            await lugar.acquire()
        try:
            en_hilo = self._hilos.submit(
                contextvars.copy_context().run, functools.partial(fn, *args, **kwargs))
        except BaseException:
            if lugar is not None:
                lugar.release()
            raise
        if lugar is not None:
            def liberar(_: Future) -> None:     # corre en el hilo que terminó
                try:
                    loop.call_soon_threadsafe(lugar.release)
                except RuntimeError:    # el loop ya se cerró: no queda nadie esperando
                    pass

            en_hilo.add_done_callback(liberar)
        return await asyncio.wrap_future(en_hilo)


_cupo = CupoDelModelo(TOTAL_DEFAULT, POR_CUENTA_DEFAULT)


def configurar_cupo(total: int, por_cuenta: int) -> None:
    """Reemplaza el cupo del proceso. Se llama al arrancar, antes de atender llamadas."""
    global _cupo
    _cupo = CupoDelModelo(total, por_cuenta)


async def con_cupo_del_modelo(cuenta: str | None, fn: Callable[..., Any], /, *args: Any, **kwargs: Any) -> Any:
    return await _cupo.correr(cuenta, fn, *args, **kwargs)
