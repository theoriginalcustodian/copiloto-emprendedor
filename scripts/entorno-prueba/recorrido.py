"""Recorrido de punta a punta por HTTP contra el entorno de prueba. Sólo biblioteca estándar.

`python3 recorrido.py` comprueba que el producto anda; `python3 recorrido.py --candado`, que el entorno no
puede salir de lo de mentira. No acepta una dirección: la arma con UC_ENTORNO_WEB_PORT y UC_ENTORNO_DIR."""
import datetime as dt
import http.server
import io
import json
import math
import os
import random
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import wave

AQUI = os.path.dirname(os.path.abspath(__file__))
DIR = os.environ.get("UC_ENTORNO_DIR", "/tmp/uc-entorno-prueba")
VENV = os.environ.get("UC_ENTORNO_VENV", "/tmp/uc-entorno-venv")
PUERTO = int(os.environ.get("UC_ENTORNO_WEB_PORT", "18099"))
BASE, CORREO = f"http://127.0.0.1:{PUERTO}", f"http://127.0.0.1:{PUERTO + 2}"
ABRIR = urllib.request.build_opener(urllib.request.ProxyHandler({}))
CUIT, CLAVE, malos = "20111111112", "prueba1234", []
# Pasos que fallan por un defecto del producto que ya tiene contrato: {nombre del paso: "#número"}.
# No cortan la corrida; si uno empieza a andar, sí, para que se lo saque de acá.
CONOCIDOS: dict[str, str] = {}


def del_entorno() -> dict:
    with open(os.path.join(DIR, "app.env"), encoding="utf-8") as f:
        return dict(linea.rstrip("\n").split("=", 1) for linea in f if "=" in linea)


def comprobar_identidad() -> None:
    """Antes del primer pedido que escribe: lo que contesta en el puerto es ESTE entorno."""
    try:
        with ABRIR.open(BASE + "/_prueba/id", timeout=10) as r:
            suyo = json.loads(r.read()).get("id")
        mio = del_entorno()["UC_ENTORNO_ID"]
    except (OSError, ValueError, KeyError, AttributeError):
        sys.exit(f"ABORTA: en el puerto {PUERTO} no responde el entorno de {DIR}")
    if suyo != mio:
        sys.exit(f"ABORTA: lo que responde en el puerto {PUERTO} no es el entorno de {DIR}")


class _SinSeguir(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def destino(url: str) -> str:
    """El `Location` de un GET, sin seguirlo. Vacío si no redirige."""
    try:
        urllib.request.build_opener(urllib.request.ProxyHandler({}), _SinSeguir).open(url, timeout=40).close()
    except urllib.error.HTTPError as e:
        return e.headers.get("Location", "")
    return ""


def pedir(met, ruta, tok=None, body=None, crudo=None, tipo="application/json"):
    datos = crudo if crudo is not None else (json.dumps(body).encode() if body is not None else None)
    h = {"Content-Type": tipo, **({"Authorization": f"Bearer {tok}"} if tok else {})}
    try:
        with ABRIR.open(urllib.request.Request(BASE + ruta, datos, h, method=met), timeout=40) as r:
            c, t = r.status, r.read()
    except urllib.error.HTTPError as e:
        c, t = e.code, e.read()
    try:
        return c, json.loads(t)
    except ValueError:
        return c, t


def ok(nombre, cond, detalle=""):
    conocido = CONOCIDOS.get(nombre)
    rotulo = ("OK    " if cond else "FALLA ") if conocido is None else ("ANDA  " if cond else "SABIDO")
    print(f"{rotulo} {nombre}" + (f" ({conocido})" if conocido else "")
          + (f"  {str(detalle)[:260]}" if detalle != "" else ""), flush=True)
    if bool(cond) is (conocido is not None):
        malos.append(nombre if conocido is None else f"{nombre}: ya anda, sacalo de CONOCIDOS ({conocido})")


def hasta(f, cond, s=30):
    fin = time.time() + s
    while True:
        r = f()
        if cond(r) or time.time() > fin:
            return r
        time.sleep(0.3)


def multipart(campos, archivo, tipo):
    b = uuid.uuid4().hex
    p = b"".join(f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode() for k, v in campos.items())
    p += f'--{b}\r\nContent-Disposition: form-data; name="{archivo[0]}"; filename="x"\r\nContent-Type: {tipo}\r\n\r\n'.encode()
    return p + archivo[1] + f"\r\n--{b}--\r\n".encode(), f"multipart/form-data; boundary={b}"


def turno(tok, texto, sid=None, kind="text"):
    sid = sid or uuid.uuid4().hex
    t0 = time.time()
    c, r = pedir("POST", "/chat", tok, {"session_id": sid, "text": texto, "kind": kind})
    if c != 200:
        return sid, [{"reply_text": f"HTTP {c} {r}"}], 0
    sid = r["session_id"]
    _, r = pedir("GET", f"/reply?session_id={sid}&wait=25", tok)
    return sid, r["replies"], time.time() - t0


def entrar(mail, clave=CLAVE):
    c, r = pedir("POST", "/auth/login", None, {"email": mail, "password": clave})
    return r["access_token"] if c == 200 else None


def recorrer() -> None:
    # alta, login, /me
    mail = f"nuevo-{uuid.uuid4().hex[:6]}@copiloto.test"
    c, r = pedir("POST", "/auth/signup", None, {"email": mail, "password": CLAVE})
    ok("alta por correo", c == 200, r)
    nuevo, tok = entrar(mail), entrar("completo@copiloto.test")
    c, r = pedir("GET", "/me", nuevo); ok("/me cuenta nueva", c == 200 and not r["es_admin"], r)
    c, r = pedir("GET", "/me", tok); ok("/me completo (admin)", c == 200 and r["es_admin"], r)
    c, r = pedir("GET", "/catalog", tok); ok("/catalog", c == 200, r)
    c, r = pedir("GET", "/afip/estado", tok); ok("puede facturar en homologación", c == 200 and r["puede_facturar"] and r["ambiente"] == "dev", r)

    # listas largas: la primera página llena y los conceptos, que no tienen páginas
    for ruta, k, n in (("/gastos?limit=50", "gastos", 50), ("/clientes?limit=50", "clientes", 50),
                       ("/presupuestos?limit=50", "presupuestos", 50),
                       (f"/afip/comprobantes?cuit={CUIT}&limite=50", "comprobantes", 50),
                       ("/ingresos?limite=50", "ingresos", 50), ("/conceptos", "conceptos", 12)):
        c, r = pedir("GET", ruta, tok)
        ok("lista " + ruta, c == 200 and len(r.get(k, [])) >= n, {x: (len(v) if isinstance(v, list) else v) for x, v in r.items()} if isinstance(r, dict) else r)

    # gasto, tablero
    def total_del_mes():
        return float(pedir("GET", "/gastos/resumen", tok)[1]["total"])


    def montos():
        return [g["monto"] for g in pedir("GET", "/gastos?limit=10", tok)[1]["gastos"]]


    manual, por_chat, dictado = (random.randint(a, a + 899) for a in (7000, 8000, 9000))   # montos que la siembra no tiene
    antes = total_del_mes()
    c, r = pedir("POST", "/gastos", tok, {"monto": str(manual), "categoria": "otros", "origen": "manual", "idem_key": uuid.uuid4().hex})
    gasto_id = r.get("id") if isinstance(r, dict) else None
    ok("cargar gasto", c == 201 and f"{manual}.00" in montos(), r)
    c, r = pedir("GET", "/mi-dia/tablero", tok)
    para_hoy = [x for x in r.get("solapas", []) if x.get("id") == "para_hoy"]
    ok("Mi día (al pedir el tablero)", c == 200 and bool(para_hoy and para_hoy[0]["tarjetas"]), r)

    # chat
    _, r, s = turno(tok, "Hola"); ok(f"chat texto simple ({s:.1f}s)", bool(r) and "modelo de prueba" in r[-1]["reply_text"], r)
    def pide_conectar(r):
        return bool(r) and (r[-1].get("card") or {}).get("kind") == "requiere_conexion"

    def confirmar_propuesto(r, monto):
        """El chat sólo PROPONE un gasto: lo guarda la app al confirmar la tarjeta. Se hace lo mismo."""
        card = (r[-1].get("card") or {}) if r else {}
        if card.get("kind") != "gasto_propuesto" or card["data"].get("monto") != f"{monto}.00":
            return False
        datos = {k: v for k, v in card["data"].items() if v is not None}
        c, _ = pedir("POST", "/gastos", tok, {**datos, "idem_key": uuid.uuid4().hex})
        return c == 201 and f"{monto}.00" in montos()

    sid, r, s = turno(tok, f"Gasté {por_chat} pesos en nafta")
    ok(f"chat con herramienta: gasto ({s:.1f}s)", confirmar_propuesto(r, por_chat), r)
    _, r, s = turno(tok, f"Gasté {dictado} en nafta", kind="dictado:gasto")
    ok(f"dictado de función ({s:.1f}s)", confirmar_propuesto(r, dictado), r)
    subio = total_del_mes() - antes
    ok("el total del mes sube lo gastado", round(subio, 2) == manual + por_chat + dictado, subio)
    _, r, s = turno(tok, "mandale un mail"); ok(f"herramienta sin conexión ({s:.1f}s)", pide_conectar(r), r)
    _, r, s = turno(tok, "pasame un link de pago por 5000"); ok(f"link de pago sin conectar ({s:.1f}s)", pide_conectar(r), r)

    # voz: sólo el STT es de mentira; el WAV pasa los controles reales
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
        w.writeframes(b"".join(struct.pack("<h", int(9000 * math.sin(i / 9) * abs(math.sin(i / 2500)))) for i in range(32000)))
    cu, ti = multipart({"contexto": "gasto"}, ("audio", buf.getvalue()), "audio/wav")
    c, r = pedir("POST", "/transcribir", tok, crudo=cu, tipo=ti); ok("dictado con voz falsa", c == 200 and r["transcript"] == "Gasté 1500 pesos en nafta", r)
    cu, ti = multipart({"session_id": uuid.uuid4().hex}, ("audio", buf.getvalue()), "audio/wav")
    c, r = pedir("POST", "/chat/audio", tok, crudo=cu, tipo=ti); ok("nota de voz al chat", c == 200 and r["accepted"] is True, r)
    cu, ti = multipart({}, ("imagen", b"\xff\xd8\xff\xe0" + b"0" * 200), "image/jpeg")
    c, r = pedir("POST", "/gastos/leer-foto", tok, crudo=cu, tipo=ti); ok("foto de ticket", c == 200 and r["gasto"]["monto_sugerido"] == "12345.67", r)

    # factura: borrador → datos → confirmar → CAE → PDF
    c, r = pedir("POST", "/afip/facturas", tok, {"cuit": CUIT, "idem_key": uuid.uuid4().hex}); ok("borrador", c == 200, r)
    f = r["factura_id"]
    ver = lambda: pedir("GET", f"/afip/facturas/{f}", tok)[1]
    hasta(ver, lambda e: e.get("contexto_cargado"))
    pedir("POST", f"/afip/facturas/{f}/datos-venta", tok, {"fecha": dt.datetime.now(dt.timezone(dt.timedelta(hours=-3))).date().isoformat(), "concepto": 1, "condicion_venta": "Contado"})
    pedir("POST", f"/afip/facturas/{f}/items", tok, {"descripcion": "Prueba", "cantidad": 1, "precio_unitario": "1234.50"})
    pedir("POST", f"/afip/facturas/{f}/cliente", tok, {"nombre": "Consumidor Final", "tipo_doc": 99, "nro_doc": "0", "condicion_iva": 5})
    e = hasta(ver, lambda e: e.get("token_confirmacion"), 10); ok("resumen con token", bool(e.get("token_confirmacion")), e)
    c, r = pedir("POST", f"/afip/facturas/{f}/confirmar", tok, {"token": e.get("token_confirmacion") or ""}); ok("confirmar", c == 200 and r["aceptado"] is True, r)
    e = hasta(ver, lambda e: e.get("pdf") or e.get("estado") in ("rechazada", "fallida")); res = e.get("resultado") or {}
    ok("CAE falso", str(res.get("cae", "")).startswith("99"), res)
    c, r = pedir("GET", f"/afip/comprobantes?cuit={CUIT}&limite=5", tok)
    ok("la factura queda en «Mis comprobantes» con su CAE",
       any(x["id"] == res.get("id") and x["cae"] == res.get("cae") for x in r.get("comprobantes", [])), r)
    pdf = (e.get("pdf") or {}).get("url", ""); c, r = pedir("GET", pdf[len(BASE):] or "/x"); ok("PDF", c == 200 and isinstance(r, bytes) and r[:4] == b"%PDF", pdf)

    # cobro manual y anulación
    c, r = pedir("POST", f"/afip/comprobantes/{res.get('id')}/cobros", tok, {"monto": "100", "medio": "efectivo", "idem_key": uuid.uuid4().hex}); ok("cobro de factura", c == 201 and r["cobro"]["monto"] == "100.00", r)
    c, r = pedir("POST", "/ingresos", tok, {"monto": "777", "confirmar_duplicado": True, "idem_key": uuid.uuid4().hex}); ok("cobro manual", c == 201 and r["ingreso"]["monto"] == "777.00", r)
    c, r = pedir("POST", "/afip/comprobantes/anular", tok, {"cuit": CUIT, "tipo_cbte": res.get("tipo_cbte", 11), "punto_venta": 1, "nro": res.get("nro", 0)}); ok("pedir anulación", c == 200, r)
    a = r.get("anulacion_id"); va = lambda: pedir("GET", f"/afip/anulaciones/{a}", tok)[1]
    hasta(va, lambda e: e.get("paso") in ("esperando_confirmacion", "fallida"), 15)
    c, r = pedir("POST", f"/afip/anulaciones/{a}/confirmar", tok); ok("confirmar anulación", c == 200 and r["aceptado"] is True, r)
    e = hasta(va, lambda e: e.get("marcada") or e.get("paso") == "fallida"); ok("nota de crédito", bool(e.get("marcada")), {k: v for k, v in e.items() if k != "original"})
    anulada = pedir("GET", f"/afip/comprobantes/{res.get('id')}", tok)[1]
    ok("la anulada figura anulada", anulada.get("estado") == "anulada", anulada)

    # alta de ARCA por el flujo real (admin, homologación) y su negativa a un usuario común
    c, r = pedir("POST", "/afip/conectar", tok, {"cuit": CUIT, "usuario": CUIT, "clave_fiscal": "inventada", "ambiente": "dev"}); ok("vincular ARCA", c == 200, r)
    o = hasta(lambda: pedir("GET", "/afip/estado", tok)[1].get("onboarding") or {}, lambda o: o.get("terminado")); ok("alta de ARCA terminada", bool(o.get("ok")), o)
    c, r = pedir("POST", "/afip/conectar", nuevo, {"cuit": CUIT, "usuario": CUIT, "clave_fiscal": "inventada", "ambiente": "dev"}); ok("homologación negada a no admin (403)", c == 403, r)
    c, r = pedir("POST", "/afip/conectar", nuevo, {"cuit": CUIT, "usuario": CUIT, "clave_fiscal": "inventada", "ambiente": "prod"})
    time.sleep(4); c, r = pedir("GET", "/afip/estado", nuevo); ok("usuario común en producción: NO queda vinculado", not r.get("conectado"), r)

    # MercadoPago: conectar (sin salir) y soporte
    c, r = pedir("GET", "/mp/connect", nuevo); url = (r.get("url") or r.get("connect_url") or "") if isinstance(r, dict) else ""
    # La vuelta no se sigue a ciegas: se lee `Location` y se termina con la sesión que pidió el enlace.
    ida = destino(url) if url.startswith(BASE) else ""
    vuelta = destino(ida) if ida.startswith(BASE) else ""
    c, r = pedir("POST", "/mp/complete", nuevo, {"vuelta": urllib.parse.unquote(vuelta.partition("#mp_vuelta=")[2])})
    ok("terminar la conexión de MercadoPago", c == 200 and r.get("conectado") is True, r)
    c, r = pedir("GET", "/me", nuevo); ok("conectar MercadoPago", c == 200 and r["mp_connected"] is True, r)
    c, r = pedir("POST", "/soporte/chat", tok, {"session_id": uuid.uuid4().hex, "text": "tengo un error", "funcion": "soporte_tecnico"})
    ss = r.get("session_id"); c, r = pedir("GET", f"/reply?session_id={ss}&wait=20", tok); ok("chat de soporte", bool(r.get("replies")), r)

    # webhook de un pago aprobado, firmado como lo firma MercadoPago
    import hashlib, hmac
    yo = pedir("GET", "/me", tok)[1]["cliente_id"]; ts = str(int(time.time() * 1000)); pago = str(time.time_ns())
    v1 = hmac.new(b"PRUEBA-FALSA-mp", f"id:{pago};request-id:r1;ts:{ts};".encode(), hashlib.sha256).hexdigest()
    req = urllib.request.Request(f"{BASE}/mp/webhook?cid={yo}&seller=seed-midia-mp&data.id={pago}", b"{}",
                                 {"x-signature": f"ts={ts},v1={v1}", "x-request-id": "r1"}, method="POST")
    vistos = {i["id"] for i in pedir("GET", "/ingresos?limite=5", tok)[1]["ingresos"]}
    print("      webhook ->", ABRIR.open(req).status)
    c, r = pedir("GET", "/ingresos?limite=5", tok)
    ok("el pago de MercadoPago entra como ingreso",
       any(i["id"] not in vistos and i["medio"] == "mercadopago" and i["monto"] == "5000.00" for i in r["ingresos"]), r["ingresos"])

    # correo de cambio de email, atrapado por mailpit
    c, r = pedir("POST", "/auth/cambiar-email", nuevo, {"email_nuevo": "otro-" + mail}); ok("pedir cambio de correo", c == 200, r)
    def correos():
        return [x["To"][0]["Address"] for x in json.loads(ABRIR.open(CORREO + "/api/v1/messages").read())["messages"]]


    llegados = hasta(correos, lambda d: "otro-" + mail in d, 15); ok("correo atrapado", "otro-" + mail in llegados, llegados)

    # otra cuenta: lo de `completo@` no se ve con la sesión de `vacio@` (y con la suya sí, que es el control)
    otro = entrar("vacio@copiloto.test")
    for nombre, ruta in (("gasto", f"/gastos/{gasto_id}"), ("comprobante", f"/afip/comprobantes/{res.get('id')}"),
                         ("factura", f"/afip/facturas/{f}")):
        suyo, ajeno = pedir("GET", ruta, tok)[0], pedir("GET", ruta, otro)[0]
        ok(f"otra cuenta no ve el {nombre}", suyo == 200 and ajeno == 404, (suyo, ajeno))
    for ruta, k in (("/gastos?limit=50", "gastos"), (f"/afip/comprobantes?cuit={CUIT}&limite=50", "comprobantes")):
        c, r = pedir("GET", ruta, otro)
        ok(f"otra cuenta tiene vacía la lista de {k}", c == 200 and r[k] == [], r)

    # salidas y borrado
    c, r = pedir("GET", "/cuenta/exportar", tok); ok("exportar datos", c == 200, f"{len(json.dumps(r))} bytes")
    c, r = pedir("DELETE", "/cuenta", nuevo, {"confirmar": "BORRAR MI CUENTA"}); ok("pedir borrado", c == 202, r)
    ok("cuenta borrada (login 401)", hasta(lambda: pedir("POST", "/auth/login", None, {"email": mail, "password": CLAVE})[0], lambda c: c == 401, 40) == 401)


def comprobar_candado() -> None:
    """Lo que el entorno NO puede hacer. Cada línea intenta salirse y exige que falle."""
    env = del_entorno()

    def lanzar(rol, **cambios):
        return subprocess.run([os.path.join(VENV, "bin", "python"), os.path.join(AQUI, "lanzar.py"), rol],
                              env={**env, **cambios}, capture_output=True, text=True, timeout=60)

    r = lanzar("mi-dia", UC_ENTORNO_ID="otra-marca")
    ok("un proceso con otra marca de base no arranca", r.returncode == 78 and "marca" in r.stderr, r.stderr[-260:])
    r = lanzar("probar-candado")
    ok("credencial prod, ARCA en producción y salida de Python fallan",
       r.returncode == 0 and r.stdout.count("OK ") == 3, (r.returncode, r.stdout, r.stderr[-200:]))

    with open(os.path.join(DIR, "estado"), encoding="utf-8") as f:
        anotado = dict(linea.strip().split("=", 1) for linea in f)
    if anotado.get("cortafuego") == "1":
        comprobar_cortafuego(anotado["puerto"], env["DATABASE_URL"])
    else:
        print("      sin cortafuego: no se comprueba la salida de la base ni de Temporal", flush=True)

    # otro servidor en el puerto: el recorrido corta sin mandar un solo POST
    pedidos = []

    class Ajeno(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            pedidos.append("GET")
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"id": "de-otro"}')

        def do_POST(self):
            pedidos.append("POST")
            self.send_response(200)
            self.end_headers()

        def log_message(self, *a):
            pass

    servidor = http.server.HTTPServer(("127.0.0.1", 0), Ajeno)
    threading.Thread(target=servidor.serve_forever, daemon=True).start()
    r = subprocess.run([sys.executable, os.path.abspath(__file__)], capture_output=True, text=True, timeout=60,
                       env={**os.environ, "UC_ENTORNO_WEB_PORT": str(servidor.server_port), "UC_ENTORNO_DIR": DIR})
    servidor.shutdown()
    ok("contra otro servidor corta sin mandar un POST", r.returncode != 0 and pedidos == ["GET"], (r.returncode, pedidos))


def comprobar_cortafuego(puerto: str, base: str) -> None:
    usuario, sudo = f"uc-entorno-{puerto}", [] if os.getuid() == 0 else ["sudo"]

    def salida(*cmd):
        return subprocess.run(cmd, capture_output=True, text=True, timeout=30).stdout.split()

    # cada proceso del entorno, también el servidor de Temporal, es del usuario sin salida
    for rol in ("temporal", "web", "worker", "soporte"):
        with open(os.path.join(DIR, f"{rol}.pid"), encoding="utf-8") as f:
            grupo = f.read().strip()
        pids = salida("pgrep", "-g", grupo)
        duenios = salida("ps", "-o", "user:32=", "-p", ",".join(pids))
        ok(f"{rol}: corre sin salida", bool(duenios) and set(duenios) == {usuario}, (grupo, duenios))

    # el contraste: a la IP interna de la base llega quien corre el comando y no llega el usuario sin salida
    contenedor = salida("docker", "ps", "-q", "--filter", f"label=com.docker.compose.project=copiloto-entorno-prueba-{puerto}",
                        "--filter", "label=com.docker.compose.service=db")
    ip = salida("docker", "inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}", *contenedor) if contenedor else []
    if not ip:
        ok("la base tiene una dirección interna", False, contenedor)
        return
    dsn = urllib.parse.urlsplit(base)
    dsn = dsn._replace(netloc=f"{dsn.netloc.rsplit('@', 1)[0]}@{ip[0]}:5432", query="connect_timeout=3").geturl()
    psql = ["env", "-i", "PATH=/usr/local/bin:/usr/bin:/bin", "psql", dsn, "-tAc", "select 1"]
    libre = subprocess.run(psql, capture_output=True, text=True, timeout=30)
    preso = subprocess.run(sudo + ["setpriv", "--reuid", usuario, "--regid", usuario, "--clear-groups"] + psql,
                           capture_output=True, text=True, timeout=30)
    ok("quien corre el comando llega a la base por la red", libre.stdout.strip() == "1", libre.stderr[-200:])
    ok("psql sin salida no llega", preso.returncode != 0 and "Connection refused" in preso.stderr, preso.stderr[-200:])


if __name__ == "__main__":
    if sys.argv[1:] not in ([], ["--candado"]):
        sys.exit("uso: recorrido.py [--candado]")
    comprobar_identidad()
    comprobar_candado() if sys.argv[1:] else recorrer()
    print(f"\n{len(malos)} fallas: {malos}")
    sys.exit(bool(malos))
