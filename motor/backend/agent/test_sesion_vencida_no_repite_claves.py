"""Una sesión que venció por inactividad y se retoma arranca de cero con el MISMO workflow_id. La clave
de idempotencia no puede repetirse: con la clave repetida, un cobro nuevo recibía el enlace del viejo."""
from __future__ import annotations

import asyncio

import pytest
from temporalio import activity
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

from backend.agent.conversation_workflow import ConversationWorkflow
from backend.agent.types import ToolResult

CFG = {"domain": "d", "channel": "web", "channel_ref": "s1", "cliente_id": "c1", "engine_mode": "react",
       "idle_timeout_seconds": 7 * 24 * 3600}


@pytest.mark.asyncio
async def test_retomar_despues_de_vencer_no_repite_la_clave():
    tokens: list[str] = []
    ejecutadas: list[tuple[str, str]] = []

    @activity.defn(name="call_llm_tools")
    async def llm(p):
        ultimo = p["messages"][-1]
        if ultimo["role"] == "user":
            return {"tool_calls": [{"id": "a", "name": "cobrar", "arguments": {"monto": ultimo["content"]}}], "content": ""}
        return {"tool_calls": [], "content": "listo"}

    @activity.defn(name="execute_tool")
    async def tool(p):
        if not p["confirmed"]:
            return ToolResult(tool_call_id="a", is_write=True, status="needs_confirmation",
                              observation={"preview": "¿Cobrar?"}).to_dict()
        ejecutadas.append((p["arguments"]["monto"], p["idem_key"]))
        return ToolResult(tool_call_id="a", is_write=True, status="ok", observation={"result": "ok"}).to_dict()

    @activity.defn(name="send_channel_message")
    async def enviar(p):
        if p.get("choices"):
            tokens.append(p["choices"][0]["value"])
        return {"sent": True}

    async def hasta(cantidad):
        while len(tokens) < cantidad:
            await asyncio.sleep(0.01)

    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue="q", workflows=[ConversationWorkflow], activities=[llm, tool, enviar]):
            async def abrir(monto):
                return await env.client.start_workflow(
                    ConversationWorkflow.run, CFG, id="conv-web-c1-s1", task_queue="q",
                    start_signal="receive_message", start_signal_args=[{"text": monto, "kind": "text"}])

            h = await abrir("5000")
            await hasta(1)
            await h.signal(ConversationWorkflow.receive_message, {"text": tokens[0], "kind": "callback"})
            await h.result()                      # vence por inactividad
            h = await abrir("80000")
            await hasta(2)
            await h.signal(ConversationWorkflow.receive_message, {"text": tokens[1], "kind": "callback"})
            await h.result()

    assert [monto for monto, _ in ejecutadas] == ["5000", "80000"]
    assert ejecutadas[0][1] != ejecutadas[1][1]
