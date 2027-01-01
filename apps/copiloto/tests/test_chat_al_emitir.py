"""E1.179: el mensaje del chat al emitir se escribe antes de saber cómo termina. Ningún final lo puede desmentir."""
import re

import httpx
import pytest
from fastapi import FastAPI

from actividad_al_hilo import make_publicar_actividad
from afip_web import create_afip_app
from test_arca_no_atiende import con_factura
from test_dos_notas_de_credito import emitir, factura, mundo  # noqa: F401 - fixture
from test_factura_en_duda import HOY, facturas

# El texto exacto está en `test_actividad_al_hilo.py`. Acá, lo que ninguno puede hacer: dar por hecho un final,
# prometer un aviso o sonar a que sigue en curso.
DA_POR_HECHO = re.compile(r"emití\b|emitimos|emitid|mand[éa]|salió|ya está|te aviso|no se emitió|vas a ver|estamos|en curso", re.I)


def una_sola_y_cierta(chat):
    assert list(chat) == ["act-factura-b1"]
    texto = chat["act-factura-b1"]
    assert "Las que ARCA confirma" in texto and not DA_POR_HECHO.search(texto), texto


@pytest.mark.parametrize("malo", ["Mandé a emitir la factura. En Facturación, vas a ver si ya salió.",
                                  "Emitimos la factura. Ya está en Facturación.", "Cuando ARCA conteste te aviso."])
def test_la_regla_rechaza_los_textos_que_afirman_de_mas(malo):
    assert DA_POR_HECHO.search(malo)


def sale(arca): pass
def no_atiende(arca): arca.caida = 99
def en_duda(arca): arca.perder, arca.getVoucherInfo = 1, lambda *a: (_ for _ in ()).throw(Exception("timeout"))
def rechaza(arca): arca.rechazo = "(10048) El importe no cierra"
def repetida(arca): emitir({**factura(), "CbteFch": HOY.strftime("%Y%m%d")}, "la-primera")


FINALES = {"sale": (sale, lambda e: e["estado"] == "entregada"),
           "no_atiende": (no_atiende, lambda e: e["intentos_sin_salir"] == 1),
           "en_duda": (en_duda, lambda e: e["terminado"] and e["estado"] != "entregada"),
           "rechaza": (rechaza, lambda e: e["terminado"] and e["estado"] != "entregada"),
           "repetida": (repetida, lambda e: e["repetida"])}


@pytest.mark.asyncio
@pytest.mark.parametrize("final", FINALES)
async def test_el_chat_dice_algo_cierto_en_cada_final(mundo, final):  # noqa: F811
    arca, libro, _ = mundo
    preparar, llego = FINALES[final]
    chat: dict[str, str] = {}

    def sink(cid, session_id, text, choices, card=None, *, idem_key=None):
        chat.setdefault(idem_key, text)             # como el índice único de la tabla

    async def guion(f):
        async def confirmar(cid, fid, token):
            return await f.confirmar(token)
        app = FastAPI()
        app.include_router(create_afip_app(
            require_tenant=lambda: "t", perfil_store_factory=lambda c: None, cred_store_factory=lambda c: None,
            handoff_factory=lambda c: None, start_onboarding=lambda *a: "wf", confirmar_factura=confirmar,
            publicar_actividad=make_publicar_actividad(sink)).router)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as http:
            async def emite(e):
                token = (e.get("repetida") or {}).get("token") or e["token_confirmacion"]
                return await http.post("/afip/facturas/b1/confirmar", json={"token": token, "session_id": "s"})
            e = await f.espera()
            preparar(arca)
            vieja = await http.post("/afip/facturas/b1/confirmar", json={"token": "viejo", "session_id": "s"})
            assert vieja.status_code == 409 and chat == {}          # no se aceptó: no se dice nada
            assert (await emite(e)).status_code == 200
            e = await f.ver(llego)
            una_sola_y_cierta(chat)
            if final in ("no_atiende", "repetida"):
                arca.caida = 0
                assert (await emite(e)).status_code == 200
                assert (await f.fin())["estado"] == "entregada"
                una_sola_y_cierta(chat)              # el segundo intento no suma ni desmiente
                assert facturas(arca)
    await con_factura(guion)
