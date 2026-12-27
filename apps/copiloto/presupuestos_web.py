"""Endpoints de PRESUPUESTOS y PERFIL DEL NEGOCIO (capa CLIENTE, multi-tenant).

Router aparte montado por `web.py` (mismo patrón que `afip_web.py`): las deps entran inyectadas, así
que se testea entero sin Temporal, sin DB y sin Composio reales.

Regla dura del repo: `cliente_id` sale SIEMPRE de `Depends(require_tenant)`. Ningún endpoint acepta un
id de tenant por query o body — y ninguno acepta tampoco un id de recurso ajeno: `/presupuestos/{id}`
resuelve filtrando por el tenant del token, así que un id de otro devuelve 404 (no 403: confirmar que
un recurso ajeno existe ya es filtrar información).

Códigos, declarados (COORDINACION.md §3.bis — el 404 lo define el endpoint):
  400  el body no valida            404  no existe PARA ESTE TENANT
  409  conflicto de estado          422  falta un campo / el path no tipa
"""
from __future__ import annotations

import asyncio
import datetime
import logging
import re
from decimal import Decimal
from typing import Callable

from fastapi import Depends, FastAPI, HTTPException
from pydantic import BaseModel, Field

from actividad_al_hilo import SESSION_ID_MAX
from afip_factura_workflow import MOTIVO_CODIGO_VENCIDO
from concepto_store import ConceptoDuplicado, ConceptoInvalido
from perfil_negocio_store import (A_QUIEN, AUTOMATICO, CAMPOS, CONFIRMACION, FORMALIDAD,
                                  LARGO_RESPUESTA, LIMITES, MODOS)
from deposito_traumas import FabricaDeTraumas, depositar
from importes import CANTIDAD_MAXIMA, MONTO_MAXIMO, ImporteInvalido, leer_decimal
from paginado import leer_cursor
from perfil_negocio_prompt import ejemplo_de_tono
from cliente_store import documento_incoherente
from presupuesto_desestimar import desestimar
from presupuesto_sugerencias import sugerencias_de_guardado
from errores_web import (CONCEPTO_DUPLICADO, FALTA_CUIT,
                         PRESUPUESTO_NO_FACTURABLE,
                         PRESUPUESTO_YA_FACTURADO, TRANSICION_INVALIDA, conflicto)
from log_estructurado import log_error
from presupuesto_store import (APROBADO, DESESTIMADO, ESTADOS, PENDIENTE, TRANSICIONES, PresupuestoFacturado,
                               TransicionInvalida)

_log = logging.getLogger(__name__)

LIMITE_LISTADO_DEFAULT = 50
LIMITE_LISTADO_MAX = 200


# --- perfil del negocio -----------------------------------------------------------

class PerfilBody(BaseModel):
    """Todos los campos opcionales: la actualización es PARCIAL (las claves ausentes no se tocan).

    Se valida a mano y no con `Literal[...]` para poder devolver **400 con el motivo** en vez del 422
    genérico de pydantic: es una pantalla de ajustes, y "a_quien tiene que ser uno de: empresas,
    consumidor_final, ambos" es accionable; "value is not a valid enumeration member" no.
    """
    que_vende: str | None = None
    a_quien: str | None = None
    nombre_comercial: str | None = None
    horario_atencion: str | None = None
    telefono: str | None = None
    email: str | None = None
    formalidad: str | None = None
    largo_respuesta: str | None = None
    nombre_copiloto: str | None = None
    modo_ceremonia: str | None = None


_EMAIL = re.compile(r"[^@\s]+@[^@\s]+\.[^@\s]+")


def _sigue_con_lo_que_tenia(previo: dict) -> bool:
    """¿La factura nueva lleva el cliente y los ítems de la anterior, y no los del presupuesto?

    Sí, salvo que se sepa que la anterior no salió ni se quiere: la canceló una persona, o ARCA la rechazó. Si pudo
    haber salido, ARCA se consulta por cliente e importe: con otro importe no se la reconoce y sale una segunda.
    """
    if not previo.get("items") or not previo.get("receptor"):
        return False
    codigo = previo.get("motivo_codigo")
    cancelada = previo.get("estado") == "cancelada" and codigo != MOTIVO_CODIGO_VENCIDO
    return not cancelada and codigo != "rechazo_afip"


def _validar_perfil(body: PerfilBody) -> dict:
    cambios = {c: getattr(body, c) for c in CAMPOS if getattr(body, c) is not None}
    if not cambios:
        raise HTTPException(status_code=400, detail="no mandaste ningún campo para actualizar")
    for campo, permitidos in (("a_quien", A_QUIEN), ("formalidad", FORMALIDAD),
                              ("largo_respuesta", LARGO_RESPUESTA),
                              # 🔴 `modo_ceremonia` se valida en la ESCRITURA además de leerse
                              # fail-closed. Sin esto, un `automatic` con typo entraría a la base y
                              # el emprendedor vería «Automático» en la pantalla mientras el backend
                              # —que lee bien— sigue pidiendo confirmación: los dos correctos por
                              # separado, y el producto mintiendo.
                              # El enum sigue aceptando LOS DOS: `automatic` (typo) es un valor que no
                              # existe → 400, y `automatico` es un valor real que está en pausa → 409
                              # con el motivo. Colapsarlos en un 400 «tiene que ser uno de:
                              # confirmacion» le diría a la app que el modo automático no existe, y la
                              # app tendría que inventar el porqué para mostrarlo.
                              ("modo_ceremonia", MODOS)):
        if campo in cambios and cambios[campo] not in permitidos:
            raise HTTPException(
                status_code=400,
                detail=f"{campo} tiene que ser uno de: {', '.join(permitidos)}")
    for campo, tope in LIMITES.items():
        if campo in cambios and len(cambios[campo]) > tope:
            raise HTTPException(status_code=400,
                                detail=f"{campo} no puede superar los {tope} caracteres")
    # Contacto comercial (K-05): texto libre validado LAXO. `""` vacía el campo (ausente = no tocar),
    # así que sólo se valida el formato cuando hay algo escrito.
    tel = cambios.get("telefono", "").strip()
    if tel and len(re.sub(r"\D", "", tel)) < 8:
        raise HTTPException(status_code=400, detail="telefono tiene que tener al menos 8 dígitos")
    mail = cambios.get("email", "").strip()
    if mail and not _EMAIL.fullmatch(mail):
        raise HTTPException(status_code=400,
                            detail="email no es una dirección válida (falta el @ o el dominio)")
    for campo in ("telefono", "email"):
        if campo in cambios:
            cambios[campo] = cambios[campo].strip()
    return cambios


# ✅ El modo automático quedó HABILITADO el 2026-07-29, tras pagar su condición.
#
# Estuvo en pausa porque el copiloto narraba acciones que no ejecutaba, y en automático ese fallo es
# INVISIBLE: no falta ninguna card, el copiloto dice «listo», no hay nada que mirar. En confirmación
# la card es el testigo. La deuda estaba GESTIONADA, con dueño y condición escrita: «se retira cuando
# la corrección del motor esté viva».
#
# La condición se pagó midiendo, no opinando: `scripts/retest_narra_sin_hacer.py --rondas 10` contra
# el LLM REAL, en 10 sesiones limpias → **0/10 mentiras**, comparando lo que el texto afirma contra
# los `execute_tool` completados en el history de Temporal. El procedimiento y el criterio están en
# `docs/copiloto-emprendedor/Manejo de errores/02-RETEST-modo-automatico.md`.
#
# ⚠️ Si el modo automático vuelve a dar problemas, el camino NO es re-esconderlo en la UI: es correr
# el retest y, si falla, reponer el guard ACÁ. El contrato de modos §3 manda: «el backend decide y el
# backend impone; la app refleja». Un control sólo gris en la app lo saltea un `POST`.
# --- presupuestos -----------------------------------------------------------------

class ReceptorBody(BaseModel):
    nombre: str = Field(min_length=1)
    doc_tipo: int | None = None
    doc_nro: str | None = None
    condicion_iva: int | None = 5
    domicilio: str | None = ""
    contacto: str | None = ""


class ItemBody(BaseModel):
    descripcion: str = Field(min_length=1)
    cantidad: str | float | int = 1
    precio_unitario: str | float | int = 0
    codigo: str | None = ""


class NuevoPresupuestoBody(BaseModel):
    concepto: str = Field(min_length=1, max_length=120)
    receptor: ReceptorBody
    items: list[ItemBody] = Field(min_length=1)
    moneda: str = "ARS"
    reemplaza_a: int | None = None
    # K-01: UUID del cliente, estable por instancia de formulario. Opcional: un cliente viejo sin él
    # se comporta exactamente como antes.
    idem_key: str | None = Field(default=None, max_length=100)
    # SM-P19 B: el hilo donde se guardó (`actividad_al_hilo`). Opcional.
    session_id: str | None = Field(default=None, max_length=SESSION_ID_MAX)


def _decimal_o_400(valor, campo: str, *, maximo: Decimal = MONTO_MAXIMO) -> Decimal:
    """Los montos llegan como string (§2.2 del contrato: son plata y el float de JS pierde precisión).
    Un valor no numérico es 400 con el campo nombrado, no un 500 al hacer la aritmética."""
    try:
        d = leer_decimal(valor, campo, maximo=maximo)
    except ImporteInvalido as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    if d < 0:
        raise HTTPException(status_code=400, detail=f"{campo} no puede ser negativo")
    return d


class EstadoBody(BaseModel):
    """El estado pedido. Se valida a mano contra `ESTADOS` para devolver 400 con el motivo en vez del
    422 genérico de pydantic: la app necesita saber cuáles son los válidos, no que "no es un miembro
    válido de la enumeración"."""
    estado: str


class ConceptoBody(BaseModel):
    """Alta y edición del catálogo. Todos opcionales porque la edición es **parcial de verdad**: la
    clave ausente no se toca, y `precio_referencia: null` explícito lo borra. Si el body declarara
    valores por defecto, guardar el nombre borraría el precio."""
    nombre: str | None = None
    precio_referencia: str | float | int | None = None
    activo: bool | None = None


def create_presupuestos_app(
    *,
    require_tenant: Callable,
    perfil_negocio_store_factory: Callable,
    presupuesto_store_factory: Callable,
    concepto_store_factory: Callable | None = None,
    afip_cred_store_factory: Callable | None = None,
    abrir_borrador: Callable | None = None,
    consultar_factura: Callable | None = None,
    signal_factura: Callable | None = None,
    cancelar_factura: Callable | None = None,
    generar_doc: Callable | None = None,
    traumas: FabricaDeTraumas | None = None,
    publicar_actividad: Callable | None = None,
) -> FastAPI:
    """`generar_doc(cliente_id, presupuesto) -> dict|None` es opcional a propósito: sin él (o si
    falla) el presupuesto se crea igual, sin Doc. La creación NUNCA depende de que Google responda —
    misma decisión que el archivado del PDF en Drive.

    `traumas` es opcional (igual que en las costuras C2/C3, `deposito_traumas`): el fallo del Doc se
    degrada y se loguea igual sin DLQ. Con `traumas`, además queda depositado — este endpoint atrapa
    la excepción localmente y NUNCA la re-lanza (degradar es la decisión correcta: el presupuesto ya
    existe), así que la costura global C2 nunca la ve. Sin un depósito explícito acá, D2 se repite."""
    app = FastAPI(title="Copiloto Presupuestos")

    async def _maybe_async(fn, *args):
        res = fn(*args)
        return await res if asyncio.iscoroutine(res) else res

    async def _cuit_del_tenant(cliente_id: str) -> str | None:
        """El CUIT con el que factura este tenant — el MÁS RECIENTEMENTE vinculado (MVP: uno por
        emprendedor), igual que lo resuelve `GET /afip/estado`.

        Sale del store de credenciales AFIP, su única fuente. No se duplica en el perfil del negocio:
        una segunda copia divergiría y obligaría al usuario a cargarlo dos veces."""
        if afip_cred_store_factory is None:
            return None
        try:
            return await asyncio.to_thread(afip_cred_store_factory(cliente_id).primer_cuit)
        except Exception as exc:  # noqa: BLE001
            # SM-N54: «no pude leer el CUIT» (DB caída) NO es «no tiene CUIT». Devolver None acá lo
            # convertía en el 409 «falta el perfil fiscal», que es accionable y FALSO: manda a rehacer
            # un perfil que ya existe, y la causa real no dejaba ni una línea de log. Se responde 503
            # (reintentable) y el fallo queda contable. El 409 queda SOLO para el store que contestó vacío.
            fingerprint = log_error(exc, workflow="facturar_presupuesto", cliente_id=cliente_id,
                                    extra={"costura": "cuit_del_tenant"})
            depositar(traumas, fingerprint=fingerprint, workflow="facturar_presupuesto",
                      error_type=type(exc).__name__, cliente_id=cliente_id,
                      costura="cuit_del_tenant", contexto={}, exc=exc)
            raise HTTPException(status_code=503,
                                detail="no pude leer tu perfil fiscal ahora: reintentá en unos segundos") from exc

    # --- perfil del negocio -------------------------------------------------------

    @app.get("/perfil-negocio")
    async def leer_perfil(cliente_id: str = Depends(require_tenant)) -> dict:
        """`{"perfil": null}` con 200 —NO 404— cuando el tenant nunca configuró nada.

        Es el estado normal del primer día. Un 404 acá haría que el cliente trate "todavía no lo
        llenó" como "algo salió mal", y encima choca con el 404 semántico del resto del router."""
        perfil = await asyncio.to_thread(perfil_negocio_store_factory(cliente_id).get)
        return {"perfil": perfil}

    @app.get("/perfil-negocio/ejemplo")
    async def ejemplo_tono(formalidad: str | None = None, largo_respuesta: str | None = None,
                           cliente_id: str = Depends(require_tenant)) -> dict:
        """K-15: cómo sonaría el copiloto con esa combinación de tono y largo. Copy estático derivado de
        la MISMA tabla que el prompt real (`perfil_negocio_prompt`); no lee ni escribe datos del negocio,
        por eso `require_tenant` sólo exige sesión. 400 si algún valor no es uno de los válidos."""
        ejemplo = ejemplo_de_tono(formalidad or "", largo_respuesta or "")
        if ejemplo is None:
            raise HTTPException(400, f"formalidad tiene que ser una de {sorted(FORMALIDAD)} y "
                                     f"largo_respuesta una de {sorted(LARGO_RESPUESTA)}")
        return {"ejemplo": ejemplo}

    @app.post("/perfil-negocio")
    async def guardar_perfil(body: PerfilBody, cliente_id: str = Depends(require_tenant)) -> dict:
        cambios = _validar_perfil(body)          # 400 ANTES de tocar la base: el control de "¿está
                                                 # desplegado?" manda `{}` y no debe escribir nada.
        perfil = await asyncio.to_thread(perfil_negocio_store_factory(cliente_id).upsert, cambios)
        return {"perfil": perfil}

    # --- presupuestos -------------------------------------------------------------

    @app.post("/presupuestos", status_code=201)
    async def crear_presupuesto(body: NuevoPresupuestoBody,
                                cliente_id: str = Depends(require_tenant)) -> dict:
        """Crea el presupuesto y, si se puede, su Doc. El `total` lo calcula el store.

        Orden deliberado: primero la fila (que es la fuente de verdad), después el Doc (que es una
        proyección). Al revés, un fallo de Google dejaría al usuario sin presupuesto por un documento
        que ni siquiera es donde vive el dato."""
        motivo = documento_incoherente(body.receptor.doc_tipo, body.receptor.doc_nro)
        if motivo:
            raise HTTPException(status_code=400, detail=motivo)
        items = []
        for i, it in enumerate(body.items):
            items.append({
                "descripcion": it.descripcion,
                "cantidad": _decimal_o_400(it.cantidad, f"items[{i}].cantidad",
                                           maximo=CANTIDAD_MAXIMA),
                "precio_unitario": _decimal_o_400(it.precio_unitario, f"items[{i}].precio_unitario"),
                "codigo": it.codigo or "",
            })
        store = presupuesto_store_factory(cliente_id)
        presupuesto, repetido = await asyncio.to_thread(
            lambda: store.crear_idem(concepto=body.concepto, receptor=body.receptor.model_dump(),
                                     items=items, moneda=body.moneda, reemplaza_a=body.reemplaza_a,
                                     idem_key=body.idem_key))
        async def _publicar(respuesta: dict) -> dict:
            # Repetido o no, mismo id → mismo `idem_key` del turno: el reintento no lo duplica.
            if publicar_actividad is not None:
                await asyncio.to_thread(publicar_actividad, cliente_id, body.session_id, "presupuesto",
                                        presupuesto["id"], respuesta)
            return respuesta

        if repetido:
            # Misma clave ⇒ mismo presupuesto ya creado (y ya con su Doc, si se pudo): no se vuelve a
            # generar nada. Informa, no ramifica (mismo criterio que `borradorNuevo` de facturar).
            return await _publicar({"presupuesto": presupuesto, "repetido": True,
                                    "sugerencias": sugerencias_de_guardado(presupuesto)})

        if generar_doc is not None:
            try:
                doc = await _maybe_async(generar_doc, cliente_id, presupuesto)
                if doc and doc.get("doc_id"):
                    await asyncio.to_thread(
                        lambda: store.adjuntar_doc(presupuesto["id"], doc_id=doc.get("doc_id"),
                                                   doc_link=doc.get("doc_link")))
                    presupuesto = await asyncio.to_thread(store.detalle, presupuesto["id"])
            except Exception as exc:  # noqa: BLE001 — el Doc es una comodidad, no la fuente de verdad
                # Degradar acá es correcto (el presupuesto ya existe; el Doc es accesorio), pero el
                # fallo tiene que quedar CONTABLE: si esto pasa 40 veces en una semana, Google Docs
                # está roto para ese tenant y nadie se entera con una línea en prosa. Item 1.2.
                fingerprint = log_error(exc, workflow="crear_presupuesto", cliente_id=cliente_id,
                                        extra={"presupuesto_id": presupuesto["id"], "degradado": "sin_doc"})
                # D2 (auditoría lote C, C3): esta excepción se atrapa y NUNCA se re-lanza (a propósito
                # — el presupuesto ya existe, el Doc es accesorio), así que la costura global C2
                # (`handler_errores_web.py`) nunca la ve y nunca deposita. Sin este `depositar()`
                # explícito, el fallo queda logueado pero no reintentable — exactamente D2.
                depositar(traumas, fingerprint=fingerprint, workflow="crear_presupuesto",
                          error_type=type(exc).__name__, cliente_id=cliente_id,
                          costura="presupuesto_doc_degradado",
                          contexto={"presupuesto_id": presupuesto["id"], "degradado": "sin_doc"}, exc=exc)
                _log.warning("presupuesto %s creado SIN Doc (cliente=%s): %s",
                             presupuesto["id"], cliente_id, exc)
        return await _publicar({"presupuesto": presupuesto, "repetido": False,
                                "sugerencias": sugerencias_de_guardado(presupuesto)})

    @app.get("/presupuestos")
    async def listar_presupuestos(limit: int = LIMITE_LISTADO_DEFAULT,
                                  incluir_reemplazados: bool = False,
                                  cursor: str | None = None,
                                  cliente_id: str = Depends(require_tenant)) -> dict:
        """Sin presupuestos → `200 {"presupuestos": [], "total": 0, "cursor": null}`. Nunca 404: una lista vacía es un
        resultado.

        Por default oculta los reemplazados (el N° 7 corregido deja de verse cuando existe el N° 8);
        `?incluir_reemplazados=true` trae el historial completo.

        `total` = presupuestos del TENANT con ese mismo filtro, ignorando `limit` (igual que en
        `/clientes` y `/gastos`). Sin él, una página cortada por el tope (50 por default, 200 de máximo)
        es indistinguible de la lista entera: el cliente lee «no tenés ese trabajo» cuando es «no
        entró en la página». Aditivo: quien no lo lee sigue viendo lo de antes."""
        limit = max(1, min(int(limit), LIMITE_LISTADO_MAX))
        desde = leer_cursor(cursor, datetime.datetime)
        return await asyncio.to_thread(
            lambda: presupuesto_store_factory(cliente_id).pagina(
                limit=limit, incluir_reemplazados=incluir_reemplazados, desde=desde))

    @app.get("/presupuestos/{presupuesto_id}")
    async def detalle_presupuesto(presupuesto_id: int,
                                  cliente_id: str = Depends(require_tenant)) -> dict:
        presupuesto = await asyncio.to_thread(
            presupuesto_store_factory(cliente_id).detalle, presupuesto_id)
        if presupuesto is None:
            raise HTTPException(status_code=404, detail="presupuesto no encontrado")
        return {"presupuesto": presupuesto}

    @app.post("/presupuestos/{presupuesto_id}/facturar")
    async def facturar_presupuesto(presupuesto_id: int,
                                   cliente_id: str = Depends(require_tenant)) -> dict:
        """Arma un BORRADOR de factura con los datos del presupuesto y devuelve su `factura_id`.

        🔴 NO emite. Emitir es un acto fiscal y su gate de confirmación (token atado al contenido
        exacto que se le mostró al usuario) no se saltea ni se duplica: el cliente sigue por
        `GET /afip/facturas/{factura_id}` → `POST .../confirmar`, la pantalla que ya existe.

        🔴 ES IDEMPOTENTE mientras el borrador siga vivo: dos llamadas devuelven el MISMO
        `factura_id`, no dos borradores. Hasta el 2026-07-21 devolvía uno nuevo cada vez —200, sin
        protestar— y el camino terminaba en dos facturas con CAE del mismo trabajo si el usuario
        confirmaba las dos. El botón se toca más de una vez por caminos normales: volver del gate de
        confirmación, un doble tap, dos dispositivos. (Reportado y medido por la sesión FRONTEND.)

        La idempotencia NO se implementa con un `if ya_hay_borrador:` — eso deja una ventana entre
        consultar y crear, justo donde caen los dos toques simultáneos. Se apoya en un `factura_id`
        derivado del presupuesto (`factura_id_de_presupuesto`) y en que Temporal rechaza el segundo
        arranque del mismo workflow_id: la decisión es del servidor y es atómica.

        Códigos: 409 si ya se facturó de verdad (`facturado`, el comprobante con CAE — NO
        `factura_id`, que un borrador cancelado deja puesto y bloquearía el presupuesto para siempre).
        `borrador_nuevo: false` en la respuesta significa "te devuelvo el que ya tenías".
        """
        store = presupuesto_store_factory(cliente_id)
        presupuesto = await asyncio.to_thread(store.detalle, presupuesto_id)
        if presupuesto is None:
            raise HTTPException(status_code=404, detail="presupuesto no encontrado")
        if presupuesto.get("facturado"):
            raise conflicto(PRESUPUESTO_YA_FACTURADO, "el presupuesto ya fue facturado",
                            factura_id=presupuesto.get("factura_id"))
        if abrir_borrador is None or signal_factura is None:
            raise HTTPException(status_code=503, detail="la facturación no está disponible")

        # 🔴 El chequeo de estado va ACÁ, ANTES de abrir el borrador — no después de haberlo atado.
        # Antes, un presupuesto `desestimado` recorría todo el camino: se abría el borrador, se
        # marcaba el presupuesto con su `factura_id`, y RECIÉN ahí `cambiar_estado` levantaba
        # `TransicionInvalida` y el usuario recibía «no se puede facturar». Los dos efectos ya habían
        # ocurrido: el siguiente intento contestaba `ya_facturado` con el id de un borrador que nunca
        # se iba a emitir, y el presupuesto quedaba trabado para siempre entre dos 409 que se
        # contradecían. El mensaje negaba un efecto que ya existía.
        estado_actual = presupuesto.get("estado") or PENDIENTE
        if estado_actual != APROBADO and APROBADO not in TRANSICIONES.get(estado_actual, ()):
            raise conflicto(PRESUPUESTO_NO_FACTURABLE,
                            f"el presupuesto está {estado_actual}: no se puede facturar sin revisarlo",
                            estado=estado_actual)

        cuit = await _maybe_async(_cuit_del_tenant, cliente_id)
        if not cuit:
            raise conflicto(FALTA_CUIT, "falta el perfil fiscal (CUIT)")

        factura_id = await asyncio.to_thread(store.proxima_factura_id, presupuesto_id)

        # Segunda red, para el hueco que `facturado` no ve: si el borrador anterior EMITIÓ pero su
        # comprobante no llegó a `afip_comprobantes` (falló el guardado), `facturado` sigue en false y
        # sin esto se abriría un borrador nuevo sobre una factura que AFIP ya tiene. La fuente más
        # cercana al hecho es el propio workflow: si su resultado trae CAE, ya se emitió.
        receptor, items = presupuesto["receptor"], presupuesto.get("items", [])
        cliente = {"nombre": receptor["nombre"], "tipo_doc": receptor["doc_tipo"],
                   "nro_doc": receptor["doc_nro"], "condicion_iva": receptor["condicion_iva"],
                   "domicilio": receptor["domicilio"]}
        if consultar_factura is not None:
            previo = await _maybe_async(consultar_factura, cliente_id, factura_id)
            if previo and (previo.get("resultado") or {}).get("cae"):
                await asyncio.to_thread(store.marcar_factura, presupuesto_id, factura_id)
                raise conflicto(PRESUPUESTO_YA_FACTURADO, "el presupuesto ya fue facturado",
                                factura_id=factura_id)
            if previo and _sigue_con_lo_que_tenia(previo):
                cliente, items = previo["receptor"], previo["items"]

        # El contenido viaja EN el arranque, no en señales posteriores: un corte entre medio dejaba el
        # borrador vacío o con parte de los ítems, y el reintento lo reusaba así. Las claves son las que
        # consumen `FacturaWorkflow.cargar_cliente` / `agregar_item`: no hay traducción de campos.
        nuevo = await _maybe_async(abrir_borrador, cliente_id, cuit, factura_id, {
            "cliente": cliente,
            "items": [{"descripcion": it["descripcion"], "cantidad": it["cantidad"],
                       "precio_unitario": it["precio_unitario"], "codigo": it.get("codigo", "")}
                      for it in items]})
        await asyncio.to_thread(store.marcar_factura, presupuesto_id, factura_id)
        # 🔴 Facturar IMPLICA aprobado (contrato §1): «Aprobado» no tiene botón propio a propósito —
        # nadie marca un estado por marcarlo, así que sale gratis de una acción que el emprendedor iba
        # a hacer igual. Es lo que hace que este estado se sostenga solo en vez de envejecer.
        #
        # Y si estaba `desestimado`, NO se revive en silencio: `cambiar_estado` levanta
        # `TransicionInvalida`. Facturar algo que se declaró perdido es una contradicción que merece
        # una decisión del emprendedor, no un arreglo automático.
        try:
            await asyncio.to_thread(store.cambiar_estado, presupuesto_id, APROBADO)
        except TransicionInvalida as exc:
            # Llegar acá ya no es el caso normal —lo cubre el chequeo de arriba— sino la CARRERA:
            # alguien desestimó el presupuesto desde otro lado mientras se abría el borrador. A esta
            # altura hay dos efectos hechos, así que antes de contestar se deshacen los dos: se
            # desata el `factura_id` (si no, el próximo intento choca con `ya_facturado` sobre una
            # factura que nunca se va a emitir) y se cancela el borrador. Compensar es lo único que
            # deja el sistema como estaba antes del pedido; contestar 409 y dejar la basura puesta
            # sería el mismo mensaje que niega un efecto que ya ocurrió.
            _log.warning("carrera al facturar el presupuesto %s (quedó %s): se compensa",
                         presupuesto_id, exc.desde)
            try:
                await asyncio.to_thread(store.marcar_factura, presupuesto_id, None)
                await _maybe_async(signal_factura, cliente_id, factura_id, "cancelar", None)
            except Exception as exc_comp:  # noqa: BLE001
                # La compensación es best-effort: si falla, el 409 sigue siendo la respuesta correcta
                # y el residuo queda logueado arriba en vez de convertirse en un 500 que tampoco
                # arregla nada. Pero el residuo es un EFECTO QUEDADO —una factura arrancada que nadie
                # canceló—, así que va estructurado: es exactamente el material de la DLQ de Fase 2.
                # Un 404 no es residuo: al desestimarlo, el otro pedido ya cerró este borrador.
                if getattr(exc_comp, "status_code", None) != 404:
                    log_error(exc_comp, workflow="facturar_presupuesto", cliente_id=cliente_id,
                              extra={"presupuesto_id": presupuesto_id, "factura_id": factura_id,
                                     "residuo": "compensacion_fallida"})
                    _log.exception("no se pudo compensar el presupuesto %s", presupuesto_id)
            raise conflicto(PRESUPUESTO_NO_FACTURABLE,
                            f"el presupuesto está {exc.desde}: no se puede facturar sin revisarlo",
                            estado=exc.desde) from None
        return {"factura_id": factura_id, "borrador_nuevo": nuevo}

    @app.patch("/presupuestos/{presupuesto_id}/estado")
    async def cambiar_estado_presupuesto(presupuesto_id: int, body: EstadoBody,
                                         cliente_id: str = Depends(require_tenant)) -> dict:
        """Marca el desenlace: `aprobado` o `desestimado`.

        Códigos: 400 estado desconocido · 404 no es de este tenant · 409 la transición no existe
        (`desestimado → aprobado` se resuelve emitiendo un presupuesto nuevo, y **volver a
        `pendiente` no existe**: borraría información que alguien declaró). 409 también si se quiere desestimar
        uno con factura vigente.

        Re-marcar el estado que ya tiene devuelve 200, no 409: repetir la misma orden no es un
        conflicto, y la app puede reintentar sin miedo si se le cortó la red.
        """
        if body.estado not in ESTADOS:
            raise HTTPException(status_code=400,
                                detail=f"estado tiene que ser uno de: {', '.join(ESTADOS)}")
        store = presupuesto_store_factory(cliente_id)
        try:
            if body.estado == DESESTIMADO:
                presupuesto = await desestimar(store, cancelar_factura, cliente_id, presupuesto_id)
            else:
                presupuesto = await asyncio.to_thread(store.cambiar_estado, presupuesto_id, body.estado)
        except PresupuestoFacturado as exc:
            raise conflicto(PRESUPUESTO_YA_FACTURADO, exc.motivo, estado=exc.desde) from None
        except TransicionInvalida as exc:
            raise conflicto(TRANSICION_INVALIDA, str(exc), estado=exc.desde) from None
        if presupuesto is None:
            raise HTTPException(status_code=404, detail="presupuesto no encontrado")
        return {"presupuesto": presupuesto}

    # --- catálogo de conceptos ----------------------------------------------------

    def _conceptos(cliente_id: str):
        if concepto_store_factory is None:
            raise HTTPException(status_code=503, detail="el catálogo no está disponible")
        return concepto_store_factory(cliente_id)

    @app.get("/conceptos")
    async def listar_conceptos(incluir_inactivos: bool = False,
                               cliente_id: str = Depends(require_tenant)) -> dict:
        """Sin conceptos → `200 {"conceptos": []}`. Una lista vacía es un resultado, no un 404."""
        filas = await asyncio.to_thread(
            lambda: _conceptos(cliente_id).listar(incluir_inactivos=incluir_inactivos))
        return {"conceptos": filas}

    @app.post("/conceptos", status_code=201)
    async def crear_concepto(body: ConceptoBody, cliente_id: str = Depends(require_tenant)) -> dict:
        store = _conceptos(cliente_id)
        try:
            concepto = await asyncio.to_thread(store.crear, body.nombre or "",
                                               body.precio_referencia)
        except ConceptoInvalido as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from None
        except ConceptoDuplicado as exc:
            # El 409 trae la ficha del que ya está — mismo patrón que Clientes: así la app puede
            # ofrecer abrirlo en vez de dejar al emprendedor adivinando con qué chocó.
            raise conflicto(CONCEPTO_DUPLICADO, "ya tenés un concepto con ese nombre",
                            concepto=exc.existente) from None
        return {"concepto": concepto}

    @app.patch("/conceptos/{concepto_id}")
    async def editar_concepto(concepto_id: int, body: ConceptoBody,
                              cliente_id: str = Depends(require_tenant)) -> dict:
        """Edición PARCIAL: sólo se toca lo que vino en el body.

        `exclude_unset=True` no es un detalle: sin él, editar el nombre mandaría `precio_referencia:
        None` y borraría el precio. La clave ausente y el `null` explícito son cosas distintas.
        """
        cambios = body.model_dump(exclude_unset=True)
        store = _conceptos(cliente_id)
        try:
            concepto = await asyncio.to_thread(store.editar, concepto_id, cambios)
        except ConceptoInvalido as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from None
        except ConceptoDuplicado as exc:
            raise conflicto(CONCEPTO_DUPLICADO, "ya tenés un concepto con ese nombre",
                            concepto=exc.existente) from None
        if concepto is None:
            raise HTTPException(status_code=404, detail="concepto no encontrado")
        return {"concepto": concepto}

    @app.delete("/conceptos/{concepto_id}")
    async def borrar_concepto(concepto_id: int, cliente_id: str = Depends(require_tenant)) -> dict:
        """**Desactiva**, no borra. Un concepto borrado de verdad dejaría los presupuestos viejos
        apuntando a la nada y le arrancaría al grafo la serie histórica de ese precio."""
        concepto = await asyncio.to_thread(_conceptos(cliente_id).desactivar, concepto_id)
        if concepto is None:
            raise HTTPException(status_code=404, detail="concepto no encontrado")
        return {"concepto": concepto}

    return app
