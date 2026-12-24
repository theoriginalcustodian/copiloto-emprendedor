"""FastAPI de MercadoPago (capa CLIENTE): /mp/callback (OAuth) + /mp/webhook (pagos). Superficie pública
distinta del /chat del usuario. I/O sync (gateway httpx + stores psycopg2) → rutas async con asyncio.to_thread.
El `state` OAuth va cifrado, vence y sirve sólo para la vuelta. `/mp/callback` no tiene sesión: no guarda
nada, devuelve a la persona a la web o a la app con `mp_vuelta`, y la conexión la termina `POST /mp/complete`
(en `web.py`, con sesión). El webhook rutea al tenant por ?cid=&seller= del notification_url (la
notificación de MercadoPago no trae cliente_id)."""
from __future__ import annotations

import asyncio
import datetime
import html
import json
import os
import time
import uuid
from typing import Callable
from urllib.parse import quote

from fastapi import FastAPI, Request, Response
from fastapi.responses import HTMLResponse, RedirectResponse

from backend.agent.observabilidad import log_evento
from cobro_store import ORIGEN_MP, CobroInvalido
from contexto_tenant import declarar_tenant
from gasto_store import hoy_del_negocio

#: Cuánto valen el `state` y la vuelta.
TTL_ENLACE_S = 600
URL_PUBLICA_ENV = "COPILOTO_PUBLIC_URL"
_PARA_STATE = "mp"
_PARA_VUELTA = "mp-vuelta"
_CABECERAS_VUELTA = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}


def url_publica() -> str:
    """La dirección pública configurada, sin barra final. Vacía si falta: nunca sale de `Host`."""
    return (os.environ.get(URL_PUBLICA_ENV) or "").strip().rstrip("/")


def armar_state(crypto, cliente_id: str, origen: str = "web") -> str:
    return crypto.encrypt(json.dumps({"p": _PARA_STATE, "c": cliente_id, "o": origen}))


def abrir_vuelta(crypto, vuelta: str) -> dict | None:
    return _abrir(crypto, vuelta, _PARA_VUELTA)


def _abrir(crypto, token: str, para: str) -> dict | None:
    """El contenido del token, o `None` si no abre, venció o se cifró para otra cosa."""
    try:
        datos = json.loads(crypto.decrypt(token, ttl=TTL_ENLACE_S))
        return datos if datos["p"] == para else None
    except Exception:  # noqa: BLE001 -- alterado, vencido o de otra cosa: la respuesta es la misma
        return None


async def conectar_cuenta(*, gateway, cred_store, start_refresh, cliente_id: str, code: str) -> bool:
    """Canjea el código, guarda la credencial y arranca el refresco. `False` si MercadoPago no la dio."""
    try:
        tok = await asyncio.to_thread(gateway.exchange_code, code)
        seller = str(tok["user_id"])
    except Exception as exc:  # noqa: BLE001 -- queda anotado; sin credencial no hay nada que guardar
        log_evento("mp_conexion_fallida", {"motivo": type(exc).__name__})
        return False
    await asyncio.to_thread(
        cred_store.save, seller,
        access_token=tok["access_token"], refresh_token=tok["refresh_token"],
        expires_at=int(time.time()) + int(tok.get("expires_in") or 0), public_key=tok.get("public_key"))
    if start_refresh:
        await _maybe_async(start_refresh, cliente_id, seller)
    return True


def _pagina(cuerpo: str, status_code: int = 200) -> HTMLResponse:
    return HTMLResponse(f'<!doctype html><meta charset="utf-8">'
                        f'<meta name="viewport" content="width=device-width, initial-scale=1">{cuerpo}',
                        status_code=status_code, headers=_CABECERAS_VUELTA)


def create_mp_app(*, gateway, crypto, cred_store_factory: Callable, payment_store_factory: Callable,
                  cobro_store_factory: Callable | None = None) -> FastAPI:
    """`cobro_store_factory` es lo que convierte un pago aprobado en un Ingreso (COBROMP). Opcional: sin
    él el webhook sólo persiste el pago crudo (`mp_payments`), como antes."""
    app = FastAPI(title="Copiloto MercadoPago")

    @app.get("/mp/callback")
    async def callback(code: str = "", state: str = "") -> Response:
        datos = _abrir(crypto, state, _PARA_STATE)
        if datos is None or not code:
            return _pagina("<p>Este enlace venció. Volvé a la app y tocá Conectar otra vez</p>", 400)
        vuelta = quote(crypto.encrypt(json.dumps({"p": _PARA_VUELTA, "c": datos["c"], "code": code})), safe="")
        if datos["o"] == "app":
            enlace = html.escape(f"copiloto://apps?mp_vuelta={vuelta}")
            return _pagina(f'<p>Para terminar de conectar MercadoPago:</p><p><a href="{enlace}">Volver a la app</a></p>')
        base = url_publica()
        if not base:
            return Response("falta configuración", status_code=503)
        return RedirectResponse(f"{base}/#mp_vuelta={vuelta}", status_code=302, headers=_CABECERAS_VUELTA)

    @app.post("/mp/webhook")
    async def webhook(request: Request, cid: str = "", seller: str = "") -> Response:
        data_id = request.query_params.get("data.id") or request.query_params.get("id") or ""
        x_sig = request.headers.get("x-signature", "")
        x_rid = request.headers.get("x-request-id", "")
        if not (cid and seller and data_id):
            return Response("ok", status_code=200)      # SIEMPRE 200 (o MercadoPago reintenta)
        if await asyncio.to_thread(gateway.verify_webhook, x_sig, x_rid, data_id):
            if not _es_cuenta(cid):
                log_evento("mp_aviso_descartado", {"motivo": "cuenta_mal_formada"})
                return Response("ok", status_code=200)
            if not (seller.isascii() and seller.isprintable()):
                log_evento("mp_aviso_descartado", {"motivo": "vendedor_mal_formado"})
                return Response("ok", status_code=200)
            declarar_tenant(cid)    # sólo con la firma verificada: un aviso sin firma no llega a la base
            creds = await asyncio.to_thread(cred_store_factory(cid).get, seller)
            if not creds:
                log_evento("mp_aviso_descartado", {"motivo": "cuenta_sin_mercadopago"})
            else:
                payment = await asyncio.to_thread(gateway.get_payment, creds["access_token"], data_id)
                # `cid` y `seller` viajan en la dirección del aviso, que la firma no cubre.
                collector = payment.get("collector_id")
                if collector is not None and str(collector) != seller:
                    log_evento("mp_aviso_descartado", {"motivo": "pago_de_otro_vendedor"})
                    return Response("ok", status_code=200)
                await asyncio.to_thread(payment_store_factory(cid).upsert_from_payment,
                                        payment, seller_user_id=seller)
                if cobro_store_factory and payment.get("status") == "approved":
                    # Sólo `approved`: un pending/rejected que entrara como ingreso sería plata que el
                    # emprendedor ve y no tiene. La idem_key sale del payment id de MP: su reintento del
                    # webhook choca con el índice `copiloto_cobros_idem_uk` (23505) y no duplica.
                    await asyncio.to_thread(_registrar_ingreso_mp, cobro_store_factory(cid), payment)
        return Response("ok", status_code=200)

    return app


def _es_cuenta(cid: str) -> bool:
    try:
        return str(uuid.UUID(cid)) == cid
    except ValueError:      # no es un UUID: ésa es la respuesta, y quien llama la anota
        return False


def _dia_del_pago(instante: str | None) -> str | None:
    """El día de Argentina en que MercadoPago aprobó el pago. `None` si no vino la fecha."""
    if not instante:
        return None
    if len(instante) > 10:
        try:
            momento = datetime.datetime.fromisoformat(instante)
            if momento.tzinfo is not None:
                return hoy_del_negocio(momento).isoformat()
        except ValueError:
            # Ilegible: el día que trae escrito es lo mejor que hay; perder el ingreso sería peor.
            pass
    return instante[:10]


def _registrar_ingreso_mp(cobro_store, payment: dict) -> None:
    pid = str(payment.get("id"))
    try:
        cobro_store.registrar_suelto(
            monto=payment.get("transaction_amount"), medio="mercadopago",
            fecha=_dia_del_pago(payment.get("date_approved")),
            idem_key=f"mp:{pid}", origen=ORIGEN_MP)
    except CobroInvalido:
        # Monto nulo o ≤ 0: no es un ingreso. El pago crudo ya quedó en `mp_payments`. NO se propaga:
        # un 500 haría que MercadoPago reintente el mismo webhook indefinidamente.
        return


async def _maybe_async(fn, *args):
    """Permite pasar un start_refresh sync (test) o async (arranque real de Temporal)."""
    res = fn(*args)
    if asyncio.iscoroutine(res):
        await res
