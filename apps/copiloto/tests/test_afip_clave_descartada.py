"""La clave fiscal que nadie va a usar no queda guardada. Ruta real, store real contra Postgres y, para las
altas, el arranque de producción contra un Temporal de verdad."""
from __future__ import annotations

import asyncio
import os
import uuid

import httpx
import pytest
import pytest_asyncio
from fastapi import FastAPI, Header
from temporalio.testing import WorkflowEnvironment

from afip_credential_store import AfipSecretHandoff, ClaveFiscal
from afip_web import create_afip_app
from web import make_start_onboarding
from test_afip_onboarding import CredStoreFake

pytestmark = pytest.mark.skipif(not os.environ.get("DATABASE_URL"), reason="requiere Postgres (DATABASE_URL)")

CUIT = "20111111112"


class _Crypto:
    def encrypt(self, x):
        return x

    def decrypt(self, x):
        return x


@pytest.fixture
def cuentas(conn_de_tenant):
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    yield a, b
    for cid in (a, b):
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            cur.execute("DELETE FROM uc_factory.afip_secret_handoff WHERE cliente_id=%s", (cid,))
        conn.close()


@pytest.fixture
def guardadas(conn_de_tenant):
    def _guardadas(cid) -> list[str]:
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            cur.execute("SELECT handle::text FROM uc_factory.afip_secret_handoff WHERE cliente_id=%s", (cid,))
            filas = [f[0] for f in cur.fetchall()]
        conn.close()
        return filas
    return _guardadas


def _store(conn_de_tenant, cid):
    return AfipSecretHandoff(conn_de_tenant(cid), cid, _Crypto())


def test_usar_una_clave_vencida_no_la_entrega_ni_la_deja(conn_de_tenant, cuentas, guardadas):
    a, _ = cuentas
    store = _store(conn_de_tenant, a)
    vencida = store.stash(ClaveFiscal("k"), ttl_segundos=-1)

    assert store.consume(vencida) is None
    assert guardadas(a) == []


def test_guardar_otra_borra_las_vencidas_de_esa_cuenta_y_ninguna_de_otra(conn_de_tenant, cuentas, guardadas):
    a, b = cuentas
    _store(conn_de_tenant, a).stash(ClaveFiscal("vieja"), ttl_segundos=-1)
    de_b = _store(conn_de_tenant, b).stash(ClaveFiscal("vieja de B"), ttl_segundos=-1)

    nueva = _store(conn_de_tenant, a).stash(ClaveFiscal("nueva"))

    assert guardadas(a) == [nueva]
    assert guardadas(b) == [de_b]


def test_purgar_borra_solo_las_de_su_cuenta_aun_sin_la_proteccion_de_la_base(cuentas):
    """El filtro por cuenta de la sentencia, con la protección por fila apagada en una transacción que se
    revierte."""
    import psycopg2
    a, b = cuentas
    conn = psycopg2.connect(os.environ["DATABASE_URL"])

    class _SinCerrar:
        def cursor(self):
            return conn.cursor()

    try:
        with conn.cursor() as cur:
            cur.execute("ALTER TABLE uc_factory.afip_secret_handoff NO FORCE ROW LEVEL SECURITY")
            for cid in (a, b):
                cur.execute("INSERT INTO uc_factory.afip_secret_handoff (cliente_id, handle, secreto_enc, expira_at) "
                            "VALUES (%s,%s,'x', now() - interval '1 minute')", (cid, str(uuid.uuid4())))

        assert AfipSecretHandoff(_SinCerrar, a, _Crypto()).purgar_vencidos() == 1

        with conn.cursor() as cur:
            cur.execute("SELECT cliente_id::text FROM uc_factory.afip_secret_handoff WHERE cliente_id IN (%s,%s)",
                        (a, b))
            assert [f[0] for f in cur.fetchall()] == [b]
    finally:
        conn.rollback()
        conn.close()


class _PerfilGuardado:
    """En producción `/afip/conectar` exige el perfil fiscal guardado."""

    def get(self, cuit):
        return {"cuit": cuit, "condicion_iva": "monotributo", "punto_venta": 0}


def _app(conn_de_tenant, start_onboarding) -> FastAPI:
    async def require_tenant(x_t: str = Header()) -> str:
        return x_t

    afip = create_afip_app(
        require_tenant=require_tenant, perfil_store_factory=lambda cid: _PerfilGuardado(), cred_store_factory=lambda cid: CredStoreFake(),
        handoff_factory=lambda cid: _store(conn_de_tenant, cid), start_onboarding=start_onboarding,
        consultar_onboarding=lambda *a, **k: None)
    app = FastAPI()
    app.include_router(afip.router)
    return app


async def _conectar(app, cid, clave):
    transporte = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with httpx.AsyncClient(transport=transporte, base_url="http://test") as cliente:
        return await cliente.post("/afip/conectar", headers={"x-t": cid},
                                  json={"cuit": CUIT, "usuario": CUIT, "clave_fiscal": clave, "ambiente": "prod"})


@pytest_asyncio.fixture
async def temporal():
    async with await WorkflowEnvironment.start_local() as env:
        yield env.client


@pytest.mark.asyncio
@pytest.mark.parametrize("a_la_vez", [False, True], ids=["seguidos", "a_la_vez"])
async def test_dos_toques_dejan_un_alta_y_su_clave(temporal, conn_de_tenant, cuentas, guardadas, a_la_vez):
    a, _ = cuentas
    app = _app(conn_de_tenant, make_start_onboarding(temporal, task_queue=f"q-{uuid.uuid4()}"))
    pedidos = [_conectar(app, a, "primera"), _conectar(app, a, "segunda")]

    if a_la_vez:
        respuestas = await asyncio.gather(*pedidos)
    else:
        respuestas = [await p for p in pedidos]

    assert [r.status_code for r in respuestas] == [200, 200], [r.text for r in respuestas]
    assert len({r.json()["workflow_id"] for r in respuestas}) == 1
    # Queda la clave del alta que corre, y sirve: la otra se descartó.
    wf = temporal.get_workflow_handle(respuestas[0].json()["workflow_id"])
    arranque = [e async for e in wf.fetch_history_events()][0].workflow_execution_started_event_attributes
    _cid, _cuit, handle, _ambiente = [__import__("json").loads(p.data) for p in arranque.input.payloads]
    assert guardadas(a) == [handle]
    clave = _store(conn_de_tenant, a).consume(handle).revelar()
    assert clave in ("primera", "segunda")
    if not a_la_vez:
        assert clave == "primera"
    await wf.terminate()


@pytest.mark.asyncio
async def test_si_el_arranque_falla_la_ruta_falla_y_no_queda_la_clave(conn_de_tenant, cuentas, guardadas):
    a, _ = cuentas

    async def sin_temporal(*_a, **_k):
        raise RuntimeError("Temporal no contesta")

    r = await _conectar(_app(conn_de_tenant, sin_temporal), a, "k")

    assert r.status_code == 500
    assert guardadas(a) == []
