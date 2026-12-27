"""El Kanban "Mi día" (contrato `mi-dia-y-el-detector-proactivo` §2) — la tarjeta, no la regla.

Separado de `mi_dia_detector.py` a propósito: el detector sólo sabe *qué dispara*; este módulo es
lo que el emprendedor VE y TOCA — su ciclo de vida (para_hoy → haciendo → hecha), la caducidad, y
las tarjetas manuales que el detector nunca crea (contrato §2.4, por voz).

§2.1 — "la tarjeta muere por el HECHO, no por el gesto": las tarjetas nacidas de una regla con
`REGLAS_AUTO_CIERRE` (`mi_dia_detector.py`) se cierran vía `cerrar_resueltas()`, comparado contra la
verdad CRUDA de `detectar_todos()` — nunca porque el emprendedor las tocó.
"""
from __future__ import annotations

import datetime
import json
import os
from typing import Callable

from catalog import TIPO_DESTINO_CONEXION, destino_conexion
from gasto_store import hoy_del_negocio
from mi_dia_clasificacion import clasificar
from mi_dia_presentacion import REGLAS_CON_TITULO, dias_para_vencer, presentar, titulo

_SCHEMA = "uc_factory"
_TABLE = f"{_SCHEMA}.copiloto_mi_dia_tarjetas"

PARA_HOY, HACIENDO, HECHA = "para_hoy", "haciendo", "hecha"
ESTADOS = (PARA_HOY, HACIENDO, HECHA)

# Título visible de cada solapa (contrato §2: "Para hoy · Haciendo · Hechas") — el `id` que manda la
# app es el `estado` interno; el título es lo único que cambia si algún día se retraduce la UI.
SOLAPAS_TITULOS = {PARA_HOY: "Para hoy", HACIENDO: "Haciendo", HECHA: "Hechas"}

# Caducidad — contrato §2.2: "sin tocar en 21 días se archiva sola". Mismo patrón que
# `DIAS_SIN_RESPUESTA` (presupuesto_store.py): env var con default, nunca hardcodeado a secas.
DIAS_CADUCIDAD_TARJETA = int(os.environ.get("COPILOTO_MI_DIA_CADUCIDAD_DIAS") or "21")

_COLS = ("id", "regla", "entidad_tipo", "entidad_id", "texto", "estado", "datos",
         "creada_en", "movida_en")


def _js(valor):
    return None if valor is None else json.dumps(valor, ensure_ascii=False, default=str)


def _datos_con_destino(entidad_tipo, entidad_id, datos):
    """H5b: una tarjeta de CONEXIÓN lleva `datos.destino` aunque se haya creado antes del campo.

    `crear_si_no_existe` es DO NOTHING: una `conexion_caida` abierta no se re-escribe mientras la conexión
    siga caída, o sea que el detector solo nunca le pondría el campo a las tarjetas que existen hoy. Se
    deriva al leer (mismo patrón que `clasificar(regla)`: sin columna, sin backfill). Si la fila ya lo
    trae, gana lo guardado. Para cualquier otra tarjeta, `datos` pasa intacto."""
    if entidad_tipo != TIPO_DESTINO_CONEXION or not entidad_id:
        return datos
    if isinstance(datos, dict) and datos.get("destino"):
        return datos
    return {**(datos if isinstance(datos, dict) else {}), "destino": destino_conexion(str(entidad_id))}


def _fila_a_dict(fila: tuple) -> dict:
    id_, regla, entidad_tipo, entidad_id, texto, estado, datos, creada, movida = fila
    datos = _datos_con_destino(entidad_tipo, entidad_id, datos)
    # PROTO4DEPS §3 + H12: lo que la tarjeta SIGNIFICA en pantalla (prosa + kv ya formateadas + chip +
    # acción), derivado de la regla igual que `clasificar()`. Cuelga de la TARJETA, hermana de `datos`
    # (D2); `datos` NO se toca: normalizar `monto`/`fecha` ahí fue rechazado por H12 (una forma cerrada
    # viviendo en la bolsa sin forma es lo que dejó esas filas inalcanzables).
    # Un solo «hoy» para título y presentación. En «Hechas», las reglas con días quedan al día del cierre.
    ahora = datetime.datetime.now(datetime.timezone.utc)
    if estado == HECHA and regla in REGLAS_CON_TITULO and movida:
        ahora = movida
    hoy = hoy_del_negocio(ahora)
    presentacion = presentar(regla, entidad_id, datos, creada, hoy, ahora)
    texto = titulo(regla, datos, creada, hoy, ahora) or texto
    return {
        # `str(id_)`: el id es SERIAL (int) en la DB, pero el contrato del wire lo espera string
        # (packages/core/src/api/miDia.ts:91 descarta en silencio toda tarjeta con `id` no-string —
        # así se perdían TODAS las tarjetas del tablero sin ningún error visible).
        "id": str(id_), "regla": regla, "entidad_tipo": entidad_tipo, "entidad_id": entidad_id,
        "texto": texto, "estado": estado, "datos": datos,
        "creada_en": creada.isoformat() if creada else None,
        "movida_en": movida.isoformat() if movida else None,
        # K-06: derivados de `regla` al leer (sin columna); aditivos para el cliente viejo.
        **clasificar(regla),
        **({"presentacion": presentacion} if presentacion else {}),
    }


class EstadoInvalido(ValueError):
    def __init__(self, estado: str) -> None:
        super().__init__(f"estado inválido: {estado!r} (válidos: {ESTADOS})")


class TarjetaStore:
    """Multi-tenant: `cliente_id` fijo en el constructor, todas las queries lo filtran (regla 7)."""

    def __init__(self, conn_factory: Callable, cliente_id: str) -> None:
        self._conn_factory = conn_factory
        self._cid = cliente_id

    # ── ENTREGAR (lo escribe el orquestador/detector) ───────────────────────────────────────────

    def crear_si_no_existe(self, regla: str, entidad_tipo: str, entidad_id, texto: str,
                            datos: dict | None = None) -> None:
        """Idempotente vía `copiloto_mi_dia_tarjetas_regla_entidad_ux` (parcial, `regla IS NOT NULL`
        — mi_dia_migrations.sql). Si la tarjeta ya existe (el emprendedor la movió, o ya estaba en
        `para_hoy`), NO la toca: recrearla resetearía el progreso que ya hizo."""
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"""
                INSERT INTO {_TABLE} (cliente_id, regla, entidad_tipo, entidad_id, texto, datos)
                VALUES (%s, %s, %s, %s, %s, %s::jsonb)
                ON CONFLICT (cliente_id, regla, entidad_tipo, entidad_id) WHERE regla IS NOT NULL
                DO NOTHING
            """, (self._cid, regla, entidad_tipo, str(entidad_id), texto, _js(datos)))

    def cerrar_resueltas(self, regla: str, entidad_ids_vigentes: set[str],
                         solo_entidades: set[str] | None = None) -> int:
        """Contrato §2.1: la tarjeta se cierra sola cuando su candidato deja de aparecer en la
        verdad CRUDA del detector (`entidad_ids_vigentes` = `detectar_todos()[regla]`, SIN filtrar
        por silencio — ver el docstring de `detectar_todos`). Sólo toca `para_hoy`/`haciendo`: una
        tarjeta ya `hecha` no se re-cierra ni se reabre. `solo_entidades`: si se pasa, sólo se
        cierran las de esas entidades (el resto de la regla no pudo mirarse). Devuelve cuántas cerró."""
        vigentes = [str(v) for v in entidad_ids_vigentes]
        acotadas = None if solo_entidades is None else [str(e) for e in solo_entidades]
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"""
                UPDATE {_TABLE} SET estado = %s, movida_en = now()
                 WHERE cliente_id = %s AND regla = %s AND estado IN (%s, %s)
                   AND NOT (entidad_id = ANY(%s))
                   AND (%s::text[] IS NULL OR entidad_id = ANY(%s::text[]))
            """, (HECHA, self._cid, regla, PARA_HOY, HACIENDO, vigentes, acotadas, acotadas))
            return cur.rowcount

    # ── manual (contrato §2.4, tools de voz) ────────────────────────────────────────────────────

    def crear_manual(self, texto: str, datos: dict | None = None) -> dict:
        """`regla`/`entidad_tipo`/`entidad_id` en NULL — nunca colisiona con el índice parcial
        (que sólo cubre `regla IS NOT NULL`), así que cada tarjeta manual es siempre una fila nueva."""
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"""
                INSERT INTO {_TABLE} (cliente_id, texto, datos)
                VALUES (%s, %s, %s::jsonb)
                RETURNING {', '.join(_COLS)}
            """, (self._cid, texto, _js(datos)))
            return _fila_a_dict(cur.fetchone())

    def mover(self, tarjeta_id: int, nuevo_estado: str) -> dict | None:
        if nuevo_estado not in ESTADOS:
            raise EstadoInvalido(nuevo_estado)
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"""
                UPDATE {_TABLE} SET estado = %s, movida_en = now()
                 WHERE cliente_id = %s AND id = %s
                RETURNING {', '.join(_COLS)}
            """, (nuevo_estado, self._cid, tarjeta_id))
            fila = cur.fetchone()
            return _fila_a_dict(fila) if fila else None

    def borrar(self, tarjeta_id: int) -> bool:
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"DELETE FROM {_TABLE} WHERE cliente_id = %s AND id = %s",
                        (self._cid, tarjeta_id))
            return cur.rowcount > 0

    # ── lectura (el tablero) ─────────────────────────────────────────────────────────────────────

    def listar_tablero(self) -> dict[str, list[dict]]:
        """`{para_hoy: [...], haciendo: [...], hecha: [...]}` — excluye las CADUCADAS (§2.2:
        `movida_en` hace más de `DIAS_CADUCIDAD_TARJETA` días), calculado en SQL igual que
        `sin_respuesta` en presupuesto_store.py: se deriva, no se guarda un booleano que alguien
        tendría que mantener al día corriendo algo todas las noches."""
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"""
                SELECT {', '.join(_COLS)} FROM {_TABLE}
                 WHERE cliente_id = %s
                   AND movida_en > now() - interval '{DIAS_CADUCIDAD_TARJETA} days'
                 ORDER BY creada_en DESC
            """, (self._cid,))
            filas = [_fila_a_dict(f) for f in cur.fetchall()]
        tablero: dict[str, list[dict]] = {e: [] for e in ESTADOS}
        for t in filas:
            tablero.setdefault(t["estado"], []).append(t)
        tablero[PARA_HOY] = ordenar_para_hoy(tablero[PARA_HOY])
        return tablero


_RANGO_CRITICIDAD = {"critico": 0, "pronto": 1, "sin_plazo": 2}


def ordenar_para_hoy(tarjetas: list[dict]) -> list[dict]:
    """SM-P20 punto 1: críticas primero, después por vencimiento (lo que vence antes arriba; sin vencimiento al
    final), y el `creada_en DESC` del SQL como desempate ESTABLE (`sorted` es estable): dos lecturas del mismo
    conjunto dan el mismo orden y la app no parpadea. Se ordena acá y no en el `ORDER BY` porque la criticidad
    y el vencimiento se DERIVAN de `regla`/`datos` al leer (no son columnas)."""
    def clave(t: dict):
        # `creada_en` ya viene ISO (`_fila_a_dict`); se re-parsea a instante para que el día local salga igual
        # que en el chip (un string se tomaría por su fecha UTC: ±1 día a la noche).
        creada = datetime.datetime.fromisoformat(t["creada_en"]) if t.get("creada_en") else None
        dias = dias_para_vencer(t.get("regla"), t.get("datos"), creada)
        return (_RANGO_CRITICIDAD.get(t.get("criticidad"), 2), dias is None, dias if dias is not None else 0)
    return sorted(tarjetas, key=clave)
