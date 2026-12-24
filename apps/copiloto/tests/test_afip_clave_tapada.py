"""El mensaje de un error del proveedor no trae la clave, venga en la forma que venga."""
from __future__ import annotations

import json
import random
from urllib.parse import quote, quote_plus

import pytest

from afip_gateway import _sin_clave

CLAVE = 'Zq9/c"d ñ&1'


def _json(texto: str) -> str:
    return json.dumps(texto)[1:-1]


CODIFICACIONES = (
    _json,
    lambda s: json.dumps(s, ensure_ascii=False)[1:-1],
    lambda s: _json(s).replace("/", "\\/"),
    quote_plus,
    quote,
)


@pytest.mark.parametrize("cuerpo", [
    json.dumps({"password": CLAVE}).replace("/", "\\/"),
    json.dumps({"body": json.dumps({"password": CLAVE})}),
    "password=" + quote_plus(CLAVE),
], ids=["barra-escapada", "json-dentro-de-json", "direccion-web"])
def test_la_clave_no_aparece_y_el_motivo_se_sigue_leyendo(cuerpo):
    salida = _sin_clave(Exception(f"clave incorrecta {cuerpo}"), CLAVE)
    assert "Zq9" not in salida
    assert "clave incorrecta" in salida


def test_claves_al_azar_con_hasta_tres_codificaciones_encadenadas():
    azar = random.Random(7)
    alfabeto = 'aB3/\\"\'%+& ñ€😀#=\n'
    malas = []
    for _ in range(3000):
        clave = "Zq9" + "".join(azar.choice(alfabeto) for _ in range(6))
        texto = clave
        cadena = [azar.randrange(len(CODIFICACIONES)) for _ in range(azar.randint(0, 3))]
        for i in cadena:
            texto = CODIFICACIONES[i](texto)
        salida = _sin_clave(Exception(f"clave incorrecta: password={texto} fin {texto}"), clave)
        # Toda clave empieza con letras que ninguna codificación cambia: si quedó algo, aparecen.
        if "Zq9" in salida or "clave incorrecta" not in salida:
            malas.append((clave, cadena))
    assert not malas, f"{len(malas)} casos, por ejemplo {malas[:3]}"


@pytest.mark.parametrize("clave", ["*", "**", "***"])
def test_una_clave_hecha_de_asteriscos_termina(clave):
    assert _sin_clave(Exception(f"password={clave}"), clave) == "***"
