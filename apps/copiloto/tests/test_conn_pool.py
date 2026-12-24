"""C4 (auditoría lote C): el pool detrás de `conn_factory` (`conn_pool.py`).

Dos preguntas, dos tests -- ninguna se contesta leyendo el código:

1. ¿El reuso del pool puede filtrar el claim de RLS de un tenant al préstamo de OTRO? Es el riesgo
   que un PgBouncer en modo *transaction* sí tendría (ver el docstring de `conn_pool.py`) -- acá se
   fuerza el peor caso (`maxconn=1`, la MISMA conexión física reciclada) y se mide el claim real
   contra Postgres, no se asume que `declarar_en_conexion` alcanza.
2. ¿El pool efectivamente acota las conexiones reales bajo carga, con el patrón real de los ~57
   sitios que nunca llaman `.close()` (dependen del GC)? Se cuenta `pg_backend_pid()` bajo
   concurrencia, con un control positivo que muestra que SIN pool el mismo escenario abre un backend
   por hilo -- así el primer test no es vacuo."""
from __future__ import annotations

import json
import os
import threading
import time
import uuid

import psycopg2
import pytest

from conn_pool import pool_de_conexiones
from contexto_tenant import conexion_con_tenant, tenant

necesita_pg = pytest.mark.skipif(not os.environ.get("DATABASE_URL"),
                                 reason="requiere Postgres del VPS (DATABASE_URL)")


def _claim_actual(conn) -> dict:
    with conn.cursor() as cur:
        cur.execute("SELECT current_setting('request.jwt.claims', true)")
        crudo = cur.fetchone()[0]
    return json.loads(crudo) if crudo else {}


@necesita_pg
def test_ADVERSARIAL_prestamos_intercalados_de_dos_tenants_no_cruzan_el_claim():
    """`maxconn=1` fuerza que el segundo préstamo reuse la MISMA conexión física del primero -- el
    peor caso posible para una fuga. El primer préstamo se abandona sin `close()` explícito (como
    hacen ~57 sitios reales) y se fuerza la colecta antes de pedir el segundo, así el test ejercita
    el camino GC -> `__del__` -> `putconn`, no sólo el de `close()` a mano."""
    import gc

    db_url = os.environ["DATABASE_URL"]
    factory_cruda = pool_de_conexiones(db_url, minconn=1, maxconn=1)

    a, b = str(uuid.uuid4()), str(uuid.uuid4())

    with tenant(a):
        conn_a = conexion_con_tenant(factory_cruda)()
        claim_a = _claim_actual(conn_a)
    del conn_a
    gc.collect()  # dispara _ConexionPooleada.__del__ -> pool.putconn(); sin esto, maxconn=1 no cede

    with tenant(b):
        conn_b = conexion_con_tenant(factory_cruda)()
        claim_b = _claim_actual(conn_b)
    conn_b.close()

    assert claim_a["cliente_id"] == a
    assert claim_b["cliente_id"] == b
    assert claim_a != claim_b, "el préstamo de B leyó el claim que había dejado A -- fuga cross-tenant"


@necesita_pg
def test_ADVERSARIAL_prestamos_concurrentes_sin_close_no_superan_maxconn_backends_reales():
    """El patrón real de los ~57 sitios: piden `self._conn_factory()` y jamás llaman `.close()`.
    Bajo carga concurrente (20 hilos, `maxconn=3`), sin el `__del__` del proxy devolviendo la
    conexión al pool cada préstamo abriría un backend nuevo en Postgres -- acá se mide el PID real de
    backend de cada préstamo, no que el código "compile".

    Se cuentan los backends en uso A LA VEZ, que es lo que `maxconn` limita. Contar los distintos a lo
    largo de la corrida daba rojos falsos: el pool cierra lo que sobra de `minconn` al devolverlo y el
    préstamo siguiente abre otro, así que veía más de 3 sin que nunca hubiera más de 3 abiertos."""
    db_url = os.environ["DATABASE_URL"]
    maxconn = 3
    factory_cruda = pool_de_conexiones(db_url, minconn=1, maxconn=maxconn)
    tenant_id = str(uuid.uuid4())
    conn_factory = conexion_con_tenant(factory_cruda)

    en_uso: set[int] = set()
    maximo_a_la_vez = 0
    compartidos: list[int] = []
    lock = threading.Lock()
    errores: list[Exception] = []

    def prestamo() -> None:
        nonlocal maximo_a_la_vez
        try:
            with tenant(tenant_id):
                conn = conn_factory()
                with conn.cursor() as cur:
                    cur.execute("SELECT pg_backend_pid()")
                    pid = cur.fetchone()[0]
                with lock:
                    if pid in en_uso:
                        compartidos.append(pid)
                    en_uso.add(pid)
                    maximo_a_la_vez = max(maximo_a_la_vez, len(en_uso))
                time.sleep(0.02)  # solapa préstamos de verdad entre hilos, no una carrera de un tick
                with lock:
                    en_uso.discard(pid)  # antes de devolverla: después ya puede ser de otro
                # sin conn.close(): el mismo patrón que los ~57 sitios reales, el GC hace el resto
        except Exception as exc:  # noqa: BLE001
            with lock:
                errores.append(exc)

    hilos = [threading.Thread(target=prestamo) for _ in range(20)]
    for h in hilos:
        h.start()
    for h in hilos:
        h.join(timeout=15)

    assert not errores, f"préstamos fallaron bajo carga: {errores!r}"
    assert not compartidos, f"dos préstamos usaron el mismo backend a la vez: {compartidos}"
    assert 2 <= maximo_a_la_vez <= maxconn, (
        f"hubo {maximo_a_la_vez} backends de Postgres en uso a la vez con maxconn={maxconn} -- "
        "más: el pool no está acotando; menos de 2: los préstamos no se solaparon y el test no mide nada")


@necesita_pg
def test_control_positivo_sin_pool_cada_prestamo_concurrente_abre_su_propio_backend():
    """Control positivo del test anterior: el patrón VIEJO (`psycopg2.connect` directo por llamada,
    sin pool) bajo la MISMA carga abre un backend por hilo. Confirma que el test de arriba mide algo
    real -- si este control también diera `<= maxconn`, sería evidencia de que Postgres reusa
    backends por su cuenta y el test del pool sería vacuo."""
    db_url = os.environ["DATABASE_URL"]
    n_hilos = 8

    pids_vistos: set[int] = set()
    lock = threading.Lock()
    errores: list[Exception] = []

    def prestamo_crudo() -> None:
        try:
            conn = psycopg2.connect(db_url)
            conn.autocommit = True
            with conn.cursor() as cur:
                cur.execute("SELECT pg_backend_pid()")
                pid = cur.fetchone()[0]
            time.sleep(0.02)
            with lock:
                pids_vistos.add(pid)
            conn.close()
        except Exception as exc:  # noqa: BLE001
            with lock:
                errores.append(exc)

    hilos = [threading.Thread(target=prestamo_crudo) for _ in range(n_hilos)]
    for h in hilos:
        h.start()
    for h in hilos:
        h.join(timeout=15)

    assert not errores, f"conexiones crudas fallaron: {errores!r}"
    assert len(pids_vistos) == n_hilos, (
        f"se esperaban {n_hilos} backends distintos (uno por conexión cruda) y se vieron "
        f"{len(pids_vistos)} -- el control positivo no es válido, revisar el escenario")


# ── E1.54: las conexiones guardadas se reusan, y la que murió no hace fallar un pedido ──
def _pid(conn) -> int:
    with conn.cursor() as cur:
        cur.execute("SELECT pg_backend_pid()")
        return cur.fetchone()[0]


def _prestar_varias(factory, n: int) -> list[int]:
    """`n` préstamos a la vez, todos devueltos al salir."""
    conns = [factory() for _ in range(n)]
    pids = [_pid(c) for c in conns]
    for c in conns:
        c.close()
    return pids


def _matar(pids: list[int]) -> None:
    """Lo que ve el programa cuando la base se reinicia: el servidor corta cada conexión guardada."""
    conn = psycopg2.connect(os.environ["DATABASE_URL"])
    conn.autocommit = True
    with conn.cursor() as cur:
        cur.execute("SELECT bool_and(pg_terminate_backend(p)) FROM unnest(%s) p", (pids,))
        assert cur.fetchone()[0]
        for _ in range(100):
            cur.execute("SELECT count(*) FROM pg_stat_activity WHERE pid = ANY(%s)", (pids,))
            if cur.fetchone()[0] == 0:
                break
            time.sleep(0.02)
        else:
            raise AssertionError("el servidor no cortó las conexiones")
    conn.close()


@necesita_pg
def test_las_conexiones_guardadas_se_reusan_y_se_abren_recien_cuando_hacen_falta(monkeypatch):
    abiertas = []
    real = psycopg2.connect
    monkeypatch.setattr(psycopg2, "connect", lambda *a, **k: abiertas.append(1) or real(*a, **k))
    factory = pool_de_conexiones(os.environ["DATABASE_URL"], minconn=3, maxconn=3)
    assert len(abiertas) == 1

    primeras = _prestar_varias(factory, 3)
    for _ in range(5):
        assert set(_prestar_varias(factory, 3)) == set(primeras)
    assert len(abiertas) == 3


@necesita_pg
def test_ADVERSARIAL_si_la_base_corta_las_guardadas_ningun_pedido_falla_y_cada_uno_ve_su_cuenta():
    cruda = pool_de_conexiones(os.environ["DATABASE_URL"], minconn=4, maxconn=4)
    viejas = _prestar_varias(cruda, 4)
    _matar(viejas)

    factory = conexion_con_tenant(cruda)
    vistas, nuevas, conns = [], [], []
    for cid in ("a", "b", "c", "d"):
        with tenant(cid):
            conns.append(factory())
        vistas.append(_claim_actual(conns[-1])["cliente_id"])
        nuevas.append(_pid(conns[-1]))
    for c in conns:
        c.close()

    assert vistas == ["a", "b", "c", "d"]
    assert not set(nuevas) & set(viejas)
    assert set(_prestar_varias(cruda, 4)) == set(nuevas), "después del corte tiene que volver a guardarlas"


@necesita_pg
def test_con_la_base_caida_falla_al_momento_y_al_volver_anda_sin_perder_lugares(monkeypatch):
    factory = pool_de_conexiones(os.environ["DATABASE_URL"], minconn=2, maxconn=2, timeout=0.5)
    _matar(_prestar_varias(factory, 2))
    real = psycopg2.connect

    def caida(*_a, **_k):
        raise psycopg2.OperationalError("la base no contesta")

    monkeypatch.setattr(psycopg2, "connect", caida)
    for _ in range(5):                      # más veces que `maxconn`: si se perdiera un lugar, vencería la espera
        with pytest.raises(psycopg2.OperationalError):
            factory()
    monkeypatch.setattr(psycopg2, "connect", real)

    assert len(set(_prestar_varias(factory, 2))) == 2


@necesita_pg
def test_la_conexion_abierta_al_arrancar_tambien_se_comprueba():
    """Un programa con poco uso puede pasar horas entre el arranque y su primer pedido."""
    marca = f"arranque-{uuid.uuid4().hex[:8]}"
    url = os.environ["DATABASE_URL"]
    factory = pool_de_conexiones(f"{url}{'&' if '?' in url else '?'}application_name={marca}", minconn=2, maxconn=2)
    conn = psycopg2.connect(url)
    with conn, conn.cursor() as cur:
        cur.execute("SELECT pid FROM pg_stat_activity WHERE application_name = %s", (marca,))
        (inicial,), = cur.fetchall()
    conn.close()
    _matar([inicial])

    assert _prestar_varias(factory, 1) != [inicial]
