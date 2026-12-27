"""E1.134: lo que la auditoría de E1.125 encontró sin prueba. Cada una atrapa un mutante."""
import pytest
from presupuesto_store import PresupuestoStore
from trabajo_store import TrabajoStore
from cobro_store import CobroStore
from test_refacturar_presupuesto import (libre, con, anular, comprobante, alta, cuentas, insertar_comprobante,  # noqa: F401
                                         m, limpiar, tenant_a, tenant_b)
from test_dos_notas_de_credito import CUIT  # noqa: F401
from test_factura_en_duda import facturas


def test_H1_se_emite_entre_leer_el_detalle_y_calcular_el_nombre(libre, conn_de_tenant, monkeypatch):
    """El pedido leyó «no facturado» y, antes de calcular el nombre, otro emitió: 409 y ningún borrador más."""
    async def guion(cli, pid, emitir, leer):
        f1 = (await cli.post(f"/presupuestos/{pid}/facturar")).json()["factura_id"]
        antes = PresupuestoStore(conn_de_tenant(libre.cid), libre.cid).detalle(pid)
        await emitir(f1)
        real = PresupuestoStore.detalle
        monkeypatch.setattr(PresupuestoStore, "detalle", lambda self, i: dict(antes))
        r = await cli.post(f"/presupuestos/{pid}/facturar")
        monkeypatch.setattr(PresupuestoStore, "detalle", real)
        assert (r.status_code, (await leer())["factura_id"]) == (409, f1), r.text
        assert facturas(libre.arca["prod"]) == [1]
    con(libre, conn_de_tenant, guion)


def test_H2_lo_cobrado_sobre_la_segunda_anulada_no_se_pierde(conn_de_tenant, cuentas):
    a, _ = cuentas
    conn = conn_de_tenant(a)
    s = PresupuestoStore(conn, a); pid = alta(s)[0]["id"]
    s.marcar_factura(pid, f"presu-{pid}")
    insertar_comprobante(conn_de_tenant, a, f"presu-{pid}", nro=1)
    f2 = s.proxima_factura_id(pid); s.marcar_factura(pid, f2)
    insertar_comprobante(conn_de_tenant, a, f2, estado="emitida", nro=2)
    segunda = comprobante(conn_de_tenant, a, f2)
    CobroStore(conn, a).registrar(segunda, monto="10.00")
    with conn() as c, c.cursor() as cur:
        cur.execute("UPDATE uc_factory.afip_comprobantes SET estado='anulada' WHERE id=%s", (segunda,))
    f3 = s.proxima_factura_id(pid); s.marcar_factura(pid, f3)
    try:
        assert f3 == f"presu-{pid}-r{segunda}"
        assert TrabajoStore(conn, a).margen("presupuesto", pid)["cobrado"] == "10.00"
    finally:
        with conn() as c, c.cursor() as cur:
            cur.execute("DELETE FROM uc_factory.copiloto_cobros WHERE cliente_id=%s", (a,))


def test_H3_la_cadena_devuelve_la_vigente_y_no_la_ultima(conn_de_tenant, cuentas):
    a, _ = cuentas
    s = PresupuestoStore(conn_de_tenant(a), a); pid = alta(s)[0]["id"]
    insertar_comprobante(conn_de_tenant, a, f"presu-{pid}", estado="emitida", nro=1)
    insertar_comprobante(conn_de_tenant, a, f"presu-{pid}-r9", estado="anulada", nro=2)
    assert TrabajoStore(conn_de_tenant(a), a).resolver("presupuesto", pid)["comprobante"] == \
        comprobante(conn_de_tenant, a, f"presu-{pid}")


def test_H4_facturado_conserva_su_factura_id(conn_de_tenant, cuentas):
    a, _ = cuentas
    s = PresupuestoStore(conn_de_tenant(a), a); pid = alta(s)[0]["id"]
    s.marcar_factura(pid, f"presu-{pid}")
    insertar_comprobante(conn_de_tenant, a, f"presu-{pid}", estado="emitida", nro=1)
    p = s.detalle(pid)
    assert (p["facturado"], p["factura_id"]) == (True, f"presu-{pid}")
