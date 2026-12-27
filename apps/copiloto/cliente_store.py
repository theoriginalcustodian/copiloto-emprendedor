"""Persistencia de CLIENTES (capa CLIENTE, multi-tenant) — contrato `clientes` §3.

Mismo patrón que `gasto_store` / `presupuesto_store`: el `cliente_id` se fija en el constructor y
**todas** las consultas filtran por él. No se confía en RLS como única barrera — el rol de
`DATABASE_URL` es dueño y la bypassea; el filtro explícito es la barrera efectiva, y hay un test
adversarial que lo ejercita.
"""
from __future__ import annotations

import datetime
import re
import unicodedata
from decimal import Decimal
from typing import Callable

from afip_rules import LARGOS_DE_DOC, NOTAS_CREDITO, facturado_filtro_sql, facturado_monto_sql
from cobro_store import cobrado_sql, impago_filtro_sql
from evento_store import registrar_evento
from gasto_store import ZONA_DEL_NEGOCIO, dos_decimales, hoy_del_negocio
from paginado import cursor_siguiente, formatear_cursor

_SCHEMA = "uc_factory"
_TABLE = f"{_SCHEMA}.copiloto_clientes"

ORIGENES = ("derivado", "manual", "voz")
LIMITES = {"nombre": 200, "doc_nro": 20, "domicilio": 200,
           "email": 120, "telefono": 60, "notas": 500}

# Los códigos de documento son los de AFIP (`afip_rules.TipoDoc`), no un catálogo paralelo: el día que
# se le factura a este cliente tienen que entrar tal cual al WSFE.
DOC_CUIT = 80
DOC_DNI = 96
DOC_CONSUMIDOR_FINAL = 99

# Las listas de la ficha que se pueden seguir bajando, y el tipo de la fecha de su cursor.
SECCIONES_HISTORIAL = {"presupuestos": datetime.datetime, "facturas": datetime.date, "cobros": datetime.date}

_COLS = ("id", "nombre", "nombre_normalizado", "doc_tipo", "doc_nro", "condicion_iva",
         "domicilio", "email", "telefono", "notas", "origen", "created_at",
         "archivado_en")

# El documento del receptor se compara NORMALIZADO (sólo dígitos) de los dos lados. Hoy `afip_comprobantes`
# lo guarda sólo con dígitos (medido: 24/24 filas), así que el `regexp_replace` no cambia nada — y está
# igual, porque si un día entra un CUIT con guiones por otra puerta, sin esto el join da **cero filas y
# ningún error**: el cliente aparecería sin facturas y nadie sabría por qué.
_DOC_NORMALIZADO_SQL = "regexp_replace(coalesce({}, ''), '\\D', '', 'g')"


def _facturas_del_documento_sql(alias: str, doc_tipo_expr: str, doc_expr: str) -> str:
    """UNA definición de «este comprobante FACTURADO es de este documento» (C-D4, 2026-10-13).

    La consumen el listado (`comprobantes_cantidad` Y `monto_facturado`) y `resumen_operaciones` (facturas,
    notas, neto y últimas operaciones). Antes el listado contaba con `estado <> ANULADA` y sin mirar el CAE,
    mientras el monto del resumen filtraba por `cae IS NOT NULL`: una factura rechazada sumaba 1
    comprobante y $0 («$0 · 1 comprobante»). Dos predicados para el mismo concepto divergen; acá hay UNO,
    y el «qué es facturado» sale de `afip_rules.facturado_filtro_sql` — no se redefine.

    Un comprobante es del cliente por el DOCUMENTO del receptor (`doc_tipo`, `doc_nro`):
    `afip_comprobantes.cuit` es el EMISOR y no sirve para esto. La factura ANULADA no se excluye: su NC la
    compensa en el neto (excluirla dejaría la NC sola, restando plata que nunca se sumó).

    `doc_tipo_expr` / `doc_expr` son EXPRESIONES SQL (`c.doc_tipo`, o un `%s` de parámetro): el que llama
    pone los valores, el fragmento sólo los compara.
    """
    return (f"{facturado_filtro_sql(alias)} AND {alias}.doc_tipo = {doc_tipo_expr} "
            f"AND {_DOC_NORMALIZADO_SQL.format(alias + '.doc_nro')} = {doc_expr}")


def _es_atribuible(doc_tipo, doc_nro) -> bool:
    """¿A este cliente se le pueden atar facturas? Sin documento (o sin tipo) NO: el cero que saldría no
    es «no te compró nada» sino «no lo puedo saber». UNA definición: la usan el listado y
    `resumen_operaciones` — que dos pantallas respondan distinto «¿se puede saber?» es el bug."""
    return bool(normalizar_documento(doc_nro)) and doc_tipo is not None


# Facturado por cliente en el LISTADO (BL-V18 + C-D1, E1.38). UNA pasada por los comprobantes de la cuenta,
# agrupados por documento, que da cantidad Y monto (mismo WHERE, imposible que diverjan) y se une a la
# página ya cortada. Sin documento = 0 / 0.00: un `doc_nro` vacío no puede matchear comprobantes de
# consumidor final sin identificar.
_DOC_DEL_CLIENTE_SQL = _DOC_NORMALIZADO_SQL.format("c.doc_nro")
_FACTURADO_DEL_CLIENTE_JOIN = (
    f"LEFT JOIN (SELECT a.doc_tipo, {_DOC_NORMALIZADO_SQL.format('a.doc_nro')} AS doc, "
    f"count(*) AS cantidad, coalesce(sum({facturado_monto_sql('a')}), 0) AS monto "
    f"FROM {_SCHEMA}.afip_comprobantes a "
    f"WHERE a.cliente_id = %s AND {facturado_filtro_sql('a')} GROUP BY 1, 2) f "
    f"ON f.doc <> '' AND f.doc_tipo = c.doc_tipo AND f.doc = {_DOC_DEL_CLIENTE_SQL}")
# Las dos últimas columnas del SELECT, en este orden: cantidad y monto.
_COLS_CON_FACTURADO = (", ".join(f"c.{col}" for col in _COLS)
                       + ", coalesce(f.cantidad, 0), coalesce(f.monto, 0)")


def _cortar(filas: list[tuple], limite: int) -> tuple[list[dict], str | None]:
    """`filas` son `(clave_de_orden, id, item)` y traen una de más que `limite` si hay más."""
    pagina = filas[:limite]
    cursor = formatear_cursor(*pagina[-1][:2]) if len(filas) > limite else None
    return [item for _, _, item in pagina], cursor


def clave_de_cobro(ficha, nombre: str, doc_tipo, doc_nro) -> tuple[str | None, tuple | None]:
    """`(clave de agrupamiento, (doc_tipo, doc_nro) | None)` de UN cobro; `(None, None)` si no hay con qué
    identificarlo. `ficha` es `(id, nombre, nombre_normalizado, doc_tipo, doc_nro)` o `None`.

    Orden (SM-N33): documento de la ficha (o del receptor de la factura cobrada si no hay ficha) →
    `ficha:<id>` → `nombre:<normalizado>`. **UNA regla para el ranking Y para la ficha del cliente**
    (eval de fidelidad 2026-11-06: el ranking le daba $19.000 cobrados a Kiosco Don Ramón y su ficha decía
    «no encuentro cobros», porque la ficha no leía cobros y el ranking sí)."""
    if ficha is not None and _es_atribuible(ficha[3], ficha[4]):
        doc_tipo, doc_nro = ficha[3], ficha[4]
    # Consumidor final (tipo 99 / documento 0) NO identifica a nadie: agruparía a todos los anónimos.
    elif ficha is None and _es_atribuible(doc_tipo, doc_nro) and doc_tipo != DOC_CONSUMIDOR_FINAL:
        pass
    else:
        doc_tipo = doc_nro = None
    if doc_nro is not None:
        digitos = re.sub(r"\D", "", str(doc_nro))
        if digitos.strip("0"):
            return f"doc:{doc_tipo}:{digitos}", (doc_tipo, digitos)
    if ficha is not None:
        return f"ficha:{ficha[0]}", None
    norm = normalizar_nombre(nombre) if nombre else ""
    return (f"nombre:{norm}", None) if norm else (None, None)


def agrupar_cobros(cur, cliente_id: str) -> dict[str, dict]:
    """Los cobros del tenant agrupados por `clave_de_cobro`: `{clave: {cliente, ficha_id, total, doc,
    cobros: [{id, fecha, monto}]}}`, con los cobros más nuevos primero. MP no tiene cliente: queda afuera solo
    (no trae nombre ni ficha), igual que antes."""
    cur.execute(f"""
        SELECT k.cliente_ref, nullif(trim(k.cliente_nombre), ''), c.receptor_nombre,
               c.doc_tipo, c.doc_nro, k.monto, k.fecha, k.id
          FROM {_SCHEMA}.copiloto_cobros k
          LEFT JOIN {_SCHEMA}.afip_comprobantes c
                 ON c.cliente_id = k.cliente_id AND c.id = k.comprobante_id
         WHERE k.cliente_id = %(cid)s
         ORDER BY k.fecha DESC, k.id DESC
    """, {"cid": cliente_id})
    cobros = cur.fetchall()
    cur.execute(f"SELECT id, nombre, nombre_normalizado, doc_tipo, doc_nro FROM {_TABLE} "
                f"WHERE cliente_id = %(cid)s", {"cid": cliente_id})
    fichas = cur.fetchall()
    por_id = {f[0]: f for f in fichas}
    por_nombre: dict[str, list] = {}
    for f in fichas:
        por_nombre.setdefault(f[2], []).append(f)

    grupos: dict[str, dict] = {}
    for ref, nombre_cobro, receptor, doc_tipo, doc_nro, monto, fecha, cobro_id in cobros:
        ficha = por_id.get(ref)
        nombre = nombre_cobro or (ficha[1] if ficha else None) or receptor or ""
        if ficha is None and nombre:
            homonimas = por_nombre.get(normalizar_nombre(nombre), [])
            ficha = homonimas[0] if len(homonimas) == 1 else None
        clave, doc = clave_de_cobro(ficha, nombre, doc_tipo, doc_nro)
        if clave is None:
            continue
        g = grupos.setdefault(clave, {"cliente": ficha[1] if ficha else nombre,
                                      "ficha_id": ficha[0] if ficha else None,
                                      "total": Decimal(0), "doc": doc, "cobros": []})
        g["total"] += Decimal(str(monto or 0))
        g["cobros"].append({"id": cobro_id, "fecha": fecha.isoformat() if fecha else None,
                            "monto": f"{Decimal(str(monto or 0)):.2f}"})
    return grupos


def _snapshot_grafo(fila: dict) -> dict:
    """Lo que el grafo de negocio lee de un cliente (`grafo_mapeo._cliente_creado`/`_ficha_cliente`).
    Sin `notas`: es texto libre del emprendedor, no un dato de negocio que se consulte."""
    return {k: fila.get(k) for k in ("nombre", "doc_tipo", "doc_nro", "condicion_iva",
                                     "domicilio", "email", "telefono", "origen")}


def _es_la_misma_alta(pedido: dict, ficha: dict) -> bool:
    """¿Lo pedido coincide con lo guardado? Sólo los campos que vinieron, normalizados como al guardar."""
    def norma(campo, valor):
        if campo == "doc_nro":
            return normalizar_documento(valor)
        return "" if valor is None else valor       # `_fila` devuelve el vacío como `None`
    return all(norma(c, v) == norma(c, ficha.get(c)) for c, v in pedido.items())


def normalizar_nombre(nombre: str) -> str:
    """La clave de deduplicación cuando NO hay documento: minúsculas, sin tildes, sin puntuación,
    espacios colapsados. `"Panadería  Los Tilos."` → `panaderia los tilos`.

    Es una función pura y está acá arriba a propósito: el valor se calcula en Python y se guarda en la
    columna, en vez de calcularse dentro del índice. Un índice sobre una expresión ata la regla de
    deduplicación al DDL, y cambiarla obliga a un REINDEX de una tabla viva; con la columna, cambiar la
    regla es un UPDATE. Y sobre todo: acá se puede leer, testear y explicar.
    """
    sin_tildes = "".join(c for c in unicodedata.normalize("NFD", nombre or "")
                         if unicodedata.category(c) != "Mn")
    sin_puntuacion = re.sub(r"[^\w\s]", " ", sin_tildes, flags=re.UNICODE)
    return re.sub(r"\s+", " ", sin_puntuacion).strip().lower()


def normalizar_documento(doc_nro) -> str:
    """El documento se guarda **sólo con dígitos**: `"30-71234567-8"` → `"30712345678"`.

    No es cosmética, es la clave de deduplicación. El emprendedor dicta y tipea el CUIT como sale en
    el papel —con guiones, con puntos, a veces con espacios— y el mismo CUIT escrito de dos maneras
    son dos filas distintas para el índice único: el duplicado que §3.3 existe para impedir entraría
    por la puerta de al lado, sin chocar contra nada.

    Se normaliza en UN lugar y lo usan los tres caminos (alta a mano, voz, backfill), por lo mismo:
    tres normalizaciones parecidas divergen, y la que diverja crea el duplicado.
    """
    return re.sub(r"\D", "", str(doc_nro or ""))


def partir_contacto(texto: str) -> tuple[str, str]:
    """Un `contacto` de texto libre → `(email, telefono)`. Determinista y sin heurística fina.

    Regla del addendum: **el token con `@` es el mail; todo lo demás es el teléfono.** Si no hay `@`,
    todo es teléfono — que es el caso real: el emprendedor cargó una cosa **o** la otra.

    Se usa en dos lugares y por eso es una función: la migración de las filas que ya existen, y el
    backfill al derivar de `copiloto_presupuestos.receptor_contacto`, que sigue siendo **un solo
    campo de texto libre** y no se toca (es otra entidad, con su propio contrato).

    **No valida formato, ni acá ni en el handler.** Un emprendedor que escribe `juan@gmail` o
    `1155554444` no puede quedar trabado: rechazar por forma es el tapón que la regla dura de este
    repo prohíbe. Si algún día un envío falla por un mail mal escrito, eso se resuelve **en el envío**,
    con el error real de vuelta — no adivinando en el formulario.
    """
    partes = (texto or "").split()
    con_arroba = [p for p in partes if "@" in p]
    if not con_arroba:
        return "", (texto or "").strip()
    resto = " ".join(p for p in partes if "@" not in p)
    return con_arroba[0], resto.strip()


def _digitos_que_cuentan(doc_tipo: int, numero: str) -> int:
    """Cuántos dígitos tiene `numero` (ya normalizado) como documento de ese tipo. ARCA recibe
    `int(numero)`: en un DNI que sin los ceros de adelante queda corto, cuentan sólo los que quedan
    («0999999» son 6). Es el criterio de la factura (`afip_rules`), para que la ficha no acepte lo que
    ella rechaza (E1.126). CUIT y CUIL se cuentan como están escritos."""
    sin_ceros = len(numero.lstrip("0"))
    if doc_tipo == DOC_DNI and sin_ceros < min(LARGOS_DE_DOC[DOC_DNI]):
        return sin_ceros
    return len(numero)


def inferir_doc_tipo(doc_nro: str) -> int | None:
    """El tipo desde el largo del número, cuando el que carga no lo dijo. 11 dígitos = CUIT,
    7 u 8 = DNI, cualquier otra cosa = None (y el handler responde 400).

    **No es adivinar el dato: es derivarlo de un formato que no se solapa.** No existe un DNI de 11
    dígitos ni un CUIT de 8, así que dentro de datos válidos la derivación es total. La alternativa
    —exigir `doc_tipo` cada vez que viene un número— traba el caso más común (el que escribe el CUIT
    y nada más) por un dato que el propio número ya contiene.
    """
    numero = normalizar_documento(doc_nro)
    if len(numero) == 11:
        return DOC_CUIT
    if _digitos_que_cuentan(DOC_DNI, numero) in LARGOS_DE_DOC[DOC_DNI]:
        return DOC_DNI
    return None


def documento_incoherente(doc_tipo, doc_nro) -> str | None:
    """El motivo por el que ese tipo y ese número **no pueden ser ambos ciertos**, o `None`.

    🔴 Nació de un caso medido, no de una hipótesis: dictar *«CUIT 30-71234»* —un CUIT incompleto—
    guardaba un **DNI**. Los 7 dígitos que quedan son un DNI perfectamente válido, así que
    `inferir_doc_tipo` decía 96, la card se veía impecable y no fallaba nada. La persona dijo «CUIT»
    y el sistema anotó otra cosa, **con total confianza y sin un solo síntoma**.

    Por eso el chequeo es de LARGO y no de código: el largo es lo único que puede contradecir de
    verdad a lo que la persona declaró. Y por eso sólo aplica cuando el tipo viene **explícito** —si
    nadie lo dijo, derivarlo del largo no puede contradecir a nadie.
    """
    if doc_tipo is None:
        return None
    largos = LARGOS_DE_DOC.get(int(doc_tipo))
    if largos is None:
        return None
    numero = normalizar_documento(doc_nro)
    digitos = _digitos_que_cuentan(int(doc_tipo), numero)
    if not numero or digitos in largos:
        return None
    nombre = {DOC_CUIT: "un CUIT", 86: "un CUIL", DOC_DNI: "un DNI"}[int(doc_tipo)]
    cuantos = " o ".join(str(x) for x in largos)
    sin_ceros = ", sin los ceros de adelante," if digitos < len(numero) else ""
    return f"{nombre} tiene {cuantos} dígitos y ese número{sin_ceros} tiene {digitos}"


def es_consumidor_final(doc_tipo) -> bool:
    """🔴 Contrato §3.2: un comprobante a consumidor final NO genera cliente.

    El WSFE acepta emitir a consumidor final **sin nombre, sin documento y sin domicilio**
    (`afip_rules.py`). Si la deduplicación fuera sólo por documento, todas esas ventas colapsarían en
    un ÚNICO registro con `doc_nro` vacío — un cliente fantasma con el grueso de la facturación
    adentro, que además encabezaría el ranking de mejores clientes de Contabilidad.

    Una venta a consumidor final es una venta SIN cliente, que es exactamente lo que es. La cartera va
    a tener menos entradas que ventas, y eso es la verdad de un negocio que le vende a la gente de la
    calle.
    """
    return doc_tipo is not None and int(doc_tipo) == DOC_CONSUMIDOR_FINAL


# Nombres que NO son un nombre: el `receptor_nombre` que el propio sistema pone cuando no hay a
# quién nombrar. Se comparan normalizados (ver `normalizar_nombre`).
_NO_SON_NOMBRE = frozenset({"consumidor final", "sin identificar", "s d", "n n"})


def es_nombre_real(nombre: str) -> bool:
    """`False` para el vacío y para los placeholders del propio sistema («Consumidor Final»…): no
    nombran a nadie, así que buscarlos en la cartera sólo puede devolver ruido."""
    normalizado = normalizar_nombre(nombre)
    return bool(normalizado) and normalizado not in _NO_SON_NOMBRE


def nombre_derivado(nombre: str, doc_tipo, doc_nro) -> str | None:
    """Con qué nombre entra a la cartera algo que ya se emitió — o `None` si **no genera cliente**.

    Es una función pura y separada del store a propósito: acá viven las decisiones del backfill que
    hay que poder leer y testear sin una base de datos delante.

    🔴 **Lo que decide NO es el código 99: es si hay un nombre usable.** Esto se corrigió después de
    verlo en el teléfono, y el error de origen fue leer §3.2 más ancho de lo que dice. §3.2 habla de
    *«un comprobante con `doc_tipo = 99`»* — una venta de mostrador a alguien que no se identificó—.
    Yo lo apliqué a **todo**, incluidos los presupuestos, y ahí 99 significa otra cosa: el formulario
    lo rotula *«Sin identificar»* y quiere decir **«todavía no le pedí el documento»**. El presupuesto
    igual tiene nombre, y ese nombre es un cliente real.

    **El bug medido:** cargué a mano desde el device un presupuesto para «Marta Sin Documento», corrí
    el backfill, y salió `omitidos_consumidor_final: 24` con `creados: 0`. Marta nunca iba a entrar a
    la cartera — contra lo que el propio §3.3 punto 2 manda: *«si no hay documento, la clave es el
    nombre normalizado»*. El contrato se contradecía y yo lo resolví para el lado equivocado.

    Las reglas, en orden:

    1. **Sin nombre usable → no hay cliente.** Cubre los 20 comprobantes reales del operador con
       `receptor_nombre` vacío, y —vía `_NO_SON_NOMBRE`— los 3 que dicen literalmente *«Consumidor
       Final»*. Ese literal es el registro fantasma de §3.2 entrando **por la puerta del nombre** en
       vez de la del documento, y sin esta lista pasaría: tiene nombre, así que la regla 3 lo
       aceptaría. **23 de los 24 comprobantes reales son 99.**
    2. Sin nombre y sin documento tampoco hay cliente (§3.3 punto 3).
    3. Con documento y sin nombre, el nombre ES el documento: `"CUIT 30712345678"`. Feo y honesto —
       el emprendedor lo reconoce y lo edita. Un cliente sin nombre no se muestra en ninguna lista.

    (Y el 99 nunca viaja al cliente: `doc_tipo` de un cliente **jamás** vale 99, §3.1. Eso lo hace
    `_asegurar_derivado`, que lo convierte en «sin documento» y deja la clave por nombre.)
    """
    limpio = (nombre or "").strip()
    if limpio and normalizar_nombre(limpio) not in _NO_SON_NOMBRE:
        return limpio
    if es_consumidor_final(doc_tipo):
        return None
    doc = normalizar_documento(doc_nro)
    if not doc:
        return None
    return f"{'CUIT' if int(doc_tipo or 0) == DOC_CUIT else 'DNI'} {doc}"


class ClienteDuplicado(Exception):
    """La clave de deduplicación ya es de otro cliente. Trae la **ficha entera del dueño**, no sólo su
    id: el contrato §3.4 pide que la app diga *«ese documento ya es de Juan Pérez — ¿querés abrirlo?»*,
    y con el id pelado la app tendría que hacer un segundo GET para poder nombrarlo."""

    def __init__(self, duenio: dict | None, por: str) -> None:
        super().__init__(f"ya existe un cliente con ese {por}")
        self.duenio = duenio
        self.por = por            # "documento" | "nombre"


class ClienteStore:
    def __init__(self, conn_factory: Callable, cliente_id: str) -> None:
        self._conn_factory = conn_factory
        self._cliente_id = cliente_id

    def _fila(self, row) -> dict:
        c = dict(zip(_COLS, row))
        return {
            "id": c["id"],
            "nombre": c["nombre"],
            # Los opcionales viajan SIEMPRE, con null si no hay dato. Misma forma que gastos, por lo
            # mismo: un objeto que cambia de forma según el caso obliga al cliente a defenderse de dos
            # maneras del mismo dato.
            "doc_tipo": c["doc_tipo"],
            "doc_nro": c["doc_nro"] or None,
            "condicion_iva": c["condicion_iva"],
            "domicilio": c["domicilio"] or None,
            # `email` y `telefono` separados, no un `contacto` de texto libre: el destino los usa
            # distinto (el PDF de la factura sale por WhatsApp, el presupuesto por mail), y con un
            # campo único **cada envío tendría que adivinar qué guardó el emprendedor** — adivinar
            # justo en el momento de mandar, que es el peor. Dos campos convierten una pregunta que
            # se repite en cada envío en un dato que se responde UNA vez, al cargarlo, por la única
            # persona que lo sabe.
            "email": c["email"] or None,
            "telefono": c["telefono"] or None,
            "notas": c["notas"] or None,
            "origen": c["origen"],
            # `creado_en`, no `creado_at`: es el único deletreo que existe en esta API (`gasto_store`).
            # Dos deletreos del mismo concepto producen el bug silencioso favorito de este repo — el
            # normalizador lee la clave que no vino, cae al default, y el dato desaparece sin error.
            "creado_en": c["created_at"].isoformat() if c["created_at"] else None,
            # E1.16: null = activo. Archivar es sólo sacarlo de la lista; no borra ni cambia números.
            "archivado_en": c["archivado_en"].isoformat() if c["archivado_en"] else None,
        }

    def listar(self, *, q: str = "", limit: int = 50,
               archivados: bool = False) -> tuple[list[dict], int]:
        """`(pagina, total_del_tenant)`: la primera página de `pagina`, sin cursor."""
        pagina = self.pagina(q=q, limit=limit, archivados=archivados)
        return pagina["clientes"], pagina["total"]

    def pagina(self, *, q: str = "", limit: int = 50, archivados: bool = False,
               desde: tuple[str, int] | None = None) -> dict:
        """`{"clientes", "total", "cursor"}`, por `(nombre_normalizado, id)`. El total es el conteo
        completo de la lista, sin mirar `q` ni `desde`.

        `archivados` elige una de las dos listas, activos o archivados, y el total cuenta la misma. Es la
        única lectura que arma la cartera (pantalla, búsqueda y voz): el filtro va acá y en ningún otro
        lado, así archivar no le cambia un número al negocio."""
        estado = "IS NOT NULL" if archivados else "IS NULL"
        filtro, params = "", [self._cliente_id]
        if q:
            filtro += " AND nombre_normalizado LIKE %s"
            params.append(f"%{normalizar_nombre(q)}%")
        if desde:
            filtro += " AND (nombre_normalizado, id) > (%s, %s)"
            params.extend(desde)
        # La página se corta ANTES de calcular lo facturado. El orden se repite afuera: el join no lo
        # conserva.
        sql = (f"SELECT {_COLS_CON_FACTURADO} FROM (SELECT {', '.join(_COLS)} FROM {_TABLE} "
               f"WHERE cliente_id = %s AND archivado_en {estado}{filtro} "
               f"ORDER BY nombre_normalizado, id LIMIT %s) c {_FACTURADO_DEL_CLIENTE_JOIN} "
               f"ORDER BY c.nombre_normalizado, c.id")
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(sql, (*params, limit, self._cliente_id))
            # `comprobantes_cantidad`, `monto_facturado` y `facturas_atribuibles` van sólo en el listado:
            # en detalle/alta/edición no se calculan, y un `0` allí mentiría. Por eso se agregan acá y no
            # dentro de `_fila` (que lo comparten). `monto_facturado` es SIEMPRE un string decimal (nunca
            # null): la UI no tiene que defenderse de dos formas. Si `facturas_atribuibles` es false, ese
            # «0.00» significa «no se puede saber», y la UI no pinta número.
            filas, claves = [], []
            for r in cur.fetchall():
                fila = self._fila(r[:-2])
                fila["comprobantes_cantidad"] = int(r[-2])
                fila["monto_facturado"] = f"{r[-1]:.2f}"
                fila["facturas_atribuibles"] = _es_atribuible(fila["doc_tipo"], fila["doc_nro"])
                filas.append(fila)
                claves.append((r[_COLS.index("nombre_normalizado")], fila["id"]))
            cur.execute(f"SELECT count(*) FROM {_TABLE} WHERE cliente_id = %s AND archivado_en {estado}",
                        (self._cliente_id,))
            return {"clientes": filas, "total": int(cur.fetchone()[0]),
                    "cursor": cursor_siguiente(claves, limit)}

    def agregados_este_mes(self) -> int:
        """Cuántos clientes se agregaron SOLOS (`origen='derivado'`) en el mes corriente del negocio.
        Tenant-wide e independiente de `q`/`limit`, igual que el `total` de `listar` (K-03/K-04): antes
        lo contaba la app filtrando la página YA cargada y subcontaba con más clientes que `limit`.
        El mes se recorta con `hoy_del_negocio()` (UTC−3), no con el `now()` del servidor."""
        hoy = hoy_del_negocio()
        ini = datetime.datetime.combine(hoy.replace(day=1), datetime.time.min, ZONA_DEL_NEGOCIO)
        sig = (ini.replace(day=28) + datetime.timedelta(days=4)).replace(day=1)
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"SELECT count(*) FROM {_TABLE} WHERE cliente_id = %s AND origen = 'derivado' "
                        f"AND archivado_en IS NULL AND created_at >= %s AND created_at < %s",
                        (self._cliente_id, ini, sig))
            return int(cur.fetchone()[0])

    def detalle(self, cliente: int) -> dict | None:
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"SELECT {', '.join(_COLS)} FROM {_TABLE} "
                        f"WHERE cliente_id = %s AND id = %s", (self._cliente_id, cliente))
            row = cur.fetchone()
            return self._fila(row) if row else None

    def archivar(self, cliente: int, archivado: bool) -> dict | None:
        """E1.16: archiva o recupera. `None` si no existe **o es de otro tenant**. Repetirlo no cambia
        nada: la fecha del primer archivado se conserva. No registra evento: es una preferencia de
        vista, no un hecho del negocio."""
        valor = "coalesce(archivado_en, now())" if archivado else "NULL"
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"UPDATE {_TABLE} SET archivado_en = {valor} "
                        f"WHERE cliente_id = %s AND id = %s RETURNING {', '.join(_COLS)}",
                        (self._cliente_id, cliente))
            row = cur.fetchone()
            return self._fila(row) if row else None

    # ── hito 3: alta, edición parcial y el choque contra el índice ────────────────────────────────

    def _duenio_de_la_clave(self, doc_tipo, doc_nro: str, normalizado: str) -> tuple[dict | None, str]:
        """Quién tiene hoy la clave con la que se acaba de chocar. **Se busca por la MISMA clave que
        usa el índice**, no por «algo parecido»: si el índice que reventó fue el del documento, el
        dueño es el del documento — con nombre distinto y todo, que es justamente el caso de §3.4."""
        con_doc = bool(doc_nro) and not es_consumidor_final(doc_tipo)
        with self._conn_factory() as conn, conn.cursor() as cur:
            if con_doc:
                cur.execute(f"SELECT {', '.join(_COLS)} FROM {_TABLE} WHERE cliente_id = %s "
                            f"AND doc_tipo = %s AND doc_nro = %s",
                            (self._cliente_id, doc_tipo, doc_nro))
            else:
                cur.execute(f"SELECT {', '.join(_COLS)} FROM {_TABLE} WHERE cliente_id = %s "
                            f"AND nombre_normalizado = %s AND (doc_nro IS NULL OR doc_nro = '') "
                            # Con homónimos el dueño es siempre el primero, esté archivado o no: sin
                            # orden, archivar (que reescribe la fila) podía cambiar a quién se le
                            # enganchan los presupuestos.
                            f"ORDER BY homonimo LIMIT 1",
                            (self._cliente_id, normalizado))
            row = cur.fetchone()
        return (self._fila(row) if row else None), ("documento" if con_doc else "nombre")

    def _siguiente_homonimo(self, normalizado: str) -> int:
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"SELECT coalesce(max(homonimo), 0) + 1 FROM {_TABLE} "
                        f"WHERE cliente_id = %s AND nombre_normalizado = %s "
                        f"AND (doc_nro IS NULL OR doc_nro = '')", (self._cliente_id, normalizado))
            return int(cur.fetchone()[0])

    def _por_idem_key(self, idem_key: str) -> dict | None:
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"SELECT {', '.join(_COLS)} FROM {_TABLE} "
                        f"WHERE cliente_id = %s AND idem_key = %s", (self._cliente_id, idem_key))
            row = cur.fetchone()
            return self._fila(row) if row else None

    def crear_idem(self, *, idem_key: str, forzar: bool = False, **pedido) -> dict:
        """Alta con clave de reintento. `pedido` son los campos que vinieron.

        Con una ficha ya creada con esa clave: igual → se devuelve (sin insertar ni loggear); distinta
        → `ClienteDuplicado` con esa ficha, o con `forzar` otra fila SIN clave. La carrera la cierra el
        índice: `crear` choca y acá se relee por la clave antes de dar el choque por bueno."""
        previo = self._por_idem_key(idem_key)
        if previo is None:
            try:
                return self.crear(forzar=forzar, idem_key=idem_key, **pedido)
            except ClienteDuplicado:
                previo = self._por_idem_key(idem_key)
                if previo is None:
                    raise                   # choque de documento o de nombre, no de la clave
        if _es_la_misma_alta(pedido, previo):
            return previo
        if not forzar:
            # «documento» sólo si lo pedido ES el documento de esa ficha: con ese motivo la app cierra
            # el formulario, y una corrección del número se perdería.
            doc = normalizar_documento(pedido.get("doc_nro"))
            mismo = bool(doc) and (pedido.get("doc_tipo"), doc) == (previo["doc_tipo"], previo["doc_nro"])
            raise ClienteDuplicado(previo, "documento" if mismo else "nombre")
        return self.crear(forzar=True, **pedido)

    def crear(self, *, nombre: str, doc_tipo=None, doc_nro: str = "", condicion_iva=None,
              domicilio: str = "", email: str = "", telefono: str = "", notas: str = "",
              origen: str = "manual", forzar: bool = False, idem_key: str | None = None) -> dict:
        """Alta. Si la clave ya existe, levanta `ClienteDuplicado` con la ficha del dueño.

        🔴 **El duplicado lo detecta el ÍNDICE, no un `SELECT` previo.** Un «busco y si no está, lo
        creo» tiene una ventana entre las dos operaciones, y acá el caso que la abre es concreto: el
        backfill recorriendo presupuestos mientras el emprendedor da de alta al mismo cliente. Este
        repo ya pagó esa lección con **dos facturas con CAE del mismo trabajo**
        (`memoria/idempotencia-con-un-if-tiene-ventana.md`). Acá se inserta, se choca, y recién
        entonces se lee quién ganó — la atomicidad la pone Postgres, que es el único que puede.

        `forzar=True` es *«sí, ya sé que hay otro con ese nombre, es OTRA persona»*, y **sólo aplica
        al choque por NOMBRE**. Contra un choque por documento se ignora: dos CUIT iguales no son dos
        personas, son un error de tipeo, y no existe el caso en el que forzarlo sea correcto. El
        backfill nunca fuerza — su dedup por nombre es toda su razón de ser.
        """
        normalizado = normalizar_nombre(nombre)
        doc = normalizar_documento(doc_nro)
        intentos = 3        # acotado: el reintento sólo cubre la carrera de dos altas forzadas a la
        #                     vez sobre el mismo nombre. Si pasa 3 veces seguidas no es una carrera,
        #                     y un loop infinito escondería el problema real.
        homonimo = 0
        for intento in range(intentos):
            try:
                with self._conn_factory() as conn, conn.cursor() as cur:
                    cur.execute(
                        f"INSERT INTO {_TABLE} (cliente_id, nombre, nombre_normalizado, doc_tipo, "
                        f"doc_nro, condicion_iva, domicilio, email, telefono, notas, origen, "
                        f"homonimo, idem_key) "
                        f"VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING {', '.join(_COLS)}",
                        (self._cliente_id, nombre, normalizado, doc_tipo, doc, condicion_iva,
                         domicilio or "", email or "", telefono or "", notas or "", origen,
                         homonimo, idem_key))
                    fila = self._fila(cur.fetchone())
                    # El nodo `Cliente` del grafo nace acá (`TIENE_CLIENTE`). Sólo en el INSERT real:
                    # el choque 23505 sale por el except y no loggea — el cliente ya existía. Cubre
                    # también el backfill (`_asegurar_derivado` entra por este mismo método).
                    registrar_evento(cur, self._cliente_id, entidad_tipo="cliente",
                                     entidad_id=fila["id"], evento="creado",
                                     datos=_snapshot_grafo(fila))
                    return fila
            except Exception as exc:
                # `23505` es `unique_violation` en SQLSTATE. Se compara el CÓDIGO y no se importa
                # `psycopg2.errors` para que este módulo siga importándose sin la librería instalada
                # — los tests de la capa web corren con un store falso y no necesitan la base.
                if getattr(exc, "pgcode", None) != "23505":
                    raise
                duenio, por = self._duenio_de_la_clave(doc_tipo, doc, normalizado)
                if not (forzar and por == "nombre") or intento == intentos - 1:
                    raise ClienteDuplicado(duenio, por) from None
                homonimo = self._siguiente_homonimo(normalizado)

    def editar(self, cliente: int, cambios: dict, *, forzar: bool = False) -> dict | None:
        """Edición **parcial**: se tocan únicamente las claves presentes en `cambios`.

        🔴 La diferencia entre «la clave no vino» y «la clave vino en null» es intencional y la
        resuelve el llamador (`exclude_unset` de pydantic): ausente = no se toca, `null` = borrar.
        Mandar el objeto entero con los vacíos **borra** lo que había — incluido el domicilio que vino
        de las facturas de AFIP, que ningún formulario muestra porque nadie lo cargó a mano.

        Devuelve `None` si el cliente no existe **o es de otro tenant** (el `WHERE cliente_id` está en
        el propio UPDATE: un id ajeno no actualiza nada y sale 404, nunca 403).
        """
        campos = {k: v for k, v in cambios.items()
                  if k in ("nombre", "doc_tipo", "doc_nro", "condicion_iva",
                           "domicilio", "email", "telefono", "notas")}
        if not campos:
            return self.detalle(cliente)

        if "nombre" in campos:
            # El normalizado es un DERIVADO del nombre, no un campo editable: si se actualizara uno
            # sin el otro, la dedup por nombre pasaría a comparar contra un valor viejo y dejaría
            # entrar el duplicado que existe para bloquear.
            campos["nombre_normalizado"] = normalizar_nombre(campos["nombre"] or "")
        if "doc_nro" in campos:
            campos["doc_nro"] = normalizar_documento(campos["doc_nro"])
            if campos["doc_nro"] and campos.get("doc_tipo") is None and "doc_tipo" not in cambios:
                campos["doc_tipo"] = inferir_doc_tipo(campos["doc_nro"])
        for texto in ("domicilio", "email", "telefono", "notas"):
            if texto in campos and campos[texto] is None:
                campos[texto] = ""      # la columna es NOT NULL DEFAULT '' (ver `_fila`)

        # `forzar` vale también acá, y no es simetría gratuita: renombrar «Kiosco 2» a «Kiosco» tiene
        # el MISMO callejón sin salida que el alta —la app dice «ya existe», el emprendedor sabe que
        # es otro, y no hay maniobra—. Que una de las dos puertas tenga salida y la otra no es peor
        # que ninguna: el que la encuentra cerrada supone que la función no existe.
        for intento in range(3):
            try:
                sets = ", ".join(f"{k} = %s" for k in campos)
                with self._conn_factory() as conn, conn.cursor() as cur:
                    cur.execute(f"UPDATE {_TABLE} SET {sets} WHERE cliente_id = %s AND id = %s "
                                f"RETURNING {', '.join(_COLS)}",
                                (*campos.values(), self._cliente_id, cliente))
                    row = cur.fetchone()
                    if row is None:
                        return None
                    fila = self._fila(row)
                    # Eje `registro` del grafo: la ficha vigente pasa a ser ésta y la anterior (o el
                    # alta) se invalida. `valor_a` es la ficha COMPLETA, no el delta: el mapeo arma el
                    # fact con lo que hay ahora, no con lo que cambió.
                    registrar_evento(cur, self._cliente_id, entidad_tipo="cliente",
                                     entidad_id=fila["id"], evento="editado", campo="registro",
                                     valor_a=_snapshot_grafo(fila),
                                     datos={"cambios": sorted(k for k in campos
                                                              if k != "nombre_normalizado")})
                    return fila
            except Exception as exc:
                if getattr(exc, "pgcode", None) != "23505":
                    raise
                actual = self.detalle(cliente) or {}
                doc = campos.get("doc_nro", normalizar_documento(actual.get("doc_nro")))
                tipo = campos.get("doc_tipo", actual.get("doc_tipo"))
                nombre = campos.get("nombre_normalizado",
                                    normalizar_nombre(actual.get("nombre") or ""))
                duenio, por = self._duenio_de_la_clave(tipo, doc, nombre)
                if not (forzar and por == "nombre") or intento == 2:
                    raise ClienteDuplicado(duenio, por) from None
                campos["homonimo"] = self._siguiente_homonimo(nombre)

    # ── hito 2: el backfill ──────────────────────────────────────────────────────────────────────

    def _asegurar_derivado(self, *, nombre: str, doc_tipo, doc_nro: str,
                           condicion_iva=None, domicilio: str = "",
                           contacto: str = "") -> tuple[int | None, bool]:
        """Un cliente derivado. Devuelve `(id, era_nuevo)`.

        🔴 **Un dato cargado a mano gana siempre sobre uno derivado (§4).** Por eso al chocar NO se
        actualiza nada: se devuelve el id del que ya está. El backfill sólo puede *agregar* clientes,
        nunca pisar lo que el emprendedor escribió — si pisara, correrlo una segunda vez desharía
        media tarde de correcciones y ni siquiera se notaría.

        Las tres decisiones de «con qué nombre entra, o si no entra» viven en `nombre_derivado`, que
        es pura y se testea sin base.

        `contacto` llega como el campo único de `copiloto_presupuestos.receptor_contacto` —esa tabla
        NO cambia, es otra entidad con su propio contrato— y se parte acá con la misma regla que usó
        la migración. Una sola función (`partir_contacto`) para los dos caminos: dos reglas parecidas
        divergen, y la que diverja manda un presupuesto al destino equivocado.
        """
        nombre = nombre_derivado(nombre, doc_tipo, doc_nro)
        if nombre is None:
            return None, False
        doc = normalizar_documento(doc_nro)
        if es_consumidor_final(doc_tipo):
            # §3.1: `doc_tipo` de un cliente NUNCA vale 99. Un presupuesto «Sin identificar» con
            # nombre sí genera cliente (ver `nombre_derivado`), pero entra **sin documento** — la
            # clave es el nombre normalizado, que es lo que §3.3 punto 2 manda para este caso. Si el
            # 99 viajara al cliente, todos ellos compartirían clave `(99, '')` y colapsarían en el
            # registro fantasma por la puerta de siempre.
            doc_tipo, doc = None, ""
        email, telefono = partir_contacto(contacto)
        try:
            return self.crear(nombre=nombre, doc_tipo=doc_tipo, doc_nro=doc,
                              condicion_iva=condicion_iva, domicilio=domicilio,
                              email=email, telefono=telefono, origen="derivado")["id"], True
        except ClienteDuplicado as choque:
            return (choque.duenio or {}).get("id"), False

    def derivar_clientes(self) -> dict:
        """Arma la cartera desde lo que el emprendedor ya emitió (contrato §4). **Idempotente.**

        **El orden del cruce lo decide dónde están los nombres.** Los presupuestos van primero porque
        traen nombre, documento, condición de IVA, domicilio y contacto; los comprobantes de AFIP se
        enganchan después, por documento, y aportan a los que no tenían presupuesto.

        *(El contrato §4 dice que `afip_comprobantes` **no guarda el nombre del comprador**. Medido
        hoy contra la tabla viva: **sí lo guarda**, en `receptor_nombre`, y viene lleno en algunos
        comprobantes. Se usa cuando está, y la caída a «CUIT 30712345678» queda para cuando no.)*

        Devuelve el parte de lo que hizo — no un booleano: el número de duplicados es un dato que
        alguien pidió, y un backfill que no cuenta lo que tocó no se puede auditar dos días después.
        """
        # `omitidos_sin_cliente`, no `omitidos_consumidor_final`: el nombre viejo decía la CAUSA que
        # yo suponía en vez del hecho que el contador mide. Y estaba mal — omitía también los
        # presupuestos «Sin identificar» CON nombre, que sí son clientes. Un contador que nombra una
        # causa equivocada no informa: confirma.
        parte = {"presupuestos_vistos": 0, "comprobantes_vistos": 0, "creados": 0,
                 "ya_estaban": 0, "omitidos_sin_cliente": 0, "presupuestos_vinculados": 0}

        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"SELECT id, receptor_nombre, receptor_doc_tipo, receptor_doc_nro, "
                        f"receptor_condicion_iva, receptor_domicilio, receptor_contacto "
                        f"FROM {_SCHEMA}.copiloto_presupuestos WHERE cliente_id = %s ORDER BY id",
                        (self._cliente_id,))
            presupuestos = cur.fetchall()
            cur.execute(f"SELECT doc_tipo, doc_nro, receptor_nombre "
                        f"FROM {_SCHEMA}.afip_comprobantes WHERE cliente_id = %s "
                        f"AND {facturado_filtro_sql()} ORDER BY id", (self._cliente_id,))
            comprobantes = cur.fetchall()

        for presu_id, nombre, doc_tipo, doc_nro, cond, domicilio, contacto in presupuestos:
            parte["presupuestos_vistos"] += 1
            ref, nuevo = self._asegurar_derivado(
                nombre=nombre or "", doc_tipo=doc_tipo, doc_nro=doc_nro or "",
                condicion_iva=cond, domicilio=domicilio or "", contacto=contacto or "")
            if ref is None:
                parte["omitidos_sin_cliente"] += 1
                continue
            parte["creados" if nuevo else "ya_estaban"] += 1
            # El vínculo de §5. `IS DISTINCT FROM` y no `IS NULL`: así re-correr el backfill no
            # reescribe filas que ya apuntan bien, y el `rowcount` cuenta vínculos REALES —si
            # contara los ya vinculados, la segunda corrida informaría el mismo trabajo dos veces.
            with self._conn_factory() as conn, conn.cursor() as cur:
                cur.execute(f"UPDATE {_SCHEMA}.copiloto_presupuestos SET cliente_ref = %s "
                            f"WHERE cliente_id = %s AND id = %s "
                            f"AND cliente_ref IS DISTINCT FROM %s",
                            (ref, self._cliente_id, presu_id, ref))
                parte["presupuestos_vinculados"] += cur.rowcount

        for doc_tipo, doc_nro, nombre in comprobantes:
            parte["comprobantes_vistos"] += 1
            ref, nuevo = self._asegurar_derivado(nombre=nombre or "", doc_tipo=doc_tipo,
                                                 doc_nro=doc_nro or "")
            if ref is None:
                parte["omitidos_sin_cliente"] += 1
            else:
                parte["creados" if nuevo else "ya_estaban"] += 1

        return parte

    # ── hito 5: lo que este cliente compró (lo que consume `consultar_cliente`) ───────────────────

    def resumen_operaciones(self, cliente: int, *, ultimas: int = 5) -> dict | None:
        """Cuánto compró y qué fue lo último. `None` si el cliente no existe o es de otro tenant.

        **Las dos fuentes se atan distinto, y eso decide la forma de la respuesta:**

        - Los **presupuestos** se atan por `cliente_ref` (§5), que llena el backfill.
        - Las **facturas** se atan por `(doc_tipo, doc_nro)` — `afip_comprobantes` no tiene
          `cliente_ref` y no se lo agrega: es una tabla viva y probada, y §5 dice que no se
          refactoriza.

        🔴 **Por eso existe `facturas_atribuibles`.** Un cliente sin documento —el que entró por
        nombre desde un presupuesto— **no tiene forma de ser atado a una factura**. Devolver `0` ahí
        sería reportar «no te compró nada» cuando lo cierto es «no lo puedo saber». Es la misma
        distinción que este repo ya paga cara en otro lado: un vacío del propio instrumento no es un
        hallazgo. El que responde la pregunta es el LLM, y necesita poder decir *«de facturas no
        tengo cómo saberlo porque no tiene CUIT cargado»* en vez de afirmar un cero.

        🔴 **La nota de crédito RESTA.** «¿Cuánto me compró?» es plata neta: una venta anulada no es
        una venta. Sumar los comprobantes sin mirar el tipo infla el total con lo que se devolvió, y
        es exactamente el bug que ya apareció en la pantalla de actividad (una NC mostrada como plata
        que entra). Los códigos salen de `afip_rules.NOTAS_CREDITO`, no de memoria.
        """
        ficha = self.detalle(cliente)
        if ficha is None:
            return None

        doc = normalizar_documento(ficha.get("doc_nro"))
        doc_tipo = ficha.get("doc_tipo")
        atribuible = _es_atribuible(doc_tipo, doc)
        resumen = {"cliente": ficha, "facturas_atribuibles": atribuible,
                   "facturas": 0, "notas_credito": 0, "facturado": "0.00", "cobros": 0, "cobrado": "0.00",
                   "presupuestos": 0, "presupuestado": "0.00", "operaciones": []}

        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"SELECT count(*), coalesce(sum(total), 0), max(fecha) "
                        f"FROM {_SCHEMA}.copiloto_presupuestos "
                        f"WHERE cliente_id = %s AND cliente_ref = %s", (self._cliente_id, cliente))
            cuantos, suma, _ = cur.fetchone()
            resumen["presupuestos"] = int(cuantos)
            resumen["presupuestado"] = f"{suma:.2f}"

            cur.execute(f"SELECT fecha, concepto, total FROM {_SCHEMA}.copiloto_presupuestos "
                        f"WHERE cliente_id = %s AND cliente_ref = %s "
                        f"ORDER BY fecha DESC, id DESC LIMIT %s",
                        (self._cliente_id, cliente, ultimas))
            operaciones = [{"fecha": hoy_del_negocio(f).isoformat() if f else None, "tipo": "presupuesto",
                            "detalle": c or "presupuesto", "monto": f"{t:.2f}", "signo": "presupuesto"}
                           for f, c, t in cur.fetchall()]

            if atribuible:
                # El documento se compara NORMALIZADO de los dos lados. Hoy `afip_comprobantes` lo
                # guarda sólo con dígitos (medido: 24/24 filas), así que el `regexp_replace` no cambia
                # nada — y está igual, porque si un día entra un CUIT con guiones por otra puerta, sin
                # esto el join da **cero filas y ningún error**: el cliente aparecería sin facturas y
                # nadie sabría por qué.
                comunes = (self._cliente_id, doc_tipo, doc)
                cur.execute(
                    f"SELECT count(*) FILTER (WHERE tipo_cbte NOT IN %s), "
                    f"       count(*) FILTER (WHERE tipo_cbte IN %s), "
                    f"       coalesce(sum({facturado_monto_sql()}), 0) "
                    f"  FROM {_SCHEMA}.afip_comprobantes a "
                    f" WHERE a.cliente_id = %s AND {_facturas_del_documento_sql('a', '%s', '%s')}",
                    (NOTAS_CREDITO, NOTAS_CREDITO, *comunes))
                facturas, notas, neto = cur.fetchone()
                resumen["facturas"] = int(facturas)
                resumen["notas_credito"] = int(notas)
                resumen["facturado"] = f"{neto:.2f}"

                cur.execute(
                    f"SELECT fecha_emision, tipo_cbte, punto_venta, nro, total "
                    f"  FROM {_SCHEMA}.afip_comprobantes a "
                    f" WHERE a.cliente_id = %s AND {_facturas_del_documento_sql('a', '%s', '%s')} "
                    f" ORDER BY fecha_emision DESC, id DESC LIMIT %s", (*comunes, ultimas))
                for fecha, tipo_cbte, pv, nro, total in cur.fetchall():
                    es_nc = int(tipo_cbte) in NOTAS_CREDITO
                    operaciones.append({
                        "fecha": fecha.isoformat() if fecha else None,
                        "tipo": "nota_credito" if es_nc else "factura",
                        "detalle": f"{'Nota de crédito' if es_nc else 'Factura'} {pv}-{nro}",
                        "monto": f"{total:.2f}", "signo": "sale" if es_nc else "entra"})

            # COBROS: con la MISMA regla que el ranking de mejores clientes (`agrupar_cobros`). Sin esto la
            # ficha decía «no encuentro cobros» de un cliente que el ranking mostraba con $19.000 cobrados
            # (eval de fidelidad, 2026-11-06). A diferencia de las facturas, los cobros SÍ se atan a una
            # ficha sin documento (por `cliente_ref` o por nombre único), así que acá no hay «no se puede saber».
            ficha_t = (cliente, ficha.get("nombre"), ficha.get("nombre_normalizado"), doc_tipo, ficha.get("doc_nro"))
            clave, _ = clave_de_cobro(ficha_t, ficha.get("nombre") or "", None, None)
            grupo = agrupar_cobros(cur, self._cliente_id).get(clave) if clave else None
            cobros = (grupo or {}).get("cobros", [])
            resumen["cobros"] = len(cobros)
            resumen["cobrado"] = f"{(grupo or {}).get('total', Decimal(0)):.2f}"
            operaciones += [{"fecha": c["fecha"], "tipo": "cobro", "detalle": "Cobro", "monto": c["monto"],
                             "signo": "entra"} for c in cobros[:ultimas]]

        # Las listas ya vienen ordenadas de su tabla; se mezclan y se corta. No hace falta cursor:
        # son ≤ 2·`ultimas` items en memoria, no una lista paginada que crece por arriba.
        operaciones.sort(key=lambda o: o["fecha"] or "", reverse=True)
        resumen["operaciones"] = operaciones[:ultimas]
        return resumen

    # ── la ficha: el historial de UN cliente, en listas separadas (E1.15) ─────────────────────────

    def historial(self, cliente: int, *, limite: int = 50) -> dict | None:
        """Presupuestos, facturas y cobros del cliente (más nuevos primero, hasta `limite` cada lista) y
        cuánto debe. `None` si el cliente no existe o es de otro tenant.

        Se atan con las mismas reglas que `resumen_operaciones` (presupuestos por `cliente_ref`, facturas por
        documento, cobros por `agrupar_cobros`) y la deuda usa el predicado de «Te deben»
        (`impago_filtro_sql`). La deuda se calcula sobre TODAS las facturas, no sólo las listadas.
        `cursores` trae, por lista, desde dónde seguir con `historial_seccion`, o `None` si no hay más.

        Sin documento no se le pueden atar facturas: `facturas` va vacía y `deuda` en `None`, nunca "0.00".
        `total` es siempre positivo; que sea una nota de crédito lo dicen `tipo` y `detalle`.
        """
        ficha = self.detalle(cliente)
        if ficha is None:
            return None

        doc_tipo, doc = ficha.get("doc_tipo"), normalizar_documento(ficha.get("doc_nro"))
        atribuible = _es_atribuible(doc_tipo, doc)
        deuda = None
        with self._conn_factory() as conn, conn.cursor() as cur:
            secciones = {s: self._seccion(cur, ficha, s, limite, None) for s in SECCIONES_HISTORIAL}
            if atribuible:
                cur.execute(
                    f"SELECT coalesce(sum(a.total - {cobrado_sql('a')}), 0) "
                    f"  FROM {_SCHEMA}.afip_comprobantes a "
                    f" WHERE a.cliente_id = %s AND {_facturas_del_documento_sql('a', '%s', '%s')} "
                    f"   AND {impago_filtro_sql('a')}", (self._cliente_id, doc_tipo, doc))
                deuda = dos_decimales(cur.fetchone()[0])

        cursores = {k: v["cursor"] for k, v in secciones.items()}
        return {"cliente": ficha, **{k: v["items"] for k, v in secciones.items()},
                "facturas_atribuibles": atribuible, "deuda": deuda,
                "hay_mas": {k: v is not None for k, v in cursores.items()}, "cursores": cursores}

    def historial_seccion(self, cliente: int, seccion: str, *, limite: int = 50,
                          desde: tuple | None = None) -> dict | None:
        """Una de las listas de la ficha a partir de `desde`: `{"seccion", "items", "cursor"}`, o `None`
        si el cliente no existe o es de otro tenant."""
        ficha = self.detalle(cliente)
        if ficha is None:
            return None
        with self._conn_factory() as conn, conn.cursor() as cur:
            return self._seccion(cur, ficha, seccion, limite, desde)

    def _seccion(self, cur, ficha: dict, seccion: str, limite: int, desde: tuple | None) -> dict:
        """La única definición de cada lista: la usan la ficha y `historial_seccion`."""
        cliente, doc_tipo = ficha["id"], ficha.get("doc_tipo")
        doc = normalizar_documento(ficha.get("doc_nro"))
        # Una fila de más que el tope: alcanza para saber si hay más sin contarlas.
        tope = limite + 1
        filas: list[tuple] = []

        if seccion == "presupuestos":
            clave = "coalesce(fecha, 'epoch'::timestamptz)"    # sin fecha, al final
            filtro = f" AND ({clave}, id) < (%s, %s)" if desde else ""
            cur.execute(f"SELECT {clave}, id, fecha, concepto, total FROM {_SCHEMA}.copiloto_presupuestos "
                        f"WHERE cliente_id = %s AND cliente_ref = %s{filtro} "
                        f"ORDER BY 1 DESC, id DESC LIMIT %s",
                        (self._cliente_id, cliente, *(desde or ()), tope))
            filas = [(orden, pid, {"id": pid, "fecha": f.isoformat() if f else None,
                                   "detalle": concepto or "Presupuesto", "total": dos_decimales(total)})
                     for orden, pid, f, concepto, total in cur.fetchall()]

        elif seccion == "facturas":
            if _es_atribuible(doc_tipo, doc):
                # Una factura sin fecha de emisión se ubica por el día en que se registró.
                clave = "coalesce(a.fecha_emision, a.created_at::date, 'epoch'::date)"
                filtro = f" AND ({clave}, a.id) < (%s, %s)" if desde else ""
                cur.execute(
                    f"SELECT {clave}, a.id, a.fecha_emision, a.tipo_cbte, a.punto_venta, a.nro, a.total "
                    f"  FROM {_SCHEMA}.afip_comprobantes a "
                    f" WHERE a.cliente_id = %s AND {_facturas_del_documento_sql('a', '%s', '%s')}{filtro} "
                    f" ORDER BY 1 DESC, a.id DESC LIMIT %s",
                    (self._cliente_id, doc_tipo, doc, *(desde or ()), tope))
                for orden, fid, fecha, tipo_cbte, pv, nro, total in cur.fetchall():
                    es_nc = int(tipo_cbte) in NOTAS_CREDITO
                    filas.append((orden, fid, {
                        "id": fid, "fecha": fecha.isoformat() if fecha else None,
                        "detalle": f"{'Nota de crédito' if es_nc else 'Factura'} {pv}-{nro}",
                        "total": dos_decimales(total), "tipo": "nota_credito" if es_nc else "factura"}))

        else:
            # Los cobros se cortan acá y no en la base: de quién es cada uno lo decide `agrupar_cobros`.
            ficha_t = (cliente, ficha.get("nombre"), None, doc_tipo, ficha.get("doc_nro"))
            clave, _ = clave_de_cobro(ficha_t, ficha.get("nombre") or "", None, None)
            grupo = agrupar_cobros(cur, self._cliente_id).get(clave) if clave else None
            for c in (grupo or {}).get("cobros", []):
                orden = datetime.date.fromisoformat(c["fecha"])     # `fecha` es NOT NULL
                if desde and (orden, c["id"]) >= desde:
                    continue
                filas.append((orden, c["id"], {"id": c["id"], "fecha": c["fecha"], "detalle": "Cobro",
                                               "total": c["monto"]}))
                if len(filas) == tope:
                    break

        items, cursor = _cortar(filas, limite)
        return {"seccion": seccion, "items": items, "cursor": cursor}

    def duplicados_probables(self) -> list[dict]:
        """El `[ASSUMED_PENDING_VERIFY @ 2026-11-03 vigente: nadie corrió `derivar_clientes.py` contra tenants reales; el número sigue sin medirse]` de §3.4: **cuántos duplicados reales genera esto**.

        Un duplicado probable es el mismo `nombre_normalizado` en dos filas del tenant —una con
        documento y otra sin—, que es el caso concreto que el contrato describe: *«Juan Pérez»* sin
        documento en un presupuesto y *«Juan Perez»* con CUIT en otro. Los dos índices únicos no lo
        impiden, porque cada fila cae en un índice distinto.

        Esto **reporta**, no fusiona. Nadie diseña la fusión antes de conocer el número.
        """
        with self._conn_factory() as conn, conn.cursor() as cur:
            cur.execute(f"SELECT nombre_normalizado, count(*), array_agg(id ORDER BY id) "
                        f"FROM {_TABLE} WHERE cliente_id = %s AND archivado_en IS NULL "
                        f"GROUP BY nombre_normalizado HAVING count(*) > 1 ORDER BY 2 DESC",
                        (self._cliente_id,))
            return [{"nombre_normalizado": n, "cuantos": c, "ids": list(ids)}
                    for n, c, ids in cur.fetchall()]
