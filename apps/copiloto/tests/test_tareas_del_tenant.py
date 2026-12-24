"""E1.1 — las tareas programadas de cada cuenta se crean en el alta y se reparten en la hora.

Tres niveles: el módulo contra un cliente de Temporal falso, el alta por las dos rutas reales de
`create_web_app`, y el módulo contra un Temporal de verdad (dev server: el de salto de tiempo no
soporta Schedules).
"""
from __future__ import annotations

import asyncio
import collections
import json
import subprocess
import sys
import uuid
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from temporalio.client import (Schedule, ScheduleActionStartWorkflow, ScheduleAlreadyRunningError,
                               ScheduleCalendarSpec, ScheduleRange, ScheduleSpec, ScheduleState)
from temporalio.testing import WorkflowEnvironment

import tareas_del_tenant as tareas
import web as web_module
from clients.agent.providers.crypto import FernetCrypto

COLA = "agent-emprendedor-test"


class _FakeTemporal:
    """Lo que usa el módulo de `temporalio.client.Client`, con los Schedules en un dict."""

    def __init__(self, *, falla: Exception | None = None, colgado: bool = False) -> None:
        self.schedules: dict[str, Schedule] = {}
        self.actualizados: list[str] = []
        self.falla = falla
        self.colgado = colgado
        self.llamadas = 0

    async def create_schedule(self, schedule_id: str, schedule: Schedule):
        self.llamadas += 1
        if self.colgado:
            await asyncio.sleep(3600)
        if self.falla is not None:
            raise self.falla
        if schedule_id in self.schedules:
            raise ScheduleAlreadyRunningError()
        self.schedules[schedule_id] = schedule

    def get_schedule_handle(self, schedule_id: str):
        fake = self

        class _Handle:
            async def describe(self):
                return SimpleNamespace(schedule=fake.schedules[schedule_id])

            async def update(self, updater):
                entrada = SimpleNamespace(
                    description=SimpleNamespace(schedule=fake.schedules[schedule_id]))
                fake.schedules[schedule_id] = updater(entrada).schedule
                fake.actualizados.append(schedule_id)

        return _Handle()


def _correr(coro):
    return asyncio.run(coro)


def _minuto(spec: ScheduleSpec) -> int:
    return spec.calendars[0].minute[0].start


def _spec_viejo_mi_dia() -> ScheduleSpec:
    return ScheduleSpec(calendars=[ScheduleCalendarSpec(
        hour=[ScheduleRange(tareas.HORA_MI_DIA)], minute=[ScheduleRange(0)])])


# --- módulo ---------------------------------------------------------------------------------

def test_crea_las_dos_tareas_con_sus_ids_y_corridas():
    fake = _FakeTemporal()
    resultado = _correr(tareas.asegurar_tareas(fake, "c1", task_queue=COLA))
    assert resultado == {"mi_dia": "creado", "grafo": "creado"}
    assert set(fake.schedules) == {"mi-dia-c1", "grafo-sync-c1"}
    accion = fake.schedules["mi-dia-c1"].action
    assert (accion.workflow, accion.args, accion.id, accion.task_queue) == (
        "MiDiaDetectorWorkflow", ["c1"], "mi-dia-run-c1", COLA)
    accion = fake.schedules["grafo-sync-c1"].action
    assert (accion.workflow, accion.args, accion.id) == (
        "GrafoSyncWorkflow", ["c1"], "grafo-sync-run-c1")


def test_tarea_vieja_pasa_al_minuto_de_su_cuenta_y_sigue_pausada():
    cliente = "cuenta-pausada"
    esperado = _minuto(tareas.spec_mi_dia(cliente))
    assert esperado != 0, "el caso no probaría nada con una cuenta que cae en el minuto 0"
    fake = _FakeTemporal()
    fake.schedules[tareas.id_mi_dia(cliente)] = Schedule(
        action=ScheduleActionStartWorkflow("MiDiaDetectorWorkflow", cliente,
                                           id="x", task_queue=COLA),
        spec=_spec_viejo_mi_dia(), state=ScheduleState(paused=True, note="a mano"))

    assert _correr(tareas.asegurar_mi_dia(fake, cliente, COLA)) == "spec actualizado"

    vivo = fake.schedules[tareas.id_mi_dia(cliente)]
    assert _minuto(vivo.spec) == esperado
    assert vivo.state.paused is True and vivo.state.note == "a mano"


def test_segunda_pasada_no_actualiza_nada():
    fake = _FakeTemporal()
    _correr(tareas.asegurar_tareas(fake, "c1", task_queue=COLA))
    resultado = _correr(tareas.asegurar_tareas(fake, "c1", task_queue=COLA))
    assert resultado == {"mi_dia": "ya existía", "grafo": "ya existía"}
    assert len(fake.schedules) == 2
    assert fake.actualizados == []


def test_si_falla_una_igual_intenta_la_otra_y_propaga():
    class _SoloFallaMiDia(_FakeTemporal):
        async def create_schedule(self, schedule_id, schedule):
            if schedule_id.startswith("mi-dia-"):
                raise RuntimeError("boom")
            await super().create_schedule(schedule_id, schedule)

    fake = _SoloFallaMiDia()
    with pytest.raises(RuntimeError):
        _correr(tareas.asegurar_tareas(fake, "c1", task_queue=COLA))
    assert set(fake.schedules) == {"grafo-sync-c1"}


def _cuentas() -> list[str]:
    return [str(uuid.UUID(int=n * 7919 + 1)) for n in range(1000)]


def test_mil_cuentas_se_reparten_en_los_sesenta_minutos():
    minutos = collections.Counter(_minuto(tareas.spec_mi_dia(c)) for c in _cuentas())
    assert set(minutos) == set(range(60))
    assert max(minutos.values()) <= 40

    intervalo = timedelta(minutes=tareas.INTERVALO_GRAFO_MINUTOS)
    offsets = [tareas.spec_grafo(c).intervals[0].offset for c in _cuentas()]
    assert all(timedelta(0) <= o < intervalo for o in offsets)
    assert len({o // timedelta(minutes=1) for o in offsets}) == tareas.INTERVALO_GRAFO_MINUTOS


def test_el_reparto_es_el_mismo_en_otro_proceso():
    """Mata el mutante `hash()`: Python lo siembra distinto en cada proceso."""
    cuentas = _cuentas()[:20]
    codigo = ("import json,sys; sys.path.insert(0, sys.argv[1]); import tareas_del_tenant as t\n"
              "print(json.dumps([[t.spec_mi_dia(c).calendars[0].minute[0].start,"
              " t.spec_grafo(c).intervals[0].offset.total_seconds()] for c in sys.argv[2:]]))")
    app = str(Path(tareas.__file__).parent)
    otro = subprocess.run([sys.executable, "-c", codigo, app, *cuentas], capture_output=True,
                          text=True, check=True, env={"PYTHONHASHSEED": "1", "PATH": ""})
    aca = [[_minuto(tareas.spec_mi_dia(c)),
            tareas.spec_grafo(c).intervals[0].offset.total_seconds()] for c in cuentas]
    assert json.loads(otro.stdout) == aca


# --- el alta --------------------------------------------------------------------------------

class _Cursor:
    def __init__(self, filas: dict) -> None:
        self._filas = filas
        self._fila = None

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def execute(self, sql, params):
        if sql.startswith("INSERT"):
            auth_user_id, cliente_id = params[0], params[1]
            self._fila = None if auth_user_id in self._filas else (cliente_id,)
            self._filas.setdefault(auth_user_id, cliente_id)
        else:
            fila = self._filas.get(params[0])
            self._fila = (fila,) if fila else None

    def fetchone(self):
        return self._fila


class _GoTrue:
    def admin_create_user(self, email, password):
        return {"id": f"auth-{email}"}

    def admin_set_claim(self, user_id, cliente_id):
        pass


def _app(monkeypatch, temporal, *, claims: dict | None = None):
    monkeypatch.setenv("COPILOTO_FERNET_KEY", FernetCrypto.generate_key())
    monkeypatch.setenv(web_module.SIGNUP_ALLOWLIST_ENV, "g@test.com")
    filas: dict = {}
    conn = SimpleNamespace(cursor=lambda: _Cursor(filas), close=lambda: None)

    def _sin_tenant():
        raise HTTPException(status_code=401)

    app = web_module.create_web_app(
        temporal_client=None, adapter=None, conn_factory=lambda: conn, require_tenant=_sin_tenant,
        mp_app=FastAPI(), gotrue=_GoTrue(), mp_gateway=None, composio_gateway=None,
        require_claims=lambda: claims or {},
        asegurar_tareas=web_module.make_asegurar_tareas(temporal, task_queue=COLA))
    return app, filas


_CLAIMS_GOOGLE = {"sub": "auth-google", "email": "g@test.com",
                  "app_metadata": {"provider": "google"}}


async def _post(app, ruta: str, cuerpo: dict, al_responder=None) -> tuple[int, dict]:
    """Llama la app por ASGI y avisa en el instante en que la respuesta terminó de salir, que es
    antes de las tareas de fondo (el `TestClient` espera a que terminen y no los distingue)."""
    enviado: list = []
    cuerpo_bytes = json.dumps(cuerpo).encode()
    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST",
             "path": ruta, "raw_path": ruta.encode(), "query_string": b"", "root_path": "",
             "headers": [(b"content-type", b"application/json")], "scheme": "http",
             "client": ("127.0.0.1", 1), "server": ("test", 80)}
    pendientes = [{"type": "http.request", "body": cuerpo_bytes, "more_body": False}]

    async def receive():
        return pendientes.pop(0) if pendientes else {"type": "http.disconnect"}

    async def send(mensaje):
        enviado.append(mensaje)
        if (mensaje["type"] == "http.response.body" and not mensaje.get("more_body")
                and al_responder is not None):
            al_responder()

    await app(scope, receive, send)
    status = enviado[0]["status"]
    body = b"".join(m.get("body", b"") for m in enviado if m["type"] == "http.response.body")
    return status, json.loads(body)


_ALTAS = [("/auth/signup", {"email": "a@test.com", "password": "secreta-1"}),
          ("/auth/oauth/ensure-tenant", {})]


@pytest.mark.parametrize("ruta,cuerpo", _ALTAS)
def test_el_alta_deja_las_dos_tareas_y_repetirla_no_duplica(monkeypatch, ruta, cuerpo):
    temporal = _FakeTemporal()
    app, filas = _app(monkeypatch, temporal, claims=_CLAIMS_GOOGLE)
    for _ in range(2):
        status, respuesta = _correr(_post(app, ruta, cuerpo))
        assert status == 200, respuesta
    (cliente_id,) = filas.values()
    assert respuesta["cliente_id"] == cliente_id
    assert set(temporal.schedules) == {f"mi-dia-{cliente_id}", f"grafo-sync-{cliente_id}"}


def test_dos_altas_simultaneas_dejan_dos_tareas(monkeypatch):
    temporal = _FakeTemporal()
    app, _ = _app(monkeypatch, temporal)

    async def _dos():
        return await asyncio.gather(_post(app, *_ALTAS[0]), _post(app, *_ALTAS[0]))

    assert [s for s, _ in _correr(_dos())] == [200, 200]
    assert len(temporal.schedules) == 2


def test_la_cuenta_sale_de_la_fila_creada_no_del_cuerpo(monkeypatch):
    temporal = _FakeTemporal()
    app, filas = _app(monkeypatch, temporal)
    status, _ = _correr(_post(app, "/auth/signup", {
        "email": "a@test.com", "password": "secreta-1", "cliente_id": "cuenta-ajena"}))
    assert status == 200
    (cliente_id,) = filas.values()
    assert set(temporal.schedules) == {f"mi-dia-{cliente_id}", f"grafo-sync-{cliente_id}"}


@pytest.mark.parametrize("ruta,cuerpo", _ALTAS)
@pytest.mark.parametrize("temporal", [_FakeTemporal(falla=RuntimeError("Temporal caído")),
                                      _FakeTemporal(colgado=True)], ids=["caido", "colgado"])
def test_temporal_caido_o_colgado_no_frena_el_alta(monkeypatch, temporal, ruta, cuerpo):
    monkeypatch.setattr(web_module, "TIMEOUT_ASEGURAR_TAREAS_S", 0.2)
    errores: list = []
    monkeypatch.setattr("log_estructurado.log_error",
                        lambda exc, **kw: errores.append((type(exc), kw)))
    app, filas = _app(monkeypatch, temporal, claims=_CLAIMS_GOOGLE)
    llamadas_antes = temporal.llamadas
    al_responder: list[int] = []

    async def _alta():
        return await asyncio.wait_for(
            _post(app, ruta, cuerpo,
                  al_responder=lambda: al_responder.append(temporal.llamadas - llamadas_antes)), 5)

    status, respuesta = _correr(_alta())

    assert status == 200, respuesta
    assert al_responder == [0], "la creación corrió antes de responder"
    (cliente_id,) = filas.values()
    assert [(kw["workflow"], kw["cliente_id"]) for _, kw in errores] == [
        ("asegurar_tareas", cliente_id)]


def test_lo_que_el_alta_no_pudo_crear_lo_repara_la_publicacion(monkeypatch):
    temporal = _FakeTemporal(falla=RuntimeError("Temporal caído"))
    app, filas = _app(monkeypatch, temporal)
    assert _correr(_post(app, *_ALTAS[0]))[0] == 200
    assert temporal.schedules == {}

    temporal.falla = None
    (cliente_id,) = filas.values()
    _correr(tareas.asegurar_mi_dia(temporal, cliente_id, COLA))
    _correr(tareas.asegurar_grafo(temporal, cliente_id, COLA))
    assert len(temporal.schedules) == 2


# --- Temporal de verdad ---------------------------------------------------------------------

def test_temporal_real_crear_repetir_y_actualizar_sin_perder_la_pausa():
    async def _caso():
        async with await WorkflowEnvironment.start_local() as env:
            cliente = str(uuid.uuid4())
            while _minuto(tareas.spec_mi_dia(cliente)) == 0:
                cliente = str(uuid.uuid4())

            creado = await tareas.asegurar_tareas(env.client, cliente, task_queue=COLA)
            assert creado == {"mi_dia": "creado", "grafo": "creado"}
            repetido = await tareas.asegurar_tareas(env.client, cliente, task_queue=COLA)
            assert repetido == {"mi_dia": "ya existía", "grafo": "ya existía"}

            handle = env.client.get_schedule_handle(tareas.id_mi_dia(cliente))
            await handle.delete()
            await env.client.create_schedule(tareas.id_mi_dia(cliente), Schedule(
                action=ScheduleActionStartWorkflow("MiDiaDetectorWorkflow", cliente,
                                                   id=f"mi-dia-run-{cliente}", task_queue=COLA),
                spec=_spec_viejo_mi_dia()))
            await handle.pause(note="a mano")

            assert await tareas.asegurar_mi_dia(env.client, cliente, COLA) == "spec actualizado"
            vivo = (await handle.describe()).schedule
            assert _minuto(vivo.spec) == _minuto(tareas.spec_mi_dia(cliente))
            assert vivo.state.paused is True and vivo.state.note == "a mano"
            assert await tareas.asegurar_mi_dia(env.client, cliente, COLA) == "ya existía"

    _correr(_caso())
