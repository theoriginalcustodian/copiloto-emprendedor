"""E1.176: el alta deja el punto de venta listo y «habilitado» es la respuesta de ARCA.

Gateway, activities y workflow reales; el proveedor y ARCA simulados con la forma que documentan. Nada de esto
está probado contra el servicio real.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone

import pytest
import pytest_asyncio
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from fastapi import FastAPI, Header
from fastapi.testclient import TestClient
from temporalio.exceptions import WorkflowAlreadyStartedError
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer, Worker

import afip_gateway
import afip_onboarding_activities as acts
import afip_onboarding_workflow as wf
from afip_credential_store import (AfipPerfilStore, AfipSecretHandoff, ClaveFiscal,
                                   purgar_claves_vencidas)
from afip_gateway import AfipGateway, ErrorAfip
from afip_web import create_afip_app
from test_afip_onboarding import CLAVE, CredStoreFake, HandoffFake, PerfilStoreFake
from test_certificado_por_vencer import _certificado

CUIT = "20111111112"
TENANT = "t"
WS = "Factura Electronica - Monotributo - Web Services"
EN_LINEA = "Factura en Linea - Monotributo"
EXENTO_WS = "Factura Electrónica - Exento en IVA - Web Services"
CON_BASE = pytest.mark.skipif(not os.environ.get("DATABASE_URL"), reason="necesita Postgres")


def pv(numero, sistema=WS, nombre="X", baja=False, bloqueado=False) -> dict:
    return {"number": str(numero), "displayName": nombre, "system": sistema, "deactivated": baja,
            "address": "", "blocked": bloqueado, "blockedAt": None, "used": False}


class Proveedor:
    """El proveedor y ARCA con memoria: las cuatro corridas y el último número autorizado."""

    def __init__(self, puntos=(), *, falla=None, crear=None, rotulo=WS, tarda=0, caida=False,
                 nuevo_no_vale=False, rechazo=None, data_texto=False):
        self.puntos = list(puntos)
        self.falla = dict(falla or {})      # prefijo de la corrida -> motivo
        self.crear, self.rotulo, self.tarda, self.caida = crear, rotulo, tarda, caida
        self.nuevo_no_vale, self.rechazo, self.data_texto = nuevo_no_vale, rechazo, data_texto
        self.llamadas: list = []
        self.alias: list[str] = []
        self.corridas: dict[str, dict] = {}
        self.cert = None
        self.ElectronicBilling = self

    def createAutomation(self, nombre, params, wait=True):
        assert wait is False and params["password"] == CLAVE
        self.llamadas.append(nombre)
        ident = str(len(self.llamadas))
        self.corridas[ident] = {"id": ident, **self._correr(nombre, params)}
        return {"id": ident, "status": "in_process"}

    def getAutomationDetails(self, ident, wait=True):
        assert wait is False
        return self.corridas[ident]

    def _error(self, motivo):
        return {"status": "error", "data": motivo if self.data_texto else {"message": motivo}}

    def _correr(self, nombre, params):
        for prefijo, motivo in self.falla.items():
            if nombre.startswith(prefijo):
                return self._error(motivo)
        if nombre.startswith("create-cert"):
            assert params["alias"] not in self.alias, "nombre de certificado repetido"
            self.alias.append(params["alias"])
            return {"status": "complete",
                    "data": {"cert": f"N{len(self.alias)}|{_certificado(700)}", "key": "K"}}
        if nombre.startswith("auth-"):
            return {"status": "complete", "data": {"status": "created"}}
        if nombre == "list-sales-points":
            return {"status": "complete", "data": [dict(p) for p in self.puntos]}
        # create-sales-point. `crear="no"`: falla y no lo crea; otro texto: lo crea y la respuesta se pierde.
        if self.crear != "no":
            self.puntos.append(pv(params["numero"], self.rotulo, params["nombreFantasia"].upper()))
        if self.crear:
            return self._error("Ocurrió un error" if self.crear == "no" else self.crear)
        return {"status": "complete", "data": {"status": "created"}}

    def getLastVoucher(self, punto, tipo):
        self.llamadas.append(("ultimo", punto, self.cert))
        if self.caida:
            raise Exception("(501) ARCA caído")
        if self.rechazo:
            raise Exception(self.rechazo)
        if self.nuevo_no_vale and (self.cert or "").startswith("N"):
            raise Exception("Computador no autorizado a acceder al servicio")
        if self.tarda > 0:
            self.tarda -= 1
            raise Exception("(11002) El punto de venta no se encuentra habilitado")
        if punto not in [int(p["number"]) for p in self.puntos if not p["deactivated"]]:
            raise Exception("(11002) El punto de venta no se encuentra habilitado")
        return 0

    def corrio(self, prefijo: str) -> int:
        return sum(1 for x in self.llamadas if isinstance(x, str) and x.startswith(prefijo))


class Perfiles(PerfilStoreFake):
    def save(self, cuit, **kw):
        anterior = (self.datos.get(cuit) or {}).get("punto_venta", 0)
        if kw.get("punto_venta") is None:
            kw["punto_venta"] = anterior
        super().save(cuit, **kw)


def armar(monkeypatch, proveedor, condicion="monotributo", actual=0):
    monkeypatch.setattr(afip_gateway, "PAUSA_AUTOMATIZACION_S", 0)
    monkeypatch.setattr(acts, "PAUSA_ANTES_DE_REEMPLAZAR_S", 0)
    handoff, cred, perfiles = HandoffFake(), CredStoreFake(), Perfiles()
    if condicion is not None:
        perfiles.save(CUIT, condicion_iva=condicion, punto_venta=actual)

    def gateway(cuit, ambiente="dev", cert=None, key=None):
        proveedor.cert = cert
        return AfipGateway(cuit=cuit, cert=cert, key=key, access_token="x",
                           production=ambiente == "prod", cliente_factory=lambda: proveedor)

    acts.set_onboarding_deps(gateway, lambda _: cred, lambda _: handoff, lambda _: perfiles)
    return handoff, cred, perfiles


def alta(handoff, ambiente="prod") -> dict:
    return acts._dar_de_alta_sync(TENANT, CUIT, handoff.stash(ClaveFiscal(CLAVE)), ambiente)


# ── (a) qué punto elige y cuál crea ─────────────────────────────────────────────────────────────

@pytest.mark.parametrize("puntos,condicion,actual,queda,crea", [
    pytest.param((), "monotributo", 0, 1, 1, id="sin-ninguno"),
    pytest.param((pv(1, EN_LINEA),), "monotributo", 1, 2, 1, id="solo-en-linea"),
    pytest.param((pv(1, EN_LINEA), pv(7, baja=True), pv(5, "Controlador Fiscal")), "monotributo", 0, 8, 1,
                 id="uno-dado-de-baja-cuenta-para-el-numero"),
    pytest.param((pv(4), pv(2)), "monotributo", 0, 2, 0, id="varios-el-mas-bajo"),
    pytest.param((pv(4), pv(2)), "monotributo", 4, 4, 0, id="el-guardado-entre-varios"),
    pytest.param((pv(3, bloqueado=True),), "monotributo", 3, 4, 1, id="bloqueado"),
    pytest.param((pv(3, "Comprobantes de Exportacion - Web Services"),), "monotributo", 0, 4, 1,
                 id="de-exportacion"),
    pytest.param((pv(6, EXENTO_WS),), "exento", 0, 6, 0, id="exento-con"),
    pytest.param((), "exento", 0, 0, 0, id="exento-sin"),
    pytest.param((pv(1, WS, "ODOBI"),), "exento", 0, 0, 0, id="odobi-con-rotulo-de-otra-condicion"),
])
def test_a_que_punto_elige_y_cual_crea(monkeypatch, puntos, condicion, actual, queda, crea):
    proveedor = Proveedor(puntos)
    handoff, _, perfiles = armar(monkeypatch, proveedor, condicion, actual)

    res = alta(handoff)

    assert perfiles.get(CUIT)["punto_venta"] == queda
    assert proveedor.corrio("create-sales-point") == crea
    assert res["ok"] is (queda > 0)
    if not res["ok"]:
        assert res["motivo"] == "punto_de_venta_a_mano"


# ── (b) (c) reintentos y respuestas perdidas ────────────────────────────────────────────────────

def test_b_un_segundo_intento_no_crea_otro_aunque_cambie_el_rotulo(monkeypatch):
    proveedor = Proveedor(rotulo="Un rótulo nuevo")
    handoff, _, perfiles = armar(monkeypatch, proveedor)
    alta(handoff)
    perfiles.datos[CUIT]["punto_venta"] = 0      # como si el primer intento se hubiera cortado antes de anotarlo
    alta(handoff)
    assert len(proveedor.puntos) == 1 and perfiles.get(CUIT)["punto_venta"] == 1


def test_b_con_arca_sin_contestar_no_cambia_el_punto_que_sigue_activo(monkeypatch):
    proveedor = Proveedor((pv(3, "Rotulo raro"), pv(1)), caida=True)
    handoff, cred, perfiles = armar(monkeypatch, proveedor, actual=3)
    cred.save(CUIT, cert=_certificado(300), key="v", ambiente="prod", ws_autorizados=["wsfe"])
    alta(handoff)
    assert perfiles.get(CUIT)["punto_venta"] == 3 and proveedor.corrio("create-sales-point") == 0


def test_c_se_creo_y_se_perdio_la_respuesta_lo_usa(monkeypatch):
    handoff, _, perfiles = armar(monkeypatch, Proveedor(crear="congestionados"))
    assert alta(handoff)["ok"] is True
    assert perfiles.get(CUIT)["punto_venta"] == 1


@pytest.mark.parametrize("puntos,crear", [((), "no"), ((pv(9, "Controlador Fiscal"),), "no")])
def test_c_no_se_creo_lo_dice_y_la_cuenta_queda_vinculada(monkeypatch, puntos, crear):
    handoff, cred, perfiles = armar(monkeypatch, Proveedor(puntos, crear=crear))
    res = alta(handoff)
    assert res["ok"] is False and res["motivo"].startswith("punto_de_venta_pendiente")
    assert cred.get(CUIT, "prod")["ws_autorizados"] == ["wsfe"]
    assert perfiles.get(CUIT)["punto_venta"] == 0


# ── (d) (e) la cuenta que ya factura ────────────────────────────────────────────────────────────

def cuenta_que_factura(monkeypatch, proveedor, *, dias=300, autorizados=("wsfe",), actual=3):
    handoff, cred, perfiles = armar(monkeypatch, proveedor, actual=actual)
    cred.save(CUIT, cert=_certificado(dias), key="v", ambiente="prod", ws_autorizados=list(autorizados))
    return handoff, cred, perfiles, dict(cred.get(CUIT, "prod"))


def test_d_la_que_anda_termina_sin_crear_nada(monkeypatch):
    proveedor = Proveedor((pv(3, "Rotulo raro"),))
    handoff, cred, _, antes = cuenta_que_factura(monkeypatch, proveedor)
    assert alta(handoff)["ok"] is True
    assert cred.get(CUIT, "prod") == antes
    assert not [x for x in proveedor.llamadas if isinstance(x, str)]


@pytest.mark.parametrize("fallo", [
    {"falla": {"create-cert": "x"}}, {"falla": {"auth-": "x"}}, {"nuevo_no_vale": True}, {"caida": True}])
def test_d_por_vencer_conserva_certificado_y_punto_si_lo_nuevo_no_sirve(monkeypatch, fallo):
    proveedor = Proveedor((pv(3, "Rotulo raro"),), **fallo)
    handoff, cred, perfiles, antes = cuenta_que_factura(monkeypatch, proveedor, dias=10)
    try:
        assert alta(handoff)["ok"] is False
    except ErrorAfip:
        pass
    assert cred.get(CUIT, "prod") == antes
    assert perfiles.get(CUIT)["punto_venta"] == 3
    assert proveedor.corrio("create-sales-point") == 0


def test_d_si_el_nuevo_contesta_lo_reemplaza(monkeypatch):
    handoff, cred, perfiles, antes = cuenta_que_factura(monkeypatch, Proveedor((pv(3, "Rotulo raro"),)), dias=10)
    assert alta(handoff)["ok"] is True
    assert cred.get(CUIT, "prod")["cert"] != antes["cert"]
    assert perfiles.get(CUIT)["punto_venta"] == 3


def test_d_si_solo_falla_el_punto_no_crea_certificado(monkeypatch):
    proveedor = Proveedor((pv(3, EN_LINEA, baja=True),))
    handoff, cred, perfiles, antes = cuenta_que_factura(monkeypatch, proveedor)
    assert alta(handoff)["ok"] is True
    assert cred.get(CUIT, "prod") == antes and proveedor.corrio("create-cert") == 0
    assert perfiles.get(CUIT)["punto_venta"] == 4


def test_e_un_corte_al_crear_el_certificado_no_traba_el_intento_siguiente(monkeypatch):
    proveedor = Proveedor()
    handoff, _, _ = armar(monkeypatch, proveedor)
    crear = proveedor._correr

    def corta_una_vez(nombre, params):
        res = crear(nombre, params)          # el certificado quedó creado en ARCA
        if nombre.startswith("create-cert") and len(proveedor.alias) == 1:
            return {"status": "error", "data": {"message": "se cortó"}}
        return res

    proveedor._correr = corta_una_vez
    with pytest.raises(ErrorAfip):
        alta(handoff)
    assert alta(handoff)["ok"] is True
    assert len(set(proveedor.alias)) == 2


# ── sólo un rechazo inequívoco dice que lo guardado no anda ─────────────────────────────────────

PASAJERAS = ["<html><h1>503 Service Temporarily Unavailable</h1></html>", "Bad Gateway", "504 Gateway Time-out",
             "[Errno -3] Temporary failure in name resolution", "Expecting value: line 1 column 1 (char 0)",
             "EOF occurred in violation of protocol", "Internal Server Error", "Too Many Requests",
             "(600) ValidacionDeToken: Error al verificar hash", "Computador no autorizado a acceder al servicio"]


def falla_una_vez(proveedor, texto):
    original, veces = proveedor.getLastVoucher, []

    def consulta(punto, tipo):
        veces.append(1)
        if len(veces) == 1:
            raise Exception(texto)
        return original(punto, tipo)

    proveedor.getLastVoucher = consulta


@pytest.mark.parametrize("texto", PASAJERAS)
def test_d_una_falla_que_no_es_rechazo_no_reemplaza_el_certificado_ni_cambia_el_punto(monkeypatch, texto):
    proveedor = Proveedor((pv(3, "Rotulo raro"),), nuevo_no_vale=True)
    handoff, cred, perfiles, antes = cuenta_que_factura(monkeypatch, proveedor)
    falla_una_vez(proveedor, texto)
    alta(handoff)
    assert cred.get(CUIT, "prod") == antes
    assert (perfiles.get(CUIT)["punto_venta"], proveedor.corrio("create-sales-point")) == (3, 0)


def test_d_un_certificado_revocado_se_reemplaza_sin_esperar(monkeypatch):
    proveedor = Proveedor((pv(3),), nuevo_no_vale=True)
    handoff, cred, _, antes = cuenta_que_factura(monkeypatch, proveedor)
    falla_una_vez(proveedor, "cms.cert.expired: certificado revocado")
    assert alta(handoff)["ok"] is True
    assert cred.get(CUIT, "prod")["cert"] != antes["cert"]


def test_b_reintentar_una_cuenta_nueva_sin_punto_no_crea_otro_certificado(monkeypatch):
    proveedor = Proveedor(falla={"create-sales-point": "Falta cargar un domicilio"})
    handoff, _, _ = armar(monkeypatch, proveedor)
    assert alta(handoff)["ok"] is False
    assert alta(handoff)["ok"] is False
    proveedor.falla = {}
    assert alta(handoff)["ok"] is True
    assert proveedor.corrio("create-cert") == 1


@pytest.mark.parametrize("puntos", [(pv(3),), (pv(3, EN_LINEA, baja=True),)], ids=["anda", "punto-de-baja"])
def test_habilitado_activa_el_ambiente_vinculado(monkeypatch, puntos):
    handoff, cred, perfiles, _ = cuenta_que_factura(monkeypatch, Proveedor(puntos))
    cred.save(CUIT, cert=_certificado(300), key="d", ambiente="dev", ws_autorizados=["wsfe"])
    cred.activar(CUIT, "dev")
    r = Rutas()
    r.cred["a"], r.perfiles["a"], r.handoff = cred, perfiles, handoff
    pedido = {"cuit": CUIT, "usuario": CUIT, "clave_fiscal": CLAVE, "ambiente": "prod"}
    assert r.http.post("/afip/conectar", json=pedido).status_code == 200
    assert acts._dar_de_alta_sync(TENANT, CUIT, r.arrancados[0][2], "prod")["ok"] is True
    assert cred.activo[CUIT] == "prod"


@pytest.mark.parametrize("dias", [300, 10], ids=["sin-renovar", "renovando"])
def test_el_alta_no_cambia_el_ambiente_si_la_persona_lo_cambio_en_el_medio(monkeypatch, dias):
    proveedor = Proveedor((pv(3),))
    handoff, cred, _, _ = cuenta_que_factura(monkeypatch, proveedor, dias=dias)
    cred.save(CUIT, cert="C", key="d", ambiente="dev", ws_autorizados=["wsfe"])
    cred.activar(CUIT, "prod")
    original = proveedor.getLastVoucher

    def la_persona_pasa_a_pruebas(punto, tipo):
        cred.activar(CUIT, "dev")
        return original(punto, tipo)

    proveedor.getLastVoucher = la_persona_pasa_a_pruebas
    assert alta(handoff)["ok"] is True
    assert cred.activo[CUIT] == "dev"


def test_la_comprobacion_no_cambia_el_ambiente_que_eligio_la_persona(monkeypatch):
    handoff, cred, _, _ = cuenta_que_factura(monkeypatch, Proveedor((pv(3),)))
    cred.save(CUIT, cert="C", key="d", ambiente="dev", ws_autorizados=["wsfe"])
    cred.activar(CUIT, "dev")
    assert acts._verificar_habilitacion_sync(TENANT, CUIT, "prod")["habilitado"] is True
    assert cred.activo[CUIT] == "dev"


def test_j_pedir_comprobar_activa_ese_ambiente_en_el_momento():
    r = Rutas()
    r.vinculada()
    r.cred["a"].save(CUIT, cert="C", key="k", ambiente="dev", ws_autorizados=["wsfe"])
    r.cred["a"].activar(CUIT, "dev")
    assert r.http.post("/afip/comprobar", json={"cuit": CUIT, "ambiente": "prod"}).status_code == 200
    assert r.cred["a"].activo[CUIT] == "prod"


@pytest.mark.parametrize("corrida", ["list-", "create-sales"])
@pytest.mark.parametrize("motivo,espera", [
    ("Falta cargar un domicilio en ARCA", "domicilio"), ('No fue posible abrir el servicio "x".', "nivel 3")])
def test_g_el_motivo_llega_tambien_al_reintentar_con_el_certificado_demorado(monkeypatch, corrida, motivo,
                                                                             espera):
    proveedor = Proveedor(falla={corrida: motivo})
    handoff, _, _ = armar(monkeypatch, proveedor)
    assert espera in wf._motivo_de_codigo(alta(handoff)["motivo"])
    proveedor.rechazo = "(600) ValidacionDeToken: lista de relaciones"
    assert espera in wf._motivo_de_codigo(alta(handoff)["motivo"])


@pytest.mark.parametrize("texto", [
    "(600) ValidacionDeToken", "Computador no autorizado a acceder al servicio", "Bad Gateway"])
def test_f_el_alta_no_conserva_un_certificado_vencido(monkeypatch, texto):
    proveedor = Proveedor((pv(3, "Rotulo raro"),), rechazo=texto)
    handoff, cred, perfiles, _ = cuenta_que_factura(monkeypatch, proveedor)
    vencido = _emitido_hace(48, vence_en=timedelta(hours=-1))
    cred.save(CUIT, cert=vencido, key="v", ambiente="prod", ws_autorizados=["wsfe"])
    assert alta(handoff)["motivo"] != "se_conserva_la_anterior"
    assert cred.get(CUIT, "prod")["cert"] != vencido
    assert perfiles.get(CUIT)["punto_venta"] == 3       # su punto activo no se cambia


def test_un_corte_al_consultar_el_avance_no_tira_el_alta(monkeypatch):
    proveedor = Proveedor()
    handoff, _, _ = armar(monkeypatch, proveedor)
    original, veces = proveedor.getAutomationDetails, []

    def consulta(ident, wait=True):
        veces.append(1)
        if len(veces) == 1:
            raise Exception("Connection reset by peer")
        return original(ident, wait)

    proveedor.getAutomationDetails = consulta
    assert alta(handoff)["ok"] is True
    assert proveedor.corrio("create-cert") == 1


def test_a_uno_llamado_odobi_de_factura_en_linea_no_sirve(monkeypatch):
    handoff, _, perfiles = armar(monkeypatch, Proveedor((pv(1, EN_LINEA, "Odobi"),)))
    alta(handoff)
    assert perfiles.get(CUIT)["punto_venta"] == 2


def test_g_sin_poder_revisar_una_cuenta_que_factura_no_dice_que_falta_el_punto(monkeypatch):
    proveedor = Proveedor((pv(3),), caida=True, falla={"list-sales-points": "congestionados"})
    handoff, cred, _, antes = cuenta_que_factura(monkeypatch, proveedor)
    motivo = wf._motivo_de_codigo(alta(handoff)["motivo"])
    assert cred.get(CUIT, "prod") == antes
    assert "dejamos todo como estaba" in motivo


# ── homologación, cambios en el medio y sin perfil ──────────────────────────────────────────────

def test_homologacion_no_lista_ni_crea_y_guarda_uno(monkeypatch):
    proveedor = Proveedor()
    handoff, _, perfiles = armar(monkeypatch, proveedor)
    assert alta(handoff, "dev")["ok"] is True
    assert perfiles.get(CUIT)["punto_venta"] == 1
    assert proveedor.corrio("list-sales-points") == proveedor.corrio("create-sales-point") == 0


def test_j_el_numero_que_la_persona_guarda_durante_el_alta_no_se_pisa(monkeypatch):
    proveedor = Proveedor()
    handoff, _, perfiles = armar(monkeypatch, proveedor)
    original = proveedor._correr

    def mientras_se_crea(nombre, params):
        if nombre == "create-sales-point":
            perfiles.datos[CUIT]["punto_venta"] = 9
        return original(nombre, params)

    proveedor._correr = mientras_se_crea
    alta(handoff)
    assert perfiles.get(CUIT)["punto_venta"] == 9


def test_sin_perfil_fiscal_no_hace_nada(monkeypatch):
    proveedor = Proveedor()
    handoff, _, _ = armar(monkeypatch, proveedor, condicion=None)
    assert alta(handoff)["motivo"] == "sin_perfil_fiscal"
    assert not proveedor.llamadas


# ── (g) (h) el motivo del proveedor llega a la persona, sin la clave ────────────────────────────

CUATRO_CORRIDAS = ("create-cert", "auth-", "list-sales-points", "create-sales-point")


@pytest.mark.parametrize("corrida", CUATRO_CORRIDAS)
@pytest.mark.parametrize("data_texto", [False, True])
def test_g_el_error_de_cada_corrida_llega_con_su_motivo(monkeypatch, corrida, data_texto):
    proveedor = Proveedor(falla={corrida: "Falta cargar un domicilio en ARCA"}, data_texto=data_texto)
    handoff, _, _ = armar(monkeypatch, proveedor)
    try:
        res = alta(handoff)
        codigo = res["motivo"]
    except ErrorAfip as exc:
        codigo = str(exc)
    assert "domicilio" in wf._motivo_de_codigo(codigo).lower()


@pytest.mark.parametrize("patron,causa,copy", wf._MOTIVOS_CONOCIDOS)
def test_g_cada_motivo_conocido_se_traduce(patron, causa, copy):
    """La primera fila que coincide gana: ningún patrón queda tapado por otro anterior con otro texto."""
    assert wf._clasificar(f"falló: {patron}") == (causa, copy)


@pytest.mark.parametrize("corrida", CUATRO_CORRIDAS)
def test_h_la_clave_no_sale_en_el_resultado_ni_en_el_registro(monkeypatch, caplog, corrida):
    proveedor = Proveedor(falla={corrida: f"falló con {CLAVE}"})
    handoff, _, _ = armar(monkeypatch, proveedor)
    with caplog.at_level(logging.DEBUG):
        try:
            texto = json.dumps(alta(handoff))
        except ErrorAfip as exc:
            texto = str(exc)
    assert CLAVE not in texto and CLAVE not in caplog.text


# ── (f) (i) el workflow ─────────────────────────────────────────────────────────────────────────

@pytest_asyncio.fixture
async def temporal():
    async with await WorkflowEnvironment.start_time_skipping() as entorno:
        yield entorno.client


async def correr(temporal, handoff, *, solo_comprobar=False):
    cola = f"q-{uuid.uuid4()}"
    handle = "" if solo_comprobar else handoff.stash(ClaveFiscal(CLAVE))
    async with Worker(temporal, task_queue=cola, workflows=[wf.AfipOnboardingWorkflow],
                      activities=[acts.dar_de_alta_afip, acts.verificar_habilitacion_afip]):
        ejecucion = await temporal.start_workflow(
            "AfipOnboardingWorkflow", args=[TENANT, CUIT, handle, "prod"], id=cola, task_queue=cola)
        res = await ejecucion.result()
        historia = await ejecucion.fetch_history()
    assert CLAVE not in historia.to_json()
    await Replayer(workflows=[wf.AfipOnboardingWorkflow]).replay_workflow(historia)
    return res


@pytest.mark.asyncio
@pytest.mark.parametrize("fallo,condicion,paso,accion", [
    pytest.param({}, "monotributo", "habilitado", None, id="anda"),
    pytest.param({"tarda": 2}, "monotributo", "habilitado", None, id="habilita-a-la-tercera"),
    pytest.param({"tarda": 99}, "monotributo", "fallido", "comprobar", id="nunca-habilita"),
    pytest.param({"falla": {"auth-": 'No fue posible abrir el servicio "x".'}}, "monotributo",
                 "fallido", "clave", id="no-autoriza"),
    pytest.param({"crear": "no"}, "monotributo", "fallido", "clave", id="no-crea-el-punto"),
    pytest.param({}, "exento", "fallido", "punto_venta", id="exento-sin-punto"),
    pytest.param({"rechazo": "(600) ValidacionDeToken: certificado revocado"}, "monotributo",
                 "fallido", "clave", id="certificado-rechazado"),
])
async def test_f_como_termina_el_alta(monkeypatch, temporal, fallo, condicion, paso, accion):
    handoff, _, _ = armar(monkeypatch, Proveedor(**fallo), condicion)
    res = await correr(temporal, handoff)
    assert (res["paso"], res["accion"]) == (paso, accion)


@pytest.mark.asyncio
async def test_f_comprobar_despues_sin_clave_termina_bien_y_usa_el_certificado(monkeypatch, temporal):
    proveedor = Proveedor((pv(1),), tarda=99)
    handoff, cred, _ = armar(monkeypatch, proveedor, actual=1)
    cred.save(CUIT, cert="GUARDADO", key="k", ambiente="prod", ws_autorizados=["wsfe"])
    assert (await correr(temporal, handoff, solo_comprobar=True))["accion"] == "comprobar"

    proveedor.tarda = 0
    proveedor.llamadas.clear()
    res = await correr(temporal, handoff, solo_comprobar=True)

    assert (res["paso"], res["punto_venta"]) == ("habilitado", 1)
    assert proveedor.llamadas == [("ultimo", 1, "GUARDADO")]


@pytest.mark.asyncio
@pytest.mark.parametrize("error,condicion,accion", [
    ("(11002) no habilitado", "exento", "punto_venta"),
    ("(600) ValidacionDeToken: certificado revocado", "monotributo", "clave"),
])
async def test_f_lo_que_no_se_arregla_esperando_no_ofrece_comprobar(monkeypatch, temporal, error, condicion,
                                                                    accion):
    handoff, cred, _ = armar(monkeypatch, Proveedor((pv(1),), rechazo=error), condicion, actual=1)
    cred.save(CUIT, cert="C", key="k", ambiente="prod", ws_autorizados=["wsfe"])
    assert (await correr(temporal, handoff, solo_comprobar=True))["accion"] == accion


def _emitido_hace(horas, *, vence_en=timedelta(days=300)):
    ahora = datetime.now(timezone.utc)
    clave = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    nombre = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "t")])
    cert = (x509.CertificateBuilder().subject_name(nombre).issuer_name(nombre).public_key(clave.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(ahora - timedelta(hours=horas))
            .not_valid_after(ahora + vence_en).sign(clave, hashes.SHA256()))
    return cert.public_bytes(serialization.Encoding.PEM).decode()


# Una fila por renglón de la tabla «demorado o rechazado» del acuerdo.
@pytest.mark.asyncio
@pytest.mark.parametrize("error,pem,accion", [
    ("cms.cert.expired: el certificado expiró", _emitido_hace(1), "clave"),
    ("ValidacionDeToken: certificado revocado", _emitido_hace(1), "clave"),
    ("(600) ValidacionDeToken", _emitido_hace(48, vence_en=timedelta(hours=-1)), "clave"),
    ("cms.cert.untrusted: no confiable", _emitido_hace(25), "clave"),
    ("cms.cert.untrusted: no confiable", "ILEGIBLE", "clave"),
    ("cms.cert.untrusted: no confiable", _emitido_hace(23), "comprobar"),
    ("(600) ValidacionDeToken: lista de relaciones", _emitido_hace(23), "comprobar"),
    ("(600) ValidacionDeToken: lista de relaciones", _emitido_hace(25), "comprobar"),
    ("Bad Gateway", _emitido_hace(25), "comprobar"),
], ids=["expired", "revocado", "vencido-por-fecha", "cms-25h", "cms-ilegible", "cms-23h", "600-23h", "600-25h",
        "otra-falla"])
async def test_f_demorado_o_rechazado(monkeypatch, temporal, error, pem, accion):
    handoff, cred, _ = armar(monkeypatch, Proveedor((pv(1),), rechazo=error), actual=1)
    cred.save(CUIT, cert=pem, key="k", ambiente="prod", ws_autorizados=["wsfe"])
    res = await correr(temporal, handoff, solo_comprobar=True)
    assert res["accion"] == accion
    assert ("no acepta el certificado" in res["motivo"]) is (accion == "clave")


@pytest.mark.parametrize("horas,se_reemplaza", [(23, False), (25, True)])
def test_f_el_alta_no_reemplaza_sin_esperar_por_un_cms_cert_recien_emitido(monkeypatch, horas, se_reemplaza):
    proveedor = Proveedor((pv(3),), nuevo_no_vale=True)
    handoff, cred, _, _ = cuenta_que_factura(monkeypatch, proveedor)
    cred.save(CUIT, cert=_emitido_hace(horas), key="v", ambiente="prod", ws_autorizados=["wsfe"])
    antes = dict(cred.get(CUIT, "prod"))
    falla_una_vez(proveedor, "cms.cert.untrusted: no confiable")
    alta(handoff)
    assert (cred.get(CUIT, "prod")["cert"] != antes["cert"]) is se_reemplaza


# ── (j) rutas ───────────────────────────────────────────────────────────────────────────────────

PERFIL = {"cuit": CUIT, "razon_social": "A", "domicilio_comercial": "Calle 1", "condicion_iva": "monotributo",
          "ingresos_brutos": "1", "inicio_actividades": "2020-01-01"}


class Rutas:
    def __init__(self, *, admin=False):
        self.cred, self.perfiles, self.handoff = {}, {}, HandoffFake()
        self.arrancados: list[tuple] = []
        self.ya_hay = False
        self.progreso: dict | None = None

        async def require_tenant(x_t: str = Header("a")) -> str:
            return x_t

        async def es_admin() -> bool:
            return admin

        def arrancar(cliente_id, cuit, handle, ambiente):
            if self.ya_hay:
                raise WorkflowAlreadyStartedError("wf-en-curso", "AfipOnboardingWorkflow")
            self.arrancados.append((cliente_id, cuit, handle, ambiente))
            return "wf-nuevo"

        app = create_afip_app(
            require_tenant=require_tenant, es_admin_dep=es_admin,
            perfil_store_factory=lambda c: self.perfiles.setdefault(c, Perfiles()),
            cred_store_factory=lambda c: self.cred.setdefault(c, _Cred()),
            handoff_factory=lambda c: self.handoff, start_onboarding=arrancar,
            consultar_onboarding=lambda *a: self.progreso)
        front = FastAPI()
        front.include_router(app.router)        # como lo monta el front-door
        self.http = TestClient(front)

    def vinculada(self, cuenta="a", punto=3):
        self.perfiles.setdefault(cuenta, Perfiles()).save(CUIT, condicion_iva="monotributo", punto_venta=punto)
        self.cred.setdefault(cuenta, _Cred()).save(CUIT, cert="c", key="k", ambiente="prod",
                                                   ws_autorizados=["wsfe"])

    def estado(self):
        return self.http.get("/afip/estado", params={"cuit": CUIT}).json()


class _Cred(CredStoreFake):
    def ambientes_vinculados(self, cuit):
        return [amb for c, amb in self.datos if c == cuit]

    def primer_cuit(self):
        return next((c for c, _ in self.datos), None)


def test_j_perfil_sin_punto_de_venta_conserva_el_guardado():
    r = Rutas()
    assert r.http.post("/afip/perfil", json=PERFIL).status_code == 200
    assert r.http.get("/afip/perfil", params={"cuit": CUIT}).json()["perfil"]["punto_venta"] is None
    assert r.estado()["punto_venta"] is None
    r.http.post("/afip/perfil", json={**PERFIL, "punto_venta": 7})
    r.http.post("/afip/perfil", json=PERFIL)
    assert r.estado()["punto_venta"] == 7
    assert r.http.post("/afip/perfil", json={**PERFIL, "punto_venta": 0}).status_code == 422


def test_j_conectar_sin_perfil_en_produccion_es_409_y_no_guarda_la_clave():
    r = Rutas()
    res = r.http.post("/afip/conectar", json={"cuit": CUIT, "usuario": CUIT, "clave_fiscal": CLAVE,
                                              "ambiente": "prod"})
    assert (res.status_code, res.json()["detail"]["codigo"]) == (409, "sin_perfil_fiscal")
    assert not r.handoff.guardados and not r.arrancados


@pytest.mark.parametrize("paso,mensaje", [("verificando", "Ya estamos comprobando"),
                                          ("dando_de_alta", "Estamos vinculando")])
def test_j_conectar_con_una_corrida_en_curso_la_sigue_y_descarta_la_clave(paso, mensaje):
    r = Rutas()
    r.vinculada()
    r.ya_hay, r.progreso = True, {"paso": paso, "ambiente": "prod"}
    res = r.http.post("/afip/conectar", json={"cuit": CUIT, "usuario": CUIT, "clave_fiscal": CLAVE,
                                              "ambiente": "prod"}).json()
    assert res["workflow_id"] == "wf-en-curso" and res["mensaje"].startswith(mensaje)
    assert not r.handoff.guardados


def test_j_comprobar_arranca_sin_clave_y_dos_toques_siguen_la_misma():
    r = Rutas()
    r.vinculada()
    cuerpo = {"cuit": CUIT, "ambiente": "prod"}
    assert r.http.post("/afip/comprobar", json=cuerpo).json()["workflow_id"] == "wf-nuevo"
    assert r.arrancados == [("a", CUIT, "", "prod")]
    r.ya_hay = True
    assert r.http.post("/afip/comprobar", json=cuerpo).json()["workflow_id"] == "wf-en-curso"


def test_j_comprobar_no_toca_la_cuenta_de_otro_y_pide_punto_de_venta():
    r = Rutas()
    r.vinculada("b")
    res = r.http.post("/afip/comprobar", json={"cuit": CUIT, "ambiente": "prod"}, headers={"x-t": "a"})
    assert (res.status_code, res.json()["detail"]["codigo"]) == (409, "sin_certificado_afip")
    r.vinculada("a", punto=0)
    res = r.http.post("/afip/comprobar", json={"cuit": CUIT, "ambiente": "prod"})
    assert (res.status_code, res.json()["detail"]["codigo"]) == (409, "sin_punto_de_venta")
    assert not r.arrancados


def test_j_comprobar_en_homologacion_es_solo_para_administradores():
    r = Rutas()
    assert r.http.post("/afip/comprobar", json={"cuit": CUIT, "ambiente": "dev"}).status_code == 403


@pytest.mark.parametrize("punto", [0, 3])
@pytest.mark.parametrize("confirmado", [False, True])
@pytest.mark.parametrize("progreso", [None, {"paso": "verificando"}, {"paso": "fallido", "accion": "comprobar"},
                                      {"paso": "fallido", "accion": "punto_venta"},
                                      {"paso": "fallido", "accion": "clave"}, {"paso": "dando_de_alta"}, {"paso": "consulta_no_disponible"},
                                      {"paso": "verificando", "ambiente": "dev"}])
def test_j_puede_facturar_sale_de_lo_confirmado_y_no_del_avance(punto, confirmado, progreso):
    r = Rutas()
    r.vinculada(punto=punto)
    r.progreso = progreso and {"ambiente": "prod", "accion": None, **progreso}
    if confirmado:
        r.cred["a"].anotar_comprobacion(CUIT, "prod", 3, cert="c", sirve=True)
    estado = r.estado()
    assert (estado["conectado"], estado["puede_facturar"]) == (True, confirmado and punto == 3)


# ── (k) higiene del traspaso de la clave ────────────────────────────────────────────────────────

@pytest.mark.parametrize("cuerpo", [
    {"cuit": CUIT, "clave_fiscal": CLAVE}, {"usuario": "u", "clave_fiscal": CLAVE},
    {"cuit": CUIT, "usuario": "u", "clave_fiscal": 12345678901}])
def test_k_un_pedido_mal_formado_no_devuelve_lo_que_recibio(cuerpo):
    res = Rutas().http.post("/afip/conectar", json=cuerpo)
    assert res.status_code == 422
    assert CLAVE not in res.text and "12345678901" not in res.text


class _Crypto:
    def encrypt(self, texto):
        return "enc:" + texto[::-1]

    def decrypt(self, cifrado):
        return cifrado[4:][::-1]


@pytest.fixture
def base():
    """Varias cuentas reales en `tenants`, con el pool crudo, como lo usa el worker."""
    from test_grafo_barrido import _Base

    b = _Base()
    yield b
    for cliente_id in b.cuentas:
        with b.conn(cliente_id) as conn, conn.cursor() as cur:
            cur.execute("DELETE FROM uc_factory.afip_secret_handoff WHERE cliente_id=%s", (cliente_id,))
            cur.execute("DELETE FROM uc_factory.afip_perfil WHERE cliente_id=%s", (cliente_id,))
    b.limpiar()


def _quedan(base, cliente_id) -> int:
    with base.conn(cliente_id) as conn, conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM uc_factory.afip_secret_handoff WHERE cliente_id=%s", (cliente_id,))
        return cur.fetchone()[0]


def _handoff(base, cliente_id):
    return AfipSecretHandoff(lambda: base.conn(cliente_id), cliente_id, _Crypto())


@CON_BASE
def test_k_borra_lo_vencido_de_todas_las_cuentas_y_nada_de_un_alta_en_curso(base, monkeypatch):
    import afip_credential_store

    monkeypatch.setattr(afip_credential_store, "LOTE_CUENTAS_A_PURGAR", 2)     # varias tandas
    cuentas = base.sembrar(5) + base.sembrar(1, estado="suspended")
    vigentes = {c: _handoff(base, c).stash(ClaveFiscal("viva")) for c in cuentas}
    for c in cuentas:
        with base.conn(c) as conn, conn.cursor() as cur:
            cur.execute("INSERT INTO uc_factory.afip_secret_handoff (cliente_id, handle, secreto_enc, expira_at) "
                        "VALUES (%s,%s,'x', now() - interval '1 minute')", (c, str(uuid.uuid4())))

    assert purgar_claves_vencidas(base.pool) >= len(cuentas)

    for c in cuentas:
        assert _quedan(base, c) == 1
        assert _handoff(base, c).consume(vigentes[c]) is not None


@CON_BASE
def test_k_la_falla_de_una_cuenta_no_corta_las_demas_y_queda_registrada(base, monkeypatch):
    import afip_credential_store

    cuentas = base.sembrar(3)
    for c in cuentas:
        _handoff(base, c).stash(ClaveFiscal("vieja"), ttl_segundos=-1)
    original, registradas = AfipSecretHandoff.purgar_vencidos, []

    def falla_en_la_primera(self):
        if self._cid == cuentas[0]:
            raise RuntimeError("fingida")
        return original(self)

    monkeypatch.setattr(AfipSecretHandoff, "purgar_vencidos", falla_en_la_primera)
    monkeypatch.setattr(afip_credential_store, "log_error",
                        lambda exc, **kw: registradas.append(kw["cliente_id"]))

    purgar_claves_vencidas(base.pool)

    assert registradas == [cuentas[0]]
    assert [_quedan(base, c) for c in cuentas] == [1, 0, 0]


@pytest.mark.asyncio
async def test_k_el_worker_repite_la_limpieza_aunque_una_pasada_falle(monkeypatch):
    import worker_b

    pasadas = []

    def pasada(_):
        pasadas.append(1)
        if len(pasadas) == 1:
            raise RuntimeError("fingida")

    monkeypatch.setattr(worker_b, "purgar_claves_vencidas", pasada)
    tarea = asyncio.create_task(worker_b.purgar_claves_cada(None, cada_s=0.01))
    await asyncio.sleep(0.2)
    tarea.cancel()
    assert len(pasadas) >= 2


# ── (l) Postgres real: nada cruza cuentas ───────────────────────────────────────────────────────

@CON_BASE
def test_l_guardar_y_fijar_el_punto_de_venta_no_cruzan_cuentas(base):
    a, b = base.sembrar(2)
    pa = AfipPerfilStore(lambda: base.conn(a), a)
    pb = AfipPerfilStore(lambda: base.conn(b), b)
    datos = dict(razon_social="A", domicilio_comercial="C", condicion_iva="monotributo",
                 ingresos_brutos="1", inicio_actividades=date(2020, 1, 1))
    pb.save(CUIT, **datos, punto_venta=5)

    pa.save(CUIT, **datos)
    assert (pa.get(CUIT)["punto_venta"], pb.get(CUIT)["punto_venta"]) == (0, 5)
    assert pa.set_punto_venta(CUIT, 2, esperado=5) is False      # el de B vale 5: A no lo ve
    assert pa.set_punto_venta(CUIT, 2, esperado=0) is True
    assert pa.set_punto_venta(CUIT, 9, esperado=0) is False      # ya cambió
    pa.save(CUIT, **datos)                                       # sin número: conserva
    assert (pa.get(CUIT)["punto_venta"], pb.get(CUIT)["punto_venta"]) == (2, 5)


def test_dos_altas_a_la_vez_de_cuentas_distintas_no_se_mezclan(monkeypatch):
    """E4: las activities corren en hilos; cada una usa su gateway."""
    proveedor = Proveedor((pv(1),))
    handoff, _, _ = armar(monkeypatch, proveedor)
    with ThreadPoolExecutor(2) as hilos:
        assert all(r["ok"] for r in hilos.map(lambda _: alta(handoff), range(2)))
