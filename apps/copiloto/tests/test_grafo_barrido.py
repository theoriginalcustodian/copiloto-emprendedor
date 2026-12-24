"""E1.24b — la memoria del negocio corre sólo para las cuentas con novedades.

Tres niveles: la búsqueda y el corte contra Postgres de verdad, el barrido contra un Temporal de verdad
(`start_local`) con activities simuladas, y las tareas programadas contra ese mismo Temporal.
"""
from __future__ import annotations

import asyncio
import logging
import os
import time
import uuid
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from temporalio import activity
from temporalio.client import (Schedule, ScheduleActionStartWorkflow, ScheduleIntervalSpec,
                               ScheduleSpec, WorkflowExecutionStatus)
from temporalio.exceptions import ApplicationError
from temporalio.service import RPCError, RPCStatusCode
from temporalio.testing import ActivityEnvironment, WorkflowEnvironment
from temporalio.worker import UnsandboxedWorkflowRunner, Worker

import grafo_sync_activities as actividades
import grafo_sync_workflow
import mi_dia_schedule_activities as mi_dia
import tareas_del_tenant as tareas
from contexto_tenant import conexion_con_tenant, tenant, tenant_actual
from evento_store import registrar_evento
from grafo_mapeo import edge_uuids_del_alta
from grafo_sync_store import GrafoSyncStore
from grafo_sync_workflow import GrafoBarridoWorkflow, GrafoSyncWorkflow
from graphity_structured_client import GraphityStructuredClient
from tenant_erasure_activities import tenant_erasure_temporal
from tenant_erasure_workflow import workflow_id

COLA = "grafo-barrido-test"
CON_BASE = pytest.mark.skipif(not os.environ.get("DATABASE_URL"), reason="necesita Postgres")


# ── Postgres ────────────────────────────────────────────────────────────────────────────────────
class _Base:
    """Cuentas y novedades inventadas, con la forma en que las usa el worker (pool + cuenta)."""

    def __init__(self) -> None:
        from conn_pool import pool_de_conexiones
        self.pool = pool_de_conexiones(os.environ["DATABASE_URL"], maxconn=10)
        self.cuentas: list[str] = []

    def sembrar(self, n: int = 1, *, estado: str = "active", prefijo: str | None = None) -> list[str]:
        nuevas = [str(uuid.uuid4()) if prefijo is None else f"{prefijo}{uuid.uuid4().hex[-12:]}"
                  for _ in range(n)]
        nuevas.sort()
        with self.pool() as conn, conn.cursor() as cur:
            for c in nuevas:
                cur.execute(
                    "INSERT INTO uc_factory.tenants (auth_user_id, cliente_id, composio_user_id, status) "
                    "VALUES (%s, %s, %s, %s)", (str(uuid.uuid4()), c, f"prueba-{c}", estado))
        self.cuentas += nuevas
        return nuevas

    def estado(self, cliente_id: str, estado: str) -> None:
        with self.pool() as conn, conn.cursor() as cur:
            cur.execute("UPDATE uc_factory.tenants SET status=%s WHERE cliente_id=%s",
                        (estado, cliente_id))

    def conn(self, cliente_id: str):
        with tenant(cliente_id):
            return conexion_con_tenant(self.pool)()

    def novedad(self, cliente_id: str, *, vieja: bool = True, entidad: str = "presupuesto",
                eid: str = "1", evento: str = "creado", campo: str | None = "estado",
                valor_a="pendiente", datos: dict | None = None, dia: int = 1) -> int:
        with self.conn(cliente_id) as conn, conn.cursor() as cur:
            registrar_evento(cur, cliente_id, entidad_tipo=entidad, entidad_id=eid, evento=evento,
                             campo=campo, valor_a=valor_a, datos=datos,
                             ocurrido_en=datetime(2026, 8, dia, tzinfo=timezone.utc))
            cur.execute("SELECT max(id) FROM uc_factory.copiloto_eventos WHERE cliente_id=%s",
                        (cliente_id,))
            nuevo = cur.fetchone()[0]
            if vieja:
                cur.execute("UPDATE uc_factory.copiloto_eventos SET created_at = now() - interval "
                            "'10 minutes' WHERE id=%s", (nuevo,))
        return nuevo

    def envejecer(self, cliente_id: str, segundos: int) -> None:
        with self.conn(cliente_id) as conn, conn.cursor() as cur:
            cur.execute("UPDATE uc_factory.copiloto_eventos SET created_at = now() - "
                        "make_interval(secs => %s) WHERE cliente_id=%s", (segundos, cliente_id))

    def todas_las_que_tienen(self, *, limite: int = actividades.LOTE_CUENTAS) -> set[str]:
        desde, halladas = None, set()
        while True:
            tanda = actividades.buscar_cuentas_con_novedades(self.pool, desde, limite=limite)
            halladas |= set(tanda["cuentas"])
            desde = tanda["siguiente"]
            if desde is None:
                return halladas

    def limpiar(self) -> None:
        for c in self.cuentas:
            with self.conn(c) as conn, conn.cursor() as cur:
                for tabla in ("copiloto_eventos", "copiloto_grafo_cursor", "copiloto_grafo_vigencia"):
                    cur.execute(f"DELETE FROM uc_factory.{tabla} WHERE cliente_id=%s", (c,))
        with self.pool() as conn, conn.cursor() as cur:
            cur.execute("DELETE FROM uc_factory.tenants WHERE cliente_id = ANY(%s::uuid[])",
                        (self.cuentas,))


@pytest.fixture
def base():
    b = _Base()
    yield b
    b.limpiar()


@CON_BASE
def test_a_mil_cuentas_quietas_no_abren_nada(base):
    cuentas = base.sembrar(1000)
    empieza = time.monotonic()
    halladas = base.todas_las_que_tienen()
    assert time.monotonic() - empieza < 10
    assert halladas.isdisjoint(cuentas)


@CON_BASE
def test_b_sale_solo_la_que_tiene_novedades(base):
    a, b, c = base.sembrar(3)
    for _ in range(3):
        base.novedad(b)
    assert base.todas_las_que_tienen() & {a, b, c} == {b}
    with tenant(b):
        GrafoSyncStore(conexion_con_tenant(base.pool), b).avanzar_cursor(2**40)
    assert b not in base.todas_las_que_tienen()


@CON_BASE
def test_c_la_novedad_de_recien_espera_el_margen(base):
    (a,) = base.sembrar()
    base.novedad(a, vieja=False)
    assert a not in base.todas_las_que_tienen()
    base.envejecer(a, actividades.MARGEN_SEGUNDOS + 5)
    assert a in base.todas_las_que_tienen()


@CON_BASE
def test_d_la_suspendida_no_sale_y_reactivada_si(base):
    (a,) = base.sembrar(estado="suspended")
    base.novedad(a)
    assert a not in base.todas_las_que_tienen()
    base.estado(a, "active")
    assert a in base.todas_las_que_tienen()


@CON_BASE
def test_e_de_a_tandas_sin_repetir_ni_saltear(base):
    # Identificadores al final del orden: desde ese punto sólo están las cinco del test.
    cuentas = base.sembrar(5, prefijo="ffffffff-ffff-4fff-bfff-")
    for c in cuentas:
        base.novedad(c)
    desde, tandas = "ffffffff-ffff-4fff-bffe-ffffffffffff", []
    while True:
        tanda = actividades.buscar_cuentas_con_novedades(base.pool, desde, limite=2)
        tandas.append(tanda["cuentas"])
        desde = tanda["siguiente"]
        if desde is None:
            break
    assert tandas == [cuentas[0:2], cuentas[2:4], cuentas[4:5]]


@CON_BASE
def test_f_HOSTIL_la_pregunta_por_una_cuenta_no_ve_las_de_otra(base):
    a, b = base.sembrar(2)
    base.novedad(b)
    assert base.todas_las_que_tienen() & {a, b} == {b}
    assert tenant_actual() is None


@CON_BASE
def test_w_HOSTIL_la_lectura_de_novedades_no_cruza_cuentas(base):
    a, b = base.sembrar(2)
    base.novedad(a)
    base.novedad(b)
    conn_a = base.conn(a)
    de_a, _ = actividades._leer_eventos_nuevos(lambda: conn_a, a, 0)
    assert len(de_a) == 1
    assert actividades._leer_eventos_nuevos(lambda: conn_a, b, 0) == ([], False)


@CON_BASE
def test_x_una_novedad_de_recien_en_el_medio_corta_y_no_dice_que_quedan(base):
    (a,) = base.sembrar()
    primera = base.novedad(a)
    base.novedad(a, vieja=False, eid="2")
    base.novedad(a, eid="3")
    conn = base.conn(a)
    eventos, quedan = actividades._leer_eventos_nuevos(lambda: conn, a, 0, limite=3)
    assert [e.orden for e in eventos] == [primera] and quedan is False


# ── el corte entre marcar lo vigente y avanzar el cursor ────────────────────────────────────────
def _memoria() -> tuple[GraphityStructuredClient, list[str]]:
    invalidadas: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        if req.method == "PUT":
            return httpx.Response(200, json={"success": True})
        if req.method == "POST":
            return httpx.Response(202, json={"migration_id": "mig_1"})
        if req.method == "PATCH":
            invalidadas.append(req.url.path.rsplit("/", 1)[-1])
            return httpx.Response(200, json={})
        return httpx.Response(200, json={"status": "completed", "totals": {"failed": 0}})

    cliente = GraphityStructuredClient(
        base_url="https://graphity.test", api_key="gphy_test", sleep=lambda _s: None,
        client=httpx.Client(transport=httpx.MockTransport(handler), timeout=5.0))
    return cliente, invalidadas


def _sincronizar(base: _Base, cliente_id: str) -> list[str]:
    cliente, invalidadas = _memoria()
    actividades.sincronizar_tenant(base.pool, cliente_id, negocio_nombre="Negocio", client=cliente)
    return invalidadas


def _cortar_una_vez(monkeypatch):
    real = GrafoSyncStore.avanzar_cursor

    def corta(self, ultimo):
        monkeypatch.setattr(GrafoSyncStore, "avanzar_cursor", real)
        raise RuntimeError("corte antes de avanzar el cursor")

    monkeypatch.setattr(GrafoSyncStore, "avanzar_cursor", corta)


def _vigente(base: _Base, cliente_id: str, clave: tuple[str, str, str]) -> tuple[int, str]:
    with tenant(cliente_id):
        store = GrafoSyncStore(conexion_con_tenant(base.pool), cliente_id)
        return store.vigente_orden(*clave), store.vigente(*clave)


@CON_BASE
@pytest.mark.parametrize("llega_otra", [False, True], ids=["sin-novedad", "con-novedad"])
def test_u_cortar_antes_del_cursor_no_borra_lo_vigente(base, monkeypatch, llega_otra):
    (a,) = base.sembrar()
    clave = ("presupuesto", "225", "estado")
    base.novedad(a, eid="225", valor_a="pendiente")
    _sincronizar(base, a)
    base.novedad(a, eid="225", evento="estado_cambiado", valor_a="aprobado", dia=2)
    ultima = base.novedad(a, eid="225", evento="estado_cambiado", valor_a="facturado", dia=3)

    _cortar_una_vez(monkeypatch)
    with pytest.raises(RuntimeError):
        _sincronizar(base, a)
    orden, edge = _vigente(base, a, clave)
    assert orden == ultima
    if llega_otra:
        nueva = base.novedad(a, eid="225", evento="estado_cambiado", valor_a="cobrado", dia=4)

    invalidadas = _sincronizar(base, a)

    fin_orden, fin_edge = _vigente(base, a, clave)
    assert (edge in invalidadas) is llega_otra
    assert fin_orden == (nueva if llega_otra else ultima) and fin_edge not in invalidadas
    assert (fin_edge == edge) is not llega_otra


@CON_BASE
def test_u_el_alta_del_mismo_tramo_se_invalida_otra_vez(base, monkeypatch):
    (a,) = base.sembrar()
    cobro = {"monto": "15000.00", "medio": "efectivo", "fecha": "2026-11-01",
             "cliente_nombre": "Panadería", "concepto": "flete"}
    base.novedad(a, entidad="cobro", eid="9", campo=None, valor_a=None,
                 datos={**cobro, "origen": "manual"})
    base.novedad(a, entidad="cobro", eid="9", evento="corregido", campo="registro",
                 valor_a={**cobro, "monto": "50000.00"}, datos={"cambios": ["monto"]}, dia=2)
    conn = base.conn(a)
    alta = actividades._leer_alta(lambda: conn, a, "cobro", "9")
    del_alta = set(edge_uuids_del_alta(alta, group_logico=f"negocio-{a}", negocio_key=a,
                                       negocio_nombre="Negocio"))
    assert del_alta

    _cortar_una_vez(monkeypatch)
    with pytest.raises(RuntimeError):
        _sincronizar(base, a)
    base.novedad(a, entidad="cobro", eid="9", evento="corregido", campo="registro",
                 valor_a={**cobro, "monto": "60000.00"}, datos={"cambios": ["monto"]}, dia=3)

    assert del_alta <= set(_sincronizar(base, a))


@CON_BASE
def test_v_ni_el_cursor_ni_lo_vigente_retroceden(base):
    (a,) = base.sembrar()
    clave = ("gasto", "1", "x")
    with tenant(a):
        store = GrafoSyncStore(conexion_con_tenant(base.pool), a)
        store.avanzar_cursor(9)
        store.avanzar_cursor(5)
        assert store.cursor() == 9
        store.marcar_vigente(*clave, orden=9, edge_uuid="nueve")
        store.marcar_vigente(*clave, orden=5, edge_uuid="cinco")
        assert (store.vigente_orden(*clave), store.vigente(*clave)) == (9, "nueve")
        store.marcar_vigente(*clave, orden=10, edge_uuid="diez")
        store.avanzar_cursor(11)
        assert (store.vigente(*clave), store.cursor()) == ("diez", 11)


@CON_BASE
@pytest.mark.parametrize("estado", [None, "suspended"], ids=["borrada", "suspendida"])
def test_q_cuenta_inactiva_no_llama_a_la_memoria(base, monkeypatch, estado):
    cid = base.sembrar(estado=estado)[0] if estado else str(uuid.uuid4())

    def no_se_llama(*a, **k):
        raise AssertionError("llamó a la memoria")

    monkeypatch.setattr(actividades, "_conn_factory", base.pool)
    monkeypatch.setattr(actividades, "sincronizar_tenant", no_se_llama)
    resultado = asyncio.run(ActivityEnvironment().run(actividades.sincronizar_grafo_negocio, cid))
    assert resultado == {"sincronizados": 0, "quedan": False, "omitida": "cuenta_inactiva"}


# ── el barrido, con Temporal de verdad y activities simuladas ───────────────────────────────────
class _Simuladas:
    def __init__(self, tandas: list[list[str]], *, rota: str | None = None,
                 sin_fin: str | None = None, demora: float = 0.0) -> None:
        self.tandas, self.rota, self.sin_fin, self.demora = tandas, rota, sin_fin, demora
        self.sincronizadas: list[str] = []
        self.a_la_vez = self.maximo = 0

    def activities(self) -> list:
        @activity.defn(name="cuentas_con_novedades")
        async def cuentas(desde: str | None = None) -> dict:
            i = int(desde or 0)
            return {"cuentas": self.tandas[i],
                    "siguiente": str(i + 1) if i + 1 < len(self.tandas) else None}

        @activity.defn(name="sincronizar_grafo_negocio")
        async def sincronizar(cliente_id: str) -> dict:
            self.a_la_vez += 1
            self.maximo = max(self.maximo, self.a_la_vez)
            try:
                await asyncio.sleep(0.2 if cliente_id == self.sin_fin else self.demora)
                if cliente_id == self.rota:
                    raise ApplicationError("memoria caída", non_retryable=True)
                self.sincronizadas.append(cliente_id)
                return {"sincronizados": 1, "quedan": cliente_id == self.sin_fin}
            finally:
                self.a_la_vez -= 1

        return [cuentas, sincronizar]


async def _barrer(simuladas: _Simuladas, *, workflows=(GrafoBarridoWorkflow, GrafoSyncWorkflow),
                  antes=None, **opciones):
    async with await WorkflowEnvironment.start_local() as env:
        if antes is not None:
            await antes(env)
        async with Worker(env.client, task_queue=COLA, workflows=list(workflows),
                          activities=simuladas.activities(), **opciones):
            resultado = await asyncio.wait_for(env.client.execute_workflow(
                GrafoBarridoWorkflow.run, id=f"barrido-{uuid.uuid4()}", task_queue=COLA), 10)
            hijos = [w.id async for w in env.client.list_workflows(
                "WorkflowType='GrafoSyncWorkflow'")]
    return resultado, hijos


def _ids(n: int) -> list[str]:
    return [str(uuid.uuid4()) for _ in range(n)]


def test_g_dos_tandas():
    a, b, c = _ids(3)
    simuladas = _Simuladas([[a, b], [c]])
    resultado, _ = asyncio.run(_barrer(simuladas))
    assert sorted(simuladas.sincronizadas) == sorted([a, b, c])
    assert resultado == {"ok": 1, "en_curso": 0, "error": 0}      # los de la última tanda


def test_h_una_que_falla_no_frena_a_las_demas(caplog):
    a, b, c = _ids(3)
    simuladas = _Simuladas([[a, b, c]], rota=b)
    with caplog.at_level(logging.ERROR):
        resultado, _ = asyncio.run(_barrer(simuladas))
    assert resultado == {"ok": 2, "en_curso": 0, "error": 1}
    assert any(b in r.getMessage() for r in caplog.records if r.name.startswith("temporalio.workflow"))


def test_i_la_que_ya_tiene_corrida_se_saltea():
    a, b = _ids(2)

    async def ocupar(env):
        await env.client.start_workflow(GrafoSyncWorkflow.run, a, id=f"grafo-sync-run-{a}",
                                        task_queue="cola-sin-worker")

    simuladas = _Simuladas([[a, b]])
    resultado, _ = asyncio.run(_barrer(simuladas, antes=ocupar))
    assert resultado == {"ok": 1, "en_curso": 1, "error": 0}
    assert simuladas.sincronizadas == [b]


def test_j_nunca_mas_de_cinco_a_la_vez():
    simuladas = _Simuladas([_ids(12)], demora=0.5)
    resultado, _ = asyncio.run(_barrer(simuladas))
    assert resultado["ok"] == 12 and simuladas.maximo == grafo_sync_workflow.CUENTAS_A_LA_VEZ == 5


def test_k_sin_novedades_no_hay_hijos():
    resultado, hijos = asyncio.run(_barrer(_Simuladas([[]])))
    assert resultado == {"ok": 0, "en_curso": 0, "error": 0} and hijos == []


def test_r_una_cuenta_que_nunca_termina_se_corta(monkeypatch):
    monkeypatch.setattr(grafo_sync_workflow, "MAX_POR_CUENTA", timedelta(seconds=3))
    a, b, c = _ids(3)
    resultado, _ = asyncio.run(_barrer(_Simuladas([[a, b, c]], sin_fin=a),
                                       workflow_runner=UnsandboxedWorkflowRunner()))
    assert resultado == {"ok": 2, "en_curso": 0, "error": 1}


def test_s_un_hijo_trabado_no_frena_el_barrido(monkeypatch):
    monkeypatch.setattr(grafo_sync_workflow, "MAX_POR_CUENTA", timedelta(seconds=3))
    resultado, _ = asyncio.run(_barrer(_Simuladas([_ids(1)]), workflows=(GrafoBarridoWorkflow,),
                                       workflow_runner=UnsandboxedWorkflowRunner()))
    assert resultado == {"ok": 0, "en_curso": 0, "error": 1}


# ── las tareas programadas ──────────────────────────────────────────────────────────────────────
async def _hasta(consultar, listo, tope: float = 10.0):
    """Temporal muestra los cambios con demora: se repite la consulta hasta ver lo esperado."""
    fin = asyncio.get_running_loop().time() + tope
    while True:
        valor = await consultar()
        if listo(valor):
            return valor
        assert asyncio.get_running_loop().time() < fin, valor
        await asyncio.sleep(0.2)


def _programadas(client):
    async def consultar():
        return {s.id async for s in await client.list_schedules()}
    return consultar


async def _tarea(client, schedule_id: str, corrida: str) -> None:
    await client.create_schedule(schedule_id, Schedule(
        action=ScheduleActionStartWorkflow("Colgado", id=corrida, task_queue="cola-sin-worker"),
        spec=ScheduleSpec(intervals=[ScheduleIntervalSpec(every=timedelta(days=1))])))


def test_l_el_barrido_es_una_sola_tarea_y_la_pausa_sobrevive():
    async def caso():
        async with await WorkflowEnvironment.start_local() as env:
            assert await tareas.asegurar_grafo_barrido(env.client, COLA) == "creado"
            handle = env.client.get_schedule_handle(tareas.ID_GRAFO_BARRIDO)
            await handle.pause(note="a mano")
            assert await tareas.asegurar_grafo_barrido(env.client, COLA) == "ya existía"
            vivo = (await handle.describe()).schedule
            assert vivo.state.paused is True
            assert vivo.action.workflow == "GrafoBarridoWorkflow" and list(vivo.action.args) == []
            assert vivo.action.execution_timeout == timedelta(hours=6)

    asyncio.run(caso())


def test_m_borra_las_tareas_viejas_y_corta_su_corrida_y_nada_mas():
    async def caso():
        a, b, c = _ids(3)
        viejas = {f"grafo-sync-{x}" for x in (a, b, c)}
        async with await WorkflowEnvironment.start_local() as env:
            for x in (a, b, c):
                await _tarea(env.client, f"grafo-sync-{x}", f"grafo-sync-run-{x}")
            await _tarea(env.client, "grafo-sync-otra-cosa", "ajena")
            await _hasta(_programadas(env.client), lambda ids: ids >= viejas | {"grafo-sync-otra-cosa"})
            handle = env.client.get_schedule_handle(f"grafo-sync-{a}")
            await handle.trigger()

            async def corriendo():
                return (await handle.describe()).info.running_actions

            (accion,) = await _hasta(corriendo, lambda acciones: len(acciones) == 1)

            assert await tareas.borrar_tareas_viejas_del_grafo(env.client) == 3

            corrida = await env.client.get_workflow_handle(accion.workflow_id).describe()
            assert corrida.status == WorkflowExecutionStatus.TERMINATED
            await _hasta(_programadas(env.client), lambda ids: ids == {"grafo-sync-otra-cosa"})
            assert await tareas.borrar_tareas_viejas_del_grafo(env.client) == 0

    asyncio.run(caso())


def test_t_borrar_la_cuenta_despues_de_la_limpieza():
    async def caso():
        (a,) = _ids(1)
        async with await WorkflowEnvironment.start_local() as env:
            await _tarea(env.client, f"grafo-sync-{a}", f"grafo-sync-run-{a}")
            await _tarea(env.client, f"mi-dia-{a}", f"mi-dia-run-{a}")
            await _hasta(_programadas(env.client), lambda ids: len(ids) == 2)
            assert await tareas.borrar_tareas_viejas_del_grafo(env.client) == 1
            entorno = ActivityEnvironment(client=env.client)
            for _ in range(2):
                await entorno.run(tenant_erasure_temporal, a, workflow_id(a))
            await _hasta(_programadas(env.client), lambda ids: ids == set())

    asyncio.run(caso())


# ── «Mi día» de una cuenta que ya no existe ─────────────────────────────────────────────────────
async def _existe(client, schedule_id: str) -> bool:
    try:
        await client.get_schedule_handle(schedule_id).describe()
    except RPCError as exc:
        assert exc.status == RPCStatusCode.NOT_FOUND
        return False
    return True


@CON_BASE
def test_o_la_tarea_de_una_cuenta_borrada_se_borra_sola(base, monkeypatch):
    import mi_dia_orquestador

    def no_se_llama(*a, **k):
        raise AssertionError("escribió para una cuenta borrada")

    monkeypatch.setattr(mi_dia_orquestador, "avanzar_tablero", no_se_llama)
    monkeypatch.setattr(mi_dia, "_conn_factory", base.pool)

    async def caso():
        (a,) = _ids(1)
        async with await WorkflowEnvironment.start_local() as env:
            await _tarea(env.client, f"mi-dia-{a}", f"mi-dia-run-{a}")
            entorno = ActivityEnvironment(client=env.client)
            for _ in range(2):
                assert await entorno.run(mi_dia.avanzar_tablero_mi_dia, a) == {
                    "omitida": "cuenta_borrada"}
            assert not await _existe(env.client, f"mi-dia-{a}")

    asyncio.run(caso())


@CON_BASE
def test_p_la_tarea_de_una_cuenta_suspendida_no_se_toca(base, monkeypatch):
    import mi_dia_orquestador

    monkeypatch.setattr(mi_dia_orquestador, "avanzar_tablero", lambda *a: {"para_hoy": []})
    monkeypatch.setattr(mi_dia, "_conn_factory", base.pool)
    (a,) = base.sembrar(estado="suspended")

    async def caso():
        async with await WorkflowEnvironment.start_local() as env:
            await _tarea(env.client, f"mi-dia-{a}", f"mi-dia-run-{a}")
            entorno = ActivityEnvironment(client=env.client)
            assert await entorno.run(mi_dia.avanzar_tablero_mi_dia, a) == {"para_hoy": []}
            assert await _existe(env.client, f"mi-dia-{a}")

    asyncio.run(caso())
