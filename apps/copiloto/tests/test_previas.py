"""`deploy/copiloto/previas_remoto.py`: cada condición en SI, NO y NO SE PUDO, el veredicto, y que sólo lee.

La base y Temporal son de verdad (los efímeros de la suite); pip es un doble."""
import asyncio
import hashlib
import importlib.util
import os
import re
import threading
import time
import uuid
from contextlib import closing
from datetime import timedelta
from pathlib import Path

import pytest
from temporalio import workflow
from temporalio.client import WorkflowHandle
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import UnsandboxedWorkflowRunner, Worker

RAIZ = Path(__file__).resolve().parents[3]
_spec = importlib.util.spec_from_file_location("previas_remoto", RAIZ / "deploy/copiloto/previas_remoto.py")
m = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(m)

con_base = pytest.mark.skipif(not os.environ.get("DATABASE_URL"), reason="requiere Postgres")

SIN_TEMPORAL = "127.0.0.1:1"
SIN_BASE = "postgresql://nadie:x@127.0.0.1:1/nada"
CORREO, SECRETO = "persona-sembrada@ejemplo.test", "clave-sembrada-XYZ123"
SEMBRADOS = (CORREO, SECRETO)


def funcion(ident):
    return next(c[3] for c in m.CONTROLES if c[0] == ident)


class Mundo:
    """Una PC y un servidor de mentira: carpetas, configuración y los datos que mide previas.sh."""

    def __init__(self, raiz: Path):
        self.dir = raiz
        for sub in ("etc", "venv/bin", "repo", "copias"):
            (raiz / sub).mkdir(parents=True)
        self.env = {"DATABASE_URL": os.environ.get("DATABASE_URL", SIN_BASE), "TEMPORAL_TARGET": SIN_TEMPORAL,
                    "OPENROUTER_API_KEY": SECRETO, "MP_REDIRECT_URI": f"https://mp.ejemplo.test/mp/callback?k={SECRETO}",
                    "COPILOTO_PUBLIC_URL": "https://web.ejemplo.test", "OPERADOR": CORREO}
        self.escribir_env()
        self.pip()
        self.ctx = m.argumentos(["publicar", "--repo", str(raiz / "repo"), "--env-dir", str(raiz / "etc"),
                                 "--venv", str(raiz / "venv"), "--copia-dir", str(raiz / "copias"),
                                 "--disco-min-gb", "0", "--web-host", "web.ejemplo.test", "--tiempo", "40",
                                 "--sha", "a" * 40, "--main", "a" * 40, "--sucios", "0", "--env-e2e", "si",
                                 "--jobs", ",".join(f"{j}=success" for j in m.PRUEBAS)])

    def escribir_env(self, **cambios):
        self.env.update(cambios)
        texto = "".join(f"{k}={v}\n" for k, v in self.env.items() if v is not None)
        (self.dir / "etc/copiloto.env").write_text(texto)
        for nombre in ("fusion-pg.env", "fusion-supabase.env"):
            (self.dir / "etc" / nombre).write_text("# vacío\n")

    def pip(self, dry="exit 0", check="exit 0", freeze="echo paquete==1.0"):
        python = self.dir / "venv/bin/python"
        python.write_text(f'#!/usr/bin/env bash\n[[ " $* " == *" -B "* ]] || exit 9\n'
                          f'case "$*" in\n *--dry-run*) {dry};;\n *"pip check"*) {check};;\n'
                          f' *freeze*) {freeze};;\n *) exit 9;;\nesac\n')
        python.chmod(0o755)

    def medir(self, ident):
        return m.medir(funcion(ident), self.ctx)


@pytest.fixture
def mundo(tmp_path):
    return Mundo(tmp_path)


def test_lo_sembrado_no_sale_en_ningun_detalle(mundo):
    mundo.escribir_env(COPILOTO_LLM_ROUTER_URL=f"https://{SECRETO}.ejemplo.test/v1", STT_PRIMARIO=CORREO)
    lineas = []
    m.correr_controles(mundo.ctx, "publicar", lineas.append)
    assert not [s for s in SEMBRADOS if s.lower() in "\n".join(lineas).lower()]
    assert mundo.medir("proveedores") == ("NO", "fuera de lo nombrado: COPILOTO_LLM_ROUTER_URL, STT_PRIMARIO")


# ------------------------------------------------------------- sin base ni Temporal

def test_arbol(mundo):
    assert mundo.medir("arbol")[0] == "SI"
    mundo.ctx.sucios = "2"
    assert mundo.medir("arbol")[0] == "NO"
    mundo.ctx.sucios, mundo.ctx.main = "0", "b" * 40
    assert mundo.medir("arbol")[0] == "NO"
    mundo.ctx.main = "?"
    assert mundo.medir("arbol")[0] == "NO SE PUDO"


def test_pruebas(mundo):
    assert mundo.medir("pruebas") == ("SI", "6 de 6 en verde")
    mundo.ctx.jobs = "backend=failure,core=success,web=success,mobile=success,lint=success"
    assert mundo.medir("pruebas") == ("NO", "4 de 6 en verde; faltan: backend, drift")
    mundo.ctx.jobs = "ninguna"
    assert mundo.medir("pruebas")[0] == "NO"
    mundo.ctx.jobs = "?"
    assert mundo.medir("pruebas")[0] == "NO SE PUDO"


def test_copia(mundo):
    assert mundo.medir("copia") == ("NO", "0 copias")
    copia = mundo.dir / "copias/a.dump"
    copia.write_bytes(b"PGDMP...")
    assert mundo.medir("copia") == ("SI", "la última tiene 0 h; formato de pg_dump: sí")
    os.utime(copia, (time.time() - 25 * 3600,) * 2)
    assert mundo.medir("copia")[0] == "NO"
    # con fecha anterior explícita: dos archivos escritos seguidos pueden quedar con el mismo mtime
    os.utime(copia, (time.time() - 60,) * 2)
    for contenido in (b"", b"no es un dump"):
        (mundo.dir / "copias/b.dump").write_bytes(contenido)  # la más nueva
        assert mundo.medir("copia") == ("NO", "la última tiene 0 h; formato de pg_dump: no")
    mundo.ctx.copia_dir = str(copia)  # no es una carpeta
    assert mundo.medir("copia")[0] == "NO SE PUDO"


def test_dependencias(mundo):
    assert mundo.medir("dependencias")[0] == "SI"
    mundo.pip(dry="echo 'Would install a-1 b-2'")
    assert mundo.medir("dependencias") == ("SI", "cambiarían: 2; sin versión reponible: 0")
    mundo.pip(freeze="echo 'a @ file:///x'")
    assert mundo.medir("dependencias")[0] == "NO"
    mundo.pip(dry="exit 1")
    assert mundo.medir("dependencias")[0] == "NO"
    mundo.ctx.venv = str(mundo.dir / "no-esta")
    assert mundo.medir("dependencias")[0] == "NO SE PUDO"


def test_pip_check(mundo):
    assert mundo.medir("pip-check")[0] == "SI"
    mundo.pip(check="echo 'a 1 requires b, which is not installed.'; exit 1")
    assert mundo.medir("pip-check") == ("NO", "requisitos rotos: 1")
    mundo.pip(check="echo 'No module named pip' >&2; exit 1")
    assert mundo.medir("pip-check")[0] == "NO SE PUDO"


def test_proveedores(mundo):
    assert mundo.medir("proveedores")[0] == "SI"
    mundo.escribir_env(COPILOTO_LLM_ROUTER_URL="https://api.groq.com/openai/v1/chat/completions", STT_PRIMARIO="groq")
    assert mundo.medir("proveedores")[0] == "SI"
    mundo.escribir_env(COPILOTO_LLM_ROUTER_KEY_ENV="OTRA_API_KEY")
    assert mundo.medir("proveedores")[0] == "NO"
    (mundo.dir / "etc/copiloto.env").unlink()
    assert mundo.medir("proveedores")[0] == "NO SE PUDO"


def test_vuelta_mp(mundo):
    assert mundo.medir("vuelta-mp") == ("SI", "sitios distintos")
    mundo.escribir_env(MP_REDIRECT_URI="https://web.ejemplo.test/mp/callback")
    assert mundo.medir("vuelta-mp") == ("NO", "es el mismo sitio")
    mundo.ctx.web_host = "web.ejemplo.test,copiloto.ejemplo.test"
    mundo.escribir_env(MP_REDIRECT_URI="https://copiloto.ejemplo.test/callback")
    assert mundo.medir("vuelta-mp") == ("NO", "es el mismo sitio")
    del mundo.env["MP_REDIRECT_URI"]
    mundo.escribir_env()
    assert mundo.medir("vuelta-mp")[0] == "NO SE PUDO"


def test_disco(mundo):
    assert mundo.medir("disco")[0] == "SI"
    mundo.ctx.disco_min_gb = 10 ** 9
    assert mundo.medir("disco")[0] == "NO"
    mundo.ctx.repo = str(mundo.dir / "no-esta")
    assert mundo.medir("disco")[0] == "NO SE PUDO"


def test_smoke_mp(mundo):
    assert mundo.medir("smoke-mp")[0] == "NO"
    archivo = mundo.dir / "etc/smoke.env"
    archivo.write_text(f"SMOKE_MP_ACCESS_TOKEN={SECRETO}\n")
    assert mundo.medir("smoke-mp") == ("SI", "SMOKE_MP_ACCESS_TOKEN: está")
    archivo.unlink()
    archivo.mkdir()
    assert mundo.medir("smoke-mp")[0] == "NO SE PUDO"


def test_env_e2e(mundo):
    assert mundo.medir("env-e2e") == ("SI", "está")
    mundo.ctx.env_e2e = "no"
    assert mundo.medir("env-e2e") == ("NO", "no está")
    mundo.ctx.env_e2e = "?"
    assert mundo.medir("env-e2e")[0] == "NO SE PUDO"


# ------------------------------------------------------------- veredicto

def registro(monkeypatch, *funciones):
    monkeypatch.setattr(m, "CONTROLES", [(f"c{i}", "texto", ("publicar",), f) for i, f in enumerate(funciones)])


def revienta(_ctx):
    raise RuntimeError(SECRETO)


@pytest.mark.parametrize("estados,codigo", [(["SI", "SI"], 0), (["SI", "NO"], 1), (["NO SE PUDO", "NO"], 1),
                                            (["SI", "NO SE PUDO"], 3), ([], 3)])
def test_salidas(mundo, monkeypatch, estados, codigo):
    registro(monkeypatch, *[lambda _c, e=e: (e, "x") for e in estados])
    lineas = []
    assert m.correr_controles(mundo.ctx, "publicar", lineas.append) == codigo
    assert f"de {len(estados)} en SI" in lineas[-1]
    assert re.search(r" · sha a{7} · \d\d:\d\d ", lineas[-1])


def test_uno_que_levanta_o_se_cuelga_no_tapa_a_los_demas(mundo, monkeypatch):
    mundo.ctx.tiempo = 0.2
    registro(monkeypatch, revienta, lambda _c: time.sleep(5), lambda _c: ("SI", "x"))
    lineas = []
    assert m.correr_controles(mundo.ctx, "publicar", lineas.append) == 3
    assert [l.split("]")[0] for l in lineas[:3]] == ["[NO SE PUDO", "[NO SE PUDO", "[SI"]
    assert lineas[0].endswith("RuntimeError") and SECRETO not in "".join(lineas)


def test_mal_uso():
    with pytest.raises(SystemExit) as salida:
        m.argumentos(["otra-cosa"])
    assert salida.value.code == 2


# ------------------------------------------------------------- base

@con_base
def test_la_sesion_no_escribe(mundo):
    import psycopg2

    with closing(m.base(mundo.ctx)) as conn:
        with pytest.raises(psycopg2.errors.ReadOnlySqlTransaction), conn.cursor() as cur:
            cur.execute("DELETE FROM uc_factory.tenants WHERE false")


@con_base
def test_conexiones(mundo):
    import psycopg2

    mundo.escribir_env(COPILOTO_DB_POOL_MIN="1")
    assert mundo.medir("conexiones")[0] == "SI"
    libres = int(mundo.medir("conexiones")[1].split(";")[0].split()[-1])
    vivas = [psycopg2.connect(os.environ["DATABASE_URL"]) for _ in range(6)]
    try:
        # de las propias se cuentan como mucho las que piden los programas
        assert mundo.medir("conexiones")[1].endswith("se liberan al reiniciar: 3; necesarios: 3")
        mundo.escribir_env(COPILOTO_DB_POOL_MIN=str(libres // 3))   # sólo entra contando las que se liberan
        assert mundo.medir("conexiones")[0] == "SI"
    finally:
        for v in vivas:
            v.close()
    mundo.escribir_env(COPILOTO_DB_POOL_MIN="100000")
    estado, detalle = mundo.medir("conexiones")
    assert estado == "NO" and detalle.endswith("necesarios: 300000")
    mundo.escribir_env(DATABASE_URL=SIN_BASE)
    assert mundo.medir("conexiones")[0] == "NO SE PUDO"


def test_el_default_del_pool_sale_del_codigo(mundo):
    assert [m.minimo_del_pool(mundo.ctx, p, {}) for p in m.PROGRAMAS] == [10, 10, 10]


# ------------------------------------------------------------- Temporal

class _Espera:
    def __init__(self):
        self.valor = ""

    async def _correr(self, valor):
        """`actividad:<nombre>` deja esa activity pendiente: nadie atiende su cola."""
        self.valor = valor
        if valor.startswith("actividad:"):
            await workflow.execute_activity(valor.split(":")[1], task_queue="sin-worker",
                                            schedule_to_close_timeout=timedelta(hours=1))
        await workflow.wait_condition(lambda: False)


@workflow.defn(name="FacturaWorkflow")
class _Factura(_Espera):
    @workflow.run
    async def run(self, valor: str):
        await self._correr(valor)

    @workflow.query
    def estado(self) -> dict:
        return {"estado": self.valor}


@workflow.defn(name="AnulacionWorkflow")
class _Anulacion(_Espera):
    @workflow.run
    async def run(self, valor: str):
        await self._correr(valor)

    @workflow.query
    def estado(self) -> dict:
        return {"paso": self.valor}


class Temporal:
    def __init__(self):
        self.loop = asyncio.new_event_loop()
        threading.Thread(target=self.loop.run_forever, daemon=True).start()
        self.env = self.correr(WorkflowEnvironment.start_local())
        self.worker = Worker(self.env.client, task_queue="q", workflows=[_Factura, _Anulacion],
                             workflow_runner=UnsandboxedWorkflowRunner())
        self.tarea = asyncio.run_coroutine_threadsafe(self.worker.run(), self.loop)
        self.destino = self.env.client.service_client.config.target_host

    def correr(self, coro):
        return asyncio.run_coroutine_threadsafe(coro, self.loop).result(90)

    def abrir(self, clase, valor, cola="q"):
        """Lo abre y espera a que las listas y la consulta lo vean."""
        ident = f"{clase.__name__}-{uuid.uuid4()}"

        async def abrir():
            handle = await self.env.client.start_workflow(clase.run, valor, id=ident, task_queue=cola)
            for _ in range(100):
                visto = [f async for f in self.env.client.list_workflows(f"WorkflowId='{ident}'")]
                if visto:
                    break
                await asyncio.sleep(0.1)
            if cola == "q":
                await handle.query("estado", rpc_timeout=timedelta(seconds=20))
            return handle

        return self.correr(abrir())

    def historias(self):
        async def leer():
            salida = {}
            async for f in self.env.client.list_workflows():
                h = await self.env.client.get_workflow_handle(f.id, run_id=f.run_id).describe()
                salida[f.id] = (h.status.name, h.history_length)
            return salida

        return self.correr(leer())

    def apagar(self):
        """Sin worker: las consultas dejan de tener respuesta."""
        self.correr(self.worker.shutdown())

    def cerrar(self):
        self.apagar()
        self.correr(self.env.shutdown())
        self.loop.call_soon_threadsafe(self.loop.stop)


@pytest.fixture
def temporal(mundo):
    servidor = Temporal()
    mundo.escribir_env(TEMPORAL_TARGET=servidor.destino)
    yield servidor
    servidor.cerrar()


def test_sin_temporal_no_se_pudo(mundo):
    assert mundo.medir("emitiendo")[0] == "NO SE PUDO"


def test_emitiendo(mundo, temporal):
    temporal.abrir(_Factura, "esperando_confirmacion")
    temporal.abrir(_Anulacion, "esperando_confirmacion")
    assert mundo.medir("emitiendo") == ("SI", "emitiendo: 0; abiertos: 2; sin respuesta: 0")
    temporal.abrir(_Factura, "x", cola="sin-worker")
    assert mundo.medir("emitiendo") == ("NO SE PUDO", "emitiendo: 0; abiertos: 3; sin respuesta: 1")
    temporal.abrir(_Factura, "emitiendo")
    temporal.abrir(_Anulacion, "emitiendo_nota_credito")
    assert mundo.medir("emitiendo") == ("NO", "emitiendo: 2; abiertos: 5; sin respuesta: 1")


@pytest.mark.parametrize("clase,valor,estado,emitiendo", [
    (_Factura, "esperando_confirmacion", "SI", 0),
    (_Factura, "actividad:generar_pdf_comprobante", "SI", 0),   # la factura ya salió de «emitiendo»
    (_Factura, "actividad:reservar_numero_comprobante", "NO", 1),
    (_Factura, "actividad:emitir_comprobante", "NO", 1),
    (_Factura, "actividad:buscar_emision_registrada", "NO", 1),
    (_Anulacion, "esperando_confirmacion", "SI", 0),
    (_Anulacion, "actividad:emitir_comprobante", "NO", 1),
    (_Anulacion, "actividad:generar_pdf_comprobante", "NO", 1),
    (_Anulacion, "actividad:marcar_comprobante_anulado", "NO", 1),
])
def test_emitiendo_sin_respuesta_a_la_consulta(mundo, temporal, clase, valor, estado, emitiendo):
    temporal.abrir(clase, valor)
    temporal.apagar()
    assert mundo.medir("emitiendo") == (estado, f"emitiendo: {emitiendo}; abiertos: 1; sin respuesta: 0")


def test_emitiendo_sin_consulta_ni_descripcion(mundo, temporal, monkeypatch):
    async def falla(*_a, **_k):
        raise RuntimeError("sembrado")

    temporal.abrir(_Factura, "esperando_confirmacion")
    monkeypatch.setattr(WorkflowHandle, "query", falla)
    monkeypatch.setattr(WorkflowHandle, "describe", falla)
    assert mundo.medir("emitiendo") == ("NO SE PUDO", "emitiendo: 0; abiertos: 1; sin respuesta: 1")


@con_base
def test_una_corrida_entera_no_escribe(mundo, temporal):
    temporal.abrir(_Factura, "esperando_confirmacion")
    (mundo.dir / "copias/a.dump").write_bytes(b"PGDMP...")

    def foto():
        return ({str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in mundo.dir.rglob("*") if p.is_file()},
                temporal.historias())

    antes = foto()
    lineas = []
    for modo in ("publicar", "volver"):
        m.correr_controles(mundo.ctx, modo, lineas.append)
    assert foto() == antes
    assert not [s for s in SEMBRADOS if s in "\n".join(lineas)]
    assert [l for l in lineas if "[NO SE PUDO]" in l] == []


# ------------------------------------------------------------- lo que se da por cierto del resto del repo

def test_los_nombres_que_consulta_son_los_del_codigo():
    from afip_anulacion_workflow import AnulacionWorkflow
    from afip_factura_workflow import FacturaWorkflow
    from afip_rules import EstadoFactura

    assert FacturaWorkflow.__name__ == "FacturaWorkflow" and AnulacionWorkflow.__name__ == "AnulacionWorkflow"
    assert EstadoFactura.EMITIENDO.value == "emitiendo"
    factura = (RAIZ / "apps/copiloto/afip_factura_workflow.py").read_text()
    anulacion = (RAIZ / "apps/copiloto/afip_anulacion_workflow.py").read_text()
    # Las actividades del tramo «emitiendo» de cada flujo, desde que entra hasta que sale.
    tramos = {
        "FacturaWorkflow":
            factura.split("self._estado = EstadoFactura.EMITIENDO\n")[1].split("self._resultado = emision")[0],
        "AnulacionWorkflow":
            anulacion.split('self._paso = "emitiendo_nota_credito"')[1].split('self._paso = "anulada"')[0],
    }
    assert {flujo: set(re.findall(r'execute_activity\(\s*"(\w+)"', t)) for flujo, t in tramos.items()} == {
        flujo: set(actividades) for flujo, actividades in m.EMITEN.items()}
    pruebas = (RAIZ / ".github/workflows/tests.yml").read_text().split("\njobs:\n")[1]
    assert set(re.findall(r"^  (\w+):$", pruebas, re.M)) == set(m.PRUEBAS)
