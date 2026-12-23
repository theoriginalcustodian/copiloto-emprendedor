"""`aplicar_capacidad` y su cableado en los dos workers. Sin Temporal ni base reales."""
import asyncio
from concurrent.futures import ThreadPoolExecutor

import pytest

from backend.agent import cupo_modelo
from backend.agent.agent_runtime import reset_registry
from clients.agent.providers.crypto import FernetCrypto

import capacidad_worker
import worker_b
import worker_soporte

_NOMBRES = ["COPILOTO_LLM_A_LA_VEZ", "COPILOTO_LLM_POR_CUENTA", "COPILOTO_HILOS_TRABAJO",
            "COPILOTO_ACTIVIDADES_MAX"]


@pytest.fixture(autouse=True)
def _aislado(monkeypatch):
    for nombre in _NOMBRES:
        monkeypatch.delenv(nombre, raising=False)
    reset_registry()
    original = cupo_modelo._cupo
    yield
    cupo_modelo._cupo = original
    reset_registry()


def _espiar(monkeypatch) -> dict:
    visto: dict = {}
    monkeypatch.setattr(capacidad_worker, "configurar_cupo",
                        lambda total, por_cuenta: visto.update(total=total, por_cuenta=por_cuenta))

    class _Hilos(ThreadPoolExecutor):
        def __init__(self, max_workers, **kwargs):
            visto["hilos"] = max_workers
            super().__init__(max_workers=max_workers, **kwargs)

    monkeypatch.setattr(capacidad_worker, "ThreadPoolExecutor", _Hilos)
    return visto


def _aplicar(env: dict) -> dict:
    async def correr():
        return capacidad_worker.aplicar_capacidad(env)

    return asyncio.run(correr())


def test_i_sin_variables_valen_los_cuatro_por_defecto(monkeypatch, capsys):
    visto = _espiar(monkeypatch)
    assert _aplicar({}) == {"max_concurrent_activities": 200}
    assert visto == {"total": 40, "por_cuenta": 3, "hilos": 16}
    linea = capsys.readouterr().out
    assert all(f"{n}={v}" in linea for n, v in zip(_NOMBRES, (40, 3, 16, 200)))


def test_las_variables_mandan_y_los_hilos_comunes_quedan_configurados(monkeypatch):
    visto = _espiar(monkeypatch)

    async def correr():
        capacidad = capacidad_worker.aplicar_capacidad(dict(zip(_NOMBRES, ("5", "2", "7", "11"))))
        import threading
        return capacidad, await asyncio.to_thread(lambda: threading.current_thread().name)

    capacidad, hilo = asyncio.run(correr())
    assert capacidad == {"max_concurrent_activities": 11}
    assert visto == {"total": 5, "por_cuenta": 2, "hilos": 7}
    assert hilo.startswith("trabajo")


@pytest.mark.parametrize("nombre", _NOMBRES)
@pytest.mark.parametrize("valor", ["0", "-1", "abc", ""])
def test_j_un_valor_invalido_es_ValueError_con_el_nombre(monkeypatch, nombre, valor):
    visto = _espiar(monkeypatch)
    with pytest.raises(ValueError, match=nombre):
        _aplicar({nombre: valor})
    assert visto == {}, "no se configura nada a medias"


class _CortarAca(Exception):
    pass


@pytest.mark.parametrize("modulo", [worker_b, worker_soporte], ids=["worker_b", "worker_soporte"])
def test_k_los_dos_main_le_pasan_max_concurrent_activities_al_Worker(monkeypatch, modulo):
    visto: dict = {}

    class _Worker:
        def __init__(self, client, **kwargs):
            visto.update(kwargs)

        async def __aenter__(self):
            raise _CortarAca      # `main` espera para siempre adentro del worker

        async def __aexit__(self, *exc):
            return False

    class _Cliente:
        @staticmethod
        async def connect(*args, **kwargs):
            return object()

    monkeypatch.setenv("DATABASE_URL", "postgresql://falso/falso")
    monkeypatch.setenv("COPILOTO_FERNET_KEY", FernetCrypto.generate_key())
    monkeypatch.setenv("COPILOTO_ACTIVIDADES_MAX", "123")
    monkeypatch.setattr(modulo, "Client", _Cliente)
    monkeypatch.setattr(modulo, "Worker", _Worker)
    monkeypatch.setattr(modulo, "pool_de_conexiones", lambda *a, **k: (lambda: None))
    monkeypatch.setattr(modulo, "build_worker_config",
                        lambda *a, **k: {"workflows": [], "activities": []})

    with pytest.raises(_CortarAca):
        asyncio.run(modulo.main())
    assert visto["max_concurrent_activities"] == 123
