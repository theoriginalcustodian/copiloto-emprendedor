"""Las tarjetas que la app tiene en pantalla SIN guardar, y cómo corregirlas hablando (E1.167).

La app las manda con cada mensaje de texto (`POST /chat`, campo `tarjetas`). Acá se limpian con lista blanca
y topes, y se arma la herramienta `corregir_tarjeta`, que propone de nuevo y **nunca guarda**.
"""
from __future__ import annotations

import json
import re

from cliente_store import LIMITES as LIMITES_CLIENTE
from gasto_store import CATEGORIAS, LIMITES as LIMITES_GASTO
from backend.agent.observabilidad import log_evento

MAX_TARJETAS = 3
MAX_ITEMS = 50
MAX_IMPORTE_TEXTO = 30
MAX_TEXTO = 200
MAX_CONCEPTO_INGRESO = 500
MAX_DESCRIPCION_ITEM = 2000
MAX_MEDIO = 40
MAX_NOMBRE_INGRESO = 120
MAX_CONTACTO = 120
MAX_CRUDO = 200_000        # caracteres del campo entero; más que eso no se recorre

_ID = re.compile(r"assistant-[0-9]{1,18}")

# Lista blanca: campo -> tope de caracteres. Lo que no está acá no llega al modelo (nunca `renglones`).
_CAMPOS = {
    "gasto_propuesto": {"monto": MAX_IMPORTE_TEXTO, "fecha": 10, "categoria": 40, "origen": 10,
                        **{k: LIMITES_GASTO[k] for k in ("proveedor", "medio_pago", "descripcion")}},
    "ingreso_propuesto": {"monto": MAX_IMPORTE_TEXTO, "fecha": 10, "medio": MAX_MEDIO,
                          "cliente_nombre": MAX_NOMBRE_INGRESO, "concepto": MAX_CONCEPTO_INGRESO,
                          "origen": 10},
    "cliente_propuesto": {"doc_tipo": 3, "condicion_iva": 3, "origen": 10,
                          **{k: LIMITES_CLIENTE[k] for k in
                             ("nombre", "doc_nro", "domicilio", "email", "telefono", "notas")}},
    "presupuesto_propuesto": {"concepto": MAX_TEXTO},
}
_CAMPOS_RECEPTOR = {"nombre": LIMITES_CLIENTE["nombre"], "doc_tipo": 3, "doc_nro": LIMITES_CLIENTE["doc_nro"],
                    "condicion_iva": 3, "domicilio": LIMITES_CLIENTE["domicilio"], "contacto": MAX_CONTACTO}
_CAMPOS_ITEM = {"descripcion": MAX_DESCRIPCION_ITEM, "cantidad": MAX_IMPORTE_TEXTO,
                "precio_unitario": MAX_IMPORTE_TEXTO}
_ENTEROS = ("doc_tipo", "condicion_iva")


def _campos(crudo, permitidos: dict) -> dict:
    """Sólo escalares de la lista blanca, recortados. `None` se conserva (es «sin dato»)."""
    if not isinstance(crudo, dict):
        return {}
    limpio: dict = {}
    for clave, tope in permitidos.items():
        if clave not in crudo:
            continue
        valor = crudo[clave]
        if valor is None:
            limpio[clave] = None
        elif isinstance(valor, bool) or not isinstance(valor, (str, int, float)):
            continue
        elif clave in _ENTEROS:
            texto = str(valor)
            if texto.isascii() and texto.isdigit() and len(texto) <= tope:
                limpio[clave] = int(texto)
        else:
            # Un sustituto suelto (`\ud83d`) rompe al codificar el pedido al modelo.
            limpio[clave] = str(valor).encode("utf-8", "ignore").decode("utf-8")[:tope]
    return limpio


def _se_cortaria(crudo, permitidos: dict) -> bool:
    return isinstance(crudo, dict) and any(isinstance(crudo.get(k), str) and len(crudo[k]) > tope
                                           for k, tope in permitidos.items())


def _datos(kind: str, crudo) -> "tuple[dict, bool]":
    """`(data, solo_a_mano)`. Con algo sobre el tope la tarjeta viaja igual, recortada y marcada: el asistente
    tiene que saber que hay algo sin guardar, pero corregirla reemplazaría la entera por la recortada."""
    datos = _campos(crudo, _CAMPOS[kind])
    cortada = _se_cortaria(crudo, _CAMPOS[kind])
    if kind != "presupuesto_propuesto" or not isinstance(crudo, dict):
        return datos, cortada
    items = crudo.get("items")
    if isinstance(items, list):
        usables = [it for it in items[:MAX_ITEMS] if isinstance(it, dict)]
        cortada = cortada or len(usables) != len(items) or any(_se_cortaria(it, _CAMPOS_ITEM) for it in usables)
        datos["items"] = [_campos(it, _CAMPOS_ITEM) for it in usables]
    receptor = _campos(crudo.get("receptor"), _CAMPOS_RECEPTOR)
    if receptor:
        datos["receptor"] = receptor
    return datos, cortada or _se_cortaria(crudo.get("receptor"), _CAMPOS_RECEPTOR)


def limpiar(crudo) -> list[dict]:
    """`{"total": n, "lista": [{id, kind, data}]}` -> `[{id, kind, data}]` (a lo sumo `MAX_TARJETAS`, las
    últimas). Nunca levanta: lo que no se entiende se ignora y se registra."""
    if crudo is None:
        return []
    try:
        lista = crudo.get("lista") if isinstance(crudo, dict) else None
        if not isinstance(lista, list):
            log_evento("TARJETAS_IGNORADAS", {"motivo": "forma"})
            return []
        if len(json.dumps(crudo, default=str)) > MAX_CRUDO:
            log_evento("TARJETAS_IGNORADAS", {"motivo": "tamaño"})
            return []
        limpias = []
        for tarjeta in lista[-MAX_TARJETAS:]:
            if not isinstance(tarjeta, dict):
                continue
            ident, kind = tarjeta.get("id"), tarjeta.get("kind")
            if not (isinstance(ident, str) and _ID.fullmatch(ident) and isinstance(kind, str) and kind in _CAMPOS):
                continue
            data, solo_a_mano = _datos(kind, tarjeta.get("data"))
            if data:
                limpias.append({"id": ident, "kind": kind, "data": data,
                                **({"solo_a_mano": True} if solo_a_mano else {})})
        if len(limpias) != len(lista):
            log_evento("TARJETAS_RECORTADAS", {"recibidas": len(lista), "usadas": len(limpias)})
        return limpias
    except Exception as exc:  # noqa: BLE001 -- un extra del mensaje nunca puede tumbar el mensaje
        log_evento("TARJETAS_IGNORADAS", {"motivo": type(exc).__name__})
        return []


_TEXTO = {"type": "string"}
CORREGIR_TARJETA_SCHEMA = {"type": "function", "function": {
    "name": "corregir_tarjeta",
    "description": "Corrige una de las tarjetas que el usuario tiene en pantalla SIN guardar. Usala cuando pida "
                   "cambiar un dato («eran 80 mil», «fue ayer», «el proveedor es otro»). Pasá en `cambios` SÓLO "
                   "lo que pidió cambiar. No guarda nada. Para algo nuevo usá la herramienta de registrar.",
    "parameters": {"type": "object", "properties": {
        "id": {"type": "string", "description": "el id de la tarjeta, tal como figura en la lista"},
        "cambios": {"type": "object", "properties": {
            "monto": _TEXTO,
            "fecha_raw": {"type": "string", "description": "la fecha tal como la dijo"},
            "categoria": {"type": "string", "enum": list(CATEGORIAS)},
            "proveedor": _TEXTO, "medio_pago": _TEXTO, "descripcion": _TEXTO,
            "cliente": {"type": "string", "description": "ingreso: quién pagó"},
            "concepto": _TEXTO,
            "nombre": _TEXTO, "tipo_doc": {"type": "string", "enum": ["CUIT", "DNI"]}, "doc_nro": _TEXTO,
            "domicilio": _TEXTO, "email": _TEXTO, "telefono": _TEXTO, "notas": _TEXTO,
            "cliente_nombre": {"type": "string", "description": "presupuesto: a quién"},
            "cliente_documento": _TEXTO, "cliente_tipo_doc": {"type": "string", "enum": ["CUIT", "DNI"]},
            "contacto": _TEXTO,
            "items": {"type": "array", "description": "presupuesto: sólo los renglones que cambian", "items": {
                "type": "object", "properties": {
                    "renglon": {"type": "integer", "description": "número de renglón, desde 1; sin él se agrega"},
                    "quitar": {"type": "boolean"},
                    "descripcion": _TEXTO, "cantidad": _TEXTO, "precio_unitario": _TEXTO}}}},
        }},
    "required": ["id", "cambios"]}}}
