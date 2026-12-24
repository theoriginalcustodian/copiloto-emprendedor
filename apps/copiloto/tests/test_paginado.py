"""El cursor de las listas (`paginado.py`), sin base."""
from __future__ import annotations

import datetime

import pytest
from fastapi import HTTPException

from paginado import cursor_siguiente, formatear_cursor, leer_cursor

_UTC = datetime.timezone.utc


@pytest.mark.parametrize("valor, tipo", [
    (datetime.date(2026, 1, 31), datetime.date),
    (datetime.datetime(2026, 1, 31, 23, 59, 59, 123456, tzinfo=_UTC), datetime.datetime),
    ("Ñandú | Cía. ó", str),
])
def test_ida_y_vuelta(valor, tipo):
    assert leer_cursor(formatear_cursor(valor, 7), tipo) == (valor, 7)


def test_el_datetime_sale_en_utc_con_microsegundos_y_sin_mas():
    ar = datetime.timezone(datetime.timedelta(hours=-3))
    cursor = formatear_cursor(datetime.datetime(2026, 1, 1, 21, 0, tzinfo=ar), 7)
    assert cursor == "2026-01-02T00:00:00.000000Z|7"


@pytest.mark.parametrize("crudo", [None, ""])
def test_sin_cursor_es_None(crudo):
    assert leer_cursor(crudo, datetime.date) is None


@pytest.mark.parametrize("crudo, tipo", [
    ("basura", datetime.date),
    ("|", datetime.date),
    ("2026-01-01|", datetime.date),
    ("2026-01-01|x", datetime.date),
    ("2026-01-01|-1", datetime.date),
    ("2026-01-01|\u0663", datetime.date),
    ("2026-01-01|" + "1" * 19, datetime.date),
    ("2026-01-01T00:00:00|1", datetime.datetime),
    ("2026-01-01T00:00:00+23:59:59|1", datetime.datetime),
    ("nombre\x00|1", str),
    ("2026-01-01|1", datetime.datetime),       # cursor de la lista de gastos en la de presupuestos
    ("2026-01-01T00:00:00Z|1", datetime.date),  # y al revés
])
def test_un_cursor_roto_es_400(crudo, tipo):
    with pytest.raises(HTTPException) as e:
        leer_cursor(crudo, tipo)
    assert e.value.status_code == 400
    assert e.value.detail == "cursor inválido: pedí la lista de nuevo desde el principio"


def test_hay_cursor_solo_si_la_pagina_vino_llena():
    fecha = datetime.date(2026, 1, 1)
    assert cursor_siguiente([(fecha, 2), (fecha, 1)], 2) == "2026-01-01|1"
    assert cursor_siguiente([(fecha, 1)], 2) is None
    assert cursor_siguiente([], 2) is None
