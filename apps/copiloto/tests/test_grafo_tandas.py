"""E1.24a (#78) — la memoria del negocio lee de a tandas, sin perder novedades.

Dos niveles: `sincronizar_tenant` contra Postgres (con Graphity simulado) y `GrafoSyncWorkflow` contra
un Temporal de verdad, con la activity simulada.
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import uuid

import httpx
import psycopg2
import pytest
from temporalio import activity
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

import grafo_sync_activities as sync
from contexto_tenant import declarar_en_conexion, tenant
from grafo_sync_workflow import MAX_VUELTAS, GrafoSyncWorkflow
from graphity_structured_client import GraphityStructuredClient
from provision import provision

necesita_pg = pytest.mark.skipif(not os.environ.get("DATABASE_URL"),
                                 reason="requiere Postgres (DATABASE_URL)")


def _conectar(*, autocommit=True):
    conn = psycopg2.connect(os.environ["DATABASE_URL"])
    conn.autocommit = autocommit
    return conn


@pytest.fixture(scope="module")
def provisionada():
    conn = _conectar()
    provision(conn)
    yield conn
    conn.close()


@pytest.fixture
def cuentas(provisionada):
    """`cuentas()` → una cuenta nueva; al terminar se borra lo que se haya escrito para ella."""
    creadas = []

    def nueva():
        creadas.append(str(uuid.uuid4()))
        return creadas[-1]

    yield nueva
    for cid in creadas:
        with tenant(cid), provisionada.cursor() as cur:
            declarar_en_conexion(provisionada)
            for tabla in ("copiloto_eventos", "copiloto_grafo_cursor", "copiloto_grafo_vigencia"):
                cur.execute(f"DELETE FROM uc_factory.{tabla} WHERE cliente_id=%s", (cid,))


def _sql(conn, cid, sql, args=()):
    with tenant(cid):
        declarar_en_conexion(conn)
        with conn.cursor() as cur:
            cur.execute(sql, args)
            return cur.fetchall() if cur.description else None


def _escribir(conn, cid, entidad_id, *, hace="5 minutes", estado=None) -> int:
    """Una novedad: un gasto nuevo, o (con `estado`) un cambio de estado de un presupuesto."""
    tipo, evento, campo = ("gasto", "creado", None) if estado is None \
        else ("presupuesto", "creado" if estado == "pendiente" else "estado_cambiado", "estado")
    datos = {"monto": "10.00", "categoria": "otros", "proveedor": "", "medio_pago": "",
             "origen": "manual"} if estado is None else {}
    return _sql(conn, cid,
                "INSERT INTO uc_factory.copiloto_eventos (cliente_id, entidad_tipo, entidad_id, "
                "evento, campo, valor_a, datos, ocurrido_en, created_at) VALUES "
                "(%s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, now(), now() - %s::interval) RETURNING id",
                (cid, tipo, entidad_id, evento, campo,
                 None if estado is None else json.dumps(estado), json.dumps(datos), hace))[0][0]


def _escribir_gastos(conn, cid, cantidad, *, desde=0):
    for n in range(desde, desde + cantidad):
        _escribir(conn, cid, f"ev-{n}x")


class _Grafo:
    """Graphity simulado: guarda lo posteado y lo invalidado; `falla=True` rechaza las escrituras."""

    def __init__(self):
        self.posts, self.invalidadas, self.falla = [], [], False
        http = httpx.Client(transport=httpx.MockTransport(self._atender), timeout=5.0)
        self.client = GraphityStructuredClient(base_url="https://graphity.test", api_key="gphy_test",
                                               client=http, sleep=lambda _s: None)

    def _atender(self, req):
        if req.method == "PUT" and req.url.path == "/api/v2/entity-types":
            return httpx.Response(200, json={"success": True})
        if req.method == "POST" and req.url.path == "/api/v2/graph/structured":
            if self.falla:
                return httpx.Response(422, json={"detail": "no"})
            self.posts.append(json.loads(req.content))
            return httpx.Response(202, json={"migration_id": f"mig_{len(self.posts)}"})
        if req.method == "GET" and req.url.path.startswith("/api/v2/graph/structured/mig_"):
            return httpx.Response(200, json={"status": "completed", "totals": {"failed": 0}})
        if req.method == "PATCH" and req.url.path.startswith("/api/v2/graph/edge/"):
            self.invalidadas.append(req.url.path.rsplit("/", 1)[-1])
            return httpx.Response(200, json={})
        raise AssertionError(f"request no esperado: {req.method} {req.url.path}")

    def gastos_escritos(self) -> set[int]:
        return {int(n) for n in re.findall(r"ev-(\d+)x", json.dumps(self.posts))}


def _sincronizar(cid, grafo):
    return sync.sincronizar_tenant(_conectar, cid, negocio_nombre="Mi Negocio", client=grafo.client)


def _cursor(conn, cid) -> int:
    filas = _sql(conn, cid, "SELECT ultimo_evento_id FROM uc_factory.copiloto_grafo_cursor "
                            "WHERE cliente_id=%s", (cid,))
    return filas[0][0] if filas else 0


def _por_tanda(cid, grafo):
    """Sincroniza una vez y devuelve el resultado y los gastos que escribió esa llamada."""
    antes = grafo.gastos_escritos()
    resultado = _sincronizar(cid, grafo)
    return resultado, grafo.gastos_escritos() - antes


@necesita_pg
def test_450_novedades_viejas_salen_en_tres_tandas_sin_repetir_ni_faltar(provisionada, cuentas):
    cid, grafo = cuentas(), _Grafo()
    _escribir_gastos(provisionada, cid, 450)

    tandas = [_por_tanda(cid, grafo) for _ in range(3)]

    assert [(r["sincronizados"], r["quedan"]) for r, _ in tandas] == [
        (200, True), (200, True), (50, False)]
    assert [nuevos for _, nuevos in tandas] == [set(range(200)), set(range(200, 400)),
                                                set(range(400, 450))]


@necesita_pg
def test_exactamente_una_tanda_pide_otra_que_no_trae_nada(provisionada, cuentas):
    cid, grafo = cuentas(), _Grafo()
    _escribir_gastos(provisionada, cid, sync.LOTE_EVENTOS)

    primera, segunda = _sincronizar(cid, grafo), _sincronizar(cid, grafo)

    assert (primera["sincronizados"], primera["quedan"]) == (200, True)
    assert (segunda["sincronizados"], segunda["quedan"]) == (0, False)


@necesita_pg
def test_dos_escrituras_cruzadas_no_saltean_la_que_confirma_tarde(provisionada, cuentas):
    cid, grafo = cuentas(), _Grafo()
    lenta = _conectar(autocommit=False)
    try:
        primero = _escribir(lenta, cid, "ev-1x", hace="0 seconds")   # escrita, sin confirmar
        segundo = _escribir(provisionada, cid, "ev-2x", hace="0 seconds")
        assert primero < segundo

        assert _sincronizar(cid, grafo) == {"sincronizados": 0, "cursor": 0, "quedan": False}
        assert _cursor(provisionada, cid) == 0

        lenta.commit()
    finally:
        lenta.close()
    _sql(provisionada, cid, "UPDATE uc_factory.copiloto_eventos "
         "SET created_at = now() - interval '2 minutes' WHERE cliente_id=%s", (cid,))

    resultado = _sincronizar(cid, grafo)

    assert (resultado["sincronizados"], resultado["cursor"]) == (2, segundo)
    assert grafo.gastos_escritos() == {1, 2}


@necesita_pg
def test_se_corta_en_la_primera_reciente_aunque_despues_haya_viejas(provisionada, cuentas):
    cid, grafo = cuentas(), _Grafo()
    vieja = _escribir(provisionada, cid, "ev-1x")
    _escribir(provisionada, cid, "ev-2x", hace="0 seconds")
    _escribir(provisionada, cid, "ev-3x")

    resultado = _sincronizar(cid, grafo)

    assert (resultado["sincronizados"], resultado["cursor"], resultado["quedan"]) == (1, vieja, False)
    assert grafo.gastos_escritos() == {1}


@necesita_pg
def test_si_falla_la_segunda_tanda_la_siguiente_retoma_ahi(provisionada, cuentas):
    cid, grafo = cuentas(), _Grafo()
    _escribir_gastos(provisionada, cid, 250)
    primera = _sincronizar(cid, grafo)

    grafo.falla = True
    with pytest.raises(Exception):
        _sincronizar(cid, grafo)
    assert _cursor(provisionada, cid) == primera["cursor"]

    grafo.falla = False
    resultado, nuevos = _por_tanda(cid, grafo)
    assert resultado["sincronizados"] == 50
    assert nuevos == set(range(200, 250))


@necesita_pg
def test_un_cambio_de_estado_partido_entre_dos_tandas_invalida_el_primero(provisionada, cuentas):
    cid, grafo = cuentas(), _Grafo()
    _escribir(provisionada, cid, "225", estado="pendiente")
    _escribir_gastos(provisionada, cid, sync.LOTE_EVENTOS - 1)
    _escribir(provisionada, cid, "225", estado="aprobado")

    assert _sincronizar(cid, grafo)["quedan"] is True
    (vigente,) = _sql(provisionada, cid,
                      "SELECT ultimo_edge_uuid FROM uc_factory.copiloto_grafo_vigencia "
                      "WHERE cliente_id=%s", (cid,))[0]
    assert grafo.invalidadas == []

    assert _sincronizar(cid, grafo)["sincronizados"] == 1
    assert grafo.invalidadas == [vigente]


@necesita_pg
def test_hostil_dos_cuentas_intercaladas_cada_una_procesa_solo_lo_suyo(provisionada, cuentas):
    a, b = cuentas(), cuentas()
    for n in range(6):
        _escribir(provisionada, a if n % 2 == 0 else b, f"ev-{n}x")
    grafo_a, grafo_b = _Grafo(), _Grafo()

    resultado_a, resultado_b = _sincronizar(a, grafo_a), _sincronizar(b, grafo_b)

    assert (resultado_a["sincronizados"], resultado_b["sincronizados"]) == (3, 3)
    assert grafo_a.gastos_escritos() == {0, 2, 4}
    assert grafo_b.gastos_escritos() == {1, 3, 5}


# --- Temporal de verdad ---------------------------------------------------------------------

def _correr_workflow(respuesta):
    """Corre `GrafoSyncWorkflow` con una activity simulada: `respuesta(n)` es lo que da la llamada n.

    Con tope: un error de código dentro del workflow no lo termina, se reintenta sin fin."""
    llamadas = []

    @activity.defn(name="sincronizar_grafo_negocio")
    async def simulada(cliente_id: str) -> dict:
        llamadas.append(cliente_id)
        return respuesta(len(llamadas))

    async def caso():
        async with await WorkflowEnvironment.start_local() as env:
            cola = f"grafo-{uuid.uuid4()}"
            async with Worker(env.client, task_queue=cola, workflows=[GrafoSyncWorkflow],
                              activities=[simulada]):
                return await asyncio.wait_for(
                    env.client.execute_workflow(GrafoSyncWorkflow.run, "c1",
                                                id=f"grafo-{uuid.uuid4()}", task_queue=cola),
                    timeout=30)

    return asyncio.run(caso()), llamadas


def test_temporal_repite_mientras_quedan_y_suma():
    resultado, llamadas = _correr_workflow(
        lambda n: {"sincronizados": 200 if n < 3 else 7, "cursor": n, "quedan": n < 3})

    assert llamadas == ["c1"] * 3
    assert resultado == {"sincronizados": 407, "cursor": 3, "quedan": False}


def test_temporal_si_siempre_quedan_corta_en_el_tope():
    resultado, llamadas = _correr_workflow(
        lambda n: {"sincronizados": 1, "cursor": n, "quedan": True})

    assert len(llamadas) == MAX_VUELTAS == 50
    assert resultado["sincronizados"] == 50


def test_temporal_un_resultado_sin_quedan_termina_en_una_llamada():
    resultado, llamadas = _correr_workflow(lambda n: {"sincronizados": 4, "cursor": 9})

    assert llamadas == ["c1"]
    assert resultado == {"sincronizados": 4, "cursor": 9}
