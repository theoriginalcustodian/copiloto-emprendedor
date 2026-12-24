"""Detector proactivo — hito 7 (`contrato_mi-dia-y-el-detector-proactivo` §1).

Arquitectura DETECTAR → PRIORIZAR → REDACTAR → ENTREGAR (contrato §1): este módulo es el paso
DETECTAR — reglas nombradas, deterministas, **sin LLM y sin Temporal**. Las reglas se dividen a
propósito en dos mitades:

- **`_candidatos_*`** (impura): trae los datos de la capa de queries que YA existe (hito 6) —
  `InteligenciaQueries`, `PresupuestoStore`, `CobroStore`. No define ningún cálculo nuevo (contrato
  del hito 6 §0: una sola definición de cada número, cuatro caras la consumen — el detector es la
  quinta cara, no una sexta fuente).
- **`_evaluar_*`** (pura): recibe los datos YA traídos y decide qué dispara. Esta es la mitad que el
  DoD exige testear "con datos fijos y dan siempre lo mismo" (contrato §5) — separarla de la DB es lo
  que hace esa prueba barata y sin infra.

`correr_detector()` es el único punto de entrada que junta ambas mitades y filtra contra el silencio
(`AvisosEmitidosStore`). Es lo que la activity de Temporal llama; el workflow no sabe de reglas.
"""
from __future__ import annotations

import datetime
import functools
import json
import os
from decimal import Decimal
from typing import Callable

from afip_comprobante_store import AfipComprobanteStore
from afip_credential_store import AfipCredentialStore, AfipPerfilStore
from cobro_store import CobroStore
from escala_monotributo import ConfigEscala, cargar as cargar_escala, escala_vigente, medidor
from gasto_store import hoy_del_negocio
# `DIAS_VENCIDO` es el umbral de "vencido" del hito 6 (`por_cobrar`) — se importa, no se redefine:
# una sola definición de "factura vieja" en toda la app.
from inteligencia_queries import DIAS_VENCIDO as DIAS_FACTURA_VENCIDA
from inteligencia_queries import InteligenciaQueries
from mp_credential_store import MpCredentialStore
from presupuesto_store import PENDIENTE, PresupuestoStore

_SCHEMA = "uc_factory"
_TABLE = f"{_SCHEMA}.copiloto_avisos_emitidos"

# Umbral de "presupuesto enfriándose" — mismo patrón que `DIAS_SIN_RESPUESTA` en presupuesto_store.py:
# env var con default, nunca hardcodeado a secas.
UMBRAL_PRESUPUESTO_ENFRIANDOSE = Decimal(os.environ.get("COPILOTO_MI_DIA_UMBRAL_PRESUPUESTO") or "0")

# Umbral de "trabajo sin ingreso" (contrato §1.bis) — días desde el ÚLTIMO MOVIMIENTO, no desde que
# empezó (ver `TrabajoStore.margen` → `dias_desde_ultimo_movimiento`).
DIAS_TRABAJO_SIN_INGRESO = int(os.environ.get("COPILOTO_MI_DIA_DIAS_SIN_INGRESO") or "15")

# "Muy por encima" del mes anterior — multiplicador, no una resta: escala con el tamaño del negocio.
UMBRAL_GASTO_MES_MULTIPLICADOR = Decimal(os.environ.get("COPILOTO_MI_DIA_MULT_GASTO_MES") or "1.5")

# Ventana de "CAE por vencer" — sólo el futuro cercano; ya vencido es otra alerta, no ésta.
DIAS_CAE_POR_VENCER = int(os.environ.get("COPILOTO_MI_DIA_DIAS_CAE") or "14")

# Ventana de "certificado de AFIP por vencer". 30 días y no 14 como el CAE: renovar el certificado
# exige entrar a AFIP con clave fiscal y volver a hacer el alta — no es un clic, y avisar con dos
# semanas puede caer entero dentro de unas vacaciones.
DIAS_CERT_POR_VENCER = int(os.environ.get("COPILOTO_MI_DIA_DIAS_CERT") or "30")

# Silencio de esa regla: 7 días, la mitad que el resto. Las demás avisan de una oportunidad de
# negocio (un presupuesto frío, un mes caro) y repetirlas seguido es ruido. Ésta avisa de lo único
# que apaga la facturación entera, y 14 días de silencio con el certificado por vencer se puede
# comer media ventana de aviso.
DIAS_SILENCIO_CERT = 7

# Silencio "para siempre" — reglas que dicen un hecho cerrado una sola vez (contrato §1.bis,
# `trabajo_con_margen_negativo`: "no se repite"). `silenciado_hasta` es NOT NULL a propósito: un NULL
# ahí sería indistinguible de "nunca se calculó" en una lectura apurada; un año 9999 es inequívoco.
SILENCIO_PARA_SIEMPRE = datetime.datetime(9999, 12, 31, tzinfo=datetime.timezone.utc)


def _js(valor):
    return None if valor is None else json.dumps(valor, ensure_ascii=False, default=str)


class AvisosEmitidosStore:
    """Qué se avisó y cuándo — contrato §1.2: "no es telemetría, es parte del algoritmo".

    Multi-tenant: `cliente_id` fijo en el constructor, todas las queries lo filtran (regla 7).
    """

    def __init__(self, conn_factory: Callable, cliente_id: str) -> None:
        self._conn_factory = conn_factory
        self._cid = cliente_id

    def silenciados(self, regla: str) -> set[str]:
        """`entidad_id` de todo lo silenciado ahora mismo para `regla` — un roundtrip por regla, para
        que PRIORIZAR filtre en memoria en vez de una query por candidato."""
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"SELECT entidad_id FROM {_TABLE} WHERE cliente_id=%s AND regla=%s "
                        f"AND silenciado_hasta > now()", (self._cid, regla))
            return {r[0] for r in cur.fetchall()}

    def liberar_ausentes(self, regla: str, vigentes: set[str]) -> int:
        """Borra el silencio de `regla` para todo `entidad_id` que YA NO esté en `vigentes` (re-arma el aviso:
        la próxima vez que ese candidato dispare, avisa de nuevo). `vigentes` es la verdad CRUDA del detector,
        no la filtrada por silencio. Vacío => libera todos los de esa regla del tenant."""
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"DELETE FROM {_TABLE} WHERE cliente_id=%s AND regla=%s "
                        f"AND NOT (entidad_id = ANY(%s))", (self._cid, regla, [str(v) for v in vigentes]))
            return cur.rowcount

    def emitir(self, regla: str, entidad_tipo: str, entidad_id: str, *,
               dias_silencio: int | None, datos: dict | None = None) -> None:
        """Registra el aviso y fija su silencio. `dias_silencio=None` → `SILENCIO_PARA_SIEMPRE`.

        `ON CONFLICT` sobre `copiloto_avisos_emitidos_regla_entidad_ux` (mi_dia_migrations.sql): el
        mismo candidato detectado dos días seguidos actualiza la fila, nunca la duplica — es la
        idempotencia del silenciado, no una optimización (ver el comentario del índice)."""
        hasta = (SILENCIO_PARA_SIEMPRE if dias_silencio is None else
                 datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=dias_silencio))
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"""
                INSERT INTO {_TABLE}
                    (cliente_id, regla, entidad_tipo, entidad_id, silenciado_hasta, datos)
                VALUES (%s, %s, %s, %s, %s, %s::jsonb)
                ON CONFLICT (cliente_id, regla, entidad_tipo, entidad_id)
                DO UPDATE SET emitido_en = now(), silenciado_hasta = EXCLUDED.silenciado_hasta,
                              datos = EXCLUDED.datos
            """, (self._cid, regla, entidad_tipo, str(entidad_id), hasta, _js(datos)))


# ── Reglas — mitad PURA (contrato §5: "datos fijos y dan siempre lo mismo") ────────────────────────
#
# Cada `_evaluar_*` recibe la lista que su `_candidatos_*` ya trajo y devuelve los candidatos que
# DISPARAN, con la forma común `{regla, entidad_tipo, entidad_id, dias_silencio, datos}` que
# `correr_detector` consume sin conocer el detalle de cada regla.

REGLA_PRESUPUESTOS_ENFRIANDOSE = "presupuestos_enfriandose"
REGLA_FACTURAS_IMPAGAS_VIEJAS = "facturas_impagas_viejas"
REGLA_TRABAJO_MARGEN_NEGATIVO = "trabajo_con_margen_negativo"
REGLA_TRABAJO_SIN_INGRESO = "trabajo_con_gastos_y_sin_ingreso"
REGLA_GASTO_MES_ALTO = "gasto_del_mes_alto"
REGLA_CAE_POR_VENCER = "cae_por_vencer"
REGLA_CERTIFICADO_POR_VENCER = "certificado_afip_por_vencer"
REGLA_CONEXION_CAIDA = "conexion_caida"
REGLA_MONOTRIBUTO_CERCA_DEL_LIMITE = "monotributo_cerca_del_limite"


def _fecha_iso(v) -> str | None:
    """`AAAA-MM-DD` de un `date`/`datetime`/ISO, o `None`. La FECHA, no el instante: lo que se muestra
    y se resta es un día calendario."""
    if v is None:
        return None
    if hasattr(v, "date") and callable(v.date):
        if v.tzinfo is not None:   # un instante: cuenta el día de Argentina, no el de la conexión
            return hoy_del_negocio(v).isoformat()
        return v.date().isoformat()
    if hasattr(v, "isoformat"):
        return v.isoformat()
    return str(v)[:10]


def _evaluar_presupuestos_enfriandose(presupuestos: list[dict]) -> list[dict]:
    """Contrato §1: `presupuesto sin desenlace hace > 30 días y total > umbral`.

    `sin_respuesta` ya viene CALCULADO por `PresupuestoStore.listar()` (columna derivada en SQL, hito
    6) — no se recalculan los 30 días acá, para que "sin desenlace" siga significando una sola cosa
    en toda la app."""
    salida = []
    for p in presupuestos:
        if p.get("estado") != PENDIENTE or not p.get("sin_respuesta"):
            continue
        if Decimal(str(p.get("total") or 0)) <= UMBRAL_PRESUPUESTO_ENFRIANDOSE:
            continue
        salida.append({
            "regla": REGLA_PRESUPUESTOS_ENFRIANDOSE, "entidad_tipo": "presupuesto",
            "entidad_id": p["id"], "dias_silencio": 14,
            # 🔴 `receptor` viene ANIDADO (`PresupuestoStore._fila_a_dict`: `{"receptor": {"nombre":
            # ...}}`), no un `receptor_nombre` plano — a diferencia de `CobroStore.impagos()`, que sí
            # es plano. Confundir los dos deja `cliente` en `None` SIEMPRE, sin error — lo cazó el E2E
            # de device contra un presupuesto real, porque ningún test unitario abre el store real
            # (pasan el dict ya armado a mano, con la forma que el autor CREYÓ que tenía).
            # `fecha`: sin ella no hay antigüedad que decir (el detector sólo guardaba el booleano
            # `sin_respuesta`); `mi_dia_presentacion` la usa para el chip «N días sin respuesta».
            "datos": {"numero": p.get("numero"), "cliente": (p.get("receptor") or {}).get("nombre"),
                      "total": str(p.get("total")), "fecha": _fecha_iso(p.get("fecha"))},
        })
    return salida


def _evaluar_facturas_impagas_viejas(impagos: dict) -> list[dict]:
    """Contrato §1: `facturas impagas viejas` — mismo umbral que `por_cobrar.vencido` del hito 6
    (`DIAS_VENCIDO`, importado, no redefinido)."""
    salida = []
    for c in impagos.get("comprobantes", []):
        if (c.get("dias") or 0) <= DIAS_FACTURA_VENCIDA:
            continue
        salida.append({
            "regla": REGLA_FACTURAS_IMPAGAS_VIEJAS, "entidad_tipo": "comprobante",
            "entidad_id": c["id"], "dias_silencio": 14,
            # `fecha_emision`: con la fecha absoluta, `mi_dia_presentacion` calcula «hace N días» al LEER
            # (un `dias` guardado envejece, `crear_si_no_existe` es DO NOTHING) y rotula «Emitida».
            "datos": {"nro": c.get("nro"), "cliente": c.get("receptor_nombre"),
                      "saldo": str(c.get("saldo")), "dias": c.get("dias"),
                      "fecha_emision": c.get("fecha_emision")},
        })
    return salida


def _evaluar_trabajo_margen_negativo(trabajos: list[dict]) -> list[dict]:
    """Contrato §1.bis: `cadena con ingreso registrado Y gastos imputados, margen < 0`.

    Se dice **una sola vez** (`dias_silencio=None` → `SILENCIO_PARA_SIEMPRE`): "es un hecho cerrado",
    no algo que siga vigente mañana como un presupuesto sin responder."""
    salida = []
    for t in trabajos:
        if Decimal(str(t.get("margen") or 0)) >= 0:
            continue
        entidad_id = f"{t['eslabon']}:{t['ref']}"
        salida.append({
            "regla": REGLA_TRABAJO_MARGEN_NEGATIVO, "entidad_tipo": "trabajo",
            "entidad_id": entidad_id, "dias_silencio": None,
            "datos": {"etiqueta": t.get("etiqueta"), "cobrado": str(t.get("cobrado")),
                      "gastado": str(t.get("gastado")), "margen": str(t.get("margen"))},
        })
    return salida


def _evaluar_trabajo_sin_ingreso(trabajos_sin_ingreso: list[dict]) -> list[dict]:
    """Contrato §1.bis: `cadena con gastos imputados, terminada hace > 15 días, sin ningún ingreso`.

    ⚠️ **La trampa del contrato:** un trabajo sin ingreso puede ser (a) que no le pagaron, (b) que
    le pagaron y no lo anotó, o (c) que **sigue en curso**. Por eso el umbral es
    `dias_desde_ultimo_movimiento` (calculado en SQL, `TrabajoStore.margen`) — NO "hace cuánto
    empezó" — así un trabajo con actividad reciente (en curso) nunca dispara esto. Un candidato sin
    `dias_desde_ultimo_movimiento` (nunca hubo cobro ni gasto con fecha, caso degenerado) tampoco
    dispara: sin fecha no hay forma de distinguir "viejo" de "recién empezado"."""
    salida = []
    for t in trabajos_sin_ingreso:
        dias = t.get("dias_desde_ultimo_movimiento")
        if dias is None or dias <= DIAS_TRABAJO_SIN_INGRESO:
            continue
        entidad_id = f"{t['eslabon']}:{t['ref']}"
        salida.append({
            "regla": REGLA_TRABAJO_SIN_INGRESO, "entidad_tipo": "trabajo",
            "entidad_id": entidad_id, "dias_silencio": 14,
            "datos": {"etiqueta": t.get("etiqueta"), "gastado": str(t.get("gastado")), "dias": dias},
        })
    return salida


def _evaluar_gasto_del_mes_alto(serie: list[dict]) -> list[dict]:
    """Contrato §1: `gasto del mes muy por encima del anterior`. Compara los últimos 2 meses de
    `InteligenciaQueries.serie_mensual_reciente()` (misma definición de "Salió" que la portada, §0).

    Sin baseline (mes anterior en $0) no dispara: "muy por encima de cero" no es una señal de alarma,
    es el primer mes con actividad — dispararía siempre que hay CUALQUIER gasto."""
    if len(serie) < 2:
        return []
    anterior, actual = serie[-2], serie[-1]
    gasto_anterior = Decimal(str(anterior.get("gastos") or 0))
    gasto_actual = Decimal(str(actual.get("gastos") or 0))
    if gasto_anterior <= 0 or gasto_actual <= gasto_anterior * UMBRAL_GASTO_MES_MULTIPLICADOR:
        return []
    return [{
        "regla": REGLA_GASTO_MES_ALTO, "entidad_tipo": "mes", "entidad_id": actual["mes"],
        "dias_silencio": 14,
        "datos": {"mes": actual["mes"], "gasto_actual": actual["gastos"],
                  "gasto_anterior": anterior["gastos"]},
    }]


def _evaluar_cae_por_vencer(comprobantes: list[dict]) -> list[dict]:
    """Contrato §1: `CAE... por vencer`. Ventana `[0, DIAS_CAE_POR_VENCER]` — ya vencido
    (`dias_para_vencer < 0`) es otra alerta ("ya venció"), no ésta; el contrato pide "por vencer",
    no "vencido". Alcance de esta regla: el CAE por comprobante (`afip_comprobantes.cae_vto`). La
    otra mitad del nombre del contrato ("...o credencial") — el certificado WSAA de
    `afip_credentials` — no tiene columna de vencimiento en este schema todavía; queda fuera,
    deuda separada (no se inventa una fecha que no existe)."""
    salida = []
    for c in comprobantes:
        dias = c.get("dias_para_vencer")
        if dias is None or dias < 0 or dias > DIAS_CAE_POR_VENCER:
            continue
        salida.append({
            "regla": REGLA_CAE_POR_VENCER, "entidad_tipo": "comprobante", "entidad_id": c["id"],
            "dias_silencio": 14,
            "datos": {"nro": c.get("nro"), "cae_vto": c.get("cae_vto"), "dias": dias},
        })
    return salida


def _evaluar_conexion_caida(caidas: list[str], desde: dict[str, str] | None = None) -> list[dict]:
    """K-09: una tarjeta por servicio caído (`mercadopago`, o el toolkit Composio). `dias_silencio=1`:
    si se reconecta y vuelve a caer, el aviso puede volver al día siguiente; mientras siga caída la
    tarjeta ya existe (`crear_si_no_existe`) y no se duplica.

    `desde` = `{servicio: ISO}` con el instante REAL de la caída, sólo para los servicios que lo tienen
    registrado (hoy, MercadoPago vía `reauth_desde`). **La clave `datos["desde"]` viaja únicamente si hay
    instante real**; para el resto está AUSENTE — no `None`, no `creada_en`: `creada_en` es cuándo corrió
    el detector, y presentarlo como «se cayó a las 9:12» es una hora fabricada indistinguible de una
    medida (D2, contrato 2026-10-13)."""
    from catalog import _PRESENTATION, destino_conexion
    desde = desde or {}
    out = []
    for servicio in caidas:
        nombre = (_PRESENTATION.get(servicio) or {}).get("display_name") or servicio
        # H5b: a qué conexión puntual lleva «Reconectar». Mismo `connect_path` que el catálogo (copiado,
        # no reconstruido). Las tarjetas YA creadas no lo tienen en `datos` (`crear_si_no_existe` es
        # DO NOTHING): `TarjetaStore._fila_a_dict` se lo completa al leer.
        datos = {"servicio": servicio, "nombre": nombre, "destino": destino_conexion(servicio)}
        if desde.get(servicio):
            datos["desde"] = desde[servicio]
        out.append({"regla": REGLA_CONEXION_CAIDA, "entidad_tipo": "conexion", "entidad_id": servicio,
                    "dias_silencio": 1, "datos": datos})
    return out


def _evaluar_monotributo_cerca_del_limite(categoria: str | None, doce_meses: Decimal,
                                          config: ConfigEscala, hoy: datetime.date) -> list[dict]:
    """SM-N37: el acumulado de 12 meses alcanzó el umbral de aviso (`umbrales.aviso_pct` de la config de la
    escala) del tope de la categoría del emprendedor.

    Usa `medidor()` -- la MISMA función que dibuja el medidor de la pantalla (SM-N36): una sola definición de
    «cuánto del tope llevás», no dos que puedan discrepar.

    🔴 **Nunca dispara con `tope == null`.** `medidor` da `None` sin categoría, sin escala vigente HOY o con la
    escala vencida; en esos casos NO hay porcentaje que comparar, y avisar «estás al X %» contra un tope que la
    pantalla muestra como desconocido sería inventar el número.

    **Una vez por cruce de umbral.** El `entidad_id` es `categoria:vigencia_desde` y el silencio es «para
    siempre» (`dias_silencio=None`): mientras el % siga >= umbral la fila existe y no se repite -- tampoco al
    pasar de amarillo a rojo, que es el MISMO cruce. Cambiar de categoría o entrar una escala nueva es otra
    situación (otro tope) y avisa de nuevo. Si el % BAJA del umbral (los meses viejos salen de la ventana de
    12 meses, o se anula una factura) el candidato desaparece y el orquestador RE-ARMA el aviso
    (`REGLAS_REARMAN_AL_BAJAR`): la próxima vez que vuelva a cruzar, avisa otra vez. Ver el orquestador."""
    tope = medidor(config, categoria, doce_meses, hoy)
    if tope is None or Decimal(str(tope["porcentaje"])) < config.umbrales.aviso_pct:
        return []
    escala = escala_vigente(config, hoy)
    return [{
        "regla": REGLA_MONOTRIBUTO_CERCA_DEL_LIMITE, "entidad_tipo": "monotributo",
        "entidad_id": f"{categoria}:{escala.vigencia_desde.isoformat()}", "dias_silencio": None,
        "datos": {"categoria": categoria, "porcentaje": tope["porcentaje"], "tope": tope["valor"],
                  "facturado": f"{doce_meses:.2f}", "semaforo": tope["semaforo"]},
    }]


def _evaluar_certificado_por_vencer(certificados: list[dict]) -> list[dict]:
    """El certificado de AFIP está por vencer — o ya venció, o no se puede leer.

    Cierra la deuda que `_evaluar_cae_por_vencer` dejó declarada ("...o credencial"): el certificado
    WSAA dura ~2 años y cuando vence **se cae la facturación entera, de golpe y sin aviso previo**.
    Es el fallo más caro del sistema y hasta acá era el único que nadie veía venir — justamente en el
    dominio donde la autosanación no puede entrar (`DOMINIOS_PROHIBIDOS`: el CAE es irreversible).

    🔴 **Dos diferencias deliberadas con la regla del CAE. Copiar aquella tal cual reabre el hueco:**

    1. **Ya vencido SÍ dispara** (`dias < 0`), mientras que en el CAE se excluye. Allá "ya vencido"
       es un hecho consumado de un comprobante puntual; acá es la emergencia máxima: la facturación
       está caída AHORA. Filtrar el caso peor por simetría con la otra regla sería diseñar contra el
       riesgo temido y quedar ciego al que de verdad duele.
    2. **Un certificado ilegible también dispara.** Saltearlo dejaría la lista idéntica a la de un
       tenant sano: el vigilante ciego se vería exactamente igual que el vigilante que no tiene nada
       que reportar ([[instrumento-que-no-mira-nunca-falla]]).
    """
    salida = []
    for c in certificados:
        dias = c.get("dias_para_vencer")
        ilegible = bool(c.get("ilegible"))
        if not ilegible and (dias is None or dias > DIAS_CERT_POR_VENCER):
            continue
        vence_at = c.get("vence_at")
        salida.append({
            "regla": REGLA_CERTIFICADO_POR_VENCER, "entidad_tipo": "certificado",
            "entidad_id": f"{c['cuit']}:{c['ambiente']}", "dias_silencio": DIAS_SILENCIO_CERT,
            "datos": {"cuit": c["cuit"], "ambiente": c["ambiente"], "dias": dias,
                      "ilegible": ilegible, "vencido": (not ilegible and dias is not None and dias < 0),
                      "vence_at": vence_at.isoformat() if hasattr(vence_at, "isoformat") else vence_at},
        })
    return salida


# ── Reglas — mitad IMPURA (traen los datos de la capa del hito 6) ──────────────────────────────────

def _candidatos_presupuestos_enfriandose(conn_factory: Callable, cliente_id: str) -> list[dict]:
    # SIN tope y filtrado en SQL: `listar(limit=200)` ordena por `fecha DESC`, así que con más de 200
    # presupuestos cortaba los MÁS VIEJOS, que son justo los que llevan más tiempo sin respuesta, y la
    # alerta «se enfría» desaparecía sin error. Los pendientes son un conjunto chico por naturaleza.
    return PresupuestoStore(conn_factory, cliente_id).listar(limit=None, estado=PENDIENTE)


def _candidatos_facturas_impagas_viejas(conn_factory: Callable, cliente_id: str) -> dict:
    return CobroStore(conn_factory, cliente_id).impagos()


def _candidatos_margen_por_trabajo(conn_factory: Callable, cliente_id: str) -> dict:
    """`{trabajos, sin_ingreso}` — UN solo `margen_por_trabajo()` para las DOS reglas que lo
    necesitan (`trabajo_con_margen_negativo` y `trabajo_con_gastos_y_sin_ingreso`). Llamarlo dos
    veces (una por regla) duplicaría el recorrido de TODOS los trabajos del tenant en cada corrida
    del detector — barato de evitar, compartiendo el resultado acá."""
    return InteligenciaQueries(conn_factory, cliente_id).margen_por_trabajo()


def _candidatos_gasto_del_mes_alto(conn_factory: Callable, cliente_id: str) -> list[dict]:
    return InteligenciaQueries(conn_factory, cliente_id).serie_mensual_reciente(meses=2)


def _candidatos_cae_por_vencer(conn_factory: Callable, cliente_id: str) -> list[dict]:
    return AfipComprobanteStore(conn_factory, cliente_id).con_cae_vigente()


def _candidatos_certificado_por_vencer(conn_factory: Callable, cliente_id: str,
                                       crypto=None) -> list[dict]:
    """El vencimiento sale del certificado guardado, así que hay que descifrarlo.

    `crypto` se inyecta en los tests y en producción se construye acá (`FernetCrypto()` lee su clave
    del entorno, igual que `mp_connect.py`). El import es local a propósito: `mi_dia_detector` no
    depende del motor vendorizado al importarse, y así la mitad pura sigue testeándose sin él.

    Si el certificado no se puede descifrar, el error NO se traga: sale como candidato `ilegible` en
    `AfipCredentialStore.vencimientos()`. Devolver `[]` ante un problema de claves haría que la
    regla se viera igual que un tenant sin certificados — silencio indistinguible de salud.
    """
    if crypto is None:
        from clients.agent.providers.crypto import FernetCrypto
        crypto = FernetCrypto()
    return AfipCredentialStore(conn_factory, cliente_id, crypto).vencimientos()


@functools.lru_cache(maxsize=1)
def _escala_configurada() -> ConfigEscala:
    """La config de la escala se lee del disco UNA vez por proceso (el detector corre por request)."""
    return cargar_escala()


def _candidatos_monotributo(conn_factory: Callable, cliente_id: str) -> dict:
    """`{categoria, doce_meses}`. Sin categoría no se consulta ningún comprobante (no habría con qué comparar)."""
    categoria = AfipPerfilStore(conn_factory, cliente_id).categoria_monotributo()
    if categoria is None:
        return {"categoria": None, "doce_meses": Decimal("0")}
    doce = AfipComprobanteStore(conn_factory, cliente_id).total_periodo()["doce_meses"]
    return {"categoria": categoria, "doce_meses": Decimal(str(doce))}


def _candidatos_conexion_caida(conn_factory: Callable, cliente_id: str,
                               composio_conexiones: Callable | None = None) -> list[str]:
    """Servicios caídos de ESTE tenant (`conexiones_salud`, misma definición que `/catalog`). Sin
    `composio_conexiones` sólo se mira MercadoPago; no hace falta `crypto` para leer la salud."""
    return _diagnostico_conexion_caida(conn_factory, cliente_id, composio_conexiones)[0]


def _diagnostico_conexion_caida(conn_factory: Callable, cliente_id: str,
                                composio_conexiones: Callable | None = None) -> tuple[list[str], bool]:
    """`(caidas, composio_mirado)`: ver `conexiones_salud.diagnostico_conexiones`."""
    from conexiones_salud import diagnostico_conexiones
    return diagnostico_conexiones(MpCredentialStore(conn_factory, cliente_id, None), composio_conexiones,
                                  cliente_id=cliente_id)


class VerdadCruda(dict):
    """`detectar_todos()` + `sin_fuente`: las reglas cuya fuente NO pudo mirarse en esta pasada.

    Es un `dict` (todos los consumidores siguen igual); el atributo es para quien RECONCILIA. Una regla
    en `sin_fuente` tiene lista vacía por «no sé», no por «ya no pasa»: cerrar sus tarjetas por ausencia
    afirmaría un hecho (que el emprendedor lo resolvió) que nadie verificó."""
    # regla → entidades que SÍ se miraron igual (MP sale de la DB, no de Composio) y siguen cerrables.
    sin_fuente: dict = {}


def _instantes_de_caida(conn_factory: Callable, cliente_id: str, caidas: list[str]) -> dict[str, str]:
    """`{servicio: ISO}` del instante real de caída de los servicios que lo registran. Hoy sólo
    MercadoPago (`reauth_desde`); Composio devuelve claves sin instante (`conexiones_salud.py`), así que
    sus tarjetas NO llevan `desde`. Sin MP caído no toca la base."""
    if "mercadopago" not in caidas:
        return {}
    desde = MpCredentialStore(conn_factory, cliente_id, None).caido_desde()
    return {"mercadopago": desde} if desde else {}


# ── El orquestador — lo único que la activity de Temporal llama ────────────────────────────────────

def detectar_todos(conn_factory: Callable, cliente_id: str, crypto=None,
                   composio_conexiones: Callable | None = None, *,
                   escala: ConfigEscala | None = None,
                   hoy_fn: Callable = hoy_del_negocio) -> dict[str, list[dict]]:
    """DETECTAR puro (contrato §1, primer paso) — la verdad CRUDA, sin filtrar por silencio.

    🔴 A propósito NO filtra silenciados acá. Un consumidor que necesite "cerrar la tarjeta sola
    porque el hecho ya no es cierto" (contrato §2.1) necesita la verdad completa: si este método
    filtrara los silenciados, un candidato que sigue vigente pero está silenciado (dentro de sus 14
    días) desaparecería de la lista y un reconciliador lo leería como "ya no dispara" — cerrando una
    tarjeta que sigue activa. El filtro de silencio es una decisión de PRIORIZAR (¿corresponde avisar
    de nuevo?), no de si el hecho es verdad; por eso vive aparte, en quien orquesta (`mi_dia_orquestador.py`).

    Determinista dado el estado de la DB en el momento en que corre — no llama al LLM. REDACTAR
    (texto con tono del negocio) y ENTREGAR (Kanban + portada) son pasos aparte, fuera de este módulo.
    """
    margen_por_trabajo = _candidatos_margen_por_trabajo(conn_factory, cliente_id)
    caidas, composio_mirado = _diagnostico_conexion_caida(conn_factory, cliente_id, composio_conexiones)
    mono = _candidatos_monotributo(conn_factory, cliente_id)
    verdad = VerdadCruda({
        REGLA_PRESUPUESTOS_ENFRIANDOSE:
            _evaluar_presupuestos_enfriandose(_candidatos_presupuestos_enfriandose(conn_factory, cliente_id)),
        REGLA_FACTURAS_IMPAGAS_VIEJAS:
            _evaluar_facturas_impagas_viejas(_candidatos_facturas_impagas_viejas(conn_factory, cliente_id)),
        REGLA_TRABAJO_MARGEN_NEGATIVO:
            _evaluar_trabajo_margen_negativo(margen_por_trabajo["trabajos"]),
        REGLA_TRABAJO_SIN_INGRESO:
            _evaluar_trabajo_sin_ingreso(margen_por_trabajo["sin_ingreso"]),
        REGLA_GASTO_MES_ALTO:
            _evaluar_gasto_del_mes_alto(_candidatos_gasto_del_mes_alto(conn_factory, cliente_id)),
        REGLA_CAE_POR_VENCER:
            _evaluar_cae_por_vencer(_candidatos_cae_por_vencer(conn_factory, cliente_id)),
        REGLA_CERTIFICADO_POR_VENCER:
            _evaluar_certificado_por_vencer(
                _candidatos_certificado_por_vencer(conn_factory, cliente_id, crypto)),
        REGLA_CONEXION_CAIDA:
            _evaluar_conexion_caida(caidas, _instantes_de_caida(conn_factory, cliente_id, caidas)),
        REGLA_MONOTRIBUTO_CERCA_DEL_LIMITE:
            _evaluar_monotributo_cerca_del_limite(
                mono["categoria"], mono["doce_meses"], escala or _escala_configurada(), hoy_fn()),
    })
    if not composio_mirado:
        # Composio no se miró (no hay fuente inyectada, o lanzó): `[]` acá es «no sé», no «sano».
        verdad.sin_fuente = {REGLA_CONEXION_CAIDA: frozenset({"mercadopago"})}
    return verdad


# Reglas cuya tarjeta se cierra SOLA cuando el candidato deja de aparecer en `detectar_todos()`
# (contrato §2.1). `trabajo_con_margen_negativo` NO está: es un hecho cerrado que se dice una vez
# (§1.bis) — no tiene "acción que lo resuelva", así que no se reconcilia por ausencia.
# `trabajo_con_gastos_y_sin_ingreso` SÍ está — el DoD lo pide explícito: "se cierra sola al
# registrar el ingreso" (§5), que es exactamente "el trabajo deja de aparecer en `sin_ingreso`".
# `gasto_del_mes_alto` y `cae_por_vencer` NO están — ninguna tiene una "acción que la resuelva": un
# mes caro sigue habiendo sido caro, y un CAE no se "renueva" (contrato §2.1: sólo se mueven a mano
# las que no tienen acción rastreable).
# `certificado_afip_por_vencer` SÍ está, y es la diferencia con el CAE de al lado: un certificado
# **sí** se renueva, y al renovarlo el candidato desaparece de `detectar_todos()` solo. Que se cierre
# por el HECHO y no por el gesto importa acá más que en ninguna otra: una tarjeta de "certificado por
# vencer" cerrada a mano sin haber renovado nada dejaría al emprendedor creyendo que lo resolvió.
REGLAS_AUTO_CIERRE = (REGLA_PRESUPUESTOS_ENFRIANDOSE, REGLA_FACTURAS_IMPAGAS_VIEJAS,
                      REGLA_TRABAJO_SIN_INGRESO, REGLA_CERTIFICADO_POR_VENCER, REGLA_CONEXION_CAIDA,
                      REGLA_MONOTRIBUTO_CERCA_DEL_LIMITE)
# Reglas cuyo silencio se LIBERA cuando el candidato deja de aparecer (SM-N37): «una vez por CRUCE», no «una
# vez en la vida». Con silencio para siempre y sin esto, un % que baja del umbral y vuelve a subir no avisaría
# nunca más. `monotributo_cerca_del_limite` SÍ auto-cierra su tarjeta (por el HECHO: el % ya no está cerca).
REGLAS_REARMAN_AL_BAJAR = (REGLA_MONOTRIBUTO_CERCA_DEL_LIMITE,)
# `conexion_caida` SÍ: se cierra por el HECHO (la conexión volvió), no por el gesto de tocar la tarjeta.
