"""`construir_gasto_desde_foto` — traduce la lectura cruda del OCR (`vision.OpenAIVisionOCR`) al
`data` de la card `gasto_propuesto` que consume `packages/core/src/chat/gastoPropuesto.ts`.

🔴 El `monto` SIEMPRE viaja vacío acá — nunca se pre-carga desde el OCR. Es la decisión dura del spike
`spikes/ocr-tickets/RESULT.md` §3: `legible` se midió `true` en TODAS las alucinaciones, así que ningún
campo del modelo es señal suficiente para auto-confirmar un monto. Lo que el modelo leyó viaja aparte
en `monto_sugerido`, que la card ofrece como sugerencia TOCABLE, nunca como valor ya cargado.

`renglones` es lo impreso en el ticket (segunda lectura, puede faltar) y `monto_visto` dice si el total
leído aparece en alguno: `None` si no hay con qué comparar. Ayuda a revisar, no garantiza nada."""
from __future__ import annotations

import re
from datetime import date
from decimal import Decimal

from gasto_store import CATEGORIAS, LIMITES, hoy_del_negocio
from importes import ImporteInvalido, leer_monto

MAX_RENGLONES = 60
MAX_LETRAS_RENGLON = 120

# Un número con lo que venga pegado por `-`, `/` o `:`: así un CUIT, una fecha o una hora no se leen
# como importes sueltos. El `-` inicial (signo) queda afuera.
_TRAMO = re.compile(r"\d[\d.,]*(?:[-/:]\d[\d.,]*)*")
# Las dos escrituras válidas de un importe: (con separador de miles o sin él) y hasta dos decimales.
_CON_COMA = re.compile(r"(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d{1,2})?")
_CON_PUNTO = re.compile(r"(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?")
# 13 dígitos o más seguidos, o agrupados como en una tarjeta (4-4-4-x o 4-6-4/5). Nunca si siguen decimales:
# juntar grupos sueltos se comía importes y números de comprobante.
_NUMERO_LARGO = re.compile(
    r"(?<!\d)(?:\d{13,}|\d{4}(?:[ -]\d{4}){2}(?:[ -]\d{1,4}){1,2}|\d{4}[ -]\d{6}[ -]\d{4,5})(?!\d|[.,]\d)")


def _importes(renglon: str):
    """Todos los números de un renglón que pueden ser plata, probando las dos lecturas de `.` y `,`."""
    for tramo in _TRAMO.findall(renglon):
        tramo = tramo.rstrip(".,")
        if re.match(r"0(?!$|[.,]\d{1,2}$)", tramo):     # comprobante («00012345») o peso («0,500 kg»)
            continue
        if _CON_COMA.fullmatch(tramo):
            yield Decimal(tramo.replace(".", "").replace(",", "."))
        if _CON_PUNTO.fullmatch(tramo):
            yield Decimal(tramo.replace(",", ""))


def _tapar(m: re.Match) -> str:
    digitos = re.sub(r"\D", "", m.group())
    if len(digitos) < 13:
        return m.group()
    return "*" * (len(digitos) - 4) + digitos[-4:]


def _limpios(renglones) -> list[str]:
    """Sólo texto, en una línea y sin caracteres no imprimibles (un nulo o un sustituto suelto rompen
    la base o la respuesta)."""
    if not isinstance(renglones, list):
        return []
    limpios = ("".join(c for c in " ".join(r.split()) if c.isprintable())
               for r in renglones if isinstance(r, str))
    return [r for r in limpios if r]


def _fecha_leida(valor) -> str | None:
    """La fecha que leyó el OCR, o `None` si no leyó una fecha ISO válida. El prompt le pide al modelo
    YYYY-MM-DD directo; sólo hay que blindarse de que mienta el formato."""
    if not isinstance(valor, str):
        return None       # formato inventado por el modelo: no se leyó fecha, y `fecha_leida` lo dice
    try:
        return date.fromisoformat(valor.strip()).isoformat()
    except ValueError:
        return None       # formato inventado por el modelo: no se leyó fecha, y `fecha_leida` lo dice


def _monto_leido(valor) -> str | None:
    """`monto_sugerido`: el número que leyó el modelo, formateado a 2 decimales — o `None` si no leyó
    nada / leyó basura. Nunca lanza: un monto ilegible no puede tumbar el endpoint."""
    if valor is None:
        return None
    try:
        return str(leer_monto(valor, "monto"))
    except ImporteInvalido:
        return None       # el modelo leyó basura donde iba el monto -> None, no un 500 del endpoint


def _texto(valor, limite: int | None = None) -> str | None:
    if not isinstance(valor, str):
        return None
    v = valor.strip()
    if not v:
        return None
    return v[:limite] if limite else v


def construir_gasto_desde_foto(extraido: dict, *, renglones: list[str] | None = None, ahora=None) -> dict:
    """`extraido` = el dict crudo de `OpenAIVisionOCR.leer_ticket` (monto/evidencia_monto/fecha/
    proveedor/categoria/legible, cualquiera puede faltar o venir sucio). Devuelve el `data` de
    `Artifact(kind='gasto_propuesto')` — mismas claves que la voz (`_run_registrar_gasto`), con
    `monto` vacío + `monto_sugerido` poblado y `origen='foto'`."""
    categoria = str(extraido.get("categoria") or "").strip().lower()
    if categoria not in CATEGORIAS:
        categoria = "otros"          # el modelo inventó/no supo un rubro: cae en otros, no falla
    sugerido = _monto_leido(extraido.get("monto"))
    fecha = _fecha_leida(extraido.get("fecha"))
    leidos = _limpios(renglones)
    visto = None                     # el cruce va ANTES de tapar y de cortar
    if leidos and sugerido is not None:
        total = Decimal(sugerido)
        visto = any(total in _importes(r) for r in leidos)
    return {
        "monto": "",                 # 🔴 nunca se pre-carga — ver docstring del módulo
        "monto_sugerido": sugerido,
        "monto_visto": visto,
        "renglones": [_NUMERO_LARGO.sub(_tapar, r)[:MAX_LETRAS_RENGLON] for r in leidos[:MAX_RENGLONES]],
        "fecha": fecha or hoy_del_negocio(ahora).isoformat(),
        "fecha_leida": fecha is not None,     # False: la de arriba es la de hoy, no la del ticket
        "categoria": categoria,
        "proveedor": _texto(extraido.get("proveedor"), LIMITES["proveedor"]),
        "medio_pago": None,          # una foto de ticket no dice el medio de pago; nunca se infiere
        "descripcion": _texto(extraido.get("evidencia_monto"), LIMITES["descripcion"]),
        "origen": "foto",
    }
