"""Genera el Google Doc del presupuesto.

Aislado de FastAPI y de Temporal a propósito: se testea con un gateway falso, sin red.

**El Doc es una PROYECCIÓN, no la fuente de verdad.** Si Google falla, si el emprendedor no tiene
`googledocs` conectado, o si borra el documento después, el presupuesto sigue completo en Postgres y
el botón Facturar sigue funcionando. Por eso nada de acá puede hacer fallar la creación — el caller
loguea y sigue.

Shapes verificados contra la API real el 2026-07-21 (spike con el gateway de producción):

    GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN(title, markdown_text)
      -> {"successful": true, "data": {"documentId": "1HsL…", "display_url": "https://…/edit", …}}

⚠️ El link se llama **`display_url`**, NO `webViewLink` ni `url`. Escribirlo de memoria por analogía
con Drive guarda `None` en silencio y el botón "Ver en Google Docs" no aparece nunca — sin error y
sin log. El `documentId` es **camelCase**, dentro de `data`.
"""
from __future__ import annotations

import re
from dataclasses import dataclass

from importes import plata

SLUG_CREAR_DOC = "GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN"
# Lo que se puede reescribir. Cualquier otra cosa sale tal como vino.
_NUMERO = re.compile(r"-?\d+(\.\d+)?")


@dataclass(frozen=True)
class ResultadoDoc:
    doc_id: str | None = None
    doc_link: str | None = None
    motivo: str | None = None

    def como_dict(self) -> dict:
        return {"doc_id": self.doc_id, "doc_link": self.doc_link, "motivo": self.motivo}


def titulo_del_doc(presupuesto: dict) -> str:
    """Nombre del archivo en el Drive del usuario. Lleva el número y el cliente porque es lo que él va
    a buscar cuando lo abra desde Drive, no desde la app."""
    receptor = (presupuesto.get("receptor") or {}).get("nombre") or "Sin cliente"
    return f"Presupuesto N° {presupuesto.get('numero')} — {receptor}"


def markdown_del_presupuesto(presupuesto: dict, *, perfil_negocio: dict | None = None) -> str:
    """El cuerpo del Doc, en markdown.

    Sale ENTERO de los datos guardados: nada lo redacta un LLM. Un texto generado envejecería respecto
    de la fila (cambia el total y el documento sigue diciendo lo viejo), y encima costaría tokens en
    cada presupuesto.
    """
    perfil = perfil_negocio or {}
    encabezado = perfil.get("nombre_comercial") or ""
    receptor = presupuesto.get("receptor") or {}
    lineas = []
    if encabezado:
        lineas.append(f"# {encabezado}")
    lineas.append(f"## Presupuesto N° {presupuesto.get('numero')}")
    lineas.append("")
    if presupuesto.get("concepto"):
        lineas.append(f"**Concepto:** {presupuesto['concepto']}")
    lineas.append(f"**Cliente:** {receptor.get('nombre') or '-'}")
    if receptor.get("doc_nro"):
        lineas.append(f"**Documento:** {receptor.get('doc_nro')}")
    if receptor.get("domicilio"):
        lineas.append(f"**Domicilio:** {receptor['domicilio']}")
    lineas.append("")
    lineas.append("### Detalle")
    moneda = presupuesto.get("moneda") or "ARS"
    simbolo = "$" if moneda == "ARS" else f"{moneda} "
    for it in presupuesto.get("items") or []:
        subtotal = _subtotal(it)
        lineas.append(f"- {it.get('descripcion')} — {_cantidad(it.get('cantidad'))} × "
                      f"{_importe(it.get('precio_unitario'), simbolo)} = "
                      f"{_importe(subtotal, simbolo) if subtotal else ''}")
    lineas.append("")
    lineas.append(f"### Total: {_importe(presupuesto.get('total'), simbolo)}")
    if perfil.get("horario_atencion"):
        lineas.append("")
        lineas.append(f"_Horario de atención: {perfil['horario_atencion']}_")
    return "\n".join(lineas)


def _subtotal(item: dict) -> str:
    from decimal import Decimal
    try:
        return str((Decimal(str(item.get("cantidad", 0)))
                    * Decimal(str(item.get("precio_unitario", 0)))).quantize(Decimal("0.01")))
    except Exception:  # noqa: BLE001 — el subtotal es cosmético; nunca romper el documento por él
        return ""


def _partes(valor) -> tuple[str, str] | None:
    """`(entero con puntos de miles, decimales)`, o None si no es un número escrito así."""
    texto = str(valor).strip()
    if not _NUMERO.fullmatch(texto):
        return None
    entero, _, decimales = texto.partition(".")
    return plata(entero)[:-len(",00")].replace("$", ""), decimales


def _importe(valor, simbolo: str) -> str:
    """`"11500.00"` → `"$11.500,00"`. No redondea: un precio con tres decimales los muestra todos (E1.109)."""
    partes = _partes(valor)
    if partes is None:
        return str(valor)
    miles, decimales = partes
    signo = "-" if miles.startswith("-") else ""
    return f"{signo}{simbolo}{miles.lstrip('-')},{decimales:0<2}"


def _cantidad(valor) -> str:
    """`"2.00"` → `"2"`, `"11500.00"` → `"11.500"`: la regla de `formatearCantidad` de `core`."""
    partes = _partes(valor)
    if partes is None:
        return str(valor)
    miles, decimales = partes
    decimales = decimales.rstrip("0")
    return f"{miles},{decimales}" if decimales else miles


def _primer(res, *claves):
    """Saca la primera clave presente de `data`. Existe porque el nombre real (`display_url`) no es el
    que uno adivinaría, y una lista explícita es más honesta que asumir uno solo."""
    data = (res or {}).get("data") if isinstance(res, dict) else None
    if not isinstance(data, dict):
        return None
    for c in claves:
        if data.get(c):
            return str(data[c])
    return None


def generar_doc(gateway, *, user_id: str, presupuesto: dict,
                perfil_negocio: dict | None = None) -> ResultadoDoc:
    """Crea el Doc. `confirmed=True`: el gate HITL de Composio existe para lo que decide el AGENTE por
    su cuenta; acá el usuario pidió explícitamente crear el presupuesto."""
    try:
        res = gateway.execute(
            SLUG_CREAR_DOC, user_id=user_id, confirmed=True,
            arguments={"title": titulo_del_doc(presupuesto),
                       "markdown_text": markdown_del_presupuesto(
                           presupuesto, perfil_negocio=perfil_negocio)})
    except Exception as exc:  # noqa: BLE001 — sin Docs conectado el presupuesto se crea igual
        return ResultadoDoc(motivo=f"docs_no_disponible: {type(exc).__name__}")
    doc_id = _primer(res, "documentId", "document_id", "id")
    if not doc_id:
        return ResultadoDoc(motivo="docs_sin_document_id")
    # `display_url` primero: es el nombre REAL que devuelve la API (verificado). Los otros son
    # defensa por si cambia, y el armado a mano es el último recurso.
    link = _primer(res, "display_url", "webViewLink", "url") or \
        f"https://docs.google.com/document/d/{doc_id}/edit"
    return ResultadoDoc(doc_id=doc_id, doc_link=link)
