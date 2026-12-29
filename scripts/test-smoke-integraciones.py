#!/usr/bin/env python3
"""Controles de la segunda prueba posterior a publicar (E1.14), sin red ni dependencias del servidor.

Un servidor HTTP local hace de copiloto y de MercadoPago y anota cada pedido; el gateway y el filtro de voz
son de mentira salvo donde se prueban los reales. `run-smoke-prod.sh` corre con `ssh` y `scp` de mentira.

Uso: python3 scripts/test-smoke-integraciones.py
"""
import contextlib
import importlib
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import types
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
ROOT = Path(__file__).resolve().parent.parent
DEPLOY = ROOT / "deploy" / "copiloto"
MP_TOKEN, SESION = "credencial-mp-de-mentira", "sesion-de-mentira"
for variable in ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "all_proxy",
                 "SMOKE_MP_ACCESS_TOKEN", "UC_REPO_DESPLEGADO", "STT_GUARD_ENERGIA"):
    os.environ.pop(variable, None)
sys.path.insert(0, str(DEPLOY))
smoke = importlib.import_module("smoke_integraciones")
factura = smoke.factura
fallos = 0
PREPARAR_REAL, HEREDAR_REAL = factura.preparar, factura._heredar_env_del_proceso
CARGAR_GATEWAY_REAL, CARGAR_HAY_VOZ_REAL = smoke.cargar_gateway, smoke.cargar_hay_voz
time.sleep = lambda _s: None


def chk(nombre, cond, detalle=""):
    global fallos
    print(("ok   " if cond else "FAIL ") + nombre + ("" if cond else f"  -- {detalle}"))
    if not cond:
        fallos += 1


# --- el copiloto y MercadoPago de mentira ----------------------------------------------------
class Mundo:
    """Lo que contesta el servidor, configurable por caso, y lo que recibió."""

    def __init__(self, **cfg):
        self.ambiente, self.vinculados = "dev", ["dev"]
        self.estado_http = (200, None)          # (código, cuerpo crudo que pisa al JSON)
        self.cambia_tras = None                 # "borrador" | "confirmar1" | "confirmar2"
        self.mp = (200, {"tags": ["normal", "test_user"]})
        self.mp_cuelga = False
        self.cortar = None                      # (método, ruta) donde el servidor corta la conexión
        self.voz_silencio = (422, {"detail": "no se entendió el audio"})
        self.voz_paga = (200, {"transcript": "hola"})
        self.pedidos, self.audios = [], []
        self.confirmaciones, self.anulada, self.soltar = 0, False, threading.Event()
        self.pdf_nota = "https://pdf/nota"
        self.__dict__.update(cfg)

    def posts(self):
        return [r for m, r, _ in self.pedidos if m == "POST"]


MUNDO = Mundo()


class Servidor(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def responder(self, codigo, cuerpo):
        crudo = cuerpo if isinstance(cuerpo, bytes) else json.dumps(cuerpo).encode()
        self.send_response(codigo)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(crudo)))
        self.end_headers()
        self.wfile.write(crudo)

    def atender(self, metodo):
        m, ruta = MUNDO, self.path.split("?")[0]
        cuerpo = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        m.pedidos.append((metodo, ruta, cuerpo))
        if m.cortar == (metodo, ruta):
            self.close_connection = True
            return
        if ruta == "/users/me":
            if m.mp_cuelga:
                m.soltar.wait(5)
                return
            return self.responder(*m.mp)
        if ruta == "/transcribir":
            m.audios.append(cuerpo)
            return self.responder(*(m.voz_paga if b"audio-pago" in cuerpo else m.voz_silencio))
        if ruta == "/afip/estado":
            codigo, crudo = m.estado_http
            estado = {"puede_facturar": True, "ambiente": m.ambiente}
            if m.vinculados is not None:
                estado["ambientes_vinculados"] = m.vinculados
            return self.responder(codigo, crudo if crudo is not None else estado)
        if ruta.endswith("/confirmar") and ruta.startswith("/afip/facturas/"):
            m.confirmaciones += 1
            if m.cambia_tras == f"confirmar{m.confirmaciones}":
                m.ambiente = "prod"
            return self.responder(200, {})
        if ruta == "/afip/facturas" and metodo == "POST":
            if m.cambia_tras == "borrador":
                m.ambiente = "prod"
            return self.responder(200, {"factura_id": "f1"})
        if ruta == "/afip/facturas/f1":
            if m.confirmaciones >= 2:
                return self.responder(200, {"estado": "emitida", "terminado": True, "pdf": {"url": "u"},
                                            "resultado": {"cae": "CAE", "nro": 7, "punto_venta": 1, "tipo_cbte": 11}})
            return self.responder(200, {"estado": "esperando_confirmacion", "total": "1500.00",
                                        "token_confirmacion": "token-verdadero",
                                        "motivo_codigo": "token_desactualizado" if m.confirmaciones else None})
        if ruta == "/afip/comprobantes":
            filas = [{"nro": 7, "tipo_cbte": 11, "estado": "anulada" if m.anulada else "emitida"}]
            if m.anulada:
                filas.append({"nro": 1, "tipo_cbte": 13, "estado": "emitida", "pdf_url": m.pdf_nota})
            return self.responder(200, {"comprobantes": filas})
        if ruta == "/afip/comprobantes/anular":
            return self.responder(200, {"anulacion_id": "a1"})
        if ruta == "/afip/anulaciones/a1/confirmar":
            m.anulada = True
            return self.responder(200, {})
        if ruta == "/afip/anulaciones/a1":
            base = {"paso": "esperando_confirmacion", "original": {"nro": 7}}
            if m.anulada:
                base["resultado"] = {"cae": "CAE-NC", "nro": 1}
            return self.responder(200, base)
        return self.responder(200, {})

    def do_GET(self):
        self.atender("GET")

    def do_POST(self):
        self.atender("POST")


class Silencioso(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, *a):
        pass


servidor = Silencioso(("127.0.0.1", 0), Servidor)
threading.Thread(target=servidor.serve_forever, daemon=True).start()
BASE = f"http://127.0.0.1:{servidor.server_port}"
factura.BASE = BASE
smoke.MP_ME_URL = BASE + "/users/me"
smoke.MP_TIMEOUT_S = 0.5


class Gateway:
    def __init__(self, link=None, error=None):
        self.link = {"id": "p1", "init_point": "https://pago"} if link is None else link
        self.error, self.llamadas = error, []

    def create_payment_link(self, token, **kw):
        self.llamadas.append((token, kw))
        if self.error:
            raise self.error
        return self.link


def preparar_de_mentira():
    factura.TOKEN, factura.CUIT = SESION, "20111111112"


def correr(mundo=None, *, argv=(), token=MP_TOKEN, gateway=None, hay_voz=lambda *a: False,
           preparar=preparar_de_mentira):
    """Una corrida completa. Devuelve (salida, texto, mundo, gateway)."""
    global MUNDO
    MUNDO = mundo or Mundo()
    gateway = gateway or Gateway()
    factura.preparar, smoke.cargar_gateway, smoke.cargar_hay_voz = preparar, lambda: gateway, lambda: hay_voz
    factura.TOKEN = factura.CUIT = ""
    os.environ.pop("SMOKE_MP_ACCESS_TOKEN", None)
    if token is not None:
        os.environ["SMOKE_MP_ACCESS_TOKEN"] = token
    salida = io.StringIO()
    with contextlib.redirect_stdout(salida), contextlib.redirect_stderr(salida):
        codigo = smoke.main(list(argv))
    MUNDO.soltar.set()
    return codigo, salida.getvalue(), MUNDO, gateway


def freno(nombre, mundo, **kw):
    """Un freno corta con 3, sin ningún POST y sin llamar al gateway."""
    codigo, texto, m, g = correr(mundo, **kw)
    chk(nombre, codigo == 3 and "ABORTA: " in texto and not m.posts() and not g.llamadas and "[INT-" not in texto,
        f"salida={codigo} posts={m.posts()} gateway={len(g.llamadas)} {texto[-300:]}")
    return texto


# (a) freno de ARCA
for nombre, cfg in {
    "ambiente prod": {"ambiente": "prod"}, "ambiente None": {"ambiente": None},
    "cuerpo sin ambiente": {"estado_http": (200, b'{"ambientes_vinculados": ["dev"]}')},
    "estado 500 aunque diga dev": {"estado_http": (500, None)}, "conexión cortada": {"cortar": ("GET", "/afip/estado")},
    "cuerpo que no es JSON": {"estado_http": (200, b"<html>")}, "JSON roto": {"estado_http": (200, b"{roto")},
    "lista en vez de objeto": {"estado_http": (200, b'["dev"]')},
    "sin ambientes_vinculados": {"vinculados": None}, "vinculados vacío": {"vinculados": []},
    "producción vinculada": {"vinculados": ["dev", "prod"]},
}.items():
    freno(f"(a) freno de ARCA: {nombre}", Mundo(**cfg))

# (b) el ambiente cambia a mitad de la corrida
codigo, texto, m, _ = correr(Mundo(cambia_tras="borrador"))
chk("(b) prod tras abrir el borrador: 3 y ningún /confirmar",
    codigo == 3 and not [r for r in m.posts() if r.endswith("/confirmar")], f"{codigo} {m.posts()}")
codigo, texto, m, _ = correr(Mundo(cambia_tras="confirmar1"))
chk("(b) prod tras el token inventado: 3 y el token verdadero nunca llega",
    codigo == 3 and m.confirmaciones == 1 and not any(b"token-verdadero" in c for _, _, c in m.pedidos),
    f"{codigo} {m.confirmaciones}")
codigo, texto, m, _ = correr(Mundo(cambia_tras="confirmar2"))
chk("(b) prod tras emitir: 3 y la nota de crédito no se confirma",
    codigo == 3 and "/afip/anulaciones/a1/confirmar" not in m.posts(), f"{codigo} {m.posts()}")

# el programa de facturas suelto frena igual, también antes del primer POST
MUNDO = Mundo(ambiente="prod")
factura.preparar = preparar_de_mentira
salida = io.StringIO()
with contextlib.redirect_stdout(salida):
    codigo = factura.main()
chk("suelto: facturas en prod corta con 3 y sin POST",
    codigo == 3 and not MUNDO.posts() and "ABORTA: ARCA no está en homologación (ambiente=prod)" in salida.getvalue(),
    f"{codigo} {salida.getvalue()}")
MUNDO = Mundo(ambiente="prod")
salida = io.StringIO()
try:
    with contextlib.redirect_stdout(salida):
        factura.emitir_y_anular()
    chk("emitir_y_anular controla por sí mismo", False, "no lanzó")
except factura.AmbienteNoPermitido:
    chk("emitir_y_anular controla por sí mismo, antes de cualquier POST", not MUNDO.posts(), MUNDO.posts())

# (c) freno de MercadoPago
for nombre, cfg in {
    "200 sin tags": {"mp": (200, {})}, "tags normal": {"mp": (200, {"tags": ["normal"]})},
    "tags como texto": {"mp": (200, {"tags": "test_user"})}, "401": {"mp": (401, {"tags": ["test_user"]})},
    "500 con la marca": {"mp": (500, {"tags": ["test_user"]})}, "201 con la marca": {"mp": (201, {"tags": ["test_user"]})},
    "no es JSON": {"mp": (200, b"<html>")}, "sin contestar": {"mp_cuelga": True},
}.items():
    freno(f"(c) freno de MercadoPago: {nombre}", Mundo(**cfg))
freno("(c) una credencial TEST- sin la marca también corta", Mundo(mp=(200, {"tags": []})), token="TEST-credencial")

# (d) sin credencial
for nombre, valor in (("ausente", None), ("vacía", "")):
    codigo, texto, m, g = correr(token=valor)
    chk(f"(d) credencial {nombre}: falla el link, las otras dos corren, salida 1",
        codigo == 1 and f"[INT-FALLA] {smoke.LINK}: falta SMOKE_MP_ACCESS_TOKEN en el servidor" in texto
        and f"[INT-OK] {smoke.FACTURA}" in texto and f"[INT-OK] {smoke.SILENCIO}" in texto
        and "integraciones: 2 de 3" in texto and not g.llamadas, f"{codigo} {texto[-400:]}")

# (e) camino feliz
codigo, texto, m, g = correr()
chk("(e) 3 de 3 y salida 0", codigo == 0 and "integraciones: 3 de 3" in texto, f"{codigo} {texto}")
chk("(e) el gateway recibe una sola llamada, de 1 peso, con referencia smoke- y sin aviso real",
    len(g.llamadas) == 1 and g.llamadas[0][1]["amount"] == 1 and g.llamadas[0][1]["title"] == "Prueba posterior a publicar"
    and g.llamadas[0][1]["notification_url"] == "https://example.com/smoke"
    and len(g.llamadas[0][1]["external_reference"]) == len("smoke-") + 8, g.llamadas)

codigo, texto, _, _ = correr(Mundo(pdf_nota=None))
chk("(e) la nota de crédito sin PDF es falla",
    codigo == 1 and f"[INT-FALLA] {smoke.FACTURA}" in texto and "FALLA la nota de crédito tiene PDF" in texto,
    f"{codigo} {texto}")

# (f) link sin init_point o gateway que falla
codigo, texto, _, _ = correr(gateway=Gateway(link={"id": "p1"}))
chk("(f) link sin init_point: falla y salida 1", codigo == 1 and f"[INT-FALLA] {smoke.LINK}" in texto, f"{codigo}")


class ErrorMP(Exception):
    status_code = 400


codigo, texto, _, _ = correr(gateway=Gateway(error=ErrorMP(f"token {MP_TOKEN} y {SESION}")))
chk("(f) el gateway falla: tipo y código, salida 1",
    codigo == 1 and f"[INT-FALLA] {smoke.LINK}: ErrorMP (status 400)" in texto, f"{codigo} {texto}")
chk("(j) el texto del error del gateway no se imprime", MP_TOKEN not in texto and SESION not in texto)

# (g) voz sin la opción
codigo, texto, m, _ = correr()
chk("(g) un solo pedido a /transcribir, con silencio, y la paga apagada",
    len(m.audios) == 1 and b"audio-pago" not in m.audios[0] and bytes(1000) in m.audios[0]
    and f"[INT-APAGADA] {smoke.VOZ_PAGA}" in texto, f"{len(m.audios)}")
for nombre, respuesta in (("200", (200, {"transcript": "Gracias."})), ("422 con otro motivo", (422, {"detail": "x"}))):
    codigo, texto, _, _ = correr(Mundo(voz_silencio=respuesta))
    chk(f"(g) {nombre} ante el silencio es falla", codigo == 1 and f"[INT-FALLA] {smoke.SILENCIO}" in texto, f"{codigo}")

# (h) el filtro dice que el silencio tiene voz: no se manda
os.environ["STT_GUARD_ENERGIA"] = "0"
codigo, texto, m, _ = correr(hay_voz=CARGAR_HAY_VOZ_REAL())
del os.environ["STT_GUARD_ENERGIA"]
chk("(h) filtro apagado: no se manda y es falla",
    codigo == 1 and not m.audios and f"[INT-FALLA] {smoke.SILENCIO}" in texto, f"{codigo} {len(m.audios)}")

# (i) con la voz paga
with tempfile.TemporaryDirectory() as d:
    wav = str(Path(d, "voz.wav"))
    Path(wav).write_bytes(b"RIFFaudio-pago")
    codigo, texto, m, _ = correr(argv=["--con-voz-paga", wav])
    chk("(i) con la opción: segundo pedido con el archivo y 4 de 4",
        codigo == 0 and len(m.audios) == 2 and b"audio-pago" in m.audios[1] and "integraciones: 4 de 4" in texto,
        f"{codigo} {texto}")
    codigo, texto, _, _ = correr(Mundo(voz_paga=(200, {"transcript": "  "})), argv=["--con-voz-paga", wav])
    chk("(i) texto vacío es falla", codigo == 1 and f"[INT-FALLA] {smoke.VOZ_PAGA}" in texto, f"{codigo}")
    for nombre, argv in (("archivo que no existe", ["--con-voz-paga", str(Path(d, "no.wav"))]),
                         ("falta la ruta", ["--con-voz-paga"]), ("opción desconocida", ["--otra"])):
        codigo, texto, m, _ = correr(argv=argv)
        chk(f"(i) {nombre}: salida 2 antes de cualquier pedido", codigo == 2 and not m.pedidos, f"{codigo} {m.pedidos}")

# (j) la salida no muestra credenciales
codigo, texto, _, _ = correr()
chk("(j) camino feliz sin credenciales en la salida", MP_TOKEN not in texto and SESION not in texto)
abrir = smoke._abrir


def abrir_que_falla(req, timeout):
    raise OSError(f"no conectó con {req.get_header('Authorization')}")


smoke._abrir = abrir_que_falla
texto = freno("(j) la consulta lanza un error con la credencial: corta", Mundo())
chk("(j) y no la muestra", MP_TOKEN not in texto and SESION not in texto, texto)
smoke._abrir = abrir
for nombre, valor in (("espacios", "APP_USR con espacio"), ("retorno de carro", MP_TOKEN + "\r"),
                      ("no ASCII", MP_TOKEN + "ñ")):
    texto = freno(f"(j) credencial con {nombre}: corta antes de pedir a MercadoPago", Mundo(), token=valor)
    chk(f"(j) credencial con {nombre}: no la muestra ni consulta",
        valor.strip() not in texto and not [1 for _, r, _ in MUNDO.pedidos if r == "/users/me"], texto)

# (k3) preparar sale con SystemExit
def preparar_sin_cuenta():
    sys.exit("no existe el tenant alguien@ejemplo")


codigo, texto, m, g = correr(preparar=preparar_sin_cuenta)
chk("(k3) sin cuenta de pruebas: link bien, factura y voz en falla, nada al copiloto, salida 1",
    codigo == 1 and f"[INT-OK] {smoke.LINK}" in texto and f"[INT-FALLA] {smoke.FACTURA}: no se pudo preparar" in texto
    and f"[INT-FALLA] {smoke.SILENCIO}: no se pudo preparar" in texto and "integraciones: 1 de 3" in texto
    and [r for _, r, _ in m.pedidos] == ["/users/me"] and "alguien@ejemplo" not in texto, f"{codigo} {texto}")

# (k4) el servidor corta a mitad de la factura
codigo, texto, _, g = correr(Mundo(cortar=("POST", "/afip/facturas/f1/items")))
chk("(k4) conexión cortada en la factura: falla esa, las otras corren, salida 1",
    codigo == 1 and f"[INT-FALLA] {smoke.FACTURA}" in texto and f"[INT-OK] {smoke.LINK}" in texto
    and f"[INT-OK] {smoke.SILENCIO}" in texto, f"{codigo} {texto[-500:]}")

# (k) importar no abre conexiones ni lee la base
prueba = ("import builtins,socket,subprocess,sys\n"
          "def no(*a,**k): raise AssertionError('efecto al importar')\n"
          "socket.socket.connect = no; subprocess.check_output = no\n"
          "real = builtins.__import__\n"
          "def imp(n,*a,**k):\n"
          "    if n in ('jwt','psycopg2','httpx'): no()\n"
          "    return real(n,*a,**k)\n"
          "builtins.__import__ = imp\n"
          f"sys.path.insert(0, {str(DEPLOY)!r})\n"
          "import smoke_integraciones as s\n"
          "assert s.factura.TOKEN == '' and s.factura.CUIT == ''\n")
r = subprocess.run([sys.executable, "-c", prueba], capture_output=True, text=True)
chk("(k) importar los dos programas no tiene efectos", r.returncode == 0, r.stderr[-400:])

# (k2) los cargadores de verdad
chk("(k2) el filtro desplegado da False con el silencio que se manda",
    CARGAR_HAY_VOZ_REAL()(smoke._silencio_wav(), "audio/wav") is False)
pedidos_mp = []


class ClienteMP:
    def post(self, url, **kw):
        pedidos_mp.append((url, kw))
        return types.SimpleNamespace(status_code=201, json=lambda: {"id": "p", "init_point": "https://pago"})


gateway_real = CARGAR_GATEWAY_REAL(http_factory=ClienteMP)
with contextlib.redirect_stdout(io.StringIO()):
    bien = smoke.probar_link_mp("t", gateway_real)
chk("(k2) el gateway sale de motor/ y arma el pedido de 1 peso",
    bien and Path(sys.modules[type(gateway_real).__module__].__file__).is_relative_to(ROOT / "motor")
    and pedidos_mp[0][1]["json"]["items"][0]["unit_price"] == 1.0, pedidos_mp)


class Cursor:
    def __init__(self): self.filas = iter([("u1", "c1"), ("20111111112",)])
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def execute(self, *a): pass
    def fetchone(self): return next(self.filas)


sys.modules["jwt"] = types.SimpleNamespace(encode=lambda *a, **k: SESION)
sys.modules["psycopg2"] = types.SimpleNamespace(
    connect=lambda *a: types.SimpleNamespace(cursor=Cursor, close=lambda: None, autocommit=False))
os.environ.update(DATABASE_URL="postgresql://mentira", SUPABASE_JWT_SECRET="mentira")
heredados = []
factura._heredar_env_del_proceso = heredados.append
factura.TOKEN = factura.CUIT = ""
PREPARAR_REAL()
chk("(k2) preparar() hereda el entorno y llena TOKEN y CUIT",
    (factura.TOKEN, factura.CUIT) == (SESION, "20111111112") and heredados == [factura.UNIT],
    (factura.TOKEN, factura.CUIT, heredados))
factura._heredar_env_del_proceso = HEREDAR_REAL
servidor.shutdown()

# (l) el ejecutor, con ssh y scp de mentira
FALSO_SSH = r'''#!/usr/bin/env bash
orden="$2"
printf '%s\n' "$orden" >> "$FALSO/ssh.log"
case "$orden" in
  "mktemp -d") echo /tmp/remoto-de-mentira ;;
  *smoke_beta_e2e.py*) echo "[PASS] algo"; exit "${RC1:-0}" ;;
  *smoke_integraciones.py*) printf '%b' "${SALIDA2:-integraciones: 3 de 3\n}"; exit "${RC2:-0}" ;;
  *healthz*) echo '{"sha":"abc123"}' ;;
  grep*) exit 1 ;;
  "cat >>"*) cat >> "$FALSO/manifiesto" ;;
  "tail -1"*) if [ -n "${SELLO_ROTO:-}" ]; then echo otra-cosa; else tail -1 "$FALSO/manifiesto"; fi ;;
esac
'''


def ejecutor(*args, **env):
    with tempfile.TemporaryDirectory() as d:
        falso = Path(d)
        (falso / "ssh").write_text(FALSO_SSH)
        (falso / "scp").write_text('#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$FALSO/scp.log"\n')
        for nombre in ("ssh", "scp"):
            (falso / nombre).chmod(0o755)
        wav = falso / "audio.wav"
        wav.write_bytes(b"RIFF")
        args = [str(wav) if a == "WAV" else str(falso / "salida.txt") if a == "OUT" else a for a in args]
        r = subprocess.run(["bash", str(ROOT / "scripts" / "run-smoke-prod.sh"), *args], capture_output=True,
                           text=True, env={**os.environ, "PATH": f"{d}:{os.environ['PATH']}", "FALSO": d, **env})

        def leer(nombre):
            return (falso / nombre).read_text() if (falso / nombre).exists() else ""
        return r.returncode, r.stdout + r.stderr, leer("ssh.log"), leer("scp.log"), leer("manifiesto")


def una_vez_borra(ssh):
    return ssh.count("rm -rf '/tmp/remoto-de-mentira'") == 1


codigo, texto, ssh, scp, sello = ejecutor("OUT")
chk("(l) los dos en 0: salida 0, corre los dos, borra una vez y sella",
    codigo == 0 and "smoke_beta_e2e.py" in ssh and "smoke_integraciones.py" in ssh and una_vez_borra(ssh)
    and "abc123" in sello and "e2e_facturacion_http.py" in scp and "integraciones: 3 de 3" in texto, f"{codigo} {texto}")
linea2 = next(linea for linea in ssh.splitlines() if "smoke_integraciones.py" in linea)
chk("(l) el segundo carga sólo smoke.env y sabe dónde está el árbol",
    "smoke.env" in linea2 and "copiloto.env" not in linea2 and "UC_REPO_DESPLEGADO=" in linea2
    and "--con-voz-paga" not in linea2, linea2)
codigo, _, ssh, _, sello = ejecutor("OUT", RC2="1")
chk("(l) primero 0 y segundo 1: salida 1, con el sello puesto", codigo == 1 and "abc123" in sello, f"{codigo}")
codigo, _, ssh, _, sello = ejecutor("OUT", RC1="1")
chk("(l) primero 1 y segundo 0: salida 1, sin sello, y el segundo corre igual",
    codigo == 1 and not sello and "smoke_integraciones.py" in ssh and una_vez_borra(ssh), f"{codigo}")
aborta = "ABORTA: ARCA no esta en homologacion\\n"
for nombre, env in (("con el primero en 0", {}), ("con el primero en 1", {"RC1": "1"}),
                    ("con el sello roto", {"SELLO_ROTO": "1"})):
    codigo, texto, ssh, _, _ = ejecutor("OUT", RC2="3", SALIDA2=aborta, **env)
    chk(f"(l) el segundo en 3 da 3 {nombre}, y el motivo se ve",
        codigo == 3 and "ABORTA: ARCA" in texto and una_vez_borra(ssh), f"{codigo} {texto}")
codigo, _, _, _, _ = ejecutor("OUT", SELLO_ROTO="1")
chk("(l) sello que no queda: salida 1", codigo == 1, f"{codigo}")
codigo, _, _, _, _ = ejecutor("OUT", SALIDA2="cortado sin salto de linea")
chk("(l) sin la línea de exit_integraciones: salida 1", codigo == 1, f"{codigo}")
for args in (("WAV_PRIMERO",), ("OUT",)):
    orden = ["--con-voz-paga", "WAV", "OUT"] if args[0] == "WAV_PRIMERO" else ["OUT", "--con-voz-paga", "WAV"]
    codigo, _, ssh, scp, _ = ejecutor(*orden)
    chk(f"(l) voz paga en cualquier orden: {' '.join(orden)}",
        codigo == 0 and "voz_paga.wav" in scp and "--con-voz-paga voz_paga.wav" in ssh, f"{codigo} {ssh}")
for nombre, args in (("archivo que no existe", ["OUT", "--con-voz-paga", "/no/existe.wav"]),
                     ("opción desconocida", ["--otra"]), ("sin ruta", ["--con-voz-paga"])):
    codigo, _, ssh, _, _ = ejecutor(*args)
    chk(f"(l) {nombre}: salida 2 sin llamar a ssh", codigo == 2 and not ssh, f"{codigo} {ssh}")

print("==> OK" if not fallos else f"==> {fallos} FALLO(S)")
sys.exit(1 if fallos else 0)
