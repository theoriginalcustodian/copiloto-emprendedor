"""apps/copiloto/web.py — front-door único del Copiloto (Task 6, spec §3/§7).

Ensambla en UN solo ASGI app: el BFF (`/chat`,`/reply`) tras auth per-request (`require_tenant`
inyectado, Task 2), el onboarding admin-mediado (`/auth/signup`, sin auth, Task 3), el estado del
tenant (`/me`, con auth), liveness (`/healthz`, sin auth) y el router de MercadoPago (`/mp/*`, Task
previa) EXENTO de auth — su barrera es propia (state cifrado / x-signature, spec §5.3).

Reemplaza a `apps/copiloto/app.py::create_app` (single-tenant, `cliente_id` horneado en el closure):
mantener las dos puertas de entrada sería deuda no-gestionada (regla dura del proyecto — "cero
fricción para escalar", CLAUDE.md §4.9). `app.py` re-exporta `create_web_app` para no romper imports
históricos (ver docstring de `app.py`).

Multitenant real (regla dura, spec §5): `cliente_id` en `/chat`,`/reply`,`/me` sale SIEMPRE del
`require_tenant` per-request (`Depends`), nunca de un valor horneado — el mismo front-door sirve N
tenants sin fugas. Todas las deps (`require_tenant`, `conn_factory`, `gotrue`, `mp_app`, `adapter`,
`temporal_client`) se inyectan desde el composition root -> testeable sin Temporal/DB/GoTrue reales."""
from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import re
import sys
import threading
import time
import uuid
from concurrent.futures import Future, ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any, Callable, Literal

from _paths import ensure_paths
ensure_paths()

from fastapi import APIRouter, BackgroundTasks, Depends, FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict
from temporalio.common import WorkflowIDConflictPolicy
from temporalio.exceptions import WorkflowAlreadyStartedError

from afip_factura_workflow import (MOTIVO_CODIGO_CANCELADA, MOTIVO_CODIGO_VENCIDO, MOTIVO_CODIGO_YA_EMITIDA,
                                   VENTANA_SIN_SALIR, VENTANA_VIDA_BORRADOR)
from backend.agent.inbound_router import route_inbound
from app_version_web import create_app_version_app
from fallas_app_web import _RutaSinEco, create_fallas_app
from afip_credential_store import AMBIENTES
from auth import es_admin
from catalog import build_catalog
from conexiones_salud import composio_caidos, toolkits_conectables
from perfil_negocio_store import PerfilNegocioStore, faltantes_perfil_minimo
from tenant_onboarding_store import TenantOnboardingStore
from tenant_legal_store import LEGAL_VERSION_VIGENTE, TenantLegalStore
from rate_limit import RateLimitMiddleware
# `tool_catalog` dispara la discovery de servicios al importarse (ver su docstring), y ya la dispara
# el worker. Acá se importa por `capacidades_vivas`: es la MISMA fuente que decide qué tools existen,
# que es todo el punto — una segunda lista volvería a ser el catálogo estático que esto viene a matar.
import tool_catalog
from clients.agent.providers.crypto import FernetCrypto
from clients.agent.providers.mp_refresh_workflow import MpRefreshWorkflow
from canario_autosanacion import RUTA as RUTA_CANARIO
from canario_autosanacion import disparar as disparar_canario
from deposito_traumas import fabrica_desde
from handler_errores_web import registrar_captura_global
from clients.agent.providers.stt import _API_ERRORS as _STT_API_ERRORS
from clients.agent.providers.stt import build_stt
from clients.agent.providers.vision import _API_ERRORS as _VISION_API_ERRORS
from clients.agent.providers.vision import OpenAIVisionOCR
from feedback_store import FeedbackStore
from gasto_desde_foto import construir_gasto_desde_foto
from gasto_store import CATEGORIAS as _CATEGORIAS_GASTO
from mp_credential_store import MpCredentialStore
from mp_web import abrir_vuelta, armar_state, conectar_cuenta, url_publica
from errores_web import (EMAIL_YA_REGISTRADO, LEGAL_VERSION_DESACTUALIZADA, PERFIL_MINIMO_INCOMPLETO,
                         MP_OTRA_CUENTA, conflicto)
from onboarding import GoTrueUserError, InvalidCredentials, provision_oauth_tenant, signup_and_provision
from reply_store import read_replies as _read_replies
from soporte_store import CANALES_VALIDOS as SOPORTE_FUNCIONES_VALIDAS
from stt_fantasmas import es_fantasma
from tareas_del_tenant import asegurar_tareas as _asegurar_tareas_del_tenant
from upload_validacion import FIRMAS_AUDIO, FIRMAS_IMAGEN, magic_bytes_validos
from soporte_store import ESTADOS_VALIDOS as SOPORTE_ESTADOS_VALIDOS
from soporte_store import MAX_ADJUNTOS_POR_TICKET, TicketStore

import audio_sin_voz
import dictado_destinos
import tarjetas_abiertas
import services
from calendar_policy import CALENDAR_POLICY

REPLY_WAIT_MAX_S = float(os.environ.get("COPILOTO_REPLY_WAIT_MAX_S", "25"))
REPLY_WAIT_TICK_S = float(os.environ.get("COPILOTO_REPLY_WAIT_TICK_S", "0.25"))

AGENT_B_TASK_QUEUE = os.environ.get("AGENT_B_TASK_QUEUE", "agent-emprendedor")
DOMAIN = "emprendedor"
# SOP4/C1 — chat de soporte, worker + task_queue PROPIOS (mismo nombre de env que `worker_soporte.py`,
# nunca hardcodeado dos veces). `route_inbound` es agnóstico del dominio (`inbound_router.py`): un
# `task_queue`/`domain` distintos alcanzan, no hace falta un router nuevo.
SOPORTE_TASK_QUEUE = os.environ.get("SOPORTE_TASK_QUEUE", "agent-soporte")
_log = logging.getLogger("copiloto.web")

# MercadoPago refresh (Task 9): el token OAuth del vendedor dura 180 días REALES (contrato MP, no un valor
# desacoplado -- M1 dejó `expires_at` absoluto a partir de ese vencimiento). El intervalo de refresh se ancla
# a ese vencimiento CON COLCHÓN (150d < 180d) para que el token nunca llegue a expirar entre ciclos, incluso si
# un ciclo se demora. MAX_REFRESH_CYCLES acota el history del workflow antes del `continue_as_new` (loop
# indefinido sin inflar el history, ver `mp_refresh_workflow.py`).
REFRESH_INTERVAL_SECONDS = float(os.environ.get("MP_REFRESH_INTERVAL_SECONDS", 150 * 24 * 3600))
MAX_REFRESH_CYCLES = int(os.environ.get("MP_REFRESH_MAX_CYCLES", 20))

# Cap de tamaño del audio de /chat/audio (review HIGH-1): el front-door es COMPARTIDO por TODAS las
# tenants (CX33 8GB); un upload gigante de una tenant autenticada = OOM para todas. 25 MB = límite
# real de Groq Whisper (un archivo mayor lo rechazaría igual). Parametrizable.
MAX_AUDIO_BYTES = int(os.environ.get("MAX_AUDIO_BYTES", 25 * 1024 * 1024))
# K-10: formularios que pueden dictar. UNA sola definición (`dictado_destinos`): la lee `POST /transcribir`
# (contexto) y el parser de `kind="dictado:<destino>"` de `POST /chat`; reexportada acá por compatibilidad.
CONTEXTOS_TRANSCRIBIR = dictado_destinos.CONTEXTOS_TRANSCRIBIR

# Mismo criterio que MAX_AUDIO_BYTES: cap ANTES de cargar en RAM en el front-door compartido.
# 10 MB alcanza de sobra para una foto de celular de un ticket (contrato POST /chat/foto §1).
MAX_IMAGEN_BYTES = int(os.environ.get("MAX_IMAGEN_BYTES", 10 * 1024 * 1024))

# Adjuntos de soporte (PROTO4DEPS §4): el blob se guarda en la base (bytea), no en disco ni en un bucket,
# así que el techo es MÁS bajo que el de `/chat/foto` (que sólo lo procesa en RAM y lo descarta). 5 MB
# alcanza para una captura de pantalla o una foto comprimida; por ticket hay además un tope de cantidad
# (`soporte_store.MAX_ADJUNTOS_POR_TICKET`). Parametrizable.
MAX_ADJUNTO_BYTES = int(os.environ.get("MAX_ADJUNTO_BYTES", 5 * 1024 * 1024))

# Contrato BETA1a-feedback-endpoint §1: 2000 caracteres alcanza de sobra para feedback in-app
# (no es un campo de texto libre extenso como una nota de voz larga transcripta).
MAX_FEEDBACK_TEXTO = 2000

# Un copiloto es UNA conversación siempre viva, no una charla que se cierra a cada rato: la sesión es
# efectivamente PERMANENTE. El history de Temporal lo acota el continue-as-new del ConversationWorkflow (se
# renueva sin resetear el buffer), NO el idle-timeout. Éste queda LARGO (7 días) solo como reap de sesiones
# ABANDONADAS — invisible al uso activo. Parametrizable (cero hardcoding). El workflow usa su default (30 min)
# si esta key no viaja, así que apps tipo bot-de-turnos no se ven afectadas.
COPILOTO_IDLE_TIMEOUT_S = int(os.environ.get("COPILOTO_IDLE_TIMEOUT_SECONDS", 7 * 24 * 3600))

# Motor del agente: 'dispatch' (intent→1 acción, legacy byte-identical) | 'react' (loop tool-calling,
# tareas concatenadas). Flag de ROLLOUT por env — default 'dispatch' (comportamiento actual): el código react
# se despliega SIN activarse; se prende seteando COPILOTO_ENGINE_MODE=react en el env del worker/web y se apaga
# al instante volviendo a 'dispatch' (rollback sin re-deploy). Afecta sesiones NUEVAS; las permanentes vivas
# migran al renovarse (continue-as-new arrastra el engine_mode con que arrancaron).
COPILOTO_ENGINE_MODE = os.environ.get("COPILOTO_ENGINE_MODE", "dispatch")


def make_start_refresh(temporal_client, *, task_queue: str = AGENT_B_TASK_QUEUE,
                       refresh_interval_seconds: float = REFRESH_INTERVAL_SECONDS,
                       max_cycles: int = MAX_REFRESH_CYCLES) -> Callable:
    """Fábrica de `start_refresh` (hook de `create_mp_app`, Task 9): arranca el `MpRefreshWorkflow` durable
    para UN (cliente_id, seller_user_id) al conectar MercadoPago. `id` determinístico por ese par +
    `id_conflict_policy=USE_EXISTING` -> IDEMPOTENTE (reconectar/re-callback del MISMO seller reusa el loop ya
    corriendo, nunca arranca uno duplicado; spec §Task 9, patrón start-or-signal de `inbound_router.py`).
    `temporal_client` inyectado desde el composition root (Task 11) -- cero hardcoding, testeable con un fake."""

    async def start_refresh(cliente_id: str, seller_user_id: str) -> None:
        await temporal_client.start_workflow(
            MpRefreshWorkflow.run,
            args=[cliente_id, seller_user_id, refresh_interval_seconds, max_cycles],
            id=f"mp-refresh-{cliente_id}-{seller_user_id}",
            task_queue=task_queue,
            id_conflict_policy=WorkflowIDConflictPolicy.USE_EXISTING,
        )

    return start_refresh


#: Máximo que el alta le dedica a crear las tareas programadas. Corre después de responder: si
#: Temporal no contesta, se registra y la publicación siguiente las crea.
TIMEOUT_ASEGURAR_TAREAS_S = 10.0


def make_asegurar_tareas(temporal_client, *, task_queue: str = AGENT_B_TASK_QUEUE) -> Callable:
    """Fábrica de `asegurar_tareas` (alta): crea las tareas programadas de UNA cuenta.

    Nunca lanza: el alta ya respondió y un fallo acá no la puede deshacer. Queda en el log con la cuenta.
    """

    async def asegurar_tareas(cliente_id: str) -> None:
        try:
            await asyncio.wait_for(
                _asegurar_tareas_del_tenant(temporal_client, cliente_id, task_queue=task_queue),
                TIMEOUT_ASEGURAR_TAREAS_S)
        except Exception as exc:  # noqa: BLE001
            from log_estructurado import log_error
            log_error(exc, workflow="asegurar_tareas", cliente_id=cliente_id)

    return asegurar_tareas


def make_start_onboarding(temporal_client, *, task_queue: str = AGENT_B_TASK_QUEUE) -> Callable:
    """Fábrica de `start_onboarding` (hook de `create_afip_app`): arranca el alta ARCA durable.

    `id` determinístico por (cliente_id, cuit, ambiente) + `FAIL` → nunca hay dos altas a la vez: si el
    usuario toca dos veces "Conectar" mientras el RPA todavía corre, sube `WorkflowAlreadyStartedError` y
    `afip_web` sigue el alta en curso. Mismo patrón que `make_iniciar_factura`.

    El AMBIENTE forma parte del id a propósito: son altas distintas (certificados distintos). Sin él,
    vincular producción mientras un alta de homologación sigue viva se engancharía a esa —y el usuario
    vería "conectado" sin tener credencial de producción.
    """

    async def start_onboarding(cliente_id: str, cuit: str, handle: str,
                               ambiente: str = "dev") -> str:
        wf_id = _wf_id_onboarding(cliente_id, cuit, ambiente)
        await temporal_client.start_workflow(
            "AfipOnboardingWorkflow",
            args=[cliente_id, cuit, handle, ambiente],
            id=wf_id,
            task_queue=task_queue,
            id_conflict_policy=WorkflowIDConflictPolicy.FAIL,
        )
        return wf_id

    return start_onboarding


# Cuando el workflow murió sin dejar dicho por qué (timeout, terminate, o una excepción anterior al
# try/except). Nombrar la interrupción es mejor que dejar al usuario esperando: puede reintentar.
_MOTIVO_ALTA_INTERRUMPIDA = ("La vinculación con ARCA se interrumpió. Podés volver a intentarla.")

# SM-N55: el servidor de workflows no contestó. NO es un `paso` del alta: la app lo tiene que distinguir de
# «dando_de_alta» (que sí es «está tardando») y de `None` (nunca hubo alta).
PASO_CONSULTA_NO_DISPONIBLE = "consulta_no_disponible"
_MOTIVO_CONSULTA_NO_DISPONIBLE = "No pudimos consultar el estado de tu vinculación ahora. Reintentá en unos segundos."


def _wf_id_onboarding(cliente_id: str, cuit: str, ambiente: str = "dev") -> str:
    """Un alta por (tenant, CUIT, ambiente). `dev` conserva el id histórico —sin sufijo— para no
    perder de vista las altas que ya corrieron antes de que el ambiente existiera."""
    base = f"afip-onboarding-{cliente_id}-{cuit}"
    return base if ambiente == "dev" else f"{base}-{ambiente}"


def make_consultar_onboarding(temporal_client) -> Callable:
    """Fábrica de `consultar_onboarding`: lee el progreso REAL del alta por query del workflow.

    Es lo que le permite a Ajustes mostrar en qué paso está en vez de un "aguardá un momento" fijo —
    la diferencia concreta contra el competidor, que ante la pregunta del usuario repite el mismo
    mensaje (benchmark Facturitas §7).
    """

    async def _describir(cliente_id: str, cuit: str, ambiente: str):
        handle = temporal_client.get_workflow_handle(_wf_id_onboarding(cliente_id, cuit, ambiente))
        try:
            return await handle.describe(), handle
        except Exception as exc:  # noqa: BLE001
            if _no_existe(exc):
                return None   # nunca hubo alta en ese ambiente, o expiró la retención: no es un error
            raise

    async def consultar_onboarding(cliente_id: str, cuit: str) -> dict | None:
        # El STATUS primero, la query después. Es el orden que importa: el status es un hecho del
        # servidor, mientras que la query ejecuta código —replaya el history— y puede fallar
        # justamente en las ejecuciones rotas, que son las que hay que reportar. Preguntando al revés,
        # un alta muerta se veía como "sin información" en vez de como un fallo.
        try:
            # E1.49: hay un alta POR AMBIENTE y la que importa es la última que la persona inició. No se
            # deduce del certificado: en el primer alta todavía no hay, y con uno de homologación activo
            # se miraba esa mientras corría la de producción.
            altas = [a for a in await asyncio.gather(
                *(_describir(cliente_id, cuit, amb) for amb in AMBIENTES)) if a]
        except Exception as exc:  # noqa: BLE001
            # SM-N55: «no pude preguntar» (Temporal UNAVAILABLE, deadline) NO es «nunca hubo alta». Con
            # `None` la app seguía en «está tardando» —un estado legítimo del alta—, y un alta que no
            # se puede ni consultar se veía como una lenta: sin síntoma y sin una línea de log.
            from log_estructurado import log_error
            log_error(exc, workflow="consultar_onboarding", cliente_id=cliente_id,
                      extra={"costura": "onboarding_describe"})
            return {"paso": PASO_CONSULTA_NO_DISPONIBLE, "terminado": False, "ok": False,
                    "motivo": _MOTIVO_CONSULTA_NO_DISPONIBLE, "causa": "servicio", "accion": None,
                    "punto_venta": None, "ws_autorizados": []}
        if not altas:
            return None
        descripcion, handle = max(altas, key=lambda alta: alta[0].start_time)
        vivo = descripcion.status is None or descripcion.status.name == "RUNNING"

        try:
            progreso = await handle.query("progreso")
        except Exception:  # noqa: BLE001
            # La query puede fallar por un replay que el código actual ya no reproduce (cambió desde
            # que esa ejecución corrió). Que no se pueda leer el detalle NO es razón para callar que
            # el alta terminó: se reporta con lo que sí se sabe.
            progreso = None

        if progreso is None:
            return ({"paso": "dando_de_alta", "terminado": False, "ok": False, "motivo": None,
                     "causa": None, "accion": None, "punto_venta": None, "ws_autorizados": []} if vivo else
                    {"paso": "fallido", "terminado": True, "ok": False,
                     "motivo": _MOTIVO_ALTA_INTERRUMPIDA, "causa": "servicio", "accion": "clave",
                     "punto_venta": None, "ws_autorizados": []})

        # Una ejecución MUERTA sigue respondiendo queries: devuelve el último estado del replay. Si el
        # workflow murió por una excepción antes de marcarse como terminado, ese estado dice "en
        # curso" para siempre y la app polea indefinidamente — le pasó al operador el 2026-07-21,
        # cinco minutos frente a un alta muerta en cinco segundos.
        #
        # Por eso el estado NO se cree lo que el workflow dice de sí mismo cuando el status lo
        # contradice. Cubre además timeout, terminate y cancel, que el try/except del workflow no
        # puede atrapar: honesto por construcción, no por que cada camino de error se acuerde.
        if not vivo and not progreso.get("terminado"):
            # Cortado al comprobar, lo creado ya está guardado: no hace falta la clave.
            accion = "comprobar" if progreso.get("paso") == "verificando" else "clave"
            progreso = {**progreso, "paso": "fallido", "terminado": True, "ok": False, "accion": accion,
                        "motivo": progreso.get("motivo") or _MOTIVO_ALTA_INTERRUMPIDA,
                        "causa": progreso.get("causa") or "servicio"}
        return progreso

    return consultar_onboarding


def _wf_id_factura(cliente_id: str, factura_id: str) -> str:
    """El id que ve el front NO es el workflow_id: se reconstruye con el `cliente_id` autenticado.

    Si el front pasara el workflow_id completo, un tenant podría operar la factura de otro con sólo
    adivinar o filtrar el id. Acá el prefijo sale SIEMPRE del token, nunca del request.
    """
    return f"factura-{cliente_id}-{factura_id}"


def _wf_id_anulacion(cliente_id: str, anulacion_id: str) -> str:
    return f"anulacion-{cliente_id}-{anulacion_id}"


def make_iniciar_factura(temporal_client, *, task_queue: str = AGENT_B_TASK_QUEUE) -> Callable:
    """Abre un borrador durable y devuelve su id público.

    **FACTID** (`memoria/` — spike idempotencia facturación): sin `idem_key` del cliente, `factura_id`
    era `uuid.uuid4()` — DISTINTO en cada llamada — y `USE_EXISTING` no protege nada contra un id que
    nunca puede repetirse. Dos toques reales (doble click, reintento de red, dos pestañas) arrancaban
    DOS workflows y emitían DOS facturas AFIP con CAE real. Con `idem_key` (opcional, retrocompatible:
    ausente = comportamiento viejo sin cambios), `factura_id` se deriva DETERMINÍSTICAMENTE de esa
    clave y la política pasa a **FAIL** — mismo patrón que `make_abrir_borrador_de_presupuesto`: el
    segundo toque con la misma clave no crea un workflow nuevo, adopta el que ya existe.
    """

    async def iniciar_factura(cliente_id: str, cuit: str, idem_key: str | None = None) -> str:
        if idem_key:
            factura_id = f"idem-{hashlib.sha256(idem_key.encode()).hexdigest()[:32]}"
            try:
                await temporal_client.start_workflow(
                    "FacturaWorkflow",
                    args=[cliente_id, cuit, factura_id],
                    id=_wf_id_factura(cliente_id, factura_id),
                    task_queue=task_queue,
                    id_conflict_policy=WorkflowIDConflictPolicy.FAIL,
                )
            except WorkflowAlreadyStartedError:
                pass  # ya había un borrador con esta idem_key: se reusa (mismo factura_id, abajo)
            return factura_id

        factura_id = uuid.uuid4().hex
        await temporal_client.start_workflow(
            "FacturaWorkflow",
            args=[cliente_id, cuit, factura_id],
            id=_wf_id_factura(cliente_id, factura_id),
            task_queue=task_queue,
            id_conflict_policy=WorkflowIDConflictPolicy.USE_EXISTING,
        )
        return factura_id

    return iniciar_factura


def make_abrir_borrador_de_presupuesto(temporal_client, *,
                                       task_queue: str = AGENT_B_TASK_QUEUE) -> Callable:
    """Abre el borrador de un presupuesto con `factura_id` DETERMINÍSTICO. `True` si lo abrió esta
    llamada; `False` si ya había uno corriendo y hay que reusarlo.

    Difiere de `make_iniciar_factura` en las dos cosas que importan acá: el id lo pone el llamador
    (deriva del presupuesto) y la política de conflicto es **FAIL**, no USE_EXISTING, que devolvería un
    handle indistinguible de uno recién creado. `contenido` (cliente e ítems) viaja en el arranque: un
    borrador abierto está cargado entero, y reusar el que ya corre no le agrega ni le pisa nada.

    El `WorkflowAlreadyStartedError` es la única señal atómica de "ya existía": la da el servidor al
    rechazar el arranque, sin ventana entre consultar y crear.
    """

    async def abrir_borrador(cliente_id: str, cuit: str, factura_id: str,
                             contenido: dict | None = None) -> bool:
        try:
            await temporal_client.start_workflow(
                "FacturaWorkflow",
                args=[cliente_id, cuit, factura_id, *([] if contenido is None else [contenido])],
                id=_wf_id_factura(cliente_id, factura_id),
                task_queue=task_queue,
                id_conflict_policy=WorkflowIDConflictPolicy.FAIL,
            )
            return True
        except WorkflowAlreadyStartedError:
            return False

    return abrir_borrador


def _no_existe(exc: BaseException) -> bool:
    """¿El workflow no existe, o es que no pudimos preguntar?

    **La distinción no es cosmética.** Un `except Exception: return None` convierte los dos casos en
    un 404 "no encontrada", y 404 es una respuesta *definitiva*: el cliente deja de reintentar y le
    dice al usuario que su factura no existe. Si lo que pasó fue que Temporal estaba caído un
    instante, esa factura existe, se está emitiendo, y acabamos de mentir de la peor forma posible —
    con una respuesta que nadie va a volver a consultar.

    Sólo `NOT_FOUND` significa "no existe". Todo lo demás —red, deadline, cluster caído, un fallo de
    replay que rompe la query— es "no pude preguntar", y eso es un 503 que invita a reintentar. Ante
    la duda se elige el 503: equivocarse hacia "volvé a intentar" es recuperable; hacia "no existe",
    no.
    """
    from temporalio.service import RPCError, RPCStatusCode
    return isinstance(exc, RPCError) and exc.status == RPCStatusCode.NOT_FOUND


async def _estado_de_workflow(handle, que: str) -> dict | None:
    """Query de estado con el 404 y el 503 separados. `que` es sólo para el mensaje y el log."""
    try:
        return await handle.query("estado")
    except Exception as exc:  # noqa: BLE001
        if _no_existe(exc):
            return None
        _log.error("no se pudo leer el estado de %s (%s): %s", que, type(exc).__name__, exc)
        raise HTTPException(503, detail=f"estado de {que} no disponible: reintentá en unos segundos")


def make_consultar_factura(temporal_client) -> Callable:
    async def consultar_factura(cliente_id: str, factura_id: str) -> dict | None:
        handle = temporal_client.get_workflow_handle(_wf_id_factura(cliente_id, factura_id))
        return await _estado_de_workflow(handle, "la factura")

    return consultar_factura


# Cada «Nueva factura» que se abre y se deja es un workflow abierto: hay que mirar más de los que se muestran.
TOPE_FACTURAS_ABIERTAS = 100
TOPE_FACTURAS_VENCIDAS = 20
# Lo que Temporal guarda una ejecución cerrada en el servidor.
VENTANA_VENCIDAS = timedelta(hours=24)
# La app espera 20 segundos: lo que no se leyó antes de esto se cuenta en `sin_leer`.
_TOPE_LISTAR, _TOPE_LECTURA_PENDIENTE, _TOPE_LEER_TODAS = (timedelta(seconds=n) for n in (4, 4, 8))
# Las formas del id de una factura. El prefijo solo no alcanza: el de la cuenta `a` también abre los ids de `a-2`.
_FACTURA_ID = re.compile(r"[0-9a-f]{32}|idem-[0-9a-f]{32}|presu-\d+(?:-r\d+)?|dictado-.+")


def _pendiente(factura_id: str, e: dict) -> dict | None:
    """La fila de una factura sin emitir; `None` si ya salió, se canceló o no tiene nada cargado."""
    if e["terminado"]:
        situacion = "vencida" if e["motivo_codigo"] == MOTIVO_CODIGO_VENCIDO else None
    elif e["estado"] == "emitiendo":
        situacion = "emitiendo"
    elif not e.get("vence") and e["contexto_cargado"]:
        situacion = None                # de las viejas, que no vencen; mientras carga, todavía no lo tiene
    else:
        situacion = "no_salio" if e["aviso_no_salio"] else "sin_terminar"
    if situacion is None or not (e["items"] or e["receptor"] or e["datos_venta"]):
        return None
    return {"factura_id": factura_id, "situacion": situacion, "cliente": (e["receptor"] or {}).get("nombre") or None,
            # Sin cliente todavía no hay total: 0 sería falso.
            "total": e["total"] if Decimal(e["total"]) else None,
            "aviso": e["aviso_no_salio"], "vence": e.get("vence")}


def make_listar_facturas_pendientes(temporal_client) -> Callable:
    """Las facturas de la cuenta que se cargaron y no salieron. Se le pregunta a Temporal, que es donde viven.

    Sólo lee: ninguna sale por estar acá. `sin_leer` cuenta las que no se pudieron consultar: la pantalla lo dice."""
    async def listar(cliente_id: str) -> dict:
        if not _CLIENTE_ID_OK.fullmatch(cliente_id):
            raise HTTPException(status_code=400, detail="cliente_id inválido")
        prefijo = _wf_id_factura(cliente_id, "")
        de_la_cuenta = f"WorkflowType='FacturaWorkflow' AND WorkflowId STARTS_WITH '{prefijo}'"
        desde = (datetime.now(timezone.utc) - VENTANA_VENCIDAS).strftime("%Y-%m-%dT%H:%M:%SZ")
        vivas = int(min(VENTANA_VIDA_BORRADOR, VENTANA_SIN_SALIR).total_seconds())

        async def ids(filtro: str, tope: int) -> list[str]:
            return [e.id async for e in temporal_client.list_workflows(
                f"{de_la_cuenta} AND {filtro}", limit=tope + 1, page_size=tope + 1, rpc_timeout=_TOPE_LISTAR)]

        try:
            # Una vencida estuvo abierta por lo menos la ventana entera: así no se leen todas las emitidas del día.
            abiertas, vencidas = await asyncio.gather(
                ids("ExecutionStatus='Running'", TOPE_FACTURAS_ABIERTAS),
                ids(f"ExecutionStatus='Completed' AND CloseTime > '{desde}' AND ExecutionDuration >= '{vivas}s'",
                    TOPE_FACTURAS_VENCIDAS))
        except Exception as exc:  # noqa: BLE001
            _log.error("no se pudieron listar las facturas pendientes (%s): %s", type(exc).__name__, exc)
            raise HTTPException(503, detail="no pudimos leer tus facturas pendientes: reintentá en unos segundos")
        hay_mas = len(abiertas) > TOPE_FACTURAS_ABIERTAS or len(vencidas) > TOPE_FACTURAS_VENCIDAS
        turno = asyncio.Semaphore(10)

        async def leer(wf_id: str):
            async with turno:
                try:
                    estado = await temporal_client.get_workflow_handle(wf_id).query(
                        "estado", rpc_timeout=_TOPE_LECTURA_PENDIENTE)
                except Exception as exc:  # noqa: BLE001
                    if _no_existe(exc):
                        return None
                    _log.error("no se pudo leer una factura pendiente (%s): %s", type(exc).__name__, exc)
                    return False
                return _pendiente(wf_id[len(prefijo):], estado)

        propias = [i for i in dict.fromkeys([*abiertas[:TOPE_FACTURAS_ABIERTAS], *vencidas[:TOPE_FACTURAS_VENCIDAS]])
                   if _FACTURA_ID.fullmatch(i[len(prefijo):])]
        if not propias:
            return {"facturas": [], "sin_leer": 0, "hay_mas": hay_mas}
        lecturas = [asyncio.create_task(leer(i)) for i in propias]
        _, tarde = await asyncio.wait(lecturas, timeout=_TOPE_LEER_TODAS.total_seconds())
        for t in tarde:
            t.cancel()
        leidas = [False if t in tarde else t.result() for t in lecturas]
        return {"facturas": [f for f in leidas if f], "sin_leer": sum(f is False for f in leidas), "hay_mas": hay_mas}

    return listar


async def _confirmar_por_update(handle, args: list, que: str) -> dict:
    """Confirma vía Workflow Update y devuelve el resultado REAL, no un acuse de recibo.

    Un signal es fire-and-forget: el endpoint contestaba `{"ok": true}` con el token vencido igual que
    con el válido. Un update devuelve lo que el handler decidió. Verificado contra el cluster del VPS
    (Temporal 1.29.7) antes de escribir esto: el update viaja, el rechazo vuelve, y un signal y un
    update pueden compartir nombre de wire — por eso el signal sigue existiendo para los clientes
    viejos y las ejecuciones en vuelo.
    """
    try:
        return await handle.execute_update("confirmar", *args)
    except Exception as exc:  # noqa: BLE001
        if _no_existe(exc):
            raise HTTPException(404, detail=f"{que} no encontrada") from exc
        _log.error("no se pudo confirmar %s (%s): %s", que, type(exc).__name__, exc)
        raise HTTPException(503, detail=f"no se pudo confirmar {que}: reintentá en unos segundos")


async def _rechazo_por_workflow_cerrado(handle, que: str, accion: str) -> dict | None:
    """Un update sobre un workflow YA CERRADO contesta NOT_FOUND — igual que si nunca hubiera existido.

    SM-H2: sin esto, `confirmar` sobre una factura cancelada daba un 404 «no encontrada», que la app no
    puede distinguir de un id inventado, y una factura ya emitida tampoco se distinguía de ninguna de
    las dos. La query SÍ responde sobre un workflow cerrado, así que se pregunta el estado real:

    · `cancelada` → `factura_cancelada` · `emitida`/`entregada` → `factura_ya_emitida` (rechazos, 409).
    · cualquier otro final → no se afirma que salió: una rechazada va con su motivo y su código.
    · la query también dice NOT_FOUND → de verdad no existe: devuelve `None` y el llamador da el 404.

    El cliente_id va dentro del id del workflow (`_wf_id_factura`), así que una factura de otro tenant
    nunca llega a este camino con datos: el handle apunta a un id que no existe para quien pregunta.
    """
    estado = await _estado_de_workflow(handle, que)
    if estado is None:
        return None
    if estado.get("estado") == "cancelada":
        if accion == "confirmar":
            return {"aceptado": False, "motivo": f"{que} ya fue cancelada",
                    "motivo_codigo": MOTIVO_CODIGO_CANCELADA}
        return {"aceptado": True, "motivo": None, "motivo_codigo": None}  # cancelar de nuevo: idempotente
    if estado.get("estado") not in ("emitida", "entregada"):
        # Sólo una rechazada escribe su motivo al terminar: en las demás, el que haya quedado es de la carga.
        propio = estado if estado.get("estado") == "rechazada" else {}
        return {"aceptado": False,
                "motivo": propio.get("motivo") or f"{que} se cerró sin terminar: fijate si salió antes de repetirla",
                "motivo_codigo": propio.get("motivo_codigo") or "emision_sin_confirmar"}
    return {"aceptado": False,
            "motivo": f"{que} ya se emitió: no se puede " + ("confirmar de nuevo" if accion == "confirmar"
                                                             else "cancelar"),
            "motivo_codigo": MOTIVO_CODIGO_YA_EMITIDA}


def make_confirmar_factura(temporal_client) -> Callable:
    async def confirmar_factura(cliente_id: str, factura_id: str, token: str) -> dict:
        handle = temporal_client.get_workflow_handle(_wf_id_factura(cliente_id, factura_id))
        try:
            return await _confirmar_por_update(handle, [token], "la factura")
        except HTTPException as exc:
            if exc.status_code != 404:
                raise
            rechazo = await _rechazo_por_workflow_cerrado(handle, "la factura", "confirmar")
            if rechazo is None:
                raise
            return rechazo

    return confirmar_factura


def make_cancelar_factura(temporal_client) -> Callable:
    """Cancela por Workflow Update y devuelve si VALIÓ — el botón y la herramienta del agente comparten
    esta función, o sea la misma señal del mismo workflow (SM-H2: «no una segunda vía»).

    Idempotente: cancelar una factura ya cancelada contesta `aceptado` (un toque repetido o un reintento
    no puede dar error). Sobre una emitida contesta rechazo `factura_ya_emitida`."""
    async def cancelar_factura(cliente_id: str, factura_id: str) -> dict:
        handle = temporal_client.get_workflow_handle(_wf_id_factura(cliente_id, factura_id))
        try:
            return await handle.execute_update("cancelar")
        except Exception as exc:  # noqa: BLE001
            if not _no_existe(exc):
                _log.error("no se pudo cancelar la factura (%s): %s", type(exc).__name__, exc)
                raise HTTPException(503, detail="no se pudo cancelar la factura: reintentá en unos segundos")
            rechazo = await _rechazo_por_workflow_cerrado(handle, "la factura", "cancelar")
            if rechazo is None:
                raise HTTPException(404, detail="la factura no encontrada") from exc
            return rechazo

    return cancelar_factura


def make_confirmar_anulacion(temporal_client) -> Callable:
    async def confirmar_anulacion(cliente_id: str, anulacion_id: str) -> dict:
        handle = temporal_client.get_workflow_handle(_wf_id_anulacion(cliente_id, anulacion_id))
        return await _confirmar_por_update(handle, [], "la anulación")

    return confirmar_anulacion


def make_signal_factura(temporal_client) -> Callable:
    async def signal_factura(cliente_id: str, factura_id: str, nombre: str, payload) -> None:
        handle = temporal_client.get_workflow_handle(_wf_id_factura(cliente_id, factura_id))
        try:
            await handle.signal(nombre, payload) if payload is not None else await handle.signal(nombre)
        except Exception as exc:
            if _no_existe(exc):       # de otra cuenta, inexistente o ya terminada
                raise HTTPException(404, detail="Esa factura no está abierta.") from exc
            raise

    return signal_factura


# Hito 9 — turno 2 de un dictado incompleto tiene que encontrar el borrador del turno 1 SIN que el
# LLM cargue el id (`hallazgo_..._SS0` pieza 2). Constante con nombre, no literal en la query (pedido
# explícito de planificación al contestar el fork del turno-2).
VENTANA_DICTADO_ABIERTO = timedelta(minutes=15)
_CLIENTE_ID_OK = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def make_buscar_borrador_dictado_abierto(temporal_client, *,
                                         ventana: timedelta | None = None) -> Callable:
    """Encuentra el `FacturaWorkflow` de origen VOZ que sigue abierto para este `cliente_id`, si hay
    uno — Visibility de Temporal, no una tabla nueva: *"no puede desincronizarse de Temporal porque
    ES Temporal"* (respuesta de planificación, `respuesta_planificacion-a-backend_arranca-por-
    visibility-acotada-por-StartTime`). Sin match, `emitir_factura` abre un borrador nuevo (su propio
    fallback) — nunca produce un CAE de más, como mucho un borrador huérfano.

    Acotado por `StartTime` (`VENTANA_DICTADO_ABIERTO`, 15 min) para continuar un dictado; y desde BL-B2
    el propio `FacturaWorkflow` expira a las 24 h sin confirmar (`VENTANA_VIDA_BORRADOR`, con
    `workflow.patched`): un dictado abandonado termina CANCELADA `dictado_vencido` y el link directo ya
    no lo reanuda (Temporal contesta NOT_FOUND al update sobre un workflow cerrado → 404).
    """
    async def buscar(cliente_id: str) -> str | None:
        # `cliente_id` hoy es un UUID server-side (`resolve_cliente_id`), pero la query de Visibility
        # no toma parámetros -- construye el string directo. Validar acá corta la dependencia con ESE
        # hecho remoto: si `cliente_id` mañana pasa a ser un slug legible, esta línea no se vuelve
        # cross-tenant en silencio (hallazgo de planificación, `la-query-de-visibility-se-blinda`).
        if not _CLIENTE_ID_OK.fullmatch(cliente_id):
            raise HTTPException(status_code=400, detail="cliente_id inválido")
        desde = (datetime.now(timezone.utc) - (ventana or VENTANA_DICTADO_ABIERTO)).strftime(
            "%Y-%m-%dT%H:%M:%SZ")
        prefijo = _wf_id_factura(cliente_id, "dictado-")
        query = (f"WorkflowType='FacturaWorkflow' AND WorkflowId STARTS_WITH '{prefijo}' "
                f"AND ExecutionStatus='Running' AND StartTime > '{desde}'")
        # `list_workflows` NO es coroutine (a diferencia de start_workflow/signal/query) — devuelve el
        # iterador directo. Verificado contra el Temporal real del VPS (v1.29.7): un `await` acá
        # tira `TypeError: object WorkflowExecutionAsyncIterator can't be used in 'await' expression`.
        async for ejecucion in temporal_client.list_workflows(query):
            return ejecucion.id[len(f"factura-{cliente_id}-"):]
        return None

    return buscar


def make_iniciar_anulacion(temporal_client, *, task_queue: str = AGENT_B_TASK_QUEUE) -> Callable:
    async def iniciar_anulacion(cliente_id: str, cuit: str, tipo_cbte: int, punto_venta: int,
                                nro: int) -> str:
        # id determinístico por comprobante: dos toques de "anular" sobre la misma factura se enganchan
        # a la misma anulación en curso, no emiten dos notas de crédito.
        anulacion_id = f"{cuit}-{tipo_cbte}-{punto_venta}-{nro}"
        await temporal_client.start_workflow(
            "AnulacionWorkflow",
            args=[cliente_id, cuit, tipo_cbte, punto_venta, nro, f"nc-{anulacion_id}"],
            id=_wf_id_anulacion(cliente_id, anulacion_id),
            task_queue=task_queue,
            id_conflict_policy=WorkflowIDConflictPolicy.USE_EXISTING,
        )
        return anulacion_id

    return iniciar_anulacion


def make_consultar_anulacion(temporal_client) -> Callable:
    async def consultar_anulacion(cliente_id: str, anulacion_id: str) -> dict | None:
        handle = temporal_client.get_workflow_handle(_wf_id_anulacion(cliente_id, anulacion_id))
        return await _estado_de_workflow(handle, "la anulación")

    return consultar_anulacion


def make_signal_anulacion(temporal_client) -> Callable:
    async def signal_anulacion(cliente_id: str, anulacion_id: str, nombre: str, payload) -> None:
        handle = temporal_client.get_workflow_handle(_wf_id_anulacion(cliente_id, anulacion_id))
        # B3/C8 (lote higiene, 2026-08-12): descartaba `payload` -- alineado con el gemelo sano
        # `make_signal_factura`, arriba. Hoy ningún caller manda `payload` no-`None` (sin síntoma
        # observable todavía), pero era una bomba armada esperando el primero que sí lo hiciera.
        await handle.signal(nombre, payload) if payload is not None else await handle.signal(nombre)

    return signal_anulacion


def _composio_valid_toolkits() -> frozenset[str]:
    """Toolkits Composio que el usuario puede CONECTAR, DERIVADOS de la policy real: `CALENDAR_POLICY` más los
    módulos de `services/` con acciones (`services.connectable_policy()`). Sin lista literal que pueda driftear.
    Un servicio es conectable si tiene `TOOLS` **o** está en `ARCHIVADO_SLUGS`: Drive SÍ aparece (SM-Z1, `63b50b8a`)
    porque archiva facturas aunque el agente no tenga tools de Drive. Lo exige `test_catalog_route.py`; si algún
    día este docstring y ese test discrepan, manda el test. Lo que no es conectable no acepta `/composio/connect`.
    El worker sigue usando `services.merged_policy()` completo para no romper el archivado de facturas."""
    return toolkits_conectables()      # SM-N18: UNA definición, compartida con el aviso de conexión caída


def _composio_known_toolkits() -> frozenset[str]:
    """Toolkits que el sistema CONOCE, conectables o no: la unión completa de policies. Sólo para REVOCAR.
    Si un servicio deja de ofrecerse, un tenant puede conservar una conexión suya; tiene que poder
    desconectarla, o quedaría atada a una conexión que no puede soltar."""
    return frozenset(CALENDAR_POLICY) | frozenset(services.merged_policy())


def _spa_static_dir() -> Path:
    """Dir del build del cliente PWA (Vite `dist`), servido mismo-origen por el front-door (sin CORS).
    Parametrizable (`COPILOTO_WEB_STATIC_DIR`, cero hardcoding); default relativo al repo
    (`apps/copiloto-web/dist`, que produce `deploy/copiloto/sync-web.sh` en el VPS)."""
    env = os.environ.get("COPILOTO_WEB_STATIC_DIR")
    return Path(env) if env else Path(__file__).resolve().parents[2] / "apps/copiloto-web/dist"


def _mount_spa(app: FastAPI, static_dir: Path | None = None) -> bool:
    """Monta la PWA build mismo-origen SOLO si ya existe (`index.html`). Import-safe: sin build, el
    front-door queda API-only (no rompe -- el spike de serving lo activa cuando el build llega).

    Se llama DESPUÉS de todas las rutas de API + el router de MP: las rutas explícitas se registran
    primero -> Starlette las matchea primero; el catch-all GET solo atrapa lo NO matcheado (las rutas
    de cliente de la SPA, ej. /login, /conexiones) y devuelve `index.html` (routing client-side).
    Los assets reales (js/css bajo /assets, más manifest/iconos/sw en la raíz) se sirven tal cual."""
    d = static_dir or _spa_static_dir()
    index = d / "index.html"
    if not index.is_file():
        return False
    assets = d / "assets"
    if assets.is_dir():
        app.mount("/assets", StaticFiles(directory=str(assets)), name="assets")

    # El "app shell" + los archivos del service worker se sirven SIEMPRE con no-cache: así el navegador
    # revalida el SW y el index en cada carga y un redeploy llega sin caché stale. Los assets con hash
    # de contenido (/assets/*, servidos por StaticFiles arriba) no necesitan esto -- su nombre cambia
    # con el contenido, el navegador puede cachearlos fuerte sin riesgo de servir algo viejo.
    no_cache = {"Cache-Control": "no-cache, no-store, must-revalidate"}
    shell_files = {"index.html", "sw.js", "registerSW.js", "manifest.webmanifest"}

    @app.get("/{full_path:path}", include_in_schema=False)
    def spa(full_path: str) -> FileResponse:
        candidate = d / full_path
        if full_path and candidate.is_file() and candidate.resolve().is_relative_to(d.resolve()):
            is_shell = candidate.name in shell_files or candidate.name.startswith("workbox-")
            return FileResponse(str(candidate), headers=no_cache if is_shell else None)
        return FileResponse(str(index), headers=no_cache)  # fallback SPA (client-side routing)

    return True


class ChatIn(BaseModel):
    session_id: str
    text: str
    kind: str = "text"
    # Tarjetas en pantalla sin guardar. `Any` a propósito: un extra roto NUNCA rechaza el mensaje; lo valida
    # `tarjetas_abiertas.limpiar`.
    tarjetas: Any = None


class ChatSoporteIn(BaseModel):
    session_id: str
    text: str
    funcion: str   # 'soporte_tecnico' | 'como_uso_la_app' -- ver soporte_store.CANALES_VALIDOS
    kind: str = "text"


class FeedbackIn(BaseModel):
    texto: str
    contexto: str | None = None


def _filename_for_content_type(content_type: str) -> str:
    """Deriva el filename (`audio.<ext>`) del Content-Type MIME real que sube el browser
    (`audio/webm`, `audio/ogg`, `audio/mp4`, ...) -- Groq valida el formato por la EXTENSIÓN del
    filename del multipart, no por el Content-Type (ver docstring de `GroqSTT`, spike S4/Motor C)."""
    subtype = (content_type or "audio/ogg").split(";")[0].split("/")[-1] or "ogg"
    return f"audio.{subtype}"


def _default_transcribe(audio_bytes: bytes, content_type: str) -> str:
    """Transcriber por default de `/chat/audio` (voz-backend): `build_stt()` (Groq, con OpenRouter de respaldo si hay key). Se construye ACÁ
    DENTRO -- recién se instancia/usa cuando `/chat/audio` recibe un request real, nunca al armar
    la app (import-safety, mismo criterio que `serve.py`). Si falta `GROQ_API_KEY` en el env,
    `GroqSTT.transcribe` levanta `RuntimeError` explícito (ver stt.py); la ruta lo traduce a 503
    sin romper el resto del front-door (texto por `/chat` sigue andando igual).

    Defensa B (2026-11-05): ANTES de pagar el STT se descarta el audio sin voz (silencio / ruido estacionario)
    devolviendo `""`, que todos los llamadores ya traducen a 422 «no se entendió el audio». Whisper alucina
    «Gracias.» ante silencio puro (medido 6/6 en prod): ver `audio_sin_voz`. La defensa A vive en `stt.py`."""
    if not audio_sin_voz.hay_voz(audio_bytes, content_type or ""):
        return ""
    return build_stt().transcribe(audio_bytes, filename=_filename_for_content_type(content_type),
                                content_type=content_type or "audio/ogg")


def _default_extraer_ticket(imagen_bytes: bytes, content_type: str) -> dict:
    """Extractor por default de `/chat/foto` (Gastos Fase 2 — OCR): `OpenAIVisionOCR` real, `gpt-4o`
    (spike `spikes/ocr-tickets/RESULT.md`: 4/4 vs 2/4 de `gpt-4o-mini` al mismo costo). Construido ACÁ
    DENTRO, mismo criterio import-safety que `_default_transcribe`: si falta `OPENAI_API_KEY`,
    `OpenAIVisionOCR.leer_ticket` levanta `RuntimeError` explícito recién al primer request real."""
    return OpenAIVisionOCR(categorias=_CATEGORIAS_GASTO).leer_ticket(
        imagen_bytes, content_type=content_type or "image/jpeg")


def _default_extraer_renglones(imagen_bytes: bytes, content_type: str) -> list[str]:
    """Segunda lectura de la foto: lo impreso, renglón por renglón. Mismo modelo que la primera."""
    return OpenAIVisionOCR().leer_renglones(imagen_bytes, content_type=content_type or "image/jpeg")


# La segunda lectura es un agregado: no puede romper el gasto ni demorarlo más que esto después de la
# primera. Como su hilo sigue vivo al vencer la espera, el lugar se libera recién cuando el hilo termina.
ESPERA_RENGLONES_S = 8.0
MAX_LECTURAS_RENGLONES = 3
_lugares_renglones = threading.BoundedSemaphore(MAX_LECTURAS_RENGLONES)
# Hilos propios: una lectura colgada no le quita lugar al resto de los `to_thread` del front-door.
_hilos_renglones = ThreadPoolExecutor(MAX_LECTURAS_RENGLONES, thread_name_prefix="renglones")


def _lanzar_renglones(extraer: Callable[[bytes, str], list], imagen_bytes: bytes,
                      content_type: str) -> Future | None:
    """Arranca la lectura sin esperarla; `None` si no hay lugar. En los registros va sólo si salió,
    cuánto tardó y cuántos renglones: nunca el contenido (ni el mensaje del error, que puede traerlo)."""
    if not _lugares_renglones.acquire(blocking=False):
        _log.warning("renglones del ticket: sin lugar, se sigue sin ellos")
        return None

    def _leer() -> list:
        desde = time.monotonic()
        try:
            renglones = extraer(imagen_bytes, content_type)
            renglones = renglones if isinstance(renglones, list) else []
            # `warning` y no `info`: sin `basicConfig` un `info` no llega a los registros del servidor.
            _log.warning("renglones del ticket: leídos %d en %.1f s", len(renglones), time.monotonic() - desde)
            return renglones
        except Exception as e:  # noqa: BLE001 -- nada de acá puede tumbar la lectura del gasto
            _log.warning("renglones del ticket: falló (%s) en %.1f s", type(e).__name__,
                         time.monotonic() - desde)
            return []
        finally:
            _lugares_renglones.release()

    return _hilos_renglones.submit(_leer)


async def _esperar_renglones(pedido: Future | None) -> list:
    if pedido is None:
        return []
    futuro = asyncio.wrap_future(pedido)
    listos, _ = await asyncio.wait({futuro}, timeout=ESPERA_RENGLONES_S)  # `wait` no cancela al vencer
    if not listos:
        _log.warning("renglones del ticket: no llegaron en %.1f s", ESPERA_RENGLONES_S)
        return []
    return futuro.result()


# --- C4.1: barrera de alta (invite-token + allow-list), FAIL-CLOSED -----------------------------
# El repo es público y el alta estaba abierta: cualquiera con `curl` creaba un tenant facturable, y
# cualquier cuenta de Google se autoprovisionaba en `ensure-tenant`. `disable_signup:true` de GoTrue
# NO tapaba nada, porque `signup_and_provision` entra por la admin API y la bypassa por diseño.
#
# Las dos variables se leen POR REQUEST y no en un constante de módulo a propósito: el proceso puede
# arrancar antes de que el env esté completo, y un valor congelado en el import sería un gate que
# depende del orden de arranque. También hace que los tests puedan moverlas con `monkeypatch` sin
# reimportar el módulo.
# 🟥 RETIRADO (SM-C2 / Ítem 11, decisión del operador 2026-10-14, bajada por planificación): el
# `invite_token` ya NO es requisito de `POST /auth/signup` — alta por email self-service real. La
# allow-list de abajo (first-login OAuth Google) NO se tocó: es otra puerta y otra decisión.
#
# ⚠️ Lo que esto abre, escrito junto a la decisión: el repo es público, la URL de la beta es conocida y
# NO hay límite de volumen en el alta. Cualquiera con la URL puede crear un tenant. Mitigaciones que
# NO cambian la decisión (rate limit por IP / cupo de tenants) se proponen por `pedido_`; no se
# implementan sin que el operador las pida. Si alguien vuelve a poner el gate, los tests
# `test_signup_sin_invite_token_*` de `test_web_app.py` y `test_SMC2_*` avisan.
SIGNUP_ALLOWLIST_ENV = "COPILOTO_SIGNUP_ALLOWLIST"


def _email_en_allowlist(email: str) -> bool:
    """Allow-list app-side para el first-login OAuth. FAIL-CLOSED con el mismo criterio que el
    invite-token: sin `COPILOTO_SIGNUP_ALLOWLIST` seteada no entra ningún email.

    Va en NUESTRO código y no en los "Test users" de Google Console a propósito: ese camino expira
    los refresh tokens a los 7 días (medido, `2026-08-12-reverificacion-beta.md`), o sea que la
    alternativa "gratis" rompe las sesiones de los testers cada semana.

    Formato CSV, normalizado a minúsculas y sin espacios — los emails no distinguen mayúsculas en la
    práctica y la lista la escribe una persona en una variable de entorno.
    """
    permitidos = {e.strip().lower() for e in os.environ.get(SIGNUP_ALLOWLIST_ENV, "").split(",") if e.strip()}
    if not permitidos:
        return False
    return email.strip().lower() in permitidos


class SignupIn(BaseModel):
    email: str
    password: str
    # IGNORADO desde SM-C2 / Ítem 11 (ver el retiro arriba). Se conserva en el modelo sólo para que un
    # cliente que todavía lo manda no reciba un 422 por un campo que ya no significa nada.
    invite_token: str = ""


_EMAIL_VALIDO = re.compile(r"[^@\s]+@[^@\s]+\.[^@\s]+")


def _estado_mp(conn_factory: Callable, cliente_id: str, crypto) -> str:
    """Estado de la conexión MP de ESTE tenant: `salud()` (K-09), la ÚNICA fuente de `/me` y `/catalog`.
    Por qué no `first_seller_user_id()`: responde «hay fila», y una fila con la credencial caída
    (`reauth_desde` o vencida) le decía al emprendedor que podía cobrar cuando tenía que reconectar."""
    return MpCredentialStore(conn_factory, cliente_id, crypto).salud()


def _mp_connected(estado: str) -> bool:
    """El ÚNICO predicado de «puede cobrar»: `conectado` y nada más. Lo usan `/me` y `/catalog`."""
    return estado == "conectado"


def _campos_tenant(conn_factory: Callable, cliente_id: str, composio_gateway, crypto) -> dict:
    """Los campos de `/me` que NO dependen de los claims del token: salen iguales en las DOS ramas
    del composition root, asi que viven en un solo lugar.

    Por que existe este helper y por que NO incluye todo: los 6 campos restantes de `/me` se partian
    en dos grupos que el conteo de apariciones NO distingue -- los dos aparecian «2 veces», uno por
    rama. Medido expresion por expresion: `mp_connected`, `composio_connected` y
    `onboarding_completado` eran IDENTICOS (duplicacion real), mientras `es_admin`, `cuenta_google` y
    `email` DIFIEREN a proposito segun haya token o no. Colapsar esos tres habria borrado el
    fail-closed documentado abajo, con un refactor que se ve impecable y deja los tests verdes.

    `composio_gateway` y `crypto` entran por parametro y no por import: son las dependencias que el
    composition root inyecta, y este helper no elige implementacion.
    """
    estado_mp = _estado_mp(conn_factory, cliente_id, crypto)
    composio_connected = [c["toolkit"] for c in composio_gateway.list_connections(cliente_id)
                          if (c["status"] or "").upper() == "ACTIVE"]
    return {"mp_connected": _mp_connected(estado_mp),
            "composio_connected": composio_connected,
            "onboarding_completado": TenantOnboardingStore(conn_factory, cliente_id).completado(),
            "fecha_alta": TenantOnboardingStore(conn_factory, cliente_id).fecha_alta()}


def _campos_legales(conn_factory: Callable, cliente_id: str) -> dict:
    """Los DOS campos legales de `/me`, derivados de UNA sola lectura de la DB.

    Por que un helper y no la expresion repetida en cada rama: el payload de `/me` se construye en DOS
    composition roots (con y sin `require_claims`), y con dos campos serian CUATRO expresiones a
    mantener en sincronia -- el molde exacto de `memoria/el-fix-ya-existe-en-otro-call-site.md`, donde
    el fix llega a una copia y la otra sigue mintiendo segun por que composicion entro el cliente.
    Ademas `version_aceptada()` pega a la DB: derivando el booleano de la MISMA lectura, agregar el
    campo no agrega una segunda query por request.

    `legal_aceptado` NO cambia de semantica: sigue siendo <<acepto la version VIGENTE>>, no <<acepto
    algo>>. `legal_version_aceptada` es ADITIVO -- es el dato que el backend ya tenia
    (`tenant_legal_store.py:28`) y colapsaba antes de salir: `None` si nunca acepto, y la version REAL
    si acepto una distinta de la vigente, que es el unico caso que el booleano solo no distingue de
    <<nunca acepto>>.

    Para que sirve: tanto re-pedir la aceptacion (v1) como mostrarla en Mi cuenta (v2) necesitan ESTE
    dato; exponerlo no elige entre las dos. La eleccion es del operador y este helper no la toma.
    """
    version = TenantLegalStore(conn_factory, cliente_id).version_aceptada()
    return {"legal_aceptado": version == LEGAL_VERSION_VIGENTE,
            "legal_version_aceptada": version}


def _es_cuenta_google(claims: dict) -> bool:
    """`True` si la cuenta entra con Google (no tiene una contraseña propia que cambiar). Sale de los
    claims del MISMO token ya validado: GoTrue pone `app_metadata.provider/providers` en el JWT (verificado
    en `spikes/gotrue-cambiar-mail-contrasena/RESULT.md`, sólo para cuentas email/password; el caso Google
    real es `[ASSUMED_PENDING_VERIFY @ 2026-11-03 vigente: spikes/gotrue-cambiar-mail-contrasena/RESULT.md:31 sigue diciendo NO verificado]`). Una cuenta con Google Y contraseña cuenta como Google: ocultar la
    fila es lo seguro, mostrarla llevaría a un error confuso."""
    meta = claims.get("app_metadata") or {}
    proveedores = set(meta.get("providers") or [])
    if meta.get("provider"):
        proveedores.add(meta["provider"])
    return "google" in proveedores


# Largo mínimo de una contraseña nueva: el mismo que piden la app y la web.
# Es más alto que el de GoTrue. No se aplica a la contraseña actual ni al login: hay cuentas anteriores con menos.
MINIMO_CONTRASENA = 8


class CambiarContrasenaIn(BaseModel):
    contrasena_actual: str
    contrasena_nueva: str


class CambiarEmailIn(BaseModel):
    email_nuevo: str


class LoginIn(BaseModel):
    email: str
    password: str


class RefreshIn(BaseModel):
    refresh_token: str


class GoogleIdTokenIn(BaseModel):
    id_token: str


class LegalAceptarIn(BaseModel):
    version: str


class MpCompleteIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    vuelta: str


def create_web_app(*, temporal_client, adapter, conn_factory: Callable, require_tenant: Callable,
                   mp_app: FastAPI, gotrue, mp_gateway, composio_gateway,
                   afip_app: FastAPI | None = None,
                   presupuestos_app: FastAPI | None = None,
                   gastos_app: FastAPI | None = None,
                   clientes_app: FastAPI | None = None,
                   contabilidad_app: FastAPI | None = None,
                   actividad_app: FastAPI | None = None,
                   inteligencia_app: FastAPI | None = None,
                   mi_dia_app: FastAPI | None = None,
                   cuenta_app: FastAPI | None = None,
                   admin_app: FastAPI | None = None,
                   require_claims: Callable | None = None,
                   read_replies_fn: Callable[[str, str, int], list] | None = None,
                   transcribe: Callable[[bytes, str], str] | None = None,
                   extraer_ticket: Callable[[bytes, str], dict] | None = None,
                   extraer_renglones: Callable[[bytes, str], list[str]] | None = None,
                   warm_fn: Callable[[str], bool] | None = None,
                   asegurar_tareas: Callable | None = None,
                   mp_start_refresh: Callable | None = None,
                   jwt_secret: str | None = None, jwt_issuer: str | None = None) -> FastAPI:
    """Composition root del front-door (spec §3). `read_replies_fn(cliente_id, session_id, after_id)
    -> list`; si no se inyecta, usa el default de producción (`reply_store.read_replies` atado al
    `conn_factory`). El `crypto` de `/me`/`/mp/connect` se construye acá (lee `COPILOTO_FERNET_KEY` del
    env, mismo patrón que `mp_web.py`/`context_factory.py`).

    `mp_gateway` (`MercadoPagoGateway`, Task 7 spec §7): arma la URL de conexión OAuth per-tenant en
    `/mp/connect` (mismo `armar_state` que el CLI `mp_connect.py`) y canjea el código en `/mp/complete`;
    `mp_start_refresh(cliente_id, seller)` (`make_start_refresh`) arranca el refresco al conectar.
    `composio_gateway` (`ComposioGateway`): habilita `/composio/connect?service=<toolkit>` (onboarding
    per-tenant, `user_id=cliente_id`) y alimenta `composio_connected` en `/me`. Ambos inyectados desde
    el composition root (Task 11) — cero hardcoding, testeables con fakes.

    `transcribe(audio_bytes, content_type) -> str` (voz-backend): STT de `/chat/audio`. Si no se
    inyecta, usa `_default_transcribe` (GroqSTT real, construido LAZY -- import-safe aunque
    `GROQ_API_KEY` no esté seteado; solo revienta si `/chat/audio` recibe un request real sin key,
    y ahí la ruta lo traduce a 503). Los tests inyectan un fake.

    `extraer_renglones(imagen_bytes, content_type) -> list[str]`: segunda lectura de la foto del ticket,
    en paralelo con `extraer_ticket`; si falla o tarda, el gasto sale igual sin renglones.

    `warm_fn(cliente_id) -> bool` (opt-in, perceived latency): precalienta la memoria de largo plazo del
    tenant en `POST /warm` (el front lo dispara al abrir la app / volver a la pestaña de chat, ANTES del 1er
    mensaje → el grafo llega caliente y el 1er turno no paga el cache-miss). `None` (default) → `/warm` es
    no-op (`{"warmed": false}`): apps sin memoria no cambian. En prod lo inyecta `serve.py` desde los MISMOS
    `GRAPHITY_*` que el worker (via `build_memory_provider`). Best-effort: nunca 500.

    `asegurar_tareas(cliente_id)` (`make_asegurar_tareas`): el alta la agenda para DESPUÉS de responder.
    `None` (default) -> el alta no crea tareas programadas.

    `jwt_secret`/`jwt_issuer` (H-A4-10): mismo secreto+issuer que `require_tenant`, inyectados acá
    SOLO para que `RateLimitMiddleware` pueda cupar por usuario (`sub` del JWT) en vez de por IP.
    `None` (default, ej. en tests que no pasan este par) -> el rate-limit sigue siendo por IP, el
    comportamiento de siempre; no rompe nada que no lo pase."""
    read_replies_fn = read_replies_fn or (
        lambda cliente_id, session_id, after_id: _read_replies(conn_factory, cliente_id, session_id, after_id))
    transcribe = transcribe or _default_transcribe
    extraer_ticket = extraer_ticket or _default_extraer_ticket
    extraer_renglones = extraer_renglones or _default_extraer_renglones
    crypto = FernetCrypto()

    # BUILDSHA (contrato 2026-09-28): leído UNA vez al arrancar el proceso (composition root, no por
    # request) -- un `os.environ.get` en el handler mediría el env del proceso vivo igual, pero fijarlo
    # acá deja explícito que /healthz reporta la identidad de ESTE proceso, no una lectura que podría
    # cambiar si algo mutara el env en caliente. Sin UC_BUILD_SHA (deploy que no la inyectó, o dev
    # local): None -> el endpoint no rompe, sólo reporta que no hay marcador (§3 del contrato: el
    # fallback no infiere nada, sólo declara la ausencia).
    _build_sha = os.environ.get("UC_BUILD_SHA") or None
    _arrancado_en = datetime.now(timezone.utc).isoformat()

    app = FastAPI(title="Copiloto — front-door")

    # BETA-2.d: rate-limit del front-door completo (protege costo LLM + abuso). Middleware ASGI puro
    # -> envuelve TODO el stack, incluye los sub-apps montados (/mp, /afip, etc.) sin tocarlos. Ver
    # docstring de `rate_limit.py` (asume proceso único, confirmado contra el systemd unit real).
    app.add_middleware(RateLimitMiddleware, jwt_secret=jwt_secret, jwt_issuer=jwt_issuer)

    # Costura C2: la captura de errores de las 80 rutas entra acá y en ningún otro lado. Va ANTES de
    # registrar rutas y de los `include_router` para que ninguna quede afuera. NO toca los
    # `HTTPException` (404/409/400 son respuestas de negocio, no fallos) — ver `handler_errores_web`.
    # La DLQ (Fase 2) se alimenta de esta costura: `conn_factory` ya viene envuelta con
    # `conexion_con_tenant` desde `serve.py`, así que el trauma se escribe con el tenant que el borde
    # declaró — nunca con uno que el llamador elija.
    registrar_captura_global(app, traumas=fabrica_desde(conn_factory))

    # --- BFF: EXIGE tenant (auth per-request, spec §5.2) ------------------------

    @app.post("/chat")
    async def chat(msg: ChatIn, cliente_id: str = Depends(require_tenant)) -> dict:
        """Front-door del chat. `kind="dictado:<destino>"` (contrato 2026-10-13): el dictado de una FUNCIÓN
        (Gastos, Ingresos, Presupuestos, Clientes) va por el mismo flujo, pero el backend resuelve DIRECTO la
        tool del destino —sin «¿qué querés hacer?»— y la card `*_propuesto` vuelve por `/reply`.

        Mecanismo: el `channel_ref` se namespacea `dictado:<destino>:<session_id>` y ESE es el `session_id`
        efectivo que vuelve en la respuesta (igual que `/soporte/chat`): la pantalla pollea `/reply` con él.
        Un hilo propio por (destino, sesión) garantiza por construcción que el dictado nunca aparece en el
        hilo del chat. La función NO necesita un `session_id` de chat: cualquier id nuevo sirve.

        Un destino fuera de `dictado_destinos` es 422: no se resuelve como válido ni cae calladamente en el
        flujo genérico (que es lo que hacía el adapter con cualquier `kind` desconocido)."""
        try:
            destino = dictado_destinos.destino_de_kind(msg.kind)
        except dictado_destinos.DestinoDictadoInvalido as exc:
            raise HTTPException(
                status_code=422,
                detail=f"destino de dictado inválido: {str(exc)[:40]!r} "
                       f"(válidos: {sorted(dictado_destinos.CONTEXTOS_TRANSCRIBIR)})") from exc
        extra_config = {"memory": False,  # hito 5 §2: apagada — el copiloto recibe órdenes y las ejecuta,
                        #   no accede al grafo ni acumula contexto. Vuelve con Inteligencia de Negocio.
                        "idle_timeout_seconds": COPILOTO_IDLE_TIMEOUT_S,
                        "engine_mode": COPILOTO_ENGINE_MODE}
        session_id, kind = msg.session_id, msg.kind
        if destino is not None:
            # Un session_id ya namespaceado de OTRO destino no se re-etiqueta: es un cliente confundido.
            if (dictado_destinos.es_session_reservada(session_id)
                    and not session_id.startswith(f"{dictado_destinos.SESSION_PREFIJO}{destino}:")):
                raise HTTPException(status_code=422, detail="session_id de dictado de otro destino")
            session_id = dictado_destinos.session_de_dictado(destino, session_id)
            kind = "text"       # el workflow no conoce `dictado:*`; el destino viaja en el channel_ref
            extra_config["idle_timeout_seconds"] = dictado_destinos.IDLE_TIMEOUT_DICTADO_S
        elif dictado_destinos.es_session_reservada(session_id):
            # El namespace angosta las tools del turno: sólo lo abre `kind="dictado:*"`, nunca un chat.
            raise HTTPException(status_code=422, detail="session_id reservado para dictado")
        raw_update = {"session_id": session_id, "text": msg.text, "kind": kind}
        tarjetas = tarjetas_abiertas.limpiar(msg.tarjetas) if msg.kind == "text" else []
        if tarjetas:
            raw_update["tarjetas"] = tarjetas
        wf_id = await route_inbound(
            temporal_client, adapter=adapter, cliente_id=cliente_id, domain=DOMAIN,
            task_queue=AGENT_B_TASK_QUEUE, extra_config=extra_config, raw_update=raw_update)
        return {"wf_id": wf_id, "accepted": wf_id is not None, "session_id": session_id}

    async def _transcribir_audio(audio: UploadFile) -> str:
        """Tramo COMÚN de voz de `/chat/audio` y `/transcribir` (K-10): tope de tamaño, magic bytes,
        STT y transcripción vacía. UNA sola definición: si cambia el límite o la validación, cambia en los
        dos. Devuelve el texto ya `strip`eado; los errores salen como `HTTPException` (413/415/422/502/503)."""
        # Cap ANTES de cargar en RAM (review HIGH-1): rechazá por el Content-Length del multipart
        # (lo setea el browser) para no OOM-ear el front-door compartido; backstop tras leer por si
        # el `size` no viene en la parte.
        if audio.size is not None and audio.size > MAX_AUDIO_BYTES:
            raise HTTPException(status_code=413, detail="audio demasiado grande (máx 25 MB)")
        audio_bytes = await audio.read()
        if len(audio_bytes) > MAX_AUDIO_BYTES:
            raise HTTPException(status_code=413, detail="audio demasiado grande (máx 25 MB)")
        content_type = audio.content_type or "audio/ogg"
        if not magic_bytes_validos(audio_bytes, content_type, FIRMAS_AUDIO):
            # D6: el content_type declarado no es prueba de nada -- lo pone el cliente. Rechazar acá,
            # ANTES de mandar los bytes a Groq, cierra la superficie de "extensión de audio, contenido
            # de otro tipo" contra el proveedor de STT.
            raise HTTPException(status_code=415, detail="formato de audio no soportado")
        try:
            transcript = await asyncio.to_thread(transcribe, audio_bytes, content_type)
        except RuntimeError as e:
            # GroqSTT levanta RuntimeError explícito si falta GROQ_API_KEY (ver stt.py) -- 503 (no
            # configurado), NO 500: el resto del front-door (texto por /chat) sigue andando igual.
            raise HTTPException(status_code=503, detail="voz no configurada") from e
        except _STT_API_ERRORS as e:
            raise HTTPException(status_code=502, detail="error del servicio de transcripción") from e
        transcript = (transcript or "").strip()
        if not transcript:
            # Vacío O solo-espacios (el STT no captó nada útil) -> 422; nunca despachamos un
            # mensaje en blanco al agente.
            raise HTTPException(status_code=422, detail="no se entendió el audio")
        if es_fantasma(transcript):
            # Salida CONOCIDA de Whisper ante ruido/silencio («El El», «Gracias por ver el video»): mismo 422 y
            # mismo detail que el vacío, así la UI (MicFuncion: «No se entendió el audio. Probá de nuevo.»)
            # lo muestra sin código nuevo. Frase COMPLETA normalizada; ver stt_fantasmas.py.
            logging.getLogger(__name__).info("stt_fantasma_rechazado")
            raise HTTPException(status_code=422, detail="no se entendió el audio")
        return transcript

    @app.post("/transcribir")
    async def transcribir(audio: UploadFile = File(...), contexto: str | None = Form(None),
                          cliente_id: str = Depends(require_tenant)) -> dict:
        """K-10 (BL-J7, voz DENTRO de las funciones): transcribe y devuelve el texto, SIN despachar al agente
        (a diferencia de `/chat/audio`). Sin estado, sin sesión, sin persistencia: el dictado rellena un campo
        del formulario y quien lo monta decide qué hacer. `contexto` es sólo una etiqueta de telemetría: fuera
        de la lista se ignora y se loguea, nunca es un 422."""
        if contexto is not None and contexto not in CONTEXTOS_TRANSCRIBIR:
            _log.info("transcribir: contexto ignorado %r (cliente=%s)", contexto[:40], cliente_id)
            contexto = None
        transcript = await _transcribir_audio(audio)
        _log.info("transcribir: ok contexto=%s cliente=%s chars=%d", contexto, cliente_id, len(transcript))
        return {"transcript": transcript}

    @app.post("/chat/audio")
    async def chat_audio(session_id: str = Form(...), audio: UploadFile = File(...),
                         cliente_id: str = Depends(require_tenant)) -> dict:
        """Front-door de voz (voz-backend): transcribe la nota de voz y la mete al MISMO flujo que
        `/chat` -- la voz es solo OTRA fuente de texto para el agente, nunca un dispatch aparte.
        `async def` (igual que `/chat`: `await route_inbound`), pero la transcripción es I/O
        BLOQUEANTE (GroqSTT usa `urllib` síncrono) -> `asyncio.to_thread` la corre en threadpool
        para no bloquear el event loop del resto de tenants (mismo criterio de escala que las
        rutas `def`)."""
        if dictado_destinos.es_session_reservada(session_id):
            raise HTTPException(status_code=422, detail="session_id reservado para dictado")
        transcript = await _transcribir_audio(audio)
        wf_id = await route_inbound(
            temporal_client, adapter=adapter, cliente_id=cliente_id, domain=DOMAIN,
            task_queue=AGENT_B_TASK_QUEUE,
            extra_config={"memory": False,  # hito 5 §2: apagada — el copiloto recibe órdenes y las ejecuta,
                          #   no accede al grafo ni acumula contexto. Vuelve con Inteligencia de Negocio.
                          "idle_timeout_seconds": COPILOTO_IDLE_TIMEOUT_S,
                          "engine_mode": COPILOTO_ENGINE_MODE},
            raw_update={"session_id": session_id, "text": transcript, "kind": "text"})
        return {"wf_id": wf_id, "accepted": wf_id is not None, "transcript": transcript}

    @app.post("/soporte/chat")
    async def soporte_chat(msg: ChatSoporteIn, cliente_id: str = Depends(require_tenant)) -> dict:
        """Front-door del chat de soporte (SOP4/SOP5, C1+C4). Worker + task_queue PROPIOS
        (`SOPORTE_TASK_QUEUE`, proceso separado de `worker_b`) -- `route_inbound` es agnóstico del
        dominio, no hace falta un router nuevo. `funcion` la elige el usuario en la app, NUNCA un
        clasificador (C4: "determinista, sin modelo") -- acá se valida contra la lista cerrada, 400
        si no matchea ninguna.

        DECIDIDO, no discutible (`respuesta_planificacion-a-backend...va-la-B`, 2026-08-10): el body
        SÍ lleva `funcion` porque reusa `soporte_store.CANALES_VALIDOS` (SOP3) -- un enum CERRADO de
        2 valores validados server-side que siempre cae en el MISMO `task_queue`, no el string libre
        que el punto 1 original de SOP5 objeta (ese sí redirigiría a cualquier cola). Colapsar a un
        solo domain se implementó y se revirtió el mismo día -- no reintentarlo sin decisión nueva.

        `channel_ref` NAMESPACED por función (`soporte:{funcion}:{session_id}`, no el `session_id`
        crudo): el `workflow_id` sale de `(channel, cliente_id, channel_ref)` únicamente
        (`inbound_router.workflow_id_for`) -- sin este prefijo, abrir soporte con el MISMO `session_id`
        que ya usa `/chat` reusaría (`USE_EXISTING`) el workflow del dominio 'emprendedor' en vez de
        arrancar uno nuevo. El `session_id` efectivo vuelve en la respuesta: el frontend lo re-usa
        para los mensajes siguientes de ESTE hilo y para pollear `/reply` (genérico por `session_id`,
        no distingue dominio -- no hace falta tocarlo)."""
        if msg.funcion not in SOPORTE_FUNCIONES_VALIDAS:
            raise HTTPException(status_code=400,
                                detail=f"función inválida: {msg.funcion!r} (válidas: {SOPORTE_FUNCIONES_VALIDAS})")
        # Namespacing IDEMPOTENTE: el frontend re-envía el `session_id` efectivo (ya namespaced) que
        # esta misma ruta le devolvió en el turno anterior (docstring arriba) -- sin este chequeo, cada
        # turno le suma OTRO prefijo (`soporte:x:soporte:x:soporte:x:...`) hasta que el workflow_id
        # excede el límite de Temporal y el hilo entero queda roto (RPCError: WorkflowId length
        # exceeds limit, hallazgo backend 2026-08-11 con conversación real de 15+ turnos en device).
        prefijo = f"soporte:{msg.funcion}:"
        channel_ref = msg.session_id if msg.session_id.startswith(prefijo) else f"{prefijo}{msg.session_id}"
        wf_id = await route_inbound(
            temporal_client, adapter=adapter, cliente_id=cliente_id, domain=msg.funcion,
            task_queue=SOPORTE_TASK_QUEUE,
            extra_config={"engine_mode": "react"},   # el domain de soporte SIEMPRE es react (worker_soporte.py)
            raw_update={"session_id": channel_ref, "text": msg.text, "kind": msg.kind})
        return {"wf_id": wf_id, "accepted": wf_id is not None, "session_id": channel_ref}

    @app.post("/soporte/chat/audio")
    async def soporte_chat_audio(session_id: str = Form(...), funcion: str = Form(...),
                                 audio: UploadFile = File(...),
                                 cliente_id: str = Depends(require_tenant)) -> dict:
        """Front-door de voz del chat de soporte (ODOBI8 §C1) -- fusiona `/chat/audio` (STT: cap de
        tamaño, transcripción, manejo de errores) con `/soporte/chat` (validación de `funcion` +
        namespacing idempotente de `channel_ref`); ver los docstrings de ambos para el WHY de cada
        mitad, no se repite acá. `Form` (no `ChatSoporteIn` por JSON) porque el audio viaja
        multipart, igual que `/chat/audio` ya resuelve `session_id` por `Form`."""
        if funcion not in SOPORTE_FUNCIONES_VALIDAS:
            raise HTTPException(status_code=400,
                                detail=f"función inválida: {funcion!r} (válidas: {SOPORTE_FUNCIONES_VALIDAS})")
        if audio.size is not None and audio.size > MAX_AUDIO_BYTES:
            raise HTTPException(status_code=413, detail="audio demasiado grande (máx 25 MB)")
        audio_bytes = await audio.read()
        if len(audio_bytes) > MAX_AUDIO_BYTES:
            raise HTTPException(status_code=413, detail="audio demasiado grande (máx 25 MB)")
        content_type = audio.content_type or "audio/ogg"
        if not magic_bytes_validos(audio_bytes, content_type, FIRMAS_AUDIO):
            raise HTTPException(status_code=415, detail="formato de audio no soportado")
        try:
            transcript = await asyncio.to_thread(transcribe, audio_bytes, content_type)
        except RuntimeError as e:
            raise HTTPException(status_code=503, detail="voz no configurada") from e
        except _STT_API_ERRORS as e:
            raise HTTPException(status_code=502, detail="error del servicio de transcripción") from e
        transcript = (transcript or "").strip()
        if not transcript:
            raise HTTPException(status_code=422, detail="no se entendió el audio")
        prefijo = f"soporte:{funcion}:"
        channel_ref = session_id if session_id.startswith(prefijo) else f"{prefijo}{session_id}"
        wf_id = await route_inbound(
            temporal_client, adapter=adapter, cliente_id=cliente_id, domain=funcion,
            task_queue=SOPORTE_TASK_QUEUE,
            extra_config={"engine_mode": "react"},
            raw_update={"session_id": channel_ref, "text": transcript, "kind": "text"})
        return {"wf_id": wf_id, "accepted": wf_id is not None, "session_id": channel_ref,
                "transcript": transcript}

    @app.get("/soporte/tickets")
    def soporte_tickets_propios(estado: str | None = Query(None),
                                limite: int = Query(50, ge=1, le=100),
                                cliente_id: str = Depends(require_tenant)) -> dict:
        """Listado de los tickets de SOPORTE del propio tenant (contrato de las 4 dependencias del
        prototipo, §1). El mismo `TicketStore` que el detalle: el `WHERE cliente_id = %s` es el
        aislamiento, y `cliente_id` sale del token, nunca del query.

        `total` es el conteo del tenant bajo el MISMO filtro de `estado`, sin el tope de `limite`
        (no `len(items)`). `respuesta_estimada` va SIEMPRE `null`: el «4 h hábiles» es decisión del
        operador, y emitirlo sin esa decisión sería inventar una promesa -- la clave existe para
        que la app no tenga que adivinar su forma cuando se decida."""
        if estado is not None and estado not in SOPORTE_ESTADOS_VALIDOS:
            raise HTTPException(
                status_code=422,
                detail=f"estado inválido (válidos: {', '.join(SOPORTE_ESTADOS_VALIDOS)})")
        store = TicketStore(conn_factory, cliente_id)
        return {"items": store.listar_tickets(estado=estado, limite=limite),
                "total": store.contar_tickets(estado=estado),
                "respuesta_estimada": None}

    @app.get("/soporte/tickets/{ticket_id}")
    def soporte_ticket_propio(ticket_id: int, cliente_id: str = Depends(require_tenant)) -> dict:
        """S6-11 (pedido de frontend, `pedido_frontend-a-todos_S6-11-...`): el usuario final necesita
        leer el hilo de SU PROPIO ticket para que la notificación de Actividad tenga a dónde llevar
        -- hasta acá sólo existía el camino cross-tenant de la consola (`admin_web.py`,
        `require_admin`). `TicketStore` por el camino normal (NO el rol `copiloto_consola`, que es
        SELECT-only cross-tenant y no aplica acá): mismo mecanismo que `cambiar_estado`, el `WHERE
        cliente_id = %s` hace que "no existe" y "es de otro tenant" devuelvan el mismo 404 -- no
        hace falta un segundo chequeo de ownership."""
        store = TicketStore(conn_factory, cliente_id)
        ticket = store.obtener_ticket(ticket_id=ticket_id)
        if ticket is None:
            raise HTTPException(status_code=404, detail="ticket no encontrado")
        mensajes = store.listar_mensajes(ticket_id=ticket_id)
        return {"ticket": ticket, "mensajes": mensajes,
                "adjuntos": store.listar_adjuntos(ticket_id=ticket_id)}

    @app.post("/soporte/tickets/{ticket_id}/adjuntos", status_code=201)
    async def soporte_ticket_adjuntar(ticket_id: int, adjunto: UploadFile = File(...),
                                      cliente_id: str = Depends(require_tenant)) -> dict:
        """PROTO4DEPS §4: el clip del chat de soporte. Una imagen (jpg/png) adjunta a UN ticket PROPIO.

        Orden de los chequeos, y por qué: (1) ownership primero -- `obtener_ticket` hace el
        `WHERE cliente_id = %s`, así que ajeno e inexistente dan el MISMO 404 que el GET, y un tenant
        no aprende nada del ticket de otro ni siquiera por el código de error de un archivo malo;
        (2) tamaño (413) ANTES de leer en RAM, en el front-door COMPARTIDO; (3) magic bytes (415)
        con el MISMO `upload_validacion` que los otros 4 uploads -- `content_type` es un dato no
        confiable del cliente, no se valida con un whitelist propio; (4) tope por ticket (413).

        Sólo `image/jpeg` y `image/png` (`FIRMAS_IMAGEN`): son las firmas que el módulo ya conoce y
        lo que el clip adjunta hoy. Un PDF exigiría agregar su firma ahí, no una validación acá."""
        store = TicketStore(conn_factory, cliente_id)
        if store.obtener_ticket(ticket_id=ticket_id) is None:
            raise HTTPException(status_code=404, detail="ticket no encontrado")
        techo_mb = MAX_ADJUNTO_BYTES // (1024 * 1024)
        if adjunto.size is not None and adjunto.size > MAX_ADJUNTO_BYTES:
            raise HTTPException(status_code=413, detail=f"adjunto demasiado grande (máx {techo_mb} MB)")
        contenido = await adjunto.read()
        if len(contenido) > MAX_ADJUNTO_BYTES:
            raise HTTPException(status_code=413, detail=f"adjunto demasiado grande (máx {techo_mb} MB)")
        tipo = adjunto.content_type or ""
        if not contenido or not magic_bytes_validos(contenido, tipo, FIRMAS_IMAGEN):
            raise HTTPException(status_code=415, detail="formato de adjunto no soportado (jpg/png)")
        # El nombre es del cliente: sólo se conserva el último tramo (sin `../`) y se acota.
        nombre = (adjunto.filename or "").replace("\\", "/").rsplit("/", 1)[-1].strip()[:120] or "adjunto"
        guardado = store.agregar_adjunto(ticket_id=ticket_id, nombre=nombre, tipo=tipo, contenido=contenido)
        if guardado is None:
            raise HTTPException(
                status_code=413,
                detail=f"el ticket ya tiene el máximo de adjuntos ({MAX_ADJUNTOS_POR_TICKET})")
        return guardado

    @app.get("/feedback")
    def feedback_propio(cliente_id: str = Depends(require_tenant)) -> dict:
        """K-08 («Lo pediste vos»): el feedback que el emprendedor mandó, con si ya fue escuchado.
        Filtra por el `cliente_id` del token (nunca del query)."""
        return {"items": FeedbackStore(conn_factory, cliente_id).listar_propio()}

    @app.post("/feedback")
    def feedback(body: FeedbackIn, cliente_id: str = Depends(require_tenant)) -> dict:
        """Feedback in-app del emprendedor por texto (BETA-1a, contrato
        `BETA1a-feedback-endpoint.md` §1). `def` (no `async def`, mismo criterio que las rutas
        `def` de más abajo): la única I/O es psycopg2 bloqueante, FastAPI la corre en threadpool."""
        texto = (body.texto or "").strip()
        if not texto:
            raise HTTPException(status_code=422, detail="feedback vacío")
        if len(texto) > MAX_FEEDBACK_TEXTO:
            raise HTTPException(status_code=422, detail="feedback demasiado largo (máx 2000 caracteres)")
        feedback_id = FeedbackStore(conn_factory, cliente_id).crear(
            tipo="texto", texto=texto, contexto=body.contexto)
        return {"id": feedback_id, "ok": True}

    @app.post("/feedback/audio")
    async def feedback_audio(audio: UploadFile = File(...), contexto: str | None = Form(None),
                             cliente_id: str = Depends(require_tenant)) -> dict:
        """Feedback in-app por voz -- MISMO patrón de error que `/chat/audio` (contrato §1: "copiar
        la ruta, no reinventar manejo de errores"). NO persiste el audio, sólo el texto transcripto
        (cero infraestructura nueva de storage, igual que `/chat/audio`)."""
        if audio.size is not None and audio.size > MAX_AUDIO_BYTES:
            raise HTTPException(status_code=413, detail="audio demasiado grande (máx 25 MB)")
        audio_bytes = await audio.read()
        if len(audio_bytes) > MAX_AUDIO_BYTES:
            raise HTTPException(status_code=413, detail="audio demasiado grande (máx 25 MB)")
        content_type = audio.content_type or "audio/ogg"
        if not magic_bytes_validos(audio_bytes, content_type, FIRMAS_AUDIO):
            raise HTTPException(status_code=415, detail="formato de audio no soportado")
        try:
            transcript = await asyncio.to_thread(transcribe, audio_bytes, content_type)
        except RuntimeError as e:
            raise HTTPException(status_code=503, detail="voz no configurada") from e
        except _STT_API_ERRORS as e:
            raise HTTPException(status_code=502, detail="error del servicio de transcripción") from e
        transcript = (transcript or "").strip()
        if not transcript:
            raise HTTPException(status_code=422, detail="no se entendió el audio")
        feedback_id = FeedbackStore(conn_factory, cliente_id).crear(
            tipo="voz", texto=transcript, contexto=contexto)
        return {"id": feedback_id, "ok": True, "transcripcion": transcript}

    async def _leer_gasto_de_foto(imagen: UploadFile) -> dict:
        """Tramo COMÚN de OCR de tickets de `/chat/foto` y `/gastos/leer-foto` (BL-J7, foto SIN chat,
        contrato `endpoint-foto-gasto-sin-chat` 2026-09-22): tope de tamaño, whitelist de content-type,
        magic bytes (D6), OCR y el gate de "ningún campo reconocible". UNA sola definición: si cambia
        el límite o la validación, cambia en los dos. Devuelve el `data` de la card `gasto_propuesto`
        (`construir_gasto_desde_foto`); los errores salen como `HTTPException` (413/415/422/502/503).
        NO tiene side effects: no escribe en ningún lado, eso lo decide cada endpoint que la llama."""
        if imagen.size is not None and imagen.size > MAX_IMAGEN_BYTES:
            raise HTTPException(status_code=413, detail="imagen demasiado grande (máx 10 MB)")
        imagen_bytes = await imagen.read()
        if len(imagen_bytes) > MAX_IMAGEN_BYTES:
            raise HTTPException(status_code=413, detail="imagen demasiado grande (máx 10 MB)")
        content_type = imagen.content_type or ""
        if content_type not in ("image/jpeg", "image/png"):
            raise HTTPException(status_code=415, detail="formato de imagen no soportado (jpg/png)")
        if not magic_bytes_validos(imagen_bytes, content_type, FIRMAS_IMAGEN):
            # D6: el content_type declarado ya pasó el whitelist de arriba, pero eso es sólo lo que
            # dice el cliente -- acá se verifica que los bytes reales sean ese formato.
            raise HTTPException(status_code=415, detail="formato de imagen no soportado (jpg/png)")
        renglones = _lanzar_renglones(extraer_renglones, imagen_bytes, content_type)
        try:
            extraido = await asyncio.to_thread(extraer_ticket, imagen_bytes, content_type)
        except RuntimeError as e:
            # OpenAIVisionOCR levanta RuntimeError explícito si falta OPENAI_API_KEY -- 503, NO 500:
            # el resto del front-door sigue andando igual.
            raise HTTPException(status_code=503, detail="OCR no configurado") from e
        except _VISION_API_ERRORS as e:
            raise HTTPException(status_code=502, detail="error del servicio de OCR") from e
        # 🔴 El gate NO usa `legible` (el spike lo prohíbe explícitamente -- ver docstring de arriba):
        # si el modelo no extrajo NINGÚN campo, no hay ticket reconocible; si extrajo aunque sea uno,
        # se muestra la card (con `monto` siempre vacío, nunca pre-cargado).
        if not extraido or not any(extraido.get(k) is not None
                                   for k in ("monto", "fecha", "proveedor", "categoria")):
            raise HTTPException(status_code=422, detail="no se reconoció un ticket en la imagen")
        return construir_gasto_desde_foto(extraido, renglones=await _esperar_renglones(renglones))

    @app.post("/chat/foto")
    async def chat_foto(session_id: str = Form(...), imagen: UploadFile = File(...),
                        cliente_id: str = Depends(require_tenant)) -> dict:
        """Front-door de OCR de tickets (Gastos Fase 2). A diferencia de `/chat`/`/chat/audio`, NO
        pasa por `route_inbound`/el loop ReAct: la vision call YA decide los campos del gasto, y
        bajarlos a texto libre para que el LLM los reinterprete perdería la distinción `monto` vacío /
        `monto_sugerido` que es el punto central del addendum de la foto (spike
        `spikes/ocr-tickets/RESULT.md` §3 — "legible" nunca es señal de confianza, no se usa acá para
        nada). El reply se escribe por el MISMO `adapter.send(...)` que usa la activity
        `send_channel_message` (mismo `reply_store`, mismo `/reply`): la app ve la card idéntica a como
        la vería si hubiera llegado por voz. `wf_id` en la respuesta es SINTÉTICO (no hay workflow de
        Temporal en este camino) -- ningún consumidor de `/chat`/`/chat/audio` lo lee hoy (grep vacío en
        `apps/mobile`); se mantiene solo por paridad de shape con esos dos endpoints."""
        gasto = await _leer_gasto_de_foto(imagen)
        idem_key = f"foto:{uuid.uuid4().hex}"
        sugerido = f" (leí ${gasto['monto_sugerido']})" if gasto["monto_sugerido"] else ""
        # Mismo guardrail verbal que `_run_registrar_gasto` (ver `tool_catalog.py`):
        # [[copiloto-narra-la-accion-sin-ejecutarla]] -- nunca "guardado"/"anoté"/"listo".
        texto = (f"Te armé un borrador de gasto desde la foto{sugerido}. TODAVÍA NO está guardado "
                f"-- revisalo y confirmalo cuando quieras.")
        adapter.send(session_id, texto, None, cliente_id=cliente_id,
                    card={"kind": "gasto_propuesto", "data": gasto}, idem_key=idem_key)
        return {"wf_id": idem_key, "accepted": True}

    @app.post("/gastos/leer-foto")
    async def gastos_leer_foto(imagen: UploadFile = File(...),
                               cliente_id: str = Depends(require_tenant)) -> dict:
        """BL-J7 (3er ítem del DoD): la foto del ticket SIN chat -- mismo patrón hermano que
        `/transcribir` (K-10) respecto de `/chat/audio`: sin `session_id`, sin despacho, sin
        persistencia, devuelve sólo `{"gasto": ...}` (el mismo `data` que la card `gasto_propuesto`
        de `/chat/foto`). `require_tenant` es el único uso de `cliente_id` -- no hay `adapter.send`,
        `reply_store` ni Temporal en este camino; el gasto recién se guarda cuando el usuario confirma
        el formulario, por el camino que YA existe (contrato `endpoint-foto-gasto-sin-chat`,
        2026-09-22)."""
        del cliente_id  # sólo el guard de require_tenant -- ver docstring
        gasto = await _leer_gasto_de_foto(imagen)
        return {"gasto": gasto}

    # `def` (NO `async def`): estas rutas hacen I/O BLOQUEANTE síncrono (psycopg2 en
    # read_replies/MpCredentialStore, httpx sync en signup_and_provision). FastAPI corre las rutas
    # `def` en su threadpool anyio -> el I/O no bloquea el event loop, así N requests multitenant no
    # se serializan (regla de oro "cero fricción para escalar"). `/chat` SÍ es `async def` porque
    # genuinamente hace `await route_inbound(...)` (I/O async del cliente Temporal).

    @app.get("/reply")
    async def reply(session_id: str, after_id: int = 0, wait: float = Query(0, ge=0),
                    cliente_id: str = Depends(require_tenant)) -> dict:
        # Long-poll ADITIVO: sin `wait` (o 0) responde igual que siempre, así la app vieja no cambia.
        # Con `wait` el servidor re-lee hasta que haya filas o venza el plazo (tope REPLY_WAIT_MAX_S,
        # se recorta en vez de dar 422 para no romper un cliente que pida de más). `async` + threadpool
        # para que la espera no retenga un worker del pool durante 25 s.
        plazo = asyncio.get_running_loop().time() + min(wait, REPLY_WAIT_MAX_S)
        while True:
            rows = await asyncio.to_thread(read_replies_fn, cliente_id, session_id, after_id)
            restante = plazo - asyncio.get_running_loop().time()
            if rows or restante <= 0:
                break
            await asyncio.sleep(min(REPLY_WAIT_TICK_S, restante))
        next_id = rows[-1]["id"] if rows else after_id
        return {"replies": rows, "next_id": next_id}

    if require_claims is not None:
        @app.get("/me")
        def me(cliente_id: str = Depends(require_tenant),
              claims: dict = Depends(require_claims)) -> dict:
            # `email` sale del claim del MISMO token ya validado por require_tenant -- no una
            # segunda fuente que pueda divergir. `None` si el token no lo trae (login por
            # teléfono/anónimo, o un proveedor que no lo expone): ausente, no inventado.
            return {"cliente_id": cliente_id, "email": claims.get("email"),
                    "es_admin": es_admin(claims), "cuenta_google": _es_cuenta_google(claims),
                    **_campos_tenant(conn_factory, cliente_id, composio_gateway, crypto),
                    **_campos_legales(conn_factory, cliente_id)}
    else:
        @app.get("/me")
        def me(cliente_id: str = Depends(require_tenant)) -> dict:
            # Sin `require_claims` no hay token que leer: `es_admin=False` es fail-closed y
            # deliberado, no un bug -- sin claims no se puede AFIRMAR que sea admin, y esconder la
            # puerta de la consola nunca es un agujero de seguridad (el guard real es
            # `require_admin` en `/admin/*`, que este composition root ni siquiera monta acá).
            # NO mover estos dos al helper `_campos_tenant`: difieren de la otra rama A PROPÓSITO, y
            # el test `test_ASIMETRIA_es_admin...` existe para que ese colapso salga rojo.
            return {"cliente_id": cliente_id, "es_admin": False, "cuenta_google": False,
                    **_campos_tenant(conn_factory, cliente_id, composio_gateway, crypto),
                    **_campos_legales(conn_factory, cliente_id)}

    @app.post("/me/onboarding/completar")
    def completar_onboarding(cliente_id: str = Depends(require_tenant)) -> dict:
        """K-14: marca el onboarding como hecho. Sin body: el tenant sale SÓLO del token, nunca de un
        valor que mande el cliente. Idempotente.

        SM-C3: NO marca si el perfil del negocio no tiene `que_vende` y `nombre_comercial` (409
        `perfil_minimo_incompleto` + `faltantes`). El gate vive ACÁ y no sólo en las apps: un cliente
        que se salte su propia pantalla (o una versión vieja) igual no deja la cuenta «completa». El
        perfil se lee con el `cliente_id` del token, jamás de un valor del cliente."""
        faltantes = faltantes_perfil_minimo(PerfilNegocioStore(conn_factory, cliente_id).get())
        if faltantes:
            raise conflicto(PERFIL_MINIMO_INCOMPLETO,
                            "Para empezar contanos qué vendés y cómo se llama tu negocio.",
                            faltantes=faltantes)
        TenantOnboardingStore(conn_factory, cliente_id).completar()
        return {"onboarding_completado": True}

    @app.post("/me/legal/aceptar")
    def aceptar_legal(body: LegalAceptarIn, cliente_id: str = Depends(require_tenant)) -> dict:
        """BL-O6 Parte B: registra qué versión del documento legal vio y aceptó el tenant.

        `cliente_id` sale SOLO de `require_tenant` -- el body no trae identidad, sólo `version`
        (qué texto vio el usuario, dato legítimo del cliente; distinto de `/me/onboarding/completar`,
        que no necesita body porque no hay nada que el cliente deba declarar). Mismo BOLA
        (OWASP API1:2023) que `composio_disconnect`: aceptar CUALQUIER `cliente_id` del body sería
        dejar que un tenant marque la aceptación de otro. Idempotente: aceptar la misma versión dos
        veces pisa la misma fila y devuelve 200 las dos veces.

        El 409 usa `errores_web.conflicto` (con `vigente` como campo extra), NO un `HTTPException`
        a mano -- `test_ningun_409_escrito_a_mano` lo exige para todo el módulo; el body real es
        `{"codigo", "mensaje", "vigente"}`, no el `{"detail", "vigente"}` que había en el borrador
        del contrato (avisado a planificación por mailbox)."""
        version = body.version.strip()
        if not version:
            raise HTTPException(status_code=400, detail="version_requerida")
        if version != LEGAL_VERSION_VIGENTE:
            raise conflicto(LEGAL_VERSION_DESACTUALIZADA,
                            "Aceptaste una versión del documento legal que ya no es la vigente.",
                            vigente=LEGAL_VERSION_VIGENTE)
        en = TenantLegalStore(conn_factory, cliente_id).aceptar(version)
        return {"aceptado": True, "version": version, "en": en.isoformat()}

    @app.post("/warm")
    def warm(cliente_id: str = Depends(require_tenant)) -> dict:
        """Precalienta la memoria de largo plazo (grafo del emprendedor: page-cache Neo4j + índices HNSW)
        al ABRIR la app / volver a la pestaña de chat -- el front lo dispara ANTES de que el usuario tipee,
        así el 1er mensaje no paga el cache-miss del grafo (perceived latency; el enfriamiento es LRU del
        page-cache, no un timer). Best-effort: sin memoria configurada (`warm_fn=None`) o ante CUALQUIER
        fallo/timeout de Graphity devuelve `{"warmed": false}`, NUNCA 500 (es latencia, no correctitud —
        mismo invariante que recall/remember). `def` (no `async`): el warm es I/O bloqueante sync (httpx del
        cliente Graphity) → threadpool anyio, mismo criterio que /reply,/me. `cliente_id` del token, jamás
        de un valor horneado (multitenant real)."""
        if warm_fn is None:
            return {"warmed": False}
        try:
            return {"warmed": bool(warm_fn(cliente_id))}
        except Exception as e:  # noqa: BLE001 -- warm best-effort: jamás romper el front-door por la memoria
            _log.warning("warm degradado (grafo no precalentado): cliente=%s err=%s", cliente_id, e)
            return {"warmed": False}

    @app.get("/catalog")
    def catalog(cliente_id: str = Depends(require_tenant)) -> dict:
        """Catálogo de servicios de ESTE tenant (Task 6, handoff §7.7): mismo cálculo mp_connected/
        composio_connected que `/me`, pero con la metadata de presentación (`catalog.build_catalog`,
        capa PURA sin imports de temporal/fastapi -- testeable aislado). `valid_toolkits` sale
        SIEMPRE de `_composio_valid_toolkits()` (derivado de la policy real), nunca de una lista
        literal que pueda driftear de `/composio/connect`."""
        mp_status = _estado_mp(conn_factory, cliente_id, crypto)
        conexiones = composio_gateway.list_connections(cliente_id)
        composio_connected = [c["toolkit"] for c in conexiones
                              if (c["status"] or "").upper() == "ACTIVE"]
        return {"services": build_catalog(valid_toolkits=_composio_valid_toolkits(),
                                          mp_connected=_mp_connected(mp_status),
                                          composio_connected=composio_connected,
                                          mp_status=mp_status,
                                          composio_caidos=composio_caidos(conexiones),
                                          acciones_por_toolkit=tool_catalog.acciones_por_toolkit())}

    @app.get("/capacidades")
    def capacidades(cliente_id: str = Depends(require_tenant)) -> dict:
        """Lo que el copiloto sabe hacer HOY + las expresiones de fecha que entiende.

        🔴 **Existe para que la pantalla de ayuda sea una PROYECCIÓN y no una lista escrita a mano.**
        Frontend lo pidió con el caso exacto y tenía razón: una guía con las frases adentro es el mismo
        objeto que el catálogo estático de Apps —lo vivo cambia por su cuenta, cada lado verifica su
        mitad y la junta no es de nadie—. Y ya había nacido con el bug: prometía *«facturale 80 mil a
        la panadería»* cuando `emitir_factura` **no existe**.

        Acá una capacidad se publica **sólo si su tool está viva**, así que la poda del hito 2 y el
        alta de la tool de facturar actualizan la guía solas.

        Requiere Bearer aunque hoy no dependa del tenant: es la superficie que le dice al usuario qué
        puede pedirle a SU copiloto, y el día que las tools varíen por tenant (poda por plan, servicios
        conectados) la firma ya está puesta. Abrirla ahora y cerrarla después es un cambio de contrato;
        dejarla cerrada no cuesta nada.
        """
        return tool_catalog.capacidades_vivas()

    # --- Connect flows per-tenant (Task 7, spec §7) -----------------------------
    # `def` (no `async def`): ambas rutas hacen I/O bloqueante sync (crypto + HTTP del gateway real)
    # -> threadpool, mismo criterio que /reply,/me,/auth/signup.

    @app.get("/mp/connect")
    def mp_connect(origen: Literal["app", "web"] = "web",
                   cliente_id: str = Depends(require_tenant)) -> dict:
        """URL de conexión OAuth de MercadoPago para ESTE tenant. El `state` cifrado lleva la cuenta y
        adónde volver; `/mp/complete` sólo conecta si la sesión es de esa misma cuenta."""
        if not url_publica():
            raise HTTPException(status_code=503, detail="falta configurar la dirección pública")
        return {"url": mp_gateway.connect_url(armar_state(crypto, cliente_id, origen))}

    # `_RutaSinEco`: un cuerpo roto da 422 sin copiar lo recibido.
    mp_rutas = APIRouter(route_class=_RutaSinEco)

    @mp_rutas.post("/mp/complete")
    async def mp_complete(body: MpCompleteIn, cliente_id: str = Depends(require_tenant)):
        datos = abrir_vuelta(crypto, body.vuelta)
        if datos is None:
            # Respuesta y no `HTTPException`: `_RutaSinEco` convierte todo 400 lanzado en 422.
            return JSONResponse(status_code=400, content={"detail": {
                "codigo": "mp_enlace_vencido", "mensaje": "El enlace venció. Tocá Conectar otra vez."}})
        # La cuenta se compara antes del canje.
        if datos["c"] != cliente_id:
            raise conflicto(MP_OTRA_CUENTA, "Ese enlace se pidió desde otra cuenta.")
        conectada = await conectar_cuenta(
            gateway=mp_gateway, cred_store=MpCredentialStore(conn_factory, cliente_id, crypto),
            start_refresh=mp_start_refresh, cliente_id=cliente_id, code=datos["code"])
        if not conectada:
            raise HTTPException(status_code=502, detail={
                "codigo": "mp_no_respondio", "mensaje": "MercadoPago no contestó. Probá de nuevo."})
        return {"conectado": True}

    app.include_router(mp_rutas)

    @app.get("/composio/connect")
    def composio_connect(service: str = "", cliente_id: str = Depends(require_tenant)) -> dict:
        """URL de conexión de un toolkit Composio para ESTE tenant (`user_id=cliente_id`, spec §7).
        `service` se valida contra los toolkits DERIVADOS de la policy real (`_composio_valid_toolkits`)
        -- nunca se reenvía un toolkit arbitrario al gateway (fail-closed ante slugs inventados)."""
        if service not in _composio_valid_toolkits():
            raise HTTPException(status_code=400, detail=f"service inválido o desconocido: {service!r}")
        return {"url": composio_gateway.authorize(user_id=cliente_id, toolkit=service)}

    @app.delete("/composio/connection")
    def composio_disconnect(service: str = "", cliente_id: str = Depends(require_tenant)) -> dict:
        """Desconecta un toolkit Composio de ESTE tenant (pedido del operador: "poder desconectar las
        apps conectadas").

        El `connection_id` NO viaja desde el cliente, ni siquiera como parámetro opcional: se
        RESUELVE server-side desde el `cliente_id` del token. Aceptar un id del request sería un BOLA
        de manual (OWASP API1:2023) -- cualquier tenant revocaría la conexión de otro probando ids.
        El parámetro es el SLUG, que no identifica nada ajeno: dos tenants que mandan
        `service=gmail` tocan cada uno lo suyo. La barrera no es una validación que se pueda olvidar,
        es que el id ajeno nunca entra al proceso (test adversarial en test_connect_endpoints.py --
        por la regla dura del repo, un control sin caso hostil ejercitado queda [UNVERIFIED]).

        Revoca TODAS las conexiones de ese toolkit, no la primera. No es defensivo: el inventario
        real del 2026-07-21 mostró un tenant con DOS conexiones `googledrive` a la vez (un reintento
        de vinculación deja la anterior colgada). Revocar una sola dejaría la otra viva y
        `/catalog` seguiría diciendo "conectado" después de que el usuario desconectó -- la acción
        mentiría. Se revocan también las no-ACTIVE (EXPIRED/INITIATED): son justamente el residuo que
        el usuario quiere sacarse de encima.

        404 cuando el tenant no tiene ese toolkit: sin eso, "desconectar" algo que nunca estuvo
        conectado respondería `desconectado: true` sobre un no-op silencioso."""
        if service not in _composio_known_toolkits():
            raise HTTPException(status_code=400, detail=f"service inválido o desconocido: {service!r}")
        mias = [c for c in composio_gateway.list_connections(cliente_id)
                if (c["toolkit"] or "").lower() == service.lower()]
        if not mias:
            raise HTTPException(status_code=404, detail=f"el tenant no tiene {service!r} conectado")
        for c in mias:
            composio_gateway.revoke(c["id"])
        composio_gateway.invalidate(cliente_id)  # D1: sin esto, `/me`/`/catalog` mienten "conectado" hasta que venza el TTL
        return {"desconectado": True, "revocadas": len(mias)}

    @app.delete("/mp/connection")
    def mp_disconnect(cliente_id: str = Depends(require_tenant)) -> dict:
        """Desconecta MercadoPago de ESTE tenant borrando sus credenciales cifradas.

        Mismo criterio que `composio_disconnect`: no recibe identificador alguno del cliente, el
        `cliente_id` sale del token y el store filtra por él. 404 si no había nada (rowcount 0), para
        no responder "desconectado" sobre un no-op.

        Alcance HONESTO, ver `MpCredentialStore.delete_all`: el copiloto pierde el acceso, pero el
        token NO se revoca del lado de MercadoPago -- sigue vivo upstream hasta expirar."""
        borradas = MpCredentialStore(conn_factory, cliente_id, crypto).delete_all()
        if not borradas:
            raise HTTPException(status_code=404, detail="el tenant no tiene MercadoPago conectado")
        return {"desconectado": True, "revocadas": borradas}

    # --- SIN auth (spec §5.3) ---------------------------------------------------

    @app.post("/auth/signup")
    def signup(body: SignupIn, despues: BackgroundTasks) -> dict:
        # Admin-mediado (disable_signup:true en fusion): crea el user + la fila `tenants` + el
        # claim (Task 3). Sin `require_tenant` -- todavía no hay tenant al momento del signup.
        # `def` (no async): httpx sync + psycopg2 -> threadpool, no bloquea el loop.
        #
        # Sin gate: alta self-service (SM-C2 / Ítem 11, decisión del operador 2026-10-14). Esta es la
        # frontera HTTP por la que entra un desconocido; si alguna vez vuelve una barrera, va ACÁ y no
        # en `signup_and_provision` (la usa también el provisioning interno: meterle el gate obligaría
        # a inventarle un bypass, la forma habitual de que un fail-closed se vuelva fail-open).
        result = signup_and_provision(email=body.email, password=body.password, gotrue=gotrue,
                                      conn_factory=conn_factory)
        if asegurar_tareas is not None:
            despues.add_task(asegurar_tareas, result["cliente_id"])
        return {"email": result["email"], "cuenta_nueva": result["cuenta_nueva"]}

    @app.post("/auth/login")
    def login(body: LoginIn) -> dict:
        """Proxy de login mismo-origen (Task 6): el frontend NUNCA habla directo con GoTrue (sin
        CORS, sin anon key en el browser) -- manda email/password acá y este endpoint hace el
        password-grant server-side (`GoTrueAdmin.password_grant`) y reenvía el token tal cual.
        `def` (no async): password_grant es I/O bloqueante sync (httpx.Client) -> threadpool, mismo
        criterio que /auth/signup. Nunca loguea password ni token (regla dura de secretos)."""
        try:
            return gotrue.password_grant(body.email, body.password)
        except InvalidCredentials:
            raise HTTPException(status_code=401, detail="credenciales inválidas")

    # --- cambiar contraseña / mail de la PROPIA cuenta (K-12) ------------------------------------
    # Sólo con `require_claims` (necesita el email del token para reautenticar). El Bearer de la request
    # es lo que se reenvía a GoTrue: ninguna de las dos rutas acepta un identificador de cuenta en el
    # body, así que un token de A no tiene forma de apuntar a B (test adversarial en `test_cambiar_cuenta.py`).
    if require_claims is not None:
        def _bearer(request: Request) -> str:
            auth = request.headers.get("authorization", "")
            return auth[7:].strip() if auth.lower().startswith("bearer ") else ""

        @app.post("/auth/cambiar-contrasena")
        def cambiar_contrasena(body: CambiarContrasenaIn, request: Request,
                               cliente_id: str = Depends(require_tenant),
                               claims: dict = Depends(require_claims)) -> dict:
            """Reautentica con la contraseña ACTUAL (`password_grant`, 401 propio si no coincide) y sólo
            entonces cambia la contraseña con el Bearer del usuario. Nunca loguea contraseñas."""
            email = claims.get("email")
            if not email:
                raise HTTPException(status_code=400, detail={
                    "codigo": "cuenta_sin_email", "mensaje": "Esta cuenta no tiene un email asociado."})
            if len(body.contrasena_nueva) < MINIMO_CONTRASENA:
                raise HTTPException(status_code=422, detail={
                    "codigo": "contrasena_invalida",
                    "mensaje": f"La contraseña nueva necesita al menos {MINIMO_CONTRASENA} caracteres."})
            try:
                gotrue.password_grant(email, body.contrasena_actual)
            except InvalidCredentials:
                raise HTTPException(status_code=401, detail={
                    "codigo": "contrasena_actual_incorrecta",
                    "mensaje": "La contraseña actual no coincide."})
            try:
                gotrue.update_user(_bearer(request), {"password": body.contrasena_nueva})
            except GoTrueUserError as e:
                if e.codigo == "same_password":
                    mensaje = "La contraseña nueva tiene que ser distinta de la actual."
                elif e.codigo == "weak_password":
                    mensaje = "La contraseña nueva es muy débil: probá con otra más larga."
                else:
                    raise HTTPException(status_code=502, detail={
                        "codigo": "no_se_pudo_cambiar", "mensaje": "No pudimos cambiar la contraseña ahora."})
                raise HTTPException(status_code=422, detail={"codigo": "contrasena_invalida", "mensaje": mensaje})
            return {"ok": True}

        @app.post("/auth/cambiar-email")
        def cambiar_email(body: CambiarEmailIn, request: Request,
                          cliente_id: str = Depends(require_tenant)) -> dict:
            """Pide el cambio al mail nuevo. GoTrue lo deja PENDIENTE hasta que se confirme desde el mail:
            `email` sigue siendo el viejo hasta entonces (por eso `confirmacion_pendiente: true`, nunca
            «cambiado»)."""
            nuevo = (body.email_nuevo or "").strip()
            if not _EMAIL_VALIDO.fullmatch(nuevo):
                raise HTTPException(status_code=400, detail={
                    "codigo": "email_invalido", "mensaje": "Ese email no es una dirección válida."})
            try:
                gotrue.update_user(_bearer(request), {"email": nuevo})
            except GoTrueUserError as e:
                if e.codigo == "email_exists":
                    raise conflicto(EMAIL_YA_REGISTRADO, "Ese email ya está en uso.")
                if e.codigo == "validation_failed":
                    raise HTTPException(status_code=400, detail={
                        "codigo": "email_invalido", "mensaje": "Ese email no es una dirección válida."})
                raise HTTPException(status_code=502, detail={
                    "codigo": "no_se_pudo_cambiar", "mensaje": "No pudimos pedir el cambio de email ahora."})
            return {"ok": True, "confirmacion_pendiente": True}

    @app.post("/auth/refresh")
    def refresh(body: RefreshIn) -> dict:
        """Renueva el token sin re-login (sesión persistente hasta que el usuario cierre sesión). SIN
        auth: el refresh_token ES la credencial. `def` (httpx sync -> threadpool, mismo criterio que
        /auth/login). Nunca loguea el token."""
        try:
            return gotrue.refresh_grant(body.refresh_token)
        except InvalidCredentials:
            raise HTTPException(status_code=401, detail="sesión expirada")

    @app.post("/auth/google/id-token")
    def google_id_token(body: GoogleIdTokenIn) -> dict:
        """Sign-in nativo de Google (Credential Manager en Android, sin browser): la app manda el
        `id_token` que ya emitió Google nativamente y este endpoint hace el id_token-grant
        server-side contra GoTrue (mismo motivo que `/auth/login`: el cliente nunca habla directo con
        GoTrue -- sin apikey en el device). SIN auth: el id_token de Google ES la credencial, igual
        que el refresh_token en `/auth/refresh`. `def` (httpx sync -> threadpool, mismo criterio que
        el resto de `/auth/*`).

        Same contrato de respuesta que `/auth/login` (access_token/refresh_token de GoTrue, no de
        Google) -- el cliente sigue el mismo camino post-login (incl. `POST /auth/oauth/ensure-tenant`
        si el `/me` subsiguiente da 403 por ser first-login)."""
        try:
            return gotrue.id_token_grant(body.id_token)
        except InvalidCredentials:
            raise HTTPException(status_code=401, detail="id_token de Google inválido")

    # --- first-login OAuth externo (Google): self-provisioning del tenant (Fase 5) --------------
    # Requiere token VÁLIDO (mismo gate + iss propio que require_tenant) pero NO fila de tenant: el
    # user ya existe en GoTrue (alta self-service del proveedor) y este endpoint da de alta su tenant.
    # Se registra SOLO si el composition root inyecta `require_claims` (serve.py siempre lo hace).
    if require_claims is not None:
        @app.post("/auth/oauth/ensure-tenant")
        def oauth_ensure_tenant(despues: BackgroundTasks,
                                claims: dict = Depends(require_claims)) -> dict:
            """El frontend lo llama UNA vez tras el redirect de Google (antes de usar el resto de la
            API). Provisiona el tenant (idempotente) SOLO si el login es de un proveedor OAuth EXTERNO
            — nunca 'email'/'phone', cuyo alta es admin-mediada (evita self-signup por la puerta de
            atrás). Devuelve {cliente_id}. 403 si el provider no es OAuth externo; 400 si falta email."""
            app_md = claims.get("app_metadata") or {}
            provider = app_md.get("provider", "")
            providers = app_md.get("providers") or []
            is_oauth = provider not in ("", "email", "phone") or any(
                p not in ("email", "phone") for p in providers)
            if not is_oauth:
                raise HTTPException(status_code=403,
                                    detail="self-provisioning solo para login con proveedor OAuth externo")
            email = claims.get("email")
            if not email:
                raise HTTPException(status_code=400, detail="el token no trae email")
            # C4.1: el chequeo de "provider OAuth externo" de arriba NO es una barrera de alta —
            # sólo dice POR DÓNDE entró, no si esta persona está invitada. Sin esto, cualquier
            # cuenta de Google del planeta se autoprovisionaba un tenant.
            if not _email_en_allowlist(email):
                raise HTTPException(status_code=403, detail="alta por invitación: email no habilitado")
            result = provision_oauth_tenant(auth_user_id=claims["sub"], email=email,
                                            gotrue=gotrue, conn_factory=conn_factory)
            if asegurar_tareas is not None:
                despues.add_task(asegurar_tareas, result["cliente_id"])
            return {"cliente_id": result["cliente_id"]}

    @app.get("/healthz")
    def healthz() -> dict:
        return {"status": "ok", "sha": _build_sha, "arrancado": _arrancado_en}

    @app.post(RUTA_CANARIO)
    def canario(cliente_id: str = Depends(require_tenant)) -> dict:
        """Prueba de vida del manejo de errores: lanza un error DELIBERADO por el camino real.

        Va **autenticada** y no en `/healthz` por dos motivos, y los dos son el punto del canario:
        sin `require_tenant` no hay tenant declarado, y sin tenant la costura no deposita — con lo
        cual el canario mediría un camino distinto al que quiere vigilar. Y el trauma tiene que
        quedar en un tenant real para atravesar el `WITH CHECK` de la policy de RLS.

        No devuelve nada: `disparar()` lanza, la costura lo convierte en el 500 con `codigo` de
        siempre y lo deposita. El `return` sólo se alcanza con el canario apagado.
        """
        disparar_canario(cliente_id)
        return {"status": "canario apagado", "cliente_id": cliente_id}

    # `/mp/callback` y `/mp/webhook` ya construidos en `mp_app` (create_mp_app) con su propia
    # barrera (state cifrado / x-signature). `include_router` copia sus rutas absolutas al front-door
    # SIN heredar `require_tenant` -- MercadoPago no manda JWT del tenant en sus llamadas.
    app.include_router(mp_app.router)
    # `/afip/*` (perfil fiscal + alta ARCA, pantalla de Ajustes). Opcional para no romper los tests que
    # construyen el front-door sin AFIP; en producción `serve.py` siempre lo inyecta. Sus rutas ya traen
    # su propia barrera `Depends(require_tenant)`.
    if afip_app is not None:
        app.include_router(afip_app.router)
    # `/presupuestos/*` y `/perfil-negocio` (presupuestos + perfil del negocio y soul del copiloto).
    # Mismo criterio que `afip_app`: opcional para no romper los tests que arman el front-door sin
    # esto, y sus rutas ya traen su propia barrera `Depends(require_tenant)`.
    if presupuestos_app is not None:
        app.include_router(presupuestos_app.router)
    if gastos_app is not None:
        app.include_router(gastos_app.router)
    if clientes_app is not None:
        app.include_router(clientes_app.router)
    # `/contabilidad/resumen` (agregación de caja/gastos/facturado/clientes, hito-C). Mismo criterio
    # opcional; sus rutas traen su propia barrera `Depends(require_tenant)`.
    if contabilidad_app is not None:
        app.include_router(contabilidad_app.router)
    # `/actividad` (feed unificado: "Recientes" + búsqueda por `funcion`/`q`, `actividad_web.py`
    # sobre la unión de `actividad_store`). Sus rutas traen su propia barrera `Depends(require_tenant)`.
    # ⚠️ HISTORIA (no re-introducir): hasta 2026-07-22 vivía acá arriba un stub `@app.get("/actividad")`
    # directo sobre `app` que devolvía 501 (modelo viejo "entradas firmadas", clínico). Las rutas
    # directas se registran ANTES que los `include_router`, así que ese stub GANABA y ensombrecía
    # este router real EN SILENCIO — sin conflicto de git, sin error: código verde, front-door tapado.
    # Se borró (rama `fix/actividad-stub-shadow`) y el test `test_actividad_no_es_stub_501_*` es el
    # guard de esa regresión exacta. Nunca vuelvas a definir `/actividad` directo sobre `app`.
    if actividad_app is not None:
        app.include_router(actividad_app.router)
    # `/admin/*` — Consola de Operador (CONS0b). El módulo entero es opcional (None si el
    # composition root no arma `require_admin`): "el módulo no se monta si el claim no está"
    # (specs §7) empieza acá — sin `admin_app`, `/admin/*` ni siquiera existe como ruta.
    if admin_app is not None:
        app.include_router(admin_app.router)
    # `/inteligencia/*` (portada de negocio; gráficos y chat vienen después sobre la misma capa de
    # queries). Sus rutas traen su propia barrera `Depends(require_tenant)`. Mismo criterio opcional.
    if inteligencia_app is not None:
        app.include_router(inteligencia_app.router)
    # `/mi-dia/*` (hito 7 — Kanban + detector proactivo). Mismo criterio opcional que el resto.
    if mi_dia_app is not None:
        app.include_router(mi_dia_app.router)
    # `/cuenta/*` (SEC-D8: exportar y borrar los datos del propio usuario). Barrera propia por ruta.
    if cuenta_app is not None:
        app.include_router(cuenta_app.router)
    # `/app/version` (versión mínima de la app): pública y sin estado, configurada por entorno.
    app.include_router(create_app_version_app().router)

    # `/app/fallas` (E1.13b): las fallas de la app móvil van a la misma DLQ que lee la consola.
    app.include_router(create_fallas_app(require_tenant=require_tenant,
                                         conn_factory=conn_factory).router)

    # SPA mismo-origen (Task 8): se monta al final -> no ensombrece ninguna ruta de API/MP de arriba.
    # No-op si todavía no hay build (front-door API-only hasta que `sync-web.sh` produzca el `dist`).
    _mount_spa(app)

    return app
