"""E1.56: el libro de comprobantes distingue homologación de producción.

Los dos ambientes numeran desde 1. Base real, `AfipGateway` real y un ARCA simulado por ambiente.
"""
from __future__ import annotations

import asyncio
import os
from datetime import date
from pathlib import Path

import psycopg2
import pytest
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

import afip_factura_activities as act
from afip_comprobante_store import AfipComprobanteStore, ComprobanteDeOtroPedido
from afip_gateway import AfipGateway, ErrorAfip
from afip_rules import armar_payload_nota_credito, validar_anulacion
from test_dos_notas_de_credito import CUIT, FACTURA, NOTA, Arca, factura, nota
from test_afip_stores_integracion import limpiar, tenant_a, tenant_b  # noqa: F401 - fixtures


class Mundo:
    def __init__(self, conn, cid, monkeypatch):
        self.cid, self.conn = cid, conn(cid)
        self.libro = AfipComprobanteStore(self.conn, cid)
        self.arca = {"dev": Arca(), "prod": Arca()}
        self.activo, self.vinculados = "prod", ["dev", "prod"]
        # El CAE de cada ambiente es distinto, como en ARCA.
        crear = self.arca["dev"].createVoucher

        def de_prueba(data):
            crear(data)
            info = self.arca["dev"].comprobantes[(data["PtoVta"], data["CbteTipo"], data["CbteDesde"])]
            info["CodAutorizacion"] = "HOMO-" + info["CodAutorizacion"]
            return {"CAE": info["CodAutorizacion"], "CAEFchVto": "2027-01-05"}
        self.arca["dev"].createVoucher = de_prueba

        mundo = self

        class Credenciales:
            def get(self, cuit, ambiente=None):
                return {"cert": "x", "key": "y", "ambiente": ambiente or mundo.activo, "ws_autorizados": ["wsfe"]}

            def ambientes_vinculados(self, cuit):
                return mundo.vinculados

        monkeypatch.setattr(act, "_comprobante_store_factory", lambda c: self.libro)
        monkeypatch.setattr(act, "_cred_store_factory", lambda c: Credenciales())
        monkeypatch.setattr(act, "_gateway_factory", lambda cuit, cert, key, ambiente: AfipGateway(
            cuit=cuit, access_token="t",
            cliente_factory=lambda: type("C", (), {"ElectronicBilling": self.arca[ambiente]})()))

    def emitir(self, payload, clave, ambiente="prod"):
        self.activo = ambiente
        reservado = act._reservar_numero_sync(self.cid, CUIT, 1, payload["CbteTipo"])
        return act._emitir_sync(self.cid, CUIT, payload, clave, clave, "x", reservado)

    def buscar(self, nro):
        return asyncio.run(act.buscar_comprobante(self.cid, CUIT, FACTURA, 1, nro))

    def fila_vieja(self, nro, cae, *, clave=None, tipo=FACTURA, asoc=None, cuit=CUIT, ambiente=None):
        """Como las que hay hoy: sin ambiente."""
        return self.libro.registrar(
            cuit=cuit, tipo_cbte=tipo, punto_venta=1, nro=nro, cae=cae, cae_vto=None,
            fecha_emision=date(2026, 12, 20), ambiente=ambiente,
            doc_tipo=96, doc_nro="30111222", total=100, idem_key=clave, cbte_asoc_nro=asoc)

    def filas(self):
        with self.conn().cursor() as cur:
            cur.execute("SELECT tipo_cbte, nro, ambiente, cae, idem_key, estado, pdf_url "
                        "FROM uc_factory.afip_comprobantes WHERE cliente_id=%s ORDER BY id", (self.cid,))
            return cur.fetchall()


@pytest.fixture
def m(conn_de_tenant, tenant_a, monkeypatch):
    return Mundo(conn_de_tenant, tenant_a, monkeypatch)


@pytest.mark.parametrize("tipo", [FACTURA, NOTA], ids=["factura", "nota"])
@pytest.mark.parametrize("viejas", [False, True], ids=["con-ambiente", "sin-saber"])
def test_a_repetir_una_emision_con_homologacion_en_el_libro_no_emite_otra(m, tipo, viejas):
    pedido = factura() if tipo == FACTURA else nota(1)
    for i in (1, 2, 3):
        if viejas:
            m.fila_vieja(i, f"HOMO-{i}", clave=f"h{i}", tipo=tipo)
        else:
            m.emitir(factura(i) if tipo == FACTURA else nota(i), f"h{i}", "dev")
    antes = m.filas()

    primera = m.emitir(pedido, "k")
    segunda = m.emitir(pedido, "k")

    assert len(m.arca["prod"].comprobantes) == 1
    assert (segunda["duplicado"], segunda["cae"], segunda["id"]) == (True, f"CAE{tipo}-1", primera["id"])
    assert m.filas()[:3] == antes                      # las de prueba quedan como estaban
    assert m.filas()[3][:5] == (tipo, 1, "prod", f"CAE{tipo}-1", "k")


def test_b_la_misma_clave_en_cada_ambiente_es_otra_emision(m):
    """La clave de una anulación es la misma en los dos: se arma con el número de la factura."""
    assert m.emitir(factura(), "presu-12", "dev")["cae"] == "HOMO-CAE11-1"
    r = m.emitir(factura(), "presu-12", "prod")
    assert (r["duplicado"], r["cae"]) == (False, "CAE11-1")
    assert m.emitir(factura(), "presu-12", "dev")["cae"] == "HOMO-CAE11-1"
    assert [len(a.comprobantes) for a in m.arca.values()] == [1, 1]


def test_c_una_fila_vieja_con_la_clave_y_el_cae_de_este_ambiente_no_emite(m):
    m.arca["prod"].cargar(FACTURA, 1, CodAutorizacion="REAL-1")
    m.fila_vieja(1, "REAL-1", clave="k")
    r = m.emitir(factura(), "k")
    assert (r["duplicado"], r["cae"]) == (True, "REAL-1")
    assert len(m.arca["prod"].comprobantes) == 1 and len(m.filas()) == 1


@pytest.mark.parametrize("en_arca", [0, 1], ids=["numero-libre", "otro-cae"])
def test_c_una_fila_vieja_que_es_del_otro_ambiente_no_tapa_la_emision(m, en_arca):
    if en_arca:
        m.arca["prod"].cargar(FACTURA, 1, ImpTotal=7.0)
    m.fila_vieja(1, "HOMO-1", clave="k")
    r = m.emitir(factura(), "k")
    assert (r["duplicado"], r["nro"]) == (False, 1 + en_arca)


@pytest.mark.parametrize("respuesta", ["caida", {}, {"ResultGet": {"CbteFch": "20261220"}}])
def test_c_si_arca_no_dice_de_quien_es_la_fila_vieja_no_se_emite(m, respuesta):
    arca = m.arca["prod"]
    arca.cargar(FACTURA, 1)
    m.fila_vieja(1, "DUDOSO", clave="k")

    def contestar(*a):
        if respuesta == "caida":
            raise Exception("timeout")
        return respuesta
    arca.getVoucherInfo = contestar
    with pytest.raises((RuntimeError, ErrorAfip)):
        act._emitir_sync(m.cid, CUIT, factura(), "k", "k", "x", 2)
    assert len(arca.comprobantes) == 1


def test_c_una_fila_vieja_de_otro_cuit_no_se_da_por_buena(m):
    m.fila_vieja(1, "OTRA-1", clave="k", cuit="20222222223")
    with pytest.raises(ApplicationError) as e:
        m.emitir(factura(), "k")
    assert e.value.type == "ComprobantePorRevisar" and m.arca["prod"].comprobantes == {}


def test_d_no_se_anula_si_hay_dos_comprobantes_con_ese_numero(m):
    m.emitir(factura(), "h", "dev")
    m.emitir(factura(), "p", "prod")
    assert [e.codigo for e in validar_anulacion(m.buscar(1))] == ["comprobante_repetido"]


def test_d_no_se_anula_en_produccion_una_factura_de_prueba(m):
    m.emitir(factura(), "h", "dev")
    m.activo = "prod"
    assert [e.codigo for e in validar_anulacion(m.buscar(1))] == ["comprobante_inexistente"]


def test_d_no_se_anula_una_fila_vieja_si_en_arca_ese_numero_tiene_otro_cae(m):
    m.arca["prod"].cargar(FACTURA, 1, Concepto=1, CondicionIVAReceptorId=5)
    m.fila_vieja(1, "HOMO-1")
    m.activo = "prod"
    assert [e.codigo for e in validar_anulacion(m.buscar(1))] == ["datos_fiscales_no_disponibles"]


@pytest.mark.parametrize("viejas", [False, True], ids=["con-ambiente", "sin-saber"])
@pytest.mark.parametrize("de,a", [("dev", "prod"), ("prod", "dev")])
def test_d_la_anulacion_abierta_en_un_ambiente_no_emite_en_el_otro(m, de, a, viejas):
    datos = dict(Concepto=1, CondicionIVAReceptorId=5)
    for ambiente in (de, a):
        m.arca[ambiente].cargar(FACTURA, 1, CodAutorizacion=f"{ambiente}-1", **datos)
    m.fila_vieja(1, f"{de}-1", ambiente=None if viejas else de)
    m.activo = de
    pedido = armar_payload_nota_credito(m.buscar(1), hoy=date(2026, 12, 24))
    with pytest.raises(ApplicationError) as e:
        m.emitir(pedido, "nc", a)
    assert e.value.type == "ComprobantePorRevisar"
    assert m.arca["dev"].notas() == [] == m.arca["prod"].notas()

    vistos = []
    crear = m.arca[de].createVoucher
    m.arca[de].createVoucher = lambda data: vistos.append(data) or crear(data)
    m.emitir(pedido, "nc", de)                          # en el suyo sale, y `ambiente` no va a ARCA
    assert len(vistos) == 1 and "ambiente" not in vistos[0]


def test_d_una_factura_de_este_ambiente_y_una_vieja_con_su_cae_se_anulan(m):
    for nro, cae in ((1, "REAL-1"), (2, "REAL-2")):
        m.arca["prod"].cargar(FACTURA, nro, Concepto=1, CondicionIVAReceptorId=5, CodAutorizacion=cae)
    m.fila_vieja(1, "REAL-1")
    m.libro.registrar(cuit=CUIT, tipo_cbte=FACTURA, punto_venta=1, nro=2, cae="REAL-2", cae_vto=None,
                      fecha_emision=date(2026, 12, 20), doc_tipo=96, doc_nro="1", total=1, ambiente="prod")
    m.activo = "prod"
    assert validar_anulacion(m.buscar(1)) == [] == validar_anulacion(m.buscar(2))


def test_e_una_nota_de_prueba_no_da_por_anulada_la_factura_real(m):
    m.emitir(nota(1), "nh", "dev")
    m.fila_vieja(9, "VIEJA-9", tipo=NOTA, asoc=1)
    m.emitir(factura(), "p", "prod")
    assert m.buscar(1)["nota_credito_nro"] is None
    m.emitir(nota(1), "np", "prod")
    assert m.buscar(1)["nota_credito_nro"] == 1


def test_e_de_una_factura_vieja_cualquier_nota_con_su_numero_la_da_por_anulada(m):
    m.fila_vieja(1, "REAL-1")
    m.fila_vieja(9, "VIEJA-9", tipo=NOTA, asoc=1)
    m.activo = "prod"
    assert m.buscar(1)["nota_credito_nro"] == 9


def test_f_el_pdf_el_archivado_y_la_marca_van_a_la_fila_de_su_ambiente(m, monkeypatch):
    m.emitir(factura(), "h", "dev")
    m.fila_vieja(1, "VIEJA-1")
    m.emitir(factura(), "p", "prod")
    monkeypatch.setattr(AfipGateway, "generar_pdf", lambda self, **k: type(
        "P", (), {"url": "https://pdf", "nombre": "n", "expira_at": None})())
    act._generar_pdf_sync(m.cid, CUIT, "invoice-c", {}, 1, FACTURA, 1)
    import afip_drive
    monkeypatch.setattr(act, "_perfil_store_factory", lambda c: type(
        "P", (), {"get": lambda s, c: {"guardar_en_drive": True}})())
    monkeypatch.setattr(act, "_composio_gateway", object())
    monkeypatch.setattr(afip_drive, "archivar_pdf", lambda *a, **k: type(
        "R", (), {"guardado": True, "file_id": "D", "link": "L", "como_dict": lambda s: {}})())
    act._archivar_en_drive_sync(m.cid, CUIT, FACTURA, 1, 1, "https://pdf")
    act._marcar_anulada_sync(m.cid, CUIT, FACTURA, 1, 1, 5)

    assert [(f[2], f[5], f[6]) for f in m.filas()] == [
        ("dev", "emitida", None), (None, "emitida", None), ("prod", "anulada", "https://pdf")]
    clave = dict(cuit=CUIT, tipo_cbte=FACTURA, punto_venta=1, nro=1)
    assert [m.libro.get(**clave, ambiente=a)["drive_file_id"] for a in ("dev", None, "prod")] == [None, None, "D"]


def test_g_el_ambiente_que_se_guarda_es_el_que_se_uso_para_emitir(m, monkeypatch):
    """El usuario cambia de ambiente mientras ARCA está autorizando."""
    m.activo = "prod"
    m.arca["prod"].antes_de_emitir = lambda: setattr(m, "activo", "dev")
    act._emitir_sync(m.cid, CUIT, factura(), "k", "k", "x", 1)
    assert m.filas()[0][2:4] == ("prod", "CAE11-1")


@pytest.mark.asyncio
@pytest.mark.parametrize("de,a", [("dev", "prod"), ("prod", "dev")])
@pytest.mark.parametrize("ya_en_el_otro", [0, 9])
async def test_g_se_emite_donde_se_reservo_aunque_cambie_el_ambiente(m, de, a, ya_en_el_otro):
    """La persona confirmó una factura de prueba: no puede salir una real. Y el reintento la encuentra."""
    for nro in range(1, ya_en_el_otro + 1):
        m.arca[a].cargar(FACTURA, nro, DocNro=99)
    m.activo = de

    reserva = await ActivityEnvironment().run(act.reservar_numero_comprobante, m.cid, CUIT, 1, FACTURA)
    m.activo = a
    for duplicado in (False, True):
        r = await ActivityEnvironment().run(
            act.emitir_comprobante, m.cid, CUIT, factura(), "k", "k", "x", reserva)
        assert r["duplicado"] is duplicado
    assert len(m.arca[de].comprobantes) == 1 and len(m.arca[a].comprobantes) == ya_en_el_otro
    assert [f[2] for f in m.filas()] == [de]


def test_g_la_respuesta_perdida_se_recupera_aunque_cambie_el_ambiente(m):
    reserva = act._reservar_numero_sync(m.cid, CUIT, 1, FACTURA)
    m.arca["prod"].perder = 1
    with pytest.raises(ErrorAfip):
        act._emitir_sync(m.cid, CUIT, factura(), "k", "k", "x", reserva)
    m.activo = "dev"
    assert act._emitir_sync(m.cid, CUIT, factura(), "k", "k", "x", reserva)["cae"] == "CAE11-1"
    assert [len(a.comprobantes) for a in m.arca.values()] == [0, 1]


def test_g_una_reserva_de_antes_del_cambio_sigue_emitiendo(m):
    m.activo = "prod"
    assert act._emitir_sync(m.cid, CUIT, factura(), "k", "k", "x", 1)["cae"] == "CAE11-1"


def test_h_las_notas_registradas_en_este_ambiente_no_se_consultan(m):
    for i in range(1, 36):
        m.emitir(nota(100 + i), f"n{i}")
    m.arca["prod"].consultas = 0
    assert m.emitir(nota(1), "otra")["nro"] == 36
    assert m.arca["prod"].consultas == 0


def test_h_una_nota_vieja_que_puede_ser_de_prueba_no_tapa_la_que_arca_ya_autorizo(m):
    """La respuesta de la nota real se perdió, y el libro tiene una de prueba con su número."""
    m.arca["prod"].cargar(NOTA, 1, CbtesAsoc=[{"Tipo": FACTURA, "PtoVta": 1, "Nro": 1}])
    m.fila_vieja(1, "HOMO-1", tipo=NOTA)
    r = m.emitir(nota(1), "nc")
    assert (r["duplicado"], r["nro"], len(m.arca["prod"].comprobantes)) == (True, 1, 1)


@pytest.mark.parametrize("asociada", [True, False], ids=["arca-dice-a-quien", "arca-no-lo-dice"])
def test_h_recuperar_una_nota_que_ya_estaba_sin_ambiente_no_la_duplica(m, asociada):
    m.arca["prod"].cargar(NOTA, 1, CodAutorizacion="REAL-1", **(
        {"CbtesAsoc": [{"Tipo": FACTURA, "PtoVta": 1, "Nro": 1}]} if asociada else {}))
    m.fila_vieja(1, "REAL-1", tipo=NOTA, asoc=1, clave="nc-vieja")
    antes = m.filas()
    r = m.emitir(nota(1), "nc-nueva")
    assert (r["duplicado"], r["cae"]) == (True, "REAL-1") and m.filas() == antes


def test_adversarial_i_otra_cuenta_no_ve_ni_toca_la_fila(m, conn_de_tenant, tenant_b):
    """El libro de B sobre la conexión de A: la RLS deja ver las filas de A, sólo el filtro las descarta."""
    m.emitir(factura(), "k")
    ajeno = AfipComprobanteStore(m.conn, tenant_b)
    clave = dict(cuit=CUIT, tipo_cbte=FACTURA, punto_venta=1, nro=1, ambiente="prod")
    antes = m.filas()

    assert ajeno.get(**clave) is None and ajeno.por_idem_key("k", ambiente="prod") is None
    ajeno.adjuntar_pdf(**clave, pdf_url="x", pdf_expira_at=None)
    ajeno.adjuntar_drive(**clave, drive_file_id="x", drive_link=None)
    ajeno.marcar_anulada(**clave, nro_nota_credito=9)

    assert m.filas() == antes
    assert m.libro.get(**clave)["drive_file_id"] is None


def test_adversarial_i_el_mismo_numero_en_otra_cuenta_no_es_repetido(m, tenant_b, conn_de_tenant):
    m.emitir(factura(), "k")
    AfipComprobanteStore(conn_de_tenant(tenant_b), tenant_b).registrar(
        cuit=CUIT, tipo_cbte=FACTURA, punto_venta=1, nro=1, cae="B", cae_vto=None, fecha_emision=None,
        doc_tipo=99, doc_nro="0", total=1)
    assert m.libro.get(cuit=CUIT, tipo_cbte=FACTURA, punto_venta=1, nro=1, ambiente="prod")["repetido"] is False


def test_j_la_migracion_cambia_los_indices_y_no_toca_las_filas(m, tenant_a):
    import psycopg2
    m.fila_vieja(1, "VIEJA-1", clave="k1")
    antes = m.filas()
    sql = (Path(act.__file__).parent / "afip_indexes.sql").read_text(encoding="utf-8")
    con = psycopg2.connect(os.environ["DATABASE_URL"])
    try:
        cur = con.cursor()
        cur.execute("DROP INDEX uc_factory.afip_comprobantes_unico_amb, uc_factory.afip_comprobantes_idem_amb;"
                    "CREATE UNIQUE INDEX afip_comprobantes_unico ON uc_factory.afip_comprobantes "
                    "(cliente_id, cuit, tipo_cbte, punto_venta, nro);"
                    "CREATE UNIQUE INDEX afip_comprobantes_idem ON uc_factory.afip_comprobantes "
                    "(cliente_id, idem_key) WHERE idem_key IS NOT NULL")
        for _ in range(2):
            cur.execute(sql)
        cur.execute("SELECT indexname FROM pg_indexes WHERE schemaname='uc_factory' "
                    "AND tablename='afip_comprobantes' AND indexdef LIKE '%UNIQUE%' AND indexname NOT LIKE '%pkey'")
        assert sorted(f[0] for f in cur.fetchall()) == ["afip_comprobantes_idem_amb",
                                                        "afip_comprobantes_unico_amb"]
    finally:
        con.rollback()
        con.close()
    assert m.filas() == antes and antes[0][2] is None


@pytest.mark.parametrize("ambiente_del_libro", ["dev", None], ids=["con-ambiente", "sin-saber"])
def test_k_dos_ventas_iguales_a_la_vez_no_comparten_la_factura(m, monkeypatch, ambiente_del_libro):
    """Mientras una espera a ARCA, la otra encuentra esa factura, cree que es la suya y la registra."""
    for i in (1, 2):
        m.fila_vieja(i, f"HOMO-{i}", clave=f"h{i}", ambiente=ambiente_del_libro)
    registrar = m.libro.registrar

    def llega_segunda(**kw):
        monkeypatch.setattr(m.libro, "registrar", registrar)
        assert act._emitir_sync(m.cid, CUIT, factura(), "B", "B", "x", 1)["nro"] == 1
        return registrar(**kw)
    monkeypatch.setattr(m.libro, "registrar", llega_segunda)

    with pytest.raises(ComprobanteDeOtroPedido):
        act._emitir_sync(m.cid, CUIT, factura(), "A", "A", "x", 1)
    assert act._emitir_sync(m.cid, CUIT, factura(), "A", "A", "x", 1)["nro"] == 2
    assert len(m.arca["prod"].comprobantes) == 2
    assert [(f[1], f[2], f[4]) for f in m.filas()[2:]] == [(1, "prod", "B"), (2, "prod", "A")]


def test_l_la_nota_registrada_de_otra_factura_no_se_toma(m):
    """ARCA no dice a quién anula la nota 1; el libro sí: a la factura 2."""
    m.emitir(nota(2), "nc-2")
    del m.arca["prod"].comprobantes[(1, NOTA, 1)]["CbtesAsoc"]
    r = act._emitir_sync(m.cid, CUIT, nota(1), "nc-1", "nc-1", "x", 1)
    assert (r["duplicado"], r["nro"]) == (False, 2)


def test_l_dos_anulaciones_de_la_misma_factura_comparten_la_nota(m):
    m.emitir(nota(1), "nc-1")
    r = act._emitir_sync(m.cid, CUIT, nota(1), "nc-2", "nc-2", "x", 1)
    assert (r["duplicado"], r["nro"], len(m.filas())) == (True, 1, 1)


def test_k_quien_pierde_no_toca_la_fila_de_la_otra_venta(m, monkeypatch):
    """La otra venta registró la factura y ya la anuló cuando ésta termina de registrar."""
    registrar = m.libro.registrar

    def tarde(**kw):
        monkeypatch.setattr(m.libro, "registrar", registrar)
        act._emitir_sync(m.cid, CUIT, factura(), "B", "B", "x", 1)
        m.libro.marcar_anulada(cuit=CUIT, tipo_cbte=FACTURA, punto_venta=1, nro=1, nro_nota_credito=7,
                               ambiente="prod")
        return registrar(**kw)
    monkeypatch.setattr(m.libro, "registrar", tarde)

    with pytest.raises(ComprobanteDeOtroPedido):
        act._emitir_sync(m.cid, CUIT, factura(), "A", "A", "x", 1)
    assert [(f[4], f[5]) for f in m.filas()] == [("B", "anulada")]


def test_k_un_intento_viejo_todavia_vivo_no_hace_emitir_de_mas(m, monkeypatch):
    """Q tiene dos intentos vivos; P autorizó la 2 y todavía no la registró."""
    por_idem_key = m.libro.por_idem_key

    def el_otro_intento_gana(clave, **kw):
        r = por_idem_key(clave, **kw)
        monkeypatch.setattr(m.libro, "por_idem_key", por_idem_key)
        assert act._emitir_sync(m.cid, CUIT, factura(), "Q", "Q", "x", 1)["nro"] == 1
        m.arca["prod"].cargar(FACTURA, 2, CbteFch="20261220")
        return r
    monkeypatch.setattr(m.libro, "por_idem_key", el_otro_intento_gana)

    with pytest.raises(psycopg2.errors.UniqueViolation):
        act._emitir_sync(m.cid, CUIT, factura(), "Q", "Q", "x", 1)
    assert act._emitir_sync(m.cid, CUIT, factura(), "Q", "Q", "x", 1)["nro"] == 1
    assert act._emitir_sync(m.cid, CUIT, factura(), "P", "P", "x", 1)["nro"] == 2
    assert len(m.arca["prod"].comprobantes) == 2
    assert [(f[1], f[4]) for f in m.filas()] == [(1, "Q"), (2, "P")]


def test_E1139_si_registrar_levanta_la_conexion_vuelve_enseguida(m):
    """Quien guarda la excepción (el registro de pytest, por ejemplo) no se queda con la conexión."""
    m.fila_vieja(1, "CAE", clave="P", ambiente="prod")
    with pytest.raises(ComprobanteDeOtroPedido) as guardada:
        m.fila_vieja(1, "CAE", clave="Z", ambiente="prod")
    assert m.libro.por_idem_key("Z", ambiente="prod") is None
    del guardada


def test_E1139_la_que_pierde_la_carrera_se_registra_con_una_sola_conexion(m):
    """La segunda escritura sale mientras se atiende el error de la primera."""
    m.fila_vieja(1, "CAE", clave="P", ambiente="prod")
    _, alerta = act._registrar_con_defensa_idem(
        m.libro, idem_key="P", workflow_id="P", cuit=CUIT, tipo_cbte=FACTURA, punto_venta=1, nro=2, cae="CAE-2",
        cae_vto=None, fecha_emision=date(2026, 12, 20), doc_tipo=96, doc_nro="30111222", total=100, ambiente="prod")
    assert alerta
    assert [(f[1], f[3], f[4]) for f in m.filas()] == [(1, "CAE", "P"), (2, "CAE-2", None)]


def test_k_una_fila_sin_clave_queda_del_primero_que_la_pide(m):
    a = m.fila_vieja(1, "CAE", ambiente="prod")
    assert m.fila_vieja(1, "CAE", clave="P", ambiente="prod") == a
    assert m.filas()[0][4] == "P"
    with pytest.raises(ComprobanteDeOtroPedido):
        m.fila_vieja(1, "CAE", clave="Z", ambiente="prod")
