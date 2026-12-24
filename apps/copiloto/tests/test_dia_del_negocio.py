"""E1.28b (#84) — los días se cuentan con el calendario de Argentina en toda la app.

Tres partes: las cuentas de días y el chat contra Postgres (con «hoy» fijado), el día de un pago de
MercadoPago, y un control que impide volver a calcular «hoy» por fuera de `hoy_del_negocio`.
"""
from __future__ import annotations

import ast
import datetime
import os
import uuid
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

import afip_comprobante_store
import cobro_store
import trabajo_store
from afip_comprobante_store import AfipComprobanteStore
from cliente_store import ClienteStore
from clients.agent.providers.crypto import FernetCrypto
from cobro_store import CobroStore
from gasto_store import GastoStore
from mi_dia_detector import _fecha_iso
from mp_payment_store import MpPaymentStore
from mp_web import create_mp_app
from tool_catalog import _run_consultar_cliente

necesita_pg = pytest.mark.skipif(not os.environ.get("DATABASE_URL"),
                                 reason="requiere Postgres (DATABASE_URL)")

UTC = datetime.timezone.utc
D = datetime.date
HOY = D(2026, 9, 5)


@pytest.fixture
def cuentas(conn_de_tenant):
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    yield a, b
    for cid in (a, b):
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            for tabla in ("copiloto_eventos", "copiloto_cobros", "copiloto_gastos", "mp_payments",
                          "afip_comprobantes", "copiloto_presupuestos", "copiloto_clientes"):
                cur.execute(f"DELETE FROM uc_factory.{tabla} WHERE cliente_id = %s", (cid,))
        conn.close()


@pytest.fixture
def hoy_es(monkeypatch):
    """Fija «hoy» en los módulos que cuentan días; con un instante, sigue convirtiendo de verdad."""
    def fijar(dia):
        for modulo in (cobro_store, afip_comprobante_store, trabajo_store):
            monkeypatch.setattr(modulo, "hoy_del_negocio", lambda ahora=None: dia)
    return fijar


def _comprobante(conn_de_tenant, cid, nro, *, emitida, cae_vto=None):
    AfipComprobanteStore(conn_de_tenant(cid), cid).registrar(
        cuit="30711111111", tipo_cbte=11, punto_venta=1, nro=nro, cae=f"CAE{nro}", cae_vto=cae_vto,
        fecha_emision=emitida, doc_tipo=99, doc_nro="0", total="100.00")


def _impagos(conn_de_tenant, cid):
    return [(c["nro"], c["dias"]) for c in CobroStore(conn_de_tenant(cid), cid).impagos()["comprobantes"]]


def _caes(conn_de_tenant, cid):
    filas = AfipComprobanteStore(conn_de_tenant(cid), cid).con_cae_vigente()
    return sorted((c["nro"], c["dias_para_vencer"]) for c in filas)


def _trabajo(conn_de_tenant, cid, *, cobrado_el, gastado_el=None) -> int:
    """Un cobro suelto (es su propio trabajo) y, si se pide, un gasto imputado a él. Devuelve su id."""
    cobro = CobroStore(conn_de_tenant(cid), cid).registrar_suelto(monto="100", medio="efectivo",
                                                                  fecha=cobrado_el.isoformat())
    if gastado_el is not None:
        gasto = GastoStore(conn_de_tenant(cid), cid).crear(monto=Decimal("10"), categoria="otros",
                                                           fecha=gastado_el)
        assert trabajo_store.TrabajoStore(conn_de_tenant(cid), cid).imputar(gasto["id"], "cobro",
                                                                            cobro["id"])
    return cobro["id"]


def _dias_del_trabajo(conn_de_tenant, cid, cobro_id):
    margen = trabajo_store.TrabajoStore(conn_de_tenant(cid), cid).margen("cobro", cobro_id)
    return margen["dias_desde_ultimo_movimiento"]


@necesita_pg
def test_te_deben_cuenta_hasta_el_dia_de_argentina(conn_de_tenant, cuentas, hoy_es):
    a, _ = cuentas
    _comprobante(conn_de_tenant, a, 1, emitida=D(2026, 8, 31))
    hoy_es(HOY)
    assert _impagos(conn_de_tenant, a) == [(1, 5)]


@necesita_pg
def test_los_cae_cuentan_desde_el_dia_de_argentina(conn_de_tenant, cuentas, hoy_es):
    a, _ = cuentas
    _comprobante(conn_de_tenant, a, 1, emitida=HOY, cae_vto=D(2026, 9, 7))
    _comprobante(conn_de_tenant, a, 2, emitida=HOY, cae_vto=D(2026, 9, 4))
    hoy_es(HOY)
    assert _caes(conn_de_tenant, a) == [(1, 2), (2, -1)]


@necesita_pg
@pytest.mark.parametrize("gastado_el, dias", [(D(2026, 9, 3), 2), (None, 4)])
def test_los_dias_de_un_trabajo_salen_del_dia_de_argentina(conn_de_tenant, cuentas, hoy_es,
                                                           gastado_el, dias):
    a, _ = cuentas
    cobro = _trabajo(conn_de_tenant, a, cobrado_el=D(2026, 9, 1), gastado_el=gastado_el)
    hoy_es(HOY)
    assert _dias_del_trabajo(conn_de_tenant, a, cobro) == dias


@necesita_pg
def test_hostil_lo_de_otra_cuenta_no_cambia_las_cuentas_de_dias(conn_de_tenant, cuentas, hoy_es):
    a, b = cuentas
    _comprobante(conn_de_tenant, a, 1, emitida=D(2026, 8, 31), cae_vto=D(2026, 9, 7))
    cobro = _trabajo(conn_de_tenant, a, cobrado_el=D(2026, 9, 1))
    hoy_es(HOY)

    def lo_de_a():
        return (_impagos(conn_de_tenant, a), _caes(conn_de_tenant, a),
                _dias_del_trabajo(conn_de_tenant, a, cobro))

    antes = lo_de_a()
    _comprobante(conn_de_tenant, b, 2, emitida=D(2026, 1, 1), cae_vto=D(2026, 1, 10))
    _trabajo(conn_de_tenant, b, cobrado_el=D(2026, 1, 1))

    assert antes == ([(1, 5)], [(1, 2)], 4)
    assert lo_de_a() == antes


# --- MercadoPago ------------------------------------------------------------------------------

class _GatewayMp:
    def __init__(self, pago):
        self._pago = pago

    def get_payment(self, access_token, pid):
        return self._pago

    def verify_webhook(self, x_sig, x_rid, data_id):
        return True


class _CredencialesOk:
    def get(self, seller):
        return {"access_token": "AT"}


@necesita_pg
@pytest.mark.parametrize("aprobado, dia", [
    ("2026-10-07T01:00:00Z", "2026-10-06"),
    ("2026-10-06T23:30:00.000-04:00", "2026-10-07"),
    ("2026-10-06T10:00:00.000-03:00", "2026-10-06"),
    (None, "2026-09-05"),
    ("2026-10-06", "2026-10-06"),
])
def test_un_pago_de_mercadopago_queda_en_el_dia_de_argentina(conn_de_tenant, cuentas, hoy_es,
                                                             monkeypatch, aprobado, dia):
    a, _ = cuentas
    hoy_es(HOY)
    monkeypatch.setenv("COPILOTO_FERNET_KEY", FernetCrypto.generate_key())
    pago = {"id": "P1", "status": "approved", "transaction_amount": 150.0, "date_approved": aprobado}
    client = TestClient(create_mp_app(
        gateway=_GatewayMp(pago), crypto=FernetCrypto(), cred_store_factory=lambda c: _CredencialesOk(),
        payment_store_factory=lambda c: MpPaymentStore(conn_de_tenant(c), c),
        cobro_store_factory=lambda c: CobroStore(conn_de_tenant(c), c)))

    r = client.post(f"/mp/webhook?cid={a}&seller=146&data.id=P1&type=payment",
                    headers={"x-signature": "ts=1,v1=abc", "x-request-id": "rid"})
    assert r.status_code == 200

    conn = conn_de_tenant(a)()
    with conn.cursor() as cur:
        cur.execute("SELECT fecha FROM uc_factory.copiloto_cobros WHERE cliente_id = %s", (a,))
        assert cur.fetchall() == [(D.fromisoformat(dia),)]
    conn.close()


# --- el día de un presupuesto, en «Mi día» y en el chat ----------------------------------------

def test_mi_dia_toma_el_dia_de_argentina_de_un_instante_y_no_toca_un_dia():
    assert _fecha_iso(datetime.datetime(2026, 10, 7, 1, 0, tzinfo=UTC)) == "2026-10-06"
    assert _fecha_iso(D(2026, 10, 7)) == "2026-10-07"


@necesita_pg
def test_el_chat_dice_el_dia_de_argentina_de_un_presupuesto(conn_de_tenant, cuentas, monkeypatch):
    a, _ = cuentas
    store = ClienteStore(conn_de_tenant(a), a)
    store.crear(nombre="Panaderia")
    (cliente,), _cursor = store.listar(q="Panaderia")
    conn = conn_de_tenant(a)()
    with conn.cursor() as cur:
        cur.execute("INSERT INTO uc_factory.copiloto_presupuestos (cliente_id, numero, fecha, concepto, "
                    "total, cliente_ref) VALUES (%s, 1, %s, 'Trabajo', 100, %s)",
                    (a, datetime.datetime(2026, 10, 7, 1, 0, tzinfo=UTC), cliente["id"]))
    conn.close()
    CobroStore(conn_de_tenant(a), a).registrar_suelto(monto="50", medio="efectivo", fecha="2026-10-07",
                                                      cliente_ref=cliente["id"])

    operaciones = store.resumen_operaciones(cliente["id"])["operaciones"]
    assert [(o["tipo"], o["fecha"]) for o in operaciones] == [
        ("cobro", "2026-10-07"), ("presupuesto", "2026-10-06")]

    def preguntar():
        return _run_consultar_cliente({"nombre": "Panaderia"}, SimpleNamespace(cliente_id=a), "k",
                                      lambda cid: store).observation

    monkeypatch.delenv("COPILOTO_RESPUESTA_DIRECTA", raising=False)
    texto = preguntar()["result"]
    assert "2026-10-06" in texto and "T01:00" not in texto

    monkeypatch.setenv("COPILOTO_RESPUESTA_DIRECTA", "1")
    assert "6 de octubre" in str(preguntar())


# --- el control -------------------------------------------------------------------------------

#: Usos permitidos, con su motivo. Es un máximo por archivo: sumar uno falla igual.
PERMITIDOS = {
    "autosanacion_activities.py": 1,   # tope interno por día: escribe y lee en UTC
    "afip_factura_workflow.py": 1,     # la rama vieja de `_hoy`, para ejecuciones ya abiertas (E1.28a)
    "mi_dia_presentacion.py": 1,       # hora de Buenos Aires, da el mismo día
    "mi_dia_web.py": 4,                # ídem
}


def _usos_de_hoy(codigo: str) -> list[tuple[int, str]]:
    """Dónde el código calcula «hoy» sin pasar por `hoy_del_negocio`. Comentarios y docstrings no cuentan."""
    arbol = ast.parse(codigo)
    docstrings = {id(n.body[0].value) for n in ast.walk(arbol)
                  if isinstance(n, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef))
                  and n.body and isinstance(n.body[0], ast.Expr)
                  and isinstance(n.body[0].value, ast.Constant)}
    usos = []
    for nodo in ast.walk(arbol):
        if isinstance(nodo, ast.Constant) and isinstance(nodo.value, str) and id(nodo) not in docstrings:
            texto = nodo.value.lower()
            usos += [(nodo.lineno, "el día de la base en un SQL")] * (
                texto.count("current_date") + texto.count("now()::date"))
        elif isinstance(nodo, ast.Call) and isinstance(nodo.func, ast.Attribute):
            if nodo.func.attr == "today":
                usos.append((nodo.lineno, ".today()"))
            elif (nodo.func.attr == "date" and isinstance(nodo.func.value, ast.Call)
                  and isinstance(nodo.func.value.func, ast.Attribute)
                  and nodo.func.value.func.attr in ("now", "utcnow")):
                usos.append((nodo.lineno, f".{nodo.func.value.func.attr}().date()"))
    return sorted(usos)


def test_ningun_modulo_calcula_hoy_por_su_cuenta():
    sobran = []
    for archivo in sorted(Path(__file__).resolve().parents[1].glob("*.py")):
        if archivo.name.startswith("test_") or archivo.name == "conftest.py":
            continue
        usos = _usos_de_hoy(archivo.read_text(encoding="utf-8"))
        if len(usos) > PERMITIDOS.get(archivo.name, 0):
            sobran += [f"{archivo.name}:{linea} usa {que}" for linea, que in usos]
    assert not sobran, ("el día de «hoy» sale de `gasto_store.hoy_del_negocio` (calendario de "
                        "Argentina):\n" + "\n".join(sobran))


@pytest.mark.parametrize("codigo", [
    'SQL = "SELECT CURRENT_DATE - fecha"',
    'SQL = "SELECT now()::date"',
    'def f(tabla):\n    return f"SELECT CURRENT_DATE FROM {tabla}"',
    "x = date.today()",
    "x = datetime.now(tz).date()",
    "x = datetime.utcnow().date()",
])
def test_el_control_ve_cada_forma(codigo):
    assert len(_usos_de_hoy(codigo)) == 1


def test_el_control_no_cuenta_comentarios_ni_docstrings():
    codigo = ('"""CURRENT_DATE y date.today()."""\n'
              "def f():\n"
              '    """now()::date"""\n'
              "    return hoy_del_negocio()  # CURRENT_DATE, date.today()\n")
    assert _usos_de_hoy(codigo) == []
