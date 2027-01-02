"""Tests adversariales de aislamiento cross-tenant (Task 10 — REGLA DURA, precondición de merge).

El worker usa el rol OWNER de DATABASE_URL (bypassa RLS): la barrera EFECTIVA de todo el Copiloto
es el filtro `cliente_id` EXPLÍCITO en cada query + el `context_factory` que ata ESE cliente_id al
del request. Si ese filtro se rompiera en cualquier capa (store, context_factory, auth, ruta HTTP),
un tenant podría leer/operar sobre los datos de otro. Cada test acá simula un ATACANTE: siembra
datos de un tenant B, e intenta acceder con la identidad/credencial de un tenant A, y assert
DENEGACIÓN — nunca solo el happy-path de "cada quien ve lo suyo" (eso ya está cubierto en
test_mp_credential_store.py/test_context_factory.py/test_web_app.py; acá se ejercita el camino
HOSTIL de punta a punta, incluida la capa HTTP con una sola instancia de app sirviendo a los dos
tenants por token, contra la DB REAL del VPS).

Corre contra Postgres real (DATABASE_URL, dev loop `deploy_sync_test.sh`). Cada test siembra
auth_user_id/cliente_id/seller/session_id ÚNICOS (uuid4 + sufijo random) y el fixture `two_tenants`
limpia TODA la huella en el teardown — correr la suite 2x no rompe por residuos ni colisiona con
datos reales."""
from __future__ import annotations

import re
import os
import sys
import uuid
from types import SimpleNamespace
from pathlib import Path

import pytest


from fastapi import HTTPException, Request  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from datetime import date  # noqa: E402
from decimal import Decimal  # noqa: E402

import web as web_module  # noqa: E402
from auth import resolve_cliente_id  # noqa: E402
from clients.agent.providers.crypto import FernetCrypto  # noqa: E402
from context_factory import make_context_factory  # noqa: E402
from contexto_tenant import conexion_con_tenant, declarar_tenant  # noqa: E402
from concepto_store import ConceptoStore  # noqa: E402
from actividad_store import ActividadStore  # noqa: E402
from actividad_web import create_actividad_app  # noqa: E402
from afip_comprobante_store import AfipComprobanteStore  # noqa: E402
from afip_web import create_afip_app  # noqa: E402
from cliente_store import ClienteStore  # noqa: E402
from clientes_web import create_clientes_app  # noqa: E402
from cobro_store import CobroStore  # noqa: E402
from contabilidad_web import create_contabilidad_app  # noqa: E402
from gasto_store import GastoStore  # noqa: E402
from gastos_web import create_gastos_app  # noqa: E402
from mi_dia_web import create_mi_dia_app  # noqa: E402
from mp_credential_store import MpCredentialStore  # noqa: E402
from perfil_negocio_store import PerfilNegocioStore  # noqa: E402
from presupuestos_web import create_presupuestos_app  # noqa: E402
from presupuesto_store import PresupuestoStore  # noqa: E402
from trabajo_store import TrabajoStore  # noqa: E402
from tenant_onboarding_store import TenantOnboardingStore  # noqa: E402
from tenant_legal_store import LEGAL_VERSION_VIGENTE, TenantLegalStore  # noqa: E402
from mp_payment_store import MpPaymentStore  # noqa: E402
from mp_web import create_mp_app  # noqa: E402
from reply_store import make_pg_reply_sink, read_replies  # noqa: E402

pytestmark = pytest.mark.skipif(not os.environ.get("DATABASE_URL"),
                                reason="requiere Postgres del VPS (DATABASE_URL)")

_SCHEMA = "uc_factory"


def _conn_factory_cruda():
    """SOLO para `uc_factory.tenants`: la tabla no tiene RLS (resuelve el tenant, no puede exigirlo
    de antemano) y `resolve_cliente_id` la consulta antes de que exista un tenant que declarar --
    es el mismo camino que usa el `require_tenant` real (`auth.py::resolve_cliente_id`)."""
    import psycopg2

    def f():
        c = psycopg2.connect(os.environ["DATABASE_URL"])
        c.autocommit = True
        return c
    return f


def _payment(pid: str, amount: float) -> dict:
    return {"id": pid, "status": "approved", "transaction_amount": amount,
            "external_reference": "adv-test", "payer": {"email": "adv@test.invalid"},
            "date_approved": "2026-07-03T00:00:00Z"}


class _Tenant:
    """Datos de un tenant sembrado en la DB real por el fixture `two_tenants`."""

    def __init__(self, *, auth_user_id: str, cliente_id: str, seller: str, session_id: str, token: str) -> None:
        self.auth_user_id = auth_user_id
        self.cliente_id = cliente_id
        self.seller = seller
        self.session_id = session_id
        self.token = token


@pytest.fixture
def crypto(monkeypatch):
    monkeypatch.setenv("COPILOTO_FERNET_KEY", FernetCrypto.generate_key())
    return FernetCrypto()


@pytest.fixture
def two_tenants(crypto, conn_de_tenant):
    """Siembra 2 tenants A/B en la DB REAL: fila `tenants`, credencial MP propia (seller distinto),
    reply propio (session_id distinto) y pago propio (amount distinto). uuid4 + sufijo random ->
    idempotente entre corridas (jamás colisiona con datos previos); teardown borra TODA la huella
    de (A, B) en las 4 tablas.

    `tenants` (sin RLS) se siembra/borra con conexión cruda -- es la tabla que resuelve el tenant, no
    puede exigirlo de antemano. Las otras 3 (`mp_credentials`, `copiloto_web_replies`, `mp_payments`)
    tienen `FORCE ROW LEVEL SECURITY`: cada escritura nace con `conn_de_tenant(cliente_id)`, como el
    borde real."""
    cf_cruda = _conn_factory_cruda()
    suffix = uuid.uuid4().hex[:8]
    a = _Tenant(auth_user_id=str(uuid.uuid4()), cliente_id=str(uuid.uuid4()),
                seller=f"seller-A-{suffix}", session_id=f"sess-A-{suffix}", token=f"TOKEN-A-{suffix}")
    b = _Tenant(auth_user_id=str(uuid.uuid4()), cliente_id=str(uuid.uuid4()),
                seller=f"seller-B-{suffix}", session_id=f"sess-B-{suffix}", token=f"TOKEN-B-{suffix}")

    conn = cf_cruda()
    with conn.cursor() as cur:
        for t, email in ((a, f"adv-a-{suffix}@test.invalid"), (b, f"adv-b-{suffix}@test.invalid")):
            cur.execute(
                f"INSERT INTO {_SCHEMA}.tenants (auth_user_id, cliente_id, email, composio_user_id) "
                f"VALUES (%s,%s,%s,%s)", (t.auth_user_id, t.cliente_id, email, t.cliente_id))

    MpCredentialStore(conn_de_tenant(a.cliente_id), a.cliente_id, crypto).save(
        a.seller, access_token="AT-A", refresh_token="RT-A", expires_at=1)
    MpCredentialStore(conn_de_tenant(b.cliente_id), b.cliente_id, crypto).save(
        b.seller, access_token="AT-B", refresh_token="RT-B", expires_at=1)

    sink_a = make_pg_reply_sink(conn_de_tenant(a.cliente_id))
    sink_a(a.cliente_id, a.session_id, "reply de A", None)
    sink_b = make_pg_reply_sink(conn_de_tenant(b.cliente_id))
    sink_b(b.cliente_id, b.session_id, "reply de B", None)

    MpPaymentStore(conn_de_tenant(a.cliente_id), a.cliente_id).upsert_from_payment(
        _payment(f"pay-A-{suffix}", 111.0), seller_user_id=a.seller)
    MpPaymentStore(conn_de_tenant(b.cliente_id), b.cliente_id).upsert_from_payment(
        _payment(f"pay-B-{suffix}", 222.0), seller_user_id=b.seller)

    yield a, b

    for cid in (a.cliente_id, b.cliente_id):
        conn_propia = conn_de_tenant(cid)()
        try:
            with conn_propia.cursor() as cur:
                cur.execute(f"DELETE FROM {_SCHEMA}.copiloto_web_replies WHERE cliente_id=%s", (cid,))
                cur.execute(f"DELETE FROM {_SCHEMA}.mp_payments WHERE cliente_id=%s", (cid,))
                cur.execute(f"DELETE FROM {_SCHEMA}.mp_credentials WHERE cliente_id=%s", (cid,))
                cur.execute(f"DELETE FROM {_SCHEMA}.copiloto_perfil_negocio WHERE cliente_id=%s", (cid,))
        finally:
            conn_propia.close()

    cleanup_conn = cf_cruda()
    with cleanup_conn.cursor() as cur:
        for cid in (a.cliente_id, b.cliente_id):
            cur.execute(f"DELETE FROM {_SCHEMA}.tenants WHERE cliente_id=%s", (cid,))


# --- Store-level (MpCredentialStore / reply_store / MpPaymentStore) ---------------


def test_adversarial_credential_store_a_cannot_read_b_creds(two_tenants, crypto, conn_de_tenant):
    """A conoce (o adivina) el seller_user_id de B y pide esa credencial CON SU PROPIO cliente_id.
    Si el filtro cliente_id se hubiera perdido en el WHERE de `MpCredentialStore.get`, esto
    devolvería la credencial de B (fail-open). Debe ser None.

    Ahora hay DOS barreras: el filtro `cliente_id` del store, y el RLS de la conexión de A (declarada
    con `conn_de_tenant(a.cliente_id)`), que ya no puede ver la fila física de B."""
    a, b = two_tenants
    store_a = MpCredentialStore(conn_de_tenant(a.cliente_id), a.cliente_id, crypto)
    assert store_a.get(b.seller) is None


def test_adversarial_credential_store_first_seller_never_leaks_b(two_tenants, crypto, conn_de_tenant):
    """`first_seller_user_id()` (usado por `/me` y `context_factory` para resolver el seller sin env
    manual) debe resolver SIEMPRE el seller del cliente_id con el que se construyó el store, nunca
    el de otro tenant aunque ambos tengan filas en la misma tabla física."""
    a, b = two_tenants
    assert MpCredentialStore(conn_de_tenant(a.cliente_id), a.cliente_id, crypto).first_seller_user_id() == a.seller
    assert MpCredentialStore(conn_de_tenant(b.cliente_id), b.cliente_id, crypto).first_seller_user_id() == b.seller


def test_adversarial_reply_store_a_cannot_read_b_session(two_tenants, conn_de_tenant):
    """A conoce el session_id de B (ej. lo vio en un log/URL) y lo consulta con SU PROPIO
    cliente_id. Si `read_replies` filtrara solo por session_id (sin cliente_id), devolvería el
    reply de B. Debe ser vacío.

    Ahora hay DOS barreras: el filtro `cliente_id` de `read_replies`, y el RLS de la conexión de A
    (declarada con `conn_de_tenant(a.cliente_id)`)."""
    a, b = two_tenants
    assert read_replies(conn_de_tenant(a.cliente_id), a.cliente_id, b.session_id, 0) == []
    # control positivo: A SÍ ve su propio reply con su propio session_id -- si este control
    # fallara, el assert de arriba sería vacuo (pasaría igual con la ruta rota de otra forma).
    own = read_replies(conn_de_tenant(a.cliente_id), a.cliente_id, a.session_id, 0)
    assert [r["reply_text"] for r in own] == ["reply de A"]


def test_adversarial_payment_store_isolation_and_cash_sum_per_tenant(two_tenants, conn_de_tenant):
    """El BI de caja de A no debe listar NI sumar el pago de B. Si el filtro cliente_id faltara en
    `list_payments`/`sum_approved`, `sum_approved()` de A daría 333.0 (111+222) en vez de 111.0 --
    un tenant vería (y facturaría) la caja de otro."""
    a, b = two_tenants
    store_a = MpPaymentStore(conn_de_tenant(a.cliente_id), a.cliente_id)
    rows = store_a.list_payments()
    assert len(rows) == 1 and rows[0]["amount"] == 111.0
    assert store_a.sum_approved() == 111.0


# --- context_factory / auth (resolución per-request) ------------------------------


def test_adversarial_context_factory_binds_to_a_never_b(two_tenants, crypto):
    """El `TenantCtx` armado con `conv={"cliente_id": A}` debe atar TODO (el store y el seller
    resuelto) a A -- nunca al seller de B, aunque la misma factory sirva ambos tenants en el mismo
    proceso (patrón real: 1 worker, N tenants por request).

    Con RLS, el `conn_factory` de `context_factory` tiene que nacer declarando el tenant -- igual que
    en producción (`worker_b.py`: `conexion_con_tenant(_conn_crudo)` + `declarar_tenant(cliente_id)`
    antes de invocar la factory, costura C3)."""
    a, b = two_tenants
    cf = conexion_con_tenant(_conn_factory_cruda())
    declarar_tenant(a.cliente_id)
    try:
        factory = make_context_factory(conn_factory=cf, crypto=crypto)
        ctx_a = factory({"cliente_id": a.cliente_id})
    finally:
        declarar_tenant(None)
    assert ctx_a.mp_cred_store._cid == a.cliente_id
    assert ctx_a.mp_seller_user_id == a.seller
    assert ctx_a.mp_seller_user_id != b.seller


def test_adversarial_resolve_cliente_id_never_returns_other_tenant(two_tenants):
    """`resolve_cliente_id` (camino crítico de `require_tenant`) resuelve el `sub` del JWT de A al
    cliente_id de A -- nunca al de B, ni siquiera devuelve un valor ambiguo cuando ambos tenants
    están sembrados en la misma tabla. Contra `uc_factory.tenants`, que no tiene RLS -- es la tabla
    que resuelve el tenant, no puede exigirlo de antemano (mismo camino que el `require_tenant`
    real)."""
    a, b = two_tenants
    cf = _conn_factory_cruda()
    assert resolve_cliente_id(cf, a.auth_user_id) == a.cliente_id
    assert resolve_cliente_id(cf, a.auth_user_id) != b.cliente_id
    assert resolve_cliente_id(cf, b.auth_user_id) == b.cliente_id


# --- HTTP (misma instancia de app, distinguida SOLO por el Bearer token) ----------


class _RequireTenantByToken:
    """Fake de `require_tenant`: en vez de un cliente_id horneado (patrón de test_web_app.py, que
    alcanza para probar wiring), resuelve el cliente_id del BEARER TOKEN del request vía un dict.
    Con esto, la MISMA instancia de `FastAPI` app sirve a A o a B según el token que llegue --
    si una ruta ignorara `Depends(require_tenant)` y usara un cliente_id de closure/global, este
    fake lo delataría porque los dos tokens golpean la misma app.

    También `declarar_tenant(cliente_id)` -- igual que el `require_tenant` real (`auth.py`) -- porque
    el `conn_factory` de la app está envuelto con `conexion_con_tenant`: sin esto, con RLS, cada ruta
    vería 0 filas para los dos tenants, y el test no distinguiría "aislado" de "roto".

    `async def __call__`, NO `def`: medido en `auth.py::make_require_tenant` que una dependencia SYNC
    de FastAPI corre en un threadpool y el `ContextVar` que setea no llega al handler (0 filas, sin
    error). Con `def` acá el control positivo del test fallaría igual que si el aislamiento real
    estuviera roto -- sería el instrumento fallando, no la app."""

    def __init__(self, token_to_cid: dict[str, str]) -> None:
        self._token_to_cid = token_to_cid

    async def __call__(self, request: Request) -> str:
        authorization = request.headers.get("Authorization", "")
        scheme, _, token = authorization.partition(" ")
        if scheme.lower() != "bearer" or token not in self._token_to_cid:
            raise HTTPException(status_code=401, detail="invalid test token")
        cliente_id = self._token_to_cid[token]
        declarar_tenant(cliente_id)
        return cliente_id


class _NoopMpGateway:
    """Solo se usa para construir `mp_app`/`create_web_app` -- ninguna ruta de este archivo llama
    a MercadoPago real; `/mp/*` ya está cubierto en test_connect_endpoints.py/test_mp_web.py."""

    def connect_url(self, state: str) -> str:
        return f"https://mp.example/auth?state={state}"

    def exchange_code(self, code):  # pragma: no cover - no ejercitado acá
        raise NotImplementedError

    def verify_webhook(self, *a, **k):  # pragma: no cover - no ejercitado acá
        return False

    def get_payment(self, *a, **k):  # pragma: no cover - no ejercitado acá
        raise NotImplementedError


class _SpyComposioGateway:
    """`connections`: cliente_id -> lista de conexiones ACTIVE (para probar que /me no filtra
    composio_connected de un tenant hacia otro). `eventos_por_user`: cliente_id -> resultado crudo
    de FIND_EVENT (para CAL1: cada tenant tiene SUS propios eventos "reales" en Composio, y el test
    adversarial verifica que A nunca reciba los de B)."""

    def __init__(self, connections: dict[str, list] | None = None,
                eventos_por_user: dict[str, dict] | None = None) -> None:
        self._connections = connections or {}
        self._eventos_por_user = eventos_por_user or {}
        self.execute_calls: list[dict] = []

    def list_connections(self, user_id: str) -> list:
        return self._connections.get(user_id, [])

    def authorize(self, user_id: str, toolkit: str) -> str:
        return f"https://composio.example/connect?user={user_id}&toolkit={toolkit}"

    def execute(self, slug: str, *, user_id: str, arguments: dict, confirmed: bool) -> dict:
        self.execute_calls.append({"slug": slug, "user_id": user_id, "arguments": arguments})
        return self._eventos_por_user.get(user_id, {"data": {"items": []}})


def _build_http_app(two_tenants, crypto, *, composio_connections=None):
    """`cf` envuelto con `conexion_con_tenant` -- igual que `serve.py::_conn_factory_from_env` en
    producción -- porque `create_web_app` usa el `conn_factory` que recibe directo, sin volver a
    envolverlo (la declaración del tenant es responsabilidad del composition root, no de la app)."""
    a, b = two_tenants
    cf = conexion_con_tenant(_conn_factory_cruda())
    token_to_cid = {a.token: a.cliente_id, b.token: b.cliente_id}
    mp_app = create_mp_app(
        gateway=_NoopMpGateway(), crypto=crypto,
        cred_store_factory=lambda cid: MpCredentialStore(cf, cid, crypto),
        payment_store_factory=lambda cid: MpPaymentStore(cf, cid))
    app = web_module.create_web_app(
        temporal_client=None, adapter=None, conn_factory=cf,
        require_tenant=_RequireTenantByToken(token_to_cid),
        mp_app=mp_app, gotrue=None, mp_gateway=_NoopMpGateway(),
        composio_gateway=_SpyComposioGateway(composio_connections))
    return app


def _build_mi_dia_http_app(two_tenants, *, gw: _SpyComposioGateway):
    """Mismo criterio que `_build_http_app`: UNA instancia de `mi_dia_app`, distinguida sólo por el
    Bearer token, para que un `require_tenant` roto (closure/global en vez de `Depends`) se delate
    con los dos tenants golpeando el mismo proceso -- acá aplicado a `/mi-dia/calendario` (CAL1)."""
    a, b = two_tenants
    token_to_cid = {a.token: a.cliente_id, b.token: b.cliente_id}
    return create_mi_dia_app(require_tenant=_RequireTenantByToken(token_to_cid), composio_gateway=gw)


def test_adversarial_http_calendario_a_cannot_read_b_events(two_tenants):
    """CAL1: A y B tienen cada uno sus propios eventos "reales" en Composio (simulados por
    `_SpyComposioGateway.eventos_por_user`, indexados por cliente_id). Con el token de A, el
    endpoint NUNCA debe devolver ni pedirle a Composio los eventos de B -- si `/mi-dia/calendario`
    derivara el `user_id` de otra fuente que no fuera `Depends(require_tenant)`, este test lo cazaría
    (mismo patrón que `test_adversarial_http_reply_endpoint_a_cannot_read_b_session`)."""
    a, b = two_tenants
    eventos_por_user = {
        a.cliente_id: {"data": {"items": [{"id": "evt-a", "summary": "Evento de A", "start": {}}]}},
        b.cliente_id: {"data": {"items": [{"id": "evt-b", "summary": "Evento de B", "start": {}}]}},
    }
    gw = _SpyComposioGateway(eventos_por_user=eventos_por_user)
    client = TestClient(_build_mi_dia_http_app(two_tenants, gw=gw))

    r_a = client.get("/mi-dia/calendario", headers={"Authorization": f"Bearer {a.token}"})
    assert r_a.status_code == 200
    assert [e["id"] for e in r_a.json()["eventos"]] == ["evt-a"]

    # control positivo (mismo proceso, token distinto): B ve SUS propios eventos, no los de A ni una
    # respuesta vacía por accidente -- sin esto, un endpoint que siempre devolviera [] pasaría el
    # assert de arriba por la razón equivocada.
    r_b = client.get("/mi-dia/calendario", headers={"Authorization": f"Bearer {b.token}"})
    assert r_b.status_code == 200
    assert [e["id"] for e in r_b.json()["eventos"]] == ["evt-b"]

    assert [c["user_id"] for c in gw.execute_calls] == [a.cliente_id, b.cliente_id]
    declarar_tenant(None)  # higiene: no dejar el ContextVar de proceso apuntando a B entre tests


def test_adversarial_http_calendario_con_rango_a_cannot_read_b_events(two_tenants):
    """K-13: mismo aislamiento que CAL1 pero CON `?desde&hasta` de 7 días. La ventana ampliada no puede
    cambiar de quién es el `user_id` que viaja a Composio: A pide 7 días y a Composio sólo llega A, con el
    rango pedido; nada de B se lee ni se devuelve."""
    a, b = two_tenants
    eventos_por_user = {
        a.cliente_id: {"data": {"items": [{"id": "evt-a", "summary": "Evento de A", "start": {}}]}},
        b.cliente_id: {"data": {"items": [{"id": "evt-b", "summary": "Evento de B", "start": {}}]}},
    }
    gw = _SpyComposioGateway(eventos_por_user=eventos_por_user)
    client = TestClient(_build_mi_dia_http_app(two_tenants, gw=gw))
    rango = {"desde": "2026-09-22", "hasta": "2026-09-28"}

    r_a = client.get("/mi-dia/calendario", params=rango, headers={"Authorization": f"Bearer {a.token}"})
    assert r_a.status_code == 200
    assert [e["id"] for e in r_a.json()["eventos"]] == ["evt-a"]
    assert [c["user_id"] for c in gw.execute_calls] == [a.cliente_id]   # a Composio no llegó B
    args = gw.execute_calls[0]["arguments"]
    assert "2026-09-22" in args["time_min"] and "2026-09-28" in args["time_max"]   # el rango pedido viajó

    # control positivo: B con el mismo rango ve SUS eventos (un endpoint que devolviera vacío pasaría lo de arriba).
    r_b = client.get("/mi-dia/calendario", params=rango, headers={"Authorization": f"Bearer {b.token}"})
    assert [e["id"] for e in r_b.json()["eventos"]] == ["evt-b"]
    assert [c["user_id"] for c in gw.execute_calls] == [a.cliente_id, b.cliente_id]
    declarar_tenant(None)


def test_adversarial_http_reply_endpoint_a_cannot_read_b_session(two_tenants, crypto):
    """A nivel HTTP: token de A + `session_id` de B (ej. adivinado/leakeado por otro canal) -> el
    front-door NUNCA debe devolver el reply de B. Si `/reply` derivara cliente_id de otra fuente que
    no fuera `Depends(require_tenant)` (querystring, header custom, etc.), este test lo cazaría."""
    a, b = two_tenants
    app = _build_http_app(two_tenants, crypto)
    client = TestClient(app)

    r = client.get("/reply", params={"session_id": b.session_id},
                   headers={"Authorization": f"Bearer {a.token}"})
    assert r.status_code == 200
    assert r.json()["replies"] == []

    # control positivo (misma app, mismo token): A SÍ ve su propio reply con su propio session_id --
    # sin esto, el assert de arriba podría pasar por una ruta rota distinta (ej. /reply siempre vacío).
    r_own = client.get("/reply", params={"session_id": a.session_id},
                       headers={"Authorization": f"Bearer {a.token}"})
    assert [x["reply_text"] for x in r_own.json()["replies"]] == ["reply de A"]
    declarar_tenant(None)  # higiene: no dejar el ContextVar de proceso apuntando a A entre tests


def test_adversarial_http_reply_card_a_cannot_read_b_card(two_tenants, crypto, conn_de_tenant):
    """K-07-B contrato §3 (auditoría A2): mismo patrón que el test de arriba, pero sobre `card` -- la
    metadata HITL/sugerencia (K-11/K-07-B) que viaja en la MISMA fila que `reply_text`. `card` es un
    payload nuevo; sin un assert propio, un bug que sólo tocara SU proyección (ej. un JOIN que la
    resolviera por fuera del filtro `cliente_id`/`session_id` de `reply_store.read_replies`) pasaría
    inadvertido detrás del test de `reply_text`, que no mira `card`."""
    a, b = two_tenants
    card_a = {"kind": "requiere_conexion", "service": "gmail", "label": "Gmail", "bloquea": True,
              "alcance": ["Leer mails"], "connect_path": "/composio/connect?service=gmail"}
    card_b = {"kind": "sugerencia_armar_factura", "presupuesto_id": 999, "texto": "¿Te armo la factura?",
              "bloquea": False}
    make_pg_reply_sink(conn_de_tenant(a.cliente_id))(a.cliente_id, a.session_id, "conectá Gmail", None, card_a)
    make_pg_reply_sink(conn_de_tenant(b.cliente_id))(b.cliente_id, b.session_id, "¿armo la factura?", None, card_b)

    app = _build_http_app(two_tenants, crypto)
    client = TestClient(app)

    # token de A + session_id de B: ni texto ni card de B viajan.
    r = client.get("/reply", params={"session_id": b.session_id},
                   headers={"Authorization": f"Bearer {a.token}"})
    assert r.status_code == 200
    assert r.json()["replies"] == []

    # control positivo: cada uno ve SU PROPIA card con su propio token+session (nunca la del otro, y
    # nunca None por una proyección que la pierda).
    r_a = client.get("/reply", params={"session_id": a.session_id},
                     headers={"Authorization": f"Bearer {a.token}"})
    assert [x["card"] for x in r_a.json()["replies"]][-1] == card_a

    r_b = client.get("/reply", params={"session_id": b.session_id},
                     headers={"Authorization": f"Bearer {b.token}"})
    assert [x["card"] for x in r_b.json()["replies"]][-1] == card_b
    declarar_tenant(None)  # higiene: no dejar el ContextVar de proceso apuntando a B entre tests


def test_adversarial_http_me_endpoint_reflects_only_own_tenant_state(two_tenants, crypto):
    """`/me` con el token de A refleja SOLO el estado de A (su propio mp_connected/seller propio,
    su propia lista de composio_connected) -- nunca el de B, aunque la MISMA instancia de app y el
    MISMO conn_factory (DB compartida) sirvan a ambos tenants."""
    a, b = two_tenants
    composio_connections = {a.cliente_id: [{"id": "1", "toolkit": "gmail", "status": "ACTIVE"}]}
    app = _build_http_app(two_tenants, crypto, composio_connections=composio_connections)
    client = TestClient(app)

    me_a = client.get("/me", headers={"Authorization": f"Bearer {a.token}"}).json()
    me_b = client.get("/me", headers={"Authorization": f"Bearer {b.token}"}).json()

    # El fixture siembra A y B con credencial VENCIDA (expires_at=1) => `salud()` = "caido" => mp_connected
    # false para los dos. Antes esta aserción esperaba true porque `/me` miraba sólo que hubiera FILA:
    # era el bug que `_estado_mp`/`_mp_connected` cierran. El aislamiento sigue probado por composio_connected.
    # SM-K5: `fecha_alta` es la de la fila REAL de cada tenant (sembrada hoy): no se fija el valor, se exige
    # que sea una fecha ISO y se compara el resto del payload exacto.
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", me_a.pop("fecha_alta"))
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", me_b.pop("fecha_alta"))
    assert me_a == {"cliente_id": a.cliente_id, "mp_connected": False, "composio_connected": ["gmail"],
                    "es_admin": False, "cuenta_google": False, "onboarding_completado": False,
                    "legal_aceptado": False, "legal_version_aceptada": None}
    # B NO ve la conexión composio que solo existe para A.
    assert me_b == {"cliente_id": b.cliente_id, "mp_connected": False, "composio_connected": [],
                    "es_admin": False, "cuenta_google": False, "onboarding_completado": False,
                    "legal_aceptado": False, "legal_version_aceptada": None}
    declarar_tenant(None)  # higiene: no dejar el ContextVar de proceso apuntando a B entre tests


def test_adversarial_mp_connected_sale_de_salud_y_me_igual_catalog(two_tenants, crypto, conn_de_tenant):
    """CONTROL ADVERSARIAL REAL (Postgres) de `mp_connected` unificado. Sobre la MISMA fila de A:
    - sana (vence 2100, sin `reauth_desde`) ⇒ `/me` y `/catalog` dicen true / conectado;
    - con `reauth_desde` marcado ⇒ `/me` y `/catalog` dicen FALSE / caido, aunque la fila siga.
    El segundo caso es el que separa «lo arreglé» de «lo dije»: con la fila sana los dos valores ya
    coincidían antes del fix; sólo la fila con la conexión caída mostraba el bug (`true` en `/me`)."""
    a, _b = two_tenants
    store_a = MpCredentialStore(conn_de_tenant(a.cliente_id), a.cliente_id, crypto)
    client = TestClient(_build_http_app(two_tenants, crypto, composio_connections={}))
    hdr = {"Authorization": f"Bearer {a.token}"}

    def estado_de_a() -> tuple:
        me = client.get("/me", headers=hdr).json()["mp_connected"]
        cat = client.get("/catalog", headers=hdr).json()["services"]
        mp = next(s for s in cat if s["key"] == "mercadopago")
        return me, mp["connected"], mp["status"]

    # 1) control NEGATIVO: credencial sana ⇒ los dos dicen que sí
    store_a.update_tokens(a.seller, access_token="AT-A-SANA", refresh_token="RT-A-SANA", expires_at=4102444800)
    assert estado_de_a() == (True, True, "conectado")

    # 2) control POSITIVO: MISMA fila, conexión caída (reauth marcado) ⇒ los dos dicen que NO
    store_a.marcar_reauth(a.seller)
    assert estado_de_a() == (False, False, "caido")
    declarar_tenant(None)  # higiene: no dejar el ContextVar de proceso apuntando a A entre tests


def test_adversarial_http_catalog_reflects_only_own_tenant_state(two_tenants, crypto, conn_de_tenant):
    """`GET /catalog` (gap store-only señalado en #660, contrato STORE3): usa
    `MpCredentialStore.salud()` + `composio_gateway.list_connections`, mismo dato que `/me` pero con
    metadata de presentación. Mismo patrón que `test_adversarial_http_me_endpoint_...`: si `/catalog`
    derivara el tenant de otra fuente que no fuera `Depends(require_tenant)`, este test lo cazaría.

    Borro la credencial MP de B (que el fixture `two_tenants` sembró vencida, igual que la de A) para
    que A y B queden en estados DISTINTOS ("caido" vs "nunca_conectado") -- si el status cruzara de
    tenant, ambos leerían el mismo valor por accidente."""
    a, b = two_tenants
    MpCredentialStore(conn_de_tenant(b.cliente_id), b.cliente_id, crypto).delete_all()
    composio_connections = {a.cliente_id: [{"id": "1", "toolkit": "gmail", "status": "ACTIVE"}]}
    app = _build_http_app(two_tenants, crypto, composio_connections=composio_connections)
    client = TestClient(app)

    cat_a = client.get("/catalog", headers={"Authorization": f"Bearer {a.token}"}).json()["services"]
    cat_b = client.get("/catalog", headers={"Authorization": f"Bearer {b.token}"}).json()["services"]

    mp_a = next(s for s in cat_a if s["key"] == "mercadopago")
    mp_b = next(s for s in cat_b if s["key"] == "mercadopago")
    assert mp_a["status"] == "caido"            # A: la credencial vencida del fixture
    assert mp_b["status"] == "nunca_conectado"  # B: borrada -- si "caido" cruzara de A, fallaría acá
    assert mp_a["connected"] is False           # "caido" no es conectado (campo que decide #855)
    assert mp_b["connected"] is False           # "nunca_conectado" tampoco

    gmail_a = next(s for s in cat_a if s["key"] == "gmail")
    gmail_b = next(s for s in cat_b if s["key"] == "gmail")
    assert gmail_a["connected"] is True
    assert gmail_b["connected"] is False  # composio_connected de A no se filtra hacia B

    # Tercer estado: A sana, B sin credencial => `connected` DIFIERE entre tenants. Con los dos en
    # False el aserto anterior no distingue un cruce de `connected`; con uno en True, sí.
    MpCredentialStore(conn_de_tenant(a.cliente_id), a.cliente_id, crypto).update_tokens(
        a.seller, access_token="AT-A-SANA", refresh_token="RT-A-SANA", expires_at=4102444800)
    cat_a = client.get("/catalog", headers={"Authorization": f"Bearer {a.token}"}).json()["services"]
    cat_b = client.get("/catalog", headers={"Authorization": f"Bearer {b.token}"}).json()["services"]
    mp_a = next(s for s in cat_a if s["key"] == "mercadopago")
    mp_b = next(s for s in cat_b if s["key"] == "mercadopago")
    assert mp_a["connected"] is True and mp_a["status"] == "conectado"
    assert mp_b["connected"] is False and mp_b["status"] == "nunca_conectado"
    declarar_tenant(None)  # higiene: no dejar el ContextVar de proceso apuntando a B entre tests


def test_adversarial_http_mp_disconnect_a_cannot_delete_b_connection(two_tenants, crypto, conn_de_tenant):
    """`DELETE /mp/connection` AGRAVA respecto a los tests de arriba: no es una lectura que se filtra,
    es una MUTACIÓN que borra filas. El caso hostil no es "A ve algo de B" -- es que la conexión de B,
    sembrada por el MISMO fixture, siga viva después de que A la borra con SU PROPIO token. Que la
    respuesta de A sea 200/404 no prueba nada por sí solo (contrato STORE3 §3): lo que prueba el
    aislamiento es leer la fila de B directamente del store DESPUÉS del DELETE de A."""
    a, b = two_tenants
    app = _build_http_app(two_tenants, crypto)
    client = TestClient(app)

    # control positivo de la mutación misma: A borra SU PROPIA conexión (sembrada por el fixture).
    r = client.delete("/mp/connection", headers={"Authorization": f"Bearer {a.token}"})
    assert r.status_code == 200
    assert r.json() == {"desconectado": True, "revocadas": 1}

    # el caso hostil: la conexión de B sigue viva -- el DELETE de A no debe haber tocado su fila.
    assert MpCredentialStore(conn_de_tenant(b.cliente_id), b.cliente_id, crypto).get(b.seller) is not None

    # A ya no tiene nada que borrar -> 404 (no hay ambigüedad entre "no tenía" y "no puede").
    r2 = client.delete("/mp/connection", headers={"Authorization": f"Bearer {a.token}"})
    assert r2.status_code == 404
    declarar_tenant(None)  # higiene: no dejar el ContextVar de proceso apuntando a A entre tests


# --- K-14: onboarding_completado por tenant ---------------------------------------

def test_K14_completar_con_el_cliente_de_A_no_cambia_la_fila_de_B(two_tenants, conn_de_tenant):
    a, b = two_tenants
    TenantOnboardingStore(conn_de_tenant(a.cliente_id), a.cliente_id).completar()
    assert TenantOnboardingStore(conn_de_tenant(b.cliente_id), b.cliente_id).completado() is False


def test_adversarial_http_onboarding_completar_a_cannot_complete_for_b(two_tenants, crypto, conn_de_tenant):
    """`POST /me/onboarding/completar` a nivel HTTP (gap del mismo patrón que K-14 store-level, señalado
    por planificación en #660/contrato STORE3): el test de arriba recibe el `cliente_id` YA RESUELTO y
    no ejercita `require_tenant`. De paso cierra el menor de la misma corrida: el test HTTP de `/me`
    nunca ejercitaba `onboarding_completado=True` -- acá sí, vía `/me` después de completar."""
    a, b = two_tenants
    # SM-C3: completar exige el perfil mínimo. Se siembra el de A (y no el de B: B debe seguir en False).
    PerfilNegocioStore(conn_de_tenant(a.cliente_id), a.cliente_id).upsert(
        {"que_vende": "Pinturas", "nombre_comercial": "A SRL"})
    app = _build_http_app(two_tenants, crypto)
    client = TestClient(app)

    r = client.post("/me/onboarding/completar", headers={"Authorization": f"Bearer {a.token}"})
    assert r.status_code == 200
    assert r.json() == {"onboarding_completado": True}

    me_a = client.get("/me", headers={"Authorization": f"Bearer {a.token}"}).json()
    me_b = client.get("/me", headers={"Authorization": f"Bearer {b.token}"}).json()
    assert me_a["onboarding_completado"] is True
    assert me_b["onboarding_completado"] is False  # completar de A no cambió la fila de B
    declarar_tenant(None)  # higiene: no dejar el ContextVar de proceso apuntando a B entre tests


# --- BL-O6 Parte B: legal_version/legal_aceptado_en por tenant ---------------------

def test_BLO6_aceptar_con_el_cliente_de_A_no_cambia_la_fila_de_B(two_tenants, conn_de_tenant):
    a, b = two_tenants
    TenantLegalStore(conn_de_tenant(a.cliente_id), a.cliente_id).aceptar(LEGAL_VERSION_VIGENTE)
    assert TenantLegalStore(conn_de_tenant(b.cliente_id), b.cliente_id).version_aceptada() is None


def test_adversarial_http_legal_aceptar_a_cannot_accept_for_b(two_tenants, crypto):
    """`POST /me/legal/aceptar` a nivel HTTP -- mismo patrón/motivo que el adversarial de
    `/me/onboarding/completar` (STORE3/#660): el test store-level de arriba recibe el `cliente_id`
    YA RESUELTO y no ejercita `require_tenant`. El control positivo acá es que A acepte CON SU
    PROPIO token y la fila de B, sembrada por el mismo fixture, siga sin tocar."""
    a, b = two_tenants
    app = _build_http_app(two_tenants, crypto)
    client = TestClient(app)

    r = client.post("/me/legal/aceptar", json={"version": LEGAL_VERSION_VIGENTE},
                    headers={"Authorization": f"Bearer {a.token}"})
    assert r.status_code == 200
    assert r.json()["aceptado"] is True
    assert r.json()["version"] == LEGAL_VERSION_VIGENTE

    me_a = client.get("/me", headers={"Authorization": f"Bearer {a.token}"}).json()
    me_b = client.get("/me", headers={"Authorization": f"Bearer {b.token}"}).json()
    assert me_a["legal_aceptado"] is True
    assert me_b["legal_aceptado"] is False  # el aceptar de A no cambió la fila de B
    declarar_tenant(None)  # higiene: no dejar el ContextVar de proceso apuntando a B entre tests


def test_adversarial_http_legal_aceptar_version_vieja_es_409_y_no_escribe(two_tenants, crypto):
    a, _ = two_tenants
    app = _build_http_app(two_tenants, crypto)
    client = TestClient(app)

    r = client.post("/me/legal/aceptar", json={"version": "2020-01-01"},
                    headers={"Authorization": f"Bearer {a.token}"})
    assert r.status_code == 409
    assert r.json()["detail"]["codigo"] == "version_desactualizada"
    assert r.json()["detail"]["vigente"] == LEGAL_VERSION_VIGENTE

    me_a = client.get("/me", headers={"Authorization": f"Bearer {a.token}"}).json()
    assert me_a["legal_aceptado"] is False  # el 409 no escribió nada
    declarar_tenant(None)


def test_adversarial_http_legal_aceptar_sin_version_es_400(two_tenants, crypto):
    a, _ = two_tenants
    app = _build_http_app(two_tenants, crypto)
    client = TestClient(app)

    r = client.post("/me/legal/aceptar", json={"version": "  "},
                    headers={"Authorization": f"Bearer {a.token}"})
    assert r.status_code == 400
    declarar_tenant(None)


# --- K-08: feedback propio ("Lo pediste vos") -------------------------------------

def test_K08_el_feedback_de_A_no_aparece_en_la_lista_de_B(two_tenants, conn_de_tenant):
    from feedback_store import FeedbackStore
    a, b = two_tenants
    try:
        fid = FeedbackStore(conn_de_tenant(a.cliente_id), a.cliente_id).crear(
            tipo="texto", texto="secreto de A", contexto=None)
        assert [i["id"] for i in FeedbackStore(conn_de_tenant(a.cliente_id), a.cliente_id).listar_propio()] == [fid]
        assert FeedbackStore(conn_de_tenant(b.cliente_id), b.cliente_id).listar_propio() == []
    finally:
        conn = conn_de_tenant(a.cliente_id)()
        with conn.cursor() as cur:
            cur.execute("DELETE FROM uc_factory.copiloto_feedback WHERE cliente_id = %s", (a.cliente_id,))
        conn.commit()
        conn.close()


def test_adversarial_http_feedback_a_cannot_read_b_feedback(two_tenants, crypto, conn_de_tenant):
    """K-08 a nivel HTTP (gap encontrado por planificación, 2026-09-22): el test de arriba ejercita el
    aislamiento a nivel STORE con el `cliente_id` YA RESUELTO -- no pasa por `require_tenant`, que es
    justo la pieza que decide de quién es el request. Si `/feedback` derivara el tenant de otra fuente
    (query param, header custom, default), ese test pasaría igual. Mismo patrón que
    `test_adversarial_http_reply_endpoint_a_cannot_read_b_session`: token real contra el endpoint HTTP
    real, con control positivo para que un endpoint que siempre devolviera `[]` no pase por accidente."""
    from feedback_store import FeedbackStore
    a, b = two_tenants
    try:
        FeedbackStore(conn_de_tenant(a.cliente_id), a.cliente_id).crear(
            tipo="texto", texto="secreto de A", contexto=None)
        FeedbackStore(conn_de_tenant(b.cliente_id), b.cliente_id).crear(
            tipo="texto", texto="secreto de B", contexto=None)

        app = _build_http_app(two_tenants, crypto)
        client = TestClient(app)

        r_a = client.get("/feedback", headers={"Authorization": f"Bearer {a.token}"})
        assert r_a.status_code == 200
        assert [i["texto"] for i in r_a.json()["items"]] == ["secreto de A"]

        # control positivo (misma app, token distinto): B ve SU PROPIO feedback, nunca el de A ni una
        # lista vacía por accidente -- sin esto, un endpoint que siempre devolviera [] pasaría el
        # assert de arriba por la razón equivocada.
        r_b = client.get("/feedback", headers={"Authorization": f"Bearer {b.token}"})
        assert r_b.status_code == 200
        assert [i["texto"] for i in r_b.json()["items"]] == ["secreto de B"]
        declarar_tenant(None)  # higiene: no dejar el ContextVar de proceso apuntando a B entre tests
    finally:
        conn = conn_de_tenant(a.cliente_id)()
        with conn.cursor() as cur:
            cur.execute("DELETE FROM uc_factory.copiloto_feedback WHERE cliente_id IN (%s, %s)",
                        (a.cliente_id, b.cliente_id))
        conn.commit()
        conn.close()


# --- PROTO4DEPS §1: GET /soporte/tickets (listado propio) ---------------------------

def test_adversarial_http_soporte_tickets_a_lista_lo_suyo_y_no_ve_lo_de_b(
        two_tenants, crypto, conn_de_tenant):
    """El listado nuevo lee `cliente_id` del token (`require_tenant`), no del query. El test de store
    prueba el `WHERE cliente_id = %s` con el id YA resuelto; no pasa por la pieza que decide de quién
    es el request. Acá: token real contra la ruta real, con (1) control positivo -- B ve SU ticket,
    no una lista vacía por accidente --, (2) `total` que cuenta TODO lo del tenant aunque `limite`
    recorte los `items`, (3) un `?cliente_id=` ajeno en el query que no debe mover nada y (4) el
    detalle del ticket de B pedido con el token de A, que es el MISMO 404 que uno inexistente."""
    from soporte_store import CERRADO, SOPORTE_TECNICO, TicketStore
    a, b = two_tenants
    try:
        st_a = TicketStore(conn_de_tenant(a.cliente_id), a.cliente_id)
        st_b = TicketStore(conn_de_tenant(b.cliente_id), b.cliente_id)
        st_a.crear_ticket(canal=SOPORTE_TECNICO, asunto="secreto de A 1", primer_mensaje="a1")
        t_a2 = st_a.crear_ticket(canal=SOPORTE_TECNICO, asunto="secreto de A 2", primer_mensaje="a2")
        st_a.cambiar_estado(ticket_id=t_a2["id"], nuevo_estado=CERRADO)
        t_b = st_b.crear_ticket(canal=SOPORTE_TECNICO, asunto="secreto de B", primer_mensaje="b1")

        client = TestClient(_build_http_app(two_tenants, crypto))
        h_a = {"Authorization": f"Bearer {a.token}"}
        h_b = {"Authorization": f"Bearer {b.token}"}

        r_a = client.get("/soporte/tickets", headers=h_a)
        assert r_a.status_code == 200
        cuerpo_a = r_a.json()
        assert sorted(i["asunto"] for i in cuerpo_a["items"]) == ["secreto de A 1", "secreto de A 2"]
        assert cuerpo_a["total"] == 2
        assert "respuesta_estimada" in cuerpo_a and cuerpo_a["respuesta_estimada"] is None
        assert set(cuerpo_a["items"][0]) == {"id", "codigo", "canal", "estado", "asunto",
                                             "created_at", "updated_at"}

        # control positivo: misma app, token distinto -> B ve SU ticket, jamás los de A.
        r_b = client.get("/soporte/tickets", headers=h_b)
        assert r_b.status_code == 200
        assert [i["asunto"] for i in r_b.json()["items"]] == ["secreto de B"]
        assert r_b.json()["total"] == 1

        # `total` no es len(items): limite=1 recorta los items y el total sigue siendo 2.
        r_lim = client.get("/soporte/tickets", params={"limite": 1}, headers=h_a)
        assert len(r_lim.json()["items"]) == 1 and r_lim.json()["total"] == 2
        # el filtro por estado afecta items Y total, y sigue acotado al tenant.
        r_cer = client.get("/soporte/tickets", params={"estado": "cerrado"}, headers=h_a)
        assert [i["asunto"] for i in r_cer.json()["items"]] == ["secreto de A 2"]
        assert r_cer.json()["total"] == 1

        # un `cliente_id` ajeno en el query no mueve el aislamiento.
        r_inj = client.get("/soporte/tickets", params={"cliente_id": b.cliente_id}, headers=h_a)
        assert sorted(i["asunto"] for i in r_inj.json()["items"]) == ["secreto de A 1", "secreto de A 2"]

        # vocabulario cerrado: un estado fuera del enum es 422, no una lista vacía engañosa.
        assert client.get("/soporte/tickets", params={"estado": "pendiente"},
                          headers=h_a).status_code == 422

        # detalle: A pide el ticket de B -> 404, idéntico al de un id inexistente; B sí lo ve.
        r_cross = client.get(f"/soporte/tickets/{t_b['id']}", headers=h_a)
        r_inex = client.get("/soporte/tickets/999999999", headers=h_a)
        assert r_cross.status_code == 404 and r_inex.status_code == 404
        assert r_cross.json() == r_inex.json()
        assert client.get(f"/soporte/tickets/{t_b['id']}", headers=h_b).status_code == 200
        declarar_tenant(None)  # higiene: no dejar el ContextVar de proceso apuntando a B
    finally:
        for cid in (a.cliente_id, b.cliente_id):
            conn = conn_de_tenant(cid)()
            with conn.cursor() as cur:
                cur.execute("DELETE FROM uc_factory.copiloto_mensajes WHERE cliente_id = %s", (cid,))
                cur.execute("DELETE FROM uc_factory.copiloto_tickets WHERE cliente_id = %s", (cid,))
                cur.execute("DELETE FROM uc_factory.copiloto_ticket_secuencia WHERE cliente_id = %s",
                            (cid,))
            conn.commit()
            conn.close()


# --- PROTO4DEPS §4: POST /soporte/tickets/{ticket_id}/adjuntos ----------------------

_PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
_JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64


def _limpiar_soporte(conn_de_tenant, *cids):
    for cid in cids:
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            # adjuntos y mensajes ANTES que tickets: las dos tienen FK compuesta a copiloto_tickets.
            cur.execute("DELETE FROM uc_factory.copiloto_ticket_adjuntos WHERE cliente_id = %s", (cid,))
            cur.execute("DELETE FROM uc_factory.copiloto_mensajes WHERE cliente_id = %s", (cid,))
            cur.execute("DELETE FROM uc_factory.copiloto_tickets WHERE cliente_id = %s", (cid,))
            cur.execute("DELETE FROM uc_factory.copiloto_ticket_secuencia WHERE cliente_id = %s", (cid,))
        conn.commit()
        conn.close()


def test_adversarial_http_soporte_adjuntos_a_no_adjunta_al_ticket_de_b(
        two_tenants, crypto, conn_de_tenant):
    """A adjunta al ticket de B => 404, idéntico al de un ticket inexistente, y NO queda ninguna fila:
    ni en el detalle de B ni en la tabla. Con control positivo (B adjunta a SU ticket => 201 y lo ve)
    y la FK compuesta ejercitada en la base (el endpoint no es la única defensa)."""
    from soporte_store import SOPORTE_TECNICO, TicketStore
    a, b = two_tenants
    try:
        st_a = TicketStore(conn_de_tenant(a.cliente_id), a.cliente_id)
        st_b = TicketStore(conn_de_tenant(b.cliente_id), b.cliente_id)
        t_a = st_a.crear_ticket(canal=SOPORTE_TECNICO, asunto="de A", primer_mensaje="a")
        t_b = st_b.crear_ticket(canal=SOPORTE_TECNICO, asunto="de B", primer_mensaje="b")
        client = TestClient(_build_http_app(two_tenants, crypto))
        h_a = {"Authorization": f"Bearer {a.token}"}
        h_b = {"Authorization": f"Bearer {b.token}"}
        archivo = {"adjunto": ("captura.png", _PNG, "image/png")}

        # el ataque: token de A, ticket de B.
        r_cross = client.post(f"/soporte/tickets/{t_b['id']}/adjuntos", files=archivo, headers=h_a)
        r_inex = client.post("/soporte/tickets/999999999/adjuntos", files=archivo, headers=h_a)
        assert r_cross.status_code == 404 and r_inex.status_code == 404
        assert r_cross.json() == r_inex.json()

        # control positivo: el MISMO request con el token del dueño entra.
        r_b = client.post(f"/soporte/tickets/{t_b['id']}/adjuntos", files=archivo, headers=h_b)
        assert r_b.status_code == 201
        assert set(r_b.json()) == {"id", "nombre", "tipo", "bytes"}
        assert r_b.json()["bytes"] == len(_PNG)

        # y el ataque no dejó rastro: lo único que tiene el ticket de B es lo que B subió.
        det_b = client.get(f"/soporte/tickets/{t_b['id']}", headers=h_b).json()
        assert [x["id"] for x in det_b["adjuntos"]] == [r_b.json()["id"]]
        # A no ve el adjunto de B en NINGÚN detalle (su ticket no lo tiene).
        assert client.get(f"/soporte/tickets/{t_a['id']}", headers=h_a).json()["adjuntos"] == []

        # la base lo rechaza aunque el endpoint se olvidara del 404: B escribe con SU cliente_id y el
        # ticket de A -> la FK compuesta (cliente_id, ticket_id) no encuentra ese par.
        import psycopg2
        with pytest.raises(psycopg2.errors.ForeignKeyViolation):
            st_b.agregar_adjunto(ticket_id=t_a["id"], nombre="x.png", tipo="image/png", contenido=_PNG)
        declarar_tenant(None)
    finally:
        _limpiar_soporte(conn_de_tenant, a.cliente_id, b.cliente_id)


def test_http_soporte_adjuntos_rechaza_formato_tamano_y_exceso_con_el_codigo_del_contrato(
        two_tenants, crypto, conn_de_tenant, monkeypatch):
    """415 si los bytes no son lo que el `content_type` declara (o no hay firma conocida), 413 si pasa
    el techo y 413 si el ticket llegó al tope; el nombre del cliente no escapa de su carpeta. Cada
    rechazo se mide contra el control positivo del mismo ticket (un PNG válido entra)."""
    from soporte_store import MAX_ADJUNTOS_POR_TICKET, SOPORTE_TECNICO, TicketStore
    a, _ = two_tenants
    try:
        st_a = TicketStore(conn_de_tenant(a.cliente_id), a.cliente_id)
        t = st_a.crear_ticket(canal=SOPORTE_TECNICO, asunto="adjuntos", primer_mensaje="a")
        ruta = f"/soporte/tickets/{t['id']}/adjuntos"
        client = TestClient(_build_http_app(two_tenants, crypto))
        h = {"Authorization": f"Bearer {a.token}"}

        # 415: JPEG real declarado como PNG (el content_type es un dato del cliente, no se confía).
        r = client.post(ruta, files={"adjunto": ("a.png", _JPEG, "image/png")}, headers=h)
        assert r.status_code == 415
        # 415: tipo sin firma conocida (fail-closed) aunque los bytes sean un PNG perfecto.
        r = client.post(ruta, files={"adjunto": ("a.txt", _PNG, "text/plain")}, headers=h)
        assert r.status_code == 415
        # 415: archivo vacío.
        r = client.post(ruta, files={"adjunto": ("a.png", b"", "image/png")}, headers=h)
        assert r.status_code == 415

        # 413: un byte más que el techo (se baja a 1 KiB para no mover 5 MB en el test).
        monkeypatch.setattr(web_module, "MAX_ADJUNTO_BYTES", 1024)
        grande = b"\x89PNG\r\n\x1a\n" + b"\x00" * 1024
        r = client.post(ruta, files={"adjunto": ("g.png", grande, "image/png")}, headers=h)
        assert r.status_code == 413 and "máx" in r.json()["detail"]
        # control positivo: bajo el techo, el mismo ticket acepta. El nombre trae un path del cliente.
        r_ok = client.post(ruta, files={"adjunto": ("..\\..\\etc/captura.png", _PNG, "image/png")}, headers=h)
        assert r_ok.status_code == 201, r_ok.text
        assert r_ok.json()["nombre"] == "captura.png"
        assert r_ok.json()["tipo"] == "image/png"

        # 413 por cantidad: se llena el ticket y el siguiente se rechaza con el mismo código.
        for _ in range(MAX_ADJUNTOS_POR_TICKET - 1):
            assert st_a.agregar_adjunto(ticket_id=t["id"], nombre="n.png", tipo="image/png",
                                        contenido=_PNG) is not None
        r = client.post(ruta, files={"adjunto": ("otro.png", _PNG, "image/png")}, headers=h)
        assert r.status_code == 413 and "máximo" in r.json()["detail"]
        # el rechazado NO quedó guardado, y el listado no devuelve el blob.
        adj = client.get(f"/soporte/tickets/{t['id']}", headers=h).json()["adjuntos"]
        assert len(adj) == MAX_ADJUNTOS_POR_TICKET
        assert all(set(x) == {"id", "nombre", "tipo", "bytes"} for x in adj)
        declarar_tenant(None)
    finally:
        _limpiar_soporte(conn_de_tenant, a.cliente_id, two_tenants[1].cliente_id)


def test_SMC3_http_completar_con_perfil_incompleto_de_A_es_409_aunque_B_este_completo(two_tenants, crypto,
                                                                                    conn_de_tenant):
    """SM-C3 sobre DB real + RLS: B tiene el perfil mínimo completo, A no. Con el token de A el
    onboarding NO se completa (un gate que leyera el perfil equivocado —o sin filtrar por tenant—
    pasaría por B). Control positivo: cuando A completa SU PROPIO perfil, pasa; B no se entera."""
    a, b = two_tenants
    PerfilNegocioStore(conn_de_tenant(b.cliente_id), b.cliente_id).upsert(
        {"que_vende": "Pinturas B", "nombre_comercial": "B SRL"})
    PerfilNegocioStore(conn_de_tenant(a.cliente_id), a.cliente_id).upsert({"que_vende": "Pinturas A"})
    app = _build_http_app(two_tenants, crypto)
    client = TestClient(app)
    h_a = {"Authorization": f"Bearer {a.token}"}

    r = client.post("/me/onboarding/completar", headers=h_a)
    assert r.status_code == 409
    assert r.json()["detail"]["faltantes"] == ["nombre_comercial"]
    assert client.get("/me", headers=h_a).json()["onboarding_completado"] is False

    PerfilNegocioStore(conn_de_tenant(a.cliente_id), a.cliente_id).upsert({"nombre_comercial": "A SRL"})
    assert client.post("/me/onboarding/completar", headers=h_a).status_code == 200
    assert client.get("/me", headers=h_a).json()["onboarding_completado"] is True
    assert client.get("/me", headers={"Authorization": f"Bearer {b.token}"}).json()["onboarding_completado"] is False
    declarar_tenant(None)  # higiene: no dejar el ContextVar de proceso apuntando a B entre tests


# --- RATCHET (2026-10-14): gastos, imputación y margen por trabajo -------------------------------
# Los stores ya tenían su adversarial (`test_imputacion_y_margen.py`), pero llamaban al store con el
# cliente_id YA resuelto: nunca pasaban por `Depends(require_tenant)` — la mitad que este archivo
# existe para vigilar. Acá, UNA instancia de `create_gastos_app` sirviendo a los dos tenants por token.

def _build_gastos_http_app(two_tenants):
    a, b = two_tenants
    cf = conexion_con_tenant(_conn_factory_cruda())
    token_to_cid = {a.token: a.cliente_id, b.token: b.cliente_id}
    return create_gastos_app(
        require_tenant=_RequireTenantByToken(token_to_cid),
        gasto_store_factory=lambda cid: GastoStore(cf, cid),
        trabajo_store_factory=lambda cid: TrabajoStore(cf, cid))


def _limpiar_finanzas(conn_de_tenant, *cids):
    for cid in cids:
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            # gastos ANTES que presupuestos: el gasto imputado apunta al presupuesto.
            cur.execute("DELETE FROM uc_factory.copiloto_gastos WHERE cliente_id = %s", (cid,))
            cur.execute("DELETE FROM uc_factory.copiloto_presupuestos WHERE cliente_id = %s", (cid,))
            cur.execute("DELETE FROM uc_factory.copiloto_conceptos WHERE cliente_id = %s", (cid,))
        conn.commit()
        conn.close()


def _presupuesto_de(conn_de_tenant, cid) -> int:
    return PresupuestoStore(conn_de_tenant(cid), cid).crear(
        concepto="Pintura", receptor={"nombre": "Panadería Los Tilos"},
        items=[{"descripcion": "Living", "cantidad": Decimal(1),
                "precio_unitario": Decimal("100000"), "codigo": ""}])["id"]


def test_adversarial_http_gastos_a_no_ve_ni_imputa_el_gasto_de_b_ni_su_margen(two_tenants, conn_de_tenant):
    """El token de A pide, por HTTP, el gasto de B, lo imputa y le pide el margen de su trabajo.

    Cada denegación se compara contra un id INEXISTENTE: el 404 de «es de otro» tiene que ser
    idéntico al de «no existe» (si difirieran, A podría enumerar los ids de B). CONTROL POSITIVO: B
    ve su gasto imputado y su margen con el conteo — si la app fallara para todos, nada de lo de
    arriba probaría aislamiento."""
    a, b = two_tenants
    try:
        presupuesto_b = _presupuesto_de(conn_de_tenant, b.cliente_id)
        presupuesto_a = _presupuesto_de(conn_de_tenant, a.cliente_id)
        gasto_b = GastoStore(conn_de_tenant(b.cliente_id), b.cliente_id).crear(
            monto=Decimal("2500"), categoria="otros")
        gasto_a = GastoStore(conn_de_tenant(a.cliente_id), a.cliente_id).crear(
            monto=Decimal("100"), categoria="otros")
        TrabajoStore(conn_de_tenant(b.cliente_id), b.cliente_id).imputar(
            gasto_b["id"], "presupuesto", presupuesto_b)

        client = TestClient(_build_gastos_http_app(two_tenants))
        h_a, h_b = {"Authorization": f"Bearer {a.token}"}, {"Authorization": f"Bearer {b.token}"}

        # detalle: A pide el gasto de B -> el MISMO 404 que un id inexistente
        r_cross = client.get(f"/gastos/{gasto_b['id']}", headers=h_a)
        r_inex = client.get("/gastos/999999999", headers=h_a)
        assert r_cross.status_code == r_inex.status_code == 404
        assert r_cross.json() == r_inex.json()

        # imputar: A no mueve el gasto de B ni aunque apunte a un trabajo PROPIO …
        cuerpo = {"eslabon": "presupuesto", "ref": presupuesto_a}
        r_cross = client.put(f"/gastos/{gasto_b['id']}/imputacion", json=cuerpo, headers=h_a)
        r_inex = client.put("/gastos/999999999/imputacion", json=cuerpo, headers=h_a)
        assert r_cross.status_code == r_inex.status_code == 404
        assert r_cross.json() == r_inex.json()
        # … y la imputación de B quedó intacta
        detalle_b = client.get(f"/gastos/{gasto_b['id']}", headers=h_b)
        assert detalle_b.status_code == 200
        assert detalle_b.json()["imputacion"]["presupuesto_ref"] == presupuesto_b

        # imputar el gasto PROPIO al trabajo de B: 404 «ese trabajo no existe» y no se escribe nada
        r = client.put(f"/gastos/{gasto_a['id']}/imputacion",
                       json={"eslabon": "presupuesto", "ref": presupuesto_b}, headers=h_a)
        assert r.status_code == 404
        propio = client.get(f"/gastos/{gasto_a['id']}", headers=h_a).json()
        assert propio["imputacion"] == {"gasto_id": gasto_a["id"], "presupuesto_ref": None,
                                        "comprobante_ref": None, "cobro_ref": None,
                                        "etiqueta": None}

        # margen: el trabajo de B pedido por A -> el MISMO 404 que un trabajo inexistente
        r_cross = client.get(f"/trabajos/presupuesto/{presupuesto_b}/margen", headers=h_a)
        r_inex = client.get("/trabajos/presupuesto/999999999/margen", headers=h_a)
        assert r_cross.status_code == r_inex.status_code == 404
        assert r_cross.json() == r_inex.json()

        # listado y resumen: A ve sólo lo suyo; un `?cliente_id=` ajeno no mueve nada
        r_a = client.get("/gastos", params={"cliente_id": b.cliente_id}, headers=h_a)
        assert r_a.status_code == 200
        ids_a = {g["id"] for g in r_a.json()["gastos"]}
        assert gasto_a["id"] in ids_a and gasto_b["id"] not in ids_a
        assert r_a.json()["total"] == 1
        total_a = Decimal(str(client.get("/gastos/resumen", headers=h_a).json()["total"]))
        total_b = Decimal(str(client.get("/gastos/resumen", headers=h_b).json()["total"]))
        assert (total_a, total_b) == (Decimal("100"), Decimal("2500"))

        # CONTROL POSITIVO: B ve SU margen, con el conteo de lo imputado
        margen_b = client.get(f"/trabajos/presupuesto/{presupuesto_b}/margen", headers=h_b)
        assert margen_b.status_code == 200
        assert margen_b.json()["gastos_imputados"] == 1
    finally:
        _limpiar_finanzas(conn_de_tenant, a.cliente_id, b.cliente_id)


# --- RATCHET (2026-10-14): presupuestos, catálogo de conceptos y perfil del negocio ---------------

def _build_presupuestos_http_app(two_tenants):
    """Sin `abrir_borrador`/`signal_factura`: el 404 de «presupuesto ajeno» de `facturar` sale ANTES
    del 503 «la facturación no está disponible», así que la denegación se mide igual; lo que no se
    puede medir acá (el borrador AFIP en sí) tiene su caso en `test_afip_web_facturas.py`."""
    a, b = two_tenants
    cf = conexion_con_tenant(_conn_factory_cruda())
    token_to_cid = {a.token: a.cliente_id, b.token: b.cliente_id}
    return create_presupuestos_app(
        require_tenant=_RequireTenantByToken(token_to_cid),
        perfil_negocio_store_factory=lambda cid: PerfilNegocioStore(cf, cid),
        presupuesto_store_factory=lambda cid: PresupuestoStore(cf, cid),
        concepto_store_factory=lambda cid: ConceptoStore(cf, cid))


def test_adversarial_http_presupuestos_a_no_ve_ni_cambia_ni_factura_el_de_b(two_tenants, conn_de_tenant):
    """A, con su token, pide / cambia de estado / factura el presupuesto de B. Cada denegación es el
    MISMO 404 que un id inexistente (si difirieran, A enumeraría los ids de B) y la fila de B queda
    intacta. CONTROL POSITIVO: B ve y opera su presupuesto con el mismo armado."""
    a, b = two_tenants
    try:
        presupuesto_b = _presupuesto_de(conn_de_tenant, b.cliente_id)
        presupuesto_a = _presupuesto_de(conn_de_tenant, a.cliente_id)
        client = TestClient(_build_presupuestos_http_app(two_tenants))
        h_a, h_b = {"Authorization": f"Bearer {a.token}"}, {"Authorization": f"Bearer {b.token}"}

        r_cross = client.get(f"/presupuestos/{presupuesto_b}", headers=h_a)
        r_inex = client.get("/presupuestos/999999999", headers=h_a)
        assert r_cross.status_code == r_inex.status_code == 404
        assert r_cross.json() == r_inex.json()

        r_cross = client.patch(f"/presupuestos/{presupuesto_b}/estado", json={"estado": "aprobado"},
                               headers=h_a)
        r_inex = client.patch("/presupuestos/999999999/estado", json={"estado": "aprobado"},
                              headers=h_a)
        assert r_cross.status_code == r_inex.status_code == 404
        assert r_cross.json() == r_inex.json()

        r_cross = client.post(f"/presupuestos/{presupuesto_b}/facturar", headers=h_a)
        r_inex = client.post("/presupuestos/999999999/facturar", headers=h_a)
        assert r_cross.status_code == r_inex.status_code == 404
        assert r_cross.json() == r_inex.json()

        # el listado de A trae lo suyo y nada de B (ni con un `?cliente_id=` ajeno en el query)
        r_lista = client.get("/presupuestos", params={"cliente_id": b.cliente_id}, headers=h_a)
        assert r_lista.status_code == 200
        ids = {p["id"] for p in r_lista.json()["presupuestos"]}
        assert presupuesto_a in ids and presupuesto_b not in ids

        # CONTROL POSITIVO: B lo ve, y quedó SIN tocar (pendiente, sin factura)
        r_b = client.get(f"/presupuestos/{presupuesto_b}", headers=h_b)
        assert r_b.status_code == 200
        assert r_b.json()["presupuesto"]["estado"] == "pendiente"
        assert not r_b.json()["presupuesto"].get("facturado")
        assert presupuesto_b in {p["id"] for p in client.get("/presupuestos", headers=h_b)
                                 .json()["presupuestos"]}
    finally:
        _limpiar_finanzas(conn_de_tenant, a.cliente_id, b.cliente_id)


def test_adversarial_http_conceptos_a_no_edita_ni_desactiva_el_concepto_de_b(two_tenants, conn_de_tenant):
    a, b = two_tenants
    try:
        client = TestClient(_build_presupuestos_http_app(two_tenants))
        h_a, h_b = {"Authorization": f"Bearer {a.token}"}, {"Authorization": f"Bearer {b.token}"}
        creado = client.post("/conceptos", json={"nombre": "Pintura interior B"}, headers=h_b)
        assert creado.status_code == 201
        concepto_b = creado.json()["concepto"]["id"]

        r_cross = client.patch(f"/conceptos/{concepto_b}", json={"nombre": "pisado por A"}, headers=h_a)
        r_inex = client.patch("/conceptos/999999999", json={"nombre": "pisado por A"}, headers=h_a)
        assert r_cross.status_code == r_inex.status_code == 404
        assert r_cross.json() == r_inex.json()

        r_cross = client.delete(f"/conceptos/{concepto_b}", headers=h_a)
        r_inex = client.delete("/conceptos/999999999", headers=h_a)
        assert r_cross.status_code == r_inex.status_code == 404
        assert r_cross.json() == r_inex.json()

        # el catálogo de A no trae el de B; el de B sigue ACTIVO y con su nombre
        assert client.get("/conceptos", headers=h_a).json() == {"conceptos": []}
        # CONTROL POSITIVO: B lo ve, intacto
        de_b = client.get("/conceptos", headers=h_b).json()["conceptos"]
        assert [(c["id"], c["nombre"]) for c in de_b] == [(concepto_b, "Pintura interior B")]
    finally:
        _limpiar_finanzas(conn_de_tenant, a.cliente_id, b.cliente_id)


def test_adversarial_http_perfil_negocio_a_no_lee_ni_pisa_el_de_b_y_sin_token_no_hay_ejemplo(
        two_tenants, conn_de_tenant):
    a, b = two_tenants
    try:
        client = TestClient(_build_presupuestos_http_app(two_tenants))
        h_a, h_b = {"Authorization": f"Bearer {a.token}"}, {"Authorization": f"Bearer {b.token}"}
        assert client.post("/perfil-negocio", json={"nombre_comercial": "Taller de B"},
                           headers=h_b).status_code == 200

        # A nunca configuró nada: su perfil es null y NO el de B, aunque pida el de B por query
        r_a = client.get("/perfil-negocio", params={"cliente_id": b.cliente_id}, headers=h_a)
        assert r_a.status_code == 200 and r_a.json() == {"perfil": None}

        # A guarda lo suyo: el de B no se mueve
        assert client.post("/perfil-negocio", json={"nombre_comercial": "Taller de A"},
                           headers=h_a).status_code == 200
        assert client.get("/perfil-negocio", headers=h_a).json()["perfil"]["nombre_comercial"] == "Taller de A"
        # CONTROL POSITIVO: B conserva el suyo
        assert client.get("/perfil-negocio", headers=h_b).json()["perfil"]["nombre_comercial"] == "Taller de B"

        # `/perfil-negocio/ejemplo` no lee datos del negocio, pero exige sesión: sin token es 401
        params = {"formalidad": "formal", "largo_respuesta": "breve"}
        assert client.get("/perfil-negocio/ejemplo", params=params).status_code == 401
        assert client.get("/perfil-negocio/ejemplo", params=params, headers=h_a).status_code == 200
    finally:
        _limpiar_finanzas(conn_de_tenant, a.cliente_id, b.cliente_id)


# --- RATCHET lote 2 (2026-10-14): ingresos, clientes, contabilidad y actividad ---------------------
# Una sola `FastAPI` sirviendo a los dos tenants por token, con los routers REALES de cada módulo.
# Los 404 «es de otro» se comparan contra un id inexistente: si difirieran, A enumeraría los ids de B.

def _build_negocio_http_app(two_tenants):
    a, b = two_tenants
    cf = conexion_con_tenant(_conn_factory_cruda())
    rt = _RequireTenantByToken({a.token: a.cliente_id, b.token: b.cliente_id})
    app = FastAPI()
    # `perfil/cred/handoff/start_onboarding` son obligatorios de `create_afip_app` pero ninguna ruta
    # de ingresos los toca: si alguna lo hiciera, el `None` reventaría y el test lo diría a gritos.
    app.include_router(create_afip_app(
        require_tenant=rt, perfil_store_factory=lambda cid: None, cred_store_factory=lambda cid: None,
        handoff_factory=lambda cid: None, start_onboarding=lambda *args: "wf",
        cobro_store_factory=lambda cid: CobroStore(cf, cid)).router)
    app.include_router(create_clientes_app(
        require_tenant=rt, cliente_store_factory=lambda cid: ClienteStore(cf, cid)).router)
    app.include_router(create_contabilidad_app(
        require_tenant=rt, cobro_store_factory=lambda cid: CobroStore(cf, cid),
        gasto_store_factory=lambda cid: GastoStore(cf, cid),
        afip_comprobante_store_factory=lambda cid: AfipComprobanteStore(cf, cid)).router)
    app.include_router(create_actividad_app(
        require_tenant=rt, actividad_store_factory=lambda cid: ActividadStore(cf, cid)).router)
    return app


def _limpiar_negocio(conn_de_tenant, *cids):
    _limpiar_finanzas(conn_de_tenant, *cids)
    for cid in cids:
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            cur.execute("DELETE FROM uc_factory.copiloto_cobros WHERE cliente_id = %s", (cid,))
            cur.execute("DELETE FROM uc_factory.copiloto_clientes WHERE cliente_id = %s", (cid,))
        conn.commit()
        conn.close()


def test_adversarial_http_ingresos_a_no_ve_ni_borra_ni_completa_el_de_b(two_tenants, conn_de_tenant):
    """A, con su token, pide / completa / borra el ingreso de B y le mira el resumen del mes.

    CONTROL POSITIVO: B ve y borra su propio ingreso con el mismo armado."""
    a, b = two_tenants
    try:
        ingreso_b = CobroStore(conn_de_tenant(b.cliente_id), b.cliente_id).registrar_suelto(
            monto=Decimal("5000"), concepto="trabajo de B")["id"]
        client = TestClient(_build_negocio_http_app(two_tenants))
        h_a, h_b = {"Authorization": f"Bearer {a.token}"}, {"Authorization": f"Bearer {b.token}"}

        r_cross = client.patch(f"/ingresos/{ingreso_b}", json={"concepto": "pisado por A"}, headers=h_a)
        r_inex = client.patch("/ingresos/999999999", json={"concepto": "pisado por A"}, headers=h_a)
        assert r_cross.status_code == r_inex.status_code == 404
        assert r_cross.json() == r_inex.json()

        r_cross = client.delete(f"/ingresos/{ingreso_b}", headers=h_a)
        r_inex = client.delete("/ingresos/999999999", headers=h_a)
        assert r_cross.status_code == r_inex.status_code == 404
        assert r_cross.json() == r_inex.json()

        # el listado y el resumen de A no traen nada de B (ni con un `?cliente_id=` ajeno)
        r_lista = client.get("/ingresos", params={"cliente_id": b.cliente_id}, headers=h_a)
        assert r_lista.status_code == 200
        assert r_lista.json()["ingresos"] == [] and Decimal(r_lista.json()["total"]) == 0
        r_res = client.get("/ingresos/resumen", params={"cliente_id": b.cliente_id}, headers=h_a)
        assert r_res.status_code == 200 and Decimal(r_res.json()["total"]) == 0

        # A anota lo suyo: es SU fila y no toca la de B
        r_alta = client.post("/ingresos", json={"monto": "100", "concepto": "de A"}, headers=h_a)
        assert r_alta.status_code == 201

        # CONTROL POSITIVO: B ve SU ingreso intacto y su resumen; y lo puede borrar
        de_b = client.get("/ingresos", headers=h_b).json()["ingresos"]
        assert [(i["id"], i["concepto"]) for i in de_b] == [(ingreso_b, "trabajo de B")]
        assert Decimal(client.get("/ingresos/resumen", headers=h_b).json()["total"]) == Decimal("5000")
        assert client.delete(f"/ingresos/{ingreso_b}", headers=h_b).status_code == 200
    finally:
        _limpiar_negocio(conn_de_tenant, a.cliente_id, b.cliente_id)


def test_adversarial_http_clientes_a_no_ve_ni_edita_el_de_b_y_su_documento_no_da_409(
        two_tenants, conn_de_tenant):
    """A pide / edita la ficha de B, y da de alta un cliente con el MISMO documento que B.

    Ese último caso es el sutil: si el índice de duplicados no estuviera por tenant, A recibiría un
    409 «ese documento ya es de <nombre de B>» y se enteraría de a quién le vende B."""
    a, b = two_tenants
    try:
        ficha_b = ClienteStore(conn_de_tenant(b.cliente_id), b.cliente_id).crear(
            nombre="Panadería de B", doc_tipo=80, doc_nro="20111111112")
        cliente_b = ficha_b["id"]
        client = TestClient(_build_negocio_http_app(two_tenants))
        h_a, h_b = {"Authorization": f"Bearer {a.token}"}, {"Authorization": f"Bearer {b.token}"}

        r_cross = client.get(f"/clientes/{cliente_b}", headers=h_a)
        r_inex = client.get("/clientes/999999999", headers=h_a)
        assert r_cross.status_code == r_inex.status_code == 404
        assert r_cross.json() == r_inex.json()

        for seccion in ("presupuestos", "facturas", "cobros"):
            params = {"seccion": seccion}
            r_cross = client.get(f"/clientes/{cliente_b}/historial", params=params, headers=h_a)
            r_inex = client.get("/clientes/999999999/historial", params=params, headers=h_a)
            assert r_cross.status_code == r_inex.status_code == 404, seccion
            assert r_cross.json() == r_inex.json()
            assert client.get(f"/clientes/{cliente_b}/historial", params=params,
                              headers=h_b).status_code == 200

        r_cross = client.post(f"/clientes/{cliente_b}", json={"nombre": "pisado por A"}, headers=h_a)
        r_inex = client.post("/clientes/999999999", json={"nombre": "pisado por A"}, headers=h_a)
        assert r_cross.status_code == r_inex.status_code == 404
        assert r_cross.json() == r_inex.json()

        # la cartera de A no trae la de B, ni con `?q=` ni con `?cliente_id=` ajeno
        r_lista = client.get("/clientes", params={"q": "Panadería", "cliente_id": b.cliente_id},
                             headers=h_a)
        assert r_lista.status_code == 200
        assert r_lista.json()["clientes"] == [] and r_lista.json()["total"] == 0

        # mismo documento y mismo nombre que B: es de A, 201 — y NUNCA un 409 que nombre a B
        r_alta = client.post("/clientes", json={"nombre": "Panadería de B", "doc_tipo": 80,
                                                "doc_nro": "20111111112"}, headers=h_a)
        assert r_alta.status_code == 201, r_alta.text
        assert r_alta.json()["id"] != cliente_b

        # CONTROL POSITIVO: la ficha de B sigue siendo la suya, intacta
        r_b = client.get(f"/clientes/{cliente_b}", headers=h_b)
        assert r_b.status_code == 200
        assert r_b.json()["cliente"]["nombre"] == "Panadería de B"
        assert client.get("/clientes", headers=h_b).json()["total"] == 1
    finally:
        _limpiar_negocio(conn_de_tenant, a.cliente_id, b.cliente_id)


def test_adversarial_http_clientes_a_no_archiva_el_de_b(two_tenants, conn_de_tenant):
    """E1.16: A hace `PUT` sobre el cliente de B; B lo sigue viendo. Control: B sí lo archiva."""
    a, b = two_tenants
    try:
        cliente_b = ClienteStore(conn_de_tenant(b.cliente_id), b.cliente_id).crear(nombre="De B")["id"]
        client = TestClient(_build_negocio_http_app(two_tenants))
        h_a, h_b = {"Authorization": f"Bearer {a.token}"}, {"Authorization": f"Bearer {b.token}"}

        r_cross = client.put(f"/clientes/{cliente_b}/archivado", json={"archivado": True}, headers=h_a)
        r_inex = client.put("/clientes/999999999/archivado", json={"archivado": True}, headers=h_a)
        assert r_cross.status_code == r_inex.status_code == 404
        assert r_cross.json() == r_inex.json()
        assert [c["id"] for c in client.get("/clientes", headers=h_b).json()["clientes"]] == [cliente_b]

        r_b = client.put(f"/clientes/{cliente_b}/archivado", json={"archivado": True}, headers=h_b)
        assert r_b.status_code == 200
        assert client.get("/clientes", headers=h_b).json()["clientes"] == []
    finally:
        _limpiar_negocio(conn_de_tenant, a.cliente_id, b.cliente_id)


def test_http_la_ficha_con_el_store_real_trae_su_historial_archivada_o_no(two_tenants, conn_de_tenant):
    """La ruta unida al store de verdad (observación de la auditoría de E1.15), y E1.16: archivar no
    cambia la ficha salvo `archivado_en`."""
    a, _ = two_tenants
    cid = a.cliente_id
    try:
        cli = ClienteStore(conn_de_tenant(cid), cid).crear(
            nombre="Con documento", doc_tipo=80, doc_nro="20111111112")["id"]
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            cur.execute("INSERT INTO uc_factory.copiloto_presupuestos (cliente_id, numero, concepto, total, "
                        "cliente_ref) VALUES (%s, 1, 'Trabajo', 500, %s)", (cid, cli))
        conn.commit()
        conn.close()
        AfipComprobanteStore(conn_de_tenant(cid), cid).registrar(
            cuit="20111111112", tipo_cbte=11, punto_venta=1, nro=1, cae="CAE-FICTICIO", cae_vto=None,
            fecha_emision=date(2026, 1, 5), doc_tipo=80, doc_nro="20111111112", total=1000)
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            cur.execute("SELECT id FROM uc_factory.afip_comprobantes WHERE cliente_id = %s", (cid,))
            factura = cur.fetchone()[0]
        conn.close()
        cobros = CobroStore(conn_de_tenant(cid), cid)
        cobros.registrar(factura, monto="400")

        client = TestClient(_build_negocio_http_app(two_tenants))
        h = {"Authorization": f"Bearer {a.token}"}
        r = client.get(f"/clientes/{cli}", headers=h)
        assert r.status_code == 200, r.text
        antes = r.json()
        assert [len(antes[k]) for k in ("presupuestos", "facturas", "cobros")] == [1, 1, 1]
        assert Decimal(antes["deuda"]) == Decimal(str(cobros.impagos()["total_adeudado"])) == Decimal("600")

        client.put(f"/clientes/{cli}/archivado", json={"archivado": True}, headers=h)
        despues = client.get(f"/clientes/{cli}", headers=h).json()
        assert despues["cliente"].pop("archivado_en") and antes["cliente"].pop("archivado_en") is None
        assert despues == antes
    finally:
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            cur.execute("DELETE FROM uc_factory.afip_comprobantes WHERE cliente_id = %s", (cid,))
        conn.commit()
        conn.close()
        _limpiar_negocio(conn_de_tenant, cid)


def test_adversarial_http_contabilidad_y_actividad_a_no_ven_la_plata_ni_los_movimientos_de_b(
        two_tenants, conn_de_tenant):
    """El resumen de la caja y el feed de actividad de A no suman ni listan lo de B.

    CONTROL POSITIVO: B ve en los dos lo suyo, con el mismo armado — si la app fallara para todos, el
    «A no ve nada» no probaría aislamiento."""
    a, b = two_tenants
    try:
        CobroStore(conn_de_tenant(b.cliente_id), b.cliente_id).registrar_suelto(
            monto=Decimal("7000"), concepto="cobro de B")
        GastoStore(conn_de_tenant(b.cliente_id), b.cliente_id).crear(
            monto=Decimal("1500"), categoria="otros")
        client = TestClient(_build_negocio_http_app(two_tenants))
        h_a, h_b = {"Authorization": f"Bearer {a.token}"}, {"Authorization": f"Bearer {b.token}"}

        r_a = client.get("/contabilidad/resumen", params={"cliente_id": b.cliente_id}, headers=h_a)
        assert r_a.status_code == 200
        assert Decimal(str(r_a.json()["caja"]["entro"])) == 0
        assert Decimal(str(r_a.json()["caja"]["salio"])) == 0

        act_a = client.get("/actividad", params={"cliente_id": b.cliente_id}, headers=h_a)
        assert act_a.status_code == 200 and act_a.json()["items"] == []

        # CONTROL POSITIVO
        r_b = client.get("/contabilidad/resumen", headers=h_b)
        assert Decimal(str(r_b.json()["caja"]["entro"])) == Decimal("7000")
        assert Decimal(str(r_b.json()["caja"]["salio"])) == Decimal("1500")
        assert len(client.get("/actividad", headers=h_b).json()["items"]) >= 2
    finally:
        _limpiar_negocio(conn_de_tenant, a.cliente_id, b.cliente_id)


def test_adversarial_http_cancelar_a_cannot_cancel_b_propuesta(two_tenants):
    """SM-H2: UNA app, dos tokens. `POST /afip/facturas/{id}/cancelar` con el token de A sobre el id de
    la propuesta de B tiene que apuntar al workflow de A (el id se reconstruye con el `cliente_id`
    autenticado, `_wf_id_factura`): la de B ni se toca y sigue emitible. Control positivo: B cancela la
    suya y SÓLO entonces su workflow recibe el update."""
    a, b = two_tenants
    tocados: list[str] = []

    class _Handle:
        def __init__(self, wf_id): self.wf_id = wf_id

        async def execute_update(self, nombre, *args):
            tocados.append(self.wf_id)
            return {"aceptado": True, "motivo": None, "motivo_codigo": None}

    class _Cliente:
        def get_workflow_handle(self, wf_id): return _Handle(wf_id)

    rt = _RequireTenantByToken({a.token: a.cliente_id, b.token: b.cliente_id})
    app = FastAPI()
    app.include_router(create_afip_app(
        require_tenant=rt, perfil_store_factory=lambda cid: None, cred_store_factory=lambda cid: None,
        handoff_factory=lambda cid: None, start_onboarding=lambda *args: "wf",
        cancelar_factura=web_module.make_cancelar_factura(_Cliente())).router)
    client = TestClient(app)

    wf_b = web_module._wf_id_factura(b.cliente_id, "prop-b")
    wf_a_sobre_id_de_b = web_module._wf_id_factura(a.cliente_id, "prop-b")
    assert wf_b != wf_a_sobre_id_de_b

    r = client.post("/afip/facturas/prop-b/cancelar", headers={"Authorization": f"Bearer {a.token}"})
    assert r.status_code == 200
    assert tocados == [wf_a_sobre_id_de_b], "A sólo puede llegar a un workflow con SU cliente_id"
    assert wf_b not in tocados, "la propuesta de B no se toca"

    r = client.post("/afip/facturas/prop-b/cancelar", headers={"Authorization": f"Bearer {b.token}"})
    assert r.status_code == 200 and tocados[-1] == wf_b
    declarar_tenant(None)


def test_adversarial_http_pendientes_a_no_ve_las_facturas_de_b(two_tenants):
    """E1.178: UNA app, dos tokens. La lista de A pide a Temporal sólo los ids de A y no trae lo de B. El doble de
    Temporal respeta el `STARTS_WITH` del pedido: sin ese filtro, A vería la pendiente de B. Sin sesión, 401."""
    a, b = two_tenants
    de_quien = {web_module._wf_id_factura(t.cliente_id, uuid.uuid4().hex): nombre
                for t, nombre in ((a, "Ana"), (b, "Beto"))}
    leidas: list[str] = []

    class _Cliente:
        async def list_workflows(self, consulta, **k):
            prefijo = re.search(r"WorkflowId STARTS_WITH '([^']*)'", consulta)
            for wf_id in de_quien:
                if "Running" in consulta and (not prefijo or wf_id.startswith(prefijo.group(1))):
                    yield SimpleNamespace(id=wf_id)

        def get_workflow_handle(self, wf_id):
            async def query(*_a, **_k):
                leidas.append(wf_id)
                return {"terminado": False, "estado": "esperando_confirmacion", "vence": None,
                        "contexto_cargado": False, "aviso_no_salio": "", "items": [], "datos_venta": None,
                        "receptor": {"nombre": de_quien[wf_id]}, "total": "10.00", "motivo_codigo": None}
            return SimpleNamespace(query=query)

    app = FastAPI()
    app.include_router(create_afip_app(
        require_tenant=_RequireTenantByToken({a.token: a.cliente_id, b.token: b.cliente_id}),
        perfil_store_factory=lambda cid: None, cred_store_factory=lambda cid: None,
        handoff_factory=lambda cid: None, start_onboarding=lambda *args: "wf",
        listar_pendientes=web_module.make_listar_facturas_pendientes(_Cliente())).router)
    client = TestClient(app)

    for tenant, nombre in ((a, "Ana"), (b, "Beto")):        # control positivo: cada una ve la suya
        leidas.clear()
        r = client.get("/afip/facturas/pendientes", headers={"Authorization": f"Bearer {tenant.token}"})
        assert r.status_code == 200 and [f["cliente"] for f in r.json()["facturas"]] == [nombre]
        assert [de_quien[w] for w in leidas] == [nombre]
    assert client.get("/afip/facturas/pendientes").status_code == 401
    declarar_tenant(None)


def test_adversarial_http_clientes_a_cannot_read_b_cliente(two_tenants, conn_de_tenant):
    """SM-J4: monto y comprobantes del listado de A no cuentan lo de B, aunque compartan DOCUMENTO.

    A y B tienen un cliente con el MISMO CUIT; sólo B emitió una factura a ese CUIT. El listado de A
    tiene que decir 0 / «0.00», no heredar la cuenta de B (el join por documento corre dentro del
    tenant). Y pedir el cliente de B por id es indistinguible de uno inexistente en código Y cuerpo.
    CONTROL POSITIVO: B ve su comprobante y su monto con el mismo armado — si el armado fallara para
    todos, el «A ve cero» no probaría aislamiento."""
    from gasto_store import hoy_del_negocio
    a, b = two_tenants
    doc = "20111111112"
    try:
        ficha_a = ClienteStore(conn_de_tenant(a.cliente_id), a.cliente_id).crear(
            nombre="Panadería", doc_tipo=80, doc_nro=doc)
        ficha_b = ClienteStore(conn_de_tenant(b.cliente_id), b.cliente_id).crear(
            nombre="Panadería", doc_tipo=80, doc_nro=doc)
        AfipComprobanteStore(conn_de_tenant(b.cliente_id), b.cliente_id).registrar(
            cuit="30711111111", tipo_cbte=11, punto_venta=1, nro=1, cae="CAE1", cae_vto=None,
            fecha_emision=hoy_del_negocio(), doc_tipo=80, doc_nro=doc, total=1500, estado=None)
        client = TestClient(_build_negocio_http_app(two_tenants))
        h_a, h_b = {"Authorization": f"Bearer {a.token}"}, {"Authorization": f"Bearer {b.token}"}

        fila_a = {c["id"]: c for c in client.get("/clientes", headers=h_a).json()["clientes"]}[ficha_a["id"]]
        assert fila_a["comprobantes_cantidad"] == 0 and fila_a["monto_facturado"] == "0.00"
        assert fila_a["facturas_atribuibles"] is True   # tiene CUIT: el 0 es «no compró», no «no sé»

        r_cross = client.get(f"/clientes/{ficha_b['id']}", headers=h_a)
        r_inex = client.get("/clientes/999999999", headers=h_a)
        assert r_cross.status_code == r_inex.status_code == 404
        assert r_cross.json() == r_inex.json()

        fila_b = {c["id"]: c for c in client.get("/clientes", headers=h_b).json()["clientes"]}[ficha_b["id"]]
        assert fila_b["comprobantes_cantidad"] == 1 and fila_b["monto_facturado"] == "1500.00"
    finally:
        conn = conn_de_tenant(b.cliente_id)()
        with conn.cursor() as cur:
            cur.execute("DELETE FROM uc_factory.afip_comprobantes WHERE cliente_id = %s", (b.cliente_id,))
        conn.commit()
        conn.close()
        _limpiar_negocio(conn_de_tenant, a.cliente_id, b.cliente_id)


# --- SM-P19 mitad B (2026-11-06): el GUARDAR inserta el turno en el hilo -------------------------
# Los 5 POST de guardado con `publicar_actividad` REAL (make_pg_reply_sink sobre Postgres). Lo que se mide
# es el EFECTO en `copiloto_web_replies` leído por `read_replies` (lo que sirve `GET /reply`), no el
# ON CONFLICT: reintentar deja 1 turno. Y el caso hostil: A manda el `session_id` de B.

from actividad_al_hilo import KIND, make_publicar_actividad  # noqa: E402


def _build_guardar_http_app(two_tenants, *, reply_sink=None):
    """`reply_sink=None` es el camino REAL (`make_pg_reply_sink` con el tenant declarado por el request). Los
    controles del aislamiento inyectan un sink DEFECTUOSO a propósito, ver `_sink_que_confia_en_el_session_id`."""
    a, b = two_tenants
    cf = conexion_con_tenant(_conn_factory_cruda())
    rt = _RequireTenantByToken({a.token: a.cliente_id, b.token: b.cliente_id})
    publicar = make_publicar_actividad(reply_sink or make_pg_reply_sink(cf))
    app = FastAPI()
    app.include_router(create_afip_app(
        require_tenant=rt, perfil_store_factory=lambda cid: None, cred_store_factory=lambda cid: None,
        handoff_factory=lambda cid: None, start_onboarding=lambda *args: "wf",
        cobro_store_factory=lambda cid: CobroStore(cf, cid),
        # Fake del Workflow Update: NO emite nada (el contrato prohíbe emitir) — sólo dice «se tomó».
        confirmar_factura=lambda cid, fid, token: {"aceptado": True},
        publicar_actividad=publicar).router)
    app.include_router(create_clientes_app(
        require_tenant=rt, cliente_store_factory=lambda cid: ClienteStore(cf, cid),
        publicar_actividad=publicar).router)
    app.include_router(create_gastos_app(
        require_tenant=rt, gasto_store_factory=lambda cid: GastoStore(cf, cid),
        publicar_actividad=publicar).router)
    app.include_router(create_presupuestos_app(
        require_tenant=rt, perfil_negocio_store_factory=lambda cid: PerfilNegocioStore(cf, cid),
        presupuesto_store_factory=lambda cid: PresupuestoStore(cf, cid),
        publicar_actividad=publicar).router)
    return app


def _turnos_actividad(conn_de_tenant, cid, session_id):
    return [r for r in read_replies(conn_de_tenant(cid), cid, session_id, 0)
            if (r["card"] or {}).get("kind") == KIND]


_PRESUPUESTO = {"concepto": "Pintura", "receptor": {"nombre": "Panadería Los Tilos"},
                "items": [{"descripcion": "Living", "cantidad": "1", "precio_unitario": "100000"}]}


def _guardar_los_cinco(client, h, session_id, sufijo):
    """Los 5 GUARDAR con `session_id`. Devuelve {tipo: (id, respuesta_json)}."""
    s = {"session_id": session_id}
    g = client.post("/gastos", json={"monto": "2500", "origen": "manual", "proveedor": "Corralón",
                                     "idem_key": f"g-{sufijo}", **s}, headers=h)
    c = client.post("/ingresos", json={"monto": "85000", "cliente_nombre": "Kiosco",
                                       "idem_key": f"c-{sufijo}", **s}, headers=h)
    p = client.post("/presupuestos", json={**_PRESUPUESTO, "idem_key": f"p-{sufijo}", **s}, headers=h)
    k = client.post("/clientes", json={"nombre": f"Ferretería {sufijo}", **s}, headers=h)
    f = client.post(f"/afip/facturas/fac-{sufijo}/confirmar", json={"token": "t", **s}, headers=h)
    for r in (g, c, p, k, f):
        assert r.status_code in (200, 201), r.text
    return {"gasto": (g.json()["id"], g.json()), "cobro": (c.json()["ingreso"]["id"], c.json()),
            "presupuesto": (p.json()["presupuesto"]["id"], p.json()), "cliente": (k.json()["id"], k.json()),
            "factura": (f"fac-{sufijo}", f.json())}


def test_sm_p19_los_cinco_guardar_insertan_su_turno_con_el_resumen_literal(two_tenants, conn_de_tenant):
    a, b = two_tenants
    try:
        client = TestClient(_build_guardar_http_app(two_tenants))
        h_b = {"Authorization": f"Bearer {b.token}"}
        hechos = _guardar_los_cinco(client, h_b, b.session_id, uuid.uuid4().hex[:6])
        turnos = {t["card"]["tipo"]: t for t in _turnos_actividad(conn_de_tenant, b.cliente_id, b.session_id)}
        assert set(turnos) == set(hechos)
        for tipo, (id_, respuesta) in hechos.items():
            card = turnos[tipo]["card"]
            assert card["id"] == id_ and card["resumen"] == respuesta     # resumen = la respuesta, literal
            assert turnos[tipo]["reply_text"]                              # texto armado por código
        assert "emitir" in turnos["factura"]["reply_text"] and "emitida" not in turnos["factura"]["reply_text"]
    finally:
        _limpiar_negocio(conn_de_tenant, a.cliente_id, b.cliente_id)


def test_sm_p19_reintentar_el_guardado_deja_un_solo_turno(two_tenants, conn_de_tenant):
    """Por EFECTO: el mismo gesto mandado dos veces (misma idem_key) → 1 turno por tipo, no 2."""
    a, b = two_tenants
    try:
        client = TestClient(_build_guardar_http_app(two_tenants))
        h_b = {"Authorization": f"Bearer {b.token}"}
        sufijo = uuid.uuid4().hex[:6]
        _guardar_los_cinco(client, h_b, b.session_id, sufijo)
        s = {"session_id": b.session_id}
        client.post("/gastos", json={"monto": "2500", "origen": "manual", "proveedor": "Corralón",
                                     "idem_key": f"g-{sufijo}", **s}, headers=h_b)
        client.post("/ingresos", json={"monto": "85000", "cliente_nombre": "Kiosco",
                                       "idem_key": f"c-{sufijo}", **s}, headers=h_b)   # 201 mismo o 409
        client.post("/presupuestos", json={**_PRESUPUESTO, "idem_key": f"p-{sufijo}", **s}, headers=h_b)
        client.post("/clientes", json={"nombre": f"Ferretería {sufijo}", **s}, headers=h_b)  # 409
        client.post(f"/afip/facturas/fac-{sufijo}/confirmar", json={"token": "t", **s}, headers=h_b)
        tipos = [t["card"]["tipo"] for t in _turnos_actividad(conn_de_tenant, b.cliente_id, b.session_id)]
        assert sorted(tipos) == sorted(["gasto", "cobro", "presupuesto", "cliente", "factura"])
    finally:
        _limpiar_negocio(conn_de_tenant, a.cliente_id, b.cliente_id)


def _comprobante_de(conn_de_tenant, cliente_id: str, total: str = "1000.00") -> int:
    conn = conn_de_tenant(cliente_id)()
    with conn.cursor() as cur:
        cur.execute("""INSERT INTO uc_factory.afip_comprobantes
                       (cliente_id, cuit, tipo_cbte, punto_venta, nro, cae, fecha_emision, total,
                        estado, receptor_nombre)
                       VALUES (%s, '30712345678', 6, 1, %s, 'CAE-TEST', CURRENT_DATE, %s, 'emitida', 'Panadería')
                       RETURNING id""", (cliente_id, uuid.uuid4().int % 10**8, total))
        id_ = cur.fetchone()[0]
    conn.commit()
    conn.close()
    return id_


def test_sm_p19_cobro_sobre_factura_inserta_su_turno_y_reintentar_deja_uno(two_tenants, conn_de_tenant):
    """DoD 1 y 2 (SM-P19, cobro sobre factura): el POST con `session_id` inserta el turno `cobro` con el resumen
    LITERAL de la respuesta; repetirlo con la misma `idem_key` devuelve el mismo cobro y deja UN solo turno."""
    a, b = two_tenants
    try:
        client = TestClient(_build_guardar_http_app(two_tenants))
        h_b = {"Authorization": f"Bearer {b.token}"}
        comp = _comprobante_de(conn_de_tenant, b.cliente_id)
        cuerpo = {"monto": "400", "medio": "transferencia", "idem_key": uuid.uuid4().hex, "session_id": b.session_id}
        r1 = client.post(f"/afip/comprobantes/{comp}/cobros", json=cuerpo, headers=h_b)
        r2 = client.post(f"/afip/comprobantes/{comp}/cobros", json=cuerpo, headers=h_b)
        assert r1.status_code == 201 and r2.status_code == 201, (r1.text, r2.text)
        assert r1.json()["cobro"]["id"] == r2.json()["cobro"]["id"]
        turnos = _turnos_actividad(conn_de_tenant, b.cliente_id, b.session_id)
        assert len(turnos) == 1
        card = turnos[0]["card"]
        assert card["tipo"] == "cobro" and card["id"] == r1.json()["cobro"]["id"]
        assert card["resumen"] == r1.json()                       # resumen = la respuesta, literal
        assert "$400" in turnos[0]["reply_text"]                  # texto armado por código, con el monto real
        sin = client.post(f"/afip/comprobantes/{comp}/cobros",   # sin session_id: cobra, pero no toca el hilo
                          json={"monto": "100", "idem_key": uuid.uuid4().hex}, headers=h_b)
        assert sin.status_code == 201
        assert len(_turnos_actividad(conn_de_tenant, b.cliente_id, b.session_id)) == 1
    finally:
        _limpiar_negocio(conn_de_tenant, a.cliente_id, b.cliente_id)


def test_adversarial_sm_p19_cobro_sobre_factura_a_manda_el_session_id_de_b_y_b_no_ve_nada(two_tenants,
                                                                                         conn_de_tenant):
    """DoD 3: A cobra SU factura mandando el `session_id` DE B. El hilo de B no recibe turno (el turno queda
    bajo A: control positivo de que el sink escribió) y la factura de B no se toca. Y A no puede cobrar la
    factura de B (404): el cobro ajeno no publica nada en ningún hilo."""
    a, b = two_tenants
    try:
        client = TestClient(_build_guardar_http_app(two_tenants))
        h_a = {"Authorization": f"Bearer {a.token}"}
        comp_a = _comprobante_de(conn_de_tenant, a.cliente_id)
        comp_b = _comprobante_de(conn_de_tenant, b.cliente_id)
        r = client.post(f"/afip/comprobantes/{comp_a}/cobros",
                        json={"monto": "400", "idem_key": uuid.uuid4().hex, "session_id": b.session_id}, headers=h_a)
        assert r.status_code == 201, r.text
        assert _turnos_actividad(conn_de_tenant, b.cliente_id, b.session_id) == []
        assert [x["reply_text"] for x in read_replies(conn_de_tenant(b.cliente_id), b.cliente_id,
                                                      b.session_id, 0)] == ["reply de B"]
        assert len(_turnos_actividad(conn_de_tenant, a.cliente_id, b.session_id)) == 1   # existe, bajo A
        ajeno = client.post(f"/afip/comprobantes/{comp_b}/cobros",
                            json={"monto": "400", "session_id": b.session_id}, headers=h_a)
        assert ajeno.status_code == 404
        assert _turnos_actividad(conn_de_tenant, b.cliente_id, b.session_id) == []
        assert client.get(f"/afip/comprobantes/{comp_b}/cobros",
                          headers={"Authorization": f"Bearer {b.token}"}).json()["cobros"] == []
    finally:
        _limpiar_negocio(conn_de_tenant, a.cliente_id, b.cliente_id)


def _sink_que_confia_en_el_session_id(two_tenants, *, conn_de_tenant=None):
    """Sink DEFECTUOSO a propósito: ignora el `cliente_id` que le pasa el handler (el del token) y escribe bajo el
    DUEÑO del `session_id` que mandó el body — el defecto que `actividad_al_hilo` declara impedir.

    Sin `conn_de_tenant` escribe por la conexión del request (el tenant de A): la base lo rechaza (RLS).
    Con `conn_de_tenant` la conexión también nace atada al dueño, o sea SIN la red de RLS: modela un defecto
    aguas arriba donde el contexto entero confía en el body. Ahí sí hay fuga, y es lo que el control necesita."""
    a, b = two_tenants
    dueno_de = {a.session_id: a.cliente_id, b.session_id: b.cliente_id}
    cf = conexion_con_tenant(_conn_factory_cruda())

    def sink(cliente_id, session_id, *args, **kw):
        dueno = dueno_de.get(session_id, cliente_id)
        make_pg_reply_sink(conn_de_tenant(dueno) if conn_de_tenant else cf)(dueno, session_id, *args, **kw)
    return sink


def _a_guarda_con_el_session_id_de_b_y_se_mide_el_aislamiento(two_tenants, conn_de_tenant, *, reply_sink=None):
    """A guarda los 5 mandando el `session_id` DE B y se miden las aserciones de aislamiento. Las comparte el
    test real y su control: lo que el control prueba es que ESTAS MISMAS aserciones saltan ante una fuga."""
    a, b = two_tenants
    client = TestClient(_build_guardar_http_app(two_tenants, reply_sink=reply_sink))
    h_a, h_b = {"Authorization": f"Bearer {a.token}"}, {"Authorization": f"Bearer {b.token}"}
    _guardar_los_cinco(client, h_a, b.session_id, uuid.uuid4().hex[:6])

    assert _turnos_actividad(conn_de_tenant, b.cliente_id, b.session_id) == []
    assert [r["reply_text"] for r in read_replies(conn_de_tenant(b.cliente_id), b.cliente_id,
                                                  b.session_id, 0)] == ["reply de B"]
    assert len(_turnos_actividad(conn_de_tenant, a.cliente_id, b.session_id)) == 5   # el turno SÍ existe (bajo A)
    assert client.get("/gastos", headers=h_b).json()["total"] == 0
    assert client.get("/clientes", headers=h_b).json()["total"] == 0
    assert client.get("/gastos", headers=h_a).json()["total"] == 1


def test_adversarial_sm_p19_a_manda_el_session_id_de_b_y_b_no_ve_nada(two_tenants, conn_de_tenant):
    """🔴 ADR-013 / BOLA: A guarda los 5 mandando el `session_id` DE B. El hilo de B no recibe ningún turno,
    las filas quedan bajo el `cliente_id` de A y nada de B se toca. Control positivo de que el sink escribe:
    el turno SÍ existe (bajo A) — sin eso, «B no ve nada» pasaría igual sin probar aislamiento. El control
    de que ESTAS aserciones detectan una fuga es el test siguiente."""
    a, b = two_tenants
    try:
        _a_guarda_con_el_session_id_de_b_y_se_mide_el_aislamiento(two_tenants, conn_de_tenant)
    finally:
        _limpiar_negocio(conn_de_tenant, a.cliente_id, b.cliente_id)


def test_adversarial_sm_p19_control_positivo_un_sink_que_confia_en_el_session_id_SI_filtra(two_tenants,
                                                                                          conn_de_tenant):
    """Control positivo del test anterior (SM-P19 / ADR-013). Un gate roto hacia el «no» no da síntoma
    (`memoria/un-mecanismo-roto-hacia-el-no-no-da-sintoma.md`): se lo rompe a propósito. Con un sink que saca el
    tenant del `session_id` del body y escribe SIN la red de RLS, las MISMAS aserciones de aislamiento tienen que
    SALTAR. Si pasaran, el test real no mediría nada. Se exige además la causa —los 5 turnos que A mandó
    aterrizan en el hilo de B— para que un rojo por otra razón (fixture caído, DB) no se lea como «funcionó»."""
    a, b = two_tenants
    try:
        mutante = _sink_que_confia_en_el_session_id(two_tenants, conn_de_tenant=conn_de_tenant)
        with pytest.raises(AssertionError) as salto:
            _a_guarda_con_el_session_id_de_b_y_se_mide_el_aislamiento(
                two_tenants, conn_de_tenant, reply_sink=mutante)
        n = len(_turnos_actividad(conn_de_tenant, b.cliente_id, b.session_id))
        # B con 5 turnos implica que `_turnos_actividad(B) == []` falló: la causa queda probada por efecto.
        assert n == 5, f"el control saltó por OTRA causa (B ve {n} turnos, no 5): {salto.value}"
    finally:
        _limpiar_negocio(conn_de_tenant, a.cliente_id, b.cliente_id)


def test_adversarial_sm_p19_segunda_capa_un_write_cruzado_lo_rechaza_rls(two_tenants, conn_de_tenant):
    """Defensa en profundidad, medida por EFECTO: el mismo defecto de arriba pero con la conexión del request
    (la de A). `copiloto_web_replies` tiene `FORCE ROW LEVEL SECURITY`, así que escribir bajo el `cliente_id`
    de B desde la sesión de A es rechazado por la base (`InsufficientPrivilege`, que `publicar` traga a
    propósito: el guardado ya está hecho). Resultado: ni B ni A reciben turno — NO hay fuga aunque el código
    de la primera capa estuviera roto. Sin este test, nadie notaría que aflojar el `WITH CHECK` deja la
    única defensa en el `cliente_id` del token."""
    a, b = two_tenants
    try:
        sink = _sink_que_confia_en_el_session_id(two_tenants)        # sin `conn_de_tenant`: conexión de A
        client = TestClient(_build_guardar_http_app(two_tenants, reply_sink=sink))
        _guardar_los_cinco(client, {"Authorization": f"Bearer {a.token}"}, b.session_id, uuid.uuid4().hex[:6])
        assert _turnos_actividad(conn_de_tenant, b.cliente_id, b.session_id) == []   # B: nada, ni fuga
        assert _turnos_actividad(conn_de_tenant, a.cliente_id, b.session_id) == []   # y tampoco quedó bajo A
        # control: los guardados SÍ ocurrieron (sólo el turno murió) — el 201 no se convirtió en error.
        assert client.get("/gastos", headers={"Authorization": f"Bearer {a.token}"}).json()["total"] == 1
    finally:
        _limpiar_negocio(conn_de_tenant, a.cliente_id, b.cliente_id)


def test_sm_p19_sin_session_id_no_hay_turno(two_tenants, conn_de_tenant):
    a, b = two_tenants
    try:
        client = TestClient(_build_guardar_http_app(two_tenants))
        r = client.post("/gastos", json={"monto": "10", "origen": "manual"},
                        headers={"Authorization": f"Bearer {b.token}"})
        assert r.status_code == 201
        assert _turnos_actividad(conn_de_tenant, b.cliente_id, b.session_id) == []
    finally:
        _limpiar_negocio(conn_de_tenant, a.cliente_id, b.cliente_id)
