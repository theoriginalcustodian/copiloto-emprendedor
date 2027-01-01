"""E1.49: lo que `/afip/estado` dice del alta de ARCA es lo que pasó con la ÚLTIMA que la persona inició.

Temporal de verdad, el workflow y las dos fábricas reales, y la ruta real. ARCA es simulado: falla o no
según el ambiente. Se consulta antes de que haya certificado, que es cuando fallaba."""
from __future__ import annotations

import asyncio
import uuid

import httpx
import pytest
import pytest_asyncio
from fastapi import FastAPI
from temporalio import activity
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

from afip_onboarding_workflow import AfipOnboardingWorkflow
from afip_web import create_afip_app
from web import make_consultar_onboarding, make_start_onboarding

CUIT = "20111111112"


@pytest_asyncio.fixture
async def temporal():
    async with await WorkflowEnvironment.start_local() as env:
        yield env.client


class _Creds:
    """`activo`: ambiente del certificado con el que se factura, o None si todavía no hay ninguno."""
    def __init__(self, activo=None):
        self.activo = activo

    def get(self, cuit):
        return {"ambiente": self.activo, "ws_autorizados": ["wsfe"]} if self.activo else None

    def ambientes_vinculados(self, cuit):
        return [self.activo] if self.activo else []

    def primer_cuit(self):
        return CUIT if self.activo else None

    def comprobacion(self, cuit, creds, punto_venta):
        return {"confirmado": False, "resultado": None}


class _Perfil:
    def get(self, cuit):
        return None


class Mundo:
    def __init__(self, temporal, cola):
        self.falla: set[str] = set()
        self.sigue = asyncio.Event()       # ARCA contesta cuando está puesto
        self.sigue.set()
        self.creds = _Creds()
        self._temporal, self._cola = temporal, cola
        self._iniciar = make_start_onboarding(temporal, task_queue=cola)

    async def alta(self, cuenta, ambiente):
        wf = await self._iniciar(cuenta, CUIT, "handle", ambiente)
        await self._temporal.get_workflow_handle(wf).result()

    async def ver(self, cuenta):
        app_afip = create_afip_app(
            require_tenant=lambda: cuenta, perfil_store_factory=lambda cid: _Perfil(),
            cred_store_factory=lambda cid: self.creds, handoff_factory=lambda cid: None,
            start_onboarding=self._iniciar, consultar_onboarding=make_consultar_onboarding(self._temporal))
        app = FastAPI()
        app.include_router(app_afip.router)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            r = await c.get("/afip/estado", params={"cuit": CUIT})
        assert r.status_code == 200
        return r.json()


@pytest_asyncio.fixture
async def mundo(temporal):
    cola = f"alta-{uuid.uuid4()}"
    m = Mundo(temporal, cola)

    @activity.defn(name="dar_de_alta_afip")
    async def dar_de_alta(cliente_id: str, cuit: str, handle: str, ambiente: str = "dev") -> dict:
        await m.sigue.wait()
        if ambiente in m.falla:
            raise RuntimeError("Clave o usuario incorrecto")
        return {"ok": True, "motivo": None, "ws_autorizados": ["wsfe"]}

    @activity.defn(name="verificar_habilitacion_afip")
    async def verificar(cliente_id: str, cuit: str, ambiente: str = "dev") -> dict:
        return {"habilitado": True, "motivo": None}

    async with Worker(temporal, task_queue=cola, workflows=[AfipOnboardingWorkflow],
                      activities=[dar_de_alta, verificar]):
        yield m


@pytest.mark.asyncio
@pytest.mark.parametrize("ambiente", ["prod", "dev"])
async def test_el_primer_alta_que_falla_por_la_clave_se_ve_y_al_corregirla_tambien(mundo, ambiente):
    cuenta, otra = str(uuid.uuid4()), str(uuid.uuid4())
    assert (await mundo.ver(cuenta))["onboarding"] is None        # nunca hubo alta
    mundo.falla = {ambiente}
    await mundo.alta(cuenta, ambiente)
    estado = await mundo.ver(cuenta)
    alta = estado["onboarding"]
    assert (alta["paso"], alta["terminado"], alta["causa"], alta["ambiente"]) == ("fallido", True, "dato", ambiente)
    assert "clave fiscal" in alta["motivo"] and estado["conectado"] is False
    assert (await mundo.ver(otra))["onboarding"] is None          # mismo CUIT, otra cuenta: no ve nada

    mundo.falla = set()
    await mundo.alta(cuenta, ambiente)
    assert (await mundo.ver(cuenta))["onboarding"]["paso"] == "habilitado"


@pytest.mark.asyncio
@pytest.mark.parametrize("primera,ultima", [("dev", "prod"), ("prod", "dev")])
async def test_con_altas_en_los_dos_ambientes_vale_la_ultima_iniciada(mundo, primera, ultima):
    cuenta = str(uuid.uuid4())
    await mundo.alta(cuenta, primera)
    mundo.creds.activo = primera                                  # ya vinculada y facturando con la primera
    mundo.falla = {ultima}
    await mundo.alta(cuenta, ultima)
    estado = await mundo.ver(cuenta)
    assert (estado["onboarding"]["paso"], estado["onboarding"]["ambiente"]) == ("fallido", ultima)
    assert estado["conectado"] is True and estado["ambiente"] == primera


@pytest.mark.asyncio
async def test_mientras_corre_se_ve_en_curso_aunque_la_otra_haya_terminado(mundo):
    cuenta = str(uuid.uuid4())
    await mundo.alta(cuenta, "dev")
    mundo.sigue.clear()
    wf = await mundo._iniciar(cuenta, CUIT, "handle", "prod")
    alta = (await mundo.ver(cuenta))["onboarding"]
    assert (alta["paso"], alta["terminado"]) == ("dando_de_alta", False)
    mundo.sigue.set()
    await mundo._temporal.get_workflow_handle(wf).result()
    assert (await mundo.ver(cuenta))["onboarding"]["paso"] == "habilitado"
