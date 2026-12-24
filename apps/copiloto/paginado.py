"""Paginado por cursor (keyset) de las listas de la app: `"<valor>|<id>"`.

El cursor es opaco para el cliente y lleva la clave de orden de la última fila de la página. Es
keyset y no `offset`: con `offset`, un alta mientras la persona baja repite o saltea filas. No se
busca la fila del cursor, así que sigue andando aunque se haya borrado.
"""
from __future__ import annotations

import datetime
import re

from fastapi import HTTPException

_ID = re.compile(r"[0-9]{1,18}")
_ROTO = "cursor inválido: pedí la lista de nuevo desde el principio"


def formatear_cursor(valor: datetime.datetime | datetime.date | str, id_: int) -> str:
    """Un `datetime` sale en UTC, con microsegundos y `Z`: sin `+`, que en una query string es un
    espacio, y sin perder precisión, que la base guarda entera."""
    if isinstance(valor, datetime.datetime):
        utc = valor.astimezone(datetime.timezone.utc).replace(tzinfo=None)
        texto = f"{utc.isoformat(timespec='microseconds')}Z"
    elif isinstance(valor, datetime.date):
        texto = valor.isoformat()
    else:
        texto = valor
    return f"{texto}|{id_}"


def cursor_siguiente(claves: list[tuple], limit: int) -> str | None:
    """El cursor de la última `(valor, id)` si la página vino llena; si no, `None`."""
    if not claves or len(claves) != limit:
        return None
    return formatear_cursor(*claves[-1])


def leer_cursor(crudo: str | None, tipo: type) -> tuple | None:
    """`(valor, id)`, o `None` si no vino. `tipo`: `datetime.date`, `datetime.datetime` o `str`.

    Un cursor roto es 400 y no «empezar de nuevo»: la lista se reiniciaría sola y se verían filas
    repetidas sin ningún error.
    """
    if not crudo:
        return None
    texto, separador, id_txt = crudo.rpartition("|")
    if not separador or "\x00" in crudo or not _ID.fullmatch(id_txt):
        raise HTTPException(status_code=400, detail=_ROTO)
    if tipo is str:
        return texto, int(id_txt)
    try:
        valor = tipo.fromisoformat(texto)
    except ValueError:
        raise HTTPException(status_code=400, detail=_ROTO) from None
    if tipo is datetime.datetime and valor.utcoffset() != datetime.timedelta(0):
        raise HTTPException(status_code=400, detail=_ROTO)     # sin zona, o con desfase
    return valor, int(id_txt)
