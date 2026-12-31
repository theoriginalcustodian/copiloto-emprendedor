"""Persistencia de GASTOS (capa CLIENTE, multi-tenant).

Mismo patrón que `presupuesto_store.py`: el `cliente_id` se fija en el constructor y **todas** las
consultas filtran por él. No se confía en RLS como única barrera — el rol de `DATABASE_URL` es dueño y
la bypassea; el filtro explícito es la barrera efectiva, y hay un test adversarial que lo ejercita.
"""
from __future__ import annotations

import datetime
from contextlib import closing, contextmanager
from decimal import Decimal, InvalidOperation
from typing import Callable

import psycopg2.errors

from evento_store import registrar_evento
from paginado import cursor_siguiente
from trabajo_etiqueta import etiquetas_de_trabajo


@contextmanager
def _transaccion(conn):
    """Agrupa el INSERT + `registrar_evento` en UNA transacción real (ver el mismo helper en
    `presupuesto_store.py`: la conexión viene con `autocommit=True`, y sin esto un fallo en
    `registrar_evento` deja un gasto guardado sin su evento)."""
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
_TABLE = f"{_SCHEMA}.copiloto_gastos"

CATEGORIAS = ("mercaderia", "servicios", "alquiler", "sueldos",
              "impuestos", "transporte", "herramientas", "otros")
ORIGENES = ("voz", "manual", "foto")

LIMITES = {"proveedor": 120, "medio_pago": 40, "descripcion": 500}
# Lo único que `corregir` puede escribir: los nombres de columna del UPDATE salen de acá y de ningún
# otro lado. `origen`, `monto_sugerido`, `idem_key` y `created_at` cuentan cómo entró el dato.
CORREGIBLES = ("monto", "fecha", "categoria", "proveedor", "medio_pago", "descripcion")

# El negocio es argentino (AFIP, MercadoPago, pesos): "hoy" es hoy EN ARGENTINA, no en UTC.
# A las 22:00 de Buenos Aires ya son las 01:00 UTC del día siguiente, así que con UTC un gasto
# cargado de noche cae en el día equivocado —y en el MES equivocado los días 30 y 31, que es donde
# rompe el resumen mensual, la única pantalla que justifica cargar gastos.
#
# Es hardcoding DELIBERADO y declarado, no un descuido: no existe zona horaria por tenant en ningún
# contrato de este repo (lo preguntó FRONTEND y ésta es la respuesta). El día que haya tenants fuera
# de Argentina, este es el único lugar a tocar.
ZONA_DEL_NEGOCIO = datetime.timezone(datetime.timedelta(hours=-3))

_COLS = ("id", "monto", "fecha", "categoria", "proveedor", "medio_pago", "descripcion",
         "origen", "monto_sugerido", "created_at",
         # SM-E3: la imputación VIAJA con el gasto. Sin estas tres la UI no puede distinguir «sin
         # imputar» de «imputado» (el PUT las escribía y NADA las leía).
         "presupuesto_ref", "comprobante_ref", "cobro_ref")


def imputacion_de(gasto_id: int, presupuesto_ref: int | None, comprobante_ref: int | None,
                  cobro_ref: int | None, etiqueta: str | None = None) -> dict:
    """La ÚNICA forma de «a qué trabajo está imputado este gasto».

    La devuelve `PUT /gastos/{id}/imputacion` (`{"imputacion": …}`) y la trae `GET /gastos` /
    `GET /gastos/{id}` en la clave `imputacion` de cada gasto: un solo parser del lado del cliente.
    Las tres referencias viajan SIEMPRE; a lo sumo UNA es no nula (invariante de `imputar()`, que
    escribe las tres columnas en el mismo UPDATE). Sin imputar = las tres en `null`.

    `etiqueta` es el rótulo humano del trabajo (`trabajo_etiqueta.py`: «asesoría contable · #3»), el
    MISMO que muestra el selector. Viaja con el dato porque el detalle no puede re-derivarlo del `*_ref`
    (es un id interno: «Presupuesto #227» para el que el emprendedor ve como #3). `null` si no hay
    imputación o si el trabajo no se pudo resolver — nunca un string armado con el id."""
    return {"gasto_id": gasto_id, "presupuesto_ref": presupuesto_ref,
            "comprobante_ref": comprobante_ref, "cobro_ref": cobro_ref, "etiqueta": etiqueta}


def _destino_de(imputacion: dict) -> tuple[str, int] | None:
    for eslabon, col in (("presupuesto", "presupuesto_ref"), ("comprobante", "comprobante_ref"),
                         ("cobro", "cobro_ref")):
        if imputacion[col] is not None:
            return eslabon, imputacion[col]
    return None


def poner_etiquetas(cur, cliente_id: str, gastos: list[dict]) -> list[dict]:
    """Completa `imputacion.etiqueta` de cada gasto imputado, **una consulta por eslabón** para toda la
    página (no una por gasto). Muta y devuelve la misma lista."""
    destinos = {d for g in gastos if (d := _destino_de(g["imputacion"])) is not None}
    if not destinos:
        return gastos
    etiquetas = etiquetas_de_trabajo(cur, cliente_id, destinos)
    for g in gastos:
        d = _destino_de(g["imputacion"])
        if d is not None:
            g["imputacion"]["etiqueta"] = etiquetas.get(d)
    return gastos


def hoy_del_negocio(ahora: datetime.datetime | None = None) -> datetime.date:
    """La ÚNICA fuente de "hoy" para gastos.

    La columna `fecha` a propósito **no tiene DEFAULT en SQL**: un `DEFAULT current_date` lo evaluaría
    Postgres en la zona del servidor (UTC) y daría un día distinto al de esta función en las horas de
    la noche argentina. Dos definiciones de "hoy" que divergen 3 horas por día es exactamente el tipo
    de bug que aparece sólo a veces, de noche, y se cierra como "no reproducible".

    `ahora` se inyecta SÓLO desde los tests. Está acá porque la única corrida que ejercitó de verdad
    este arreglo lo hizo por casualidad —la sonda de FRONTEND cayó a las 22:41 de Argentina, dentro de
    la ventana de 3 horas donde las dos definiciones difieren— y la misma sonda al mediodía habría
    pasado sin probar nada. Un test cuyo poder de detección depende de la hora a la que corre el CI es
    verde por casualidad: pasa 21 horas por día diga lo que diga el código.
    """
    return (ahora or datetime.datetime.now(datetime.timezone.utc)).astimezone(ZONA_DEL_NEGOCIO).date()


def dos_decimales(valor) -> str:
    """Los montos salen SIEMPRE como string con 2 decimales: el cliente los formatea sin convertir a
    número, porque el float de JS pierde centavos y esto suma plata."""
    try:
        d = Decimal(str(valor if valor is not None else 0))
    except (InvalidOperation, ValueError, TypeError):
        d = Decimal(0)
    return str(d.quantize(Decimal("0.01")))


class GastoStore:
    def __init__(self, conn_factory: Callable, cliente_id: str) -> None:
        self._conn_factory = conn_factory
        self._cliente_id = cliente_id

    def _fila(self, row) -> dict:
        g = dict(zip(_COLS, row))
        return {
            "id": g["id"],
            "monto": dos_decimales(g["monto"]),
            "fecha": g["fecha"].isoformat() if g["fecha"] else None,
            "categoria": g["categoria"],
            # Los opcionales viajan SIEMPRE, con null si no hay dato (contrato §4). En la base son
            # text NOT NULL DEFAULT '' —así no hay que distinguir '' de NULL al escribir— y acá el
            # vacío se traduce a null: un cliente que se defiende de dos formas del mismo objeto
            # termina defendiéndose mal de una.
            "proveedor": g["proveedor"] or None,
            "medio_pago": g["medio_pago"] or None,
            "descripcion": g["descripcion"] or None,
            "origen": g["origen"],
            # Lo que el OCR propuso, si vino de una foto. Sin esto, un monto aceptado de la sugerencia
            # queda indistinguible de uno tipeado a mano y dentro de un mes la pregunta "¿el OCR
            # acierta?" sólo se puede contestar con una impresión. Es el argumento de `origen`
            # aplicado a la foto, y lo pidió FRONTEND mientras todavía era gratis: agregarlo después
            # es migrar una tabla con datos. Null para voz y manual.
            "monto_sugerido": dos_decimales(g["monto_sugerido"]) if g["monto_sugerido"] is not None
                              else None,
            "creado_en": g["created_at"].isoformat() if g["created_at"] else None,
            "imputacion": imputacion_de(g["id"], g["presupuesto_ref"], g["comprobante_ref"],
                                        g["cobro_ref"]),
        }

    def crear(self, *, monto: Decimal, fecha: datetime.date | None = None,
              categoria: str = "otros", proveedor: str = "", medio_pago: str = "",
              descripcion: str = "", origen: str = "manual",
              monto_sugerido: Decimal | None = None, idem_key: str | None = None) -> dict:
        """Alta idempotente si viene `idem_key`; devuelve sólo el gasto (ver `crear_idem`)."""
        return self.crear_idem(monto=monto, fecha=fecha, categoria=categoria, proveedor=proveedor,
                               medio_pago=medio_pago, descripcion=descripcion, origen=origen,
                               monto_sugerido=monto_sugerido, idem_key=idem_key)[0]

    def crear_idem(self, *, monto: Decimal, fecha: datetime.date | None = None,
                   categoria: str = "otros", proveedor: str = "", medio_pago: str = "",
                   descripcion: str = "", origen: str = "manual",
                   monto_sugerido: Decimal | None = None,
                   idem_key: str | None = None) -> tuple[dict, bool]:
        """`(gasto, repetido)`. Mismo mecanismo que `PresupuestoStore.crear_idem`: un segundo toque
        sobre la misma card (doble "Guardar", reintento de red) devuelve el gasto ya creado en vez de
        duplicar el registro financiero. El índice único parcial `(cliente_id, idem_key)` cierra la
        ventana entre el SELECT y el INSERT; sin `idem_key` (cliente viejo) el comportamiento es el de
        siempre: una fila nueva cada vez."""
        idem_key = (idem_key or "").strip() or None
        if idem_key:
            previo = self._por_idem_key(idem_key)
            if previo:
                return previo, True
        try:
            return self._insertar(monto=monto, fecha=fecha, categoria=categoria, proveedor=proveedor,
                                  medio_pago=medio_pago, descripcion=descripcion, origen=origen,
                                  monto_sugerido=monto_sugerido, idem_key=idem_key), False
        except psycopg2.errors.UniqueViolation:
            # Igual que en presupuestos: en la carrera, releer por la clave decide si el ganador ya
            # cubrió esta intención (repetido=True) o si el choque fue por otra cosa (se repropaga).
            if idem_key:
                previo = self._por_idem_key(idem_key)
                if previo:
                    return previo, True
            raise

    def _por_idem_key(self, idem_key: str) -> dict | None:
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"SELECT id FROM {_TABLE} WHERE cliente_id=%s AND idem_key=%s",
                        (self._cliente_id, idem_key))
            fila = cur.fetchone()
        return self.detalle(fila[0]) if fila else None

    def posible_duplicado(self, *, monto, proveedor: str = "", fecha: datetime.date | None = None,
                          dias: int = 5, idem_key: str | None = None) -> dict | None:
        """¿Ya hay un gasto parecido anotado en los últimos días? El candidato, o `None`.

        Parecido = mismo importe, cargado (`created_at`) en los últimos `dias`, y con el mismo proveedor, sin
        proveedor en alguno, o con la misma fecha. Con una `idem_key` ya guardada es un reintento: `None`
        (en la MISMA consulta, para que el primer intento no aparezca como candidato de sí mismo)."""
        proveedor = (proveedor or "").strip()
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"""
                SELECT {', '.join(_COLS)} FROM {_TABLE}
                 WHERE cliente_id = %s
                   AND created_at >= now() - make_interval(days => %s)
                   AND monto = %s
                   AND (%s = '' OR proveedor = '' OR lower(proveedor) = lower(%s) OR fecha = %s)
                   AND NOT EXISTS (SELECT 1 FROM {_TABLE} r WHERE r.cliente_id = %s AND r.idem_key = %s)
                 ORDER BY created_at DESC, id DESC LIMIT 1
            """, (self._cliente_id, int(dias), monto, proveedor, proveedor, fecha or hoy_del_negocio(),
                  self._cliente_id, (idem_key or "").strip() or None))
            fila = cur.fetchone()
        return self._fila(fila) if fila else None

    def _insertar(self, *, monto: Decimal, fecha: datetime.date | None, categoria: str,
                  proveedor: str, medio_pago: str, descripcion: str, origen: str,
                  monto_sugerido: Decimal | None, idem_key: str | None) -> dict:
        with closing(self._conn_factory()) as conn, _transaccion(conn), conn.cursor() as cur:
            cur.execute(
                f"INSERT INTO {_TABLE} (cliente_id, monto, fecha, categoria, proveedor, "
                f"medio_pago, descripcion, origen, monto_sugerido, idem_key) "
                f"VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING {', '.join(_COLS)}",
                (self._cliente_id, monto, fecha or hoy_del_negocio(), categoria,
                 proveedor or "", medio_pago or "", descripcion or "", origen, monto_sugerido,
                 idem_key))
            gasto = self._fila(cur.fetchone())
            # `REGISTRO_GASTO` (Negocio→Gasto) y `PAGADO_A` (Gasto→Proveedor), §2.1. El `fact_template`
            # de ambas interpola monto, categoría, proveedor y fecha, así que van en `datos` —lo que no
            # esté acá no se puede leer después (trampa 6)—. `Gasto` es un EVENTO (§1.2): nunca se
            # deduplica, su identidad la da el id de fila, que viaja como `entidad_id`.
            registrar_evento(cur, self._cliente_id, entidad_tipo="gasto", entidad_id=gasto["id"],
                             evento="creado", ocurrido_en=gasto["fecha"],
                             datos={"monto": gasto["monto"], "categoria": gasto["categoria"],
                                    "proveedor": gasto["proveedor"] or "",
                                    "medio_pago": gasto["medio_pago"] or "", "origen": gasto["origen"]})
            return gasto

    def listar(self, *, limit: int = 50) -> tuple[list[dict], int]:
        """`(pagina, total_del_tenant)`. El total es el conteo completo, NO el largo de la página:
        el cliente lo usa para saber si hay más, y confundirlos hace que "37 gastos" diga 50."""
        pagina = self.pagina(limit=limit)
        return pagina["gastos"], pagina["total"]

    def pagina(self, *, limit: int = 50,
               desde: tuple[datetime.date, int] | None = None) -> dict:
        """`{"gastos", "total", "cursor"}`. `desde` es la `(fecha, id)` de la última fila ya vista;
        `total` es el de la cuenta entera y `cursor`, null si la página no vino llena."""
        where, params = "WHERE cliente_id = %s", [self._cliente_id]
        if desde is not None:
            where += " AND (fecha, id) < (%s, %s)"
            params.extend(desde)
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"SELECT {', '.join(_COLS)} FROM {_TABLE} {where} "
                        f"ORDER BY fecha DESC, id DESC LIMIT %s", (*params, limit))
            crudas = cur.fetchall()
            claves = [(c["fecha"], c["id"]) for c in (dict(zip(_COLS, r)) for r in crudas)]
            filas = poner_etiquetas(cur, self._cliente_id, [self._fila(r) for r in crudas])
            cur.execute(f"SELECT count(*) FROM {_TABLE} WHERE cliente_id = %s", (self._cliente_id,))
            total = int(cur.fetchone()[0])
        return {"gastos": filas, "total": total, "cursor": cursor_siguiente(claves, limit)}

    def detalle(self, gasto_id: int) -> dict | None:
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"SELECT {', '.join(_COLS)} FROM {_TABLE} "
                        f"WHERE cliente_id = %s AND id = %s", (self._cliente_id, gasto_id))
            row = cur.fetchone()
            return poner_etiquetas(cur, self._cliente_id, [self._fila(row)])[0] if row else None

    def corregir(self, gasto_id: int, cambios: dict) -> dict | None:
        """Corrige los campos de `cambios` (sólo `CORREGIBLES`, ya validados). `None` si el gasto no
        existe o es de otra cuenta. Sin diferencia real no escribe ni registra evento: repetir la
        misma corrección es inocuo."""
        conn = self._conn_factory()
        with _transaccion(conn), conn.cursor() as cur:
            # FOR UPDATE: dos correcciones a la vez se encolan y la segunda compara contra la primera.
            cur.execute(f"SELECT {', '.join(_COLS)} FROM {_TABLE} "
                        f"WHERE cliente_id = %s AND id = %s FOR UPDATE", (self._cliente_id, gasto_id))
            row = cur.fetchone()
            if row is None:
                return None
            previo = dict(zip(_COLS, row))
            tocados = [c for c in CORREGIBLES if c in cambios and cambios[c] != previo[c]]
            if tocados:
                cur.execute(
                    f"UPDATE {_TABLE} SET {', '.join(f'{c} = %s' for c in tocados)} "
                    f"WHERE cliente_id = %s AND id = %s RETURNING {', '.join(_COLS)}",
                    (*(cambios[c] for c in tocados), self._cliente_id, gasto_id))
                row = cur.fetchone()
            gasto = self._fila(row)
            if tocados:
                # Eje `registro`: snapshot COMPLETO, para que la memoria se re-derive del log sola.
                registrar_evento(
                    cur, self._cliente_id, entidad_tipo="gasto", entidad_id=gasto_id,
                    evento="corregido", campo="registro",
                    valor_a={"monto": gasto["monto"], "fecha": gasto["fecha"],
                             "categoria": gasto["categoria"],
                             "proveedor": gasto["proveedor"] or "",
                             "medio_pago": gasto["medio_pago"] or ""},
                    datos={"cambios": sorted(tocados)})
            return poner_etiquetas(cur, self._cliente_id, [gasto])[0]

    def borrar(self, gasto_id: int) -> bool:
        """Borrado físico; el rastro queda en `copiloto_eventos`. `False` si no existe, es de otra
        cuenta o ya se borró (y entonces no se registra nada)."""
        conn = self._conn_factory()
        with _transaccion(conn), conn.cursor() as cur:
            cur.execute(f"DELETE FROM {_TABLE} WHERE cliente_id = %s AND id = %s "
                        f"RETURNING presupuesto_ref, comprobante_ref, cobro_ref",
                        (self._cliente_id, gasto_id))
            fila = cur.fetchone()
            if fila is None:
                return False
            if any(ref is not None for ref in fila):
                # Misma forma que `TrabajoStore.imputar(.., None, None)`.
                registrar_evento(cur, self._cliente_id, entidad_tipo="gasto", entidad_id=gasto_id,
                                 evento="desimputado", campo="imputacion", valor_a=None)
            registrar_evento(cur, self._cliente_id, entidad_tipo="gasto", entidad_id=gasto_id,
                             evento="borrado", campo="registro", valor_a=None)
            return True

    def resumen(self, periodo: str | None = None) -> dict:
        """Total del mes + desglose por categoría + total del mes anterior.

        `periodo` es 'YYYY-MM'; default el mes en curso **del negocio** (ver ZONA_DEL_NEGOCIO)."""
        hoy = hoy_del_negocio()
        if periodo:
            anio, mes = int(periodo[:4]), int(periodo[5:7])
        else:
            anio, mes = hoy.year, hoy.month
        desde = datetime.date(anio, mes, 1)
        hasta = datetime.date(anio + (mes == 12), (mes % 12) + 1, 1)
        prev_desde = datetime.date(anio - (mes == 1), 12 if mes == 1 else mes - 1, 1)

        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"SELECT categoria, sum(monto) FROM {_TABLE} WHERE cliente_id = %s "
                        f"AND fecha >= %s AND fecha < %s GROUP BY categoria ORDER BY 2 DESC",
                        (self._cliente_id, desde, hasta))
            por_cat = cur.fetchall()
            cur.execute(f"SELECT sum(monto) FROM {_TABLE} WHERE cliente_id = %s "
                        f"AND fecha >= %s AND fecha < %s", (self._cliente_id, prev_desde, desde))
            anterior = cur.fetchone()[0]

        total = sum((Decimal(str(t)) for _, t in por_cat), Decimal(0))
        return {
            "periodo": f"{anio:04d}-{mes:02d}",
            "total": dos_decimales(total),
            # `porcentaje` es DECIMAL con una posición, y puede no sumar 100.00: tres categorías
            # iguales dan 33.3 tres veces. Se declara acá porque el cliente dibuja barras con esto y
            # necesita saber si puede confiar en la suma (no puede) — lo preguntó FRONTEND.
            "por_categoria": [
                {"categoria": c,
                 "total": dos_decimales(t),
                 "porcentaje": float(round(Decimal(str(t)) / total * 100, 1)) if total else 0.0}
                for c, t in por_cat],
            # null, no "0.00": "no hay datos del mes anterior" y "el mes anterior gastó cero" son
            # cosas distintas, y la app pinta una comparación sólo en el segundo caso.
            "mes_anterior": dos_decimales(anterior) if anterior is not None else None,
        }
