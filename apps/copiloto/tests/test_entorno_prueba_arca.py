"""El ARCA de mentira del servidor de prueba (`scripts/entorno-prueba/fingidos.py`) contra el `AfipGateway` real.

El CI no levanta ese servidor: sin este test, un cambio en lo que el gateway le pide a la biblioteca lo deja
sin emitir y nadie se entera hasta que alguien lo usa.
"""
from __future__ import annotations

import ast
import importlib.util
import inspect
import operator
from datetime import timedelta
from pathlib import Path

import pytest

import afip_gateway
from afip_gateway import AfipGateway, ErrorAfip, RechazoAfip

FINGIDOS = Path(__file__).resolve().parents[3] / "scripts" / "entorno-prueba" / "fingidos.py"
CUIT = "20111111112"
PEDIDO = {"CantReg": 1, "PtoVta": 1, "CbteTipo": 11, "Concepto": 1, "DocTipo": 99, "DocNro": 0,
          "CbteFch": 20261224, "ImpTotal": 1234.5}


@pytest.fixture
def fingidos(tmp_path, monkeypatch):
    monkeypatch.setenv("UC_ENTORNO_DIR", str(tmp_path))
    monkeypatch.setenv("UC_ENTORNO_URL_PUBLICA", "http://127.0.0.1:18099")
    spec = importlib.util.spec_from_file_location("fingidos_en_prueba", FINGIDOS)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def gateway(fingidos):
    return AfipGateway(cuit=CUIT, access_token="PRUEBA-FALSA-arca",
                       cliente_factory=lambda: fingidos.ArcaDePrueba(CUIT))


def _pedido(n: int, **extra) -> dict:
    return {**PEDIDO, "CbteDesde": n, "CbteHasta": n, **extra}


def test_emite_consulta_y_hace_el_pdf(gateway, fingidos):
    assert gateway.ultimo_comprobante(punto_venta=1, tipo_cbte=11) == 0
    res = gateway.emitir(_pedido(1))
    assert (res.cae, res.numero, res.resultado) == ("99011000000001", 1, "A")
    assert res.cae_vto == fingidos._hoy() + timedelta(days=10)
    assert gateway.ultimo_comprobante(punto_venta=1, tipo_cbte=11) == 1
    info = gateway.info_comprobante(numero=1, punto_venta=1, tipo_cbte=11)
    assert (info["CodAutorizacion"], info["CbteDesde"], info["ImpTotal"]) == (res.cae, 1, 1234.5)
    assert gateway.generar_pdf(template="invoice-c", params={}, nombre_archivo="f1").url.endswith("/f1.pdf")


def test_responde_con_la_misma_forma_que_la_biblioteca(fingidos):
    arca = fingidos.ArcaDePrueba(CUIT).ElectronicBilling
    vto = (fingidos._hoy() + timedelta(days=10)).isoformat()
    assert arca.createVoucher(_pedido(1)) == {"CAE": "99011000000001", "CAEFchVto": vto}
    assert arca.createNextVoucher(dict(PEDIDO)) == {"CAE": "99011000000002", "CAEFchVto": vto, "voucherNumber": 2}


def test_la_nota_de_credito_guarda_que_factura_anula_y_numera_aparte(gateway):
    gateway.emitir(_pedido(1))
    asociada = [{"Tipo": 11, "PtoVta": 1, "Nro": 1}]
    assert gateway.emitir(_pedido(1, CbteTipo=13, CbtesAsoc=asociada)).numero == 1
    assert gateway.info_comprobante(numero=1, punto_venta=1, tipo_cbte=13)["CbtesAsoc"] == {"CbteAsoc": asociada}


def test_un_numero_fuera_de_orden_se_rechaza_como_en_arca(gateway):
    gateway.emitir(_pedido(1))
    with pytest.raises(ErrorAfip, match="ya está usado"):
        gateway.emitir(_pedido(1))
    with pytest.raises(RechazoAfip, match="10016"):
        gateway.emitir(_pedido(3))
    assert gateway.ultimo_comprobante(punto_venta=1, tipo_cbte=11) == 1


@pytest.mark.parametrize("falla, error", [("rechazo", RechazoAfip), ("caida", ErrorAfip)])
def test_las_fallas_a_pedido_no_emiten(gateway, tmp_path, falla, error):
    (tmp_path / "arca_falla.txt").write_text(falla, encoding="utf-8")
    with pytest.raises(error):
        gateway.emitir(_pedido(1))
    assert gateway.ultimo_comprobante(punto_venta=1, tipo_cbte=11) == 0


def _llamadas_del_gateway() -> list[tuple[str, ast.Call]]:
    """Lo que `AfipGateway` le pide a la biblioteca: `self.cliente.X(…)` y `self.cliente.ElectronicBilling.X(…)`."""
    arbol = ast.parse(Path(afip_gateway.__file__).read_text(encoding="utf-8"))
    pedidos = [(ast.unparse(n.func), n) for n in ast.walk(arbol) if isinstance(n, ast.Call)]
    llamadas = [(f.removeprefix("self.cliente."), n) for f, n in pedidos if f.startswith("self.cliente.")]
    usos = [n for n in ast.walk(arbol) if isinstance(n, ast.Attribute) and ast.unparse(n) == "self.cliente"]
    assert len(usos) == len(llamadas), "el gateway usa `self.cliente` de una forma que este barrido no sabe leer"
    return llamadas


def test_todo_lo_que_usa_el_gateway_existe_igual_en_la_biblioteca_y_en_el_de_mentira(fingidos):
    from afip import Afip

    llamadas = _llamadas_del_gateway()
    assert {"createAutomation", "ElectronicBilling.createVoucher"} <= {ruta for ruta, _ in llamadas}, "el barrido no encontró las llamadas"
    for ruta, llamada in llamadas:
        for cliente in (Afip({"CUIT": int(CUIT)}), fingidos.ArcaDePrueba(CUIT)):
            try:
                real = operator.attrgetter(ruta)(cliente)
            except AttributeError as exc:
                pytest.fail(f"el gateway usa `{ruta}` y {type(cliente).__name__} no lo tiene: {exc}")
            inspect.signature(real).bind(*llamada.args, **{k.arg: k.value for k in llamada.keywords})
