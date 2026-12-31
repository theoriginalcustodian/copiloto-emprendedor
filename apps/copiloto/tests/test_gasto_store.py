"""Idempotencia del alta de `GastoStore` contra Postgres real (contrato IDEM-gasto-duplica-plata).

Mismo patrón que la sección K-01 de `test_presupuesto_store.py`: un segundo "Guardar" sobre la
misma card (doble toque, reintento de red) no puede abrir un segundo registro financiero. El control
positivo es el propio test de dos claves DISTINTAS: si ese diera una sola fila, la deduplicación
estaría sobre-aplicando y el hallazgo sería el inverso (se pierden gastos reales).
"""
from __future__ import annotations

import datetime
import os
import uuid
from decimal import Decimal

import psycopg2.extensions
import pytest

import gasto_store
from gasto_store import GastoStore
from paginado import leer_cursor
from presupuesto_store import PresupuestoStore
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
            for t in ("copiloto_gastos", "copiloto_eventos", "copiloto_presupuesto_items",
                      "copiloto_presupuestos"):
                cur.execute(f"DELETE FROM uc_factory.{t} WHERE cliente_id = %s", (cid,))
        conn.close()


def _crear(store, **kw):
    return store.crear_idem(monto=Decimal("1500.00"), categoria="transporte",
                            descripcion="Nafta", **kw)


def _cuantos(conn_de_tenant, cid):
    conn = conn_de_tenant(cid)()
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM uc_factory.copiloto_gastos WHERE cliente_id = %s", (cid,))
        return cur.fetchone()[0]


@necesita_pg
def test_dos_crear_con_la_misma_idem_key_dejan_UN_registro(conn_de_tenant, tenants):
    a, _ = tenants
    store = GastoStore(conn_de_tenant(a), a)
    g1, rep1 = _crear(store, idem_key="clave-idem-1")
    g2, rep2 = _crear(store, idem_key="clave-idem-1")
    assert (rep1, rep2) == (False, True)
    assert g1["id"] == g2["id"]
    assert _cuantos(conn_de_tenant, a) == 1


@necesita_pg
def test_dos_claves_distintas_dejan_DOS_registros(conn_de_tenant, tenants):
    """Control positivo: si esto diera una sola fila, la deduplicación está sobre-aplicando."""
    a, _ = tenants
    store = GastoStore(conn_de_tenant(a), a)
    g1, rep1 = _crear(store, idem_key="clave-idem-a")
    g2, rep2 = _crear(store, idem_key="clave-idem-b")
    assert (rep1, rep2) == (False, False)
    assert g1["id"] != g2["id"]
    assert _cuantos(conn_de_tenant, a) == 2


@necesita_pg
def test_sin_idem_key_o_con_None_o_blanco_sigue_creando_una_fila_nueva(conn_de_tenant, tenants):
    a, _ = tenants
    store = GastoStore(conn_de_tenant(a), a)
    _crear(store); _crear(store, idem_key=None); _crear(store, idem_key="   ")
    assert _cuantos(conn_de_tenant, a) == 3


@necesita_pg
def test_carrera_dos_altas_concurrentes_misma_clave_dejan_UN_registro(conn_de_tenant, tenants):
    """La ventana SELECT→INSERT: sin el índice único parcial, las dos pasarían el SELECT vacío."""
    from concurrent.futures import ThreadPoolExecutor
    a, _ = tenants
    def alta(_):
        return _crear(GastoStore(conn_de_tenant(a), a), idem_key="clave-carrera")
    with ThreadPoolExecutor(max_workers=2) as ex:
        resultados = list(ex.map(alta, range(2)))
    assert _cuantos(conn_de_tenant, a) == 1
    assert len({r[0]["id"] for r in resultados}) == 1
    assert sorted(r[1] for r in resultados) == [False, True]


@necesita_pg
def test_la_misma_clave_en_otro_tenant_NO_colisiona_ni_devuelve_lo_ajeno(conn_de_tenant, tenants):
    """Adversarial barato: la clave es única POR tenant; B con la clave de A crea el suyo."""
    a, b = tenants
    ga, _ = _crear(GastoStore(conn_de_tenant(a), a), idem_key="clave-compartida")
    gb, rep = _crear(GastoStore(conn_de_tenant(b), b), idem_key="clave-compartida")
    assert rep is False and gb["id"] != ga["id"]
    assert GastoStore(conn_de_tenant(b), b).detalle(ga["id"]) is None


# --- corregir y borrar (E1.4) ---------------------------------------------------------------------

def _store(conn_de_tenant, cid):
    return GastoStore(conn_de_tenant(cid), cid)


def _eventos_de(conn_de_tenant, cid):
    conn = conn_de_tenant(cid)()
    with conn.cursor() as cur:
        cur.execute("SELECT evento FROM uc_factory.copiloto_eventos WHERE cliente_id = %s ORDER BY id",
                    (cid,))
        return [r[0] for r in cur.fetchall()]


@necesita_pg
def test_corregir_el_monto_cambia_detalle_lista_y_resumen(conn_de_tenant, tenants):
    a, _ = tenants
    store = _store(conn_de_tenant, a)
    g, _rep = _crear(store)
    corregido = store.corregir(g["id"], {"monto": Decimal("15000")})
    assert corregido["monto"] == "15000.00"
    assert corregido == store.detalle(g["id"])      # misma forma que el GET
    assert store.listar()[0][0]["monto"] == "15000.00"
    assert store.resumen()["total"] == "15000.00"


@necesita_pg
def test_corregir_la_fecha_mueve_el_gasto_de_mes(conn_de_tenant, tenants):
    a, _ = tenants
    store = _store(conn_de_tenant, a)
    g, _rep = _crear(store, fecha=datetime.date(2026, 3, 10))
    assert store.resumen("2026-03")["total"] == "1500.00"
    store.corregir(g["id"], {"fecha": datetime.date(2026, 4, 2)})
    assert store.resumen("2026-03")["total"] == "0.00"
    assert store.resumen("2026-04")["total"] == "1500.00"


@necesita_pg
def test_borrar_saca_el_gasto_y_la_segunda_vez_da_False(conn_de_tenant, tenants):
    a, _ = tenants
    store = _store(conn_de_tenant, a)
    g, _rep = _crear(store, fecha=datetime.date(2026, 3, 10))
    assert store.borrar(g["id"]) is True
    assert store.detalle(g["id"]) is None
    assert store.listar() == ([], 0)
    assert store.resumen("2026-03")["total"] == "0.00"
    assert store.borrar(g["id"]) is False
    assert store.corregir(g["id"], {"monto": Decimal("1")}) is None
    assert _eventos_de(conn_de_tenant, a) == ["creado", "borrado"]


@necesita_pg
def test_gasto_imputado_corregir_conserva_la_imputacion_y_borrar_lo_saca_del_margen(
        conn_de_tenant, tenants):
    a, _ = tenants
    cf = conn_de_tenant(a)
    store = GastoStore(cf, a)
    presu = PresupuestoStore(cf, a).crear(
        concepto="Flete", receptor={"nombre": "Panadería"},
        items=[{"descripcion": "flete", "cantidad": Decimal(1), "precio_unitario": Decimal("5000")}])
    trabajo = TrabajoStore(cf, a)
    g, _rep = _crear(store)
    trabajo.imputar(g["id"], "presupuesto", presu["id"])
    antes = trabajo.margen("presupuesto", presu["id"])
    corregido = store.corregir(g["id"], {"monto": Decimal("2000")})
    assert corregido["imputacion"]["presupuesto_ref"] == presu["id"]
    assert corregido["imputacion"]["etiqueta"]
    despues = trabajo.margen("presupuesto", presu["id"])
    assert Decimal(antes["margen"]) - Decimal(despues["margen"]) == Decimal("500")
    assert store.borrar(g["id"]) is True
    sin = trabajo.margen("presupuesto", presu["id"])
    assert sin["gastos_imputados"] == 0 and Decimal(sin["gastado"]) == 0


@necesita_pg
def test_otra_cuenta_no_puede_corregir_ni_borrar(conn_de_tenant, tenants):
    a, b = tenants
    de_a = _store(conn_de_tenant, a)
    g, _rep = _crear(de_a)
    fila = de_a.detalle(g["id"])
    ajeno = _store(conn_de_tenant, b)
    assert ajeno.corregir(g["id"], {"monto": Decimal("1")}) is None
    assert ajeno.borrar(g["id"]) is False
    assert de_a.detalle(g["id"]) == fila
    assert _eventos_de(conn_de_tenant, a) == ["creado"]
    assert _eventos_de(conn_de_tenant, b) == []


@necesita_pg
def test_el_filtro_explicito_aisla_aunque_la_conexion_sea_la_del_dueno(conn_de_tenant, tenants):
    """RLS tapa la falta del filtro: acá la conexión declara el tenant de A y el store dice ser B, así
    que la única barrera que puede frenarlo es el `cliente_id = %s` del SQL."""
    a, b = tenants
    g, _rep = _crear(_store(conn_de_tenant, a))
    cruzado = GastoStore(conn_de_tenant(a), b)
    assert cruzado.corregir(g["id"], {"monto": Decimal("1")}) is None
    assert cruzado.borrar(g["id"]) is False
    assert _store(conn_de_tenant, a).detalle(g["id"])["monto"] == "1500.00"


@necesita_pg
@pytest.mark.parametrize("operacion", ["corregir", "borrar"])
def test_si_falla_el_evento_se_deshace_la_operacion(conn_de_tenant, tenants, monkeypatch, operacion):
    a, _ = tenants
    store = _store(conn_de_tenant, a)
    g, _rep = _crear(store)
    fila = store.detalle(g["id"])

    def revienta(*_a, **_kw):
        raise RuntimeError("sin log")

    monkeypatch.setattr(gasto_store, "registrar_evento", revienta)
    with pytest.raises(RuntimeError):
        if operacion == "corregir":
            store.corregir(g["id"], {"monto": Decimal("1")})
        else:
            store.borrar(g["id"])
    assert store.detalle(g["id"]) == fila


@necesita_pg
def test_dos_correcciones_iguales_a_la_vez_dejan_UN_evento(conn_de_tenant, tenants):
    from concurrent.futures import ThreadPoolExecutor
    a, _ = tenants
    g, _rep = _crear(_store(conn_de_tenant, a))
    with ThreadPoolExecutor(max_workers=2) as ex:
        list(ex.map(lambda _: _store(conn_de_tenant, a).corregir(g["id"], {"monto": Decimal("7")}),
                    range(2)))
    assert _eventos_de(conn_de_tenant, a) == ["creado", "corregido"]


@necesita_pg
def test_cada_sentencia_sobre_gastos_filtra_por_cuenta(conn_de_tenant, tenants):
    """El UPDATE va detrás de un SELECT que ya filtra, así que sacarle el `cliente_id` no cambia
    ningún resultado: sólo se ve mirando el SQL. Es la segunda barrera y no puede irse en silencio."""
    a, _ = tenants
    g, _rep = _crear(_store(conn_de_tenant, a))
    vistas = []

    class Espia(psycopg2.extensions.cursor):
        def execute(self, sql, params=None):
            vistas.append(" ".join(sql.split()))
            return super().execute(sql, params)

    def factory():
        conn = conn_de_tenant(a)()
        conn.cursor_factory = Espia
        return conn

    store = GastoStore(factory, a)
    store.corregir(g["id"], {"monto": Decimal("2")})
    store.borrar(g["id"])
    sobre_gastos = [s for s in vistas if "uc_factory.copiloto_gastos" in s]
    assert {s.split()[0] for s in sobre_gastos} == {"SELECT", "UPDATE", "DELETE"}
    assert all("WHERE cliente_id = %s AND id = %s" in s for s in sobre_gastos), sobre_gastos


# --- E1.20a: paginado -----------------------------------------------------------

def _veintitres(store):
    """23 gastos; los 8 del medio comparten fecha."""
    for n in range(23):
        dia = 10 if 8 <= n < 16 else n + 1
        store.crear(monto=Decimal("100.00"), categoria="otros",
                    fecha=datetime.date(2026, 1, dia))


def _recorrer(store, limit):
    paginas, desde = [], None
    for _ in range(30):
        pagina = store.pagina(limit=limit, desde=desde)
        paginas.append(pagina)
        desde = leer_cursor(pagina["cursor"], datetime.date)
        if desde is None:
            return paginas
    raise AssertionError("el cursor no termina")


@necesita_pg
def test_las_paginas_llegan_al_primero_sin_repetir_y_en_orden(conn_de_tenant, tenants):
    a, _ = tenants
    store = GastoStore(conn_de_tenant(a), a)
    _veintitres(store)
    paginas = _recorrer(store, 7)
    assert [len(p["gastos"]) for p in paginas] == [7, 7, 7, 2]
    ids = [g["id"] for p in paginas for g in p["gastos"]]
    assert len(set(ids)) == 23
    assert ids == [g["id"] for g in store.listar(limit=200)[0]]
    assert {p["total"] for p in paginas} == {23}
    assert paginas[-1]["cursor"] is None


@necesita_pg
def test_un_alta_entre_dos_paginas_no_repite_ni_saltea(conn_de_tenant, tenants):
    a, _ = tenants
    store = GastoStore(conn_de_tenant(a), a)
    _veintitres(store)
    antes = [g["id"] for g in store.listar(limit=200)[0]]
    primera = store.pagina(limit=7)
    store.crear(monto=Decimal("1.00"), categoria="otros", fecha=datetime.date(2026, 2, 1))
    segunda = store.pagina(limit=7, desde=leer_cursor(primera["cursor"], datetime.date))
    assert [g["id"] for g in segunda["gastos"]] == antes[7:14]


@necesita_pg
def test_ADVERSARIAL_el_cursor_de_A_no_le_muestra_a_B_nada_de_A(conn_de_tenant, tenants):
    a, b = tenants
    de_a, de_b = GastoStore(conn_de_tenant(a), a), GastoStore(conn_de_tenant(b), b)
    viejo_de_b = de_b.crear(monto=Decimal("1.00"), categoria="otros",
                            fecha=datetime.date(2025, 1, 1))
    _veintitres(de_a)
    cursor_de_a = de_a.pagina(limit=7)["cursor"]
    pagina = de_b.pagina(limit=7, desde=leer_cursor(cursor_de_a, datetime.date))
    assert [g["id"] for g in pagina["gastos"]] == [viejo_de_b["id"]]
    assert pagina["total"] == 1
    # Sin la ayuda de RLS: sobre una conexión que SÍ ve las filas de A, el store de B sólo puede
    # aislarlas con su propio `WHERE cliente_id`.
    cruzado = GastoStore(conn_de_tenant(a), b).pagina(limit=7)
    assert cruzado["gastos"] == [] and cruzado["total"] == 0


# --- E1.167: gasto parecido ---

@necesita_pg
def test_posible_duplicado_por_proveedor_fecha_y_reintento(conn_de_tenant, tenants):
    a, _ = tenants
    store = _store(conn_de_tenant, a)
    hoy = gasto_store.hoy_del_negocio()
    antes = hoy - datetime.timedelta(days=30)
    g, _rep = _crear(store, proveedor="Sur", fecha=hoy, idem_key="k-dup")

    def busca(**kw):
        kw = {"monto": Decimal("1500.00"), "proveedor": "", "fecha": antes, **kw}
        r = store.posible_duplicado(**kw)
        return r and r["id"]

    assert busca() == g["id"]                                  # sin proveedor en uno
    assert busca(proveedor="SUR") == g["id"]                   # mismo proveedor
    assert busca(proveedor="Norte", fecha=hoy) == g["id"]      # misma fecha
    assert busca(proveedor="Norte") is None
    assert busca(monto=Decimal("1500.01")) is None
    assert busca(idem_key="k-dup") is None                     # reintento: no se frena a sí mismo


@necesita_pg
def test_ADVERSARIAL_el_parecido_no_mira_otra_cuenta_ni_sin_RLS(conn_de_tenant, tenants):
    """La conexión declara el tenant de A y el store dice ser B: sólo lo frena el `cliente_id = %s`."""
    a, b = tenants
    _crear(_store(conn_de_tenant, a))
    cruzado = GastoStore(conn_de_tenant(a), b)
    assert cruzado.posible_duplicado(monto=Decimal("1500.00")) is None


@necesita_pg
def test_posible_duplicado_mira_solo_los_ultimos_5_dias(conn_de_tenant, tenants):
    a, _ = tenants
    store = _store(conn_de_tenant, a)
    g, _rep = _crear(store)
    conn = conn_de_tenant(a)()
    with conn.cursor() as cur:
        for dias, hay in ((4, True), (6, False)):
            cur.execute("UPDATE uc_factory.copiloto_gastos SET created_at = now() - make_interval(days => %s) "
                        "WHERE cliente_id = %s AND id = %s", (dias, a, g["id"]))
            assert bool(store.posible_duplicado(monto=Decimal("1500.00"))) is hay, dias
    conn.close()
