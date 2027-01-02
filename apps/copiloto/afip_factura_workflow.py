"""`FacturaWorkflow` — máquina de estados durable de UNA factura (capa CLIENTE).

**El LLM no interviene acá.** Los slots llegan por signals con payload tipado, un validador puro los
acepta o los rechaza, y recién entonces cambia el estado. No hay ninguna rama que dependa de texto
interpretado. Cuando llegue el camino conversacional, el agente va a proponer valores para estos
mismos signals — no va a tener una vía alternativa para emitir.

**Por qué durable:** el borrador sobrevive a que se cierre la app, se corte el 4G o se caiga el worker.
La espera de confirmación no tiene límite de tiempo. Y el `workflow_id` determinístico hace que dos
toques del botón no emitan dos facturas: Temporal rechaza el duplicado por construcción.

**Determinismo:** sin I/O, sin `date.today()` (se usa `workflow.now()`), sin aleatoriedad. Todo lo que
toca el mundo está en activities.
"""
from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import date, datetime, timedelta
from decimal import Decimal

from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError, ApplicationError

with workflow.unsafe.imports_passed_through():
    # Puros: sin red, sin DB, sin reloj. Pasan el sandbox sin riesgo de no-determinismo.
    from gasto_store import hoy_del_negocio
    from importes import CANTIDAD_MAXIMA, leer_decimal
    from afip_rules import (
        BorradorFactura,
        Concepto,
        CondicionIVA,
        DatosVenta,
        EstadoFactura,
        Item,
        PerfilFiscal,
        Receptor,
        TipoDoc,
        armar_params_pdf,
        armar_payload_wsfe,
        calcular_totales,
        condicion_emisor_soportada,
        determinar_tipo_comprobante,
        motivo_de_no_emision,
        motivo_de_no_iniciada,
        motivo_factura_repetida,
        motivo_otro_ambiente,
        perfil_desde_dict,
        puede_emitir,
        receptor_desde_payload,
        siguiente_estado,
        validar_factura_completa,
    )

TIMEOUT_EMISION = timedelta(minutes=3)
# Latido de las activities LARGAS (item #12). 60 s con latido cada 20 s deja margen para dos
# latidos perdidos. Sin esto, una caída del worker recién se detecta al vencer el
# start_to_close (3 min la emisión, 10 el alta): minutos de alguien esperando sin saber.
HEARTBEAT_TIMEOUT = timedelta(seconds=60)
TIMEOUT_CORTO = timedelta(seconds=60)

# BL-B2: ventana de vida del borrador esperando confirmación. Un dictado abandonado no puede quedar
# «abierto» para siempre (el link directo y el turno 2 lo reanudarían con datos de otro día).
VENTANA_VIDA_BORRADOR = timedelta(hours=24)
# Lo que se guarda una que no salió, desde el último intento: 5 días. Cambiarlo con facturas ya publicadas pide `patched`: el
# reloj de las abiertas ya corre con el valor de antes y `vence` diría otra cosa.
VENTANA_SIN_SALIR = timedelta(days=5)
MOTIVO_CODIGO_VENCIDO = "dictado_vencido"
# SM-H2: confirmar sobre una propuesta cancelada / cancelar sobre una ya emitida. Códigos propios,
# distinguibles entre sí y de «no existe» (404): la app ramifica por el código, no por el texto.
MOTIVO_CODIGO_CANCELADA = "factura_cancelada"
MOTIVO_CODIGO_YA_EMITIDA = "factura_ya_emitida"
MOTIVO_CODIGO_REPETIDA = "factura_repetida"
# El archivado son 4 llamadas a Composio (buscar carpeta, crearla, subir, compartir) y la subida baja
# el PDF desde AfipSDK server-side: más lento que una query, lejos de una emisión.
TIMEOUT_ARCHIVADO = timedelta(minutes=2)

# Reintentos acotados. Un rechazo de negocio llega como ApplicationError no-retryable desde la
# activity, así que no entra en este contador.
REINTENTO_EMISION = RetryPolicy(maximum_attempts=3,
                                non_retryable_error_types=["RechazoAfip", "SinCertificado"])
REINTENTO_LECTURA = RetryPolicy(maximum_attempts=3)
# Buscar en el libro si la factura salió. Insiste más que la emisión: lo que la hizo fallar después de
# registrar suele ser la misma base que ahora hay que leer.
REINTENTO_LIBRO = RetryPolicy(maximum_interval=timedelta(seconds=10))
TOPE_LIBRO = timedelta(minutes=5)
# El archivado NO se reintenta desde acá: la activity ya absorbe sus propios errores y devuelve el
# motivo. Un reintento sólo puede ocurrir si la activity murió DESPUÉS de subir el archivo, y volvería
# a subirlo — dejándole al emprendedor dos copias de la misma factura en su Drive.
SIN_REINTENTO_ARCHIVADO = RetryPolicy(maximum_attempts=1)

# Con éstas la activity ya miró el libro: no hay nada más que buscar. `SinCertificado` no está, porque
# sale antes de mirarlo y puede tocarle al reintento de una que ya salió.
FALLAS_QUE_YA_DICEN = ("RechazoAfip", "FacturaRecuperada", "FacturaRecuperadaDistinta", "FacturaYaAnulada",
                       "ComprobantePorRevisar")

TEMPLATE_POR_TIPO = {11: "invoice-c", 6: "invoice-b", 1: "invoice-a"}


@workflow.defn
class FacturaWorkflow:
    @workflow.init
    def __init__(self, cliente_id: str, cuit: str, idem_key: str,
                 contenido: dict | None = None) -> None:
        self._cliente_id = cliente_id
        self._cuit = cuit
        self._perfil: PerfilFiscal | None = None
        # `True` cuando `cargar_contexto_factura` ya devolvió. Antes de eso `_perfil` es None porque
        # NADIE lo cargó todavía, no porque falte: sin esta marca, quien consulta el estado en esa
        # ventana (la tool de voz manda signals y consulta enseguida) lee `perfil_ausente` sobre un
        # perfil que existe — medido en prod 2026-11-02: 2 de 6 dictados idénticos (SM-N1).
        self._contexto_cargado = False
        # El ambiente de ARCA que se le muestra a la persona. Lo que se confirma sale en éste o no sale. `None`: no se
        # sabe (borrador anterior a E1.180), y la pantalla lo dice.
        self._ambiente: str | None = None
        self._borrador = BorradorFactura()
        # Una clave quitada no vuelve: un alta que llega tarde o repetida no resucita el ítem.
        self._claves_quitadas: set[str] = set()
        self._ultima_clave_srv = 0
        self._estado = EstadoFactura.BORRADOR
        self._errores: list[dict] = []
        # La regla del DNI y el CUIL con la que valida esta ejecución; la fija `_recalcular`.
        self._documento_estricto = True
        self._cancelado = False
        self._confirmado = False
        self._resultado: dict | None = None
        self._pdf: dict | None = None
        self._drive: dict | None = None
        # E1.118: la factura igual por la que se frenó, y el contenido que se comparó contra ella.
        self._repetida: dict | None = None
        self._pregunta: str | None = None
        self._contenido_repetida: tuple | None = None
        # Cuántas veces se confirmó y no se pudo ni pedir el número. Distingue «volvió a esperar porque no salió» de una
        # lectura atrasada, y cambia el token: una confirmación vieja que llega tarde no emite.
        self._intentos_sin_salir = 0
        # Por qué no salió la última. Va aparte de `motivo`, que pisan la pregunta por repetida, un dato rechazado o
        # un toque viejo: el aviso sigue siendo cierto hasta que se confirme otra vez.
        self._aviso_no_salio = ""
        # Hasta cuándo se guarda. `None`: no está esperando, o es de las viejas que no vencen.
        self._vence: datetime | None = None
        # "El workflow no va a cambiar nada más", que NO es lo mismo que "el estado es terminal".
        # Derivar `terminado` del estado fallaba en los dos bordes: la factura se marca ENTREGADA
        # ANTES de archivarse en Drive (el cliente cortaba el polling y nunca veía el dato de Drive),
        # y una factura sin PDF queda en EMITIDA — que no está en la lista de terminales, así que el
        # cliente poleaba para siempre algo que el workflow ya había cerrado.
        self._fin = False
        self._motivo: str | None = None
        # Código ESTABLE que acompaña a `motivo`. La frase es para leer; el código es para ramificar.
        # Mezclar ambos vocabularios en un solo campo —como estaba— obliga al cliente a comparar contra
        # texto en español: cualquier retoque de copy rompe su `if` sin que ningún test lo note.
        # (Hallazgo de la sesión frontend, 2026-07-21.)
        self._motivo_codigo: str | None = None
        # El borrador que nace de un presupuesto trae su contenido en el arranque: o existe entero o no
        # existe. Cargarlo después, señal por señal, dejaba facturas a medias si la red se cortaba. Va
        # acá y no en `run`: una señal que llega antes que `run` tiene que caer sobre lo ya cargado.
        if contenido is not None:
            self.cargar_cliente(contenido["cliente"])
            for item in contenido["items"]:
                self.agregar_item(item)

    # -- consultas ----------------------------------------------------------

    @workflow.query
    def estado(self) -> dict:
        """Todo lo que la UI necesita pintar. El estado de la factura vive acá, no en el front."""
        esperando = self._estado is EstadoFactura.ESPERANDO_CONFIRMACION
        repetida = None
        if self._repetida and esperando and not (self._confirmado or self._cancelado):
            repetida = {**self._repetida, "token": self._token()}
        return {
            "estado": self._estado.value,
            "contexto_cargado": self._contexto_cargado,
            "ambiente": self._ambiente,
            "faltantes": list(self._errores),
            "items": [self._item_dict(i) for i in self._borrador.items],
            # Un intento atrasado de un dictado mira acá si ya lo reemplazaron.
            "claves_quitadas": sorted(self._claves_quitadas),
            "receptor": self._receptor_dict(self._borrador.receptor),
            "datos_venta": self._datos_venta_dict(self._borrador.datos_venta),
            "total": str(self._total()),
            # Frenada por repetida va `null`: una pantalla que no sabe mostrar la pregunta no puede decir que sí.
            "token_confirmacion": self._token() if esperando and not self._repetida else None,
            "resultado": self._resultado,
            "pdf": self._pdf,
            # La UI decide el aviso de "el link vence en 24 h" mirando ESTO, no el ajuste del usuario:
            # con el ajuste prendido y el archivado fallado, el aviso igual tiene que salir. El hecho
            # manda sobre la intención.
            "drive": self._drive,
            "motivo": self._motivo,
            "motivo_codigo": self._motivo_codigo,
            "repetida": repetida,
            "intentos_sin_salir": self._intentos_sin_salir,
            "aviso_no_salio": None if self._cancelado or self._fin else self._aviso_no_salio or None,
            # `_fin`, no el estado: ver el comentario de `__init__`. El cliente poletea hasta que esto
            # sea True, así que tiene que significar "ya no falta nada", no "el estado suena final".
            "terminado": self._fin,
            "vence": self._vence.isoformat() if self._vence else None,
        }

    # -- signals ------------------------------------------------------------

    @workflow.signal
    def cargar_datos_venta(self, payload: dict) -> None:
        if self._confirmado:        # lo confirmado ya no cambia
            return
        try:
            self._borrador.datos_venta = DatosVenta(
                fecha=self._fecha(payload["fecha"]),
                concepto=Concepto(int(payload.get("concepto", 1))),
                condicion_venta=str(payload.get("condicion_venta", "")),
                fecha_servicio_desde=self._fecha_opt(payload.get("fecha_servicio_desde")),
                fecha_servicio_hasta=self._fecha_opt(payload.get("fecha_servicio_hasta")),
                fecha_vto_pago=self._fecha_opt(payload.get("fecha_vto_pago")),
            )
        except (KeyError, ValueError, TypeError, OverflowError) as exc:
            self._motivo = f"datos de venta inválidos: {exc}"
            self._motivo_codigo = "datos_venta_invalidos"
        else:
            self._borrar_aviso("datos_venta_invalidos")
        self._recalcular()

    @workflow.signal
    def agregar_item(self, payload: dict) -> None:
        """Alta o corrección. Con una `clave` ya presente reemplaza ese ítem: repetirla no duplica."""
        if self._confirmado:        # lo confirmado ya no cambia
            return
        try:
            item = Item(
                descripcion=str(payload.get("descripcion", "")),
                cantidad=leer_decimal(payload.get("cantidad", "1"), "la cantidad",
                                      maximo=CANTIDAD_MAXIMA),
                precio_unitario=leer_decimal(payload.get("precio_unitario", "0"), "el precio"),
                codigo=str(payload.get("codigo", "")),
            )
            clave = str(payload.get("clave") or "")
        except (ValueError, TypeError) as exc:
            self._motivo = f"ítem inválido: {exc}"
            self._motivo_codigo = "item_invalido"
        else:
            self._poner_item(item, clave)
            self._borrar_aviso("item_invalido")
        self._recalcular()

    @workflow.signal
    def quitar_item(self, indice: int) -> None:
        if self._confirmado:        # lo confirmado ya no cambia
            return
        if 0 <= indice < len(self._borrador.items):
            self._claves_quitadas.add(self._borrador.items.pop(indice).clave)
        self._recalcular()

    @workflow.signal
    def quitar_item_por_clave(self, clave: str) -> None:
        """Idempotente. La clave queda anotada aunque el ítem todavía no haya llegado."""
        if self._confirmado:        # lo confirmado ya no cambia
            return
        self._claves_quitadas.add(clave)
        self._borrador.items = [i for i in self._borrador.items if i.clave != clave]
        self._recalcular()

    @workflow.signal
    def cargar_cliente(self, payload: dict) -> None:
        if self._confirmado:        # lo confirmado ya no cambia
            return
        try:
            # La normalización de los campos vacíos es una REGLA y vive en `afip_rules` — el
            # workflow orquesta, no interpreta formularios. Ver `receptor_desde_payload`.
            self._borrador.receptor = receptor_desde_payload(payload)
        except (ValueError, TypeError, OverflowError) as exc:
            self._motivo = f"datos del cliente inválidos: {exc}"
            self._motivo_codigo = "cliente_invalido"
        else:
            self._borrar_aviso("cliente_invalido")
        self._recalcular()

    @workflow.signal
    def confirmar(self, token: str) -> None:
        """Gate HITL. El token ata la confirmación al contenido EXACTO que se mostró en el resumen.

        Si el borrador cambió después de que se emitió la card, el token viejo no matchea y esto es un
        no-op: fail-closed. Sin eso, un botón viejo podría autorizar una factura distinta de la que el
        usuario efectivamente revisó. Mismo criterio que el gate del motor ReAct.
        """
        self._confirmar(token)

    def _confirmar(self, token: str) -> tuple[str, str] | None:
        """Confirma, o devuelve `(motivo_codigo, motivo)` de por qué no."""
        # SM-H2: una propuesta cancelada NO se emite, ni en la ventana en que el `run` todavía no
        # procesó la cancelación. Sin esto `confirmar` tras `cancelar` marcaba `_confirmado` y sólo
        # el orden de los `if` del `run` (cancelado primero) evitaba la emisión: correcto por
        # casualidad de orden, no por contrato. El rechazo lleva su propio código.
        # Ya confirmada: repetir no cambia nada, y menos deja un rechazo en una factura que se está emitiendo.
        if self._confirmado:
            return None
        if self._cancelado:
            return self._avisar(MOTIVO_CODIGO_CANCELADA, "la factura ya fue cancelada")
        # La fecha puede haber vencido mientras el borrador esperaba. Antes de cargar el contexto no se
        # recalcula: sería el primer `patched("hoy-del-negocio")` de la historia, fuera de su lugar.
        if self._contexto_cargado:
            self._recalcular()
        if not puede_emitir(self._estado):
            return self._avisar("faltan_datos", self._errores[0]["mensaje"] if self._errores
                                else "todavía faltan datos para emitir")
        if token != self._token():
            return self._avisar("token_desactualizado",
                                "la confirmación no corresponde a los datos actuales; revisá el resumen")
        self._confirmado = True
        self._aviso_no_salio = ""
        self._motivo = self._motivo_codigo = None        # un rechazo anterior ya no vale
        return None

    @workflow.update(name="confirmar")
    async def confirmar_ahora(self, token: str) -> dict:
        """La MISMA confirmación que el signal, pero devolviendo si valió.

        **Por qué existe.** Un signal es fire-and-forget: el endpoint contestaba `200 {"ok": true}`
        aunque el token estuviera vencido y no se emitiera nada. Medido: `confirmar` con un token
        inválido devolvía exactamente lo mismo que uno válido. La app actual sobrevive porque después
        polea `motivo_codigo`, pero el nombre miente, y el próximo consumidor —una integración, un
        agente— va a leer ese `ok` como "confirmado" y dar por emitida una factura que no existe.

        Un `update` es la primitiva de Temporal que sí devuelve resultado al cliente. Verificado
        contra el cluster real (1.29.7): el update viaja, el resultado vuelve, y un signal y un update
        pueden compartir el nombre de wire — por eso el signal QUEDA, para las ejecuciones en vuelo y
        cualquier cliente viejo.

        El rechazo se devuelve como dato, no como excepción: que el resumen haya cambiado es un
        resultado de negocio esperable, no una falla. Levantar acá obligaría a todo consumidor a
        tratar un caso normal como error.
        """
        if self._confirmado:
            # Idempotente: reintentar el mismo POST no puede contestar "rechazado".
            return {"aceptado": True, "motivo": None, "motivo_codigo": None}
        codigo, motivo = self._confirmar(token) or (None, None)
        return {"aceptado": self._confirmado, "motivo": motivo, "motivo_codigo": codigo}

    @workflow.signal(name="cancelar")
    def cancelar(self) -> None:
        self._cancelado = True

    @workflow.update(name="cancelar")
    async def cancelar_ahora(self) -> dict:
        """La MISMA cancelación que el signal, pero diciendo si valió (SM-H2).

        **Por qué existe.** El signal es fire-and-forget: `POST /cancelar` contestaba `200 ok` aunque la
        factura ya estuviera emitiéndose o emitida, y la herramienta del agente habría dicho «cancelé»
        sobre algo que ARCA ya había aceptado. Mismo defecto y misma cura que `confirmar_ahora`: un
        update devuelve lo que el workflow decidió. El signal QUEDA para ejecuciones en vuelo y clientes
        viejos.

        Sólo se puede cancelar lo que todavía no empezó a emitirse. Idempotente: cancelar dos veces (un
        toque repetido, un reintento) contesta aceptado las dos.
        """
        if self._cancelado:
            return {"aceptado": True, "motivo": None, "motivo_codigo": None}
        if self._estado in (EstadoFactura.EMITIENDO, EstadoFactura.EMITIDA,
                            EstadoFactura.ENTREGADA, EstadoFactura.RECHAZADA):
            return {"aceptado": False,
                    "motivo": "la factura ya se emitió o se está emitiendo; no se puede cancelar",
                    "motivo_codigo": MOTIVO_CODIGO_YA_EMITIDA}
        self._cancelado = True
        return {"aceptado": True, "motivo": None, "motivo_codigo": None}

    # -- ejecución ----------------------------------------------------------

    @workflow.run
    async def run(self, cliente_id: str, cuit: str, idem_key: str,
                  contenido: dict | None = None) -> dict:
        self._cliente_id, self._cuit = cliente_id, cuit

        contexto = await workflow.execute_activity(
            "cargar_contexto_factura", args=[cliente_id, cuit],
            start_to_close_timeout=TIMEOUT_CORTO, retry_policy=REINTENTO_LECTURA)
        self._contexto_cargado = True
        self._ambiente = contexto.get("ambiente")

        if not contexto.get("tiene_certificado"):
            self._estado = EstadoFactura.RECHAZADA
            self._motivo = "Todavía no terminaste de vincular tu cuenta de ARCA."
            self._motivo_codigo = "sin_certificado_afip"
            self._fin = True
            return self.estado()

        self._perfil = self._perfil_desde(contexto.get("perfil"))
        self._recalcular()

        # E1.118: se vuelve a esperar la confirmación si ya había una factura igual.
        while True:
            # BL-B2: el HITL espera hasta `VENTANA_VIDA_BORRADOR`; vencida, el workflow termina CANCELADA
            # (`dictado_vencido`) y ya no hay a quién confirmarle nada. `patched`: las ejecuciones en vuelo
            # (sin el marker en su history) conservan la espera sin límite de antes; sólo las nuevas expiran.
            if workflow.patched("ventana-de-vida-borrador"):
                ventana = VENTANA_SIN_SALIR if self._intentos_sin_salir else VENTANA_VIDA_BORRADOR
                self._vence = workflow.now() + ventana
                try:
                    await workflow.wait_condition(lambda: self._confirmado or self._cancelado, timeout=ventana)
                    self._vence = None
                except asyncio.TimeoutError:
                    self._estado = EstadoFactura.CANCELADA
                    self._motivo = "el borrador venció sin confirmarse: si querés facturar, pedilo de nuevo"
                    self._motivo_codigo = MOTIVO_CODIGO_VENCIDO
                    self._fin = True
                    return self.estado()
            else:
                await workflow.wait_condition(lambda: self._confirmado or self._cancelado)

            if self._cancelado:
                if self._motivo_codigo == MOTIVO_CODIGO_REPETIDA:
                    self._motivo = self._motivo_codigo = None      # ya no hay nada que preguntar
                self._repetida = None
                self._estado = EstadoFactura.CANCELADA
                self._fin = True
                return self.estado()

            self._estado = EstadoFactura.EMITIENDO
            hoy = self._hoy()
            payload = armar_payload_wsfe(self._perfil, self._borrador, hoy=hoy,
                                         documento_estricto=self._documento_estricto)

            # El nombre del receptor viaja aparte del payload: el WSFE no lo pide, así que si no
            # se pasa explícitamente no queda registrado en ningún lado y el detalle de una
            # factura vieja no puede decir a quién se le facturó.
            receptor = self._borrador.receptor.nombre if self._borrador.receptor else ""

            nro_reservado = None
            try:
                # El número lo reserva el WORKFLOW, no la activity. Temporal lo guarda en el event
                # history, así que un reintento de la emisión reusa el MISMO número en vez de recalcular
                # `ultimo_autorizado + 1` contra un contador de AFIP que ya avanzó. Sin esto, el
                # check-before-act de la activity interroga un número que por construcción nunca se
                # emitió: si AFIP autorizó el 11 y la respuesta se perdió, el reintento pregunta por el
                # 12 —"no existe"— y **emite el 12**. Dos CAE por un solo pedido.
                #
                # El patch cubre las DOS llamadas, no sólo la reserva: agregar un argumento a
                # `emitir_comprobante` cambia el `ScheduleActivityTask` y rompería por no-determinismo a
                # las ejecuciones en vuelo que todavía no llegaron a emitir (34 medidas al desplegar).
                if workflow.patched("reservar-nro-antes-de-emitir"):
                    nro_reservado = await workflow.execute_activity(
                        "reservar_numero_comprobante",
                        args=[cliente_id, cuit, int(payload["PtoVta"]), int(payload["CbteTipo"])],
                        start_to_close_timeout=TIMEOUT_CORTO, retry_policy=REINTENTO_LECTURA)
                    # Se confirmó un ambiente y la cuenta está en otro: no se pidió nada, se pregunta de nuevo.
                    # `patched`: las que ya salieron sin este control se leen igual. Sólo si difieren, para que las
                    # demás historias no lleven marca.
                    if (isinstance(nro_reservado, dict) and nro_reservado["ambiente"] != self._ambiente
                            and workflow.patched("salir-en-el-ambiente-confirmado")):
                        self._mostrar_otro_ambiente(nro_reservado["ambiente"])
                        continue
                    # E1.118: confirmar con `repetida` a la vista es aceptarla. Sin `patched` a propósito:
                    # el replay no compara argumentos, y una marca impediría volver a la versión anterior.
                    control = {"aceptada": self._repetida["id"] if self._repetida else None,
                               "desde": workflow.info().start_time.isoformat(),
                               "esperaba": self._intentos_sin_salir > 0}
                    emision = await workflow.execute_activity(
                        "emitir_comprobante",
                        args=[cliente_id, cuit, payload, idem_key, workflow.info().workflow_id,
                              receptor, nro_reservado, control],
                        start_to_close_timeout=TIMEOUT_EMISION, retry_policy=REINTENTO_EMISION,
                        heartbeat_timeout=HEARTBEAT_TIMEOUT)
                else:
                    emision = await workflow.execute_activity(
                        "emitir_comprobante",
                        args=[cliente_id, cuit, payload, idem_key, workflow.info().workflow_id,
                              receptor],
                        start_to_close_timeout=TIMEOUT_EMISION, retry_policy=REINTENTO_EMISION,
                        heartbeat_timeout=HEARTBEAT_TIMEOUT)
            except ActivityError as exc:  # que no se haya emitido es un final, no un error a propagar
                if self._tipo_de(exc) == "FacturaRepetida":
                    self._volver_a_preguntar(exc.cause.details[0])
                    continue
                # No se llegó a pedir nada, sea por lo que sea: vuelve a esperar, con lo cargado, a que la persona
                # confirme otra vez. Nunca se reintenta sola. `patched`: las que ya terminaron así se leen igual.
                if (exc.activity_type == "reservar_numero_comprobante"
                        and workflow.patched("seguir-si-arca-no-atiende")):
                    self._esperar_de_nuevo(exc)
                    continue
                emision, falla = None, exc
                # `patched`: consultar una factura cerrada repite su historia, y las viejas no tienen este paso.
                if (isinstance(nro_reservado, dict) and self._tipo_de(exc) not in FALLAS_QUE_YA_DICEN
                        and workflow.patched("buscar-en-el-libro-si-fallo-la-emision")):
                    try:
                        emision = await workflow.execute_activity(
                            "buscar_emision_registrada",
                            args=[cliente_id, cuit, payload, idem_key, nro_reservado],
                            start_to_close_timeout=TIMEOUT_CORTO, schedule_to_close_timeout=TOPE_LIBRO,
                            retry_policy=REINTENTO_LIBRO)
                    except ActivityError as exc_libro:  # se informa abajo, en vez de la falla de la emisión
                        falla = exc_libro
                if emision is None:
                    causa = falla.cause if isinstance(falla.cause, ApplicationError) else None
                    self._estado = EstadoFactura.RECHAZADA
                    self._motivo_codigo, self._motivo = motivo_de_no_emision(
                        falla.activity_type, self._tipo_de(falla), causa.message if causa else "",
                        comprobante="la factura", repetir="Cargala de nuevo con el mismo cliente e importe")
                    self._fin = True
                    return self.estado()

            break

        self._resultado = emision
        self._estado = EstadoFactura.EMITIDA
        donde_salio = [nro_reservado["ambiente"]] if isinstance(nro_reservado, dict) else []

        # El PDF es el último paso y no puede tumbar la emisión: la factura YA tiene CAE y existe en
        # AFIP. Si falla el PDF, se informa y el comprobante sigue siendo válido.
        try:
            tipo_cbte = int(emision["tipo_cbte"])
            params = armar_params_pdf(
                self._perfil, self._borrador, numero=int(emision["nro"]), cae=str(emision["cae"]),
                cae_vto=self._fecha(emision["cae_vto"]) if emision.get("cae_vto") else hoy,
                # El PDF dice la fecha que fue a ARCA, que es la que eligió la persona.
                fecha_emision=self._borrador.datos_venta.fecha)
            self._pdf = await workflow.execute_activity(
                "generar_pdf_comprobante",
                args=[cliente_id, cuit, TEMPLATE_POR_TIPO.get(tipo_cbte, "invoice-c"), params,
                      int(emision["nro"]), tipo_cbte, int(emision["punto_venta"]), *donde_salio],
                start_to_close_timeout=TIMEOUT_CORTO, retry_policy=REINTENTO_LECTURA)
            self._estado = EstadoFactura.ENTREGADA
        except Exception as exc:  # noqa: BLE001
            # ⚠️ El comprobante EXISTE y tiene CAE: esto es un éxito con advertencia, no un fallo. Si la
            # UI lo mostrara como error, el usuario volvería a facturar y duplicaría un comprobante fiscal.
            self._motivo = (f"tu factura se emitió (CAE {emision.get('cae')}); "
                            f"el PDF no está disponible en este momento")
            self._motivo_codigo = "emitida_sin_pdf"

        # Copia permanente en el Drive del emprendedor. La URL de AfipSDK muere a las 24 h, así que
        # este es el único camino por el que la factura sigue existiendo para él la semana que viene.
        #
        # try PROPIO, fuera del que envuelve al PDF: compartirlo hacía que un timeout del archivado
        # marcara la factura como "emitida_sin_pdf" — un mensaje falso sobre un PDF que sí se generó.
        # Cada paso reporta su propia falla o no reporta nada.
        #
        # `maximum_attempts=1`: la activity ya absorbe sus errores y devuelve el motivo; un reintento
        # sólo puede darse si murió DESPUÉS de subir, y subiría el archivo por segunda vez.
        if self._pdf and self._pdf.get("url"):
            try:
                self._drive = await workflow.execute_activity(
                    "archivar_factura_en_drive",
                    args=[cliente_id, cuit, int(emision["tipo_cbte"]), int(emision["punto_venta"]),
                          int(emision["nro"]), str(self._pdf.get("url")), *donde_salio],
                    start_to_close_timeout=TIMEOUT_ARCHIVADO, retry_policy=SIN_REINTENTO_ARCHIVADO,
                    heartbeat_timeout=HEARTBEAT_TIMEOUT)
            except Exception as exc:  # noqa: BLE001
                self._drive = {"guardado": False, "motivo": f"archivado_interrumpido: {type(exc).__name__}"}
        else:
            # Sin PDF no hay nada que archivar, y decirlo explícitamente le permite a la UI mostrar el
            # aviso de las 24 h con motivo en vez de dejar el campo en `null` (que se lee como
            # "todavía procesando" y hace poletear de más).
            self._drive = {"guardado": False, "motivo": "sin_pdf_para_archivar"}

        self._fin = True
        return self.estado()

    # -- internos -----------------------------------------------------------

    @staticmethod
    def _tipo_de(exc: ActivityError) -> str | None:
        return exc.cause.type if isinstance(exc.cause, ApplicationError) else None

    def _hoy(self) -> date:
        """El día de Argentina según el reloj de Temporal (en UTC, de noche ya es mañana).

        `patched`: este día decide si `confirmar` vale, así que las ejecuciones abiertas antes del
        cambio conservan el día UTC con el que armaron su historia.
        """
        if workflow.patched("hoy-del-negocio"):
            return hoy_del_negocio(workflow.now())
        return workflow.now().date()

    def _avisar(self, codigo: str, motivo: str) -> tuple[str, str]:
        """Deja el motivo a la vista, salvo que esté la pregunta por la repetida: ésa no se pisa."""
        if not self._repetida:
            self._motivo_codigo, self._motivo = codigo, motivo
        return codigo, motivo

    def _borrar_aviso(self, codigo: str) -> None:
        """El dato llegó bien: el aviso de cuando llegó mal ya no vale. Los de otros datos quedan."""
        if self._motivo_codigo == codigo:
            self._motivo = self._motivo_codigo = None

    def _poner_item(self, item: Item, clave: str) -> None:
        items = self._borrador.items
        if not clave:
            items.append(replace(item, clave=self._clave_nueva()))
            return
        if clave in self._claves_quitadas:
            return
        for i, previo in enumerate(items):
            if previo.clave == clave:
                # La app manda `codigo` vacío al corregir: el que ya tenía se conserva.
                items[i] = replace(item, clave=clave, codigo=item.codigo or previo.codigo)
                return
        items.append(replace(item, clave=clave))

    def _clave_nueva(self) -> str:
        """Para quien no manda clave. Sale del historial (un contador), así que el replay la repite."""
        usadas = self._claves_quitadas | {i.clave for i in self._borrador.items}
        while True:
            self._ultima_clave_srv += 1
            clave = f"srv-{self._ultima_clave_srv}"
            if clave not in usadas:
                return clave

    def _volver_a_preguntar(self, repetida: dict) -> None:
        self._repetida = {c: v for c, v in repetida.items() if c != "motivo"}
        self._pregunta = repetida.get("motivo")     # las historias anteriores no lo traen
        self._contenido_repetida = self._contenido()
        self._confirmado = False
        self._estado = EstadoFactura.BORRADOR       # de EMITIENDO `_recalcular` no sale
        self._recalcular()

    def _esperar_de_nuevo(self, exc: ActivityError) -> None:
        causa = exc.cause
        self._volver_a_esperar(motivo_de_no_iniciada(self._tipo_de(exc), getattr(causa, "message", "") or ""))

    def _mostrar_otro_ambiente(self, ambiente: str) -> None:
        self._ambiente = ambiente
        self._repetida = None       # era una igual del otro ambiente: acá se busca de nuevo
        if self._motivo_codigo == MOTIVO_CODIGO_REPETIDA:
            self._motivo = self._motivo_codigo = None
        self._volver_a_esperar(motivo_otro_ambiente(ambiente))

    def _volver_a_esperar(self, motivo: str) -> None:
        self._aviso_no_salio = f"{motivo} Lo que cargaste sigue acá y podés reintentar: no sale dos veces."
        self._intentos_sin_salir += 1
        self._confirmado = False
        self._estado = EstadoFactura.BORRADOR       # de EMITIENDO `_recalcular` no sale
        self._recalcular()

    def _contenido(self) -> tuple:
        return self._borrador.receptor, tuple(self._borrador.items)

    def _recalcular(self) -> None:
        """El estado se DERIVA de los slots. Si el usuario borra un ítem, retrocede solo."""
        if self._repetida and self._contenido() != self._contenido_repetida:
            self._repetida = None                   # es otra factura: se controla de nuevo al emitir
            if self._motivo_codigo == MOTIVO_CODIGO_REPETIDA:
                self._motivo = self._motivo_codigo = None
        if self._repetida:          # la pregunta no se pisa: lo que se haya rechazado recién no la tapa
            self._motivo = self._pregunta or motivo_factura_repetida(self._repetida["punto_venta"],
                                                                    self._repetida["nro"])
            self._motivo_codigo = MOTIVO_CODIGO_REPETIDA
        if self._estado in (EstadoFactura.EMITIENDO, EstadoFactura.EMITIDA,
                            EstadoFactura.ENTREGADA, EstadoFactura.RECHAZADA,
                            EstadoFactura.CANCELADA):
            return
        hoy = self._hoy()
        # `patched`: una factura confirmada con la regla vieja tiene que poder volver a leerse y emitirse.
        self._documento_estricto = workflow.patched("documento-del-receptor")
        self._errores = [
            {"codigo": e.codigo, "campo": e.campo, "mensaje": e.mensaje}
            for e in validar_factura_completa(self._perfil, self._borrador, hoy=hoy,
                                              documento_estricto=self._documento_estricto)
        ]
        self._estado = siguiente_estado(
            self._estado, perfil=self._perfil, borrador=self._borrador, hoy=hoy,
            documento_estricto=self._documento_estricto)

    def _token(self) -> str:
        """Huella determinística del contenido confirmable. Cambia si cambia cualquier dato."""
        r = self._borrador.receptor
        partes = [str(len(self._borrador.items)), str(self._total()),
                  str(int(r.tipo_doc)) if r else "-", str(r.nro_doc) if r else "-"]
        if self._borrador.datos_venta:
            partes.append(self._borrador.datos_venta.fecha.isoformat())
        if self._repetida:
            partes.append(f"repetida-{self._repetida['id']}")     # el token anterior deja de valer
        if self._intentos_sin_salir:
            partes.append(f"intento-{self._intentos_sin_salir}")
        return ":".join(partes)

    def _total(self) -> Decimal:
        if not (self._borrador.items and self._perfil and self._borrador.receptor):
            return Decimal("0.00")
        if not condicion_emisor_soportada(self._perfil.condicion_iva):
            # SM-E1: el perfil RI no pasa `validar_perfil` y el estado nunca llega a confirmar; pero
            # `estado()` (query) llama esto igual, y `calcular_totales` levantaría `NotImplementedError`
            # tumbando la consulta de la pantalla. El total de lo que no se puede emitir es 0.
            return Decimal("0.00")
        tipo = determinar_tipo_comprobante(self._perfil, self._borrador.receptor)
        return calcular_totales(self._borrador.items, tipo=tipo).total

    @staticmethod
    def _item_dict(item: Item) -> dict:
        return {"descripcion": item.descripcion, "cantidad": str(item.cantidad),
                "precio_unitario": str(item.precio_unitario), "subtotal": str(item.subtotal),
                "codigo": item.codigo, "clave": item.clave}

    @staticmethod
    def _receptor_dict(r: Receptor | None) -> dict | None:
        if r is None:
            return None
        return {
            "condicion_iva": r.condicion_iva.value,
            "tipo_doc": r.tipo_doc.value,
            "nro_doc": r.nro_doc,
            "nombre": r.nombre,
            "domicilio": r.domicilio,
        }

    @staticmethod
    def _datos_venta_dict(d: DatosVenta | None) -> dict | None:
        if d is None:
            return None
        return {
            "fecha": d.fecha.isoformat(),
            "concepto": d.concepto.value,
            "condicion_venta": d.condicion_venta,
            "fecha_servicio_desde": d.fecha_servicio_desde.isoformat() if d.fecha_servicio_desde else None,
            "fecha_servicio_hasta": d.fecha_servicio_hasta.isoformat() if d.fecha_servicio_hasta else None,
            "fecha_vto_pago": d.fecha_vto_pago.isoformat() if d.fecha_vto_pago else None,
        }

    @staticmethod
    def _perfil_desde(datos: dict | None) -> PerfilFiscal | None:
        return perfil_desde_dict(datos)

    @staticmethod
    def _fecha(valor):
        from datetime import date as _date

        return valor if isinstance(valor, _date) else _date.fromisoformat(str(valor))

    @classmethod
    def _fecha_opt(cls, valor):
        return cls._fecha(valor) if valor else None
