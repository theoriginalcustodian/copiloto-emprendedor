"""Gate genérico de replay-safety para TODO workflow de Temporal del repo (D4, deuda 2026-08-12).

Por qué esto además de los tests ad-hoc por-patch (`test_afip_factura_replay.py`,
`../../motor/backend/agent/test_narra_guardrail_retiro_replay.py`): esos protegen la ejecución en
vuelo que el AUTOR DEL PATCH tuvo en mente al escribirlos -- exigen que alguien ya supiera que hacía
falta un `workflow.patched(...)` y se acordara de agregar el test. Este archivo protege lo contrario:
un cambio de Command sequence en un workflow SIN `patched()`, hecho por alguien que no sabía que había
ejecuciones reales en vuelo. La cobertura acá NO es opcional ni se puede saltear en silencio --
`test_todo_workflow_de_produccion_tiene_fixture_o_esta_en_la_allowlist_con_motivo` escanea el repo por
`@workflow.defn` y falla si aparece un workflow nuevo que nadie clasificó todavía. Es la misma
protección que le faltó al CI hasta el 2026-08-06 (ADR-001 §2: una lista de archivos hardcodeada que
se desactualizó en silencio) aplicada acá para no repetir el mismo agujero con workflows.

La cobertura es la que declaran `FIXTURES` y `SIN_FIXTURE_TODAVIA`; cada excepción lleva su motivo
(decisión visible, no olvido). Un workflow que espera algo (`wait_condition`) no puede estar
exceptuado: se calcula del código, no del texto del motivo. Ver
`docs/copiloto-emprendedor/adr/2026-08-13_ADR-003_gate-de-replay-para-workflows-sin-patch.md`.

Limitación honesta (documentada también en el ADR): un replay sólo detecta divergencia en el TRAMO
de historia que el fixture ejercitó. Un cambio en una rama que ningún fixture guardado atraviesa
(un tool nuevo, un branch de error que las 2 conversaciones capturadas no tomaron) no se detecta acá.
Esto reduce falsos positivos de un patch bien hecho, pero también implica falsos negativos reales --
no es cobertura exhaustiva, es una red con agujeros conocidos y documentados.

Otro agujero, medido en la anulación y en la factura: un temporizador agregado al lado de una espera
sin `patched` no lo detecta ninguna historia guardada.
"""
from __future__ import annotations

import ast
import json
import re
import uuid
from importlib import import_module
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]

# --- manifest: fixture (relativo a REPO_ROOT) -> (módulo de import, nombre de la clase) -----------
# El import es lazy (adentro del test), pero el mapeo vive acá porque ES el contrato: qué fixture
# verifica qué workflow.
FIXTURES: dict[str, tuple[str, str]] = {
    "apps/copiloto/tests/fixtures/history_factura_en_vuelo.json": (
        "afip_factura_workflow", "FacturaWorkflow"),
    # BL-B2: history de una ejecución con el código PREVIO a `ventana-de-vida-borrador` que ya PASÓ el
    # `wait_condition` (confirmada y emitida). La fixture anterior termina EN la espera, así que no
    # distingue un timer nuevo sin `patched` (el StartTimer cae después del último evento).
    "apps/copiloto/tests/fixtures/history_factura_confirmada_sin_ventana.json": (
        "afip_factura_workflow", "FacturaWorkflow"),
    # E1.58: cerrada en `rechazada` porque la emisión falló en sus tres intentos, sin la búsqueda en el libro.
    "apps/copiloto/tests/fixtures/history_factura_emision_fallida.json": (
        "afip_factura_workflow", "FacturaWorkflow"),
    # E1.105: confirmada y entregada con un DNI de tres cifras, con la regla anterior a `documento-del-receptor`.
    "apps/copiloto/tests/fixtures/history_factura_dni_corto_confirmada.json": (
        "afip_factura_workflow", "FacturaWorkflow"),
    # E1.122: la misma factura con la marca `documento-del-receptor` puesta. Si se mueve o se saca, diverge.
    "apps/copiloto/tests/fixtures/history_factura_documento_estricto.json": (
        "afip_factura_workflow", "FacturaWorkflow"),
    # E1.118: frenada por una factura igual, con el «sí» y emitida. Sin marca de `patched`.
    "apps/copiloto/tests/fixtures/history_factura_repetida_frenada.json": (
        "afip_factura_workflow", "FacturaWorkflow"),
    # E1.123: borrador abierto que nació con su contenido en el arranque (presupuesto).
    "apps/copiloto/tests/fixtures/history_factura_de_presupuesto.json": (
        "afip_factura_workflow", "FacturaWorkflow"),
    # E1.172: cerrada en `rechazada` porque ARCA no atendió al pedir el número. Sin `seguir-si-arca-no-atiende`.
    "apps/copiloto/tests/fixtures/history_factura_arca_no_atiende.json": (
        "afip_factura_workflow", "FacturaWorkflow"),
    # E1.180: confirmada y entregada antes de que el ambiente se comparara. Sin la marca `salir-en-el-ambiente-confirmado`.
    "apps/copiloto/tests/fixtures/history_factura_antes_del_ambiente.json": (
        "afip_factura_workflow", "FacturaWorkflow"),
    # E1.180: la cuenta cambió de ambiente con la factura abierta: aviso, segunda confirmación y entregada. Con la marca.
    "apps/copiloto/tests/fixtures/history_factura_otro_ambiente.json": (
        "afip_factura_workflow", "FacturaWorkflow"),
    # E1.178: no salió porque ARCA no atendía y quedó esperando; grabada antes de `VENTANA_SIN_SALIR` y `vence`.
    "apps/copiloto/tests/fixtures/history_factura_pendiente_antes.json": (
        "afip_factura_workflow", "FacturaWorkflow"),
    # E1.178: la misma, confirmada de nuevo y entregada (cerrada tras el corte), con el código anterior.
    "apps/copiloto/tests/fixtures/history_factura_corte_antes.json": (
        "afip_factura_workflow", "FacturaWorkflow"),
    "motor/backend/agent/fixtures/history_conv_en_vuelo_con_narra_guardrail.json": (
        "backend.agent.conversation_workflow", "ConversationWorkflow"),
    # H-A3-4 (Ola 3): history que atraviesa la rama del CONFIRM-REENTRY cuando la conexión se cae
    # ENTRE el confirm y la ejecución (`gate_card` extraída ahí, patch `gate-card-sobrevive-confirm`)
    # -- las otras 2 fixtures de ConversationWorkflow no pasan por esta rama.
    "motor/backend/agent/fixtures/history_gate_card_sobrevive_confirm.json": (
        "backend.agent.conversation_workflow", "ConversationWorkflow"),
    # E1.176: altas grabadas con el código anterior, sin la marca `insistir-al-comprobar`.
    "apps/copiloto/tests/fixtures/history_alta_habilitada.json": (
        "afip_onboarding_workflow", "AfipOnboardingWorkflow"),
    "apps/copiloto/tests/fixtures/history_alta_fallida.json": (
        "afip_onboarding_workflow", "AfipOnboardingWorkflow"),
    # E1.176: la verificación falló en sus tres intentos. Sin la marca, el código nuevo pondría un temporizador.
    "apps/copiloto/tests/fixtures/history_alta_verificacion_rota.json": (
        "afip_onboarding_workflow", "AfipOnboardingWorkflow"),
    # E1.29: anulación completa (espera, confirmación, NC, marcado y PDF).
    "apps/copiloto/tests/fixtures/history_anulacion_confirmada.json": (
        "afip_anulacion_workflow", "AnulacionWorkflow"),
}

# Workflows de producción sin fixture todavía. Decisión visible (D4, 2026-08-13), no un olvido.
# Sacar una entrada de acá exige agregar su fixture a FIXTURES en el MISMO cambio -- si no, el test
# de abajo la vuelve a marcar como sin clasificar.
SIN_FIXTURE_TODAVIA: dict[str, str] = {
    "AutosanacionWorkflow": "global, sin HITL ni ramas por tool-call -- superficie chica",
    "GrafoBarridoWorkflow": "E1.24b: una corrida trabada se corta sola en 6 horas y la siguiente retoma "
        "desde los cursores",
    "GrafoSyncWorkflow": "idempotente por diseño (BETA-G0); una corrida trabada se corta sola en 10 "
        "minutos (tope del barrido) y la siguiente sigue desde el cursor",
    "MiDiaDetectorWorkflow": "schedule read-only, sin mutación ni HITL",
    "SoporteFeedbackWorkflow": "volumen bajo, sin HITL",
    "MpRefreshWorkflow": "corto, sin HITL",
    "TenantErasureWorkflow": "SEC-D8: pasos idempotentes y reintentables en orden fijo, sin HITL ni ramas; "
        "una ejecución colgada por un patch roto se re-lanza con el mismo workflow_id (USE_EXISTING)",
}

_WORKFLOW_DIRS = ("apps/copiloto", "motor")
_DEFN_RE = re.compile(r"@workflow\.defn(?:\([^)]*\))?\s*\nclass\s+(\w+)")


def _workflows_declarados_en_el_repo() -> dict[str, Path]:
    """class_name -> archivo, para todo `@workflow.defn` bajo apps/copiloto/ y motor/ (producción;
    excluye tests/fixtures/__pycache__)."""
    hallados: dict[str, Path] = {}
    for base in _WORKFLOW_DIRS:
        raiz = REPO_ROOT / base
        for py in raiz.rglob("*.py"):
            partes = py.relative_to(raiz).parts
            if py.name.startswith("test_"):
                continue
            if any(p in ("tests", "fixtures", "__pycache__") for p in partes):
                continue
            texto = py.read_text(encoding="utf-8")
            for m in _DEFN_RE.finditer(texto):
                hallados[m.group(1)] = py
    return hallados


def _workflows_que_esperan(fuente: str) -> set[str]:
    """Clases `@workflow.defn` de `fuente` que llaman a `wait_condition` en alguno de sus métodos."""

    def es_defn(decorador: ast.expr) -> bool:
        if isinstance(decorador, ast.Call):
            decorador = decorador.func
        return ast.unparse(decorador) == "workflow.defn"

    def es_espera(nodo: ast.AST) -> bool:
        return isinstance(nodo, ast.Call) and ast.unparse(nodo.func) in (
            "workflow.wait_condition", "wait_condition")

    return {
        clase.name for clase in ast.walk(ast.parse(fuente))
        if isinstance(clase, ast.ClassDef)
        and any(es_defn(d) for d in clase.decorator_list)
        and any(es_espera(n) for n in ast.walk(clase))
    }


def test_un_workflow_que_espera_no_puede_estar_exceptuado():
    exceptuados_que_esperan = sorted(
        f"{clase} ({archivo.relative_to(REPO_ROOT)})"
        for archivo in set(_workflows_declarados_en_el_repo().values())
        for clase in _workflows_que_esperan(archivo.read_text(encoding="utf-8"))
        if clase in SIN_FIXTURE_TODAVIA
    )
    assert not exceptuados_que_esperan, (
        "Workflow(s) con `wait_condition` en SIN_FIXTURE_TODAVIA: "
        + ", ".join(exceptuados_que_esperan) + ". Una espera deja ejecuciones abiertas sin plazo "
        "conocido: agregá su historia a FIXTURES."
    )


def test_control_la_deteccion_de_esperas():
    fuente = """
from temporalio import workflow
from temporalio.workflow import wait_condition

@workflow.defn
class ConAtributo:
    async def run(self):
        await workflow.wait_condition(lambda: True)

@workflow.defn(name="otro")
class ConNombreImportado:
    async def run(self):
        await self._esperar()

    async def _esperar(self):
        await wait_condition(lambda: True)

@workflow.defn
class SoloLaNombra:
    \"\"\"No llama a workflow.wait_condition(...).\"\"\"
    async def run(self):
        pass  # wait_condition(lambda: True)

class SinDecorar:
    async def run(self):
        await workflow.wait_condition(lambda: True)
"""
    assert _workflows_que_esperan(fuente) == {"ConAtributo", "ConNombreImportado"}


def test_la_deteccion_de_esperas_mira_el_repo_de_verdad():
    esperan = {
        clase
        for archivo in set(_workflows_declarados_en_el_repo().values())
        for clase in _workflows_que_esperan(archivo.read_text(encoding="utf-8"))
    }
    assert {"AnulacionWorkflow", "FacturaWorkflow", "ConversationWorkflow"} <= esperan


def test_la_historia_de_la_anulacion_llega_hasta_el_final():
    ruta = REPO_ROOT / "apps/copiloto/tests/fixtures/history_anulacion_confirmada.json"
    eventos = json.loads(ruta.read_text(encoding="utf-8"))["events"]

    activities = {
        e["activityTaskScheduledEventAttributes"]["activityType"]["name"]
        for e in eventos if "activityTaskScheduledEventAttributes" in e
    }
    senales = [
        e["workflowExecutionSignaledEventAttributes"]["signalName"]
        for e in eventos if "workflowExecutionSignaledEventAttributes" in e
    ]
    assert activities == {
        "buscar_comprobante", "reservar_numero_comprobante", "emitir_comprobante",
        "marcar_comprobante_anulado", "generar_pdf_comprobante",
    }
    assert "confirmar" in senales
    assert eventos[-1]["eventType"] == "EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED"


def test_todo_workflow_de_produccion_tiene_fixture_o_esta_en_la_allowlist_con_motivo():
    cubiertos = {clase for _, clase in FIXTURES.values()}
    declarados = _workflows_declarados_en_el_repo()

    sin_clasificar = [
        f"{clase} ({archivo.relative_to(REPO_ROOT)})"
        for clase, archivo in declarados.items()
        if clase not in cubiertos and clase not in SIN_FIXTURE_TODAVIA
    ]
    assert not sin_clasificar, (
        "Workflow(s) de producción sin decisión de replay-gate: " + ", ".join(sin_clasificar) + ". "
        "Agregalo a FIXTURES (con un fixture real: `temporal workflow show --output json`) o a "
        "SIN_FIXTURE_TODAVIA con el motivo -- no lo dejes sin clasificar."
    )


def test_la_allowlist_no_tiene_entradas_huerfanas():
    """Si una clase de SIN_FIXTURE_TODAVIA ya no existe (se renombró o se borró), la entrada vieja
    queda tapando el hueco -- el test de arriba ya no la ve como "sin clasificar" pero la clase nueva
    (con otro nombre) sí lo está, y este test es el único que lo detecta."""
    declarados = set(_workflows_declarados_en_el_repo())
    huerfanas = sorted(c for c in SIN_FIXTURE_TODAVIA if c not in declarados)
    assert not huerfanas, (
        f"SIN_FIXTURE_TODAVIA tiene clases que ya no existen en el repo: {huerfanas} -- si se "
        "renombraron, borrá la entrada vieja (la clase nueva, si corresponde, la va a pedir el otro test)."
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("fixture_rel,destino", sorted(FIXTURES.items()))
async def test_el_replay_no_diverge_del_codigo_actual(fixture_rel, destino):
    from temporalio.client import WorkflowHistory
    from temporalio.worker import Replayer

    modulo, clase = destino
    historia = json.loads((REPO_ROOT / fixture_rel).read_text(encoding="utf-8"))
    workflow_cls = getattr(import_module(modulo), clase)

    replayer = Replayer(workflows=[workflow_cls])
    # Si el replay divergiera del history, esto levanta y el test falla -- no hay assert que agregar,
    # la ausencia de excepción ES la verificación (mismo patrón que los tests ad-hoc por-patch).
    await replayer.replay_workflow(WorkflowHistory.from_json(str(uuid.uuid4()), historia))
