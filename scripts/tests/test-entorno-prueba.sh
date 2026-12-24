#!/usr/bin/env bash
# El candado de scripts/entorno-prueba, sin levantar nada: sólo bash y Python sin paquetes (`-I -S`), porque
# este test corre en `lint.sh` y ese job no instala dependencias. El entorno arriba lo comprueba
# `scripts/entorno-prueba/recorrido.py`.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
AQUI="$ROOT/scripts/entorno-prueba"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fallos=0
ok()  { printf '  OK   %s\n' "$1"; }
mal() { printf '  MAL  %s\n' "$1"; fallos=$((fallos+1)); }
echo "test-entorno-prueba"
# El entorno sólo corre en Linux (usuarios, iptables, grupos de procesos). `lint.sh` también corre en la PC.
[ "$(uname -s)" = Linux ] || { echo "  AVISO: NO PROBADO, esto sólo se puede probar en Linux"; exit 0; }

echo "-- el candado, sin base"
python3 -I -S - "$AQUI" "$T" <<'PY' || fallos=$((fallos+1))
import base64, hashlib, hmac, subprocess, sys
aqui, tmp = sys.argv[1], sys.argv[2]
CLAVE = "clave-de-firma-inventada"
cuerpo = "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0"
firmar = lambda clave: cuerpo + "." + base64.urlsafe_b64encode(
    hmac.new(clave.encode(), cuerpo.encode(), hashlib.sha256).digest()).rstrip(b"=").decode()
base = "postgresql://copiloto_app:copiloto@127.0.0.1:18102/copiloto_test"
bueno = {
    "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "UC_ENTORNO_ID": "abc123", "UC_ENTORNO_DIR": tmp,
    "UC_ENTORNO_PUERTOS": "18099,18100,18102,18103", "UC_ENTORNO_URL_PUBLICA": "http://127.0.0.1:18099",
    "UC_ENTORNO_TEMPORAL_PORT": "18103", "DATABASE_URL": base, "COPILOTO_AUTOSANACION_DSN": base,
    "COPILOTO_CONSOLA_DSN": base, "TEMPORAL_TARGET": "127.0.0.1:18103", "TEMPORAL_NAMESPACE": "entorno-prueba",
    "COPILOTO_WEB_HOST": "127.0.0.1", "COPILOTO_WEB_PORT": "18099", "SUPABASE_URL": "http://127.0.0.1:18100",
    "SUPABASE_JWT_SECRET": CLAVE, "SERVICE_ROLE_KEY": firmar(CLAVE),
    "COPILOTO_JWT_ISSUER": "https://entorno-prueba.invalid/auth/v1", "AFIP_ACCESS_TOKEN": "PRUEBA-FALSA-arca",
    "MP_CLIENT_ID": "PRUEBA-FALSA-mp", "MP_CLIENT_SECRET": "PRUEBA-FALSA-mp", "MP_WEBHOOK_SECRET": "PRUEBA-FALSA-mp",
    "MP_REDIRECT_URI": "http://127.0.0.1:18099/mp/callback", "MP_WEBHOOK_BASE": "http://127.0.0.1:18099",
    "COPILOTO_PUBLIC_URL": "http://127.0.0.1:18099",
}
# `candado` se importa sin paquetes; la ruta del servidor real se cambia por una que acá no existe.
PROLOGO = f"import sys; sys.path.insert(0, {aqui!r}); import candado; candado.RUTA_SERVIDOR_REAL = sys.argv[1]; "


def correr(entorno, codigo="candado.revisar_entorno()", ruta=tmp + "/no-existe"):
    return subprocess.run([sys.executable, "-I", "-S", "-c", PROLOGO + codigo, ruta],
                          env=entorno, capture_output=True, text=True, timeout=30)


malos = 0
def check(nombre, cond, detalle=""):
    global malos
    print(("  OK   " if cond else "  MAL  ") + nombre + ("" if cond else f"  {detalle}"))
    malos += not cond


r = correr(bueno)
check("con el entorno bueno pasa", r.returncode == 0, r.stderr[-300:])
host_ajeno = "servidor." + "ajeno.example"
inventada = "secreta-9b1"
fuera = f"postgresql://copiloto_app:{inventada}@{host_ajeno}:5432/copiloto"
casos = [
    ("base de producción", "DATABASE_URL", fuera, "DATABASE_URL"),
    ("base de autosanación afuera", "COPILOTO_AUTOSANACION_DSN", fuera, "COPILOTO_AUTOSANACION_DSN"),
    ("base de consola afuera", "COPILOTO_CONSOLA_DSN", fuera, "COPILOTO_CONSOLA_DSN"),
    ("ingreso afuera", "SUPABASE_URL", f"https://{host_ajeno}", "SUPABASE_URL"),
    ("retorno de pago afuera", "MP_REDIRECT_URI", f"https://{host_ajeno}/mp/callback", "MP_REDIRECT_URI"),
    ("aviso de pago afuera", "MP_WEBHOOK_BASE", f"https://{host_ajeno}", "MP_WEBHOOK_BASE"),
    ("dirección pública afuera", "UC_ENTORNO_URL_PUBLICA", f"https://{host_ajeno}", "UC_ENTORNO_URL_PUBLICA"),
    ("Temporal en 7233", "TEMPORAL_TARGET", "127.0.0.1:7233", "TEMPORAL_TARGET"),
    ("7233 en los puertos propios", "UC_ENTORNO_PUERTOS", "18099,18100,18102,7233", "UC_ENTORNO_PUERTOS"),
    ("Temporal afuera", "TEMPORAL_TARGET", f"{host_ajeno}:18103", "TEMPORAL_TARGET"),
    ("otro espacio de Temporal", "TEMPORAL_NAMESPACE", "default", "TEMPORAL_NAMESPACE"),
    ("un puerto que no es un número", "UC_ENTORNO_PUERTOS", "18099,dieciocho", "UC_ENTORNO_PUERTOS"),
    ("la web abierta a la red", "COPILOTO_WEB_HOST", "0.0.0.0", "COPILOTO_WEB_HOST"),
    ("la web en otro puerto", "COPILOTO_WEB_PORT", "8099", "COPILOTO_WEB_PORT"),
    ("puerto de Temporal ajeno", "UC_ENTORNO_TEMPORAL_PORT", "7233", "UC_ENTORNO_TEMPORAL_PORT"),
    ("clave de servicio firmada con otra", "SERVICE_ROLE_KEY", firmar("otra-clave"), "SERVICE_ROLE_KEY"),
    ("emisor ajeno", "COPILOTO_JWT_ISSUER", f"https://{host_ajeno}/auth/v1", "COPILOTO_JWT_ISSUER"),
    ("una variable de más", "OPENAI_API_KEY", "valor-secreto-77", "OPENAI_API_KEY"),
] + [(f"{v} real", v, "valor-secreto-77", v)
     for v in ("AFIP_ACCESS_TOKEN", "MP_CLIENT_ID", "MP_CLIENT_SECRET", "MP_WEBHOOK_SECRET")]
for nombre, variable, valor, debe_nombrar in casos:
    r = correr({**bueno, variable: valor})
    check(f"{nombre}: corta con 78 y nombra {debe_nombrar}",
          r.returncode == 78 and debe_nombrar in r.stderr, (r.returncode, r.stderr[-200:]))
    check(f"{nombre}: el mensaje no muestra el valor", valor not in r.stdout + r.stderr)
for variable in ("UC_ENTORNO_PUERTOS", "UC_ENTORNO_ID", "TEMPORAL_TARGET", "SUPABASE_JWT_SECRET"):
    r = correr({k: v for k, v in bueno.items() if k != variable})
    check(f"sin {variable}: corta con 78 y la nombra", r.returncode == 78 and variable in r.stderr,
          (r.returncode, r.stderr[-200:]))
r = correr(bueno, ruta=tmp)
check("si existe la carpeta del servidor real, no arranca", r.returncode == 78, (r.returncode, r.stderr[-200:]))

print("-- la base (con un doble de psycopg2: acá no hay paquetes)")
BASE_FALSA = """
import types
class Error(Exception): pass
class Cur:
    def __enter__(self): return self
    def __exit__(self, *a): pass
    def execute(self, sql, *a): self.fila = FILAS["marca" if "shobj_description" in sql else "check"]
    def fetchone(self): return self.fila
class Con:
    def __enter__(self): return self
    def __exit__(self, *a): pass
    def cursor(self): return Cur()
    def close(self): pass
def connect(dsn):
    if FILAS is None: raise Error(dsn)
    return Con()
sys.modules["psycopg2"] = types.SimpleNamespace(connect=connect, Error=Error)
candado.revisar_base()
"""
marca, hay = ("entorno-prueba:abc123",), (1,)
for nombre, filas, codigo, dice in (
        ("con la marca y el CHECK pasa", {"marca": marca, "check": hay}, 0, ""),
        ("base sin la marca de este entorno", {"marca": ("entorno-prueba:otra",), "check": hay}, 78, "marca"),
        ("base sin el CHECK de ARCA", {"marca": marca, "check": None}, 78, "CHECK"),
        ("base que no responde", None, 78, "DATABASE_URL")):
    r = correr(bueno, codigo=f"FILAS = {filas!r}; exec({BASE_FALSA!r})")
    check(nombre, r.returncode == codigo and dice in r.stderr and base not in r.stderr, (r.returncode, r.stderr[-300:]))

print("-- la red cerrada")
CERRADA = """
import os, socket
candado.cerrar_la_red()
def udp():
    return socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
for nombre, f in (
        ("connect", lambda: socket.socket().connect(("192.0.2.1", 443))),
        ("connect a un puerto local ajeno", lambda: socket.socket().connect(("127.0.0.1", 5432))),
        ("sendto", lambda: udp().sendto(b"x", ("192.0.2.1", 53))),
        ("sendmsg", lambda: udp().sendmsg([b"x"], [], 0, ("192.0.2.1", 53))),
        ("socket de Unix", lambda: socket.socket(socket.AF_UNIX).connect("/var/run/docker.sock")),
        ("resolver un nombre", lambda: socket.getaddrinfo("ajeno.example", 443)),
        ("resolver un nombre con gethostbyname", lambda: socket.gethostbyname("ajeno.example")),
        ("os.system", lambda: os.system("true")),
        ("os.posix_spawn", lambda: os.posix_spawn("/bin/true", ["true"], {})),
        ("os.execv", lambda: os.execv("/bin/true", ["true"])),
        ("un subproceso que no es ffmpeg", lambda: __import__("subprocess").run(["/bin/true"]))):
    try:
        f()
    except (candado.SalidaBloqueada, PermissionError) as e:
        print("BLOQUEADO " + nombre if "entorno de prueba" in str(e) else "OTRO " + nombre)
    except BaseException as e:
        print("OTRO " + nombre + " " + type(e).__name__)
    else:
        print("PASO " + nombre)
"""
r = correr(bueno, codigo=f"exec({CERRADA!r})")
lineas = r.stdout.split("\n")
for linea in filter(None, lineas):
    check(linea.partition(" ")[2] + " falla", linea.startswith("BLOQUEADO "), linea)
check("se probaron las once salidas", len([x for x in lineas if x]) == 11, (r.returncode, r.stderr[-300:]))
sys.exit(bool(malos))
PY

echo "-- entorno.sh"
bash "$AQUI/entorno.sh" >/dev/null 2>&1; rc=$?
[ "$rc" = 2 ] && ok "sin argumento sale con 2" || mal "sin argumento salió con $rc"
mkdir -p "$T/ajeno"; echo "no tocar" > "$T/ajeno/importante.txt"
# El entorno de Python es imposible de crear a propósito: si faltara el control del directorio, `subir` cortaría
# ahí (con 1) en vez de levantar un entorno entero desde este test.
for orden in bajar subir; do
  UC_ENTORNO_DIR="$T/ajeno" UC_ENTORNO_VENV=/dev/null/venv bash "$AQUI/entorno.sh" $orden >/dev/null 2>&1; rc=$?
  [ "$rc" = 2 ] && [ "$(cat "$T/ajeno/importante.txt")" = "no tocar" ] \
    && ok "$orden con un directorio ajeno sale con 2 y no borra" || mal "$orden con un directorio ajeno: rc=$rc"
done
UC_ENTORNO_DIR="$T/sin-subir" bash "$AQUI/entorno.sh" bajar >/dev/null 2>&1; rc=$?
[ "$rc" = 0 ] && ok "bajar sin haber subido sale con 0" || mal "bajar sin haber subido salió con $rc"

echo "-- la carpeta no trae datos ni direcciones de verdad"
python3 -I -S - "$AQUI" <<'PY' || fallos=$((fallos+1))
import pathlib, re, sys
malos = []
PROPIOS = re.compile(r"^(127\.0\.0\.1|10\.0\.2\.2|localhost|[\w.-]*\.invalid|\$|\{)")
for f in sorted(pathlib.Path(sys.argv[1]).rglob("*")):
    if not f.is_file() or "__pycache__" in f.parts:
        continue
    texto = "\n".join(l for l in f.read_text(encoding="utf-8").splitlines() if not l.startswith("RX_"))   # patrones
    for cuit in re.findall(r"(?<!\d)(?:20|23|24|27|30|33|34)-?\d{8}-?\d(?!\d)", texto):
        if cuit != "20111111112":
            malos.append(f"{f.name}: un CUIT que no es el de prueba")
    for url in re.findall(r"(?:https?|postgres(?:ql)?)://([^\s\"'`)<>,]+)", texto):
        host = url.split("/")[0].rsplit("@", 1)[-1]
        if not PROPIOS.match(host):
            malos.append(f"{f.name}: dirección a otra máquina ({host})")
for m in malos:
    print("  MAL ", m)
if not malos:
    print("  OK   sin CUIT ni direcciones ajenas")
sys.exit(bool(malos))
PY

echo
if [ "$fallos" = 0 ]; then echo "TODO VERDE"; exit 0; fi
echo "$fallos bloque(s) con fallas"; exit 1
