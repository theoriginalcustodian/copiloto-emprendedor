"""Activities del alta de un emprendedor ante ARCA (capa CLIENTE).

Archivo SEPARADO del workflow, como `mp_refresh_activities`: el sandbox de Temporal recarga el archivo
del workflow en cada task, y las activities corren FUERA del sandbox → pueden importar el gateway y
psycopg2 con normalidad. I/O bloqueante vía `asyncio.to_thread` para no trabar el event loop del worker.

🔴 **Acá vive el único punto del sistema donde la clave fiscal existe en memoria.** Reglas que no se
negocian:
  1. La clave NUNCA es argumento de la activity — llega un `handle` opaco y se resuelve adentro.
     Los argumentos quedan en claro en el event history de Temporal, para siempre.
  2. Se consume una sola vez (`DELETE...RETURNING`) y se usa para las DOS llamadas (cert y ws-auth),
     porque AfipSDK la pide en ambas.
  3. El valor de retorno de la activity TAMPOCO puede contener la clave (también va al history).
  4. Ningún log, ningún mensaje de error, ninguna excepción encadenada la puede reflejar.
"""
from __future__ import annotations

from latido import con_latido
import asyncio
import time
import unicodedata
import uuid
from datetime import datetime, timedelta, timezone

from temporalio import activity

from afip_credential_store import (CertificadoIlegible, autorizado_para_facturar,
                                   emision_del_certificado, vencimiento_del_certificado)
from afip_onboarding_workflow import resultado_de_codigo
from afip_rules import TipoComprobante

_gateway_factory = None
_cred_store_factory = None
_handoff_factory = None
_perfil_store_factory = None

# [VERIFICADO 2026-07-21 contra AFIP real] SIN guiones: AfipSDK rechaza el alta con
# `{"alias":"El campo Alias del certificado solo puede contener letras y numeros"}`.
# El valor anterior ("copiloto-emprendedor") habría fallado en la PRIMERA alta real de un usuario.
PREFIJO_ALIAS = "odobi"
NOMBRE_PUNTO_VENTA = "Odobi"
# Códigos del proveedor. Exento no está en su lista: se crea a mano.
SISTEMA_POR_CONDICION = {"monotributo": "MAW"}
CONDICIONES = ("monotributo", "exento")     # como aparecen en el rótulo del sistema

ANDA, FALLA_EL_PUNTO, NO_SE_SABE, NO_ANDA = "anda", "falla_el_punto", "no_se_sabe", "no_anda"
PUNTO_NO_HABILITADO = "(11002)"
# ARCA rechaza igual un certificado que todavía no propagó y uno que no sirve. Criterio nuestro, no un plazo
# oficial: pasado este tiempo desde que se emitió, un `cms.cert` ya no es demora.
HORAS_DE_PROPAGACION = 24
DIAS_PARA_RENOVAR = 30      # desde cuando «Mi día» avisa
INTENTOS_ANTES_DE_REEMPLAZAR, PAUSA_ANTES_DE_REEMPLAZAR_S = 4, 20


def set_onboarding_deps(gateway_factory, cred_store_factory, handoff_factory, perfil_store_factory) -> None:
    """Inyecta las fábricas per-tenant. SYNC, se llama en el composition root del worker.

    - `gateway_factory(cuit)` -> AfipGateway
    - `cred_store_factory(cliente_id)` -> AfipCredentialStore
    - `handoff_factory(cliente_id)` -> AfipSecretHandoff
    """
    global _gateway_factory, _cred_store_factory, _handoff_factory, _perfil_store_factory
    _gateway_factory, _cred_store_factory, _handoff_factory, _perfil_store_factory = (
        gateway_factory, cred_store_factory, handoff_factory, perfil_store_factory)


def _sin_tildes(texto: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", texto.lower()) if not unicodedata.combining(c))


def _descartado(punto: dict, condicion: str) -> bool:
    """Seguro que no sirve: dado de baja, de «Factura en Línea» o de otra condición."""
    sistema = _sin_tildes(punto["sistema"])
    return (not punto["activo"] or "en linea" in sistema
            or any(c in sistema for c in CONDICIONES if c != condicion))


def _sirve(punto: dict, condicion: str) -> bool:
    """¿Se puede facturar con él desde una aplicación? El que creamos se reconoce por su nombre aunque ARCA
    cambie el rótulo del sistema, salvo que el rótulo diga que es de otra condición."""
    sistema = _sin_tildes(punto["sistema"])
    if _descartado(punto, condicion):
        return False
    return (_sin_tildes(punto["nombre"]).strip() == _sin_tildes(NOMBRE_PUNTO_VENTA)
            or ("web service" in sistema and condicion in sistema))


def _elegir(puntos: list[dict], condicion: str, actual: int) -> int | None:
    """El que ya usa la cuenta, si sirve; si no, el de número más bajo."""
    sirven = sorted(p["numero"] for p in puntos if _sirve(p, condicion))
    return actual if actual in sirven else next(iter(sirven), None)


def _punto_de_venta_listo(gateway, cuit: str, clave: str, condicion: str, actual: int,
                          conservar: bool) -> int | None:
    """Busca uno que sirva o lo crea. `None`: hay que crearlo a mano, porque el proveedor no ofrece ese tipo.

    `conservar`: la cuenta ya facturaba y no se pudo saber si su punto anda. Si sigue activo no se cambia,
    aunque su rótulo no se reconozca.
    """
    puntos = gateway.listar_puntos_de_venta(usuario=cuit, clave=clave)
    if conservar and any(p["numero"] == actual and not _descartado(p, condicion) for p in puntos):
        return actual
    elegido = _elegir(puntos, condicion, actual)
    if elegido is not None or condicion not in SISTEMA_POR_CONDICION:
        return elegido
    # Un número dado de baja no se puede volver a usar: se cuentan todos.
    numero = max((p["numero"] for p in puntos), default=0) + 1
    try:
        gateway.crear_punto_de_venta(usuario=cuit, clave=clave, numero=numero,
                                     sistema=SISTEMA_POR_CONDICION[condicion], nombre=NOMBRE_PUNTO_VENTA)
    except Exception:
        # Pudo crearse aunque la respuesta no haya llegado: se vuelve a mirar antes de darlo por fallido.
        elegido = _elegir(gateway.listar_puntos_de_venta(usuario=cuit, clave=clave), condicion, 0)
        if elegido is None:
            raise
        return elegido
    return numero


def _ultimo_numero(cuit: str, ambiente: str, creds: dict, punto: int) -> int:
    return _gateway_factory(cuit, ambiente, creds["cert"], creds["key"]).ultimo_comprobante(
        punto_venta=punto, tipo_cbte=TipoComprobante.FACTURA_C)


def _rechaza_el_certificado(texto: str, pem: str) -> bool:
    """¿La respuesta dice sin duda que ese certificado no sirve? Todo lo demás (caídas, respuestas raras,
    «(600)», un `cms.cert` de uno recién emitido) es «no se sabe», y lo que anda no se toca."""
    if _vencido(pem) or "revocado" in texto or "cms.cert.expired" in texto:
        return True
    if "cms.cert" not in texto:
        return False
    return not _recien_emitido(pem)


def _recien_emitido(pem: str) -> bool:
    try:
        emitido = emision_del_certificado(pem)
    except CertificadoIlegible:
        return False    # sin fecha de emisión no hay demora que esperar: se pide la clave, y se ve
    return datetime.now(timezone.utc) - emitido < timedelta(hours=HORAS_DE_PROPAGACION)


def _vencido(pem: str) -> bool:
    try:
        return vencimiento_del_certificado(pem) <= datetime.now(timezone.utc)
    except CertificadoIlegible:
        return False    # no se puede afirmar que venció: decide la respuesta de ARCA


def _como_anda(cuit: str, ambiente: str, creds: dict | None, punto: int) -> str:
    """Qué se sabe de la vinculación guardada, preguntándole a ARCA lo mismo que al facturar."""
    if not autorizado_para_facturar(creds):
        return NO_ANDA
    try:
        # Sin punto anotado igual se pregunta: lo que importa saber es si el certificado sirve.
        _ultimo_numero(cuit, ambiente, creds, max(punto, 1))
    except Exception as exc:  # noqa: BLE001
        texto = str(exc).lower()
        if PUNTO_NO_HABILITADO in texto:
            return FALLA_EL_PUNTO
        return NO_ANDA if _rechaza_el_certificado(texto, creds["cert"]) else NO_SE_SABE
    return ANDA if punto >= 1 else FALLA_EL_PUNTO


def _por_vencer(creds: dict) -> bool:
    try:
        vence = vencimiento_del_certificado(creds["cert"])
    except CertificadoIlegible:
        return True    # uno que no se puede leer se reemplaza
    return vence - datetime.now(timezone.utc) < timedelta(days=DIAS_PARA_RENOVAR)


def _contesta(cuit: str, ambiente: str, creds: dict, punto: int) -> bool:
    for intento in range(INTENTOS_ANTES_DE_REEMPLAZAR):
        if intento:
            time.sleep(PAUSA_ANTES_DE_REEMPLAZAR_S)
        if _como_anda(cuit, ambiente, creds, punto) == ANDA:
            return True
    return False


def _dar_de_alta_sync(cliente_id: str, cuit: str, handle: str, ambiente: str = "dev") -> dict:
    """Deja la cuenta lista para facturar: certificado autorizado y punto de venta.

    Devuelve un dict SIN datos sensibles: ni la clave, ni el certificado, ni la key privada.

    Lo que anda no se toca: si ARCA contesta con lo guardado, termina ahí; si hay que renovarlo, el nuevo
    lo reemplaza recién cuando contesta. NO es reintentable: la clave es de un solo uso. Cada certificado
    lleva un nombre nuevo, así que un intento cortado no traba al siguiente.
    """
    clave = _handoff_factory(cliente_id).consume(handle)
    if clave is None:
        return {"ok": False, "motivo": "handle_invalido_o_vencido"}
    try:
        perfiles, almacen = _perfil_store_factory(cliente_id), _cred_store_factory(cliente_id)
        perfil = perfiles.get(cuit)
        if not perfil:
            return {"ok": False, "motivo": "sin_perfil_fiscal"}
        actual, condicion = int(perfil["punto_venta"] or 0), perfil["condicion_iva"]
        listo = {"ok": True, "motivo": None, "ambiente": ambiente, "ws_autorizados": ["wsfe"]}
        gateway = _gateway_factory(cuit, ambiente)
        guardada = almacen.get(cuit, ambiente)
        preguntado = datetime.now(timezone.utc)

        def anotar(punto: int, cert: str, sirve: bool | None, resultado: dict | None = None) -> None:
            """Anotar no puede tirar un alta ya hecha ni cambiar su motivo: si falla, queda en el registro."""
            try:
                almacen.anotar_comprobacion(cuit, ambiente, punto, cert=cert, sirve=sirve, resultado=resultado,
                                            preguntado=preguntado)
            except Exception as exc:  # noqa: BLE001
                activity.logger.error("no se pudo anotar la comprobación: %s", type(exc).__name__)

        estado = _como_anda(cuit, ambiente, guardada, actual)
        if estado == ANDA:
            anotar(actual, guardada["cert"], True)
        # Uno recién creado que todavía no contesta: otro tendría la misma demora.
        demorado = estado == NO_SE_SABE and _recien_emitido(guardada["cert"])
        renovar = not demorado and (estado in (NO_ANDA, NO_SE_SABE) or _por_vencer(guardada))
        vencida = guardada is not None and _vencido(guardada["cert"])
        if estado == ANDA and not renovar:
            return listo        # el ambiente activo no se toca: lo cambia el pedido de la persona

        nueva = None
        if renovar:
            alias = f"{PREFIJO_ALIAS}{uuid.uuid4().hex[:12]}"
            creado = gateway.crear_certificado(usuario=cuit, clave=clave.revelar(), alias=alias)
            if not (creado.get("cert") and creado.get("key")):
                return {"ok": False, "motivo": "afipsdk_no_devolvio_certificado"}
            gateway.autorizar_web_service(usuario=cuit, clave=clave.revelar(), alias=alias, wsid="wsfe")
            nueva = {"cert": creado["cert"], "key": creado["key"], "ws_autorizados": ["wsfe"]}

        def guardar() -> None:
            almacen.save(cuit, cert=nueva["cert"], key=nueva["key"], ambiente=ambiente,
                         ws_autorizados=nueva["ws_autorizados"])

        protegida = estado in (ANDA, NO_SE_SABE) and not vencida    # hay algo que puede estar facturando
        if nueva and not protegida:
            guardar()
        punto = actual

        def falta(motivo: str) -> dict:
            """Se guarda junto al resultado: el avance del alta se borra y lo que falta tiene que seguir a la vista."""
            vigente = nueva if nueva and not protegida else guardada      # ya en memoria: no se relee
            if vigente:
                anotar(actual, vigente["cert"], None, resultado_de_codigo(motivo))
            return {**listo, "ok": False, "motivo": motivo}

        if ambiente != "prod":
            punto = actual or 1      # homologación acepta cualquiera: no se busca ni se crea
        elif estado != ANDA:
            try:
                punto = _punto_de_venta_listo(gateway, cuit, clave.revelar(), condicion, actual,
                                              conservar=estado == NO_SE_SABE or (
                                                  estado == NO_ANDA and autorizado_para_facturar(guardada)))
            except Exception as exc:  # noqa: BLE001
                activity.logger.error("sin punto de venta listo: %s", exc)
                # Con algo que puede estar facturando no falta el punto: no se pudo revisar y queda todo igual.
                codigo = "sin_revisar" if protegida else "punto_de_venta_pendiente"
                return falta(f"{codigo}: {exc}")
            if punto is None:
                return falta("punto_de_venta_a_mano")
        if nueva and protegida:
            if not _contesta(cuit, ambiente, nueva, punto):
                return falta("se_conserva_la_anterior")
            # Ya contestó. Se anota antes de guardar: un corte en el medio no la deja sin confirmar.
            anotar(punto, nueva["cert"], True)
            guardar()
        # Si la persona cambió el número mientras tanto, vale el suyo.
        if punto != actual and not perfiles.set_punto_venta(cuit, punto, esperado=actual):
            activity.logger.info("el punto de venta cambió durante el alta: queda el de la persona")
        return listo
    finally:
        del clave


@activity.defn
async def dar_de_alta_afip(cliente_id: str, cuit: str, handle: str, ambiente: str = "dev") -> dict:
    """Alta completa ante ARCA. Larga (el RPA de AfipSDK puede tardar ~2 min por llamada).

    `ambiente` con default: las ejecuciones que quedaron en el event history ANTES de que existiera el
    parámetro se reproducen con 3 argumentos, y sin default el replay fallaría.
    """
    # `con_latido`: el RPA bloquea el hilo hasta ~2 min por llamada y el alta entera puede irse a 10.
    # Sin latir, una caída del worker recién se detecta cuando vence el start_to_close — 10 minutos de
    # alguien esperando sin que nadie sepa si su alta se procesa o murió. Item #12.
    return await con_latido(
        asyncio.to_thread(_dar_de_alta_sync, cliente_id, cuit, handle, ambiente))


def _verificar_habilitacion_sync(cliente_id: str, cuit: str, ambiente: str = "dev") -> dict:
    """¿Se puede facturar? Se pide el último número con ESTE certificado y ESTE punto de venta: el estado
    del servidor de ARCA no mira ninguno de los dos."""
    almacen = _cred_store_factory(cliente_id)
    creds = almacen.get(cuit, ambiente)
    if not creds:
        return {"habilitado": False, "motivo": "sin_certificado"}
    if not autorizado_para_facturar(creds):
        return {"habilitado": False, "motivo": "wsfe_no_autorizado"}
    perfil = _perfil_store_factory(cliente_id).get(cuit) or {}
    punto = int(perfil.get("punto_venta") or 0)
    if punto < 1:
        return {"habilitado": False, "motivo": "punto_de_venta_a_mano"}
    preguntado = datetime.now(timezone.utc)
    try:
        _ultimo_numero(cuit, ambiente, creds, punto)
    except Exception as exc:  # noqa: BLE001
        a_mano = (PUNTO_NO_HABILITADO in str(exc) and ambiente == "prod"
                  and perfil["condicion_iva"] not in SISTEMA_POR_CONDICION)
        rechazado = _rechaza_el_certificado(str(exc).lower(), creds["cert"])
        codigo = "sin_confirmar: certificado_rechazado" if rechazado else "sin_confirmar"
        motivo = "punto_de_venta_a_mano" if a_mano else f"{codigo}: {exc}"
        es_un_no = rechazado or PUNTO_NO_HABILITADO in str(exc)
        almacen.anotar_comprobacion(cuit, ambiente, punto, cert=creds["cert"], sirve=False if es_un_no else None,
                                    resultado=resultado_de_codigo(motivo), preguntado=preguntado)
        return {"habilitado": False, "punto_venta": punto, "motivo": motivo}
    almacen.anotar_comprobacion(cuit, ambiente, punto, cert=creds["cert"], sirve=True, preguntado=preguntado)
    # No activa nada: lo hace el pedido de la persona. Esto corre hasta 15 minutos después.
    return {"habilitado": True, "motivo": None, "punto_venta": punto}


@activity.defn
async def verificar_habilitacion_afip(cliente_id: str, cuit: str, ambiente: str = "dev") -> dict:
    return await asyncio.to_thread(_verificar_habilitacion_sync, cliente_id, cuit, ambiente)
