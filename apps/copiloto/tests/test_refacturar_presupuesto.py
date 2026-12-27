"""E1.125: un presupuesto cuya factura se anuló, o era de prueba, se puede volver a facturar."""
from __future__ import annotations

import asyncio
import os
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import httpx
import psycopg2
import pytest
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

import afip_factura_activities as act
import web
from afip_factura_workflow import FacturaWorkflow
from cobro_store import CobroStore
from gasto_store import GastoStore
from inteligencia_queries import InteligenciaQueries
from presupuesto_store import PresupuestoFacturado, PresupuestoStore, presupuesto_de_workflow
from test_afip_libro_por_ambiente import m  # noqa: F401 - fixture
from test_afip_stores_integracion import limpiar, tenant_a, tenant_b  # noqa: F401 - fixtures
from test_dos_notas_de_credito import CUIT
from test_factura_en_duda import HOY, facturas
from test_factura_repetida import Borrador, contexto, pdf
from trabajo_store import TrabajoStore
from test_presupuestos_web import _BODY, _app_real, _INSERT_COMPROBANTE
import test_presupuestos_web as tp


@pytest.fixture
def libre(m, conn_de_tenant, monkeypatch):  # noqa: F811
    monkeypatch.setattr(tp._FakeCredStore, "primer_cuit", lambda self: CUIT)
    yield m
    with conn_de_tenant(m.cid)() as conn, conn.cursor() as cur:
        for t in ("copiloto_presupuesto_items", "copiloto_presupuestos", "copiloto_eventos", "afip_credentials"):
            cur.execute(f"DELETE FROM uc_factory.{t} WHERE cliente_id=%s", (m.cid,))


def con(m, conn_de_tenant, guion):  # noqa: F811
    async def correr():
        async with await WorkflowEnvironment.start_time_skipping() as env:
            async with Worker(env.client, task_queue="e125", workflows=[FacturaWorkflow],
                              activities=[contexto, pdf, act.emitir_comprobante, act.reservar_numero_comprobante,
                                          act.buscar_emision_registrada]):
                app = _app_real(conn_de_tenant, m.cid,
                                abrir_borrador=web.make_abrir_borrador_de_presupuesto(env.client, task_queue="e125"),
                                consultar_factura=web.make_consultar_factura(env.client),
                                signal_factura=web.make_signal_factura(env.client),
                                cancelar_factura=web.make_cancelar_factura(env.client))
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as cli:
                    pid = (await cli.post("/presupuestos", json=_BODY)).json()["presupuesto"]["id"]

                    async def emitir(fid):
                        h = env.client.get_workflow_handle(web._wf_id_factura(m.cid, fid))
                        await h.signal("cargar_datos_venta",
                                       {"fecha": HOY.isoformat(), "concepto": 1, "condicion_venta": "contado"})
                        return await Borrador(env, h).emitir()

                    async def leer():
                        return (await cli.get(f"/presupuestos/{pid}")).json()["presupuesto"]
                    return await guion(cli, pid, emitir, leer)
    return asyncio.run(correr())


def anular(m, nro):  # noqa: F811
    m.libro.marcar_anulada(cuit=CUIT, tipo_cbte=11, punto_venta=1, nro=nro, nro_nota_credito=nro, ambiente="prod")


def test_anulada_se_factura_de_nuevo_y_sale_otra(libre, conn_de_tenant):
    async def guion(cli, pid, emitir, leer):
        f1 = (await cli.post(f"/presupuestos/{pid}/facturar")).json()["factura_id"]
        assert f1 == f"presu-{pid}" and (await emitir(f1))["estado"] == "entregada"
        assert (await cli.post(f"/presupuestos/{pid}/facturar")).status_code == 409      # vigente: no
        assert (await leer())["facturado"] is True
        for vuelta in (1, 2):                                             # se puede anular más de una vez
            anular(libre, vuelta)
            p = await leer()
            assert (p["facturado"], p["factura_id"]) == (False, None)
            r = await asyncio.gather(*[cli.post(f"/presupuestos/{pid}/facturar") for _ in range(2)])
            ids = {x.json()["factura_id"] for x in r if x.status_code == 200}
            assert len(ids) == 1
            fid = ids.pop()
            assert presupuesto_de_workflow(libre.cid, web._wf_id_factura(libre.cid, fid)) == pid
            assert (await leer())["factura_id"] == fid                     # borrador por continuar
            assert (await emitir(fid))["estado"] == "entregada"
            assert facturas(libre.arca["prod"]) == list(range(1, vuelta + 2))
            assert (await leer())["facturado"] is True
            assert (await cli.post(f"/presupuestos/{pid}/facturar")).status_code == 409
    con(libre, conn_de_tenant, guion)


def test_anulada_se_puede_marcar_como_no_tomado_aun_con_otro_borrador_abierto(libre, conn_de_tenant):
    async def guion(cli, pid, emitir, leer):
        await emitir((await cli.post(f"/presupuestos/{pid}/facturar")).json()["factura_id"])
        anular(libre, 1)
        r = await cli.patch(f"/presupuestos/{pid}/estado", json={"estado": "desestimado"})
        assert r.status_code == 200 and (await cli.post(f"/presupuestos/{pid}/facturar")).status_code == 409
    con(libre, conn_de_tenant, guion)


def credencial(m, conn, activo):  # noqa: F811
    m.activo = activo
    with conn(m.cid)() as c, c.cursor() as cur:
        cur.execute("DELETE FROM uc_factory.afip_credentials WHERE cliente_id=%s", (m.cid,))
        cur.execute("INSERT INTO uc_factory.afip_credentials (cliente_id,cuit,cert_enc,key_enc,ambiente,activo,"
                    "ws_autorizados) VALUES (%s,%s,'x','y',%s,true,'[]')", (m.cid, CUIT, activo))


def test_de_prueba_no_frena_la_real_y_la_real_frena_siempre(libre, conn_de_tenant):
    credencial(libre, conn_de_tenant, "dev")

    async def guion(cli, pid, emitir, leer):
        await emitir((await cli.post(f"/presupuestos/{pid}/facturar")).json()["factura_id"])
        assert (await leer())["facturado"] is True
        credencial(libre, conn_de_tenant, "prod")
        assert (await leer())["facturado"] is False
        r = await cli.post(f"/presupuestos/{pid}/facturar")
        assert r.status_code == 200, r.text
        await emitir(r.json()["factura_id"])
        assert facturas(libre.arca["prod"]) == [1]
        credencial(libre, conn_de_tenant, "dev")
        assert (await leer())["facturado"] is True                         # la real cuenta igual
        assert (await cli.post(f"/presupuestos/{pid}/facturar")).status_code == 409
    con(libre, conn_de_tenant, guion)


def test_adversarial_ni_otro_presupuesto_ni_otra_cuenta(libre, conn_de_tenant, tenant_b):  # noqa: F811
    """`presu-1` no es prefijo de `presu-12`, y el comprobante de B no toca al de A."""
    async def guion(cli, pid, emitir, leer):
        for i, (cid, fid) in enumerate([(libre.cid, f"presu-{pid}0"), (libre.cid, f"presu-{pid}0-r3")]):
            with conn_de_tenant(cid)() as c, c.cursor() as cur:
                cur.execute(_INSERT_COMPROBANTE.replace("1, 1, 'C-1'", f"1, {i + 50}, 'C-1'"),
                            (cid, CUIT, "emitida", None, web._wf_id_factura(cid, fid)))
        with conn_de_tenant(tenant_b)() as c, c.cursor() as cur:
            cur.execute(_INSERT_COMPROBANTE, (tenant_b, CUIT, "anulada", None, web._wf_id_factura(libre.cid, f"presu-{pid}")))
        assert (await leer())["facturado"] is False
        assert (await cli.post(f"/presupuestos/{pid}/facturar")).json()["factura_id"] == f"presu-{pid}"
    con(libre, conn_de_tenant, guion)


# ── el trabajo, la factura vieja, el doble toque, los cortes, la escala y la numeración ──────────


def comprobante(conn_de_tenant, cid, factura_id):
    with conn_de_tenant(cid)() as c, c.cursor() as cur:
        cur.execute("SELECT id FROM uc_factory.afip_comprobantes WHERE cliente_id=%s AND workflow_id=%s",
                    (cid, web._wf_id_factura(cid, factura_id)))
        return cur.fetchone()[0]


def insertar_comprobante(conn_de_tenant, cid, factura_id, *, estado="anulada", nro=900):
    with conn_de_tenant(cid)() as c, c.cursor() as cur:
        cur.execute(_INSERT_COMPROBANTE.replace("1, 1, 'C-1'", f"1, {int(nro)}, 'C-1'"),
                    (cid, CUIT, estado, None, web._wf_id_factura(cid, factura_id)))


def test_el_trabajo_conserva_lo_cargado_sobre_la_anulada(libre, conn_de_tenant):
    """El contenido del borrador nuevo viaja en el arranque, y la cadena junta todas las facturas."""
    async def guion(cli, pid, emitir, leer):
        f1 = (await cli.post(f"/presupuestos/{pid}/facturar")).json()["factura_id"]
        await emitir(f1)
        vieja = comprobante(conn_de_tenant, libre.cid, f1)
        conn = conn_de_tenant(libre.cid)
        CobroStore(conn, libre.cid).registrar(vieja, monto="40.00")
        gastos, trabajos = GastoStore(conn, libre.cid), TrabajoStore(conn, libre.cid)
        trabajos.imputar(gastos.crear(monto="5", categoria="otros")["id"], "comprobante", vieja)
        anular(libre, 1)
        assert trabajos.resolver("presupuesto", pid)["comprobante"] == vieja      # no hay otra: la última
        f2 = (await cli.post(f"/presupuestos/{pid}/facturar")).json()["factura_id"]
        await emitir(f2)
        nueva = comprobante(conn_de_tenant, libre.cid, f2)
        total = (await leer())["total"]
        with conn_de_tenant(libre.cid)() as c, c.cursor() as cur:
            cur.execute("SELECT total FROM uc_factory.afip_comprobantes WHERE cliente_id=%s AND id=%s",
                        (libre.cid, nueva))
            assert f"{cur.fetchone()[0]:.2f}" == total                  # el borrador nuevo llegó entero
        CobroStore(conn, libre.cid).registrar(nueva, monto="10.00")
        margenes = [trabajos.margen(e, r) for e, r in
                    (("presupuesto", pid), ("comprobante", vieja), ("comprobante", nueva))]
        assert margenes[0]["trabajo"]["presupuesto"] == pid
        assert margenes[0]["trabajo"]["comprobante"] == nueva
        assert margenes[0] == margenes[1] == margenes[2]
        assert (margenes[0]["cobrado"], margenes[0]["gastado"], margenes[0]["gastos_imputados"]) \
            == ("50.00", "5.00", 1)
        g4 = InteligenciaQueries(conn, libre.cid).margen_por_trabajo()
        assert [(t["eslabon"], t["ref"]) for t in g4["trabajos"] + g4["sin_ingreso"]] == [("presupuesto", pid)]

    try:
        con(libre, conn_de_tenant, guion)
    finally:
        with conn_de_tenant(libre.cid)() as c, c.cursor() as cur:
            for t in ("copiloto_cobros", "copiloto_gastos"):
                cur.execute(f"DELETE FROM uc_factory.{t} WHERE cliente_id=%s", (libre.cid,))


def test_factura_de_nombre_viejo_anulada_no_abre_dos_borradores(libre, conn_de_tenant):
    async def guion(cli, pid, emitir, leer):
        store = PresupuestoStore(conn_de_tenant(libre.cid), libre.cid)
        store.marcar_factura(pid, "abc123")
        insertar_comprobante(conn_de_tenant, libre.cid, "abc123")
        assert (await leer())["factura_id"] is None
        primero = (await cli.post(f"/presupuestos/{pid}/facturar")).json()
        segundo = (await cli.post(f"/presupuestos/{pid}/facturar")).json()
        assert primero["factura_id"].startswith(f"presu-{pid}-r")
        assert segundo == {"factura_id": primero["factura_id"], "borrador_nuevo": False}
    con(libre, conn_de_tenant, guion)


def test_corte_entre_abrir_y_atar_y_doble_toque_dan_un_solo_borrador(libre, conn_de_tenant, monkeypatch):
    async def guion(cli, pid, emitir, leer):
        await emitir((await cli.post(f"/presupuestos/{pid}/facturar")).json()["factura_id"])
        anular(libre, 1)
        atar = PresupuestoStore.marcar_factura

        def cortado(self, *a):
            monkeypatch.setattr(PresupuestoStore, "marcar_factura", atar)
            raise ConnectionError("corte al atar")
        monkeypatch.setattr(PresupuestoStore, "marcar_factura", cortado)
        with pytest.raises(ConnectionError):
            await cli.post(f"/presupuestos/{pid}/facturar")
        r = (await cli.post(f"/presupuestos/{pid}/facturar")).json()
        assert r["borrador_nuevo"] is False and (await leer())["factura_id"] == r["factura_id"]

        # 30 presupuestos anulados, dos toques a la vez en cada uno: siempre un solo borrador.
        for i in range(30):
            otro = (await cli.post("/presupuestos", json=_BODY)).json()["presupuesto"]["id"]
            store = PresupuestoStore(conn_de_tenant(libre.cid), libre.cid)
            store.marcar_factura(otro, f"presu-{otro}")
            insertar_comprobante(conn_de_tenant, libre.cid, f"presu-{otro}", nro=1000 + i)
            dos = await asyncio.gather(*[cli.post(f"/presupuestos/{otro}/facturar") for _ in range(2)])
            assert [x.status_code for x in dos] == [200, 200]
            assert len({x.json()["factura_id"] for x in dos}) == 1
            assert sorted(x.json()["borrador_nuevo"] for x in dos) == [False, True]
    con(libre, conn_de_tenant, guion)


@pytest.fixture
def cuentas(conn_de_tenant):
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    yield a, b
    for cid in (a, b):
        with conn_de_tenant(cid)() as c, c.cursor() as cur:
            for t in ("copiloto_eventos", "copiloto_presupuesto_items", "copiloto_presupuestos",
                      "afip_comprobantes"):
                cur.execute(f"DELETE FROM uc_factory.{t} WHERE cliente_id=%s", (cid,))


def alta(store, **kw):
    return store.crear_idem(concepto="Trabajo", receptor={"nombre": "Ana"},
                            items=[{"descripcion": "Item", "cantidad": 1, "precio_unitario": 10}], **kw)


@pytest.fixture
def sin_rls(conn_de_tenant, cuentas):
    """RLS sin forzar: el dueño de la tabla ve todo y sólo el `WHERE`/`ON` por cuenta las separa."""
    def poner(modo):
        with conn_de_tenant(cuentas[0])() as c, c.cursor() as cur:
            for t in ("copiloto_presupuestos", "afip_comprobantes"):
                cur.execute(f"ALTER TABLE uc_factory.{t} {modo} ROW LEVEL SECURITY")
    yield lambda: poner("NO FORCE")
    poner("FORCE")


def test_adversarial_sin_rls_el_comprobante_de_otra_cuenta_no_cuenta(conn_de_tenant, cuentas, sin_rls):
    a, b = cuentas
    store = PresupuestoStore(conn_de_tenant(a), a)
    pid = alta(store)[0]["id"]
    store.marcar_factura(pid, f"presu-{pid}")
    # B guarda comprobantes con el nombre de workflow de A: uno emitido y uno anulado.
    for nro, estado in ((1, "emitida"), (2, "anulada")):
        with conn_de_tenant(b)() as c, c.cursor() as cur:
            cur.execute(_INSERT_COMPROBANTE.replace("1, 1, 'C-1'", f"1, {nro}, 'C-1'"),
                        (b, CUIT, estado, None, web._wf_id_factura(a, f"presu-{pid}")))
    sin_rls()
    p = store.detalle(pid)
    assert (p["facturado"], p["factura_id"]) == (False, f"presu-{pid}")
    assert store.proxima_factura_id(pid) == f"presu-{pid}"
    assert store.ids_con_factura_vigente() == set()
    assert TrabajoStore(conn_de_tenant(a), a).resolver("presupuesto", pid)["comprobante"] is None


def test_el_listado_con_muchos_comprobantes_tarda_menos_de_100_ms(conn_de_tenant, cuentas):
    a, _ = cuentas
    store = PresupuestoStore(conn_de_tenant(a), a)
    ids = [alta(store)[0]["id"] for _ in range(50)]
    for pid in ids:
        store.marcar_factura(pid, f"presu-{pid}")
    with conn_de_tenant(a)() as c, c.cursor() as cur:
        cur.execute(
            "INSERT INTO uc_factory.afip_comprobantes (cliente_id, cuit, tipo_cbte, punto_venta, nro, cae, total, "
            "estado, workflow_id) SELECT %s, %s, 11, 1, g, 'C-1', 100, 'anulada', "
            "%s || (%s::int[])[1 + g %% 50] || '-r' || g FROM generate_series(1, 2000) g",
            (a, CUIT, web._wf_id_factura(a, "presu-"), ids))
    with closing(psycopg2.connect(os.environ["DATABASE_URL"])) as c:
        c.autocommit = True
        with c.cursor() as cur:
            for tabla in ("afip_comprobantes", "copiloto_presupuestos"):
                cur.execute(f"ANALYZE uc_factory.{tabla}")
    tiempos = []
    for _ in range(3):
        desde = time.perf_counter()
        assert len(store.listar(limit=50)) == 50
        tiempos.append(time.perf_counter() - desde)
    assert min(tiempos) < 0.1, tiempos


class _LeeElMismoNumero:
    """Conexión que espera a las demás después de leer el `max(numero)`: todas calculan el mismo."""

    def __init__(self, conn, barrera):
        self.__dict__.update(conn=conn, barrera=barrera)

    def __getattr__(self, nombre):
        return getattr(self.conn, nombre)

    def __setattr__(self, nombre, valor):
        setattr(self.conn, nombre, valor)

    def cursor(self):
        cur, barrera = self.conn.cursor(), self.barrera

        class Cursor:
            def __enter__(self):
                return self

            def __exit__(self, *e):
                cur.close()

            def __getattr__(self, nombre):
                return getattr(cur, nombre)

            def execute(self, sql, params=None):
                cur.execute(sql, params)
                if "max(numero)" in sql:
                    barrera()
        return Cursor()


@pytest.mark.parametrize("cuantas,clave", [(2, None), (3, None), (2, "distinta"), (3, "distinta"), (3, "misma")])
def test_altas_a_la_vez_quedan_todas_con_numeros_seguidos(conn_de_tenant, cuentas, cuantas, clave):
    a, _ = cuentas
    juntas, ya = threading.Barrier(cuantas, timeout=20), threading.local()

    def una_vez():
        if not getattr(ya, "paso", False):
            ya.paso = True
            juntas.wait()

    def crear(i):
        real = conn_de_tenant(a)
        store = PresupuestoStore(lambda: _LeeElMismoNumero(real(), una_vez), a)
        return alta(store, idem_key={None: None, "distinta": f"k{i}", "misma": "k"}[clave])

    with ThreadPoolExecutor(cuantas) as hilos:
        hechas = list(hilos.map(crear, range(cuantas)))
    filas = PresupuestoStore(conn_de_tenant(a), a).listar()
    esperadas = 1 if clave == "misma" else cuantas
    assert sorted(f["numero"] for f in filas) == list(range(1, esperadas + 1))
    assert all(f["cantidad_items"] == 1 for f in filas)
    assert sum(not repetido for _, repetido in hechas) == esperadas


def test_el_alta_reintenta_con_tope_y_solo_el_choque_de_numero(conn_de_tenant, cuentas, monkeypatch):
    a, _ = cuentas
    store = PresupuestoStore(conn_de_tenant(a), a)
    alta(store, idem_key="k")
    intentos = []
    insertar = PresupuestoStore._insertar

    def contado(self, **kw):
        intentos.append(1)
        return insertar(self, **kw)
    monkeypatch.setattr(PresupuestoStore, "_insertar", contado)

    # Choque de la clave (no de número), sin fila que releer: un solo intento.
    monkeypatch.setattr(PresupuestoStore, "_por_idem_key", lambda self, k: None)
    with pytest.raises(psycopg2.errors.UniqueViolation):
        alta(store, idem_key="k")
    assert len(intentos) == 1

    # Choque de número en todos los intentos: el primero más tres, y el error de siempre.
    intentos.clear()

    class Trabado(_LeeElMismoNumero):
        def cursor(self):
            cur = super().cursor()
            cur.fetchone_real = cur.__getattr__("fetchone")
            ultimo = []
            ejecutar = cur.execute

            def execute(sql, params=None):
                ultimo[:] = [sql]
                ejecutar(sql, params)
            cur.execute = execute
            cur.fetchone = lambda: (1,) if "max(numero)" in ultimo[0] else cur.fetchone_real()
            return cur

    real = conn_de_tenant(a)
    trabado = PresupuestoStore(lambda: Trabado(real(), lambda: None), a)
    with pytest.raises(psycopg2.errors.UniqueViolation):
        alta(trabado)
    assert len(intentos) == 4
    assert len(store.listar()) == 1


def test_una_real_frena_con_la_cuenta_en_pruebas_sin_otra_que_lo_tape(libre, conn_de_tenant):
    credencial(libre, conn_de_tenant, "prod")

    async def guion(cli, pid, emitir, leer):
        await emitir((await cli.post(f"/presupuestos/{pid}/facturar")).json()["factura_id"])
        credencial(libre, conn_de_tenant, "dev")
        assert (await leer())["facturado"] is True
        assert (await cli.post(f"/presupuestos/{pid}/facturar")).status_code == 409
    con(libre, conn_de_tenant, guion)


def test_presu_1_no_es_presu_10_al_buscar_las_de_un_presupuesto(conn_de_tenant, cuentas):
    a, _ = cuentas
    store = PresupuestoStore(conn_de_tenant(a), a)
    pid = alta(store)[0]["id"]
    for nro, nombre in ((1, f"presu-{pid}0"), (2, f"presu-{pid}0-r7")):
        insertar_comprobante(conn_de_tenant, a, nombre, nro=nro)
    assert store.proxima_factura_id(pid) == f"presu-{pid}"
    assert TrabajoStore(conn_de_tenant(a), a).resolver("presupuesto", pid)["comprobante"] is None


def test_una_vigente_que_ya_no_es_la_atada_sigue_frenando(conn_de_tenant, cuentas):
    """Pasó a producción, abrió el borrador que sigue y volvió a pruebas: la de `presu-N` vuelve a contar."""
    a, _ = cuentas
    store = PresupuestoStore(conn_de_tenant(a), a)
    pid, otro = alta(store)[0]["id"], alta(store)[0]["id"]
    insertar_comprobante(conn_de_tenant, a, f"presu-{pid}", estado="emitida")
    store.marcar_factura(pid, f"presu-{pid}-r999")
    p = store.detalle(pid)
    assert (p["facturado"], p["factura_id"]) == (True, f"presu-{pid}-r999")
    assert store.ids_con_factura_vigente() == {pid}
    with pytest.raises(PresupuestoFacturado):
        store.cambiar_estado(pid, "desestimado")
    # sin borrador atado y con vigentes en la cuenta, el otro se puede marcar como no tomado
    assert store.cambiar_estado(otro, "desestimado")["estado"] == "desestimado"
