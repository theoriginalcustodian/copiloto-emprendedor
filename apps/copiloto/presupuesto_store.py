"""Presupuestos + sus ítems (capa CLIENTE, multi-tenant).

Postgres es la FUENTE DE VERDAD; el Google Doc y la fila del Sheet son PROYECCIONES. Si el usuario
borra el Doc, el presupuesto sigue completo y el botón Facturar sigue funcionando — por eso los ítems
viven estructurados acá y no sólo dentro de un documento que habría que re-parsear.

Dos propiedades se DERIVAN en SQL, no se guardan:

- `facturado`  = alguna factura nacida de este presupuesto está VIGENTE: tiene CAE, no está anulada y es
  de producción o del ambiente activo de la cuenta. Guardarlo como flag exigiría que alguien lo actualice al
  emitir, y un borrador cancelado dejaría el flag mal puesto para siempre.
- `reemplazado_por` = quién me referencia con `reemplaza_a`. Calcularlo del lado del cliente sería
  correcto sólo si toda la cadena entró en la página pedida (hallazgo de la sesión frontend).

Aislamiento por tenant: filtro EXPLÍCITO por `cliente_id` en CADA query — el proceso usa el rol owner
de `DATABASE_URL`, que BYPASSA la policy RLS.
"""
from __future__ import annotations

import re
import datetime
import os
from contextlib import closing, contextmanager
from decimal import Decimal
from typing import Callable

import psycopg2.errors

from afip_rules import del_ambiente_sql
from evento_store import registrar_evento
from importes import decimal_exacto
from paginado import cursor_siguiente


@contextmanager
def _transaccion(conn):
    """Agrupa varias sentencias en UNA transacción real sobre una conexión autocommit.

    🔴 **Existía la palabra, no el mecanismo.** El docstring de `crear` decía "en UNA transacción" y
    "dentro de la misma transacción", pero la conexión viene con `autocommit=True`
    (`serve.py::_conn_factory_from_env`): cada `execute` se confirmaba solo. Un fallo entre el INSERT
    de la cabecera y el de los ítems —un ítem con un decimal inválido alcanza— dejaba un presupuesto
    guardado **sin lo presupuestado**, que es exactamente lo que la pantalla de detalle no puede
    mostrar. Una afirmación de atomicidad que el código no cumple es peor que no afirmarla: nadie
    vuelve a revisarla.

    Se restaura el `autocommit` previo al salir: la conexión sale de una fábrica que crea una nueva
    por invocación, así que nadie más la comparte, pero devolverla como vino evita que el próximo uso
    dependa de por dónde pasó ésta.
    """
    previo = conn.autocommit
    conn.autocommit = False
    try:
        yield
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.autocommit = previo

_SCHEMA = "uc_factory"
_TABLE = f"{_SCHEMA}.copiloto_presupuestos"
_ITEMS = f"{_SCHEMA}.copiloto_presupuesto_items"
_COMPROBANTES = f"{_SCHEMA}.afip_comprobantes"

_COLS = ("id", "numero", "fecha", "concepto", "receptor_nombre", "receptor_doc_tipo",
         "receptor_doc_nro", "receptor_condicion_iva", "receptor_domicilio", "receptor_contacto",
         "total", "moneda", "doc_id", "doc_link", "reemplaza_a", "factura_id",
         "estado", "estado_actualizado_en")

# TODO(sheet-fila-drop, backend, 2026-08-03): DEUDA DELIBERADA Y VISIBLE, paso 1 de 2 pagado -- mismo
# patrón que `contacto` en `provision.py` (`_migrar_clientes_contacto_a_email_telefono`). La columna
# `sheet_fila` de `copiloto_presupuestos` (uc_tables.json) queda HUÉRFANA acá (fuera de `_COLS`, ya no
# se lee ni se escribe -- el Sheet de trazabilidad se descartó, `COPILOTO_PRESUPUESTOS_SHEET_ID` nunca
# se configuró y la columna siempre fue null en todo tenant). El `DROP COLUMN` -- irreversible sobre
# una base viva, aunque acá no haya NINGUNA fila con dato adentro -- queda pendiente del OK del
# operador, no se hace unilateral. Propietario: BACKEND.

# ── El estado del presupuesto (hueco 2 del hito 3) ───────────────────────────────────────────────
#
# TRES categorías, siempre: ganado / perdido / **no sé**. Si los no-marcados contaran como rechazos,
# la tasa de conversión diría que se pierde el 80% de los presupuestos cuando en realidad no se sabe
# qué pasó — y un número mal una sola vez hace que el emprendedor no vuelva a mirar la pantalla.
PENDIENTE, APROBADO, DESESTIMADO = "pendiente", "aprobado", "desestimado"
ESTADOS = (PENDIENTE, APROBADO, DESESTIMADO)

# Transiciones válidas. Las dos que faltan son deliberadas:
#   · `desestimado → aprobado` NO existe: se emite un presupuesto nuevo (contrato §2.2). Revivir uno
#     rechazado dejaría el precio y el alcance viejos con un "sí" nuevo encima.
#   · `→ pendiente` NO existe desde ningún lado: volver a "no sé" **borra información** que alguien
#     declaró. Si se marcó por error, el camino es marcar lo correcto, no fingir que no se sabe.
TRANSICIONES = {PENDIENTE: (APROBADO, DESESTIMADO),
                APROBADO: (DESESTIMADO,),
                DESESTIMADO: ()}

# Cuántas veces se reintenta un alta que chocó por el número correlativo con otra simultánea de la cuenta.
REINTENTOS_DE_NUMERO = 3
_UK_NUMERO = "copiloto_presupuestos_cliente_numero_uk"

# `sin_respuesta` es un MATIZ de "pendiente", no un cuarto estado, y **se calcula** — no se guarda.
# Guardarlo obligaría a correr algo todas las noches para mantenerlo al día, y un estado que depende
# de que alguien se acuerde de actualizarlo miente apenas nadie lo corre. Derivarlo del tiempo no
# puede desincronizarse.
DIAS_SIN_RESPUESTA = int(os.environ.get("COPILOTO_PRESUPUESTO_SIN_RESPUESTA_DIAS") or 30)


# La factura se confirmó y no se sabe si salió: ARCA puede tenerla.
CODIGOS_EN_DUDA = ("emision_sin_confirmar", "comprobante_por_revisar")


class TransicionInvalida(Exception):
    """El estado pedido no es alcanzable desde el actual. Lo traduce a 409 la capa web."""

    def __init__(self, desde: str, hacia: str) -> None:
        super().__init__(f"un presupuesto {desde} no puede pasar a {hacia}")
        self.desde, self.hacia = desde, hacia


class PresupuestoFacturado(TransicionInvalida):
    """No se marca «no me lo tomaron» un presupuesto con una factura vigente, en camino o en duda. `motivo` se le
    muestra a la persona."""

    MOTIVO = "El presupuesto ya tiene una factura emitida: no se puede marcar como no tomado."
    EN_DUDA = ("No sabemos si la factura de este presupuesto salió: fijate en ARCA. Si salió, tocá «Continuar la "
               "factura» en el presupuesto y confirmala sin cambiarla: la recuperamos y no se emite otra. "
               "Si no salió, tocá «Continuar la factura», salí sin confirmarla y volvé a marcar el presupuesto.")
    YA_QUEDO = ("El presupuesto quedó como no tomado, pero su factura se estaba emitiendo. "
                "Fijate en tus comprobantes si salió.")

    def __init__(self, desde: str, hacia: str, motivo: str = MOTIVO) -> None:
        super().__init__(desde, hacia)
        self.motivo = motivo


def workflow_id_de_factura(cliente_id: str, factura_id: str) -> str:
    """El `workflow_id` que `afip_comprobantes` guarda para una factura.

    ⚠️ NO es el `factura_id`. El id que ve el front es corto (`uuid4().hex`); el workflow se llama
    `factura-{cliente_id}-{factura_id}` porque el prefijo se reconstruye SIEMPRE con el tenant
    autenticado (ver `web._wf_id_factura`: si el front mandara el workflow_id completo, un tenant
    podría operar la factura de otro).

    Cruzar por el id corto daría `facturado: false` para SIEMPRE, sin error y sin log — el cruce
    simplemente no encontraría nada. `test_presupuesto_facturado.py` compara esta función contra
    `web._wf_id_factura` para que un cambio de formato allá rompa acá, ruidosamente.
    """
    return f"factura-{cliente_id}-{factura_id}"


def factura_id_de_presupuesto(presupuesto_id: int, despues_de: int | None = None) -> str:
    """El `factura_id` del borrador que nace de ESTE presupuesto — DETERMINÍSTICO, no un uuid.

    🔴 Es lo que impide que "facturar" dos veces cree dos borradores del mismo trabajo, y de ahí dos
    facturas con CAE (irreversibles salvo nota de crédito). Con el id derivado del presupuesto, el
    segundo `start_workflow` choca contra el primero **en el servidor de Temporal**, que es atómico:
    un `if ya_existe:` del lado de la app tendría una ventana entre la consulta y el arranque, y dos
    toques simultáneos —dos dispositivos, un doble tap— caen justo ahí.

    No abre un agujero multi-tenant aunque sea adivinable: el workflow real es
    `factura-{cliente_id}-presu-N` y el prefijo lo pone SIEMPRE el token (`web._wf_id_factura`), así
    que el tenant B pidiendo `presu-7` sólo alcanza su propio `presu-7`.

    Y no bloquea el reintento: si el borrador anterior se cerró (cancelado, rechazado), el mismo id
    vuelve a arrancar como run nuevo — verificado contra el Temporal real, no deducido.

    `despues_de`: el comprobante (`id` de fila) que ya no vale, anulado o de prueba. Sin él, la factura
    nueva tendría la clave de la anulada y la emisión devolvería ésa en vez de emitir otra.
    """
    return f"presu-{presupuesto_id}" + (f"-r{despues_de}" if despues_de else "")


def presupuesto_de_workflow(cliente_id: str, workflow_id: str | None) -> int | None:
    """La inversa de `workflow_id_de_factura(cid, factura_id_de_presupuesto(N))`: el id del presupuesto
    del que nació una factura, o `None` si la factura no salió de un presupuesto. Se arma con las DOS
    funciones de arriba, no con otro literal: si cambia el formato, esto cambia con él."""
    prefijo = workflow_id_de_factura(cliente_id, factura_id_de_presupuesto(0))[:-1]
    if not workflow_id or not workflow_id.startswith(prefijo):
        return None
    resto = re.fullmatch(r"(\d+)(?:-r\d+)?", workflow_id[len(prefijo):])
    return int(resto[1]) if resto else None


# `facturado` cruza contra el comprobante REAL (el que tiene CAE), no contra el borrador. El link no
# necesitó ninguna columna nueva ni tocar el workflow de facturación: `afip_comprobantes.workflow_id`
# ya existía. Las facturas de un presupuesto son la ATADA (`factura_id`, con cualquier nombre) y todas las
# `presu-N` / `presu-N-r{fila}`: tras una anulada, la atada ya es el borrador que sigue.
_WF_ATADA = "'factura-' || p.cliente_id::text || '-' || p.factura_id"
_LA_ATADA = f"c.cliente_id = p.cliente_id AND c.workflow_id = {_WF_ATADA}"

# Factura VIGENTE: la que impide facturar otra vez y desestimar. No cuentan la anulada ni la de prueba con
# la cuenta en producción; una de producción cuenta siempre.
_VIGENTE = f"c.estado <> 'anulada' AND c.cae IS NOT NULL AND (c.ambiente = 'prod' OR {del_ambiente_sql('c')})"

# Las facturas vigentes de la cuenta, leídas UNA vez por consulta y no una por presupuesto: el nombre no se
# puede buscar por índice, y con la subconsulta del ambiente repetida por presupuesto el costo estimado
# dispara la compilación JIT (1 s con 2.000 comprobantes). Va delante de toda consulta que use
# `_FACTURA_VIGENTE`, y suma un parámetro al principio: el `cliente_id`.
_CON_VIGENTES = f"""WITH vigentes AS MATERIALIZED (
    SELECT c.workflow_id AS wf,
           CASE WHEN starts_with(c.workflow_id, 'factura-' || c.cliente_id::text || '-presu-')
                THEN substring(c.workflow_id FROM '-presu-([0-9]+)(?:-r[0-9]+)?$') END AS presupuesto
      FROM {_COMPROBANTES} c
     WHERE c.cliente_id = %s AND {_VIGENTE}
) """
# `coalesce`: sin borrador atado la comparación da NULL, y `NOT NULL` dejaría afuera la fila.
_ATADA_VIGENTE = f"coalesce({_WF_ATADA} IN (SELECT wf FROM vigentes WHERE wf IS NOT NULL), false)"
_FACTURA_VIGENTE = (f"({_ATADA_VIGENTE} "
                    f"OR p.id::text IN (SELECT presupuesto FROM vigentes WHERE presupuesto IS NOT NULL))")

_DERIVADOS = f"""
    {_FACTURA_VIGENTE} AS facturado,
    (NOT {_ATADA_VIGENTE} AND EXISTS (SELECT 1 FROM {_COMPROBANTES} c WHERE {_LA_ATADA})) AS factura_sin_valor,
    (SELECT r.id FROM {_TABLE} r
      WHERE r.cliente_id = p.cliente_id AND r.reemplaza_a = p.id
      ORDER BY r.id DESC LIMIT 1) AS reemplazado_por,
    (SELECT count(*) FROM {_ITEMS} i
      WHERE i.cliente_id = p.cliente_id AND i.presupuesto_id = p.id) AS cantidad_items,
    (p.estado = '{PENDIENTE}'
     AND p.fecha < now() - interval '{DIAS_SIN_RESPUESTA} days') AS sin_respuesta
"""
# El umbral va INTERPOLADO y no como parámetro a propósito: `_SELECT` lo usan media docena de queries
# con placeholders POSICIONALES, y psycopg2 no deja mezclar `%s` con `%(nombre)s` en la misma
# ejecución — sumarlo como parámetro obligaría a tocar todas. Es seguro porque `DIAS_SIN_RESPUESTA`
# pasó por `int()` al leerse del entorno: no puede llevar comillas ni un `;`.

_SELECT = (f"{_CON_VIGENTES}SELECT {', '.join('p.' + c for c in _COLS)}, {_DERIVADOS} FROM {_TABLE} p")

_CAMPOS_SALIDA = _COLS + ("facturado", "factura_sin_valor", "reemplazado_por", "cantidad_items", "sin_respuesta")


def dos_decimales(valor) -> str:
    """Todo monto sale como string con EXACTAMENTE 2 decimales.

    Es plata: el `float` de JavaScript pierde precisión (`0.1+0.2 !== 0.3`), y un redondeo de un
    centavo en un presupuesto que después se factura es un problema fiscal. Fijar el formato además
    le permite al cliente formatear sin convertir a número — `"45000.00"`, nunca `"45000"`.
    """
    return str(Decimal(str(valor if valor is not None else 0)).quantize(Decimal("0.01")))


def _fila_a_dict(fila: tuple) -> dict:
    d = dict(zip(_CAMPOS_SALIDA, fila))
    return {
        "id": d["id"],
        "numero": d["numero"],
        "fecha": d["fecha"],
        "concepto": d["concepto"],
        "receptor": {
            "nombre": d["receptor_nombre"],
            "doc_tipo": d["receptor_doc_tipo"],
            "doc_nro": d["receptor_doc_nro"],
            "condicion_iva": d["receptor_condicion_iva"],
            "domicilio": d["receptor_domicilio"],
            "contacto": d["receptor_contacto"],
        },
        "total": dos_decimales(d["total"]),
        "moneda": d["moneda"],
        "doc_id": d["doc_id"],
        "doc_link": d["doc_link"],
        "reemplaza_a": d["reemplaza_a"],
        "reemplazado_por": d["reemplazado_por"],
        # La anulada no es un borrador por continuar: sin esto la pantalla ofrecería seguirla.
        "factura_id": None if d["factura_sin_valor"] else d["factura_id"],
        "facturado": bool(d["facturado"]),
        "cantidad_items": int(d["cantidad_items"] or 0),
        "estado": d["estado"] or PENDIENTE,
        "estado_actualizado_en": d["estado_actualizado_en"],
        # `sin_respuesta` es un MATIZ de "pendiente", no una cuarta categoría: viaja aparte para que
        # la app pueda destacarlo sin sacarlo del grupo "no sé".
        "sin_respuesta": bool(d["sin_respuesta"]),
    }


def comprobantes_de_presupuesto(cur, cliente_id: str, presupuesto_id: int) -> list[tuple[int, bool]]:
    """`[(id, vigente)]` de TODAS las facturas que nacieron de un presupuesto, de la más vieja a la más nueva."""
    cur.execute(f"SELECT factura_id FROM {_TABLE} WHERE cliente_id=%s AND id=%s", (cliente_id, presupuesto_id))
    fila = cur.fetchone()
    if fila is None:
        return []
    propio = factura_id_de_presupuesto(presupuesto_id)
    nombres = [workflow_id_de_factura(cliente_id, f) for f in (propio, fila[0]) if f]
    # El rango entre `-r0` y `-r999…` entra por el índice `(cliente_id, workflow_id)` y contiene todos los `-r{fila}`
    # con cualquier collation (comparten el prefijo y siguen con un dígito); `starts_with` descarta lo que sobre.
    sigue = workflow_id_de_factura(cliente_id, propio) + "-r"
    cur.execute(f"SELECT c.id, ({_VIGENTE}) FROM {_COMPROBANTES} c WHERE c.cliente_id=%s "
                f"AND (c.workflow_id = ANY(%s) "
                f"     OR (c.workflow_id BETWEEN %s AND %s AND starts_with(c.workflow_id, %s))) ORDER BY c.id",
                (cliente_id, nombres, sigue + "0", sigue + "9" * 20, sigue))
    return [(i, bool(vigente)) for i, vigente in cur.fetchall()]


class PresupuestoStore:
    def __init__(self, conn_factory: Callable, cliente_id: str) -> None:
        self._conn_factory = conn_factory
        self._cid = cliente_id

    # --- escritura ---------------------------------------------------------------

    def crear(self, *, concepto: str, receptor: dict, items: list, moneda: str = "ARS",
              reemplaza_a: int | None = None, idem_key: str | None = None) -> dict:
        """Alta idempotente si viene `idem_key`; devuelve sólo el presupuesto (ver `crear_idem`)."""
        return self.crear_idem(concepto=concepto, receptor=receptor, items=items, moneda=moneda,
                               reemplaza_a=reemplaza_a, idem_key=idem_key)[0]

    def crear_idem(self, *, concepto: str, receptor: dict, items: list, moneda: str = "ARS",
                   reemplaza_a: int | None = None, idem_key: str | None = None) -> tuple[dict, bool]:
        """`(presupuesto, repetido)`. K-01 / BL-D1+BL-J1.

        Con `idem_key`, la MISMA intención (doble toque, reintento de red) devuelve el presupuesto que
        ya se creó en vez de abrir otro con número distinto. Se consulta primero y, además, el índice
        único parcial `(cliente_id, idem_key)` cierra la ventana entre el SELECT y el INSERT: la
        segunda de dos altas concurrentes choca ahí y se resuelve devolviendo la fila de la primera.
        Sin `idem_key` (cliente viejo) el comportamiento es el de siempre: una fila nueva cada vez."""
        idem_key = (idem_key or "").strip() or None
        if idem_key:
            previo = self._por_idem_key(idem_key)
            if previo:
                return previo, True
        for intento in range(REINTENTOS_DE_NUMERO + 1):
            try:
                return self._insertar(concepto=concepto, receptor=receptor, items=items, moneda=moneda,
                                      reemplaza_a=reemplaza_a, idem_key=idem_key), False
            except psycopg2.errors.UniqueViolation as exc:
                # En la carrera, la perdedora suele chocar PRIMERO contra `(cliente_id, numero)` (las dos
                # calcularon el mismo `max+1`), no contra la clave. Con clave, se relee por ella: si la fila
                # del ganador ya está, es "repetido".
                if idem_key:
                    previo = self._por_idem_key(idem_key)
                    if previo:
                        return previo, True
                # Sólo el choque de número se arregla volviendo a calcularlo. `_insertar` es una transacción
                # entera: no queda nada del intento que falló.
                if exc.diag.constraint_name != _UK_NUMERO or intento == REINTENTOS_DE_NUMERO:
                    raise

    def _por_idem_key(self, idem_key: str) -> dict | None:
        with closing(self._conn_factory()) as conn, conn.cursor() as cur:
            cur.execute(f"SELECT id FROM {_TABLE} WHERE cliente_id=%s AND idem_key=%s",
                        (self._cid, idem_key))
            fila = cur.fetchone()
        return self.detalle(fila[0]) if fila else None

    def _insertar(self, *, concepto: str, receptor: dict, items: list, moneda: str,
                  reemplaza_a: int | None, idem_key: str | None) -> dict:
        """Alta del presupuesto + sus ítems, en UNA transacción.

        El `total` lo calcula ACÁ (Σ cantidad × precio_unitario) y se ignora cualquier total que venga
        del cliente: una sola fuente para la aritmética, o dos capas empiezan a discrepar por
        redondeo.

        El correlativo (`numero`) es por tenant y se calcula con `max(numero)+1` dentro de la misma
        transacción. Dos creaciones simultáneas pueden calcular el mismo número; el índice único
        (cliente_id, numero) hace fallar a la segunda en vez de duplicar el número en silencio, y
        `crear_idem` la reintenta. Preferí eso a un lock: la colisión es rarísima (un solo usuario por tenant
        creando presupuestos) y un lock por tenant costaría en todas las altas para cubrir un caso que
        casi no pasa.
        """
        total = sum(Decimal(str(i.get("cantidad", 1))) * Decimal(str(i.get("precio_unitario", 0)))
                    for i in items)
        with closing(self._conn_factory()) as conn, _transaccion(conn), conn.cursor() as cur:
            cur.execute(f"SELECT COALESCE(max(numero), 0) + 1 FROM {_TABLE} WHERE cliente_id=%s",
                        (self._cid,))
            numero = cur.fetchone()[0]
            cur.execute(
                f"INSERT INTO {_TABLE} (cliente_id, numero, concepto, receptor_nombre, "
                f"receptor_doc_tipo, receptor_doc_nro, receptor_condicion_iva, receptor_domicilio, "
                f"receptor_contacto, total, moneda, reemplaza_a, idem_key) "
                f"VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id",
                (self._cid, numero, concepto, receptor.get("nombre", ""),
                 receptor.get("doc_tipo"), receptor.get("doc_nro"),
                 receptor.get("condicion_iva"), receptor.get("domicilio"),
                 receptor.get("contacto"), total, moneda, reemplaza_a, idem_key))
            presupuesto_id = cur.fetchone()[0]
            for orden, it in enumerate(items):
                cur.execute(
                    f"INSERT INTO {_ITEMS} (cliente_id, presupuesto_id, orden, descripcion, "
                    f"cantidad, precio_unitario, codigo) VALUES (%s,%s,%s,%s,%s,%s,%s)",
                    (self._cid, presupuesto_id, orden, str(it.get("descripcion", "")),
                     Decimal(str(it.get("cantidad", 1))),
                     Decimal(str(it.get("precio_unitario", 0))), str(it.get("codigo") or "")))
            # `PRESUPUESTO` (Negocio→Presupuesto), `DIRIGIDO_A` (→Cliente) e `INCLUYE` (→Concepto por
            # ítem), §2.1. `Presupuesto` es un EVENTO (§1.2). El estado inicial `pendiente` viaja en
            # `datos` como el arranque de la serie `ESTADO_PRESUPUESTO` (§2.2), igual que el precio
            # inicial del concepto. Los ítems van enteros porque el `fact_template` de `INCLUYE`
            # interpola `cantidad`/`precio_unitario`/`Concepto` — lo que no esté acá no se lee (trampa 6).
            registrar_evento(cur, self._cid, entidad_tipo="presupuesto", entidad_id=presupuesto_id,
                             evento="creado", campo="estado", valor_de=None, valor_a=PENDIENTE,
                             datos={"numero": numero, "total": str(total), "concepto": concepto,
                                    "receptor_nombre": receptor.get("nombre", ""),
                                    "reemplaza_a": reemplaza_a,
                                    "items": [{"descripcion": str(it.get("descripcion", "")),
                                               "cantidad": str(Decimal(str(it.get("cantidad", 1)))),
                                               "precio_unitario": str(Decimal(str(
                                                   it.get("precio_unitario", 0))))}
                                              for it in items]})
        return self.detalle(presupuesto_id) or {}

    def adjuntar_doc(self, presupuesto_id: int, *, doc_id: str | None, doc_link: str | None) -> None:
        """Pega el Doc a un presupuesto YA creado.

        Va aparte del alta a propósito: generar el Doc habla con Google y puede fallar o tardar, y el
        presupuesto NO puede depender de eso para existir (misma decisión que el archivado del PDF en
        Drive). `COALESCE` para no borrar un valor previo con un `None` de un reintento parcial.
        """
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"UPDATE {_TABLE} SET doc_id=COALESCE(%s, doc_id), doc_link=COALESCE(%s, doc_link) "
                f"WHERE cliente_id=%s AND id=%s",
                (doc_id, doc_link, self._cid, presupuesto_id))

    def marcar_factura(self, presupuesto_id: int, factura_id: str | None) -> bool:
        """Ata el presupuesto al BORRADOR de factura que se armó desde él.

        `factura_id=None` lo DESATA. Existe para compensar: si abrir el borrador se ata y el paso
        siguiente falla, dejar el vínculo puesto bloquearía el presupuesto para siempre con un
        `ya_facturado` sobre una factura que nunca se emitió (ver `presupuestos_web::facturar`).

        Guarda `factura_id`, no un flag "facturado": el borrador puede cancelarse y entonces este
        presupuesto NUNCA se facturó. `facturado` se deriva del comprobante real (ver `_DERIVADOS`).

        Devuelve False si no tocó ninguna fila (el presupuesto no es de este tenant o no existe) — un
        UPDATE sobre 0 filas es un no-op silencioso y el endpoint necesita distinguirlo del éxito.
        """
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(f"UPDATE {_TABLE} SET factura_id=%s WHERE cliente_id=%s AND id=%s",
                        (factura_id, self._cid, presupuesto_id))
            return cur.rowcount > 0

    def proxima_factura_id(self, presupuesto_id: int) -> str:
        """El `factura_id` del borrador que toca abrir. El mismo en cada llamada mientras no se emita otra."""
        with closing(self._conn_factory()) as conn, conn.cursor() as cur:
            sin_valor = [i for i, vigente in comprobantes_de_presupuesto(cur, self._cid, presupuesto_id)
                         if not vigente]
            cur.execute(f"SELECT factura_id FROM {_TABLE} WHERE cliente_id=%s AND id=%s",
                        (self._cid, presupuesto_id))
            fila = cur.fetchone()
        # El `-r` ya atado cuenta: si el comprobante que lo originó tenía otro nombre (anterior a `presu-`),
        # al atar el borrador nuevo deja de verse desde acá y sin esto el segundo toque abriría otro.
        atado = re.fullmatch(rf"presu-{presupuesto_id}-r([0-9]+)", (fila and fila[0]) or "")
        if atado:
            sin_valor.append(int(atado[1]))
        return factura_id_de_presupuesto(presupuesto_id, max(sin_valor, default=None))

    def cambiar_estado(self, presupuesto_id: int, nuevo: str) -> dict | None:
        """`pendiente → aprobado | desestimado`, con las transiciones prohibidas del contrato §2.2.

        Devuelve el presupuesto actualizado, o `None` si no es de este tenant / no existe (la web lo
        hace 404). Levanta `TransicionInvalida` (→ 409) si el salto no está permitido.

        ⚠️ **El UPDATE lleva el estado actual en el `WHERE`.** No alcanza con leer, comparar en Python
        y después escribir: entre la lectura y la escritura entra la otra request —el emprendedor
        desestimando desde el teléfono mientras el copiloto aprueba por voz— y las dos verían
        `pendiente`. Con el estado esperado en el `WHERE`, la segunda toca 0 filas y se entera.

        Desestimar uno con factura vigente levanta `PresupuestoFacturado` (→ 409). La condición va en el mismo
        `UPDATE`, así la factura que entra después de la lectura también lo frena.
        """
        if nuevo not in ESTADOS:
            raise ValueError(f"estado desconocido: {nuevo!r}")
        with closing(self._conn_factory()) as conn, conn.cursor() as cur:
            cur.execute(f"SELECT estado FROM {_TABLE} WHERE cliente_id=%s AND id=%s",
                        (self._cid, presupuesto_id))
            fila = cur.fetchone()
            if fila is None:
                return None
            actual = fila[0] or PENDIENTE
            if nuevo != actual:      # idempotente: re-marcar lo mismo no es error y no toca nada
                if nuevo not in TRANSICIONES.get(actual, ()):
                    raise TransicionInvalida(actual, nuevo)
                con, sin_factura, cuenta = "", "", ()
                if nuevo == DESESTIMADO:
                    con, sin_factura, cuenta = _CON_VIGENTES, f" AND NOT {_FACTURA_VIGENTE}", (self._cid,)
                cur.execute(f"{con}UPDATE {_TABLE} p SET estado=%s, estado_actualizado_en=now() "
                            f"WHERE p.cliente_id=%s AND p.id=%s AND p.estado=%s{sin_factura}",
                            (*cuenta, nuevo, self._cid, presupuesto_id, actual))
                if cur.rowcount == 0:
                    # Alguien lo movió entre el SELECT y el UPDATE, o tiene factura. Se relee y se decide con el
                    # valor real en vez de responder un éxito que no ocurrió.
                    cur.execute(f"{_CON_VIGENTES}SELECT p.estado, {_FACTURA_VIGENTE} FROM {_TABLE} p "
                                f"WHERE p.cliente_id=%s AND p.id=%s", (self._cid, self._cid, presupuesto_id))
                    otro = cur.fetchone()
                    if nuevo == DESESTIMADO and otro and otro[1]:
                        raise PresupuestoFacturado(otro[0], nuevo)
                    # Si el otro pedido hizo ESTE cambio es la repetición de arriba, no un conflicto: un
                    # doble toque en «Facturar» recibía 409 y cancelaba el borrador recién abierto.
                    if not otro or otro[0] != nuevo:
                        raise TransicionInvalida((otro[0] if otro else actual), nuevo)
                else:
                    # `ESTADO_PRESUPUESTO` cambió (§2.2): el derivador invalida la arista de estado anterior y
                    # crea la nueva. Se loggea sólo acá —después del UPDATE que sí movió una fila—: el camino
                    # idempotente `nuevo == actual` de arriba devolvió sin tocar nada y no es un cambio.
                    registrar_evento(cur, self._cid, entidad_tipo="presupuesto", entidad_id=presupuesto_id,
                                     evento="estado_cambiado", campo="estado", valor_de=actual, valor_a=nuevo)
        return self.detalle(presupuesto_id)

    # --- lectura -----------------------------------------------------------------

    def ids_con_factura_vigente(self) -> set[int]:
        """Los presupuestos que no se pueden desestimar."""
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(f"{_CON_VIGENTES}SELECT p.id FROM {_TABLE} p WHERE p.cliente_id=%s AND {_FACTURA_VIGENTE}",
                        (self._cid, self._cid))
            return {fila[0] for fila in cur.fetchall()}

    def _where(self, incluir_reemplazados: bool, estado: str | None = None) -> tuple[str, list]:
        """El filtro del listado, UNO solo: `listar` y `contar` lo comparten, así que el `total` que
        viaja al cliente no puede contar otra cosa que lo que `listar` pagina."""
        where, params = "WHERE p.cliente_id=%s", [self._cid]
        if not incluir_reemplazados:
            where += (f" AND NOT EXISTS (SELECT 1 FROM {_TABLE} r WHERE r.cliente_id=p.cliente_id "
                      f"AND r.reemplaza_a = p.id)")
        if estado == PENDIENTE:
            # `estado` es NULL en las filas previas al hito de desenlace: `_fila_a_dict` las lee como
            # pendiente (`d["estado"] or PENDIENTE`), así que el filtro tiene que hacer lo mismo.
            where += " AND (p.estado IS NULL OR p.estado = 'pendiente')"
        elif estado is not None:
            where += " AND p.estado = %s"
            params.append(estado)
        return where, params

    def listar(self, *, limit: int | None = 50, incluir_reemplazados: bool = False,
               estado: str | None = None,
               desde: tuple[datetime.datetime, int] | None = None) -> list[dict]:
        """Listado para las cards, más nuevo primero. SIN ítems (para eso está `detalle`).

        Por default oculta los reemplazados: corregir tres veces un presupuesto dejaría cuatro cards
        del mismo trabajo sin forma de saber cuál vale. El filtro va en SQL (`NOT EXISTS`) y no en el
        cliente porque del lado del cliente sólo sería correcto si toda la cadena de reemplazos entró
        en la página pedida.

        `limit=None` = sin tope. Es para quien decide sobre el CONJUNTO (el detector de Mi Día): un
        `LIMIT` sobre `fecha DESC` corta justo los más viejos, que son los que llevan más tiempo sin
        respuesta. `estado` filtra en SQL por el mismo motivo: pedir 200 filas a una cartera de 300 y
        filtrar «pendiente» en Python pierde presupuestos en silencio.
        """
        where, params = self._where(incluir_reemplazados, estado)
        if desde is not None:
            where += " AND (p.fecha, p.id) < (%s, %s)"
            params.extend(desde)
        sql = f"{_SELECT} {where} ORDER BY p.fecha DESC, p.id DESC"
        if limit is not None:
            sql += " LIMIT %s"
            params.append(limit)
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(sql, [self._cid, *params])          # el primero es de `_CON_VIGENTES`
            filas = cur.fetchall()
        return [_fila_a_dict(f) for f in filas]

    def pagina(self, *, limit: int = 50, incluir_reemplazados: bool = False,
               desde: tuple[datetime.datetime, int] | None = None) -> dict:
        """`{"presupuestos", "total", "cursor"}`. `desde` es la `(fecha, id)` de la última fila ya
        vista; `total` no mira el cursor y `cursor` es null si la página no vino llena."""
        filas = self.listar(limit=limit, incluir_reemplazados=incluir_reemplazados, desde=desde)
        # La `fecha` de la fila es la de la base (con microsegundos), no el texto de la respuesta.
        claves = [(f["fecha"], f["id"]) for f in filas]
        return {"presupuestos": filas,
                "total": self.contar(incluir_reemplazados=incluir_reemplazados),
                "cursor": cursor_siguiente(claves, limit)}

    def contar(self, *, incluir_reemplazados: bool = False) -> int:
        """Cuántos presupuestos tiene el TENANT con el mismo filtro que `listar`, sin importar el
        `limit`. Es lo que permite al cliente distinguir «hay 50» de «hay 50 de 200»."""
        where, params = self._where(incluir_reemplazados)
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(f"SELECT count(*) FROM {_TABLE} p {where}", params)
            return int(cur.fetchone()[0])

    def detalle(self, presupuesto_id: int) -> dict | None:
        """El presupuesto CON sus ítems, o None si no existe **para este tenant**.

        No distingue "no existe" de "es de otro": las dos devuelven None y el endpoint responde 404.
        Confirmar que un id ajeno existe ya es filtrar información.
        """
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(f"{_SELECT} WHERE p.cliente_id=%s AND p.id=%s", (self._cid, self._cid, presupuesto_id))
            fila = cur.fetchone()
            if not fila:
                return None
            presupuesto = _fila_a_dict(fila)
            cur.execute(
                f"SELECT orden, descripcion, cantidad, precio_unitario, codigo FROM {_ITEMS} "
                f"WHERE cliente_id=%s AND presupuesto_id=%s ORDER BY orden",
                (self._cid, presupuesto_id))
            presupuesto["items"] = [
                {"orden": o, "descripcion": d, "cantidad": decimal_exacto(c),
                 "precio_unitario": decimal_exacto(p), "codigo": cod or ""}
                for o, d, c, p, cod in cur.fetchall()]
        return presupuesto
