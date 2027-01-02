"""Reglas fiscales AFIP/ARCA — capa PURA.

Este módulo es el **único lugar** donde se decide si una factura es emisible y con qué forma.
No importa `temporalio`, no toca la red, no toca la DB, no llama a ningún LLM. Todo lo de acá se
puede testear con `pytest` sin levantar nada.

**Por qué está separado del workflow:** los dos caminos del producto —el determinista (formularios) y
el conversacional (el agente propone valores)— tienen que pasar por EXACTAMENTE las mismas reglas. Si
las reglas viven adentro del workflow, el camino conversacional termina duplicándolas, y una regla
fiscal duplicada es una regla fiscal que se desincroniza. Acá hay una sola copia.

**El LLM nunca decide.** Puede proponer un `dict` de slots; este módulo lo acepta o lo rechaza. No
negocia, no interpreta, no completa lo que falta.

Referencias: `docs/copiloto-emprendedor/2026-07-21-diseno-facturacion-afip-determinista.md` §5 (tabla de
reglas) y `spikes/afip-emit-pdf/RESULT.md` (contrato del WS verificado empíricamente el 2026-07-21).
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from enum import Enum
from typing import Iterable

from importes import plata_corta

# ---------------------------------------------------------------------------
# Códigos de AFIP. No son "constantes mágicas": son la tabla oficial del organismo.
# ---------------------------------------------------------------------------


class TipoComprobante(int, Enum):
    FACTURA_A = 1
    FACTURA_B = 6
    FACTURA_C = 11
    NOTA_CREDITO_A = 3
    NOTA_CREDITO_B = 8
    NOTA_CREDITO_C = 13


# Los tres códigos de nota de crédito, **derivados del enum y no reescritos a mano**.
#
# 🔴 Existe porque la lista ya se escribió mal una vez. `actividad_store` la tenía hardcodeada como
# `(12, 13)` — el 12 no está en el catálogo de AFIP— y la consecuencia era que una nota de crédito A
# o B caía en la rama de facturas y se mostraba como **plata que ENTRA cuando en realidad salió**. No
# se notó durante semanas porque el tenant de prueba sólo tenía notas C: los datos alcanzaban para
# que se viera bien, no para que estuviera bien.
#
# Ahora hay UN lugar. Todo consumidor que necesite distinguir «me compraron» de «se lo devolví»
# importa esto; una cuarta copia sería la que se desincronice.
NOTAS_CREDITO = (TipoComprobante.NOTA_CREDITO_A.value,
                 TipoComprobante.NOTA_CREDITO_B.value,
                 TipoComprobante.NOTA_CREDITO_C.value)


# ── El predicado ÚNICO de «lo facturado» (F1.4, issue #1003) ────────────────────────────────────────
#
# 🔴 La misma pregunta —«¿qué facturó este mes?»— se respondía con cuatro criterios según quién
# preguntara, y dos se contradecían de signo: `total_periodo` RESTABA la NC, `_facturado` la SUMABA.
# Ahora hay UNA definición y los consumidores la citan; un quinto criterio sería el que diverja.
#
# La definición, y por qué:
#   · cuenta todo comprobante CON CAE (lo que AFIP aceptó), incluida la factura luego ANULADA: sigue
#     emitida ante AFIP y la ANULA su nota de crédito, que resta en el período en que se emitió.
#   · la NOTA DE CRÉDITO resta. Es el criterio fiscal (el neto de un período es facturas − NC) y el
#     que ya usaba la ficha del cliente.
#   · NO se filtra `estado <> 'anulada'`: excluir a la vez la anulada Y restar su NC resta DOS veces
#     (−100 en vez de 0), que es exactamente lo que hacía `total_periodo`.
# Lo que NO es «facturado»: la deuda (`impagos`, que sí excluye anuladas y NC) ni la caja.

_NC_SQL = "(" + ", ".join(str(int(t)) for t in NOTAS_CREDITO) + ")"


def facturado_filtro_sql(alias: str = "") -> str:
    """Fragmento WHERE: el comprobante cuenta como facturado. Sin parámetros (sólo enteros del enum)."""
    pre = f"{alias}." if alias else ""
    return f"{pre}cae IS NOT NULL AND {del_ambiente_sql(alias)}"


def del_ambiente_sql(alias: str = "") -> str:
    """Fragmento WHERE: el comprobante es del ambiente ACTIVO de la cuenta para su CUIT. Homologación y
    producción son libros distintos. Se ve igual lo que no dice su ambiente, y todo si no hay credencial activa.
    Sin `alias`, el FROM tiene que ser `afip_comprobantes` sin renombrar."""
    a = alias or "afip_comprobantes"
    return (f"coalesce({a}.ambiente = (SELECT cr.ambiente FROM uc_factory.afip_credentials cr "
            f"WHERE cr.cliente_id = {a}.cliente_id AND cr.cuit = {a}.cuit AND cr.activo), true)")


def facturado_monto_sql(alias: str = "") -> str:
    """Expresión SQL del monto firmado de un comprobante facturado: `+total`, y `-total` si es NC."""
    pre = f"{alias}." if alias else ""
    return f"(CASE WHEN {pre}tipo_cbte IN {_NC_SQL} THEN -{pre}total ELSE {pre}total END)"


class TipoDoc(int, Enum):
    """Tipo de documento del RECEPTOR."""

    CUIT = 80
    CUIL = 86
    DNI = 96
    CONSUMIDOR_FINAL = 99


# Cuántos dígitos tiene cada tipo de documento. Sólo los que conocemos: un tipo que no está acá
# **pasa sin chequear**, a propósito. La postura es rechazar únicamente lo IMPOSIBLE, no lo
# desconocido — si mañana entra un pasaporte, que falle en AFIP con el error de AFIP y no acá con una
# regla mía que se quedó vieja.
LARGOS_DE_DOC = {TipoDoc.CUIT: (11,), TipoDoc.CUIL: (11,), TipoDoc.DNI: (7, 8)}


class CondicionIVA(int, Enum):
    """Condición del receptor frente al IVA (RG 5616/2024 la volvió obligatoria en el payload)."""

    RESPONSABLE_INSCRIPTO = 1
    SUJETO_EXENTO = 4
    CONSUMIDOR_FINAL = 5
    MONOTRIBUTO = 6
    NO_CATEGORIZADO = 7
    PROVEEDOR_EXTERIOR = 8
    CLIENTE_EXTERIOR = 9
    IVA_LIBERADO = 10
    MONOTRIBUTISTA_SOCIAL = 13
    IVA_NO_ALCANZADO = 15
    MONOTRIBUTO_TRABAJADOR_INDEPENDIENTE = 16


class CondicionEmisor(str, Enum):
    """Condición del EMISOR. Determina qué letra de comprobante puede emitir."""

    MONOTRIBUTO = "monotributo"
    RESPONSABLE_INSCRIPTO = "responsable_inscripto"
    EXENTO = "exento"


# SM-E1: condiciones del EMISOR cuya emisión está IMPLEMENTADA de punta a punta. Un Responsable
# Inscripto emite A/B y `calcular_totales` levanta `NotImplementedError` (falta el desglose de IVA):
# aceptarle el perfil y decirle «ya podés facturar» era prometer una emisión que explota. La promesa y
# la emisión salen de ESTA misma constante: o se implementa A/B y se agrega acá, o no se promete.
CONDICIONES_EMISOR_SOPORTADAS = frozenset({CondicionEmisor.MONOTRIBUTO, CondicionEmisor.EXENTO})
CODIGO_CONDICION_NO_SOPORTADA = "condicion_iva_no_soportada"


def condicion_emisor_soportada(condicion) -> bool:
    """`condicion` es el enum o su valor str (la fila SQL guarda el str). Desconocida ⇒ no soportada."""
    valor = getattr(condicion, "value", condicion)
    return valor in {c.value for c in CONDICIONES_EMISOR_SOPORTADAS}


class Concepto(int, Enum):
    PRODUCTOS = 1
    SERVICIOS = 2
    PRODUCTOS_Y_SERVICIOS = 3


class EstadoFactura(str, Enum):
    """Estados de la máquina. Las transiciones las decide `siguiente_estado`, nunca un modelo."""

    BORRADOR = "borrador"
    DATOS_VENTA_OK = "datos_venta_ok"
    ITEMS_OK = "items_ok"
    CLIENTE_OK = "cliente_ok"
    ESPERANDO_CONFIRMACION = "esperando_confirmacion"
    EMITIENDO = "emitiendo"
    EMITIDA = "emitida"
    ENTREGADA = "entregada"
    RECHAZADA = "rechazada"
    CANCELADA = "cancelada"


ESTADOS_TERMINALES = frozenset(
    {EstadoFactura.ENTREGADA, EstadoFactura.RECHAZADA, EstadoFactura.CANCELADA}
)

# R5 — tope de importe para vender a consumidor final SIN identificar.
# ✅ VERIFICADO 2026-08-04 contra normativa real (no contra lo que usa el competidor): RG 5700/2025
# (ARCA) fija $10.000.000 desde el 29/05/2025, uniforme sin importar el medio de pago — reemplazó los
# umbrales viejos de RG 1415 ($250.000 efectivo / $400.000 otros medios). Coincide con el valor que ya
# estaba acá. Queda parametrizado igual: si ARCA lo actualiza de nuevo, se cambia acá y en ningún otro
# lado. NO hardcodear este número en la UI.
TOPE_CONSUMIDOR_FINAL_SIN_IDENTIFICAR = Decimal("10000000")

# R4 — AFIP acepta `CbteFch` dentro de ±10 días corridos de la fecha real.
MARGEN_DIAS_FECHA_COMPROBANTE = 10

DOS_DECIMALES = Decimal("0.01")


# ---------------------------------------------------------------------------
# Errores de validación — estructurados, no strings sueltos.
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ErrorValidacion:
    """Un error con código estable.

    El `codigo` es lo que consume la UI para resaltar el campo, y lo que va a consumir el agente
    conversacional en la fase 2 para saber qué volver a preguntar. El `mensaje` es para el humano.
    """

    codigo: str
    campo: str
    mensaje: str

    def __str__(self) -> str:  # pragma: no cover - conveniencia de debug
        return f"[{self.codigo}] {self.campo}: {self.mensaje}"


# ---------------------------------------------------------------------------
# Estructuras de datos del dominio.
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class PerfilFiscal:
    """Datos del EMISOR. Se cargan una vez en Ajustes, no por factura.

    Los campos `ingresos_brutos` e `inicio_actividades` NO estaban en el handoff original: aparecieron
    cuando el spike intentó generar el PDF y AfipSDK devolvió 400 exigiéndolos. Sin ellos no hay
    comprobante, así que son obligatorios acá.
    """

    cuit: str
    razon_social: str
    domicilio_comercial: str
    condicion_iva: CondicionEmisor
    ingresos_brutos: str
    inicio_actividades: date
    punto_venta: int


def perfil_desde_dict(datos: dict | None) -> "PerfilFiscal | None":
    """Reconstruye el `PerfilFiscal` desde el `dict` plano que devuelve `AfipPerfilStore.get()`.

    Único punto de conversión (mismo criterio que el resto de este módulo: "acá hay una sola
    copia"). D12 (2026-08-13): `_run_emitir_factura` pasaba el `dict` de la store directo a
    `validar_perfil`/`validar_factura_completa` sin este paso -> `AttributeError` al primer
    `perfil.cuit`, 5/5 en producción. El test que cubría esa ruta usaba un fake que devolvía un
    `PerfilFiscal` ya armado, nunca el `dict` real de la store -- no lo detectó.
    """
    if not datos:
        return None
    inicio = datos["inicio_actividades"]
    return PerfilFiscal(
        cuit=str(datos["cuit"]), razon_social=str(datos["razon_social"]),
        domicilio_comercial=str(datos["domicilio_comercial"]),
        condicion_iva=CondicionEmisor(str(datos["condicion_iva"])),
        ingresos_brutos=str(datos["ingresos_brutos"]),
        inicio_actividades=inicio if isinstance(inicio, date) else date.fromisoformat(str(inicio)),
        punto_venta=int(datos["punto_venta"]))


@dataclass(frozen=True)
class Item:
    descripcion: str
    cantidad: Decimal
    precio_unitario: Decimal
    codigo: str = ""
    # Identidad del ítem dentro del borrador: la manda la app, o la pone el workflow (`srv-<n>`).
    clave: str = ""

    @property
    def subtotal(self) -> Decimal:
        return _redondear(self.cantidad * self.precio_unitario)


@dataclass(frozen=True)
class DatosVenta:
    fecha: date
    concepto: Concepto
    condicion_venta: str
    fecha_servicio_desde: date | None = None
    fecha_servicio_hasta: date | None = None
    fecha_vto_pago: date | None = None


@dataclass(frozen=True)
class Receptor:
    condicion_iva: CondicionIVA
    tipo_doc: TipoDoc = TipoDoc.CONSUMIDOR_FINAL
    nro_doc: str = "0"
    nombre: str = "Consumidor Final"
    domicilio: str = "-"


def receptor_desde_payload(payload: dict) -> Receptor:
    """Arma el `Receptor` desde el payload del formulario, normalizando los campos vacíos.

    Vive acá y no en el workflow porque es una REGLA, no orquestación: la fase 2 (el agente llenando
    los mismos slots) tiene que normalizar igual, y una segunda copia divergiría.

    El detalle que importa: `payload.get(k, default)` sólo cubre la clave AUSENTE. Un formulario que
    manda `{"nombre": ""}` —el usuario dejó el campo en blanco en una venta a consumidor final, que
    es el caso más común— pasaba de largo con la cadena vacía, y el template del PDF responde 400
    ("El campo Nombre receptor es obligatorio"): factura con CAE y sin comprobante imprimible. Con
    `null` era peor: `str(None)` habría impreso literalmente "None" en la factura.

    Ese mismo hueco existía todavía en `condicion_iva`/`tipo_doc`: un presupuesto sin documento (el
    consumidor final más común, `ReceptorBody.doc_tipo: int | None = None`) manda la clave PRESENTE
    con valor `None` al facturar, así que `.get(k, default)` devuelve `None` en vez del default y
    `int(None)` explota — capturado como "cliente inválido" en `cargar_cliente`, pero bloquea el
    camino más común. Ningún valor de `TipoDoc`/`CondicionIVA` es `0`, así que `or` es seguro acá
    igual que ya lo era para `nro_doc`/`nombre`/`domicilio`.
    """
    return Receptor(
        condicion_iva=CondicionIVA(int(payload.get("condicion_iva") or 5)),
        tipo_doc=TipoDoc(int(payload.get("tipo_doc") or 99)),
        nro_doc=str(payload.get("nro_doc") or "0"),
        nombre=str(payload.get("nombre") or "Consumidor Final"),
        domicilio=str(payload.get("domicilio") or "-"),
    )


@dataclass(frozen=True)
class Totales:
    neto: Decimal
    iva: Decimal
    total: Decimal


@dataclass
class BorradorFactura:
    """Los slots. Se llenan de a poco — por formulario (v1) o por el agente (fase 2)."""

    datos_venta: DatosVenta | None = None
    items: list[Item] = field(default_factory=list)
    receptor: Receptor | None = None


# ---------------------------------------------------------------------------
# Helpers de aritmética fiscal. Decimal siempre: `float` no se usa con dinero.
# ---------------------------------------------------------------------------


def _redondear(valor: Decimal) -> Decimal:
    """Redondeo half-up a 2 decimales — el que usa AFIP, no el bankers' rounding de Python."""
    return Decimal(valor).quantize(DOS_DECIMALES, rounding=ROUND_HALF_UP)


def a_decimal(valor: object, *, campo: str) -> Decimal:
    """Convierte a Decimal fallando fuerte. Nunca acepta `float` crudo (arrastra error binario)."""
    if isinstance(valor, Decimal):
        return valor
    if isinstance(valor, float):
        raise ValueError(
            f"{campo}: no se aceptan float para importes (usar str o Decimal, "
            f"el binario pierde precisión en dinero)"
        )
    try:
        return Decimal(str(valor))
    except (InvalidOperation, TypeError) as exc:
        raise ValueError(f"{campo}: valor no numérico ({valor!r})") from exc


def calcular_totales(items: Iterable[Item], *, tipo: TipoComprobante) -> Totales:
    """R8 — la suma de subtotales ES el total. R3 — en Factura C no se discrimina IVA.

    Para A y B el desglose de IVA todavía no está implementado (la v1 apunta a monotributo → C).
    Se levanta `NotImplementedError` a propósito: es preferible fallar ruidoso a devolver un total
    silenciosamente mal calculado en un comprobante fiscal.
    """
    neto = _redondear(sum((i.subtotal for i in items), Decimal("0")))
    if tipo is TipoComprobante.FACTURA_C:
        return Totales(neto=neto, iva=Decimal("0.00"), total=neto)
    raise NotImplementedError(
        "El desglose de IVA para Factura A/B no está implementado todavía. "
        "La v1 cubre monotributo (Factura C). No emitir A/B por este camino."
    )


# ---------------------------------------------------------------------------
# R1 y R2 — las dos reglas que ARCA ya pagó caro en producción.
# ---------------------------------------------------------------------------


def normalizar_condicion_iva_receptor(receptor: Receptor) -> CondicionIVA:
    """R1 — `DocTipo=99` (consumidor final) ⇒ `CondicionIVAReceptorId=5`, SIEMPRE.

    Mandar `Cond=1` con `DocTipo=99` es el error 10243 (`RECHAZADO_ARCA`) que ARCA sufrió en prod: la
    validación existía sólo en una función SQL que el workflow nunca invocaba. Acá se fuerza en el
    camino de datos, no en un chequeo opcional que alguien pueda saltear.
    """
    if receptor.tipo_doc is TipoDoc.CONSUMIDOR_FINAL:
        return CondicionIVA.CONSUMIDOR_FINAL
    return receptor.condicion_iva


def determinar_tipo_comprobante(
    perfil: PerfilFiscal, receptor: Receptor
) -> TipoComprobante:
    """R2 — la letra del comprobante la decide la condición del EMISOR, y después la del receptor.

    - Monotributo o exento ⇒ siempre C (no discrimina IVA, no puede emitir A/B).
    - RI → receptor RI con CUIT ⇒ A.
    - RI → cualquier otro (incluido consumidor final) ⇒ B.
    """
    if perfil.condicion_iva in (CondicionEmisor.MONOTRIBUTO, CondicionEmisor.EXENTO):
        return TipoComprobante.FACTURA_C

    cond = normalizar_condicion_iva_receptor(receptor)
    if (
        cond is CondicionIVA.RESPONSABLE_INSCRIPTO
        and receptor.tipo_doc is TipoDoc.CUIT
    ):
        return TipoComprobante.FACTURA_A
    return TipoComprobante.FACTURA_B


# ---------------------------------------------------------------------------
# Validadores. Cada uno devuelve una LISTA de errores (vacía = válido).
# No lanzan excepción: queremos mostrarle al usuario TODO lo que falta de una vez, no de a uno.
# ---------------------------------------------------------------------------

_RE_CUIT = re.compile(r"^\d{11}$")


def validar_cuit(cuit: str) -> bool:
    """Valida el dígito verificador del CUIT (módulo 11). No verifica que exista en AFIP."""
    if not _RE_CUIT.match(cuit or ""):
        return False
    pesos = (5, 4, 3, 2, 7, 6, 5, 4, 3, 2)
    suma = sum(int(d) * p for d, p in zip(cuit[:10], pesos))
    resto = suma % 11
    verificador = 11 - resto
    if verificador == 11:
        verificador = 0
    elif verificador == 10:
        verificador = 9
    return verificador == int(cuit[10])


def _documento_imposible(receptor: Receptor) -> str | None:
    """Por qué ese documento no puede existir, o `None`. No verifica que exista."""
    numero = receptor.nro_doc.strip()
    # Se mira lo que va a ARCA, `int(numero)`: «0000123» es el «123» y once ceros, el «0».
    enviado = int(numero)
    if receptor.tipo_doc is TipoDoc.DNI:
        largos = LARGOS_DE_DOC[TipoDoc.DNI]
        if len(numero) not in largos or len(str(enviado)) < min(largos):
            return "El DNI del cliente tiene que tener 7 u 8 números."
    elif receptor.tipo_doc in (TipoDoc.CUIT, TipoDoc.CUIL) and (
            len(str(enviado)) not in LARGOS_DE_DOC[receptor.tipo_doc] or not validar_cuit(numero)):
        # Con ceros adelante el dígito verificador puede dar bien.
        return f"El {receptor.tipo_doc.name} del cliente no es válido."
    return None


def validar_perfil(perfil: PerfilFiscal | None) -> list[ErrorValidacion]:
    """R7 — sin perfil fiscal completo no se emite. Fail-closed.

    Es preferible bloquear la emisión a mandar un comprobante con datos fiscales mal formados: lo
    primero es una fricción, lo segundo es un problema con AFIP.
    """
    if perfil is None:
        return [
            ErrorValidacion(
                "perfil_ausente",
                "perfil",
                "Falta cargar tus datos fiscales en Ajustes antes de poder facturar.",
            )
        ]

    errores: list[ErrorValidacion] = []
    if not validar_cuit(perfil.cuit):
        errores.append(
            ErrorValidacion("cuit_invalido", "cuit", "El CUIT no es válido (11 dígitos, sin guiones).")
        )
    for campo, valor, etiqueta in (
        ("razon_social", perfil.razon_social, "razón social"),
        ("domicilio_comercial", perfil.domicilio_comercial, "domicilio comercial"),
        ("ingresos_brutos", perfil.ingresos_brutos, "ingresos brutos"),
    ):
        if not (valor or "").strip():
            errores.append(
                ErrorValidacion(f"{campo}_vacio", campo, f"Falta completar {etiqueta} en Ajustes.")
            )
    if perfil.punto_venta < 1:
        errores.append(
            ErrorValidacion("punto_venta_invalido", "punto_venta", "El punto de venta debe ser ≥ 1.")
        )
    if not condicion_emisor_soportada(perfil.condicion_iva):
        errores.append(
            ErrorValidacion(
                CODIGO_CONDICION_NO_SOPORTADA,
                "condicion_iva",
                "Todavía no podemos emitir facturas A/B (Responsable Inscripto): hoy facturamos "
                "para monotributo y exentos.",
            )
        )
    return errores


def validar_datos_venta(
    datos: DatosVenta | None, *, hoy: date
) -> list[ErrorValidacion]:
    """R4 (fecha dentro de ±10 días) y R6 (servicios exigen las 3 fechas)."""
    if datos is None:
        return [ErrorValidacion("datos_venta_ausentes", "datos_venta", "Faltan los datos de la venta.")]

    errores: list[ErrorValidacion] = []
    delta = abs((datos.fecha - hoy).days)
    if delta > MARGEN_DIAS_FECHA_COMPROBANTE:
        errores.append(
            ErrorValidacion(
                "fecha_fuera_de_rango",
                "fecha",
                f"ARCA sólo acepta comprobantes con fecha dentro de "
                f"±{MARGEN_DIAS_FECHA_COMPROBANTE} días (la indicada difiere en {delta}).",
            )
        )
    if not (datos.condicion_venta or "").strip():
        errores.append(
            ErrorValidacion("condicion_venta_vacia", "condicion_venta", "Falta la condición de venta.")
        )

    if datos.concepto in (Concepto.SERVICIOS, Concepto.PRODUCTOS_Y_SERVICIOS):
        faltantes = [
            nombre
            for nombre, valor in (
                ("fecha_servicio_desde", datos.fecha_servicio_desde),
                ("fecha_servicio_hasta", datos.fecha_servicio_hasta),
                ("fecha_vto_pago", datos.fecha_vto_pago),
            )
            if valor is None
        ]
        for nombre in faltantes:
            errores.append(
                ErrorValidacion(
                    "fecha_servicio_faltante",
                    nombre,
                    "Al facturar servicios, ARCA exige el período del servicio y el vencimiento del pago.",
                )
            )
        if (
            datos.fecha_servicio_desde
            and datos.fecha_servicio_hasta
            and datos.fecha_servicio_hasta < datos.fecha_servicio_desde
        ):
            errores.append(
                ErrorValidacion(
                    "periodo_servicio_invertido",
                    "fecha_servicio_hasta",
                    "La fecha de fin del servicio es anterior a la de inicio.",
                )
            )
    return errores


def validar_items(items: list[Item]) -> list[ErrorValidacion]:
    if not items:
        errores = [ErrorValidacion("sin_items", "items", "La factura necesita al menos un ítem.")]
        return errores

    errores = []
    for ix, item in enumerate(items):
        if not (item.descripcion or "").strip():
            errores.append(
                ErrorValidacion("item_sin_descripcion", f"items[{ix}].descripcion", "El ítem necesita una descripción.")
            )
        if item.cantidad <= 0:
            errores.append(
                ErrorValidacion("item_cantidad_invalida", f"items[{ix}].cantidad", "La cantidad debe ser mayor a cero.")
            )
        if item.precio_unitario <= 0:
            errores.append(
                ErrorValidacion("item_precio_invalido", f"items[{ix}].precio_unitario", "El precio debe ser mayor a cero.")
            )
    return errores


def validar_receptor(
    receptor: Receptor | None,
    *,
    total: Decimal,
    tope_sin_identificar: Decimal = TOPE_CONSUMIDOR_FINAL_SIN_IDENTIFICAR,
    documento_estricto: bool = True,
) -> list[ErrorValidacion]:
    """R1 (coherencia doc/condición) y R5 (tope de consumidor final sin identificar)."""
    if receptor is None:
        return [ErrorValidacion("receptor_ausente", "receptor", "Faltan los datos del cliente.")]

    errores: list[ErrorValidacion] = []

    # `armar_payload_wsfe` hace `int(nro_doc)`: con puntos o letras la factura quedaba trabada.
    if (receptor.nro_doc or "").strip() and not receptor.nro_doc.strip().isdecimal():
        return [ErrorValidacion("documento_no_numerico", "receptor.nro_doc",
                                "El documento del cliente va sólo con números, sin puntos ni letras.")]
    try:
        int(receptor.nro_doc or 0)
    except ValueError:      # Python no convierte textos de más de 4.300 cifras
        return [ErrorValidacion("documento_no_numerico", "receptor.nro_doc",
                                "El documento del cliente no es un número válido.")]

    if receptor.tipo_doc is TipoDoc.CONSUMIDOR_FINAL:
        if total > tope_sin_identificar:
            errores.append(
                ErrorValidacion(
                    "supera_tope_sin_identificar",
                    "receptor.nro_doc",
                    f"Por el monto ({plata_corta(str(total))}) hay que identificar al cliente con CUIT, CUIL o DNI.",
                )
            )
        # R1: no es un error del usuario — se corrige solo en `normalizar_condicion_iva_receptor`.
        # Acá sólo se avisa si el dato entrante era incoherente, para que la UI lo refleje.
    else:
        if not (receptor.nro_doc or "").strip() or receptor.nro_doc == "0":
            errores.append(
                ErrorValidacion(
                    "documento_faltante",
                    "receptor.nro_doc",
                    "Falta el número de documento del cliente.",
                )
            )
        elif receptor.tipo_doc is TipoDoc.CUIT and not validar_cuit(receptor.nro_doc):
            errores.append(
                ErrorValidacion("cuit_receptor_invalido", "receptor.nro_doc", "El CUIT del cliente no es válido.")
            )
        elif documento_estricto and (mensaje := _documento_imposible(receptor)):
            errores.append(ErrorValidacion("documento_receptor_invalido", "receptor.nro_doc", mensaje))
        if receptor.condicion_iva is CondicionIVA.CONSUMIDOR_FINAL and receptor.tipo_doc is TipoDoc.CUIT:
            # No es ilegal, pero casi siempre es un error de carga: si tiene CUIT, rara vez es CF.
            errores.append(
                ErrorValidacion(
                    "condicion_iva_sospechosa",
                    "receptor.condicion_iva",
                    "Cargaste un CUIT pero la condición es Consumidor Final. Revisá la condición frente al IVA.",
                )
            )
    return errores


def validar_factura_completa(
    perfil: PerfilFiscal | None, borrador: BorradorFactura, *, hoy: date, documento_estricto: bool = True
) -> list[ErrorValidacion]:
    """Todas las reglas juntas. Devuelve TODO lo que falta, no el primer error."""
    errores: list[ErrorValidacion] = []
    errores.extend(validar_perfil(perfil))
    errores.extend(validar_datos_venta(borrador.datos_venta, hoy=hoy))
    errores.extend(validar_items(borrador.items))

    total = _redondear(sum((i.subtotal for i in borrador.items), Decimal("0")))
    errores.extend(validar_receptor(borrador.receptor, total=total, documento_estricto=documento_estricto))
    return errores


# ---------------------------------------------------------------------------
# Transiciones. El corazón determinista: ninguna depende de texto interpretado.
# ---------------------------------------------------------------------------


def siguiente_estado(
    actual: EstadoFactura,
    *,
    perfil: PerfilFiscal | None,
    borrador: BorradorFactura,
    hoy: date,
    documento_estricto: bool = True,
) -> EstadoFactura:
    """Calcula el estado que corresponde a los slots cargados. Función pura y total.

    Se recalcula desde los datos en vez de mantener un puntero mutable: así, si el usuario vuelve
    atrás y borra un ítem, el estado retrocede solo. No hay forma de quedar en `ESPERANDO_CONFIRMACION`
    con la factura incompleta.
    """
    if actual in ESTADOS_TERMINALES or actual in (
        EstadoFactura.EMITIENDO,
        EstadoFactura.EMITIDA,
    ):
        return actual  # una vez que salió hacia AFIP, los slots ya no mandan

    if validar_datos_venta(borrador.datos_venta, hoy=hoy):
        return EstadoFactura.BORRADOR
    if validar_items(borrador.items):
        return EstadoFactura.DATOS_VENTA_OK

    total = _redondear(sum((i.subtotal for i in borrador.items), Decimal("0")))
    if validar_receptor(borrador.receptor, total=total, documento_estricto=documento_estricto):
        return EstadoFactura.ITEMS_OK
    if validar_perfil(perfil):
        # El perfil incompleto frena antes de la confirmación: no tiene sentido mostrarle un resumen
        # listo para emitir a alguien que no puede emitir.
        return EstadoFactura.CLIENTE_OK

    return EstadoFactura.ESPERANDO_CONFIRMACION


def puede_emitir(estado: EstadoFactura) -> bool:
    """Sólo se emite desde el estado de confirmación. Ningún atajo."""
    return estado is EstadoFactura.ESPERANDO_CONFIRMACION


# ---------------------------------------------------------------------------
# Armado del payload del web service (FECAESolicitar).
# ---------------------------------------------------------------------------


def armar_payload_wsfe(
    perfil: PerfilFiscal, borrador: BorradorFactura, *, hoy: date, documento_estricto: bool = True
) -> dict:
    """Construye el payload de `createNextVoucher`. Falla si la factura no es válida.

    ⚠️ En Factura C la clave `Iva` se **omite** (no se manda lista vacía) — verificado en el spike del
    2026-07-21: la emisión pasó así. `ImpNeto` es el total y `ImpIVA` es 0.
    """
    errores = validar_factura_completa(perfil, borrador, hoy=hoy, documento_estricto=documento_estricto)
    if errores:
        raise ValueError(f"factura inválida, no se arma payload: {[str(e) for e in errores]}")

    assert borrador.datos_venta is not None and borrador.receptor is not None  # ya validado

    tipo = determinar_tipo_comprobante(perfil, borrador.receptor)
    totales = calcular_totales(borrador.items, tipo=tipo)
    cond_receptor = normalizar_condicion_iva_receptor(borrador.receptor)

    payload = {
        "CantReg": 1,
        "PtoVta": perfil.punto_venta,
        "CbteTipo": int(tipo),
        "Concepto": int(borrador.datos_venta.concepto),
        "DocTipo": int(borrador.receptor.tipo_doc),
        "DocNro": int(borrador.receptor.nro_doc or 0),
        "CbteFch": int(borrador.datos_venta.fecha.strftime("%Y%m%d")),
        "ImpTotal": float(totales.total),
        "ImpTotConc": 0,
        "ImpNeto": float(totales.neto),
        "ImpOpEx": 0,
        "ImpIVA": float(totales.iva),
        "ImpTrib": 0,
        "MonId": "PES",  # código de AFIP para pesos. NO es "ARS" (ese es el ISO 4217).
        "MonCotiz": 1,
        "CondicionIVAReceptorId": int(cond_receptor),
    }

    if borrador.datos_venta.concepto in (Concepto.SERVICIOS, Concepto.PRODUCTOS_Y_SERVICIOS):
        payload["FchServDesde"] = int(borrador.datos_venta.fecha_servicio_desde.strftime("%Y%m%d"))  # type: ignore[union-attr]
        payload["FchServHasta"] = int(borrador.datos_venta.fecha_servicio_hasta.strftime("%Y%m%d"))  # type: ignore[union-attr]
        payload["FchVtoPago"] = int(borrador.datos_venta.fecha_vto_pago.strftime("%Y%m%d"))  # type: ignore[union-attr]

    return payload


def armar_params_pdf(
    perfil: PerfilFiscal,
    borrador: BorradorFactura,
    *,
    numero: int,
    cae: str,
    cae_vto: date,
    fecha_emision: date,
) -> dict:
    """Params del template `invoice-c` de AfipSDK.

    ⚠️ Los formatos de acá NO salen de la documentación: salen del error 400 que devolvió el servicio
    en el spike, que enumeró los campos obligatorios reales. Las fechas van en **DD/MM/YYYY** (el WS
    las devuelve en ISO — hay que convertir), y `receiver_document_type`/`concept` son **enteros**.
    """
    assert borrador.datos_venta is not None and borrador.receptor is not None
    tipo = determinar_tipo_comprobante(perfil, borrador.receptor)
    totales = calcular_totales(borrador.items, tipo=tipo)

    # [VERIFICADO 2026-07-21 contra AFIP producción] con concepto 2 o 3 el template EXIGE además
    # `billing_from`, `billing_to` y `payment_due_date`:
    #   {"template":"Para concepto de servicios (2 o 3) se requieren: billing_from, billing_to y
    #    payment_due_date."}
    # Costó una factura real: el E2E de homologación usaba concepto 1 (productos), así que el hueco
    # no aparecía. La emisión salió bien y falló el PDF, dejando la factura viva hasta anularla.
    extra_servicios: dict = {}
    if borrador.datos_venta.concepto in (Concepto.SERVICIOS, Concepto.PRODUCTOS_Y_SERVICIOS):
        extra_servicios = {
            "billing_from": _ddmmyyyy(borrador.datos_venta.fecha_servicio_desde),
            "billing_to": _ddmmyyyy(borrador.datos_venta.fecha_servicio_hasta),
            "payment_due_date": _ddmmyyyy(borrador.datos_venta.fecha_vto_pago),
        }

    return {
        **extra_servicios,
        "voucher_number": numero,
        "sales_point": perfil.punto_venta,
        "issue_date": fecha_emision.strftime("%d/%m/%Y"),
        "cae_due_date": cae_vto.strftime("%d/%m/%Y"),
        "issuer_cuit": int(perfil.cuit),
        "cae": cae,
        "issuer_business_name": perfil.razon_social,
        "issuer_address": perfil.domicilio_comercial,
        "issuer_iva_condition": _etiqueta_condicion_emisor(perfil.condicion_iva),
        "issuer_gross_income": perfil.ingresos_brutos,
        "issuer_activity_start_date": perfil.inicio_actividades.strftime("%d/%m/%Y"),
        # El WSFE acepta emitir a consumidor final sin identificar —sin nombre, domicilio ni
        # documento— pero el TEMPLATE del PDF exige los tres igual. Sin este relleno, el caso más
        # común del producto (venta mostrador) emite con CAE y se queda sin comprobante imprimible:
        # 400 con "El campo Nombre receptor es obligatorio".
        #
        # Es la segunda vez que el template pide más que el web service (la primera fueron las fechas
        # de servicio, que costaron una factura real). Lo que AFIP acepta AUTORIZAR y lo que acepta
        # IMPRIMIR son dos contratos distintos, y sólo el primero está documentado como tal.
        "receiver_name": borrador.receptor.nombre or "Consumidor Final",
        "receiver_address": borrador.receptor.domicilio or "-",
        "receiver_document_type": int(borrador.receptor.tipo_doc),
        "receiver_document_number": str(borrador.receptor.nro_doc or 0),
        "receiver_iva_condition": _etiqueta_condicion_receptor(
            normalizar_condicion_iva_receptor(borrador.receptor)
        ),
        "sale_condition": borrador.datos_venta.condicion_venta,
        "currency_id": "ARS",
        "currency_rate": 1,
        "concept": int(borrador.datos_venta.concepto),
        "items": [
            {
                "code": item.codigo or str(ix + 1).zfill(3),
                "description": item.descripcion,
                "quantity": float(item.cantidad),
                "unit_price": float(item.precio_unitario),
                "subtotal": float(item.subtotal),
            }
            for ix, item in enumerate(borrador.items)
        ],
        "net_amount_taxed": 0 if tipo is TipoComprobante.FACTURA_C else float(totales.neto),
        "net_amount_untaxed": float(totales.neto) if tipo is TipoComprobante.FACTURA_C else 0,
        "exempt_amount": 0,
        "vat_amount": float(totales.iva),
        "tributes_amount": 0,
        "total_amount": float(totales.total),
    }


_ETIQUETAS_EMISOR = {
    CondicionEmisor.MONOTRIBUTO: "Responsable Monotributo",
    CondicionEmisor.RESPONSABLE_INSCRIPTO: "IVA Responsable Inscripto",
    CondicionEmisor.EXENTO: "IVA Sujeto Exento",
}

_ETIQUETAS_RECEPTOR = {
    CondicionIVA.RESPONSABLE_INSCRIPTO: "IVA Responsable Inscripto",
    CondicionIVA.SUJETO_EXENTO: "IVA Sujeto Exento",
    CondicionIVA.CONSUMIDOR_FINAL: "Consumidor Final",
    CondicionIVA.MONOTRIBUTO: "Responsable Monotributo",
    CondicionIVA.NO_CATEGORIZADO: "Sujeto No Categorizado",
    CondicionIVA.IVA_NO_ALCANZADO: "IVA No Alcanzado",
}


def _ddmmyyyy(valor: date | None) -> str | None:
    """El template exige DD/MM/YYYY. `None` si no hay fecha (el validador ya exigió las de servicios)."""
    return valor.strftime("%d/%m/%Y") if valor else None


def _etiqueta_condicion_emisor(cond: CondicionEmisor) -> str:
    return _ETIQUETAS_EMISOR[cond]


def _etiqueta_condicion_receptor(cond: CondicionIVA) -> str:
    """El template pide la condición como STRING legible, no como el id numérico."""
    return _ETIQUETAS_RECEPTOR.get(cond, "Consumidor Final")


# ---------------------------------------------------------------------------
# Notas de crédito (anulación). R9-R11.
# ---------------------------------------------------------------------------

_NOTA_CREDITO_DE = {
    TipoComprobante.FACTURA_A: TipoComprobante.NOTA_CREDITO_A,
    TipoComprobante.FACTURA_B: TipoComprobante.NOTA_CREDITO_B,
    TipoComprobante.FACTURA_C: TipoComprobante.NOTA_CREDITO_C,
}


def tipo_nota_credito(tipo_factura: TipoComprobante | int) -> TipoComprobante:
    """R9 — la NC hereda la letra de la factura que anula. Una C se anula con NC C (13), no con otra.

    Fiscalmente **una factura emitida no se borra ni se cancela**: se neutraliza con una nota de
    crédito, que es otro comprobante. Por eso "anular" en la UI tiene que decir qué hace de verdad.
    """
    tipo = TipoComprobante(int(tipo_factura))
    if tipo not in _NOTA_CREDITO_DE:
        raise ValueError(f"no hay nota de crédito definida para el comprobante tipo {tipo}")
    return _NOTA_CREDITO_DE[tipo]


def validar_anulacion(comprobante: dict | None, *, importe_nc=None) -> list[ErrorValidacion]:
    """R10 — no se anula lo inexistente ni lo ya anulado. R11 — la NC no puede superar el original."""
    if not comprobante:
        return [ErrorValidacion("comprobante_inexistente", "comprobante",
                                "No se encontró el comprobante que querés anular.")]

    errores: list[ErrorValidacion] = []
    estado = (comprobante.get("estado") or "").lower()
    # Dos evidencias de que ya se anuló, y la segunda es la que aguanta:
    #  · `estado == 'anulada'` la escribe `marcar_anulada`, un UPDATE posterior al CAE de la NC que
    #    puede fallar solo — y si falla, esta validación deja pasar una SEGUNDA nota de crédito.
    #  · `nota_credito_nro` sale de buscar una NC que apunte a este comprobante, y ese puntero se
    #    escribe junto con el CAE de la NC: si la nota existe, la evidencia existe.
    # Se mira `nota_credito_nro` y NO `cbte_asoc_nro`: en la fila de una NC, `cbte_asoc_nro` apunta a
    # SU original, y confundirlos haría que toda nota de crédito se leyera como "ya anulada".
    nc_asociada = comprobante.get("nota_credito_nro")
    if estado == "anulada" or nc_asociada:
        numero = nc_asociada or comprobante.get("cbte_asoc_nro")
        errores.append(ErrorValidacion(
            "ya_anulada", "comprobante",
            f"Esta factura ya fue anulada con la nota de crédito N° {numero}."))
    if estado == "nota_credito":
        errores.append(ErrorValidacion(
            "es_nota_credito", "comprobante",
            "No se puede anular una nota de crédito con otra nota de crédito."))
    if not comprobante.get("cae"):
        errores.append(ErrorValidacion(
            "sin_cae", "comprobante",
            "El comprobante no tiene CAE: no llegó a autorizarse en ARCA, no hay nada que anular."))

    # La clave la agrega `buscar_comprobante`; ausente = historia vieja de Temporal.
    if comprobante.get("repetido"):
        errores.append(ErrorValidacion(
            "comprobante_repetido", "comprobante",
            "Hay dos comprobantes con ese número, uno de prueba y otro real, y no podemos saber cuál "
            "querés anular. No emitimos nada: anulalo desde la página de ARCA."))

    if importe_nc is not None and comprobante.get("total") is not None:
        try:
            if a_decimal(importe_nc, campo="importe_nc") > a_decimal(
                    comprobante["total"], campo="total"):
                errores.append(ErrorValidacion(
                    "nc_supera_original", "importe",
                    "La nota de crédito no puede superar el importe de la factura original."))
        except ValueError:
            errores.append(ErrorValidacion("importe_invalido", "importe", "Importe no numérico."))

    # La clave `fiscal` la agrega `buscar_comprobante`. Presente y en `None` = ARCA no contestó: no se
    # emite, porque una nota mal armada no se deshace. Ausente = historia vieja de Temporal.
    if not errores and "fiscal" in comprobante and comprobante["fiscal"] is None:
        errores.append(ErrorValidacion(
            "datos_fiscales_no_disponibles", "comprobante",
            "No pudimos leer la factura original en ARCA, así que no emitimos la nota de crédito. "
            "Probá de nuevo en unos minutos."))
    return errores


# Fechas de servicio: clave en `fiscal`, campo que devuelve ARCA y clave en `params_pdf_json`.
_FECHAS_SERVICIO = (
    ("fch_serv_desde", "FchServDesde", "billing_from"),
    ("fch_serv_hasta", "FchServHasta", "billing_to"),
    ("fch_vto_pago", "FchVtoPago", "payment_due_date"),
)


def _entero(valor) -> int | None:
    """ARCA devuelve los enteros como número o como texto. Cualquier otra cosa es "no vino"."""
    if isinstance(valor, bool):
        return None
    if isinstance(valor, int):
        return valor
    if isinstance(valor, str) and valor.strip().isdigit():
        return int(valor.strip())
    return None


def _fecha_iso(valor, formato: str) -> str | None:
    try:
        return datetime.strptime(str(valor).strip(), formato).date().isoformat()
    except ValueError:
        # Ausente o ilegible es lo mismo: se prueba la otra fuente y, si no, no se emite.
        return None


def datos_fiscales_original(info: dict, original: dict) -> dict | None:
    """Tipo de venta, fechas de servicio y condición del receptor de la factura que se anula.

    `info` es lo que devuelve `AfipGateway.info_comprobante` (la fuente principal). El
    `params_pdf_json` del original cubre `Concepto` y fechas si ARCA no los trae. La condición del
    receptor nunca sale del PDF: ahí es un texto que junta varias en «Consumidor Final».
    `None` = no se pudo saber, y entonces no se emite.
    """
    if not info:
        return None
    params = original.get("params_pdf_json") or {}

    concepto = _entero(info.get("Concepto"))
    if concepto not in {c.value for c in Concepto}:
        concepto = _entero(params.get("concept"))
    if concepto not in {c.value for c in Concepto}:
        return None

    fechas: dict[str, str | None] = {clave: None for clave, _, _ in _FECHAS_SERVICIO}
    if concepto != Concepto.PRODUCTOS:
        for clave, campo_arca, campo_pdf in _FECHAS_SERVICIO:
            fechas[clave] = (_fecha_iso(info.get(campo_arca), "%Y%m%d")
                             or _fecha_iso(params.get(campo_pdf), "%d/%m/%Y"))
        if None in fechas.values():
            return None

    if int(original.get("doc_tipo") or TipoDoc.CONSUMIDOR_FINAL) == TipoDoc.CONSUMIDOR_FINAL:
        condicion = int(CondicionIVA.CONSUMIDOR_FINAL)
    else:
        condicion = _entero(info.get("CondicionIVAReceptorId"))
        if condicion is None or condicion <= 0:
            return None

    return {"concepto": concepto, "condicion_iva_receptor": condicion, **fechas}


def vto_pago_nota_credito(fiscal: dict, *, fecha_nc: date) -> date | None:
    """ARCA (regla 10036) rechaza un vencimiento de pago anterior a la fecha del comprobante."""
    if fiscal["concepto"] == Concepto.PRODUCTOS:
        return None
    return max(date.fromisoformat(fiscal["fch_vto_pago"]), fecha_nc)


def armar_payload_nota_credito(original: dict, *, hoy: date, fecha: date | None = None) -> dict:
    """Payload de la NC que anula `original` por su importe total.

    ⚠️ Lo que convierte a este comprobante en una anulación —y no en una NC suelta— es `CbtesAsoc`:
    ahí va el comprobante original. Sin esa asociación AFIP registra una nota de crédito huérfana.
    """
    errores = validar_anulacion(original)
    if errores:
        raise ValueError(f"no se puede anular: {[str(e) for e in errores]}")

    tipo_original = TipoComprobante(int(original["tipo_cbte"]))
    tipo_nc = tipo_nota_credito(tipo_original)
    total = a_decimal(original["total"], campo="total")
    fecha_nc = fecha or hoy
    # Sin la clave sólo llega la repetición de historias viejas de Temporal: se arma como entonces.
    fiscal = original.get("fiscal")

    payload = {
        "CantReg": 1,
        "PtoVta": int(original["punto_venta"]),
        "CbteTipo": int(tipo_nc),
        "Concepto": fiscal["concepto"] if fiscal else int(Concepto.PRODUCTOS),
        "DocTipo": int(original.get("doc_tipo") or TipoDoc.CONSUMIDOR_FINAL),
        "DocNro": int(original.get("doc_nro") or 0),
        "CbteFch": int(fecha_nc.strftime("%Y%m%d")),
        "ImpTotal": float(total),
        "ImpTotConc": 0,
        "ImpNeto": float(total),
        "ImpOpEx": 0,
        "ImpIVA": 0,
        "ImpTrib": 0,
        "MonId": "PES",
        "MonCotiz": 1,
        # Misma regla R1 que en la emisión: sin documento, la condición es 5.
        "CondicionIVAReceptorId": fiscal["condicion_iva_receptor"] if fiscal else int(
            CondicionIVA.CONSUMIDOR_FINAL
            if int(original.get("doc_tipo") or 99) == int(TipoDoc.CONSUMIDOR_FINAL)
            else CondicionIVA.RESPONSABLE_INSCRIPTO),
        "CbtesAsoc": [{
            "Tipo": int(tipo_original),
            "PtoVta": int(original["punto_venta"]),
            "Nro": int(original["nro"]),
        }],
    }
    if tipo_nc is not TipoComprobante.NOTA_CREDITO_C:
        raise NotImplementedError(
            "Sólo está implementada la nota de crédito C (monotributo). Para A/B falta el desglose "
            "de IVA — fallar acá es preferible a emitir una NC con importes mal discriminados.")
    if fiscal and fiscal["concepto"] != Concepto.PRODUCTOS:
        for clave, campo_arca, _ in _FECHAS_SERVICIO:
            valor = (vto_pago_nota_credito(fiscal, fecha_nc=fecha_nc) if clave == "fch_vto_pago"
                     else date.fromisoformat(fiscal[clave]))
            payload[campo_arca] = int(valor.strftime("%Y%m%d"))
    if fiscal and fiscal.get("ambiente"):
        payload["ambiente"] = fiscal["ambiente"]         # la emisión lo compara con el suyo y lo saca
    return payload


TEMPLATE_NOTA_CREDITO_POR_TIPO = {TipoComprobante.NOTA_CREDITO_C.value: "credit-note-c"}


def armar_params_pdf_nota_credito(original: dict, *, numero: int, cae: str, cae_vto: date,
                                  fecha_emision: date) -> dict:
    """Params del template `credit-note-c` de AfipSDK, para el PDF de la NC que anula `original`.

    **Por qué clonar en vez de reconstruir.** `armar_payload_nota_credito` (arriba) ya estableció que
    la NC neutraliza SIEMPRE el importe TOTAL de `original` — no hay NC parcial en este producto. Eso
    significa que el PDF de la NC es **idéntico** al de la factura original en todo lo que no cambia
    con la anulación: mismos ítems, mismo receptor, mismo emisor, mismos totales. Lo único que cambia
    es el número de comprobante, la fecha, el CAE y el template (`invoice-c` → `credit-note-c`), más
    lo que sólo lleva la nota: el motivo (obligatorio) y la factura que anula.
    Reconstruir esos campos desde cero —sin un `BorradorFactura` vivo, sólo con lo que persiste
    `afip_comprobantes`— duplicaría `armar_params_pdf` con una fuente de datos más pobre; clonar el
    `params` YA verificado de la factura original es la fuente de verdad correcta.

    Verificado contra la doc real de AfipSDK (`docs.afipsdk.com/.../nota-de-credito-c`, 2026-08-04):
    el template `credit-note-c` exige el MISMO `items` que `invoice-c` — no hay una versión "sin
    itemizar". Por eso `original["params_pdf_json"]` (persistido en `_generar_pdf_sync` desde
    2026-08-04) es imprescindible, no un nice-to-have.

    Levanta `ValueError` si `original` no tiene `params_pdf_json` — comprobantes emitidos ANTES de
    esta migración no lo tienen, y no hay forma de reconstruirlo (los ítems no se guardaban en
    ningún otro lado). El caller decide qué hacer con eso (en `AnulacionWorkflow`, fallar BLANDO:
    la NC ya tiene CAE, el PDF es un adjunto, no el comprobante fiscal en sí).
    """
    base = original.get("params_pdf_json")
    if not base:
        raise ValueError(
            "el comprobante original no tiene params_pdf_json (se emitió antes de la migración "
            "2026-08-04) — no se puede reconstruir el PDF de la nota de crédito")
    punto_venta, nro = int(original["punto_venta"]), int(original["nro"])
    params = {
        **base,
        "voucher_number": numero,
        "issue_date": fecha_emision.strftime("%d/%m/%Y"),
        "cae": cae,
        "cae_due_date": cae_vto.strftime("%d/%m/%Y"),
        # Obligatorio sólo en la nota de crédito: sin él, el template contesta 400 y no hay PDF.
        "credit_note_reason": f"Anulación de la factura N° {punto_venta:05d}-{nro:08d}",
        # Qué factura anula: lo mismo que fue a ARCA en `CbtesAsoc`.
        "associated_vouchers": [{
            "voucher_type": int(original["tipo_cbte"]),
            "point_of_sale": punto_venta,
            "voucher_number": nro,
        }],
    }
    fiscal = original.get("fiscal")
    vto = vto_pago_nota_credito(fiscal, fecha_nc=fecha_emision) if fiscal else None
    if vto:
        params["payment_due_date"] = _ddmmyyyy(vto)  # el mismo que fue a ARCA
    return params


def fecha_valida_para_afip(fecha: date, *, hoy: date) -> bool:
    """R4 expuesta como predicado, para que la UI pueda deshabilitar fechas antes de que el usuario tipee."""
    return abs((fecha - hoy).days) <= MARGEN_DIAS_FECHA_COMPROBANTE


def rango_fechas_permitido(hoy: date) -> tuple[date, date]:
    delta = timedelta(days=MARGEN_DIAS_FECHA_COMPROBANTE)
    return hoy - delta, hoy + delta


# E1.118: cuánto tiempo una factura igual hace que se pregunte antes de emitir otra.
VENTANA_REPETIDA = timedelta(hours=12)
VENTANA_REPETIDA_SIN_DOCUMENTO = timedelta(minutes=15)     # consumidor final: se repite mucho más


def motivo_factura_repetida(punto_venta: int, nro: int) -> str:
    return (f"Ya emitiste una factura igual (mismo cliente e importe): la {punto_venta:05d}-{nro:08d}. "
            "Si es otra venta, emití otra igual; si era la misma, cancelá ésta.")


_SI_ES_OTRA = "Si ésta es otra venta, emitila; si es la misma, cancelá ésta."


def _nombrar(f: dict, cuit: str | None = None) -> str:
    return (f"la {f['punto_venta']:05d}-{f['nro']:08d}"
            + (f" del {f['fecha_emision']:%d/%m/%Y}" if f.get("fecha_emision") else "")
            + (f", por ${f['total']}" if f.get("total") else "")
            + (f" a {f['receptor_nombre']}" if f.get("receptor_nombre") else "")
            + (f", con el CUIT {f['cuit']}" if cuit and f.get("cuit") not in (None, cuit) else ""))


def motivo_puede_ser_la_misma(recuperadas: list[dict], familia: list[dict], igual: dict | None, cuit: str,
                              parecidas: list[dict] = ()) -> str:
    """La pregunta antes de emitir, cuando ésta puede ser la misma venta que otra ya facturada."""
    partes = ["Todavía no emitimos ésta."]
    for facturas, que in ((recuperadas, "Había salido y ARCA no nos lo había confirmado"),
                          (familia, "Ya tiene factura el presupuesto que se corrigió"),
                          ([igual] if igual else [], "Ya emitiste una igual"),
                          (parecidas[:5], "Mientras ésta esperaba salió otra parecida")):
        if facturas:
            partes.append(f"{que}: {'; '.join(_nombrar(f, cuit) for f in reversed(facturas))}.")
    if len(parecidas) > 5:
        partes.append("Hay más: fijate en Mis comprobantes.")
    return " ".join([*partes, _SI_ES_OTRA])


def motivo_sin_respuesta(pedidos: list[dict]) -> str:
    """La pregunta cuando ARCA ya no contesta por una factura que quedó en duda."""
    return ("Todavía no emitimos ésta. Quedó en duda y ARCA ya no nos deja consultarla: "
            f"{'; '.join(_nombrar(p) for p in pedidos)}. Fijate en la página de ARCA si salió. {_SI_ES_OTRA}")


def arca_lo_rechazo(mensaje: str) -> bool:
    """¿Contestó ARCA que no tiene o no deja ver ese comprobante, y no es que falló el servicio?"""
    return re.search(r": \((\d{5}|602)\) ", mensaje) is not None


# Lo que antepone el gateway cuando falla al pedir el último número; detrás va lo que llegó.
_PEDIDO_DEL_NUMERO = "no se pudo obtener el último comprobante: "
# El código cuenta sólo si abre el mensaje de ARCA: en otro lado, es parte de una página de error.
_RECHAZO_DE_ARCA = re.compile(r"\((?:\d{5}|600|601)\) [^\r\n]+")
# Con éstos consta que la falla es de ARCA y no del pedido.
_ARCA_CAIDA = re.compile(r"\((?:500|501|502)\)")


def motivo_de_no_iniciada(tipo: str | None, detalle: str) -> str:
    """No se llegó a pedir el comprobante. Dice de quién es la falla, y sólo culpa a ARCA cuando consta.

    `tipo` None es que no hubo error de la activity: se agotó el tiempo."""
    if tipo == "SinCertificado":
        return "Tu cuenta de ARCA ya no está vinculada y no se emitió nada. Para emitir, volvé a vincularla."
    if tipo == "ErrorAfip" and detalle.startswith(_PEDIDO_DEL_NUMERO):
        mensaje = detalle.removeprefix(_PEDIDO_DEL_NUMERO)
        if _ARCA_CAIDA.match(mensaje) or "Los servidores de ARCA están congestionados" in mensaje:
            return ("ARCA no está respondiendo. Es un problema de su servicio, no de Odobi ni de tu factura. "
                    "No se emitió nada. Puede tardar horas en volver.")
        if rechazo := _RECHAZO_DE_ARCA.match(mensaje):
            return f"ARCA no aceptó el pedido y no se emitió nada: {rechazo[0].rstrip('. ')}."
    elif tipo is not None:
        return ("Tuvimos un problema nuestro y no llegamos a pedirle nada a ARCA: no se emitió nada. "
                "Probá de nuevo en unos minutos.")
    return ("No pudimos comunicarnos con ARCA y no se emitió nada. No es por los datos de tu factura. "
            "El servicio puede tardar horas en volver.")


def motivo_otro_ambiente(ambiente: str) -> str:
    """Se confirmó viendo un ambiente y la cuenta está en otro. Dice qué pasa si se confirma ahora."""
    if ambiente == "prod":
        return ("No se emitió nada: tu cuenta de ARCA está en producción. Si confirmás ahora, sale una factura real "
                "a tu nombre.")
    return ("No se emitió nada: tu cuenta de ARCA está en homologación. Si confirmás ahora, sale una factura de "
            "prueba, sin efecto fiscal.")


def motivo_de_no_emision(activity_type: str, tipo: str | None, detalle: str, *,
                         comprobante: str, repetir: str) -> tuple[str, str]:
    """Código y texto de por qué no se emitió. `rechazo_afip` es sólo lo que ARCA rechazó."""
    if tipo == "RechazoAfip":
        return "rechazo_afip", f"ARCA rechazó {comprobante}: {detalle}"
    if tipo == "FacturaRecuperada":
        return "factura_recuperada", (
            f"No emitimos otra: la factura {detalle}, con el mismo documento e importe, ya había salido "
            "y la agregamos a tus comprobantes. Si igual querés otra, cargala de nuevo y confirmá que es otra venta.")
    if tipo == "FacturaRecuperadaDistinta":
        return "factura_recuperada", (
            f"No emitimos ésta: de este mismo pedido ya había salido la factura {detalle}, y la agregamos a tus "
            "comprobantes. Si no es la que querías, anulala desde ahí y volvé a facturar.")
    if tipo == "FacturaYaAnulada":
        return "factura_recuperada", (
            f"No emitimos ésta: de este mismo pedido ya había salido la factura {detalle}, y después se anuló. "
            "Para emitir otra, volvé a facturar desde el principio.")
    if tipo == "ComprobantePorRevisar":
        return "comprobante_por_revisar", (
            f"No emitimos {comprobante} porque no pudimos asegurar que no exista ya: {detalle}. "
            "Fijate en ARCA antes de seguir.")
    if activity_type == "reservar_numero_comprobante":
        return "emision_no_iniciada", motivo_de_no_iniciada(tipo, detalle)
    if activity_type == "buscar_emision_registrada":
        return "emision_sin_confirmar", (f"No pudimos confirmar si {comprobante} salió. Antes de cargarla de "
                                         "nuevo, fijate si está en tus comprobantes.")
    return "emision_sin_confirmar", (f"ARCA no nos confirmó {comprobante}. {repetir}: si ya salió, la "
                                     "recuperamos y no se emite otra.")
