"""Reintentar un alta cuya respuesta se perdió (POST /ingresos y POST /clientes) y releer un ingreso.

Las apps web de verdad sobre los stores de verdad y Postgres.
"""
from __future__ import annotations

import os
import threading
import uuid

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from afip_web import create_afip_app
from cliente_store import DOC_CUIT, ClienteStore
from clientes_web import create_clientes_app
from cobro_store import CobroStore
from provision import provision

necesita_pg = pytest.mark.skipif(not os.environ.get("DATABASE_URL"),
                                 reason="requiere Postgres del VPS (DATABASE_URL)")
pytestmark = necesita_pg


@pytest.fixture
def tenants(conn_de_tenant):
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    yield a, b
    for cid in (a, b):
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            for t in ("copiloto_eventos", "copiloto_cobros", "copiloto_clientes"):
                cur.execute(f"DELETE FROM uc_factory.{t} WHERE cliente_id=%s", (cid,))
        conn.close()


@pytest.fixture
def sin_rls(conn_de_tenant, tenants):
    """RLS sin forzar: el dueño de la tabla ve todo y sólo el `WHERE cliente_id` separa las cuentas."""
    tablas = ("copiloto_cobros", "copiloto_clientes")

    def poner(modo):
        conn = conn_de_tenant(tenants[0])()
        with conn.cursor() as cur:
            for t in tablas:
                cur.execute(f"ALTER TABLE uc_factory.{t} {modo} ROW LEVEL SECURITY")
        conn.close()

    def apagar():
        poner("NO FORCE")

    yield apagar
    poner("FORCE")


def _sql(conn_de_tenant, cid, consulta, *args):
    conn = conn_de_tenant(cid)()
    with conn.cursor() as cur:
        cur.execute(consulta, (cid, *args))
        filas = cur.fetchall()
    conn.close()
    return filas


def _web(conn_de_tenant, cid):
    turnos: list[tuple] = []
    afip = create_afip_app(
        require_tenant=lambda: cid, perfil_store_factory=lambda c: None, cred_store_factory=lambda c: None,
        handoff_factory=lambda c: None, start_onboarding=lambda *a: "wf",
        cobro_store_factory=lambda c: CobroStore(conn_de_tenant(c), c),
        publicar_actividad=lambda c, s, tipo, id_, r: turnos.append((tipo, id_)))
    clientes = create_clientes_app(
        require_tenant=lambda: cid, cliente_store_factory=lambda c: ClienteStore(conn_de_tenant(c), c),
        publicar_actividad=lambda c, s, tipo, id_, r: turnos.append((tipo, id_)))
    app = FastAPI()
    app.include_router(afip.router)
    app.include_router(clientes.router)
    web = TestClient(app)
    web.get("/openapi.json")    # FastAPI arma las rutas en el primer pedido, y eso no es seguro entre hilos
    web.get("/ingresos/0")
    web.get("/clientes/0")
    return web, turnos


def _a_la_vez(monkeypatch, clase, metodo, *pedidos):
    """Los dos pedidos pasan juntos la primera llamada a `clase.metodo`, así ninguno ve al otro."""
    original, barrera, vistos = getattr(clase, metodo), threading.Barrier(len(pedidos)), threading.local()

    def esperando(*a, **kw):
        resultado = original(*a, **kw)
        if not getattr(vistos, "paso", False):
            vistos.paso = True
            barrera.wait(timeout=20)
        return resultado

    monkeypatch.setattr(clase, metodo, esperando)
    salidas = [None] * len(pedidos)

    def correr(i):
        try:
            salidas[i] = pedidos[i]()
        except BaseException as exc:      # que el fallo se vea en el assert y no como `None`
            salidas[i] = exc

    hilos = [threading.Thread(target=correr, args=(i,)) for i in range(len(pedidos))]
    for h in hilos:
        h.start()
    for h in hilos:
        h.join(timeout=60)
    monkeypatch.setattr(clase, metodo, original)
    for salida in salidas:
        if isinstance(salida, BaseException):
            raise salida
    return salidas


def _eventos(conn_de_tenant, cid, entidad):
    return _sql(conn_de_tenant, cid, "SELECT count(*) FROM uc_factory.copiloto_eventos "
                                     "WHERE cliente_id=%s AND entidad_tipo=%s", entidad)[0][0]


# ── POST /ingresos ──────────────────────────────────────────────────────────────────────────────

def _ingreso(clave, **extra):
    return {"monto": "85000", "cliente_nombre": "Panadería", "idem_key": clave, **extra}


def test_reintentar_un_ingreso_con_su_clave_devuelve_el_mismo(conn_de_tenant, tenants):
    a, _ = tenants
    web, turnos = _web(conn_de_tenant, a)
    primero = web.post("/ingresos", json=_ingreso("k1"))
    repetido = web.post("/ingresos", json=_ingreso("k1"))

    assert (primero.status_code, repetido.status_code) == (201, 201), repetido.text
    assert repetido.json() == primero.json()
    assert _eventos(conn_de_tenant, a, "cobro") == 1
    assert len(set(turnos)) == 1          # mismo id: el hilo lo deduplica


def test_el_reintento_no_choca_contra_OTRO_ingreso_parecido(conn_de_tenant, tenants):
    a, _ = tenants
    web, _ = _web(conn_de_tenant, a)
    primero = web.post("/ingresos", json=_ingreso("k1")).json()
    web.post("/ingresos", json=_ingreso("k2", confirmar_duplicado=True))

    repetido = web.post("/ingresos", json=_ingreso("k1"))

    assert repetido.status_code == 201, repetido.text
    assert repetido.json() == primero


@pytest.mark.parametrize("clave", [None, "k2"], ids=["sin_clave", "otra_clave"])
def test_sin_la_misma_clave_el_409_sigue(conn_de_tenant, tenants, clave):
    a, _ = tenants
    web, _ = _web(conn_de_tenant, a)
    web.post("/ingresos", json=_ingreso("k1"))

    r = web.post("/ingresos", json=_ingreso(clave))

    assert r.status_code == 409 and r.json()["detail"]["codigo"] == "ingreso_duplicado_probable", r.text


def test_con_clave_conocida_un_monto_invalido_sigue_siendo_400(conn_de_tenant, tenants):
    a, _ = tenants
    web, _ = _web(conn_de_tenant, a)
    web.post("/ingresos", json=_ingreso("k1"))
    assert web.post("/ingresos", json=_ingreso("k1", monto="85000,00x")).status_code == 400


def test_dos_ingresos_iguales_a_la_vez_dejan_una_fila(conn_de_tenant, tenants, monkeypatch):
    a, _ = tenants
    web, _ = _web(conn_de_tenant, a)
    pedir = lambda: web.post("/ingresos", json=_ingreso("k1"))  # noqa: E731

    r1, r2 = _a_la_vez(monkeypatch, CobroStore, "posible_duplicado", pedir, pedir)

    assert (r1.status_code, r2.status_code) == (201, 201), (r1.text, r2.text)
    assert r1.json() == r2.json()
    assert _eventos(conn_de_tenant, a, "cobro") == 1


def test_ADVERSARIAL_la_clave_de_otra_cuenta_no_apaga_el_aviso_ni_se_ve(conn_de_tenant, tenants, sin_rls):
    a, b = tenants
    web_a, _ = _web(conn_de_tenant, a)
    web_b, _ = _web(conn_de_tenant, b)
    de_b = web_b.post("/ingresos", json=_ingreso("kb")).json()["ingreso"]
    web_a.post("/ingresos", json=_ingreso("ka"))
    sin_rls()

    aviso = web_a.post("/ingresos", json=_ingreso("kb"))
    suyo = web_a.post("/ingresos", json=_ingreso("kb", confirmar_duplicado=True))

    assert aviso.status_code == 409, aviso.text
    assert suyo.status_code == 201 and suyo.json()["ingreso"]["id"] != de_b["id"]


# ── GET /ingresos/{id} ──────────────────────────────────────────────────────────────────────────

def test_releer_un_ingreso_viejo_da_la_misma_fila_del_listado(conn_de_tenant, tenants):
    a, _ = tenants
    web, _ = _web(conn_de_tenant, a)
    viejo = web.post("/ingresos", json=_ingreso("k1", fecha="2020-01-01")).json()["ingreso"]
    web.post("/ingresos", json=_ingreso("k2", monto="10", fecha="2021-01-01"))
    fila = web.get("/ingresos").json()["ingresos"][-1]

    r = web.get(f"/ingresos/{viejo['id']}")

    assert r.status_code == 200, r.text
    assert r.json() == {"ingreso": fila}
    assert web.get("/ingresos?limite=1").json()["ingresos"][0]["id"] != viejo["id"]
    assert web.get("/ingresos/resumen").status_code == 200


def test_ADVERSARIAL_un_ingreso_ajeno_o_inexistente_es_404(conn_de_tenant, tenants, sin_rls):
    a, b = tenants
    web_a, _ = _web(conn_de_tenant, a)
    web_b, _ = _web(conn_de_tenant, b)
    de_b = web_b.post("/ingresos", json=_ingreso("kb")).json()["ingreso"]
    sin_rls()

    for pedido in (de_b["id"], 999999999):
        r = web_a.get(f"/ingresos/{pedido}")
        assert r.status_code == 404 and r.json()["detail"] == "ingreso no encontrado", r.text
    assert web_b.get(f"/ingresos/{de_b['id']}").status_code == 200


# ── POST /clientes ──────────────────────────────────────────────────────────────────────────────

def _filas(conn_de_tenant, cid):
    return _sql(conn_de_tenant, cid, "SELECT id, idem_key FROM uc_factory.copiloto_clientes "
                                     "WHERE cliente_id=%s ORDER BY id")


def test_repetir_crearlo_igual_no_suma_otro_homonimo(conn_de_tenant, tenants):
    a, _ = tenants
    web, turnos = _web(conn_de_tenant, a)
    web.post("/clientes", json={"nombre": "Juan"})
    alta = {"nombre": "Juan", "idem_key": "k1"}
    assert web.post("/clientes", json=alta).status_code == 409
    primero = web.post("/clientes", json={**alta, "forzar": True})
    repetido = web.post("/clientes", json={**alta, "forzar": True})

    assert (primero.status_code, repetido.status_code) == (201, 201), repetido.text
    assert repetido.json() == primero.json()
    assert len(_filas(conn_de_tenant, a)) == 2
    assert _eventos(conn_de_tenant, a, "cliente") == 2
    assert turnos[-1] == turnos[-2]


def test_se_compara_normalizado_y_solo_lo_que_vino(conn_de_tenant, tenants):
    a, _ = tenants
    web, _ = _web(conn_de_tenant, a)
    alta = {"nombre": "  Ana ", "doc_nro": "20-12345678-6", "domicilio": None, "idem_key": "k1"}
    primero = web.post("/clientes", json=alta).json()
    web.post(f"/clientes/{primero['id']}", json={"notas": "paga tarde"})

    repetido = web.post("/clientes", json=alta)

    assert repetido.status_code == 201, repetido.text
    assert repetido.json()["id"] == primero["id"] and len(_filas(conn_de_tenant, a)) == 1


@pytest.mark.parametrize("extra,por", [({}, "nombre"), ({"doc_nro": "20123456786"}, "documento")],
                         ids=["sin_documento", "con_documento"])
def test_la_misma_clave_con_otros_datos_es_409_con_esa_ficha(conn_de_tenant, tenants, extra, por):
    a, _ = tenants
    web, _ = _web(conn_de_tenant, a)
    primero = web.post("/clientes", json={"nombre": "Ana", "idem_key": "k1", **extra}).json()

    r = web.post("/clientes", json={"nombre": "Ana María", "telefono": "11", "idem_key": "k1", **extra})

    assert r.status_code == 409, r.text
    assert r.json()["cliente"] == primero and r.json()["por"] == por
    assert len(_filas(conn_de_tenant, a)) == 1


@pytest.mark.parametrize("corregido", [
    {"nombre": "Ana", "doc_nro": "20111111112"},
    {"nombre": "Ana", "doc_nro": "30123456"},
    {"nombre": "Ana", "doc_nro": "20123456786", "doc_tipo": 86},
    {"nombre": "Eva"},
], ids=["numero_corregido", "era_un_dni", "tipo_corregido", "otro_cliente_sin_documento"])
def test_si_el_documento_pedido_no_es_el_de_la_ficha_el_409_es_por_nombre(conn_de_tenant, tenants, corregido):
    """Con «documento» la app cierra el formulario y la corrección se pierde."""
    a, _ = tenants
    web, _ = _web(conn_de_tenant, a)
    primero = web.post("/clientes", json={"nombre": "Ana", "doc_nro": "20123456786", "idem_key": "k1"}).json()
    pedido = {**corregido, "idem_key": "k1"}

    choque = web.post("/clientes", json=pedido)
    igual = web.post("/clientes", json={**pedido, "forzar": True})

    assert choque.status_code == 409, choque.text
    assert choque.json()["por"] == "nombre" and choque.json()["cliente"] == primero
    assert igual.status_code == 201, igual.text
    assert igual.json()["id"] != primero["id"]
    assert igual.json()["nombre"] == corregido["nombre"]
    assert igual.json()["doc_nro"] == corregido.get("doc_nro")


def test_con_otros_datos_y_forzar_se_crea_otra_fila_sin_clave(conn_de_tenant, tenants):
    a, _ = tenants
    web, _ = _web(conn_de_tenant, a)
    primero = web.post("/clientes", json={"nombre": "Ana", "idem_key": "k1"}).json()

    r = web.post("/clientes", json={"nombre": "Ana", "telefono": "11", "idem_key": "k1", "forzar": True})

    assert r.status_code == 201 and r.json()["id"] != primero["id"], r.text
    assert [c for _, c in _filas(conn_de_tenant, a)] == ["k1", None]


def test_la_edicion_ignora_la_clave_y_otra_clave_no_tapa_el_choque(conn_de_tenant, tenants):
    a, _ = tenants
    web, _ = _web(conn_de_tenant, a)
    ficha = web.post("/clientes", json={"nombre": "Ana", "idem_key": "k1"}).json()

    r = web.post(f"/clientes/{ficha['id']}", json={"notas": "x", "idem_key": "otra"})

    assert r.status_code == 200, r.text
    assert _filas(conn_de_tenant, a) == [(ficha["id"], "k1")]
    assert web.post("/clientes", json={"nombre": "Ana", "idem_key": "k2"}).status_code == 409
    assert web.post("/clientes", json={"nombre": "Eva", "idem_key": "x" * 101}).status_code == 422


@pytest.mark.parametrize("extra,forzar", [({}, False), ({}, True), ({"doc_nro": "20123456786"}, False)],
                         ids=["por_nombre", "forzando_homonimo", "por_documento"])
def test_dos_altas_iguales_a_la_vez_dejan_una_fila(conn_de_tenant, tenants, monkeypatch, extra, forzar):
    a, _ = tenants
    web, _ = _web(conn_de_tenant, a)
    previas = 0
    if forzar:
        web.post("/clientes", json={"nombre": "Ana"})
        previas = 1
    pedir = lambda: web.post("/clientes", json={"nombre": "Ana", "idem_key": "k1",  # noqa: E731
                                                "forzar": forzar, **extra})

    r1, r2 = _a_la_vez(monkeypatch, ClienteStore, "_por_idem_key", pedir, pedir)

    assert (r1.status_code, r2.status_code) == (201, 201), (r1.text, r2.text)
    assert r1.json() == r2.json()
    assert len(_filas(conn_de_tenant, a)) == previas + 1


def test_dos_altas_distintas_a_la_vez_con_la_misma_clave(conn_de_tenant, tenants, monkeypatch):
    """Nombres distintos: sólo el índice de la clave puede chocar."""
    a, _ = tenants
    web, _ = _web(conn_de_tenant, a)

    salidas = _a_la_vez(monkeypatch, ClienteStore, "_por_idem_key",
                        *[lambda n=n: web.post("/clientes", json={"nombre": n, "idem_key": "k1"})
                          for n in ("Ana", "Eva")])

    assert sorted(r.status_code for r in salidas) == [201, 409], [r.text for r in salidas]
    ok, choque = sorted(salidas, key=lambda r: r.status_code)
    assert choque.json()["cliente"] == ok.json()


def test_ADVERSARIAL_la_misma_clave_en_otra_cuenta_crea_lo_suyo(conn_de_tenant, tenants, sin_rls):
    b, a = sorted(tenants)          # la ajena primero: es la que devolvería el índice sin el filtro
    web_a, _ = _web(conn_de_tenant, a)
    web_b, _ = _web(conn_de_tenant, b)
    de_b = web_b.post("/clientes", json={"nombre": "Secreto", "idem_key": "k1"}).json()
    sin_rls()

    r = web_a.post("/clientes", json={"nombre": "Propio", "idem_key": "k1"})
    repetido = web_a.post("/clientes", json={"nombre": "Propio", "idem_key": "k1"})

    assert r.status_code == 201 and r.json()["id"] != de_b["id"], r.text
    assert repetido.json() == r.json()


def test_el_documento_de_otro_sigue_siendo_409_aunque_venga_una_clave_nueva(conn_de_tenant, tenants):
    a, _ = tenants
    store = ClienteStore(conn_de_tenant(a), a)
    otro = store.crear(nombre="Ana", doc_tipo=DOC_CUIT, doc_nro="20123456786")
    web, _ = _web(conn_de_tenant, a)

    r = web.post("/clientes", json={"nombre": "Eva", "doc_nro": "20123456786", "idem_key": "k1",
                                    "forzar": True})

    assert r.status_code == 409 and r.json()["cliente"]["id"] == otro["id"], r.text


def test_el_store_compara_el_documento_como_lo_guarda(conn_de_tenant, tenants):
    """La web ya lo manda en dígitos; el store no depende de eso."""
    a, _ = tenants
    store = ClienteStore(conn_de_tenant(a), a)
    alta = {"nombre": "Ana", "doc_tipo": DOC_CUIT, "doc_nro": "20-12345678-6"}

    assert store.crear_idem(idem_key="k1", **alta) == store.crear_idem(idem_key="k1", **alta)


# ── la base ─────────────────────────────────────────────────────────────────────────────────────

def test_una_base_sin_la_columna_la_recibe_con_su_indice_y_repetir_no_rompe():
    import psycopg2
    conn = psycopg2.connect(os.environ["DATABASE_URL"])
    conn.autocommit = True
    try:
        with conn.cursor() as cur:
            cur.execute("ALTER TABLE uc_factory.copiloto_clientes DROP COLUMN IF EXISTS idem_key")
        provision(conn)
        provision(conn)
        with conn.cursor() as cur:
            cur.execute("SELECT indexdef FROM pg_indexes WHERE schemaname='uc_factory' "
                        "AND indexname='copiloto_clientes_idem_uk'")
            definicion = cur.fetchone()[0]
    finally:
        conn.close()
    assert "UNIQUE" in definicion and "(cliente_id, idem_key)" in definicion
    assert "idem_key IS NOT NULL" in definicion
