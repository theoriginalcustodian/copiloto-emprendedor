"""Reemplazos en proceso de los servicios externos. Se instalan ANTES de `serve._serve()` / `worker_*.main()`."""
from __future__ import annotations

import datetime as dt
import fcntl
import json
import os
import re
import time
import urllib.error
import uuid
from pathlib import Path

DIR = Path(os.environ["UC_ENTORNO_DIR"])
PUB = os.environ["UC_ENTORNO_URL_PUBLICA"]
CLAVE_LLM = "UC_ENTORNO_ID"     # LlmProvider exige una variable no vacía; ésta no es un secreto


def _hoy() -> dt.date:
    """El día del negocio (Argentina), el mismo que usa el producto."""
    from gasto_store import hoy_del_negocio
    return hoy_del_negocio()


# ── modelo ────────────────────────────────────────────────────────────────────────────────────────
def _num(t: str) -> str | None:
    m = re.search(r"\$?\s*(\d[\d.]*(?:,\d+)?)\s*(mil\b)?", t)
    if not m:
        return None
    n = float(m[1].replace(".", "").replace(",", "."))
    return f"{n * (1000 if m[2] else 1):.2f}"


def _cliente(t: str) -> str:
    m = re.search(r"\b(?:a|para|de)\s+((?:[A-ZÁÉÍÓÚÑ][\wáéíóúñ]+\s?)+)", t)
    return (m[1].strip() if m else "Consumidor Final")


def elegir(texto: str, tools: set[str]) -> tuple[str, dict] | None:
    """Reglas fijas: misma frase, misma herramienta. Sin regla → contesta texto."""
    t, monto = texto.lower(), _num(texto)
    item = [{"descripcion": "Servicio de prueba", "cantidad": 1, "precio_unitario": monto or "1000.00"}]
    reglas = [
        (r"cancel\w+ (la )?factura", "cancelar_factura", {}),
        (r"factur[aá]", "emitir_factura", {"cliente_nombre": _cliente(texto), "items": item, "concepto": "productos"}),
        (r"presupuest", "registrar_presupuesto", {"concepto": "Trabajo de prueba", "cliente_nombre": _cliente(texto), "items": item}),
        (r"gast[eéoó]|pagu[eé]|compr[eé]", "registrar_gasto", {"monto": monto, "categoria": "transporte" if "nafta" in t else "otros", "descripcion": texto[:80]}),
        (r"me pagaron|cobr[eé]|entraron", "registrar_ingreso", {"monto": monto, "cliente": _cliente(texto), "medio_pago": "efectivo"}),
        (r"link de (pago|cobro)", "mp_charge", {"amount": float(monto or 1000), "concept": "Cobro de prueba"}),
        (r"cliente nuevo|agreg\w+ .*cliente", "registrar_cliente", {"nombre": _cliente(texto)}),
        (r"record|tarjeta|anot[aá]", "crear_tarjeta_mi_dia", {"texto": texto[:80]}),
        (r"mail|correo", "gmail_send", {"to": "cliente@prueba.invalid", "subject": "Prueba", "body": "Hola"}),
        (r"c[oó]mo vengo|resumen|n[uú]meros", "consultar_negocio", {"consulta": "portada"}),
        (r"error", "buscar_mis_errores", {}),
    ]
    for rx, tool, args in reglas:
        if re.search(rx, t) and tool in tools:
            return tool, {k: v for k, v in args.items() if v is not None}
    return None


def modelo(*_a, **_k):
    from clients.agent.providers.llm import LlmProvider

    class ModeloDePrueba(LlmProvider):
        """Subclase del proveedor real: arma y parsea el pedido con el código de producción; sólo finge el POST."""

        def _post(self, url, body, timeout):
            p = json.loads(body)
            ult = p["messages"][-1]
            texto = str(ult.get("content") or "")
            if ult["role"] == "user" and "falla del modelo" in texto.lower():
                raise urllib.error.HTTPError(url, 500, "falla fingida", {}, None)
            if ult["role"] == "user" and "respuesta lenta" in texto.lower():
                time.sleep(8)
            nombres = {t["function"]["name"] for t in p.get("tools") or []}
            tool = elegir(texto, nombres) if ult["role"] == "user" else None
            if tool:
                msg = {"content": None, "tool_calls": [{"id": f"call_{uuid.uuid4().hex[:12]}", "type": "function",
                       "function": {"name": tool[0], "arguments": json.dumps(tool[1])}}]}
            elif ult["role"] == "tool":
                obs = json.loads(texto) if texto.startswith("{") else {}
                msg = {"content": str(obs.get("error") or obs.get("mensaje") or "Listo, quedó hecho (modelo de prueba).")}
            else:
                msg = {"content": f"Soy el modelo de prueba. Me escribiste: «{texto[:200]}»"}
            return {"choices": [{"message": msg, "finish_reason": "tool_calls" if tool else "stop"}],
                    "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}}

        def _call_openrouter(self, model, system, user, history):
            return "Resumen del modelo de prueba."

    return ModeloDePrueba(primary_model="modelo-de-prueba", failover_model="modelo-de-prueba",
                          api_key_env=CLAVE_LLM, url="http://127.0.0.1:1/fingido", quantizations=())


# ── voz y foto: el texto sale de un archivo que la prueba puede cambiar en caliente ─────────────────
def _leer(nombre: str, default: str) -> str:
    f = DIR / nombre
    return f.read_text(encoding="utf-8").strip() if f.exists() else default


class VozDePrueba:
    def transcribe(self, audio_bytes, *, filename="", content_type=""):
        return _leer("voz.txt", "Gasté 1500 pesos en nafta")


def leer_ticket(imagen_bytes, content_type):
    return json.loads(_leer("ticket.json", json.dumps({
        "monto": 12345.67, "evidencia_monto": "TOTAL 12345,67", "fecha": _hoy().isoformat(),
        "proveedor": "Ferretería de Prueba", "categoria": "herramientas", "legible": True})))


def leer_renglones(imagen_bytes, content_type):
    t = leer_ticket(imagen_bytes, content_type)
    return [str(t.get("proveedor") or "Comercio de Prueba"), f"Fecha {t.get('fecha') or ''}",
            f"TOTAL {t.get('monto')}"]


# ── ARCA ──────────────────────────────────────────────────────────────────────────────────────────
class _Libro:
    """Numeración y comprobantes «autorizados», en un archivo con candado: sobrevive a cada gateway y al worker."""

    def __enter__(self):
        self.f = open(DIR / "arca.json", "a+", encoding="utf-8")
        fcntl.flock(self.f, fcntl.LOCK_EX)
        self.f.seek(0)
        self.d = json.loads(self.f.read() or "{}")
        return self.d

    def __exit__(self, tipo, *_):
        if tipo is None:
            self.f.seek(0)
            self.f.truncate()
            json.dump(self.d, self.f)
        self.f.close()


def _certificado(cuit: str, dias: int = 700) -> tuple[str, str]:
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization as s
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID
    k = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    n = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, f"entorno-prueba {cuit}")])
    ya = dt.datetime.now(dt.timezone.utc)
    c = (x509.CertificateBuilder().subject_name(n).issuer_name(n).public_key(k.public_key())
         .serial_number(x509.random_serial_number()).not_valid_before(ya - dt.timedelta(days=1))
         .not_valid_after(ya + dt.timedelta(days=dias)).sign(k, hashes.SHA256()))
    return (c.public_bytes(s.Encoding.PEM).decode(),
            k.private_bytes(s.Encoding.PEM, s.PrivateFormat.TraditionalOpenSSL, s.NoEncryption()).decode())


def _facturacion(afip):
    from afip.electronic_billing import ElectronicBilling

    class FacturacionDePrueba(ElectronicBilling):
        """La clase real: arma y lee los pedidos con el código de la biblioteca; sólo finge lo que sale a la red."""

        def executeRequest(self, operation, params={}):
            if operation == "FEDummy":
                return {"AppServer": "OK", "DbServer": "OK", "AuthServer": "OK"}
            if operation == "FECAESolicitar":
                return self._autorizar(**params["FeCAEReq"])
            p = params.get("FeCompConsReq", params)
            with _Libro() as d:
                c = d.get(f"{self.afip.CUIT}|{int(p['PtoVta'])}|{int(p['CbteTipo'])}", {"ultimo": 0, "cbtes": {}})
            if operation == "FECompUltimoAutorizado":
                if _leer("arca_falla.txt", "") == "no_atiende":
                    raise Exception("ARCA no atiende (fingido por el entorno de prueba)")
                return {"CbteNro": c["ultimo"]}
            if operation == "FECompConsultar":
                return {"ResultGet": c["cbtes"].get(str(int(p["CbteNro"])))}
            raise NotImplementedError(f"el ARCA de prueba no atiende {operation}")

        def _autorizar(self, FeCabReq, FeDetReq):
            if _leer("arca_falla.txt", "") == "rechazo":
                raise Exception("(10016) rechazo fingido por el entorno de prueba")
            if _leer("arca_falla.txt", "") == "caida":
                raise Exception("ARCA no responde (caída fingida)")
            data, tipo = FeDetReq["FECAEDetRequest"], int(FeCabReq["CbteTipo"])
            n = int(data["CbteDesde"])
            with _Libro() as d:
                c = d.setdefault(f"{self.afip.CUIT}|{int(FeCabReq['PtoVta'])}|{tipo}", {"ultimo": 0, "cbtes": {}})
                if n != c["ultimo"] + 1:
                    raise Exception("(10016) El numero o fecha del comprobante no se corresponde con el proximo a autorizar")
                c["ultimo"], cae = n, f"99{tipo:03d}{n:09d}"      # 14 dígitos; 99… = inventado
                vto = (_hoy() + dt.timedelta(days=10)).strftime("%Y%m%d")
                c["cbtes"][str(n)] = {**data, "PtoVta": FeCabReq["PtoVta"], "CbteTipo": tipo, "CodAutorizacion": cae,
                                      "FchVto": vto, "Resultado": "A"}
            return {"FeDetResp": {"FECAEDetResponse": {"CAE": cae, "CAEFchVto": vto, "Resultado": "A"}}}

        def createPDF(self, cuerpo):
            return {"file": f"{PUB}/_prueba/pdf/{cuerpo['file_name']}.pdf", "file_name": cuerpo["file_name"],
                    "file_expiration": (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=24)).isoformat()}

    return FacturacionDePrueba(afip)


class ArcaDePrueba:
    def __init__(self, cuit: str):
        self.cuit = self.CUIT = cuit
        self.ElectronicBilling = _facturacion(self)

    # Las cuatro corridas del alta, con la forma que documenta el proveedor. Terminan en la primera consulta.
    def createAutomation(self, automatizacion, params, wait=True):
        datos = self._correr(automatizacion, params)
        ident = uuid.uuid4().hex
        with _Libro() as d:
            d.setdefault("corridas", {})[ident] = datos
        return {"id": ident, "status": "in_process"}

    def getAutomationDetails(self, ident, wait=True):
        with _Libro() as d:
            return {"id": ident, "status": "complete", "data": d["corridas"][ident]}

    def _correr(self, automatizacion, params):
        if automatizacion.startswith("create-cert-"):
            cert, key = _certificado(self.cuit)
            return {"cert": cert, "key": key}
        if automatizacion.startswith("auth-web-service-"):
            return {"status": "created"}
        with _Libro() as d:
            puntos = d.setdefault("puntos", {}).setdefault(self.cuit, [])
            if automatizacion == "create-sales-point":
                puntos.append({"number": str(params["numero"]), "displayName": params["nombreFantasia"],
                               "system": "Factura Electronica - Monotributo - Web Services",
                               "deactivated": False, "blocked": False})
                return {"status": "created"}
            if automatizacion == "list-sales-points":
                return list(puntos)
        raise NotImplementedError(f"el proveedor de prueba no atiende {automatizacion}")


def _construir_arca(gw):
    if gw._production:
        raise RuntimeError("entorno de prueba: ARCA de producción está prohibida")
    return ArcaDePrueba(gw._cuit)


# ── MercadoPago ───────────────────────────────────────────────────────────────────────────────────
def _mp(req):
    import httpx
    ruta = req.url.path
    if req.url.host != "api.mercadopago.com":
        return httpx.Response(500)
    if ruta == "/oauth/token":
        return httpx.Response(200, json={"access_token": "PRUEBA-FALSA-at", "refresh_token": "PRUEBA-FALSA-rt",
                                         "expires_in": 15552000, "user_id": 990000001, "public_key": "PRUEBA", "live_mode": False})
    if ruta == "/checkout/preferences":
        i = uuid.uuid4().hex[:10]
        return httpx.Response(201, json={"id": i, "init_point": f"{PUB}/_prueba/mp/pagar/{i}"})
    if ruta == "/v1/payments/search":
        return httpx.Response(200, json={"results": []})
    if ruta.startswith("/v1/payments/"):
        return httpx.Response(200, json={"id": ruta.rsplit("/", 1)[1], "status": "approved", "transaction_amount": 5000,
                                         "currency_id": "ARS", "date_approved": dt.datetime.now(dt.timezone.utc).isoformat()})
    return httpx.Response(404)


# ── Composio: nadie conectó nada ──────────────────────────────────────────────────────────────────
class ComposioDePrueba:
    class tools:
        @staticmethod
        def execute(slug, **_):
            raise Exception("No connected account found (ConnectedAccountNotFound)")

    class connected_accounts:
        @staticmethod
        def list(**_):
            return {"items": []}

        @staticmethod
        def delete(_id):
            return None

        @staticmethod
        def initiate(**_):
            return {"redirect_url": f"{PUB}/_prueba/composio"}
        link = initiate

    class auth_configs:
        @staticmethod
        def list(**_):
            return {"items": [{"id": "ac_prueba", "is_composio_managed": False}]}


def _pdf(titulo: str) -> bytes:
    cont = f"BT /F1 16 Tf 40 780 Td (PRUEBA - SIN VALOR FISCAL) Tj 0 -30 Td ({titulo}) Tj ET".encode("latin-1", "replace")
    objs = [b"<</Type/Catalog/Pages 2 0 R>>", b"<</Type/Pages/Kids[3 0 R]/Count 1>>",
            b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
            b"<</Length %d>>stream\n%s\nendstream" % (len(cont), cont), b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"]
    out, pos = b"%PDF-1.4\n", []
    for i, o in enumerate(objs, 1):
        pos.append(len(out))
        out += b"%d 0 obj%s endobj\n" % (i, o)
    x = len(out)
    out += b"xref\n0 6\n0000000000 65535 f \n" + b"".join(b"%010d 00000 n \n" % p for p in pos)
    return out + b"trailer<</Size 6/Root 1 0 R>>\nstartxref\n%d\n%%%%EOF" % x


def _con_paginas(crear):
    """Envuelve `serve.create_web_app`: agrega `/_prueba/*`, adelante del comodín de la web."""
    def crear_app(*a, **k):
        from fastapi import FastAPI
        from fastapi.responses import HTMLResponse, RedirectResponse, Response
        app, extra = crear(*a, **k), FastAPI()

        @extra.get("/_prueba/id")
        def identidad():
            return {"id": os.environ["UC_ENTORNO_ID"]}

        @extra.get("/_prueba/pdf/{nombre}")
        def pdf(nombre: str):
            return Response(_pdf(nombre), media_type="application/pdf")

        @extra.get("/_prueba/mp/autorizar")
        def autorizar(state: str = ""):
            return RedirectResponse(f"{PUB}/mp/callback?code=PRUEBA&state={state}")

        @extra.get("/_prueba/{resto:path}")
        def otra(resto: str):
            return HTMLResponse("<h1>Entorno de prueba</h1><p>Esta pantalla sería de un servicio externo.</p>")
        app.router.routes[0:0] = [r for r in extra.router.routes if getattr(r, "path", "").startswith("/_prueba")]
        return app
    return crear_app


def instalar(rol: str) -> None:
    import httpx
    from afip_gateway import AfipGateway
    from clients.agent.providers import mercadopago_gateway as mp
    from clients.agent.providers.composio_gateway import ComposioGateway
    AfipGateway._construir_cliente = _construir_arca
    mp.MercadoPagoGateway._default_http = lambda self: httpx.Client(transport=httpx.MockTransport(_mp))
    mp.AUTH_URL = f"{PUB}/_prueba/mp/autorizar"
    ComposioGateway._default_client_factory = lambda self: ComposioDePrueba
    if rol == "web":
        import serve
        import web
        web.build_stt = lambda: VozDePrueba()
        web._default_extraer_ticket = leer_ticket
        web._default_extraer_renglones = leer_renglones
        serve.create_web_app = _con_paginas(serve.create_web_app)
    elif rol == "worker":
        import worker_b
        worker_b.build_llm = modelo
    elif rol == "soporte":
        import worker_soporte
        worker_soporte.build_llm = modelo
