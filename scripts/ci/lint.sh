#!/usr/bin/env bash
# Job "lint" de .github/workflows/tests.yml, portado tal cual (contrato CI-PROPIO, 2026-08-06).
# Sólo los ERRORES rompen (mismo criterio que tests.yml): los avisos no bloquean.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

cd "$ROOT"
# Clon superficial: las sesiones de Claude Code en la nube traen sólo los últimos 50 commits, y hay
# tests de coordinación que leen commits anteriores (medido 2026-12-22: `test-podador-censo-bases.sh`
# rojo por `52b5cd18` ausente). Se completa la historia ANTES de medir; si no se puede, aborta: un
# rojo por historia ausente se lee como un defecto del código.
if [ "$(git rev-parse --is-shallow-repository)" = "true" ]; then
  echo "── clon superficial: completando la historia ──"
  git fetch --quiet --unshallow origin || { echo "❌ no pude completar la historia: lint NO midió"; exit 1; }
fi
npm install --no-audit --no-fund
npx eslint packages/core/src apps/mobile/src apps/copiloto-web/src

# BL-B3: repo PÚBLICO — cero secretos y cero fuentes de marca con licencia (.otf) trackeadas (R-8).
# Fail-closed: si el escáner no puede correr, el job falla.
#
# ⚠️ ALCANCE REAL, y hasta el 2026-10-06 esta línea decía otra cosa: escanea **el ÁRBOL** (`--arbol`),
# NO la historia. Decía «cero secretos en TODA la historia», y el `Fail-closed:` reforzaba que la
# garantía estaba mecanizada ⇒ quien viniera a buscar si existe el gate de la historia lo encontraba
# acá y DEJABA DE BUSCAR. No existe: `--historia` no tiene NINGÚN llamador en `scripts/`, `.githooks/`
# ni `.github/` (medido el 2026-10-06 por dos sesiones con dos instrumentos). Hallazgo de auditoría,
# fila `LINTHISTORIA` — tercera aparición en el día de un productor que declara una protección que
# nadie provee, y la única de las tres que ningún consumidor tapaba.
#
# Lo que SÍ cubre la historia es incremental y vive en otro lado: el `pre-push` escanea el RANGO de
# commits que se pushea (modo `git`, `--refs-stdin`), así que cada commit se midió al entrar — con las
# reglas de ESE día. Quedan afuera: lo pusheado antes del hook, lo pusheado con `--no-verify`, y las
# reglas AGREGADAS después. Por eso correr `--historia` A MANO al agregar una regla no es ritual: es
# el único momento en que la historia se mide con la regla nueva (2026-10-06, al agregar las 5 formas
# reales: 2142 commits, 1 hallazgo, un fixture sintético en `b97ed322` no alcanzable desde `main`).
#
# 🔴 Y NO se arregla poniendo `--historia` acá: un hallazgo histórico no se corrige sin reescribir la
# historia, así que un `--historia` en el camino del PR deja rojo PERMANENTE sin acción posible, se
# desarma en dos días y se lleva puesto el `--arbol`, que sí sirve. Si se mecaniza, va fuera del
# camino del PR y con la pregunta contestada antes: ante un hallazgo histórico, ¿rewrite o
# rotar-y-declarar? Sin esa respuesta escrita es un rojo sin salida.
bash "$ROOT/scripts/secretos-check.sh" --arbol
if [ -n "$(git ls-files '*.otf')" ]; then
  echo "❌ hay .otf trackeados (fuentes con licencia en repo público):"; git ls-files '*.otf'; exit 1
fi

# BL-Q1: paridad testID (mobile) <-> data-testid (web). El escaneo es del script; sólo la
# excepción unilateral se declara a mano, con motivo y fecha (scripts/ci/testid-paridad-excepciones.json).
python3 "$ROOT/scripts/ci/testid_paridad.py" --root "$ROOT" --check

# PARID + LEGAL: paridad mobile<->web de "idemKey deriva de mensajeId" (IDEM-gasto-duplica-plata) +
# paridad de LEGAL_VERSION entre packages/core/src/legal.ts <-> apps/copiloto/tenant_legal_store.py
# <-> scripts/e2e_bl_o6_legal_aceptacion.py (BL-O6: un bump a medias deja a todo tester en 409
# permanente). El escaneo es del script; sólo una asimetría de PARID aceptada POR DISEÑO se declara
# a mano (scripts/ci/idemkey-paridad-excepciones.json) -- LEGAL no tiene excepciones, es igualdad
# estricta.
python3 "$ROOT/scripts/ci/idemkey_paridad.py" --root "$ROOT" --check

# ÍNDICE DE MEMORIA: una entrada sin línea en MEMORY.md/HISTORIA.md es INVISIBLE para toda sesión, y
# un índice pasado del techo se trunca sin dar síntoma. El único llamador era `seed-memory.sh:148`,
# que **avisa sin abortar** — o sea nada frenaba un merge con huérfanas. Costo medido el 2026-09-29:
# dos re-derivaciones de lecciones ya escritas en un solo turno, y lo que las cazó fue la salida del
# medidor, no el índice. Acá SÍ aborta: es el único momento en que frenar sirve.
#   ⚠️ El hermano `contar-veredictos.py` NO puede entrar así: su corpus vive en `coordinacion/`, que
#   está gitignoreado, así que en CI sólo se lo puede ejercitar contra fixtures — y eso ya ocurre,
#   `test-contar-veredictos-padron.sh` entra por el bucle de abajo. Su rojo en CI sería un
#   «no puedo ver mi sujeto», no un hallazgo.
python3 "$ROOT/scripts/medir-indice-memoria.py"

# Tests de los scripts de coordinación. Van en "lint" y no en "core" porque son bash puro: no
# necesitan DB, node ni el venv del VPS, y corren en segundos. Sin este bucle, `scripts/tests/`
# es letra muerta — un test que nadie ejecuta no es un control, es un archivo.
# El bucle y su DENOMINADOR viven en `scripts/ci/tests-coordinacion.sh`, y no acá, por un motivo
# que es el hallazgo mismo: para ejercitar el caso interesante del guard —el glob no matchea nada,
# que es como lint salía VERDE con cero controles corridos— hay que poder CORRERLO, y acá arriba
# están eslint, las dos paridades y el medidor del índice, que exigen npm y python. Un guard que
# sólo se alcanza atravesando cuatro pasos de entorno es un guard sin control positivo posible.
bash "$ROOT/scripts/ci/tests-coordinacion.sh"

# CONTROLES DE DEPLOY (2026-10-07, fila `CONTROLESDEPLOYSINGATE`, hallazgo de auditoría). Los 6
# controles locales de `deploy/copiloto/` —el import del smoke (`SMOKESTDIN`), el guard de /healthz
# post-restart (`CANARIOPOSTRESTART`), el build que no borra el dist vivo (`REDEPLOYMISMOSHA`), la
# rama de falla del gate de durabilidad (`DURABGATE`), el lector del set declarado
# (`MECLAVESRUNTIME`) y la convergencia de Caddy (`DEPLOYNOCONVERGE`)— tenían CERO invocadores en
# todo el árbol: seis cierres de este sprint apoyados en controles que ningún gate disparaba. Van
# acá y no en `backend` porque son bash+python puros (0 hits de ssh/scp: medido), corren en segundos
# y no necesitan DB ni venv del VPS. `fetch-depth: 0` del job ya está (lo exige
# `test_redeploy_mismo_sha.sh`, que compara contra `bf406abe` con `git show`).
#   ⚠️ Los dos controles `.py` NO entran acá y el motivo lo midió CI: `test_meclaves_check.py` es
#   estilo pytest y `test_caddy_converge.py` es `unittest` — los dos necesitan un runner que este job
#   no tiene (ni debe: `lint` es bash + python STDLIB). Van en la suite de `scripts/ci/backend.sh`,
#   donde pytest los ejecuta de verdad. Correr el primero como `python archivo.py` daba VERDE sin
#   ejecutar una sola aserción, que es peor que no correrlo.
bash "$ROOT/scripts/ci/tests-coordinacion.sh" "$ROOT/deploy/copiloto" 'test_*.sh' 'de deploy'

# DURABGATE (2026-10-08): `scripts/test-durabilidad-gate.sh` prueba las funciones bash de
# `deploy/copiloto/durabilidad-gate.sh` (activación, opt-out, resolución de `.env.e2e`) y tenía
# CERO invocadores -- vive SUELTO en `scripts/`, no en `scripts/tests/` (línea 70) ni en
# `deploy/copiloto/` (línea 86), así que ninguno de los dos bucles de arriba lo alcanza. Es el
# control que el DoD de `DURABGATE` pedía wireado al gate (sin esto, el fail-open del armado de
# durabilidad podía volver sin que ningún CI lo viera). Bash puro, sin red/ssh, corre en segundos.
bash "$ROOT/scripts/test-durabilidad-gate.sh"

# MAPEOSINGATE (2026-10-12). `scripts/evidencia/verificar-mapeo.py` y `armar-contratos.py` tenian
# CERO invocadores en todo el arbol: el mapeo del criterio 3 y sus 54 contratos podian divergir
# —una fila sin renglon, una marca `[ASSUMED_PENDING_VERIFY]` sin entrada en `BLOQUEADAS`, el doc
# editado a mano— y ningun gate lo veia. Son python STDLIB sin red ni DB, asi que entran en `lint`
# igual que los controles de deploy de arriba. El generador ya acepta destino por `argv[1]`
# (`armar-contratos.py:50`): se regenera a un temporal y se COMPARA, en vez de agregarle un
# `--check` que seria un segundo mecanismo para la misma pregunta.
python "$ROOT/scripts/evidencia/verificar-mapeo.py"
# CONTROLCIEGO (2026-10-12). El gate corre el verificador DOS veces, una por fixture, porque los
# dos controles positivos responden preguntas DISTINTAS y el segundo no tiene otro invocador: sin
# esta linea el fixture ciego seria un artefacto sin dueno. El original acredita las 5 filas
# historicas; el ciego acredita 5 filas resueltas por quien NO habia visto el mapeo, commiteadas en
# su propio commit ANTES de la primera corrida (8606def6) — el orden que el original no puede
# exhibir, porque ahi fixture e instrumento nacieron juntos (1fb170cd).
_ciego="$ROOT/scripts/evidencia/fixtures/mapeo-control-positivo-ciego.tsv"
if ! COPILOTO_CONTROL_POSITIVO="$_ciego" python "$ROOT/scripts/evidencia/verificar-mapeo.py" >/dev/null; then
  echo "❌ el control positivo CIEGO falla. Salida completa:"
  COPILOTO_CONTROL_POSITIVO="$_ciego" python "$ROOT/scripts/evidencia/verificar-mapeo.py" || true
  exit 1
fi
_contratos="$ROOT/docs/copiloto-emprendedor/2026-10-12-contratos-del-mapeo.md"
_tmp_contratos="$(mktemp)"
python "$ROOT/scripts/evidencia/armar-contratos.py" "$_tmp_contratos" >/dev/null
# El veredicto se toma con --strip-trailing-cr: la pregunta del gate es "¿el CONTENIDO esta
# regenerado?", no "¿coinciden los bytes de fin de linea?". Y el fin de linea NO es estable entre
# plataformas: `.gitattributes` no cubre `*.md`, asi que el blob vive con LF y un checkout en
# Windows con core.autocrlf=true lo deja con CRLF en el working tree. La primera version comparaba
# crudo y el 2026-10-12 salio ROJO en CI (run 38326870125) por 107 CR, con CERO divergencia de
# contenido: dos causas compartian un exit code y el mensaje elegia la que mandaba a regenerar un
# doc que ya estaba regenerado. La diferencia de fin de linea se INFORMA, no se calla.
if ! diff --strip-trailing-cr -q "$_tmp_contratos" "$_contratos" >/dev/null; then
  echo "❌ los contratos del mapeo NO estan regenerados: el doc versionado difiere EN CONTENIDO de"
  echo "   lo que produce armar-contratos.py desde el mapeo. Corré: python scripts/evidencia/armar-contratos.py"
  echo "   (< = versionado · > = generado desde el mapeo)"
  diff --strip-trailing-cr "$_contratos" "$_tmp_contratos" | head -60
  rm -f "$_tmp_contratos"; exit 1
fi
if ! diff -q "$_tmp_contratos" "$_contratos" >/dev/null; then
  # `tr -dc '\015'` y no "\r": al generar estas lineas desde python el escape atraveso una
  # capa extra y quedo un CR REAL (0x0D) incrustado en el fuente del script — invisible al leerlo,
  # y lo borra cualquier normalizacion de fin de linea. El octal es ASCII puro.
  echo "ℹ️  contratos del mapeo: contenido IDENTICO, difiere sólo el fin de línea"
  echo "    (versionado $(tr -dc '\015' < "$_contratos" | wc -c) CR · generado $(tr -dc '\015' < "$_tmp_contratos" | wc -c) CR)."
  echo "    No es rojo: el generador emite LF y el checkout puede traer CRLF."
fi
rm -f "$_tmp_contratos"
echo "✅ mapeo del criterio 3: 6 controles OK sobre LOS DOS fixtures (original + ciego) · contratos regenerados identicos al versionado"

# MAPEO-vs-CODIGO, RATCHET (2026-10-14). `verificar-mapeo.py` mira la FORMA del doc; nada miraba si lo que
# cada fila AFIRMA (un literal, un archivo, una ausencia) sigue siendo cierto en el codigo vivo: medido el
# 14-10, 17 de las 54 filas (31%) estaban rancias. Es un RATCHET y no un gate binario por decision de
# planificacion: un guard rojo en el caso normal se desarma con `--no-verify`. Falla SOLO si una fila nueva
# se vuelve rancia (la nombra) o si el piso quedo con holgura; el piso vive en
# `scripts/evidencia/mapeo-vs-codigo-piso.json` (hoy 0 de 54). Corre su propio control positivo antes de
# aceptar su cero. LIMITE declarado en el docstring: no ve afirmaciones posicionales (device).
python3 -I -X utf8 "$ROOT/scripts/evidencia/auditar-mapeo-vs-codigo.py" --ratchet

# ───────────────────────────────────────────────────────────────────────────────
# `existe-en-main.py`: sus PREDICADOS, no su veredicto (2026-10-15)
#
# Lo que se ejercita aca es el `--canario` (8 controles: 2 positivos, 2 negativos, prosa,
# normalizacion del `:linea`, la jerga del registro y su negativo), NO la corrida sobre el corpus.
# La corrida depende del estado de los docs, que es vivo y compartido entre tres sesiones: meterla
# en el gate pondria rojo el lint de TODAS las ramas cuando otra sesion re-marca una fila, que es
# exactamente el defecto LINTALCANCE que `fabricar-corpus-fixture.py` vino a cerrar.
#
# En GitHub Actions el fetch es shallow y `origin/main` no existe: ahi el canario SALTEA diciendolo
# (no aborta, no devuelve verde callado). Es el unico de los tres comportamientos que no miente, y
# tiene su propio control -- medido el 2026-10-15 en un repo sin ese ref.
python3 -I -X utf8 "$ROOT/scripts/evidencia/existe-en-main.py" --canario

# FAKES vs STORES REALES (SM-N21): un test verde POR el fake — `estado:"cobrada"` donde el store real dice
# `estado_cobro` — no prueba nada. El gate mide, sobre los stores de tenant, que ningún fake responda un VALOR que en el
# real pertenece a otra clave ni acepte un kwarg que el real no acepta. `--autotest` va primero: un gate que no sabe
# ponerse rojo con el N21 en miniatura no acredita nada. Exenciones/pins: scripts/ci/barrido-fakes-exenciones.json.
python3 -I -X utf8 "$ROOT/scripts/barrido_fakes_vs_stores.py" --autotest
python3 -I -X utf8 "$ROOT/scripts/barrido_fakes_vs_stores.py" --check

# ───────────────────────────────────────────────────────────────────────────────
# Registro UNICO del sprint: coherencia + tabla regenerada (2026-10-14)
#
# POR QUE ES UN GATE Y NO UNA COSTUMBRE: medido el 14-10, 18 de las 26 fichas del backlog
# nunca fueron nombradas por ninguna sesion en 460 `cierre_`. El estado del sprint se leia en
# tres registros incompatibles porque nada RECHAZABA la incoherencia. Este gate rechaza:
#   · un TERMINADO sin `Cierre:` o cuyo sha no es ancestro de origin/main,
#   · un DOD-PARCIAL sin `Falta:` (que es un TERMINADO disfrazado),
#   · una ficha sin `Estado:`,
#   · y una tabla-indice desincronizada del cuerpo del doc.
# El criterio de TERMINADO es el DoD COMPLETO (orden del operador 14-10), no el merge commit.
echo "── registro del sprint (scripts/sprint-estado.py) ──"
if ! python -I -X utf8 scripts/sprint-estado.py --autotest >/dev/null 2>&1; then
  echo "❌ el AUTOTEST del registro falla: el gate no distingue un estado valido de uno invalido,"
  echo "   asi que su --check verde no acredita nada. Corré: scripts/sprint-estado.py --autotest"
  python -I -X utf8 scripts/sprint-estado.py --autotest | tail -22
  exit 1
fi
if ! python -I -X utf8 scripts/sprint-estado.py --check; then
  echo "❌ el registro del sprint es incoherente (ver arriba)."
  exit 1
fi
_bk="docs/copiloto-emprendedor/2026-10-11-BACKLOG-sprint-mobile-beta.md"
_bk_antes="$(mktemp)"; cp "$_bk" "$_bk_antes"
python -I -X utf8 scripts/sprint-estado.py --tabla >/dev/null
if ! diff -q "$_bk_antes" "$_bk" >/dev/null; then
  echo "❌ la tabla-indice del backlog NO esta regenerada: el cuerpo del doc y la tabla divergen."
  echo "   Corré: python -I -X utf8 scripts/sprint-estado.py --tabla"
  diff "$_bk_antes" "$_bk" | head -30
  cp "$_bk_antes" "$_bk"; rm -f "$_bk_antes"; exit 1
fi
rm -f "$_bk_antes"
echo "✅ registro del sprint: autotest verde, coherente e idempotente ($(grep -cE '^### SM-[A-F][0-9]+ ' "$_bk") fichas, tabla al dia)"
