"""E1.36: el servidor no emite dos veces la misma nota de crédito, tampoco cuando ARCA no contesta.

El ARCA simulado numera, rechaza lo que está fuera de orden y puede perder la respuesta. Se usa en el
lugar de `ElectronicBilling`, con el `AfipGateway` real.
"""
from __future__ import annotations

import asyncio
import uuid
from datetime import date, timedelta

import pytest
from temporalio import activity
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

import afip_factura_activities as act
from afip_anulacion_workflow import AnulacionWorkflow
from afip_factura_workflow import FacturaWorkflow
from afip_gateway import AfipGateway, ErrorAfip, RechazoAfip
from afip_comprobante_store import operacion_de
from temporalio.exceptions import ApplicationError

CUIT = "20111111112"
FACTURA, NOTA = 11, 13
CREDENCIAL = {"cert": "x", "key": "y", "ws_autorizados": ["wsfe"]}


class Arca:
    def __init__(self):
        self.comprobantes: dict[tuple[int, int, int], dict] = {}   # (pv, tipo, nro)
        self.perder = 0          # respuestas de emisión que se pierden DESPUÉS de autorizar
        self.caida = 0           # pedidos que fallan
        self.consultas = 0
        self.antes_de_emitir = None
        self.rechazo = None      # texto de error que devuelve la emisión sin autorizar nada
        self.forma_asoc = lambda lista: {"CbteAsoc": lista}

    def _ultimo(self, pv, tipo):
        return max([n for (p, t, n) in self.comprobantes if (p, t) == (pv, tipo)], default=0)

    def _caerse(self):
        if self.caida > 0:
            self.caida -= 1
            raise Exception("timeout")

    def getLastVoucher(self, pv, tipo):  # noqa: N802 - la firma es la del SDK
        self._caerse()
        return self._ultimo(pv, tipo)

    def getVoucherInfo(self, nro, pv, tipo):  # noqa: N802
        self.consultas += 1
        self._caerse()
        if (pv, tipo, nro) not in self.comprobantes:
            raise Exception("(602) No existen datos")
        return {"ResultGet": self.comprobantes[(pv, tipo, nro)]}

    def createVoucher(self, data):  # noqa: N802
        if self.antes_de_emitir:
            gancho, self.antes_de_emitir = self.antes_de_emitir, None
            gancho()
        self._caerse()
        if self.rechazo:
            raise Exception(self.rechazo)
        pv, tipo, nro = data["PtoVta"], data["CbteTipo"], data["CbteDesde"]
        if nro != self._ultimo(pv, tipo) + 1:
            raise Exception("(10016) El numero o fecha del comprobante no se corresponde")
        info = {k: data[k] for k in ("DocTipo", "DocNro", "ImpTotal", "CbteFch")}
        if data.get("CbtesAsoc"):
            info["CbtesAsoc"] = self.forma_asoc(list(data["CbtesAsoc"]))
        info.update(CodAutorizacion=f"CAE{tipo}-{nro}", FchVto="20270105", Resultado="A")
        self.comprobantes[(pv, tipo, nro)] = info
        if self.perder > 0:
            self.perder -= 1
            raise Exception("read timeout")
        return {"CAE": info["CodAutorizacion"], "CAEFchVto": "2027-01-05"}

    def cargar(self, tipo, nro, **campos):
        """Un comprobante que ARCA tiene y el libro de Odobi no."""
        base = {"DocTipo": 96, "DocNro": 30111222, "ImpTotal": 100.0, "CbteFch": "20261223",
                "CodAutorizacion": f"AJENO-{nro}"}
        self.comprobantes[(1, tipo, nro)] = {**base, **campos}

    def notas(self):
        return sorted(n for (_, t, n) in self.comprobantes if t == NOTA)


class Libro:
    def __init__(self):
        self.filas: dict[tuple[int, int, int], dict] = {}
        self.pedidos: list[tuple[int, dict, bool]] = []

    def anotar_pedido(self, *, nro, rechazado=False, descartado=False, idem_key=None, workflow_id=None,
                      receptor_nombre="", **venta):
        self.pedidos.append((nro, venta, rechazado))
        self.de_quien = [*getattr(self, "de_quien", []),
                         (nro, venta, rechazado, descartado, idem_key, workflow_id, receptor_nombre)]

    def pedidos_sin_resolver(self, *, ambiente):
        saldo: dict[tuple, dict] = {}
        for n, v, rechazado, descartado, clave, wf, nombre in getattr(self, "de_quien", []):
            if clave and v["ambiente"] == ambiente and (v["tipo_cbte"], v["punto_venta"], n) not in self.filas:
                p = saldo.setdefault((n, str(v), operacion_de(clave)), {
                    "cuantos": 0, "descartado": False,
                    "pedido": {**v, "nro": n, "operacion": operacion_de(clave), "idem_key": clave,
                               "workflow_id": wf, "receptor_nombre": nombre, "avisado": [], "hace": timedelta(0)}})
                p["cuantos"] += -1 if rechazado else 1
                p["descartado"] = p["descartado"] or descartado
        return [p["pedido"] for p in saldo.values() if p["cuantos"] > 0 and not p["descartado"]]

    def anotar_recuperada(self, **numero):
        pass

    def anotar_avisado(self, **pedido):
        pass

    def anotar_vistas(self, **kw):
        pass

    def facturas_de_la_familia(self, *a, **kw):
        return []

    def recuperadas_sin_ver(self, **kw):
        return []

    def nros_pedidos(self, **venta):
        saldo: dict[int, int] = {}
        for n, v, rechazado in self.pedidos:
            if v == venta and (v["tipo_cbte"], v["punto_venta"], n) not in self.filas:
                saldo[n] = saldo.get(n, 0) + (-1 if rechazado else 1)
        return sorted(n for n, cuantos in saldo.items() if cuantos > 0)

    def por_idem_key(self, clave, *, ambiente=None):
        # Las fechas salen como texto, igual que del libro real: la fila viaja por Temporal.
        return next(({k: v.isoformat() if isinstance(v, date) else v for k, v in f.items()}
                     for f in self.filas.values() if f["idem_key"] == clave), None)

    def get(self, *, cuit, tipo_cbte, punto_venta, nro, ambiente=None):
        return self.filas.get((tipo_cbte, punto_venta, nro))

    def registrar(self, **kw):
        self.filas[(kw["tipo_cbte"], kw["punto_venta"], kw["nro"])] = kw
        return len(self.filas)

    def parecidas_desde(self, *a, **k):
        return []       # sin reloj: se prueba con el libro real

    def igual_reciente(self, *, cuit, ambiente, doc_tipo, doc_nro, total, ventana, despues_de_id=None,
                       idem_key=None):
        """Sin reloj ni anuladas: acá todo es reciente y vigente."""
        iguales = [(i, f) for i, f in enumerate(self.filas.values(), 1)
                   if f["tipo_cbte"] != NOTA and i > (despues_de_id or 0) and f.get("ambiente") == ambiente
                   and (f["doc_tipo"], f["doc_nro"], float(f["total"])) == (doc_tipo, doc_nro, float(total))]
        if not iguales:
            return None
        propias = [x for x in iguales if idem_key and x[1].get("idem_key") == idem_key]
        i, f = (propias or iguales)[-1]
        return {"id": i, "punto_venta": f["punto_venta"], "nro": f["nro"],
                "emitida_at": "2026-12-27T00:00:00+00:00", "propia": bool(propias), "cuit": f["cuit"]}

    def nros_sin_registrar(self, *, cuit, tipo_cbte, punto_venta, desde, hasta, despues_de, tope,
                           ambiente=None):
        cuentan = {k: f for k, f in self.filas.items() if f.get("ambiente") == ambiente}
        viejos = [n for (t, p, n), f in cuentan.items()
                  if (t, p) == (tipo_cbte, punto_venta) and despues_de and f["fecha_emision"] < despues_de]
        piso = max(desde, max(viejos, default=0) + 1)
        return [n for n in range(hasta, piso - 1, -1) if (tipo_cbte, punto_venta, n) not in cuentan][:tope]


class Credenciales:
    def __init__(self):
        self.valor = dict(CREDENCIAL)

    def get(self, cuit, ambiente=None):
        return self.valor


@pytest.fixture
def mundo(monkeypatch):
    arca, libro, cred = Arca(), Libro(), Credenciales()
    gateway = AfipGateway(cuit=CUIT, access_token="token-de-test",
                          cliente_factory=lambda: type("C", (), {"ElectronicBilling": arca})())
    monkeypatch.setattr(act, "_comprobante_store_factory", lambda cid: libro)
    monkeypatch.setattr(act, "_cred_store_factory", lambda cid: cred)
    monkeypatch.setattr(act, "_perfil_store_factory", lambda cid: type("P", (), {"get": lambda s, c: None})())
    monkeypatch.setattr(act, "_gateway_factory", lambda *a, **k: gateway)
    return arca, libro, cred


def factura(total=100.0, doc=30111222):
    return {"CantReg": 1, "PtoVta": 1, "CbteTipo": FACTURA, "DocTipo": 96, "DocNro": doc,
            "ImpTotal": total, "CbteFch": 20261220}


def nota(nro_original, total=100.0):
    return {**factura(total), "CbteTipo": NOTA, "CbteFch": 20261224,
            "CbtesAsoc": [{"Tipo": FACTURA, "PtoVta": 1, "Nro": nro_original}]}


def emitir(payload, clave, intentos=3):
    """Como lo hace el workflow: reserva el número una vez y reintenta con el mismo."""
    reservado = act._reservar_numero_sync("t", CUIT, payload["PtoVta"], payload["CbteTipo"])
    for intento in range(intentos):
        try:
            return act._emitir_sync("t", CUIT, payload, clave, clave, "x", reservado)
        except ErrorAfip:
            if intento == intentos - 1:
                raise


def test_a_otra_anulacion_recupera_la_nota_cuya_respuesta_se_perdio(mundo):
    arca, _, _ = mundo
    emitir(factura(), "f1")
    arca.perder = 1
    with pytest.raises(ErrorAfip):
        emitir(nota(1), "nc-1", intentos=1)

    r = emitir(nota(1), "nc-2")

    assert arca.notas() == [1]
    assert (r["duplicado"], r["cae"], r["cae_vto"]) == (True, "CAE13-1", "2027-01-05")


def test_b_si_tambien_falla_la_consulta_no_se_emite_de_nuevo(mundo):
    arca, _, _ = mundo
    emitir(factura(), "f1")
    original = arca.createVoucher

    def pierde_y_cae(data):
        arca.createVoucher = original
        arca.perder = 1
        try:
            return original(data)
        finally:
            arca.caida = 0
            consulta = arca.getVoucherInfo

            def falla_una_vez(*a):
                arca.getVoucherInfo = consulta
                raise Exception("timeout")

            arca.getVoucherInfo = falla_una_vez

    arca.createVoucher = pierde_y_cae

    r = emitir(nota(1), "nc")

    assert arca.notas() == [1] and r["cae"] == "CAE13-1"


def test_c_recupera_la_vieja_aunque_haya_una_nota_de_otra_factura_despues(mundo):
    arca, _, _ = mundo
    emitir(factura(), "f1")
    emitir(factura(50.0), "f2")
    arca.perder = 1
    with pytest.raises(ErrorAfip):
        emitir(nota(1), "nc-1", intentos=1)
    assert emitir(nota(2, 50.0), "nc-2")["nro"] == 2

    r = emitir(nota(1), "nc-1")

    assert r["nro"] == 1 and arca.notas() == [1, 2]


def test_d_si_otro_pedido_ocupa_el_numero_se_reintenta_con_el_siguiente(mundo):
    arca, _, _ = mundo
    emitir(factura(), "f1")
    arca.antes_de_emitir = lambda: arca.cargar(FACTURA, 2, DocNro=5, ImpTotal=9.0, CbteFch=20261220)

    r = emitir(factura(70.0), "f2")

    assert (r["nro"], r["cae"]) == (3, "CAE11-3")


def test_d_el_pedido_anterior_de_la_misma_nota_llega_tarde(mundo):
    arca, _, _ = mundo
    emitir(factura(), "f1")
    arca.antes_de_emitir = lambda: arca.createVoucher({**nota(1), "CbteDesde": 1})

    r = emitir(nota(1), "nc")

    assert arca.notas() == [1]
    assert (r["duplicado"], r["nro"]) == (True, 1)


def test_e_dos_facturas_con_el_mismo_numero_reservado_salen_las_dos(mundo):
    _, libro, _ = mundo
    reservado = act._reservar_numero_sync("t", CUIT, 1, FACTURA)

    a = act._emitir_sync("t", CUIT, factura(), "A", "A", "a", reservado)
    b = act._emitir_sync("t", CUIT, factura(70.0, 40111222), "B", "B", "b", reservado)

    assert (a["cae"], b["cae"]) == ("CAE11-1", "CAE11-2")
    assert len(libro.filas) == 2


def test_f_una_nota_que_no_dice_que_factura_anula_frena_la_emision(mundo):
    arca, _, _ = mundo
    emitir(factura(), "f1")
    arca.cargar(NOTA, 1)

    with pytest.raises(ApplicationError) as error:
        emitir(nota(1), "nc")

    assert error.value.type == "ComprobantePorRevisar" and arca.notas() == [1]


def test_g_las_notas_viejas_no_se_consultan_y_demasiadas_sin_registrar_frenan(mundo):
    arca, _, _ = mundo
    emitir(factura(), "f1")
    otra = {"CbtesAsoc": {"CbteAsoc": {"Tipo": FACTURA, "PtoVta": 1, "Nro": 999}}, "DocNro": 1}
    for nro in range(1, 200):
        arca.cargar(NOTA, nro, CbteFch="20260101", **otra)
    arca.consultas = 0

    assert emitir(nota(1), "nc")["nro"] == 200
    assert arca.consultas == 1

    for nro in range(201, 232):                      # 31 del período
        arca.cargar(NOTA, nro, **otra)
    emitir(factura(), "f2")
    with pytest.raises(ApplicationError) as error:
        emitir(nota(2), "nc-2")
    assert error.value.type == "ComprobantePorRevisar"


def test_h_rechazo_de_numero_o_fecha_con_el_numero_libre_es_rechazo(mundo):
    arca, _, _ = mundo
    arca.rechazo = "(10016) la fecha no corresponde"

    with pytest.raises(ApplicationError) as error:
        emitir(factura(), "f1")

    assert error.value.type == "RechazoAfip"
    assert isinstance(error.value, ApplicationError) and not isinstance(error.value, RechazoAfip)


@pytest.mark.parametrize("forma", [lambda l: l, lambda l: l[0], lambda l: {"CbteAsoc": l}],
                         ids=["lista", "objeto", "envuelto"])
def test_i_reconoce_la_factura_asociada_venga_como_venga(mundo, forma):
    arca, _, _ = mundo
    arca.forma_asoc = forma
    emitir(factura(), "f1")
    arca.perder = 1
    with pytest.raises(ErrorAfip):
        emitir(nota(1), "nc-1", intentos=1)

    assert emitir(nota(1), "nc-2")["duplicado"] is True
    assert arca.notas() == [1]


def test_n_el_intento_anterior_registra_mientras_se_mira(mundo):
    arca, _, _ = mundo
    emitir(factura(), "f1")
    reservado = act._reservar_numero_sync("t", CUIT, 1, NOTA)
    original = arca.getLastVoucher
    una_vez = [True]

    def ultimo(pv, tipo):
        visto = original(pv, tipo)
        if tipo == NOTA and una_vez:
            una_vez.pop()
            act._emitir_sync("t", CUIT, nota(1), "nc", "nc", "x", reservado)
        return visto

    arca.getLastVoucher = ultimo

    r = act._emitir_sync("t", CUIT, nota(1), "nc", "nc", "x", reservado)

    assert arca.notas() == [1]
    assert (r["duplicado"], r["cae"]) == (True, "CAE13-1")


def test_ene_una_nota_de_esta_factura_por_otro_importe_no_se_adopta(mundo):
    arca, _, _ = mundo
    emitir(factura(), "f1")
    arca.cargar(NOTA, 1, ImpTotal=40.0, CbtesAsoc=[{"Tipo": FACTURA, "PtoVta": 1, "Nro": 1}])

    with pytest.raises(ApplicationError) as error:
        emitir(nota(1), "nc")

    assert error.value.type == "ComprobantePorRevisar" and arca.notas() == [1]


# -- (m) sin `wsfe` autorizado no se llega a emitir ----------------------------------------------


@pytest.mark.parametrize("credencial,tiene", [
    ({"cert": "x", "key": "y", "ws_autorizados": []}, False),
    (CREDENCIAL, True),
    (None, False),
])
def test_m_el_contexto_exige_la_facturacion_autorizada(mundo, credencial, tiene):
    _, _, cred = mundo
    cred.valor = credencial

    assert act._cargar_contexto_sync("t", CUIT)["tiene_certificado"] is tiene


@pytest.mark.asyncio
async def test_m_la_factura_sin_wsfe_termina_sin_reservar_numero(mundo):
    _, _, cred = mundo
    cred.valor = {"cert": "x", "key": "y", "ws_autorizados": []}
    reservas: list = []

    @activity.defn(name="reservar_numero_comprobante")
    async def reservar(*a) -> int:
        reservas.append(a)
        return 1

    async with await WorkflowEnvironment.start_local() as env:
        async with Worker(env.client, task_queue="e136", workflows=[FacturaWorkflow],
                          activities=[act.cargar_contexto_factura, reservar]):
            # Con tope: si el control faltara, la factura quedaría abierta esperando confirmación.
            estado = await asyncio.wait_for(env.client.execute_workflow(
                FacturaWorkflow.run, args=["t", CUIT, "i"], id=f"f-{uuid.uuid4()}", task_queue="e136"), 30)

    assert estado["motivo_codigo"] == "sin_certificado_afip"
    assert estado["motivo"] == "Todavía no terminaste de vincular tu cuenta de ARCA."
    assert reservas == []


# -- (j) toda falla de la anulación termina con un motivo que se entiende -------------------------

ORIGINAL = {"cuit": CUIT, "tipo_cbte": FACTURA, "punto_venta": 1, "nro": 1, "cae": "X",
            "estado": "emitida", "total": "100", "doc_tipo": 96, "doc_nro": "30111222",
            "fecha_emision": "2026-12-20", "fiscal": {"concepto": 1, "condicion_iva_receptor": 5}}


async def anular(env, *, buscar_falla=False, antes_de_emitir=None):
    @activity.defn(name="buscar_comprobante")
    async def buscar(*a) -> dict:
        if buscar_falla:
            raise RuntimeError("base caída")
        return ORIGINAL

    @activity.defn(name="generar_pdf_comprobante")
    async def pdf(*a) -> dict:
        return {}

    @activity.defn(name="marcar_comprobante_anulado")
    async def marcar(*a) -> dict:
        return {}

    cola = f"e136-{uuid.uuid4()}"
    async with Worker(env.client, task_queue=cola, workflows=[AnulacionWorkflow],
                      activities=[buscar, pdf, marcar, act.emitir_comprobante,
                                  act.reservar_numero_comprobante]):
        h = await env.client.start_workflow(
            AnulacionWorkflow.run, args=["t", CUIT, FACTURA, 1, 1, f"nc-{uuid.uuid4()}"],
            id=f"nc-{uuid.uuid4()}", task_queue=cola)
        if not buscar_falla:
            while (await h.query("estado"))["paso"] != "esperando_confirmacion":
                await asyncio.sleep(0.02)
            if antes_de_emitir:
                antes_de_emitir()
            await h.signal("confirmar")
        return await asyncio.wait_for(h.result(), 60)


def _falla(estado, codigo):
    assert (estado["paso"], estado["terminado"]) == ("fallida", True), estado
    assert [(e["codigo"], e["campo"]) for e in estado["errores"]] == [(codigo, "comprobante")], estado
    assert "Activity" not in estado["motivo"], estado["motivo"]


def _sin_reserva(arca, cred):
    arca.caida = 99


def _rechazo(arca, cred):
    arca.rechazo = "(10048) El importe no cierra"


def _por_revisar(arca, cred):
    arca.cargar(NOTA, 1)


@pytest.mark.asyncio
@pytest.mark.parametrize("preparar,codigo", [
    (_sin_reserva, "emision_no_iniciada"),
    (_rechazo, "rechazo_afip"),
    (_por_revisar, "comprobante_por_revisar"),
])
async def test_j_cada_falla_tiene_su_codigo(mundo, preparar, codigo):
    arca, _, cred = mundo
    emitir(factura(), "f1")
    preparar(arca, cred)

    async with await WorkflowEnvironment.start_local() as env:
        _falla(await anular(env), codigo)


@pytest.mark.asyncio
async def test_j_sin_confirmar_y_otra_anulacion_recupera_la_nota(mundo):
    arca, _, _ = mundo
    emitir(factura(), "f1")
    original = arca.createVoucher

    def autoriza_y_se_cae(data):
        original(data)
        arca.caida = 99
        raise Exception("timeout")

    arca.createVoucher = autoriza_y_se_cae

    async with await WorkflowEnvironment.start_local() as env:
        _falla(await anular(env), "emision_sin_confirmar")
        arca.caida, arca.createVoucher = 0, original
        estado = await anular(env)

    assert estado["paso"] == "anulada", estado
    assert arca.notas() == [1]


@pytest.mark.asyncio
async def test_j_si_falta_el_certificado_al_emitir_no_se_dice_que_no_salio(mundo):
    arca, _, cred = mundo
    emitir(factura(), "f1")

    @activity.defn(name="reservar_numero_comprobante")
    async def reservar_y_perder_la_credencial(*a) -> int:
        cred.valor = None
        return 1

    async with await WorkflowEnvironment.start_local() as env:
        cola = f"e136-{uuid.uuid4()}"

        @activity.defn(name="buscar_comprobante")
        async def buscar(*a) -> dict:
            return ORIGINAL

        async with Worker(env.client, task_queue=cola, workflows=[AnulacionWorkflow],
                          activities=[buscar, reservar_y_perder_la_credencial, act.emitir_comprobante]):
            h = await env.client.start_workflow(
                AnulacionWorkflow.run, args=["t", CUIT, FACTURA, 1, 1, "nc"], id=f"nc-{uuid.uuid4()}",
                task_queue=cola)
            await h.execute_update("confirmar")
            _falla(await asyncio.wait_for(h.result(), 60), "emision_sin_confirmar")


@pytest.mark.asyncio
async def test_j_si_no_se_puede_leer_la_factura_termina_con_codigo(mundo):
    async with await WorkflowEnvironment.start_local() as env:
        _falla(await anular(env, buscar_falla=True), "datos_fiscales_no_disponibles")


def test_fecha_de_la_factura_se_usa_como_corte(mundo):
    """Sin la fecha de la original en el libro, se mira desde el número 1."""
    arca, libro, _ = mundo
    emitir(factura(), "f1")
    libro.filas[(FACTURA, 1, 1)]["fecha_emision"] = date(2026, 12, 20)
    arca.cargar(NOTA, 1, CbteFch="20260101", DocNro=1)
    arca.consultas = 0

    assert emitir(nota(1), "nc")["nro"] == 2
    assert arca.consultas == 1


# -- el libro tiene comprobantes de homologación, que repiten números de producción ----------------


def _homologacion(libro, tipo, hasta, fecha=date(2026, 12, 1)):
    for nro in range(1, hasta + 1):
        libro.filas[(tipo, 1, nro)] = {"tipo_cbte": tipo, "punto_venta": 1, "nro": nro, "cae": f"HOMO-{nro}",
                                       "idem_key": f"h-{tipo}-{nro}", "fecha_emision": fecha}


def _registrar_como_la_base(libro, monkeypatch):
    """El upsert real no cambia el CAE ni la clave de una fila que ya está."""
    original = libro.registrar
    monkeypatch.setattr(libro, "registrar", lambda **kw: 1 if (kw["tipo_cbte"], kw["punto_venta"], kw["nro"])
                        in libro.filas else original(**kw))


@pytest.mark.parametrize("payload", [factura(), nota(1)], ids=["factura", "nota"])
def test_o_la_respuesta_perdida_con_homologacion_en_el_libro(mundo, monkeypatch, payload):
    arca, libro, _ = mundo
    _homologacion(libro, payload["CbteTipo"], 3)
    _registrar_como_la_base(libro, monkeypatch)
    arca.perder = 1

    r = emitir(payload, "x")

    assert len(arca.comprobantes) == 1
    assert (r["duplicado"], r["nro"], r["cae"]) == (True, 1, f"CAE{payload['CbteTipo']}-1")


@pytest.mark.parametrize("fecha", [date(2026, 12, 1), date(2026, 12, 23)], ids=["antes", "despues"])
def test_o_otra_anulacion_recupera_la_nota_con_homologacion_en_el_libro(mundo, monkeypatch, fecha):
    arca, libro, _ = mundo
    emitir(factura(), "f1")
    _homologacion(libro, NOTA, 5, fecha)
    _registrar_como_la_base(libro, monkeypatch)
    arca.perder = 1
    with pytest.raises(ErrorAfip):
        emitir(nota(1), "nc-1", intentos=1)

    r = emitir(nota(1), "nc-2")

    assert arca.notas() == [1] and r["duplicado"] is True


def test_o_con_un_solo_ambiente_no_se_consultan_las_notas_registradas(mundo):
    arca, libro, _ = mundo
    for i in range(1, 41):
        emitir(factura(), f"f{i}")
        emitir(nota(i), f"nc{i}")
    emitir(factura(), "f41")
    arca.consultas = 0

    assert emitir(nota(41), "nc41")["nro"] == 41
    assert arca.consultas == 0


def test_o_dos_ventas_iguales_a_la_vez_salen_las_dos(mundo):
    arca, _, _ = mundo
    a = act._emitir_sync("t", CUIT, factura(), "A", "A", "a", 1)
    b = act._emitir_sync("t", CUIT, factura(), "B", "B", "b", 1)

    assert (a["nro"], b["nro"], b["duplicado"]) == (1, 2, False)


def test_o_si_arca_va_por_un_numero_menor_que_al_reservar_no_se_emite(mundo):
    """Cambió el ambiente entre la reserva y la emisión: el número reservado es de otra numeración."""
    arca, _, _ = mundo
    with pytest.raises(RuntimeError):
        act._emitir_sync("t", CUIT, factura(), "A", "A", "a", 8)
    assert arca.comprobantes == {}


@pytest.mark.parametrize("respuesta", [None, {}, {"ResultGet": {}}, {"ResultGet": {"CbteFch": "20261220"}}])
@pytest.mark.parametrize("payload", [factura(), nota(1)], ids=["factura", "nota"])
def test_p_una_consulta_vacia_o_sin_cae_no_deja_emitir(mundo, payload, respuesta):
    arca, _, _ = mundo
    arca.perder = 1
    with pytest.raises(ErrorAfip):
        emitir(payload, "x", intentos=1)
    arca.getVoucherInfo = lambda *a: respuesta

    with pytest.raises((RuntimeError, ErrorAfip)):
        act._emitir_sync("t", CUIT, payload, "x", "x", "x", 1)

    assert len(arca.comprobantes) == 1


def test_q_la_nota_de_una_factura_con_fecha_adelantada_se_encuentra(mundo):
    """La factura lleva fecha del 30 y se anula el 21: la nota es anterior a la factura."""
    arca, libro, _ = mundo
    emitir({**factura(), "CbteFch": 20261230}, "f1")
    temprana = {**nota(1), "CbteFch": 20261221}
    arca.perder = 1
    with pytest.raises(ErrorAfip):
        emitir(temprana, "nc-1", intentos=1)

    assert emitir(temprana, "nc-2")["duplicado"] is True
    assert arca.notas() == [1]


def test_r_dos_ventas_iguales_con_la_respuesta_perdida_toman_cada_una_la_suya(mundo):
    arca, _, _ = mundo
    for nro in (1, 2):          # salieron a la vez: ninguna alcanzó a ver la otra
        arca.cargar(FACTURA, nro, CbteFch="20261220")

    a = act._emitir_sync("t", CUIT, factura(), "A", "A", "x", 1)
    b = act._emitir_sync("t", CUIT, factura(), "B", "B", "x", 2)

    assert (a["nro"], b["nro"]) == (1, 2)
    assert len(arca.comprobantes) == 2


@pytest.mark.parametrize("dice_que_anula", [True, False])
def test_r_la_misma_nota_ya_registrada_con_otra_clave_no_se_repite(mundo, dice_que_anula):
    """Dos anulaciones a la vez reservan el mismo número: la segunda encuentra la nota ya registrada."""
    arca, _, _ = mundo
    emitir(factura(), "f1")
    act._emitir_sync("t", CUIT, nota(1), "nc-1", "nc-1", "x", 1)
    if not dice_que_anula:
        del arca.comprobantes[(1, NOTA, 1)]["CbtesAsoc"]

    r = act._emitir_sync("t", CUIT, nota(1), "nc-2", "nc-2", "x", 1)

    assert arca.notas() == [1] and (r["duplicado"], r["nro"]) == (True, 1)
