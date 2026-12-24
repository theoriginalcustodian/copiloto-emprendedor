"""apps/copiloto/app_version_web.py — `GET /app/version`: versión mínima de la app y de dónde bajarla.

Ruta pública (sin sesión): una app tan vieja que no puede entrar es la que más necesita el aviso.
No lee datos de ninguna cuenta ni consulta la base o a terceros.

La configuración sale del entorno y se lee una sola vez, al armar la app. Ante cualquier duda
(falta un valor o no se entiende) responde `{"android": null}`: un error de configuración no puede
dejar a nadie afuera. Nunca devuelve una versión mínima sin un enlace `https` para cumplirla."""
from __future__ import annotations

import json
import logging
import os
import re
from typing import Mapping

from fastapi import FastAPI

_log = logging.getLogger(__name__)

_VERSION = re.compile(r"[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}")
# A propósito sin `urlsplit`: con `https://[` lanza ValueError y el servidor no arrancaría.
_ENLACE = re.compile(r"https://[A-Za-z0-9.-]+(?::[0-9]+)?(?:[/?#]\S*)?")
_ENLACE_MAXIMO = 500


def leer_version_minima(env: Mapping[str, str]) -> dict | None:
    """REQUIRES: nada. ENSURES: `None`, o un dict con versión `N.N.N` y enlace `https` válidos."""
    version = env.get("COPILOTO_APP_VERSION_MINIMA", "").strip()
    enlace = env.get("COPILOTO_APP_ENLACE_DESCARGA", "").strip()
    if not version and not enlace:
        return None
    falla = None
    if not _VERSION.fullmatch(version):
        falla = "version"
    elif len(enlace) > _ENLACE_MAXIMO or not _ENLACE.fullmatch(enlace):
        falla = "enlace"
    if falla:
        # Sin el valor: el log no repite lo que alguien haya pegado en la variable.
        _log.warning(json.dumps({"evento": "app_version_config_invalida", "falla": falla}))
        return None
    obligatoria = env.get("COPILOTO_APP_ACTUALIZACION_OBLIGATORIA", "").strip().lower()
    return {"version_minima": version, "enlace": enlace, "obligatoria": obligatoria in ("1", "true")}


def create_app_version_app(env: Mapping[str, str] | None = None) -> FastAPI:
    android = leer_version_minima(os.environ if env is None else env)
    app = FastAPI()

    @app.get("/app/version")
    def version() -> dict:
        return {"android": android}

    return app
