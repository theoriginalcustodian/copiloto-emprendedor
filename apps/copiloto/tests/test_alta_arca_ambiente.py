"""E1.176, ampliación 1: un ambiente queda activo al vincularse por primera vez y después lo cambia sólo la persona.

Almacenes de ARCA contra Postgres real; proveedor y ARCA simulados."""
import threading
from datetime import timedelta

import pytest

import afip_onboarding_activities as acts
from afip_credential_store import AfipCredentialStore
from test_afip_onboarding import CLAVE
from test_alta_arca_completa import (CON_BASE, CUIT, EN_LINEA, TENANT, Proveedor, Rutas, _Crypto, _emitido_hace,
                                     alta, armar, base, cuenta_que_factura, pv)  # noqa: F401
from test_certificado_por_vencer import _certificado

OK = ["wsfe"]
DOS = [pytest.param(300, id="anda"), pytest.param(10, id="renueva")]


class _Gancho(_Crypto):
    """Corre algo justo en el medio de `save`."""
    hacer = None

    def encrypt(self, texto):
        hacer, self.hacer = self.hacer, None
        if hacer:
            hacer()
        return super().encrypt(texto)


@pytest.fixture
def real(base, monkeypatch):  # noqa: F811
    (cid,) = base.sembrar(1)

    class Real:
        proveedor = Proveedor((pv(3),))
        crypto = _Gancho()
        store = AfipCredentialStore(lambda: base.conn(cid), cid, crypto)       # el del proceso de fondo
        persona = AfipCredentialStore(lambda: base.conn(cid), cid, _Crypto())  # el de sus pedidos

        def vincular(self, *ambientes, dias=300):
            for a in ambientes:
                self.persona.save(CUIT, cert=_certificado(dias), key="v", ambiente=a, ws_autorizados=OK)

        def activo(self):
            return (self.persona.get(CUIT) or {}).get("ambiente")

        def rutas(self):
            r = Rutas(admin=True)
            r.cred["a"], r.perfiles["a"], r.handoff = self.persona, self.perfiles, self.handoff
            return r

        def pedir(self, ruta, ambiente, r=None):
            cuerpo = {"cuit": CUIT, "ambiente": ambiente}
            if ruta == "conectar":
                cuerpo |= {"usuario": CUIT, "clave_fiscal": CLAVE}
            res = (r or self.rutas()).http.post(f"/afip/{ruta}", json=cuerpo)
            assert res.status_code == 200, res.text

    caso = Real()
    caso.handoff, _, caso.perfiles = armar(monkeypatch, caso.proveedor, actual=3)
    acts._cred_store_factory = lambda _: caso.store
    yield caso
    with base.conn(cid) as conn, conn.cursor() as cur:
        cur.execute("DELETE FROM uc_factory.afip_credentials WHERE cliente_id=%s", (cid,))


def _en_la_consulta(proveedor, hacer):
    original = proveedor.getLastVoucher

    def consulta(punto, tipo):
        proveedor.getLastVoucher = original
        hacer()
        return original(punto, tipo)

    proveedor.getLastVoucher = consulta


def _a_la_vez(*trabajos):
    errores = []

    def correr(trabajo):
        try:
            trabajo()
        except Exception as exc:  # noqa: BLE001
            errores.append(type(exc).__name__)

    hilos = [threading.Thread(target=correr, args=(t,)) for t in trabajos]
    [h.start() for h in hilos]
    [h.join() for h in hilos]
    return errores


# ── (m) el proceso de fondo no cambia lo que eligió la persona ──────────────────────────────────

@CON_BASE
@pytest.mark.parametrize("dias", DOS)
def test_m_volver_a_pruebas_antes_de_que_arranque_el_alta(real, dias):
    real.vincular("dev", "prod", dias=dias)
    r = real.rutas()
    real.pedir("conectar", "prod", r)
    real.pedir("ambiente", "dev", r)
    acts._dar_de_alta_sync(TENANT, CUIT, r.arrancados[0][2], "prod")
    assert real.activo() == "dev"


@CON_BASE
@pytest.mark.parametrize("dias", DOS)
def test_m_ida_y_vuelta_en_el_medio_del_alta(real, dias):
    real.vincular("prod", "dev", dias=dias)

    def ida_y_vuelta():
        real.persona.activar(CUIT, "prod")
        real.persona.activar(CUIT, "dev")

    _en_la_consulta(real.proveedor, ida_y_vuelta)
    assert alta(real.handoff)["ok"]
    assert real.activo() == "dev"


@CON_BASE
def test_m_cambiar_mientras_se_guarda_la_renovacion(real):
    real.vincular("dev", "prod", dias=10)
    real.crypto.hacer = lambda: real.persona.activar(CUIT, "dev")
    alta(real.handoff)
    assert real.activo() == "dev"


@CON_BASE
def test_m_volver_a_pruebas_despues_de_guardada_la_primera_vinculacion(real):
    real.vincular("dev")
    original = real.proveedor._correr

    def correr(nombre, params):
        if nombre == "list-sales-points":
            real.persona.activar(CUIT, "prod")
            real.persona.activar(CUIT, "dev")
        return original(nombre, params)

    real.proveedor._correr = correr
    assert alta(real.handoff)["ok"]
    assert real.activo() == "dev"


@CON_BASE
@pytest.mark.parametrize("antes", [(), ("dev",)], ids=["cuenta-nueva", "con-pruebas-activo"])
def test_m_la_primera_vinculacion_deja_activo_lo_vinculado(real, antes):
    real.vincular(*antes)
    real.pedir("conectar", "prod")
    assert alta(real.handoff)["ok"]
    assert real.activo() == "prod"


# ── (n) pedirlo lo activa en el momento ─────────────────────────────────────────────────────────

@CON_BASE
@pytest.mark.parametrize("ruta", ["conectar", "comprobar"])
@pytest.mark.parametrize("en_curso", [False, True])
def test_n_conectar_y_comprobar_activan_lo_pedido(real, ruta, en_curso):
    real.vincular("prod", "dev")
    r = real.rutas()
    r.ya_hay, r.progreso = en_curso, {"paso": "verificando", "ambiente": "prod"}
    real.pedir(ruta, "prod", r)
    assert real.activo() == "prod"


@CON_BASE
@pytest.mark.parametrize("ruta", ["conectar", "comprobar"])
def test_n_si_el_pedido_no_arranca_no_cambia_el_ambiente(real, ruta):
    real.vincular("prod", "dev")
    r = real.rutas()

    class _Cae:
        def append(self, _):
            raise RuntimeError("Temporal caído")

    r.arrancados = _Cae()
    with pytest.raises(RuntimeError):
        real.pedir(ruta, "prod", r)
    assert real.activo() == "dev"


# ── (o) cambios a la vez y cortes ───────────────────────────────────────────────────────────────

@CON_BASE
def test_o_dos_cambios_a_la_vez_dejan_siempre_uno_activo(real):
    real.vincular("dev", "prod")
    errores = _a_la_vez(*(lambda a=a: [real.persona.activar(CUIT, a) for _ in range(40)] for a in ("dev", "prod")))
    assert not errores and real.activo() in ("dev", "prod")


@CON_BASE
def test_o_guardar_los_dos_a_la_vez_no_pierde_ningun_certificado(real, base):  # noqa: F811
    for _ in range(25):
        errores = _a_la_vez(*(lambda a=a: real.vincular(a) for a in ("dev", "prod")))
        assert not errores and real.persona.ambientes_vinculados(CUIT) == ["dev", "prod"]
        assert real.activo() in ("dev", "prod")
        with base.conn(real.persona._cid) as conn, conn.cursor() as cur:
            cur.execute("DELETE FROM uc_factory.afip_credentials WHERE cliente_id=%s", (real.persona._cid,))


@CON_BASE
def test_o_un_corte_al_guardar_no_deja_sin_ambiente(real):
    real.vincular("dev")

    def cae():
        raise RuntimeError("se cayó el worker")

    real.crypto.hacer = cae
    with pytest.raises(RuntimeError):
        real.store.save(CUIT, cert="c", key="k", ambiente="prod", ws_autorizados=OK)
    assert real.activo() == "dev"


@CON_BASE
def test_o_renovar_el_activo_no_lo_apaga(real):
    real.vincular("prod")
    real.store.save(CUIT, cert="c", key="k", ambiente="prod", ws_autorizados=OK)
    assert real.activo() == "prod"


# ── (p) vencido ─────────────────────────────────────────────────────────────────────────────────

def _vencida(monkeypatch, proveedor, *, actual=3):
    handoff, cred, perfiles, _ = cuenta_que_factura(monkeypatch, proveedor, actual=actual)
    vencido = _emitido_hace(48, vence_en=timedelta(hours=-1))
    cred.save(CUIT, cert=vencido, key="v", ambiente="prod", ws_autorizados=OK)
    return handoff, cred, perfiles, vencido


def test_p_vencido_no_conserva_un_punto_de_factura_en_linea(monkeypatch):
    proveedor = Proveedor((pv(1, EN_LINEA),))
    handoff, _, perfiles, _ = _vencida(monkeypatch, proveedor, actual=1)
    proveedor.rechazo = "cms.cert.expired"
    original = proveedor._correr

    def correr(nombre, params):
        if nombre.startswith("auth-"):
            proveedor.rechazo = None
        return original(nombre, params)

    proveedor._correr = correr
    assert alta(handoff)["ok"]
    assert perfiles.get(CUIT)["punto_venta"] == 2


def test_p_vencido_no_conserva_el_punto_que_arca_rechaza(monkeypatch):
    handoff, _, perfiles, _ = _vencida(monkeypatch, Proveedor((pv(3, "Rotulo raro"),), rechazo="(11002) no"))
    alta(handoff)
    assert perfiles.get(CUIT)["punto_venta"] == 4


def test_p_vencido_se_reemplaza_aunque_arca_todavia_conteste(monkeypatch):
    handoff, cred, _, vencido = _vencida(monkeypatch, Proveedor((pv(3),), nuevo_no_vale=True))
    alta(handoff)
    assert cred.get(CUIT, "prod")["cert"] != vencido


def test_p_revocado_con_un_rotulo_que_no_se_reconoce_conserva_el_punto(monkeypatch):
    proveedor = Proveedor((pv(3, "Rotulo raro"),), rechazo="certificado revocado")
    handoff, _, perfiles, _ = cuenta_que_factura(monkeypatch, proveedor)
    alta(handoff)
    assert (perfiles.get(CUIT)["punto_venta"], proveedor.corrio("create-sales")) == (3, 0)


# ── (q) un certificado recién creado que todavía no contesta ────────────────────────────────────

@pytest.mark.parametrize("actual", [0, 1], ids=["sin-punto", "el-1-de-la-app-anterior"])
def test_q_reintentar_con_el_primero_demorado_no_crea_otro(monkeypatch, actual):
    monkeypatch.setattr("test_alta_arca_completa._certificado", lambda _: _emitido_hace(0))
    proveedor = Proveedor(falla={"create-sales": "Falta cargar un domicilio en ARCA"})
    handoff, _, perfiles = armar(monkeypatch, proveedor, actual=actual)
    alta(handoff)
    proveedor.rechazo = "(600) ValidacionDeToken"
    for _ in range(3):
        alta(handoff)
    assert proveedor.corrio("create-cert") == 1
    proveedor.falla = {}
    assert alta(handoff)["ok"] and perfiles.get(CUIT)["punto_venta"] == 1


def test_q_pasadas_las_24_horas_la_clave_crea_otro(monkeypatch):
    proveedor = Proveedor((pv(1),), rechazo="(600) x")
    handoff, cred, _ = armar(monkeypatch, proveedor, actual=1)
    cred.save(CUIT, cert=_emitido_hace(25), key="k", ambiente="prod", ws_autorizados=OK)
    alta(handoff)
    assert proveedor.corrio("create-cert") == 1
