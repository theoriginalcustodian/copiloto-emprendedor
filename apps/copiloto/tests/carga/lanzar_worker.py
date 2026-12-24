"""El worker de siempre (`worker_b.main`), con el modelo cambiado por uno simulado que tarda y contesta «Listo.»."""
from __future__ import annotations

import asyncio
import os
import time

import worker_b


class ModeloSimulado:
    def __init__(self, latencia_s: float) -> None:
        self._latencia = latencia_s

    def complete(self, system, user, *, history=None, json_mode=True):
        time.sleep(self._latencia)
        return {"raw": "Listo.", "parsed": None, "model": "simulado", "failed_over": False}

    def complete_tools(self, system, messages, tools, *, tool_choice="auto", parallel_tool_calls=False):
        time.sleep(self._latencia)
        return {"tool_calls": [], "content": "Listo.", "finish_reason": "stop", "model": "simulado",
                "failed_over": False, "usage": {}}


if __name__ == "__main__":
    modelo = ModeloSimulado(float(os.environ["UC_CARGA_LATENCIA_S"]))
    worker_b.build_llm = lambda env=None: modelo
    asyncio.run(worker_b.main())
