"""`trabajo_store`: el enlace comprobante ↔ presupuesto usa el nombre `factura-{cuenta}-{factura}` sin FK real.

Si ese nombre se separa del que arma `workflow_id_de_factura`, el cruce deja de encontrar filas y `resolver()` /
`margen()` devuelven un trabajo incompleto sin ningún error. Las dos primeras pruebas lo comprueban contra la base,
en los dos sentidos. La otra ataca `imputar()` desde otra cuenta."""
from __future__ import annotations

import os
import uuid
from decimal import Decimal

import pytest

from gasto_store import GastoStore
from presupuesto_store import PresupuestoStore, workflow_id_de_factura
from trabajo_store import TrabajoStore

necesita_pg = pytest.mark.skipif(not os.environ.get("DATABASE_URL"),
                                 reason="requiere Postgres del VPS (DATABASE_URL)")


@pytest.fixture
def tenants(conn_de_tenant):
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    yield a, b
    for cid in (a, b):
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            for t in ("copiloto_eventos", "copiloto_gastos",
                      "copiloto_presupuesto_items", "copiloto_presupuestos",
                      "afip_comprobantes"):
                cur.execute(f"DELETE FROM uc_factory.{t} WHERE cliente_id = %s", (cid,))
        conn.close()


def _trabajo_de_nombre_viejo(conn_de_tenant, cid):
    """Presupuesto atado a una factura con un nombre que no es `presu-N`: el único enlace es el formato del
    `workflow_id`, así que una divergencia con `workflow_id_de_factura` corta la cadena."""
    p = PresupuestoStore(conn_de_tenant(cid), cid)
    pid = p.crear(concepto="Pintura", receptor={"nombre": "Cliente A"},
                  items=[{"descripcion": "Living", "cantidad": Decimal(1), "precio_unitario": Decimal("50000"),
                          "codigo": ""}])["id"]
    p.marcar_factura(pid, "abc123")
    with conn_de_tenant(cid)() as conn, conn.cursor() as cur:
        cur.execute("INSERT INTO uc_factory.afip_comprobantes (cliente_id, cuit, tipo_cbte, punto_venta, nro, cae, "
                    "total, estado, workflow_id) VALUES (%s,'30712345678',11,1,1,'C-1',100,'emitida',%s) RETURNING id",
                    (cid, workflow_id_de_factura(cid, "abc123")))
        return pid, cur.fetchone()[0]


@necesita_pg
def test_de_comprobante_a_presupuesto_con_el_formato_de_workflow_id_de_factura(conn_de_tenant, tenants):
    a, _ = tenants
    pid, comprobante = _trabajo_de_nombre_viejo(conn_de_tenant, a)
    assert TrabajoStore(conn_de_tenant(a), a).resolver("comprobante", comprobante)["presupuesto"] == pid


@necesita_pg
def test_de_presupuesto_a_comprobante_con_el_formato_de_workflow_id_de_factura(conn_de_tenant, tenants):
    a, _ = tenants
    pid, comprobante = _trabajo_de_nombre_viejo(conn_de_tenant, a)
    assert TrabajoStore(conn_de_tenant(a), a).resolver("presupuesto", pid)["comprobante"] == comprobante


# ═══════════════════ C3 (auditoría, lote C) — adversarial de `imputar()` sobre el GASTO ═══════════════
# `test_imputacion_y_margen.py::test_ADVERSARIAL_A_no_imputa_un_gasto_a_un_trabajo_de_B` ya cubre "el
# gasto de A imputado a una REF de B" (lo frena `resolver()`). Falta el vector complementario, y es
# distinto código: "el gasto_id de B, imputado a una ref VÁLIDA de A" -- ahí `resolver()` no dice nada
# (la ref es de A), y el único guard es el `WHERE cliente_id=%s AND id=%s` del UPDATE final sobre el
# gasto (`trabajo_store.py:207-209`), que en vez de lanzar devuelve `None` -- la web lo traduce a 404
# en `PUT /gastos/{id}/imputacion` (`gastos_web.py`), donde el `id}` de la URL ES el gasto ajeno.

@necesita_pg
def test_ADVERSARIAL_A_no_imputa_el_gasto_de_B_asignandolo_a_su_propio_trabajo(conn_de_tenant, tenants):
    """El otro sentido del cruce cross-tenant: acá la `ref` SÍ es de A (pasa `resolver()` sin quejarse)
    -- lo que ataca es el `gasto_id`, que le pertenece a B. Sin este test, el guard del `UPDATE ...
    WHERE cliente_id=%s` es código sin ejercitar."""
    a, b = tenants
    presupuestos_a = PresupuestoStore(conn_de_tenant(a), a)
    presupuesto_de_a = presupuestos_a.crear(concepto="Pintura", receptor={"nombre": "Cliente A"},
                                             items=[{"descripcion": "Living", "cantidad": Decimal(1),
                                                     "precio_unitario": Decimal("50000"), "codigo": ""}])
    gasto_de_b = GastoStore(conn_de_tenant(b), b).crear(monto=Decimal("1000"), categoria="otros")
    trabajos_de_a = TrabajoStore(conn_de_tenant(a), a)

    resultado = trabajos_de_a.imputar(gasto_de_b["id"], "presupuesto", presupuesto_de_a["id"])
    assert resultado is None, "A pudo imputar un gasto de B a su propio trabajo"

    # el gasto de B sigue sin imputar: el intento de A no pudo ni siquiera ensuciarlo
    conn = conn_de_tenant(b)()
    with conn.cursor() as cur:
        cur.execute("SELECT presupuesto_ref FROM uc_factory.copiloto_gastos "
                    "WHERE cliente_id=%s AND id=%s", (b, gasto_de_b["id"]))
        assert cur.fetchone()[0] is None
    conn.close()

    # control positivo: A SÍ puede imputar SU PROPIO gasto a su propio trabajo
    gasto_de_a = GastoStore(conn_de_tenant(a), a).crear(monto=Decimal("1000"), categoria="otros")
    propio = trabajos_de_a.imputar(gasto_de_a["id"], "presupuesto", presupuesto_de_a["id"])
    assert propio["presupuesto_ref"] == presupuesto_de_a["id"]
