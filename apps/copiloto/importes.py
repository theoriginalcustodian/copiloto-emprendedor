"""Qué número se acepta como importe o cantidad (E1.42). Regla pura: la usan las rutas y el workflow."""
from __future__ import annotations

from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

# ARCA admite 13 enteros y 2 decimales en el total. Con estos topes, cantidad por precio entra en los
# 28 dígitos con que calcula `Decimal`, y redondear a centavos no falla.
MONTO_MAXIMO = Decimal("999999999999.99")
CANTIDAD_MAXIMA = Decimal("1000000")
CENTAVO = Decimal("0.01")
DECIMALES_MAXIMOS = 30


class ImporteInvalido(ValueError):
    """No es un número, no es finito, o pasa el máximo. El texto se le puede mostrar a la persona."""


def leer_decimal(valor: object, campo: str, *, maximo: Decimal = MONTO_MAXIMO) -> Decimal:
    """`valor` como `Decimal` finito y de tamaño razonable. No redondea ni mira el signo."""
    ilegible = f"{campo} no es un número: {str(valor)[:40]!r}"
    try:
        d = Decimal(str(valor))
    except (InvalidOperation, ValueError, TypeError):
        raise ImporteInvalido(ilegible) from None
    if not d.is_finite() or -d.as_tuple().exponent > DECIMALES_MAXIMOS:
        raise ImporteInvalido(ilegible)
    # `copy_abs` y no `abs`: `abs` aplica el contexto y con `1e999999999` levanta `decimal.Overflow`.
    if d.copy_abs() > maximo:
        raise ImporteInvalido(f"{campo} no puede superar {maximo}")
    return d


def leer_monto(valor: object, campo: str) -> Decimal:
    """Un importe tal como se guarda y se muestra: a centavos. El signo lo mira quien llama."""
    return leer_decimal(valor, campo).quantize(CENTAVO, rounding=ROUND_HALF_UP)
