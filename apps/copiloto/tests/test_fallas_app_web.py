"""E1.13b — `POST /app/fallas`, contra Postgres real y con la consola leyendo por su propio rol."""
from __future__ import annotations

import logging
import os
import uuid
from concurrent.futures import ThreadPoolExecutor

import psycopg2
import pytest
from fastapi import HTTPException, Request
from fastapi.testclient import TestClient

from admin_errores import resumen_errores
from contexto_tenant import conexion_con_tenant, declarar_tenant
from fallas_app_web import TOPE_FALLAS_POR_DIA, _FallaBody, create_fallas_app

pytestmark = pytest.mark.skipif(not os.environ.get("DATABASE_URL"),
                                reason="requiere Postgres real (DATABASE_URL)")
necesita_rol_consola = pytest.mark.skipif(not os.environ.get("COPILOTO_CONSOLA_DSN"),
                                          reason="requiere el rol de lectura de la Consola")

_PILA = "    at PantallaInicio (index.android.bundle:1:2345)"


def _cuerpo(**cambios) -> dict:
    return {"plataforma": "android", "version": "1.2.3", "ruta": "/inicio", "tipo": "TypeError",
            "origen": "render", "pila": [_PILA], **cambios}


async def _require_tenant(request: Request) -> str:
    """El header hace de token: lo que se prueba acá es qué hace la ruta con la cuenta de la sesión."""
    cid = request.headers.get("Authorization", "").removeprefix("Bearer ")
    if not cid:
        raise HTTPException(status_code=401, detail="token invalido")
    declarar_tenant(cid)
    return cid


def _cliente(conn_factory) -> TestClient:
    return TestClient(create_fallas_app(require_tenant=_require_tenant, conn_factory=conn_factory),
                      raise_server_exceptions=False)


@pytest.fixture
def api() -> TestClient:
    return _cliente(conexion_con_tenant(lambda: psycopg2.connect(os.environ["DATABASE_URL"])))


@pytest.fixture
def nuevo_tenant(conn_de_tenant):
    """Borra las filas al terminar: una `pendiente` que quede rompe `test_trauma_store.py`."""
    creados: list[str] = []

    def _nuevo() -> str:
        creados.append(str(uuid.uuid4()))
        return creados[-1]

    yield _nuevo

    for cid in creados:
        _sql(conn_de_tenant, cid, "DELETE FROM uc_factory.copiloto_traumas WHERE cliente_id = %s",
             (cid,))


def _sql(conn_de_tenant, cid: str, consulta: str, params: tuple) -> list[tuple]:
    conn = conn_de_tenant(cid)()
    try:
        with conn.cursor() as cur:
            cur.execute(consulta, params)
            return cur.fetchall() if cur.description else []
    finally:
        conn.close()


def _filas(conn_de_tenant, cid: str) -> list[tuple]:
    return _sql(conn_de_tenant, cid,
                """SELECT workflow, error_type, costura, estado, dedupe_count, contexto,
                          contexto::text
                     FROM uc_factory.copiloto_traumas WHERE cliente_id = %s ORDER BY id""", (cid,))


def _mandar(api: TestClient, cid: str, cuerpo: dict):
    return api.post("/app/fallas", json=cuerpo, headers={"Authorization": f"Bearer {cid}"})


def test_una_falla_valida_queda_pendiente_con_su_tipo_y_lugar(api, conn_de_tenant, nuevo_tenant):
    cid = nuevo_tenant()
    r = _mandar(api, cid, _cuerpo())
    assert (r.status_code, r.json()) == (202, {"recibida": True})
    [(workflow, tipo, costura, estado, veces, contexto, _)] = _filas(conn_de_tenant, cid)
    assert (workflow, tipo, costura, estado, veces) == (
        "app android 1.2.3 /inicio", "TypeError", "app_movil", "pendiente", 1)
    assert contexto == {"origen_app": "render", "pila": [_PILA]}  # sin `categoria`


def test_repetida_no_crea_otra_fila_y_otra_version_si(api, conn_de_tenant, nuevo_tenant):
    cid = nuevo_tenant()
    assert _mandar(api, cid, _cuerpo()).status_code == 202
    assert _mandar(api, cid, _cuerpo()).status_code == 202
    assert [f[4] for f in _filas(conn_de_tenant, cid)] == [2]
    assert _mandar(api, cid, _cuerpo(version="1.2.4")).status_code == 202
    assert [f[4] for f in _filas(conn_de_tenant, cid)] == [2, 1]


def test_dos_envios_a_la_vez_de_la_misma_falla_dan_una_fila(api, conn_de_tenant, nuevo_tenant):
    cid = nuevo_tenant()
    with ThreadPoolExecutor(2) as hilos:
        codigos = list(hilos.map(lambda _: _mandar(api, cid, _cuerpo()).status_code, range(2)))
    assert codigos == [202, 202]
    assert [f[4] for f in _filas(conn_de_tenant, cid)] == [2]


def test_sin_pila_se_guarda_igual(api, conn_de_tenant, nuevo_tenant):
    cid = nuevo_tenant()
    assert _mandar(api, cid, _cuerpo(pila=[], tipo="ErrorDesconocido")).status_code == 202
    assert _filas(conn_de_tenant, cid)[0][5] == {"origen_app": "render", "pila": []}


@necesita_rol_consola
def test_la_consola_junta_la_falla_de_dos_cuentas(api, nuevo_tenant):
    ruta = f"/r-{uuid.uuid4().hex[:12]}"
    for cid in (nuevo_tenant(), nuevo_tenant()):
        assert _mandar(api, cid, _cuerpo(ruta=ruta)).status_code == 202
    filas = resumen_errores(lambda: psycopg2.connect(os.environ["COPILOTO_CONSOLA_DSN"]),
                            limite=10_000)
    [fila] = [f for f in filas if f["workflow"] == f"app android 1.2.3 {ruta}"]
    assert (fila["tenants_afectados"], fila["costura"], fila["error_type"]) == (
        2, "app_movil", "TypeError")


def test_hostil_la_cuenta_sale_de_la_sesion(api, conn_de_tenant, nuevo_tenant):
    a, b = nuevo_tenant(), nuevo_tenant()
    r = api.post("/app/fallas", json=_cuerpo(cliente_id=b), params={"cliente_id": b},
                 headers={"Authorization": f"Bearer {a}", "X-Cliente-Id": b})
    assert r.status_code == 202
    assert len(_filas(conn_de_tenant, a)) == 1
    assert _filas(conn_de_tenant, b) == []


def test_sin_sesion_no_escribe(api, conn_de_tenant, nuevo_tenant):
    cid = nuevo_tenant()
    ruta = f"/r-{uuid.uuid4().hex[:12]}"
    assert api.post("/app/fallas", json=_cuerpo(ruta=ruta)).status_code == 401
    assert _filas(conn_de_tenant, cid) == []


@pytest.mark.parametrize("linea", [
    "Error: Juan Pérez 20-11111111-2",
    "    at f (a.js:1:2)\nError: Juan Pérez 20-11111111-2",
    "    at Juan Pérez 20-11111111-2 (a\u0000.js:1:2)",
])
def test_el_texto_libre_no_se_guarda_ni_se_loguea(api, conn_de_tenant, nuevo_tenant, caplog, capfd,
                                                  linea):
    cid = nuevo_tenant()
    with caplog.at_level(logging.DEBUG):
        r = _mandar(api, cid, _cuerpo(pila=[linea, _PILA], mensaje="saldo de Juan Pérez $1.500"))
    assert r.status_code == 202
    [(*_, contexto, texto)] = _filas(conn_de_tenant, cid)
    assert contexto["pila"] == [_PILA]
    salida = capfd.readouterr()
    for donde in (texto, caplog.text, salida.out, salida.err):
        assert "Juan" not in donde and "20-11111111-2" not in donde


@pytest.mark.parametrize("cambios", [
    {"plataforma": "windows"},
    {"ruta": "/Inicio"},
    {"ruta": "/inicio?cuit=1"},
    {"ruta": "inicio"},
    {"ruta": "/inicio\n"},
    {"version": "1.0"},
    {"version": "1.0.12345"},
    {"origen": "otro"},
    {"pila": [_PILA] * 6},
    {"pila": ["x" * 201]},
    {"pila": None},
    {"tipo": "Type Error"},
    {"tipo": "E" * 61},
    {"tipo": ""},
])
def test_forma_invalida_da_422_y_no_escribe(api, conn_de_tenant, nuevo_tenant, cambios):
    cid = nuevo_tenant()
    assert _mandar(api, cid, _cuerpo(**cambios)).status_code == 422
    assert _filas(conn_de_tenant, cid) == []


def _sembrar(conn_de_tenant, cid: str, cantidad: int, horas_atras: int = 0) -> None:
    _sql(conn_de_tenant, cid,
         """INSERT INTO uc_factory.copiloto_traumas
                (cliente_id, fingerprint, workflow, error_type, costura, estado, dedupe_count,
                 created_at)
            SELECT %s, 'sembrada-' || n, 'app android 1.0.0 /x', 'E', 'app_movil', 'resuelto', 1,
                   now() - make_interval(hours => %s)
              FROM generate_series(1, %s) AS n""", (cid, horas_atras, cantidad))


def test_el_tope_del_dia(api, conn_de_tenant, nuevo_tenant):
    cid, otra = nuevo_tenant(), nuevo_tenant()
    _sembrar(conn_de_tenant, cid, TOPE_FALLAS_POR_DIA - 1)
    assert _mandar(api, cid, _cuerpo()).status_code == 202  # la número 50 entra
    r = _mandar(api, cid, _cuerpo(ruta="/otra"))
    assert (r.status_code, r.json()) == (429, {"detail": "demasiadas fallas informadas hoy"})
    assert len(_filas(conn_de_tenant, cid)) == TOPE_FALLAS_POR_DIA
    assert _mandar(api, otra, _cuerpo()).status_code == 202  # el tope es por cuenta


def test_las_de_hace_25_horas_no_cuentan(api, conn_de_tenant, nuevo_tenant):
    cid = nuevo_tenant()
    _sembrar(conn_de_tenant, cid, TOPE_FALLAS_POR_DIA, horas_atras=25)
    assert _mandar(api, cid, _cuerpo()).status_code == 202


def _base_caida():
    raise psycopg2.OperationalError("could not connect to server")


def _solo_falla_el_deposito():
    """La primera conexión (la del conteo) anda; la del depósito no."""
    abiertas = []
    envuelta = conexion_con_tenant(lambda: psycopg2.connect(os.environ["DATABASE_URL"]))

    def factory():
        abiertas.append(1)
        return envuelta() if len(abiertas) == 1 else _base_caida()

    return factory


@pytest.mark.parametrize("factory", [lambda: _base_caida, _solo_falla_el_deposito],
                         ids=["base caida", "falla el deposito"])
def test_sin_base_responde_503(nuevo_tenant, factory):
    r = _mandar(_cliente(factory()), nuevo_tenant(), _cuerpo())
    assert (r.status_code, r.json()) == (503, {"detail": "no se pudo registrar"})


def _cuerpo_crudo(**reemplazos: str) -> str:
    """JSON escrito a mano: `json=` no deja mandar lo que un cliente roto sí puede mandar."""
    campos = {"plataforma": '"android"', "version": '"1.2.3"', "ruta": '"/inicio"',
              "tipo": '"TypeError"', "origen": '"render"', "pila": "[]", **reemplazos}
    return "{%s}" % ",".join(f'"{k}":{v}' for k, v in campos.items())


@pytest.mark.parametrize("crudo", [
    _cuerpo_crudo(tipo=r'"E\ud800"'),
    _cuerpo_crudo(pila=r'["at f\ud800 (a.js:1:2)"]'),
    _cuerpo_crudo(pila="[NaN]"),
    _cuerpo_crudo(plataforma=r'"\ud800"'),
    _cuerpo_crudo(pila="[" * 100_000),
    _cuerpo_crudo(tipo="1" * 5000),
    b'{"tipo":"\xff"}',
    "{no es json",
    "",
], ids=["sustituto en tipo", "sustituto en pila", "NaN", "sustituto en plataforma",
        "anidado sin fin", "entero enorme", "no es utf-8", "json roto", "vacio"])
def test_un_cuerpo_crudo_roto_da_422_sin_copiarlo(api, conn_de_tenant, nuevo_tenant, crudo):
    cid = nuevo_tenant()
    r = api.post("/app/fallas", content=crudo,
                 headers={"Authorization": f"Bearer {cid}", "Content-Type": "application/json"})
    assert (r.status_code, r.json()) == (422, {"detail": "forma inválida"})
    assert _filas(conn_de_tenant, cid) == []


def test_dos_503_no_comparten_excepcion():
    """Una excepción compartida acumula el rastro (y el pedido) de cada 503 y no lo suelta nunca."""
    app = create_fallas_app(require_tenant=_require_tenant, conn_factory=_base_caida)
    [ruta] = [r for r in app.routes if getattr(r, "path", "") == "/app/fallas"]
    vistas = []
    for _ in range(2):
        with pytest.raises(HTTPException) as e:
            ruta.endpoint(body=_FallaBody(**_cuerpo()), cliente_id="c")
        vistas.append(e.value)
    assert vistas[0] is not vistas[1]
