"""Tests de apps/copiloto/web.py — front-door único (Task 6, spec §3/§7).

TestClient con deps FAKE (constraint del brief: no necesita infra real):
- `require_tenant` fake inyectado directo (cliente_id fijo, o levanta 401) — el JWT real ya se
  cubre en test_auth.py; acá solo importa que /chat,/reply,/me DEPENDEN de él y /mp/*,/auth/signup,
  /healthz NO.
- `route_inbound` se monkeypatchea (igual patrón que test_app.py) para spiar el cliente_id con el
  que se rutea.
- `conn_factory` fake: in-memory de `uc_factory.tenants` (consumido por `signup_and_provision`,
  Task 3) + `uc_factory.mp_credentials` (consumido por `MpCredentialStore.first_seller_user_id`,
  Task 4, para /me) — parsea el SQL por prefijo, mismo patrón que test_reply_store.py.
- `mp_app` es un `create_mp_app` real (Task previa) con gateway/stores fake — prueba que sus rutas
  quedan expuestas SIN el dependency de auth al montarse en el front-door.

Boundary bajo test (regla dura, spec §5.3): /chat,/reply,/me EXIGEN require_tenant;
/mp/callback,/mp/webhook,/auth/signup,/healthz NO."""
from __future__ import annotations

import inspect
import sys
from pathlib import Path


import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import web as web_module
from clients.agent.channels.web import WebChannelAdapter
from clients.agent.providers.crypto import FernetCrypto
from mp_web import armar_state, create_mp_app


# --- fakes compartidos --------------------------------------------------------

class _FakeTemporal:
    """Standin: `route_inbound` se monkeypatchea; este objeto solo viaja como 1er posicional."""


async def _fake_route_inbound(client, *, adapter, cliente_id, domain, task_queue, raw_update, extra_config=None):
    # extra_config: la app pasa {"memory": False} (apagada en el hito 5 §2). El fake lo acepta para no romper el
    # contrato de route_inbound; el ruteo del wf_id no depende de él.
    msg = adapter.normalize_inbound(raw_update)
    if msg is None:
        return None
    return f"conv-web-{cliente_id}-{msg.channel_ref}"


def _require_tenant_fixed(cliente_id: str):
    """Dependencia FastAPI fake: siempre resuelve al MISMO cliente_id (simula un token válido de ESE
    tenant, sin decodificar JWT real — ya cubierto en test_auth.py)."""
    def _dep() -> str:
        return cliente_id
    return _dep


def _require_tenant_401():
    """Dependencia FastAPI fake: simula "sin token / token inválido" (401), como haría el
    `make_require_tenant` real (Task 2) ante un Authorization header ausente/malo."""
    def _dep() -> str:
        raise HTTPException(status_code=401, detail="missing or malformed Authorization header")
    return _dep


def _require_claims_fixed(claims: dict):
    """Dependencia FastAPI fake para `/auth/oauth/ensure-tenant`: devuelve claims fijos (simula un
    token válido ya decodificado — el decode+iss real se cubre en test_auth.py)."""
    def _dep() -> dict:
        return claims
    return _dep


class _FakeTenantsDB:
    """In-memory de `uc_factory.tenants` + `uc_factory.mp_credentials` + `uc_factory.copiloto_web_replies`
    — sin DB real."""
    def __init__(self) -> None:
        self.tenants: dict[str, dict] = {}     # auth_user_id -> {cliente_id, email, composio_user_id}
        self.mp_sellers: dict[str, str] = {}   # cliente_id -> seller_user_id (más reciente)
        self.mp_caidos: set[str] = set()       # cliente_id con la fila marcada `reauth_desde` (caido)
        self.altas: dict[str, object] = {}     # cliente_id -> tenants.created_at (SM-K5)
        self.onboarding: dict[str, bool] = {}  # cliente_id -> onboarding_completado (K-14)
        self.legal: dict[str, tuple] = {}      # cliente_id -> (legal_version, legal_aceptado_en) (BL-O6)
        self.perfiles: dict[str, dict] = {}    # cliente_id -> campos de copiloto_perfil_negocio (SM-C3)
        self.replies: list[dict] = []          # [{id, cliente_id, session_id, reply_text, choices}]
        self.tickets: dict[tuple[str, int], dict] = {}   # (cliente_id, id) -> fila de copiloto_tickets
        self.mensajes: list[dict] = []                   # [{cliente_id, ticket_id, id, autor, texto, created_at}]


class _FakeCursor:
    def __init__(self, db: _FakeTenantsDB) -> None:
        self._db = db
        self._result = None
        self._rows: list[tuple] = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql: str, params: tuple = ()) -> None:
        s = " ".join(sql.split()).upper()
        if s.startswith("INSERT INTO UC_FACTORY.TENANTS"):
            auth_user_id, cliente_id, email, composio_user_id = params
            if auth_user_id in self._db.tenants:
                self._result = None   # ON CONFLICT DO NOTHING -> sin fila RETURNING
            else:
                self._db.tenants[auth_user_id] = {
                    "cliente_id": cliente_id, "email": email, "composio_user_id": composio_user_id}
                self._result = (cliente_id,)
        elif s.startswith("SELECT CLIENTE_ID::TEXT FROM UC_FACTORY.TENANTS"):
            (auth_user_id,) = params
            row = self._db.tenants.get(auth_user_id)
            self._result = (row["cliente_id"],) if row else None
        elif s.startswith("SELECT ONBOARDING_COMPLETADO FROM UC_FACTORY.TENANTS"):
            (cliente_id,) = params
            self._result = (self._db.onboarding.get(cliente_id, False),)
        elif s.startswith("SELECT CREATED_AT FROM UC_FACTORY.TENANTS"):
            (cliente_id,) = params
            self._result = (self._db.altas[cliente_id],) if cliente_id in self._db.altas else None
        elif s.startswith("UPDATE UC_FACTORY.TENANTS SET ONBOARDING_COMPLETADO"):
            (cliente_id,) = params
            self._db.onboarding[cliente_id] = True
        elif s.startswith("SELECT QUE_VENDE,") and "FROM UC_FACTORY.COPILOTO_PERFIL_NEGOCIO" in s:
            from perfil_negocio_store import CAMPOS
            (cliente_id,) = params
            fila = self._db.perfiles.get(cliente_id)
            self._result = (tuple(fila.get(c, "") for c in CAMPOS) + (None,)) if fila is not None else None
        elif s.startswith("SELECT LEGAL_VERSION FROM UC_FACTORY.TENANTS"):
            (cliente_id,) = params
            fila = self._db.legal.get(cliente_id)
            self._result = (fila[0],) if fila else None
        elif s.startswith("UPDATE UC_FACTORY.TENANTS SET LEGAL_VERSION"):
            version, en, cliente_id = params
            self._db.legal[cliente_id] = (version, en)
        elif s.startswith("SELECT REAUTH_DESDE, EXPIRES_AT FROM UC_FACTORY.MP_CREDENTIALS"):
            # `salud()` (K-09): fila con `reauth_desde` => "caido"; fila sana (vence en 2100) => "conectado".
            (cliente_id,) = params
            if cliente_id in self._db.mp_caidos:
                self._result = ("2026-01-01T00:00:00Z", None)
            elif cliente_id in self._db.mp_sellers:
                self._result = (None, 4102444800)
            else:
                self._result = None
        elif s.startswith("SELECT SELLER_USER_ID FROM UC_FACTORY.MP_CREDENTIALS"):
            (cliente_id,) = params
            seller = self._db.mp_sellers.get(cliente_id)
            self._result = (seller,) if seller else None
        elif s.startswith("INSERT INTO UC_FACTORY.COPILOTO_WEB_REPLIES"):
            cliente_id, session_id, reply_text, choices, card, idem_key = params
            # Emula el índice único PARCIAL `(cliente_id, idem_key) WHERE idem_key IS NOT NULL`, igual
            # que el fake de `test_reply_store.py`. La semántica real se ejercita contra Postgres en
            # `test_reply_store.py::test_el_indice_parcial_deduplica_de_verdad`.
            if idem_key is not None and any(r["cliente_id"] == cliente_id and r.get("idem_key") == idem_key
                                            for r in self._db.replies):
                return
            row = {"id": len(self._db.replies) + 1, "cliente_id": cliente_id, "session_id": session_id,
                   "reply_text": reply_text, "choices": choices, "card": card, "idem_key": idem_key,
                   "created_at": "t"}
            self._db.replies.append(row)
        elif s.startswith("SELECT ID, REPLY_TEXT, CHOICES, CARD, CREATED_AT FROM UC_FACTORY.COPILOTO_WEB_REPLIES"):
            cliente_id, session_id, after_id = params
            self._rows = [(r["id"], r["reply_text"], r["choices"], r.get("card"), r["created_at"])
                         for r in self._db.replies
                         if r["cliente_id"] == cliente_id and r["session_id"] == session_id and r["id"] > after_id]
        elif s.startswith("SELECT ID, CODIGO, CANAL, ESTADO, ASUNTO, CREATED_AT, UPDATED_AT "
                          "FROM UC_FACTORY.COPILOTO_TICKETS"):
            cliente_id, ticket_id = params
            fila = self._db.tickets.get((cliente_id, ticket_id))
            self._result = ((fila["id"], fila["codigo"], fila["canal"], fila["estado"], fila["asunto"],
                             fila["created_at"], fila["updated_at"]) if fila else None)
        elif s.startswith("SELECT ID, AUTOR, TEXTO, CREATED_AT FROM UC_FACTORY.COPILOTO_MENSAJES"):
            cliente_id, ticket_id = params
            self._rows = [(m["id"], m["autor"], m["texto"], m["created_at"]) for m in self._db.mensajes
                         if m["cliente_id"] == cliente_id and m["ticket_id"] == ticket_id]
        elif s.startswith("SELECT ID, NOMBRE, TIPO, BYTES FROM UC_FACTORY.COPILOTO_TICKET_ADJUNTOS"):
            # El detalle del ticket lista sus adjuntos (PROTO4DEPS §4). Este fake no siembra ninguno: el
            # camino con adjuntos reales se ejercita contra Postgres en `test_adversarial_multitenant.py`.
            self._rows = []
        else:
            raise NotImplementedError(f"SQL no soportado por el fake: {sql}")

    def fetchone(self):
        return self._result

    def fetchall(self):
        return self._rows


class _FakeConn:
    def __init__(self, db: _FakeTenantsDB) -> None:
        self._db = db

    def cursor(self):
        return _FakeCursor(self._db)

    def commit(self) -> None:
        pass

    def close(self) -> None:
        # `TicketStore` (a diferencia del resto de los stores de este archivo) abre/cierra la
        # conexión a mano en vez de context manager -- sin este no-op, `obtener_ticket`/
        # `listar_mensajes` revientan con AttributeError en vez de ejercitar el fake.
        pass


def _fake_conn_factory(db: _FakeTenantsDB):
    return lambda: _FakeConn(db)


class _FakeGoTrue:
    def __init__(self, email_to_auth_user_id: dict) -> None:
        self._registry = email_to_auth_user_id
        self.claims: dict[str, str] = {}

    def admin_create_user(self, email: str, password: str) -> dict:
        return {"id": self._registry[email], "email": email}

    def admin_set_claim(self, user_id: str, cliente_id: str) -> None:
        self.claims[user_id] = cliente_id


class _FakeMpGateway:
    def exchange_code(self, code):
        return {"access_token": "AT", "refresh_token": "RT", "expires_in": 999, "user_id": 146}

    def verify_webhook(self, x_sig, x_rid, data_id):
        return True

    def get_payment(self, at, pid):
        return {"id": pid, "status": "approved", "transaction_amount": 1.0,
                "external_reference": "e", "payer": {"email": "a@b.com"}}

    def connect_url(self, state):
        return f"https://mp.example/auth?state={state}"


class _FakeComposioGateway:
    """Fake mínimo (Task 7 vive en test_connect_endpoints.py) — acá solo alcanza para no romper
    /me, que ahora siempre lista las conexiones del tenant."""
    def list_connections(self, user_id):
        return []

    def authorize(self, user_id, toolkit):
        return f"https://composio.example/connect?user={user_id}&toolkit={toolkit}"


class _NoopCredStore:
    def get(self, seller):
        return None

    def save(self, seller_user_id, **kwargs):
        pass


class _NoopPayStore:
    def upsert_from_payment(self, p, *, seller_user_id):
        pass


def _build_mp_app():
    return create_mp_app(gateway=_FakeMpGateway(), crypto=FernetCrypto(),
                         cred_store_factory=lambda cid: _NoopCredStore(),
                         payment_store_factory=lambda cid: _NoopPayStore())


@pytest.fixture(autouse=True)
def _mp_fernet_key_env(monkeypatch):
    """`create_web_app` construye un `FernetCrypto()` propio para /me (Task 6) y `_build_mp_app`
    también lo necesita — ambos leen `COPILOTO_FERNET_KEY` del env."""
    monkeypatch.setenv("COPILOTO_FERNET_KEY", FernetCrypto.generate_key())


def _build_app(*, require_tenant, db: _FakeTenantsDB | None = None, gotrue=None, read_replies_fn=None,
              mp_gateway=None, composio_gateway=None, warm_fn=None, require_claims=None,
              actividad_app=None):
    db = db or _FakeTenantsDB()
    app = web_module.create_web_app(
        temporal_client=_FakeTemporal(),
        adapter=WebChannelAdapter(reply_sink=lambda *a: None),
        conn_factory=_fake_conn_factory(db),
        require_tenant=require_tenant,
        require_claims=require_claims,
        mp_app=_build_mp_app(),
        gotrue=gotrue or _FakeGoTrue({}),
        mp_gateway=mp_gateway or _FakeMpGateway(),
        composio_gateway=composio_gateway or _FakeComposioGateway(),
        actividad_app=actividad_app,
        read_replies_fn=read_replies_fn,
        warm_fn=warm_fn,
    )
    return app, db


# --- /actividad: guard anti-stub-shadow (regresión 2026-07-22) ------------------
# Hasta 2026-07-22 un stub `@app.get("/actividad")` directo sobre `app` devolvía 501 y se registraba
# ANTES del `include_router(actividad_app)`, así que ensombrecía el router real EN SILENCIO: código
# verde en los unit del handler, front-door tapado en prod. Estos tests son el guard por el FRONT-DOOR
# (no por el handler suelto): construyen el mismo `create_web_app` que arma producción y verifican que
# `/actividad` lo sirve el router real. Si alguien re-introduce el stub, estos tests se ponen rojos.

def _actividad_app_real(require_tenant):
    """El router real de `/actividad` (hito-1, sin store → forma final vacía), montado en el front-door
    igual que en producción: recibe la MISMA dependencia `require_tenant` que el front-door real."""
    from actividad_web import create_actividad_app
    return create_actividad_app(require_tenant=require_tenant)


def test_actividad_no_es_stub_501_lo_sirve_el_router_real():
    dep = _require_tenant_fixed("emp-1")
    app, _ = _build_app(require_tenant=dep, actividad_app=_actividad_app_real(dep))
    r = TestClient(app).get("/actividad")
    assert r.status_code != 501, "el stub 501 volvió a ensombrecer el router real"
    assert r.status_code == 200
    assert r.json() == {"items": [], "cursor": None}   # forma del router real, no el detalle del stub


def test_actividad_funcion_invalida_es_400_no_501():
    # Prueba que la request LLEGA a la validación del router real (el stub ganaba ANTES de validar `q`/
    # `funcion`, devolviendo 501 en vez de 400 — la costura que rompía el contrato del front).
    dep = _require_tenant_fixed("emp-1")
    app, _ = _build_app(require_tenant=dep, actividad_app=_actividad_app_real(dep))
    r = TestClient(app).get("/actividad", params={"funcion": "facturas"})   # typo → 400
    assert r.status_code == 400


def test_actividad_exige_require_tenant():
    dep = _require_tenant_401()
    app, _ = _build_app(require_tenant=dep, actividad_app=_actividad_app_real(dep))
    r = TestClient(app).get("/actividad")
    assert r.status_code == 401


# --- /chat ---------------------------------------------------------------------

def test_chat_without_token_returns_401(monkeypatch):
    monkeypatch.setattr(web_module, "route_inbound", _fake_route_inbound)
    app, _ = _build_app(require_tenant=_require_tenant_401())
    r = TestClient(app).post("/chat", json={"session_id": "s1", "text": "hola"})
    assert r.status_code == 401


def test_chat_with_token_routes_with_cliente_id_from_token(monkeypatch):
    monkeypatch.setattr(web_module, "route_inbound", _fake_route_inbound)
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"))
    r = TestClient(app).post("/chat", json={"session_id": "s1", "text": "hola"})
    assert r.status_code == 200
    body = r.json()
    assert body["accepted"] is True
    assert body["wf_id"] == "conv-web-cid-A-s1"      # cliente_id vino del token, NUNCA hardcoded


def test_chat_with_different_token_routes_with_that_tenant(monkeypatch):
    """Multitenant real: el MISMO front-door, otro token -> otro cliente_id -> otro wf_id."""
    monkeypatch.setattr(web_module, "route_inbound", _fake_route_inbound)
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-B"))
    r = TestClient(app).post("/chat", json={"session_id": "s1", "text": "hola"})
    assert r.json()["wf_id"] == "conv-web-cid-B-s1"


# --- /warm (perceived latency; best-effort) ------------------------------------

def test_warm_without_token_returns_401():
    app, _ = _build_app(require_tenant=_require_tenant_401(), warm_fn=lambda cid: True)
    r = TestClient(app).post("/warm")
    assert r.status_code == 401


def test_warm_with_token_calls_warm_fn_with_cliente_id_from_token():
    calls = []

    def _warm_fn(cliente_id):
        calls.append(cliente_id)
        return True

    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), warm_fn=_warm_fn)
    r = TestClient(app).post("/warm")
    assert r.status_code == 200
    assert r.json() == {"warmed": True}
    assert calls == ["cid-A"]                        # cliente_id del token, NUNCA hardcoded (multitenant)


def test_warm_without_warm_fn_is_noop():
    """Sin memoria configurada (`warm_fn=None`, default) -> `/warm` responde warmed:false, no 500."""
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"))
    r = TestClient(app).post("/warm")
    assert r.status_code == 200
    assert r.json() == {"warmed": False}


def test_warm_swallows_backend_failure_never_500():
    """Graphity caído/lento -> `warm_fn` levanta -> `/warm` degrada a warmed:false (best-effort), NUNCA 500:
    el warm es latencia, no correctitud (mismo invariante que recall/remember)."""
    def _warm_fn(cliente_id):
        raise RuntimeError("graphity down")

    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), warm_fn=_warm_fn)
    r = TestClient(app).post("/warm")
    assert r.status_code == 200
    assert r.json() == {"warmed": False}


# --- /reply ----------------------------------------------------------------------

def test_reply_without_token_returns_401():
    app, _ = _build_app(require_tenant=_require_tenant_401())
    r = TestClient(app).get("/reply", params={"session_id": "s1"})
    assert r.status_code == 401


def test_reply_with_token_reads_via_read_replies_fn_scoped_to_cliente_id():
    calls = []

    def _read_replies_fn(cliente_id, session_id, after_id):
        calls.append((cliente_id, session_id, after_id))
        return [{"id": 1, "reply_text": "hola", "choices": None, "created_at": "t"}]

    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), read_replies_fn=_read_replies_fn)
    r = TestClient(app).get("/reply", params={"session_id": "s1", "after_id": 0})
    assert r.status_code == 200
    assert calls == [("cid-A", "s1", 0)]              # cliente_id del token, no del querystring
    assert r.json()["next_id"] == 1


def test_reply_sin_wait_lee_UNA_vez_como_siempre():
    calls = []
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"),
                        read_replies_fn=lambda c, s, a: calls.append(1) or [])
    r = TestClient(app).get("/reply", params={"session_id": "s1", "after_id": 3})
    assert r.status_code == 200 and r.json() == {"replies": [], "next_id": 3}
    assert calls == [1]                                # contrato viejo intacto: una lectura, sin espera


def test_reply_con_wait_devuelve_apenas_aparece_la_fila(monkeypatch):
    import web
    monkeypatch.setattr(web, "REPLY_WAIT_TICK_S", 0.01)
    calls = []

    def _fn(cliente_id, session_id, after_id):
        calls.append(cliente_id)
        return [{"id": 9, "reply_text": "ya"}] if len(calls) >= 3 else []
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), read_replies_fn=_fn)
    r = TestClient(app).get("/reply", params={"session_id": "s1", "wait": 5})
    assert r.json()["next_id"] == 9 and len(calls) == 3   # control: esperó, y cortó al llegar la fila
    assert set(calls) == {"cid-A"}                        # cada re-lectura con el tenant del token


def test_reply_con_wait_vence_y_devuelve_vacio(monkeypatch):
    import time
    import web
    monkeypatch.setattr(web, "REPLY_WAIT_TICK_S", 0.01)
    monkeypatch.setattr(web, "REPLY_WAIT_MAX_S", 0.1)     # wait=25 pedido se recorta al tope
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), read_replies_fn=lambda c, s, a: [])
    t0 = time.monotonic()
    r = TestClient(app).get("/reply", params={"session_id": "s1", "wait": 25})
    assert r.status_code == 200 and r.json() == {"replies": [], "next_id": 0}
    assert 0.09 <= time.monotonic() - t0 < 2


def test_reply_wait_negativo_es_422():
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), read_replies_fn=lambda c, s, a: [])
    assert TestClient(app).get("/reply", params={"session_id": "s1", "wait": -1}).status_code == 422


def test_reply_default_read_replies_fn_uses_conn_factory_and_isolates_tenant():
    """Sin `read_replies_fn` inyectado, usa el default (reply_store.read_replies atado al
    conn_factory) — y aísla por cliente_id (no ve replies de otro tenant)."""
    import reply_store
    db = _FakeTenantsDB()
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db)
    conn_factory = _fake_conn_factory(db)
    sink = reply_store.make_pg_reply_sink(conn_factory)
    sink("cid-A", "s1", "reply de A", None)
    sink("cid-B", "s1", "reply de B", None)
    r = TestClient(app).get("/reply", params={"session_id": "s1", "after_id": 0})
    assert [x["reply_text"] for x in r.json()["replies"]] == ["reply de A"]


# --- /mp/* exento de auth ----------------------------------------------------------

def test_mp_webhook_accessible_without_token():
    app, _ = _build_app(require_tenant=_require_tenant_401())
    r = TestClient(app).post("/mp/webhook?cid=cid-A&seller=146&data.id=P1",
                             headers={"x-signature": "ts=1,v1=x", "x-request-id": "r"})
    assert r.status_code == 200          # NO 401: /mp/* no depende de require_tenant


def test_mp_callback_accessible_without_token(monkeypatch):
    monkeypatch.setenv("COPILOTO_PUBLIC_URL", "https://app.prueba.invalid")
    app, _ = _build_app(require_tenant=_require_tenant_401())
    state = armar_state(FernetCrypto(), "cid-A")
    r = TestClient(app).get(f"/mp/callback?code=abc&state={state}", follow_redirects=False)
    assert r.status_code == 302          # NO 401: la vuelta no tiene sesión


# --- /healthz --------------------------------------------------------------------

def test_healthz_without_token_returns_ok():
    app, _ = _build_app(require_tenant=_require_tenant_401())
    r = TestClient(app).get("/healthz")
    assert r.status_code == 200 and r.json()["status"] == "ok"


def test_healthz_sin_UC_BUILD_SHA_devuelve_sha_null_no_rompe(monkeypatch):
    """BUILDSHA (contrato 2026-09-28), DoD backend punto 2: sin la env var (deploy que no la
    inyectó, o dev local) el endpoint NO rompe -- reporta la ausencia en vez de inferir nada."""
    monkeypatch.delenv("UC_BUILD_SHA", raising=False)
    app, _ = _build_app(require_tenant=_require_tenant_401())
    r = TestClient(app).get("/healthz")
    assert r.status_code == 200
    assert r.json()["sha"] is None


def test_healthz_con_UC_BUILD_SHA_lo_reporta_y_arrancado_es_string(monkeypatch):
    """DoD backend punto 1: con la env var seteada (como la inyecta `deploy.sh`), `/healthz` la
    reporta tal cual -- leída una vez al construir la app (composition root), no por request."""
    sha_falso = "a" * 40
    monkeypatch.setenv("UC_BUILD_SHA", sha_falso)
    app, _ = _build_app(require_tenant=_require_tenant_401())
    r = TestClient(app).get("/healthz")
    body = r.json()
    assert body["sha"] == sha_falso
    assert isinstance(body["arrancado"], str) and body["arrancado"]


# --- /auth/signup ------------------------------------------------------------------
# SM-C2 / Ítem 11 (decisión del operador 2026-10-14): `POST /auth/signup` ya NO exige `invite_token`
# (alta self-service). Los tests que antes afirmaban el 403 fueron INVERTIDOS, no borrados: un test
# borrado no deja rastro de por qué se retiró el control. Si vuelve un gate, esos casos fallan.
# `alta_habilitada` sólo habilita la allow-list del first-login OAuth (otra puerta, intacta).

INVITE_TOKEN_TEST = "token-de-prueba-c41"


@pytest.fixture
def alta_habilitada(monkeypatch):
    """Habilita la allow-list del first-login OAuth (esa puerta SIGUE fail-closed). Devuelve el
    `invite_token` que un cliente viejo todavía puede mandar: el servidor lo IGNORA."""
    monkeypatch.setenv(web_module.SIGNUP_ALLOWLIST_ENV,
                       "a@test.com, b@test.com, x@test.com, new@gmail.com, dup@gmail.com")
    return INVITE_TOKEN_TEST


def test_signup_sin_bearer_crea_tenant_y_devuelve_cliente_id(alta_habilitada):
    """Camino feliz: sin Bearer (todavía no hay tenant) pero CON invite-token válido."""
    gotrue = _FakeGoTrue({"a@test.com": "auth-user-A"})
    app, db = _build_app(require_tenant=_require_tenant_401(), gotrue=gotrue)
    r = TestClient(app).post("/auth/signup", json={"email": "a@test.com", "password": "pw",
                                                  "invite_token": alta_habilitada})
    assert r.status_code == 200
    body = r.json()
    assert body["auth_user_id"] == "auth-user-A"
    assert body["cliente_id"]
    assert db.tenants["auth-user-A"]["composio_user_id"] == body["cliente_id"]


def test_signup_idempotent_same_email_returns_same_cliente_id(alta_habilitada):
    gotrue = _FakeGoTrue({"b@test.com": "auth-user-B"})
    app, db = _build_app(require_tenant=_require_tenant_401(), gotrue=gotrue)
    client = TestClient(app)
    cuerpo = {"email": "b@test.com", "password": "pw", "invite_token": alta_habilitada}
    r1 = client.post("/auth/signup", json=cuerpo)
    r2 = client.post("/auth/signup", json=cuerpo)
    assert (r1.status_code, r2.status_code) == (200, 200)
    assert r1.json()["cliente_id"] == r2.json()["cliente_id"]
    assert (r1.json()["cuenta_nueva"], r2.json()["cuenta_nueva"]) == (True, False)
    assert len(db.tenants) == 1


def test_signup_suma_cuenta_nueva_y_no_cambia_los_tres_campos_de_siempre(alta_habilitada):
    app, db = _build_app(require_tenant=_require_tenant_401(),
                         gotrue=_FakeGoTrue({"a@test.com": "auth-user-A"}))
    body = TestClient(app).post("/auth/signup", json={"email": "a@test.com", "password": "pw"}).json()
    assert body == {"cliente_id": db.tenants["auth-user-A"]["cliente_id"],
                    "auth_user_id": "auth-user-A", "email": "a@test.com", "cuenta_nueva": True}
    assert body["cuenta_nueva"] is True


# --- C4.1 · tests ADVERSARIALES del alta -------------------------------------------
# `CLAUDE.md` §Seguridad, regla dura: un control de autorización sin test adversarial es un control
# NO VERIFICADO. El happy-path verde de arriba pasa igual si el gate no existe — sólo estos casos
# distinguen "el gate está" de "el gate se especificó".

def test_signup_sin_invite_token_crea_el_tenant(alta_habilitada):
    """INVERTIDO (antes: 403 «cualquiera con `curl` creaba un tenant facturable», C4.1). Desde la
    decisión del operador del 2026-10-14 (SM-C2 / Ítem 11) el alta por email es self-service: sin
    `invite_token` se crea el tenant. Si este test se pone rojo, alguien volvió a poner el gate."""
    gotrue = _FakeGoTrue({"nuevo@test.com": "auth-user-N"})
    app, db = _build_app(require_tenant=_require_tenant_401(), gotrue=gotrue)
    r = TestClient(app).post("/auth/signup", json={"email": "nuevo@test.com", "password": "pw"})
    assert r.status_code == 200, r.text
    assert r.json()["cliente_id"]
    assert len(db.tenants) == 1, "el alta debe haber creado la fila de tenant"


def test_signup_con_invite_token_equivocado_se_registra_igual_el_campo_se_ignora(alta_habilitada):
    """INVERTIDO (antes: 403). El campo sigue aceptado por compat con clientes viejos pero ya no
    significa nada: uno equivocado NO es un motivo de rechazo."""
    gotrue = _FakeGoTrue({"nuevo@test.com": "auth-user-N"})
    app, db = _build_app(require_tenant=_require_tenant_401(), gotrue=gotrue)
    r = TestClient(app).post("/auth/signup", json={"email": "nuevo@test.com", "password": "pw",
                                                  "invite_token": "no-es-el-token"})
    assert r.status_code == 200, r.text
    assert len(db.tenants) == 1


def test_signup_no_depende_de_ninguna_env_de_invitacion(monkeypatch):
    """INVERTIDO (antes: «FAIL-CLOSED, env ausente ⇒ 403»; y su gemelo «env vacía ⇒ 403»). Con la env
    `COPILOTO_INVITE_TOKEN` ausente, vacía o con basura, el alta funciona igual: ya no hay gate que
    pueda fallar cerrado ni abierto. La env del invite quedó sin lector."""
    gotrue = _FakeGoTrue({"a@test.com": "auth-user-1", "b@test.com": "auth-user-2",
                          "c@test.com": "auth-user-3"})
    app, db = _build_app(require_tenant=_require_tenant_401(), gotrue=gotrue)
    cliente = TestClient(app)
    monkeypatch.delenv("COPILOTO_INVITE_TOKEN", raising=False)
    assert cliente.post("/auth/signup", json={"email": "a@test.com", "password": "pw"}).status_code == 200
    monkeypatch.setenv("COPILOTO_INVITE_TOKEN", "   ")
    assert cliente.post("/auth/signup", json={"email": "b@test.com", "password": "pw"}).status_code == 200
    monkeypatch.setenv("COPILOTO_INVITE_TOKEN", "otro-secreto-cualquiera")
    assert cliente.post("/auth/signup", json={"email": "c@test.com", "password": "pw",
                                              "invite_token": ""}).status_code == 200
    assert len(db.tenants) == 3


# --- /actividad: aislamiento estructural -------------------------------------------
# El comportamiento del front-door (no-501, 200 vacío, 400 funcion inválida, 401 sin token) lo cubre
# la sección "guard anti-stub-shadow" de más arriba, construida CON el router real montado. Acá queda
# sólo el blindaje ESTRUCTURAL de regla 7 sobre la firma del endpoint registrado.
# HISTORIA: hasta 2026-07-22 estos tests afirmaban un stub 501 (`ActividadItem`/"entradas firmadas",
# modelo clínico heredado que NO existe en este backend). Ese stub ensombrecía el router real en
# silencio; se borró (`fix/actividad-stub-shadow`) y `/actividad` sirve el feed unificado de verdad.

def test_actividad_route_binds_cliente_id_only_via_require_tenant_dependency():
    """Estructural (blindaje a futuro, regla 7): `cliente_id` del handler DEBE resolverse vía
    `Depends(require_tenant)` -- nunca aceptar un `cliente_id`/`cid` por querystring que permitiría
    pedir la actividad de OTRO tenant. Inspecciona el endpoint del router de actividad — el MISMO objeto
    que el front-door monta (`create_web_app` lo incluye vía `_IncludedRouter`, no lo copia), así que en
    `app.routes` no aparece por path: se inspecciona en su sub-app, que es donde vive el callable real.
    Que ESE router es el que sirve el front-door lo prueban los guards HTTP de la sección de arriba."""
    dep = _require_tenant_fixed("cid-A")
    actividad_app = _actividad_app_real(dep)
    ep = _route_endpoint(actividad_app, "/actividad", "GET")
    sig = inspect.signature(ep)
    assert "cliente_id" in sig.parameters
    default = sig.parameters["cliente_id"].default
    assert getattr(default, "dependency", None) is not None, (
        "cliente_id debe venir de Depends(require_tenant), no de un default plano")
    # Ningún parámetro alternativo (`cid`, `tenant_id`, etc.) que permita colarse por query.
    assert not ({"cid", "tenant_id"} & set(sig.parameters))


# --- /me ---------------------------------------------------------------------------

def test_me_without_token_returns_401():
    app, _ = _build_app(require_tenant=_require_tenant_401())
    r = TestClient(app).get("/me")
    assert r.status_code == 401


def test_me_with_token_reports_mp_connected_true():
    db = _FakeTenantsDB()
    db.mp_sellers["cid-A"] = "seller-146"
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db)
    r = TestClient(app).get("/me")
    assert r.status_code == 200
    assert r.json() == {"cliente_id": "cid-A", "mp_connected": True, "composio_connected": [],
                        "es_admin": False, "cuenta_google": False, "onboarding_completado": False,
                        "legal_aceptado": False, "legal_version_aceptada": None, "fecha_alta": None}


def test_me_without_mp_connection_reports_false():
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-B"))
    r = TestClient(app).get("/me")
    assert r.json() == {"cliente_id": "cid-B", "mp_connected": False, "composio_connected": [],
                        "es_admin": False, "cuenta_google": False, "onboarding_completado": False,
                        "legal_aceptado": False, "legal_version_aceptada": None, "fecha_alta": None}


def test_me_con_fila_pero_reauth_marcado_reporta_mp_connected_false():
    """CONTROL ADVERSARIAL (mp_connected unificado): hay FILA de MP, pero la conexión pide reconectar
    (`reauth_desde` marcado). `first_seller_user_id` decía `true` aquí; `salud()` dice `caido` => false.
    Sin este caso el fix es indistinguible de no hacerlo: con conexión sana los dos ya dan igual."""
    db = _FakeTenantsDB()
    db.mp_sellers["cid-A"] = "seller-146"
    db.mp_caidos.add("cid-A")
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db)
    r = TestClient(app).get("/me")
    assert r.status_code == 200
    assert r.json()["mp_connected"] is False


def test_K14_completar_onboarding_es_idempotente_y_se_refleja_en_me():
    db = _FakeTenantsDB()
    db.perfiles["cid-A"] = {"que_vende": "Pinturas", "nombre_comercial": "Lin SRL"}   # SM-C3: perfil mínimo
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db)
    cli = TestClient(app)
    assert cli.get("/me").json()["onboarding_completado"] is False
    assert cli.post("/me/onboarding/completar").json() == {"onboarding_completado": True}
    assert cli.post("/me/onboarding/completar").status_code == 200   # idempotente
    assert cli.get("/me").json()["onboarding_completado"] is True


def test_K14_completar_onboarding_sin_token_es_401_y_no_escribe():
    db = _FakeTenantsDB()
    app, _ = _build_app(require_tenant=_require_tenant_401(), db=db)
    assert TestClient(app).post("/me/onboarding/completar").status_code == 401
    assert db.onboarding == {}


def test_K14_el_onboarding_de_A_no_se_ve_ni_se_marca_desde_B():
    db = _FakeTenantsDB()
    db.perfiles["cid-A"] = {"que_vende": "Pinturas", "nombre_comercial": "Lin SRL"}   # SM-C3: perfil mínimo
    app_a, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db)
    app_b, _ = _build_app(require_tenant=_require_tenant_fixed("cid-B"), db=db)
    TestClient(app_a).post("/me/onboarding/completar")
    assert TestClient(app_b).get("/me").json()["onboarding_completado"] is False
    assert db.onboarding == {"cid-A": True}


def test_BLO6_aceptar_legal_es_idempotente_y_se_refleja_en_me():
    from tenant_legal_store import LEGAL_VERSION_VIGENTE
    db = _FakeTenantsDB()
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db)
    cli = TestClient(app)
    assert cli.get("/me").json()["legal_aceptado"] is False
    r = cli.post("/me/legal/aceptar", json={"version": LEGAL_VERSION_VIGENTE})
    assert r.status_code == 200
    assert r.json() == {"aceptado": True, "version": LEGAL_VERSION_VIGENTE, "en": r.json()["en"]}
    assert cli.post("/me/legal/aceptar", json={"version": LEGAL_VERSION_VIGENTE}).status_code == 200
    assert cli.get("/me").json()["legal_aceptado"] is True


def test_BLO6_aceptar_legal_version_vieja_es_409_y_no_escribe():
    db = _FakeTenantsDB()
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db)
    cli = TestClient(app)
    r = cli.post("/me/legal/aceptar", json={"version": "2020-01-01"})
    assert r.status_code == 409
    assert db.legal == {}


def test_BLO6_aceptar_legal_sin_version_es_400():
    db = _FakeTenantsDB()
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db)
    assert TestClient(app).post("/me/legal/aceptar", json={"version": ""}).status_code == 400


def test_BLO6_aceptar_legal_sin_token_es_401_y_no_escribe():
    db = _FakeTenantsDB()
    app, _ = _build_app(require_tenant=_require_tenant_401(), db=db)
    from tenant_legal_store import LEGAL_VERSION_VIGENTE
    r = TestClient(app).post("/me/legal/aceptar", json={"version": LEGAL_VERSION_VIGENTE})
    assert r.status_code == 401
    assert db.legal == {}


def test_BLO6_la_aceptacion_de_A_no_se_ve_ni_se_marca_desde_B():
    from tenant_legal_store import LEGAL_VERSION_VIGENTE
    db = _FakeTenantsDB()
    app_a, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db)
    app_b, _ = _build_app(require_tenant=_require_tenant_fixed("cid-B"), db=db)
    TestClient(app_a).post("/me/legal/aceptar", json={"version": LEGAL_VERSION_VIGENTE})
    assert TestClient(app_b).get("/me").json()["legal_aceptado"] is False
    assert db.legal == {"cid-A": (LEGAL_VERSION_VIGENTE, db.legal["cid-A"][1])}


# --- LEGALNOOPERA (wire): `legal_version_aceptada` en el payload de /me -----------
# El import va a nivel modulo porque el `parametrize` necesita el valor en tiempo de DEFINICION (el
# resto del archivo lo importa dentro de cada test, que para un decorador no alcanza).
from tenant_legal_store import LEGAL_VERSION_VIGENTE as _LEGAL_VIGENTE

_CLAIMS_LEGAL = {"sub": "auth-legal", "email": "legal@x.test"}


@pytest.mark.parametrize("con_claims", [True, False], ids=["rama-PROD-con-claims", "rama-sin-claims"])
@pytest.mark.parametrize("version_en_db,bool_esperado", [
    (_LEGAL_VIGENTE, True),      # (a) aceptó la vigente
    ("2020-01-01", False),       # (b) aceptó OTRA  <- el único caso que distingue el campo nuevo
    (None, False),               # (c) nunca aceptó
], ids=["acepto-la-VIGENTE", "acepto-OTRA-version", "nunca-acepto"])
def test_LEGALNOOPERA_me_expone_la_version_legal_aceptada_en_LAS_DOS_ramas(
        con_claims, version_en_db, bool_esperado):
    """TRES casos, no dos, y por LAS DOS ramas del payload de `/me`.

    El caso del medio --aceptó OTRA versión-- es el único que distingue este campo del booleano viejo:
    `legal_aceptado` vale False tanto si nunca aceptó como si aceptó una versión vieja, así que un test
    de dos casos pasa igual SIN el campo nuevo y no mide nada.

    Las dos ramas, porque `_build_app` deja `require_claims=None` por default: los 6 tests BL-O6 que ya
    existían ejercitan sólo la rama `else` de `/me`, que en producción NO corre (`serve.py:303` inyecta
    `require_claims`). Un campo probado sólo ahí queda verde mientras el camino real miente --
    `memoria/el-test-que-no-usa-el-camino-de-produccion-no-puede-verlo-fallar.md`.

    Lo que este test NO hace: decidir v1 (re-pedir la aceptación) ni v2 (mostrarla). Sólo afirma que el
    dato SALE del backend. Qué hace la app cuando la versión aceptada no es la vigente es decisión del
    operador, y este contrato existe para no tomarla."""
    import datetime
    db = _FakeTenantsDB()
    if version_en_db is not None:
        db.legal["cid-A"] = (version_en_db, datetime.datetime.now(datetime.timezone.utc))
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db,
                        require_claims=_require_claims_fixed(_CLAIMS_LEGAL) if con_claims else None)
    cuerpo = TestClient(app).get("/me").json()
    assert cuerpo["legal_version_aceptada"] == version_en_db, (
        f"la versión aceptada no sale del payload (con_claims={con_claims})")
    assert cuerpo["legal_aceptado"] is bool_esperado, (
        "`legal_aceptado` cambió de semántica: tiene que seguir siendo «aceptó la VIGENTE»")


def test_LEGALNOOPERA_el_booleano_NO_distingue_el_caso_que_el_campo_nuevo_SI():
    """Control positivo del caso (b): prueba que el campo nuevo agrega información REAL.

    Con «aceptó una versión vieja» y con «nunca aceptó», `legal_aceptado` vale False en los DOS. Si este
    test falla, el caso (b) del paramétrico de arriba dejó de ser discriminante y el campo nuevo no
    mediría nada que el booleano no midiera ya."""
    import datetime
    db_vieja = _FakeTenantsDB()
    db_vieja.legal["cid-A"] = ("2020-01-01", datetime.datetime.now(datetime.timezone.utc))
    app_vieja, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db_vieja)
    app_nunca, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=_FakeTenantsDB())

    con_vieja = TestClient(app_vieja).get("/me").json()
    sin_nada = TestClient(app_nunca).get("/me").json()

    assert con_vieja["legal_aceptado"] is False and sin_nada["legal_aceptado"] is False
    assert con_vieja["legal_version_aceptada"] == "2020-01-01"
    assert sin_nada["legal_version_aceptada"] is None


def test_me_two_tenants_do_not_leak_mp_state():
    """Adversarial mínimo: el estado de A no se filtra a B por compartir el mismo front-door/DB fake."""
    db = _FakeTenantsDB()
    db.mp_sellers["cid-A"] = "seller-146"
    app_a, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db)
    app_b, _ = _build_app(require_tenant=_require_tenant_fixed("cid-B"), db=db)
    assert TestClient(app_a).get("/me").json()["mp_connected"] is True
    assert TestClient(app_b).get("/me").json()["mp_connected"] is False


def test_me_sin_require_claims_no_trae_email():
    """Composición sin `require_claims` (legacy/tests) -- la forma vieja se preserva tal cual."""
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-C"))
    r = TestClient(app).get("/me")
    assert "email" not in r.json()


def test_me_sin_require_claims_es_admin_False_fail_closed():
    """Sin token que leer, `es_admin` no puede afirmarse -- fail-closed, no ausente ni error.
    Contrato `es_admin en /me`: rama sin `require_claims` (web.py sin claims inyectado)."""
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-C"))
    r = TestClient(app).get("/me")
    assert r.json()["es_admin"] is False


def test_me_con_claim_de_admin_es_admin_True():
    """Contrato `es_admin en /me`: el MISMO predicado que usa `require_admin` (CONS0b)."""
    app, _ = _build_app(
        require_tenant=_require_tenant_fixed("cid-F"),
        require_claims=_require_claims_fixed(
            {"sub": "auth-f", "app_metadata": {"copiloto_admin": True}}))
    r = TestClient(app).get("/me")
    assert r.json()["es_admin"] is True


def test_me_con_claims_pero_sin_el_claim_de_admin_es_admin_False():
    app, _ = _build_app(
        require_tenant=_require_tenant_fixed("cid-G"),
        require_claims=_require_claims_fixed({"sub": "auth-g", "email": "g@x.test"}))
    r = TestClient(app).get("/me")
    assert r.json()["es_admin"] is False


def test_me_con_el_claim_en_user_metadata_NO_otorga_es_admin_True():
    """ADVERSARIAL -- `user_metadata` es auto-editable por el propio usuario (verificado en CONS0b);
    un claim ahí NO puede otorgar `es_admin`. Mismo criterio que `require_admin`."""
    app, _ = _build_app(
        require_tenant=_require_tenant_fixed("cid-H"),
        require_claims=_require_claims_fixed(
            {"sub": "auth-h", "user_metadata": {"copiloto_admin": True}}))
    r = TestClient(app).get("/me")
    assert r.json()["es_admin"] is False


def test_me_con_require_claims_trae_el_email_del_MISMO_token():
    """`email` sale del claim, no de una segunda fuente que pueda divergir del `cliente_id`
    resuelto por `require_tenant`."""
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-D"),
                        require_claims=_require_claims_fixed({"sub": "auth-d", "email": "d@x.test"}))
    r = TestClient(app).get("/me")
    assert r.json()["email"] == "d@x.test"
    assert r.json()["cliente_id"] == "cid-D"


def test_me_con_require_claims_sin_email_en_el_token_da_null_no_ausente():
    """Login por teléfono/anónimo: el claim no trae `email` -- `None`, no inventado ni omitido."""
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-E"),
                        require_claims=_require_claims_fixed({"sub": "auth-e"}))
    r = TestClient(app).get("/me")
    assert r.json()["email"] is None


# --- Escala: las rutas de I/O BLOQUEANTE son `def` (threadpool), no `async def` --------
# Fix de escala (regla de oro "cero fricción para escalar"): psycopg2/httpx sync en una ruta
# `async def` bloquean el event loop y SERIALIZAN los requests multitenant. FastAPI corre las rutas
# `def` en su threadpool anyio -> no bloquean. Test estructural (guard de regresión) + funcional.

def _route_endpoint(app, path: str, method: str):
    """El callable original registrado para (path, method) en la app FastAPI."""
    method = method.upper()
    for route in app.routes:
        if getattr(route, "path", None) == path and method in getattr(route, "methods", set()):
            return route.endpoint
    raise AssertionError(f"ruta no encontrada: {method} {path}")


def test_blocking_io_routes_are_sync_def_not_coroutine():
    """/reply, /me, /auth/signup NO deben ser coroutines (correrían en el loop y lo bloquearían con
    su I/O sync). /chat SÍ es coroutine (await route_inbound, genuinamente async)."""
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"))
    for path, method in (("/me", "GET"), ("/auth/signup", "POST")):
        ep = _route_endpoint(app, path, method)
        assert not inspect.iscoroutinefunction(ep), f"{method} {path} debe ser `def` (threadpool), no `async def`"
    # /reply pasó a `async def` con el long-poll: una ruta `def` retendría un worker del threadpool durante
    # toda la espera (hasta 25 s). Su I/O sigue fuera del loop: corre en `asyncio.to_thread`. Este guard
    # lo fija leyendo el código, para que nadie vuelva a llamar `read_replies_fn` directo dentro del loop.
    ep = _route_endpoint(app, "/reply", "GET")
    assert inspect.iscoroutinefunction(ep)
    assert "asyncio.to_thread(read_replies_fn" in inspect.getsource(ep)
    assert inspect.iscoroutinefunction(_route_endpoint(app, "/chat", "POST")), "/chat debe seguir siendo async"


def test_sync_routes_still_respond_correctly(monkeypatch, alta_habilitada):
    """Las 3 rutas convertidas a `def` responden IGUAL vía TestClient (paridad funcional tras el fix)."""
    monkeypatch.setattr(web_module, "route_inbound", _fake_route_inbound)
    db = _FakeTenantsDB()
    db.mp_sellers["cid-A"] = "seller-146"
    gotrue = _FakeGoTrue({"x@test.com": "auth-user-X"})
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db, gotrue=gotrue,
                        read_replies_fn=lambda cid, sess, after: [{"id": 7, "reply_text": "ok",
                                                                   "choices": None, "created_at": "t"}])
    client = TestClient(app)
    assert client.get("/reply", params={"session_id": "s1"}).json()["next_id"] == 7
    assert client.get("/me").json() == {"cliente_id": "cid-A", "mp_connected": True,
                                        "composio_connected": [], "es_admin": False, "cuenta_google": False,
                                        "onboarding_completado": False, "legal_aceptado": False, "legal_version_aceptada": None, "fecha_alta": None}
    assert client.post("/auth/signup", json={"email": "x@test.com", "password": "pw",
                                             "invite_token": alta_habilitada}).json()["auth_user_id"] == "auth-user-X"


# --- /auth/oauth/ensure-tenant (Fase 5: first-login Google, self-provisioning del tenant) ------

def _google_claims(sub: str = "g-sub-1", email: str = "new@gmail.com") -> dict:
    return {"sub": sub, "email": email, "aud": "authenticated",
            "app_metadata": {"provider": "google", "providers": ["google"]}}


def test_oauth_ensure_tenant_google_provisions_and_returns_cliente_id(alta_habilitada):
    """Token de Google (provider != email) sin tenant, y EN la allow-list → provisiona y devuelve cliente_id."""
    db = _FakeTenantsDB()
    gotrue = _FakeGoTrue({})
    claims = _google_claims(sub="g-sub-1", email="new@gmail.com")
    app, _ = _build_app(require_tenant=_require_tenant_401(), db=db, gotrue=gotrue,
                        require_claims=_require_claims_fixed(claims))
    resp = TestClient(app).post("/auth/oauth/ensure-tenant")
    assert resp.status_code == 200
    cid = resp.json()["cliente_id"]
    assert db.tenants["g-sub-1"]["cliente_id"] == cid          # fila creada
    assert db.tenants["g-sub-1"]["email"] == "new@gmail.com"
    assert gotrue.claims["g-sub-1"] == cid                     # claim de paridad seteado


def test_oauth_ensure_tenant_idempotent(alta_habilitada):
    """2ª llamada con el mismo sub → mismo cliente_id, sin duplicar la fila."""
    db = _FakeTenantsDB()
    claims = _google_claims(sub="g-sub-2", email="dup@gmail.com")
    app, _ = _build_app(require_tenant=_require_tenant_401(), db=db, gotrue=_FakeGoTrue({}),
                        require_claims=_require_claims_fixed(claims))
    client = TestClient(app)
    cid1 = client.post("/auth/oauth/ensure-tenant").json()["cliente_id"]
    segunda = client.post("/auth/oauth/ensure-tenant").json()
    assert set(segunda) == {"cliente_id"}       # el alta con Google no informa `cuenta_nueva`
    cid2 = segunda["cliente_id"]
    assert cid1 == cid2
    assert len(db.tenants) == 1


def test_oauth_ensure_tenant_email_provider_forbidden():
    """Token de provider 'email' (alta admin-mediada) → 403 (no self-signup por la puerta de atrás)."""
    claims = {"sub": "e-sub", "email": "e@x.com", "aud": "authenticated",
              "app_metadata": {"provider": "email", "providers": ["email"]}}
    app, _ = _build_app(require_tenant=_require_tenant_401(),
                        require_claims=_require_claims_fixed(claims))
    assert TestClient(app).post("/auth/oauth/ensure-tenant").status_code == 403


def test_oauth_ensure_tenant_missing_email_400():
    """Token OAuth sin email → 400."""
    claims = {"sub": "g-sub-3", "aud": "authenticated",
              "app_metadata": {"provider": "google", "providers": ["google"]}}
    app, _ = _build_app(require_tenant=_require_tenant_401(),
                        require_claims=_require_claims_fixed(claims))
    assert TestClient(app).post("/auth/oauth/ensure-tenant").status_code == 400


def test_oauth_ensure_tenant_email_fuera_de_allowlist_rechaza(alta_habilitada):
    """C4.1 · ADVERSARIAL: token de Google perfectamente válido, de un email que nadie invitó.

    Éste es el agujero real que tenía `ensure-tenant`: el chequeo de "provider OAuth externo" que ya
    existía sólo dice POR DÓNDE entró la persona, no si está invitada — así que cualquier cuenta de
    Google del planeta se autoprovisionaba un tenant. El test de arriba (`google_provisions`) pasa
    igual con o sin allow-list; sólo éste distingue el control de su ausencia."""
    db = _FakeTenantsDB()
    claims = _google_claims(sub="g-sub-intruso", email="cualquiera@gmail.com")
    app, _ = _build_app(require_tenant=_require_tenant_401(), db=db, gotrue=_FakeGoTrue({}),
                        require_claims=_require_claims_fixed(claims))
    assert TestClient(app).post("/auth/oauth/ensure-tenant").status_code == 403
    assert db.tenants == {}, "no se debe haber provisionado ningún tenant"


def test_oauth_ensure_tenant_sin_allowlist_rechaza_incluso_al_invitado(monkeypatch):
    """FAIL-CLOSED de la segunda vía: sin `COPILOTO_SIGNUP_ALLOWLIST` seteada no entra NADIE, ni
    siquiera un email que estaría en la lista si la lista existiera. Mismo criterio que el
    invite-token, y por el mismo motivo: el deploy que se olvida la env no puede abrir el alta."""
    monkeypatch.delenv(web_module.SIGNUP_ALLOWLIST_ENV, raising=False)
    db = _FakeTenantsDB()
    claims = _google_claims(sub="g-sub-4", email="new@gmail.com")
    app, _ = _build_app(require_tenant=_require_tenant_401(), db=db, gotrue=_FakeGoTrue({}),
                        require_claims=_require_claims_fixed(claims))
    assert TestClient(app).post("/auth/oauth/ensure-tenant").status_code == 403
    assert db.tenants == {}


def test_oauth_ensure_tenant_allowlist_normaliza_mayusculas_y_espacios(monkeypatch):
    """La lista la escribe una persona en una variable de entorno: `A@Test.com , b@test.com` tiene
    que funcionar. Si no normalizáramos, el fail-closed se volvería un bloqueo misterioso del
    usuario legítimo — y el reflejo ante eso es aflojar el gate, que es peor que el bug."""
    monkeypatch.setenv(web_module.SIGNUP_ALLOWLIST_ENV, "  Otro@Ejemplo.com ,  NEW@Gmail.COM  ")
    db = _FakeTenantsDB()
    claims = _google_claims(sub="g-sub-5", email="new@gmail.com")
    app, _ = _build_app(require_tenant=_require_tenant_401(), db=db, gotrue=_FakeGoTrue({}),
                        require_claims=_require_claims_fixed(claims))
    assert TestClient(app).post("/auth/oauth/ensure-tenant").status_code == 200


def test_oauth_ensure_tenant_endpoint_absent_without_require_claims():
    """Sin require_claims inyectado, el endpoint POST NO se registra → no hay provisioning sin gate.
    (405, no 404: el catch-all GET del SPA mount matchea el path pero no el método POST.)"""
    app, _ = _build_app(require_tenant=_require_tenant_401())  # require_claims=None por default
    assert TestClient(app).post("/auth/oauth/ensure-tenant").status_code in (404, 405)


def test_rate_limit_middleware_esta_cableado_en_el_front_door():
    """BETA-2.d: el front-door completo (no sólo /chat) queda envuelto por RateLimitMiddleware —
    la unidad del comportamiento (sliding-window, 429, IPs independientes) se prueba en
    test_rate_limit.py; acá sólo importa que `create_web_app` lo instale de verdad."""
    from rate_limit import RateLimitMiddleware

    app, _ = _build_app(require_tenant=_require_tenant_401())
    assert any(getattr(m, "cls", None) is RateLimitMiddleware for m in app.user_middleware)


# --- /soporte/chat (SOP4/C1+C4) -------------------------------------------------

def test_soporte_chat_without_token_returns_401(monkeypatch):
    monkeypatch.setattr(web_module, "route_inbound", _fake_route_inbound)
    app, _ = _build_app(require_tenant=_require_tenant_401())
    r = TestClient(app).post("/soporte/chat",
                             json={"session_id": "s1", "text": "hola", "funcion": "soporte_tecnico"})
    assert r.status_code == 401


def test_soporte_chat_funcion_invalida_es_400_C4_no_hay_clasificador_que_se_equivoque(monkeypatch):
    """C4: las tres funciones se enrutan por elección EXPLÍCITA -- un valor que no matchea la lista
    cerrada es 400, no un intento de adivinar a qué función se refería."""
    monkeypatch.setattr(web_module, "route_inbound", _fake_route_inbound)
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"))
    r = TestClient(app).post("/soporte/chat",
                             json={"session_id": "s1", "text": "hola", "funcion": "atencion_al_cliente"})
    assert r.status_code == 400


def test_soporte_chat_devuelve_el_session_id_NAMESPACED_por_funcion(monkeypatch):
    """El workflow_id sale de (channel, cliente_id, channel_ref) sin domain -- sin namespacing, abrir
    soporte con el mismo session_id que ya usa /chat reusaría el workflow de 'emprendedor'."""
    monkeypatch.setattr(web_module, "route_inbound", _fake_route_inbound)
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"))
    r = TestClient(app).post("/soporte/chat",
                             json={"session_id": "s1", "text": "hola", "funcion": "soporte_tecnico"})
    assert r.status_code == 200
    body = r.json()
    assert body["accepted"] is True
    assert body["session_id"] == "soporte:soporte_tecnico:s1"
    assert body["wf_id"] == "conv-web-cid-A-soporte:soporte_tecnico:s1"


def test_soporte_chat_session_id_ya_namespaced_NO_se_duplica(monkeypatch):
    """Regresión (hallazgo backend 2026-08-11, device real, conversación de 15+ turnos): el
    frontend re-envía como `session_id` el valor NAMESPACED que esta misma ruta le devolvió en el
    turno anterior (así está diseñado -- ver docstring de la ruta). Sin idempotencia, cada turno
    sumaba OTRO prefijo hasta que el workflow_id excedía el límite de Temporal
    (`RPCError: WorkflowId length exceeds limit`) y el hilo quedaba roto para siempre."""
    monkeypatch.setattr(web_module, "route_inbound", _fake_route_inbound)
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"))
    client = TestClient(app)
    r1 = client.post("/soporte/chat",
                     json={"session_id": "s1", "text": "turno 1", "funcion": "soporte_tecnico"})
    session_id_devuelto = r1.json()["session_id"]
    assert session_id_devuelto == "soporte:soporte_tecnico:s1"

    r2 = client.post("/soporte/chat",
                     json={"session_id": session_id_devuelto, "text": "turno 2",
                           "funcion": "soporte_tecnico"})
    assert r2.json()["session_id"] == "soporte:soporte_tecnico:s1"

    r3 = client.post("/soporte/chat",
                     json={"session_id": r2.json()["session_id"], "text": "turno 3",
                           "funcion": "soporte_tecnico"})
    assert r3.json()["session_id"] == "soporte:soporte_tecnico:s1"


def test_soporte_chat_las_DOS_funciones_del_MISMO_session_id_NO_colisionan(monkeypatch):
    monkeypatch.setattr(web_module, "route_inbound", _fake_route_inbound)
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"))
    client = TestClient(app)
    r1 = client.post("/soporte/chat",
                     json={"session_id": "s1", "text": "hola", "funcion": "soporte_tecnico"})
    r2 = client.post("/soporte/chat",
                     json={"session_id": "s1", "text": "hola", "funcion": "como_uso_la_app"})
    assert r1.json()["wf_id"] != r2.json()["wf_id"]


def test_soporte_chat_NO_colisiona_con_el_chat_del_copiloto_mismo_session_id(monkeypatch):
    monkeypatch.setattr(web_module, "route_inbound", _fake_route_inbound)
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"))
    client = TestClient(app)
    r_copiloto = client.post("/chat", json={"session_id": "s1", "text": "hola"})
    r_soporte = client.post("/soporte/chat",
                            json={"session_id": "s1", "text": "hola", "funcion": "soporte_tecnico"})
    assert r_copiloto.json()["wf_id"] != r_soporte.json()["wf_id"]


# --- GET /soporte/tickets/{ticket_id} (S6-11) -----------------------------------
# `pedido_frontend-a-todos_S6-11-falta-endpoint-de-usuario-para-leer-su-propio-ticket.md`: el
# usuario final necesita leer el hilo de SU ticket. El aislamiento cross-tenant (H1) ya está
# probado contra Postgres real en test_soporte_store.py -- acá sólo importa que la RUTA delegue en
# `TicketStore` con el `cliente_id` de `require_tenant`, nunca de la URL.

def _seed_ticket(db: _FakeTenantsDB, *, cliente_id: str, ticket_id: int = 1,
                 codigo: str = "SOP-0001") -> None:
    db.tickets[(cliente_id, ticket_id)] = {
        "id": ticket_id, "codigo": codigo, "canal": "soporte_tecnico", "estado": "abierto",
        "asunto": "no puedo facturar", "created_at": "t1", "updated_at": "t1"}
    db.mensajes.append({"cliente_id": cliente_id, "ticket_id": ticket_id, "id": 1,
                        "autor": "usuario", "texto": "AFIP me tira un error raro", "created_at": "t1"})


def test_soporte_ticket_propio_sin_token_401():
    app, _ = _build_app(require_tenant=_require_tenant_401())
    r = TestClient(app).get("/soporte/tickets/1")
    assert r.status_code == 401


def test_soporte_ticket_propio_200_con_el_hilo_completo():
    db = _FakeTenantsDB()
    _seed_ticket(db, cliente_id="cid-A")
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db)
    r = TestClient(app).get("/soporte/tickets/1")
    assert r.status_code == 200
    body = r.json()
    assert body["ticket"]["codigo"] == "SOP-0001"
    assert body["ticket"]["estado"] == "abierto"
    assert len(body["mensajes"]) == 1
    assert body["mensajes"][0]["texto"] == "AFIP me tira un error raro"
    assert body["adjuntos"] == []   # clave SIEMPRE presente: la app no distingue «no hay» de «no sabe»


def test_soporte_ticket_propio_404_si_no_existe():
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=_FakeTenantsDB())
    r = TestClient(app).get("/soporte/tickets/999")
    assert r.status_code == 404


def test_soporte_ticket_propio_404_si_es_de_otro_tenant():
    """El mismo 404 que 'no existe' -- H1: no hay una segunda respuesta que delate que el ticket sí
    existe pero es ajeno."""
    db = _FakeTenantsDB()
    _seed_ticket(db, cliente_id="cid-A")
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-B"), db=db)
    r = TestClient(app).get("/soporte/tickets/1")
    assert r.status_code == 404
# --- /me: los campos que NO dependen del token viven en UN helper, y los que SI no se tocan -------
# Contexto, porque el numero enganaba: despues de colapsar los campos legales conte apariciones de los
# demas campos de `/me` y `mp_connected`, `composio_connected`, `onboarding_completado`, `es_admin` y
# `cuenta_google` daban «2 veces» cada uno -- una por rama. «2» es el MISMO numero para «duplicado» y
# para «deliberadamente distinto por rama». Leyendo las dos ramas expresion por expresion:
#   IDENTICOS (duplicacion real, ya colapsados en `_campos_tenant`):
#       mp_connected · composio_connected · onboarding_completado
#   DISTINTOS A PROPOSITO (NO se colapsan):
#       es_admin      -> `es_admin(claims)` con token · `False` sin token  (fail-closed, web.py:1104)
#       cuenta_google -> idem
#       email         -> presente con token · AUSENTE sin token
# Colapsar los tres de abajo habria borrado un fail-closed de autorizacion con un refactor que se ve
# impecable y deja todos los tests de legal verdes. Ver
# `memoria/el-fix-ya-existe-en-otro-call-site.md` (refuerzo del 06/10).


class _ComposioConUnaConexion:
    """Composio con UNA conexion ACTIVE y una que no, para que `composio_connected` no sea `[]`.

    Importa que NO sea vacio: si los 3 campos salieran en su valor por defecto, comparar las dos ramas
    no mediria nada -- dos vacios son iguales por construccion, no por el helper."""
    def list_connections(self, user_id):
        return [{"toolkit": "GMAIL", "status": "ACTIVE"},
                {"toolkit": "DRIVE", "status": "INITIATED"}]

    def authorize(self, user_id, toolkit):
        return "https://composio.example/connect"


_CAMPOS_DEL_HELPER = ("mp_connected", "composio_connected", "onboarding_completado")


def _me_de_las_dos_ramas(claims: dict):
    """El MISMO estado servido por las dos ramas del composition root. Devuelve (con_token, sin_token).

    Un solo `_FakeTenantsDB` para las dos: si cada rama tuviera su propio estado, una diferencia en el
    payload no distinguiria «las ramas calculan distinto» de «les di datos distintos»."""
    db = _FakeTenantsDB()
    db.mp_sellers["cid-A"] = "seller-777"      # mp_connected -> True (no el default)
    db.onboarding["cid-A"] = True              # onboarding_completado -> True (no el default)
    comun = dict(db=db, composio_gateway=_ComposioConUnaConexion(),
                 require_tenant=_require_tenant_fixed("cid-A"))
    app_con, _ = _build_app(require_claims=_require_claims_fixed(claims), **comun)
    app_sin, _ = _build_app(require_claims=None, **comun)
    return TestClient(app_con).get("/me").json(), TestClient(app_sin).get("/me").json()


def test_los_3_campos_que_NO_dependen_del_TOKEN_salen_IGUALES_en_las_dos_ramas():
    """`_campos_tenant` es un solo lugar para las dos ramas: el payload tiene que coincidir.

    Se COMPARAN las dos respuestas entre si en vez de afirmar valores escritos a mano: un esperado
    equivocado acusa al codigo cuando el error es del test
    (`memoria/un-control-positivo-con-esperado-falso-acusa-al-script.md`)."""
    con, sin = _me_de_las_dos_ramas({"sub": "auth-x", "email": "x@x.test"})
    for campo in _CAMPOS_DEL_HELPER:
        assert campo in con and campo in sin, f"`{campo}` falta en alguna rama de /me"
        assert con[campo] == sin[campo], (
            f"`{campo}` difiere entre las dos ramas de /me ({con[campo]!r} vs {sin[campo]!r}): "
            "o no pasa por `_campos_tenant`, o alguien lo volvio a escribir dos veces")


def test_el_FIXTURE_deja_los_3_campos_en_un_valor_DISTINGUIBLE_del_default():
    """Control del test de arriba, y vive SEPARADO a proposito.

    Si los 3 campos salieran en su valor por defecto (`False`, `[]`, `False`), compararlos entre las dos
    ramas no mediria nada: dos defaults coinciden por construccion, no por el helper. Este test afirma
    que el fixture los dejo en valores distinguibles.

    Por que es un test aparte y no dos asserts mas alla arriba: lo medi con un mutante. Con los dos
    controles en el MISMO test, invertir el valor dentro del helper pone rojo ese test unico, y el rojo
    no dice CUAL de las dos cosas se rompio -- «el helper no unifica» y «el fixture no distingue» son
    defectos distintos con arreglos distintos. Separados, el conjunto de tests rojos atribuye.
    `memoria/dos-causas-suficientes-el-test-no-atribuye.md`."""
    con, _ = _me_de_las_dos_ramas({"sub": "auth-x", "email": "x@x.test"})
    assert con["mp_connected"] is True, "el fixture no dejo mp_connected en un valor distinguible"
    assert con["composio_connected"] == ["GMAIL"], "solo las ACTIVE cuentan, y no puede ser []"
    assert con["onboarding_completado"] is True, "el fixture no dejo onboarding en un valor distinguible"


def test_ASIMETRIA_es_admin_y_cuenta_google_valen_False_sin_token_aunque_los_claims_digan_admin():
    """EL CANARIO del fail-closed de `web.py:1104`, que hasta hoy vivia solo en un comentario.

    La rama sin `require_claims` no tiene token que leer, asi que `es_admin`/`cuenta_google` son `False`
    por decision, no por falta de datos. Si alguien mueve esos dos campos a `_campos_tenant` -- que es
    exactamente lo que sugiere contar apariciones -- el refactor se ve limpio, los demas tests siguen
    verdes, y el guard desaparece sin sintoma. **Este test se pone rojo.**

    `email` entra en la misma asimetria: existe solo en la rama con token."""
    from auth import es_admin as _es_admin_real
    claims_admin = {"sub": "auth-adm", "email": "adm@x.test",
                    "app_metadata": {"copiloto_admin": True}}
    # Control positivo del fixture: estos claims SI son admin para la unica implementacion de la
    # pregunta. Sin esto, un claim mal armado haria pasar el test por la razon equivocada.
    assert _es_admin_real(claims_admin) is True, "el fixture de claims admin no es admin de verdad"

    con, sin = _me_de_las_dos_ramas(claims_admin)

    assert con["es_admin"] is True, "con token y claim de admin, /me tiene que decir True"
    assert sin["es_admin"] is False, (
        "FAIL-CLOSED ROTO: sin `require_claims` no hay token que leer, asi que `es_admin` DEBE ser "
        "False. Si esto falla, alguien colapso `es_admin` en `_campos_tenant` -- no lo unifiques: "
        "las dos ramas difieren A PROPOSITO (web.py:1104)")
    assert con["cuenta_google"] is False and sin["cuenta_google"] is False, (
        "`cuenta_google` sale de los claims; estos no son de Google en ninguna de las dos ramas")
    assert "email" in con and "email" not in sin, (
        "`email` es la tercera asimetria deliberada: solo existe en la rama con token")


# --- SM-C3: el onboarding no se cierra sin `que_vende` y `nombre_comercial` --------------------------

def _perfil(**campos) -> dict:
    return {"que_vende": "Pinturas", "nombre_comercial": "Lin SRL", **campos}


def test_SMC3_completar_sin_perfil_es_409_perfil_minimo_incompleto_y_no_escribe():
    db = _FakeTenantsDB()
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db)
    r = TestClient(app).post("/me/onboarding/completar")
    assert r.status_code == 409
    assert r.json()["detail"]["codigo"] == "perfil_minimo_incompleto"
    assert r.json()["detail"]["faltantes"] == ["que_vende", "nombre_comercial"]
    assert db.onboarding == {}                       # NO se marcó: el rechazo no deja la cuenta «completa»


@pytest.mark.parametrize("campos,faltante", [
    ({"que_vende": ""}, "que_vende"),
    ({"nombre_comercial": ""}, "nombre_comercial"),
    ({"que_vende": "   "}, "que_vende"),             # sólo espacios = vacío (es como se «saltea» un obligatorio)
    ({"nombre_comercial": "\t \n"}, "nombre_comercial"),
])
def test_SMC3_adversarial_con_UNO_de_los_dos_vacio_no_completa(campos, faltante):
    """DoD de SM-C3 (adversarial): uno solo de los dos vacío ⇒ rechazado. El otro lleno no lo rescata."""
    db = _FakeTenantsDB()
    db.perfiles["cid-A"] = _perfil(**campos)
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db)
    r = TestClient(app).post("/me/onboarding/completar")
    assert r.status_code == 409, r.text
    assert r.json()["detail"]["faltantes"] == [faltante]
    assert db.onboarding == {}


def test_SMC3_control_positivo_con_los_dos_llenos_completa_y_se_refleja_en_me():
    """Sin esto los rechazos de arriba pasarían también si el endpoint rechazara SIEMPRE."""
    db = _FakeTenantsDB()
    db.perfiles["cid-A"] = _perfil()
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db)
    cli = TestClient(app)
    assert cli.post("/me/onboarding/completar").json() == {"onboarding_completado": True}
    assert cli.get("/me").json()["onboarding_completado"] is True


def test_SMC3_el_default_de_a_quien_NO_satisface_el_gate():
    """Canario de la deuda nombrada en la ficha: `a_quien` defaultea a `"ambos"` (nunca vacío), así que
    un perfil que sólo trae `a_quien` y `formalidad` tiene que seguir rechazado. Si alguien agrega
    `a_quien` a los obligatorios sin un tercer estado, el gate queda hueco y esto lo dice."""
    db = _FakeTenantsDB()
    db.perfiles["cid-A"] = {"que_vende": "", "nombre_comercial": "", "a_quien": "ambos", "formalidad": "cercano"}
    app, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db)
    assert TestClient(app).post("/me/onboarding/completar").status_code == 409


def test_SMC3_el_perfil_completo_de_B_no_completa_a_A():
    """El gate lee el perfil del `cliente_id` del TOKEN: con B completo y A vacío, A sigue rechazado."""
    db = _FakeTenantsDB()
    db.perfiles["cid-B"] = _perfil()
    app_a, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db)
    app_b, _ = _build_app(require_tenant=_require_tenant_fixed("cid-B"), db=db)
    assert TestClient(app_a).post("/me/onboarding/completar").status_code == 409
    assert TestClient(app_b).post("/me/onboarding/completar").status_code == 200
    assert db.onboarding == {"cid-B": True}


# --- SM-K5: `fecha_alta` en /me ----------------------------------------------------------------------

def test_me_fecha_alta_es_la_del_PROPIO_tenant_en_iso_y_null_si_no_hay():
    """El «desde marzo de 2021» de Ajustes: sale de `tenants.created_at` del `cliente_id` del token. A y B
    tienen altas distintas y cada uno ve la suya (adversarial: el dato no cruza tenants); sin fecha -> null,
    nunca una fecha inventada."""
    import datetime
    db = _FakeTenantsDB()
    db.altas["cid-A"] = datetime.datetime(2021, 3, 14, 23, 59, tzinfo=datetime.timezone.utc)
    db.altas["cid-B"] = datetime.datetime(2024, 8, 2, 1, 0, tzinfo=datetime.timezone.utc)
    app_a, _ = _build_app(require_tenant=_require_tenant_fixed("cid-A"), db=db)
    app_b, _ = _build_app(require_tenant=_require_tenant_fixed("cid-B"), db=db)
    app_c, _ = _build_app(require_tenant=_require_tenant_fixed("cid-C"), db=db)
    assert TestClient(app_a).get("/me").json()["fecha_alta"] == "2021-03-14"
    assert TestClient(app_b).get("/me").json()["fecha_alta"] == "2024-08-02"
    assert TestClient(app_c).get("/me").json()["fecha_alta"] is None
