"""El programa que prepara la cuenta de facturación de prueba: perfil de ejemplo válido, y no pisa uno cargado."""
import importlib.util
import json
import os
import subprocess
from pathlib import Path

import pytest

from afip_rules import perfil_desde_dict, validar_perfil

RUTA = Path(__file__).resolve().parents[3] / "deploy/copiloto/setup_tenant_pruebas.py"
CUIT = "20111111112"


@pytest.fixture
def programa(monkeypatch):
    # Al importarse hereda el entorno del servicio: acá, el de este mismo proceso.
    monkeypatch.setattr(subprocess, "check_output", lambda *_a, **_k: str(os.getpid()).encode())
    spec = importlib.util.spec_from_file_location("setup_tenant_pruebas", RUTA)
    modulo = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(modulo)
    monkeypatch.setattr(modulo, "_leer_credenciales_afip", lambda: (CUIT, "clave"))
    monkeypatch.setattr(modulo, "_password_estable", lambda: "x")
    monkeypatch.setattr(modulo, "_token", lambda _id: "t")
    monkeypatch.setattr(modulo.GoTrueAdmin, "from_env", classmethod(lambda cls: None))
    monkeypatch.setattr(modulo, "signup_and_provision", lambda **_k: {"cliente_id": "c", "auth_user_id": "u"})
    return modulo


def _correr(programa, monkeypatch, *, con_perfil: bool, codigo_estado: int = 200):
    pedidos = []

    def call(_token, metodo, path, body=None):
        pedidos.append((metodo, path.split("?")[0], body))
        if metodo == "GET":
            return codigo_estado, json.dumps({"perfil_completo": con_perfil, "ambientes_vinculados": ["dev"],
                                              "puede_facturar": True})
        return 200, "{}"

    monkeypatch.setattr(programa, "call", call)
    return programa.main(), [b for m, p, b in pedidos if (m, p) == ("POST", "/afip/perfil")]


def test_el_perfil_de_ejemplo_es_valido(programa):
    assert validar_perfil(perfil_desde_dict({**programa.PERFIL, "cuit": CUIT})) == []


def test_una_cuenta_sin_perfil_recibe_el_de_ejemplo(programa, monkeypatch):
    rc, guardados = _correr(programa, monkeypatch, con_perfil=False)
    assert (rc, guardados) == (0, [{"cuit": CUIT, **programa.PERFIL}])


def test_un_perfil_ya_cargado_no_se_pisa(programa, monkeypatch):
    assert _correr(programa, monkeypatch, con_perfil=True) == (0, [])


def test_si_no_puede_leer_el_estado_corta_sin_guardar(programa, monkeypatch):
    assert _correr(programa, monkeypatch, con_perfil=False, codigo_estado=503) == (1, [])
