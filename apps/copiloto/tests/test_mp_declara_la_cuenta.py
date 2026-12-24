"""`/mp/callback` y `/mp/webhook` no tienen sesión: declaran la cuenta ellas, o la base no las deja.

Las rutas reales contra Postgres y con la MISMA fábrica de conexiones que `serve.py`. Los otros tests de
MercadoPago usan una conexión que ya viene con la cuenta declarada, y por eso no vieron que conectar
daba 500 y que un aviso válido contestaba 200 sin registrar nada. Lo único simulado es MercadoPago.
"""
from __future__ import annotations

import asyncio
import os
import time
import uuid
from urllib.parse import unquote

import httpx
import psycopg2
import pytest
from fastapi import Request
from fastapi.testclient import TestClient

import mp_web
import serve
import web as web_module
from clients.agent.channels.web import WebChannelAdapter
from clients.agent.providers.crypto import FernetCrypto
from cobro_store import CobroStore
from contexto_tenant import declarar_tenant
from mp_credential_store import MpCredentialStore
from mp_payment_store import MpPaymentStore

pytestmark = pytest.mark.skipif(not os.environ.get("DATABASE_URL"), reason="requiere Postgres (DATABASE_URL)")

VENDEDOR = "146"
FIRMA = {"x-signature": "ts=1,v1=abc", "x-request-id": "rid"}
FIRMA_MALA = {"x-signature": "ts=1,v1=mala", "x-request-id": "rid"}


class _Gateway:
    collector_id: int | None = int(VENDEDOR)
    demora = 0.0

    def exchange_code(self, code):
        return {"access_token": f"AT-{code}", "refresh_token": "RT", "expires_in": 999,
                "user_id": int(VENDEDOR)}

    def get_payment(self, access_token, pid):
        time.sleep(self.demora)
        pago = {"id": pid, "status": "approved", "transaction_amount": 150.0,
                "date_approved": "2026-10-06T10:00:00.000-03:00"}
        if self.collector_id is not None:
            pago["collector_id"] = self.collector_id
        return pago

    def verify_webhook(self, x_sig, x_rid, data_id):
        return x_sig == FIRMA["x-signature"]


class _Mp:
    def __init__(self, app, crypto, gateway, conn_de_tenant):
        self.app, self.crypto, self.gateway, self._conn_de_tenant = app, crypto, gateway, conn_de_tenant
        self.client = TestClient(app, raise_server_exceptions=False)
        self.a, self.b = str(uuid.uuid4()), str(uuid.uuid4())
        self.declaradas: list = []
        self.conexiones = 0
        self.registro: list = []

    def filas(self, tabla: str, cid: str) -> int:
        conn = self._conn_de_tenant(cid)()
        with conn.cursor() as cur:
            cur.execute(f"SELECT count(*) FROM uc_factory.{tabla} WHERE cliente_id=%s", (cid,))
            n = cur.fetchone()[0]
        conn.close()
        return n

    def conectar(self, cid: str):
        """Los dos pasos: la vuelta de MercadoPago y, con la sesión de esa cuenta, terminar la conexión."""
        vuelta = self.client.get("/mp/callback", follow_redirects=False,
                                 params={"code": "c", "state": mp_web.armar_state(self.crypto, cid)})
        return self.web.post("/mp/complete", headers={"x-cuenta": cid},
                             json={"vuelta": unquote(vuelta.headers["location"].partition("#mp_vuelta=")[2])})

    def avisar(self, cid: str, pid: str = "P1", firma: dict = FIRMA):
        return self.client.post("/mp/webhook", params={"cid": cid, "seller": VENDEDOR, "data.id": pid},
                                headers=firma)


@pytest.fixture
def mp(monkeypatch, conn_de_tenant):
    monkeypatch.setenv("COPILOTO_FERNET_KEY", FernetCrypto.generate_key())
    declarar_tenant(None)
    crypto, gateway = FernetCrypto(), _Gateway()
    de_produccion = serve._conn_factory_from_env()

    def cf():
        ctx.conexiones += 1
        return de_produccion()

    app = mp_web.create_mp_app(
        gateway=gateway, crypto=crypto,
        cred_store_factory=lambda c: MpCredentialStore(cf, c, crypto),
        payment_store_factory=lambda c: MpPaymentStore(cf, c),
        cobro_store_factory=lambda c: CobroStore(cf, c))
    ctx = _Mp(app, crypto, gateway, conn_de_tenant)
    monkeypatch.setenv("COPILOTO_PUBLIC_URL", "https://app.prueba.invalid")

    async def require_tenant(request: Request) -> str:
        declarar_tenant(request.headers["x-cuenta"])
        return request.headers["x-cuenta"]

    ctx.web = TestClient(web_module.create_web_app(
        temporal_client=None, adapter=WebChannelAdapter(reply_sink=lambda *x: None), conn_factory=cf,
        require_tenant=require_tenant, mp_app=app, gotrue=None, mp_gateway=gateway, composio_gateway=None),
        raise_server_exceptions=False)

    def declarar(cid):
        ctx.declaradas.append(cid)
        return declarar_tenant(cid)
    # `raising=False`: sobre el código sin el cambio los tests fallan por lo que hace, no al prepararse.
    monkeypatch.setattr(mp_web, "declarar_tenant", declarar, raising=False)
    monkeypatch.setattr(mp_web, "log_evento", lambda nombre, campos: ctx.registro.append((nombre, campos)),
                        raising=False)
    yield ctx
    for cid in (ctx.a, ctx.b):
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            for tabla in ("copiloto_eventos", "copiloto_cobros", "mp_payments", "mp_credentials"):
                cur.execute(f"DELETE FROM uc_factory.{tabla} WHERE cliente_id=%s", (cid,))
        conn.close()


def _descartado(motivo: str) -> list:
    """La línea entera: sólo el motivo, sin cuenta, vendedor ni pago."""
    return [("mp_aviso_descartado", {"motivo": motivo})]


def test_conectar_guarda_la_credencial_y_un_pago_se_vuelve_un_ingreso(mp):
    assert mp.conectar(mp.a).status_code == 200
    assert mp.filas("mp_credentials", mp.a) == 1

    assert [mp.avisar(mp.a).status_code for _ in range(2)] == [200, 200]

    assert (mp.filas("mp_payments", mp.a), mp.filas("copiloto_cobros", mp.a)) == (1, 1)
    assert (mp.filas("mp_payments", mp.b), mp.filas("copiloto_cobros", mp.b)) == (0, 0)


def test_dos_cuentas_conectadas_seguidas_no_se_mezclan(mp):
    assert mp.conectar(mp.a).status_code == 200
    assert mp.conectar(mp.b).status_code == 200

    assert mp.avisar(mp.b, "P2").status_code == 200

    assert (mp.filas("mp_credentials", mp.a), mp.filas("mp_credentials", mp.b)) == (1, 1)
    assert (mp.filas("mp_payments", mp.a), mp.filas("copiloto_cobros", mp.a)) == (0, 0)
    assert (mp.filas("mp_payments", mp.b), mp.filas("copiloto_cobros", mp.b)) == (1, 1)


def test_un_pago_de_otro_vendedor_no_se_registra_y_queda_anotado(mp):
    mp.conectar(mp.a)
    mp.gateway.collector_id = 999

    assert mp.avisar(mp.a).status_code == 200

    assert (mp.filas("mp_payments", mp.a), mp.filas("copiloto_cobros", mp.a)) == (0, 0)
    assert mp.registro == _descartado("pago_de_otro_vendedor")


def test_un_pago_sin_collector_id_se_registra(mp):
    mp.conectar(mp.a)
    mp.gateway.collector_id = None

    assert mp.avisar(mp.a).status_code == 200

    assert mp.filas("copiloto_cobros", mp.a) == 1


def test_una_firma_invalida_no_declara_la_cuenta_ni_abre_una_conexion(mp):
    mp.conectar(mp.a)
    mp.declaradas.clear()
    mp.conexiones = 0

    assert mp.avisar(mp.a, firma=FIRMA_MALA).status_code == 200

    assert (mp.declaradas, mp.conexiones) == ([], 0)
    assert (mp.filas("mp_payments", mp.a), mp.filas("copiloto_cobros", mp.a)) == (0, 0)


def test_una_cuenta_sin_credencial_no_escribe_y_queda_anotada(mp):
    mp.conectar(mp.a)

    assert mp.avisar(mp.b).status_code == 200

    assert (mp.filas("mp_payments", mp.b), mp.filas("copiloto_cobros", mp.b)) == (0, 0)
    assert mp.filas("copiloto_cobros", mp.a) == 0
    assert mp.registro == _descartado("cuenta_sin_mercadopago")


@pytest.mark.parametrize("store, metodo", [(MpPaymentStore, "upsert_from_payment"),
                                           (CobroStore, "registrar_suelto")], ids=["pago", "ingreso"])
def test_si_no_se_puede_guardar_contesta_500_y_el_reintento_lo_registra_una_vez(mp, monkeypatch, store, metodo):
    mp.conectar(mp.a)

    def falla(*_a, **_k):
        raise psycopg2.OperationalError("corte")

    with monkeypatch.context() as m:
        m.setattr(store, metodo, falla)
        assert mp.avisar(mp.a).status_code == 500

    assert mp.avisar(mp.a).status_code == 200
    assert (mp.filas("mp_payments", mp.a), mp.filas("copiloto_cobros", mp.a)) == (1, 1)


def test_diez_avisos_a_la_vez_de_dos_cuentas_quedan_cada_uno_en_la_suya(mp):
    mp.conectar(mp.a)
    mp.conectar(mp.b)
    mp.gateway.demora = 0.2

    async def todos():
        transporte = httpx.ASGITransport(app=mp.app, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transporte, base_url="http://test") as client:
            return await asyncio.gather(*[
                client.post("/mp/webhook", headers=FIRMA,
                            params={"cid": (mp.a, mp.b)[i % 2], "seller": VENDEDOR, "data.id": f"P{i}"})
                for i in range(10)])

    assert [r.status_code for r in asyncio.run(todos())] == [200] * 10
    assert (mp.filas("copiloto_cobros", mp.a), mp.filas("copiloto_cobros", mp.b)) == (5, 5)
    assert (mp.filas("mp_payments", mp.a), mp.filas("mp_payments", mp.b)) == (5, 5)


@pytest.mark.parametrize("cid", ["no-es-una-cuenta", "x\x00y", "1234"])
def test_un_aviso_con_una_cuenta_mal_formada_se_contesta_y_no_toca_la_base(mp, cid):
    assert mp.avisar(cid).status_code == 200
    assert mp.registro == _descartado("cuenta_mal_formada")
    assert (mp.declaradas, mp.conexiones) == ([], 0)


@pytest.mark.parametrize("cid", ["no-es-una-cuenta", "1234"])
def test_con_firma_mala_una_cuenta_mal_formada_no_anota_nada(mp, cid):
    assert mp.avisar(cid, firma=FIRMA_MALA).status_code == 200
    assert (mp.registro, mp.declaradas, mp.conexiones) == ([], [], 0)


@pytest.mark.parametrize("seller", ["1\x0046", "146\n", "１４６", "vendedor-ñ"],
                         ids=["byte_nulo", "salto_de_linea", "cifras_anchas", "no_ascii"])
def test_un_aviso_con_un_vendedor_mal_formado_se_contesta_y_no_toca_la_base(mp, seller):
    r = mp.client.post("/mp/webhook", params={"cid": mp.a, "seller": seller, "data.id": "P1"}, headers=FIRMA)

    assert r.status_code == 200
    assert mp.registro == _descartado("vendedor_mal_formado")
    assert (mp.declaradas, mp.conexiones) == ([], 0)
    assert (mp.filas("mp_payments", mp.a), mp.filas("copiloto_cobros", mp.a)) == (0, 0)


def test_un_vendedor_con_letras_y_guiones_sigue_entrando(mp):
    r = mp.client.post("/mp/webhook", params={"cid": mp.a, "seller": "seed-midia-mp", "data.id": "P1"},
                       headers=FIRMA)

    assert r.status_code == 200
    assert mp.registro == _descartado("cuenta_sin_mercadopago")
