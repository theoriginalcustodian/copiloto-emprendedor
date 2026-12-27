"""SM-P11 — dictar a `factura` NO emite nada ante ARCA, probado contra el workflow REAL.

Por qué existe este test: `factura` estuvo excluida de `dictado_destinos` con el argumento «emitir es
irreversible ante ARCA». El criterio de pertenencia es otro (¿la tool PROPONE o ejecuta?), y la protección real
no vive en esa tabla sino en `FacturaWorkflow.confirmar` (token atado al contenido de la card). Un control de
aislamiento declarado en un comentario y no ejercitado por un caso hostil es indistinguible de uno ausente:
acá se ejercita.

Qué se hace: el dictado corre por la misma `emitir_factura` del catálogo, con las MISMAS funciones de red de
producción (`make_signal_factura`, `make_consultar_factura`, `make_abrir_borrador_de_presupuesto` de `web`)
apuntadas al `FacturaWorkflow` de Temporal (time-skipping). Sólo se fakean las activities (la que "emite" cuenta
cuántas veces la llamaron: ESA es la medida de «tocó ARCA») y los stores de credencial/perfil.

Control positivo (sin él, `emisiones == []` podría ser un instrumento ciego): confirmar con el token de la card
SÍ emite, una vez.
"""
from __future__ import annotations

import asyncio
import contextvars
import uuid
from datetime import date

import httpx
import pytest
import pytest_asyncio
from temporalio import activity
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

import dictado_destinos as DD
import tool_catalog
import web
from afip_web import create_afip_app
from afip_factura_workflow import FacturaWorkflow
from test_facturar_por_voz import CUIT_EMISOR, _CredFake, _PerfilStoreFake, _perfil

COLA = "sm-p11-dictado-factura"
CLIENTE = "tenant-dictado"
CUIT_WF = "20111111112"
PERFIL_WF = {"cuit": CUIT_WF, "razon_social": "Juan Pérez", "domicilio_comercial": "Calle 1",
             "condicion_iva": "monotributo", "ingresos_brutos": "exento",
             "inicio_actividades": date(2020, 1, 1).isoformat(), "punto_venta": 1}


class _Ctx:
    cliente_id = CLIENTE
    composio_user_id = "42"


def _actividades(emisiones: list):
    @activity.defn(name="cargar_contexto_factura")
    async def cargar_contexto_factura(cliente_id: str, cuit: str) -> dict:
        return {"perfil": dict(PERFIL_WF), "tiene_certificado": True}

    @activity.defn(name="reservar_numero_comprobante")
    async def reservar_numero_comprobante(cliente_id: str, cuit: str, punto_venta: int, tipo_cbte: int) -> int:
        return 11

    @activity.defn(name="emitir_comprobante")
    async def emitir_comprobante(cliente_id: str, cuit: str, payload: dict, idem_key: str,
                                 workflow_id: str, receptor_nombre: str = "",
                                 nro_reservado: int | None = None,
                                 control_repetida: dict | None = None) -> dict:
        emisiones.append(nro_reservado)          # <- ESTA es la medida de «tocó ARCA»
        return {"ok": True, "duplicado": False, "id": 1, "cae": "CAE-11", "nro": 11,
                "cae_vto": "2026-08-01", "tipo_cbte": 11, "punto_venta": 1, "total": "100.00",
                "estado": "emitida"}

    @activity.defn(name="generar_pdf_comprobante")
    async def generar_pdf_comprobante(*args, **kwargs) -> dict:
        return {"ok": False}

    @activity.defn(name="archivar_factura_en_drive")
    async def archivar_factura_en_drive(*args, **kwargs) -> dict:
        return {"ok": False}

    return [cargar_contexto_factura, reservar_numero_comprobante, emitir_comprobante,
            generar_pdf_comprobante, archivar_factura_en_drive]


def _puente(loop, fn):
    """La tool corre `asyncio.run(...)` en OTRO hilo (así la llama el motor); el cliente de Temporal vive en el
    loop del test. Cada llamada de red de la tool se delega al loop dueño del cliente."""
    async def envuelta(*a, **k):
        return await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(fn(*a, **k), loop))
    return envuelta


def _tool(env, loop, ahora_iso: str):
    async def sin_borrador_previo(cliente_id):
        return None                              # Visibility no es lo que se prueba: siempre borrador nuevo

    perfil = _perfil()
    return tool_catalog.make_tool_executor(
        None, now_iso_provider=lambda: ahora_iso,
        afip_cred_store_factory=lambda cid: _CredFake(CUIT_EMISOR),
        afip_perfil_store_factory=lambda cid: _PerfilStoreFake(perfil),
        abrir_borrador_dictado=_puente(loop, web.make_abrir_borrador_de_presupuesto(env.client, task_queue=COLA)),
        consultar_factura_dictado=_puente(loop, web.make_consultar_factura(env.client)),
        signal_factura_dictado=_puente(loop, web.make_signal_factura(env.client)),
        buscar_borrador_dictado=sin_borrador_previo)


async def _dictar_factura(env, idem_key=None):
    """El turno de dictado: la MISMA tool que el scope de `dictado:factura` ofrece, con lo que dijo la persona."""
    loop = asyncio.get_running_loop()
    ahora = (await env.get_current_time()).replace(tzinfo=None).isoformat()
    ex = _tool(env, loop, ahora)
    item = {"descripcion": "el service", "cantidad": "1", "precio_unitario": "100"}
    res = await asyncio.to_thread(ex, "emitir_factura",
                                  {"cliente_nombre": "Consumidor Final", "items": [item]}, _Ctx(),
                                  confirmed=False, idem_key=idem_key or f"dictado-{uuid.uuid4()}")
    return res


@pytest.mark.asyncio
async def test_ADVERSARIAL_dictar_una_factura_arma_la_card_y_NO_emite_ante_arca():
    emisiones: list = []
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=_actividades(emisiones)):
            res = await _dictar_factura(env)

            assert res.status == "ok" and res.is_write is False
            assert res.artifact is not None and res.artifact.kind == "factura_propuesta"
            assert res.artifact.data["faltantes"] == [], "el caso hostil debe llegar al gate completo, no cortarse antes"
            assert "TODAVÍA NO está emitida" in res.observation["result"]

            handle = env.client.get_workflow_handle(web._wf_id_factura(CLIENTE, res.artifact.data["factura_id"]))
            estado = await handle.query("estado")
            assert estado["estado"] == "esperando_confirmacion", "el borrador queda esperando a la persona"
            assert estado["token_confirmacion"], "el gate existe: sin token no hay emisión"
            assert not (estado.get("resultado") or {}).get("cae")

            await env.sleep(3600)        # pasa el tiempo: nadie confirma → nada se emite solo
            assert (await handle.query("estado"))["estado"] == "esperando_confirmacion"
            await handle.signal("cancelar")
            await handle.result()

    assert emisiones == [], "dictar a `factura` tocó ARCA sin el confirm de la persona"


@pytest.mark.asyncio
async def test_E1123_reintentar_el_mismo_dictado_no_duplica_los_items():
    """El motor reintenta la tool con la misma clave; la búsqueda puede no ver todavía el borrador abierto."""
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=_actividades([])):
            await _dictar_factura(env, "dictado-e1123")
            res = await _dictar_factura(env, "dictado-e1123")
            handle = env.client.get_workflow_handle(web._wf_id_factura(CLIENTE, res.artifact.data["factura_id"]))
            estado = await handle.query("estado")
            assert [i["descripcion"] for i in estado["items"]] == ["el service"]
            assert estado["total"] == "100.00"


@pytest.mark.asyncio
async def test_ADVERSARIAL_un_token_que_no_es_el_de_la_card_no_emite():
    emisiones: list = []
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=_actividades(emisiones)):
            res = await _dictar_factura(env)
            handle = env.client.get_workflow_handle(web._wf_id_factura(CLIENTE, res.artifact.data["factura_id"]))
            rechazo = await handle.execute_update("confirmar", "token-inventado")
            assert rechazo["aceptado"] is False
            assert (await handle.query("estado"))["estado"] == "esperando_confirmacion"
            await handle.signal("cancelar")
            await handle.result()

    assert emisiones == []


@pytest.mark.asyncio
async def test_CONTROL_POSITIVO_confirmar_con_el_token_de_la_card_SI_emite_una_vez():
    """Prueba que el instrumento VE una emisión: si esto fallara, los `emisiones == []` de arriba no valdrían."""
    emisiones: list = []
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow],
                          activities=_actividades(emisiones)):
            res = await _dictar_factura(env)
            handle = env.client.get_workflow_handle(web._wf_id_factura(CLIENTE, res.artifact.data["factura_id"]))
            token = (await handle.query("estado"))["token_confirmacion"]
            assert (await handle.execute_update("confirmar", token))["aceptado"] is True
            await handle.result()

    assert emisiones == [11], "el confirm de la persona es el ÚNICO camino que emite, y emite una sola vez"


def test_el_scope_del_dictado_de_factura_ofrece_UNA_sola_tool_y_no_es_de_las_que_escriben():
    """El LLM de un dictado no tiene a mano nada que confirme ni anule: sólo `emitir_factura`, que propone."""
    scope = DD.scope_de_sesion("dictado:factura:s1")
    assert scope["tool_names"] == ["emitir_factura"]
    nombres = {t["function"]["name"] for t in tool_catalog.build_tool_catalog()}
    assert "emitir_factura" in nombres
    assert "emitir_factura" not in tool_catalog.WRITE_TOOLS


# ── E1.132: un dictado repetido o atrasado no suma ni pierde ítems ──────────────────────────────────

_ACTOR = contextvars.ContextVar("actor", default=None)


def _it(descripcion, cantidad="1", precio="100"):
    return {"descripcion": descripcion, "cantidad": cantidad, "precio_unitario": precio}


DOS = [_it("el service"), _it("repuesto", "2", "50")]
PREVIOS = [_it("flete", "1", "10"), _it("visita", "1", "20")]


class _Dictados:
    """La tool real contra el workflow real. `antes_de_senal(actor, n)` deja ordenar o cortar cada señal."""

    def __init__(self, env):
        self.env, self.ve, self.abierto = env, False, None
        self.antes_de_senal = None
        self.senales: dict = {}

    async def dictar(self, idem_key, items, actor=None):
        _ACTOR.set(actor)
        loop = asyncio.get_running_loop()
        ahora = (await self.env.get_current_time()).replace(tzinfo=None).isoformat()
        senal = web.make_signal_factura(self.env.client)

        async def signal(cliente_id, factura_id, nombre, payload):
            quien = _ACTOR.get()
            self.senales[quien] = self.senales.get(quien, 0) + 1
            if self.antes_de_senal:
                await self.antes_de_senal(quien, self.senales[quien])
            await senal(cliente_id, factura_id, nombre, payload)

        async def buscar(cliente_id):
            return self.abierto if self.ve else None

        perfil = _perfil()
        ex = tool_catalog.make_tool_executor(
            None, now_iso_provider=lambda: ahora,
            afip_cred_store_factory=lambda cid: _CredFake(CUIT_EMISOR),
            afip_perfil_store_factory=lambda cid: _PerfilStoreFake(perfil),
            abrir_borrador_dictado=_puente(loop, web.make_abrir_borrador_de_presupuesto(self.env.client,
                                                                                        task_queue=COLA)),
            consultar_factura_dictado=_puente(loop, web.make_consultar_factura(self.env.client)),
            signal_factura_dictado=_puente(loop, signal), buscar_borrador_dictado=buscar)
        res = await asyncio.to_thread(ex, "emitir_factura",
                                      {"cliente_nombre": "Consumidor Final", "items": items}, _Ctx(),
                                      confirmed=False, idem_key=idem_key)
        self.abierto = self.abierto or f"dictado-{idem_key}"
        return res

    def handle(self):
        return self.env.client.get_workflow_handle(web._wf_id_factura(CLIENTE, self.abierto))

    async def ver(self):
        e = await self.handle().query("estado")
        return [i["descripcion"] for i in e["items"]], e["total"]


@pytest_asyncio.fixture
async def mundo():
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue=COLA, workflows=[FacturaWorkflow], activities=_actividades([])):
            yield _Dictados(env)


DOS_OK = (["el service", "repuesto"], "200.00")


@pytest.mark.asyncio
async def test_E1132_dos_intentos_a_la_vez_dejan_los_items_una_sola_vez(mundo):
    for n in range(20):
        mundo.abierto = None
        await asyncio.gather(mundo.dictar(f"a-la-vez-{n}", DOS), mundo.dictar(f"a-la-vez-{n}", DOS))
        assert await mundo.ver() == DOS_OK, f"corrida {n}"


@pytest.mark.asyncio
@pytest.mark.parametrize("orden", ["uno_entero_y_despues_el_otro", "senal_por_senal"])
async def test_E1132_dos_intentos_sobre_un_borrador_de_otro_dictado(mundo, orden):
    """Los dos leen los 2 ítems previos antes de que ninguno mande nada."""
    await mundo.dictar("previo", PREVIOS)
    mundo.ve = True
    total = 7                       # datos de venta, 2 bajas, 2 altas y cliente: 6 señales por intento
    leyo_b, fin_a = asyncio.Event(), asyncio.Event()
    paso = {"a": 0, "b": 0}

    async def ordenar(quien, n):
        if quien == "b":
            leyo_b.set()
        elif n == 1:
            await asyncio.wait_for(leyo_b.wait(), 30)
        if orden == "uno_entero_y_despues_el_otro":
            if quien == "b" and n == 1:
                await asyncio.wait_for(fin_a.wait(), 30)
            return
        paso[quien] = n
        otro = "b" if quien == "a" else "a"
        for _ in range(3000):       # A manda la n-ésima antes que B, y B antes que la n+1 de A
            if paso[otro] >= (n if quien == "b" else n - 1) or (quien == "b" and fin_a.is_set()):
                return
            await asyncio.sleep(0.01)
        raise AssertionError("orden trabado")

    mundo.antes_de_senal = ordenar

    async def a():
        await mundo.dictar("nuevo", DOS, "a")
        fin_a.set()

    await asyncio.gather(a(), mundo.dictar("nuevo", DOS, "b"))
    assert mundo.senales["a"] < total and mundo.senales["b"] < total
    assert mundo.senales["b"] >= 5, "B tenía que haber leído el borrador antes del reemplazo"
    assert await mundo.ver() == DOS_OK


@pytest.mark.asyncio
async def test_E1132_un_intento_atrasado_no_toca_el_dictado_siguiente(mundo):
    await mundo.dictar("uno", DOS)
    mundo.ve = True
    await mundo.dictar("dos", [_it("mercadería", "1", "5000")])
    await mundo.dictar("uno", DOS, "tarde")
    assert "tarde" not in mundo.senales, "llegó tarde: no manda nada"
    assert await mundo.ver() == (["mercadería"], "5000.00")


@pytest.mark.asyncio
async def test_E1132_una_senal_atrasada_no_vuelve_a_poner_lo_que_se_saco(mundo):
    """El intento leyó antes del reemplazo y sus señales llegan después."""
    await mundo.dictar("uno", DOS)
    mundo.ve = True
    leyo, seguir = asyncio.Event(), asyncio.Event()

    async def frenar(quien, n):
        if quien == "tarde" and n == 1:
            leyo.set()
            await asyncio.wait_for(seguir.wait(), 30)

    mundo.antes_de_senal = frenar
    viejo = asyncio.create_task(mundo.dictar("uno", [_it("el service"), _it("otro")], "tarde"))
    await asyncio.wait_for(leyo.wait(), 30)
    await mundo.dictar("dos", [_it("mercadería", "1", "5000")])
    seguir.set()
    await viejo
    assert await mundo.ver() == (["mercadería"], "5000.00")


@pytest.mark.asyncio
@pytest.mark.parametrize("sobre_otro, corte",
                         [(False, n) for n in range(1, 5)] + [(True, n) for n in range(1, 7)])
async def test_E1132_cortado_antes_de_cada_senal_y_repetido_queda_completo(mundo, sobre_otro, corte):
    if sobre_otro:
        await mundo.dictar("previo", PREVIOS)
        mundo.ve = True

    async def cortar(quien, n):
        if quien == "cortado" and n == corte:
            raise ConnectionError("corte")

    mundo.antes_de_senal = cortar
    assert (await mundo.dictar("k", DOS, "cortado")).status == "error"
    await mundo.dictar("k", DOS)
    assert await mundo.ver() == DOS_OK
    assert (await mundo.handle().query("estado"))["receptor"]


@pytest.mark.asyncio
async def test_E1132_dos_items_iguales_siguen_siendo_dos(mundo):
    iguales = [_it("corte"), _it("corte")]
    await mundo.dictar("k", iguales)
    await mundo.dictar("k", iguales)
    assert await mundo.ver() == (["corte", "corte"], "200.00")


@pytest.mark.asyncio
async def test_E1132_la_app_puede_editar_y_borrar_un_item_dictado(mundo):
    """Por las rutas de la app: la API sólo acepta claves con forma de UUID o `srv-N`."""
    await mundo.dictar("wf-1-0", DOS)
    items = (await mundo.handle().query("estado"))["items"]
    app = create_afip_app(
        require_tenant=lambda: CLIENTE, perfil_store_factory=lambda c: None, cred_store_factory=lambda c: None,
        handoff_factory=lambda c: None, start_onboarding=lambda *a: "wf",
        signal_factura=web.make_signal_factura(mundo.env.client))
    base = f"/afip/facturas/{mundo.abierto}/items"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as cli:
        editado = await cli.post(base, json={"clave": items[0]["clave"], "descripcion": "el service completo",
                                             "cantidad": "1", "precio_unitario": "150"})
        assert editado.status_code == 200, editado.text
        assert await mundo.ver() == (["el service completo", "repuesto"], "250.00")
        borrado = await cli.delete(f"{base}/clave/{items[1]['clave']}")
        assert borrado.status_code == 200, borrado.text
    await mundo.dictar("wf-1-0", DOS)       # el reintento no devuelve lo que la persona quitó
    assert await mundo.ver() == (["el service completo"], "150.00")
