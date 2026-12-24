"""Candado del entorno de prueba: aborta antes de importar la app si algo no es de mentira.

Capas: (1) lista blanca de variables; (2) toda dirección en loopback y puertos propios; (3) marca en la
base que sólo escribe `entorno.sh` (loopback NO alcanza: en el servidor real la base también es loopback);
(4) ninguna credencial de ARCA fuera de homologación, y un CHECK que lo impide después; (5) audit hook de
CPython sobre toda conexión. Lo que (5) no ve (Temporal en Rust, libpq, subprocesos) lo cubre (2) y, si
está activo, el cortafuego por usuario de `entorno.sh`."""
from __future__ import annotations

import ipaddress
import os
import re
import sys

PERMITIDAS = {
    "PATH", "HOME", "LANG", "TZ", "PYTHONUNBUFFERED", "PYTHONDONTWRITEBYTECODE", "TMPDIR", "LC_CTYPE",
    "UC_ENTORNO_ID", "UC_ENTORNO_DIR", "UC_ENTORNO_PUERTOS", "UC_ENTORNO_URL_PUBLICA", "UC_ENTORNO_TEMPORAL_PORT",
    "DATABASE_URL", "COPILOTO_AUTOSANACION_DSN", "COPILOTO_CONSOLA_DSN",
    "TEMPORAL_TARGET", "TEMPORAL_NAMESPACE", "COPILOTO_WEB_HOST", "COPILOTO_WEB_PORT",
    "SUPABASE_URL", "SUPABASE_JWT_SECRET", "SERVICE_ROLE_KEY", "COPILOTO_JWT_ISSUER", "COPILOTO_DEDICATED_GOTRUE",
    "COPILOTO_FERNET_KEY", "AFIP_ACCESS_TOKEN", "MP_CLIENT_ID", "MP_CLIENT_SECRET", "MP_REDIRECT_URI",
    "MP_WEBHOOK_SECRET", "MP_WEBHOOK_BASE", "COPILOTO_PUBLIC_URL", "COPILOTO_RATE_LIMIT_MAX_REQUESTS", "COPILOTO_GRAFO_SYNC_MINUTOS",
    "STT_GUARD_ENERGIA", "COPILOTO_ENGINE_MODE", "UC_BUILD_SHA",
}
FALSAS = ("AFIP_ACCESS_TOKEN", "MP_CLIENT_ID", "MP_CLIENT_SECRET", "MP_WEBHOOK_SECRET")
PREFIJO = "PRUEBA-FALSA-"
RUTA_SERVIDOR_REAL = "/etc/unreal-copilot"
PUERTOS_REALES = {5432, 7233, 8099, 9997}
ISSUER = "https://entorno-prueba.invalid/auth/v1"
RX_DSN = re.compile(r"^postgresql://[a-z_]+:[^/@?#,]+@127\.0\.0\.1:(\d+)/copiloto_test$")
RX_URL = re.compile(r"^http://(127\.0\.0\.1|10\.0\.2\.2|localhost):(\d+)(/.*)?$")


def _abortar(motivo: str):
    print(f"CANDADO: ABORTA: {motivo}", file=sys.stderr, flush=True)
    raise SystemExit(78)


def _entero(texto: str, variable: str) -> int:
    if not texto.isascii() or not texto.isdigit():
        _abortar(f"{variable} no tiene un puerto legible")
    return int(texto)


def _puertos() -> set[int]:
    puertos = {_entero(p, "UC_ENTORNO_PUERTOS") for p in os.environ.get("UC_ENTORNO_PUERTOS", "").split(",")}
    if puertos & PUERTOS_REALES:
        _abortar("UC_ENTORNO_PUERTOS trae un puerto del servidor real")
    return puertos


def revisar_entorno() -> None:
    extra = sorted(set(os.environ) - PERMITIDAS)
    if extra:
        _abortar(f"variables fuera de la lista blanca: {extra}")   # nombres, nunca valores
    if os.path.exists(RUTA_SERVIDOR_REAL):
        _abortar(f"esta máquina tiene {RUTA_SERVIDOR_REAL}: es el servidor real")
    puertos = _puertos()
    for v in ("UC_ENTORNO_ID", "UC_ENTORNO_DIR", "SUPABASE_JWT_SECRET"):
        if not os.environ.get(v):
            _abortar(f"falta {v}")
    if os.environ.get("COPILOTO_WEB_HOST") != "127.0.0.1":
        _abortar("COPILOTO_WEB_HOST no es sólo local")
    for v in ("COPILOTO_WEB_PORT", "UC_ENTORNO_TEMPORAL_PORT"):
        if _entero(os.environ.get(v, ""), v) not in puertos:
            _abortar(f"{v} no es un puerto del entorno")
    for v in ("DATABASE_URL", "COPILOTO_AUTOSANACION_DSN", "COPILOTO_CONSOLA_DSN"):
        m = RX_DSN.match(os.environ.get(v, ""))
        if not m or int(m[1]) not in puertos:
            _abortar(f"{v} no es la base del entorno")
    for v in ("SUPABASE_URL", "MP_REDIRECT_URI", "MP_WEBHOOK_BASE", "COPILOTO_PUBLIC_URL",
              "UC_ENTORNO_URL_PUBLICA"):
        m = RX_URL.match(os.environ.get(v, ""))
        if not m or int(m[2]) not in puertos:
            _abortar(f"{v} no apunta al entorno")
    host, _, puerto = os.environ.get("TEMPORAL_TARGET", "").partition(":")
    if host != "127.0.0.1" or _entero(puerto, "TEMPORAL_TARGET") not in puertos:
        _abortar("TEMPORAL_TARGET no es el Temporal del entorno")
    if os.environ.get("TEMPORAL_NAMESPACE") != "entorno-prueba":
        _abortar("TEMPORAL_NAMESPACE no es el del entorno")
    for v in FALSAS:
        if not os.environ.get(v, "").startswith(PREFIJO):
            _abortar(f"{v} no es una clave de mentira")
    if os.environ.get("COPILOTO_JWT_ISSUER") != ISSUER:
        _abortar("COPILOTO_JWT_ISSUER no es el del entorno")
    import base64, hashlib, hmac
    cuerpo, _, firma = os.environ.get("SERVICE_ROLE_KEY", "").rpartition(".")
    buena = base64.urlsafe_b64encode(hmac.new(os.environ.get("SUPABASE_JWT_SECRET", "").encode(), cuerpo.encode(), hashlib.sha256).digest()).rstrip(b"=").decode()
    if not cuerpo or not hmac.compare_digest(firma, buena):
        _abortar("SERVICE_ROLE_KEY no la firmó este entorno")


def revisar_base() -> None:
    import psycopg2
    try:
        c = psycopg2.connect(os.environ["DATABASE_URL"])
    except psycopg2.Error:
        _abortar("DATABASE_URL no responde")
    with c, c.cursor() as cur:
        cur.execute("SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname=current_database()")
        if cur.fetchone()[0] != f"entorno-prueba:{os.environ['UC_ENTORNO_ID']}":
            _abortar("la base no tiene la marca de este entorno")
        cur.execute("SELECT 1 FROM pg_constraint WHERE conname='entorno_prueba_solo_homologacion'")
        if not cur.fetchone():   # con RLS un conteo de filas daría 0 igual: lo que vale es el CHECK
            _abortar("falta el CHECK que prohíbe credenciales de ARCA de producción")
    c.close()


def _es_loopback(host) -> bool:
    if host in ("localhost", "", None):
        return True
    try:
        return ipaddress.ip_address(str(host)).is_loopback
    except ValueError:
        return False


class SalidaBloqueada(ConnectionRefusedError):
    pass


def cerrar_la_red(escuchar: int | None = None) -> None:
    """Audit hook: lo dispara `_socket` en C, así que ningún módulo Python lo esquiva ni se puede quitar."""
    puertos = _puertos()

    def hook(evento, args):
        if evento in ("socket.connect", "socket.sendto", "socket.sendmsg"):
            dire = args[1]
            if isinstance(dire, (str, bytes)):     # socket de Unix: por ahí se llega al de Docker
                raise SalidaBloqueada("entorno de prueba: sockets de Unix bloqueados")
            if isinstance(dire, tuple):
                if not _es_loopback(dire[0]) or dire[1] not in puertos:
                    print(f"CANDADO: bloqueada {evento} a {dire[0]}:{dire[1]}", file=sys.stderr, flush=True)
                    raise SalidaBloqueada(f"entorno de prueba: salida bloqueada a {dire[0]}:{dire[1]}")
        elif evento in ("socket.getaddrinfo", "socket.gethostbyname"):
            if not _es_loopback(args[0]):
                print(f"CANDADO: bloqueada resolución de {args[0]}", file=sys.stderr, flush=True)
                raise SalidaBloqueada(f"entorno de prueba: resolución bloqueada de {args[0]}")
        elif evento in ("os.system", "os.exec", "os.posix_spawn"):
            raise PermissionError(f"entorno de prueba: {evento} bloqueado")
        elif evento == "subprocess.Popen":
            exe = os.path.basename(os.fsdecode(args[0]))
            if exe != "ffmpeg":
                print(f"CANDADO: bloqueado subproceso {exe}", file=sys.stderr, flush=True)
                raise PermissionError(f"entorno de prueba: subproceso bloqueado: {exe}")
    sys.addaudithook(hook)
