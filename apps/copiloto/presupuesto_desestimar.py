"""Desestimar un presupuesto cierra también su factura en borrador. Lo usan la pantalla y el chat."""
from __future__ import annotations

import asyncio
from typing import Awaitable, Callable

from fastapi import HTTPException

from afip_factura_workflow import MOTIVO_CODIGO_YA_EMITIDA
from log_estructurado import log_error
from presupuesto_store import CODIGOS_EN_DUDA, DESESTIMADO, PENDIENTE, PresupuestoFacturado

# Menos que los 20 s que espera la app: sin nadie que atienda el flujo, la cancelación no contesta nunca.
ESPERA_CANCELAR_SEG = 10

# Con cualquier otro código la factura terminó y es seguro que no salió.
_TRABAN = {MOTIVO_CODIGO_YA_EMITIDA: PresupuestoFacturado.MOTIVO,
           **dict.fromkeys(CODIGOS_EN_DUDA, PresupuestoFacturado.EN_DUDA)}


async def desestimar(store, cancelar_factura: Callable[[str, str], Awaitable[dict]] | None,
                     cliente_id: str, presupuesto_id: int) -> dict | None:
    """Cancela el borrador y recién después cambia el estado: si la factura ya se está emitiendo o no se
    sabe si salió, no se desestima (`PresupuestoFacturado`), y si no se pudo cancelar tampoco.

    Se cancela otra vez al final por si «Facturar», desde otro lado, abrió un borrador en el medio. Si esa
    falla, también se contesta el error aunque el estado ya cambió: repetir es inocuo y termina de cerrarlo."""
    presupuesto = await asyncio.to_thread(store.detalle, presupuesto_id)
    if presupuesto is None:
        return None
    estado = presupuesto["estado"] or PENDIENTE
    traba = await _cerrar_borrador(store, cancelar_factura, cliente_id, presupuesto)
    if estado == DESESTIMADO:             # repetir no es un conflicto, salvo que su factura haya salido igual
        traba = PresupuestoFacturado.YA_QUEDO if traba == PresupuestoFacturado.MOTIVO else None
    if traba:
        raise PresupuestoFacturado(estado, DESESTIMADO, traba)
    desestimado = await asyncio.to_thread(store.cambiar_estado, presupuesto_id, DESESTIMADO)
    if desestimado is None or estado == DESESTIMADO:
        return desestimado                # ya lo estaba: «Facturar» no abre nada sobre uno no tomado
    extra = {"presupuesto_id": presupuesto_id, "residuo": "desestimado_y_sin_cerrar"}
    try:
        traba = await _cerrar_borrador(store, cancelar_factura, cliente_id, desestimado)
    except HTTPException as exc:
        log_error(exc, workflow="desestimar_presupuesto", cliente_id=cliente_id, extra=extra)
        raise
    if traba:
        exc = PresupuestoFacturado(DESESTIMADO, DESESTIMADO, PresupuestoFacturado.YA_QUEDO)
        log_error(exc, workflow="desestimar_presupuesto", cliente_id=cliente_id,
                  extra={**extra, "residuo": "desestimado_y_emitiendo"})
        raise exc
    return desestimado


async def _cerrar_borrador(store, cancelar_factura, cliente_id: str, presupuesto: dict) -> str | None:
    """`None` si no queda factura que pueda salir; si no, el motivo para la persona."""
    if cancelar_factura is None or presupuesto["facturado"]:
        return None                       # con factura vigente contesta `cambiar_estado`
    # Sin borrador atado igual puede haber uno: «Facturar» lo abre y lo ata después. El nombre se calcula.
    factura_id = presupuesto["factura_id"] or await asyncio.to_thread(store.proxima_factura_id, presupuesto["id"])
    try:
        resultado = await asyncio.wait_for(cancelar_factura(cliente_id, factura_id), ESPERA_CANCELAR_SEG)
    except (TimeoutError, asyncio.TimeoutError) as exc:
        raise HTTPException(503, detail="no se pudo cancelar la factura: reintentá en unos segundos") from exc
    except HTTPException as exc:
        if exc.status_code != 404:
            raise
        return None                       # no hay borrador que cerrar
    if resultado.get("aceptado"):
        return None
    return _TRABAN.get(resultado.get("motivo_codigo"))
