"""E1.39. Gastos, cobros y catálogo: un monto es finito, tiene un máximo y se guarda a centavos."""
import os
import uuid
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from afip_web import create_afip_app
from cobro_store import CobroStore
from concepto_store import ConceptoStore
from gasto_desde_foto import construir_gasto_desde_foto
from gasto_store import GastoStore
from gastos_web import create_gastos_app
from presupuestos_web import create_presupuestos_app
from tool_catalog import (_borrador_desde_dictado, _monto_dictado, _run_marcar_factura_cobrada,
                          _run_registrar_presupuesto)
from trabajo_store import TrabajoStore

necesita_pg = pytest.mark.skipif(not os.environ.get("DATABASE_URL"), reason="requiere Postgres (DATABASE_URL)")
MALOS = ["1e30", "1000000000000", "NaN", "Infinity", "abc", "0.001", "0.004", "0", "-1"]


@pytest.fixture
def base(conn_de_tenant):
    cid = str(uuid.uuid4())
    cf = conn_de_tenant(cid)
    yield cid, cf
    conn = cf()
    with conn, conn.cursor() as cur:
        for tabla in ("copiloto_gastos", "copiloto_cobros", "copiloto_conceptos", "copiloto_eventos",
                      "afip_comprobantes"):
            cur.execute(f"DELETE FROM uc_factory.{tabla} WHERE cliente_id = %s", (cid,))
    conn.close()


def _clientes(cid, cf):
    """Las rutas reales de gastos, ingresos y catálogo, sobre la base de la prueba."""
    def quien():
        return cid
    gastos = create_gastos_app(require_tenant=quien, gasto_store_factory=lambda c: GastoStore(cf, c),
                               trabajo_store_factory=lambda c: TrabajoStore(cf, c))
    ingresos = create_afip_app(require_tenant=quien, perfil_store_factory=None, cred_store_factory=None,
                               handoff_factory=None, start_onboarding=None, comprobante_store_factory=None,
                               cobro_store_factory=lambda c: CobroStore(cf, c))
    conceptos = create_presupuestos_app(require_tenant=quien, perfil_negocio_store_factory=None,
                                        presupuesto_store_factory=None,
                                        concepto_store_factory=lambda c: ConceptoStore(cf, c))
    return [TestClient(a, raise_server_exceptions=False) for a in (gastos, ingresos, conceptos)]


def _guardados(cid, cf, tabla):
    conn = cf()
    with conn, conn.cursor() as cur:
        cur.execute(f"SELECT count(*) FROM uc_factory.{tabla} WHERE cliente_id = %s", (cid,))
        total = cur.fetchone()[0]
    conn.close()
    return total


def _gasto(monto):
    return {"monto": monto, "categoria": "otros", "origen": "manual"}


@necesita_pg
@pytest.mark.parametrize("monto", MALOS)
def test_un_monto_malo_da_400_y_no_guarda_nada(base, monto):
    gastos, ingresos, _ = _clientes(*base)

    assert gastos.post("/gastos", json=_gasto(monto)).status_code == 400
    assert ingresos.post("/ingresos", json={"monto": monto}).status_code == 400

    assert _guardados(*base, "copiloto_gastos") == 0
    assert _guardados(*base, "copiloto_cobros") == 0


@necesita_pg
@pytest.mark.parametrize("monto", MALOS)
def test_corregir_un_gasto_con_un_monto_malo_lo_deja_como_estaba(base, monto):
    gastos = _clientes(*base)[0]
    bueno = gastos.post("/gastos", json=_gasto("10")).json()

    assert gastos.patch(f"/gastos/{bueno['id']}", json={"monto": monto}).status_code == 400

    assert gastos.get(f"/gastos/{bueno['id']}").json()["monto"] == "10.00"


@necesita_pg
@pytest.mark.parametrize("precio", ["1e30", "1000000000000", "NaN", "Infinity", "abc", "-1"])
def test_un_precio_de_catalogo_malo_da_400_y_no_guarda(base, precio):
    conceptos = _clientes(*base)[2]

    respuesta = conceptos.post("/conceptos", json={"nombre": "x", "precio_referencia": precio})

    assert respuesta.status_code == 400
    assert _guardados(*base, "copiloto_conceptos") == 0


@necesita_pg
def test_se_guarda_a_centavos_y_el_total_es_la_suma_de_lo_que_se_ve(base):
    gastos = _clientes(*base)[0]

    vistos = [gastos.post("/gastos", json=_gasto(m)).json()["monto"]
              for m in ("0.005", "0.014", "999999999999.99")]

    assert vistos == ["0.01", "0.01", "999999999999.99"]
    assert gastos.get("/gastos/resumen").json()["total"] == "1000000000000.01"


def test_un_monto_dictado_que_pasa_el_maximo_no_se_toma():
    assert _monto_dictado("1.000.000.000.000") is None
    assert str(_monto_dictado("999.999.999.999,99")) == "999999999999.99"


@pytest.mark.parametrize("leido", ["1e30", "NaN", "Infinity"])
def test_una_foto_con_un_monto_imposible_no_sugiere_nada(leido):
    foto = construir_gasto_desde_foto({"monto": leido, "fecha": None, "proveedor": None})

    assert foto["monto_sugerido"] is None


@pytest.mark.parametrize("dictada, queda", [("1.000.001", "1.00"), ("1.000.000", "1000000.00")])
def test_la_cantidad_dictada_de_un_presupuesto_tiene_maximo(dictada, queda):
    pedido = {"concepto": "obra", "cliente_nombre": "Ana", "items": [{"descripcion": "x", "cantidad": dictada}]}

    resultado = _run_registrar_presupuesto(pedido, None, "k")

    assert resultado.artifact.data["items"][0]["cantidad"] == queda


@pytest.mark.parametrize("dictada, queda", [("1.000.001", 1), ("1.000.000", 1000000)])
def test_la_cantidad_dictada_de_una_factura_tiene_maximo(dictada, queda):
    pedido = {"items": [{"descripcion": "x", "cantidad": dictada, "precio_unitario": "10"}]}

    borrador = _borrador_desde_dictado(pedido, lambda: "2026-12-24T12:00:00-03:00")

    assert borrador.items[0].cantidad == queda


def _factura_impaga(cid, cf):
    conn = cf()
    with conn, conn.cursor() as cur:
        cur.execute("""INSERT INTO uc_factory.afip_comprobantes
                       (cliente_id, cuit, tipo_cbte, punto_venta, nro, cae, fecha_emision, total,
                        estado, receptor_nombre)
                       VALUES (%s, '20111111112', 6, 1, 11, 'CAE-TEST', CURRENT_DATE, 70000, 'emitida', 'Ana')""",
                    (cid,))
    conn.close()


def _me_pagaron(cid, cf, **monto):
    return _run_marcar_factura_cobrada(dict(monto), SimpleNamespace(cliente_id=cid), str(uuid.uuid4()),
                                       lambda: "2026-12-24T12:00:00-03:00", lambda c: CobroStore(cf, c))


@necesita_pg
@pytest.mark.parametrize("monto", ["9999999999999", "abc", "-5", "0", 0])
def test_un_cobro_dictado_que_no_se_entiende_no_cobra_nada_y_vuelve_a_preguntar(base, monto):
    _factura_impaga(*base)

    resultado = _me_pagaron(*base, monto=monto)

    assert not resultado.is_write
    assert "monto" in resultado.observation["result"]
    assert _guardados(*base, "copiloto_cobros") == 0


@necesita_pg
@pytest.mark.parametrize("sin_monto", [{}, {"monto": None}, {"monto": " "}])
def test_un_cobro_dictado_sin_monto_sigue_cobrando_el_saldo(base, sin_monto):
    _factura_impaga(*base)

    resultado = _me_pagaron(*base, **sin_monto)

    assert resultado.observation["cobro"]["monto"] == "70000.00"


@necesita_pg
@pytest.mark.parametrize("nuevo, queda", [("100", "100.00"), (None, None)])
def test_un_precio_ya_guardado_por_encima_del_maximo_se_corrige_y_se_borra(base, nuevo, queda):
    cid, cf = base
    conceptos = _clientes(cid, cf)[2]
    creado = conceptos.post("/conceptos", json={"nombre": "obra", "precio_referencia": "1"}).json()
    conn = cf()
    with conn, conn.cursor() as cur:
        cur.execute("UPDATE uc_factory.copiloto_conceptos SET precio_referencia = 1000000000000 "
                    "WHERE cliente_id = %s", (cid,))
    conn.close()

    respuesta = conceptos.patch(f"/conceptos/{creado['concepto']['id']}", json={"precio_referencia": nuevo})

    assert respuesta.status_code == 200
    assert respuesta.json()["concepto"]["precio_referencia"] == queda
