"""apps/copiloto/serve.py — entrypoint ASGI real del front-door (Task 11, deploy vivo).

Composition root de PRODUCCIÓN: arma TODOS los recursos reales (Temporal client, conn_factory
Postgres, crypto, gateways MP/Composio, GoTrue admin, `require_tenant`) y corre uvicorn EN EL
MISMO event loop que conectó el `Client` de Temporal.

Por qué no `asyncio.run(...)` a nivel de módulo + `uvicorn web:app` desde CLI: `Client.connect` es
async y su conexión queda atada al loop que estaba corriendo en ese momento. Si ese loop se cierra
(como pasaría si se conectara el client con un `asyncio.run` propio y LUEGO se le entregara la app
resultante a un proceso `uvicorn` externo, que abre su PROPIO loop) el client queda huérfano de un
loop muerto -> revienta en el primer request real. La única forma correcta con temporalio + uvicorn
embebido es: UN solo `asyncio.run` que abre el loop una vez, conecta el `Client` DENTRO de ese loop,
arma la app, y le pasa el control a `uvicorn.Server(...).serve()` (coroutine) en el MISMO loop —
nunca `uvicorn.run()`, que arranca su propio loop internamente.

Puerto/host parametrizables (cero hardcoding, regla de oro del proyecto): el default
(127.0.0.1:8099) refleja la ruta Caddy YA registrada en el VPS (`copiloto.*` -> 127.0.0.1:8099,
ver `deploy/copiloto/Caddyfile.snippet`); un 2º entorno solo necesita setear `COPILOTO_WEB_PORT`
distinto, cero refactor.

Import-safe (Task 11 self-review): NINGÚN `os.environ[...]` obligatorio corre a nivel de módulo —
todos viven dentro de `_serve()`, invocado recién al arrancar el proceso real. Permite testear el
wiring (`tests/test_serve.py`) sin Temporal/Postgres/GoTrue reales."""
from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path

from _paths import ensure_paths
ensure_paths()

import psycopg2
from fastapi import Depends
import uvicorn
from temporalio.client import Client
from temporalio.common import WorkflowIDConflictPolicy

from clients.agent.channels.web import WebChannelAdapter
from clients.agent.providers.composio_gateway import ComposioGateway
from clients.agent.providers.crypto import FernetCrypto
from clients.agent.providers.mercadopago_gateway import MercadoPagoGateway

import services
from auth import es_admin, make_require_admin, make_require_claims, make_require_tenant
from calendar_policy import CALENDAR_POLICY
from memory_provider import build_memory_provider
import log_redact
from conn_pool import pool_de_conexiones
from contexto_tenant import conexion_con_tenant
from deposito_traumas import fabrica_desde
from mp_credential_store import MpCredentialStore
from mp_payment_store import MpPaymentStore
from mp_web import create_mp_app
from onboarding import GoTrueAdmin
from reply_store import make_pg_reply_sink
from actividad_al_hilo import make_publicar_actividad
from web import (create_web_app, make_abrir_borrador_de_presupuesto, make_asegurar_tareas, make_confirmar_anulacion,
                 make_cancelar_factura, make_confirmar_factura, make_consultar_anulacion,
                 make_consultar_factura,
                 make_listar_facturas_pendientes,
                 make_consultar_onboarding, make_iniciar_anulacion, make_iniciar_factura,
                 make_signal_anulacion, make_signal_factura, make_start_onboarding,
                 make_start_refresh)
from afip_comprobante_store import AfipComprobanteStore
from afip_credential_store import AfipCredentialStore, AfipPerfilStore, AfipSecretHandoff
from afip_web import create_afip_app
from cobro_store import CobroStore
from concepto_store import ConceptoStore
from trabajo_store import TrabajoStore
from perfil_negocio_store import PerfilNegocioStore
from presupuesto_doc import generar_doc as generar_doc_presupuesto
from presupuesto_store import PresupuestoStore
from presupuestos_web import create_presupuestos_app
from gastos_web import create_gastos_app
from clientes_web import create_clientes_app
from contabilidad_web import create_contabilidad_app
from actividad_web import create_actividad_app
from admin_web import create_admin_app
from inteligencia_web import create_inteligencia_app
from inteligencia_queries import InteligenciaQueries
from mi_dia_orquestador import avanzar_tablero
from mi_dia_tarjeta_store import TarjetaStore
from mi_dia_web import create_mi_dia_app
from mi_dia_vencimientos import make_listar_vencimientos
from cuenta_web import create_cuenta_app
from tenant_erasure_workflow import TenantErasureWorkflow, workflow_id as erasure_workflow_id
from actividad_store import ActividadStore
from cliente_store import ClienteStore
from gasto_store import GastoStore

# Todos con default -> el módulo importa sin reventar aunque el proceso no haya seteado nada
# todavía (los env realmente OBLIGATORIOS -- DATABASE_URL, SUPABASE_JWT_SECRET, COPILOTO_FERNET_KEY,
# SUPABASE_URL, SERVICE_ROLE_KEY, MP_CLIENT_ID/SECRET/REDIRECT_URI -- se leen recién dentro de
# `_serve()`, al arrancar el proceso real).
TEMPORAL_TARGET = os.environ.get("TEMPORAL_TARGET", "localhost:7233")
TEMPORAL_NAMESPACE = os.environ.get("TEMPORAL_NAMESPACE", "default")
WEB_HOST = os.environ.get("COPILOTO_WEB_HOST", "127.0.0.1")
WEB_PORT = int(os.environ.get("COPILOTO_WEB_PORT", "8099"))


def _conn_factory_from_env():
    """Mismo patrón que `worker_b.py::main`: una conexión psycopg2 autocommit por préstamo, ahora
    detrás de un pool (C4, auditoría lote C — ver `conn_pool.py`) en vez de un `psycopg2.connect`
    directo por llamada. Lazy a propósito -- `DATABASE_URL` recién se lee cuando el proceso real
    arranca `_serve()`, nunca al importar el módulo (import-safety, ver docstring)."""
    db_url = os.environ["DATABASE_URL"]
    minconn = int(os.environ.get("COPILOTO_DB_POOL_MIN", "10"))
    maxconn = int(os.environ.get("COPILOTO_DB_POOL_MAX", "10"))
    conn_factory = pool_de_conexiones(db_url, minconn=minconn, maxconn=maxconn)

    # Toda conexión nace declarándole a la base de qué tenant es la operación en curso. Sin esto, el
    # RLS con `FORCE` no tendría cómo filtrar y la app vería 0 filas. Ver `contexto_tenant.py`.
    return conexion_con_tenant(conn_factory)


async def _serve() -> None:
    """Composition root real, EN el loop del proceso (ver docstring del módulo). Conecta Temporal
    primero (todo lo que dependa de `client` -- `mp_app.start_refresh`, `/chat` -- lo hace desde acá
    en adelante, nunca desde un loop distinto)."""
    client = await Client.connect(TEMPORAL_TARGET, namespace=TEMPORAL_NAMESPACE)

    conn_factory = _conn_factory_from_env()
    crypto = FernetCrypto()
    mp_gateway = MercadoPagoGateway()
    # Misma unión que build_worker_config (worker_b.py): Calendar (verbo 'book') + policies de los
    # módulos de servicio por discovery -- cero drift entre lo que el worker ejecuta y lo que el
    # front-door ofrece conectar (_composio_valid_toolkits en web.py deriva de la MISMA unión).
    composio_gateway = ComposioGateway({**CALENDAR_POLICY, **services.merged_policy()})
    # `COPILOTO_JWT_ISSUER` (opcional): presente cuando el copiloto corre contra su GoTrue DEDICADA
    # → require_tenant valida además el `iss` propio (cierra el SSO-by-accident de la infra compartida).
    # Ausente (legacy / pre-cutover) → sin verificación de iss, comportamiento idéntico al de fusion.
    # iss-enforcement FAIL-CLOSED (review M4): con la GoTrue DEDICADA, `COPILOTO_DEDICATED_GOTRUE=true`
    # (lo setea repoint-env.sh en el cutover). Con el flag en true, la AUSENCIA de COPILOTO_JWT_ISSUER
    # aborta el arranque en vez de desactivar el control en silencio por env-drift. Sin el flag (rollback
    # a fusion, que no valida iss), el issuer es opcional → no rompe el rollback.
    issuer = os.environ.get("COPILOTO_JWT_ISSUER")
    if os.environ.get("COPILOTO_DEDICATED_GOTRUE", "").strip().lower() in ("1", "true", "yes") and not issuer:
        raise RuntimeError(
            "COPILOTO_DEDICATED_GOTRUE=true pero COPILOTO_JWT_ISSUER falta/vacío: el iss-enforcement "
            "quedaría desactivado en silencio (SSO-by-accident reabierto). Fail-closed: seteá el issuer "
            "(o quitá el flag para volver a fusion).")
    require_tenant = make_require_tenant(
        secret=os.environ["SUPABASE_JWT_SECRET"], conn_factory=conn_factory, issuer=issuer)
    # Mismo secreto+issuer, SIN exigir tenant: para el first-login OAuth (Google) donde el user ya
    # existe en GoTrue pero aún no tiene fila de tenant (POST /auth/oauth/ensure-tenant).
    require_claims = make_require_claims(secret=os.environ["SUPABASE_JWT_SECRET"], issuer=issuer)
    # CONS0b: gate de `/admin/*` (Consola de Operador). Mismo secreto+issuer que los otros dos;
    # el claim vive en `app_metadata.copiloto_admin` (ver docstring en auth.py). Sin fila de
    # tenant -- el operador es un actor de la app, no de un tenant (specs §2).
    require_admin = make_require_admin(secret=os.environ["SUPABASE_JWT_SECRET"], issuer=issuer)
    gotrue = GoTrueAdmin.from_env()

    mp_app = create_mp_app(
        gateway=mp_gateway, crypto=crypto,
        cred_store_factory=lambda cid: MpCredentialStore(conn_factory, cid, crypto),
        payment_store_factory=lambda cid: MpPaymentStore(conn_factory, cid),
        cobro_store_factory=lambda cid: CobroStore(conn_factory, cid),
    )
    # AFIP (Ajustes): perfil fiscal + alta ARCA. El alta arranca el workflow durable y el estado se lee
    # por query — la pantalla muestra progreso real durante los minutos que tarda el RPA de AfipSDK.
    def es_admin_dep(claims: dict = Depends(require_claims)) -> bool:
        return es_admin(claims)

    # SM-P19 B: lo que se GUARDA en una función aparece como turno en el chat, por el MISMO sink que usa
    # el worker y que lee `GET /reply` — un solo camino de escritura (ver `actividad_al_hilo`).
    publicar_actividad = make_publicar_actividad(make_pg_reply_sink(conn_factory))

    afip_app = create_afip_app(
        require_tenant=require_tenant,
        es_admin_dep=es_admin_dep,
        perfil_store_factory=lambda cid: AfipPerfilStore(conn_factory, cid),
        cred_store_factory=lambda cid: AfipCredentialStore(conn_factory, cid, crypto),
        handoff_factory=lambda cid: AfipSecretHandoff(conn_factory, cid, crypto),
        start_onboarding=make_start_onboarding(client),
        consultar_onboarding=make_consultar_onboarding(client),
        comprobante_store_factory=lambda cid: AfipComprobanteStore(conn_factory, cid),
        cobro_store_factory=lambda cid: CobroStore(conn_factory, cid),
        iniciar_factura=make_iniciar_factura(client),
        listar_pendientes=make_listar_facturas_pendientes(client),
        consultar_factura=make_consultar_factura(client),
        signal_factura=make_signal_factura(client),
        confirmar_factura=make_confirmar_factura(client),
        cancelar_factura=make_cancelar_factura(client),
        confirmar_anulacion=make_confirmar_anulacion(client),
        iniciar_anulacion=make_iniciar_anulacion(client),
        consultar_anulacion=make_consultar_anulacion(client),
        signal_anulacion=make_signal_anulacion(client),
        # El MISMO gateway Composio del agente: sirve `drive_conectado` en `GET /afip/estado` para que
        # Ajustes diga el HECHO ("Drive no está conectado") en vez de una advertencia preventiva.
        composio_gateway=composio_gateway,
        publicar_actividad=publicar_actividad,
    )

    # Presupuestos + perfil del negocio. `generar_doc` corre en threadpool desde el endpoint (habla con
    # Google por HTTP sync) y NUNCA hace fallar la creación: el presupuesto vive en Postgres, el Doc es
    # una proyección.
    def _generar_doc(cid: str, presupuesto: dict) -> dict:
        perfil = PerfilNegocioStore(conn_factory, cid).get()
        res = generar_doc_presupuesto(composio_gateway, user_id=str(cid), presupuesto=presupuesto,
                                      perfil_negocio=perfil)
        return res.como_dict()

    presupuestos_app = create_presupuestos_app(
        require_tenant=require_tenant,
        perfil_negocio_store_factory=lambda cid: PerfilNegocioStore(conn_factory, cid),
        presupuesto_store_factory=lambda cid: PresupuestoStore(conn_factory, cid),
        concepto_store_factory=lambda cid: ConceptoStore(conn_factory, cid),
        # El CUIT del tenant sale de su credencial AFIP (única fuente), igual que en `/afip/estado`.
        afip_cred_store_factory=lambda cid: AfipCredentialStore(conn_factory, cid, crypto),
        # Mismo flujo que `/afip/facturas` —el gate de confirmación sigue siendo el único lugar donde
        # se emite— pero el borrador se abre con `make_abrir_borrador_de_presupuesto`, no con
        # `make_iniciar_factura`: acá el `factura_id` deriva del presupuesto para que tocar "Facturar"
        # dos veces devuelva el MISMO borrador en vez de crear otro (ver el docstring del endpoint).
        abrir_borrador=make_abrir_borrador_de_presupuesto(client),
        consultar_factura=make_consultar_factura(client),
        signal_factura=make_signal_factura(client),
        cancelar_factura=make_cancelar_factura(client),
        generar_doc=_generar_doc,
        # D2: el fallo del Doc se atrapa y degrada DENTRO del endpoint (nunca llega a la costura C2
        # global), así que necesita su propia fábrica de DLQ — misma `conn_factory` que usa C2.
        traumas=fabrica_desde(conn_factory),
        publicar_actividad=publicar_actividad,
    )

    gastos_app = create_gastos_app(
        require_tenant=require_tenant,
        gasto_store_factory=lambda cid: GastoStore(conn_factory, cid),
        trabajo_store_factory=lambda cid: TrabajoStore(conn_factory, cid),
        publicar_actividad=publicar_actividad,
    )

    clientes_app = create_clientes_app(
        require_tenant=require_tenant,
        cliente_store_factory=lambda cid: ClienteStore(conn_factory, cid),
        publicar_actividad=publicar_actividad,
    )

    contabilidad_app = create_contabilidad_app(
        require_tenant=require_tenant,
        cobro_store_factory=lambda cid: CobroStore(conn_factory, cid),
        gasto_store_factory=lambda cid: GastoStore(conn_factory, cid),
        afip_comprobante_store_factory=lambda cid: AfipComprobanteStore(conn_factory, cid),
        categoria_monotributo_factory=lambda cid: AfipPerfilStore(conn_factory, cid).categoria_monotributo(),
    )

    actividad_app = create_actividad_app(
        require_tenant=require_tenant,
        actividad_store_factory=lambda cid: ActividadStore(conn_factory, cid),
    )

    # CONS2: mismo patrón que `_conn_dlq_factory` de `worker_b.py` -- cruda a propósito (cross-tenant
    # por diseño, `BYPASSRLS`), `None` si el rol no está provisionado en este entorno (test-db.sh
    # local sin `test-db.sh --export`, o un VPS donde `provision-rol-consola.sh` no corrió todavía).
    _consola_dsn = os.environ.get("COPILOTO_CONSOLA_DSN")

    def _consola_conn_factory():  # noqa: ANN202
        conn = psycopg2.connect(_consola_dsn)
        conn.autocommit = True
        return conn

    _task_queue = os.environ.get("AGENT_B_TASK_QUEUE", "agent-emprendedor")

    async def iniciar_borrado(cliente_id: str, solicitante: str, email: str) -> None:
        """SEC-D8. `id` determinístico + USE_EXISTING: pedir el borrado dos veces reusa el mismo."""
        await client.start_workflow(
            TenantErasureWorkflow.run, args=[cliente_id, solicitante, email],
            id=erasure_workflow_id(cliente_id), task_queue=_task_queue,
            id_conflict_policy=WorkflowIDConflictPolicy.USE_EXISTING)

    admin_app = create_admin_app(
        iniciar_borrado=iniciar_borrado,
        require_admin=require_admin, temporal_client=client,
        # Mismo nombre de env var que `worker_b.AGENT_B_TASK_QUEUE` -- no se importa de ahí porque
        # `worker_b.py` es un proceso SEPARADO (ver su docstring); acoplar los dos módulos por un
        # import cruzaría esa frontera por una sola constante.
        temporal_task_queue=os.environ.get("AGENT_B_TASK_QUEUE", "agent-emprendedor"),
        consola_conn_factory=_consola_conn_factory if _consola_dsn else None,
        # CONS7: las acciones que MUTAN (suspender/reactivar tenant, reintentar trauma) necesitan
        # escribir `tenants`/`copiloto_auditoria` -- `consola_conn_factory` es `SELECT`-only. El
        # MISMO `conn_factory` (rol dueño, ya envuelto con `conexion_con_tenant`) que usa el resto
        # de la app; cero conexión nueva.
        conn_factory=conn_factory)

    cuenta_app = create_cuenta_app(require_tenant=require_tenant, conn_factory=conn_factory,
                                   iniciar_borrado=iniciar_borrado)

    inteligencia_app = create_inteligencia_app(
        require_tenant=require_tenant,
        queries_factory=lambda cid: InteligenciaQueries(conn_factory, cid),
    )

    mi_dia_app = create_mi_dia_app(
        require_tenant=require_tenant,
        tarjeta_store_factory=lambda cid: TarjetaStore(conn_factory, cid),
        avanzar_tablero_fn=lambda cid: avanzar_tablero(
            conn_factory, cid, composio_conexiones=lambda: composio_gateway.list_connections(cid)),
        composio_gateway=composio_gateway,
        listar_vencimientos=make_listar_vencimientos(conn_factory, crypto),
    )

    # Solo para normalize_inbound del /chat (route_inbound); el reply_sink real que sirve /reply es
    # el mismo make_pg_reply_sink que usa el worker (Task 5) -- un solo camino de escritura.
    adapter = WebChannelAdapter(reply_sink=make_pg_reply_sink(conn_factory))

    # Warm de la memoria (perceived latency): el front-door precalienta el grafo del emprendedor en
    # `POST /warm` (el front lo dispara al abrir la app / volver al chat, ANTES del 1er mensaje). Se
    # construye desde los MISMOS GRAPHITY_* que el worker (`build_memory_provider`, fuente única) → None si
    # faltan → `/warm` no-op. Best-effort: el warm nunca tumba el turno (es latencia, no correctitud).
    memory_provider = build_memory_provider(os.environ)
    print("copiloto web warm: " + ("ON (Graphity)" if memory_provider is not None
                                    else "OFF (sin GRAPHITY_BASE_URL/API_KEY)"), flush=True)

    app = create_web_app(
        temporal_client=client, adapter=adapter, conn_factory=conn_factory,
        require_tenant=require_tenant, require_claims=require_claims, mp_app=mp_app,
        mp_start_refresh=make_start_refresh(client),
        afip_app=afip_app, presupuestos_app=presupuestos_app, gastos_app=gastos_app,
        clientes_app=clientes_app, contabilidad_app=contabilidad_app, actividad_app=actividad_app,
        inteligencia_app=inteligencia_app,
        mi_dia_app=mi_dia_app, cuenta_app=cuenta_app,
        admin_app=admin_app,
        gotrue=gotrue,
        mp_gateway=mp_gateway, composio_gateway=composio_gateway,
        warm_fn=(memory_provider.warm if memory_provider is not None else None),
        asegurar_tareas=make_asegurar_tareas(client),
        # H-A4-10: mismo secreto+issuer que `require_tenant` -- el rate-limit cupa por usuario, no por IP.
        jwt_secret=os.environ["SUPABASE_JWT_SECRET"], jwt_issuer=issuer,
        # `transcribe` sin inyectar -- `create_web_app` usa su default de producción
        # (`_default_transcribe`/GroqSTT, lazy sobre `GROQ_API_KEY`); menos invasivo que construirlo
        # acá y no duplica el criterio "cuál transcriber usa /chat/audio" en dos módulos.
    )

    log_redact.instalar()  # SEC-C5-1: el CUIT de la querystring no debe llegar al journal
    server = uvicorn.Server(uvicorn.Config(app, host=WEB_HOST, port=WEB_PORT, log_level="info"))
    print(f"copiloto web up on {WEB_HOST}:{WEB_PORT} (Temporal {TEMPORAL_TARGET}/{TEMPORAL_NAMESPACE})",
          flush=True)
    await server.serve()


def main() -> None:
    asyncio.run(_serve())


if __name__ == "__main__":
    main()
