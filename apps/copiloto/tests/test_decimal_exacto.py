"""E1.109: la cantidad y el precio de un presupuesto salen con todos sus decimales."""
from __future__ import annotations

from decimal import Decimal

import pytest

from importes import decimal_exacto


@pytest.mark.parametrize("valor, esperado", [
    ("2", "2.00"), ("1.5", "1.50"), ("100", "100.00"), ("0", "0.00"),
    ("0.125", "0.125"), ("15.3333", "15.3333"), ("0.1250", "0.125"), ("1.500", "1.50"),
    (Decimal("1E+3"), "1000.00"), (Decimal("1E-7"), "0.0000001"),
    # 42 cifras: `normalize` y `quantize` cortarían a las 28 del contexto.
    ("123456789012.123456789012345678901234567891", "123456789012.123456789012345678901234567891"),
])
def test_E1109_decimal_exacto_no_pierde_cifras(valor, esperado):
    assert decimal_exacto(valor) == esperado
    assert decimal_exacto(Decimal(valor)) == esperado
