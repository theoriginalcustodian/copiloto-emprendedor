#!/usr/bin/env bash
# test_volver_atras.sh — volver a la versión anterior del servidor (E1.6).
#
# Servidor simulado en una carpeta temporal (con un espacio en la ruta a propósito) y los guiones REALES:
# `ssh` junta los argumentos en un solo texto, como el de verdad; `systemctl`, `curl` y `npm` son stubs.
# Nada se conecta a ningún lado. Los casos (a)-(n) son los del contrato.
#
# Uso: bash deploy/copiloto/test_volver_atras.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RAIZ="$(mktemp -d)"
trap 'rm -rf "$RAIZ"' EXIT

fallo=0
ok()  { echo "OK    $1"; }
mal() { echo "FALLA $1" >&2; fallo=1; [ -z "${SALIDA:-}" ] || sed 's/^/      | /' <<<"$SALIDA" >&2; }
verificar() { local nombre="$1"; shift; if "$@"; then ok "$nombre"; else mal "$nombre"; fi; }
contiene() { grep -qF -- "$2" <<<"$1"; }

sha_de() { printf '%s' "$1" | sha1sum | cut -c1-40; }

# --- paquetes chicos de una carpeta local, y un entorno de Python de verdad para copiar -------------
export PIP_NO_INDEX=1 PIP_FIND_LINKS="$RAIZ/paquetes" PIP_DISABLE_PIP_VERSION_CHECK=1
mkdir -p "$PIP_FIND_LINKS"
python3 - "$PIP_FIND_LINKS" <<'PY'
import sys, zipfile
for nombre, version, requiere in [("uc-test-a", "1.0", []), ("uc-test-a", "2.0", []), ("uc_test_b", "1.0", []),
                                  ("uc_test_b", "2.0", []), ("uc-test-c", "1.0", ["uc-test-a<2"]),
                                  ("uc-test-d", "1.0", ["uc-test-no-esta"])]:
    archivo = nombre.replace("-", "_")
    info = f"{archivo}-{version}.dist-info"
    entradas = {
        f"{info}/METADATA": f"Metadata-Version: 2.1\nName: {nombre}\nVersion: {version}\n"
                            + "".join(f"Requires-Dist: {r}\n" for r in requiere),
        f"{info}/WHEEL": "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
    }
    entradas[f"{info}/RECORD"] = "".join(f"{n},,\n" for n in [*entradas, f"{info}/RECORD"])
    with zipfile.ZipFile(f"{sys.argv[1]}/{archivo}-{version}-py3-none-any.whl", "w") as z:
        for n, texto in entradas.items():
            z.writestr(n, texto)
PY
BASE_VENV="$RAIZ/venv-base"
python3 -m venv "$BASE_VENV"
"$BASE_VENV/bin/python" -m pip install -q uc-test-a==1.0 uc_test_b==1.0

# --- el mundo simulado -----------------------------------------------------------------------------
nuevo_mundo() {  # $1 = carpeta del servidor (default: con espacio)
  S="$(mktemp -d "$RAIZ/mundo-XXXXXX")"
  R="$S/${1:-srv con espacio}/copiloto"
  C="$R-copias"
  L="$S/local"
  mkdir -p "$S/bin" "$S/etc" "$S/units" "$S/venv/bin" "$S/estado" "$(dirname "$R")" \
    "$L/deploy/copiloto" "$L/deploy/worker" "$L/apps/copiloto" "$L/apps/copiloto-web" "$L/packages/core" "$L/motor" \
    "$L/Prototipo frontend/odobi-ui/assets/fonts"
  cp -a "$BASE_VENV" "$S/venv-real"
  printf 'uc-test-a==1.0\nuc_test_b==1.0\n' > "$L/requirements.txt"
  local f
  for f in dependencias.sh volver-atras.sh volver_atras_remoto.sh guard-deploy.sh deploy.sh sync-web.sh durabilidad-gate.sh verifica-build-sha.sh; do
    cp "$HERE/$f" "$L/deploy/copiloto/$f"
  done
  echo 'true' > "$L/deploy/copiloto/fetch-fonts.sh"
  echo fuente > "$L/Prototipo frontend/odobi-ui/assets/fonts/PlusJakartaSans-Bold.ttf"
  echo x > "$L/apps/copiloto-web/package.json"; echo x > "$L/packages/core/package.json"
  git -C "$L" init -q
  git -C "$L" -c user.email=t@t -c user.name=t add -A
  git -C "$L" -c user.email=t@t -c user.name=t commit -qm local

  cat > "$S/bin/ssh" <<'STUB'
#!/usr/bin/env bash
shift
orden="$*"
# Corte de deploy.sh a mitad de la extracción: ya borró y alcanzó a dejar carpetas a medio llenar.
if [ -n "${UC_TEST_CORTAR:-}" ] && [[ "$orden" == *"rm -rf"*"-xzf -" ]]; then
  cat >/dev/null
  bash -c "${orden%tar -C *} mkdir -p '$UC_DEPLOY_PATH'/apps/copiloto '$UC_DEPLOY_PATH'/motor '$UC_DEPLOY_PATH'/deploy"
  exit 1
fi
exec bash -c "$orden"
STUB
  cat > "$S/bin/systemctl" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$MUNDO/estado/systemctl.log"
if [ "$1" = restart ]; then
  grep '^UC_BUILD_SHA=' "$UC_ENV_DIR/copiloto.env" | cut -d= -f2- > "$MUNDO/estado/corriendo"
  [ -f "$UC_DEPLOY_PATH/apps/copiloto-web/dist/index.html" ] && echo si > "$MUNDO/estado/web_al_reiniciar" || echo no > "$MUNDO/estado/web_al_reiniciar"
fi
[ "$1" = is-active ] && echo active
exit 0
STUB
  cat > "$S/bin/curl" <<'STUB'
#!/usr/bin/env bash
sha="$(cat "$MUNDO/estado/corriendo" 2>/dev/null)"
[ -f "$MUNDO/estado/healthz_roto" ] && sha=otra
printf '{"sha":"%s"}\n' "$sha"
STUB
  cat > "$S/bin/mv" <<'STUB'
#!/usr/bin/env bash
# UC_TEST_CORTE=<falla|TERM|HUP|PIPE>:<N> corta `volver` en el N-ésimo movimiento del cambio de carpetas.
if [ -n "${UC_TEST_CORTE:-}" ] && [[ "$*" == */.corrida-* ]]; then
  n=$(( $(cat "$MUNDO/estado/movimientos" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$MUNDO/estado/movimientos"
  if [ "$n" = "${UC_TEST_CORTE#*:}" ]; then
    [ "${UC_TEST_CORTE%:*}" = falla ] && exit 1
    /bin/mv "$@"; kill -"${UC_TEST_CORTE%:*}" "$PPID"; exit 0
  fi
fi
exec /bin/mv "$@"
STUB
  cat > "$S/bin/cp" <<'STUB'
#!/usr/bin/env bash
# UC_TEST_SIN_ESPACIO: no se puede reponer una carpeta desde `anterior/`.
[ -n "${UC_TEST_SIN_ESPACIO:-}" ] && [[ "$*" == *"/anterior/"* ]] && exit 1
exec /bin/cp "$@"
STUB
  cat > "$S/bin/sleep" <<'STUB'
#!/usr/bin/env bash
[ "$1" = 2 ] && exit 0
exec /bin/sleep "$@"
STUB
  cat > "$S/bin/npm" <<'STUB'
#!/usr/bin/env bash
if [ "$1" = run ]; then mkdir -p dist; echo "<html data-build-sha=\"$VITE_BUILD_SHA\">web nueva</html>" > dist/index.html; fi
exit 0
STUB
  cat > "$S/venv/bin/python" <<'STUB'
#!/usr/bin/env bash
case "${1:-}" in
  */worker_pollers_check.py) exit "$(cat "$MUNDO/estado/poller_rc" 2>/dev/null || echo 0)" ;;
esac
# `pip install` de verdad, con dos fallas a pedido: no instalar nada, o cortarse a mitad (una vez o siempre).
if [ "${3:-} ${4:-}" = "-m pip" ] || [ "${2:-} ${3:-}" = "-m pip" ]; then
  if [[ " $* " == *" install "* && " $* " != *" --dry-run "* ]]; then
    [ "${UC_TEST_PIP:-}" != nada ] || exit 0
    if [ "${UC_TEST_PIP:-}" = siempre ]; then exit 1; fi
    if [ -n "${UC_TEST_PIP:-}" ] && [ ! -e "$MUNDO/estado/pip_cortado" ]; then
      : > "$MUNDO/estado/pip_cortado"
      "$MUNDO/venv-real/bin/python" -I -m pip install -q uc-test-a==1.0 >/dev/null 2>&1 || true
      [ "$UC_TEST_PIP" = falla ] && { "$MUNDO/venv-real/bin/python" -I -m pip install -q uc-test-a==2.0; exit 1; }
      "$MUNDO/venv-real/bin/python" "$@"; kill -TERM "$PPID"; exit 0
    fi
  fi
fi
exec "$MUNDO/venv-real/bin/python" "$@"
STUB
  cat > "$S/bin/npx" <<'STUB'
#!/usr/bin/env bash
if [ "$1 $2" = "vite build" ]; then mkdir -p "$4"; echo "<html data-build-sha=\"$VITE_BUILD_SHA\">web nueva</html>" > "$4/index.html"; fi
exit 0
STUB
  chmod +x "$S/bin/"* "$S/venv/bin/python"
  echo 'OTRA=1' > "$S/etc/copiloto.env"
}

# Corre un guion del "repo local" contra el mundo actual. Deja SALIDA y RC.
correr() {
  local guion="$1"; shift
  set +e
  # `--default-signal`: el runner del CI ignora SIGPIPE y una shell no puede atrapar lo que heredó ignorado;
  # en el servidor, sshd entrega las señales por defecto.
  SALIDA="$(env --default-signal=PIPE PATH="$S/bin:$PATH" MUNDO="$S" UC_DEPLOY_HOST=h UC_DEPLOY_PATH="$R" UC_ENV_DIR="$S/etc" \
    UC_VENV="${ENTORNO:-$S/venv}" UC_UNIT_DIR="$S/units" UC_AUTH_URL="" UC_TEST_CORTAR="${CORTAR:-}" UC_TEST_CORTE="${CORTE:-}" UC_TEST_SIN_ESPACIO="${SIN_ESPACIO:-}" UC_TEST_PIP="${PIP:-}" \
    UC_DEPLOY_FUERA_DE_MAIN="${FUERA:-}" UC_SKIP_DRIFT_CHECK="${FUERA:-}" \
    bash "$L/deploy/copiloto/$guion" "$@" 2>&1)"
  RC=$?
  set -e
}
va() { correr volver-atras.sh "$@"; }
ultimo_id() { grep -oE '[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}' <<<"$SALIDA" | tail -1; }
copias() { find "$C" -maxdepth 1 -name '*.json' 2>/dev/null | wc -l; }

# Escribe el código de la versión $1 en el servidor, como lo dejaría una extracción.
poner_codigo() {
  local v="$1" d
  rm -rf "$R/apps/copiloto" "$R/motor" "$R/deploy"
  mkdir -p "$R/apps/copiloto/tests" "$R/apps/copiloto/__pycache__" "$R/motor/backend/agent" "$R/deploy/copiloto" "$R/deploy/worker"
  printf 'import reglas\nVERSION = "%s"\n' "$v" > "$R/apps/copiloto/serve.py"
  echo 'import reglas' > "$R/apps/copiloto/worker_b.py"
  echo 'import reglas' > "$R/apps/copiloto/worker_soporte.py"
  echo 'TOPE = 1' > "$R/apps/copiloto/reglas.py"
  printf 'from temporalio import workflow\nwith workflow.unsafe.imports_passed_through():\n    from reglas import TOPE\n    from backend.agent.tipos import Tipo\n\n\n@workflow.defn\nclass Cosa:\n    pass\n' > "$R/apps/copiloto/cosa_workflow.py"
  : > "$R/motor/backend/__init__.py"; : > "$R/motor/backend/agent/__init__.py"
  echo 'Tipo = str' > "$R/motor/backend/agent/tipos.py"
  echo 'create table a ();' > "$R/apps/copiloto/tablas.sql"
  echo '{}' > "$R/apps/copiloto/uc_tables.json"
  echo 'pass' > "$R/apps/copiloto/provision.py"
  echo 'pass' > "$R/deploy/worker/provision_tables.py"
  echo 'pass' > "$R/deploy/copiloto/worker_pollers_check.py"
  for d in web worker worker-soporte; do
    n="uc-copiloto-$d.service"; [ "$d" = web ] && n=uc-copiloto-web.service
    echo "unidad $v" > "$R/deploy/copiloto/$n"
  done
  echo basura > "$R/apps/copiloto/__pycache__/x.pyc"
}
sellar() {
  local sha; sha="$(sha_de "$1")"
  printf '{"desplegado_en":"x","sha_desplegado":"%s"}\n' "$sha" >> "$R/DEPLOY-MANIFEST.json"
  sed -i '/^UC_BUILD_SHA=/d' "$S/etc/copiloto.env"; echo "UC_BUILD_SHA=$sha" >> "$S/etc/copiloto.env"
}
poner_web() {
  local sha; sha="$(sha_de "$1")"
  local w="$R/apps/copiloto-web"
  mkdir -p "$w/dist-$sha"
  echo "<html data-build-sha=\"$sha\">web $1</html>" > "$w/dist-$sha/index.html"
  if [ -d "$w/dist" ] && [ ! -L "$w/dist" ]; then rm -rf "$w/dist"; fi
  ln -sfn "dist-$sha" "$w/dist"
}
instalar() { poner_codigo "$1"; sellar "$1"; poner_web "$1"; }

# Foto de lo que corre: código (sin .env ni __pycache__), web servida y UC_BUILD_SHA.
foto() {
  (cd "$R" && find apps/copiloto motor deploy -type f ! -name '.env*' ! -path '*__pycache__*' -print0 | sort -z | xargs -0 sha1sum
   cat apps/copiloto-web/dist/index.html; grep '^UC_BUILD_SHA=' "$S/etc/copiloto.env")
}

paquetes() { "$S/venv-real/bin/python" -I -m pip freeze 2>/dev/null | tr '\n' ' '; }
instalar_paquetes() { "$S/venv-real/bin/python" -I -m pip install -q "$@"; }
pedir() { printf 'uc-test-a==%s\nuc_test_b==%s\n' "$1" "$2" > "$L/requirements.txt"; }
V1="uc-test-a==1.0 uc_test_b==1.0 "
V2="uc-test-a==2.0 uc_test_b==2.0 "

# --- (j) servidor vacío -----------------------------------------------------------------------------
nuevo_mundo
va guardar --empieza
verificar "(j) servidor vacío: 0 y «No hay nada que guardar», sin escribir" \
  test "$RC" = 0 -a ! -e "$R" -a ! -e "$C" -a -n "$(grep 'No hay nada que guardar' <<<"$SALIDA")"

# --- (a) ida y vuelta, (l) dos veces lo mismo, (n) .env ---------------------------------------------
nuevo_mundo; instalar A
echo 'SECRETO=1' > "$R/deploy/copiloto/.env"
foto_A="$(foto)"
va guardar --motivo "antes de 'B' con espacios"
id_A="$(ultimo_id)"
verificar "(a) guardar A" test "$RC" = 0 -a -n "$id_A"
verificar "(n) el .env del árbol no entra en la copia" \
  test -z "$(tar -tzf "$C/$id_A.tar.gz" | grep -E '(^|/)\.env|__pycache__' || true)"
verificar "(a) la carpeta de copias es 700" test "$(stat -c %a "$C")" = 700
va guardar
verificar "(l) guardar dos veces lo mismo: una sola copia y el mismo ID" test "$RC" = 0 -a "$(copias)" = 1 -a "$(ultimo_id)" = "$id_A"
va listar
verificar "(a) listar muestra la copia y el motivo" test "$RC" = 0 -a -n "$(grep "$id_A.*antes de 'B' con espacios" <<<"$SALIDA")"

instalar B; echo 'SECRETO=1' > "$R/deploy/copiloto/.env"; foto_B="$(foto)"
va volver "$id_A"
id_B="$(ultimo_id)"
verificar "(a) volver a A: 0" test "$RC" = 0
verificar "(a) archivos, web y UC_BUILD_SHA son los de A" test "$(foto)" = "$foto_A"
verificar "(a) corre A después del reinicio" test "$(cat "$S/estado/corriendo")" = "$(sha_de A)"
verificar "(a) las tres unidades instaladas" test "$(cat "$S/units/"*.service | grep -c 'unidad A')" = 3
verificar "(n) el .env sigue en su lugar" test -f "$R/deploy/copiloto/.env"
verificar "(a) anota la vuelta en el manifiesto" test -n "$(tail -1 "$R/DEPLOY-MANIFEST.json" | grep '"evento":"vuelta_atras"')"
verificar "(a) no quedan carpetas temporales" test -z "$(find "$C" -maxdepth 1 -name '.*' -type d ! -path "$C" )"
va volver "$id_B"
verificar "(a) con el ID que imprimió se vuelve a B" test "$RC" = 0 -a "$(foto)" = "$foto_B"
va volver "$id_B"
verificar "(a) volver dos veces al mismo ID deja lo mismo" test "$RC" = 0 -a "$(foto)" = "$foto_B" -a "$(copias)" = 2

# --- (b) copia dañada o inexistente, (c) ID inválido --------------------------------------------------
antes="$(foto)$(cat "$R/DEPLOY-MANIFEST.json")"
va volver 20200101T000000Z-deadbeef
verificar "(b) copia inexistente: 3 y nada cambió" test "$RC" = 3 -a "$(foto)$(cat "$R/DEPLOY-MANIFEST.json")" = "$antes"
truncate -s 100 "$C/$id_A.tar.gz"
va volver "$id_A"
verificar "(b) copia cortada a la mitad: 3 y nada cambió" test "$RC" = 3 -a "$(foto)$(cat "$R/DEPLOY-MANIFEST.json")" = "$antes"
for malo in "../$id_B" "$id_B con espacios" "a b" ""; do
  va volver "$malo"
  verificar "(c) ID '$malo': 2" test "$RC" = 2
done

# --- (d) base distinta -------------------------------------------------------------------------------
nuevo_mundo; instalar A; va guardar; id_A="$(ultimo_id)"
instalar B; echo 'create table b ();' > "$R/apps/copiloto/tablas.sql"; antes="$(foto)"
va volver "$id_A"
verificar "(d) un .sql distinto: 4, con la lista, y nada cambió" \
  test "$RC" = 4 -a -n "$(grep 'apps/copiloto/tablas.sql' <<<"$SALIDA")" -a "$(foto)" = "$antes"
va volver "$id_A" --aceptar workflows
verificar "(d) aceptar workflows no acepta la base: 4" test "$RC" = 4
va volver "$id_A" --aceptar base
verificar "(d) con --aceptar base sigue" test "$RC" = 0 -a "$(cat "$S/estado/corriendo")" = "$(sha_de A)"

# --- (e) workflows -----------------------------------------------------------------------------------
caso_workflow() {  # $1=nombre $2=código esperado $3=orden que modifica B
  nuevo_mundo; instalar A; va guardar; id_A="$(ultimo_id)"
  instalar B; (cd "$R" && eval "$3")
  va volver "$id_A"
  verificar "(e) $1: $2" test "$RC" = "$2"
}
caso_workflow "cambió un workflow"                       4 "echo 'X = 1' >> apps/copiloto/cosa_workflow.py"
caso_workflow "cambió un módulo que el workflow importa" 4 "echo 'TOPE = 2' > apps/copiloto/reglas.py"
caso_workflow "cambió un módulo importado del motor"     4 "echo 'Tipo = int' > motor/backend/agent/tipos.py"
caso_workflow "workflow que está de un solo lado"        4 "printf 'from temporalio import workflow\n@workflow.defn(name=\"n\")\nclass N:\n    pass\n' > motor/backend/agent/nuevo_workflow.py"
caso_workflow "sólo cambió un comentario: sigue"         0 "echo '# nota' >> apps/copiloto/cosa_workflow.py; echo '# nota' >> apps/copiloto/reglas.py"
caso_workflow "cambió un test con @workflow.defn: sigue" 0 "printf 'from temporalio import workflow\n@workflow.defn\nclass T:\n    pass\n' > apps/copiloto/tests/test_x.py"
va volver "$id_A" --aceptar workflows
nuevo_mundo; instalar A; va guardar; id_A="$(ultimo_id)"; instalar B; echo 'X = 1' >> "$R/apps/copiloto/cosa_workflow.py"
va volver "$id_A" --aceptar workflows
verificar "(e) con --aceptar workflows sigue" test "$RC" = 0 -a -n "$(grep 'no se pierde' <<<"$SALIDA")"

# --- (f) la versión vieja no importa ------------------------------------------------------------------
nuevo_mundo; instalar A; echo 'import no_existe_este_modulo' >> "$R/apps/copiloto/worker_b.py"
va guardar; id_A="$(ultimo_id)"
instalar B; antes="$(foto)$(cat "$R/DEPLOY-MANIFEST.json")"
va volver "$id_A"
verificar "(f) no importa: 5" test "$RC" = 5
verificar "(f) sin reinicio y con la actual intacta" \
  test ! -e "$S/estado/systemctl.log" -a "$(foto)$(cat "$R/DEPLOY-MANIFEST.json")" = "$antes"

# --- (g) /healthz no muestra la versión, y workers ----------------------------------------------------
nuevo_mundo; instalar A; va guardar; id_A="$(ultimo_id)"; instalar B; : > "$S/estado/healthz_roto"
va volver "$id_A"
id_B="$(grep -oE 'guardada: [0-9TZ]+-[0-9a-f]{8}' <<<"$SALIDA" | cut -d' ' -f2 || true)"
verificar "(g) /healthz no llega: 1" test "$RC" = 1
verificar "(g) imprime el comando para volver" contiene "$SALIDA" "volver-atras.sh volver $id_B"
rm "$S/estado/healthz_roto"
va volver "$id_B"
verificar "(g) ese comando funciona" test "$RC" = 0 -a "$(cat "$S/estado/corriendo")" = "$(sha_de B)"
echo 1 > "$S/estado/poller_rc"; va volver "$id_A"
verificar "(g) un worker que no toma tareas: 1" test "$RC" = 1
echo 2 > "$S/estado/poller_rc"; va volver "$id_A"
verificar "(g) workers sin poder verificar: avisa y sigue" test "$RC" = 0 -a -n "$(grep 'NO VERIFICADOS' <<<"$SALIDA")"

# --- `volver` cortado a la mitad del cambio de carpetas, por falla y por señal --------------------------
envs() { cat "$R/deploy/copiloto/.env" "$R/apps/copiloto/.env" 2>/dev/null; }
for corte in falla:{1,2,3,4,5,6} TERM:{1,2,3,4,5,6} HUP:4 PIPE:6 USR1:4; do
  nuevo_mundo srv; instalar A; va guardar; id_A="$(ultimo_id)"; instalar B
  echo 'UNO=1' > "$R/deploy/copiloto/.env"; echo 'DOS=2' > "$R/apps/copiloto/.env"; foto_B="$(foto)"
  CORTE="$corte" va volver "$id_A"
  anterior="$(find "$C" -maxdepth 2 -path '*/.corrida-*/anterior')"
  verificar "(corte $corte) sale con error y conserva las carpetas reemplazadas" test "$RC" != 0 -a -n "$anterior"
  verificar "(corte $corte) los .env del árbol siguen en su lugar" test "$(envs)" = "$(printf 'UNO=1\nDOS=2')"
  orden="$(sed -n 's/^Para volver a lo que había: //p' <<<"$SALIDA")"
  if [ -z "$orden" ]; then mal "(corte $corte) no imprimió el comando para volver"; continue; fi
  # El comando impreso, tal cual, desde la raíz del repo.
  va ${orden#bash deploy/copiloto/volver-atras.sh }
  verificar "(corte $corte) el comando impreso sale 0 y repone lo que había" test "$RC" = 0 -a "$(foto)" = "$foto_B"
  verificar "(corte $corte) los .env siguen después de volver" test "$(envs)" = "$(printf 'UNO=1\nDOS=2')"
done

nuevo_mundo; instalar A; va guardar; id_A="$(ultimo_id)"; instalar B; foto_B="$(foto)"
CORTE=falla:4 SIN_ESPACIO=1 va volver "$id_A"
orden="$(sed -n 's/^Para volver a lo que había: bash deploy\/copiloto\/volver-atras.sh //p' <<<"$SALIDA")"
va ${orden:-volver sin-comando}
verificar "(corte sin poder reponer la carpeta) el comando impreso sale 0 igual" test "$RC" = 0 -a "$(foto)" = "$foto_B"

# --- (h) sync-web.sh después de deploy.sh -------------------------------------------------------------
# Sin espacios: el build remoto de sync-web.sh (anterior a este cambio) no los admite.
nuevo_mundo srv; instalar A
web_A="$(cat "$R/apps/copiloto-web/dist/index.html")"
FUERA=1 correr sync-web.sh
verificar "(h) sync-web.sh termina bien" test "$RC" = 0
verificar "(h) publicó la web nueva" test -n "$(grep 'web nueva' "$R/apps/copiloto-web/dist/index.html")"
id_A="$(grep -oE 'guardada: [0-9TZ]+-[0-9a-f]{8}' <<<"$SALIDA" | cut -d' ' -f2 || true)"
va volver "${id_A:-20200101T000000Z-deadbeef}"
verificar "(h) la web anterior se recupera (dist era carpeta)" test "$RC" = 0 -a "$(cat "$R/apps/copiloto-web/dist/index.html")" = "$web_A"

# --- (i) árbol a medias -------------------------------------------------------------------------------
caso_a_medias() {  # $1=nombre $2=orden que deja el árbol a medias
  nuevo_mundo; instalar A; va guardar; id_A="$(ultimo_id)"
  suma="$(sha256sum "$C/$id_A.tar.gz")"
  eval "$2"
  va guardar
  verificar "(i) $1: avisa, sale 0 y no copia" test "$RC" = 0 -a "$(copias)" = 1 -a -n "$(grep 'a medias' <<<"$SALIDA")"
  verificar "(i) $1: la copia buena queda igual" test "$(sha256sum "$C/$id_A.tar.gz")" = "$suma"
}
caso_a_medias "UC_BUILD_SHA distinto del manifiesto" 'echo "{\"sha_desplegado\":\"$(sha_de B)\"}" >> "$R/DEPLOY-MANIFEST.json"'
caso_a_medias "deploy.sh cortado al extraer" 'FUERA=1 CORTAR=1 correr deploy.sh; [ "$RC" != 0 ] || mal "(i) deploy.sh no se cortó"'
caso_a_medias "sin dist/index.html" 'rm "$R/apps/copiloto-web/dist/index.html"'
va volver "$id_A"
verificar "(i) volver sin web publicada: 0 y la publica antes de reiniciar" \
  test "$RC" = 0 -a "$(cat "$S/estado/web_al_reiniciar")" = si

# --- (k) falla al copiar ------------------------------------------------------------------------------
nuevo_mundo; instalar A; echo "no es una carpeta" > "$C"; antes="$(foto)"
va guardar
verificar "(k) falla al copiar: 1" test "$RC" = 1
FUERA=1 correr deploy.sh
verificar "(k) deploy.sh corta antes de borrar nada" test "$RC" != 0 -a "$(foto)" = "$antes" -a -z "$(grep -F '[1/7]' <<<"$SALIDA")"

# --- (m) tope de copias -------------------------------------------------------------------------------
nuevo_mundo
ids=()
for v in v1 v2 v3 v4 v5 v6 v7; do instalar "$v"; va guardar; ids+=("$(ultimo_id)"); done
verificar "(m) con siete versiones quedan seis" test "$(copias)" = 6 -a ! -e "$C/${ids[0]}.tar.gz" -a -e "$C/${ids[1]}.tar.gz"
instalar v8
va volver "${ids[1]}"
verificar "(m) nunca se borra la que se está reponiendo" \
  test "$RC" = 0 -a "$(copias)" = 6 -a -e "$C/${ids[1]}.tar.gz" -a ! -e "$C/${ids[2]}.tar.gz"

# --- dependencias: publicar -------------------------------------------------------------------------
publicar() { FUERA=1 correr deploy.sh; }  # sigue más allá de las dependencias; acá se mira sólo eso
deps() { correr dependencias.sh "$1" "$S/venv" "$L/requirements.txt"; }

nuevo_mundo srv; instalar A; pedir 2.0 2.0
deps comprobar
verificar "(dep b) comprobar dice qué cambiaría y no cambia nada" \
  test "$RC" = 0 -a "$(paquetes)" = "$V1" -a -n "$(grep '^Would install' <<<"$SALIDA")"
publicar
verificar "(dep a) publicar deja las versiones exactas" \
  test "$(paquetes)" = "$V2" -a -n "$(grep 'Dependencias comprobadas: 2' <<<"$SALIDA")"
antes="$(paquetes)"; publicar
verificar "(dep c) publicar otra vez no cambia nada" test "$(paquetes)" = "$antes" -a -z "$(grep 'Would install' <<<"$SALIDA")"

nuevo_mundo srv; instalar A; pedir 2.0 2.0; PIP=nada deps aplicar
verificar "(dep a) si el instalador no instala, aplicar falla" test "$RC" != 0 -a -n "$(grep 'pedido 2.0, instalado 1.0' <<<"$SALIDA")"

nuevo_mundo srv; instalar A; instalar_paquetes --no-deps uc-test-d==1.0
deps aplicar
verificar "(dep pip check) un paquete ajeno roto se avisa y sigue" test "$RC" = 0 -a -n "$(grep 'AVISO pip check' <<<"$SALIDA")"
"$S/venv-real/bin/python" -I -m pip install -q --no-deps uc-test-c==1.0; pedir 2.0 1.0; deps aplicar
verificar "(dep pip check) si nombra un paquete pedido, corta" test "$RC" != 0

nuevo_mundo srv; instalar A; pedir 9.9 1.0; antes="$(foto)$(cat "$R/DEPLOY-MANIFEST.json")"
publicar
verificar "(dep b, g) una versión que no existe corta sin tocar código, paquetes, servicios ni manifiesto" \
  test "$RC" != 0 -a "$(foto)$(cat "$R/DEPLOY-MANIFEST.json")" = "$antes" -a "$(paquetes)" = "$V1" \
    -a ! -e "$S/estado/systemctl.log" -a "$(copias)" = 0
pedir 1.0 1.0; va guardar
verificar "(dep g) después se hace la copia" test "$RC" = 0 -a "$(copias)" = 1

nuevo_mundo srv; instalar A; pedir 2.0 2.0; PIP=falla publicar
verificar "(dep f) un corte a mitad de la instalación falla" test "$RC" != 0 -a "$(paquetes)" != "$V2"
id_A="$(grep -oE 'guardada: [0-9TZ]+-[0-9a-f]{8}' <<<"$SALIDA" | cut -d' ' -f2 || true)"
publicar
verificar "(dep f) publicar otra vez lo repara" test "$(paquetes)" = "$V2"
va volver "${id_A:-20200101T000000Z-deadbeef}" --aceptar base --aceptar workflows
verificar "(dep f) volver atrás también" test "$RC" = 0 -a "$(paquetes)" = "$V1"

# --- dependencias: volver atrás ---------------------------------------------------------------------
nuevo_mundo; instalar A; va guardar; id_A="$(ultimo_id)"; instalar_paquetes uc-test-a==2.0 uc_test_b==2.0; instalar B
va volver "$id_A"
id_B="$(ultimo_id)"
verificar "(dep d) volver repone las versiones de la copia" test "$RC" = 0 -a "$(paquetes)" = "$V1"
va volver "$id_B"
verificar "(dep d, i) con el ID que imprimió vuelven las que había" test "$RC" = 0 -a "$(paquetes)" = "$V2"

rm "$C/$id_A.pip"
va volver "$id_A"
verificar "(dep e) una copia sin lista vuelve igual, sin tocar paquetes, y lo avisa" \
  test "$RC" = 0 -a "$(paquetes)" = "$V2" -a -n "$(grep 'no tiene la lista de paquetes' <<<"$SALIDA")"

nuevo_mundo; instalar A; va guardar; id_A="$(ultimo_id)"
instalar_paquetes uc-test-a==2.0; va guardar
verificar "(dep h) con otros paquetes se hace otra copia" test "$(copias)" = 2 -a "$(ultimo_id)" != "$id_A"
id_2="$(ultimo_id)"; rm "$C/$id_2.pip"; va guardar
verificar "(dep h) si la copia no tiene lista se hace otra" test "$(copias)" = 3 -a "$(ultimo_id)" != "$id_2"

nuevo_mundo; instalar A; echo 'import no_existe_este_modulo' >> "$R/apps/copiloto/worker_b.py"
va guardar; id_A="$(ultimo_id)"; instalar_paquetes uc-test-a==2.0 uc_test_b==2.0; instalar B
va volver "$id_A"
verificar "(dep i) si no importa, los paquetes quedan como estaban" test "$RC" = 5 -a "$(paquetes)" = "$V2"

for modo in falla TERM; do
  nuevo_mundo; instalar A; va guardar; id_A="$(ultimo_id)"; instalar_paquetes uc-test-a==2.0 uc_test_b==2.0; instalar B
  antes="$(foto)"
  PIP="$modo" va volver "$id_A"
  verificar "(dep i, corte $modo) al reponer: sale con error, con el código y los paquetes como estaban" \
    test "$RC" != 0 -a "$(foto)" = "$antes" -a "$(paquetes)" = "$V2"
done

nuevo_mundo; instalar A; va guardar; id_A="$(ultimo_id)"; instalar_paquetes uc-test-a==2.0; instalar B
PIP=siempre va volver "$id_A"
lista="$(sed -n 's/.*La lista de lo que había está en //p' <<<"$SALIDA")"
verificar "(dep i) si tampoco puede reponer, lo dice y conserva la lista" test "$RC" != 0 -a -n "$lista" -a -s "${lista:-/no}"

nuevo_mundo; instalar A; instalar_paquetes --no-deps uc-test-d==1.0; va guardar; id_A="$(ultimo_id)"; instalar B
va volver "$id_A"
verificar "(dep j) con un paquete ajeno al que le falta una dependencia, volver anda" test "$RC" = 0

nuevo_mundo srv; instalar A; instalar_paquetes --no-deps uc-test-d==1.0; pedir 2.0 2.0; publicar
id_A="$(grep -oE 'guardada: [0-9TZ]+-[0-9a-f]{8}' <<<"$SALIDA" | cut -d' ' -f2 || true)"
va volver "${id_A:-20200101T000000Z-deadbeef}" --aceptar base --aceptar workflows
verificar "(dep j) publicar con ese paquete y volver repone las versiones" \
  test "$RC" = 0 -a -n "$(grep 'uc-test-a==1.0' <<<"$(paquetes)")" -a -n "$(grep 'uc_test_b==1.0' <<<"$(paquetes)")"

nuevo_mundo; instalar A; echo 'import no_existe_este_modulo' >> "$R/apps/copiloto/worker_b.py"
va guardar; id_A="$(ultimo_id)"; instalar_paquetes uc-test-a==2.0 uc_test_b==2.0; instalar_paquetes --no-deps uc-test-d==1.0; instalar B
va volver "$id_A"
verificar "(dep j) si no importa, también con ese paquete los de antes quedan como estaban" \
  test "$RC" = 5 -a -n "$(grep 'quedaron como estaban' <<<"$SALIDA")" -a -n "$(grep 'uc-test-a==2.0' <<<"$(paquetes)")"

# --- candado: dos a la vez ----------------------------------------------------------------------------
mkdir "$L/.git/uc-deploy.lock"
va guardar
verificar "(candado) con otro en curso: 1" test "$RC" = 1
va listar
verificar "(candado) listar no lo toma" test "$RC" = 0

# --- entorno propio (E1.147): lo que instala Copiloto no toca el entorno compartido de antes ---------
unidad_con() {  # $1 = entorno que usan los servicios del árbol
  local u
  for u in web worker worker-soporte; do
    printf '[Service]\nExecStart=%s/bin/python -m serve\n' "$1" > "$R/deploy/copiloto/uc-copiloto-$u.service"
  done
}
de_entorno() { "$1/bin/python" -I -m pip freeze 2>/dev/null | tr '\n' ' '; }

nuevo_mundo srv; instalar A; unidad_con "$S/venv"; pedir 2.0 2.0
ENTORNO="$S/propio" publicar
verificar "(ent a) publicar crea el entorno propio con las versiones pedidas" test "$(de_entorno "$S/propio")" = "$V2"
verificar "(ent a) y el compartido queda como estaba" test "$(paquetes)" = "$V1"
id_A="$(grep -oE 'guardada: [0-9TZ]+-[0-9a-f]{8}' <<<"$SALIDA" | cut -d' ' -f2 || true)"
verificar "(ent b) la copia guarda los paquetes del entorno que corría, no los del nuevo" \
  test "$(tr '\n' ' ' < "$C/${id_A:-no}.pip" 2>/dev/null)" = "$V1"

instalar B; unidad_con "$S/propio"
instalar_paquetes uc_test_b==2.0   # otro servicio cambió el compartido después de la copia
: > "$S/estado/systemctl.log"
ENTORNO="$S/propio" va volver "${id_A:-20200101T000000Z-deadbeef}" --aceptar base --aceptar workflows
verificar "(ent c) volver a la versión del compartido anda, y avisa que cambió" \
  test "$RC" = 0 -a -n "$(grep 'ese entorno cambió desde la copia' <<<"$SALIDA")"
verificar "(ent c) sin instalar nada en ninguno de los dos" \
  test "$(paquetes)" = "uc-test-a==1.0 uc_test_b==2.0 " -a "$(de_entorno "$S/propio")" = "$V2"
verificar "(ent c) los servicios repuestos usan el compartido" grep -q "^ExecStart=$S/venv/bin/python" "$S/units/uc-copiloto-web.service"
id_B="$(ultimo_id)"
ENTORNO="$S/propio" va volver "${id_B:-20200101T000000Z-deadbeef}" --aceptar base --aceptar workflows
verificar "(ent d) y se puede ir otra vez a la del entorno propio" \
  test "$RC" = 0 -a -n "$(grep "^ExecStart=$S/propio/bin/python" "$S/units/uc-copiloto-web.service")" -a "$(paquetes)" = "uc-test-a==1.0 uc_test_b==2.0 "

# Ya en la versión del compartido, repetir la vuelta (o ir a otra de esa época) tampoco instala ahí.
va_a() { ENTORNO="$S/propio" va volver "${1:-20200101T000000Z-deadbeef}" --aceptar base --aceptar workflows; }
nuevo_mundo srv; instalar A; unidad_con "$S/venv"; va guardar; id_A="$(ultimo_id)"
instalar A2; unidad_con "$S/venv"; instalar_paquetes uc_test_b==2.0; python3 -m venv "$S/propio"
va_a "$id_A"; va_a "$id_A"
verificar "(ent i) de una versión del compartido a otra: anda y no instala nada ahí" \
  test "$RC" = 0 -a "$(paquetes)" = "uc-test-a==1.0 uc_test_b==2.0 "

# B y C corren en el propio con paquetes distintos: volver a B desde A (compartido) repone los de B.
"$S/propio/bin/python" -m pip install -q uc-test-a==1.0 uc_test_b==1.0
instalar B; unidad_con "$S/propio"; ENTORNO="$S/propio" va guardar; id_B="$(ultimo_id)"
"$S/propio/bin/python" -m pip install -q uc-test-a==2.0 uc_test_b==2.0
instalar C; unidad_con "$S/propio"
va_a "$id_A"; va_a "$id_B"
verificar "(ent j) al volver al entorno propio se reponen sus paquetes, aunque se venga del compartido" \
  test "$RC" = 0 -a "$(de_entorno "$S/propio")" = "$V1" -a "$(paquetes)" = "uc-test-a==1.0 uc_test_b==2.0 "

nuevo_mundo srv; instalar A; unidad_con "$S/venv"; pedir 2.0 2.0
for u in web worker worker-soporte; do printf 'ExecStart=%s/bin/python x.py\n' "$S/propio" > "$L/deploy/copiloto/uc-copiloto-$u.service"; done
antes="$(foto)"; publicar
verificar "(ent k) con UC_VENV en un entorno que los servicios no usan, publicar corta sin tocar nada" \
  test "$RC" != 0 -a "$(paquetes)" = "$V1" -a "$(foto)" = "$antes" -a "$(copias)" = 0 -a -n "$(grep 'ABORT: UC_VENV' <<<"$SALIDA")"

# Lo mismo al volver: ni siquiera para ir a una copia que usaba el compartido.
nuevo_mundo srv; instalar A; unidad_con "$S/venv"; va guardar; id_A="$(ultimo_id)"
instalar B; unidad_con "$S/propio"; python3 -m venv "$S/propio"; instalar_paquetes uc_test_b==2.0
for u in web worker worker-soporte; do printf 'ExecStart=%s/bin/python x.py\n' "$S/propio" > "$L/deploy/copiloto/uc-copiloto-$u.service"; done
antes="$(foto)"; va volver "$id_A" --aceptar base --aceptar workflows
verificar "(ent l) con UC_VENV en el compartido, volver corta sin instalar ahí" \
  test "$RC" != 0 -a "$(paquetes)" = "uc-test-a==1.0 uc_test_b==2.0 " -a "$(foto)" = "$antes" -a -n "$(grep 'ABORT: UC_VENV' <<<"$SALIDA")"

nuevo_mundo srv; instalar A; unidad_con "$S/venv"
va guardar; id_A="$(ultimo_id)"
instalar B; unidad_con "$S/propio"; python3 -m venv "$S/propio"
printf '#!/bin/sh\ncase "$*" in *"import "*) exit 1;; esac\nexec "%s/venv-real/bin/python" "$@"\n' "$S" > "$S/venv/bin/python"
antes="$(foto)"; ENTORNO="$S/propio" va volver "$id_A" --aceptar base --aceptar workflows
verificar "(ent e) si el código viejo no arranca en su entorno, corta sin cambiar nada" test "$RC" = 5 -a "$(foto)" = "$antes"

asegurar() { correr dependencias.sh asegurar "$1"; }
nuevo_mundo srv
mkdir -p "$S/medias/bin"; : > "$S/medias/pyvenv.cfg"; asegurar "$S/medias"
verificar "(ent f) un entorno a medias se rehace" test "$RC" = 0 -a -x "$S/medias/bin/python"
"$S/medias/bin/python" -m pip install -q uc-test-a==1.0; asegurar "$S/medias"
verificar "(ent f) uno sano no se toca" test "$RC" = 0 -a -z "$SALIDA" -a "$(de_entorno "$S/medias")" = "uc-test-a==1.0 "
rm -rf "$S"/medias/lib/python3*/site-packages/pip*; asegurar "$S/medias"
verificar "(ent g) uno que perdió pip se repara sin perder lo instalado" \
  test "$RC" = 0 -a "$(de_entorno "$S/medias")" = "uc-test-a==1.0 "

propio="$(sed -n 's/^VENV="${UC_VENV:-\(.*\)}"$/\1/p' "$HERE/deploy.sh")"
verificar "(ent h) los tres servicios usan el entorno en que instala deploy.sh" \
  test -n "$propio" -a "$(grep -h '^ExecStart=' "$HERE"/uc-copiloto-{web,worker,worker-soporte}.service | grep -c "^ExecStart=$propio/bin/python ")" = 3
COMPARTIDO=/opt/uc-copiloto; COMPARTIDO+=-venv
verificar "(ent h) ningún guion nombra el entorno compartido" \
  test -z "$(grep -rlF --exclude-dir=__pycache__ "$COMPARTIDO" "$HERE" "$HERE/../../scripts" "$HERE/../../apps/copiloto" || true)"

[ "$fallo" = 0 ] && echo "--- test_volver_atras: todo en verde ---"
exit "$fallo"
