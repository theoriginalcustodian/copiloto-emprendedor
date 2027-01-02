"""Activities de emisión, anulación y consulta de comprobantes (capa CLIENTE).

Separadas del workflow (mismo criterio que `afip_onboarding_activities`): corren fuera del sandbox de
Temporal, así que pueden importar el gateway y psycopg2. I/O bloqueante vía `asyncio.to_thread`.

**Reparto de responsabilidades:** acá NO se decide nada fiscal. El payload llega ya armado y validado
por `afip_rules` desde el workflow; estas funciones sólo hablan con AFIP y con la base. Si una regla
fiscal apareciera acá, existiría en dos lugares y se desincronizaría.
"""
from __future__ import annotations

from latido import con_latido
import asyncio
import time
import zlib
from contextlib import suppress
from datetime import date, datetime, timedelta, timezone

import psycopg2
from temporalio import activity
from temporalio.exceptions import ApplicationError

from afip_credential_store import autorizado_para_facturar
from afip_comprobante_store import ComprobanteDeOtroPedido, operacion_de
from afip_rules import (VENTANA_REPETIDA, VENTANA_REPETIDA_SIN_DOCUMENTO, arca_lo_rechazo, datos_fiscales_original,
                        motivo_puede_ser_la_misma, motivo_sin_respuesta, validar_anulacion)
from gasto_store import dos_decimales

# Máximo de la lectura en ARCA antes de anular. Por debajo de los 60 s del `start_to_close` de
# `buscar_comprobante`: la activity siempre alcanza a contestar, aunque sea sin datos fiscales.
TOPE_CONSULTA_ARCA_S = 40

_gateway_factory = None
_cred_store_factory = None
_perfil_store_factory = None
_comprobante_store_factory = None
_composio_gateway = None


def set_factura_deps(gateway_factory, cred_store_factory, perfil_store_factory,
                     comprobante_store_factory) -> None:
    """Inyecta las fábricas per-tenant. SYNC, se llama en el composition root del worker."""
    global _gateway_factory, _cred_store_factory, _perfil_store_factory, _comprobante_store_factory
    _gateway_factory = gateway_factory
    _cred_store_factory = cred_store_factory
    _perfil_store_factory = perfil_store_factory
    _comprobante_store_factory = comprobante_store_factory


def set_drive_deps(composio_gateway) -> None:
    """El gateway Composio para archivar el PDF en el Drive del emprendedor.

    Aparte de `set_factura_deps` y no dentro: el archivado es opcional y no comparte nada con la
    emisión. Un worker sin Composio cableado sigue emitiendo facturas — sólo no archiva.
    """
    global _composio_gateway
    _composio_gateway = composio_gateway


def _gateway_con_certificado(cliente_id: str, cuit: str):
    """Construye el gateway con el certificado ACTIVO del tenant. Fail-closed si no lo tiene.

    El ambiente sale de la credencial, NO de una constante: el certificado de producción sólo sirve
    contra el endpoint de producción. Antes se construía siempre en homologación, así que un tenant
    con credencial de producción emitía —o intentaba emitir— contra el ambiente equivocado.
    """
    return _conexion(cliente_id, cuit)[0]


def _conexion(cliente_id: str, cuit: str, *elegido: str) -> tuple:
    """El gateway y su ambiente, de la misma lectura: si el usuario cambia de ambiente en el medio, el
    libro no puede guardar uno distinto del que se usó para emitir. Sin `elegido`, el ambiente activo."""
    creds = _cred_store_factory(cliente_id).get(cuit, *elegido)
    if not creds:
        raise ApplicationError(
            f"el tenant no tiene certificado ARCA para el CUIT {cuit}",
            type="SinCertificado", non_retryable=True)
    ambiente = creds.get("ambiente", "dev")
    return _gateway_factory(cuit, creds["cert"], creds["key"], ambiente), ambiente


def _ambiente_activo(cliente_id: str, cuit: str) -> str | None:
    return (_cred_store_factory(cliente_id).get(cuit) or {}).get("ambiente")


def _cargar_contexto_sync(cliente_id: str, cuit: str) -> dict:
    perfil = _perfil_store_factory(cliente_id).get(cuit)
    creds = _cred_store_factory(cliente_id).get(cuit)
    tiene_cert = autorizado_para_facturar(creds)
    if perfil and isinstance(perfil.get("inicio_actividades"), date):
        perfil = {**perfil, "inicio_actividades": perfil["inicio_actividades"].isoformat()}
    return {"perfil": perfil, "tiene_certificado": tiene_cert, "ambiente": creds.get("ambiente", "dev") if creds else None}


@activity.defn
async def cargar_contexto_factura(cliente_id: str, cuit: str) -> dict:
    """Perfil fiscal + si el certificado ya puede facturar. El workflow lo necesita para validar antes de emitir."""
    return await asyncio.to_thread(_cargar_contexto_sync, cliente_id, cuit)


def _registrar_con_defensa_idem(store, *, idem_key: str, workflow_id: str, adoptada: bool = False,
                                **campos) -> tuple[int, bool]:
    """`store.registrar()` protegido contra la carrera de `idem_key` bajo concurrencia REAL.

    Entre el `por_idem_key` de arriba y este registro no hay lock: dos ejecuciones con la MISMA
    `idem_key` pueden pasar el chequeo ANTES de que cualquiera registre (spike FACTID, Experimento A,
    medido con `threading.Barrier` contra Postgres real). Para cuando llegan acá, las DOS ya hicieron
    su efecto real (emitieron en AFIP, o adoptaron una autorización ya existente) — esto no puede
    deshacerlo, sólo evitar perder el comprobante de la que pierde la carrera contra el índice único
    `afip_comprobantes_idem`.

    Antes de este fix esa perdedora levantaba `UniqueViolation` sin clasificar desde una activity sin
    `try/except` alrededor de `registrar()`: quedaba como activity failure, `UniqueViolation` no está
    en `non_retryable_error_types` de `REINTENTO_EMISION`, así que Temporal la reintentaba — y el
    reintento, con el MISMO `nro_reservado`, volvía a chocar contra el MISMO índice indefinidamente.

    Se registra IGUAL, sin `idem_key` (la clave ya la tiene la ganadora — la columna es UNIQUE, no se
    puede repetir): el comprobante es REAL y no puede quedar invisible en "mis facturas". Se loguea
    como alerta operativa porque esto es evidencia de una doble emisión fiscal real, no un duplicado
    limpio que el sistema pueda resolver solo — alguien tiene que decidir si corresponde una nota de
    crédito.

    Una factura `adoptada` no la emitió este pedido: si él ya tiene la suya, ésta es de otra venta que
    todavía no la registró. No se anota; el reintento contesta con la que este pedido ya tenía.
    """
    try:
        return store.registrar(idem_key=idem_key, workflow_id=workflow_id, **campos), False
    except psycopg2.errors.UniqueViolation:
        if adoptada:
            raise
        activity.logger.error(
            "ALERTA doble emisión real bajo la MISMA idem_key=%s (workflow=%s, nro=%s, cae=%s): "
            "otra ejecución ya registró con esta clave -- se registra igual, sin idem_key, para no "
            "perder el comprobante fiscal. Requiere revisión manual.",
            idem_key, workflow_id, campos.get("nro"), campos.get("cae"))
        return store.registrar(idem_key=None, workflow_id=workflow_id, **campos), True


# Cuántos comprobantes de ARCA que no están en el libro se miran, como mucho, antes de emitir.
MAX_SIN_REGISTRAR = 30
# Una factura puede llevar fecha de hasta 10 días después del día en que se emitió.
MARGEN_FECHA = timedelta(days=10)
# La que quedó en duda y la que se carga de nuevo pueden llevar cada una 10 días, para lados opuestos.
MARGEN_FACTURA = timedelta(days=20)
SIN_DOCUMENTO = 99
# Parte del tiempo de un intento en la que todavía se emite y se registra: 171 s de los 180.
PARTE_UTIL_DEL_INTENTO = 0.95


def _cae(info: dict) -> str:
    # `FECompConsultar` lo devuelve en `CodAutorizacion`; `FECAESolicitar`, en `CAE`.
    return str(info.get("CodAutorizacion") or info.get("CAE") or "")


def _asociados(info: dict) -> list[tuple[int, int, int]]:
    """`CbtesAsoc` de una consulta: `{"CbteAsoc": [...]}`, un objeto solo, o la lista directa."""
    valor = info.get("CbtesAsoc") or []
    if isinstance(valor, dict):
        valor = valor.get("CbteAsoc", valor)
    if isinstance(valor, dict):
        valor = [valor]
    return [(int(a["Tipo"]), int(a["PtoVta"]), int(a["Nro"])) for a in valor or []]


def _mismos_datos(info: dict, payload: dict, campos: tuple[str, ...]) -> bool:
    """Compara sólo lo que ARCA mandó: un campo ausente no contradice."""
    return all(info.get(c) in (None, "") or float(info[c]) == float(payload.get(c) or 0)
               for c in campos)


def _venta(cuit: str, payload: dict, ambiente: str | None) -> dict:
    return {"cuit": cuit, "tipo_cbte": int(payload["CbteTipo"]), "punto_venta": int(payload["PtoVta"]),
            "ambiente": ambiente, "doc_tipo": payload.get("DocTipo"), "doc_nro": payload.get("DocNro"),
            "total": payload.get("ImpTotal")}


def _anotar_rechazo(store, nro: int, venta: dict) -> None:
    """Best-effort: lo que hay que contestar es el rechazo.

    Sin esta marca el número queda como un pedido sin respuesta: se pregunta de más y, si otro sistema
    lo usó para una factura igual, se la toma por propia.
    """
    try:
        store.anotar_pedido(nro=nro, rechazado=True, **venta)
    except Exception as exc:  # noqa: BLE001
        activity.logger.warning("no se pudo anotar el rechazo del número %s: %s", nro, type(exc).__name__)


def _pedido_que_salio(gateway, store, cuit: str, payload: dict, *, ultimo: int,
                      ambiente: str) -> tuple[int, dict] | None:
    """La factura igual que se le pidió a ARCA y salió sin que Odobi se enterara, o `None`.

    El número va fijo en cada pedido, así que se pregunta por ése: no importa cuántos comprobantes hubo
    después ni cuánto hace.
    """
    venta = _venta(cuit, payload, ambiente)
    for nro in store.nros_pedidos(**venta):
        if nro > ultimo:
            break
        info = gateway.info_comprobante(numero=nro, punto_venta=venta["punto_venta"], tipo_cbte=venta["tipo_cbte"])
        if not _cae(info):
            raise RuntimeError(f"ARCA no devolvió el comprobante {venta['punto_venta']}-{nro}")
        fila = store.get(cuit=cuit, tipo_cbte=venta["tipo_cbte"], punto_venta=venta["punto_venta"], nro=nro,
                         ambiente=ambiente) or {}
        if fila.get("cae") != _cae(info) and _mismos_datos(info, payload, ("DocTipo", "DocNro", "ImpTotal")):
            return nro, info
    return None


def _pedido_de_esta_operacion(cliente_id: str, gateway, store, pendientes: list[dict], cuit: str, idem_key: str,
                              *, ambiente: str) -> tuple[dict, dict] | None:
    """Lo que esta misma operación ya pidió y salió, `(pedido, info)`, aunque la venta haya cambiado.

    Una operación da una sola factura: si cambió el cliente o el importe, la que salió no se encuentra
    buscando una igual a la de ahora."""
    for p in pendientes:
        if p["operacion"] != operacion_de(idem_key):
            continue
        suyo = gateway
        if p["cuit"] != cuit:
            try:
                suyo, _ = _conexion(cliente_id, p["cuit"], ambiente)
            except ApplicationError:
                raise _por_revisar(f"ya se pidió con el CUIT {p['cuit']}, que no está vinculado") from None
        info = _salio(suyo, store, p, suyo.ultimo_comprobante(punto_venta=p["punto_venta"], tipo_cbte=p["tipo_cbte"]))
        if info:
            if p["cuit"] != cuit:
                raise _por_revisar(f"ya salió la {p['punto_venta']}-{p['nro']} con el CUIT {p['cuit']}")
            return p, info
    return None


class _SinComprobante(RuntimeError):
    """ARCA contestó por ese número sin decir qué factura es."""


def _salio(gateway, store, p: dict, ultimo: int) -> dict | None:
    """La respuesta de ARCA por el pedido `p`, o `None` si no salió."""
    if p["nro"] > ultimo:
        return None                                     # todavía puede llegar: sigue pendiente
    info = gateway.info_comprobante(numero=p["nro"], punto_venta=p["punto_venta"], tipo_cbte=p["tipo_cbte"])
    if not _cae(info):
        raise _SinComprobante(f"ARCA no devolvió el comprobante {p['punto_venta']}-{p['nro']}")
    if _mismos_datos(info, {"DocTipo": p["doc_tipo"], "DocNro": p["doc_nro"], "ImpTotal": p["total"]},
                     ("DocTipo", "DocNro", "ImpTotal")):
        return info
    _descartar(store, p)                                # ese número ya es de otra: no se pregunta más
    return None


def _recuperar_las_de_otras_ventas(cliente_id: str, gateway, store, pendientes: list[dict], payload: dict, idem_key: str, *,
                                   cuit: str, ultimo: int) -> list[dict]:
    """Suma al libro lo que se pidió por OTRA venta y salió sin que Odobi se enterara.

    No se sabe si la de ahora es esa misma, cargada de otra forma: presupuesto corregido, otro borrador, el
    chat. Por eso se hace antes de emitir, y la persona decide (`_frenar_si_es_repetida`). Devuelve los pedidos
    por los que ya no se puede preguntar: tampoco se callan."""
    from afip_gateway import ErrorAfip

    propia = cuit, int(payload["PtoVta"]), int(payload["CbteTipo"])
    gateways, ultimos, sin_respuesta = {cuit: gateway}, {propia: ultimo}, []
    for p in reversed(pendientes):      # del mismo número, el último que lo pidió: el anterior no había llegado
        if p["operacion"] == operacion_de(idem_key):
            continue
        if not p["operacion"].startswith("presu-") and p["cuit"] == cuit and _es_la_pedida(p, payload):
            continue                    # una suelta no se reabre: cargarla de nuevo igual es cómo se recupera
        serie = p["cuit"], p["punto_venta"], p["tipo_cbte"]
        if p["cuit"] not in gateways:
            try:
                gateways[p["cuit"]] = _conexion(cliente_id, p["cuit"], p["ambiente"])[0]
            except ApplicationError as exc:
                # Ese CUIT ya no está vinculado: no se puede consultar, así que el pedido va a la pregunta.
                activity.logger.warning("un pedido sin respuesta es de un CUIT sin credencial: %s", type(exc).__name__)
                sin_respuesta.append(p)
                continue
        try:
            if serie not in ultimos:
                ultimos[serie] = gateways[p["cuit"]].ultimo_comprobante(punto_venta=serie[1], tipo_cbte=serie[2])
            info = _salio(gateways[p["cuit"]], store, p, ultimos[serie])
        except _SinComprobante:
            # ARCA no dice qué factura es ese número: no se sabe si salió, y la persona decide.
            sin_respuesta.append(p)
            continue
        except ErrorAfip as exc:
            if serie == propia or not arca_lo_rechazo(str(exc)):
                raise                                   # no se sabe: no se emite
            try:                                        # punto dado de baja: se pregunta por el número solo
                info = _salio(gateways[p["cuit"]], store, p, p["nro"])
            except (ErrorAfip, _SinComprobante) as otra:
                if isinstance(otra, ErrorAfip) and not arca_lo_rechazo(str(otra)):
                    raise
                sin_respuesta.append(p)                 # no traba las demás ventas: se pregunta una vez
                continue
        if info:
            numero = {"cuit": serie[0], "tipo_cbte": serie[2], "punto_venta": serie[1], "nro": p["nro"],
                      "ambiente": p["ambiente"]}
            store.anotar_recuperada(**numero)
            with suppress(ComprobanteDeOtroPedido):     # ya entró, a nombre de otro que pidió ese número
                _registrar_con_defensa_idem(
                    store, idem_key=p["idem_key"], workflow_id=p["workflow_id"], **numero, cae=_cae(info),
                    cae_vto=_fecha(info.get("FchVto") or info.get("CAEFchVto")),
                    fecha_emision=_fecha(info.get("CbteFch")), doc_tipo=p["doc_tipo"], doc_nro=str(p["doc_nro"] or ""),
                    receptor_nombre=p["receptor_nombre"] or None, total=p["total"])
    return sin_respuesta


def _ya_emitido_en_arca(gateway, store, cuit: str, payload: dict, *, ultimo: int,
                        desde: int, ambiente: str) -> tuple[int, dict] | None:
    """El comprobante de este mismo pedido que ARCA autorizó y Odobi no registró, o `None`.

    Puede ser de un pedido anterior que terminó en duda: una nota de crédito se busca desde la fecha de
    la factura que anula, y una factura, desde unos días antes de la suya.

    De las facturas anteriores al número reservado se adopta la que coincide sólo si es una: con dos no
    se sabe cuál es la de esta cuenta y cuál la de otro sistema.

    Desde el reservado se pregunta siempre en ARCA. Más atrás ahorran consultas sólo las filas de este
    ambiente: de las que no dicen el suyo no se sabe si son estos números o los del otro.
    """
    if ultimo < desde - 1:
        raise RuntimeError(f"ARCA iba por el {desde - 1} al reservar y ahora va por el {ultimo}")
    pv, tipo = int(payload["PtoVta"]), int(payload["CbteTipo"])
    asoc = _asociados(payload)
    if not asoc:
        pedido = _pedido_que_salio(gateway, store, cuit, payload, ultimo=ultimo, ambiente=ambiente)
        if pedido:
            return pedido
    limite = _fecha(payload.get("CbteFch"))
    limite = limite - MARGEN_FACTURA if limite else None
    if asoc:
        tipo_o, pv_o, nro_o = asoc[0]
        original = store.get(cuit=cuit, tipo_cbte=tipo_o, punto_venta=pv_o, nro=nro_o,
                             ambiente=ambiente) or {}
        limite = _fecha(original.get("fecha_emision"))
        limite = limite - MARGEN_FECHA if limite else None
    tope = MAX_SIN_REGISTRAR + 1
    if asoc:
        mirar = list(range(ultimo, desde - 1, -1)[:tope])
    else:
        # De menor a mayor: si dos ventas iguales quedaron sin registrar, cada una toma la suya.
        mirar = list(range(desde, ultimo + 1)[:tope])
    mirar += store.nros_sin_registrar(cuit=cuit, tipo_cbte=tipo, punto_venta=pv, desde=1,
                                      hasta=desde - 1, despues_de=limite, tope=tope - len(mirar),
                                      ambiente=ambiente)
    anteriores = []
    for vistos, nro in enumerate(mirar):
        if vistos == MAX_SIN_REGISTRAR and not asoc and nro < desde:
            break                                       # otro sistema usa el punto de venta: no se frena
        if vistos == MAX_SIN_REGISTRAR:
            raise _por_revisar(f"hay más de {MAX_SIN_REGISTRAR} comprobantes para comparar")
        info = gateway.info_comprobante(numero=nro, punto_venta=pv, tipo_cbte=tipo)
        if not _cae(info):
            raise RuntimeError(f"ARCA no devolvió el comprobante {pv}-{nro}")
        fecha = _fecha(info.get("CbteFch"))
        if limite and fecha and fecha < limite:
            break
        if asoc:
            de_quien = _asociados(info)
            if asoc[0] in de_quien:
                if not _mismos_datos(info, payload, ("ImpTotal",)):
                    raise _por_revisar(f"la nota de crédito {nro} es de esta factura por otro importe")
                return nro, info
        fila = store.get(cuit=cuit, tipo_cbte=tipo, punto_venta=pv, nro=nro, ambiente=ambiente) or {}
        if _cae(info) == fila.get("cae"):
            if asoc and not de_quien and fila.get("cbte_asoc_nro") == asoc[0][2]:
                return nro, info
            continue                                    # ya registrado: es de otro pedido
        if asoc:
            if not de_quien and _mismos_datos(info, payload, ("DocTipo", "DocNro", "ImpTotal")):
                raise _por_revisar(f"la nota de crédito {nro} no dice qué factura anula")
        elif _mismos_datos(info, payload, ("DocTipo", "DocNro", "ImpTotal")):
            if nro >= desde:
                return nro, info
            anteriores.append((nro, info))
    return anteriores[0] if len(anteriores) == 1 else None


def _por_revisar(detalle: str) -> ApplicationError:
    return ApplicationError(detalle, type="ComprobantePorRevisar", non_retryable=True)


def _es_la_pedida(salio: dict, payload: dict) -> bool:
    # Con otro punto de venta o tipo, el PDF del borrador llevaría el número de otro comprobante.
    vendido = {"PtoVta": salio.get("punto_venta"), "CbteTipo": salio.get("tipo_cbte"),
               "DocTipo": salio.get("doc_tipo"), "DocNro": salio.get("doc_nro"), "ImpTotal": salio.get("total")}
    return _mismos_datos(vendido, payload, tuple(c for c in vendido if c in payload))


def _avisar_si_es_recuperada(payload: dict, punto_venta: int, nro: int, fecha: date | None, desde: int,
                             salio: dict, de_otro_borrador: bool = False) -> None:
    """Si la factura que se devuelve es una anterior y no la que se pidió, la persona tiene que saberlo.

    Se llama con ella ya en el libro: si igual quiere otra, el próximo borrador la emite. Con el mismo
    documento, importe y fecha es la misma venta y no hace falta avisar.
    """
    if _asociados(payload):
        return
    if de_otro_borrador or not _es_la_pedida(salio, payload):
        raise ApplicationError(f"{punto_venta}-{nro}" + (f" del {fecha:%d/%m/%Y}" if fecha else "")
                               + f", por ${dos_decimales(salio['total'])}"
                               + (f" a {salio['receptor_nombre']}" if salio.get("receptor_nombre") else ""),
                               type="FacturaRecuperadaDistinta", non_retryable=True)
    otra_fecha = fecha is not None and fecha != _fecha(payload.get("CbteFch"))
    sin_documento = int(payload.get("DocTipo") or SIN_DOCUMENTO) == SIN_DOCUMENTO
    if otra_fecha or (sin_documento and nro < desde):
        raise ApplicationError(f"{punto_venta}-{nro}" + (f" del {fecha:%d/%m/%Y}" if fecha else ""),
                               type="FacturaRecuperada", non_retryable=True)


def _devolver_registrado(ya: dict, payload: dict, nro_reservado: int | None, cuit: str) -> dict:
    """Entrega lo que esta operación ya tiene en el libro sólo si es lo que se está pidiendo.

    Pudo haberla registrado otra venta, y desde entonces pudo cambiar el CUIT o anularse."""
    if ya.pop("anulada", False):
        raise ApplicationError(f"{ya['punto_venta']}-{ya['nro']}", type="FacturaYaAnulada", non_retryable=True)
    if ya["cuit"] != cuit:
        raise _por_revisar(f"ya salió la {ya['punto_venta']}-{ya['nro']} con el CUIT {ya['cuit']}")
    # Puede ser la que recuperó un intento que se cortó antes de avisar. Si es de otro borrador se avisa siempre: con el
    # mismo total puede llevar otro detalle, y el PDF se armaría con el de éste.
    _avisar_si_es_recuperada(payload, ya["punto_venta"], ya["nro"], _fecha(ya.get("fecha_emision")),
                             nro_reservado or 0, ya, de_otro_borrador=not ya.pop("exacta", True))
    return {"ok": True, "duplicado": True, **ya}


def _ya_registrado(gateway, store, cuit: str, idem_key: str, ambiente: str) -> dict | None:
    """El comprobante que esta operación ya emitió en este ambiente.

    De una fila vieja no se sabe el ambiente: se pregunta en ARCA si ese número tiene ese CAE. Si ARCA
    no contesta o contesta sin CAE, levanta y no se emite.
    """
    ya = store.por_idem_key(idem_key, ambiente=ambiente)
    if not ya or ya.get("ambiente") or ya["cuit"] != cuit:
        return ya
    numero = {"punto_venta": int(ya["punto_venta"]), "tipo_cbte": int(ya["tipo_cbte"])}
    if int(ya["nro"]) > gateway.ultimo_comprobante(**numero):
        return None
    info = gateway.info_comprobante(numero=int(ya["nro"]), **numero)
    if not _cae(info):
        raise RuntimeError(f"ARCA no devolvió el comprobante {ya['punto_venta']}-{ya['nro']}")
    return ya if _cae(info) == ya["cae"] else None


def _frenar_si_es_repetida(store, cuit: str, payload: dict, ambiente: str, idem_key: str,
                          aceptada: int | None, sin_respuesta: list[dict],
                          desde: str | None = None, esperaba: bool = False) -> dict | None:
    """Levanta `FacturaRepetida`, o devuelve el comprobante que ESTE pedido ya registró.

    Pregunta si ésta puede ser la misma venta que otra: una igual reciente, una recuperada que la persona no vio,
    la de un presupuesto que éste corrige, o un pedido por el que ARCA ya no contesta. Nombra todas, y su `id` es
    la más nueva: aceptarla es haberlas visto. Los pedidos sin respuesta no están en el libro: su `id` es negativo y sale
    de cuáles son, así que el «sí» vale sólo para los que se nombraron."""
    doc_tipo = payload.get("DocTipo")
    ventana = VENTANA_REPETIDA_SIN_DOCUMENTO if doc_tipo == SIN_DOCUMENTO else VENTANA_REPETIDA
    if desde:       # una pendiente de ayer: la misma venta pudo cargarse y salir aparte mientras ésta esperaba
        ventana = max(ventana, datetime.now(timezone.utc) - datetime.fromisoformat(desde))
    # El «sí, es otra» vale para las ventas siguientes, pero no para la que puede ser la misma: un presupuesto de la
    # familia, o una igual reciente. Ésas preguntan aunque se haya contestado en otra; se anota quién contestó para
    # no preguntarle dos veces.
    familia, propia = store.familia(idem_key) if sin_respuesta else set(), operacion_de(idem_key)
    sin_respuesta = [p for p in sin_respuesta if propia not in p["avisado"] and (
        not p["avisado"] or p["operacion"] in familia or p["hace"] < ventana and _mismo_cliente_e_importe(p, payload))]
    if sin_respuesta:
        clave = _clave_sin_respuesta(sin_respuesta)
        if aceptada != clave:
            p = sin_respuesta[0]
            _preguntar({"id": clave, "punto_venta": p["punto_venta"], "nro": p["nro"],
                        "emitida_at": datetime.now(timezone.utc).isoformat()}, motivo_sin_respuesta(sin_respuesta))
        for p in sin_respuesta:
            store.anotar_avisado(por=propia, **{c: p[c] for c in (
                "nro", "operacion", "cuit", "tipo_cbte", "punto_venta", "ambiente", "doc_tipo", "doc_nro", "total")})
    aceptada = max(aceptada or 0, 0)
    igual = store.igual_reciente(
        cuit=cuit, ambiente=ambiente, doc_tipo=doc_tipo, doc_nro=str(payload.get("DocNro") or ""),
        total=payload.get("ImpTotal"), despues_de_id=aceptada, idem_key=idem_key, ventana=ventana)
    if igual and igual.pop("propia"):       # la registró otro intento de este pedido mientras mirábamos
        return store.por_idem_key(idem_key, ambiente=ambiente)
    sin_ver = store.recuperadas_sin_ver(ambiente=ambiente)
    if any(r["id"] <= aceptada for r in sin_ver):
        store.anotar_vistas(hasta_id=aceptada, ambiente=ambiente)
    recuperadas = [r for r in sin_ver if r["id"] > (aceptada or 0)]
    ya = {r["id"] for r in recuperadas}
    familia = [f for f in store.facturas_de_la_familia(idem_key, ambiente=ambiente)
               if f["id"] > (aceptada or 0) and f["id"] not in ya]
    parecidas = []
    if esperaba and desde:      # no salió y quedó pendiente: la misma venta pudo cargarse aparte con otro importe o sin documento
        vistas = ya | {f["id"] for f in familia} | ({igual["id"]} if igual else set())
        parecidas = store.parecidas_desde(
            datetime.fromisoformat(desde), ambiente=ambiente, doc_tipo=doc_tipo, doc_nro=str(payload.get("DocNro") or ""),
            total=payload.get("ImpTotal"), despues_de_id=aceptada, menos=vistas)
    if parecidas:
        _preguntar(max([*recuperadas, *familia, *parecidas, *([igual] if igual else [])], key=lambda f: f["id"]),
                   motivo_puede_ser_la_misma(recuperadas, familia, igual if igual and igual["id"] not in ya | {f["id"] for f in familia} else None,
                                             cuit, parecidas))
    if recuperadas or familia or igual and igual["cuit"] != cuit:
        ya |= {f["id"] for f in familia}
        _preguntar(max([*recuperadas, *familia, *([igual] if igual else [])], key=lambda f: f["id"]),
                   motivo_puede_ser_la_misma(recuperadas, familia, igual if igual and igual["id"] not in ya else None, cuit))
    if igual:
        del igual["cuit"]
        raise ApplicationError("ya hay una factura igual reciente", igual,
                               type="FacturaRepetida", non_retryable=True)


def _mismo_cliente_e_importe(p: dict, payload: dict) -> bool:
    return _mismos_datos({"DocTipo": p["doc_tipo"], "DocNro": p["doc_nro"], "ImpTotal": p["total"]}, payload,
                         ("DocTipo", "DocNro", "ImpTotal"))


def _clave_sin_respuesta(pedidos: list[dict]) -> int:
    campos = ("cuit", "tipo_cbte", "punto_venta", "nro", "operacion", "total", "doc_nro")
    return -1 - zlib.crc32(repr(sorted([str(p[c]) for c in campos] for p in pedidos)).encode())


def _preguntar(factura: dict, motivo: str):
    raise ApplicationError("puede ser la misma venta que otra", {
        **{c: factura[c] for c in ("id", "punto_venta", "nro", "emitida_at")}, "motivo": motivo},
        type="FacturaRepetida", non_retryable=True)


def _descartar(store, p: dict) -> None:
    """Deja de preguntar por ese pedido: su número es de otra."""
    _anotar_rechazo(store, p["nro"], {c: v for c, v in p.items()
                                      if c not in ("nro", "rechazado", "operacion", "avisado", "hace")}
                    | {"descartado": True})


class _IntentoVencido(RuntimeError):
    pass


def _exigir_vigente(vence: float | None) -> None:
    if vence is not None and time.monotonic() >= vence:
        raise _IntentoVencido("se terminó el tiempo de este intento")


def _emitir_sync(cliente_id: str, cuit: str, payload: dict, idem_key: str,
                 workflow_id: str, receptor_nombre: str = "",
                 nro_reservado: dict | int | None = None, vence: float | None = None,
                 control_repetida: dict | None = None) -> dict:
    """Emite en AFIP y registra el comprobante. Idempotente en dos capas.

    Capa 1 — la base: si `idem_key` ya tiene un comprobante registrado, se devuelve ese sin volver a
    emitir. Cubre el reintento después de un éxito completo.

    Capa 2 — ARCA: antes de emitir se busca el comprobante de este pedido entre los que ARCA autorizó
    y el libro no tiene (`_ya_emitido_en_arca`). Cubre la respuesta perdida, también la de una
    anulación anterior. Si no se puede saber, no se emite. El número va fijo en el pedido, así que un
    pedido que llega tarde y su reintento no pueden salir los dos.

    `nro_reservado` lo decide el workflow y es desde dónde se busca una factura; no se recalcula en un
    reintento. Trae el ambiente donde se reservó, que es donde se emite. Un número suelto es de una
    historia anterior a E1.56. Default `None` para no romper el replay de las ejecuciones que
    arrancaron con 6 argumentos (mismo criterio que `receptor_nombre`).

    `vence` (`time.monotonic`) es cuándo se termina el tiempo de este intento. El hilo sigue vivo
    después, pero ya no emite ni registra: el workflow pudo haber contestado que no se confirmó, y una
    factura que entra al libro más tarde parecería de otra venta al cargarla de nuevo.

    `control_repetida` (`{"aceptada": id | None}`, sólo facturas): si ya hay una igual reciente que la
    persona no aceptó, no se emite y se levanta `FacturaRepetida`. `None` = sin control.
    """
    store = _comprobante_store_factory(cliente_id)
    # Se emite donde se reservó: si el usuario cambia de ambiente, el reintento sigue siendo el mismo.
    reserva = nro_reservado if isinstance(nro_reservado, dict) else {"nro": nro_reservado}
    nro_reservado = reserva["nro"]
    gateway, ambiente = _conexion(cliente_id, cuit, *([reserva["ambiente"]] if "ambiente" in reserva else []))
    payload = dict(payload)                              # `ambiente` es nuestro: no viaja a ARCA
    if payload.pop("ambiente", ambiente) != ambiente:
        raise _por_revisar("la factura que se anula es del otro ambiente de ARCA")
    ya = _ya_registrado(gateway, store, cuit, idem_key, ambiente)
    if ya:
        return _devolver_registrado(ya, payload, nro_reservado, cuit)

    punto_venta = int(payload["PtoVta"])
    tipo_cbte = int(payload["CbteTipo"])

    # `CbtesAsoc` es lo que convierte a este comprobante en la nota de crédito que anula a otro, y no
    # en una NC suelta (ver `armar_payload_nota_credito`). Guardar ese puntero en NUESTRO libro —en la
    # MISMA escritura que el CAE— es lo que después permite preguntar "¿esta factura ya tiene una NC?"
    # sin depender del flag `estado`, que lo escribe un UPDATE posterior y separado que puede fallar.
    _asoc = (payload.get("CbtesAsoc") or [None])[0]
    cbte_asoc_nro = (int(_asoc["Nro"])
                     if isinstance(_asoc, dict) and _asoc.get("Nro") is not None else None)

    ultimo = gateway.ultimo_comprobante(punto_venta=punto_venta, tipo_cbte=tipo_cbte)
    desde = nro_reservado if nro_reservado is not None else ultimo + 1
    salio = _venta(cuit, payload, ambiente)
    pendientes = [] if _asoc else store.pedidos_sin_resolver(ambiente=ambiente)
    propio = _pedido_de_esta_operacion(cliente_id, gateway, store, pendientes, cuit, idem_key, ambiente=ambiente)
    if propio:
        # Se registra lo que salió, con sus datos, no lo que dice el borrador de ahora.
        salio, info = propio
        previo = salio["nro"], info
        punto_venta, tipo_cbte = salio["punto_venta"], salio["tipo_cbte"]
        receptor_nombre = salio["receptor_nombre"]
        if not _es_la_pedida(salio, payload):
            store.anotar_recuperada(cuit=cuit, tipo_cbte=tipo_cbte, punto_venta=punto_venta, nro=salio["nro"],
                                    ambiente=ambiente)
    else:
        if control_repetida is not None and not _asoc:
            # Antes de buscar una igual: la de otra operación queda a nombre de la suya, no de ésta.
            sin_respuesta = _recuperar_las_de_otras_ventas(cliente_id, gateway, store, pendientes, payload, idem_key,
                                                           cuit=cuit, ultimo=ultimo)
        previo = _ya_emitido_en_arca(gateway, store, cuit, payload, ultimo=ultimo, desde=desde,
                                     ambiente=ambiente)
    if previo is not None:
        nro, info = previo
        activity.logger.warning("el comprobante %s-%s ya estaba autorizado en ARCA: se adopta en vez "
                                "de reemitir", punto_venta, nro)
        cae_vto = _fecha(info.get("FchVto") or info.get("CAEFchVto"))
        cae, resultado, fecha = _cae(info), "A", _fecha(info.get("CbteFch"))
        fila = store.get(cuit=cuit, tipo_cbte=tipo_cbte, punto_venta=punto_venta, nro=nro, ambiente=ambiente)
        if fila and fila["cae"] == cae:
            ambiente = fila.get("ambiente")     # ya estaba, quizá sin ambiente: es ésa y no otra más
    else:
        from afip_gateway import NumeroOcupado, RechazoAfip

        anotado = {**salio, "idem_key": idem_key, "workflow_id": workflow_id, "receptor_nombre": receptor_nombre}

        # El intento anterior de este pedido puede seguir vivo y haber registrado mientras mirábamos.
        ya = _ya_registrado(gateway, store, cuit, idem_key, ambiente)
        if ya:
            return _devolver_registrado(ya, payload, nro_reservado, cuit)
        if control_repetida is not None and not _asoc:
            ya = _frenar_si_es_repetida(store, cuit, payload, ambiente, idem_key,
                                        control_repetida.get("aceptada"), sin_respuesta,
                                        control_repetida.get("desde"), control_repetida.get("esperaba", False))
            if ya:
                return _devolver_registrado(ya, payload, nro_reservado, cuit)
        if not _asoc:
            store.anotar_pedido(nro=ultimo + 1, **anotado)
        try:
            _exigir_vigente(vence)      # después de anotar, que pudo demorar: es lo último antes de pedir
            # El número va fijo: si otro pedido lo ocupó, ARCA rechaza éste en vez de dar el siguiente.
            res = gateway.emitir({**payload, "CbteDesde": ultimo + 1, "CbteHasta": ultimo + 1})
        except RechazoAfip as exc:
            # Rechazo de negocio: NO se reintenta. Es un resultado, no una falla.
            if not _asoc:
                _anotar_rechazo(store, ultimo + 1, anotado)
            raise ApplicationError(str(exc), type="RechazoAfip", non_retryable=True) from None
        except (NumeroOcupado, _IntentoVencido):     # se sabe que este pedido no salió
            if not _asoc:
                _anotar_rechazo(store, ultimo + 1, anotado)
            raise
        nro, cae, cae_vto, resultado = res.numero, res.cae, res.cae_vto, res.resultado
        fecha = _fecha(payload.get("CbteFch"))

    _exigir_vigente(vence)
    comprobante_id, hubo_alerta = _registrar_con_defensa_idem(
        store, idem_key=idem_key, workflow_id=workflow_id,
        adoptada=previo is not None and not _asoc,
        cuit=cuit, tipo_cbte=tipo_cbte, punto_venta=punto_venta, nro=nro, cae=cae,
        cae_vto=cae_vto, fecha_emision=fecha,
        doc_tipo=salio["doc_tipo"], doc_nro=str(salio["doc_nro"] or ""),
        receptor_nombre=receptor_nombre or None, cbte_asoc_nro=cbte_asoc_nro,
        total=salio["total"], ambiente=ambiente)
    if previo is not None:
        _avisar_si_es_recuperada(payload, punto_venta, nro, fecha, desde, salio,
                                 de_otro_borrador=salio.get("idem_key", idem_key) != idem_key)
    return {"ok": True, "duplicado": previo is not None, "id": comprobante_id, "cae": cae,
            "cae_vto": cae_vto.isoformat() if cae_vto else None,
            "nro": nro, "tipo_cbte": tipo_cbte, "punto_venta": punto_venta,
            "resultado": resultado, "alerta_doble_emision": hubo_alerta}


@activity.defn
async def reservar_numero_comprobante(cliente_id: str, cuit: str, punto_venta: int,
                                      tipo_cbte: int) -> dict:
    """Devuelve el número que se va a emitir (`último autorizado + 1`) y de qué ambiente es.
    **Read-only: no escribe nada.** El workflow se lo pasa a `emitir_comprobante` sin mirarlo.

    Existe para que el número lo decida el WORKFLOW y no la activity de emisión. Temporal guarda el
    resultado en el event history, así que un reintento de la emisión reusa el MISMO número en vez de
    recalcularlo contra un contador de AFIP que ya avanzó. Sin esto, el check-before-act de
    `emitir_comprobante` interroga un número que nunca se emitió y no puede detectar la autorización
    perdida (ver el docstring de `_emitir_sync`).
    """
    return await asyncio.to_thread(_reservar_numero_sync, cliente_id, cuit, punto_venta, tipo_cbte)


def _reservar_numero_sync(cliente_id: str, cuit: str, punto_venta: int, tipo_cbte: int) -> dict:
    gateway, ambiente = _conexion(cliente_id, cuit)
    return {"nro": gateway.ultimo_comprobante(punto_venta=punto_venta, tipo_cbte=tipo_cbte) + 1,
            "ambiente": ambiente}


@activity.defn
async def emitir_comprobante(cliente_id: str, cuit: str, payload: dict, idem_key: str,
                             workflow_id: str, receptor_nombre: str = "",
                             nro_reservado: dict | int | None = None,
                             control_repetida: dict | None = None) -> dict:
    """`receptor_nombre` y `nro_reservado` con default para no romper el replay de las ejecuciones que
    arrancaron con 5 y 6 argumentos. `receptor_nombre` va aparte del payload porque el WSFE no lo pide:
    AFIP identifica al receptor por tipo y número de documento, así que el nombre no viaja en el
    comprobante — pero es lo primero que una persona busca al abrir una factura vieja."""
    # `con_latido` (item #12): la emisión bloquea el hilo hasta ~3 min contra el WS de AFIP. Latir deja
    # que Temporal distinga "lento" de "muerto" en segundos en vez de esperar el start_to_close entero.
    # ⚠️ Latir NO cambia la semántica de reintento: el guard anti-doble-emisión sigue siendo mirar en
    # ARCA antes de emitir, con el número fijo. Esto sólo acelera la DETECCIÓN de un worker caído.
    tope = activity.info().start_to_close_timeout
    vence = time.monotonic() + tope.total_seconds() * PARTE_UTIL_DEL_INTENTO if tope else None
    extra = {"control_repetida": control_repetida} if control_repetida is not None else {}
    return await con_latido(
        asyncio.to_thread(_emitir_sync, cliente_id, cuit, payload, idem_key, workflow_id,
                          receptor_nombre, nro_reservado, vence, **extra))


def _buscar_emision_registrada_sync(cliente_id: str, cuit: str, payload: dict, idem_key: str,
                                    nro_reservado: dict) -> dict | None:
    ambiente = nro_reservado["ambiente"]
    ya = _comprobante_store_factory(cliente_id).por_idem_key(idem_key, ambiente=ambiente)
    if not ya:
        return None
    if ya.get("ambiente") != ambiente:
        raise _por_revisar(f"este pedido ya figura con la {ya['punto_venta']}-{ya['nro']}")
    return _devolver_registrado(ya, payload, nro_reservado["nro"], cuit)


@activity.defn
async def buscar_emision_registrada(cliente_id: str, cuit: str, payload: dict, idem_key: str,
                                    nro_reservado: dict) -> dict | None:
    """La factura de este pedido si quedó en el libro, o `None`. Sólo lee la base: ni ARCA ni certificado.

    La usa el workflow cuando `emitir_comprobante` falló en todos sus intentos: uno pudo registrar y
    cortarse antes de contestar. Darla por no emitida haría que al cargarla de nuevo salga otra."""
    return await asyncio.to_thread(_buscar_emision_registrada_sync, cliente_id, cuit, payload, idem_key,
                                   nro_reservado)


def _generar_pdf_sync(cliente_id: str, cuit: str, template: str, params: dict,
                      nro: int, tipo_cbte: int, punto_venta: int, *donde_salio: str) -> dict:
    gateway, ambiente = _conexion(cliente_id, cuit, *donde_salio)
    nombre = f"{cuit}_{tipo_cbte:03d}_{punto_venta:05d}_{nro:08d}"
    pdf = gateway.generar_pdf(template=template, params=params, nombre_archivo=nombre)

    # `adjuntar_pdf` y NO `registrar`: esto es una actualización PARCIAL de un comprobante que ya
    # existe. `registrar` es un upsert completo cuyo `estado` default es "emitida", así que pisaba el
    # estado — y como el PDF se genera después del CAE, una factura anulada en el medio volvía sola a
    # "emitida" al terminar su PDF.
    _comprobante_store_factory(cliente_id).adjuntar_pdf(
        cuit=cuit, tipo_cbte=tipo_cbte, punto_venta=punto_venta, nro=nro,
        pdf_url=pdf.url, pdf_expira_at=pdf.expira_at, params_pdf=params, ambiente=ambiente)
    return {"url": pdf.url, "nombre": pdf.nombre,
            "expira_at": pdf.expira_at.isoformat() if pdf.expira_at else None}


@activity.defn
async def generar_pdf_comprobante(cliente_id: str, cuit: str, template: str, params: dict,
                                  nro: int, tipo_cbte: int, punto_venta: int,
                                  ambiente: str | None = None) -> dict:
    """Genera el PDF. ⚠️ La URL expira a las 24 h y NO la re-hosteamos: la UI debe avisarlo.

    `ambiente`: donde salió el comprobante. `None` es de una historia anterior a E1.180: el activo."""
    return await asyncio.to_thread(_generar_pdf_sync, cliente_id, cuit, template, params,
                                   nro, tipo_cbte, punto_venta, *([ambiente] if ambiente else []))


def _archivar_en_drive_sync(cliente_id: str, cuit: str, tipo_cbte: int, punto_venta: int,
                            nro: int, pdf_url: str, ambiente: str | None = None) -> dict:
    """Copia el PDF al Drive del emprendedor si él lo activó en Ajustes.

    Falla BLANDO en todos sus caminos: la factura ya tiene CAE y existe en AFIP. Ni el ajuste apagado,
    ni la falta de Composio, ni un error de Drive pueden convertir una emisión exitosa en un fallo.
    Cada salida dice POR QUÉ no se archivó, para que la UI muestre el aviso de las 24 h con motivo en
    vez de un silencio.
    """
    from afip_drive import archivar_pdf, nombre_de_archivo

    perfil = _perfil_store_factory(cliente_id).get(cuit)
    if not perfil or not perfil.get("guardar_en_drive"):
        return {"guardado": False, "motivo": "desactivado"}
    if _composio_gateway is None:
        return {"guardado": False, "motivo": "composio_no_disponible"}

    ambiente = ambiente or _ambiente_activo(cliente_id, cuit)     # antes de subir: si falla, no queda una copia suelta
    nombre = nombre_de_archivo(cuit=cuit, tipo_cbte=tipo_cbte, punto_venta=punto_venta, nro=nro)
    # `composio_user_id == cliente_id` es la convención del proyecto (ver `context_factory`): un solo
    # identificador de tenant en todo el sistema.
    resultado = archivar_pdf(_composio_gateway, user_id=str(cliente_id), nombre=nombre,
                             pdf_url=pdf_url)

    if resultado.guardado:
        _comprobante_store_factory(cliente_id).adjuntar_drive(
            cuit=cuit, tipo_cbte=tipo_cbte, punto_venta=punto_venta, nro=nro,
            drive_file_id=resultado.file_id, drive_link=resultado.link,
            ambiente=ambiente)
    return resultado.como_dict()


@activity.defn
async def archivar_factura_en_drive(cliente_id: str, cuit: str, tipo_cbte: int, punto_venta: int,
                                    nro: int, pdf_url: str, ambiente: str | None = None) -> dict:
    """Archiva el PDF en el Drive del emprendedor. Nunca levanta: devuelve por qué no pudo.

    Si esto lanzara, el reintento de la activity volvería a subir el archivo y el emprendedor
    terminaría con copias duplicadas de la misma factura en su Drive.
    """
    try:
        # `con_latido` (item #12): subir a Drive bloquea el hilo hasta ~2 min.
        return await con_latido(
            asyncio.to_thread(_archivar_en_drive_sync, cliente_id, cuit, tipo_cbte,
                              punto_venta, nro, pdf_url, ambiente))
    except Exception as exc:  # noqa: BLE001
        activity.logger.warning("archivado en Drive falló para %s-%s: %s", punto_venta, nro, exc)
        return {"guardado": False, "motivo": f"error_drive: {type(exc).__name__}"}


def _marcar_anulada_sync(cliente_id: str, cuit: str, tipo_cbte: int, punto_venta: int,
                         nro: int, nro_nc: int, ambiente: str | None = None) -> dict:
    _comprobante_store_factory(cliente_id).marcar_anulada(
        cuit=cuit, tipo_cbte=tipo_cbte, punto_venta=punto_venta, nro=nro, nro_nota_credito=nro_nc,
        ambiente=ambiente or _ambiente_activo(cliente_id, cuit))
    return {"ok": True}


@activity.defn
async def marcar_comprobante_anulado(cliente_id: str, cuit: str, tipo_cbte: int, punto_venta: int,
                                     nro: int, nro_nc: int, ambiente: str | None = None) -> dict:
    return await asyncio.to_thread(_marcar_anulada_sync, cliente_id, cuit, tipo_cbte,
                                   punto_venta, nro, nro_nc, ambiente)


def _buscar_comprobante_sync(cliente_id: str, cuit: str, tipo_cbte: int, punto_venta: int,
                             nro: int) -> dict | None:
    store = _comprobante_store_factory(cliente_id)
    comprobante = store.get(cuit=cuit, tipo_cbte=tipo_cbte, punto_venta=punto_venta, nro=nro,
                            ambiente=_ambiente_activo(cliente_id, cuit))
    if comprobante is None:
        return None
    # El comprobante viaja con la respuesta a "¿ya hay una NC que te anule?". Va acá y no en una
    # activity nueva a propósito: agregar un paso al `AnulacionWorkflow` cambiaría su secuencia de
    # comandos y rompería por no-determinismo cualquier anulación en vuelo. Agregar una CLAVE al
    # resultado de una activity que ya existía no toca la secuencia — y las ejecuciones que replayan
    # un history viejo simplemente no la traen, que es el comportamiento de hoy.
    return {**comprobante,
            "nota_credito_nro": store.nota_credito_de(cuit=cuit, punto_venta=punto_venta, nro=nro,
                                                      ambiente=comprobante.get("ambiente"))}


def _datos_fiscales_sync(cliente_id: str, cuit: str, comprobante: dict) -> dict | None:
    gateway, ambiente = _conexion(cliente_id, cuit)
    info = gateway.info_comprobante(
        numero=int(comprobante["nro"]), punto_venta=int(comprobante["punto_venta"]),
        tipo_cbte=int(comprobante["tipo_cbte"]))
    # Otro CAE = ese número es de otro ambiente: la nota anularía una factura distinta.
    if _cae(info) != comprobante["cae"]:
        return None
    fiscal = datos_fiscales_original(info, comprobante)
    return fiscal and {**fiscal, "ambiente": ambiente}


@activity.defn
async def buscar_comprobante(cliente_id: str, cuit: str, tipo_cbte: int, punto_venta: int,
                             nro: int) -> dict | None:
    comprobante = await asyncio.to_thread(_buscar_comprobante_sync, cliente_id, cuit, tipo_cbte,
                                          punto_venta, nro)
    # Si ya no se puede anular, no hay para qué consultar ARCA.
    if comprobante is None or validar_anulacion(comprobante):
        return comprobante
    try:
        fiscal = await asyncio.wait_for(
            asyncio.to_thread(_datos_fiscales_sync, cliente_id, cuit, comprobante),
            TOPE_CONSULTA_ARCA_S)
    except Exception as exc:  # noqa: BLE001
        # Nunca levanta: `fiscal: None` hace que el workflow no emita y se lo explique al usuario.
        activity.logger.warning("no se pudo leer en ARCA el comprobante %s-%s: %s",
                                punto_venta, nro, type(exc).__name__)
        fiscal = None
    return {**comprobante, "fiscal": fiscal}


def _listar_sync(cliente_id: str, cuit: str, limite: int) -> list[dict]:
    return _comprobante_store_factory(cliente_id).listar(cuit=cuit, limite=limite)


@activity.defn
async def listar_comprobantes(cliente_id: str, cuit: str, limite: int = 50) -> list[dict]:
    """Lectura del libro propio. La fuente de verdad fiscal sigue siendo AFIP."""
    return await asyncio.to_thread(_listar_sync, cliente_id, cuit, limite)


def _fecha(valor) -> date | None:
    """AFIP mezcla `yyyymmdd` (string o int) e ISO. Se normaliza sin adivinar."""
    if valor in (None, ""):
        return None
    if isinstance(valor, date):
        return valor
    texto = str(valor).strip()
    if "-" in texto:
        return date.fromisoformat(texto)
    if len(texto) == 8 and texto.isdigit():
        return datetime.strptime(texto, "%Y%m%d").date()
    return None
