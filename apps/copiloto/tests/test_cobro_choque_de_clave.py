"""B103: las dos lecturas de `cobro_store` que corren después de un choque de `idem_key`.

El ganador guarda entre la consulta del perdedor y su INSERT: `_fecha` se llama justo en ese hueco.
"""
from __future__ import annotations

import threading
import uuid

import pytest

import cobro_store
from cobro_store import CobroStore
from test_cobros_y_catalogo import _comprobante, necesita_pg, tenants  # noqa: F401 - fixture

FORZAR = "ALTER TABLE uc_factory.copiloto_cobros {} ROW LEVEL SECURITY"


def _perder_la_carrera(monkeypatch, ganador):
    original, hecho = cobro_store._fecha, []

    def fecha(valor):
        if not hecho:
            hecho.append(None)
            hilo = threading.Thread(target=lambda: hecho.append(ganador()))
            hilo.start()
            hilo.join()
        return original(valor)

    monkeypatch.setattr(cobro_store, "_fecha", fecha)
    return hecho


def _cobrar(store, comp, clave):
    return store.registrar(comp, monto="100.00", idem_key=clave)[0]


def _suelto(store, comp, clave):
    return store.registrar_suelto(monto="100.00", idem_key=clave)


@necesita_pg
@pytest.mark.parametrize("alta", [_cobrar, _suelto], ids=["de_factura", "suelto"])
def test_el_que_pierde_el_choque_recibe_el_cobro_del_que_gano(conn_de_tenant, tenants, monkeypatch, alta):
    a, _ = tenants
    comp = _comprobante(conn_de_tenant, a, "1000.00")
    clave, store = str(uuid.uuid4()), CobroStore(conn_de_tenant(a), a)
    hecho = _perder_la_carrera(monkeypatch, lambda: alta(CobroStore(conn_de_tenant(a), a), comp, clave))

    perdedor = alta(store, comp, clave)

    assert perdedor == hecho[1]
    assert len(store.listar_ingresos()["ingresos"]) == 1


@necesita_pg
@pytest.mark.parametrize("alta", [_cobrar, _suelto], ids=["de_factura", "suelto"])
def test_ADVERSARIAL_tras_el_choque_no_se_lee_el_cobro_de_otra_cuenta_con_la_misma_clave(
        conn_de_tenant, tenants, monkeypatch, alta):
    """Con la RLS sin forzar: sólo el `cliente_id` de la relectura separa las dos claves iguales."""
    b, a = sorted(tenants)  # la ajena primero: es la que devolvería el índice sin el filtro
    clave = str(uuid.uuid4())
    de_b = alta(CobroStore(conn_de_tenant(b), b), _comprobante(conn_de_tenant, b, "1000.00"), clave)
    comp = _comprobante(conn_de_tenant, a, "1000.00")
    hecho = _perder_la_carrera(monkeypatch, lambda: alta(CobroStore(conn_de_tenant(a), a), comp, clave))
    with conn_de_tenant(a)() as c, c.cursor() as cur:
        cur.execute(FORZAR.format("NO FORCE"))
    try:
        # El ganador de A choca su consulta previa sólo con lo de A, y el perdedor también.
        perdedor = alta(CobroStore(conn_de_tenant(a), a), comp, clave)
    finally:
        with conn_de_tenant(a)() as c, c.cursor() as cur:
            cur.execute(FORZAR.format("FORCE"))

    assert perdedor == hecho[1] and perdedor["id"] != de_b["id"]
