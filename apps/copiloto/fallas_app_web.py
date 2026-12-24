"""`POST /app/fallas` (E1.13b): las fallas de la app móvil entran en la misma DLQ que lee la consola.

No hay tabla ni consola nuevas: `deposito_traumas.depositar` junta las repetidas y
`admin_errores.resumen_errores` ya las muestra. Van **sin** `categoria`, así la autorreparación no
intenta arreglarlas sola.

**El mensaje del error no entra nunca** (puede traer nombres, montos o CUIT): el cuerpo no tiene
campo para él, los campos de más se ignoran y de la pila sólo sobreviven las líneas `at archivo:N:N`.
"""
from __future__ import annotations

import re
from typing import Annotated, Callable, Literal

from fastapi import Depends, FastAPI, HTTPException
from pydantic import BaseModel, Field

from deposito_traumas import depositar, fabrica_desde
from fingerprint import fingerprint_de_error
from log_estructurado import log_error
from trauma_store import TABLA

COSTURA_APP_MOVIL = "app_movil"
TOPE_FALLAS_POR_DIA = 50
MAX_LINEAS_DE_PILA = 5
MAX_LARGO_DE_LINEA = 200

# Sin caracteres de control ni sustitutos sueltos: Postgres rechaza `\u0000` en jsonb y un sustituto
# no se puede codificar; en los dos casos la app recibiría 503 y reenviaría la misma falla siempre.
_CARACTER = r"[^\x00-\x1f\ud800-\udfff]"
_LINEA_DE_PILA = re.compile(rf"\s*at {_CARACTER}{{1,150}}:\d+:\d+\)?", re.ASCII)


class _FallaBody(BaseModel):
    plataforma: Literal["android", "ios"]
    version: str = Field(pattern=r"^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$")
    ruta: str = Field(pattern=r"^/[a-z0-9-]{0,60}$")
    tipo: str = Field(pattern=r"^[A-Za-z_$][A-Za-z0-9_$]{0,59}$")
    origen: Literal["render", "global"]
    pila: list[Annotated[str, Field(max_length=MAX_LARGO_DE_LINEA)]] = Field(
        max_length=MAX_LINEAS_DE_PILA)


def _fallas_del_ultimo_dia(conn_factory: Callable, cliente_id: str) -> int:
    conn = conn_factory()
    try:
        with conn.cursor() as cur:
            cur.execute(
                f"""SELECT count(*) FROM {TABLA}
                     WHERE cliente_id = %s AND costura = %s
                       AND created_at > now() - interval '24 hours'""",
                (cliente_id, COSTURA_APP_MOVIL))
            return cur.fetchone()[0]
    finally:
        conn.close()


def create_fallas_app(*, require_tenant: Callable, conn_factory: Callable) -> FastAPI:
    app = FastAPI()
    fabrica = fabrica_desde(conn_factory)
    no_registrada = HTTPException(status_code=503, detail="no se pudo registrar")

    @app.post("/app/fallas", status_code=202)
    def recibir(body: _FallaBody, cliente_id: str = Depends(require_tenant)) -> dict:
        try:
            informadas = _fallas_del_ultimo_dia(conn_factory, cliente_id)
        except Exception as exc:
            log_error(exc, workflow="POST /app/fallas", cliente_id=cliente_id)
            raise no_registrada from exc
        if informadas >= TOPE_FALLAS_POR_DIA:
            raise HTTPException(status_code=429, detail="demasiadas fallas informadas hoy")

        pila = [linea for linea in body.pila if _LINEA_DE_PILA.fullmatch(linea)]
        workflow = f"app {body.plataforma} {body.version} {body.ruta}"
        guardada = depositar(
            fabrica,
            fingerprint=fingerprint_de_error(workflow=workflow, error_type=body.tipo,
                                             error_message=pila[0] if pila else ""),
            workflow=workflow, error_type=body.tipo, cliente_id=cliente_id,
            costura=COSTURA_APP_MOVIL, contexto={"origen_app": body.origen, "pila": pila})
        if not guardada:
            raise no_registrada
        return {"recibida": True}

    return app
