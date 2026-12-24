"""Dos cuentas con la MISMA clave de repetición: cada una recibe lo suyo.

La protección por fila de la base se apaga adentro de una transacción que se revierte: así lo que se prueba
es el filtro por cuenta de cada consulta, que ella taparía."""
from __future__ import annotations

import datetime
import os
import uuid
from decimal import Decimal

import pytest

from afip_comprobante_store import AfipComprobanteStore
from cobro_store import CobroStore
from gasto_store import GastoStore
from mp_dedup_store import MpLinkDedupStore
from presupuesto_store import PresupuestoStore
from reply_store import make_pg_reply_sink, read_replies

pytestmark = pytest.mark.skipif(not os.environ.get("DATABASE_URL"), reason="requiere Postgres (DATABASE_URL)")

TABLAS = ("copiloto_gastos", "copiloto_presupuestos", "copiloto_presupuesto_items", "copiloto_cobros",
          "copiloto_eventos", "afip_comprobantes", "mp_link_dedup", "copiloto_web_replies")
CUIT = "20111111112"


class _SinCerrar:
    """La única conexión de la prueba: nada la cierra ni confirma, para poder revertir todo al final."""

    def __init__(self, conn):
        self._conn = conn
        self.autocommit = False

    def cursor(self, *a, **k):
        return self._conn.cursor(*a, **k)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def close(self):
        pass

    def commit(self):
        pass

    def rollback(self):
        raise AssertionError("ningún camino de estas pruebas tiene que revertir")


@pytest.fixture
def base():
    import psycopg2
    conn = psycopg2.connect(os.environ["DATABASE_URL"])
    try:
        with conn.cursor() as cur:
            for tabla in TABLAS:
                cur.execute(f"ALTER TABLE uc_factory.{tabla} NO FORCE ROW LEVEL SECURITY")
        yield lambda: _SinCerrar(conn), str(uuid.uuid4()), str(uuid.uuid4())
    finally:
        conn.rollback()
        conn.close()


def _cada_una_lo_suyo(a: str, b: str, hacer):
    """`hacer(cuenta)` devuelve lo que identifica el resultado. Se repite en las dos para que, sea cual sea la
    fila que la base devuelva primero, una de las repeticiones la vea."""
    primero_a, primero_b = hacer(a), hacer(b)
    assert primero_a != primero_b
    assert (hacer(b), hacer(a)) == (primero_b, primero_a)


def test_gasto(base):
    cf, a, b = base
    clave = uuid.uuid4().hex
    _cada_una_lo_suyo(a, b, lambda c: GastoStore(cf, c).crear_idem(monto=Decimal("10"), idem_key=clave)[0]["id"])


def test_presupuesto(base):
    cf, a, b = base
    clave = uuid.uuid4().hex
    _cada_una_lo_suyo(a, b, lambda c: PresupuestoStore(cf, c).crear_idem(
        concepto="trabajo", receptor={"nombre": "x"},
        items=[{"descripcion": "x", "cantidad": "1", "precio_unitario": "10"}], idem_key=clave)[0]["id"])


def test_cobro_suelto(base):
    cf, a, b = base
    clave = uuid.uuid4().hex
    _cada_una_lo_suyo(a, b, lambda c: CobroStore(cf, c).registrar_suelto(monto="10", idem_key=clave)["id"])


def _comprobante(cf, cuenta, *, clave=None, cae="1"):
    return AfipComprobanteStore(cf, cuenta).registrar(
        cuit=CUIT, tipo_cbte=11, punto_venta=1, nro=1, cae=cae, cae_vto=None,
        fecha_emision=datetime.date(2026, 1, 15), doc_tipo=99, doc_nro="0", total=Decimal("100"),
        idem_key=clave)


def test_cobro_de_un_comprobante(base):
    cf, a, b = base
    clave = uuid.uuid4().hex
    comprobantes = {c: _comprobante(cf, c) for c in (a, b)}
    _cada_una_lo_suyo(a, b, lambda c: CobroStore(cf, c).registrar(
        comprobantes[c], monto="10", idem_key=clave)[0]["id"])


def test_comprobante(base):
    cf, a, b = base
    clave = uuid.uuid4().hex
    _comprobante(cf, a, clave=clave, cae="111")
    assert AfipComprobanteStore(cf, b).por_idem_key(clave) is None
    _comprobante(cf, b, clave=clave, cae="222")

    assert [AfipComprobanteStore(cf, c).por_idem_key(clave)["cae"] for c in (b, a)] == ["222", "111"]


def test_enlace_de_cobro(base):
    cf, a, b = base
    clave = uuid.uuid4().hex

    def guardar(c, quien):
        MpLinkDedupStore(cf, c).save(clave, preference_id=quien, init_point="u", external_reference="e")

    guardar(a, "A")
    assert MpLinkDedupStore(cf, b).get(clave) is None
    guardar(b, "B")

    assert [MpLinkDedupStore(cf, c).get(clave)["preference_id"] for c in (b, a)] == ["B", "A"]


def test_respuesta_del_chat(base):
    cf, a, b = base
    clave, sesion = uuid.uuid4().hex, uuid.uuid4().hex
    for cuenta, texto in ((a, "de A"), (b, "de B"), (b, "de B otra vez")):
        make_pg_reply_sink(cf)(cuenta, sesion, texto, None, idem_key=clave)

    assert [[r["reply_text"] for r in read_replies(cf, c, sesion, 0)] for c in (a, b)] == [["de A"], ["de B"]]
