"""Desestimar un presupuesto cierra también su factura en borrador. Lo usan la pantalla y el chat."""
from __future__ import annotations

import asyncio
from typing import Awaitable, Callable

from fastapi import HTTPException

from afip_factura_workflow import MOTIVO_CODIGO_YA_EMITIDA
from log_estructurado import log_error
from presupuesto_store import DESESTIMADO, PENDIENTE, PresupuestoFacturado

# Menos que los 20 s que espera la app: sin nadie que atienda el flujo, la cancelación no contesta nunca.
ESPERA_CANCELAR_SEG = 10


async def desestimar(store, cancelar_factura: Callable[[str, str], Awaitable[dict]] | None,
                     cliente_id: str, presupuesto_id: int) -> dict | None:
    """Cancela el borrador y recién después cambia el estado: si la factura ya se está emitiendo, no se
    desestima (`PresupuestoFacturado`), y si no se pudo cancelar tampoco.

    Se cancela otra vez al final por si «Facturar», desde otro lado, abrió un borrador en el medio."""
    presupuesto = await asyncio.to_thread(store.detalle, presupuesto_id)
    if presupuesto is None:
        return None
    if not await _cerrar_borrador(store, cancelar_factura, cliente_id, presupuesto):
        raise PresupuestoFacturado(presupuesto["estado"] or PENDIENTE, DESESTIMADO)
    desestimado = await asyncio.to_thread(store.cambiar_estado, presupuesto_id, DESESTIMADO)
    if desestimado is None:
        return None
    try:
        cerrado = await _cerrar_borrador(store, cancelar_factura, cliente_id, desestimado)
    except HTTPException as exc:
        # El estado ya cambió y lo que había se canceló arriba: un error acá haría repetir algo ya hecho.
        log_error(exc, workflow="desestimar_presupuesto", cliente_id=cliente_id,
                  extra={"presupuesto_id": presupuesto_id})
        return desestimado
    if not cerrado:
        exc = PresupuestoFacturado(DESESTIMADO, DESESTIMADO)
        log_error(exc, workflow="desestimar_presupuesto", cliente_id=cliente_id,
                  extra={"presupuesto_id": presupuesto_id, "residuo": "desestimado_y_emitiendo"})
        raise exc
    return desestimado


async def _cerrar_borrador(store, cancelar_factura, cliente_id: str, presupuesto: dict) -> bool:
    """`False` sólo si la factura ya se emitió o se está emitiendo."""
    if cancelar_factura is None or presupuesto["facturado"]:
        return True                       # con factura vigente contesta `cambiar_estado`
    # Sin borrador atado igual puede haber uno: «Facturar» lo abre y lo ata después. El nombre se calcula.
    factura_id = presupuesto["factura_id"] or await asyncio.to_thread(store.proxima_factura_id, presupuesto["id"])
    try:
        resultado = await asyncio.wait_for(cancelar_factura(cliente_id, factura_id), ESPERA_CANCELAR_SEG)
    except (TimeoutError, asyncio.TimeoutError) as exc:
        raise HTTPException(503, detail="no se pudo cancelar la factura: reintentá en unos segundos") from exc
    except HTTPException as exc:
        if exc.status_code != 404:
            raise
        return True                       # no hay borrador que cerrar
    return bool(resultado.get("aceptado")) or resultado.get("motivo_codigo") != MOTIVO_CODIGO_YA_EMITIDA
