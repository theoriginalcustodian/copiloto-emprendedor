"""E1.18 — los índices de las consultas más frecuentes existen y el plan los usa.

El SQL del `EXPLAIN` es el que ejecuta la función real (se captura de su cursor), no una copia. Las
filas se cargan dentro de una transacción que se deshace al final: no queda nada en la base.
"""
import json
import os
import uuid

import psycopg2
import pytest

from admin_uso import resumen_uso
from contexto_tenant import declarar_en_conexion, tenant
from grafo_sync_activities import _leer_alta, _leer_eventos_nuevos
from provision import provision
from reply_store import read_replies

necesita_pg = pytest.mark.skipif(not os.environ.get("DATABASE_URL"),
                                 reason="requiere Postgres (DATABASE_URL)")

# nombre → firma del contrato (tabla, columnas EN ORDEN y predicado), como la devuelve `indexdef`
INDICES = {
    "copiloto_web_replies_sesion_ix":
        "copiloto_web_replies USING btree (cliente_id, session_id, id)",
    "copiloto_eventos_tenant_ix":
        "copiloto_eventos USING btree (cliente_id, id)",
    "copiloto_eventos_alta_ix":
        "copiloto_eventos USING btree (cliente_id, entidad_tipo, entidad_id, id) "
        "WHERE (evento = 'creado'::text)",
    "copiloto_metering_fecha_ix":
        "copiloto_metering USING btree (created_at)",
}
CUENTAS = 50
FILAS = 5000
SESION = "sesion-compartida"   # el MISMO session_id en todas las cuentas (caso borde)


class _Cursor:
    def __init__(self, cur, log):
        self._cur, self._log = cur, log

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self._cur.close()

    def execute(self, sql, args=None):
        self._log.append((sql, args))
        return self._cur.execute(sql, args)

    def __getattr__(self, name):
        return getattr(self._cur, name)


class _Espia:
    """La conexión del test, registrando lo que ejecuta la función real. `close()` no cierra."""

    def __init__(self, conn):
        self.conn, self.log = conn, []

    def cursor(self):
        return _Cursor(self.conn.cursor(), self.log)

    def close(self):
        pass


def _como(conn, cliente_id):
    with tenant(cliente_id):
        declarar_en_conexion(conn)


@pytest.fixture(scope="module")
def provisionada():
    c = psycopg2.connect(os.environ["DATABASE_URL"])
    c.autocommit = True
    provision(c)
    provision(c)
    yield c
    c.close()


@pytest.fixture(scope="module")
def datos(provisionada):
    """5.000 filas por tabla, repartidas en 50 cuentas, intercaladas. Se deshace al terminar."""
    conn = psycopg2.connect(os.environ["DATABASE_URL"])
    cuentas = [str(uuid.uuid4()) for _ in range(CUENTAS)]
    replies: dict[str, list[int]] = {c: [] for c in cuentas}
    with conn.cursor() as cur:
        por_cuenta = FILAS // CUENTAS
        for vuelta in range(2):
            for cid in cuentas:
                _como(conn, cid)
                cur.execute(
                    "INSERT INTO uc_factory.copiloto_web_replies (cliente_id, session_id, reply_text) "
                    "SELECT %s, %s, 'r' || g FROM generate_series(1, %s) g RETURNING id",
                    (cid, SESION, por_cuenta // 2))
                replies[cid] += sorted(r[0] for r in cur.fetchall())
                cur.execute(
                    "INSERT INTO uc_factory.copiloto_eventos "
                    "(cliente_id, entidad_tipo, entidad_id, evento, ocurrido_en, created_at) "
                    "SELECT %s, 'cobro', ((g + %s) / 2)::text, "
                    "CASE WHEN g %% 2 = 0 THEN 'creado' ELSE 'editado' END, now(), "
                    "now() - interval '5 minutes' "
                    "FROM generate_series(1, %s) g",
                    (cid, vuelta * 100, por_cuenta // 2))
                # una fila de cada 50 cae dentro de la ventana de 24 horas
                cur.execute(
                    "INSERT INTO uc_factory.copiloto_metering "
                    "(cliente_id, session_id, model, tokens, created_at) "
                    "SELECT %s, %s, 'm', 1, now() - CASE WHEN g %% 50 = 0 THEN interval '1 hour' "
                    "ELSE interval '30 days' END FROM generate_series(1, %s) g",
                    (cid, SESION, por_cuenta // 2))
        for tabla in ("copiloto_web_replies", "copiloto_eventos", "copiloto_metering"):
            cur.execute(f"ANALYZE uc_factory.{tabla}")
    yield conn, cuentas, replies
    conn.rollback()
    conn.close()


def _nodos(plan):
    yield plan
    for hijo in plan.get("Plans", []):
        yield from _nodos(hijo)


def _plan(conn, sql, args):
    with conn.cursor() as cur:
        cur.execute("SET LOCAL enable_seqscan = off")
        cur.execute("EXPLAIN (FORMAT JSON) " + sql, args)
        crudo = cur.fetchone()[0]
    crudo = json.loads(crudo) if isinstance(crudo, str) else crudo
    return list(_nodos(crudo[0]["Plan"]))


def _exige(conn, sql, args, indice, columnas, sin_filtro=()):
    """`columnas` van en el `Index Cond`; `sin_filtro` las resuelve el predicado del índice parcial."""
    nodos = _plan(conn, sql, args)
    usados = [n for n in nodos if n.get("Index Name") == indice]
    assert usados, f"el plan no usa {indice}: {nodos}"
    cond = usados[0].get("Index Cond", "")
    for col in columnas:
        assert col in cond, f"{col} no está en Index Cond ({cond!r})"
        for n in nodos:
            # la policy RLS repite `cliente_id = auth.jwt()…` como filtro propio: no es de la consulta
            filtro = n.get("Filter", "")
            if col == "cliente_id" and "jwt" in filtro:
                continue
            assert col not in filtro, f"{col} quedó en Filter: {filtro!r}"
    for col in sin_filtro:
        assert not [n for n in nodos if col in n.get("Filter", "")], f"{col} quedó en Filter: {nodos}"


@necesita_pg
def test_los_cuatro_indices_existen_una_vez(provisionada):
    with provisionada.cursor() as cur:
        cur.execute("SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'uc_factory' "
                    "AND indexname = ANY(%s)", (list(INDICES),))
        filas = cur.fetchall()
    # el orden de las columnas se comprueba acá: el plan las muestra en `Index Cond` en cualquier orden
    assert sorted(filas) == sorted(
        (nombre, f"CREATE INDEX {nombre} ON uc_factory.{firma}") for nombre, firma in INDICES.items())


@necesita_pg
def test_plan_y_resultado_de_read_replies(datos):
    conn, cuentas, replies = datos
    _como(conn, cuentas[0])
    espia = _Espia(conn)

    filas = read_replies(lambda: espia, cuentas[0], SESION, 0)

    assert [f["id"] for f in filas] == replies[cuentas[0]]
    _exige(conn, *espia.log[-1], "copiloto_web_replies_sesion_ix", ("cliente_id", "session_id", "id >"))


@necesita_pg
def test_casos_borde_y_aislamiento_de_replies(datos):
    conn, cuentas, replies = datos
    _como(conn, cuentas[1])
    espia = _Espia(conn)

    # mismo session_id en dos cuentas: cada una ve sólo lo suyo
    ids = [f["id"] for f in read_replies(lambda: espia, cuentas[1], SESION, 0)]
    assert ids == replies[cuentas[1]]
    assert not set(ids) & set(replies[cuentas[0]])
    assert read_replies(lambda: espia, cuentas[1], "sin-respuestas", 0) == []
    assert read_replies(lambda: espia, cuentas[1], SESION, ids[-1] + 1_000_000) == []
    nueva = str(uuid.uuid4())   # cuenta sin ninguna fila
    _como(conn, nueva)
    assert read_replies(lambda: espia, nueva, SESION, 0) == []
    assert _leer_eventos_nuevos(lambda: espia, nueva, 0) == ([], False)
    assert _leer_alta(lambda: espia, nueva, "cobro", "1") is None


@necesita_pg
def test_plan_y_resultado_de_eventos_nuevos(datos):
    conn, cuentas, _ = datos
    _como(conn, cuentas[0])
    espia = _Espia(conn)

    eventos, _quedan = _leer_eventos_nuevos(lambda: espia, cuentas[0], 0)

    ordenes = [e.orden for e in eventos]
    assert len(ordenes) == FILAS // CUENTAS and ordenes == sorted(ordenes)
    _exige(conn, *espia.log[-1], "copiloto_eventos_tenant_ix", ("cliente_id", "id >"))


@necesita_pg
def test_plan_y_resultado_del_alta(datos):
    conn, cuentas, _ = datos
    _como(conn, cuentas[0])
    espia = _Espia(conn)

    alta = _leer_alta(lambda: espia, cuentas[0], "cobro", "3")

    assert alta is not None and (alta.evento, alta.entidad_id) == ("creado", "3")
    _exige(conn, *espia.log[-1], "copiloto_eventos_alta_ix",
           ("cliente_id", "entidad_tipo", "entidad_id"), sin_filtro=("evento",))
    with conn.cursor() as cur:
        cur.execute("SELECT min(id) FROM uc_factory.copiloto_eventos WHERE cliente_id = %s "
                    "AND entidad_id = '3' AND evento = 'creado'", (cuentas[0],))
        assert alta.orden == cur.fetchone()[0]


@necesita_pg
def test_plan_del_resumen_de_uso(datos):
    conn, cuentas, _ = datos
    _como(conn, cuentas[0])
    espia = _Espia(conn)

    resumen_uso(lambda: espia, horas=24)

    assert len(espia.log) == 3
    for sql, args in espia.log:
        _exige(conn, sql, args, "copiloto_metering_fecha_ix", ("created_at",))
