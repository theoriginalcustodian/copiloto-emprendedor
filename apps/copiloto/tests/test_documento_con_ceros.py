"""E1.126: la ficha y el chat no aceptan como DNI un número que la factura rechaza por los ceros de adelante."""
from __future__ import annotations

import pytest

from cliente_store import DOC_CUIT, DOC_DNI, documento_incoherente, inferir_doc_tipo
from test_clientes_web import _app
from tool_catalog import _run_registrar_cliente, _run_registrar_presupuesto

CORTOS = ["0999999", "00999999", "0000000"]


@pytest.mark.parametrize("numero", CORTOS)
def test_un_dni_corto_sin_los_ceros_no_es_dni(numero):
    assert inferir_doc_tipo(numero) is None
    assert "DNI" in documento_incoherente(DOC_DNI, numero)


@pytest.mark.parametrize("numero", ["1234567", "01234567", "12345678"])
def test_CONTROL_los_dni_validos_siguen_valiendo(numero):
    assert inferir_doc_tipo(numero) == DOC_DNI
    assert documento_incoherente(DOC_DNI, numero) is None


@pytest.mark.parametrize("numero", ["00000123456", "00999999999"])
def test_al_cuit_no_se_le_sacan_los_ceros(numero):
    assert inferir_doc_tipo(numero) == DOC_CUIT
    assert documento_incoherente(DOC_CUIT, numero) is None


@pytest.mark.parametrize("tipo", [{}, {"doc_tipo": DOC_DNI}])
@pytest.mark.parametrize("numero, quedan", [("0999999", 6), ("00999999", 6)])
def test_la_ficha_los_rechaza_diciendo_el_motivo(tipo, numero, quedan):
    cli, bucket = _app()
    r = cli.post("/clientes", json={"nombre": "Los Tilos", "doc_nro": numero, **tipo})
    assert r.status_code == 400
    assert r.json()["detail"] == (f"un DNI tiene 7 o 8 dígitos y ese número, sin los ceros de adelante, "
                                  f"tiene {quedan}")
    assert not bucket.get("cid-A")


def test_corregir_otro_dato_de_quien_ya_lo_tiene_guardado_sigue_andando():
    cli, bucket = _app()
    from test_clientes_web import _FakeClienteStore
    viejo = _FakeClienteStore(bucket, "cid-A").sembrar("Los Tilos", doc_tipo=DOC_DNI, doc_nro="0999999")
    r = cli.post(f"/clientes/{viejo['id']}", json={"telefono": "1155554444"})
    assert r.status_code == 200, r.text
    assert r.json()["telefono"] == "1155554444" and r.json()["doc_nro"] == "0999999"


@pytest.mark.parametrize("dicho", [None, "DNI"])
@pytest.mark.parametrize("numero", ["0999999", "00999999"])
def test_por_el_chat_no_queda_como_dni(numero, dicho):
    cliente = _run_registrar_cliente({"nombre": "Los Tilos", "doc_nro": numero, "tipo_doc": dicho}, None, "k1")
    presupuesto = _run_registrar_presupuesto(
        {"concepto": "Pintura", "cliente_nombre": "Los Tilos", "cliente_documento": numero,
         "cliente_tipo_doc": dicho, "items": [{"descripcion": "Pintura", "precio_unitario": "10"}]}, None, "k2")
    assert cliente.artifact.data["doc_tipo"] is None
    assert presupuesto.artifact.data["receptor"]["doc_tipo"] is None


@pytest.mark.parametrize("numero, motivo", [
    ("0999999", "un DNI tiene 7 o 8 dígitos y ese número, sin los ceros de adelante, tiene 6"),
    ("001234567", "un DNI tiene 7 o 8 dígitos y ese número tiene 9"),
])
def test_el_aviso_del_chat_dice_el_mismo_motivo_que_la_ficha(numero, motivo):
    cliente = _run_registrar_cliente({"nombre": "Los Tilos", "doc_nro": numero}, None, "k1")
    presupuesto = _run_registrar_presupuesto(
        {"concepto": "Pintura", "cliente_nombre": "Los Tilos", "cliente_documento": numero,
         "items": [{"descripcion": "Pintura", "precio_unitario": "10"}]}, None, "k2")
    for res in (cliente, presupuesto):
        assert motivo in res.observation["result"]


def test_un_numero_de_nueve_digitos_no_entra_en_la_ficha_ni_queda_como_dni_en_el_chat():
    cli, bucket = _app()
    assert cli.post("/clientes", json={"nombre": "Los Tilos", "doc_nro": "001234567"}).status_code == 400
    cliente = _run_registrar_cliente({"nombre": "Los Tilos", "doc_nro": "001234567"}, None, "k1")
    assert cliente.artifact.data["doc_tipo"] is None and not bucket.get("cid-A")

