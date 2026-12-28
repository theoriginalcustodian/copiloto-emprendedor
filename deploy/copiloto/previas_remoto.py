#!/usr/bin/env python3
"""Condiciones para publicar (o volver atrás): una respuesta SI/NO por condición. Lo manda previas.sh al servidor.

Sólo lee: la sesión de la base es de sólo lectura, de Temporal se listan, cuentan y consultan flujos, y no
toca archivos ni servicios. De la configuración y de los datos imprime nada más que números, palabras fijas y
nombres de variables. Sumar una condición: una función con `@control(...)` y sus tres casos en
apps/copiloto/tests/test_previas.py.

Salida: 0 todas SI · 1 alguna NO · 2 mal uso · 3 ninguna NO pero alguna no se pudo medir (o no corrió ninguna).
"""
from __future__ import annotations

import argparse
import asyncio
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from datetime import timedelta
from pathlib import Path
from urllib.parse import urlsplit

SI, NO, NSP = "SI", "NO", "NO SE PUDO"
PUBLICAR, VOLVER = "publicar", "volver"
PRUEBAS = ("backend", "core", "web", "mobile", "lint", "drift")  # los jobs de tests.yml
PROGRAMAS = ("serve.py", "worker_b.py", "worker_soporte.py")
ARCHIVOS_ENV = ("copiloto.env", "fusion-pg.env", "fusion-supabase.env")
NOMBRADOS_EN_LEGALES = ("OpenAI", "Groq", "OpenRouter")
HORAS_COPIA = 24
# Actividades que sólo corren mientras el flujo está emitiendo: sin worker que conteste, se miran éstas.
# La anulación sigue «emitiendo» hasta marcar la factura original.
EMITEN = {
    "FacturaWorkflow": ("reservar_numero_comprobante", "emitir_comprobante", "buscar_emision_registrada"),
    "AnulacionWorkflow": ("reservar_numero_comprobante", "emitir_comprobante", "generar_pdf_comprobante",
                          "marcar_comprobante_anulado"),
}

CONTROLES: list[tuple[str, str, tuple[str, ...], object]] = []


def control(ident: str, texto: str, *modos: str):
    def registrar(funcion):
        CONTROLES.append((ident, texto, modos, funcion))
        return funcion
    return registrar


def si_no(condicion: bool, detalle: str) -> tuple[str, str]:
    return (SI if condicion else NO), detalle


class SinMedida(Exception):
    """El mensaje se imprime: sólo texto fijo y nombres de variables."""


# ---------------------------------------------------------------- acceso de sólo lectura

def leer_env(archivo: Path) -> dict[str, str]:
    """Un EnvironmentFile: se lee como texto, no se ejecuta."""
    valores = {}
    for linea in archivo.read_text(encoding="utf-8", errors="replace").splitlines():
        linea = linea.strip()
        if not linea or linea[0] in "#;" or "=" not in linea:
            continue
        clave, valor = linea.removeprefix("export ").split("=", 1)
        valor = valor.strip()
        if len(valor) > 1 and valor[0] == valor[-1] and valor[0] in "'\"":
            valor = valor[1:-1]
        valores[clave.strip()] = valor
    return valores


def entorno(ctx) -> dict[str, str]:
    """La configuración que comparten los tres programas. Si falta un archivo, no hay medida."""
    valores = {}
    for nombre in ARCHIVOS_ENV:
        try:
            valores.update(leer_env(Path(ctx.env_dir) / nombre))
        except OSError:
            raise SinMedida(f"no se puede leer {nombre}") from None
    return valores


def base(ctx):
    import psycopg2

    url = entorno(ctx).get("DATABASE_URL")
    if not url:
        raise SinMedida("falta DATABASE_URL")
    conn = psycopg2.connect(url, connect_timeout=10)
    conn.set_session(readonly=True)  # BEGIN READ ONLY: vale también con un intermediario, y no deja nada en la sesión
    with conn.cursor() as cur:
        cur.execute("SET LOCAL statement_timeout = 20000")
    return conn


def con_temporal(ctx, tarea):
    from temporalio.client import Client

    env = entorno(ctx)

    async def correr():
        cliente = await asyncio.wait_for(Client.connect(
            env.get("TEMPORAL_TARGET") or "localhost:7233",
            namespace=env.get("TEMPORAL_NAMESPACE") or "default"), 10)
        return await tarea(cliente)

    return asyncio.run(correr())


# ---------------------------------------------------------------- publicar

@control("arbol", "árbol limpio y HEAD igual a origin/main", PUBLICAR)
def c_arbol(ctx):
    if "?" in (ctx.sha, ctx.main, ctx.sucios):
        return NSP, "git no contestó en la PC"
    iguales = ctx.sha == ctx.main
    return si_no(iguales and ctx.sucios == "0",
                 f"cambios sin commitear: {int(ctx.sucios)}; HEAD igual a main: {'sí' if iguales else 'no'}")


@control("pruebas", "las pruebas de tests.yml en verde sobre este sha", PUBLICAR)
def c_pruebas(ctx):
    if ctx.jobs == "?":
        return NSP, "GitHub no contestó"
    if ctx.jobs == "ninguna":
        return NO, "no hay una corrida pedida a mano sobre este sha"
    resultados = dict(par.split("=", 1) for par in ctx.jobs.split(",") if "=" in par)
    faltan = [j for j in PRUEBAS if resultados.get(j) != "success"]
    detalle = f"{len(PRUEBAS) - len(faltan)} de {len(PRUEBAS)} en verde"
    return si_no(not faltan, detalle + (f"; faltan: {', '.join(faltan)}" if faltan else ""))


@control("copia", f"copia de la base del negocio de menos de {HORAS_COPIA} h y en formato de pg_dump", PUBLICAR)
def c_copia(ctx):
    carpeta = Path(ctx.copia_dir)
    try:
        copias = [p for p in carpeta.iterdir() if p.name.endswith(".dump")]
    except FileNotFoundError:
        return NO, "no existe la carpeta de UC_COPIA_NEGOCIO_DIR"
    if not copias:
        return NO, "0 copias"
    ultima = max(copias, key=lambda p: p.stat().st_mtime)
    horas = (time.time() - ultima.stat().st_mtime) / 3600
    with ultima.open("rb") as archivo:
        es_dump = archivo.read(5) == b"PGDMP"
    return si_no(horas < HORAS_COPIA and es_dump,
                 f"la última tiene {horas:.0f} h; formato de pg_dump: {'sí' if es_dump else 'no'}")


def minimo_del_pool(ctx, programa: str, env: dict) -> int:
    valor = env.get("COPILOTO_DB_POOL_MIN")
    if valor is None:
        codigo = (ctx.raiz / "apps/copiloto" / programa).read_text(encoding="utf-8")
        encontrado = re.search(r'environ\.get\("COPILOTO_DB_POOL_MIN",\s*"(\d+)"\)', codigo)
        if not encontrado:
            raise SinMedida("no se encontró el default de COPILOTO_DB_POOL_MIN")
        valor = encontrado.group(1)
    return int(valor)


@control("conexiones", "lugares libres en la base para los tres programas", PUBLICAR)
def c_conexiones(ctx):
    env = entorno(ctx)
    piden = sum(minimo_del_pool(ctx, p, env) for p in PROGRAMAS)
    conn = base(ctx)
    try:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT current_setting('max_connections')::int
                       - current_setting('superuser_reserved_connections')::int - count(*),
                       count(*) FILTER (WHERE usename = current_user AND pid <> pg_backend_pid())
                  FROM pg_stat_activity""")
            libres, propias = cur.fetchone()
    finally:
        conn.close()
    # Las de los programas que ya corren vuelven a estar libres al reiniciarlos: cuentan, hasta lo que piden.
    reusables = min(propias, piden)
    return si_no(libres + reusables >= piden, f"libres: {libres}; se liberan al reiniciar: {reusables}; necesarios: {piden}")


def correr(ctx, *orden: str):
    return subprocess.run(orden, capture_output=True, text=True, timeout=ctx.tiempo,
                          env={**os.environ, "PIP_NO_CACHE_DIR": "1", "PIP_DISABLE_PIP_VERSION_CHECK": "1"})


def python_del_venv(ctx) -> str:
    python = Path(ctx.venv) / "bin/python"
    if not python.exists():
        raise SinMedida("no está el Python de UC_VENV")
    return str(python)


@control("dependencias", "los paquetes de requirements.txt se pueden instalar y se pueden reponer", PUBLICAR)
def c_dependencias(ctx):
    python = python_del_venv(ctx)
    # `deps_comprobar` de dependencias.sh, con su pip también en -B: no deja bytecode en el venv.
    prueba = correr(ctx, "bash", "-c", '. "$1"; deps_pip() { "$1/bin/python" -I -B -m pip --disable-pip-version-check'
                    ' "${@:2}"; }; deps_comprobar "$2" "$3"', "previas",
                    str(ctx.raiz / "deploy/copiloto/dependencias.sh"), ctx.venv, str(ctx.raiz / "requirements.txt"))
    if prueba.returncode:
        return NO, "dependencias.sh comprobar falló"
    foto = correr(ctx, python, "-I", "-B", "-m", "pip", "freeze")
    if foto.returncode:
        return NSP, "pip freeze falló"
    sueltos = sum(" @ " in linea for linea in foto.stdout.splitlines())
    cambian = sum(len(l.split()) - 2 for l in prueba.stdout.splitlines() if l.startswith("Would install"))
    return si_no(not sueltos, f"cambiarían: {cambian}; sin versión reponible: {sueltos}")


@control("pip-check", "pip check sin requisitos rotos", PUBLICAR)
def c_pip_check(ctx):
    prueba = correr(ctx, python_del_venv(ctx), "-I", "-B", "-m", "pip", "check")
    if prueba.returncode == 0:
        return SI, "sin requisitos rotos"
    avisos = [l for l in prueba.stdout.splitlines() if " requires " in l or " has requirement " in l]
    if not avisos:
        return NSP, "pip check no corrió"
    return NO, f"requisitos rotos: {len(avisos)}"


def clase(valor: str, conocidos: dict[str, str]) -> str:
    return "sin definir" if not valor else conocidos.get(valor, "otro")


@control("proveedores", "los proveedores de IA configurados son los que nombran los textos legales", PUBLICAR)
def c_proveedores(ctx):
    env = entorno(ctx)
    legales = (ctx.raiz / "packages/core/src/legal.ts").read_text(encoding="utf-8")
    faltan = [n for n in NOMBRADOS_EN_LEGALES if n not in legales]
    url = env.get("COPILOTO_LLM_ROUTER_URL", "")
    ruteo = clase(urlsplit(url).hostname or url, {"api.groq.com": "Groq"})
    clave = clase(env.get("COPILOTO_LLM_ROUTER_KEY_ENV", ""), {"GROQ_API_KEY": "Groq"})
    voz = clase(env.get("STT_PRIMARIO", "").lower(), {"groq": "Groq", "openrouter": "OpenRouter"})
    ajenos = [n for n, v in (("COPILOTO_LLM_ROUTER_URL", ruteo), ("COPILOTO_LLM_ROUTER_KEY_ENV", clave),
                             ("STT_PRIMARIO", voz)) if v == "otro"]
    if faltan:
        return NO, f"los textos ya no nombran: {', '.join(faltan)}"
    return si_no(not ajenos, f"fuera de lo nombrado: {', '.join(ajenos)}" if ajenos else
                 f"ruteo: {ruteo}; clave: {clave}; voz: {voz}")


@control("vuelta-mp", "la vuelta de MercadoPago entra por un sitio distinto del de la web", PUBLICAR)
def c_vuelta_mp(ctx):
    env = entorno(ctx)
    vuelta = urlsplit(env.get("MP_REDIRECT_URI", "")).hostname
    if not vuelta:
        return NSP, "falta MP_REDIRECT_URI"
    webs = {urlsplit(env.get("COPILOTO_PUBLIC_URL", "")).hostname, *ctx.web_host.lower().split(",")}
    distinto = vuelta not in webs
    return si_no(distinto, "sitios distintos" if distinto else "es el mismo sitio")


@control("disco", "espacio libre en el disco del servidor", PUBLICAR)
def c_disco(ctx):
    libre = shutil.disk_usage(ctx.repo).free / 1024 ** 3
    return si_no(libre >= ctx.disco_min_gb, f"libres: {libre:.1f} GB; mínimo: {ctx.disco_min_gb:g} GB")


@control("smoke-mp", "está la credencial de prueba de MercadoPago de la prueba posterior", PUBLICAR)
def c_smoke_mp(ctx):
    try:
        hay = bool(leer_env(Path(ctx.env_dir) / "smoke.env").get("SMOKE_MP_ACCESS_TOKEN"))
    except FileNotFoundError:
        return NO, "no existe smoke.env"
    return si_no(hay, f"SMOKE_MP_ACCESS_TOKEN: {'está' if hay else 'no está'}")


@control("env-e2e", "está el .env.e2e que deploy.sh pide antes de reiniciar", PUBLICAR)
def c_env_e2e(ctx):
    if ctx.env_e2e == "?":
        return NSP, "la PC no lo pudo mirar"
    return si_no(ctx.env_e2e == "si", "está" if ctx.env_e2e == "si" else "no está")


# Va última en publicar: es la que puede cambiar mientras se miden las otras.
@control("emitiendo", "nada emitiendo ni anulando en este momento", PUBLICAR, VOLVER)
def c_emitiendo(ctx):
    async def tarea(cliente):
        abiertos = []
        async for flujo in cliente.list_workflows(
                "(WorkflowType='FacturaWorkflow' OR WorkflowType='AnulacionWorkflow') AND ExecutionStatus='Running'",
                rpc_timeout=timedelta(seconds=15)):
            abiertos.append(flujo)
        turnos = asyncio.Semaphore(10)

        async def emite(flujo):
            async with turnos:
                try:
                    handle = cliente.get_workflow_handle(flujo.id, run_id=flujo.run_id)
                    estado = await handle.query("estado", rpc_timeout=timedelta(seconds=10))
                    if flujo.workflow_type == "FacturaWorkflow":
                        return estado["estado"] == "emitiendo"
                    return estado["paso"] == "emitiendo_nota_credito"
                except Exception:  # noqa: BLE001 -- sin worker que conteste: lo dice Temporal
                    pass
                try:
                    d = (await handle.describe(rpc_timeout=timedelta(seconds=10))).raw_description
                except Exception:  # noqa: BLE001 -- sin respuesta no es «no emite»
                    return None
                if any(a.activity_type.name in EMITEN[flujo.workflow_type] for a in d.pending_activities):
                    return True
                return None if d.HasField("pending_workflow_task") else False

        return await asyncio.gather(*(emite(f) for f in abiertos))

    respuestas = con_temporal(ctx, tarea)
    emitiendo, mudos = respuestas.count(True), respuestas.count(None)
    detalle = f"emitiendo: {emitiendo}; abiertos: {len(respuestas)}; sin respuesta: {mudos}"
    if emitiendo:
        return NO, detalle
    return (NSP if mudos else SI), detalle


A_MANO = {
    PUBLICAR: ["sí del dueño", "prueba en el teléfono",
               "la copia de la base, restaurada en una base descartable",
               "qué proveedor usa el servidor de memoria"],
    VOLVER: ["sí del dueño", "leer la vuelta atrás del runbook",
             "que la app ya publicada funcione con esa versión",
             "si volver-atras.sh frena con salida 4, leer qué difiere antes de aceptar"],
}


# ---------------------------------------------------------------- corrida y veredicto

def medir(funcion, ctx) -> tuple[str, str]:
    caja: list[tuple[str, str]] = []

    def trabajo():
        try:
            caja.append(funcion(ctx))
        except SinMedida as exc:
            caja.append((NSP, str(exc)))
        except BaseException as exc:  # noqa: BLE001 -- sólo el tipo: el texto puede traer valores
            caja.append((NSP, type(exc).__name__))

    hilo = threading.Thread(target=trabajo, daemon=True)
    hilo.start()
    hilo.join(ctx.tiempo)
    return caja[0] if caja else (NSP, f"pasó el máximo de {ctx.tiempo:g} s")


def correr_controles(ctx, modo: str, escribir=print) -> int:
    elegidos = [c for c in CONTROLES if modo in c[2]]
    estados = []
    for ident, texto, _, funcion in elegidos:
        estado, detalle = medir(funcion, ctx)
        estados.append(estado)
        escribir(f"[{estado}] {ident} · {texto} · {detalle}")
    escribir("Sigue a mano, sin comprobar acá: " + "; ".join(A_MANO[modo]) + ".")
    total, bien, mal = len(estados), estados.count(SI), estados.count(NO)
    codigo = 1 if mal else 3 if (bien != total or not total) else 0
    sha = "" if ctx.sha == "?" else f" · sha {ctx.sha[:7]}"
    escribir(f"VEREDICTO {modo}: {'SI' if codigo == 0 else 'NO' if codigo == 1 else 'NO SE PUDO'}"
             f" · {bien} de {total} en SI, {mal} en NO, {total - bien - mal} sin medir{sha}"
             f" · {time.strftime('%H:%M %Z')}")
    return codigo


def argumentos(argv=None):
    p = argparse.ArgumentParser(prog="previas_remoto.py")
    p.add_argument("modo", choices=(PUBLICAR, VOLVER))
    p.add_argument("--repo", default="/opt/uc-repos/copiloto")
    p.add_argument("--env-dir", default="/etc/unreal-copilot")
    p.add_argument("--venv", default="/opt/uc-copiloto-app-venv")
    p.add_argument("--copia-dir", default="/var/backups/uc/negocio")
    p.add_argument("--disco-min-gb", type=float, default=5)
    p.add_argument("--web-host", default="copilotoemprendedor.duckdns.org")
    p.add_argument("--tiempo", type=float, default=90, help="máximo de cada control, en segundos")
    for dato in ("--sha", "--main", "--sucios", "--jobs", "--env-e2e"):
        p.add_argument(dato, default="?", help="lo mide previas.sh en la PC")
    ctx = p.parse_args(argv)
    ctx.raiz = Path(__file__).resolve().parents[2]  # lo que se va a publicar
    return ctx


if __name__ == "__main__":
    contexto = argumentos()
    # Lo que una librería escriba por su cuenta en stderr puede traer valores: acá no llega a la PC.
    os.dup2(os.open(os.devnull, os.O_WRONLY), 2)
    try:
        salida = correr_controles(contexto, contexto.modo)
    except BaseException as exc:  # noqa: BLE001
        print(f"VEREDICTO {contexto.modo}: NO SE PUDO · {type(exc).__name__}")
        salida = 3
    sys.stdout.flush()
    os._exit(salida)  # un control colgado no retiene la salida
