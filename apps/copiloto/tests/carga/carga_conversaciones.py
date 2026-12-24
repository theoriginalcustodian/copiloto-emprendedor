"""Prueba de carga (E1.23): cuántas conversaciones a la vez se contestan en menos de 5 segundos, y qué cede.

    bash scripts/ci/backend-nube.sh tests/carga/carga_conversaciones.py -s -q      # unos 15 minutos

Levanta la web (`serve.py`) y el worker (`lanzar_worker.py`, modelo simulado) como procesos aparte, contra el
Postgres efímero y un Temporal de pruebas propio. No llama a ningún servicio de afuera. El nombre no empieza
con `test_` a propósito: la suite común no la corre.
"""
from __future__ import annotations

import asyncio
import contextlib
import os
import socket
import subprocess
import sys
import time
import uuid
from collections import Counter
from pathlib import Path

import httpx
import jwt
import psycopg2
import pytest
from temporalio.api.enums.v1 import EventType
from temporalio.testing import WorkflowEnvironment

_AQUI = Path(__file__).resolve().parent
sys.path.insert(0, str(_AQUI.parent))       # para `carga.`: pytest sólo agrega la carpeta de este archivo

from carga.solo_local import NoEsLocal, entorno_minimo, exigir_base_local, exigir_local  # noqa: E402

ESCALONES = (20, 40, 60, 80, 100, 120, 140, 160)
TURNOS = 4
UMBRAL_S = 5.0
LATENCIA_MODELO_S = 1.5
CADA_CUANTO_PREGUNTA_S = 1.5
ESPERA_MAXIMA_S = 60
REPETICIONES = 2
CONFIGURACIONES = {
    "por_defecto": {},
    "tope_subido": {"COPILOTO_LLM_A_LA_VEZ": "400", "COPILOTO_ACTIVIDADES_MAX": "800"},
    "pool_en_diez": {"COPILOTO_DB_POOL_MIN": "10"},
}
_APP = _AQUI.parents[1]
_TRAMO_MODELO = "turno del modelo"


def p95(valores: list[float]) -> float:
    """El valor por debajo del cual está el 95 % (el más cercano por arriba); 0 sin valores."""
    if not valores:
        return 0.0
    ordenados = sorted(valores)
    return ordenados[-(-len(ordenados) * 95 // 100) - 1]


def aguanta(escalones: list[dict]) -> int:
    """El último escalón antes del primero que se pasa: p95 de `UMBRAL_S` o más, o alguna respuesta perdida."""
    ultimo = 0
    for e in escalones:
        if e["perdidas"] or e["p95"] >= UMBRAL_S:
            break
        ultimo = e["conversaciones"]
    return ultimo


def que_cede(primero: dict[str, float], roto: dict[str, float]) -> str:
    """El tramo que más creció, en segundos (no en proporción)."""
    return max(roto, key=lambda tramo: roto[tramo] - primero.get(tramo, 0.0))


def _puerto_libre() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# ── procesos ─────────────────────────────────────────────────────────────────────────────────────────


@contextlib.contextmanager
def _proceso(script: str, entorno: dict[str, str], salida: Path):
    with salida.open("w") as log:
        p = subprocess.Popen([sys.executable, script], cwd=_APP, env=entorno, stdout=log, stderr=subprocess.STDOUT)
        try:
            yield p
        finally:
            p.terminate()
            try:
                p.wait(10)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait(10)


def _cpu_s(pid: int) -> float:
    campos = Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()
    return (int(campos[11]) + int(campos[12])) / os.sysconf("SC_CLK_TCK")


def _vivos(procesos: dict) -> None:
    for nombre, (p, salida) in procesos.items():
        assert p.poll() is None, f"se cayó {nombre}:\n{salida.read_text()[-3000:]}"


async def _esperar_arranque(procesos: dict, web: str) -> None:
    fin = time.monotonic() + 60
    async with httpx.AsyncClient(trust_env=False) as cliente:
        while True:
            _vivos(procesos)
            worker_listo = "worker up" in procesos["worker"][1].read_text()
            try:
                web_lista = (await cliente.get(f"{web}/reply", params={"session_id": "x"})).status_code == 401
            except httpx.HTTPError:
                web_lista = False
            if worker_listo and web_lista:
                return
            assert time.monotonic() < fin, "la web o el worker no arrancaron en 60 s"
            await asyncio.sleep(0.3)


# ── conversaciones ───────────────────────────────────────────────────────────────────────────────────


async def _conversacion(cliente: httpx.AsyncClient, token: str, sesion: str, demora: float, datos: dict,
                        turnos: int) -> None:
    await asyncio.sleep(demora)
    cabecera = {"Authorization": f"Bearer {token}"}
    visto = 0
    for turno in range(turnos):
        mando = time.monotonic()
        try:
            r = await cliente.post("/chat", json={"session_id": sesion, "text": f"mensaje {turno}"}, headers=cabecera)
            datos["web"].append(time.monotonic() - mando)
            if r.status_code != 200:
                datos["errores"].append(f"POST {r.status_code}")
            elif r.json().get("wf_id"):
                datos["workflows"].add(r.json()["wf_id"])
        except httpx.HTTPError as exc:
            datos["errores"].append(f"POST {type(exc).__name__}")
        while True:
            if time.monotonic() - mando > ESPERA_MAXIMA_S:
                datos["perdidas"] += 1
                break
            await asyncio.sleep(CADA_CUANTO_PREGUNTA_S)
            try:
                r = await cliente.get("/reply", params={"session_id": sesion, "after_id": visto}, headers=cabecera)
            except httpx.HTTPError as exc:
                datos["errores"].append(f"GET {type(exc).__name__}")
                continue
            if r.status_code != 200:
                datos["errores"].append(f"GET {r.status_code}")
                continue
            filas = r.json()["replies"]
            if filas:
                visto = filas[-1]["id"]
                datos["respuestas"].append(time.monotonic() - mando)
                break


async def _tramos(temporal, workflows: set[str], web: list[float]) -> dict[str, float]:
    """p95 de cada tramo, de la historia de Temporal: colas, activities y espera de turno del modelo."""
    muestras: dict[str, list[float]] = {"pedido a la web": web}
    for wf_id in workflows:
        historia = await temporal.get_workflow_handle(wf_id).fetch_history()
        eventos = {e.event_id: e for e in historia.events}
        hora = lambda e: e.event_time.ToNanoseconds() / 1e9  # noqa: E731
        for e in historia.events:
            if e.event_type == EventType.EVENT_TYPE_WORKFLOW_TASK_STARTED:
                programada = eventos[e.workflow_task_started_event_attributes.scheduled_event_id]
                muestras.setdefault("cola del workflow", []).append(hora(e) - hora(programada))
            elif e.event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_STARTED:
                programada = eventos[e.activity_task_started_event_attributes.scheduled_event_id]
                nombre = programada.activity_task_scheduled_event_attributes.activity_type.name
                muestras.setdefault(f"cola de {nombre}", []).append(hora(e) - hora(programada))
            elif e.event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED:
                atributos = e.activity_task_completed_event_attributes
                nombre = eventos[atributos.scheduled_event_id].activity_task_scheduled_event_attributes.activity_type.name
                duracion = hora(e) - hora(eventos[atributos.started_event_id])
                if nombre == "call_llm_tools":
                    muestras.setdefault(_TRAMO_MODELO, []).append(duracion - LATENCIA_MODELO_S)
                else:
                    muestras.setdefault(f"duración de {nombre}", []).append(duracion)
    return {tramo: round(p95(v), 3) for tramo, v in muestras.items()}


def _sesiones_abiertas(medidor) -> int:
    time.sleep(1.0)     # Postgres publica sus contadores con hasta un segundo de atraso
    with medidor.cursor() as cur:
        cur.execute("SELECT sessions FROM pg_stat_database WHERE datname = current_database()")
        return cur.fetchone()[0]


async def _escalon(n: int, web: str, tokens: list[str], temporal, procesos: dict, medidor) -> dict:
    datos = {"respuestas": [], "web": [], "workflows": set(), "errores": [], "perdidas": 0}
    tanda = uuid.uuid4().hex[:8]
    # uvicorn cierra a los 5 s una conexión sin uso, que es también el plazo de httpx: con menos, no se reusa una
    # que el servidor ya está cerrando (un navegador reintenta solo; acá sería una respuesta perdida).
    limites = httpx.Limits(max_connections=None, max_keepalive_connections=None, keepalive_expiry=2.0)
    antes = _sesiones_abiertas(medidor)
    cpu = {nombre: _cpu_s(p.pid) for nombre, (p, _) in procesos.items()}
    inicio = time.monotonic()
    async with httpx.AsyncClient(base_url=web, timeout=ESPERA_MAXIMA_S, limits=limites, trust_env=False) as cliente:
        await asyncio.gather(*(_conversacion(cliente, tokens[i], f"c{i}-{tanda}", i / n, datos, TURNOS)
                               for i in range(n)))
    duro = time.monotonic() - inicio
    _vivos(procesos)
    uso = {nombre: round(100 * (_cpu_s(p.pid) - cpu[nombre]) / duro) for nombre, (p, _) in procesos.items()}
    abiertas = _sesiones_abiertas(medidor) - antes
    return {"conversaciones": n, "p95": round(p95(datos["respuestas"]), 2), "perdidas": datos["perdidas"],
            "errores": len(datos["errores"]), "clases": sorted(Counter(datos["errores"]).items()),
            "llegaron": len(datos["respuestas"]), "cpu_web": uso["web"],
            "cpu_worker": uso["worker"], "conexiones": abiertas, "por_mensaje": round(abiertas / (n * TURNOS), 2),
            "tramos": await _tramos(temporal, datos["workflows"], datos["web"])}


async def _corrida(ajustes: dict[str, str], base: str, temporal, tokens: list[str], medidor, carpeta: Path) -> list:
    puerto = _puerto_libre()
    entorno = entorno_minimo(
        base=base, temporal=temporal.service_client.config.target_host, puerto_web=puerto,
        ajustes={"UC_CARGA_LATENCIA_S": str(LATENCIA_MODELO_S), **ajustes})
    web = f"http://127.0.0.1:{puerto}"
    log_web, log_worker = carpeta / f"web-{puerto}.log", carpeta / f"worker-{puerto}.log"
    with _proceso("serve.py", entorno, log_web) as p_web, \
            _proceso(str(_AQUI / "lanzar_worker.py"), entorno, log_worker) as p_worker:
        procesos = {"web": (p_web, log_web), "worker": (p_worker, log_worker)}
        await _esperar_arranque(procesos, web)
        calentamiento = {"respuestas": [], "web": [], "workflows": set(), "errores": [], "perdidas": 0}
        async with httpx.AsyncClient(base_url=web, timeout=ESPERA_MAXIMA_S, trust_env=False) as cliente:
            await _conversacion(cliente, tokens[0], f"calentar-{puerto}", 0, calentamiento, 1)
        assert calentamiento["respuestas"], f"no llegó ni la respuesta de prueba:\n{log_worker.read_text()[-3000:]}"

        escalones, pasados = [], 0
        for n in ESCALONES:
            escalon = await _escalon(n, web, tokens, temporal, procesos, medidor)
            escalones.append(escalon)
            print(f"    {n}: p95 {escalon['p95']} s, perdidas {escalon['perdidas']}", flush=True)
            pasados = pasados + 1 if aguanta([escalon]) == 0 else 0
            if pasados == 2:
                break
    assert any(e["llegaron"] for e in escalones), "no llegó ninguna respuesta"
    return escalones


def _la_peor(corridas: list[list[dict]]) -> list[dict]:
    """Escalón por escalón, la repetición peor (más perdidas; a igualdad, p95 más alto)."""
    peores = []
    for n in ESCALONES:
        de_n = [e for c in corridas for e in c if e["conversaciones"] == n]
        if de_n:
            peores.append(max(de_n, key=lambda e: (e["perdidas"], e["p95"])))
    return peores


def _informe(nombre: str, escalones: list[dict]) -> str:
    lineas = [f"\n### {nombre}",
              "| Conversaciones | p95 (s) | Perdidas | Errores | CPU web % | CPU worker % | Conexiones abiertas | Por mensaje |",
              "|---|---|---|---|---|---|---|---|"]
    for e in escalones:
        lineas.append(f"| {e['conversaciones']} | {e['p95']} | {e['perdidas']} | {e['errores']} | {e['cpu_web']} "
                      f"| {e['cpu_worker']} | {e['conexiones']} | {e['por_mensaje']} |")
    hasta = aguanta(escalones)
    errores = [f"{e['conversaciones']}: {clase} ×{n}" for e in escalones for clase, n in e["clases"]]
    if errores:
        lineas.append("errores: " + "; ".join(errores))
    lineas.append(f"aguanta {hasta}")
    roto = next((e for e in escalones if e["conversaciones"] > hasta), None)
    if roto is None:
        lineas.append(f"cede primero nada hasta {ESCALONES[-1]}")
    else:
        base = escalones[0]["tramos"]
        tramo = que_cede(base, roto["tramos"])
        lineas.append(f"cede primero {tramo} (p95 {base.get(tramo, 0.0)} s en {escalones[0]['conversaciones']} "
                      f"→ {roto['tramos'][tramo]} s en {roto['conversaciones']})")
        lineas.append("tramos p95 (s), primero → roto: " + "; ".join(
            f"{t} {base.get(t, 0.0)}→{v}" for t, v in sorted(roto["tramos"].items())))
    return "\n".join(lineas)


def _crear_cuentas(base: str, secreto: str) -> list[str]:
    conn = psycopg2.connect(base)
    conn.autocommit = True
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM uc_factory.tenants")
        if cur.fetchone()[0]:
            raise NoEsLocal("uc_factory.tenants no está vacía: DATABASE_URL puede ser una base real, no corro la carga")
        tokens = []
        for i in range(max(ESCALONES)):
            sub, cliente = str(uuid.uuid4()), str(uuid.uuid4())
            cur.execute("INSERT INTO uc_factory.tenants (auth_user_id, cliente_id, email, composio_user_id) "
                        "VALUES (%s,%s,%s,%s)", (sub, cliente, f"c{i}@carga.invalid", cliente))
            tokens.append(jwt.encode({"sub": sub, "aud": "authenticated", "exp": int(time.time()) + 7200},
                                     secreto, algorithm="HS256"))
    conn.close()
    return tokens


@pytest.mark.asyncio
async def test_carga(tmp_path):
    base = exigir_base_local(os.environ.get("DATABASE_URL"))
    puerto_temporal = _puerto_libre()
    secreto = entorno_minimo(base=base, temporal=f"127.0.0.1:{puerto_temporal}", puerto_web=0,
                             ajustes={})["SUPABASE_JWT_SECRET"]
    tokens = _crear_cuentas(base, secreto)
    medidor = psycopg2.connect(base)
    medidor.autocommit = True
    memoria = os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE") / 2**30
    informes = [f"núcleos {os.cpu_count()}, memoria {memoria:.0f} GB"]
    async with await WorkflowEnvironment.start_local(ip="127.0.0.1", port=puerto_temporal) as env:
        exigir_local("TEMPORAL_TARGET", env.client.service_client.config.target_host)
        for nombre, ajustes in CONFIGURACIONES.items():
            corridas = []
            for repeticion in range(REPETICIONES):
                print(f"\n== {nombre}, repetición {repeticion + 1}", flush=True)
                corridas.append(await _corrida(ajustes, base, env.client, tokens, medidor, tmp_path))
                print(_informe(f"{nombre}, repetición {repeticion + 1}", corridas[-1]), flush=True)
            peor = _la_peor(corridas)
            assert aguanta(peor[:1]), f"{nombre}: el primer escalón ya no contesta a tiempo"
            informes.append(_informe(f"{nombre} (la peor de {REPETICIONES})", peor))
    medidor.close()
    print("\n======== RESULTADO ========")
    print("\n".join(informes), flush=True)
