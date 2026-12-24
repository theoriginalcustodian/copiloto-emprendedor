"""Freno de la prueba de carga (E1.23): sólo corre contra servicios de esta máquina.

Puro a propósito: no abre conexiones ni lee el entorno salvo `PATH` y `HOME`. Los errores nombran la variable y
nunca su valor (puede llevar una clave).
"""
from __future__ import annotations

import os
import re
from pathlib import Path

from cryptography.fernet import Fernet

# Misma forma que `RX_LOCAL` de `scripts/ci/backend-preparar-base.sh`: sin query (`?host=` redirige la conexión).
RX_BASE_LOCAL = re.compile(r"postgres(ql)?://[^/@?#,]+@(localhost|127\.0\.0\.1)(:[0-9]+)?/(?P<base>[A-Za-z0-9_]+)")
_RX_DIRECCION_LOCAL = re.compile(r"(localhost|127\.0\.0\.1)(:[0-9]+)?")
_BASE_DE_PRUEBA = "copiloto_test"
_PUERTO_CERRADO = "http://127.0.0.1:9"      # nadie escucha: lo que quiera salir falla


class NoEsLocal(RuntimeError):
    pass


def exigir_base_local(url: str | None) -> str:
    hallado = RX_BASE_LOCAL.fullmatch(url or "")
    if hallado is None or hallado["base"] != _BASE_DE_PRUEBA:
        raise NoEsLocal(f"DATABASE_URL no es la base {_BASE_DE_PRUEBA} de localhost/127.0.0.1: no corro la carga")
    return url


def exigir_local(nombre: str, direccion: str) -> str:
    if _RX_DIRECCION_LOCAL.fullmatch(direccion or "") is None:
        raise NoEsLocal(f"{nombre} no apunta a localhost/127.0.0.1: no corro la carga")
    return direccion


def entorno_minimo(*, base: str, temporal: str, puerto_web: int, ajustes: dict[str, str]) -> dict[str, str]:
    """El entorno completo de la web y del worker: nada más se hereda, y lo que pide una clave recibe `x`."""
    exigir_base_local(base)
    exigir_local("TEMPORAL_TARGET", temporal)
    app = Path(__file__).resolve().parents[2]
    raiz = app.parents[1]
    entorno = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": os.environ.get("HOME", ""),
        "PYTHONPATH": os.pathsep.join(str(p) for p in (app, raiz / "motor", raiz / "deploy" / "worker")),
        "DATABASE_URL": base,
        "TEMPORAL_TARGET": temporal,
        "COPILOTO_WEB_PORT": str(puerto_web),
        "COPILOTO_ENGINE_MODE": "react",
        "COPILOTO_RATE_LIMIT_MAX_REQUESTS": "1000000",
        "COPILOTO_FERNET_KEY": Fernet.generate_key().decode(),
        "SUPABASE_JWT_SECRET": "secreto-inventado-para-la-prueba-de-carga",
        "SUPABASE_URL": _PUERTO_CERRADO,
        "SERVICE_ROLE_KEY": "x",
        "MP_CLIENT_ID": "x",
        "MP_CLIENT_SECRET": "x",
        "MP_WEBHOOK_SECRET": "x",
        "MP_REDIRECT_URI": f"{_PUERTO_CERRADO}/x",
        "COMPOSIO_API_KEY": "x",
        "OPENAI_API_KEY": "x",
        "HTTP_PROXY": _PUERTO_CERRADO,
        "HTTPS_PROXY": _PUERTO_CERRADO,
        "NO_PROXY": "127.0.0.1,localhost",
    }
    pisadas = sorted(set(entorno) & set(ajustes))
    if pisadas:
        raise NoEsLocal(f"los ajustes no pueden cambiar {', '.join(pisadas)}")
    return {**entorno, **ajustes}
