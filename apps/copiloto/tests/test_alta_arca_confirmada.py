"""E1.176, ampliación 1: «puede facturar» sale de lo que ARCA contestó con ese certificado y ese punto, guardado.

Nunca del avance, de un valor por defecto ni de que falte el historial. Base real; ARCA y proveedor simulados."""
import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

import afip_onboarding_activities as acts
import afip_onboarding_workflow as wf
import grafo_mapeo
from afip_credential_store import AfipCredentialStore
from test_alta_arca_completa import (CON_BASE, CUIT, TENANT, Perfiles, Proveedor, Rutas, _Crypto, _emitido_hace,
                                     alta, armar, base, cuenta_que_factura, pv)  # noqa: F401
from test_certificado_por_vencer import _certificado

AHORA = datetime.now(timezone.utc)
RECHAZADO = "sin_confirmar: certificado_rechazado: x"
DUDA = "sin_confirmar: timeout"
HABILITADO = {"paso": "habilitado", "terminado": True, "ok": True, "accion": None, "ambiente": "prod"}


@pytest.fixture
def g(base):  # noqa: F811
    cid, otra = base.sembrar(2)

    class Caso:
        cuenta, ajena = cid, otra
        cert = _emitido_hace(48)

        def store(self, cuenta=None, conexion=None):
            c = cuenta or cid
            return AfipCredentialStore(lambda: base.conn(conexion or c), c, _Crypto())

        def rutas(self, punto=1, condicion="monotributo"):
            r = Rutas(admin=True)
            r.cred["a"], r.perfiles["a"] = self.store(), Perfiles()
            r.perfiles["a"].save(CUIT, condicion_iva=condicion, punto_venta=punto)
            self.store().save(CUIT, cert=self.cert, key="k", ambiente="prod", ws_autorizados=["wsfe"])
            return r

        def facturar(self, *, punto=1, ambiente="prod", hace=timedelta(0), cuenta=None, tipo=11,
                     estado="emitida"):
            c = cuenta or cid
            with base.conn(c) as conn, conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO uc_factory.afip_comprobantes (cliente_id,cuit,tipo_cbte,punto_venta,nro,cae,total,"
                    "estado,ambiente,created_at) VALUES (%s,%s,%s,%s,7,'1',1,%s,%s,now()-%s)",
                    (c, CUIT, tipo, punto, estado, ambiente, hace))

        def anotar(self, sirve, *, punto=1, cert=None, codigo=None, cuenta=None, preguntado=None):
            self.store(cuenta).anotar_comprobacion(
                CUIT, "prod", punto, cert=cert or self.cert, sirve=sirve, preguntado=preguntado,
                resultado=codigo and wf.resultado_de_codigo(codigo))

        def eventos(self):
            with base.conn(cid) as conn, conn.cursor() as cur:
                cur.execute("SELECT entidad_tipo, entidad_id, evento, campo, datos FROM uc_factory.copiloto_eventos "
                            "WHERE cliente_id=%s", (cid,))
                return cur.fetchall()

    yield Caso()
    for c in (cid, otra):
        with base.conn(c) as conn, conn.cursor() as cur:
            for tabla in ("afip_comprobantes", "copiloto_eventos", "afip_credentials"):
                cur.execute(f"DELETE FROM uc_factory.{tabla} WHERE cliente_id=%s", (c,))


@pytest.fixture
def con_alta(g, monkeypatch):
    """El alta real contra el almacén real, con la cuenta ya vinculada."""
    def preparar(proveedor, *, cert=None, actual=3):
        handoff, _, perfiles = armar(monkeypatch, proveedor, actual=actual)
        g.cert = cert or g.cert
        r = g.rutas(punto=actual)
        r.perfiles["a"] = perfiles
        acts._cred_store_factory = lambda _: g.store()
        return handoff, r
    return preparar


def ver(r):
    estado = r.estado()
    return estado["puede_facturar"], (estado["onboarding"] or {}).get("accion")


AVANCES = {
    "borrado": None,
    "no_disponible": {"paso": "consulta_no_disponible", "terminado": False, "ok": False, "accion": None},
    "fallido": {"paso": "fallido", "terminado": True, "ok": False, "accion": "clave", "ambiente": "prod"},
    "comprobando": {"paso": "verificando", "terminado": False, "ok": False, "accion": None, "ambiente": "prod"},
    "de_otro_ambiente": {"paso": "fallido", "terminado": True, "ok": False, "accion": "clave", "ambiente": "dev"},
}


# ── (r) la tabla, fila por fila ─────────────────────────────────────────────────────────────────

@CON_BASE
@pytest.mark.parametrize("avance", AVANCES)
def test_r_sin_respuesta_ni_facturas_no_puede(g, avance):
    r = g.rutas()
    r.progreso = AVANCES[avance]
    assert ver(r)[0] is False
    if avance == "borrado":
        assert ver(r) == (False, "comprobar")
    g.anotar(None, codigo=DUDA)
    assert ver(r)[0] is False


@CON_BASE
@pytest.mark.parametrize("avance", AVANCES)
@pytest.mark.parametrize("como", ["contesto_que_si", "ya_facturaba"])
def test_r_quien_factura_no_pierde_nada(g, avance, como):
    r = g.rutas()
    r.progreso = AVANCES[avance]
    g.anotar(True) if como == "contesto_que_si" else g.facturar()
    assert ver(r)[0] is True
    g.anotar(None, codigo=DUDA)
    assert ver(r)[0] is True


@CON_BASE
def test_r_un_no_lo_cambia_hasta_un_si_o_una_factura_posterior(g):
    r = g.rutas()
    g.facturar(hace=timedelta(hours=1))
    g.anotar(False, codigo=RECHAZADO)
    assert ver(r) == (False, "clave")
    g.anotar(None, codigo=DUDA)
    assert ver(r) == (False, "clave")           # una duda no tapa qué hacer con el «no»
    g.facturar(tipo=13)
    assert ver(r)[0] is True
    g.anotar(False, codigo=RECHAZADO)
    g.anotar(True)
    assert ver(r) == (True, None)


@CON_BASE
def test_r_otro_punto_certificado_o_ambiente_no_confirman(g):
    r = g.rutas()
    g.anotar(True, punto=3)
    g.anotar(True, cert="otro")
    g.facturar(punto=3)
    g.facturar(ambiente="dev")
    g.facturar(hace=timedelta(hours=72))        # de antes de este certificado
    assert ver(r) == (False, "comprobar")
    r.perfiles["a"].save(CUIT, condicion_iva="monotributo", punto_venta=3)
    assert ver(r)[0] is True


@CON_BASE
def test_r_cambiar_el_punto_despues_de_habilitada_empieza_de_nuevo(g):
    r = g.rutas(punto=3)
    g.anotar(True, punto=3)
    r.progreso = HABILITADO
    assert ver(r) == (True, None)
    r.perfiles["a"].save(CUIT, condicion_iva="monotributo", punto_venta=5)
    assert ver(r) == (False, "comprobar")


@CON_BASE
def test_r_las_facturas_sin_ambiente_valen_solo_con_uno_vinculado(g):
    r = g.rutas()
    g.facturar(ambiente=None)
    assert ver(r)[0] is True
    g.store().save(CUIT, cert=g.cert, key="k", ambiente="dev", ws_autorizados=["wsfe"])
    g.store().activar(CUIT, "prod")
    assert ver(r)[0] is False


@CON_BASE
def test_r_vencido_no_factura_aunque_haya_andado(g):
    g.cert = _emitido_hace(48, vence_en=timedelta(hours=-1))
    r = g.rutas()
    g.anotar(True)
    assert ver(r) == (False, "clave")


@CON_BASE
def test_r_ilegible_se_repone_comprobando(g):
    g.cert = "ILEGIBLE"
    r = g.rutas()
    g.facturar()
    assert ver(r) == (False, "comprobar")
    g.anotar(True)
    assert ver(r)[0] is True


@CON_BASE
@pytest.mark.parametrize("error,sigue", [
    ("(11002) no habilitado", False), ("certificado revocado", False), ("Bad Gateway", True), ("(600) x", True)])
def test_r_que_respuesta_de_arca_es_un_no(con_alta, g, error, sigue):
    _, r = con_alta(Proveedor((pv(3),), rechazo=error), cert=_certificado(300))
    g.anotar(True, punto=3)
    acts._verificar_habilitacion_sync(TENANT, CUIT, "prod")
    assert ver(r)[0] is sigue


@CON_BASE
def test_r_homologacion_no_confirma_produccion(con_alta, g):
    _, r = con_alta(Proveedor((pv(3),)), cert=_certificado(300))
    g.store().save(CUIT, cert=g.cert, key="k", ambiente="dev", ws_autorizados=["wsfe"])
    g.store().activar(CUIT, "prod")
    acts._verificar_habilitacion_sync(TENANT, CUIT, "dev")
    assert ver(r)[0] is False


@CON_BASE
@pytest.mark.parametrize("dias,nuevo_no_vale,ok", [(300, False, True), (10, False, True), (10, True, False)],
                         ids=["anda", "renueva", "renovacion-que-no-sale"])
def test_r_el_alta_deja_anotado_lo_que_arca_ya_contesto(con_alta, dias, nuevo_no_vale, ok):
    handoff, r = con_alta(Proveedor((pv(3),), nuevo_no_vale=nuevo_no_vale), cert=_certificado(dias))
    assert alta(handoff)["ok"] is ok
    assert ver(r)[0] is True


@CON_BASE
def test_r_un_corte_justo_despues_de_guardar_no_la_deja_sin_confirmar(con_alta, monkeypatch):
    handoff, r = con_alta(Proveedor((pv(3),)), cert=_certificado(10))
    g_store = AfipCredentialStore.save

    class _Muere(BaseException):
        pass

    def guarda_y_muere(self, *a, **k):
        g_store(self, *a, **k)
        raise _Muere

    monkeypatch.setattr(AfipCredentialStore, "save", guarda_y_muere)
    with pytest.raises(_Muere):
        alta(handoff)
    assert ver(r)[0] is True


# ── (s) y (t) el motivo sigue a la vista ────────────────────────────────────────────────────────

@CON_BASE
def test_s_el_punto_por_defecto_sin_poder_crear_otro_no_habilita(con_alta):
    handoff, r = con_alta(Proveedor(falla={"create-sales": "Falta cargar un domicilio"}),
                          cert=_certificado(300), actual=1)
    alta(handoff)
    estado = r.estado()
    assert estado["puede_facturar"] is False and "domicilio" in estado["onboarding"]["motivo"]


@CON_BASE
def test_t_exento_conserva_los_pasos_con_el_avance_borrado(g):
    r = g.rutas(punto=None, condicion="exento")
    g.anotar(None, punto=0, codigo="punto_de_venta_a_mano")
    onboarding = r.estado()["onboarding"]
    assert ver(r) == (False, "punto_venta") and onboarding["motivo"]


@CON_BASE
def test_t_vinculada_sin_punto_y_sin_nada_guardado_pide_la_clave(g):
    assert ver(g.rutas(punto=None)) == (False, "clave")


@CON_BASE
def test_t_un_motivo_viejo_se_va_cuando_llega_otro(g):
    r = g.rutas()
    g.anotar(None, codigo="punto_de_venta_pendiente: domicilio")
    assert "domicilio" in r.estado()["onboarding"]["motivo"]
    g.anotar(None, codigo=DUDA)
    assert "domicilio" not in r.estado()["onboarding"]["motivo"]


@pytest.mark.parametrize("patron,causa,texto", [m for m in wf._MOTIVOS_CONOCIDOS if m[0] != wf.SIN_REVISAR])
@pytest.mark.parametrize("prefijo", [wf.PUNTO_PENDIENTE, wf.SIN_REVISAR])
def test_t_lo_que_quedo_sin_hacer_no_tapa_ningun_motivo(prefijo, patron, causa, texto):
    obtenida, copia = wf._clasificar(f"{prefijo}: falló: {patron}")
    assert obtenida == causa and copia.endswith(texto)


# ── (u) respuestas en desorden ──────────────────────────────────────────────────────────────────

@CON_BASE
@pytest.mark.parametrize("vieja,nueva", [(True, False), (False, True)])
def test_u_la_consulta_mas_vieja_anotada_despues_no_gana(g, vieja, nueva):
    r = g.rutas()
    for sirve, hace in ((nueva, 1), (vieja, 5)):
        g.anotar(sirve, preguntado=AHORA - timedelta(minutes=hace))
    assert ver(r)[0] is nueva


@CON_BASE
@pytest.mark.parametrize("quien", ["comprobacion", "alta"])
def test_u_se_ordena_por_cuando_se_pregunto(con_alta, g, quien):
    proveedor = Proveedor((pv(3),))
    handoff, r = con_alta(proveedor, cert=_certificado(300))
    original = proveedor.getLastVoucher

    def tarda(punto, tipo):     # mientras contesta, una consulta posterior ya dijo lo contrario
        g.anotar(quien == "comprobacion", punto=3, codigo=None if quien == "comprobacion" else RECHAZADO)
        if quien == "comprobacion":
            raise Exception("(11002) no habilitado")
        return original(punto, tipo)

    proveedor.getLastVoucher = tarda
    alta(handoff) if quien == "alta" else acts._verificar_habilitacion_sync(TENANT, CUIT, "prod")
    assert ver(r)[0] is (quien == "comprobacion")


@CON_BASE
def test_u_el_si_es_del_punto_que_se_consulto(con_alta):
    proveedor = Proveedor((pv(3),))
    _, r = con_alta(proveedor, cert=_certificado(300))
    original = proveedor.getLastVoucher

    def cambia(punto, tipo):
        r.perfiles["a"].save(CUIT, condicion_iva="monotributo", punto_venta=8)
        return original(punto, tipo)

    proveedor.getLastVoucher = cambia
    assert acts._verificar_habilitacion_sync(TENANT, CUIT, "prod")["habilitado"]
    assert ver(r)[0] is False


# ── (v) y (w) anotar ────────────────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("caso", ["falta", "anda", "renueva"])
def test_v_si_no_se_puede_anotar_el_alta_termina_igual(monkeypatch, caso):
    falla = {"create-sales": "Falta cargar un domicilio"} if caso == "falta" else {}
    handoff, cred, _, _ = cuenta_que_factura(
        monkeypatch, Proveedor(() if caso == "falta" else (pv(3),), falla=falla), dias=10 if caso == "renueva" else 300)

    def cae(*a, **k):
        raise RuntimeError("base caída")

    cred.anotar_comprobacion = cae
    res = alta(handoff)
    assert "domicilio" in res["motivo"] if caso == "falta" else res["ok"]


@CON_BASE
def test_w_lo_guardado_no_trae_texto_ajeno_ni_el_certificado_y_el_grafo_lo_ignora(g):
    g.rutas()
    g.anotar(False, codigo=RECHAZADO + " SECRETO")
    ((tipo, entidad, evento, campo, datos),) = g.eventos()
    assert campo is None and "SECRETO" not in json.dumps(datos) and g.cert[30:60] not in json.dumps(datos)
    mapeador = grafo_mapeo.MapeadorEvento(negocio_key=g.cuenta, negocio_nombre="x")
    antes = repr(mapeador.datasets("grupo"))
    mapeador.procesar(SimpleNamespace(orden=1, entidad_tipo=tipo, entidad_id=entidad, evento=evento, campo=None,
                                      valor_a=None, datos=datos, ocurrido_en=AHORA))
    assert repr(mapeador.datasets("grupo")) == antes


def test_v_con_la_base_caida_el_motivo_llega_igual(monkeypatch):
    handoff, cred, _, _ = cuenta_que_factura(
        monkeypatch, Proveedor((), falla={"create-sales": "Falta cargar un domicilio"}))
    original, lecturas = cred.get, []

    def get(*a, **k):
        lecturas.append(1)
        if len(lecturas) > 1:       # la primera lectura es la del arranque
            raise RuntimeError("base caída")
        return original(*a, **k)

    cred.get = get
    assert "domicilio" in alta(handoff)["motivo"]


# ── (x) aislamiento y (y) costo ─────────────────────────────────────────────────────────────────

@CON_BASE
def test_x_lo_de_otra_cuenta_no_confirma(g):
    r = g.rutas()
    g.anotar(True, cuenta=g.ajena)
    g.facturar(cuenta=g.ajena)
    assert ver(r)[0] is False
    g.anotar(True)
    g.facturar()
    creds = {"cert": g.cert, "ambiente": "prod"}
    # El almacén de la otra sobre la conexión de ésta: ahí RLS deja ver lo de ésta y sólo el filtro lo tapa.
    cruzado = g.store(g.ajena, g.cuenta).comprobacion(CUIT, creds, 1)
    assert cruzado == {"confirmado": False, "resultado": None}


@CON_BASE
def test_y_la_consulta_no_recorre_todos_los_eventos_de_la_cuenta(g, base):  # noqa: F811
    g.rutas()
    with base.conn(g.cuenta) as conn, conn.cursor() as cur:
        cur.execute("INSERT INTO uc_factory.copiloto_eventos (cliente_id,entidad_tipo,entidad_id,evento,datos,"
                    "ocurrido_en) SELECT %s,'gasto',i::text,'creado','{}',now() FROM generate_series(1,60000) i",
                    (g.cuenta,))
        cur.execute("ANALYZE uc_factory.copiloto_eventos")
    consultas = []

    class _Cursor:
        def __init__(self, cur):
            self.cur = cur

        def __enter__(self):
            self.cur.__enter__()
            return self

        def __exit__(self, *a):
            return self.cur.__exit__(*a)

        def __getattr__(self, nombre):
            return getattr(self.cur, nombre)

        def execute(self, sql, params=None):
            consultas.append((sql, params))
            return self.cur.execute(sql, params)

    class _Conn:
        def __init__(self):
            self.conn = base.conn(g.cuenta)

        def cursor(self):
            return _Cursor(self.conn.cursor())

        def close(self):
            self.conn.close()

    AfipCredentialStore(_Conn, g.cuenta, _Crypto()).comprobacion(CUIT, {"cert": g.cert, "ambiente": "prod"}, 1)
    bloques = 0
    with base.conn(g.cuenta) as conn, conn.cursor() as cur:
        for sql, params in consultas:
            cur.execute("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql, params)
            plan = cur.fetchone()[0]
            plan = json.loads(plan) if isinstance(plan, str) else plan
            bloques += plan[0]["Plan"]["Shared Hit Blocks"] + plan[0]["Plan"]["Shared Read Blocks"]
    assert consultas and bloques < 60
