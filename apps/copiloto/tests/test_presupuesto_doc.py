"""El texto del documento que recibe el cliente (E1.106): importes y cantidades como se escriben acá."""
from __future__ import annotations

from presupuesto_doc import markdown_del_presupuesto


def _item(descripcion, cantidad, precio):
    return {"descripcion": descripcion, "cantidad": cantidad, "precio_unitario": precio}


def _presupuesto(**kw):
    return {"numero": 7, "concepto": "Obra", "receptor": {"nombre": "Ana", "doc_nro": "30111222"},
            "items": [], "total": "0.00", "moneda": "ARS", **kw}


def test_el_documento_entero_con_importes_y_cantidades():
    doc = markdown_del_presupuesto(
        _presupuesto(items=[_item("Mano de obra", "2.00", "11500.00"), _item("Caño", "1.50", "999.50"),
                            _item("Tornillos", "11500.00", "1.00"), _item("Azafrán", "1.125", "1000.00"),
                            _item("Sello", "3.00", "10.125"), _item("Raro", "dos", "a convenir")],
                     total="1234567.80"),
        perfil_negocio={"nombre_comercial": "Pérez", "horario_atencion": "de 9 a 18"})
    assert doc == "\n".join([
        "# Pérez",
        "## Presupuesto N° 7",
        "",
        "**Concepto:** Obra",
        "**Cliente:** Ana",
        "**Documento:** 30111222",
        "",
        "### Detalle",
        "- Mano de obra — 2 × $11.500,00 = $23.000,00",
        "- Caño — 1,5 × $999,50 = $1.499,25",
        "- Tornillos — 11.500 × $1,00 = $11.500,00",
        "- Azafrán — 1,125 × $1.000,00 = $1.125,00",
        "- Sello — 3 × $10,125 = $30,38",
        "- Raro — dos × a convenir = ",
        "",
        "### Total: $1.234.567,80",
        "",
        "_Horario de atención: de 9 a 18_"])


def test_un_total_ilegible_sale_como_vino():
    assert markdown_del_presupuesto(_presupuesto(total="s/d")).endswith("### Total: s/d")


def test_otra_moneda_lleva_su_codigo_en_lugar_del_signo():
    doc = markdown_del_presupuesto(_presupuesto(items=[_item("Hora", "1.00", "1500.00")], total="1500.00",
                                                moneda="USD"))
    assert "- Hora — 1 × USD 1.500,00 = USD 1.500,00" in doc
    assert doc.endswith("### Total: USD 1.500,00")
