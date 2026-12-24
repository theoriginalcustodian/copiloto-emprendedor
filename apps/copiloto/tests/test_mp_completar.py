"""Conectar MercadoPago en dos pasos: la vuelta (`/mp/callback`) no guarda nada y la conexión la termina
`POST /mp/complete` con la sesión de la cuenta que pidió el enlace. Rutas reales del front-door contra
Postgres; lo único simulado es MercadoPago y la comprobación del token de sesión."""
from __future__ import annotations

import json
import os
import time
import uuid
from urllib.parse import parse_qs, quote, unquote, urlparse

import pytest
from fastapi import HTTPException, Request
from fastapi.testclient import TestClient

import mp_web
import serve
import web as web_module
from clients.agent.channels.web import WebChannelAdapter
from clients.agent.providers.crypto import FernetCrypto
from contexto_tenant import declarar_tenant
from mp_credential_store import MpCredentialStore

pytestmark = pytest.mark.skipif(not os.environ.get("DATABASE_URL"), reason="requiere Postgres (DATABASE_URL)")

PUBLICA = "https://app.prueba.invalid"


class _Gateway:
    def __init__(self):
        self.canjeados: list = []

    def connect_url(self, state):
        return f"https://mp.invalid/autorizar?state={quote(state, safe='')}"

    def exchange_code(self, code):
        if code in self.canjeados:
            raise RuntimeError("invalid_grant")        # MercadoPago no canjea dos veces el mismo código
        self.canjeados.append(code)
        return {"access_token": f"AT-{code}", "refresh_token": "RT", "expires_in": 999, "user_id": 146}


@pytest.fixture
def ctx(monkeypatch, conn_de_tenant):
    monkeypatch.setenv("COPILOTO_FERNET_KEY", FernetCrypto.generate_key())
    monkeypatch.setenv("COPILOTO_PUBLIC_URL", PUBLICA + "/")
    declarar_tenant(None)
    crypto, gateway, cf = FernetCrypto(), _Gateway(), serve._conn_factory_from_env()
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    refrescos: list = []

    async def require_tenant(request: Request) -> str:
        cid = {"Bearer A": a, "Bearer B": b}.get(request.headers.get("authorization", ""))
        if cid is None:
            raise HTTPException(status_code=401)
        declarar_tenant(cid)
        return cid

    mp_app = mp_web.create_mp_app(
        gateway=gateway, crypto=crypto,
        cred_store_factory=lambda c: MpCredentialStore(cf, c, crypto), payment_store_factory=lambda c: None)
    app = web_module.create_web_app(
        temporal_client=None, adapter=WebChannelAdapter(reply_sink=lambda *x: None), conn_factory=cf,
        require_tenant=require_tenant, mp_app=mp_app, gotrue=None, mp_gateway=gateway, composio_gateway=None,
        mp_start_refresh=lambda c, s: refrescos.append((c, s)))

    class _Ctx:
        pass

    c = _Ctx()
    c.client = TestClient(app, raise_server_exceptions=False)
    c.crypto, c.gateway, c.a, c.b, c.refrescos = crypto, gateway, a, b, refrescos

    def filas(cid):
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            cur.execute("SELECT count(*), min(access_token_enc) FROM uc_factory.mp_credentials WHERE cliente_id=%s",
                        (cid,))
            fila = cur.fetchone()
        conn.close()
        return fila

    def pedir_enlace(quien="A", **params):
        r = c.client.get("/mp/connect", params=params, headers={"Authorization": f"Bearer {quien}"})
        assert r.status_code == 200, r.text
        return parse_qs(urlparse(r.json()["url"]).query)["state"][0]

    def volver(state, code="c1"):
        return c.client.get("/mp/callback", params={"code": code, "state": state}, follow_redirects=False)

    def completar(vuelta, quien="A"):
        headers = {"Authorization": f"Bearer {quien}"} if quien else {}
        return c.client.post("/mp/complete", json={"vuelta": vuelta}, headers=headers)

    def credencial(cid, seller):
        declarar_tenant(cid)
        return MpCredentialStore(cf, cid, crypto).get(seller)

    c.credencial = credencial
    c.filas, c.pedir_enlace, c.volver, c.completar = filas, pedir_enlace, volver, completar
    c.vuelta = lambda quien="A", code="c1": unquote(volver(pedir_enlace(quien), code).headers["location"]
                                                    .partition("#mp_vuelta=")[2])
    yield c
    for cid in (a, b):
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            cur.execute("DELETE FROM uc_factory.mp_credentials WHERE cliente_id=%s", (cid,))
        conn.close()
    declarar_tenant(None)


def test_la_vuelta_sola_no_guarda_nada_ni_llama_a_mercadopago(ctx):
    r = ctx.volver(ctx.pedir_enlace())

    assert r.status_code == 302
    assert r.headers["location"].startswith(f"{PUBLICA}/#mp_vuelta=")
    assert (r.headers["cache-control"], r.headers["referrer-policy"]) == ("no-store", "no-referrer")
    assert (ctx.filas(ctx.a)[0], ctx.gateway.canjeados, ctx.refrescos) == (0, [], [])


def test_termina_la_conexion_la_cuenta_que_pidio_el_enlace(ctx):
    r = ctx.completar(ctx.vuelta("A"), quien="B")

    assert (r.status_code, r.json()["detail"]["codigo"]) == (409, "mp_otra_cuenta")
    assert (ctx.filas(ctx.a)[0], ctx.filas(ctx.b)[0], ctx.gateway.canjeados) == (0, 0, [])


def test_sin_sesion_no_se_termina(ctx):
    assert ctx.completar(ctx.vuelta("A"), quien=None).status_code == 401
    assert (ctx.filas(ctx.a)[0], ctx.gateway.canjeados) == (0, [])


def test_la_cuenta_que_lo_pidio_queda_conectada(ctx):
    r = ctx.completar(ctx.vuelta("A"))

    assert (r.status_code, r.json()) == (200, {"conectado": True})
    assert (ctx.filas(ctx.a)[0], ctx.filas(ctx.b)[0]) == (1, 0)
    assert ctx.refrescos == [(ctx.a, "146")]
    # `expires_at` es un instante absoluto (ahora + `expires_in`), no la duración que manda MercadoPago.
    cred = ctx.credencial(ctx.a, "146")
    assert cred["expires_at"] >= int(time.time()) + 900


def test_repetir_con_el_mismo_codigo_contesta_502_y_no_cambia_la_credencial(ctx):
    vuelta = ctx.vuelta("A")
    assert ctx.completar(vuelta).status_code == 200
    antes = ctx.filas(ctx.a)

    r = ctx.completar(vuelta)

    assert (r.status_code, r.json()["detail"]["codigo"]) == (502, "mp_no_respondio")
    assert ctx.filas(ctx.a) == antes


def _viejo(monkeypatch, armar):
    ahora = time.time
    with monkeypatch.context() as m:
        m.setattr(time, "time", lambda: ahora() - mp_web.TTL_ENLACE_S - 60)
        return armar()


@pytest.mark.parametrize("cual", ["vencido", "alterado", "otra_cosa", "sin_tipo"])
def test_un_state_que_no_sirve_contesta_400(ctx, monkeypatch, cual):
    state = {
        "vencido": lambda: _viejo(monkeypatch, lambda: mp_web.armar_state(ctx.crypto, ctx.a)),
        "alterado": lambda: ctx.pedir_enlace()[:-6] + "AAAAAA",
        "otra_cosa": lambda: ctx.crypto.encrypt(ctx.a),
        "sin_tipo": lambda: ctx.crypto.encrypt(json.dumps({"p": "otro", "c": ctx.a, "o": "web"})),
    }[cual]()

    r = ctx.volver(state)

    assert r.status_code == 400
    assert "Este enlace venció. Volvé a la app y tocá Conectar otra vez" in r.text
    assert "location" not in r.headers


def test_una_vuelta_vencida_contesta_400_sin_canjear(ctx, monkeypatch):
    vuelta = _viejo(monkeypatch, lambda: ctx.crypto.encrypt(
        json.dumps({"p": "mp-vuelta", "c": ctx.a, "code": "c1"})))

    r = ctx.completar(vuelta)

    assert (r.status_code, r.json()["detail"]["codigo"]) == (400, "mp_enlace_vencido")
    assert ctx.gateway.canjeados == []


def test_un_codigo_o_un_state_sueltos_no_terminan_la_conexion(ctx):
    for suelto in ("c1", ctx.pedir_enlace(), ""):
        r = ctx.completar(suelto)
        assert (r.status_code, r.json()["detail"]["codigo"]) == (400, "mp_enlace_vencido"), suelto
    assert ctx.client.get("/mp/callback", params={"code": "c1"}).status_code == 400
    assert ctx.client.get("/mp/callback", params={"state": ctx.pedir_enlace()}).status_code == 400
    assert (ctx.filas(ctx.a)[0], ctx.gateway.canjeados) == (0, [])


@pytest.mark.parametrize("cuerpo", [b'{"vuelta": "x", "cliente_id": "y"}', b'{"code": "c1"}', b'{"vuelta": NaN}',
                                    b'{"vuelta": 1}', b'no es json', b'\xff\xfe'],
                         ids=["campo_de_mas", "sin_vuelta", "nan", "numero", "no_json", "no_utf8"])
def test_un_cuerpo_con_otra_forma_da_422_sin_copiarlo(ctx, cuerpo):
    r = ctx.client.post("/mp/complete", content=cuerpo,
                        headers={"Authorization": "Bearer A", "Content-Type": "application/json"})

    assert (r.status_code, r.json()) == (422, {"detail": "forma inválida"})
    assert ctx.gateway.canjeados == []


def test_un_sustituto_suelto_contesta_como_una_vuelta_que_no_abre(ctx):
    r = ctx.client.post("/mp/complete", content=b'{"vuelta": "\\ud800"}',
                        headers={"Authorization": "Bearer A", "Content-Type": "application/json"})

    assert r.status_code in (400, 422)


@pytest.mark.parametrize("origen", ["web", "app"])
def test_la_vuelta_lleva_el_codigo_cifrado(ctx, origen):
    code = '"><script>alert(1)</script>'

    r = ctx.volver(ctx.pedir_enlace(origen=origen), code)

    visible = r.text + r.headers.get("location", "")
    for forma in (code, "<script", "&lt;script", quote(code, safe=""), quote(code), "alert"):
        assert forma not in visible
    if origen == "app":
        assert 'href="copiloto://apps?mp_vuelta=' in r.text
        assert (r.headers["cache-control"], r.headers["referrer-policy"]) == ("no-store", "no-referrer")


def test_desde_la_app_la_vuelta_del_boton_termina_la_conexion(ctx):
    pagina = ctx.volver(ctx.pedir_enlace(origen="app")).text
    vuelta = unquote(pagina.partition("copiloto://apps?mp_vuelta=")[2].partition('"')[0])

    assert ctx.completar(vuelta).status_code == 200
    assert ctx.filas(ctx.a)[0] == 1


def test_sin_direccion_publica_no_hay_enlace(ctx, monkeypatch):
    monkeypatch.delenv("COPILOTO_PUBLIC_URL")

    r = ctx.client.get("/mp/connect", headers={"Authorization": "Bearer A", "Host": "otro.invalid"})

    assert r.status_code == 503
    assert "otro.invalid" not in r.text


def test_un_origen_desconocido_no_arma_un_enlace(ctx):
    r = ctx.client.get("/mp/connect", params={"origen": "otro"}, headers={"Authorization": "Bearer A"})

    assert r.status_code == 422


def test_el_enlace_del_programa_de_consola_sirve_igual(ctx):
    assert ctx.completar(unquote(ctx.volver(mp_web.armar_state(ctx.crypto, ctx.a))
                                 .headers["location"].partition("#mp_vuelta=")[2])).status_code == 200
