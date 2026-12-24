"""E1.32 · el borrado de una cuenta no se abandona a mitad de camino.

Temporal de verdad y activities de mentira con los MISMOS nombres que las reales. `start_time_skipping`
para los reintentos (se saltean las esperas); `start_local` para lo que necesita visibilidad y
schedules reales (la búsqueda de borrados demorados y el borrado de tareas programadas).
"""
from __future__ import annotations

import asyncio
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone

import pytest
from temporalio import activity, workflow
from temporalio.client import (Schedule, ScheduleActionStartWorkflow, ScheduleIntervalSpec, ScheduleSpec,
                               WorkflowExecutionStatus)
from temporalio.service import RPCError, RPCStatusCode
from temporalio.testing import ActivityEnvironment, WorkflowEnvironment
from temporalio.worker import Worker

import admin_salud
from tenant_erasure_activities import tenant_erasure_temporal
from tenant_erasure_workflow import TenantErasureWorkflow, workflow_id

COLA = "erasure-no-abandona"
PASOS = ("suspender", "temporal", "externos", "grafo", "postgres", "auth", "recibo")


@workflow.defn
class OtroQueNoTermina:
    @workflow.run
    async def run(self) -> None:
        await workflow.wait_condition(lambda: False)


def _actividades(falla, visto: dict):
    """`falla(paso, cliente_id, intento)` dice si ese intento falla. `visto` junta lo que recibieron."""
    def correr(paso: str):
        intento = activity.info().attempt
        cid = activity.info().workflow_id.removeprefix("borrado-tenant-")
        if falla(paso, cid, intento):
            raise RuntimeError("servicio caído")

    @activity.defn(name="tenant_erasure_suspender")
    async def suspender(cid: str) -> str:
        correr("suspender")
        return f"auth-{cid}"

    @activity.defn(name="tenant_erasure_temporal")
    async def temporal(cid: str, propio: str) -> dict:
        correr("temporal")
        return {}

    @activity.defn(name="tenant_erasure_externos")
    async def externos(cid: str) -> dict:
        correr("externos")
        return {}

    @activity.defn(name="tenant_erasure_grafo")
    async def grafo(cid: str) -> str:
        correr("grafo")
        return "borrado"

    @activity.defn(name="tenant_erasure_postgres")
    async def postgres(cid: str) -> dict:
        correr("postgres")
        return {"tenants": 1}

    @activity.defn(name="tenant_erasure_auth")
    async def auth(auth_user_id: str) -> str:
        correr("auth")
        visto["auth"] = auth_user_id
        return "borrado"

    @activity.defn(name="tenant_erasure_recibo")
    async def recibo(cid: str, sol: str, email: str, detalle: dict) -> None:
        correr("recibo")
        visto["recibo"] = cid

    return [suspender, temporal, externos, grafo, postgres, auth, recibo]


def _worker(env, falla, visto: dict):
    return Worker(env.client, task_queue=COLA, workflows=[TenantErasureWorkflow, OtroQueNoTermina],
                  activities=_actividades(falla, visto))


async def _lanzar(env, cid: str):
    return await env.client.start_workflow(
        TenantErasureWorkflow.run, args=[cid, "op-1", "op@x.invalid"], id=workflow_id(cid),
        task_queue=COLA)


async def _hasta(consultar, listo, tope: float = 15.0):
    """Temporal muestra los cambios con demora: se repite la consulta hasta ver lo esperado."""
    fin = asyncio.get_running_loop().time() + tope
    while True:
        valor = await consultar()
        if listo(valor) or asyncio.get_running_loop().time() > fin:
            assert listo(valor), valor
            return valor
        await asyncio.sleep(0.2)


def _en_dos_horas() -> datetime:
    return datetime.now(timezone.utc) + timedelta(hours=2)


def _cuentas(salud: dict) -> set[str]:
    return {c["cliente_id"] for c in salud["cuentas"]}


@asynccontextmanager
async def _local(falla):
    async with await WorkflowEnvironment.start_local() as env:
        async with _worker(env, falla, {}):
            yield env


@pytest.mark.asyncio
@pytest.mark.parametrize("paso_roto", PASOS)
async def test_un_paso_que_falla_30_veces_igual_termina(paso_roto):
    cid, visto = str(uuid.uuid4()), {}
    falla = lambda paso, _c, intento: paso == paso_roto and intento <= 30  # noqa: E731
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with _worker(env, falla, visto):
            handle = await _lanzar(env, cid)
            resultado = await handle.result()
    assert resultado["auth"] == "borrado"
    assert visto == {"auth": f"auth-{cid}", "recibo": cid}


@pytest.mark.asyncio
async def test_la_salud_lista_los_borrados_demorados_y_solo_esos():
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    async with _local(lambda paso, *_: paso == "grafo") as env:
        handle_a = await _lanzar(env, a)
        await _lanzar(env, b)
        await env.client.start_workflow(OtroQueNoTermina.run, id=f"otro-{a}", task_queue=COLA)

        salud = await _hasta(lambda: admin_salud.borrados_demorados(env.client, ahora=_en_dos_horas()),
                             lambda s: _cuentas(s) == {a, b})
        assert salud["demorados"] == 2 and salud["ok"] is False
        # recién empezados: todavía no están demorados
        assert await admin_salud.borrados_demorados(env.client) == {
            "demorados": 0, "cuentas": [], "ok": True}

        await handle_a.terminate()
        await _hasta(lambda: admin_salud.borrados_demorados(env.client, ahora=_en_dos_horas()),
                     lambda s: _cuentas(s) == {b})


@pytest.mark.asyncio
async def test_dice_en_que_paso_esta_trabado_y_cuantos_intentos_lleva():
    cid = str(uuid.uuid4())
    async with _local(lambda paso, *_: paso == "auth") as env:
        await _lanzar(env, cid)
        salud = await _hasta(
            lambda: admin_salud.borrados_demorados(env.client, ahora=_en_dos_horas()),
            lambda s: s["cuentas"] and s["cuentas"][0]["paso"] == "auth")
    cuenta = salud["cuentas"][0]
    assert cuenta["cliente_id"] == cid and cuenta["intentos"] >= 1
    assert datetime.fromisoformat(cuenta["desde"]) <= datetime.now(timezone.utc) + timedelta(minutes=1)


@pytest.mark.asyncio
async def test_ADVERSARIAL_una_cuenta_trabada_no_frena_ni_arrastra_a_otra():
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    async with _local(lambda paso, cid, _i: cid == a and paso == "externos") as env:
        await _lanzar(env, a)
        sana = await _lanzar(env, b)
        assert (await asyncio.wait_for(sana.result(), 15))["cliente_id"] == b
        await _hasta(lambda: admin_salud.borrados_demorados(env.client, ahora=_en_dos_horas()),
                     lambda s: _cuentas(s) == {a})


@pytest.mark.asyncio
async def test_no_muestra_mas_que_el_tope(monkeypatch):
    monkeypatch.setattr(admin_salud, "BORRADOS_A_MOSTRAR", 2)
    async with _local(lambda paso, *_: paso == "suspender") as env:
        for _ in range(3):
            await _lanzar(env, str(uuid.uuid4()))

        async def vivos():
            return [w async for w in env.client.list_workflows("ExecutionStatus='Running'")]

        await _hasta(vivos, lambda ws: len(ws) == 3)
        salud = await admin_salud.borrados_demorados(env.client, ahora=_en_dos_horas())
    assert salud["demorados"] == 2 and len(salud["cuentas"]) == 2


@pytest.mark.asyncio
async def test_borrar_una_tarea_ya_borrada_no_es_una_falla_ni_toca_a_otra_cuenta():
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    propio = workflow_id(a)
    async with await WorkflowEnvironment.start_local() as env:
        cliente = env.client
        # `nuevo-` no está en PREFIJOS_SCHEDULE: sólo la alcanza el barrido por la lista.
        tareas = {f"{prefijo}{cid}" for prefijo in ("grafo-sync-", "mi-dia-", "nuevo-") for cid in (a, b)}
        for id_ in tareas:
            await cliente.create_schedule(id_, Schedule(
                action=ScheduleActionStartWorkflow("Nada", id=f"nada-{id_}", task_queue=COLA),
                spec=ScheduleSpec(intervals=[ScheduleIntervalSpec(every=timedelta(days=1))])))
        # Sin worker: quedan corriendo hasta que alguien las corte.
        corridas = {propio, f"copiloto-{a}", f"copiloto-{b}", workflow_id(b)}
        for id_ in corridas:
            await cliente.start_workflow(OtroQueNoTermina.run, id=id_, task_queue=COLA)

        async def programadas():
            return {s.id async for s in await cliente.list_schedules()}

        async def corriendo():
            return {w.id async for w in cliente.list_workflows('ExecutionStatus="Running"')}

        await _hasta(programadas, lambda ids: ids == tareas)
        await _hasta(corriendo, lambda ids: ids == corridas)
        await cliente.get_schedule_handle(f"grafo-sync-{a}").delete()   # borrada por afuera
        entorno = ActivityEnvironment(client=cliente)
        for _ in range(2):
            await entorno.run(tenant_erasure_temporal, a, propio)
            # La lista se atrasa: sin esperar, la segunda pasada querría cortar otra vez la misma corrida.
            await _hasta(corriendo, lambda ids: ids == corridas - {f"copiloto-{a}"})

        # Lo de B sigue entero, preguntado de a uno: la lista se actualiza con demora.
        for id_ in tareas:
            if id_.endswith(b):
                await cliente.get_schedule_handle(id_).describe()       # si no existe, levanta
        for id_ in (propio, f"copiloto-{b}", workflow_id(b)):
            assert (await cliente.get_workflow_handle(id_).describe()).status == WorkflowExecutionStatus.RUNNING
        # De A no queda nada, salvo el borrado que está corriendo.
        await _hasta(programadas, lambda ids: ids == {id_ for id_ in tareas if id_.endswith(b)})
        await _hasta(corriendo, lambda ids: ids == corridas - {f"copiloto-{a}"})


class _ClienteFalso:
    """Falla al borrar la tarea `rota`. `nuevo-<cid>` sólo aparece en la lista: la borra el barrido."""

    def __init__(self, cid: str, rota: str, error: RPCError) -> None:
        self.cid, self.rota, self.error = cid, rota, error

    def get_schedule_handle(self, id_: str):
        async def delete():
            if id_ == self.rota:
                raise self.error
        return type("Handle", (), {"delete": staticmethod(delete)})()

    async def list_schedules(self):
        async def lista():
            yield type("Tarea", (), {"id": f"nuevo-{self.cid}"})()
        return lista()

    async def list_workflows(self, _consulta):
        return
        yield


@pytest.mark.asyncio
@pytest.mark.parametrize("prefijo", ["grafo-sync-", "nuevo-"], ids=["por-id", "barrido"])
@pytest.mark.parametrize("estado,mensaje,se_relanza", [
    (RPCStatusCode.UNAVAILABLE, "not found", True),
    (RPCStatusCode.NOT_FOUND, "workflow execution already completed", False),
])
async def test_solo_el_estado_NOT_FOUND_se_perdona(prefijo, estado, mensaje, se_relanza):
    cid = str(uuid.uuid4())
    entorno = ActivityEnvironment(
        client=_ClienteFalso(cid, f"{prefijo}{cid}", RPCError(mensaje, estado, b"")))
    if se_relanza:
        with pytest.raises(RPCError):
            await entorno.run(tenant_erasure_temporal, cid, workflow_id(cid))
    else:
        await entorno.run(tenant_erasure_temporal, cid, workflow_id(cid))
