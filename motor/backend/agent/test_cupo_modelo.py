"""El cupo de las llamadas al modelo (`cupo_modelo`): las respuestas lentas no frenan al resto.

(a)-(c) corren el `ConversationWorkflow` y las activities reales contra el Temporal de pruebas, con el modelo
simulado. (d)-(h) prueban el cupo solo, sin Temporal.
"""
from __future__ import annotations

import asyncio
import contextvars
import gc
import logging
import threading
import time

import pytest
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import ActivityInboundInterceptor, Interceptor, Worker

from backend.agent import agent_activities as A
from backend.agent import cupo_modelo
from backend.agent.agent_runtime import register_channel, register_domain, reset_registry
from backend.agent.conversation_workflow import ConversationWorkflow
from backend.agent.cupo_modelo import CupoDelModelo, con_cupo_del_modelo
from backend.agent.types import ToolResult
from capacidad_worker import aplicar_capacidad

PLAZO = 2.0


@pytest.fixture(autouse=True)
def _aislado():
    reset_registry()
    original = cupo_modelo._cupo
    yield
    cupo_modelo._cupo = original
    reset_registry()


async def _hasta(condicion, plazo: float) -> bool:
    fin = time.monotonic() + plazo
    while not condicion():
        if time.monotonic() > fin:
            return False
        await asyncio.sleep(0.02)
    return True


# ── con Temporal de verdad ───────────────────────────────────────────────────────────────────────────


class _Modelo:
    """Proveedor simulado: el mensaje «lento» no contesta hasta `soltar`."""

    def __init__(self) -> None:
        self.soltar = threading.Event()
        self.corriendo = 0
        self.gasto_guardado = threading.Event()
        self._cerrojo = threading.Lock()

    def complete_tools(self, system, messages, tools, *, tool_choice="auto", parallel_tool_calls=False):
        texto = next(m["content"] for m in reversed(messages) if m["role"] == "user")
        if texto == "lento":
            with self._cerrojo:
                self.corriendo += 1
            try:
                self.soltar.wait(60)
            finally:
                with self._cerrojo:
                    self.corriendo -= 1
        if texto == "gasto" and messages[-1]["role"] != "tool":
            return {"tool_calls": [{"id": "g1", "name": "guardar_gasto", "arguments": {"monto": 100}}],
                    "content": None, "finish_reason": "tool_calls", "model": "m", "usage": {}}
        return {"tool_calls": [], "content": f"respuesta a {texto}", "finish_reason": "stop",
                "model": "m", "usage": {}}

    def ejecutar(self, name, arguments, ctx, *, confirmed, idem_key):
        if not confirmed:
            return ToolResult(tool_call_id=idem_key, observation={"preview": "¿Guardo el gasto?"},
                              status="needs_confirmation", is_write=True)
        self.gasto_guardado.set()
        return ToolResult(tool_call_id=idem_key, observation={"ok": True}, is_write=True)


class _Canal:
    name = "web"

    def __init__(self) -> None:
        self.enviados: list[tuple[str, str]] = []

    def send(self, channel_ref, text, choices=None, **kwargs):
        self.enviados.append((channel_ref, text))
        return {"sent": True}


class _Contador(Interceptor):
    """Cuenta las activities del modelo que el worker ya tomó (corriendo o esperando turno)."""

    def __init__(self) -> None:
        self.tomadas = 0

    def intercept_activity(self, next):  # noqa: A002
        contador = self

        class _Entrada(ActivityInboundInterceptor):
            async def execute_activity(self, input):  # noqa: A002
                if input.fn.__name__ == "call_llm_tools":
                    contador.tomadas += 1
                return await self.next.execute_activity(input)

        return _Entrada(next)


class _Banco:
    def __init__(self, env, cola: str) -> None:
        self.env, self.cola = env, cola
        self.handles: list = []

    async def abrir(self, cliente_id: str, ref: str, texto: str):
        h = await self.env.client.start_workflow(
            ConversationWorkflow.run,
            {"domain": "d", "channel": "web", "channel_ref": ref, "cliente_id": cliente_id,
             "engine_mode": "react"},
            id=f"{self.cola}-{ref}", task_queue=self.cola,
            start_signal="receive_message", start_signal_args=[{"text": texto, "kind": "text"}])
        self.handles.append(h)
        return h


async def _con_banco(cola: str, env_vars: dict, prueba) -> None:
    modelo, canal, contador = _Modelo(), _Canal(), _Contador()
    register_domain("d", system_prompt="SYS", llm_provider=modelo, dispatcher=None,
                    tool_schemas=[{"type": "function", "function": {"name": "guardar_gasto"}}],
                    tool_executor=modelo.ejecutar, context_factory=None, engine_mode="react")
    register_channel("web", canal)
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=cola, workflows=[ConversationWorkflow],
                          activities=[A.call_llm_tools, A.execute_tool, A.send_channel_message],
                          interceptors=[contador], **aplicar_capacidad(env_vars)):
            banco = _Banco(env, cola)
            try:
                await prueba(banco, modelo, canal, contador)
            finally:
                modelo.soltar.set()
                for h in banco.handles:
                    await h.signal(ConversationWorkflow.close)
                await asyncio.gather(*(env.client.get_workflow_handle(h.id).result()
                                       for h in banco.handles))


async def _gasto_con_lentas(banco, modelo, canal, contador, lentas: int, en_curso: int) -> None:
    gasto = await banco.abrir("cuenta-gasto", "gasto", "gasto")
    assert await _hasta(lambda: canal.enviados, 30), "no llegó la card de confirmación"
    ya_tomadas = contador.tomadas
    await asyncio.gather(*(banco.abrir(f"cuenta-{i}", f"lenta-{i}", "lento") for i in range(lentas)))
    # Se espera a que el worker tome todas; si no le entran, se sigue igual y lo delata el gasto.
    await _hasta(lambda: contador.tomadas - ya_tomadas >= lentas and modelo.corriendo >= en_curso, 30)
    assert modelo.corriendo == en_curso

    await gasto.signal(ConversationWorkflow.receive_message, {"text": "confirm:1:0", "kind": "callback"})
    assert await _hasta(modelo.gasto_guardado.is_set, PLAZO), "guardar el gasto quedó detrás de las lentas"
    assert modelo.corriendo == en_curso, "las lentas tenían que seguir en curso"


@pytest.mark.asyncio
async def test_a_30_respuestas_lentas_no_frenan_guardar_un_gasto():
    async def prueba(banco, modelo, canal, contador):
        await _gasto_con_lentas(banco, modelo, canal, contador, lentas=30, en_curso=30)

    # Hilos comunes fijos en 8 para que valga igual en cualquier máquina.
    await _con_banco("q-cupo-a", {"COPILOTO_HILOS_TRABAJO": "8"}, prueba)


@pytest.mark.asyncio
async def test_b_150_lentas_corren_40_y_el_gasto_se_guarda_igual():
    async def prueba(banco, modelo, canal, contador):
        await _gasto_con_lentas(banco, modelo, canal, contador, lentas=150, en_curso=40)

    await _con_banco("q-cupo-b", {}, prueba)


@pytest.mark.asyncio
async def test_c_una_cuenta_con_60_lentas_no_le_quita_el_modelo_a_otra():
    async def prueba(banco, modelo, canal, contador):
        await asyncio.gather(*(banco.abrir("acaparadora", f"lenta-{i}", "lento") for i in range(60)))
        await _hasta(lambda: contador.tomadas >= 60 and modelo.corriendo >= 3, 30)
        assert modelo.corriendo == 3

        await banco.abrir("otra", "otra", "hola")
        assert await _hasta(lambda: ("otra", "respuesta a hola") in canal.enviados, PLAZO), \
            "la otra cuenta quedó detrás de la que acapara"
        assert modelo.corriendo == 3

    await _con_banco("q-cupo-c", {}, prueba)


# ── el cupo solo ─────────────────────────────────────────────────────────────────────────────────────

_cuenta_del_contexto: contextvars.ContextVar[str | None] = contextvars.ContextVar("cuenta_de_prueba",
                                                                                  default=None)


@pytest.mark.asyncio
async def test_d_la_funcion_ve_el_contexto_y_dos_cuentas_no_se_cruzan():
    barrera = threading.Barrier(2, timeout=10)

    def leer():
        barrera.wait()      # las dos a la vez
        return _cuenta_del_contexto.get()

    async def como(cuenta):
        _cuenta_del_contexto.set(cuenta)
        return await con_cupo_del_modelo(cuenta, leer)

    assert await asyncio.gather(como("a"), como("b")) == ["a", "b"]


@pytest.mark.asyncio
async def test_e_el_error_del_proveedor_llega_igual_y_el_lugar_se_libera():
    cupo = CupoDelModelo(total=1, por_cuenta=1)
    error = RuntimeError("429 insufficient_quota")

    def falla():
        raise error

    with pytest.raises(RuntimeError) as visto:
        await cupo.correr("a", falla)
    assert visto.value is error
    assert await asyncio.wait_for(cupo.correr("a", lambda: "sigue"), 2) == "sigue"


class _Tapon:
    """Una llamada que ocupa su hilo hasta `soltar`."""

    def __init__(self) -> None:
        self.entro, self.soltar = threading.Event(), threading.Event()

    def __call__(self) -> None:
        self.entro.set()
        self.soltar.wait(30)


async def _cancelar(tarea: asyncio.Task) -> None:
    tarea.cancel()
    with pytest.raises(asyncio.CancelledError):
        await tarea


@pytest.mark.asyncio
async def test_f_cancelar_la_llamada_no_libera_el_lugar_hasta_que_el_hilo_termina():
    cupo = CupoDelModelo(total=2, por_cuenta=1)
    lenta, siguiente = _Tapon(), _Tapon()
    siguiente.soltar.set()
    primera = asyncio.create_task(cupo.correr("a", lenta))
    assert await _hasta(lenta.entro.is_set, 2)
    await _cancelar(primera)

    segunda = asyncio.create_task(cupo.correr("a", siguiente))
    assert not await _hasta(siguiente.entro.is_set, 0.3), "el lugar se liberó con el hilo todavía ocupado"
    lenta.soltar.set()
    await asyncio.wait_for(segunda, 2)


@pytest.mark.asyncio
async def test_cancelar_mientras_espera_el_lugar_de_la_cuenta_no_lo_pierde_ni_corre():
    cupo = CupoDelModelo(total=2, por_cuenta=1)
    lenta, esperando, despues = _Tapon(), _Tapon(), _Tapon()
    despues.soltar.set()
    primera = asyncio.create_task(cupo.correr("a", lenta))
    assert await _hasta(lenta.entro.is_set, 2)
    segunda = asyncio.create_task(cupo.correr("a", esperando))
    await asyncio.sleep(0.05)
    await _cancelar(segunda)

    lenta.soltar.set()
    await primera
    await asyncio.wait_for(cupo.correr("a", despues), 2)
    assert not esperando.entro.is_set()


@pytest.mark.asyncio
async def test_cancelar_mientras_espera_hilo_no_corre_y_libera_el_lugar_de_la_cuenta():
    cupo = CupoDelModelo(total=1, por_cuenta=1)
    lenta, encolada, despues = _Tapon(), _Tapon(), _Tapon()
    despues.soltar.set()
    primera = asyncio.create_task(cupo.correr("a", lenta))
    assert await _hasta(lenta.entro.is_set, 2)
    segunda = asyncio.create_task(cupo.correr("b", encolada))
    await asyncio.sleep(0.05)
    await _cancelar(segunda)

    lenta.soltar.set()
    await primera
    await asyncio.wait_for(cupo.correr("b", despues), 2)
    assert not encolada.entro.is_set()


def test_cierre_del_worker_con_una_llamada_en_curso_no_deja_errores(caplog):
    cupo = CupoDelModelo(total=1, por_cuenta=1)
    lenta = _Tapon()

    async def abandonar():
        tarea = asyncio.create_task(cupo.correr("a", lenta))
        assert await _hasta(lenta.entro.is_set, 2)
        await _cancelar(tarea)

    asyncio.run(abandonar())            # el loop se cierra con el hilo ocupado
    with caplog.at_level(logging.ERROR):
        lenta.soltar.set()
        cupo._hilos.shutdown(wait=True)
    assert caplog.records == []


@pytest.mark.asyncio
async def test_dos_llamadas_de_la_misma_cuenta_respetan_el_tope_y_terminan_las_dos():
    cupo = CupoDelModelo(total=4, por_cuenta=1)
    lenta, otra = _Tapon(), _Tapon()
    otra.soltar.set()
    primera = asyncio.create_task(cupo.correr("a", lenta))
    segunda = asyncio.create_task(cupo.correr("a", otra))
    assert await _hasta(lenta.entro.is_set, 2)
    assert not await _hasta(otra.entro.is_set, 0.2)
    lenta.soltar.set()
    await asyncio.wait_for(asyncio.gather(primera, segunda), 2)


@pytest.mark.asyncio
@pytest.mark.parametrize("cuenta", [None, ""])
async def test_g_sin_cuenta_solo_vale_el_tope_total(cuenta):
    cupo = CupoDelModelo(total=2, por_cuenta=1)
    tapones = [_Tapon(), _Tapon(), _Tapon()]
    tareas = [asyncio.create_task(cupo.correr(cuenta, t)) for t in tapones]
    assert await _hasta(lambda: tapones[0].entro.is_set() and tapones[1].entro.is_set(), 2)
    assert not await _hasta(tapones[2].entro.is_set, 0.2)
    for t in tapones:
        t.soltar.set()
    await asyncio.wait_for(asyncio.gather(*tareas), 2)


@pytest.mark.asyncio
async def test_h_terminadas_las_llamadas_de_1000_cuentas_no_queda_ninguna_guardada():
    cupo = CupoDelModelo(total=8, por_cuenta=3)
    await asyncio.gather(*(cupo.correr(f"cuenta-{i}", lambda: None) for i in range(1000)))
    assert await _hasta(lambda: gc.collect() >= 0 and len(cupo._lugares) == 0, 5), len(cupo._lugares)


@pytest.mark.parametrize("total, por_cuenta", [(0, 1), (1, 0), (-1, 3)])
def test_un_cupo_menor_que_1_es_ValueError(total, por_cuenta):
    with pytest.raises(ValueError):
        CupoDelModelo(total, por_cuenta)
    with pytest.raises(ValueError):
        cupo_modelo.configurar_cupo(total, por_cuenta)


@pytest.mark.asyncio
async def test_h_call_llm_corre_en_los_hilos_del_modelo_y_respeta_el_tope_de_la_cuenta():
    cerrojo, hilos, maximo, corriendo = threading.Lock(), [], [0], [0]

    class _ModeloTexto:
        def complete(self, system, user, history=None):
            with cerrojo:
                corriendo[0] += 1
                maximo[0] = max(maximo[0], corriendo[0])
                hilos.append(threading.current_thread().name)
            time.sleep(0.05)
            with cerrojo:
                corriendo[0] -= 1
            return {"raw": f"respuesta a {user}"}

    register_domain("d", system_prompt="SYS", llm_provider=_ModeloTexto(), dispatcher=None)
    cupo_modelo.configurar_cupo(10, 3)
    respuestas = await asyncio.wait_for(asyncio.gather(*(
        A.call_llm({"domain": "d", "user": f"m{i}", "cliente_id": "cuenta"}) for i in range(8))), 20)

    assert [r["raw"] for r in respuestas] == [f"respuesta a m{i}" for i in range(8)]
    assert len(hilos) == 8 and all(n.startswith("modelo") for n in hilos), hilos
    assert maximo[0] <= 3, maximo[0]
