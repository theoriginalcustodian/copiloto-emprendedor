"""B92: las cifras que salen de `afip_comprobantes` son las del ambiente activo de la cuenta."""
from __future__ import annotations

from datetime import date

import pytest

from actividad_store import ActividadStore
from afip_comprobante_store import AfipComprobanteStore
from cliente_store import ClienteStore
from cobro_store import CobroStore
from gasto_store import hoy_del_negocio
from inteligencia_queries import InteligenciaQueries
from test_afip_stores_integracion import limpiar, tenant_a, tenant_b  # noqa: F401 - fixtures

CUIT = "20111111112"
DOC = "30111222"


def _credencial(conn, cid, ambiente):
    """Deja `ambiente` como el activo de la cuenta (None = sin credencial)."""
    with conn(cid)() as c, c.cursor() as cur:
        cur.execute("DELETE FROM uc_factory.afip_credentials WHERE cliente_id=%s", (cid,))
        for otro in ("dev", "prod") if ambiente else ():          # la cuenta vinculó los dos
            cur.execute("INSERT INTO uc_factory.afip_credentials (cliente_id, cuit, cert_enc, key_enc, ambiente, "
                        "activo, ws_autorizados) VALUES (%s,%s,'x','y',%s,%s,'[]')", (cid, CUIT, otro, otro == ambiente))


@pytest.fixture
def libro(conn_de_tenant, tenant_a):
    """Producción 100, homologación 1000 y una fila vieja sin ambiente de 10."""
    store = AfipComprobanteStore(conn_de_tenant(tenant_a), tenant_a)
    for nro, ambiente, total in ((1, "prod", 100), (1, "dev", 1000), (2, None, 10)):
        store.registrar(cuit=CUIT, tipo_cbte=11, punto_venta=1, nro=nro, cae=f"C-{ambiente}", cae_vto=date(2027, 1, 5),
                        fecha_emision=hoy_del_negocio(), doc_tipo=96, doc_nro=DOC, total=total, ambiente=ambiente,
                        receptor_nombre="Ana")
    return store


def _cifras(conn_de_tenant, cid):
    conn = conn_de_tenant(cid)
    libro, queries, clientes = AfipComprobanteStore(conn, cid), InteligenciaQueries(conn, cid), ClienteStore(conn, cid)
    ficha = clientes.listar()[0][0]
    resumen = clientes.resumen_operaciones(ficha["id"])
    historial = clientes.historial(ficha["id"])
    portada = queries.portada()
    mes = f"{hoy_del_negocio():%Y-%m}"
    return {
        "mes": libro.total_periodo()["periodo"],
        "doce_meses (tope monotributo)": libro.total_periodo()["doce_meses"],
        "portada": portada["mes"]["facturado"],
        "te deben": CobroStore(conn, cid).impagos()["total_adeudado"],
        "grafico": queries.facturacion_por_mes(1)["serie"][0]["total"],
        "detalle del mes": sorted(f"{float(f['total']):.0f}" for f in queries.facturacion_detalle_mes(mes)["filas"]),
        "lista de clientes": str(ficha["monto_facturado"]),
        "ficha": resumen["facturado"],
        "deuda": historial["deuda"],
        "facturas de la ficha": len(historial["facturas"]),
        "mis comprobantes": len(libro.listar(cuit=CUIT)),
        "actividad": len(ActividadStore(conn, cid).listar(funcion="facturacion")["items"]),
        "avisos de CAE": len(libro.con_cae_vigente()),
    }


def _esperado(total, montos):
    plata = f"{total}.00"
    return {"mes": plata, "doce_meses (tope monotributo)": plata, "portada": plata, "te deben": plata,
            "grafico": plata, "detalle del mes": montos, "lista de clientes": plata, "ficha": plata, "deuda": plata,
            "facturas de la ficha": len(montos), "mis comprobantes": len(montos), "actividad": len(montos),
            "avisos de CAE": len(montos)}


@pytest.mark.parametrize("activo,total,montos", [
    ("prod", 110, ["10", "100"]),
    ("dev", 1010, ["10", "1000"]),                  # el servidor y la cuenta de pruebas ven sus facturas
    (None, 1110, ["10", "100", "1000"]),            # sin credencial activa no se sabe qué ocultar
])
def test_cada_cifra_es_del_ambiente_activo(conn_de_tenant, tenant_a, libro, activo, total, montos):
    ClienteStore(conn_de_tenant(tenant_a), tenant_a).crear(nombre="Ana", doc_tipo=96, doc_nro=DOC)
    _credencial(conn_de_tenant, tenant_a, activo)
    assert _cifras(conn_de_tenant, tenant_a) == _esperado(total, montos)


def _registrar(conn_de_tenant, cid, **datos):
    fila = dict(cuit=CUIT, tipo_cbte=11, punto_venta=1, nro=1, cae="C", cae_vto=None, fecha_emision=hoy_del_negocio(),
                doc_tipo=96, doc_nro=DOC, total=1, ambiente="dev")
    AfipComprobanteStore(conn_de_tenant(cid), cid).registrar(**{**fila, **datos})


def test_cada_cuit_mira_su_credencial(conn_de_tenant, tenant_a):
    otro_cuit = "20222222223"
    with conn_de_tenant(tenant_a)() as c, c.cursor() as cur:
        for cuit, activo in ((CUIT, "prod"), (otro_cuit, "dev")):
            cur.execute("INSERT INTO uc_factory.afip_credentials (cliente_id, cuit, cert_enc, key_enc, ambiente, "
                        "activo, ws_autorizados) VALUES (%s,%s,'x','y',%s,true,'[]')", (tenant_a, cuit, activo))
    for cuit in (CUIT, otro_cuit):
        for ambiente, total in (("dev", 1000), ("prod", 100)):
            _registrar(conn_de_tenant, tenant_a, cuit=cuit, ambiente=ambiente, total=total)
    assert AfipComprobanteStore(conn_de_tenant(tenant_a), tenant_a).total_periodo()["periodo"] == "1100.00"


def test_la_actividad_no_muestra_una_nota_de_credito_de_prueba(conn_de_tenant, tenant_a):
    _registrar(conn_de_tenant, tenant_a, tipo_cbte=13)
    _credencial(conn_de_tenant, tenant_a, "prod")
    assert ActividadStore(conn_de_tenant(tenant_a), tenant_a).listar(funcion="facturacion")["items"] == []


@pytest.mark.parametrize("activo,vistos", [("prod", 0), ("dev", 1)])
def test_derivar_clientes_no_toma_receptores_del_otro_ambiente(conn_de_tenant, tenant_a, activo, vistos):
    _registrar(conn_de_tenant, tenant_a, receptor_nombre="De prueba")
    _credencial(conn_de_tenant, tenant_a, activo)
    assert ClienteStore(conn_de_tenant(tenant_a), tenant_a).derivar_clientes()["comprobantes_vistos"] == vistos


def test_ADVERSARIAL_la_credencial_de_otra_cuenta_no_decide_el_ambiente(conn_de_tenant, tenant_a, tenant_b, libro):
    """Con la RLS sin forzar: sólo el `cliente_id` de la subconsulta separa las dos credenciales."""
    _credencial(conn_de_tenant, tenant_a, "prod")
    _credencial(conn_de_tenant, tenant_b, "dev")
    conn = conn_de_tenant(tenant_a)
    with conn() as c, c.cursor() as cur:
        cur.execute("ALTER TABLE uc_factory.afip_credentials NO FORCE ROW LEVEL SECURITY")
    try:
        assert AfipComprobanteStore(conn, tenant_a).total_periodo()["periodo"] == "110.00"
    finally:
        with conn() as c, c.cursor() as cur:
            cur.execute("ALTER TABLE uc_factory.afip_credentials FORCE ROW LEVEL SECURITY")
