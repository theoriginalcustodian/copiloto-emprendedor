"""`AnulacionWorkflow` — anula una factura emitiendo la nota de crédito que la neutraliza.

**"Anular" es una palabra peligrosa acá.** Fiscalmente una factura autorizada por AFIP no se borra ni
se cancela: se neutraliza emitiendo OTRO comprobante —una nota de crédito— asociado al original. El
competidor le dice al usuario "cancelala", que sugiere una reversibilidad que no existe. La UI tiene
que decir que se va a emitir una nota de crédito, porque eso es lo que va a pasar.

Mismo gate HITL que la emisión: anular es tan irreversible como facturar.
"""
from __future__ import annotations

import asyncio
from datetime import date, timedelta

from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError, ApplicationError

with workflow.unsafe.imports_passed_through():
    from gasto_store import hoy_del_negocio
    from afip_rules import (
        TEMPLATE_NOTA_CREDITO_POR_TIPO,
        TipoComprobante,
        armar_params_pdf_nota_credito,
        armar_payload_nota_credito,
        tipo_nota_credito,
        validar_anulacion,
    )

# La misma ventana que el borrador de factura: una anulación sin confirmar no queda abierta para siempre.
VENTANA_VIDA_ANULACION = timedelta(hours=24)
MOTIVO_ANULACION_VENCIDA = ("La anulación venció sin confirmarse y no se emitió nada. "
                            "Si querés anular, empezala de nuevo.")
TIMEOUT_EMISION = timedelta(minutes=3)
# Latido de las activities LARGAS (item #12). 60 s con latido cada 20 s deja margen para dos
# latidos perdidos. Sin esto, una caída del worker recién se detecta al vencer el
# start_to_close (3 min la emisión, 10 el alta): minutos de alguien esperando sin saber.
HEARTBEAT_TIMEOUT = timedelta(seconds=60)
TIMEOUT_CORTO = timedelta(seconds=60)
REINTENTO_EMISION = RetryPolicy(maximum_attempts=3,
                                non_retryable_error_types=["RechazoAfip", "SinCertificado"])
REINTENTO_LECTURA = RetryPolicy(maximum_attempts=3)


def _por_que_no_salio(activity_type: str, causa: ApplicationError | None) -> tuple[str, str]:
    tipo = causa.type if causa else None
    if tipo == "RechazoAfip":
        return "rechazo_afip", f"ARCA rechazó la nota de crédito: {causa.message}"
    if tipo == "ComprobantePorRevisar":
        return "comprobante_por_revisar", (
            f"No emitimos la nota de crédito porque no pudimos asegurar que no exista ya: "
            f"{causa.message}. Fijate en ARCA antes de seguir.")
    if activity_type == "reservar_numero_comprobante":
        return "emision_no_iniciada", ("No pudimos conectarnos con ARCA y no se emitió nada. "
                                       "Probá de nuevo en unos minutos.")
    return "emision_sin_confirmar", (
        "ARCA no nos confirmó la nota de crédito. Probá de nuevo: si ya salió, la recuperamos y no "
        "se emite otra.")


@workflow.defn
class AnulacionWorkflow:
    def __init__(self) -> None:
        self._paso = "iniciado"
        self._original: dict | None = None
        self._errores: list[dict] = []
        self._confirmado = False
        self._cancelado = False
        self._resultado: dict | None = None
        self._motivo: str | None = None
        self._marcada = False

    @workflow.query
    def estado(self) -> dict:
        return {
            "paso": self._paso,
            "original": self._original,
            "errores": list(self._errores),
            "resultado": self._resultado,
            "motivo": self._motivo,
            "terminado": self._paso in ("anulada", "fallida", "cancelada"),
            # ¿La factura original quedó marcada en NUESTRO libro? Es información distinta de "se
            # anuló": la anulación la define el CAE de la nota de crédito ante AFIP, no nuestra base.
            # Se expone para que la UI —y mañana el agente de sanación— puedan ver la inconsistencia
            # en vez de descubrirla cuando el listado muestre como vigente una factura ya neutralizada.
            "marcada": self._marcada,
        }

    @workflow.signal
    def confirmar(self) -> None:
        if self._paso == "esperando_confirmacion":
            self._confirmado = True

    @workflow.update(name="confirmar")
    async def confirmar_ahora(self) -> dict:
        """La misma confirmación, devolviendo si se tomó. Mismo motivo que en `FacturaWorkflow`:
        el signal contestaba `200 {"ok": true}` incluso cuando el workflow no estaba en el gate —
        por ejemplo si la validación ya lo había dejado en `fallida`— y el cliente creía haber
        autorizado una anulación que nunca iba a ocurrir."""
        if self._confirmado:
            return {"aceptado": True, "motivo": None, "motivo_codigo": None}
        # Recién abierta, el `run` todavía está leyendo la factura: se espera esa lectura en vez de
        # contestar «fuera de gate» a quien ya eligió anular.
        if self._paso == "iniciado" and workflow.patched("confirmar-espera-la-busqueda"):
            await workflow.wait_condition(lambda: self._paso != "iniciado")
        self.confirmar()
        if self._confirmado:
            return {"aceptado": True, "motivo": None, "motivo_codigo": None}
        return {"aceptado": False,
                "motivo": self._motivo or f"la anulación ya no está esperando confirmación ({self._paso})",
                "motivo_codigo": "fuera_de_gate"}

    @workflow.signal
    def cancelar(self) -> None:
        self._cancelado = True

    def _fallar(self, codigo: str, mensaje: str) -> dict:
        self._errores = [{"codigo": codigo, "campo": "comprobante", "mensaje": mensaje}]
        self._motivo = mensaje
        self._paso = "fallida"
        return self.estado()

    @workflow.run
    async def run(self, cliente_id: str, cuit: str, tipo_cbte: int, punto_venta: int,
                  nro: int, idem_key: str) -> dict:
        try:
            self._original = await workflow.execute_activity(
                "buscar_comprobante", args=[cliente_id, cuit, tipo_cbte, punto_venta, nro],
                start_to_close_timeout=TIMEOUT_CORTO, retry_policy=REINTENTO_LECTURA)
        except ActivityError:
            # No se traga: la anulación termina en `fallida` con código y texto para el usuario.
            return self._fallar("datos_fiscales_no_disponibles",
                                "No pudimos leer la factura, así que no emitimos la nota de crédito. "
                                "Probá de nuevo en unos minutos.")

        errores = validar_anulacion(self._original)
        if errores:
            self._errores = [{"codigo": e.codigo, "campo": e.campo, "mensaje": e.mensaje}
                             for e in errores]
            self._paso = "fallida"
            self._motivo = errores[0].mensaje
            return self.estado()

        self._paso = "esperando_confirmacion"
        if workflow.patched("ventana-de-vida-anulacion"):
            try:
                await workflow.wait_condition(lambda: self._confirmado or self._cancelado,
                                              timeout=VENTANA_VIDA_ANULACION)
            except asyncio.TimeoutError:
                self._paso = "cancelada"
                self._motivo = MOTIVO_ANULACION_VENCIDA
                return self.estado()
        else:
            await workflow.wait_condition(lambda: self._confirmado or self._cancelado)
        if self._cancelado:
            self._paso = "cancelada"
            return self.estado()

        # Anulación abierta antes de leer los datos fiscales: emitirla repetiría el error. El orden
        # importa: una anulación nueva trae la clave y no llega a llamar a `patched`.
        if "fiscal" not in self._original and workflow.patched(
                "nc-con-datos-fiscales-del-original"):
            self._motivo = ("Esta anulación quedó abierta desde antes de una actualización. "
                            "Empezala de nuevo.")
            self._errores = [{"codigo": "anulacion_desactualizada", "campo": "comprobante",
                              "mensaje": self._motivo}]
            self._paso = "fallida"
            return self.estado()

        self._paso = "emitiendo_nota_credito"
        # El día de Argentina: en UTC, después de las 21 la NC salía con fecha de mañana. Sin `patched`
        # porque sólo cambia argumentos, no decide ningún paso. Límite aceptado: una anulación que
        # está emitiendo durante una publicación nocturna puede dejar el PDF un día antes que ARCA.
        hoy = hoy_del_negocio(workflow.now())
        payload = armar_payload_nota_credito(self._original, hoy=hoy)

        try:
            # El número de la NC lo reserva el WORKFLOW, por el mismo mecanismo que `FacturaWorkflow`
            # (F1.5, issue #1004). Sin esto la activity recalculaba `ultimo_autorizado + 1` en cada
            # reintento: si AFIP autorizó la NC 7 y la respuesta se perdió, el reintento preguntaba por
            # la 8 —«no existe»— y **emitía la 8**: dos notas de crédito por una sola anulación, con el
            # fisco acreditando el doble. Temporal guarda el número en el event history, así que el
            # reintento interroga el MISMO que intentó y el check-before-act de `_emitir_sync` puede
            # detectar la autorización perdida (ver su docstring).
            #
            # El patch cubre las DOS llamadas, no sólo la reserva: agregar el argumento a
            # `emitir_comprobante` cambia el `ScheduleActivityTask` y rompería por no-determinismo a
            # las anulaciones en vuelo que todavía no llegaron a emitir.
            if workflow.patched("reservar-nro-nc-antes-de-emitir"):
                nro_reservado = await workflow.execute_activity(
                    "reservar_numero_comprobante",
                    args=[cliente_id, cuit, int(payload["PtoVta"]), int(payload["CbteTipo"])],
                    start_to_close_timeout=TIMEOUT_CORTO, retry_policy=REINTENTO_LECTURA)
                nc = await workflow.execute_activity(
                    "emitir_comprobante",
                    args=[cliente_id, cuit, payload, idem_key, workflow.info().workflow_id,
                          "", nro_reservado],
                    start_to_close_timeout=TIMEOUT_EMISION, retry_policy=REINTENTO_EMISION,
                    heartbeat_timeout=HEARTBEAT_TIMEOUT)
            else:
                nc = await workflow.execute_activity(
                    "emitir_comprobante",
                    args=[cliente_id, cuit, payload, idem_key, workflow.info().workflow_id],
                    start_to_close_timeout=TIMEOUT_EMISION, retry_policy=REINTENTO_EMISION,
                    heartbeat_timeout=HEARTBEAT_TIMEOUT)
        except ActivityError as exc:
            # No se traga: la anulación termina en `fallida` con el código y el texto de esa causa.
            causa = exc.cause if isinstance(exc.cause, ApplicationError) else None
            return self._fallar(*_por_que_no_salio(exc.activity_type, causa))

        self._resultado = nc

        # ⚠️ El PDF de la NC NO puede tumbar la anulación: la NC ya tiene CAE, existe ante AFIP.
        # Mismo criterio de "éxito con advertencia" que `FacturaWorkflow`. Fail-soft explícito si el
        # comprobante original se emitió ANTES de la migración 2026-08-04 (sin `params_pdf_json`) —
        # ver el docstring de `armar_params_pdf_nota_credito`.
        try:
            tipo_nc = tipo_nota_credito(TipoComprobante(int(self._original["tipo_cbte"])))
            params_pdf = armar_params_pdf_nota_credito(
                self._original, numero=int(nc["nro"]), cae=str(nc["cae"]),
                cae_vto=date.fromisoformat(nc["cae_vto"]) if nc.get("cae_vto") else hoy,
                fecha_emision=hoy)
            await workflow.execute_activity(
                "generar_pdf_comprobante",
                args=[cliente_id, cuit, TEMPLATE_NOTA_CREDITO_POR_TIPO.get(tipo_nc, "credit-note-c"),
                      params_pdf, int(nc["nro"]), int(tipo_nc), punto_venta],
                start_to_close_timeout=TIMEOUT_CORTO, retry_policy=REINTENTO_LECTURA)
        except Exception as exc:  # noqa: BLE001
            workflow.logger.error("la NC %s se emitió pero su PDF no se pudo generar: %s",
                                  nc.get("nro"), exc)

        # La factura original queda marcada como anulada, con el puntero a la NC que la neutralizó.
        # Se hace DESPUÉS de que la NC tenga CAE: marcarla antes dejaría una factura "anulada" sin
        # nota de crédito que la respalde si la emisión fallara.
        #
        # ⚠️ Y va dentro de un `try` porque a esta altura la anulación YA OCURRIÓ: hay una nota de
        # crédito con CAE ante AFIP. Sin el `try`, agotar los reintentos de este marcado —una base
        # momentáneamente caída alcanza— hacía fallar el workflow con `_paso` todavía en
        # `emitiendo_nota_credito`, que no es terminal: el cliente quedaba poleando para siempre una
        # operación que había terminado bien. Reportar `fallida` sería peor todavía, porque negaría
        # un efecto fiscal irreversible que ya existe. Se reporta lo que es cierto —`anulada`, con la
        # NC— y se deja visible que el libro propio quedó desalineado.
        try:
            await workflow.execute_activity(
                "marcar_comprobante_anulado",
                args=[cliente_id, cuit, tipo_cbte, punto_venta, nro, int(nc["nro"])],
                start_to_close_timeout=TIMEOUT_CORTO, retry_policy=REINTENTO_LECTURA)
            self._marcada = True
        except Exception as exc:  # noqa: BLE001
            workflow.logger.error("la NC %s se emitió pero la factura %s-%s no quedó marcada: %s",
                                  nc.get("nro"), punto_venta, nro, exc)
            self._motivo = (
                f"La nota de crédito N° {nc.get('nro')} se emitió correctamente, pero no pudimos "
                f"actualizar el estado de la factura original. La anulación ante ARCA es válida.")

        # ✅ RESUELTO 2026-08-04: la nota de crédito ahora genera su PDF (arriba, template
        # `credit-note-c`). Comprobantes anulados que se emitieron ANTES de esta fecha no tienen
        # `params_pdf_json` y quedan sin PDF de NC (fail-soft, logueado) — no hay forma de
        # reconstruirlo retroactivamente, los ítems nunca se persistieron para ellos.
        self._paso = "anulada"
        return self.estado()
