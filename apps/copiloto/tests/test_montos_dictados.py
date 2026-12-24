"""E1.53: un monto dictado se lee como se dijo, y si no está claro se vuelve a preguntar."""
from decimal import Decimal

import pytest

from test_plata_por_voz import _correr
from tool_catalog import _borrador_desde_dictado, _cantidad_dictada, _monto_dictado, _run_registrar_presupuesto

LEIDOS = [
    ("70 mil", "70000"), ("70mil", "70000"), ("$70 mil pesos", "70000"), ("15,5 mil", "15500"),
    ("1,5 millones", "1500000"), ("1.5 millones", "1500000"), ("1 millón", "1000000"), ("1 millon", "1000000"),
    ("2 MILLONES de pesos", "2000000"), ("1.500 millones", "1500000000"),
    ("5000.0", "5000"), (5000.0, "5000"), (1500.5, "1500.50"), ("1500.50", "1500.50"), ("1500,5", "1500.50"),
    ("15.000", "15000"), ("1.234.567,89", "1234567.89"), ("$ 15000", "15000"), ("15000 pesos", "15000"),
    (15000, "15000"), ("15000.", "15000"), ("15000 pesos.", "15000"), ("15000 ARS", "15000"),
]
DUDOSOS = ["1,500", "1234.567", "0.125", "1,500.50", "12.34.5", "1500,", ",5", "15.00.000", "1.500.5",
           "15 000", "70.000 mil", "1.500 mil", "x 500 y 3",
           "70 mil quinientos", "70 mil 500", "1 millón y medio", "70 lucas", "70k", "70 milanesas", "mil",
           "dos mil", "US$ 100", "100 dólares", "5-10", "entre 5 y 10", "-5", "- 70 mil", "0", "1e5",
           "NaN", True, "", None]


class _Cobros:
    def __init__(self):
        self.montos = []

    def impagos(self):
        return {"comprobantes": [{"id": 1, "nro": "0001-00000011", "saldo": "90000.00", "receptor_nombre": "Ana"}]}

    def registrar(self, *_, monto, **__):
        self.montos.append(monto)
        return {"monto": str(monto)}, {"estado_cobro": "parcial", "saldo": "1.00"}

    def posible_duplicado(self, **_):
        return None


@pytest.mark.parametrize("dicho, esperado", LEIDOS)
def test_un_monto_claro_se_lee_como_se_dijo(dicho, esperado):
    assert _monto_dictado(dicho) == Decimal(esperado)


@pytest.mark.parametrize("dicho", DUDOSOS)
def test_un_monto_dudoso_no_se_adivina(dicho):
    assert _monto_dictado(dicho) is None


def test_un_monto_con_palabras_tambien_tiene_maximo():
    assert _monto_dictado("999.999 millones") == 999_999_000_000
    assert _monto_dictado("1.000.000 millones") is None


def test_al_marcar_una_factura_cobrada_se_guarda_lo_que_se_dijo_o_no_se_guarda_nada():
    cobros = _Cobros()
    _correr("marcar_factura_cobrada", {"factura": "11", "monto": "70 mil"}, cobro=cobros)
    assert cobros.montos == [70000]

    for dudoso in ("70 mil quinientos", "1,500", "70 lucas"):
        r = _correr("marcar_factura_cobrada", {"factura": "11", "monto": dudoso}, cobro=cobros)
        assert not r.is_write and "No registré nada" in r.observation["result"]
    assert cobros.montos == [70000]


@pytest.mark.parametrize("tool", ["registrar_gasto", "registrar_ingreso"])
def test_un_gasto_y_un_ingreso_dudosos_se_repreguntan_sin_tarjeta(tool):
    clara = _correr(tool, {"monto": "1,5 millones"}, cobro=_Cobros())
    assert clara.artifact.data["monto"] == "1500000.00"

    dudosa = _correr(tool, {"monto": "1 millón y medio"}, cobro=_Cobros())
    assert dudosa.artifact is None and "Preguntale" in dudosa.observation["result"]


def test_el_precio_dudoso_de_un_item_queda_vacio_y_no_en_otro_numero():
    items = [{"descripcion": "a", "precio_unitario": "70 mil"}, {"descripcion": "b", "precio_unitario": "70 lucas"}]
    pedido = {"concepto": "obra", "cliente_nombre": "Ana", "items": items}

    presupuesto = _run_registrar_presupuesto(pedido, None, "k").artifact.data["items"]
    factura = _borrador_desde_dictado(pedido, lambda: "2026-12-24T12:00:00-03:00").items

    assert [i["precio_unitario"] for i in presupuesto] == ["70000.00", ""]
    assert [i.precio_unitario for i in factura] == [70000, 0]


@pytest.mark.parametrize("dicha, queda", [
    ("2 horas", "2"), ("2kg", "2"), ("x2", "2"), ("x 3", "3"), ("10 m2", "10"), ("3 m 20", "1"), ("0", "1"),
    ("2,5 kilos", "2.5"), ("0.125", "0.125"), ("15.3333", "15.3333"),
    ("2 mil bolsas", "2000"), ("5 milanesas", "5"), ("1.500", "1500"), ("5.0", "5"), ("3 x 2", "1"), ("-3", "1"),
    (None, "1")])
def test_la_cantidad_se_lee_con_su_unidad(dicha, queda):
    assert _cantidad_dictada(dicha) == Decimal(queda)
