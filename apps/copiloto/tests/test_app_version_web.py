"""tests/test_app_version_web.py — `GET /app/version` (E1.22a)."""
import json

import pytest
from fastapi.testclient import TestClient

from app_version_web import create_app_version_app
from test_web_app import _build_app, _require_tenant_401, _require_tenant_fixed
from test_web_app import _mp_fernet_key_env  # noqa: F401 — fixture autouse (COPILOTO_FERNET_KEY)

_ENLACE = "https://descargas.example.com/app.apk"
_VALIDAS = {"COPILOTO_APP_VERSION_MINIMA": "0.2.0", "COPILOTO_APP_ENLACE_DESCARGA": _ENLACE}
_VARIABLES = (*_VALIDAS, "COPILOTO_APP_ACTUALIZACION_OBLIGATORIA")


def _pedir(env):
    r = TestClient(create_app_version_app(env)).get("/app/version")
    assert r.status_code == 200
    return r.json()


def _avisos(caplog):
    return [r for r in caplog.records if r.name == "app_version_web"]


@pytest.mark.parametrize("env", [
    {},
    {"COPILOTO_APP_VERSION_MINIMA": "", "COPILOTO_APP_ENLACE_DESCARGA": ""},
    {"COPILOTO_APP_VERSION_MINIMA": "  ", "COPILOTO_APP_ENLACE_DESCARGA": "  "},
    {"COPILOTO_APP_ACTUALIZACION_OBLIGATORIA": "1"},
])
def test_sin_configurar_no_pide_nada_ni_loguea(env, caplog):
    assert _pedir(env) == {"android": None}
    assert _avisos(caplog) == []


@pytest.mark.parametrize("enlace", [
    _ENLACE, "https://example.com", "https://example.com:8443/a?x=1#y",
    "https://example.com/" + "a" * (500 - len("https://example.com/")),
])
def test_configuracion_valida_devuelve_el_objeto_completo(enlace, caplog):
    env = {"COPILOTO_APP_VERSION_MINIMA": " 0.2.0 ", "COPILOTO_APP_ENLACE_DESCARGA": f" {enlace}\n"}
    assert _pedir(env) == {"android": {"version_minima": "0.2.0", "enlace": enlace,
                                       "obligatoria": False}}
    assert _avisos(caplog) == []


@pytest.mark.parametrize("valor,esperado", [
    ("true", True), ("TRUE", True), ("1", True), (" True ", True),
    ("si", False), ("", False), ("0", False),
])
def test_obligatoria_solo_con_1_o_true(valor, esperado):
    env = {**_VALIDAS, "COPILOTO_APP_ACTUALIZACION_OBLIGATORIA": valor}
    assert _pedir(env)["android"]["obligatoria"] is esperado


@pytest.mark.parametrize("version,enlace,falla", [
    ("0.2", _ENLACE, "version"),
    ("v0.2.0", _ENLACE, "version"),
    ("0.2.0-beta", _ENLACE, "version"),
    ("0. 2.0", _ENLACE, "version"),
    ("12345.0.0", _ENLACE, "version"),
    ("0.2.0", "http://example.com/app.apk", "enlace"),
    ("0.2.0", "javascript:alert(1)", "enlace"),
    ("0.2.0", "https://", "enlace"),
    ("0.2.0", "https://[", "enlace"),
    ("0.2.0", "https:///x", "enlace"),
    ("0.2.0", "https://example.com/a b", "enlace"),
    ("0.2.0", "https://example.com/" + "a" * (501 - len("https://example.com/")), "enlace"),
    ("0.2.0", "", "enlace"),
    ("", _ENLACE, "version"),
    ("0.2", "http://example.com", "version"),
])
def test_configuracion_rota_no_pide_nada_y_avisa_una_vez_sin_el_valor(version, enlace, falla, caplog):
    env = {"COPILOTO_APP_VERSION_MINIMA": version, "COPILOTO_APP_ENLACE_DESCARGA": enlace}
    client = TestClient(create_app_version_app(env))
    assert client.get("/app/version").json() == {"android": None}
    assert client.get("/app/version").json() == {"android": None}
    (aviso,) = _avisos(caplog)
    assert aviso.levelname == "WARNING"
    assert json.loads(aviso.getMessage()) == {"evento": "app_version_config_invalida", "falla": falla}


def test_sin_argumento_lee_os_environ_una_sola_vez(monkeypatch):
    for nombre, valor in _VALIDAS.items():
        monkeypatch.setenv(nombre, valor)
    client = TestClient(create_app_version_app())
    monkeypatch.setenv("COPILOTO_APP_VERSION_MINIMA", "9.9.9")
    assert client.get("/app/version").json()["android"]["version_minima"] == "0.2.0"


@pytest.mark.parametrize("require_tenant", [_require_tenant_fixed("cliente-a"), _require_tenant_401()],
                         ids=["con_cuenta", "sesion_rechazada"])
def test_front_door_responde_igual_con_y_sin_encabezado_de_sesion(require_tenant, monkeypatch):
    for nombre in _VARIABLES:
        monkeypatch.delenv(nombre, raising=False)
    for nombre, valor in _VALIDAS.items():
        monkeypatch.setenv(nombre, valor)
    app, _ = _build_app(require_tenant=require_tenant)
    client = TestClient(app)
    sin_sesion = client.get("/app/version")
    con_sesion = client.get("/app/version", headers={"Authorization": "Bearer cualquiera"})
    assert sin_sesion.status_code == con_sesion.status_code == 200
    assert sin_sesion.json() == con_sesion.json() == {"android": {
        "version_minima": "0.2.0", "enlace": _ENLACE, "obligatoria": False}}


def test_la_pagina_web_compilada_no_tapa_la_ruta(tmp_path, monkeypatch):
    (tmp_path / "index.html").write_text("<!doctype html><title>web</title>", encoding="utf-8")
    monkeypatch.setenv("COPILOTO_WEB_STATIC_DIR", str(tmp_path))
    for nombre in _VARIABLES:
        monkeypatch.delenv(nombre, raising=False)
    app, _ = _build_app(require_tenant=_require_tenant_401())
    client = TestClient(app)
    assert "<title>web</title>" in client.get("/").text  # control: la SPA está montada
    r = client.get("/app/version")
    assert r.headers["content-type"].startswith("application/json")
    assert r.json() == {"android": None}
