"""Tests de `apps/copiloto/serve.py` — composition root real del front-door (Task 11).

NO conecta Temporal, Postgres ni GoTrue reales; NO arranca uvicorn. Solo ejercita el wiring
import-safe: el módulo importa aunque NINGÚN env obligatorio esté seteado (todos los
`os.environ[...]` que revientan viven dentro de `_serve()`, jamás a nivel de módulo), expone la
forma esperada (`_serve` coroutine, `main` sync) y los defaults de host/puerto documentados
(Caddy `copiloto.*` -> 127.0.0.1:8099, `deploy/copiloto/Caddyfile.snippet`)."""
from __future__ import annotations

import asyncio
import importlib
import inspect
import sys
from pathlib import Path

import pytest

import serve  # noqa: E402

_REQUIRED_AT_RUNTIME_ONLY = (
    "DATABASE_URL", "SUPABASE_JWT_SECRET", "COPILOTO_FERNET_KEY", "SUPABASE_URL", "SERVICE_ROLE_KEY",
    "MP_CLIENT_ID", "MP_CLIENT_SECRET", "MP_REDIRECT_URI", "MP_WEBHOOK_SECRET",
)


def test_serve_module_imports_without_any_env_set(monkeypatch):
    """Import-safety: reimportar el módulo SIN ninguno de los env obligatorios en runtime no
    revienta -- prueba que están todos detrás de `_serve()`, nunca a nivel de módulo."""
    for var in _REQUIRED_AT_RUNTIME_ONLY:
        monkeypatch.delenv(var, raising=False)
    importlib.reload(serve)


def test_serve_exposes_async_entrypoint_and_sync_main():
    assert inspect.iscoroutinefunction(serve._serve)
    assert not inspect.iscoroutinefunction(serve.main)
    assert callable(serve._conn_factory_from_env)


def _argumentos_de(monkeypatch, fabrica: str) -> dict:
    """Con qué arma `_serve()` esa app: se frena en la llamada, antes de abrir el puerto."""
    class _Cortar(Exception):
        pass

    recibido: dict = {}

    def _anotar(**kwargs):
        recibido.update(kwargs)
        raise _Cortar

    async def _conectar(*args, **kwargs):
        return object()

    for var in _REQUIRED_AT_RUNTIME_ONLY:
        monkeypatch.setenv(var, "valor-de-prueba")
    monkeypatch.setenv("COPILOTO_FERNET_KEY", serve.FernetCrypto.generate_key())
    monkeypatch.delenv("COPILOTO_DEDICATED_GOTRUE", raising=False)
    monkeypatch.setattr(serve.Client, "connect", _conectar)
    monkeypatch.setattr(serve, "_conn_factory_from_env", lambda: None)
    monkeypatch.setattr(serve.GoTrueAdmin, "from_env", lambda: None)
    monkeypatch.setattr(serve, "build_memory_provider", lambda env: None)
    monkeypatch.setattr(serve, fabrica, _anotar)

    with pytest.raises(_Cortar):
        asyncio.run(serve._serve())
    return recibido


def test_el_arranque_le_pasa_a_la_app_el_refresco_de_mercadopago(monkeypatch):
    """Sin `mp_start_refresh` la app levanta igual y nadie nota que los tokens de MP no se renuevan."""
    assert _argumentos_de(monkeypatch, "create_web_app")["mp_start_refresh"] is not None


def test_E1136_el_arranque_le_pasa_a_presupuestos_la_cancelacion(monkeypatch):
    """Sin `cancelar_factura`, marcar «no tomado» cambia el estado y deja abierto el borrador, sin avisar."""
    assert _argumentos_de(monkeypatch, "create_presupuestos_app")["cancelar_factura"] is not None


def test_web_host_port_defaults_match_vps_caddy_route(monkeypatch):
    """Defaults documentados (Caddy `copiloto.*` -> 127.0.0.1:8099) -- parametrizables vía env
    (COPILOTO_WEB_HOST/COPILOTO_WEB_PORT), nunca un literal sin vía de override."""
    monkeypatch.delenv("COPILOTO_WEB_HOST", raising=False)
    monkeypatch.delenv("COPILOTO_WEB_PORT", raising=False)
    importlib.reload(serve)
    assert serve.WEB_HOST == "127.0.0.1"
    assert serve.WEB_PORT == 8099


def test_web_port_overridable_via_env(monkeypatch):
    monkeypatch.setenv("COPILOTO_WEB_PORT", "9911")
    importlib.reload(serve)
    assert serve.WEB_PORT == 9911
    monkeypatch.delenv("COPILOTO_WEB_PORT", raising=False)
    importlib.reload(serve)  # deja el módulo con los defaults para no filtrar estado a otros tests
