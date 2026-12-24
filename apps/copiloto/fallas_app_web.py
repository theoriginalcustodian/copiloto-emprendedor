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

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute
from pydantic import BaseModel, Field
from starlette.exceptions import HTTPException as StarletteHTTPException

from deposito_traumas import depositar, fabrica_desde
from fingerprint import fingerprint_de_error
from log_estructurado import log_error
from trauma_store import TABLA

COSTURA_APP_MOVIL = "app_movil"
TOPE_FALLAS_POR_DIA = 50
MAX_LINEAS_DE_PILA = 5
MAX_LARGO_DE_LINEA = 200

# Sin caracteres de control: Postgres rechaza `\u0000` en jsonb, así que la app recibiría 503 y
# reenviaría la misma falla siempre. Los sustitutos sueltos ya los rechaza la validación del cuerpo.
_CARACTER = r"[^\x00-\x1f]"
_LINEA_DE_PILA = re.compile(rf"\s*at {_CARACTER}{{1,150}}:\d+:\d+\)?", re.ASCII)


class _FallaBody(BaseModel):
    plataforma: Literal["android", "ios"]
    version: str = Field(pattern=r"^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$")
    ruta: str = Field(pattern=r"^/[a-z0-9-]{0,60}$")
    tipo: str = Field(pattern=r"^[A-Za-z_$][A-Za-z0-9_$]{0,59}$")
    origen: Literal["render", "global"]
    pila: list[Annotated[str, Field(max_length=MAX_LARGO_DE_LINEA)]] = Field(
        max_length=MAX_LINEAS_DE_PILA)


class _RutaSinEco(APIRoute):
    """Todo cuerpo que no se puede leer o validar da 422 sin copiar lo recibido.

    El 422 de FastAPI devuelve una copia de la entrada: con un sustituto suelto o un `NaN` no la puede
    codificar y sale 500, y lo que no puede ni parsear sale 400. Con cualquiera de los dos la app
    conserva la falla y frena las que vienen atrás. Es una clase de ruta porque `include_router` la
    conserva; un `exception_handler` de esta app no llegaría al front-door.
    """

    def get_route_handler(self) -> Callable:
        atender = super().get_route_handler()

        async def sin_eco(request: Request):
            try:
                return await atender(request)
            except RequestValidationError:
                raise _forma_invalida() from None
            except StarletteHTTPException as exc:  # la que lanza el lector del cuerpo
                if exc.status_code != 400:  # el 400 de FastAPI: no pudo parsear
                    raise
                raise _forma_invalida() from None

        return sin_eco


def _forma_invalida() -> HTTPException:
    return HTTPException(status_code=422, detail="forma inválida")


def _no_registrada() -> HTTPException:
    """Una nueva por pedido: relanzar la misma acumula el rastro de cada 503 y no lo suelta."""
    return HTTPException(status_code=503, detail="no se pudo registrar")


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
    app.router.route_class = _RutaSinEco
    fabrica = fabrica_desde(conn_factory)

    @app.post("/app/fallas", status_code=202)
    def recibir(body: _FallaBody, cliente_id: str = Depends(require_tenant)) -> dict:
        try:
            informadas = _fallas_del_ultimo_dia(conn_factory, cliente_id)
        except Exception as exc:
            log_error(exc, workflow="POST /app/fallas", cliente_id=cliente_id)
            raise _no_registrada() from exc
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
            raise _no_registrada()
        return {"recibida": True}

    return app
