"""Un corte en cada paso externo de facturar y de anular: un solo comprobante en ARCA y en el libro.

Flujos y activities reales con Temporal, Postgres real y el ARCA simulado. El corte es una excepción que
no es un rechazo fiscal, una vez. «Antes» es sin haber hecho el paso; «después», con el paso hecho.
"""
from __future__ import annotations

import asyncio
import uuid

import pytest
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

import afip_factura_activities as act
from afip_anulacion_workflow import AnulacionWorkflow
from afip_factura_workflow import FacturaWorkflow
from test_afip_libro_por_ambiente import Mundo
from test_afip_stores_integracion import limpiar, tenant_a, tenant_b  # noqa: F401 - fixtures
from test_dos_notas_de_credito import CUIT, FACTURA, NOTA, factura
from test_factura_en_duda import HOY, PERFIL

CORTE = "corte simulado"
ACTIVITIES = [act.cargar_contexto_factura, act.reservar_numero_comprobante, act.emitir_comprobante,
              act.buscar_emision_registrada, act.generar_pdf_comprobante, act.archivar_factura_en_drive,
              act.buscar_comprobante, act.marcar_comprobante_anulado]


class Escena:
    """El mundo de prueba más los cortes. `cortado` cuenta cuántos se dispararon."""

    def __init__(self, mundo, monkeypatch):
        self.mundo, self.parche = mundo, monkeypatch
        self.arca = mundo.arca["prod"]
        self.cortado = 0
        monkeypatch.setattr(act, "_perfil_store_factory",
                            lambda cid: type("P", (), {"get": lambda s, c: dict(PERFIL)})())
        crear = self.arca.createVoucher

        def crear_completo(data):
            respuesta = crear(data)
            # El ARCA simulado no guarda estos dos y la anulación los necesita.
            self.arca.comprobantes[(data["PtoVta"], data["CbteTipo"], data["CbteDesde"])].update(
                Concepto=data["Concepto"], CondicionIVAReceptorId=data["CondicionIVAReceptorId"])
            return respuesta

        self.arca.createVoucher = crear_completo
        self.arca.createPDF = lambda cuerpo: {"file": "https://pdf.test/" + cuerpo["file_name"]}

    def cortar(self, objeto, nombre, *, despues=False):
        """La primera llamada a `objeto.nombre` falla, antes o después de hacer lo suyo."""
        original = getattr(objeto, nombre)

        def una_vez(*args, **kwargs):
            self.parche.setattr(objeto, nombre, original)
            self.cortado += 1
            if despues:
                original(*args, **kwargs)
            raise RuntimeError(CORTE)

        self.parche.setattr(objeto, nombre, una_vez)

    def autoriza_tarde(self, cuando):
        """La primera emisión falla sin autorizar y ARCA la procesa después, cuando el reintento está
        `cuando`: «antes-de-consultar», «antes-de-emitir» o «al-final» (ya emitió el reintento)."""
        crear, ultimo = self.arca.createVoucher, self.arca.getLastVoucher
        demorados: list = []
        self.llego_tarde: list = []

        def llega():
            if demorados:
                try:
                    crear(demorados.pop())
                    self.llego_tarde.append("autorizado")
                except Exception:  # noqa: BLE001 - el número ya está usado
                    self.llego_tarde.append("rechazado")

        def demorar(data):
            self.arca.createVoucher = reintento
            demorados.append(dict(data))
            self.cortado += 1
            if cuando == "antes-de-consultar":
                def consultar(*args):
                    self.arca.getLastVoucher = ultimo
                    llega()
                    return ultimo(*args)
                self.arca.getLastVoucher = consultar
            raise RuntimeError(CORTE)

        def reintento(data):
            if cuando == "antes-de-emitir":
                llega()
            respuesta = crear(data)
            if cuando == "al-final":
                llega()
            return respuesta

        self.arca.createVoucher = demorar

    def en_arca(self, tipo):
        return [c for (_, t, _n), c in self.arca.comprobantes.items() if t == tipo]

    def en_libro(self, tipo):
        with self.mundo.conn().cursor() as cur:
            cur.execute("SELECT cae, total, ambiente, estado, cbte_asoc_nro FROM "
                        "uc_factory.afip_comprobantes WHERE cliente_id=%s AND tipo_cbte=%s ORDER BY id",
                        (self.mundo.cid, tipo))
            return cur.fetchall()


@pytest.fixture
def escena(conn_de_tenant, tenant_a, monkeypatch):
    return Escena(Mundo(conn_de_tenant, tenant_a, monkeypatch), monkeypatch)


# -- manejo de los flujos ------------------------------------------------------------------------

async def esperar(manija, condicion):
    for _ in range(500):
        estado = await manija.query("estado")
        if condicion(estado):
            return estado
        await asyncio.sleep(0.02)
    raise AssertionError(f"no llegó al estado esperado: {estado}")


async def abrir_factura(env, cola, cid):
    ident = uuid.uuid4().hex
    h = await env.client.start_workflow(FacturaWorkflow.run, args=[cid, CUIT, ident], id=ident,
                                        task_queue=cola)
    await h.signal("cargar_cliente", {"nombre": "X", "tipo_doc": 96, "nro_doc": "30111222"})
    await h.signal("cargar_datos_venta",
                   {"fecha": HOY.isoformat(), "concepto": 1, "condicion_venta": "contado"})
    await h.signal("agregar_item", item())
    return h, await esperar(h, lambda e: e["estado"] == "esperando_confirmacion")


def item(**cambios):
    return {"clave": "a", "descripcion": "a", "cantidad": "1", "precio_unitario": "100", **cambios}


async def terminar(h):
    return await asyncio.wait_for(h.result(), 60)


async def facturar(env, cola, cid, toques=1):
    h, estado = await abrir_factura(env, cola, cid)
    for _ in range(toques):
        await h.signal("confirmar", estado["token_confirmacion"])
    return await terminar(h)


async def anular(env, cola, cid, toques=1):
    h = await env.client.start_workflow(
        AnulacionWorkflow.run, args=[cid, CUIT, FACTURA, 1, 1, f"nc-{CUIT}-11-1-1"],
        id=uuid.uuid4().hex, task_queue=cola)
    await esperar(h, lambda e: e["paso"] != "iniciado")
    for _ in range(toques):
        await h.signal("confirmar")
    return await terminar(h)


def en_temporal(prueba):
    """Un Temporal nuevo por flujo: el de tiempo acelerado puede saltar años entre una carga y la
    siguiente, y la segunda se rechaza por fecha fuera de rango."""
    async def correr():
        async with await WorkflowEnvironment.start_time_skipping() as env:
            cola = f"cortes-{uuid.uuid4().hex}"
            async with Worker(env.client, task_queue=cola,
                              workflows=[FacturaWorkflow, AnulacionWorkflow], activities=ACTIVITIES):
                return await prueba(env, cola)
    return asyncio.run(correr())


def facturada(escena):
    """La factura 1-1 ya emitida, para anularla."""
    final = en_temporal(lambda env, cola: facturar(env, cola, escena.mundo.cid))
    assert final["estado"] == "entregada", final


def uno_y_uno(escena, tipo, total=100.0):
    """Exactamente un comprobante de ese tipo en ARCA y su fila en el libro."""
    arca, libro = escena.en_arca(tipo), escena.en_libro(tipo)
    assert (len(arca), len(libro)) == (1, 1), (arca, libro)
    cae, importe, ambiente = libro[0][:3]
    assert (cae, float(importe), ambiente) == (arca[0]["CodAutorizacion"], total, "prod")
    assert arca[0]["ImpTotal"] == total


def ninguno(escena, tipo=FACTURA):
    assert (escena.en_arca(tipo), escena.en_libro(tipo)) == ([], [])


# -- la tabla de cortes --------------------------------------------------------------------------

def _libro_caido_tras_registrar(e):
    """Registra, se corta y los dos reintentos no pueden leer el libro: el flujo tiene que buscarla."""
    e.cortar(e.mundo.libro, "registrar", despues=True)
    leer = e.mundo.libro.por_idem_key
    fallas = [2]

    def leer_con_caida(*args, **kwargs):
        if e.cortado and fallas[0]:
            fallas[0] -= 1
            raise RuntimeError(CORTE)
        return leer(*args, **kwargs)

    e.parche.setattr(e.mundo.libro, "por_idem_key", leer_con_caida)


PASOS = {
    "sin-corte": lambda e: None,
    "reservar-antes": lambda e: e.cortar(act, "_reservar_numero_sync"),
    "reservar-despues": lambda e: e.cortar(act, "_reservar_numero_sync", despues=True),
    "emitir-antes": lambda e: e.cortar(e.arca, "createVoucher"),
    "autorizo-y-se-perdio": lambda e: e.cortar(e.arca, "createVoucher", despues=True),
    "autoriza-tarde-antes-de-consultar": lambda e: e.autoriza_tarde("antes-de-consultar"),
    "autoriza-tarde-antes-de-emitir": lambda e: e.autoriza_tarde("antes-de-emitir"),
    "autoriza-tarde-al-final": lambda e: e.autoriza_tarde("al-final"),
    "registrar-antes": lambda e: e.cortar(e.mundo.libro, "registrar"),
    "registrar-despues": lambda e: e.cortar(e.mundo.libro, "registrar", despues=True),
    "pdf-antes": lambda e: e.cortar(e.arca, "createPDF"),
    "pdf-despues": lambda e: e.cortar(act, "_generar_pdf_sync", despues=True),
}
PASOS_DE_ANULAR = {
    "marcar-antes": lambda e: e.cortar(e.mundo.libro, "marcar_anulada"),
    "marcar-despues": lambda e: e.cortar(e.mundo.libro, "marcar_anulada", despues=True),
}
PASOS_DE_FACTURAR = {"registrar-despues-y-el-libro-no-se-puede-leer": _libro_caido_tras_registrar}


def verificar_corte(escena, paso):
    assert escena.cortado == (0 if paso == "sin-corte" else 1), "el corte no se disparó"
    if paso.startswith("autoriza-tarde"):
        esperado = "autorizado" if paso != "autoriza-tarde-al-final" else "rechazado"
        assert escena.llego_tarde == [esperado]


@pytest.mark.parametrize("paso", [*PASOS, *PASOS_DE_FACTURAR])
def test_corte_al_facturar(escena, paso):
    async def prueba(env, cola):
        {**PASOS, **PASOS_DE_FACTURAR}[paso](escena)
        return await facturar(env, cola, escena.mundo.cid)

    final = en_temporal(prueba)

    assert (final["estado"], final["motivo_codigo"], final["terminado"]) == ("entregada", None, True), final
    assert final["resultado"]["cae"] == "CAE11-1" and final["pdf"]["url"]
    verificar_corte(escena, paso)
    uno_y_uno(escena, FACTURA)
    ninguno(escena, NOTA)


@pytest.mark.parametrize("paso", [*PASOS, *PASOS_DE_ANULAR])
def test_corte_al_anular(escena, paso):
    facturada(escena)
    {**PASOS, **PASOS_DE_ANULAR}[paso](escena)
    final = en_temporal(lambda env, cola: anular(env, cola, escena.mundo.cid))

    assert (final["paso"], final["marcada"], final["motivo"]) == ("anulada", True, None), final
    verificar_corte(escena, paso)
    uno_y_uno(escena, FACTURA)
    uno_y_uno(escena, NOTA)
    assert escena.en_libro(FACTURA)[0][3:] == ("anulada", 1)
    assert escena.en_libro(NOTA)[0][3:] == ("nota_credito", 1)


def test_en_duda_se_carga_de_nuevo_y_no_sale_otra(escena):
    """ARCA autoriza, la respuesta se pierde y ARCA deja de contestar hasta la carga siguiente."""
    crear = escena.arca.createVoucher

    def perder_y_caer(data):
        crear(data)
        escena.arca.createVoucher, escena.arca.caida = crear, 99
        raise RuntimeError(CORTE)

    def cargar():
        return en_temporal(lambda env, cola: facturar(env, cola, escena.mundo.cid))

    escena.arca.createVoucher = perder_y_caer
    primera = cargar()
    assert (primera["estado"], primera["motivo_codigo"]) == ("rechazada", "emision_sin_confirmar")
    assert (len(escena.en_arca(FACTURA)), escena.en_libro(FACTURA)) == (1, [])
    escena.arca.caida = 0
    final = cargar()

    assert (final["estado"], final["resultado"]["duplicado"]) == ("entregada", True), final
    uno_y_uno(escena, FACTURA)


# -- doble toque y datos que cambian -------------------------------------------------------------

def test_doble_toque_al_facturar(escena):
    final = en_temporal(lambda env, cola: facturar(env, cola, escena.mundo.cid, toques=2))
    assert final["estado"] == "entregada", final
    uno_y_uno(escena, FACTURA)


def test_doble_toque_al_anular(escena):
    facturada(escena)
    final = en_temporal(lambda env, cola: anular(env, cola, escena.mundo.cid, toques=2))

    assert (final["paso"], final["marcada"]) == ("anulada", True), final
    uno_y_uno(escena, NOTA)


@pytest.mark.parametrize("via", ["update", "senal"])
def test_segundo_toque_mientras_se_emite(escena, via):
    """El segundo toque llega con ARCA ya trabajando: no emite otra."""
    crear = escena.arca.createVoucher
    tocados: list = []

    async def prueba(env, cola):
        h, estado = await abrir_factura(env, cola, escena.mundo.cid)
        circuito = asyncio.get_running_loop()
        token = estado["token_confirmacion"]

        async def segundo_toque():
            if via == "senal":
                await h.signal("confirmar", token)
            else:
                assert (await h.execute_update("confirmar", token))["aceptado"]

        def crear_con_toque(data):
            asyncio.run_coroutine_threadsafe(segundo_toque(), circuito).result(10)
            tocados.append(1)
            return crear(data)

        escena.arca.createVoucher = crear_con_toque
        await h.signal("confirmar", token)
        return await terminar(h)

    final = en_temporal(prueba)

    assert tocados == [1]
    uno_y_uno(escena, FACTURA)
    assert final["estado"] == "entregada", final
    # El toque repetido por update se reconoce y no ensucia la factura. La señal repetida sí deja un
    # motivo (falla menor conocida, sin efecto en lo emitido): por eso acá no se le exige.
    if via == "update":
        assert final["motivo_codigo"] is None, final


# La huella sale de la cantidad de ítems, el total, el documento y la fecha: eso se prueba acá. Que lo
# demás (descripción, cantidad con el mismo total, nombre) sea lo mostrado lo comparan las pantallas.
CAMBIOS = {
    "precio": ("agregar_item", item(precio_unitario="250")),
    "item-nuevo": ("agregar_item", item(clave="b", precio_unitario="50")),
    "documento": ("cargar_cliente", {"nombre": "X", "tipo_doc": 96, "nro_doc": "30111333"}),
}


@pytest.mark.parametrize("cambio", CAMBIOS)
def test_con_el_token_viejo_no_emite_y_con_el_nuevo_emite_lo_nuevo(escena, cambio):
    senal, payload = CAMBIOS[cambio]

    async def prueba(env, cola):
        h, mostrado = await abrir_factura(env, cola, escena.mundo.cid)
        await h.signal(senal, payload)
        await h.signal("confirmar", mostrado["token_confirmacion"])
        ahora = await h.query("estado")
        assert (ahora["estado"], ahora["motivo_codigo"]) == (
            "esperando_confirmacion", "token_desactualizado"), ahora
        ninguno(escena)
        await h.signal("confirmar", ahora["token_confirmacion"])
        return await terminar(h), ahora

    final, ahora = en_temporal(prueba)

    assert final["estado"] == "entregada", final
    uno_y_uno(escena, FACTURA, total=float(ahora["total"]))
    assert escena.en_arca(FACTURA)[0]["DocNro"] == int(ahora["receptor"]["nro_doc"])


def test_una_fila_vieja_sin_respuesta_de_arca_frena_aunque_la_busqueda_no_llegue_a_ella(escena):
    """La búsqueda corta en la primera factura anterior a la fecha y no mira la de este pedido."""
    arca, mundo = escena.arca, escena.mundo
    arca.cargar(FACTURA, 1)
    arca.cargar(FACTURA, 2, CbteFch="20200101")
    mundo.fila_vieja(1, "DUDOSO", clave="k")
    ver = arca.getVoucherInfo
    arca.getVoucherInfo = lambda nro, *resto: {} if nro == 1 else ver(nro, *resto)
    with pytest.raises(RuntimeError, match="no devolvió el comprobante"):
        act._emitir_sync(mundo.cid, CUIT, factura(), "k", "k", "x", 3)
    assert len(arca.comprobantes) == 2
