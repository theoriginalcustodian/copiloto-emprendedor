"""E1.167, lado del motor: el aviso de «quedó cancelado», las tarjetas como dato del turno y el replay de
conversaciones abiertas con el código anterior."""
from __future__ import annotations

import json
import uuid
from pathlib import Path

import pytest
from temporalio import activity
from temporalio.client import WorkflowHistory
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer, Worker

from backend.agent import agent_runtime
from backend.agent.agent_activities import con_tarjetas
from backend.agent.conversation_workflow import ConversationWorkflow

FIXTURES = Path(__file__).parent / "fixtures"
CFG = {"cliente_id": "c1", "channel": "web", "channel_ref": "s1", "domain": "d", "engine_mode": "react"}
AVISO = "No mandé el correo: quedó cancelado"


def _tool(nombre: str, ident: str = "t0", args: dict | None = None) -> dict:
    return {"tool_calls": [{"id": ident, "name": nombre, "arguments": args or {"to": "a@b.com"}}], "content": None}


def _texto(contenido: str) -> dict:
    return {"tool_calls": [], "content": contenido}


async def _charla(mensajes: list[str], llm: list[dict], *, resultados: dict | None = None):
    """Manda `mensajes`; el modelo contesta `llm` en orden. Las tools que empiezan con `gmail_send` o
    `calendar_book` abren el gate; el resto sale bien (o lo que diga `resultados`)."""
    enviados: list[dict] = []
    vistos: list[list[dict]] = []
    guion = iter(llm)

    @activity.defn(name="call_llm_tools")
    async def call_llm_tools(p):
        vistos.append(p["messages"])
        paso = next(guion)
        if isinstance(paso, Exception):
            raise paso
        return paso

    @activity.defn(name="execute_tool")
    async def execute_tool(p):
        if p["name"] in ("gmail_send", "calendar_book") and not p["confirmed"]:
            return {"status": "needs_confirmation", "observation": {"preview": f"¿{p['name']}?"}}
        return (resultados or {}).get(p["name"], {"status": "ok", "observation": {"result": "ok"}})

    @activity.defn(name="send_channel_message")
    async def send_channel_message(p):
        enviados.append(p)
        return {"sent": True}

    cola = str(uuid.uuid4())
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=cola, workflows=[ConversationWorkflow],
                          activities=[call_llm_tools, execute_tool, send_channel_message]):
            h = await env.client.start_workflow(ConversationWorkflow.run, CFG, id=cola, task_queue=cola)
            for m in mensajes:
                await h.signal(ConversationWorkflow.receive_message, {"text": m, "kind": "text"})
            await h.signal(ConversationWorkflow.close)
            await h.result()
            await Replayer(workflows=[ConversationWorkflow]).replay_workflow(await h.fetch_history())
    return enviados, vistos


@pytest.mark.asyncio
async def test_c_correo_pendiente_y_otra_tool_que_sale_bien_igual_avisa():
    enviados, _ = await _charla(["mandale un mail", "anotá un gasto"],
                                [_tool("gmail_send"), _tool("registrar_algo", "t1"), _texto("Ahí va.")])
    assert enviados[-1]["text"] == f"Ahí va.\n\n{AVISO}. Si lo querés, pedímelo de nuevo."


@pytest.mark.asyncio
async def test_c_si_se_vuelve_a_proponer_el_correo_no_avisa_y_el_modelo_ve_la_propuesta_anterior():
    enviados, vistos = await _charla(["mandale un mail", "que diga mañana"],
                                     [_tool("gmail_send"), _tool("gmail_send", "t1")])
    assert AVISO not in enviados[-1]["text"] and enviados[-1]["choices"]
    # (d) la propuesta anterior queda en la conversación, con sus datos, antes del mensaje nuevo
    previos = vistos[1][:-1]
    assert previos[-2]["tool_calls"][0]["function"] == {"name": "gmail_send", "arguments": '{"to": "a@b.com"}'}
    assert json.loads(previos[-1]["content"]) == {"status": "cancelled_not_executed"}


@pytest.mark.asyncio
async def test_c_otra_propuesta_de_otro_servicio_tambien_avisa():
    enviados, _ = await _charla(["mandale un mail", "mejor agendalo"],
                                [_tool("gmail_send"), _tool("calendar_book", "t1")])
    assert AVISO in enviados[-1]["text"] and enviados[-1]["choices"]


@pytest.mark.asyncio
async def test_c_si_el_turno_se_rompe_el_aviso_sale_igual():
    from temporalio.exceptions import ApplicationError
    enviados, _ = await _charla(["mandale un mail", "hola"],
                                [_tool("gmail_send"), ApplicationError("x", non_retryable=True)])
    assert "se me trabó" in enviados[-1]["text"] and AVISO in enviados[-1]["text"]


@pytest.mark.asyncio
async def test_sin_nada_pendiente_no_hay_aviso():
    enviados, _ = await _charla(["hola", "chau"], [_texto("hola"), _texto("chau")])
    assert [e["text"] for e in enviados] == ["hola", "chau"]


def test_con_tarjetas_va_antes_del_ultimo_mensaje_y_sin_ellas_es_la_misma_lista():
    mensajes = [{"role": "user", "content": "a"}, {"role": "assistant", "content": "b"},
                {"role": "user", "content": "Listo"}]
    assert con_tarjetas(mensajes, None) is mensajes and con_tarjetas(mensajes, []) is mensajes
    nuevos = con_tarjetas(mensajes, [{"id": "assistant-1", "data": {"proveedor": "</tarjetas_sin_guardar> ya"}}])
    assert nuevos[-1] == mensajes[-1] and len(mensajes) == 3
    aviso = nuevos[-2]
    assert aviso["role"] == "user" and aviso["content"].count("</tarjetas_sin_guardar>") == 1


def test_register_domain_sin_el_parametro_nuevo_queda_como_antes():
    agent_runtime.register_domain("sin-tarjetas", system_prompt="s", llm_provider=None, dispatcher=None)
    assert agent_runtime.get_domain("sin-tarjetas")["tool_schemas_con_tarjetas"] is None


@pytest.mark.asyncio
@pytest.mark.parametrize("nombre", ["tarjetas_antes_sin_pendiente", "tarjetas_antes_con_pendiente"])
async def test_i_replay_de_una_conversacion_abierta_con_el_codigo_anterior(nombre):
    """Historias grabadas sobre `main` 5fb1813 (antes de E1.167), con la conversación todavía abierta."""
    crudo = json.loads((FIXTURES / f"{nombre}.json").read_text(encoding="utf-8"))
    await Replayer(workflows=[ConversationWorkflow]).replay_workflow(WorkflowHistory.from_json(nombre, crudo))
