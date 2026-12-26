"""E1.31: ninguna operación pide una segunda conexión mientras retiene la primera.

La conexión vuelve al pool al salir del `with` (o con `close()`). Si una operación pide otra sin haberla
devuelto, con muchos hilos nadie consigue la segunda y vence la espera. Acá cada operación corre con un pool
de UNA sola conexión: si retiene la primera, el test falla con `TimeoutError`.
"""
from __future__ import annotations

import asyncio
import os
import threading
import uuid
from datetime import timedelta
from decimal import Decimal

import psycopg2
import psycopg2.errors
import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient
from temporalio import activity, workflow
from temporalio.common import RetryPolicy
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import UnsandboxedWorkflowRunner, Worker

from cliente_store import ClienteDuplicado, ClienteStore
from cobro_store import CobroStore
from conftest import _una_por_operacion
from conn_pool import pool_de_conexiones
from contexto_tenant import conexion_con_tenant, declarar_tenant, tenant
from deposito_traumas import fabrica_desde
from gasto_store import GastoStore
from handler_errores_web import registrar_captura_global
from inteligencia_queries import InteligenciaQueries
from interceptor_errores import CapturaDeErroresInterceptor
from onboarding import signup_and_provision
from perfil_negocio_store import PerfilNegocioStore
from presupuesto_store import PresupuestoStore

pytestmark = pytest.mark.skipif(not os.environ.get("DATABASE_URL"), reason="requiere Postgres real (DATABASE_URL)")

_TABLAS = ("copiloto_cobros", "copiloto_gastos", "copiloto_eventos", "copiloto_presupuesto_items",
           "copiloto_presupuestos", "copiloto_clientes", "copiloto_traumas", "copiloto_perfil_negocio")


def _con_tenant(cruda):
    envuelta = conexion_con_tenant(cruda)

    def factory_de(cid: str):
        def factory():
            with tenant(cid):
                return envuelta()

        return factory

    return factory_de


@pytest.fixture
def pool():
    return pool_de_conexiones(os.environ["DATABASE_URL"], maxconn=1, timeout=1.0)


@pytest.fixture
def cuentas():
    creadas: list[str] = []

    def nueva() -> str:
        creadas.append(str(uuid.uuid4()))
        return creadas[-1]

    yield nueva
    de = _con_tenant(lambda: psycopg2.connect(os.environ["DATABASE_URL"]))
    for cid in creadas:
        conn = de(cid)()
        with conn.cursor() as cur:
            for tabla in _TABLAS:
                cur.execute(f"DELETE FROM uc_factory.{tabla} WHERE cliente_id = %s", (cid,))
        conn.close()


def _presupuesto(store: PresupuestoStore, *, idem_key: str | None = "k1") -> tuple[dict, bool]:
    return store.crear_idem(concepto="Pintura", receptor={"nombre": "Ana"},
                            items=[{"descripcion": "pared", "cantidad": 2, "precio_unitario": 50}],
                            idem_key=idem_key)


def _gasto(store: GastoStore, *, idem_key: str | None = "g1") -> tuple[dict, bool]:
    return store.crear_idem(monto=Decimal("30.00"), categoria="transporte", idem_key=idem_key)


def _fallar_la_primera_busqueda(store, monkeypatch):
    """La primera búsqueda por clave no ve la fila (la carrera real): el alta choca contra el índice."""
    original = store._por_idem_key
    vistas = []

    def buscar(idem_key):
        vistas.append(idem_key)
        return None if len(vistas) == 1 else original(idem_key)

    monkeypatch.setattr(store, "_por_idem_key", buscar)


# ── (a) las trece operaciones, con una sola conexión ─────────────────────────────────────────────────


def _repetir_presupuesto(de, cid, mp):
    store = PresupuestoStore(de(cid), cid)
    primero, _ = _presupuesto(store)
    segundo, repetido = _presupuesto(store)
    assert repetido and segundo["id"] == primero["id"]


def _choque_del_presupuesto(de, cid, mp):
    store = PresupuestoStore(de(cid), cid)
    primero, _ = _presupuesto(store)
    _fallar_la_primera_busqueda(store, mp)
    segundo, repetido = _presupuesto(store)
    assert repetido and segundo["id"] == primero["id"]


def _cambiar_estado(de, cid, mp):
    store = PresupuestoStore(de(cid), cid)
    creado, _ = _presupuesto(store)
    assert store.cambiar_estado(creado["id"], "aprobado")["estado"] == "aprobado"


def _cambiar_al_mismo_estado(de, cid, mp):
    store = PresupuestoStore(de(cid), cid)
    creado, _ = _presupuesto(store)
    assert store.cambiar_estado(creado["id"], "pendiente")["estado"] == "pendiente"


def _repetir_gasto(de, cid, mp):
    store = GastoStore(de(cid), cid)
    primero, _ = _gasto(store)
    segundo, repetido = _gasto(store)
    assert repetido and segundo["id"] == primero["id"]


def _choque_del_gasto(de, cid, mp):
    store = GastoStore(de(cid), cid)
    primero, _ = _gasto(store)
    _fallar_la_primera_busqueda(store, mp)
    segundo, repetido = _gasto(store)
    assert repetido and segundo["id"] == primero["id"]


def _portada(de, cid, mp):
    _gasto(GastoStore(de(cid), cid))
    portada = InteligenciaQueries(de(cid), cid).portada()
    assert portada["mes"]["gastos"] == "30.00"


def _margen_por_trabajo(de, cid, mp):
    presupuesto, _ = _presupuesto(PresupuestoStore(de(cid), cid))
    CobroStore(de(cid), cid).registrar_suelto(monto="80", presupuesto_ref=presupuesto["id"])
    margen = InteligenciaQueries(de(cid), cid).margen_por_trabajo()
    assert [(t["eslabon"], t["ref"], t["cobrado"]) for t in margen["trabajos"]] == [
        ("presupuesto", presupuesto["id"], "80.00")]


def _guardar_perfil(de, cid, mp):
    store = PerfilNegocioStore(de(cid), cid)
    assert store.upsert({"nombre_comercial": "Taller"})["nombre_comercial"] == "Taller"


def _alta_dos_veces(de, cid, mp):
    auth_user_id = str(uuid.uuid4())

    class _GoTrue:
        def admin_create_user(self, email, password):
            return {"id": auth_user_id, "email": email}

        def admin_set_claim(self, user_id, cliente_id):
            pass

    sin_cuenta = de(None)
    try:
        primera = signup_and_provision(email="a@example.com", password="x", gotrue=_GoTrue(),
                                       conn_factory=sin_cuenta)
        segunda = signup_and_provision(email="a@example.com", password="x", gotrue=_GoTrue(),
                                       conn_factory=sin_cuenta)
        assert primera["cuenta_nueva"] and not segunda["cuenta_nueva"]
        assert segunda["cliente_id"] == primera["cliente_id"]
    finally:
        conn = psycopg2.connect(os.environ["DATABASE_URL"])
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute("DELETE FROM uc_factory.tenants WHERE auth_user_id = %s", (auth_user_id,))
        conn.close()


def _cliente_repetido(de, cid, mp):
    store = ClienteStore(de(cid), cid)
    store.crear(nombre="Kiosco")
    with pytest.raises(ClienteDuplicado):
        store.crear(nombre="Kiosco")


def _cliente_forzado(de, cid, mp):
    store = ClienteStore(de(cid), cid)
    primero = store.crear(nombre="Kiosco")
    segundo = store.crear(nombre="Kiosco", forzar=True)
    assert segundo["id"] != primero["id"]


def _renombrar_a_uno_que_existe(de, cid, mp):
    store = ClienteStore(de(cid), cid)
    store.crear(nombre="Kiosco")
    otro = store.crear(nombre="Panadería")
    with pytest.raises(ClienteDuplicado):
        store.editar(otro["id"], {"nombre": "Kiosco"})


_OPERACIONES = (
    _repetir_presupuesto, _choque_del_presupuesto, _cambiar_estado, _cambiar_al_mismo_estado, _repetir_gasto,
    _choque_del_gasto, _portada, _margen_por_trabajo, _guardar_perfil, _alta_dos_veces, _cliente_repetido,
    _cliente_forzado, _renombrar_a_uno_que_existe)


@pytest.mark.parametrize("operacion", _OPERACIONES, ids=lambda f: f.__name__.strip("_"))
def test_a_con_una_sola_conexion_la_operacion_termina(operacion, pool, cuentas, monkeypatch):
    operacion(_con_tenant(pool), cuentas(), monkeypatch)


# ── (b) bajo carga ───────────────────────────────────────────────────────────────────────────────────


def test_b_16_hilos_sobre_10_conexiones_no_se_bloquean(cuentas):
    de = _con_tenant(pool_de_conexiones(os.environ["DATABASE_URL"], maxconn=10, timeout=5.0))
    errores: list[BaseException] = []
    vueltas: list[int] = []

    def trabajar(cid: str) -> None:
        store, tablero = PresupuestoStore(de(cid), cid), InteligenciaQueries(de(cid), cid)
        for i in range(10):
            try:
                creado, _ = _presupuesto(store, idem_key=f"k{i}")
                store.cambiar_estado(creado["id"], "aprobado")
                tablero.portada()
                vueltas.append(i)
            except BaseException as exc:  # noqa: BLE001 — se cuentan todos
                errores.append(exc)

    hilos = [threading.Thread(target=trabajar, args=(cuentas(),)) for _ in range(16)]
    for h in hilos:
        h.start()
    for h in hilos:
        h.join(120)
    assert errores == []
    assert len(vueltas) == 160


# ── (c) y (d) un error con la conexión tomada igual llega a la tabla de errores ──────────────────────


def _traumas(cid: str) -> list[str]:
    conn = _con_tenant(lambda: psycopg2.connect(os.environ["DATABASE_URL"]))(cid)()
    with conn.cursor() as cur:
        cur.execute("SELECT error_type FROM uc_factory.copiloto_traumas WHERE cliente_id = %s", (cid,))
        filas = [f[0] for f in cur.fetchall()]
    conn.close()
    return filas


def _falla_con_la_conexion_tomada(factory, cid: str) -> None:
    # `marcar_factura` pide la conexión sin `with` ni `closing`: sólo la suelta limpiar el error.
    PresupuestoStore(factory, cid).marcar_factura("no-es-un-numero", None)


def test_c_una_ruta_que_falla_con_la_conexion_tomada_deja_su_fila(pool, cuentas):
    cid = cuentas()
    factory = _con_tenant(pool)(cid)
    app = FastAPI()

    async def _del_borde() -> str:
        declarar_tenant(cid)
        return cid

    registrar_captura_global(app, traumas=fabrica_desde(factory))

    @app.get("/revienta")
    def _revienta(_cid: str = Depends(_del_borde)):  # noqa: B008
        _falla_con_la_conexion_tomada(factory, cid)

    respuesta = TestClient(app, raise_server_exceptions=False).get("/revienta")
    assert respuesta.status_code == 500
    assert _traumas(cid) == ["InvalidTextRepresentation"]


_FABRICA_DE_LA_ACTIVITY: dict = {}


@activity.defn
async def _activity_que_falla(payload: dict) -> None:
    factory = _FABRICA_DE_LA_ACTIVITY["factory"]
    await asyncio.to_thread(_falla_con_la_conexion_tomada, factory, payload["cliente_id"])


@workflow.defn
class _Falla:
    @workflow.run
    async def run(self, payload: dict) -> None:
        await workflow.execute_activity(
            _activity_que_falla, payload, start_to_close_timeout=timedelta(seconds=20),
            retry_policy=RetryPolicy(maximum_attempts=1))


@pytest.mark.asyncio
async def test_d_una_activity_que_falla_con_la_conexion_tomada_deja_su_fila(pool, cuentas):
    cid = cuentas()
    factory = _FABRICA_DE_LA_ACTIVITY["factory"] = _con_tenant(pool)(cid)
    cola = f"q-{uuid.uuid4()}"
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=cola, workflows=[_Falla], activities=[_activity_que_falla],
                          workflow_runner=UnsandboxedWorkflowRunner(),
                          interceptors=[CapturaDeErroresInterceptor(traumas=fabrica_desde(factory))]):
            with pytest.raises(Exception, match="Workflow execution failed"):
                await env.client.execute_workflow(
                    _Falla.run, {"cliente_id": cid}, id=f"wf-{uuid.uuid4()}", task_queue=cola)
    assert _traumas(cid) == ["InvalidTextRepresentation"]


# ── (e) la conexión devuelta ─────────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("con_error", [False, True])
def test_e_salir_del_with_devuelve_la_conexion(pool, con_error):
    conn = pool()
    try:
        with conn:
            if con_error:
                raise ZeroDivisionError
    except ZeroDivisionError:
        pass
    with pytest.raises(psycopg2.InterfaceError):
        conn.cursor()
    conn.close()      # cerrar de nuevo no hace nada
    otra = pool()     # el único lugar volvió; la segunda cuenta usa la misma conexión física
    with pytest.raises(psycopg2.InterfaceError):
        conn.cursor()
    otra.close()


def test_e_una_conexion_tomada_hace_esperar_a_la_siguiente(pool):
    tomada = pool()
    with pytest.raises(TimeoutError):
        pool()
    tomada.close()


# ── (f) el control de los tests avisa ────────────────────────────────────────────────────────────────


_FALSO_STORE = """
def dos(fabrica):
    a = fabrica()
    b = fabrica()

def traga(fabrica):
    a = fabrica()
    try:
        fabrica()
    except AssertionError:
        pass

def una_a_la_vez(fabrica):
    a = fabrica()
    a.close()
    b = fabrica()
    b.close()
"""


def _falso_store() -> dict:
    nombres: dict = {}
    exec(compile(_FALSO_STORE, "falso_store.py", "exec"), nombres)  # noqa: S102
    return nombres


def test_f_pedir_una_segunda_conexion_falla(cuentas):
    with pytest.raises(AssertionError, match="segunda conexión"):
        with _una_por_operacion() as factory_de:
            _falso_store()["dos"](factory_de(cuentas()))


def test_f_el_aviso_no_se_pierde_aunque_el_producto_se_lo_trague(cuentas):
    with pytest.raises(AssertionError, match="falso_store.py.*segunda conexión"):
        with _una_por_operacion() as factory_de:
            _falso_store()["traga"](factory_de(cuentas()))


def test_f_devolver_la_primera_antes_de_pedir_no_avisa(cuentas):
    with _una_por_operacion() as factory_de:
        _falso_store()["una_a_la_vez"](factory_de(cuentas()))


def test_f_un_pedido_en_espera_no_retiene_la_conexion_de_otro_hilo(cuentas, monkeypatch):
    """B104: mientras un hilo espera su conexión, el control no puede seguir sujetando la que vio de otro."""
    import conftest

    tomar = {}
    exec(compile("def tomar(f):\n    return f()\n", "falso_store.py", "exec"), tomar)  # noqa: S102
    esperando, seguir = threading.Event(), threading.Event()
    real = conftest._prestar_del_pool

    def prestar():
        if threading.current_thread().name == "otro":
            esperando.set()
            assert seguir.wait(10)
        return real()

    monkeypatch.setattr(conftest, "_prestar_del_pool", prestar)
    with _una_por_operacion() as factory_de:
        factory = factory_de(cuentas())
        primera = tomar["tomar"](factory)
        otro = threading.Thread(target=tomar["tomar"], args=(factory,), name="otro")
        otro.start()
        try:
            assert esperando.wait(10)
            del primera                          # este hilo ya la devolvió
            tomar["tomar"](factory)
        finally:
            seguir.set()
            otro.join()


# ── (g) hostil: la conexión reusada no deja tocar lo de otra cuenta ──────────────────────────────────


def test_g_con_la_misma_conexion_una_cuenta_no_toca_lo_de_otra(pool, cuentas):
    de = _con_tenant(pool)
    a, b = cuentas(), cuentas()
    de_a, de_b = PresupuestoStore(de(a), a), PresupuestoStore(de(b), b)
    creado, _ = _presupuesto(de_a)

    assert de_b.cambiar_estado(creado["id"], "aprobado") is None
    assert de_a.detalle(creado["id"])["estado"] == "pendiente"
    propio, repetido = _presupuesto(de_b)
    assert not repetido and propio["id"] != creado["id"]
