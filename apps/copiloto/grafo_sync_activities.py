"""Activity del Schedule incremental de sync evento→grafo — BETA-G0.

Lee `copiloto_eventos` desde el cursor del tenant (`grafo_sync_store.GrafoSyncStore`), mapea con
`grafo_mapeo` (evento + estado, con el `orden` REAL = `id` bigserial del log, nunca un índice
sintético) y postea con `GrafoWriter`. Corre fuera del sandbox de Temporal (mismo criterio que
`mi_dia_schedule_activities.py`): abre conexiones psycopg2 de verdad y hace HTTP real a Graphity.

**Invalidación incremental — el porqué del loop propio.** `construir_datasets_estado` (el atajo de
`grafo_mapeo.py`) sólo sirve para la carga histórica: conoce el futuro completo de una pasada. Acá cada
corrida sólo ve su tramo nuevo, así que hace falta recordar qué transición estaba vigente ANTES de este
batch (`GrafoSyncStore.vigente`, sembrado desde la corrida anterior) y encadenar las supersesiones que
ocurren DENTRO del batch mismo — dos transiciones del mismo `(entidad, campo)` en la misma corrida. El
addendum de ontología ya lo prescribe: "para el modo incremental de producción, la sesión de ingesta
arma su propio loop evento-a-evento reusando `MapeadorEstado.procesar`/`edge_uuid_de`".
"""
from __future__ import annotations

import asyncio
import itertools
from dataclasses import dataclass
from typing import Callable

from temporalio import activity

from contexto_tenant import conexion_con_tenant, tenant
from grafo_mapeo import (CAMPO_REGISTRO, NEGOCIO_SIN_NOMBRE, REVISABLES, MapeadorEstado,
                         MapeadorEvento, edge_uuids_de_transicion, edge_uuids_del_alta, ontologia)
from grafo_sync_store import GrafoSyncStore
from grafo_writer import GrafoWriter, Invalidacion
from graphity_structured_client import GraphityStructuredClient

#: Novedades que lee y escribe cada llamada: acota memoria y tiempo de la activity.
LOTE_EVENTOS = 200

#: Las novedades más nuevas que esto quedan para la vuelta siguiente (ver `_leer_eventos_nuevos`).
MARGEN_SEGUNDOS = 60

#: Cuentas que mira cada llamada de la búsqueda (E1.24b).
LOTE_CUENTAS = 500

_conn_factory: Callable | None = None


def set_grafo_sync_deps(conn_factory: Callable) -> None:
    """Mismo criterio que `set_mi_dia_deps`: el `conn_factory` COMPARTIDO, fijado una vez al arrancar
    el worker — nunca uno nuevo por tenant (ver `worker_b.py::build_worker_config`)."""
    global _conn_factory
    _conn_factory = conn_factory


@dataclass(frozen=True)
class _EventoRow:
    orden: int
    entidad_tipo: str
    entidad_id: str
    evento: str
    campo: str | None
    valor_a: object
    ocurrido_en: object
    datos: dict


def _leer_eventos_nuevos(conn_tenant: Callable, cliente_id: str, desde_id: int,
                         limite: int = LOTE_EVENTOS) -> tuple[list[_EventoRow], bool]:
    """Hasta `limite` novedades después de `desde_id`, y si quedan más para leer ya.

    `valor_a` es OBLIGATORIO acá aunque `MapeadorEvento` (mitad EVENTO) no lo use: `MapeadorEstado`
    (mitad ESTADO) lee `ev.valor_a` para `_estado_generico`/`_precio`/`_imputacion` — sin esta columna
    en el SELECT, cada transición de estado revienta con `AttributeError` (cazado por
    `test_grafo_sync_activities.py` antes de tocar producción, no en producción).

    Se corta en la primera novedad de menos de `MARGEN_SEGUNDOS`: el `id` se asigna al escribir y no
    al confirmar, así que un `id` menor todavía sin confirmar quedaría detrás del cursor para siempre.
    Límite: una escritura que tarde más que el margen en confirmar todavía se puede saltear, y la
    memoria llega hasta ese margen más tarde. Sin `created_at`, la fila cuenta como vieja."""
    conn = conn_tenant()
    with conn.cursor() as cur:
        cur.execute(
            "SELECT id, entidad_tipo, entidad_id, evento, campo, valor_a, datos, ocurrido_en, "
            f"created_at >= now() - interval '{MARGEN_SEGUNDOS} seconds' "
            "FROM uc_factory.copiloto_eventos WHERE cliente_id=%s AND id > %s ORDER BY id LIMIT %s",
            (cliente_id, desde_id, limite))
        rows = cur.fetchall()
    asentadas = list(itertools.takewhile(lambda r: not r[8], rows))
    eventos = [_EventoRow(orden=r[0], entidad_tipo=r[1], entidad_id=r[2], evento=r[3], campo=r[4],
                          valor_a=r[5], datos=r[6] or {}, ocurrido_en=r[7]) for r in asentadas]
    return eventos, len(asentadas) == limite


def _leer_alta(conn_tenant: Callable, cliente_id: str, entidad_tipo: str,
               entidad_id: str) -> _EventoRow | None:
    """El evento `creado` de una entidad, cuando su revisión llega en una corrida POSTERIOR al alta.
    Mismas columnas que `_leer_eventos_nuevos`: se reconstruye con el mismo `_EventoRow` para que
    `edge_uuids_del_alta` haga la cuenta exacta que hizo el mapeador al postearla."""
    conn = conn_tenant()
    with conn.cursor() as cur:
        cur.execute(
            "SELECT id, entidad_tipo, entidad_id, evento, campo, valor_a, datos, ocurrido_en "
            "FROM uc_factory.copiloto_eventos WHERE cliente_id=%s AND entidad_tipo=%s "
            "AND entidad_id=%s AND evento='creado' ORDER BY id LIMIT 1",
            (cliente_id, entidad_tipo, entidad_id))
        r = cur.fetchone()
    if r is None:
        return None
    return _EventoRow(orden=r[0], entidad_tipo=r[1], entidad_id=r[2], evento=r[3], campo=r[4],
                      valor_a=r[5], datos=r[6] or {}, ocurrido_en=r[7])


def _leer_evento(conn_tenant: Callable, cliente_id: str, orden: int) -> _EventoRow | None:
    """Un evento por su id: la transición vigente de una corrida ANTERIOR, para recalcular todas sus
    aristas con `edge_uuids_de_transicion`."""
    conn = conn_tenant()
    with conn.cursor() as cur:
        cur.execute(
            "SELECT id, entidad_tipo, entidad_id, evento, campo, valor_a, datos, ocurrido_en "
            "FROM uc_factory.copiloto_eventos WHERE cliente_id=%s AND id=%s", (cliente_id, orden))
        r = cur.fetchone()
    if r is None:
        return None
    return _EventoRow(orden=r[0], entidad_tipo=r[1], entidad_id=r[2], evento=r[3], campo=r[4],
                      valor_a=r[5], datos=r[6] or {}, ocurrido_en=r[7])


def sincronizar_tenant(conn_factory: Callable, cliente_id: str, *, negocio_nombre: str,
                       client: GraphityStructuredClient | None = None) -> dict:
    """La función SYNC real (testeable sin Temporal ni red: inyectar `client` con un
    `httpx.MockTransport`, mismo patrón que `test_graphity_structured_client.py`). `negocio_nombre` es
    el rótulo legible que va en los `fact_template` (§ ontología) — sale de `perfil_negocio`, no de
    acá; el caller lo resuelve. Sin `client`, `from_env()` es el composition root real.

    Si un tramo se repite (corte entre marcar lo vigente y avanzar el cursor, o una pasada vieja que
    termina tarde), el orden guardado evita invalidar lo que el mismo tramo escribe. Límite: si la
    pasada vieja todavía escribe en la memoria después de que otra más larga terminó, puede revivir una
    versión anterior."""
    with tenant(cliente_id):
        conn_tenant = conexion_con_tenant(conn_factory)
        store = GrafoSyncStore(conn_tenant, cliente_id)
        desde = store.cursor()
        eventos, quedan = _leer_eventos_nuevos(conn_tenant, cliente_id, desde)
        if not eventos:
            return {"sincronizados": 0, "cursor": desde, "quedan": quedan}

        group = f"negocio-{cliente_id}"

        # TODOS los eventos, no sólo los de `campo is None`: `comprobante/emitido` y `presupuesto/creado`
        # son altas CON `campo="estado"` (arrancan su serie de estado), y el filtro viejo los dejaba sin
        # EMITIO/FACTURADO_A/PRESUPUESTO/DIRIGIDO_A/INCLUYE en el sync real — sólo llegaba su estado.
        # `MapeadorEvento.procesar` despacha por (entidad_tipo, evento) e ignora lo que no es alta.
        mapeador_ev = MapeadorEvento(negocio_key=cliente_id, negocio_nombre=negocio_nombre)
        for ev in eventos:
            mapeador_ev.procesar(ev)
        datasets_evento = mapeador_ev.datasets(group)
        altas_del_batch = {(ev.entidad_tipo, ev.entidad_id): ev for ev in eventos
                           if ev.evento == "creado" and ev.entidad_tipo in REVISABLES}

        # ── mitad ESTADO: loop propio (ver docstring del módulo) — sembrado con lo vigente en DB,
        # encadenado con lo que este mismo batch supersede. `ultimo_edge_por_clave`/`ultimo_orden_por_
        # clave` son SÓLO de este batch: el estado durable entre corridas vive en `GrafoSyncStore`.
        mapeador_es = MapeadorEstado(negocio_key=cliente_id, negocio_nombre=negocio_nombre)
        invalidaciones: list[Invalidacion] = []
        ultimo_edge_por_clave: dict[tuple[str, str, str], str] = {}
        ultimo_orden_por_clave: dict[tuple[str, str, str], int] = {}
        acomp_por_clave: dict[tuple[str, str, str], list[str]] = {}   # segundos saltos de la vigente
        revisado_en_batch: set[tuple[str, str, str]] = set()
        for ev in eventos:
            if ev.campo is None:
                continue
            clave = (ev.entidad_tipo, ev.entidad_id, ev.campo)
            primera_vez = clave not in ultimo_edge_por_clave and clave not in revisado_en_batch
            if primera_vez:
                vigente_db = store.vigente(*clave)
                orden_db = store.vigente_orden(*clave) if vigente_db is not None else None
                if orden_db is not None and orden_db >= ev.orden:
                    # Este tramo se repite: una corrida anterior lo marcó y se cortó antes de avanzar
                    # el cursor. Lo vigente es de este mismo tramo, así que no es «lo anterior».
                    # El alta del mismo tramo se vuelve a escribir: hay que invalidarla otra vez.
                    alta = altas_del_batch.get((ev.entidad_tipo, ev.entidad_id))
                    if alta is not None and ev.campo == CAMPO_REGISTRO:
                        for uuid_alta in edge_uuids_del_alta(alta, group_logico=group,
                                                             negocio_key=cliente_id,
                                                             negocio_nombre=negocio_nombre):
                            invalidaciones.append(Invalidacion(edge_uuid=uuid_alta,
                                                               invalid_at=ev.ocurrido_en.isoformat()))
                elif vigente_db is not None:
                    ultimo_edge_por_clave[clave] = vigente_db
                    # los segundos saltos de esa transición (AL_TRABAJO / DE_CONCEPTO) no están en la
                    # fila durable: se recalculan desde su evento.
                    ev_db = _leer_evento(conn_tenant, cliente_id, orden_db) if orden_db else None
                    if ev_db is not None:
                        acomp = [u for u in edge_uuids_de_transicion(
                            orden_db, ev_db, group_logico=group, negocio_key=cliente_id,
                            negocio_nombre=negocio_nombre) if u != vigente_db]
                        if acomp:
                            acomp_por_clave[clave] = acomp
                elif ev.entidad_tipo in REVISABLES and ev.campo == CAMPO_REGISTRO:
                    # 1ª revisión de un cobro/cliente: lo vigente hasta acá es el ALTA (arista de
                    # EVENTO con el monto/los datos viejos en su fact). Sin invalidarla, el grafo
                    # contestaría el monto equivocado y el corregido a la vez.
                    alta = (altas_del_batch.get((ev.entidad_tipo, ev.entidad_id))
                            or _leer_alta(conn_tenant, cliente_id, ev.entidad_tipo, ev.entidad_id))
                    if alta is not None:
                        for uuid_alta in edge_uuids_del_alta(alta, group_logico=group,
                                                             negocio_key=cliente_id,
                                                             negocio_nombre=negocio_nombre):
                            invalidaciones.append(Invalidacion(edge_uuid=uuid_alta,
                                                               invalid_at=ev.ocurrido_en.isoformat()))
            revisado_en_batch.add(clave)
            mapeador_es.procesar(ev.orden, ev, group_logico=group)
            nuevo_edge = mapeador_es.edge_uuid_de(ev.orden)
            anterior_edge = ultimo_edge_por_clave.get(clave)
            if anterior_edge is not None and anterior_edge != nuevo_edge and (
                    nuevo_edge is not None or ev.valor_a is None):
                # `nuevo_edge is None` con `valor_a=None` es una BAJA (cobro borrado, precio
                # quitado): no hay versión nueva, pero la anterior deja de valer igual.
                nuevos = set(mapeador_es.edge_uuids_de(ev.orden))
                for u in [anterior_edge] + acomp_por_clave.get(clave, []):
                    if u not in nuevos:
                        invalidaciones.append(Invalidacion(edge_uuid=u,
                                                           invalid_at=ev.ocurrido_en.isoformat()))
            if nuevo_edge is not None:
                ultimo_edge_por_clave[clave] = nuevo_edge
                ultimo_orden_por_clave[clave] = ev.orden
                acomp_por_clave[clave] = [u for u in mapeador_es.edge_uuids_de(ev.orden)
                                          if u != nuevo_edge]
            elif ev.valor_a is None:
                # baja: nada vigente. Se olvida en el batch para no re-invalidar; la fila durable
                # queda apuntando al edge ya invalidado (re-invalidarlo sería idempotente).
                ultimo_edge_por_clave.pop(clave, None)
                ultimo_orden_por_clave.pop(clave, None)
                acomp_por_clave.pop(clave, None)
        datasets_estado = mapeador_es.datasets(group)

        client = client or GraphityStructuredClient.from_env()
        entity_types, edge_types = ontologia()
        client.registrar_ontologia(entity_types, edge_types, group_id=group)
        writer = GrafoWriter(client)
        max_id = eventos[-1].orden
        rep = writer.write(datasets_evento + datasets_estado, invalidaciones, group_id=group,
                           idem_prefix=f"grafo-sync-{cliente_id}-{desde}-{max_id}")

        # SÓLO tras éxito del write (si `writer.write` falló, ya reventó fail-closed y no llegamos
        # acá): avanzar cursor + vigencia. Así un fallo de red/ontología reintenta el MISMO rango en
        # la próxima corrida en vez de perderlo.
        for clave, orden in ultimo_orden_por_clave.items():
            store.marcar_vigente(*clave, orden=orden, edge_uuid=ultimo_edge_por_clave[clave])
        store.avanzar_cursor(max_id)

    return {"sincronizados": len(eventos), "cursor": max_id, "migraciones": rep.migration_ids,
            "invalidadas": rep.invalidadas, "quedan": quedan}


def buscar_cuentas_con_novedades(conn_factory: Callable, desde: str | None, *,
                                 limite: int = LOTE_CUENTAS) -> dict:
    """Las cuentas activas con novedades asentadas sin sincronizar, mirando hasta `limite` cuentas
    desde `desde` (sin incluirla). `siguiente` es desde dónde seguir, o `None` si no quedan.

    `tenants` se lee sin cuenta declarada (es la única tabla sin `FORCE`); lo demás, una cuenta por
    vez con la suya, así que ninguna pregunta ve datos de otra."""
    conectar = conexion_con_tenant(conn_factory)
    with conectar() as conn, conn.cursor() as cur:
        cur.execute(
            "SELECT cliente_id::text FROM uc_factory.tenants WHERE status='active' "
            "AND (%s::uuid IS NULL OR cliente_id > %s::uuid) ORDER BY cliente_id LIMIT %s",
            (desde, desde, limite))
        candidatas = [r[0] for r in cur.fetchall()]

    cuentas = []
    for cliente_id in candidatas:
        with tenant(cliente_id):
            with conectar() as conn, conn.cursor() as cur:
                # La próxima novedad después del cursor. Si es de recién, se espera: las que siguen
                # tampoco se leerían (ver `_leer_eventos_nuevos`).
                cur.execute(
                    f"SELECT created_at >= now() - interval '{MARGEN_SEGUNDOS} seconds' "
                    "FROM uc_factory.copiloto_eventos WHERE cliente_id=%s AND id > COALESCE("
                    "(SELECT ultimo_evento_id FROM uc_factory.copiloto_grafo_cursor "
                    "WHERE cliente_id=%s), 0) ORDER BY id LIMIT 1", (cliente_id, cliente_id))
                fila = cur.fetchone()
        if fila is not None and not fila[0]:
            cuentas.append(cliente_id)
    return {"cuentas": cuentas, "siguiente": candidatas[-1] if len(candidatas) == limite else None}


def cuenta_activa(conn_factory: Callable, cliente_id: str) -> bool:
    with conexion_con_tenant(conn_factory)() as conn, conn.cursor() as cur:
        cur.execute("SELECT 1 FROM uc_factory.tenants WHERE cliente_id=%s AND status='active'",
                    (cliente_id,))
        return cur.fetchone() is not None


@activity.defn
async def cuentas_con_novedades(desde: str | None = None) -> dict:
    assert _conn_factory is not None, "set_grafo_sync_deps() no se llamó — ver worker_b.py"
    return await asyncio.to_thread(buscar_cuentas_con_novedades, _conn_factory, desde)


@activity.defn
async def sincronizar_grafo_negocio(cliente_id: str) -> dict:
    """Wrapper delgado de Temporal sobre `sincronizar_tenant`. `negocio_nombre` sale del perfil real
    del negocio (mismo store que arma el prompt) — con fallback al `cliente_id` si el perfil está
    vacío, para que un tenant sin perfil cargado no bloquee el sync."""
    from perfil_negocio_store import PerfilNegocioStore
    assert _conn_factory is not None, "set_grafo_sync_deps() no se llamó — ver worker_b.py"

    def _resolver_y_sincronizar():
        # La cuenta pudo borrarse o suspenderse después de la búsqueda.
        if not cuenta_activa(_conn_factory, cliente_id):
            return {"sincronizados": 0, "quedan": False, "omitida": "cuenta_inactiva"}
        perfil = PerfilNegocioStore(_conn_factory, cliente_id).get()
        # Nunca el `cliente_id`: un UUID dentro de un fact es ruido que el LLM repite al usuario.
        nombre = (perfil or {}).get("nombre_comercial") or NEGOCIO_SIN_NOMBRE
        return sincronizar_tenant(_conn_factory, cliente_id, negocio_nombre=nombre)

    return await asyncio.to_thread(_resolver_y_sincronizar)
