"""E1.134: desestimar un presupuesto cierra su factura en borrador; el alta controla el documento."""
import asyncio
from types import SimpleNamespace

import pytest
import presupuesto_desestimar
import presupuestos_web
import tool_catalog
import web
from fastapi import HTTPException
from fastapi.testclient import TestClient

from afip_factura_workflow import MOTIVO_CODIGO_YA_EMITIDA
from cliente_store import DOC_DNI, ClienteDuplicado, ClienteStore
from presupuesto_desestimar import desestimar
from presupuesto_store import PresupuestoFacturado, PresupuestoStore
from test_cliente_store import tenants  # noqa: F401
from test_factura_en_duda import HOY, facturas, perder_y_caer
from test_presupuestos_web import _BODY, _app_real
from test_refacturar_presupuesto import alta, anular, con, cuentas, insertar_comprobante, libre, limpiar, m, tenant_a, tenant_b  # noqa: F401

SI = {"aceptado": True}


@pytest.mark.parametrize("aprobar_antes", [False, True])
def test_E1134_desestimar_cancela_el_borrador_y_ya_no_se_puede_emitir(libre, conn_de_tenant, aprobar_antes):  # noqa: F811
    async def guion(cli, pid, emitir, leer):
        if aprobar_antes:
            await cli.patch(f"/presupuestos/{pid}/estado", json={"estado": "aprobado"})
        fid = (await cli.post(f"/presupuestos/{pid}/facturar")).json()["factura_id"]
        for _ in range(2):
            r = await cli.patch(f"/presupuestos/{pid}/estado", json={"estado": "desestimado"})
            assert (r.status_code, r.json()["presupuesto"]["estado"]) == (200, "desestimado"), r.text
        with pytest.raises(Exception):
            await emitir(fid)
        assert facturas(libre.arca["prod"]) == []
    con(libre, conn_de_tenant, guion)


def test_E1134_con_factura_emitida_sigue_en_409(libre, conn_de_tenant):  # noqa: F811
    async def guion(cli, pid, emitir, leer):
        await emitir((await cli.post(f"/presupuestos/{pid}/facturar")).json()["factura_id"])
        r = await cli.patch(f"/presupuestos/{pid}/estado", json={"estado": "desestimado"})
        assert (r.status_code, (await leer())["estado"]) == (409, "aprobado")
    con(libre, conn_de_tenant, guion)


@pytest.fixture
def uno(conn_de_tenant, cuentas):  # noqa: F811
    s = PresupuestoStore(conn_de_tenant(cuentas[0]), cuentas[0])
    pid = alta(s)[0]["id"]
    s.marcar_factura(pid, f"presu-{pid}")
    return s, pid, cuentas


@pytest.mark.parametrize("hay_anulada", [False, True])
def test_E1134_cierra_el_borrador_que_no_llego_a_atarse(libre, conn_de_tenant, monkeypatch, hay_anulada):  # noqa: F811
    """«Facturar» abrió el borrador y se cortó antes de guardar cuál era."""
    async def guion(cli, pid, emitir, leer):
        if hay_anulada:
            await emitir((await cli.post(f"/presupuestos/{pid}/facturar")).json()["factura_id"])
            anular(libre, 1)
        atar = PresupuestoStore.marcar_factura
        fid = PresupuestoStore(conn_de_tenant(libre.cid), libre.cid).proxima_factura_id(pid)

        def cortar(*a):
            raise RuntimeError("corte")
        monkeypatch.setattr(PresupuestoStore, "marcar_factura", cortar)
        with pytest.raises(RuntimeError):
            await cli.post(f"/presupuestos/{pid}/facturar")
        monkeypatch.setattr(PresupuestoStore, "marcar_factura", atar)
        assert (await leer())["factura_id"] is None
        r = await cli.patch(f"/presupuestos/{pid}/estado", json={"estado": "desestimado"})
        assert r.status_code == 200, r.text
        with pytest.raises(Exception):
            await emitir(fid)
        assert facturas(libre.arca["prod"]) == ([1] if hay_anulada else [])
    con(libre, conn_de_tenant, guion)


def test_E1134_sin_respuesta_corta_y_no_cambia_nada(uno, monkeypatch):
    s, pid, (a, _) = uno
    monkeypatch.setattr(presupuesto_desestimar, "ESPERA_CANCELAR_SEG", 0.05)

    async def colgada(cid, fid):
        await asyncio.sleep(30)
    with pytest.raises(HTTPException) as e:
        asyncio.run(desestimar(s, colgada, a, pid))
    assert (e.value.status_code, s.detalle(pid)["estado"]) == (503, "pendiente")


@pytest.mark.parametrize("segunda, espera", [
    ({"aceptado": False, "motivo_codigo": MOTIVO_CODIGO_YA_EMITIDA}, PresupuestoFacturado),
    ({"aceptado": False, "motivo_codigo": "emision_sin_confirmar"}, PresupuestoFacturado),
    (HTTPException(503), HTTPException)])
def test_E1136_si_la_segunda_cancelacion_falla_se_avisa_y_repetir_lo_termina(uno, monkeypatch, segunda, espera):
    s, pid, (a, _) = uno
    anotados = []
    monkeypatch.setattr(presupuesto_desestimar, "log_error", lambda exc, **kw: anotados.append(kw["extra"]["residuo"]))
    respuestas = [SI, segunda]

    async def cancelar(cid, fid):
        r = respuestas.pop(0)
        if isinstance(r, Exception):
            raise r
        return r
    with pytest.raises(espera) as e:
        asyncio.run(desestimar(s, cancelar, a, pid))
    if espera is PresupuestoFacturado:
        assert (e.value.motivo, anotados) == (PresupuestoFacturado.YA_QUEDO, ["desestimado_y_emitiendo"])
    else:
        assert anotados == ["desestimado_y_sin_cerrar"]
    respuestas.append(SI)
    assert asyncio.run(desestimar(s, cancelar, a, pid))["estado"] == "desestimado"


def test_E1134_ya_no_tomado_y_con_factura_vigente_no_llama_a_cancelar(uno, conn_de_tenant):
    s, pid, (a, _) = uno
    s.cambiar_estado(pid, "desestimado")
    insertar_comprobante(conn_de_tenant, a, f"presu-{pid}", estado="emitida", nro=1)
    vistos = []
    no = {"aceptado": False, "motivo_codigo": MOTIVO_CODIGO_YA_EMITIDA}
    assert asyncio.run(desestimar(s, _cancelar(no, vistos), a, pid))["facturado"] is True
    assert vistos == []


def _cancelar(respuesta, vistos, al_llamar=lambda: None):
    async def cancelar(cid, fid):
        vistos.append((cid, fid))
        al_llamar()
        if isinstance(respuesta, Exception):
            raise respuesta
        return respuesta
    return cancelar


def test_E1134_emitiendose_no_se_desestima(uno):
    s, pid, (a, _) = uno
    no = {"aceptado": False, "motivo_codigo": MOTIVO_CODIGO_YA_EMITIDA}
    with pytest.raises(PresupuestoFacturado):
        asyncio.run(desestimar(s, _cancelar(no, []), a, pid))
    assert s.detalle(pid)["estado"] == "pendiente"


def test_E1134_si_no_se_pudo_cancelar_no_cambia_nada(uno):
    s, pid, (a, _) = uno
    with pytest.raises(HTTPException):
        asyncio.run(desestimar(s, _cancelar(HTTPException(503), []), a, pid))
    assert s.detalle(pid)["estado"] == "pendiente"


@pytest.mark.parametrize("respuesta", [SI, HTTPException(404),
                                       {"aceptado": False, "motivo_codigo": "rechazo_afip"}])
def test_E1134_borrador_cerrado_o_que_no_existe_no_traba(uno, respuesta):
    s, pid, (a, _) = uno
    assert asyncio.run(desestimar(s, _cancelar(respuesta, []), a, pid))["estado"] == "desestimado"


def test_E1134_borrador_abierto_en_el_medio_tambien_se_cierra(uno):
    s, pid, (a, _) = uno
    vistos = []
    cancelar = _cancelar(SI, vistos, lambda: s.marcar_factura(pid, f"presu-{pid}-r7"))
    asyncio.run(desestimar(s, cancelar, a, pid))
    assert vistos == [(a, f"presu-{pid}"), (a, f"presu-{pid}-r7")]


def test_E1134_adversarial_otra_cuenta_no_cancela_nada(uno, conn_de_tenant):
    _, pid, (_, b) = uno
    vistos = []
    assert asyncio.run(desestimar(PresupuestoStore(conn_de_tenant(b), b), _cancelar(SI, vistos), b, pid)) is None
    assert vistos == []


@pytest.mark.parametrize("tipo, numero, codigo", [
    (96, "123456", 400), (96, "0123456", 400), (80, "30-71234", 400), (86, "123", 400),
    (96, "30.111.222", 201), (96, "01234567", 201), (80, "30-71234567-8", 201),
    (96, "", 201), (99, "", 201), (99, "123", 201), (None, "123", 201), (None, None, 201)])
def test_E1134_el_alta_rechaza_un_documento_imposible(conn_de_tenant, cuentas, tipo, numero, codigo):  # noqa: F811
    a, _ = cuentas
    cli = TestClient(_app_real(conn_de_tenant, a))
    r = cli.post("/presupuestos", json={**_BODY, "receptor": {"nombre": "Ana", "doc_tipo": tipo, "doc_nro": numero}})
    assert r.status_code == codigo, r.text
    assert cli.get("/presupuestos").json()["total"] == (codigo == 201)
    if codigo == 400:
        assert "dígitos" in r.json()["detail"]


def test_E1134_alta_de_cliente_repetida_vacio_vale_como_ausente(conn_de_tenant, tenants):  # noqa: F811
    a, _ = tenants
    s = ClienteStore(conn_de_tenant(a), a)
    base = {"nombre": "Ana", "doc_tipo": DOC_DNI, "doc_nro": "30111222"}
    previo = s.crear_idem(idem_key="k", **base)
    vacios = {"domicilio": "", "email": None, "telefono": "", "notas": None, "condicion_iva": None}
    assert s.crear_idem(idem_key="k", **base, **vacios)["id"] == previo["id"]
    assert s.listar()[1] == 1
    with pytest.raises(ClienteDuplicado):
        s.crear_idem(idem_key="k", **base, telefono="1")


@pytest.mark.parametrize("respuesta, estado, fin, dice", [
    (SI, "ok", "desestimado", None),
    ({"aceptado": False, "motivo_codigo": MOTIVO_CODIGO_YA_EMITIDA}, "ok", "pendiente", PresupuestoFacturado.MOTIVO),
    ({"aceptado": False, "motivo_codigo": "emision_sin_confirmar"}, "ok", "pendiente", PresupuestoFacturado.EN_DUDA),
    (HTTPException(503), "error", "pendiente", None)])
def test_E1134_por_el_chat_tambien(uno, respuesta, estado, fin, dice):
    s, pid, (a, _) = uno
    vistos = []
    ex = tool_catalog.make_tool_executor(None, now_iso_provider=lambda: "2026-07-22T10:00:00",
                                         presupuesto_store_factory=lambda cid: s,
                                         cancelar_factura_dictado=_cancelar(respuesta, vistos))
    r = ex("marcar_presupuesto", {"estado": "desestimado"}, SimpleNamespace(cliente_id=a), confirmed=False, idem_key="k")
    assert (r.status, s.detalle(pid)["estado"]) == (estado, fin), r
    assert vistos[0] == (a, f"presu-{pid}")
    assert r.is_write is (fin == "desestimado")
    if dice:
        assert r.observation["result"] == dice


@pytest.mark.parametrize("falla, se_anota", [(HTTPException(404), False), (HTTPException(503), True),
                                            (RuntimeError("corte"), True)])
def test_E1134_compensar_un_borrador_ya_cerrado_no_se_anota(conn_de_tenant, cuentas, monkeypatch, falla, se_anota):  # noqa: F811
    """«Facturar» pierde contra un desestimar: si el otro pedido ya cerró el borrador (404), no queda residuo."""
    a, _ = cuentas
    store = PresupuestoStore(conn_de_tenant(a), a)
    anotados = []
    monkeypatch.setattr(presupuestos_web, "log_error", lambda exc, **kw: anotados.append(kw["extra"]["residuo"]))

    def abrir(cliente_id, cuit, factura_id, contenido):
        store.cambiar_estado(pid, "desestimado")
        return True

    def signal(*a):
        raise falla
    cli = TestClient(_app_real(conn_de_tenant, a, abrir_borrador=abrir, signal_factura=signal))
    pid = cli.post("/presupuestos", json=_BODY).json()["presupuesto"]["id"]
    r = cli.post(f"/presupuestos/{pid}/facturar")
    assert (r.status_code, store.detalle(pid)["factura_id"]) == (409, None), r.text
    assert anotados == (["compensacion_fallida"] if se_anota else [])


@pytest.mark.parametrize("codigo", ["emision_sin_confirmar", "comprobante_por_revisar"])
def test_E1136_con_la_factura_en_duda_no_se_marca_y_se_dice_que_hacer(uno, codigo):
    s, pid, (a, _) = uno
    duda = _cancelar({"aceptado": False, "motivo_codigo": codigo}, [])
    with pytest.raises(PresupuestoFacturado) as e:
        asyncio.run(desestimar(s, duda, a, pid))
    assert (e.value.motivo, s.detalle(pid)["estado"]) == (PresupuestoFacturado.EN_DUDA, "pendiente")
    s.cambiar_estado(pid, "desestimado")
    assert asyncio.run(desestimar(s, duda, a, pid))["estado"] == "desestimado"      # repetir no es un conflicto


def test_E1136_repetir_mientras_se_emite_no_contesta_que_salio_bien(uno):
    s, pid, (a, _) = uno
    s.cambiar_estado(pid, "desestimado")
    with pytest.raises(PresupuestoFacturado) as e:
        asyncio.run(desestimar(s, _cancelar({"aceptado": False, "motivo_codigo": MOTIVO_CODIGO_YA_EMITIDA}, []), a, pid))
    assert e.value.motivo == PresupuestoFacturado.YA_QUEDO


@pytest.mark.parametrize("en_el_medio", ["nada", "arca_sigue_caida", "arca_rechaza", "se_corta_al_emitir"])
def test_E1136_continuar_una_en_duda_corregida_a_mano_no_emite_otra(libre, conn_de_tenant, en_el_medio):  # noqa: F811
    temporal = {}

    async def guion(cli, pid, emitir, leer):
        arca = libre.arca["prod"]

        async def abrir():
            fid = (await cli.post(f"/presupuestos/{pid}/facturar")).json()["factura_id"]
            h = temporal["c"].get_workflow_handle(web._wf_id_factura(libre.cid, fid))
            while not (e := await h.query("estado"))["contexto_cargado"]:
                await asyncio.sleep(0.05)
            return fid, h, e
        fid, h, antes = await abrir()
        await h.signal("cargar_datos_venta", {"fecha": HOY.isoformat(), "concepto": 1, "condicion_venta": "contado"})
        await h.signal("agregar_item", {**antes["items"][0], "precio_unitario": "777", "codigo": "COD-9"})
        await h.signal("cargar_cliente", {**antes["receptor"], "nombre": "Ana", "tipo_doc": 96, "nro_doc": "30111222"})
        corregida = await h.query("estado")
        assert corregida["total"] != antes["total"] and corregida["receptor"] != antes["receptor"]
        levantar = perder_y_caer(arca)
        if en_el_medio == "se_corta_al_emitir":
            await h.signal("confirmar", corregida["token_confirmacion"])
            while not arca.caida:
                await asyncio.sleep(0.05)
            await h.terminate()
        else:
            assert (await emitir(fid))["motivo_codigo"] == "emision_sin_confirmar"
        if en_el_medio in ("arca_sigue_caida", "arca_rechaza"):
            sano = arca.getLastVoucher

            def rechaza(*a):
                raise Exception("(11002) El punto de venta no está habilitado")
            if en_el_medio == "arca_rechaza":
                arca.getLastVoucher = rechaza
            fid, h, _ = await abrir()
            await h.signal("cargar_datos_venta", {"fecha": HOY.isoformat(), "concepto": 1, "condicion_venta": "contado"})
            while not (e := await h.query("estado"))["token_confirmacion"]:
                await asyncio.sleep(0.05)
            await h.signal("confirmar", e["token_confirmacion"])
            while not (e := await h.query("estado"))["intentos_sin_salir"]:
                await asyncio.sleep(0.05)
            assert e["estado"] == "esperando_confirmacion" and e["aviso_no_salio"]
            arca.getLastVoucher = sano
        levantar()
        fid, _, abierta = await abrir()
        assert (abierta["total"], abierta["receptor"]) == (corregida["total"], corregida["receptor"])
        assert abierta["items"][0]["codigo"] == "COD-9"
        await emitir(fid)
        assert (facturas(arca), (await leer())["facturado"]) == ([1], True)
    real = web.make_cancelar_factura
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(web, "make_cancelar_factura", lambda c: temporal.setdefault("c", c) and real(c))
        con(libre, conn_de_tenant, guion)


@pytest.mark.parametrize("previo, sigue", [
    ({"estado": "cancelada", "motivo_codigo": None}, False),
    ({"estado": "cancelada", "motivo_codigo": "dictado_vencido"}, True),
    ({"estado": "rechazada", "motivo_codigo": "rechazo_afip"}, False),
    ({"estado": "rechazada", "motivo_codigo": "comprobante_por_revisar"}, True),
    ({"estado": "rechazada", "motivo_codigo": "emision_sin_confirmar", "items": []}, False),
    ({"estado": "rechazada", "motivo_codigo": "emision_sin_confirmar", "receptor": None}, False)])
def test_E1136_cuando_se_sigue_con_lo_que_tenia_la_anterior(previo, sigue):
    assert presupuestos_web._sigue_con_lo_que_tenia({"items": [{}], "receptor": {"nombre": "Ana"}, **previo}) is sigue


@pytest.mark.parametrize("salio", [True, False])
def test_E1136_de_la_duda_se_sale(libre, conn_de_tenant, salio):  # noqa: F811
    """Con ARCA de verdad en duda: si salió, «Facturar» la recupera; si no, se cancela y ahí sí se marca."""
    async def guion(cli, pid, emitir, leer):
        arca = libre.arca["prod"]
        fid = (await cli.post(f"/presupuestos/{pid}/facturar")).json()["factura_id"]
        if salio:
            levantar = perder_y_caer(arca)
        else:
            original = arca.createVoucher

            def caer(data):
                arca.caida = 99
                raise Exception("read timeout")
            arca.createVoucher = caer

            def levantar():
                arca.createVoucher, arca.caida = original, 0
        assert (await emitir(fid))["motivo_codigo"] == "emision_sin_confirmar"
        levantar()
        r = await cli.patch(f"/presupuestos/{pid}/estado", json={"estado": "desestimado"})
        assert (r.status_code, (await leer())["estado"]) == (409, "aprobado")
        assert r.json()["detail"]["mensaje"] == PresupuestoFacturado.EN_DUDA

        fid = (await cli.post(f"/presupuestos/{pid}/facturar")).json()["factura_id"]
        if salio:
            await emitir(fid)
            assert (facturas(arca), (await leer())["facturado"]) == ([1], True)
        else:
            assert (await cli.patch(f"/presupuestos/{pid}/estado", json={"estado": "desestimado"})).status_code == 200
            assert (facturas(arca), (await leer())["estado"]) == ([], "desestimado")
    con(libre, conn_de_tenant, guion)
