"""ConversationWorkflow — motor conversacional DURABLE y AGNOSTICO (capa PLANTILLA, cosechable).

Una instancia por (cliente_id x canal x interlocutor). Sobrevive cortes (Temporal): el hilo de conversacion
es durable. El motor NO sabe NADA del dominio ni del canal: orquesta un loop
    recibir mensaje (signal) -> call_llm (intent) -> dispatch_intent (dominio) -> responder / escalar (HITL)
invocando activities POR NOMBRE. El dominio (system prompt + dispatcher + tools) y el canal (adapter) los
provee el worker via un registry (backend.agent.agent_runtime). Clonar a otro dominio = registrar otro
dominio; este workflow se reusa TAL CUAL.

Determinismo (regla 3): cero I/O / random / time nativo aca. Todo I/O (LLM, DB, envio, notificacion) va en
activities. La espera es workflow.wait_condition con timeout DURABLE (timer Temporal), nunca asyncio.sleep.

SESION PERMANENTE via CONTINUE-AS-NEW (2026-07-04): la conversacion NO se cierra por history — cuando el
history de Temporal crece (`is_continue_as_new_suggested()`, o el backstop `MAX_TURNS_PER_RUN`), el workflow
se RENUEVA a si mismo arrastrando el contexto reciente (`CARRY_TAIL` mensajes) + el estado + los mensajes en
vuelo. Es transparente para el interlocutor: NO resetea el buffer (a diferencia de cerrar+reabrir), y elude
el `HistorySizeLimitExceeded`. Antes de renovar, flushea lo no-persistido a la memoria larga (no se pierde
nada). El unico cierre es: signal `close`, `done` del dominio, o `idle_timeout` (REAP de sesiones ABANDONADAS
— largo por defecto en apps tipo copiloto; invisible al uso activo). El idle-timeout es CONFIGURABLE por app
(`config['idle_timeout_seconds']`) → un bot de turnos usa corto, un copiloto usa dias.

Nota de replay (skill temporal-developer, doc oficial de versioning): agregar una key a un dict de payload de
un activity call YA EXISTENTE NO altera el Command sequence -> replay-safe. El cambio a continue-as-new se
diseño replay-safe para sesiones EN VUELO: el default de `idle_timeout_seconds` reproduce el timer viejo
(30 min), el chequeo de continue-as-new NO emite command hasta que dispara (history chico -> no dispara), y
el warm sigue gateado igual. Lo que SÍ requeriria Patching: cambiar el NOMBRE/ORDEN/NUMERO de activities del
camino normal (no se toca).
"""
from __future__ import annotations

import asyncio
import json
import re
from datetime import timedelta

from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError

with workflow.unsafe.imports_passed_through():
    from backend.agent.types import DispatchResult

# Reap de sesiones ABANDONADAS: default 30 min (retro-compatible con clínica/bots de turnos). Un copiloto
# pasa `idle_timeout_seconds` largo (p.ej. 7 días) → la sesión es efectivamente permanente para el uso
# activo y solo se cierra si nadie la toca por mucho tiempo. NO es "cerrar la charla cada rato": el history
# lo acota continue-as-new, no el idle-timeout.
IDLE_TIMEOUT_DEFAULT_S = 30 * 60
CARRY_TAIL = 107                            # mensajes recientes que arrastra el continue-as-new (contexto del LLM)
HISTORY_TAIL = 54                           # mensajes del buffer de corto plazo que el turno react inyecta al prompt (<= CARRY_TAIL)
# `self._react_transcript` (fix narra-sin-hacer v2, Parte 2 -- [[copiloto-narra-la-accion-sin-ejecutarla]]):
# durable, paralelo a self._history pero con el shape NATIVO de OpenAI (assistant tool_calls / role='tool'),
# no texto plano. self._history sigue siendo SOLO texto (alimenta memoria/Graphity, que filtra por content
# str -- ver memory_provider.remember); react_transcript alimenta el SEED de `messages` de cada turno react,
# para que el LLM vea la EVIDENCIA estructural de sus propias tool_calls pasadas, no solo su relato en texto.
REACT_TAIL = 80                             # entradas del transcript estructural que siembran un turno react
REACT_CARRY_TAIL = 160                      # entradas que arrastra el continue-as-new (>= REACT_TAIL, mismo ratio 2x que CARRY_TAIL/HISTORY_TAIL)
MAX_TURNS_PER_RUN = 200                     # backstop de continue-as-new si is_continue_as_new_suggested no dispara
STAFF_TIMEOUT = timedelta(hours=4)          # espera de decision humana (HITL) antes de seguir
ACTIVITY_TIMEOUT = timedelta(seconds=120)   # LLM puede tardar (reasoning) -> margen amplio
# Activities del loop (STT/LLM/dispatch/envío/HITL): retry ACOTADO. Sin retry_policy usan el DEFAULT de
# Temporal = reintentos ILIMITADOS → un fallo PERMANENTE (ej. una tool de Composio que se propaga como
# excepción) reintenta ∞ y cuelga el turno ('Pensando…' eterno, bug 2026-07-04). 5 intentos absorben blips
# transitorios reales; un error permanente falla en tiempo ACOTADO en vez de colgar. Es la red de seguridad:
# la raíz del caso Composio ya se ataja en el dispatcher (no propaga ConnectionRequired). Best-effort de
# memoria usa su propio _MEMORY_RETRY (max=1), NO este.
# `non_retryable_error_types` (FIX HIGH, review final): un 401/insufficient_quota de la API LLM
# (`clients.agent.providers.llm.NonRetryableError`) NO se arregla reintentando (credencial/cupo inválidos) →
# Temporal matchea por el NOMBRE de la clase de la excepción (str), no por el objeto — sin esto la activity
# quemaba los 5 intentos completos contra una API rota antes de fallar igual (mismo resultado final, tiempo
# desperdiciado + 5x requests ruidosos a una cuenta ya sabida rota).
LOOP_RETRY = RetryPolicy(maximum_attempts=5, non_retryable_error_types=["NonRetryableError"])


class TurnoSinContenido(Exception):
    """El LLM cerró el turno sin texto ni tool_calls. Sube al `except` de `run()`, no mata la sesión."""
# Memoria best-effort: cubre el worst-case de UN intento del cliente Graphity (max_attempts=1: warm ~15s,
# remember ensure_user+ensure_thread+add_messages ~55s). retry SIEMPRE max=1 → un timeout NO dispara los
# reintentos ILIMITADOS del default de Temporal (footgun que colgaría run()/el loop bajo Graphity LENTO).
MEMORY_TIMEOUT = timedelta(seconds=75)
_MEMORY_RETRY = RetryPolicy(maximum_attempts=1)   # sin reintentos: memoria best-effort, jamás debe colgar el turno


@workflow.defn
class ConversationWorkflow:
    """Config de arranque: {cliente_id, channel, channel_ref, domain}. El `domain` selecciona el toolset
    + system prompt + dispatcher registrados en el worker. Los mensajes entran por signal `receive_message`.
    Opcionales: `memory` (bool, memoria de largo plazo), `idle_timeout_seconds` (int, reap de sesión
    abandonada), `carryover` (dict, lo inyecta el continue-as-new — NO lo pasa la app)."""

    def __init__(self) -> None:
        self._inbox: list[dict] = []          # mensajes recibidos (NormalizedMessage dict)
        self._cursor: int = 0                 # cuantos se procesaron EN ESTA corrida (se resetea en cada continue-as-new)
        self._history: list[dict] = []        # [{role:'user'|'assistant', content}] para el LLM (da contexto)
        self._react_transcript: list[dict] = []   # scratchpad react DURABLE, shape nativo (tool_calls/role='tool') -- fix narra-sin-hacer v2
        self._state: dict = {}                # estado de conversacion (ej. pending_slot) — lo patchea el dispatcher
        self._staff_decision: dict | None = None
        self._closed: bool = False
        self._awaiting_staff: bool = False
        self._sin_efecto: str = ""            # acción que esperaba Confirmar y este turno dejó sin efecto
        self._remembered_upto: int = 0        # cursor de memoria: hasta dónde se persistió self._history en Graphity
        self._turns_before: int = 0           # turnos acumulados en corridas anteriores (continue-as-new) — para la query

    # ── signals / query ───────────────────────────────────────────────────────────────────────────
    @workflow.signal
    def receive_message(self, payload: dict) -> None:
        """El router inbound llama esto con un NormalizedMessage dict ({channel, channel_ref, text, kind})."""
        self._inbox.append(payload)

    @workflow.signal
    def staff_decision(self, payload: dict) -> None:
        """Staff resuelve una escalacion HITL: {reply: '<texto a enviar>', ...}."""
        self._staff_decision = payload

    @workflow.signal
    def close(self) -> None:
        self._closed = True

    @workflow.query
    def state(self) -> dict:
        return {"closed": self._closed, "awaiting_staff": self._awaiting_staff,
                "turns": self._turns_before + self._cursor, "conversation_state": self._state,
                "history_len": len(self._history)}

    def _pending(self) -> bool:
        return len(self._inbox) > self._cursor

    # ── memoria de largo plazo: flush del remanente no-persistido (best-effort) ─────────────────────
    async def _flush_memory(self, config: dict, domain: str, cliente_id: str, channel_ref: str) -> None:
        """Persiste en Graphity el remanente de history aún no persistido. Best-effort: NUNCA propaga (una
        caída/lentitud de la memoria no debe colgar ni tumbar el workflow). El cursor avanza SOLO si persistió
        → si falla, el remanente se reintenta en el próximo flush (no se pierde salvo en el flush final/pre-CAN
        que sí lo puede perder, aceptable — mismo invariante best-effort de siempre)."""
        if not (config.get("memory") and self._remembered_upto < len(self._history)):
            return
        try:
            await workflow.execute_activity(
                "remember_memory",
                {"domain": domain, "cliente_id": cliente_id, "thread_ref": channel_ref,
                 "messages": self._history[self._remembered_upto:]},
                start_to_close_timeout=MEMORY_TIMEOUT, retry_policy=_MEMORY_RETRY)
            self._remembered_upto = len(self._history)
        except ActivityError:
            pass

    # ── el loop durable ───────────────────────────────────────────────────────────────────────────
    @workflow.run
    async def run(self, config: dict) -> dict:
        domain = config["domain"]
        channel = config["channel"]
        channel_ref = config["channel_ref"]
        cliente_id = config["cliente_id"]
        idle_timeout = timedelta(seconds=int(config.get("idle_timeout_seconds") or IDLE_TIMEOUT_DEFAULT_S))
        max_turns_per_run = int(config.get("max_turns_per_run") or MAX_TURNS_PER_RUN)   # backstop de CAN (tuneable/testeable)

        # Continuación de una corrida anterior (continue-as-new): sembrar el estado ANTES de cualquier await
        # (corre entero antes de que el event loop entregue un signal handler → no pisa mensajes que lleguen).
        # El tail arrastrado YA está en Graphity (se flusheó antes del continue-as-new) → remembered_upto viene
        # calculado relativo al tail. Los `pending` son mensajes recibidos y aún sin procesar de la corrida previa.
        carry = config.get("carryover") or {}
        if carry:
            self._history = list(carry.get("history") or [])
            self._react_transcript = list(carry.get("react_transcript") or [])
            self._state = dict(carry.get("state") or {})
            self._inbox = list(carry.get("pending") or [])
            self._remembered_upto = int(carry.get("remembered_upto") or 0)
            self._turns_before = int(carry.get("turns_before") or 0)

        # Memoria de largo plazo (opt-in por app vía config['memory']): precalentar el grafo del interlocutor
        # al ABRIR la sesión REAL (1ra corrida — `not carry`; un continue-as-new NO re-warmea, el grafo ya está
        # caliente por la actividad reciente). Best-effort (la activity nunca propaga). Gate config['memory'].
        if config.get("memory") and not carry:
            try:
                await workflow.execute_activity(
                    "warm_memory", {"domain": domain, "cliente_id": cliente_id},
                    start_to_close_timeout=MEMORY_TIMEOUT, retry_policy=_MEMORY_RETRY)
            except ActivityError:
                pass   # best-effort: un warm lento/caído (timeout, sin reintentos) NO deja mudo al agente

        while True:
            try:
                await workflow.wait_condition(lambda: self._pending() or self._closed, timeout=idle_timeout)
            except asyncio.TimeoutError:
                break                                   # sesión ABANDONADA (idle_timeout) -> reap (flush + close)
            if self._closed and not self._pending():
                break                                   # cerrada y sin pendientes -> salir (drena pendientes antes)

            # Sesión PERMANENTE sin reventar el history de Temporal. El chequeo va al TOPE del loop A PROPÓSITO:
            # así lo alcanza TODO camino del turno — ningún `continue` río abajo (p.ej. el de STT vacío) puede
            # saltearlo y dejar el history creciendo sin cota (regresión que el review adversarial cazó cuando el
            # chequeo vivía al final). Cuando el history crece (is_continue_as_new_suggested) o como backstop
            # (cursor>=max_turns_per_run), el workflow se RENUEVA con continue-as-new arrastrando el contexto
            # reciente + el estado + los mensajes en vuelo (incluye el de este turno, aún sin procesar) → NO
            # cierra la sesión, NO resetea el buffer. Antes de renovar, flushea lo no-persistido a la memoria larga.
            if not self._closed and (
                    self._cursor >= max_turns_per_run or workflow.info().is_continue_as_new_suggested()):
                await self._flush_memory(config, domain, cliente_id, channel_ref)
                tail = self._history[-CARRY_TAIL:]
                tail_start = len(self._history) - len(tail)
                carryover = {
                    "history": tail,
                    "react_transcript": self._react_transcript[-REACT_CARRY_TAIL:],
                    "state": self._state,
                    "pending": self._inbox[self._cursor:],          # mensajes recibidos aún sin procesar (incl. este turno)
                    "remembered_upto": max(0, self._remembered_upto - tail_start),  # cuántos del tail ya están en Graphity
                    "turns_before": self._turns_before + self._cursor,
                }
                await workflow.wait_condition(workflow.all_handlers_finished)   # no perder signals en vuelo
                workflow.continue_as_new({**config, "carryover": carryover})    # raises: sale de run()

            msg = self._inbox[self._cursor]
            self._cursor += 1
            # Un turno que revienta NO puede matar la sesión. Esta es una sesión PERMANENTE: si la
            # excepción sale de `run()`, el workflow queda `Failed` y el emprendedor se queda con un
            # chat que acepta lo que escribe y nunca contesta — sin error, sin card, sin nada que
            # mirar. Ya pasó, y el síntoma fue exactamente ése: un `429 insufficient_quota` del LLM
            # tumbó la conversación y sólo se vio mirando el journal del worker
            # (`agente-no-responde-revisar-cuota-llm`). Un fallo de UN turno es un fallo de ese turno.
            #
            # Versionado porque el `except` agenda una activity que no está en el history de las
            # ejecuciones que ya venían corriendo (78 medidas contra el Temporal del VPS): en un
            # replay, `patched` devuelve False y toman el camino de siempre. OJO (ADR-003, enmienda
            # 2026-09-22, H-A3-3): `patched()` se memoiza POR RUN — ese `False` se pega para TODOS
            # los turnos siguientes del mismo run, incluidos los nuevos, no sólo para el turno
            # reproducido. El fix recién cubre a una sesión vieja desde su PRÓXIMO CONTINUE-AS-NEW,
            # no desde su próximo turno. Ver `memoria/patched-se-memoiza-por-run-un-fix-con-patch-no-llega-a-sesiones-vivas.md`.
            if workflow.patched("un-turno-roto-no-mata-la-sesion"):
                try:
                    done = await self._despachar_turno(config, msg, domain, channel, channel_ref,
                                                       cliente_id)
                except Exception as exc:  # noqa: BLE001 — el turno, no la sesión
                    # `Exception` y no `BaseException`: `CancelledError` y el `ContinueAsNewError`
                    # tienen que seguir subiendo, son control de flujo de Temporal, no fallas.
                    workflow.logger.error("turno fallido, la sesión sigue viva: %s", exc)
                    # Los fallos que nacen ACÁ (tool_call malformado, LLM vacío) no pasan por el
                    # interceptor de activities: sin esto la DLQ recibe cero y la autosanación no los ve.
                    if workflow.patched("trauma-de-turno-a-la-dlq"):
                        await self._registrar_trauma_de_turno(config, exc, cliente_id)
                    await self._avisar_turno_fallido(channel, channel_ref, cliente_id)
                    done = False
            else:
                done = await self._despachar_turno(config, msg, domain, channel, channel_ref,
                                                   cliente_id)

            # Memoria de largo plazo: persistir en BATCH (~20 msgs ≈ 10 turnos) para no saturar la extracción
            # LLM server-side de Graphity (cada add_messages dispara una extracción). Gate config['memory'].
            # Común a AMBOS modos (dispatch/react): ambos apendean a self._history dentro de su _run_*_turn.
            if config.get("memory") and len(self._history) - self._remembered_upto >= 20:
                try:
                    await workflow.execute_activity(
                        "remember_memory",
                        {"domain": domain, "cliente_id": cliente_id, "thread_ref": channel_ref,
                         "messages": self._history[self._remembered_upto:]},
                        start_to_close_timeout=MEMORY_TIMEOUT, retry_policy=_MEMORY_RETRY)
                    self._remembered_upto = len(self._history)   # cursor avanza SOLO si persistió
                except ActivityError:
                    pass   # best-effort: remember lento/caído NO cuelga el loop; el cursor NO avanza →
                           # el remanente se reintenta en el próximo batch/flush (no se pierden mensajes)

            if done:
                self._closed = True
                break

        # Flush final: persistir el remanente al cerrar la sesión (salidas: idle-reap, close, done). Gate
        # config['memory'] dentro de _flush_memory. Sin esto, el último batch (<20 msgs) se perdería.
        await self._flush_memory(config, domain, cliente_id, channel_ref)
        return {"closed": self._closed, "turns": self._turns_before + self._cursor, "state": self._state}

    async def _despachar_turno(self, config: dict, msg: dict, domain: str, channel: str,
                               channel_ref: str, cliente_id: str) -> bool:
        """Elige el motor del turno. Extraído para que la rama versionada y la de compatibilidad
        despachen por el MISMO camino: duplicar el `if engine_mode` en las dos era garantizar que
        alguna futura corrección tocara sólo una."""
        if config.get("engine_mode") == "react":
            return await self._run_react_turn(config, msg, domain, channel, channel_ref, cliente_id)
        return await self._run_dispatch_turn(config, msg, domain, channel, channel_ref, cliente_id)

    async def _registrar_trauma_de_turno(self, config: dict, exc: BaseException,
                                         cliente_id: str) -> None:
        """Deposita el fallo del turno en la DLQ vía activity (el workflow no puede escribir en la base).
        Best-effort: si la activity no existe en el worker o falla, se traga -- registrar no puede
        matar la sesión."""
        try:
            # SM-N53: si el fallo es de una activity, la activity de registro puede saber si el
            # interceptor ya lo depositó (misma activity_id) y no duplicar la fila.
            # Dict literal en la llamada: el ratchet de tenant-en-el-payload lo lee por AST.
            con_id = workflow.patched("trauma-de-turno-sin-duplicar") and isinstance(exc, ActivityError)
            await workflow.execute_activity(
                "registrar_trauma_de_turno",
                {"cliente_id": cliente_id,
                 "nodo": "turno_react" if config.get("engine_mode") == "react" else "turno_dispatch",
                 "error_type": type(exc).__name__, "error_message": str(exc)[:200],
                 "payload_shape": type(exc).__name__,
                 "workflow_id": workflow.info().workflow_id,
                 **({"activity_id": exc.activity_id} if con_id else {})},
                start_to_close_timeout=ACTIVITY_TIMEOUT,
                retry_policy=RetryPolicy(maximum_attempts=1))
        except Exception as e:  # noqa: BLE001
            workflow.logger.error("tampoco se pudo registrar el trauma del turno: %s", e)

    async def _avisar_turno_fallido(self, channel: str, channel_ref: str, cliente_id: str) -> None:
        """Le dice al usuario que ESE mensaje no salió, sin prometer nada que no pasó.

        El aviso importa tanto como no morirse: un turno que falla en silencio es indistinguible de
        uno que el copiloto todavía está pensando, y la persona se queda esperando. Y si el propio
        aviso no se puede entregar, se traga — quedarse sin canal no puede ser motivo para matar la
        sesión, que es justo lo que este bloque vino a evitar.
        """
        try:
            await workflow.execute_activity(
                "send_channel_message",
                {"channel": channel, "channel_ref": channel_ref, "cliente_id": cliente_id,
                 "text": self._con_aviso_de_sin_efecto(
                     "Uf, algo se me trabó procesando ese mensaje 😖. ¿Me lo repetís?"),
                 "choices": []},
                start_to_close_timeout=ACTIVITY_TIMEOUT, retry_policy=LOOP_RETRY)
        except Exception as exc:  # noqa: BLE001
            workflow.logger.error("tampoco se pudo avisar del turno fallido: %s", exc)

    # ── modo 'dispatch': intent-based, el motor ORIGINAL (byte-identical) ────────────────────────────
    async def _run_dispatch_turn(self, config: dict, msg: dict, domain: str, channel: str,
                                 channel_ref: str, cliente_id: str) -> bool:
        """Turno del motor INTENT-BASED (modo 'dispatch', default): STT si hace falta -> call_llm (clasifica
        intent) -> dispatch_intent (dominio) -> HITL si escala -> responder por el canal. Devuelve `done`
        (True -> cerrar la sesión). Es EXACTAMENTE el cuerpo de turno que vivía en `run()` antes de la
        bifurcación por engine_mode (Task 11) — cero cambio de comportamiento, solo extraído a método."""
        user_text = msg.get("text", "")
        kind = msg.get("kind", "text")

        # Nota de voz: transcribir ANTES de seguir (el `text` traía el file_id, no el contenido). El STT va
        # en una activity (I/O). Si no se pudo transcribir -> pedir texto, sin romper el hilo ni el history.
        if kind == "needs_stt":
            stt = await workflow.execute_activity(
                "transcribe_voice", {"channel": channel, "file_id": user_text},
                start_to_close_timeout=ACTIVITY_TIMEOUT, retry_policy=LOOP_RETRY)
            transcript = ((stt or {}).get("text") or "").strip()
            if not transcript:
                await workflow.execute_activity(
                    "send_channel_message",
                    {"channel": channel, "channel_ref": channel_ref, "cliente_id": cliente_id,
                     "text": "Uy, no pude escuchar bien tu audio 🙉. ¿Me lo escribís?", "choices": []},
                    start_to_close_timeout=ACTIVITY_TIMEOUT, retry_policy=LOOP_RETRY)
                return False
            user_text = transcript                  # de acá en más es texto normal (lo clasifica el LLM)
            kind = "text"

        prior = list(self._history)                 # contexto ANTES de este mensaje (resuelve confirmaciones cortas)
        self._history.append({"role": "user", "content": user_text})

        # 1) intent. Un botón (kind='callback') es una decisión DETERMINÍSTICA: el value ya es conocido ->
        #    NO se llama al LLM (puro, replay-safe). Texto/voz -> el LLM lo clasifica.
        if kind == "callback":
            intent = {"action": "callback", "entities": {"value": user_text},
                      "confidence": 1.0, "reply_es": ""}
        else:
            llm = await workflow.execute_activity(
                "call_llm", {"domain": domain, "user": user_text, "history": prior[-20:],
                             "cliente_id": cliente_id, "thread_ref": channel_ref},
                start_to_close_timeout=ACTIVITY_TIMEOUT, retry_policy=LOOP_RETRY)
            intent = llm.get("parsed") or {
                "action": "clarify", "entities": {},
                "reply_es": "Disculpá, no te entendí bien. ¿Me lo podés repetir?"}

        # 2) dispatcher del dominio -> DispatchResult (ejecuta las tools de dominio: resolve/slots/book/...)
        disp = await workflow.execute_activity(
            "dispatch_intent",
            {"domain": domain, "intent": intent, "state": self._state,
             "conv": {"cliente_id": cliente_id, "channel": channel, "channel_ref": channel_ref,
                      "user": user_text}},
            start_to_close_timeout=ACTIVITY_TIMEOUT, retry_policy=LOOP_RETRY)
        result = DispatchResult.from_dict(disp)
        if result.state_patch:
            self._state.update(result.state_patch)
        reply = result.reply_text

        # 3) HITL: escalar a staff y esperar su decision (event-driven, durable)
        if result.escalate:
            await workflow.execute_activity(
                "notify_staff",
                {"cliente_id": cliente_id, "channel": channel, "channel_ref": channel_ref,
                 "reason": result.escalate_reason, "summary": user_text, "reply_to_patient": reply},
                start_to_close_timeout=ACTIVITY_TIMEOUT, retry_policy=LOOP_RETRY)
            self._awaiting_staff = True
            try:
                await workflow.wait_condition(lambda: self._staff_decision is not None, timeout=STAFF_TIMEOUT)
            except asyncio.TimeoutError:
                pass
            self._awaiting_staff = False
            if self._staff_decision:
                reply = self._staff_decision.get("reply") or reply
                self._staff_decision = None

        # 4) responder por el canal (con choices si el dominio ofrece opciones discretas; vacío tras HITL)
        if reply:
            self._history.append({"role": "assistant", "content": reply})
            await workflow.execute_activity(
                "send_channel_message",
                {"channel": channel, "channel_ref": channel_ref, "cliente_id": cliente_id,
                 "text": reply, "choices": result.choices, "card": result.card},
                start_to_close_timeout=ACTIVITY_TIMEOUT, retry_policy=LOOP_RETRY)

        return result.done

    # ── modo 'react': loop tool-calling con gate cross-turn (Task 12, el corazón) ────────────────────
    REACT_MAX_STEPS = 8   # hard-cap del loop dentro de un turno (guardrail terminación §5.5)

    async def _run_react_turn(self, config: dict, msg: dict, domain: str, channel: str,
                              channel_ref: str, cliente_id: str) -> bool:
        """Loop ReAct de UN turno. El scratchpad (messages) es durable en self._state['react']. Un write abre
        el gate cross-turn: parquea + card + sale; el callback confirm/cancel reingresa por este mismo método.
        `turn_ix` = índice de turno GLOBAL y monótono (sobrevive continue-as-new) → base del idem_key único."""
        kind = msg.get("kind", "text")
        user_text = msg.get("text", "")

        # Nota de voz (turno normal, NUNCA la reentrada callback — needs_stt jamás llega con kind='callback'):
        # transcribir ANTES de seguir (el `text` traía el file_id, no el contenido). Gap MEDIUM del review: sin
        # este bloque el motor mandaba el file_id crudo al LLM como si fuera texto del usuario. Si no se pudo
        # transcribir -> pedir texto y cortar el turno, sin tocar ningún gate abierto (lo supersede la rama de
        # abajo una vez `kind` pasa a 'text' — mismo criterio que un mensaje de texto nuevo).
        if kind == "needs_stt":
            stt = await workflow.execute_activity(
                "transcribe_voice", {"channel": channel, "file_id": user_text},
                start_to_close_timeout=ACTIVITY_TIMEOUT, retry_policy=LOOP_RETRY)
            transcript = ((stt or {}).get("text") or "").strip()
            if not transcript:
                await workflow.execute_activity(
                    "send_channel_message",
                    {"channel": channel, "channel_ref": channel_ref, "cliente_id": cliente_id,
                     "text": "Uy, no pude escuchar tu audio 🙉. ¿Me lo escribís?", "choices": []},
                    start_to_close_timeout=ACTIVITY_TIMEOUT, retry_policy=LOOP_RETRY)
                return False
            user_text = transcript              # de acá en más es texto normal (lo procesa el loop react)
            kind = "text"

        parked = self._state.get("react")
        self._sin_efecto = ""
        tarjetas = msg.get("tarjetas") if msg.get("kind", "text") == "text" else None
        conv = {"cliente_id": cliente_id, "channel": channel, "channel_ref": channel_ref}

        # ── callback STALE sin gate parqueado (FIX LOW, review final): el gate que lo emitió ya se resolvió
        #    (doble-click tardío sobre una card vieja, o un callback mal-dirigido). El `user_text` acá es el
        #    TOKEN interno del gate (ej 'confirm:1:0'), NUNCA texto real del interlocutor -- dejarlo caer al
        #    turno normal lo mandaría al LLM como si fuera un mensaje de usuario (fuga del mecanismo interno
        #    del gate al scratchpad). Corte determinístico, sin LLM, sin tocar el estado.
        if kind == "callback" and not parked:
            # H-A4-9: "Listo 👍" mentía -- confirmaba una acción que esta rama, por definición, NUNCA
            # ejecuta (el gate ya no está parqueado). Texto honesto: no se hizo nada.
            await self._react_send(channel, channel_ref, cliente_id,
                                    "Ese botón ya no sirve: se resolvió antes o llegó tarde 🙈", None)
            return False

        # ── reingreso de confirmación (callback determinístico, SIN LLM) ──────────────────────────
        if parked and kind == "callback":
            pend = parked["pending"]                 # {tool_call, turn_ix, step}
            # HIGH (bug de dinero): el value trae `action:token` con token=f'{turn_ix}:{step}' del gate que lo
            # emitió (ver _react_loop). Un doble-click, una card vieja, o un confirm que llega tras encadenar al
            # SIGUIENTE gate ya NO matchea el pending vigente -> no-op fail-closed: el pending NO se toca, la
            # card correcta (la del gate VIGENTE) sigue siendo la única que puede resolverlo.
            expected_token = f'{pend["turn_ix"]}:{pend["step"]}'
            action, _, token = user_text.partition(":")
            if token != expected_token:
                return False
            self._state.pop("react", None)
            messages = list(parked["messages"])
            idem = self._react_idem_key(pend["turn_ix"], pend["step"])   # MISMA key que el gate (B1)
            if action == "confirm":
                tr = await workflow.execute_activity(
                    "execute_tool",
                    {"domain": domain, "name": pend["tool_call"]["name"], "arguments": pend["tool_call"]["arguments"],
                     "conv": conv, "confirmed": True, "idem_key": idem},
                    start_to_close_timeout=ACTIVITY_TIMEOUT, retry_policy=LOOP_RETRY)
                tc_msg = _assistant_tool_call_msg(pend["tool_call"])
                # minor (defensa): indexado directo `tr["observation"]` -> KeyError = no-determinismo que
                # cuelga la corrida; `.get(...) or {}` es la misma defensa que ya usa el resto del loop.
                observation = tr.get("observation") or {}
                # H-A3-2(a): si la conexión se cayó ENTRE el confirm y la ejecución (execute_tool de arriba
                # devuelve `gate_card`, ej. "conectá Gmail"), esta rama reingresaba a _react_loop con
                # gate_card SIEMPRE en None -- la card se perdía sin llegar al front (medido en prod,
                # historia e2e-g6-durabilidad-hitl). Misma extracción que `:626-641` (acá gate_card local
                # arranca en None siempre, así que la "precedencia" es un no-op, pero se replica la forma
                # para no bifurcar el criterio entre las dos ramas que lo pueblan).
                initial_gate_card = None
                if workflow.patched("gate-card-sobrevive-confirm"):
                    if isinstance(observation.get("gate_card"), dict):
                        observation = dict(observation)
                        initial_gate_card = observation.pop("gate_card")
                # C-D3: `recibo` es para la CARD (qué se mandó y cuándo), no para el modelo: se saca de lo
                # que ve el LLM, como `gate_card`. Sólo existe si la tool ejecutó OK; un historial viejo en
                # vuelo nunca lo tiene, así que el camino de replay no cambia.
                recibo = None
                if isinstance(observation.get("recibo"), dict):
                    observation = dict(observation)
                    recibo = observation.pop("recibo")
                tr_msg = _tool_result_msg(pend["tool_call"]["id"], observation)
                messages.append(tc_msg)
                messages.append(tr_msg)
                self._react_transcript.append(tc_msg)   # fix narra-sin-hacer v2 Parte 2: evidencia estructural durable
                self._react_transcript.append(tr_msg)
                # BL-B1 (instrumento de durabilidad, continuación de H-A3-8): señal POSITIVA de que
                # `execute_tool` corrió DE VERDAD con `confirmed=True` -- hasta acá el único veredicto
                # disponible por HTTP (`/reply`) era por AUSENCIA (ni repite 'confirm:' ni cae en la
                # rama "sin gate"), lo que deja pasar un reply vacío/distinto como falso verde. Viaja en
                # `card` (mismo mecanismo que `gate_card`/K-11: el motor re-empaqueta datos que YA
                # existen; mismo Command `send_channel_message`, sin `workflow.patched()` -- es
                # visibilidad de algo que ya pasó, no una decisión determinista nueva).
                confirmed_tool = {"activity": "execute_tool", "name": pend["tool_call"]["name"],
                                  "confirmed": True, "status": tr.get("status")}
                if recibo is not None:
                    confirmed_tool["recibo"] = recibo       # `_react_send` lo sube a `card.recibo`
                return await self._react_loop(config, domain, conv, channel, channel_ref, cliente_id,
                                              messages, start_turn_ix=pend["turn_ix"], start_step=pend["step"] + 1,
                                              last_artifact=tr.get("artifact"),
                                              initial_gate_card=initial_gate_card,
                                              confirmed_tool=confirmed_tool,
                                              # sembrado: esta tool YA ejecutó (confirmed=True, arriba) ANTES de
                                              # entrar al loop -- sin esto el marcador del cierre "olvida" el
                                              # tool_call que resolvió el gate de confirmación.
                                              # ...pero SÓLO si salió bien: acá el usuario apretó "Confirmar"
                                              # para emitir/cobrar. Si eso falló y el trace lo cuenta igual, el
                                              # guardrail no dispara y el cierre le dice "Listo" -- cree que se
                                              # emitió. Es el mismo bug que :602 y el caso donde más duele.
                                              tool_trace=([pend["tool_call"]["name"]]
                                                          if (not workflow.patched("trace-solo-cuenta-tools-ok")
                                                              or tr.get("status") == "ok") else []))
            # cancel -> CORTE DETERMINÍSTICO (spike B): 1 llamada tool_choice='none', solo texto.
            cancel_tc_msg = _assistant_tool_call_msg(pend["tool_call"])
            cancel_tr_msg = _tool_result_msg(pend["tool_call"]["id"], {"status": "cancelled_by_user"})
            messages.append(cancel_tc_msg)
            messages.append(cancel_tr_msg)
            # honesto y útil: deja constancia estructural de que la tool se PROPUSO y se CANCELÓ (no que
            # ejecutó) -- un turno futuro no debe imitar "se ejecutó" sobre algo que el usuario rechazó.
            self._react_transcript.append(cancel_tc_msg)
            self._react_transcript.append(cancel_tr_msg)
            closing = await workflow.execute_activity(
                "call_llm_tools",
                {"domain": domain, "messages": messages, "tool_choice": "none",
                 "system_extra": self._state.get("react_mem_ctx", ""),
                 # `cliente_id` para que la activity cargue el perfil del negocio del tenant. Va en el
                 # PAYLOAD y no como comando nuevo: agregar un execute_activity acá rompería el replay
                 # de las sesiones en vuelo, que al ser permanentes son todas.
                 "cliente_id": cliente_id, "session_id": channel_ref},
                start_to_close_timeout=ACTIVITY_TIMEOUT, retry_policy=LOOP_RETRY)
            await self._react_finish(channel, channel_ref, cliente_id,
                                     closing.get("content") or "Listo, lo cancelé.", None)
            return False

        # ── turno de TEXTO con un gate abierto = supersede (major #5): el pending viejo se descarta ────
        #    (nunca sobrevive a un turno nuevo → una card stale ya no puede re-disparar el write abandonado).
        if parked and kind != "callback":
            self._state.pop("react", None)   # cancel implícito; la card vieja queda inerte (spike B S4: replanifica)
            descartada = parked["pending"]["tool_call"]
            self._sin_efecto = _servicio_de(descartada["name"])
            # La propuesta queda en la conversación interna: así se puede rehacer corregida.
            self._react_transcript.append(_assistant_tool_call_msg(descartada))
            self._react_transcript.append(_tool_result_msg(descartada["id"], {"status": "cancelled_not_executed"}))

        # ── turno normal: recall de memoria 1×/turno (major #3), luego arranca el scratchpad ──────────
        turn_ix = self._turns_before + self._cursor            # global y monótono (base del idem_key, B1)
        await self._react_recall(config, domain, cliente_id, channel_ref, user_text)
        self._history.append({"role": "user", "content": user_text})   # memoria/CAN (major #4)
        self._react_transcript.append({"role": "user", "content": user_text})
        # Scratchpad del turno arranca con el BUFFER DE CORTO PLAZO reciente, NO solo el mensaje actual: sin esto
        # el LLM react no veía el turno anterior → perdía referencias cortas ('dame los últimos 100' tras 'revisá
        # gmail' → '¿a qué te referís?'). Acotado (no crece sin cota); el continue-as-new arrastra el tail.
        #
        # fix narra-sin-hacer v2 Parte 2 [[copiloto-narra-la-accion-sin-ejecutarla]]: `self._react_transcript`
        # (shape NATIVO -- assistant tool_calls / role='tool', no texto plano) reemplaza a `self._history` como
        # fuente cuando el patch está activo. self._history solo texto imitable ("Anoté...") sin evidencia de
        # tool_call al lado -- el LLM aprendía que decir la frase ES hacer la acción (PR#85 lo midió 2/2, PR#88
        # 3/3). react_transcript le da al turno siguiente la MISMA evidencia estructural que ya atiende el LLM
        # dentro de un turno (parallel_tool_calls=false, mensajes role='assistant'/tool_calls y role='tool').
        # `workflow.patched(...)` (defensivo, igual criterio que el marcador de PR#85 -- comment :22-27 de este
        # archivo: enriquecer el payload de una activity YA EXISTENTE no cambia el Command sequence, replay-safe
        # de por sí; se versiona igual por auditabilidad de sesiones en vuelo).
        if workflow.patched("react-structural-transcript"):
            messages = list(self._react_transcript[-REACT_TAIL:])
        else:
            messages = list(self._history[-HISTORY_TAIL:])
        return await self._react_loop(config, domain, conv, channel, channel_ref, cliente_id,
                                      messages, start_turn_ix=turn_ix, start_step=0, last_artifact=None,
                                      tarjetas=tarjetas)

    def _react_idem_key(self, turn_ix: int, step: int) -> str:
        """idem_key único por (sesión, turno, paso) y ESTABLE para el retry at-least-once del MISMO activity
        (B1). workflow_id es constante en la sesión; turn_ix es global/monótono (sobrevive CAN) → dos cobros
        en turnos distintos NUNCA colisionan; el retry del mismo cobro reusa la misma key → dedup correcto.
        Una sesión que venció (idle) y se retoma repite workflow_id y arranca en el turno 0: la separa
        `first_execution_run_id`, que es otro en cada arranque y el mismo a través de los CAN. No lleva `patched`:
        el replay no compara los argumentos de una activity."""
        info = workflow.info()
        return f"{info.workflow_id}-{info.first_execution_run_id}-{turn_ix}-{step}"

    async def _react_recall(self, config: dict, domain: str, cliente_id: str, channel_ref: str,
                            user_text: str) -> None:
        """Recall de memoria de largo plazo 1×/TURNO (no por iteración → preserva el prefijo de prompt-cache,
        gate-blocker #3). Best-effort (max=1, jamás cuelga). Persiste el Context Block en self._state para que
        sobreviva la pausa del gate y el continue-as-new. Gate config['memory']."""
        if not config.get("memory"):
            self._state["react_mem_ctx"] = ""
            return
        try:
            out = await workflow.execute_activity(
                "recall_memory",
                {"domain": domain, "cliente_id": cliente_id, "thread_ref": channel_ref, "query": user_text},
                start_to_close_timeout=MEMORY_TIMEOUT, retry_policy=_MEMORY_RETRY)
            self._state["react_mem_ctx"] = (out or {}).get("context", "") or ""
        except ActivityError:
            self._state["react_mem_ctx"] = self._state.get("react_mem_ctx", "")   # best-effort: no romper el turno

    async def _react_loop(self, config: dict, domain: str, conv: dict, channel: str, channel_ref: str,
                          cliente_id: str, messages: list, *, start_turn_ix: int, start_step: int,
                          last_artifact, tool_trace: list | None = None,
                          initial_gate_card: dict | None = None,
                          confirmed_tool: dict | None = None, tarjetas: list | None = None) -> bool:
        extra = {"tarjetas": tarjetas} if tarjetas else {}
        step = start_step
        last_sig = None                                          # detección de no-progreso (major #7)
        # tools YA ejecutadas de este turno (fix narra-sin-hacer): sembrado con lo que ejecutó el reingreso de
        # confirmación (_run_react_turn) antes de entrar acá, y se sigue completando abajo con cada tool que
        # este loop resuelve. Viaja a _react_finish para que el marcador cubra TODO el turno, no solo esta pasada.
        trace = list(tool_trace) if tool_trace else []
        # K-11: card del último gate estructurado (ej. requiere_conexion) que dejó una tool. H-A3-2(a):
        # sembrada con lo que ya extrajo el reingreso de confirmación (sólo ese call site la pasa; el
        # arranque normal del turno sigue en None, sin cambio de comportamiento).
        gate_card = initial_gate_card
        while step < self.REACT_MAX_STEPS:
            resp = await workflow.execute_activity(
                "call_llm_tools",
                {"domain": domain, "messages": messages, "tool_choice": "auto",
                 "system_extra": self._state.get("react_mem_ctx", ""),
                 # `cliente_id` para que la activity cargue el perfil del negocio del tenant. Va en el
                 # PAYLOAD y no como comando nuevo: agregar un execute_activity acá rompería el replay
                 # de las sesiones en vuelo, que al ser permanentes son todas.
                 "cliente_id": cliente_id, "session_id": channel_ref, **extra},
                start_to_close_timeout=ACTIVITY_TIMEOUT, retry_policy=LOOP_RETRY)
            tool_calls = resp.get("tool_calls") or []
            if not tool_calls:                                   # el modelo cerró con texto
                content = resp.get("content") or "Listo."
                # Un LLM que cierra SIN texto y SIN tools (y sin haber ejecutado nada antes en el turno)
                # no hizo nada: decir "Listo." miente, y con solo espacios el usuario recibía un mensaje
                # en blanco. Se lo trata como turno fallido -> aviso honesto + DLQ. Con `trace` no vacío
                # el "Listo." sigue siendo verdad (hay una tool real detrás). Versionado: el raise sólo
                # es seguro dentro del try de `run()` (patch 1); sin él mataría la sesión.
                if (not trace and not (resp.get("content") or "").strip()
                        and workflow.patched("un-turno-roto-no-mata-la-sesion")
                        and workflow.patched("llm-vacio-no-es-listo")):
                    raise TurnoSinContenido("el LLM cerró el turno sin contenido ni tool_calls")
                # TODO(narra-guardrail, backend, 2026-07-23): deuda GESTIONADA -- se retira cuando la CURA
                # (Parte 2, react_transcript arriba) pase el retest adversarial en sesión limpia. Ver
                # memoria/copiloto-narra-la-accion-sin-ejecutarla.md.
                #
                # fix narra-sin-hacer v2 Parte 1 [[copiloto-narra-la-accion-sin-ejecutarla]]: el LLM cerró SIN
                # tool_call pero el texto afirma una acción completada ("anoté", "listo", ...) -- la mentira
                # medida 3/3 en device (spike-b, PR#88). Se la rechaza y se re-pregunta UNA vez con
                # tool_choice="required" para forzar la llamada real. Scopeado por la MENTIRA (el texto), no
                # por intención de turno: una aclaración honesta ("¿qué categoría fue?") no usa estos verbos y
                # no dispara esto -- y si tras el `required` la tool devuelve un resultado honesto de negocio
                # ("no encontré"), ESE es el output correcto, el guardrail no fuerza a mentir en sentido inverso.
                # `not trace`: si el turno YA ejecutó una tool más temprano en este mismo loop, un cierre
                # "Listo, ..." es VERDAD (hay tool_call real detrás, en trace) -- sin este guard, un cierre
                # honesto tras una ejecución real dispararía un required espurio.
                #
                # RETIRO (backend, 2026-08-03): `narra-guardrail-retirado` envuelve el bloque VIEJO en vez de
                # borrarlo -- 34/81 ConversationWorkflow en vuelo tienen `narra-guardrail-required-retry`
                # grabado en su historia (verificado: `temporal workflow count ... TemporalChangeVersion=
                # 'narra-guardrail-required-retry'`), y borrar el `if workflow.patched(...)` de raíz les
                # rompería el replay (NonDeterminismError). Retirar vía patch NUEVO que envuelve el viejo es
                # replay-safe para AMBOS: al reproducir turnos VIEJOS (el marker `narra-guardrail-retirado`
                # no existe en esa porción de la historia) devuelve False y el chequeo viejo se evalúa
                # IDÉNTICO a como quedó grabado -- ningún turno pasado cambia. OJO (ADR-003, enmienda
                # 2026-09-22, H-A3-3): `patched()` se memoiza POR RUN, no por turno -- si el replay de un
                # turno viejo de ESTE run ya consultó el marker y recibió False, ese False se pega para
                # todos los turnos siguientes del MISMO run, incluidos los nuevos, hasta su próximo
                # continue-as-new. El guardrail queda retirado desde el próximo turno nuevo sólo en runs
                # que todavía no lo consultaron en falso; en runs que sí, recién en el continue-as-new. Ver
                # `memoria/patched-se-memoiza-por-run-un-fix-con-patch-no-llega-a-sesiones-vivas.md`.
                # Evidencia de que retirarlo es seguro: `scripts/retest_narra_guardrail_caso2.py`, 10/10
                # rondas honestas contra el LLM real Y el guardrail nunca disparó (verificado contando
                # `call_llm_tools` en el history real de Temporal: 2/2, nunca 3) -- ver
                # avance_backend-a-planificacion_retest-caso2-10-10-honesto-guardrail-nunca-disparo.md.
                if (not workflow.patched("narra-guardrail-retirado")
                        and workflow.patched("narra-guardrail-required-retry")
                        and not trace and _narra_completitud(content)):
                    resp = await workflow.execute_activity(
                        "call_llm_tools",
                        {"domain": domain, "messages": messages, "tool_choice": "required",
                         "system_extra": self._state.get("react_mem_ctx", ""), "cliente_id": cliente_id,
                         "session_id": channel_ref, **extra},
                        start_to_close_timeout=ACTIVITY_TIMEOUT, retry_policy=LOOP_RETRY)
                    tool_calls = resp.get("tool_calls") or []
                    content = resp.get("content") or content
                if not tool_calls:
                    await self._react_finish(channel, channel_ref, cliente_id, content, last_artifact,
                                             tool_trace=trace, card=gate_card, confirmed_tool=confirmed_tool)
                    return False
            tc = tool_calls[0]                                   # parallel_tool_calls=false -> 1
            sig = _tool_signature(tc)                            # no-progreso: misma tool+args 2× consecutivas
            if sig == last_sig:
                await self._react_finish(channel, channel_ref, cliente_id,
                                         "Me quedé trabado repitiendo lo mismo, ¿lo intentamos de otra forma?", None,
                                         tool_trace=trace, confirmed_tool=confirmed_tool)
                return False
            last_sig = sig
            tr = await workflow.execute_activity(
                "execute_tool",
                {"domain": domain, "name": tc["name"], "arguments": tc["arguments"], "conv": conv,
                 "confirmed": False, "idem_key": self._react_idem_key(start_turn_ix, step), **extra},
                start_to_close_timeout=ACTIVITY_TIMEOUT, retry_policy=LOOP_RETRY)
            if tr.get("status") == "needs_confirmation":         # GATE: parquear + card + salir del turno
                self._state["react"] = {"messages": messages,
                                        "pending": {"tool_call": tc, "turn_ix": start_turn_ix, "step": step}}
                obs = tr.get("observation") or {}
                preview = obs.get("preview") or "¿Confirmás esta acción?"
                # FIX HIGH (review final): la card debe llevar el `service` — el frontend keyea el badge de
                # riesgo (Mercado Pago, etc.) y el monto por `card.service` (`hitlMapping.ts`); sin esto
                # TODO gate react degradaba a card vacía. El motor (capa PLANTILLA, domain-blind) NO conoce
                # nombres de toolkit: solo re-empaqueta lo que el executor de dominio ya puso en `observation`
                # (mismo patrón que `DispatchResult.card` en el modo dispatch, cero conocimiento nuevo acá).
                card = {"kind": "confirm", "service": obs.get("service", ""), "label": obs.get("label", "")}
                # C-D3: el dominio puede dejar un `detalle` estructurado (destinatario, asunto, cita...). El
                # motor NO lo interpreta: lo copia tal cual, igual que `service`/`label`. Sólo agrega una
                # clave a la card del MISMO Command `send_channel_message` — sin Command nuevo ni `patched`.
                if isinstance(obs.get("detalle"), dict):
                    card["detalle"] = obs["detalle"]
                if self._sin_efecto == _servicio_de(tc["name"]):
                    self._sin_efecto = ""                        # se volvió a proponer: no hay nada que avisar
                preview = self._con_aviso_de_sin_efecto(preview)
                await self._react_send(channel, channel_ref, cliente_id, preview, tr.get("artifact"),
                                       choices=_confirm_choices(start_turn_ix, step),  # token por gate (HIGH)
                                       card=card)
                return False                                     # el confirm/cancel reingresa por _run_react_turn
            observation = tr.get("observation") or {}
            # K-11: una tool puede dejar en su observación un `gate_card` (ej. «conectá Gmail»). El motor NO
            # conoce su contenido (capa PLANTILLA, domain-blind): sólo lo saca del mensaje que ve el LLM y lo
            # adjunta a la respuesta final del turno. Se limpia si una tool posterior sí resuelve. La misma
            # activity `send_channel_message` con otro valor de `card`: mismo Command sequence, replay-safe;
            # el `patched` se consulta SÓLO cuando hay gate (las historias viejas nunca pasan por acá).
            if isinstance(observation.get("gate_card"), dict):
                observation = dict(observation)
                nuevo_gate = observation.pop("gate_card")
                if workflow.patched("gate-card-requiere-conexion"):
                    # A2/K-07-B: "última tool gana" perdía la card que BLOQUEA (ej. «conectá Gmail»)
                    # cuando llegaba primero y una que no bloquea (ej. la sugerencia de factura) llegaba
                    # después en el mismo turno -- medido roto en auditoría A2. El motor sigue sin
                    # conocer `kind`: la prioridad viaja EN la card (`bloquea`, contrato K-07-B §2).
                    # `patched` nuevo porque cambia qué `card` termina en el Command `send_channel_message`
                    # (mismo cuidado que `gate-card-requiere-conexion`): una historia vieja en vuelo debe
                    # seguir recomputando el "última gana" con el que ya se grabó.
                    if workflow.patched("gate-card-precedencia-bloquea"):
                        if gate_card is None or not gate_card.get("bloquea") or nuevo_gate.get("bloquea"):
                            gate_card = nuevo_gate
                    else:
                        gate_card = nuevo_gate
            elif tr.get("status") == "ok":
                gate_card = None
            tc_msg = _assistant_tool_call_msg(tc)
            tr_msg = _tool_result_msg(tc["id"], observation)
            messages.append(tc_msg)
            messages.append(tr_msg)
            self._react_transcript.append(tc_msg)   # fix narra-sin-hacer v2 Parte 2: evidencia estructural durable
            self._react_transcript.append(tr_msg)
            # `execute_tool` corrió, pero eso NO significa que la acción se hizo: el contrato es
            # 'ok' | 'error' | 'rejected' | 'needs_confirmation' (types.py:147). `trace` alimenta dos
            # cosas —el guard `not trace` del required-retry (:556) y el marcador del cierre (:631)—
            # y las dos afirman "esto se ejecutó". Anotar acá una tool con status='error' desactivaba
            # el guardrail JUSTO en el caso que existe para cubrir: el LLM dice "Listo, ya lo anoté"
            # sobre algo que falló, y nadie lo contradice. Sólo 'ok' cuenta como hecho.
            if not workflow.patched("trace-solo-cuenta-tools-ok") or tr.get("status") == "ok":
                trace.append(tc["name"])
            if tr.get("artifact"):
                last_artifact = tr["artifact"]
            # SM-N21 (opción C, operador 2026-11-02): una tool que MUEVE PLATA puede dejar en su observación un
            # `reply_literal` -- el texto EXACTO del reply. El motor (domain-blind) lo emite tal cual y NO vuelve
            # a llamar al LLM, porque un importe que el modelo reescribe («$70,000») no se puede garantizar.
            # Replay-safe: sólo ramifica sobre un dato que viene de la activity `execute_tool` (ya grabado en la
            # historia); las historias previas no traen la clave, así que nunca entran acá. `patched` igual,
            # por contrato (deja un TemporalChangeVersion auditable). Se consulta SÓLO si hay literal.
            literal = observation.get("reply_literal")
            if (tr.get("status") == "ok" and isinstance(literal, str) and literal.strip()
                    and workflow.patched("reply-literal-de-la-tool")):
                await self._react_finish(channel, channel_ref, cliente_id, literal, last_artifact,
                                         tool_trace=trace, card=gate_card, confirmed_tool=confirmed_tool)
                return False
            step += 1
        # tope de pasos: cerrar con texto de fallo (guardrail, jamás loop silencioso)
        await self._react_finish(channel, channel_ref, cliente_id,
                                 "Se me hizo largo esto, ¿lo intentamos de nuevo por partes?", None,
                                 tool_trace=trace, confirmed_tool=confirmed_tool)
        return False

    async def _react_finish(self, channel: str, channel_ref: str, cliente_id: str, text: str, artifact,
                            tool_trace: list | None = None, card: dict | None = None,
                            confirmed_tool: dict | None = None) -> None:
        """Cierre TERMINAL del turno (texto final, no la card del gate): apendea a self._history para memoria/CAN
        (major #4) y despacha por el canal con el artifact clicable.

        `tool_trace` (fix narra-sin-hacer, [[copiloto-narra-la-accion-sin-ejecutarla]]): nombres de las tools
        que el turno EJECUTÓ de verdad (`execute_tool` ya resuelto, no el `needs_confirmation` parqueado) antes
        de cerrar. Sin esto, self._history solo guardaba el texto final ("listo, lo hice ✅") y el scratchpad de
        un turno posterior veía el patrón "usuario pide X -> assistant dice que lo hizo" SIN ningún tool_call en
        el medio -- el LLM lo imita y en un turno futuro narra sin ejecutar. El marcador determinístico que se
        apendea junto al texto es la evidencia de que hubo tool_call real EN ESE turno.

        `workflow.patched(...)`: no es necesario para el replay en sí -- enriquecer `content` (mismo shape de
        dict, mismo Command sequence) es tan replay-safe como el precedente de `cliente_id` en el payload de
        `call_llm_tools` (comment :22-27, de-riskeado además con Replayer.replay_workflow contra CAN real, ver
        avance_backend_de-risk-narra-sin-hacer). Se usa igual por contrato: versiona explícitamente el momento
        en que una sesión EN VUELO empieza a narrar con evidencia, y deja un `TemporalChangeVersion` auditable
        para buscar sesiones viejas vs nuevas sin tener que leer el history a mano.

        `confirmed_tool` (BL-B1, instrumento de durabilidad): sembrado por el reingreso de confirmación
        (`_run_react_turn`, rama `action == 'confirm'`) con `{activity, name, confirmed: True, status}` de
        la `execute_tool` que el usuario acaba de confirmar. Viaja por TODAS las salidas de `_react_loop`
        de este mismo turno (cierre normal, no-progreso, tope de pasos) porque el hecho ya ocurrió antes de
        entrar al loop, sin importar cuántos pasos más corra. Se mergea en `card` -- igual que `gate_card`
        (K-11) es el motor re-empaquetando algo que ya pasó, por eso no requiere `workflow.patched()` nuevo
        (mismo Command `send_channel_message`, sin decisión determinista nueva)."""
        text = self._con_aviso_de_sin_efecto(text)
        content = text
        if tool_trace and workflow.patched("history-tool-trace-marker"):
            content = f"{text}\n{_tool_trace_marker(tool_trace)}"
        self._history.append({"role": "assistant", "content": content})
        # fix narra-sin-hacer v2 Parte 2: cierre del turno en el transcript estructural -- el texto final queda
        # DESPUÉS de los tool_call/tool_result reales que ya se apendearon arriba (en _react_loop/_run_react_turn),
        # así que un turno futuro ve la secuencia completa (pidió X -> tool_call -> tool_result -> texto), no solo
        # el texto suelto que el marcador de PR#85 intentaba compensar sin éxito.
        self._react_transcript.append({"role": "assistant", "content": text})
        await self._react_send(channel, channel_ref, cliente_id, text, artifact, card=card,
                               confirmed_tool=confirmed_tool)

    def _con_aviso_de_sin_efecto(self, texto: str) -> str:
        """Si este turno dejó sin efecto algo que esperaba Confirmar y no lo volvió a proponer, se dice SIEMPRE,
        lo escribe el código. Sale de lo que había pendiente, no de si alguna tool anduvo."""
        aviso, self._sin_efecto = _AVISOS_SIN_EFECTO.get(self._sin_efecto), ""
        return f"{texto}\n\n{aviso}" if aviso else texto

    async def _react_send(self, channel: str, channel_ref: str, cliente_id: str, text: str, artifact, *,
                          choices=None, card=None, confirmed_tool: dict | None = None) -> None:
        # `card` explícito (FIX HIGH gate needs_confirmation) tiene prioridad; sin él, se deriva del artifact
        # como antes (cierre terminal con artifact real, ej payment_link/email_draft — 'pending' se filtra:
        # nunca es una card presentable, solo el marcador interno del executor).
        if card is None:
            card = dict(artifact) if artifact and artifact.get("kind") != "pending" else {}
        # BL-B1: el merge va ACÁ (después de la derivación por artifact arriba), no antes -- mergear en
        # `_react_finish` pisaba la rama `card is None` de arriba y una card real derivada del artifact
        # (ej. payment_link, email_draft) se perdía detrás de `{"confirmed_tool": ...}` cada vez que el
        # turno venía de un confirm. La señal se suma SIN tocar lo que ya había.
        if confirmed_tool:
            executed = dict(confirmed_tool)
            recibo = executed.pop("recibo", None)           # C-D3: dato de la acción, no parte de la executed
            card = {**card, "confirmed_tool": executed}
            if isinstance(recibo, dict):
                card["recibo"] = recibo
        await workflow.execute_activity(
            "send_channel_message",
            {"channel": channel, "channel_ref": channel_ref, "cliente_id": cliente_id,
             "text": text, "choices": choices or [], "card": card},
            start_to_close_timeout=ACTIVITY_TIMEOUT, retry_policy=LOOP_RETRY)


# ── helpers module-level (fuera de la clase, deterministas, sin I/O) ─────────────────────────────────
_PEDILO = "quedó cancelado. Si lo querés, pedímelo de nuevo."
_AVISOS_SIN_EFECTO = {
    "correo": f"No mandé el correo: {_PEDILO}",
    "agenda": f"No agendé el evento: {_PEDILO}",
    "cobro": f"No generé el link de cobro: {_PEDILO}",
    "otra": "No hice la acción que esperaba tu confirmación: quedó cancelada. Si la querés, pedímela de nuevo.",
}


def _servicio_de(tool_name: str) -> str:
    if tool_name.startswith("gmail"):
        return "correo"
    if tool_name.startswith(("calendar", "googlecalendar")):
        return "agenda"
    return "cobro" if tool_name == "mp_charge" else "otra"


def _confirm_choices(turn_ix: int, step: int) -> list[dict]:
    """Choices Confirmar/Cancelar con el token del gate (`turn_ix:step`) embebido en el `value` (HIGH, bug de
    dinero): ata el callback al gate ESPECÍFICO que lo emitió. Sin esto, un doble-click, una card vieja, o un
    confirm que llega tarde tras encadenar al siguiente gate podía aprobar un write que el usuario nunca vio."""
    token = f"{turn_ix}:{step}"
    return [{"label": "Confirmar", "value": f"confirm:{token}"}, {"label": "Cancelar", "value": f"cancel:{token}"}]


def _assistant_tool_call_msg(tc: dict) -> dict:
    """Mensaje 'assistant' con el tool_call, en el shape que la API espera para reinyectar el scratchpad."""
    return {"role": "assistant", "content": None, "tool_calls": [
        {"id": tc["id"], "type": "function",
         "function": {"name": tc["name"], "arguments": json.dumps(tc["arguments"])}}]}


def _tool_result_msg(tool_call_id: str, observation: dict) -> dict:
    return {"role": "tool", "tool_call_id": tool_call_id, "content": json.dumps(observation, ensure_ascii=False)}


def _tool_signature(tc: dict) -> str:
    """Firma canónica de un tool-call (nombre + args ordenados) para la detección de no-progreso. Determinista."""
    return tc.get("name", "") + "|" + json.dumps(tc.get("arguments") or {}, sort_keys=True, ensure_ascii=False)


def _tool_trace_marker(tool_names: list) -> str:
    """Marcador determinístico de tools EJECUTADAS en el turno, para self._history (fix narra-sin-hacer).
    Texto plano (no JSON): el LLM lo lee como parte del scratchpad, no como una tool nueva a parsear."""
    return "[" + " ".join(f"tool:{name}→ok" for name in tool_names) + "]"


# Palabras de CIERRE que afirman una acción YA completada (fix narra-sin-hacer v2, Parte 1 -- guardrail).
# Set de formas EXACTAS (no prefijos): un stem como "aprob" matchearía también "¿aprobás?"/"aprobar" -- una
# PREGUNTA legítima del copiloto pidiendo confirmación, no una mentira. Sólo las formas de HECHO CONSUMADO
# (pasado 1ra persona / participio) entran acá. Lista ajustable con lo que se vea en payloads reales -- el
# spec de planificación la deja abierta a propósito.
_PALABRAS_DE_CIERRE = frozenset({
    "anoté", "anote", "anotado", "anotada",
    "registré", "registre", "registrado", "registrada",
    "guardé", "guarde", "guardado", "guardada",
    "marqué", "marque", "marcado", "marcada",
    "listo", "lista",
    "hecho", "hecha",
    "aprobado", "aprobada",
    "enviado", "enviada", "mandé", "mande", "mandado", "mandada",
    "actualicé", "actualice", "actualizado", "actualizada",
})


def _narra_completitud(texto: str) -> bool:
    """¿El texto final del turno AFIRMA que una acción ya se completó? Detección léxica acotada a los verbos
    de cierre del dominio, por PALABRA EXACTA -- no dispara en turnos de aclaración honestos (ej. "¿aprobás
    el presupuesto?" no matchea "aprobado"). Scopeado por la MENTIRA (el texto), no por intención de turno
    (ver _react_loop, Parte 1 del fix v2)."""
    palabras = re.findall(r"[a-záéíóúñ]+", (texto or "").lower())
    return any(p in _PALABRAS_DE_CIERRE for p in palabras)
