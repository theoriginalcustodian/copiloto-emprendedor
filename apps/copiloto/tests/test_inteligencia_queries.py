"""INTELIGENCIA DE NEGOCIO — la capa de queries, contra Postgres real.

Contra la base y no contra fakes, a propósito: lo que este módulo promete —que «Entró» son los TRES
orígenes, que un `JOIN` que no matchea no devuelva un cero prolijo, que un tenant no vea la caja de
otro— **vive en el SQL**. Un fake que devuelve lo que le pido confirmaría las tres cosas sin que
ninguna sea cierta.

El test central es el **control del §1.bis** (`test_control_del_1bis_...`): el contrato pide que se
CORRA, no que se lea —cargar un ingreso dictado y ver que «Entró» sube—. Un `JOIN` mal hecho devuelve
el mismo número prolijo sin protestar (`vacio-no-es-hallazgo-correr-el-control`); este test es
exactamente ese control, horneado en la suite.
"""
from __future__ import annotations

import datetime
import os
import uuid
from decimal import Decimal

import pytest

from cliente_store import ClienteStore
from cobro_store import CobroStore
from gasto_store import CATEGORIAS, GastoStore, hoy_del_negocio
from inteligencia_queries import DIAS_VENCIDO, InteligenciaQueries, variacion_pct
from presupuesto_store import PresupuestoStore
from trabajo_store import TrabajoStore

necesita_pg = pytest.mark.skipif(not os.environ.get("DATABASE_URL"),
                                 reason="requiere Postgres del VPS (DATABASE_URL)")


@pytest.fixture
def tenants(conn_de_tenant):
    """Dos tenants sintéticos —A y B— y el barrido de TODO lo que esta prueba escriba.

    `copiloto_eventos` entra en el barrido: los stores loguean ahí desde el hito 5 §1.1, y si no se
    limpia, cada corrida deja huérfanos en producción (la lección que ese hito pagó caro).

    Con RLS hay que borrar UNA VEZ POR TENANT, con la conexión de ese tenant — una sola conexión no
    puede ver (ni borrar) las filas de ambos a la vez."""
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    yield a, b
    for cid in (a, b):
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            for t in ("copiloto_cobros", "copiloto_gastos", "mp_payments", "afip_comprobantes",
                      "copiloto_presupuesto_items", "copiloto_presupuestos", "copiloto_eventos",
                      "copiloto_clientes"):
                cur.execute(f"DELETE FROM uc_factory.{t} WHERE cliente_id = %s", (cid,))
        conn.close()


# ── helpers de inserción (el territorio, no un sustituto) ────────────────────────────────────────

def _dia_del_negocio(dias_atras: int = 0) -> datetime.date:
    """El "hoy" del NEGOCIO (UTC−3), no el de Postgres.

    Estos helpers escribían `CURRENT_DATE`, que Postgres evalúa en la zona del servidor —UTC en el
    CI—, mientras las queries que se están probando recortan el mes con `hoy_del_negocio()`. Las dos
    definiciones difieren durante las 3 horas de la noche argentina en que allá ya es el día
    siguiente: entre las 21:00 y las 00:00 del último día del mes, las filas se escribían en el mes
    entrante y las consultas seguían mirando el que terminaba, así que TODO leía `0.00`.

    No es hipotético — es lo que pasó: 7 tests de este archivo se pusieron rojos en el CI del
    2026-08-01T00:19Z, cuando en Argentina eran las 21:19 del 31/7. Y estaba escrito de antemano en
    el docstring de `hoy_del_negocio`, que explica por qué la columna `fecha` **no tiene DEFAULT en
    SQL**: *"dos definiciones de 'hoy' que divergen 3 horas por día es exactamente el tipo de bug que
    aparece sólo a veces, de noche, y se cierra como 'no reproducible'"*. El fixture reintrodujo por
    la puerta de atrás la trampa que el store había cerrado por la de adelante.
    """
    return hoy_del_negocio() - datetime.timedelta(days=dias_atras)


def _comprobante(conn_de_tenant, cid, total, *, nro=1, estado="emitida", dias_atras=0,
                 receptor="Cliente Uno", tipo_cbte=6):
    conn = conn_de_tenant(cid)()
    with conn.cursor() as cur:
        cur.execute("""INSERT INTO uc_factory.afip_comprobantes
                       (cliente_id, cuit, tipo_cbte, punto_venta, nro, cae,
                        fecha_emision, total, estado, receptor_nombre)
                       VALUES (%s,'30712345678',%s,1,%s,'CAE-TEST',
                               %s, %s, %s, %s) RETURNING id""",
                    (cid, tipo_cbte, nro, _dia_del_negocio(dias_atras), total, estado, receptor))
        return cur.fetchone()[0]


def _gasto(conn_de_tenant, cid, monto, *, categoria="otros", dias_atras=0):
    conn = conn_de_tenant(cid)()
    with conn.cursor() as cur:
        cur.execute("""INSERT INTO uc_factory.copiloto_gastos (cliente_id, monto, fecha, categoria)
                       VALUES (%s, %s, %s, %s)""",
                    (cid, monto, _dia_del_negocio(dias_atras), categoria))


def _mp_payment(conn_de_tenant, cid, amount, *, status="approved", pid=None):
    conn = conn_de_tenant(cid)()
    with conn.cursor() as cur:
        cur.execute("""INSERT INTO uc_factory.mp_payments
                       (cliente_id, payment_id, seller_user_id, status, amount, occurred_at)
                       VALUES (%s, %s, 'seller-1', %s, %s, now())""",
                    (cid, pid or str(uuid.uuid4()), status, amount))


def _ingresos_portada(q):
    return Decimal(q.portada()["mes"]["ingresos"])


# ── el control del §1.bis: el DoD, corrido ───────────────────────────────────────────────────────

@necesita_pg
def test_control_del_1bis_un_ingreso_dictado_hace_subir_ENTRO(conn_de_tenant, tenants):
    """🔴 El control del contrato §1.bis, CORRIDO, no leído. Cargar un ingreso dictado y verificar que
    «Entró» (mes.ingresos) sube exactamente por ese monto. Si el SQL leyera una tabla sola, este número
    no se movería y la caja mentiría con un número prolijo."""
    a, _ = tenants
    q = InteligenciaQueries(conn_de_tenant(a), a)
    antes = _ingresos_portada(q)

    CobroStore(conn_de_tenant(a), a).registrar_suelto(monto="85000.00", medio="efectivo",
                                                 cliente_nombre="Panadería Los Tilos")

    despues = _ingresos_portada(q)
    assert despues - antes == Decimal("85000.00"), "un ingreso dictado tiene que subir «Entró»"
    # Y también en el mes actual de la serie: la portada y el gráfico leen la MISMA definición (§0).
    serie = q.portada()["serie_mensual"]
    assert Decimal(serie[-1]["ingresos"]) >= Decimal("85000.00")


@necesita_pg
def test_ENTRO_son_los_TRES_origenes_y_el_MP_no_aprobado_no_cuenta(conn_de_tenant, tenants):
    """«Entró» = cobros de factura + dictados + MercadoPago aprobado. Un pago MP `pending` NO entra:
    todavía no es plata que entró."""
    a, _ = tenants
    comp = _comprobante(conn_de_tenant, a, "1000.00")
    CobroStore(conn_de_tenant(a), a).registrar(comp, monto="1000.00")          # factura
    CobroStore(conn_de_tenant(a), a).registrar_suelto(monto="500.00", medio="efectivo")  # dictado
    _mp_payment(conn_de_tenant, a, "300.00", status="approved")             # MP aprobado
    _mp_payment(conn_de_tenant, a, "999.00", status="pending")              # MP pendiente → NO cuenta

    assert _ingresos_portada(InteligenciaQueries(conn_de_tenant(a), a)) == Decimal("1800.00")


def _webhook_mp_aprobado(conn_de_tenant, cid, amount, *, pid=None, instante=None):
    """Las DOS escrituras que hace el webhook real por un pago aprobado, con el MISMO dict de payment.

    🔴 Por qué no alcanza `_mp_payment`: ese helper escribe sólo `mp_payments` y codifica el estado
    ANTERIOR al 2026-10-06. Desde `9e4a70dc` el webhook además registra el ingreso en
    `copiloto_cobros` (`mp_web._registrar_ingreso_mp`). Un test que no haga las dos escrituras **no
    puede ver** el doble conteo: sale verde mientras producción suma el pago dos veces. Por eso se
    importa la función del webhook en vez de replicar su INSERT — si mañana cambia dónde escribe, este
    control la sigue; una copia del SQL se quedaría midiendo el camino viejo otra vez.
    """
    from mp_payment_store import MpPaymentStore
    from mp_web import _registrar_ingreso_mp

    pid = pid or str(uuid.uuid4())
    payment = {"id": pid, "status": "approved", "transaction_amount": amount,
               "date_approved": instante or f"{hoy_del_negocio()}T12:00:00.000-03:00"}
    MpPaymentStore(conn_de_tenant(cid), cid).upsert_from_payment(payment, seller_user_id="seller-1")
    _registrar_ingreso_mp(CobroStore(conn_de_tenant(cid), cid), payment)
    return pid


@necesita_pg
@pytest.mark.parametrize("instante, mes", [
    ("2026-10-31T23:30:00.000-03:00", "2026-10"), ("2026-11-01T00:30:00.000-03:00", "2026-11"),
    ("2026-10-31T23:30:00.000-04:00", "2026-11"), ("2026-11-01T02:30:00Z", "2026-10")])
def test_un_pago_MP_del_cambio_de_mes_cae_en_el_mismo_mes_en_las_dos_caras(conn_de_tenant, tenants, instante, mes):
    """Con el instante como lo manda MercadoPago, con su huso: una fecha sola no dice la hora."""
    a, _ = tenants
    q = InteligenciaQueries(conn_de_tenant(a), a)
    _webhook_mp_aprobado(conn_de_tenant, a, "300.00", instante=instante)
    otro = {"2026-10": "2026-11", "2026-11": "2026-10"}[mes]
    de_mp = {m: [f["fecha"][:7] for f in q.entro_vs_salio_detalle(m, "entro")["filas"]] for m in (mes, otro)}
    assert de_mp == {mes: [mes], otro: []}
    with conn_de_tenant(a)() as conn, conn.cursor() as cur:
        cur.execute("SELECT to_char(fecha, 'YYYY-MM') FROM uc_factory.copiloto_cobros WHERE cliente_id=%s", (a,))
        assert cur.fetchall() == [(mes,)]


@necesita_pg
def test_ENTRO_cuenta_UNA_vez_el_pago_que_el_webhook_escribe_en_las_DOS_tablas(conn_de_tenant, tenants):
    """🔴 El pago MP aprobado vive en `mp_payments` Y en `copiloto_cobros` desde `9e4a70dc`
    (2026-10-06). «Entró» une las dos tablas → `$300` se contaban como `$600`, mientras `Ingresos`
    (que lee sólo `copiloto_cobros`) mostraba `$300`: **dos caras, dos números para el mismo pago.**

    Este control no existía porque su gemelo `test_ENTRO_son_los_TRES_origenes_...` inserta con
    `_mp_payment`, que escribe UNA tabla — el camino que ya no es el de producción. Acá se mide:
    el agregado, el DETALLE (donde la misma regla vive escrita por segunda vez) y la COHERENCIA entre
    las dos caras, que es lo que el emprendedor ve.
    """
    a, _ = tenants
    q = InteligenciaQueries(conn_de_tenant(a), a)
    antes = _ingresos_portada(q)

    _webhook_mp_aprobado(conn_de_tenant, a, "300.00")

    # 1. el AGREGADO: una vez, no dos
    assert _ingresos_portada(q) - antes == Decimal("300.00"),         "un pago MP de 300 tiene que subir «Entró» en 300, no en 600 (está en las dos tablas)"

    # y la COHERENCIA entre caras: la portada e Ingresos, para el mismo pago
    total_ingresos = Decimal(CobroStore(conn_de_tenant(a), a).total_periodo()["total"])
    assert _ingresos_portada(q) == total_ingresos,         "«Entró» (portada) e Ingresos tienen que dar el MISMO número para el mismo pago"


@necesita_pg
def test_el_DETALLE_de_ENTRO_trae_UNA_fila_por_pago_MP(conn_de_tenant, tenants):
    """🔴 Test aparte del agregado A PROPÓSITO, y la razón vale más que el caso: la regla
    `origen <> 'mercadopago'` vive escrita DOS veces — en `_INGRESOS` y en la query de
    `entro_vs_salio_detalle`, que no puede reusar ese string porque necesita columnas que el agregado
    no trae. Son dos defectos, no uno.

    Estaba como tercer `assert` del test del agregado, y ahí **no se ejecutaba nunca**: con el fix
    revertido el primer assert cortaba la función y el detalle quedaba sin medir. Un assert que no
    corre no es un control; medido en el control positivo del 2026-10-11.
    """
    a, _ = tenants
    q = InteligenciaQueries(conn_de_tenant(a), a)

    _webhook_mp_aprobado(conn_de_tenant, a, "300.00")

    filas = q.entro_vs_salio_detalle(hoy_del_negocio().strftime("%Y-%m"), "entro")["filas"]
    de_mp = [f for f in filas if f["origen"] == "mercadopago"]
    assert len(de_mp) == 1, f"el detalle de «Entró» duplica el pago MP: {de_mp}"
    assert Decimal(de_mp[0]["monto"]) == Decimal("300.00")


@necesita_pg
def test_un_pago_MP_SIN_fila_en_cobros_sigue_contando_en_ENTRO(conn_de_tenant, tenants):
    """🛡️ Guard de la decisión de diseño, no un caso de borde. El doble conteo se arregló
    excluyendo `origen='mercadopago'` de la pata de `copiloto_cobros` — **no** sacando la pata de
    `mp_payments`, porque los pagos ANTERIORES al 2026-10-06 nunca tuvieron fila en cobros y sacarla
    los borraría de «Entró»: plata que el emprendedor vio, desaparecida de su caja.

    Si alguien «simplifica» quitando la pata de `mp_payments` sin correr el backfill, este test cae.
    Es el control positivo de la mitad que el otro test no mira.
    """
    a, _ = tenants
    q = InteligenciaQueries(conn_de_tenant(a), a)
    antes = _ingresos_portada(q)

    _mp_payment(conn_de_tenant, a, "700.00", status="approved")   # SOLO la tabla cruda: el caso pre-06/10

    assert _ingresos_portada(q) - antes == Decimal("700.00"),         "un pago MP sin fila en `copiloto_cobros` (pre-06/10) tiene que seguir contando en «Entró»"


@necesita_pg
def test_caja_es_entro_menos_salio_del_mes_y_rentabilidad_es_null(conn_de_tenant, tenants):
    """H-A4-3: `caja.saldo` sigue siendo flujo de caja del mes (ingresos − gastos); `mes.rentabilidad`
    es `None` porque no existe asignación gasto→trabajo (sin eso, no hay rentabilidad real que
    calcular — mostrar el mismo número que `caja.saldo` bajo ese nombre era un estado inalcanzable)."""
    a, _ = tenants
    CobroStore(conn_de_tenant(a), a).registrar_suelto(monto="1000.00", medio="efectivo")
    _gasto(conn_de_tenant, a, "400.00", categoria="mercaderia")
    mes = InteligenciaQueries(conn_de_tenant(a), a).portada()
    assert Decimal(mes["mes"]["gastos"]) == Decimal("400.00")
    assert mes["mes"]["rentabilidad"] is None
    assert Decimal(mes["caja"]["saldo"]) == Decimal("600.00")
    assert mes["caja"]["moneda"] == "ARS"


# ── K-03: fecha de corte y variación contra el mes calendario anterior (BL-J2 + BL-J3) ─────────────

@pytest.mark.parametrize("actual,anterior,esperado", [
    ("286000", "348780.49", "-18.0"),
    ("150", "100", "50.0"),
    ("100", "100", "0.0"),
    ("-50", "100", "-150.0"),    # de +100 a −50: cae 150 %
    ("-50", "-100", "50.0"),     # pérdida que se achica: el signo va con la mejora, no con el número
    ("10", "0", None),           # no se puede calcular ≠ 0 %
])
def test_variacion_pct_formula_y_signo(actual, anterior, esperado):
    assert variacion_pct(Decimal(actual), Decimal(anterior)) == esperado


@necesita_pg
def test_K03_un_solo_mes_de_historia_variacion_null_y_fecha_de_corte_presente(conn_de_tenant, tenants):
    a, _ = tenants
    CobroStore(conn_de_tenant(a), a).registrar_suelto(monto="1000.00", medio="efectivo")
    caja = InteligenciaQueries(conn_de_tenant(a), a).portada()["caja"]
    assert caja["fecha_corte"] == hoy_del_negocio().isoformat()
    assert caja["variacion_pct"] is None


@necesita_pg
def test_K03_dos_meses_variacion_numerica_con_signo_correcto(conn_de_tenant, tenants):
    a, _ = tenants
    dia_mes_previo = hoy_del_negocio().day  # dias_atras == día del mes ⇒ último día del mes anterior
    _gasto(conn_de_tenant, a, "200.00", dias_atras=dia_mes_previo)         # previo: −200
    CobroStore(conn_de_tenant(a), a).registrar_suelto(monto="1000.00", medio="efectivo")  # actual: +1000
    caja = InteligenciaQueries(conn_de_tenant(a), a).portada()["caja"]
    # (1000 − (−200)) / |−200| × 100 = 600 %: mejoró, signo positivo.
    assert caja["variacion_pct"] == "600.0"

    b_conn = InteligenciaQueries(conn_de_tenant(a), a)
    _gasto(conn_de_tenant, a, "1400.00", dias_atras=0)                     # actual: 1000 − 1400 = −400
    assert b_conn.portada()["caja"]["variacion_pct"] == "-100.0"           # (−400 − (−200)) / 200


@necesita_pg
def test_K03_mes_anterior_en_cero_es_null_no_cero_por_ciento(conn_de_tenant, tenants):
    a, _ = tenants
    CobroStore(conn_de_tenant(a), a).registrar_suelto(monto="1000.00", medio="efectivo")
    _gasto(conn_de_tenant, a, "100.00", dias_atras=hoy_del_negocio().day + 40)  # dos meses atrás, no el anterior
    assert InteligenciaQueries(conn_de_tenant(a), a).portada()["caja"]["variacion_pct"] is None


@necesita_pg
def test_K03_la_variacion_de_A_no_usa_el_mes_anterior_de_B(conn_de_tenant, tenants):
    a, b = tenants
    _gasto(conn_de_tenant, b, "500.00", dias_atras=hoy_del_negocio().day)  # B tiene historia; A no
    CobroStore(conn_de_tenant(a), a).registrar_suelto(monto="1000.00", medio="efectivo")
    assert InteligenciaQueries(conn_de_tenant(a), a).portada()["caja"]["variacion_pct"] is None


@necesita_pg
def test_facturado_no_es_cobrado(conn_de_tenant, tenants):
    """Emitir sube «facturado» y NO «cobrado»; recién el cobro sube «cobrado». Son dos números
    distintos y el contrato los pide por separado."""
    a, _ = tenants
    comp = _comprobante(conn_de_tenant, a, "2000.00")
    p1 = InteligenciaQueries(conn_de_tenant(a), a).portada()["mes"]
    assert Decimal(p1["facturado"]) == Decimal("2000.00")
    assert Decimal(p1["cobrado"]) == Decimal("0.00")

    CobroStore(conn_de_tenant(a), a).registrar(comp, monto="1200.00")
    p2 = InteligenciaQueries(conn_de_tenant(a), a).portada()["mes"]
    assert Decimal(p2["facturado"]) == Decimal("2000.00")   # facturado no cambia
    assert Decimal(p2["cobrado"]) == Decimal("1200.00")     # cobrado sí


@necesita_pg
def test_por_cobrar_reusa_impagos_y_separa_lo_vencido(conn_de_tenant, tenants):
    """`por_cobrar.total` == el `total_adeudado` de la pantalla «Te deben» (mismo cálculo, §0). Una
    factura emitida hace más de `DIAS_VENCIDO` días y sin cobrar cae en `vencido`."""
    a, _ = tenants
    _comprobante(conn_de_tenant, a, "1000.00", nro=1, dias_atras=DIAS_VENCIDO + 5)   # vencida
    _comprobante(conn_de_tenant, a, "700.00", nro=2, dias_atras=0)                   # al día
    pc = InteligenciaQueries(conn_de_tenant(a), a).portada()["por_cobrar"]
    assert Decimal(pc["total"]) == Decimal("1700.00")
    assert Decimal(pc["vencido"]) == Decimal("1000.00")


@necesita_pg
def test_una_factura_anulada_no_es_deuda(conn_de_tenant, tenants):
    a, _ = tenants
    _comprobante(conn_de_tenant, a, "5000.00", estado="anulada")
    assert Decimal(InteligenciaQueries(conn_de_tenant(a), a).portada()["por_cobrar"]["total"]) == Decimal("0.00")


@necesita_pg
def test_serie_mensual_seis_meses_continuos_sin_huecos(conn_de_tenant, tenants):
    a, _ = tenants
    CobroStore(conn_de_tenant(a), a).registrar_suelto(monto="1234.00", medio="efectivo")
    serie = InteligenciaQueries(conn_de_tenant(a), a).portada()["serie_mensual"]
    assert len(serie) == 6
    # Sin huecos: cada punto tiene mes/ingresos/gastos, aunque sea "0.00".
    assert all(set(p) == {"mes", "ingresos", "gastos"} for p in serie)
    assert Decimal(serie[-1]["ingresos"]) == Decimal("1234.00")   # el mes actual refleja el ingreso


@necesita_pg
def test_mejores_clientes_resuelve_el_nombre_y_ordena(conn_de_tenant, tenants):
    a, _ = tenants
    CobroStore(conn_de_tenant(a), a).registrar_suelto(monto="900.00", cliente_nombre="Cliente Grande")
    CobroStore(conn_de_tenant(a), a).registrar_suelto(monto="100.00", cliente_nombre="Cliente Chico")
    CobroStore(conn_de_tenant(a), a).registrar_suelto(monto="50.00")   # sin nombre → afuera del ranking
    ranking = InteligenciaQueries(conn_de_tenant(a), a).portada()["mejores_clientes"]
    assert [c["cliente"] for c in ranking] == ["Cliente Grande", "Cliente Chico"]
    assert ranking[0]["total"] == "900.00"


@necesita_pg
def test_la_ficha_del_cliente_y_el_ranking_cuentan_los_MISMOS_cobros(conn_de_tenant, tenants):
    """Eval de fidelidad 2026-11-06: el ranking daba $19.000 a Kiosco Don Ramón y su ficha decía «no
    encuentro cobros» — la ficha no leía cobros. Una sola regla (`agrupar_cobros`) para las dos caras."""
    a, _ = tenants
    store = ClienteStore(conn_de_tenant(a), a)
    sin_doc = store.crear(nombre="Kiosco Sin Doc")["id"]
    otro = store.crear(nombre="Otro Cliente")["id"]
    cobros = CobroStore(conn_de_tenant(a), a)
    cobros.registrar_suelto(monto="7000.00", cliente_nombre="Kiosco Sin Doc")
    cobros.registrar_suelto(monto="12000.00", cliente_nombre="kiosco sin doc")   # otra grafía, mismo cliente
    ranking = {c["cliente"]: c["total"] for c in InteligenciaQueries(conn_de_tenant(a), a).portada()["mejores_clientes"]}
    res = store.resumen_operaciones(sin_doc)
    assert (res["cobrado"], res["cobros"]) == ("19000.00", 2)
    assert res["cobrado"] == ranking["Kiosco Sin Doc"]
    assert any(o["tipo"] == "cobro" and o["monto"] == "12000.00" for o in res["operaciones"])
    # control negativo: el cliente sin cobros no hereda los del otro
    assert (store.resumen_operaciones(otro)["cobrado"], store.resumen_operaciones(otro)["cobros"]) == ("0.00", 0)


@necesita_pg
def test_ADVERSARIAL_la_ficha_de_B_no_suma_los_cobros_de_A_con_el_mismo_nombre(conn_de_tenant, tenants):
    a, b = tenants
    ClienteStore(conn_de_tenant(a), a).crear(nombre="Homónimo")
    CobroStore(conn_de_tenant(a), a).registrar_suelto(monto="7777.00", cliente_nombre="Homónimo")
    de_b = ClienteStore(conn_de_tenant(b), b).crear(nombre="Homónimo")["id"]
    res_b = ClienteStore(conn_de_tenant(b), b).resumen_operaciones(de_b)
    assert (res_b["cobrado"], res_b["cobros"]) == ("0.00", 0)
    assert "7777" not in repr(res_b)


# ── aislamiento adversarial (regla 7): A no ve la caja de B por ninguna cara ──────────────────────
#
# Dos barreras y el test las cruza las dos: el filtro `cliente_id` explícito de cada store/query, y
# el RLS de la base — la conexión de A nace declarando A, así que las filas de B le son invisibles
# incluso si alguna query se olvidara del WHERE.

@necesita_pg
def test_aislamiento_A_no_ve_los_ingresos_de_B(conn_de_tenant, tenants):
    a, b = tenants
    CobroStore(conn_de_tenant(b), b).registrar_suelto(monto="999999.00", medio="efectivo")
    _mp_payment(conn_de_tenant, b, "888888.00", status="approved")
    _gasto(conn_de_tenant, b, "777777.00")
    portada_a = InteligenciaQueries(conn_de_tenant(a), a).portada()
    assert Decimal(portada_a["mes"]["ingresos"]) == Decimal("0.00")
    assert Decimal(portada_a["mes"]["gastos"]) == Decimal("0.00")
    assert Decimal(portada_a["caja"]["saldo"]) == Decimal("0.00")


# ── gráfico 1: facturación por mes ────────────────────────────────────────────────────────────────

@necesita_pg
def test_facturacion_por_mes_neta_la_anulada_con_su_nota_de_credito(conn_de_tenant, tenants):
    """F1.4: «facturado» es el predicado único de `afip_rules` — con CAE, la NC resta y la factura
    anulada NO se excluye (su NC la compensa). Este test decía «la anulada no cuenta»: con la NC que en
    producción siempre acompaña a una anulada, excluir la factura Y restar la NC restaba dos veces.
    Acá el par anulada 5000 + NC 5000 netea 0 y el mes da 3000; `cantidad` cuenta las FILAS que el
    detalle lista (4), para que tocar la barra muestre tantas filas como dice."""
    a, _ = tenants
    _comprobante(conn_de_tenant, a, "1000.00", nro=1)
    _comprobante(conn_de_tenant, a, "2000.00", nro=2)
    _comprobante(conn_de_tenant, a, "5000.00", nro=3, estado="anulada")
    _comprobante(conn_de_tenant, a, "5000.00", nro=4, estado="nota_credito", tipo_cbte=8)
    g = InteligenciaQueries(conn_de_tenant(a), a).facturacion_por_mes()
    assert len(g["serie"]) == 6
    assert g["tipo"] == "barras"
    ultimo = g["serie"][-1]
    assert Decimal(ultimo["total"]) == Decimal("3000.00")
    assert ultimo["cantidad"] == 4


@necesita_pg
def test_facturacion_detalle_mes_trae_las_filas_del_mismo_mes(conn_de_tenant, tenants):
    a, _ = tenants
    _comprobante(conn_de_tenant, a, "1000.00", nro=1, receptor="Panadería Los Tilos")
    mes_actual = InteligenciaQueries(conn_de_tenant(a), a).facturacion_por_mes()["serie"][-1]["mes"]
    det = InteligenciaQueries(conn_de_tenant(a), a).facturacion_detalle_mes(mes_actual)
    assert det["mes"] == mes_actual
    assert len(det["filas"]) == 1
    fila = det["filas"][0]
    assert fila["cliente"] == "Panadería Los Tilos"
    assert fila["total"] == "1000.00"
    assert fila["numero"] == "0001-00000001"


# ── gráfico 2: entró vs salió — MISMA definición que la portada ─────────────────────────────────────

@necesita_pg
def test_entro_vs_salio_es_identico_a_la_serie_de_portada_con_otro_nombre(conn_de_tenant, tenants):
    a, _ = tenants
    CobroStore(conn_de_tenant(a), a).registrar_suelto(monto="500.00", medio="efectivo")
    _gasto(conn_de_tenant, a, "200.00")
    q = InteligenciaQueries(conn_de_tenant(a), a)
    portada_serie = q.portada()["serie_mensual"]
    grafico = q.entro_vs_salio()
    assert len(grafico["serie"]) == len(portada_serie) == 6
    for p, g in zip(portada_serie, grafico["serie"]):
        assert p["mes"] == g["mes"]
        assert p["ingresos"] == g["entro"]
        assert p["gastos"] == g["salio"]


@necesita_pg
def test_entro_vs_salio_detalle_distingue_origen_en_entro_y_categoria_en_salio(conn_de_tenant, tenants):
    a, _ = tenants
    comp = _comprobante(conn_de_tenant, a, "1000.00")
    CobroStore(conn_de_tenant(a), a).registrar(comp, monto="1000.00")                       # origen factura
    CobroStore(conn_de_tenant(a), a).registrar_suelto(monto="300.00", medio="efectivo")     # origen manual
    _mp_payment(conn_de_tenant, a, "150.00", status="approved")                          # mercadopago
    _gasto(conn_de_tenant, a, "400.00", categoria="mercaderia")
    q = InteligenciaQueries(conn_de_tenant(a), a)
    mes_actual = q.entro_vs_salio()["serie"][-1]["mes"]

    entro = q.entro_vs_salio_detalle(mes_actual, "entro")
    assert entro["lado"] == "entro"
    origenes = sorted(f["origen"] for f in entro["filas"])
    assert origenes == ["factura", "manual", "mercadopago"]

    salio = q.entro_vs_salio_detalle(mes_actual, "salio")
    assert salio["lado"] == "salio"
    assert salio["filas"][0]["categoria"] == "mercaderia"


@necesita_pg
def test_entro_vs_salio_detalle_lado_invalido_rechaza(conn_de_tenant, tenants):
    a, _ = tenants
    with pytest.raises(ValueError):
        InteligenciaQueries(conn_de_tenant(a), a).entro_vs_salio_detalle("2026-07", "arriba")


# ── gráfico 3: en qué se me va — torta con las 8 categorías SIEMPRE ─────────────────────────────────

@necesita_pg
def test_torta_categorias_trae_las_ocho_aunque_solo_una_tenga_gasto(conn_de_tenant, tenants):
    a, _ = tenants
    _gasto(conn_de_tenant, a, "400.00", categoria="mercaderia")
    g = InteligenciaQueries(conn_de_tenant(a), a).torta_categorias()
    assert [c["categoria"] for c in g["serie"]] == list(CATEGORIAS)
    por_cat = {c["categoria"]: c["total"] for c in g["serie"]}
    assert por_cat["mercaderia"] == "400.00"
    assert por_cat["sueldos"] == "0.00"


@necesita_pg
def test_categoria_detalle_trae_las_filas_de_esa_categoria_solamente(conn_de_tenant, tenants):
    a, _ = tenants
    _gasto(conn_de_tenant, a, "400.00", categoria="mercaderia")
    _gasto(conn_de_tenant, a, "100.00", categoria="transporte")
    mes_actual = InteligenciaQueries(conn_de_tenant(a), a).torta_categorias()["periodo"]
    det = InteligenciaQueries(conn_de_tenant(a), a).categoria_detalle(mes_actual, "mercaderia")
    assert len(det["filas"]) == 1
    assert det["filas"][0]["monto"] == "400.00"


@necesita_pg
def test_categoria_detalle_categoria_invalida_rechaza(conn_de_tenant, tenants):
    a, _ = tenants
    with pytest.raises(ValueError):
        InteligenciaQueries(conn_de_tenant(a), a).categoria_detalle(None, "inventada")


# ── aislamiento adversarial de los 3 gráficos nuevos (regla 7) ──────────────────────────────────────

@necesita_pg
def test_aislamiento_A_no_ve_los_graficos_de_B(conn_de_tenant, tenants):
    a, b = tenants
    _comprobante(conn_de_tenant, b, "999999.00")
    CobroStore(conn_de_tenant(b), b).registrar_suelto(monto="888888.00", medio="efectivo")
    _gasto(conn_de_tenant, b, "777777.00", categoria="mercaderia")
    q = InteligenciaQueries(conn_de_tenant(a), a)
    assert Decimal(q.facturacion_por_mes()["serie"][-1]["total"]) == Decimal("0.00")
    assert Decimal(q.entro_vs_salio()["serie"][-1]["entro"]) == Decimal("0.00")
    assert all(c["total"] == "0.00" for c in q.torta_categorias()["serie"])


# ── gráfico 4: cuánto me dejó cada trabajo — reusa TrabajoStore, no reinventa el cálculo ────────────

def _trabajo_completo(conn_de_tenant, cid, *, nro=800):
    """Presupuesto → factura enlazados como en producción (`factura_id` + `workflow_id`) — mismo
    helper que `test_imputacion_y_margen.py`, reusado acá para no reinventar el armado de la cadena."""
    presupuestos = PresupuestoStore(conn_de_tenant(cid), cid)
    p = presupuestos.crear(concepto="Pintura", receptor={"nombre": "Panadería Los Tilos"},
                           items=[{"descripcion": "Living", "cantidad": Decimal(1),
                                   "precio_unitario": Decimal("100000"), "codigo": ""}])
    factura_id = f"presu-{p['id']}"
    presupuestos.marcar_factura(p["id"], factura_id)
    conn = conn_de_tenant(cid)()
    with conn.cursor() as cur:
        cur.execute("""INSERT INTO uc_factory.afip_comprobantes
                       (cliente_id, cuit, tipo_cbte, punto_venta, nro, cae, fecha_emision, total,
                        estado, receptor_nombre, workflow_id)
                       VALUES (%s,'30712345678',6,1,%s,'CAE-T',%s,'100000.00','emitida',
                               'Panadería Los Tilos', %s) RETURNING id""",
                    (cid, nro, _dia_del_negocio(), f"factura-{cid}-{factura_id}"))
        comprobante = cur.fetchone()[0]
    return p["id"], comprobante


@necesita_pg
def test_margen_por_trabajo_un_gasto_imputado_sin_cobro_va_a_sin_ingreso(conn_de_tenant, tenants):
    a, _ = tenants
    p_id, _ = _trabajo_completo(conn_de_tenant, a, nro=801)
    gasto = GastoStore(conn_de_tenant(a), a).crear(monto=Decimal("15000"), categoria="herramientas")
    TrabajoStore(conn_de_tenant(a), a).imputar(gasto["id"], "presupuesto", p_id)

    g = InteligenciaQueries(conn_de_tenant(a), a).margen_por_trabajo()
    assert g["trabajos"] == []
    assert len(g["sin_ingreso"]) == 1
    item = g["sin_ingreso"][0]
    assert item["eslabon"] == "presupuesto" and item["ref"] == p_id
    assert item["gastado"] == "15000.00"
    assert item["gastos_imputados"] == 1
    assert item["etiqueta"].startswith("Pintura · #")        # concepto · número, el mismo rótulo que el selector


@necesita_pg
def test_margen_por_trabajo_imputar_a_dos_eslabones_del_mismo_trabajo_no_duplica(conn_de_tenant, tenants):
    """Un gasto imputado al PRESUPUESTO y un cobro contra su FACTURA son el mismo trabajo — tiene que
    aparecer UNA sola vez, con el margen correcto (§0: no hay dos caminos al mismo número)."""
    a, _ = tenants
    p_id, comp_id = _trabajo_completo(conn_de_tenant, a, nro=802)
    gasto = GastoStore(conn_de_tenant(a), a).crear(monto=Decimal("30000"), categoria="mercaderia")
    TrabajoStore(conn_de_tenant(a), a).imputar(gasto["id"], "presupuesto", p_id)
    CobroStore(conn_de_tenant(a), a).registrar(comp_id, monto="100000.00")

    g = InteligenciaQueries(conn_de_tenant(a), a).margen_por_trabajo()
    assert len(g["trabajos"]) == 1
    assert g["sin_ingreso"] == []
    item = g["trabajos"][0]
    assert item["cobrado"] == "100000.00"
    assert item["gastado"] == "30000.00"
    assert item["margen"] == "70000.00"
    assert item["gastos_imputados"] == 1


@necesita_pg
def test_margen_trabajo_detalle_es_el_mismo_objeto_que_trabajo_store_margen(conn_de_tenant, tenants):
    a, _ = tenants
    p_id, _ = _trabajo_completo(conn_de_tenant, a, nro=803)
    gasto = GastoStore(conn_de_tenant(a), a).crear(monto=Decimal("5000"), categoria="otros")
    TrabajoStore(conn_de_tenant(a), a).imputar(gasto["id"], "presupuesto", p_id)

    directo = TrabajoStore(conn_de_tenant(a), a).margen("presupuesto", p_id)
    via_iq = InteligenciaQueries(conn_de_tenant(a), a).margen_trabajo_detalle("presupuesto", p_id)
    assert directo == via_iq


@necesita_pg
def test_margen_por_trabajo_sin_ninguna_actividad_es_vacio(conn_de_tenant, tenants):
    a, _ = tenants
    assert InteligenciaQueries(conn_de_tenant(a), a).margen_por_trabajo() == \
           {"tipo": "barras", "trabajos": [], "sin_ingreso": [],
            "resumen": {"trabajos": 0, "margen_pct_ponderado": None, "peor": None}}


@necesita_pg
def test_margen_por_trabajo_aislamiento_A_no_ve_los_trabajos_de_B(conn_de_tenant, tenants):
    a, b = tenants
    p_id, _ = _trabajo_completo(conn_de_tenant, b, nro=804)
    gasto = GastoStore(conn_de_tenant(b), b).crear(monto=Decimal("9999"), categoria="otros")
    TrabajoStore(conn_de_tenant(b), b).imputar(gasto["id"], "presupuesto", p_id)

    assert InteligenciaQueries(conn_de_tenant(a), a).margen_por_trabajo() == \
           {"tipo": "barras", "trabajos": [], "sin_ingreso": [],
            "resumen": {"trabajos": 0, "margen_pct_ponderado": None, "peor": None}}


# ── SM-N32: lo que la pantalla de Inteligencia necesita y el backend no devolvía ──────────────────

@necesita_pg
def test_N32_torta_viene_de_mayor_a_menor_con_porcentaje_del_total_del_mes(conn_de_tenant, tenants):
    a, _ = tenants
    _gasto(conn_de_tenant, a, "300.00", categoria="mercaderia")
    _gasto(conn_de_tenant, a, "100.00", categoria="otros")
    _gasto(conn_de_tenant, a, "100.00", categoria="servicios")
    serie = InteligenciaQueries(conn_de_tenant(a), a).torta_categorias()["serie"]
    assert len(serie) == len(CATEGORIAS)                       # las 8, siempre
    assert [c["categoria"] for c in serie[:3]] == ["mercaderia", "servicios", "otros"]   # desempate = orden de CATEGORIAS
    assert [c["porcentaje"] for c in serie[:3]] == ["60.0", "20.0", "20.0"]
    assert {c["porcentaje"] for c in serie[3:]} == {"0.0"}
    assert sum(Decimal(c["porcentaje"]) for c in serie) == Decimal("100.0")


@necesita_pg
def test_N32_torta_sin_gastos_no_divide_por_cero_y_dice_cero(conn_de_tenant, tenants):
    a, _ = tenants
    serie = InteligenciaQueries(conn_de_tenant(a), a).torta_categorias()["serie"]
    assert [c["categoria"] for c in serie] == list(CATEGORIAS)
    assert {c["porcentaje"] for c in serie} == {"0.0"}


@necesita_pg
def test_N32_margen_es_PONDERADO_por_monto_no_el_promedio_simple(conn_de_tenant, tenants):
    """Dos trabajos: uno de $100.000 con 80% y otro de $1.000 con 10%. El promedio simple diría 45%; el
    ponderado -- el que describe el negocio -- es (80000+100)/(100000+1000) = 79.3%. Ese es el control:
    si `margen_pct_ponderado` fuera el simple, este test lo delata."""
    a, _ = tenants
    p1, c1 = _trabajo_completo(conn_de_tenant, a, nro=810)
    p2, c2 = _trabajo_completo(conn_de_tenant, a, nro=811)
    CobroStore(conn_de_tenant(a), a).registrar(c1, monto="100000.00")
    CobroStore(conn_de_tenant(a), a).registrar(c2, monto="1000.00")
    gastos = GastoStore(conn_de_tenant(a), a)
    TrabajoStore(conn_de_tenant(a), a).imputar(gastos.crear(monto=Decimal("20000"), categoria="herramientas")["id"],
                                               "presupuesto", p1)
    TrabajoStore(conn_de_tenant(a), a).imputar(gastos.crear(monto=Decimal("900"), categoria="herramientas")["id"],
                                               "presupuesto", p2)

    g = InteligenciaQueries(conn_de_tenant(a), a).margen_por_trabajo()
    assert sorted(t["margen_pct"] for t in g["trabajos"]) == ["10.0", "80.0"]
    assert g["resumen"]["trabajos"] == 2
    assert g["resumen"]["margen_pct_ponderado"] == "79.3"       # NO "45.0"
    assert g["resumen"]["peor"]["margen_pct"] == "10.0"
    assert g["resumen"]["peor"]["etiqueta"] == next(t["etiqueta"] for t in g["trabajos"] if t["margen_pct"] == "10.0")


def test_N32_resumen_de_margen_sin_trabajos_con_cobro_es_vacio_no_cero():
    assert InteligenciaQueries._resumen_de_margen([]) == {"trabajos": 0, "margen_pct_ponderado": None, "peor": None}


def _comprobante_con_documento(conn_de_tenant, cid, doc, *, nro):
    conn = conn_de_tenant(cid)()
    with conn.cursor() as cur:
        cur.execute("""INSERT INTO uc_factory.afip_comprobantes
                       (cliente_id, cuit, tipo_cbte, punto_venta, nro, cae, fecha_emision, total, estado,
                        receptor_nombre, doc_tipo, doc_nro)
                       VALUES (%s,'30712345678',6,1,%s,'CAE-DOC',%s,'5000.00','emitida','x',80,%s)""",
                    (cid, nro, _dia_del_negocio(), doc))


@necesita_pg
def test_N32_mejores_clientes_trae_comprobantes_por_documento_y_None_si_no_se_puede_saber(conn_de_tenant, tenants):
    a, _ = tenants
    doc = "20111111112"
    clientes = ClienteStore(conn_de_tenant(a), a)
    clientes.crear(nombre="Panadería Los Tilos", doc_tipo=80, doc_nro=doc)       # con CUIT y 2 facturas
    clientes.crear(nombre="Kiosco Sin Facturas", doc_tipo=80, doc_nro="20222222223")   # con CUIT, 0 facturas
    clientes.crear(nombre="Taller Sin Documento")                                # ficha sin documento
    _comprobante_con_documento(conn_de_tenant, a, doc, nro=901)
    _comprobante_con_documento(conn_de_tenant, a, doc, nro=902)
    cobros = CobroStore(conn_de_tenant(a), a)
    for nombre, monto in (("Panadería Los Tilos", "900.00"), ("Kiosco Sin Facturas", "800.00"),
                          ("Taller Sin Documento", "700.00"), ("Sin Ficha En La Cartera", "600.00")):
        cobros.registrar_suelto(monto=monto, cliente_nombre=nombre)

    ranking = {c["cliente"]: c["comprobantes"]
               for c in InteligenciaQueries(conn_de_tenant(a), a).portada()["mejores_clientes"]}
    assert ranking["Panadería Los Tilos"] == 2
    assert ranking["Kiosco Sin Facturas"] == 0              # con documento: el 0 es «no compró»
    assert ranking["Taller Sin Documento"] is None          # sin documento: «no lo puedo saber», NO 0
    assert ranking["Sin Ficha En La Cartera"] is None


@necesita_pg
def test_N32_ADVERSARIAL_las_facturas_de_B_con_el_mismo_CUIT_no_cuentan_en_el_ranking_de_A(conn_de_tenant, tenants):
    a, b = tenants
    doc = "20111111112"
    for tenant in (a, b):
        ClienteStore(conn_de_tenant(tenant), tenant).crear(nombre="Panadería", doc_tipo=80, doc_nro=doc)
        CobroStore(conn_de_tenant(tenant), tenant).registrar_suelto(monto="500.00", cliente_nombre="Panadería")
    _comprobante_con_documento(conn_de_tenant, b, doc, nro=903)      # sólo B facturó a ese CUIT

    en_a = InteligenciaQueries(conn_de_tenant(a), a).portada()["mejores_clientes"][0]
    en_b = InteligenciaQueries(conn_de_tenant(b), b).portada()["mejores_clientes"][0]
    assert en_a["comprobantes"] == 0          # A no hereda la factura de B
    assert en_b["comprobantes"] == 1          # control positivo: el mismo armado en B la ve


# ── SM-N33: el ranking agrupa por IDENTIFICADOR, no por nombre ─────────────────────────────────────

def _ranking(conn_de_tenant, tid):
    return InteligenciaQueries(conn_de_tenant(tid), tid).portada()["mejores_clientes"]


@necesita_pg
def test_N33_dos_grafias_del_mismo_cliente_dan_UNA_fila(conn_de_tenant, tenants):
    """Sentido 1 del defecto: «Juan Pérez» y «Juan Perez» con el mismo CUIT se subdeclaraban en dos filas."""
    a, _ = tenants
    ficha = ClienteStore(conn_de_tenant(a), a).crear(nombre="Juan Pérez", doc_tipo=80, doc_nro="20111111112")
    cobros = CobroStore(conn_de_tenant(a), a)
    cobros.registrar_suelto(monto="600.00", cliente_ref=ficha["id"], cliente_nombre="Juan Pérez")
    cobros.registrar_suelto(monto="400.00", cliente_ref=ficha["id"], cliente_nombre="Juan Perez")
    cobros.registrar_suelto(monto="100.00", cliente_nombre="JUAN PEREZ")      # sin ref: la única ficha lo resuelve
    ranking = _ranking(conn_de_tenant, a)
    assert [(c["cliente"], c["total"]) for c in ranking] == [("Juan Pérez", "1100.00")]


@necesita_pg
def test_N33_dos_homonimos_con_CUIT_distinto_dan_DOS_filas(conn_de_tenant, tenants):
    """Sentido 2 (opuesto): dos «Juan Pérez» distintos se fundían en uno e inflaban a quien no correspondía."""
    a, _ = tenants
    clientes = ClienteStore(conn_de_tenant(a), a)
    uno = clientes.crear(nombre="Juan Pérez", doc_tipo=80, doc_nro="20111111112")
    otro = clientes.crear(nombre="Juan Pérez", doc_tipo=80, doc_nro="20222222223", forzar=True)
    cobros = CobroStore(conn_de_tenant(a), a)
    cobros.registrar_suelto(monto="700.00", cliente_ref=uno["id"], cliente_nombre="Juan Pérez")
    cobros.registrar_suelto(monto="300.00", cliente_ref=otro["id"], cliente_nombre="Juan Pérez")
    ranking = _ranking(conn_de_tenant, a)
    assert sorted(c["total"] for c in ranking) == ["300.00", "700.00"]
    assert len(ranking) == 2


@necesita_pg
def test_N33_sin_identificador_agrupa_por_nombre_normalizado_y_no_afirma_comprobantes(conn_de_tenant, tenants):
    """La regla del caso difícil, escrita: sin ficha ni documento se agrupa por nombre normalizado, y
    `comprobantes` es None («no se puede saber»), nunca 0."""
    a, _ = tenants
    cobros = CobroStore(conn_de_tenant(a), a)
    cobros.registrar_suelto(monto="200.00", cliente_nombre="Kiosco Pérez")
    cobros.registrar_suelto(monto="50.00", cliente_nombre="kiosco perez")
    ranking = _ranking(conn_de_tenant, a)
    assert [(c["total"], c["comprobantes"]) for c in ranking] == [("250.00", None)]


@necesita_pg
def test_N33_ADVERSARIAL_el_mismo_CUIT_en_A_y_B_no_se_mezcla(conn_de_tenant, tenants):
    """Regresión obligatoria: la ficha toca la clave de agrupamiento. Mismo CUIT en A y B: cada uno suma lo suyo."""
    a, b = tenants
    for tenant, monto in ((a, "500.00"), (b, "900.00")):
        ficha = ClienteStore(conn_de_tenant(tenant), tenant).crear(nombre="Panadería", doc_tipo=80, doc_nro="20111111112")
        CobroStore(conn_de_tenant(tenant), tenant).registrar_suelto(monto=monto, cliente_ref=ficha["id"], cliente_nombre="Panadería")
    _comprobante_con_documento(conn_de_tenant, b, "20111111112", nro=904)
    en_a, en_b = _ranking(conn_de_tenant, a), _ranking(conn_de_tenant, b)
    assert [(c["total"], c["comprobantes"]) for c in en_a] == [("500.00", 0)]      # A no ve la factura de B
    assert [(c["total"], c["comprobantes"]) for c in en_b] == [("900.00", 1)]      # control positivo
