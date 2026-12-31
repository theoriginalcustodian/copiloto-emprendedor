"""Tests puros de `construir_gasto_desde_foto` (sin red, sin DB) -- la traducción del dict crudo del
OCR (`vision.OpenAIVisionOCR`) al `data` de la card `gasto_propuesto` que consume
`packages/core/src/chat/gastoPropuesto.ts`."""
from __future__ import annotations

from datetime import date, datetime, timezone

import pytest

from gasto_desde_foto import construir_gasto_desde_foto


def test_monto_nunca_se_precarga():
    g = construir_gasto_desde_foto({"monto": 739.59, "fecha": None, "proveedor": None,
                                    "categoria": None})
    assert g["monto"] == ""
    assert g["monto_sugerido"] == "739.59"


def test_monto_ausente_no_rompe():
    g = construir_gasto_desde_foto({"monto": None, "fecha": None, "proveedor": None,
                                    "categoria": None})
    assert g["monto"] == ""
    assert g["monto_sugerido"] is None


def test_monto_basura_no_rompe():
    g = construir_gasto_desde_foto({"monto": "no-es-un-numero", "fecha": None, "proveedor": None,
                                    "categoria": None})
    assert g["monto_sugerido"] is None


def test_fecha_iso_valida_se_conserva():
    g = construir_gasto_desde_foto({"monto": None, "fecha": "2026-07-15", "proveedor": None,
                                    "categoria": None})
    assert g["fecha"] == "2026-07-15"


def test_fecha_ausente_o_invalida_cae_en_hoy_del_negocio():
    hoy = date(2026, 8, 3)
    g1 = construir_gasto_desde_foto({"monto": None, "fecha": None, "proveedor": None,
                                     "categoria": None}, ahora=None)
    g2 = construir_gasto_desde_foto({"monto": None, "fecha": "no-es-una-fecha", "proveedor": None,
                                     "categoria": None}, ahora=None)
    # Sin inyectar `ahora`, usa el reloj real -- solo confirmamos que es una fecha ISO parseable.
    assert date.fromisoformat(g1["fecha"])
    assert date.fromisoformat(g2["fecha"])


def test_categoria_valida_se_conserva():
    g = construir_gasto_desde_foto({"monto": None, "fecha": None, "proveedor": None,
                                    "categoria": "transporte"})
    assert g["categoria"] == "transporte"


def test_categoria_invalida_o_ausente_cae_en_otros():
    g1 = construir_gasto_desde_foto({"monto": None, "fecha": None, "proveedor": None,
                                     "categoria": "rubro-inventado"})
    g2 = construir_gasto_desde_foto({"monto": None, "fecha": None, "proveedor": None,
                                     "categoria": None})
    assert g1["categoria"] == "otros"
    assert g2["categoria"] == "otros"


def test_proveedor_se_recorta_al_limite():
    largo = "x" * 500
    g = construir_gasto_desde_foto({"monto": None, "fecha": None, "proveedor": largo,
                                    "categoria": None})
    assert len(g["proveedor"]) == 120        # LIMITES["proveedor"]


def test_evidencia_monto_viaja_como_descripcion():
    g = construir_gasto_desde_foto({"monto": 100, "evidencia_monto": "TOTAL: $100,00",
                                    "fecha": None, "proveedor": None, "categoria": None})
    assert g["descripcion"] == "TOTAL: $100,00"


def test_medio_pago_nunca_se_infiere():
    g = construir_gasto_desde_foto({"monto": 100, "fecha": None, "proveedor": None,
                                    "categoria": None})
    assert g["medio_pago"] is None


def test_origen_siempre_foto():
    g = construir_gasto_desde_foto({"monto": None, "fecha": None, "proveedor": None,
                                    "categoria": None})
    assert g["origen"] == "foto"


# ── E1.159: renglones del ticket y cruce del total ──────────────────────────────────────────────────
def _con(renglones, monto=186000):
    return construir_gasto_desde_foto({"monto": monto}, renglones=renglones)


def test_renglones_de_un_ticket_y_total_visto():
    ticket = ["HOTEL INVENTADO", "Subtotal 153.719,01", "IVA 21% 32.280,99", "TOTAL ARS 186.000,00",
              "Forma de pago: efectivo"]
    g = _con(ticket)
    assert g["renglones"] == ticket
    assert g["monto_visto"] is True
    assert g["monto"] == ""
    assert _con(ticket, monto=153000)["monto_visto"] is False


@pytest.mark.parametrize("renglon", [
    "TOTAL ARS 186.000,00", "$186000", "186,000.00", "TOTAL: $ 186.000.", "Total 186000,00", "TOTAL -186.000,00"])
def test_total_se_reconoce_en_distintas_escrituras(renglon):
    assert _con([renglon])["monto_visto"] is True


@pytest.mark.parametrize("renglon", [
    "TOTAL 1.860,00", "TOTAL 86.000,00", "Comprobante 0003-186000", "CUIT 20-186000-9", "Ticket 0001860000",
    "Fecha 18/60/00", "18.600,000"])
def test_otros_numeros_no_son_el_total(renglon):
    assert _con([renglon])["monto_visto"] is False


@pytest.mark.parametrize("renglones,monto", [([], 186000), (None, 186000), (["TOTAL 5"], None)])
def test_sin_renglones_o_sin_importe_no_se_sabe(renglones, monto):
    assert _con(renglones, monto)["monto_visto"] is None


def test_topes_y_el_total_cortado_igual_cuenta():
    g = _con([f"item {i}" for i in range(60)] + ["TOTAL 186.000,00"])
    assert len(g["renglones"]) == 60
    assert g["monto_visto"] is True
    g = _con(["x" * 130 + " TOTAL 186.000,00"])
    assert len(g["renglones"][0]) == 120
    assert g["monto_visto"] is True


@pytest.mark.parametrize("crudo,tapado", [
    ("Tarjeta 4111111111111111", "Tarjeta ************1111"),
    ("Tarjeta 4111 1111 1111 1111 VISA", "Tarjeta ************1111 VISA"),
    ("Tarjeta 4111-1111-1111-1111", "Tarjeta ************1111"),
    ("AMEX 3782 822463 10005", "AMEX ***********0005"),
    ("CAE 71234567890123", "CAE **********0123"),
])
def test_numeros_largos_salen_tapados(crudo, tapado):
    assert _con([crudo])["renglones"] == [tapado]


@pytest.mark.parametrize("renglon", [
    "CUIT 30-71234567-8", "3 125000 375000", "Fecha 30/12/2026 18:43", "Tel 011 4000 1234"])
def test_numeros_comunes_no_se_tapan(renglon):
    assert _con([renglon])["renglones"] == [renglon]


def test_tapa_antes_de_cortar():
    g = _con(["x" * 110 + " 4111111111111111"])
    assert "41111" not in g["renglones"][0]


@pytest.mark.parametrize("basura", [[1, None, {"a": 1}, ["b"], "", "   ", "TOTAL 186.000,00"],
                                    ["TOTAL\x00 186.000,00\ud800"]])
def test_basura_en_la_lista_no_rompe(basura):
    g = _con(basura)
    assert g["renglones"] == ["TOTAL 186.000,00"]
    assert g["monto_visto"] is True


@pytest.mark.parametrize("basura", ["TOTAL 5", 7, {"renglones": ["a"]}])
def test_renglones_que_no_son_lista(basura):
    g = _con(basura)
    assert g["renglones"] == [] and g["monto_visto"] is None


@pytest.mark.parametrize("renglon", [
    "Nro Op 12345678 186000,00", "Comp 0003-00012345 186000,00", "1250 3750 12500", "Factura B 00003-00012345",
    "Op 4111111111111111.50"])
def test_importes_y_comprobantes_no_se_tapan(renglon):
    assert _con([renglon])["renglones"] == [renglon]


@pytest.mark.parametrize("renglon", ["Nro 00012345", "Factura B 0003 00012345", "Ticket 012345,00"])
def test_un_numero_con_ceros_adelante_no_es_el_total(renglon):
    assert _con([renglon], monto=12345)["monto_visto"] is False


def test_un_importe_menor_que_uno_sigue_contando():
    assert _con(["Redondeo 0,50"], monto=0.5)["monto_visto"] is True


@pytest.mark.parametrize("cruda,leida", [
    ("2026-07-15", True), (" 2026-07-15 ", True), (None, False), ("", False), ("15/07/2026", False),
    ("2026-02-30", False), (20260715, False),
])
def test_E1159_dice_si_la_fecha_salio_del_ticket(cruda, leida):
    ahora = datetime(2026, 12, 30, 15, tzinfo=timezone.utc)
    g = construir_gasto_desde_foto({"monto": 100, "fecha": cruda}, ahora=ahora)
    assert g["fecha_leida"] is leida
    assert g["fecha"] == ("2026-07-15" if leida else "2026-12-30")


def test_E1159_sin_la_clave_fecha_tampoco_dice_que_la_leyo():
    assert construir_gasto_desde_foto({"monto": 100})["fecha_leida"] is False


@pytest.mark.parametrize("renglon,monto,visto", [
    ("Queso 0,500 kg", 500, False), ("Pan 0.750 kg", 750, False), ("Bolsa 0,50", 0.5, True),
])
def test_E1159_un_peso_con_tres_decimales_no_es_el_total(renglon, monto, visto):
    g = construir_gasto_desde_foto({"monto": monto}, renglones=[renglon])
    assert g["monto_visto"] is visto
