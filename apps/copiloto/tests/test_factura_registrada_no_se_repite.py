"""E1.58: una factura que quedó en el libro no se da por no emitida.

La emisión registra y recién después contesta. Si se corta en ese medio en su último intento, el flujo
tiene que encontrarla: decir que no salió hace que al cargarla de nuevo se emita otra.
"""
from __future__ import annotations

from datetime import timedelta

import pytest
from temporalio import activity
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

import afip_factura_activities as act
from afip_comprobante_store import AfipComprobanteStore
from test_afip_libro_por_ambiente import m  # noqa: F401 - fixture
from test_afip_stores_integracion import limpiar, tenant_a, tenant_b  # noqa: F401 - fixtures
from test_dos_notas_de_credito import CUIT, emitir, factura, mundo  # noqa: F401 - fixture
from test_factura_en_duda import HOY, en_duda, facturar, facturas

RESERVA = {"nro": 1, "ambiente": "dev"}


def se_corta_siempre(al_cortar=lambda: None):
    """Hace todo el trabajo y nunca llega a contestar."""
    @activity.defn(name="emitir_comprobante")
    async def emision(*a) -> dict:
        try:
            await act.emitir_comprobante(*a)
        except ApplicationError:
            pass
        al_cortar()
        raise RuntimeError("se cayó el proceso")
    return emision


@pytest.mark.asyncio
async def test_a_registrada_y_cortada_en_todos_los_intentos_termina_emitida(mundo):
    arca, libro, _ = mundo
    e = await facturar(emision=se_corta_siempre())
    assert (e["estado"], e["resultado"]["cae"], e["motivo_codigo"]) == ("entregada", "CAE11-1", None)
    assert (facturas(arca), len(libro.filas)) == ([1], 1)
    frenada = []                                        # una igual se pregunta antes de emitir
    e = await facturar(otra_venta=lambda: frenada.append(facturas(arca)))
    assert frenada == [[1]]
    assert (e["estado"], facturas(arca)) == ("entregada", [1, 2])


@pytest.mark.asyncio
async def test_b_si_era_una_anterior_recuperada_se_avisa_igual(mundo):
    arca, libro, _ = mundo
    en_duda(arca, HOY - timedelta(days=1))
    e = await facturar(emision=se_corta_siempre())
    assert (e["estado"], e["motivo_codigo"]) == ("rechazada", "factura_recuperada")
    assert (facturas(arca), len(libro.filas)) == ([1], 1)


@pytest.mark.asyncio
@pytest.mark.parametrize("fallas", [6, 10_000], ids=["vuelve", "no-vuelve"])
async def test_c_con_la_base_caida_insiste_y_si_no_puede_no_promete(mundo, monkeypatch, fallas):
    arca, libro, _ = mundo
    leer, estado = libro.por_idem_key, {"caida": False, "quedan": fallas}

    def por_idem_key(*a, **k):
        if estado["caida"] and estado["quedan"] > 0:
            estado["quedan"] -= 1
            raise RuntimeError("la base no contesta")
        return leer(*a, **k)
    monkeypatch.setattr(libro, "por_idem_key", por_idem_key)

    e = await facturar(emision=se_corta_siempre(lambda: estado.update(caida=True)))
    assert facturas(arca) == [1]
    if fallas == 6:
        assert (e["estado"], e["resultado"]["cae"]) == ("entregada", "CAE11-1")
    else:
        assert (e["estado"], e["motivo_codigo"]) == ("rechazada", "emision_sin_confirmar")
        assert e["motivo"] == ("No pudimos confirmar si la factura salió. Antes de cargarla de nuevo, fijate si "
                               "está en tus comprobantes.")


@pytest.mark.asyncio
async def test_d_un_rechazo_de_arca_no_busca_en_el_libro(mundo, monkeypatch):
    arca, _, _ = mundo
    arca.rechazo = "(10048) El importe no cierra"
    monkeypatch.setattr(act, "_buscar_emision_registrada_sync", lambda *a: pytest.fail("buscó"))
    assert (await facturar())["motivo_codigo"] == "rechazo_afip"


@pytest.mark.parametrize("cuando", ["antes-de-emitir", "despues"])
def test_e_un_intento_vencido_no_emite_ni_registra(mundo, monkeypatch, cuando):
    """El hilo sobrevive al intento. Lo que registre tarde, el flujo ya no lo ve."""
    arca, libro, _ = mundo
    reloj = {"t": 0.0}
    monkeypatch.setattr(act, "time", type("T", (), {"monotonic": staticmethod(lambda: reloj["t"])}))
    metodo = "getLastVoucher" if cuando == "antes-de-emitir" else "createVoucher"
    original = getattr(arca, metodo)

    def tarda(*a):
        r = original(*a)
        reloj["t"] = 180.0
        return r
    monkeypatch.setattr(arca, metodo, tarda)
    with pytest.raises(RuntimeError, match="se terminó el tiempo"):
        act._emitir_sync("t", CUIT, factura(), "A", "A", "x", RESERVA, 170.0)
    assert (facturas(arca), len(libro.filas)) == ([] if cuando == "antes-de-emitir" else [1], 0)

    monkeypatch.setattr(arca, metodo, original)
    assert emitir(factura(), "de-nuevo")["cae"] == "CAE11-1"
    assert (facturas(arca), len(libro.filas)) == ([1], 1)


@pytest.mark.asyncio
async def test_f_la_activity_corta_antes_que_temporal(monkeypatch):
    monkeypatch.setattr(act, "time", type("T", (), {"monotonic": staticmethod(lambda: 1000.0)}))
    monkeypatch.setattr(act, "_emitir_sync", lambda *a: a[-1])
    env = ActivityEnvironment()
    env.info = type(env.info)(**{**env.info.__dict__, "start_to_close_timeout": timedelta(minutes=3)})
    assert await env.run(act.emitir_comprobante, "t", CUIT, {}, "k", "w", "", RESERVA) == 1171.0


@pytest.mark.asyncio
async def test_i_si_el_reintento_ya_no_tiene_certificado_tambien_la_encuentra(mundo):
    arca, _, cred = mundo
    intentos = []

    @activity.defn(name="emitir_comprobante")
    async def emision(*a) -> dict:
        r = await act.emitir_comprobante(*a)
        intentos.append(r)
        cred.valor = None
        raise RuntimeError("se cayó el proceso")
    e = await facturar(emision=emision)
    assert (e["estado"], len(intentos), facturas(arca)) == ("entregada", 1, [1])


@pytest.mark.asyncio
async def test_g_sin_documento_recuperada_en_su_misma_ejecucion_no_avisa(mundo):
    arca, libro, _ = mundo
    arca.perder = 1
    e = await facturar(sin_documento=True)
    assert (e["estado"], e["motivo_codigo"]) == ("entregada", None)
    assert (facturas(arca), len(libro.filas)) == ([1], 1)


@pytest.mark.asyncio
async def test_a_tambien_con_la_base_real(m):
    e = await facturar(m.cid, emision=se_corta_siempre())
    assert (e["estado"], e["resultado"]["cae"], e["motivo_codigo"]) == ("entregada", "CAE11-1", None)
    assert (e["resultado"]["id"], len(m.filas()), facturas(m.arca["prod"])) == (m.libro.listar(cuit=CUIT)[0]["id"], 1, [1])


def test_h_en_la_base_solo_encuentra_la_de_su_pedido_su_ambiente_y_su_cuit(m):
    m.emitir(factura(), "k", "prod")

    def buscar(clave="k", ambiente="prod", cuit=CUIT):
        return act._buscar_emision_registrada_sync(m.cid, cuit, factura(), clave,
                                                   {"nro": 1, "ambiente": ambiente})
    assert (buscar()["cae"], buscar()["duplicado"]) == ("CAE11-1", True)
    assert buscar(clave="otra") is None and buscar(ambiente="dev") is None
    with pytest.raises(ApplicationError):
        buscar(cuit="20222222223")
    m.fila_vieja(7, "SIN-SABER", clave="vieja")
    with pytest.raises(ApplicationError):
        buscar(clave="vieja")


def test_h_adversarial_otra_cuenta_no_la_encuentra(m, conn_de_tenant, tenant_b, monkeypatch):
    m.emitir(factura(), "k", "prod")
    monkeypatch.setattr(act, "_comprobante_store_factory",
                        lambda c: AfipComprobanteStore(conn_de_tenant(c), c))
    args = (CUIT, factura(), "k", {"nro": 1, "ambiente": "prod"})
    assert act._buscar_emision_registrada_sync(m.cid, *args)["cae"] == "CAE11-1"
    assert act._buscar_emision_registrada_sync(tenant_b, *args) is None

