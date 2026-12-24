"""E1.23: el freno de la prueba de carga y sus cuentas. No levanta nada."""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

from carga.carga_conversaciones import aguanta, p95, que_cede
from carga.solo_local import NoEsLocal, entorno_minimo, exigir_base_local, exigir_local

_BASE = "postgresql://u:c@localhost:5432/copiloto_test"
_CLAVES = {
    "PATH", "HOME", "PYTHONPATH", "DATABASE_URL", "TEMPORAL_TARGET", "COPILOTO_WEB_PORT", "COPILOTO_ENGINE_MODE",
    "COPILOTO_RATE_LIMIT_MAX_REQUESTS", "COPILOTO_FERNET_KEY", "SUPABASE_JWT_SECRET", "SUPABASE_URL",
    "SERVICE_ROLE_KEY", "MP_CLIENT_ID", "MP_CLIENT_SECRET", "MP_WEBHOOK_SECRET", "MP_REDIRECT_URI",
    "COMPOSIO_API_KEY", "OPENAI_API_KEY", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"}


@pytest.mark.parametrize("url", [_BASE, _BASE.replace("localhost", "127.0.0.1")])
def test_a_la_base_de_prueba_local_pasa(url):
    assert exigir_base_local(url) == url


@pytest.mark.parametrize("url", [
    None,
    "",
    "postgresql://u:clave@db.ejemplo.invalid:5432/copiloto_test",
    "postgresql://u:clave@localhost:5432/copiloto_test?host=db.ejemplo.invalid",
    "postgresql://u:clave@localhost:5432,db.ejemplo.invalid:5432/copiloto_test",
    "postgresql://u:clave@localhost:5432/produccion",
])
def test_b_cualquier_otra_base_se_rechaza_sin_mostrar_su_valor(url):
    with pytest.raises(NoEsLocal) as error:
        exigir_base_local(url)
    assert "DATABASE_URL" in str(error.value)
    assert "clave" not in str(error.value) and "ejemplo.invalid" not in str(error.value)


@pytest.mark.parametrize("direccion", [
    "temporal.ejemplo.invalid:7233", "10.0.0.5:7233", "0.0.0.0:7233", "localhost.ejemplo.invalid:7233"])
def test_c_solo_localhost(direccion):
    with pytest.raises(NoEsLocal):
        exigir_local("TEMPORAL_TARGET", direccion)
    assert exigir_local("TEMPORAL_TARGET", "127.0.0.1:7233") == "127.0.0.1:7233"
    assert exigir_local("TEMPORAL_TARGET", "localhost") == "localhost"


def test_d_el_entorno_no_hereda_ninguna_clave(monkeypatch):
    for nombre in ("OPENAI_API_KEY", "COMPOSIO_API_KEY", "TEMPORAL_TARGET", "GROQ_API_KEY"):
        monkeypatch.setenv(nombre, "de-verdad.ejemplo.invalid")
    entorno = entorno_minimo(base=_BASE, temporal="127.0.0.1:1234", puerto_web=8000, ajustes={})
    assert set(entorno) == _CLAVES
    assert entorno["OPENAI_API_KEY"] == entorno["COMPOSIO_API_KEY"] == "x"
    assert entorno["TEMPORAL_TARGET"] == "127.0.0.1:1234"
    assert "de-verdad.ejemplo.invalid" not in entorno.values()


def test_d_los_ajustes_no_pisan_lo_fijo():
    with pytest.raises(NoEsLocal):
        entorno_minimo(base=_BASE, temporal="localhost:1", puerto_web=1,
                       ajustes={"DATABASE_URL": "postgresql://u:c@db.ejemplo.invalid/copiloto_test"})


def _escalones(*pares):
    return [{"conversaciones": n, "p95": p, "perdidas": perdidas} for n, p, perdidas in pares]


@pytest.mark.parametrize("escalones, esperado", [
    (_escalones((20, 3, 0), (40, 4, 0), (60, 6, 0)), 40),
    (_escalones((20, 6, 0)), 0),
    (_escalones((20, 3, 0), (40, 3, 1)), 20),
    (_escalones((20, 3, 0), (40, 6, 0), (60, 4, 0)), 20),
])
def test_e_aguanta_hasta_el_primero_que_se_pasa(escalones, esperado):
    assert aguanta(escalones) == esperado


def test_f_cede_el_tramo_que_mas_crecio_en_segundos():
    assert que_cede({"cola": 0.01, "modelo": 1.5}, {"cola": 0.1, "modelo": 4.0}) == "modelo"


def test_p95():
    assert p95([float(i) for i in range(1, 101)]) == 95.0
    assert p95([2.0]) == 2.0 and p95([]) == 0.0


def test_g_la_suite_comun_no_junta_la_prueba_de_carga():
    carpeta = Path(__file__).resolve().parent / "carga"
    juntados = subprocess.run([sys.executable, "-m", "pytest", "--co", "-q", str(carpeta)],
                              cwd=carpeta.parents[1], capture_output=True, text=True, timeout=60)
    assert juntados.returncode == 5, juntados.stdout + juntados.stderr
