"""La DLQ deduplica, transiciona y aísla — Fase 2, ítems 2.1 a 2.4.

Corre contra Postgres real (no un mock): lo que se verifica acá —`ON CONFLICT … RETURNING (xmax=0)`,
`FOR UPDATE SKIP LOCKED`, el `WITH CHECK` de la policy— **es comportamiento de la base**. Un doble no
reproduce ninguno de los tres, y el spike S2 existe precisamente porque el detalle que importaba
(la clave compuesta) no se deducía del código.

## 2026-08-01 — `tomar_un_bug_distinto()` y `hermanos_del_mismo_bug()` son CROSS-TENANT

Necesitan un `TraumaStore` construido con una conexión SIN tenant: el rol `copiloto_autosanacion`
(`BYPASSRLS`, acotado a `copiloto_traumas`), que `test-db.sh` crea al lado de `copiloto_app` — este
último sigue siendo `NOSUPERUSER NOBYPASSRLS` con `FORCE RLS` porque es el que permite verificar que
el aislamiento aplica. Dos roles, dos propósitos opuestos, los dos necesarios.

`test_tomar_un_bug_distinto_agrupa_por_fingerprint_cross_tenant` es **el control del rediseño**: con
un solo tenant, un ciclo por tenant y un ciclo global se ven idénticos, así que sólo dos dueños con
el mismo `fingerprint` distinguen uno del otro.
"""
from __future__ import annotations

import os
import uuid

import pytest

from trauma_store import (DESCARTADO, EN_PROCESO, EVENTO_DEPOSITO_FALLIDO, PENDIENTE, RESUELTO,
                          TABLA, TraumaStore, flood_threshold)

necesita_pg = pytest.mark.skipif(not os.environ.get("DATABASE_URL"),
                                 reason="requiere Postgres real (DATABASE_URL)")

#: Se salta, no se degrada: con `copiloto_app` este control no daría rojo — daría "no hay traumas",
#: que es un desenlace legítimo. Un test que no puede fallar cuando lo que mide está roto no mide.
necesita_rol_dlq = pytest.mark.skipif(
    not os.environ.get("COPILOTO_AUTOSANACION_DSN"),
    reason="requiere el rol del ciclo (BYPASSRLS): levantá la base con `test-db.sh` y pasá "
           "UC_TEST_AUTOSANACION_URL a sync-test-backend.sh")


@pytest.fixture
def store_cruda():
    """Un `TraumaStore` SIN tenant (`cliente_id=""`) con conexión CRUDA del rol del ciclo — la misma
    forma que arma el composition root desde 2026-08-01 (`worker_b.py` → `conn_dlq`).

    Lee `COPILOTO_AUTOSANACION_DSN`, el MISMO nombre que en producción: darle otro haría que la
    suite ejercite un cableado inexistente. Y va cruda a propósito — envolverla con `conn_de_tenant`
    mediría lo contrario de lo que este test verifica.
    """
    import psycopg2

    def factory():
        conn = psycopg2.connect(os.environ["COPILOTO_AUTOSANACION_DSN"])
        conn.autocommit = True
        return conn

    return TraumaStore(factory)


@pytest.fixture
def tenants(conn_de_tenant):
    """Dos tenants sintéticos y el barrido de lo que esta prueba escriba.

    El DELETE va **uno por tenant, con la conexión de ese tenant**: con RLS, la conexión de A no
    puede borrar las filas de B aunque el `WHERE` las incluyera."""
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    yield a, b
    for cid in (a, b):
        conn = conn_de_tenant(cid)()
        with conn.cursor() as cur:
            cur.execute("DELETE FROM uc_factory.copiloto_traumas WHERE cliente_id = %s", (cid,))
        conn.close()


def _store(conn_de_tenant, cid):
    return TraumaStore(conn_de_tenant(cid), cid)


def _depositar(store, *, fingerprint="fp-1", workflow="emitir_factura",
               error_type="RuntimeError", **kw):
    return store.depositar(fingerprint=fingerprint, workflow=workflow,
                           error_type=error_type, **kw)


def _estado(conn_de_tenant, cid: str, trauma_id: int) -> str:
    """El estado de una fila puntual, leído con la conexión DEL DUEÑO — el store cross-tenant no
    tiene `listar()` filtrado a un tenant, así que el control necesita esta lectura directa."""
    conn = conn_de_tenant(cid)()
    try:
        with conn.cursor() as cur:
            cur.execute(f"SELECT estado FROM {TABLA} WHERE id = %s", (trauma_id,))
            return cur.fetchone()[0]
    finally:
        conn.close()


# ======================================================================================
# 2.1 — dedupe
# ======================================================================================
@necesita_pg
def test_dos_errores_iguales_dejan_UNA_fila_con_dedupe_count_2(tenants, conn_de_tenant):
    """El cierre binario del ítem 2.1, textual en el plan."""
    a, _ = tenants
    store = _store(conn_de_tenant, a)

    primero = _depositar(store)
    segundo = _depositar(store)

    assert primero["insertado"] is True and primero["dedupe_count"] == 1
    assert segundo["insertado"] is False and segundo["dedupe_count"] == 2
    assert len(store.listar()) == 1, "el segundo error creó una fila nueva en vez de contar"


@necesita_pg
def test_dos_fingerprints_distintos_son_dos_filas(tenants, conn_de_tenant):
    """Control positivo del test de arriba: si TODO colapsara en una fila, aquel pasaría igual y
    estaría midiendo un bug, no la deduplicación."""
    a, _ = tenants
    store = _store(conn_de_tenant, a)
    _depositar(store, fingerprint="fp-1")
    _depositar(store, fingerprint="fp-2")
    assert len(store.listar()) == 2


@necesita_pg
def test_ADVERSARIAL_el_MISMO_fingerprint_en_DOS_tenants_no_colisiona(tenants, conn_de_tenant):
    """La corrección del spike S2, y la razón de que la clave única sea compuesta.

    Dos tenants sufren el mismo error → mismo `fingerprint` (se calcula de workflow + tipo, no del
    tenant). Con un índice único global, el segundo chocaría contra una fila **que su policy le impide
    ver**: un conflicto irresoluble sobre algo invisible. Cada uno tiene que tener su propia fila y su
    propio contador.
    """
    a, b = tenants
    store_a, store_b = _store(conn_de_tenant, a), _store(conn_de_tenant, b)

    _depositar(store_a, fingerprint="fp-compartido")
    _depositar(store_a, fingerprint="fp-compartido")
    de_b = _depositar(store_b, fingerprint="fp-compartido")

    assert de_b is not None, "B no pudo depositar el mismo fingerprint que A"
    assert de_b["insertado"] is True, "B actualizó la fila de A en vez de crear la suya"
    assert de_b["dedupe_count"] == 1, "B heredó el contador de A"

    (fila_a,) = store_a.listar()
    assert fila_a["dedupe_count"] == 2, "la fila de A se vio afectada por el depósito de B"


@necesita_pg
def test_ADVERSARIAL_un_tenant_no_ve_los_traumas_del_otro(tenants, conn_de_tenant):
    """Dos barreras y el test cruza las dos: el filtro por `cliente_id` del store y el RLS de la base
    —la conexión de B nace declarando B, así que la fila de A le es invisible aunque la query se
    olvidara del WHERE."""
    a, b = tenants
    _depositar(_store(conn_de_tenant, a), fingerprint="solo-de-A")
    assert _store(conn_de_tenant, b).listar() == []


# ======================================================================================
# 2.3 — umbral de inundación parametrizado
# ======================================================================================
@necesita_pg
def test_el_umbral_de_inundacion_es_PARAMETRIZABLE_no_el_10_hardcodeado(tenants, conn_de_tenant,
                                                                       monkeypatch):
    """Ítem 2.3. El `10` de ARCA no sirve igual para un tenant de 3 usuarios que para uno de 3000."""
    monkeypatch.setenv("COPILOTO_FLOOD_THRESHOLD", "3")
    a, _ = tenants
    store = _store(conn_de_tenant, a)

    marcas = [_depositar(store)["inundado"] for _ in range(3)]
    assert marcas == [False, False, True], f"el umbral inyectado no se respetó: {marcas}"


def test_un_umbral_invalido_se_degrada_al_default_en_vez_de_lanzar(monkeypatch):
    """Regla 1: nada del manejo de errores puede lanzar. Una env var mal escrita no puede ser el
    motivo de que se deje de capturar errores."""
    monkeypatch.setenv("COPILOTO_FLOOD_THRESHOLD", "no-es-un-numero")
    assert flood_threshold() == 10
    monkeypatch.setenv("COPILOTO_FLOOD_THRESHOLD", "0")
    assert flood_threshold() == 10


# ======================================================================================
# 2.4 — máquina de 3 estados + ventana
# ======================================================================================
@necesita_pg
def test_las_tres_transiciones_pendiente_en_proceso_resuelto(tenants, conn_de_tenant):
    """Ítem 2.4: el cierre pide las tres transiciones, no sólo que la tabla tenga una columna."""
    a, _ = tenants
    store = _store(conn_de_tenant, a)
    _depositar(store)

    (recien,) = store.listar()
    assert recien["estado"] == PENDIENTE

    tomados = store.tomar()
    assert len(tomados) == 1 and tomados[0]["intentos"] == 1
    (en_curso,) = store.listar()
    assert en_curso["estado"] == EN_PROCESO

    assert store.cerrar(en_curso["id"]) is True
    (cerrado,) = store.listar()
    assert cerrado["estado"] == RESUELTO


@necesita_pg
def test_tomar_NO_devuelve_dos_veces_el_mismo_trauma(tenants, conn_de_tenant):
    """Si `tomar()` no marcara al tomar, dos recuperadores repararían el mismo error dos veces — y en
    un dominio con efectos, eso es el bug que la DLQ venía a evitar."""
    a, _ = tenants
    store = _store(conn_de_tenant, a)
    _depositar(store)

    assert len(store.tomar()) == 1
    assert store.tomar() == [], "el mismo trauma se entregó dos veces"


@necesita_pg
def test_un_trauma_que_REAPARECE_se_reabre_en_vez_de_quedar_resuelto(tenants, conn_de_tenant):
    """Un error cerrado que vuelve a ocurrir no sigue 'resuelto': si no se reabriera, quedaría
    enterrado bajo su propio cierre anterior y nadie volvería a mirarlo."""
    a, _ = tenants
    store = _store(conn_de_tenant, a)
    _depositar(store)
    (t,) = store.listar()
    store.cerrar(t["id"])

    _depositar(store)
    (reabierto,) = store.listar()
    assert reabierto["estado"] == PENDIENTE
    assert reabierto["dedupe_count"] == 2


@necesita_pg
def test_un_en_proceso_COLGADO_vuelve_a_pendiente_por_la_ventana(tenants, conn_de_tenant):
    """La ventana `updated_at < now() - N` del ítem 2.4.

    Sin ella, un proceso que muere a mitad de reparar deja su trauma en `en_proceso` **para siempre**:
    un sumidero donde los errores entran y no salen, y que encima **no da síntoma** — la cola de
    pendientes se ve vacía porque todo figura "en proceso".
    """
    a, _ = tenants
    store = _store(conn_de_tenant, a)
    _depositar(store)
    store.tomar()

    # Con la ventana por delante del reloj, nada es viejo todavía: el control de que no barre de más.
    assert store.rescatar_colgados(minutos=60) == 0
    assert store.listar()[0]["estado"] == EN_PROCESO

    # `minutos=0` hace que cualquier `updated_at` pasado califique — sin esperar de verdad.
    assert store.rescatar_colgados(minutos=0) == 1
    assert store.listar()[0]["estado"] == PENDIENTE


@necesita_pg
def test_cerrar_con_un_estado_invalido_es_un_error_del_programador(tenants, conn_de_tenant):
    """Acá SÍ se lanza, y no contradice la regla 1: la regla protege el camino de captura de errores
    (`depositar`), no una llamada mal escrita a la API de cierre."""
    a, _ = tenants
    store = _store(conn_de_tenant, a)
    with pytest.raises(ValueError):
        store.cerrar(1, estado="masomenos")
    assert store.cerrar(-1, estado=DESCARTADO) is False   # id inexistente: no rompe, devuelve False


# ======================================================================================
# 2.2 — nunca lanza
# ======================================================================================
def test_depositar_NUNCA_lanza_aunque_la_base_este_caida():
    """Ítem 2.2. Un fallo al depositar un trauma no puede tumbar el turno del usuario: sería el manejo
    de errores generando el error que venía a manejar."""
    def factory_que_falla():
        raise RuntimeError("la base no está")

    store = TraumaStore(factory_que_falla, str(uuid.uuid4()))
    assert store.depositar(fingerprint="fp", workflow="w", error_type="E") is None


def test_depositar_NUNCA_lanza_aunque_la_query_reviente():
    """El otro lado del mismo ítem: la conexión abre bien y es la sentencia la que falla."""
    class _CursorRoto:
        def __enter__(self): return self
        def __exit__(self, *_): return False
        def execute(self, *_a, **_k): raise RuntimeError("sintaxis inválida")

    class _ConnRota:
        def cursor(self): return _CursorRoto()
        def close(self): pass

    store = TraumaStore(lambda: _ConnRota(), str(uuid.uuid4()))
    assert store.depositar(fingerprint="fp", workflow="w", error_type="E") is None


# ======================================================================================
# 2026-11-03 — una DLQ rota no puede fallar MUDA
# ======================================================================================
# Los dos tests de arriba afirman `is None`, y eso era igual de verde con la DLQ rota en silencio:
# medido, 0 líneas de log con el INSERT reventando y 0 con la base caída. Estos exigen el rastro.

class _CursorRoto:
    def __enter__(self): return self
    def __exit__(self, *_): return False
    def execute(self, *_a, **_k): raise RuntimeError('relation "copiloto_traumas" does not exist')


class _ConnRota:
    def cursor(self): return _CursorRoto()
    def close(self): pass


def _base_caida():
    raise ConnectionError("la base no está")


def _lineas_dlq_caida(caplog) -> list[dict]:
    import json
    salida = []
    for r in caplog.records:
        try:
            d = json.loads(r.getMessage())
        except ValueError:
            continue
        if d.get("evento") == EVENTO_DEPOSITO_FALLIDO:
            salida.append(d)
    return salida


@pytest.mark.parametrize("conn_factory", [lambda: _ConnRota(), _base_caida],
                         ids=["insert-revienta", "base-caida"])
def test_un_deposito_fallido_deja_UNA_linea_con_el_fingerprint_perdido(conn_factory, caplog):
    caplog.set_level("WARNING")
    cid = str(uuid.uuid4())
    assert TraumaStore(conn_factory, cid).depositar(fingerprint="fp-perdido", workflow="w",
                                                    error_type="E") is None
    lineas = _lineas_dlq_caida(caplog)
    assert len(lineas) == 1, f"la DLQ falló sin dejar rastro: {[r.getMessage() for r in caplog.records]}"
    assert lineas[0]["fingerprint_perdido"] == "fp-perdido"
    assert lineas[0]["workflow_perdido"] == "w"
    assert lineas[0]["cliente_id"] == cid


def test_CONTROL_un_deposito_sin_tenant_NO_avisa(caplog):
    # Motivo legítimo (ruta pública): avisar acá gritaría en el caso normal y el aviso se desarmaría.
    from deposito_traumas import depositar
    caplog.set_level("WARNING")
    assert depositar(lambda cid: TraumaStore(_base_caida, cid), fingerprint="fp", workflow="w",
                     error_type="E", cliente_id=None, costura="http") is False
    assert _lineas_dlq_caida(caplog) == []


def test_la_fabrica_que_revienta_tambien_deja_rastro(caplog):
    from deposito_traumas import depositar
    caplog.set_level("WARNING")

    def fabrica_rota(_cid):
        raise RuntimeError("no pude armar el store")

    assert depositar(fabrica_rota, fingerprint="fp-f", workflow="w", error_type="E",
                     cliente_id="c1", costura="http") is False
    assert [d["fingerprint_perdido"] for d in _lineas_dlq_caida(caplog)] == ["fp-f"]


def test_si_el_AVISO_mismo_falla_depositar_sigue_sin_lanzar(monkeypatch):
    import log_estructurado

    def log_roto(*_a, **_k):
        raise RuntimeError("el logger también se cayó")

    monkeypatch.setattr(log_estructurado, "log_error", log_roto)
    assert TraumaStore(_base_caida, "c1").depositar(fingerprint="fp", workflow="w",
                                                    error_type="E") is None


# ======================================================================================
# 2026-08-01 — el ciclo pasó a ser UNO SOLO cross-tenant: agrupa por BUG, no por ocurrencia
# ======================================================================================
@necesita_pg
@necesita_rol_dlq
def test_tomar_un_bug_distinto_agrupa_por_fingerprint_cross_tenant(tenants, conn_de_tenant,
                                                                    store_cruda):
    """EL CONTROL DEL REDISEÑO. Dos tenants distintos sufren el MISMO bug (mismo `fingerprint`):
    `tomar_un_bug_distinto()` tiene que devolver UN SOLO representante —no uno por tenant—, y
    `hermanos_del_mismo_bug(fingerprint, excepto=<el tomado>)` tiene que devolver justo el otro.

    Sin esto el ciclo forjaría el MISMO parche dos veces y abriría dos PRs idénticos para un único
    defecto de nuestro código — exactamente lo que el índice único `(cliente_id, fingerprint)` obliga
    a que pase si nadie agrupa (ver `trauma_store.tomar_un_bug_distinto`).

    Es el ÚNICO test que distingue el rediseño de la topología anterior: con un solo tenant, un ciclo
    por tenant y un ciclo global se comportan exactamente igual.
    """
    a, b = tenants
    store_a, store_b = _store(conn_de_tenant, a), _store(conn_de_tenant, b)
    #: Único por corrida: `store_cruda` ve la DLQ ENTERA, así que un fingerprint fijo podría chocar
    #: con el de otra corrida que dejó filas colgadas.
    fingerprint = f"fp-mismo-bug-{uuid.uuid4().hex[:8]}"

    # Varias veces a propósito: `tomar_un_bug_distinto` ordena por `dedupe_count DESC` (se repara
    # primero lo que más duele) y esta conexión ve los pendientes de TODA la base de tests. Con un
    # solo hit, un residuo de otro test podría ganarle el turno y el test fallaría por contaminación
    # en vez de por el comportamiento que mide.
    for _ in range(9):
        _depositar(store_a, fingerprint=fingerprint)
        _depositar(store_b, fingerprint=fingerprint)

    tomado = store_cruda.tomar_un_bug_distinto()
    assert tomado is not None, "el store cross-tenant no vio ningún trauma pendiente"
    assert tomado["fingerprint"] == fingerprint, (
        f"tomó {tomado['fingerprint']!r} en vez del bug de este test: hay pendientes viejos con "
        f"dedupe_count más alto en la base de tests (contaminación, no un fallo del agrupado)")
    # Que el representante sea de A o de B ya prueba lo cross-tenant: `store_cruda` nunca declaró
    # ningún tenant y sin embargo alcanzó la fila de uno de los dos.
    assert tomado["cliente_id"] in (a, b), "el representante tiene que ser el de A o el de B"
    assert _estado(conn_de_tenant, tomado["cliente_id"], tomado["id"]) == EN_PROCESO

    hermanos = store_cruda.hermanos_del_mismo_bug(fingerprint, excepto=tomado["id"])
    assert len(hermanos) == 1, "tiene que quedar exactamente el OTRO tenant, pendiente"
    dueno_del_otro = b if tomado["cliente_id"] == a else a
    assert hermanos[0]["cliente_id"] == dueno_del_otro
    # El hermano NO se tocó al tomar (se cierra recién al marcar `reparacion_propuesta`): sigue
    # pendiente, no en_proceso.
    assert _estado(conn_de_tenant, dueno_del_otro, hermanos[0]["id"]) == PENDIENTE


# ======================================================================================
# La cola va por TURNOS: un bug que rebota no puede quedarse con todas las corridas
# ======================================================================================
# Medido en prod el 2026-12-23: el mismo trauma sin categoría salió `rechazado_por_gate` en cinco
# corridas seguidas. El rechazo lo devolvía a `pendiente` y, como el orden era sólo
# `dedupe_count DESC`, volvía a ser el primero siempre. Ningún otro bug avanzaba.
def _devolver_a_la_cola(conn_de_tenant, tomado: dict) -> None:
    """Lo que hace `_soltar` del workflow: vuelve a `pendiente` y NO toca `ultimo_intento_en`."""
    conn = conn_de_tenant(tomado["cliente_id"])()
    try:
        with conn.cursor() as cur:
            cur.execute(f"UPDATE {TABLA} SET estado = %s, updated_at = now() WHERE id = %s",
                        (PENDIENTE, tomado["id"]))
            assert cur.rowcount == 1
    finally:
        conn.close()


def _depositar_veces(store, fingerprint: str, veces: int) -> None:
    for _ in range(veces):
        _depositar(store, fingerprint=fingerprint)


@necesita_pg
@necesita_rol_dlq
def test_un_bug_que_vuelve_a_la_cola_le_deja_el_turno_a_los_demas(tenants, conn_de_tenant,
                                                                   store_cruda):
    a, _ = tenants
    store = _store(conn_de_tenant, a)
    rebota, espera = (f"fp-{n}-{uuid.uuid4().hex[:8]}" for n in ("rebota", "espera"))
    _depositar_veces(store, rebota, 12)
    _depositar_veces(store, espera, 9)

    # Control: entre los nunca intentados sigue primero el que más duele.
    primero = store_cruda.tomar_un_bug_distinto()
    assert primero["fingerprint"] == rebota
    _devolver_a_la_cola(conn_de_tenant, primero)

    segundo = store_cruda.tomar_un_bug_distinto()
    assert segundo["fingerprint"] == espera, "el que rebotó le ganó el turno al que nunca se intentó"
    _devolver_a_la_cola(conn_de_tenant, segundo)

    # Y el que rebotó NO se perdió: cuando todos tuvieron su turno, le vuelve a tocar. En bucle y
    # con tope porque esta conexión ve la DLQ entera: un residuo ajeno sin intentar va antes.
    for _ in range(50):
        tomado = store_cruda.tomar_un_bug_distinto()
        _devolver_a_la_cola(conn_de_tenant, tomado)
        assert tomado["fingerprint"] != espera, "le tocó dos veces a uno antes que al otro"
        if tomado["fingerprint"] == rebota:
            break
    else:
        pytest.fail("el bug que rebotó no volvió a tener turno")


@necesita_pg
@necesita_rol_dlq
def test_el_turno_es_del_BUG_no_de_cada_tenant_que_lo_sufre(tenants, conn_de_tenant, store_cruda):
    """Las filas hermanas del bug intentado siguen con `ultimo_intento_en` en NULL. Si el turno se
    mirara por fila, pasarían por nunca intentadas y el mismo bug se llevaría un turno por tenant."""
    a, b = tenants
    store_a, store_b = _store(conn_de_tenant, a), _store(conn_de_tenant, b)
    compartido, otro = (f"fp-{n}-{uuid.uuid4().hex[:8]}" for n in ("compartido", "otro"))
    _depositar_veces(store_a, compartido, 12)
    _depositar_veces(store_b, compartido, 12)
    _depositar_veces(store_a, otro, 9)

    primero = store_cruda.tomar_un_bug_distinto()
    assert primero["fingerprint"] == compartido
    _devolver_a_la_cola(conn_de_tenant, primero)

    assert store_cruda.tomar_un_bug_distinto()["fingerprint"] == otro


@necesita_pg
@necesita_rol_dlq
def test_REINTENTAR_desde_la_consola_no_lo_manda_al_final(tenants, conn_de_tenant, store_cruda):
    """El reintento es un pedido explícito de una persona: entra con los nunca intentados."""
    a, _ = tenants
    store = _store(conn_de_tenant, a)
    pedido, espera = (f"fp-{n}-{uuid.uuid4().hex[:8]}" for n in ("pedido", "espera"))
    _depositar_veces(store, pedido, 12)
    _depositar_veces(store, espera, 9)

    tomado = store_cruda.tomar_un_bug_distinto()
    assert tomado["fingerprint"] == pedido
    assert store.reabrir(tomado["id"]) is True

    assert store_cruda.tomar_un_bug_distinto()["fingerprint"] == pedido
