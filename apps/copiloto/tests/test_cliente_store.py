"""Aislamiento cross-tenant de `ClienteStore` contra Postgres real (hallazgo 2026-08-04, M-WEB RLS).

`cliente_store.py` declara en su propio docstring "hay un test adversarial que lo ejercita" — no
lo había: los únicos `test_ADVERSARIAL_*` (`test_clientes_web.py`) corren contra `_FakeClienteStore`,
un dict en memoria que reimplementa su propio filtro por `cliente_id` en Python. Prueban que
`clientes_web.py` pasa bien el tenant al store que le dan, no que el SQL real de `ClienteStore`
(`WHERE cliente_id = %s`) aísla contra Postgres/RLS. Este archivo cierra ese gap con el mismo patrón
que `test_actividad_store.py`/`test_inteligencia_queries.py`: conexiones reales por tenant
(`conn_de_tenant`, RLS `FORCE`), un actor A intentando activamente el recurso de B.
"""
from __future__ import annotations

import contextlib
import datetime
import os
import uuid
from decimal import Decimal

import pytest

from afip_comprobante_store import ESTADO_ANULADA, ESTADO_EMITIDA, AfipComprobanteStore
from cliente_store import (DOC_CONSUMIDOR_FINAL, DOC_CUIT, DOC_DNI, SECCIONES_HISTORIAL,
                           ClienteDuplicado, ClienteStore)
from cobro_store import CobroStore
from gasto_store import hoy_del_negocio
from inteligencia_queries import InteligenciaQueries
from paginado import leer_cursor
from test_indices_de_consultas import _Espia, _nodos

necesita_pg = pytest.mark.skipif(not os.environ.get("DATABASE_URL"),
                                 reason="requiere Postgres del VPS (DATABASE_URL)")


@pytest.fixture
def tenants(conn_de_tenant):
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    yield a, b
    for cid in (a, b):
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            cur.execute("DELETE FROM uc_factory.copiloto_clientes WHERE cliente_id = %s", (cid,))
        conn.close()


@necesita_pg
def test_aislamiento_A_no_ve_el_listado_de_B(conn_de_tenant, tenants):
    a, b = tenants
    creado = ClienteStore(conn_de_tenant(b), b).crear(nombre="Secreto de B")
    items, total = ClienteStore(conn_de_tenant(a), a).listar()
    assert items == [] and total == 0
    items, total = ClienteStore(conn_de_tenant(a), a).listar(q="secreto")
    assert items == [] and total == 0
    # control: B sigue viendo lo suyo (si el fixture de creación fallara en silencio, todo daría vacío)
    assert ClienteStore(conn_de_tenant(b), b).detalle(creado["id"])["nombre"] == "Secreto de B"


@necesita_pg
def test_aislamiento_A_no_lee_el_detalle_de_B(conn_de_tenant, tenants):
    a, b = tenants
    creado = ClienteStore(conn_de_tenant(b), b).crear(nombre="Secreto de B")
    assert ClienteStore(conn_de_tenant(a), a).detalle(creado["id"]) is None


@necesita_pg
def test_aislamiento_A_no_puede_editar_el_cliente_de_B(conn_de_tenant, tenants):
    a, b = tenants
    creado = ClienteStore(conn_de_tenant(b), b).crear(nombre="Secreto de B")
    resultado = ClienteStore(conn_de_tenant(a), a).editar(creado["id"], {"nombre": "Pisado por A"})
    assert resultado is None
    # el dato de B queda intacto — un edit "silencioso" que sí escribiera sería peor que un 404
    assert ClienteStore(conn_de_tenant(b), b).detalle(creado["id"])["nombre"] == "Secreto de B"


@necesita_pg
def test_aislamiento_A_no_ve_el_resumen_de_operaciones_de_B(conn_de_tenant, tenants):
    a, b = tenants
    creado = ClienteStore(conn_de_tenant(b), b).crear(nombre="Secreto de B")
    assert ClienteStore(conn_de_tenant(a), a).resumen_operaciones(creado["id"]) is None


def _derivado(conn_de_tenant, cid, nombre, *, dias_atras=0):
    """Alta `derivado` con `created_at` puesto a mano (el mes corriente se recorta por esa columna)."""
    c = ClienteStore(conn_de_tenant(cid), cid).crear(nombre=nombre, origen="derivado")
    conn = conn_de_tenant(cid)()
    with conn.cursor() as cur:
        cur.execute("UPDATE uc_factory.copiloto_clientes SET created_at = now() - make_interval(days => %s) "
                    "WHERE cliente_id = %s AND id = %s", (dias_atras, cid, c["id"]))
    conn.close()


@necesita_pg
def test_K04_agregados_este_mes_supera_una_pagina_y_coincide_con_un_count_con_claims(conn_de_tenant, tenants):
    a, _ = tenants
    for i in range(5):
        _derivado(conn_de_tenant, a, f"Solo {i}")
    _derivado(conn_de_tenant, a, "De hace dos meses", dias_atras=hoy_del_negocio().day + 40)
    ClienteStore(conn_de_tenant(a), a).crear(nombre="Manual del mes")  # origen manual: no cuenta
    store = ClienteStore(conn_de_tenant(a), a)
    items, total = store.listar(limit=2)
    assert len(items) == 2 and total == 7                      # más resultados que la página
    conn = conn_de_tenant(a)()                                 # conteo CON claims del tenant
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM uc_factory.copiloto_clientes WHERE cliente_id = %s "
                    "AND origen = 'derivado' AND created_at >= date_trunc('month', now() AT TIME ZONE "
                    "'America/Argentina/Buenos_Aires') AT TIME ZONE 'America/Argentina/Buenos_Aires'", (a,))
        esperado = cur.fetchone()[0]
    conn.close()
    assert store.agregados_este_mes() == esperado == 5


@necesita_pg
def test_K04_aislamiento_A_no_cuenta_los_derivados_de_B(conn_de_tenant, tenants):
    a, b = tenants
    _derivado(conn_de_tenant, b, "Derivado de B")
    _derivado(conn_de_tenant, b, "Otro de B")
    _derivado(conn_de_tenant, a, "Derivado de A")
    assert ClienteStore(conn_de_tenant(a), a).agregados_este_mes() == 1
    assert ClienteStore(conn_de_tenant(b), b).agregados_este_mes() == 2  # control: B ve los suyos


# --- BL-V18: conteo de comprobantes por cliente en el listado -----------------------------------

def _comprobante(conn_de_tenant, cid, nro, doc_tipo, doc_nro, estado=None, *, total=100, tipo_cbte=11):
    # `cae` es NOT NULL en el esquema: todo comprobante persistido tiene CAE (el rechazado no se guarda).
    AfipComprobanteStore(conn_de_tenant(cid), cid).registrar(
        cuit="30711111111", tipo_cbte=tipo_cbte, punto_venta=1, nro=nro, cae=f"CAE{nro}", cae_vto=None,
        fecha_emision=hoy_del_negocio(), doc_tipo=doc_tipo, doc_nro=doc_nro, total=total, estado=estado)


def _fila_listado(store, cliente_id: int) -> dict:
    return {i["id"]: i for i in store.listar()[0]}[cliente_id]


def _conteo(store, cliente_id: int) -> int:
    fila = {i["id"]: i for i in store.listar()[0]}[cliente_id]
    return fila["comprobantes_cantidad"]


@pytest.fixture
def comprobantes_limpios(conn_de_tenant, tenants):
    yield tenants
    for cid in tenants:
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            cur.execute("DELETE FROM uc_factory.afip_comprobantes WHERE cliente_id = %s", (cid,))
        conn.close()


@necesita_pg
def test_BL_V18_listar_cuenta_los_comprobantes_del_documento_con_cae_incluida_la_anulada(
        conn_de_tenant, comprobantes_limpios):
    """C-D4: se cuenta por el predicado de `afip_rules` (CON CAE). La factura ANULADA sigue emitida ante
    AFIP y su NC la compensa: excluirla dejaría la NC sola restando plata que nunca se sumó."""
    a, _ = comprobantes_limpios
    store = ClienteStore(conn_de_tenant(a), a)
    cliente = store.crear(nombre="Con DNI", doc_tipo=DOC_DNI, doc_nro="30123456")
    _comprobante(conn_de_tenant, a, 1, DOC_DNI, "30123456")
    _comprobante(conn_de_tenant, a, 2, DOC_DNI, "30123456")
    _comprobante(conn_de_tenant, a, 3, DOC_DNI, "30123456", estado=ESTADO_ANULADA)   # CUENTA: tiene CAE
    _comprobante(conn_de_tenant, a, 4, DOC_DNI, "99999999")                          # otro documento
    assert _conteo(store, cliente["id"]) == 3


@necesita_pg
def test_ADVERSARIAL_BL_V18_A_no_cuenta_los_comprobantes_de_B_con_el_mismo_documento(
        conn_de_tenant, comprobantes_limpios):
    a, b = comprobantes_limpios
    cli_a = ClienteStore(conn_de_tenant(a), a).crear(nombre="Cliente de A", doc_tipo=DOC_DNI, doc_nro="30123456")
    cli_b = ClienteStore(conn_de_tenant(b), b).crear(nombre="Cliente de B", doc_tipo=DOC_DNI, doc_nro="30123456")
    _comprobante(conn_de_tenant, a, 1, DOC_DNI, "30123456")
    _comprobante(conn_de_tenant, b, 1, DOC_DNI, "30123456")
    _comprobante(conn_de_tenant, b, 2, DOC_DNI, "30123456")
    assert _conteo(ClienteStore(conn_de_tenant(a), a), cli_a["id"]) == 1     # sólo el suyo
    assert _conteo(ClienteStore(conn_de_tenant(b), b), cli_b["id"]) == 2     # control: B ve los suyos


@necesita_pg
def test_CD1_listado_trae_monto_facturado_neto_como_string_y_facturas_atribuibles(
        conn_de_tenant, comprobantes_limpios):
    """C-D1: `monto_facturado` es el NETO (facturas − NC) y viaja SIEMPRE como string decimal."""
    a, _ = comprobantes_limpios
    store = ClienteStore(conn_de_tenant(a), a)
    cliente = store.crear(nombre="Compra Seguido", doc_tipo=DOC_DNI, doc_nro="30123456")
    _comprobante(conn_de_tenant, a, 1, DOC_DNI, "30123456", total=100)
    _comprobante(conn_de_tenant, a, 2, DOC_DNI, "30123456", total=250.5)
    _comprobante(conn_de_tenant, a, 3, DOC_DNI, "30123456", total=30, tipo_cbte=13)   # NC C: resta
    fila = _fila_listado(store, cliente["id"])
    assert fila["monto_facturado"] == "320.50"
    assert isinstance(fila["monto_facturado"], str)
    assert fila["comprobantes_cantidad"] == 3
    assert fila["facturas_atribuibles"] is True


@necesita_pg
def test_CD1_cliente_con_documento_sin_compras_es_atribuible_con_cero(conn_de_tenant, comprobantes_limpios):
    """`true` + `"0.00"` es «Todavía sin comprar»: SE PUDO medir y dio cero."""
    a, _ = comprobantes_limpios
    store = ClienteStore(conn_de_tenant(a), a)
    cliente = store.crear(nombre="Recién Cargado", doc_tipo=DOC_DNI, doc_nro="30123456")
    fila = _fila_listado(store, cliente["id"])
    assert (fila["facturas_atribuibles"], fila["monto_facturado"], fila["comprobantes_cantidad"]) == \
        (True, "0.00", 0)


@necesita_pg
def test_CD1_cliente_sin_documento_no_es_atribuible_y_el_cero_es_un_no_se(conn_de_tenant, comprobantes_limpios):
    """`false` + `"0.00"`: NO se pudo medir. La UI no pinta número. Nunca `null`: siempre string."""
    a, _ = comprobantes_limpios
    store = ClienteStore(conn_de_tenant(a), a)
    cliente = store.crear(nombre="Sin Documento")
    # un consumidor final sin identificar con comprobantes NO es de este cliente
    _comprobante(conn_de_tenant, a, 1, DOC_CONSUMIDOR_FINAL, "", total=999)
    fila = _fila_listado(store, cliente["id"])
    assert (fila["facturas_atribuibles"], fila["monto_facturado"], fila["comprobantes_cantidad"]) == \
        (False, "0.00", 0)
    assert isinstance(fila["monto_facturado"], str)


@necesita_pg
def test_CD1_tipo_de_documento_sin_numero_no_matchea_comprobantes_sin_identificar(
        conn_de_tenant, comprobantes_limpios):
    """El `doc_nro` vacío de un lado y del otro es IGUALDAD de vacíos, no «es del cliente»: sin la guarda
    del SQL, el cliente con tipo DNI pero sin número cargado se llevaría todos los comprobantes DNI sin
    número y el listado diría «compró $X» sobre algo que no puede saber (facturas_atribuibles=false)."""
    a, _ = comprobantes_limpios
    store = ClienteStore(conn_de_tenant(a), a)
    cliente = store.crear(nombre="DNI Sin Numero", doc_tipo=DOC_DNI)
    _comprobante(conn_de_tenant, a, 1, DOC_DNI, "", total=777)
    fila = _fila_listado(store, cliente["id"])
    assert (fila["facturas_atribuibles"], fila["monto_facturado"], fila["comprobantes_cantidad"]) == \
        (False, "0.00", 0)


@necesita_pg
def test_CD4_cantidad_y_monto_salen_del_mismo_predicado_no_existe_cero_pesos_1_comprobante(
        conn_de_tenant, comprobantes_limpios):
    """C-D4: UN predicado (`afip_rules.facturado_filtro_sql`) para la cantidad Y el monto.

    El «$0 · 1 comprobante» real: una factura ANULADA (100) y su NC (100). El monto la contaba (la NC la
    compensa: neto $0) pero el conteo la excluía por `estado = anulada`, y la NC sí contaba → «$0 · 1».
    Ahora son DOS comprobantes y $0: la cifra de plata y la de cantidad hablan de las MISMAS filas.

    CONTROL POSITIVO (mutante): cambiar `facturado_filtro_sql` en su única definición a
    `estado <> 'anulada'` tiene que mover LAS DOS cifras en este mismo test (cantidad 2 → 1 y monto
    «0.00» → «-100.00»)."""
    a, _ = comprobantes_limpios
    store = ClienteStore(conn_de_tenant(a), a)
    anulada = store.crear(nombre="Factura Anulada", doc_tipo=DOC_DNI, doc_nro="11111111")
    _comprobante(conn_de_tenant, a, 1, DOC_DNI, "11111111", total=100, estado=ESTADO_ANULADA)
    _comprobante(conn_de_tenant, a, 2, DOC_DNI, "11111111", total=100, tipo_cbte=13)   # su NC

    fila = _fila_listado(store, anulada["id"])
    assert fila["comprobantes_cantidad"] == 2
    assert fila["monto_facturado"] == "0.00"


@necesita_pg
def test_CD4_el_listado_coincide_con_el_resumen_por_cliente(conn_de_tenant, comprobantes_limpios):
    """La pantalla de lista y la ficha no pueden contar distinto: `comprobantes_cantidad` es
    facturas + NC del resumen, `monto_facturado` es su `facturado` y `facturas_atribuibles` el mismo bool."""
    a, _ = comprobantes_limpios
    store = ClienteStore(conn_de_tenant(a), a)
    ids = [
        store.crear(nombre="Con Todo", doc_tipo=DOC_DNI, doc_nro="30123456")["id"],
        store.crear(nombre="Sin Compras", doc_tipo=DOC_DNI, doc_nro="40123456")["id"],
        store.crear(nombre="Sin Doc")["id"],
    ]
    _comprobante(conn_de_tenant, a, 1, DOC_DNI, "30123456", total=100)
    _comprobante(conn_de_tenant, a, 2, DOC_DNI, "30123456", total=40, tipo_cbte=13)
    _comprobante(conn_de_tenant, a, 3, DOC_DNI, "30123456", total=60, estado=ESTADO_ANULADA)
    for cid in ids:
        fila = _fila_listado(store, cid)
        res = store.resumen_operaciones(cid)
        assert fila["comprobantes_cantidad"] == res["facturas"] + res["notas_credito"], fila["nombre"]
        assert fila["monto_facturado"] == res["facturado"], fila["nombre"]
        assert fila["facturas_atribuibles"] == res["facturas_atribuibles"], fila["nombre"]


@necesita_pg
def test_ADVERSARIAL_CD1_A_no_ve_el_monto_facturado_de_B_con_el_mismo_documento(
        conn_de_tenant, comprobantes_limpios):
    a, b = comprobantes_limpios
    cli_a = ClienteStore(conn_de_tenant(a), a).crear(nombre="Cliente de A", doc_tipo=DOC_DNI, doc_nro="30123456")
    cli_b = ClienteStore(conn_de_tenant(b), b).crear(nombre="Cliente de B", doc_tipo=DOC_DNI, doc_nro="30123456")
    _comprobante(conn_de_tenant, a, 1, DOC_DNI, "30123456", total=100)
    _comprobante(conn_de_tenant, b, 1, DOC_DNI, "30123456", total=7000)
    fa = _fila_listado(ClienteStore(conn_de_tenant(a), a), cli_a["id"])
    fb = _fila_listado(ClienteStore(conn_de_tenant(b), b), cli_b["id"])
    assert fa["monto_facturado"] == "100.00"            # sólo el suyo
    assert fb["monto_facturado"] == "7000.00"           # control: B ve lo suyo


@necesita_pg
def test_BL_V18_cliente_sin_documento_cuenta_cero(conn_de_tenant, comprobantes_limpios):
    a, _ = comprobantes_limpios
    store = ClienteStore(conn_de_tenant(a), a)
    cliente = store.crear(nombre="Sin documento")
    # Un comprobante de consumidor final sin identificar NO es de este cliente: `doc_nro` vacío no matchea.
    _comprobante(conn_de_tenant, a, 1, DOC_CONSUMIDOR_FINAL, "")
    assert _conteo(store, cliente["id"]) == 0


# --- E1.15: el historial de la ficha --------------------------------------------------------------

CUIT = "20111111112"   # ficticio
NC_C, FACTURA_C = 13, 11


@pytest.fixture
def cuentas(conn_de_tenant, tenants):
    yield tenants
    for cid in tenants:
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            for t in ("copiloto_eventos", "copiloto_cobros", "copiloto_presupuestos", "afip_comprobantes"):
                cur.execute(f"DELETE FROM uc_factory.{t} WHERE cliente_id = %s", (cid,))
        conn.close()


def _factura(conn_de_tenant, cid, nro, total, *, doc_tipo=DOC_CUIT, doc_nro=CUIT, dias_atras=0,
             estado=None, tipo_cbte=FACTURA_C) -> int:
    AfipComprobanteStore(conn_de_tenant(cid), cid).registrar(
        cuit="30711111111", tipo_cbte=tipo_cbte, punto_venta=1, nro=nro, cae=f"CAE{nro}", cae_vto=None,
        fecha_emision=hoy_del_negocio() - datetime.timedelta(days=dias_atras), doc_tipo=doc_tipo,
        doc_nro=doc_nro, total=total, estado=estado)
    conn = conn_de_tenant(cid)()
    with conn.cursor() as cur:
        cur.execute("SELECT id FROM uc_factory.afip_comprobantes WHERE cliente_id = %s AND tipo_cbte = %s "
                    "AND nro = %s", (cid, tipo_cbte, nro))
        fid = cur.fetchone()[0]
    conn.close()
    return fid


def _presupuesto(conn_de_tenant, cid, cliente_ref, numero, total, *, concepto="Trabajo", dias_atras=0) -> int:
    conn = conn_de_tenant(cid)()
    with conn.cursor() as cur:
        cur.execute("INSERT INTO uc_factory.copiloto_presupuestos (cliente_id, numero, fecha, concepto, total, "
                    "cliente_ref) VALUES (%s, %s, now() - make_interval(days => %s), %s, %s, %s) RETURNING id",
                    (cid, numero, dias_atras, concepto, total, cliente_ref))
        pid = cur.fetchone()[0]
    conn.close()
    return pid


def _cliente(conn_de_tenant, cid, nombre="Con documento", doc_tipo=DOC_CUIT, doc_nro=CUIT) -> int:
    return ClienteStore(conn_de_tenant(cid), cid).crear(nombre=nombre, doc_tipo=doc_tipo, doc_nro=doc_nro)["id"]


def _historial(conn_de_tenant, cid, cliente, **kw):
    return ClienteStore(conn_de_tenant(cid), cid).historial(cliente, **kw)


@necesita_pg
def test_E115_historial_completo_ordenado_y_deuda_del_saldo(conn_de_tenant, cuentas):
    a, _ = cuentas
    cli = _cliente(conn_de_tenant, a)
    viejo = _presupuesto(conn_de_tenant, a, cli, 1, "500", dias_atras=10, concepto="")
    nuevo = _presupuesto(conn_de_tenant, a, cli, 2, "700", concepto="Pintura")
    cobrada = _factura(conn_de_tenant, a, 1, "1000", dias_atras=20)
    a_medias = _factura(conn_de_tenant, a, 2, "800", dias_atras=5)
    nc = _factura(conn_de_tenant, a, 1, "300", tipo_cbte=NC_C)
    cobros = CobroStore(conn_de_tenant(a), a)
    total, _r = cobros.registrar(cobrada, fecha=hoy_del_negocio() - datetime.timedelta(days=3))
    parcial, _r = cobros.registrar(a_medias, monto="250")

    h = _historial(conn_de_tenant, a, cli)

    assert [(p["id"], p["detalle"], p["total"]) for p in h["presupuestos"]] == [
        (nuevo, "Pintura", "700.00"), (viejo, "Presupuesto", "500.00")]
    assert [(f["id"], f["tipo"], f["detalle"], f["total"]) for f in h["facturas"]] == [
        (nc, "nota_credito", "Nota de crédito 1-1", "300.00"),
        (a_medias, "factura", "Factura 1-2", "800.00"),
        (cobrada, "factura", "Factura 1-1", "1000.00")]
    assert [(c["id"], c["total"]) for c in h["cobros"]] == [(parcial["id"], "250.00"), (total["id"], "1000.00")]
    assert all(o["fecha"] for k in ("presupuestos", "facturas", "cobros") for o in h[k])
    assert h["facturas_atribuibles"] is True and h["deuda"] == "550.00"
    assert h["hay_mas"] == {"presupuestos": False, "facturas": False, "cobros": False}


@necesita_pg
def test_E115_las_deudas_por_cliente_mas_lo_no_atribuible_dan_el_te_deben(conn_de_tenant, cuentas):
    a, _ = cuentas
    con_cuit = _cliente(conn_de_tenant, a)
    con_dni = _cliente(conn_de_tenant, a, "Otra ficha", DOC_DNI, "30111222")
    de_mas = _factura(conn_de_tenant, a, 1, "1000.50")
    _factura(conn_de_tenant, a, 2, "200", doc_tipo=DOC_DNI, doc_nro="30111222")
    _factura(conn_de_tenant, a, 3, "0")                                             # monto en cero
    _factura(conn_de_tenant, a, 4, "40", doc_tipo=DOC_CONSUMIDOR_FINAL, doc_nro="0")  # sin ficha posible
    _factura(conn_de_tenant, a, 5, "7", doc_nro="20999999993")                      # documento sin ficha
    _factura(conn_de_tenant, a, 1, "90", tipo_cbte=NC_C)
    # Cobrada de más: no puede pasar por el store (lo rechaza), así que la fila se escribe a mano.
    conn = conn_de_tenant(a)()
    with conn.cursor() as cur:
        cur.execute("INSERT INTO uc_factory.copiloto_cobros (cliente_id, comprobante_id, monto, fecha) "
                    "VALUES (%s, %s, 1500, CURRENT_DATE)", (a, de_mas))
    conn.close()

    deudas = [_historial(conn_de_tenant, a, c)["deuda"] for c in (con_cuit, con_dni)]

    assert deudas == ["0.00", "200.00"]
    total = CobroStore(conn_de_tenant(a), a).impagos()["total_adeudado"]
    assert sum(map(Decimal, deudas)) + Decimal("40") + Decimal("7") == Decimal(total)


@necesita_pg
def test_E115_la_anulada_no_suma_deuda(conn_de_tenant, cuentas):
    """«Rechazada» y «sin CAE» no llegan a la tabla (`cae` es NOT NULL): el caso persistible es la anulada."""
    a, _ = cuentas
    cli = _cliente(conn_de_tenant, a)
    _factura(conn_de_tenant, a, 1, "999", estado=ESTADO_ANULADA)
    h = _historial(conn_de_tenant, a, cli)
    assert h["deuda"] == "0.00" and len(h["facturas"]) == 1


@necesita_pg
def test_E115_sin_documento_no_se_afirma_un_cero(conn_de_tenant, cuentas):
    a, _ = cuentas
    cli = ClienteStore(conn_de_tenant(a), a).crear(nombre="Sin documento")["id"]
    _factura(conn_de_tenant, a, 1, "100", doc_tipo=DOC_CONSUMIDOR_FINAL, doc_nro="")
    pid = _presupuesto(conn_de_tenant, a, cli, 1, "10")
    h = _historial(conn_de_tenant, a, cli)
    assert h["facturas_atribuibles"] is False and h["deuda"] is None and h["facturas"] == []
    assert [p["id"] for p in h["presupuestos"]] == [pid]   # lo que sí se puede atar, está


@necesita_pg
def test_E115_el_documento_con_guiones_o_puntos_se_encuentra(conn_de_tenant, cuentas):
    a, _ = cuentas
    cli = _cliente(conn_de_tenant, a)
    _factura(conn_de_tenant, a, 1, "100", doc_nro="20-11111111-2")
    _factura(conn_de_tenant, a, 2, "50", doc_nro="20.111.111.11 2")
    h = _historial(conn_de_tenant, a, cli)
    assert len(h["facturas"]) == 2 and h["deuda"] == "150.00"


@necesita_pg
def test_E115_tope_por_lista_y_la_deuda_no_se_corta(conn_de_tenant, cuentas):
    a, _ = cuentas
    cli = _cliente(conn_de_tenant, a)
    for i in range(51):
        _presupuesto(conn_de_tenant, a, cli, i + 1, "1", dias_atras=i)
    h = _historial(conn_de_tenant, a, cli)
    assert len(h["presupuestos"]) == 50 and h["hay_mas"]["presupuestos"] is True
    assert h["hay_mas"]["facturas"] is False and h["hay_mas"]["cobros"] is False

    for nro in (1, 2, 3):
        fid = _factura(conn_de_tenant, a, nro, "100")
        CobroStore(conn_de_tenant(a), a).registrar(fid, monto="10")
    h = _historial(conn_de_tenant, a, cli, limite=2)
    assert [len(h[k]) for k in ("presupuestos", "facturas", "cobros")] == [2, 2, 2]
    assert all(h["hay_mas"].values()) and h["deuda"] == "270.00"


@necesita_pg
def test_E115_cliente_recien_creado_y_dos_fichas_con_el_mismo_nombre(conn_de_tenant, cuentas):
    a, _ = cuentas
    store = ClienteStore(conn_de_tenant(a), a)
    primero = _cliente(conn_de_tenant, a, "Juan Pérez")
    segundo = store.crear(nombre="Juan Pérez", forzar=True)["id"]
    h = store.historial(primero)
    assert h["presupuestos"] == h["facturas"] == h["cobros"] == [] and h["deuda"] == "0.00"
    pid = _presupuesto(conn_de_tenant, a, primero, 1, "10")
    assert [p["id"] for p in store.historial(primero)["presupuestos"]] == [pid]
    assert store.historial(segundo)["presupuestos"] == []


@necesita_pg
def test_E115_ADVERSARIAL_A_no_ve_el_historial_de_B_ni_lo_del_mismo_documento(conn_de_tenant, cuentas):
    a, b = cuentas
    cli_a, cli_b = _cliente(conn_de_tenant, a), _cliente(conn_de_tenant, b)
    _presupuesto(conn_de_tenant, b, cli_b, 1, "10")
    fid = _factura(conn_de_tenant, b, 1, "500")
    CobroStore(conn_de_tenant(b), b).registrar(fid, monto="100")

    assert _historial(conn_de_tenant, a, cli_b) is None
    propio = _historial(conn_de_tenant, a, cli_a)
    assert propio["presupuestos"] == propio["facturas"] == propio["cobros"] == [] and propio["deuda"] == "0.00"
    assert _historial(conn_de_tenant, b, cli_b)["deuda"] == "400.00"   # control: el dato existe


@necesita_pg
def test_E115_ADVERSARIAL_el_filtro_por_cuenta_no_depende_de_RLS(conn_de_tenant, cuentas):
    """El docstring del store: el filtro explícito es la barrera y RLS la segunda. Acá la conexión del
    historial declara la cuenta de B (RLS deja ver lo de B): si una consulta perdiera su `cliente_id`,
    aparecería. La primera conexión (la ficha) declara la de A."""
    a, b = cuentas
    cli_a, cli_b = _cliente(conn_de_tenant, a), _cliente(conn_de_tenant, b)
    _presupuesto(conn_de_tenant, b, cli_a, 1, "10")     # mismo `cliente_ref` que la ficha de A
    fid = _factura(conn_de_tenant, b, 1, "500")
    CobroStore(conn_de_tenant(b), b).registrar(fid, monto="100")

    aperturas = iter([a])

    def conn_cruzada():
        return conn_de_tenant(next(aperturas, b))()

    h = ClienteStore(conn_cruzada, a).historial(cli_a)
    assert h["presupuestos"] == h["facturas"] == h["cobros"] == [] and h["deuda"] == "0.00"
    assert cli_a != cli_b


# --- E1.16: archivar y recuperar ------------------------------------------------------------------

def _store(conn_de_tenant, cid) -> ClienteStore:
    return ClienteStore(conn_de_tenant(cid), cid)


@necesita_pg
def test_E116_el_archivado_sale_de_la_lista_de_la_busqueda_del_total_y_de_los_contadores(
        conn_de_tenant, tenants):
    a, b = tenants
    store = _store(conn_de_tenant, a)
    ids = [store.crear(nombre=n)["id"] for n in ("Ana", "Beto", "Carla")]

    assert store.archivar(ids[1], True)["archivado_en"] is not None

    filas, total = store.listar()
    assert [f["id"] for f in filas] == [ids[0], ids[2]] and total == 2
    assert all(f["archivado_en"] is None for f in filas)
    assert store.listar(q="beto") == ([], 2)
    filas, total = store.listar(archivados=True)
    assert [f["id"] for f in filas] == [ids[1]] and total == 1

    # un derivado de este mes, archivado, deja de contarse
    otro = _store(conn_de_tenant, b)
    derivado = otro.crear(nombre="Derivado", origen="derivado")["id"]
    otro.crear(nombre="Otro derivado", origen="derivado")
    assert otro.agregados_este_mes() == 2
    otro.archivar(derivado, True)
    assert otro.agregados_este_mes() == 1
    # y uno de dos homónimos deja de ser un duplicado probable
    primero = otro.crear(nombre="Juan Pérez")["id"]
    otro.crear(nombre="Juan Pérez", forzar=True)
    assert [d["cuantos"] for d in otro.duplicados_probables()] == [2]
    otro.archivar(primero, True)
    assert otro.duplicados_probables() == []


@necesita_pg
def test_E116_recuperar_lo_devuelve_a_la_lista_y_repetir_no_cambia_la_fecha(conn_de_tenant, tenants):
    a, _ = tenants
    store = _store(conn_de_tenant, a)
    cli = store.crear(nombre="Ana")["id"]
    assert store.archivar(cli, False)["archivado_en"] is None          # recuperar uno activo
    primera = store.archivar(cli, True)["archivado_en"]
    assert store.archivar(cli, True)["archivado_en"] == primera
    assert store.listar() == ([], 0)                                   # todos archivados
    assert store.archivar(cli, False)["archivado_en"] is None
    assert [f["id"] for f in store.listar()[0]] == [cli]
    assert store.archivar(999999999, True) is None


@necesita_pg
def test_E116_archivar_no_cambia_ningun_numero(conn_de_tenant, cuentas):
    a, _ = cuentas
    cli = _cliente(conn_de_tenant, a)
    _presupuesto(conn_de_tenant, a, cli, 1, "500")
    fid = _factura(conn_de_tenant, a, 1, "1000")
    cobros = CobroStore(conn_de_tenant(a), a)
    cobros.registrar(fid, monto="100")
    cobros.registrar_suelto(monto=Decimal("70"), cliente_ref=cli)
    store = _store(conn_de_tenant, a)

    def numeros():
        resumen = store.resumen_operaciones(cli)
        resumen["cliente"].pop("archivado_en")
        return resumen, InteligenciaQueries(conn_de_tenant(a), a).portada(), cobros.impagos()

    antes = numeros()
    store.archivar(cli, True)
    assert numeros() == antes


@necesita_pg
def test_E116_el_alta_con_el_documento_de_un_archivado_no_lo_revive_ni_duplica(conn_de_tenant, tenants):
    a, _ = tenants
    store = _store(conn_de_tenant, a)
    cli = store.crear(nombre="Ana", doc_tipo=DOC_CUIT, doc_nro="20111111112")["id"]
    store.archivar(cli, True)
    with pytest.raises(ClienteDuplicado) as exc:
        store.crear(nombre="Otra", doc_tipo=DOC_CUIT, doc_nro="20-11111111-2")
    assert exc.value.por == "documento" and exc.value.duenio["id"] == cli
    assert exc.value.duenio["archivado_en"] is not None
    assert store.detalle(cli)["archivado_en"] is not None and store.listar() == ([], 0)


def _presupuesto_sin_vincular(conn_de_tenant, cid, nombre, doc_tipo=None, doc_nro="") -> int:
    conn = conn_de_tenant(cid)()
    with conn.cursor() as cur:
        cur.execute("INSERT INTO uc_factory.copiloto_presupuestos (cliente_id, numero, concepto, total, "
                    "receptor_nombre, receptor_doc_tipo, receptor_doc_nro) "
                    "VALUES (%s, 1, 'Trabajo', 10, %s, %s, %s) RETURNING id", (cid, nombre, doc_tipo, doc_nro))
        pid = cur.fetchone()[0]
    conn.close()
    return pid


def _cliente_ref(conn_de_tenant, cid, presupuesto: int) -> int:
    conn = conn_de_tenant(cid)()
    with conn.cursor() as cur:
        cur.execute("SELECT cliente_ref FROM uc_factory.copiloto_presupuestos WHERE cliente_id = %s "
                    "AND id = %s", (cid, presupuesto))
        ref = cur.fetchone()[0]
    conn.close()
    return ref


@necesita_pg
def test_E116_el_derivado_engancha_al_archivado_sin_recuperarlo_ni_crear_otro(conn_de_tenant, cuentas):
    a, _ = cuentas
    store = _store(conn_de_tenant, a)
    cli = _cliente(conn_de_tenant, a)
    store.archivar(cli, True)
    pid = _presupuesto_sin_vincular(conn_de_tenant, a, "Con documento", DOC_CUIT, CUIT)
    parte = store.derivar_clientes()
    assert parte["creados"] == 0 and parte["presupuestos_vinculados"] == 1
    assert _cliente_ref(conn_de_tenant, a, pid) == cli
    assert store.detalle(cli)["archivado_en"] is not None


@necesita_pg
def test_E116_con_homonimos_el_duenio_sigue_siendo_el_primero_aunque_este_archivado(conn_de_tenant, cuentas):
    a, _ = cuentas

    def sin_indices():
        """El orden no puede depender del plan: sin índices, el `UPDATE` deja la fila al final."""
        conn = conn_de_tenant(a)()
        with conn.cursor() as cur:
            cur.execute("SET enable_indexscan = off")
            cur.execute("SET enable_bitmapscan = off")
        return conn

    store = ClienteStore(sin_indices, a)
    primero = store.crear(nombre="Juan Pérez")["id"]
    store.crear(nombre="Juan Pérez", forzar=True)
    pid = _presupuesto_sin_vincular(conn_de_tenant, a, "Juan Pérez")
    store.derivar_clientes()
    store.archivar(primero, True)
    assert store.derivar_clientes()["presupuestos_vinculados"] == 0
    assert _cliente_ref(conn_de_tenant, a, pid) == primero
    with pytest.raises(ClienteDuplicado) as exc:
        store.crear(nombre="Juan Pérez")
    assert exc.value.duenio["id"] == primero


@necesita_pg
def test_E116_ADVERSARIAL_B_no_archiva_el_cliente_de_A(conn_de_tenant, tenants):
    a, b = tenants
    cli = _store(conn_de_tenant, a).crear(nombre="Secreto de A")["id"]
    assert _store(conn_de_tenant, b).archivar(cli, True) is None
    # con la conexión declarando la cuenta de A (RLS deja pasar), queda sólo el `WHERE cliente_id`
    assert ClienteStore(conn_de_tenant(a), b).archivar(cli, True) is None
    assert _store(conn_de_tenant, a).detalle(cli)["archivado_en"] is None


@necesita_pg
def test_E116_la_voz_no_encuentra_al_archivado(conn_de_tenant, tenants):
    a, _ = tenants
    store = _store(conn_de_tenant, a)
    cli = store.crear(nombre="Panadería Los Tilos")["id"]
    store.archivar(cli, True)
    for limit in (6, 2):      # los dos topes de `tool_catalog`: consultar y completar la factura
        assert store.listar(q="panaderia", limit=limit) == ([], 0)


# --- E1.20c: las listas por páginas ----------------------------------------------------------------

def _cartera_con_empates(store) -> None:
    """23 clientes: 8 homónimos y nombres con tildes, que quedan juntos al normalizar."""
    nombres = ["Ángela", "Angela", "Bruno", "Ñandú", "Óscar", "Zoe"] + [f"Cliente {i:02d}" for i in range(9)]
    for nombre in nombres:
        store.crear(nombre=nombre, forzar=True)
    for _ in range(8):
        store.crear(nombre="Juan Pérez", forzar=True)


def _bajar_cartera(store, **kw) -> tuple[list[int], list[int], set[int]]:
    """`(ids, largo de cada página, totales vistos)` siguiendo el cursor hasta el final."""
    ids, largos, totales, desde = [], [], set(), None
    for _ in range(20):
        pagina = store.pagina(limit=7, desde=desde, **kw)
        ids += [c["id"] for c in pagina["clientes"]]
        largos.append(len(pagina["clientes"]))
        totales.add(pagina["total"])
        if pagina["cursor"] is None:
            return ids, largos, totales
        desde = leer_cursor(pagina["cursor"], str)
    raise AssertionError("la lista no termina")


@necesita_pg
def test_E120c_la_cartera_se_baja_entera_sin_repetir(conn_de_tenant, tenants):
    a, _ = tenants
    store = ClienteStore(conn_de_tenant(a), a)
    assert store.pagina() == {"clientes": [], "total": 0, "cursor": None}
    _cartera_con_empates(store)
    enteros = [c["id"] for c in store.listar(limit=200)[0]]

    ids, largos, totales = _bajar_cartera(store)
    assert (largos, totales) == ([7, 7, 7, 2], {23})
    assert ids == enteros and len(set(ids)) == 23

    ids, largos, totales = _bajar_cartera(store, q="juan")
    assert (largos, totales) == ([7, 1], {23}) and len(set(ids)) == 8

    for cliente in enteros:
        store.archivar(cliente, True)
    ids, largos, totales = _bajar_cartera(store, archivados=True)
    assert (ids, largos, totales) == (enteros, [7, 7, 7, 2], {23})


def _historial_cargado(conn_de_tenant, cid) -> int:
    """23 de cada lista, con 8 empatados en la fecha. Una factura sin fecha de emisión."""
    cli = _cliente(conn_de_tenant, cid)
    ayer = hoy_del_negocio() - datetime.timedelta(days=1)
    cobros = CobroStore(conn_de_tenant(cid), cid)
    for i in range(23):
        dias = 5 if i < 8 else 10 + i
        fid = _factura(conn_de_tenant, cid, i + 1, "100", dias_atras=dias)
        cobros.registrar(fid, monto="10", fecha=ayer - datetime.timedelta(days=dias))
    conn = conn_de_tenant(cid)()
    with conn.cursor() as cur:
        for i in range(23):
            cur.execute("INSERT INTO uc_factory.copiloto_presupuestos (cliente_id, numero, fecha, total, "
                        "cliente_ref) VALUES (%s, %s, timestamptz '2026-03-01 12:00:00.123456+00' "
                        "- make_interval(days => %s), 1, %s)", (cid, i + 1, 0 if i < 8 else i, cli))
        cur.execute("UPDATE uc_factory.afip_comprobantes SET fecha_emision = NULL "
                    "WHERE cliente_id = %s AND nro = 23", (cid,))
    conn.close()
    return cli


@necesita_pg
def test_la_cartera_sale_por_nombre_sin_mirar_mayusculas_ni_tildes(conn_de_tenant, tenants):
    a, _ = tenants
    store = ClienteStore(conn_de_tenant(a), a)
    # Se dan de alta desordenados: el orden de alta (el de `id`) no es el de la lista ni su reverso.
    for nombre in ("Zapatería", "Álvarez", "bravo", "Élida", "alvarado", "FERRETERÍA", "Ezequiel", "Óscar",
                   "Bruno", "olga"):
        store.crear(nombre=nombre)
    esperado = ["alvarado", "Álvarez", "bravo", "Bruno", "Élida", "Ezequiel", "FERRETERÍA", "olga", "Óscar",
                "Zapatería"]
    assert [c["nombre"] for c in store.pagina()["clientes"]] == esperado
    paginas, desde = [], None
    while not paginas or desde:
        pagina = store.pagina(limit=3, desde=desde)
        paginas.append([c["nombre"] for c in pagina["clientes"]])
        desde = leer_cursor(pagina["cursor"], str) if pagina["cursor"] else None
    assert paginas == [esperado[i:i + 3] for i in range(0, 10, 3)]


@necesita_pg
def test_E120c_cada_lista_de_la_ficha_se_baja_hasta_lo_mas_viejo(conn_de_tenant, cuentas):
    a, _ = cuentas
    cli = _historial_cargado(conn_de_tenant, a)
    store = ClienteStore(conn_de_tenant(a), a)
    entera = store.historial(cli, limite=200)
    assert entera["cursores"] == {"presupuestos": None, "facturas": None, "cobros": None}

    primera = store.historial(cli, limite=7)
    assert primera["hay_mas"] == {"presupuestos": True, "facturas": True, "cobros": True}
    for seccion, tipo in SECCIONES_HISTORIAL.items():
        items, cursor = list(primera[seccion]), primera["cursores"][seccion]
        assert len(items) == 7 and cursor
        while cursor:
            pagina = store.historial_seccion(cli, seccion, limite=7, desde=leer_cursor(cursor, tipo))
            assert pagina["seccion"] == seccion and pagina["items"]
            items, cursor = items + pagina["items"], pagina["cursor"]
        assert items == entera[seccion], seccion
        assert len({i["id"] for i in items}) == len(items) == 23, seccion
    # la factura sin fecha de emisión se ubica por el día en que se registró (hoy): va primera
    assert entera["facturas"][0]["fecha"] is None


@necesita_pg
def test_E120c_justo_el_tope_sin_documento_homonimos_y_otra_cuenta(conn_de_tenant, cuentas):
    a, b = cuentas
    store = ClienteStore(conn_de_tenant(a), a)
    uno = _cliente(conn_de_tenant, a, "Juan Pérez", None, "")
    otro = store.crear(nombre="Juan Pérez", forzar=True)["id"]
    cobros = CobroStore(conn_de_tenant(a), a)
    cobros.registrar_suelto(monto="10", cliente_ref=uno)
    for i in range(7):
        _presupuesto(conn_de_tenant, a, uno, i + 1, "1", dias_atras=i)

    h = store.historial(uno, limite=7)
    assert (len(h["presupuestos"]), h["hay_mas"]["presupuestos"], h["cursores"]["presupuestos"]) == (7, False, None)
    assert store.historial_seccion(uno, "facturas") == {"seccion": "facturas", "items": [], "cursor": None}
    assert len(store.historial_seccion(uno, "cobros")["items"]) == 1
    assert store.historial_seccion(otro, "cobros")["items"] == []

    store.archivar(uno, True)
    assert len(store.historial_seccion(uno, "presupuestos")["items"]) == 7

    de_b = ClienteStore(conn_de_tenant(b), b)
    for seccion in SECCIONES_HISTORIAL:
        assert de_b.historial_seccion(uno, seccion) is None
    de_b.crear(nombre="Zulema")
    cursor_de_a = store.pagina(limit=1)["cursor"]
    assert [c["nombre"] for c in de_b.pagina(desde=leer_cursor(cursor_de_a, str))["clientes"]] == ["Zulema"]


@necesita_pg
def test_E120c_la_pagina_del_historial_no_depende_de_RLS(conn_de_tenant, cuentas):
    """Como `test_E115_ADVERSARIAL_el_filtro_por_cuenta…`: la ficha declara A y la lista declara B."""
    a, b = cuentas
    cli_a = _cliente(conn_de_tenant, a)
    _presupuesto(conn_de_tenant, b, cli_a, 1, "10")
    CobroStore(conn_de_tenant(b), b).registrar(_factura(conn_de_tenant, b, 1, "500"), monto="100")
    for seccion in SECCIONES_HISTORIAL:
        aperturas = iter([a])

        def conn_cruzada():
            return conn_de_tenant(next(aperturas, b))()

        assert ClienteStore(conn_cruzada, a).historial_seccion(cli_a, seccion)["items"] == [], seccion


@necesita_pg
def test_E138_lo_facturado_de_la_pagina_es_lo_del_resumen_de_cada_cliente(conn_de_tenant, cuentas):
    a, b = cuentas
    store = ClienteStore(conn_de_tenant(a), a)
    con_cuit = _cliente(conn_de_tenant, a, "A con CUIT")
    con_dni = _cliente(conn_de_tenant, a, "B con DNI", DOC_DNI, "30111222")
    otro_tipo = _cliente(conn_de_tenant, a, "C mismo número, otro tipo", DOC_CUIT, "11111111111")
    _cliente(conn_de_tenant, a, "D sin documento", None, "")
    _cliente(conn_de_tenant, a, "E sin comprobantes", DOC_DNI, "22222222")
    conn = conn_de_tenant(a)()
    with conn.cursor() as cur:     # `crear` saca los guiones y choca con el índice único: va por SQL
        cur.execute("INSERT INTO uc_factory.copiloto_clientes (cliente_id, nombre, nombre_normalizado, "
                    "doc_tipo, doc_nro, origen) VALUES (%s, 'F repetido', 'f repetido', %s, %s, 'manual')",
                    (a, DOC_CUIT, "20-11111111-2"))
    conn.close()
    _factura(conn_de_tenant, a, 1, "100")
    _factura(conn_de_tenant, a, 2, "50", doc_nro="20-11111111-2")
    _factura(conn_de_tenant, a, 1, "30", tipo_cbte=NC_C)
    _factura(conn_de_tenant, a, 3, "7", doc_tipo=DOC_DNI, doc_nro="30.111.222")
    _factura(conn_de_tenant, a, 4, "9", doc_tipo=DOC_DNI, doc_nro="11111111111")
    _factura(conn_de_tenant, b, 1, "999")
    _factura(conn_de_tenant, b, 2, "999", doc_tipo=DOC_DNI, doc_nro="30111222")

    filas = {c["id"]: c for c in store.pagina()["clientes"]}
    assert len(filas) == 6
    for cliente, fila in filas.items():
        resumen = store.resumen_operaciones(cliente)
        assert fila["comprobantes_cantidad"] == resumen["facturas"] + resumen["notas_credito"], fila["nombre"]
        assert fila["monto_facturado"] == resumen["facturado"], fila["nombre"]
    assert [filas[c]["monto_facturado"] for c in (con_cuit, con_dni, otro_tipo)] == ["120.00", "7.00", "0.00"]


@necesita_pg
def test_E138_los_comprobantes_se_leen_una_sola_vez(conn_de_tenant, cuentas):
    """`EXPLAIN ANALYZE` del SQL que ejecuta la función real, con 1 cliente y con 50."""
    a, _ = cuentas
    store = ClienteStore(conn_de_tenant(a), a)
    por_nombre = []
    for i in range(50):
        doc = f"{30000049 - i}"     # al revés que los nombres: ordenar por documento se nota
        por_nombre.append(store.crear(nombre=f"Cliente {i:02d}", doc_tipo=DOC_DNI, doc_nro=doc)["id"])
        _factura(conn_de_tenant, a, i + 1, "1", doc_tipo=DOC_DNI, doc_nro=doc)

    consultas: list[tuple] = []
    for limite in (1, 50):
        conn = conn_de_tenant(a)()
        espia = _Espia(conn)
        ClienteStore(lambda: contextlib.nullcontext(espia), a).pagina(limit=limite)
        sql, args = next(q for q in espia.log if "afip_comprobantes" in q[0])
        consultas.append((sql, args))
        with conn.cursor() as cur:
            # Un bitmap parte la condición en dos nodos: sin él, la cuenta está siempre en éste.
            cur.execute("SET enable_bitmapscan = off")
            cur.execute("EXPLAIN (ANALYZE, FORMAT JSON) " + sql, args)
            plan = cur.fetchone()[0]
            cur.execute("RESET enable_bitmapscan")
        conn.close()
        [nodo] = [n for n in _nodos(plan[0]["Plan"]) if n.get("Relation Name") == "afip_comprobantes"]
        assert nodo["Actual Loops"] == 1, limite
        propio = f"{nodo.get('Index Cond', '')} {nodo.get('Filter', '')}"
        assert a in propio, propio

    # sin nested loop el join reordena: el orden tiene que venir de la consulta y no del plan. Se compara
    # con el orden de alta y no con otra `pagina`: la conexión se reusa, y con ella lo que se le apagó.
    for (sql, args), limite in zip(consultas, (1, 50)):
        for apagado in (("enable_nestloop",), ("enable_nestloop", "enable_hashjoin")):
            conn = conn_de_tenant(a)()
            with conn.cursor() as cur:
                for opcion in apagado:
                    cur.execute(f"SET {opcion} = off")
                cur.execute(sql, args)
                ids = [r[0] for r in cur.fetchall()]
                for opcion in apagado:
                    cur.execute(f"RESET {opcion}")
                assert ids == por_nombre[:limite], (limite, apagado)
            conn.close()


@necesita_pg
def test_E09_la_lista_de_clientes_no_depende_de_RLS(conn_de_tenant, tenants):
    """RLS tapa un `WHERE cliente_id` que falte: con el store de B sobre la conexión de A, sólo el filtro
    de la consulta separa las cuentas."""
    a, b = tenants
    propio, cruzado = ClienteStore(conn_de_tenant(a), a), ClienteStore(conn_de_tenant(a), b)
    propio.crear(nombre="Activo de A")
    propio.archivar(propio.crear(nombre="Archivado de A")["id"], True)
    for archivados in (False, True):
        assert propio.pagina(archivados=archivados)["total"] == 1      # la conexión sí los ve
        assert cruzado.pagina(archivados=archivados) == {"clientes": [], "total": 0, "cursor": None}
