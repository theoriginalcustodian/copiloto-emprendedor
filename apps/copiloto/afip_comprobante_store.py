"""Registro de comprobantes emitidos (capa CLIENTE, multi-tenant).

Es el libro propio: qué se emitió, con qué CAE, y si después se anuló. **No reemplaza a AFIP como
fuente de verdad fiscal** — es la proyección local que permite listar "mis facturas" sin pegarle al web
service en cada pantalla, y resolver la idempotencia sin depender de una consulta remota.

Aislamiento: filtro explícito por `cliente_id` en cada query (el worker usa el rol owner, que bypassa RLS).
"""
from __future__ import annotations

import re
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from typing import Callable

from psycopg2.extras import Json

from afip_rules import (NOTAS_CREDITO, TipoComprobante, del_ambiente_sql, facturado_filtro_sql, facturado_monto_sql,
                        tipo_nota_credito)
from evento_store import registrar_evento
from gasto_store import dos_decimales, hoy_del_negocio
from paginado import cursor_siguiente
from presupuesto_store import presupuesto_de_workflow

_TABLE = "uc_factory.afip_comprobantes"

ESTADO_EMITIDA = "emitida"
ESTADO_ANULADA = "anulada"
ESTADO_NOTA_CREDITO = "nota_credito"

# Homologación y producción numeran cada una desde 1: el mismo número puede ser dos comprobantes.
# `ambiente` nulo = se guardó antes de que existiera la columna y no se sabe de cuál es. Con un ambiente
# se ven los suyos y los que no se sabe, y ganan los suyos; los del otro, nunca.
_VISIBLES = "(ambiente = %s OR ambiente IS NULL)"
_PRIMERO_EL_PROPIO = "ORDER BY ambiente NULLS LAST LIMIT 1"
_NUMERO = "cliente_id=%s AND cuit=%s AND tipo_cbte=%s AND punto_venta=%s AND nro=%s"
_ID_DEL_NUMERO = (f"(SELECT id FROM {_TABLE} WHERE {_NUMERO} AND {_VISIBLES} {_PRIMERO_EL_PROPIO})")


class ComprobanteDeOtroPedido(RuntimeError):
    """La factura que se quiso registrar ya está en el libro a nombre de otro pedido."""


def operacion_de(idem_key: str) -> str:
    """La venta detrás de la clave: refacturar un presupuesto le cambia el `-r`, y sigue siendo el mismo."""
    return re.sub(r"^(presu-[0-9]+)-r[0-9]+$", r"\1", idem_key)


# Un número pedido sigue sin respuesta mientras no se hayan rechazado todos sus pedidos. Cada fila de
# `emision` es un pedido o su rechazo: el número cuenta si hay más pedidos que rechazos.
# Con `descartado`, ARCA mostró ese número con otra factura: el pedido ya no puede salir.
_SIN_RESPUESTA = ("HAVING count(*) > 2 * count(*) FILTER (WHERE (e.datos->>'rechazado')::boolean) "
                  "AND NOT COALESCE(bool_or((e.datos->>'descartado')::boolean), false)")


# Una nota apunta a esta factura: está anulada aunque la marca haya fallado. La nota lleva su letra, porque la A y la B
# de un mismo punto de venta numeran cada una desde 1.
_NOTA_DE = ", ".join(f"({f.value}, {tipo_nota_credito(f).value})" for f in (
    TipoComprobante.FACTURA_A, TipoComprobante.FACTURA_B, TipoComprobante.FACTURA_C))
_CON_NOTA = (f"EXISTS (SELECT 1 FROM {_TABLE} n WHERE n.cliente_id=f.cliente_id AND n.cuit=f.cuit "
             f"AND n.punto_venta=f.punto_venta AND n.cbte_asoc_nro=f.nro "
             f"AND (f.tipo_cbte, n.tipo_cbte) IN ({_NOTA_DE}) AND n.ambiente IS NOT DISTINCT FROM f.ambiente)")


# Salió sin que Odobi se enterara, y entró al libro después.
_RECUPERADA = ("concat_ws('|', f.cuit, f.tipo_cbte, f.punto_venta, f.nro, COALESCE(f.ambiente, '')) IN "
               "(SELECT entidad_id FROM uc_factory.copiloto_eventos WHERE cliente_id=%s "
               "AND entidad_tipo='emision' AND evento='recuperada')")


_PERSONA = "ltrim(CASE WHEN length(doc_nro)=11 THEN substr(doc_nro, 3, 8) ELSE doc_nro END, '0')"


_FAMILIA = ("WITH RECURSIVE familia(id) AS (SELECT %s::bigint UNION "
            "SELECT CASE WHEN p.id=familia.id THEN p.reemplaza_a ELSE p.id END "
            "FROM uc_factory.copiloto_presupuestos p JOIN familia ON familia.id IN (p.id, p.reemplaza_a) "
            "WHERE p.cliente_id=%s AND p.reemplaza_a IS NOT NULL)")


class AfipComprobanteStore:
    def __init__(self, conn_factory: Callable, cliente_id: str) -> None:
        self._conn_factory = conn_factory
        self._cid = cliente_id

    def registrar(self, *, cuit: str, tipo_cbte: int, punto_venta: int, nro: int, cae: str,
                  cae_vto: date | None, fecha_emision: date | None, doc_tipo: int | None,
                  doc_nro: str | None, total, estado: str | None = None,
                  receptor_nombre: str | None = None,
                  pdf_url: str | None = None, pdf_expira_at: datetime | None = None,
                  idem_key: str | None = None, workflow_id: str | None = None,
                  cbte_asoc_nro: int | None = None, ambiente: str | None = None) -> int:
        """Alta idempotente: si el comprobante ya está registrado, actualiza en vez de duplicar.

        El `ON CONFLICT` va sobre (cliente_id, cuit, tipo_cbte, punto_venta, nro, ambiente): un
        comprobante de AFIP es único por esa tupla. Si la activity se reintenta después de haber registrado, no
        explota ni crea una segunda fila.

        Devuelve el **`id` de fila** del comprobante (fresco o el que ya estaba): es lo que la app
        necesita para direccionar la factura —cargarle un cobro, abrir su detalle— y lo que la activity
        expone en su resultado para que la card de éxito ofrezca cobrar sin rebuscar por `(pv, nro)`.

        🔴 `estado=None` (el default) lo DERIVA de `tipo_cbte`: una nota de crédito queda
        `nota_credito`, el resto `emitida`. Antes el default era `emitida` fijo y, como ningún
        llamador pasa `estado`, **ninguna fila de la tabla valía `nota_credito` jamás** — la constante
        `ESTADO_NOTA_CREDITO` tenía UNA sola aparición en todo el repo: su propia definición.
        Consecuencia real, medida el 2026-10-11: la NC que emite `afip_anulacion_workflow` se
        persistía como `emitida`, y los dos fronts ofrecen «Anular» a todo lo que tenga
        `estado==='emitida'` (`SeccionMisComprobantes.tsx:24`, mobile y web) ⇒ **la app ofrecía anular
        una nota de crédito.**

        El criterio NO se reinventa: `NOTAS_CREDITO` (afip_rules.py) es la misma tupla que ya usan
        `total_periodo()` para restarlas del facturado y `tipo_nota_credito()`. El fix va en el default
        y no en cada call-site porque el default es el único lugar por el que pasan todos.

        ⚠️ Lo que NO hace: no reescribe filas ya guardadas — una NC registrada antes de hoy sigue
        diciendo `emitida`. Sin migración porque la tabla no tiene tráfico real (cero usuarios al
        2026-10-11); si lo tuviera, el backfill es `update ... set estado='nota_credito' where
        tipo_cbte = any(NOTAS_CREDITO) and estado='emitida'`.
        """
        if estado is None:
            estado = ESTADO_NOTA_CREDITO if int(tipo_cbte) in NOTAS_CREDITO else ESTADO_EMITIDA
        # `closing`: si levanta, la conexión se devuelve ya, y no cuando alguien suelte la excepción.
        with closing(self._conn_factory()) as conn, conn.cursor() as cur:
            cur.execute(
                f"INSERT INTO {_TABLE} (cliente_id, cuit, tipo_cbte, punto_venta, nro, cae, cae_vto, "
                f"fecha_emision, doc_tipo, doc_nro, receptor_nombre, total, estado, pdf_url, "
                f"pdf_expira_at, idem_key, workflow_id, cbte_asoc_nro, ambiente) "
                f"VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) "
                f"ON CONFLICT (cliente_id, cuit, tipo_cbte, punto_venta, nro, (COALESCE(ambiente, ''))) "
                f"DO UPDATE SET "
                f"estado=EXCLUDED.estado, pdf_url=COALESCE(EXCLUDED.pdf_url, {_TABLE}.pdf_url), "
                f"pdf_expira_at=COALESCE(EXCLUDED.pdf_expira_at, {_TABLE}.pdf_expira_at), "
                f"cbte_asoc_nro=COALESCE(EXCLUDED.cbte_asoc_nro, {_TABLE}.cbte_asoc_nro), "
                f"idem_key=COALESCE({_TABLE}.idem_key, EXCLUDED.idem_key) "
                f"WHERE EXCLUDED.idem_key IS NULL OR {_TABLE}.idem_key IS NULL "
                f"OR {_TABLE}.idem_key = EXCLUDED.idem_key OR EXCLUDED.tipo_cbte = ANY(%s) "
                f"RETURNING id, (xmax = 0) AS fue_insert",
                (self._cid, cuit, tipo_cbte, punto_venta, nro, cae, cae_vto, fecha_emision,
                 doc_tipo, doc_nro, receptor_nombre, total, estado, pdf_url, pdf_expira_at, idem_key,
                 workflow_id, cbte_asoc_nro, ambiente, list(NOTAS_CREDITO)))
            # 🔴 `EMITIO` (Negocio→Comprobante) + `FACTURADO_A` (→Cliente), §2.1, y el arranque de
            # `ESTADO_COMPROBANTE` en `emitida` (§2.2). Este método es un UPSERT llamado desde una
            # activity de Temporal, que **reintenta**: `RETURNING (xmax = 0)` distingue el INSERT fresco
            # (xmax=0) del camino ON CONFLICT DO UPDATE (xmax≠0, un retry o un re-registro de PDF/estado).
            # Se loggea SÓLO en el insert fresco: sin esto, cada reintento de la activity sumaría un
            # `EMITIO` duplicado de una factura que se emitió una sola vez. `Comprobante` es EVENTO, su
            # clave natural es la tupla que AFIP considera única (§1.2). ⚠️ Anular NO invalida `EMITIO`
            # (§2.2): eso lo maneja `marcar_anulada` como cambio de `ESTADO_COMPROBANTE`, no acá.
            fila = cur.fetchone()
            if fila is None:
                # Dos ventas iguales a la vez: la otra encontró esta factura en ARCA y la registró primero,
                # así que es suya. Quien reintente emite la propia. Una nota de crédito sí se comparte:
                # dos anulaciones de la misma factura son una sola.
                raise ComprobanteDeOtroPedido(f"{punto_venta}-{nro} ya es de otro pedido")
            comprobante_id, fue_insert = fila
            if fue_insert:
                registrar_evento(cur, self._cid, entidad_tipo="comprobante",
                                 entidad_id=f"{cuit}|{tipo_cbte}|{punto_venta}|{nro}",
                                 evento="emitido", campo="estado", valor_de=None, valor_a=estado,
                                 ocurrido_en=fecha_emision,
                                 datos={"tipo_cbte": tipo_cbte, "punto_venta": punto_venta, "nro": nro,
                                        "total": (None if total is None else str(total)),
                                        "fecha_emision": (fecha_emision.isoformat()
                                                          if fecha_emision else None),
                                        "receptor_nombre": receptor_nombre or "",
                                        "doc_tipo": doc_tipo, "doc_nro": doc_nro, "cae": cae,
                                        # `FACTURADO_EN` (Presupuesto→Comprobante): la factura que
                                        # nace de un presupuesto lleva su id en el workflow_id.
                                        "presupuesto_ref": presupuesto_de_workflow(self._cid,
                                                                                   workflow_id)})
        return comprobante_id

    def adjuntar_pdf(self, *, cuit: str, tipo_cbte: int, punto_venta: int, nro: int,
                     pdf_url: str, pdf_expira_at: datetime | None,
                     params_pdf: dict | None = None, ambiente: str | None = None) -> None:
        """Adjunta el PDF a un comprobante YA registrado, sin tocar nada más.

        Existe porque usar `registrar()` para esto corrompía el estado: es un upsert completo y su
        `estado` tiene default "emitida", así que el `DO UPDATE` lo pisaba. El PDF se genera DESPUÉS
        de que la factura tiene CAE, y la anulación puede ocurrir en el medio — con lo cual una
        factura recién anulada volvía sola a "emitida" cuando terminaba de generarse su PDF.
        Detectado por el E2E HTTP el 2026-07-21.

        Una actualización parcial se escribe como UPDATE parcial. Un upsert "por reuso" es cómodo
        hasta que pisa una columna que otro camino acaba de escribir.

        `params_pdf` (opcional, default `None` no pisa lo existente vía `COALESCE`): el `params`
        COMPLETO que se le mandó al template de AfipSDK (items, receptor, emisor, totales). Sin esto
        una anulación no puede reconstruir el PDF de la nota de crédito — ver
        `_ensure_afip_comprobante_params_pdf_column` en `provision.py`.
        """
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"UPDATE {_TABLE} SET pdf_url=%s, pdf_expira_at=%s, "
                f"params_pdf_json=COALESCE(%s, params_pdf_json) "
                f"WHERE id = {_ID_DEL_NUMERO}",
                (pdf_url, pdf_expira_at, Json(params_pdf) if params_pdf is not None else None,
                 self._cid, cuit, tipo_cbte, punto_venta, nro, ambiente))

    def adjuntar_drive(self, *, cuit: str, tipo_cbte: int, punto_venta: int, nro: int,
                       drive_file_id: str, drive_link: str | None,
                       ambiente: str | None = None) -> None:
        """Adjunta la copia en Drive. UPDATE parcial por el mismo motivo que `adjuntar_pdf`: el
        archivado ocurre después del CAE y una anulación puede pasar en el medio."""
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"UPDATE {_TABLE} SET drive_file_id=%s, drive_link=%s "
                f"WHERE id = {_ID_DEL_NUMERO}",
                (drive_file_id, drive_link, self._cid, cuit, tipo_cbte, punto_venta, nro, ambiente))

    def get(self, *, cuit: str, tipo_cbte: int, punto_venta: int, nro: int,
            ambiente: str | None = None) -> dict | None:
        """`repetido`: hay más de una fila con ese número (una de cada ambiente, o una sin saber)."""
        clave = (self._cid, cuit, tipo_cbte, punto_venta, nro)
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"SELECT cuit, tipo_cbte, punto_venta, nro, cae, cae_vto, fecha_emision, total, "
                f"estado, pdf_url, cbte_asoc_nro, drive_file_id, drive_link, "
                f"doc_tipo, doc_nro, receptor_nombre, params_pdf_json, ambiente, "
                f"(SELECT count(*) > 1 FROM {_TABLE} WHERE {_NUMERO}) FROM {_TABLE} "
                f"WHERE {_NUMERO} AND {_VISIBLES} {_PRIMERO_EL_PROPIO}", (*clave, *clave, ambiente))
            row = cur.fetchone()
        return self._fila(row, extra=("params_pdf_json", "ambiente", "repetido"))

    def nros_sin_registrar(self, *, cuit: str, tipo_cbte: int, punto_venta: int, desde: int,
                           hasta: int, despues_de: date | None, tope: int,
                           ambiente: str | None = None) -> list[int]:
        """Números entre `desde` y `hasta` que no están en el libro, del más nuevo al más viejo.

        Con `despues_de` arranca después del último registrado con fecha anterior: ARCA no numera
        hacia atrás en el tiempo, así que más abajo no puede haber nada de esa fecha en adelante.
        Sólo cuentan las filas de ese ambiente; las que no dicen el suyo, no.
        """
        clave = (self._cid, cuit, tipo_cbte, punto_venta, ambiente)
        de = ("cliente_id=%s AND cuit=%s AND tipo_cbte=%s AND punto_venta=%s "
              "AND ambiente IS NOT DISTINCT FROM %s")
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"SELECT n FROM generate_series(GREATEST(%s, 1 + COALESCE((SELECT max(nro) FROM {_TABLE} "
                f"WHERE {de} AND fecha_emision < %s), 0)), %s) AS n "
                f"WHERE NOT EXISTS (SELECT 1 FROM {_TABLE} WHERE {de} AND nro = n) "
                f"ORDER BY n DESC LIMIT %s",
                (desde, *clave, despues_de, hasta, *clave, tope))
            return [int(f[0]) for f in cur.fetchall()]

    def _pedido(self, *, cuit: str, tipo_cbte: int, punto_venta: int, ambiente: str | None, doc_tipo,
                doc_nro, total) -> str:
        return "|".join(str(v) for v in (cuit, tipo_cbte, punto_venta, ambiente or "", int(doc_tipo or 0),
                                         int(doc_nro or 0), dos_decimales(total)))

    def anotar_pedido(self, *, nro: int, rechazado: bool = False, descartado: bool = False,
                      idem_key: str | None = None, workflow_id: str | None = None,
                      receptor_nombre: str = "", **venta) -> None:
        """Deja escrito, ANTES de pedirle la factura a ARCA, con qué número se le pide; y después, con
        `rechazado`, si ARCA contestó que ese pedido no lo tomó.

        Si la respuesta se pierde, es la única forma de encontrarla después: ARCA no busca por cliente ni
        por importe. Va al log de eventos con `creado`, que ya tiene índice; el grafo no lee `emision`.
        """
        with closing(self._conn_factory()) as conn, conn.cursor() as cur:
            registrar_evento(cur, self._cid, entidad_tipo="emision", entidad_id=self._pedido(**venta),
                             evento="creado", datos={
                                 "nro": nro, "rechazado": rechazado, "descartado": descartado,
                                 "operacion": idem_key and operacion_de(idem_key),
                                 "idem_key": idem_key, "workflow_id": workflow_id,
                                 "receptor_nombre": receptor_nombre, **venta,
                                 "total": dos_decimales(venta["total"])})

    def nros_pedidos(self, **venta) -> list[int]:
        """Los números con los que ya se pidió una factura igual y que no están en el libro, del más viejo
        al más nuevo. Con todos sus pedidos rechazados, el número no cuenta: si aparece en ARCA es de otro
        sistema. Con uno solo sin respuesta sí, aunque el siguiente se haya rechazado."""
        with closing(self._conn_factory()) as conn, conn.cursor() as cur:
            cur.execute(
                f"SELECT (e.datos->>'nro')::bigint AS n FROM uc_factory.copiloto_eventos e "
                f"WHERE e.cliente_id=%s AND e.entidad_tipo='emision' AND e.entidad_id=%s AND e.evento='creado' "
                f"AND NOT EXISTS (SELECT 1 FROM {_TABLE} c WHERE c.cliente_id=e.cliente_id AND c.cuit=%s "
                f"AND c.tipo_cbte=%s AND c.punto_venta=%s AND c.ambiente IS NOT DISTINCT FROM %s "
                f"AND c.nro=(e.datos->>'nro')::bigint) GROUP BY n "
                f"{_SIN_RESPUESTA} ORDER BY n",
                (self._cid, self._pedido(**venta), venta["cuit"], venta["tipo_cbte"], venta["punto_venta"],
                 venta["ambiente"]))
            return [int(f[0]) for f in cur.fetchall()]

    def pedidos_sin_resolver(self, *, ambiente: str | None) -> list[dict]:
        """Lo que esta CUENTA ya le pidió a ARCA y no se sabe si salió; al final, lo último que se pidió. De cada
        uno, lo anotado con el primer pedido, en qué operaciones la persona dijo que era otra venta (`avisado`) y
        cuánto `hace`. Los anteriores a E1.174 no dicen su operación y no están."""
        with closing(self._conn_factory()) as conn, conn.cursor() as cur:
            cur.execute(
                f"SELECT (array_agg(e.datos ORDER BY e.id))[1], "
                f"ARRAY(SELECT a.datos->>'por' FROM uc_factory.copiloto_eventos a "
                f"WHERE a.cliente_id=%s AND a.entidad_tipo='emision' AND a.evento='avisado' AND a.id > max(e.id) "
                f"AND a.entidad_id=concat_ws('|', e.entidad_id, min(e.datos->>'nro'), min(e.datos->>'operacion'))), "
                f"now() - max(e.created_at) "
                f"FROM uc_factory.copiloto_eventos e "
                f"WHERE e.cliente_id=%s AND e.entidad_tipo='emision' AND e.evento='creado' "
                f"AND e.datos->>'operacion' IS NOT NULL AND e.datos->>'ambiente' IS NOT DISTINCT FROM %s "
                f"AND NOT EXISTS (SELECT 1 FROM {_TABLE} c WHERE c.cliente_id=e.cliente_id "
                f"AND c.cuit=e.datos->>'cuit' AND c.tipo_cbte=(e.datos->>'tipo_cbte')::int "
                f"AND c.punto_venta=(e.datos->>'punto_venta')::int AND c.nro=(e.datos->>'nro')::bigint "
                f"AND c.ambiente IS NOT DISTINCT FROM e.datos->>'ambiente') "
                f"GROUP BY e.entidad_id, e.datos->>'nro', e.datos->>'operacion' "
                f"{_SIN_RESPUESTA} ORDER BY max(e.id)",
                (self._cid, self._cid, ambiente))
            return [{**f[0], "avisado": f[1], "hace": f[2]} for f in cur.fetchall()]

    def anotar_avisado(self, *, nro: int, operacion: str, por: str, **venta) -> None:
        """Facturando `por`, la persona dijo que es otra venta que la del pedido. Sigue pendiente: para su propia
        operación, y por si ARCA vuelve a contestar. Si se lo vuelve a pedir, deja de valer."""
        with closing(self._conn_factory()) as conn, conn.cursor() as cur:
            registrar_evento(cur, self._cid, entidad_tipo="emision", evento="avisado",
                             entidad_id=f"{self._pedido(**venta)}|{nro}|{operacion}", datos={"por": por})

    def anotar_recuperada(self, *, cuit: str, tipo_cbte: int, punto_venta: int, nro: int,
                          ambiente: str | None) -> None:
        """ANTES de sumarla al libro: esta factura había salido y la persona todavía no lo sabe."""
        with closing(self._conn_factory()) as conn, conn.cursor() as cur:
            registrar_evento(cur, self._cid, entidad_tipo="emision", evento="recuperada",
                             entidad_id=f"{cuit}|{tipo_cbte}|{punto_venta}|{nro}|{ambiente or ''}")

    def anotar_vistas(self, *, hasta_id: int, ambiente: str | None) -> None:
        """La persona vio la pregunta que nombra las recuperadas hasta esa fila, y dijo que la suya es otra venta."""
        with closing(self._conn_factory()) as conn, conn.cursor() as cur:
            registrar_evento(cur, self._cid, entidad_tipo="emision", evento="vistas", entidad_id=ambiente or "",
                             datos={"hasta_id": hasta_id})

    def recuperadas_sin_ver(self, *, ambiente: str | None) -> list[dict]:
        """Las facturas vigentes de la cuenta que entraron al libro por recuperación y que ninguna pregunta aceptada
        nombró, de la más nueva a la más vieja. Con cualquier CUIT: la venta puede ser la misma."""
        with closing(self._conn_factory()) as conn, conn.cursor() as cur:
            cur.execute(
                f"SELECT id, punto_venta, nro, created_at, fecha_emision, total, receptor_nombre, cuit "
                f"FROM {_TABLE} f WHERE cliente_id=%s AND ambiente IS NOT DISTINCT FROM %s AND estado<>%s "
                f"AND {_RECUPERADA} "
                f"AND id > COALESCE((SELECT max((datos->>'hasta_id')::bigint) FROM uc_factory.copiloto_eventos "
                f"WHERE cliente_id=%s AND entidad_tipo='emision' AND evento='vistas' AND entidad_id=%s), 0) "
                f"AND NOT {_CON_NOTA} ORDER BY id DESC",
                (self._cid, ambiente, ESTADO_ANULADA, self._cid, self._cid, ambiente or ""))
            filas = cur.fetchall()
        return [self._para_preguntar(f) for f in filas]

    def familia(self, idem_key: str) -> set[str]:
        """Las operaciones de los presupuestos que éste corrige o que lo corrigen, sin él."""
        operacion = operacion_de(idem_key)
        if not operacion.startswith("presu-"):
            return set()
        with closing(self._conn_factory()) as conn, conn.cursor() as cur:
            cur.execute(f"{_FAMILIA} SELECT 'presu-' || id FROM familia", (int(operacion[6:]), self._cid))
            return {f[0] for f in cur.fetchall()} - {operacion}

    def facturas_de_la_familia(self, idem_key: str, *, ambiente: str | None) -> list[dict]:
        """Las facturas vigentes de los presupuestos que éste corrige o que lo corrigen, de la más nueva a la más vieja."""
        operacion = operacion_de(idem_key)
        if not operacion.startswith("presu-"):
            return []
        with closing(self._conn_factory()) as conn, conn.cursor() as cur:
            cur.execute(
                f"{_FAMILIA} "
                f"SELECT id, punto_venta, nro, created_at, fecha_emision, total, receptor_nombre, cuit "
                f"FROM {_TABLE} f WHERE cliente_id=%s AND {_VISIBLES} AND estado<>%s "
                f"AND tipo_cbte <> ALL(%s) AND idem_key LIKE 'presu-%%' AND split_part(idem_key, '-', 2) IN "
                f"(SELECT id::text FROM familia WHERE id<>%s) "
                f"AND NOT {_CON_NOTA} ORDER BY id DESC",
                (int(operacion[6:]), self._cid, self._cid, ambiente, ESTADO_ANULADA, list(NOTAS_CREDITO),
                 int(operacion[6:])))
            return [self._para_preguntar(f) for f in cur.fetchall()]

    def parecidas_desde(self, desde: datetime, *, ambiente: str | None, doc_tipo: int | None, doc_nro: str, total,
                        despues_de_id: int = 0, sin_documento: int = 99, menos: set[int] = frozenset()) -> list[dict]:
        """Las vigentes registradas desde `desde` que pueden ser la misma venta: la misma persona con cualquier importe
        (su DNI es el del medio de su CUIT o CUIL), o el mismo importe si alguna de las dos va sin documento. Dos clientes distintos con igual importe no lo son."""
        with closing(self._conn_factory()) as conn, conn.cursor() as cur:
            cur.execute(
                f"SELECT id, punto_venta, nro, created_at, fecha_emision, total, receptor_nombre, cuit "
                f"FROM {_TABLE} f WHERE cliente_id=%s AND {_VISIBLES} AND estado<>%s AND tipo_cbte <> ALL(%s) "
                f"AND created_at >= %s AND id > %s AND id <> ALL(%s::bigint[]) AND (doc_tipo<>%s AND {_PERSONA} = %s "
                f"OR total=%s AND %s IN (doc_tipo, %s)) AND NOT {_CON_NOTA} ORDER BY id DESC LIMIT 6",
                (self._cid, ambiente, ESTADO_ANULADA, list(NOTAS_CREDITO), desde, despues_de_id, list(menos), sin_documento,
                 (doc_nro[2:10] if len(doc_nro) == 11 else doc_nro).lstrip("0"), Decimal(str(total)), sin_documento, doc_tipo))
            return [self._para_preguntar(f) for f in cur.fetchall()]

    @staticmethod
    def _para_preguntar(f: tuple) -> dict:
        return {"id": f[0], "punto_venta": f[1], "nro": f[2], "emitida_at": f[3].astimezone(timezone.utc).isoformat(),
                "fecha_emision": f[4], "total": dos_decimales(f[5]), "receptor_nombre": f[6] or "", "cuit": f[7]}

    def por_idem_key(self, idem_key: str, *, ambiente: str | None = None) -> dict | None:
        """Dedup: ¿esta misma operación ya emitió un comprobante?

        La operación es el presupuesto, no el borrador: cuenta su factura vigente con cualquier `-rN`, la haya
        registrado quien la haya registrado. Una anulada cuenta sólo para el borrador que lleva su misma clave, y
        sale con `anulada`: esa clave ya se usó.

        Es la red de seguridad ante un reintento que ocurrió DESPUÉS de que AFIP autorizó pero ANTES
        de que nosotros lo diéramos por hecho. Emitir de nuevo ahí significa una factura duplicada.
        """
        operacion = operacion_de(idem_key)
        # El rango entra por el índice de `idem_key`, igual que en `comprobantes_de_presupuesto`. Una suelta no tiene `-rN`.
        sigue = f"{operacion}-r" if operacion.startswith("presu-") else None
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"SELECT * FROM (SELECT id, cuit, tipo_cbte, punto_venta, nro, cae, cae_vto, fecha_emision, total, "
                f"estado, pdf_url, cbte_asoc_nro, drive_file_id, drive_link, "
                f"doc_tipo, doc_nro, receptor_nombre, ambiente, (estado=%s OR {_CON_NOTA}) AS anulada, "
                f"idem_key=%s AS exacta FROM {_TABLE} f "
                f"WHERE cliente_id=%s AND (idem_key IN (%s, %s) "
                f"OR (idem_key BETWEEN %s AND %s AND starts_with(idem_key, %s))) AND {_VISIBLES}) t "
                f"WHERE exacta OR NOT anulada ORDER BY ambiente NULLS LAST, anulada, exacta DESC LIMIT 1",
                (ESTADO_ANULADA, idem_key, self._cid, idem_key,
                 operacion, sigue and sigue + "0", sigue and sigue + "9" * 20, sigue, ambiente))
            row = cur.fetchone()
        # `con_id=True`: el dedup viaja de vuelta al workflow (`**ya` en `_emitir_sync`) y el resultado
        # que la app consume necesita el `id` de fila para direccionar la factura. Es una de las dos
        # consultas que `_fila` expone con id a propósito (la otra es `listar`).
        return self._fila(row, con_id=True, extra=("ambiente", "anulada", "exacta"))

    def igual_reciente(self, *, cuit: str, ambiente: str, doc_tipo: int | None, doc_nro: str, total,
                       ventana: timedelta, despues_de_id: int | None = None,
                       idem_key: str | None = None) -> dict | None:
        """La factura vigente más nueva con el mismo receptor e importe registrada dentro de `ventana`.
        De otro CUIT cuenta sólo la que estuvo en duda: esa venta se puede estar cargando de nuevo.

        No cuentan las notas de crédito ni las anuladas (por el estado o porque una nota la apunta: la
        marca puede haber fallado). `despues_de_id`: la que la persona ya vio; sólo valen las posteriores.
        `propia`: la fila es de `idem_key`, este mismo pedido; si está, gana sobre cualquier otra.
        """
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"SELECT id, punto_venta, nro, created_at, idem_key IS NOT DISTINCT FROM %s AS propia, cuit "
                f"FROM {_TABLE} f "
                f"WHERE cliente_id=%s AND (cuit=%s OR {_RECUPERADA}) AND {_VISIBLES} AND doc_tipo=%s AND doc_nro=%s "
                f"AND total=%s AND estado<>%s AND tipo_cbte <> ALL(%s) AND created_at > now() - %s "
                f"AND id > %s AND NOT {_CON_NOTA} "
                f"ORDER BY propia DESC, id DESC LIMIT 1",
                (idem_key, self._cid, cuit, self._cid, ambiente, doc_tipo, doc_nro, Decimal(str(total)), ESTADO_ANULADA,
                 list(NOTAS_CREDITO), ventana, despues_de_id or 0))
            row = cur.fetchone()
        if not row:
            return None
        return {"id": row[0], "punto_venta": row[1], "nro": row[2],
                "emitida_at": row[3].astimezone(timezone.utc).isoformat(),
                "propia": bool(idem_key) and row[4], "cuit": row[5]}

    def listar(self, *, cuit: str, limite: int = 50) -> list[dict]:
        return self.pagina(cuit=cuit, limite=limite)["comprobantes"]

    def pagina(self, *, cuit: str, limite: int = 50,
               desde: tuple[datetime, int] | None = None) -> dict:
        """`{"comprobantes", "cursor"}`, de lo más nuevo a lo más viejo. El `id` desempata: varios
        pueden compartir `created_at`, y sin él la página siguiente los saltearía."""
        limite = int(limite)
        filtro, params = "", [self._cid, cuit]
        if desde is not None:
            filtro = "AND (created_at, id) < (%s, %s) "
            params.extend(desde)
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"SELECT id, cuit, tipo_cbte, punto_venta, nro, cae, cae_vto, fecha_emision, total, "
                f"estado, pdf_url, cbte_asoc_nro, drive_file_id, drive_link, "
                f"doc_tipo, doc_nro, receptor_nombre, created_at FROM {_TABLE} "
                f"WHERE cliente_id=%s AND cuit=%s AND {del_ambiente_sql()} "
                f"{filtro}ORDER BY created_at DESC, id DESC LIMIT %s",
                (*params, limite))
            filas = cur.fetchall()
        # `created_at` viene última sólo para armar el cursor: no sale en la respuesta.
        return {"comprobantes": [self._fila(f[:-1], con_id=True) for f in filas],
                "cursor": cursor_siguiente([(f[-1], f[0]) for f in filas], limite)}

    def total_periodo(self, periodo: str | None = None) -> dict:
        """Facturado del período + acumulado de los ÚLTIMOS 12 MESES contando hacia atrás desde el
        período consultado (no año calendario — contrato hito-C §2). La definición de «facturado»
        es el predicado ÚNICO de `afip_rules` (`facturado_filtro_sql`/`facturado_monto_sql`): con CAE,
        la NC resta y la factura anulada NO se excluye (si no, su NC restaría dos veces). Lo comparten
        portada, gráfico, ficha del cliente y esta pantalla — no se reescribe acá."""
        hoy = hoy_del_negocio()
        if periodo:
            anio, mes = int(periodo[:4]), int(periodo[5:7])
        else:
            anio, mes = hoy.year, hoy.month
        desde = date(anio, mes, 1)
        hasta = date(anio + (mes == 12), (mes % 12) + 1, 1)
        # 12 meses hacia atrás CONTANDO el período consultado -- termina en `hasta` (excluyente).
        m0 = anio * 12 + (mes - 1) - 11
        desde_12 = date(m0 // 12, m0 % 12 + 1, 1)

        sql = (f"SELECT sum({facturado_monto_sql()}) "
              f"FROM {_TABLE} WHERE cliente_id = %s AND {facturado_filtro_sql()} "
              f"AND fecha_emision >= %s AND fecha_emision < %s")
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(sql, (self._cid, desde, hasta))
            del_periodo = cur.fetchone()[0]
            cur.execute(sql, (self._cid, desde_12, hasta))
            doce_meses = cur.fetchone()[0]
        return {"periodo": dos_decimales(del_periodo), "doce_meses": dos_decimales(doce_meses)}

    def detalle_por_id(self, comprobante_id: int) -> dict | None:
        """Un comprobante por su **id de fila**, que es el único identificador que la app puede usar
        para direccionarlo.

        Existe porque faltaba: el listado devolvía comprobantes **sin id**, así que la pantalla de
        detalle sólo podía abrirse pasando el objeto entero, y nada que viniera de afuera —un ítem de
        «actividad reciente», un link, una notificación— tenía cómo apuntar a una factura. Lo cazó
        FRONTEND al cablear el tap: `"factura:42"` no ruteaba a ningún lado.

        Ojo con el otro espacio de ids: `/afip/facturas/{factura_id}` toma el **id del workflow** de
        emisión (`presu-12`, un uuid), que es otra cosa — ese sirve mientras se emite; éste, después.
        """
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"SELECT id, cuit, tipo_cbte, punto_venta, nro, cae, cae_vto, fecha_emision, total, "
                f"estado, pdf_url, cbte_asoc_nro, drive_file_id, drive_link, "
                f"doc_tipo, doc_nro, receptor_nombre FROM {_TABLE} "
                f"WHERE cliente_id=%s AND id=%s", (self._cid, comprobante_id))
            row = cur.fetchone()
        return self._fila(row, con_id=True)

    def con_cae_vigente(self) -> list[dict]:
        """Todos los comprobantes NO anulados con `cae_vto` cargado — hito 7 (detector proactivo,
        regla `cae_por_vencer`). `dias_para_vencer` sale de SQL (`cae_vto` menos el día del negocio,
        negativo si ya venció) para que el umbral de "por vencer" se decida en el detector, no acá: esta
        capa sólo trae el dato, no interpreta qué es "pronto"."""
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"SELECT id, nro, cae_vto, (cae_vto - %s::date) FROM {_TABLE} "
                f"WHERE cliente_id=%s AND estado != %s AND cae_vto IS NOT NULL AND {del_ambiente_sql()}",
                (hoy_del_negocio(), self._cid, ESTADO_ANULADA))
            filas = cur.fetchall()
        return [{"id": i, "nro": n, "cae_vto": v.isoformat() if v else None, "dias_para_vencer": d}
                for i, n, v, d in filas]

    def nota_credito_de(self, *, cuit: str, punto_venta: int, nro: int,
                        ambiente: str | None = None) -> int | None:
        """¿Existe ya una nota de crédito que apunte a este comprobante? Devuelve su número.

        **Por qué no alcanza con `estado == 'anulada'`.** Ese flag lo escribe `marcar_anulada`, un
        UPDATE que ocurre DESPUÉS de que la NC tiene CAE y que puede fallar por su cuenta (red, base
        caída, reintentos agotados). Si falla, la factura queda `emitida` ante nuestra base aunque
        fiscalmente ya esté neutralizada — y la validación R10, que sólo mira ese flag, deja pasar una
        SEGUNDA anulación: dos notas de crédito por una factura, el fisco acreditando el doble.

        Este puntero, en cambio, se escribe en el MISMO `registrar()` que guarda el CAE de la NC: si
        la nota de crédito existe en el libro, el puntero existe. Es un hecho derivado de la escritura
        que ya era imprescindible, no de una segunda escritura que puede perderse.

        Limitación consciente: la asociación se guarda como número suelto (`cbte_asoc_nro`), sin el
        tipo del original, así que el filtro es por `(punto_venta, nro)`. Alcanza para monotributo,
        donde el único tipo emitido es C. Si algún día se emiten A y B en el mismo punto de venta,
        hay que guardar también el tipo asociado.

        `ambiente` es el de la factura. Si no se sabe, cualquier nota con ese número la da por anulada.
        """
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"SELECT nro FROM {_TABLE} WHERE cliente_id=%s AND cuit=%s AND punto_venta=%s "
                f"AND cbte_asoc_nro=%s AND (%s::text IS NULL OR ambiente = %s) ORDER BY created_at LIMIT 1",
                (self._cid, cuit, punto_venta, nro, ambiente, ambiente))
            row = cur.fetchone()
        return int(row[0]) if row else None

    def marcar_anulada(self, *, cuit: str, tipo_cbte: int, punto_venta: int, nro: int,
                       nro_nota_credito: int, ambiente: str | None = None) -> None:
        """Marca la factura original como anulada y deja el puntero a la NC que la anuló."""
        conn = self._conn_factory()
        with conn.cursor() as cur:
            # Estado previo, para el de→a del log Y para no re-loggear en un reintento de la activity.
            # El UPDATE de abajo queda EXACTO —método verificado E2E, no lo toco—: la condición de
            # loggear se decide con este SELECT, no cambiando el WHERE. Con autocommit son dos
            # sentencias, misma tolerancia best-effort que el resto del log (ver evento_store).
            clave = (self._cid, cuit, tipo_cbte, punto_venta, nro, ambiente)
            cur.execute(f"SELECT estado FROM {_TABLE} WHERE id = {_ID_DEL_NUMERO}", clave)
            prev = cur.fetchone()
            estado_previo = prev[0] if prev else None
            cur.execute(
                f"UPDATE {_TABLE} SET estado=%s, cbte_asoc_nro=%s "
                f"WHERE id = {_ID_DEL_NUMERO}", (ESTADO_ANULADA, nro_nota_credito, *clave))
            # `ESTADO_COMPROBANTE`: emitida → anulada (§2.2). NO invalida `EMITIO`: la factura se emitió
            # y eso sigue siendo cierto. Se loggea sólo si el estado REALMENTE cambió — un reintento
            # sobre una ya anulada tiene `estado_previo == anulada` y no re-loggea.
            if estado_previo is not None and estado_previo != ESTADO_ANULADA:
                registrar_evento(cur, self._cid, entidad_tipo="comprobante",
                                 entidad_id=f"{cuit}|{tipo_cbte}|{punto_venta}|{nro}",
                                 evento="estado_cambiado", campo="estado",
                                 valor_de=estado_previo, valor_a=ESTADO_ANULADA,
                                 datos={"nota_credito_nro": nro_nota_credito})

    @staticmethod
    def _fila(row, *, con_id: bool = False, extra: tuple[str, ...] = ()) -> dict | None:
        """`con_id` es opt-in a propósito: las consultas que alimentan las activities de Temporal
        siguen devolviendo exactamente las mismas claves que antes. Agregar `id` a TODAS habría
        cambiado el payload que viaja por el workflow —y el shape del payload es parte del historial
        de ejecución—, para beneficiar sólo a las dos consultas que la app consume.

        `extra` (mismo criterio) son las columnas de más de cada consulta. `params_pdf_json` sólo lo pide `get()`: es el `params` completo del PDF
        (puede traer un `items` largo) y `listar()`/`por_idem_key()` no lo necesitan; agregarlo ahí
        infla cada resultado de activity sin beneficio."""
        if not row:
            return None
        campos = ("cuit", "tipo_cbte", "punto_venta", "nro", "cae", "cae_vto", "fecha_emision",
                  "total", "estado", "pdf_url", "cbte_asoc_nro", "drive_file_id", "drive_link",
                  "doc_tipo", "doc_nro", "receptor_nombre")
        if con_id:
            campos = ("id",) + campos
        d = dict(zip(campos + extra, row))
        # `total` viene como Decimal de psycopg2: a str para que sea serializable por Temporal sin
        # perder precisión (float rompería centavos).
        if d.get("total") is not None:
            d["total"] = str(d["total"])
        for campo in ("cae_vto", "fecha_emision"):
            if d.get(campo) is not None:
                d[campo] = d[campo].isoformat()
        return d
