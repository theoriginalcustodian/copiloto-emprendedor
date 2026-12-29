#!/usr/bin/env bash
# test-mergear-pr-veredicto-en-el-remoto.sh — el veredicto del merge es el ESTADO en el remoto,
# nunca el exit code de `gh`.
#
# Caso real, dos veces el 2026-09-30 (PR #747 y #748): `gh pr merge --squash --delete-branch` sale
# **rc=1 con el merge YA hecho** porque `main` está tomado por otro de los 15 worktrees. El merge
# remoto ocurrió; falla la fase LOCAL posterior — y el borrado de la rama, que va después en la
# misma invocación, **queda sin ejecutar**. Un rc=1 leído como fallo hace repetir un merge ya hecho;
# leído como éxito deja la rama viva. Los dos errores salen del mismo lugar: mirar el exit code.
#
#   1. gh AUSENTE      → exit 2, código propio: «no pude medir» ≠ «no verde»
#   2. PR NO VERDE     → exit 1 y el merge NO se invoca (no es un interruptor ciego)
#   3. rc=1 + MERGED   → sigue, avisa que era la fase local, y BORRA la rama    ← el caso real
#   4. rc=0 sin MERGED → exit 3: el remoto manda, aunque gh diga que salió bien ← el inverso
#   5. rama sobrevive  → exit 4: mergeado pero a medias, y lo dice
#   6. ya MERGED       → idempotente: no reintenta el merge, sólo cierra la rama
#   7. otra punta      → exit 6 y el merge NO se invoca: lo que está en el PR no es lo que se revisó
#   7.bis MERGED con otra punta → exit 7 y la rama NO se borra
#   8. sin sha         → exit 64 antes de medir nada
#
# Los casos 2 y 4 son los que impiden que esto sea un sello: sin ellos, un script que mergeara sin
# mirar el gate, o que confiara en el `rc=0` de gh, pasaría el resto igual
# (`memoria/un-mecanismo-roto-hacia-el-no-no-da-sintoma.md`).
#
# ⚠️ Nada de backticks en los mensajes: dentro de comillas dobles bash los ejecuta. La primera
# versión de este archivo tenía ``gh pr merge`` en un texto y **corrió el gh real**, fuera del stub
# y con el PATH de la máquina. Salió verde igual — el test pasaba mientras ejecutaba algo que no
# había previsto (`memoria/probar-que-el-instrumento-miente-no-te-exime-de-leer-lo-que-senala.md`).
set -uo pipefail
# El `gh` de este test es un stub del camino normal: en la nube, gh-rest.sh lo traduciría a REST.
unset CLAUDE_CODE_REMOTE UC_GH_REST
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="${MERGEAR_BAJO_PRUEBA:-$ROOT/scripts/mergear-pr.sh}"
[ -f "$SCRIPT" ] || { echo "no existe $SCRIPT"; exit 1; }
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fallos=0
ok()  { printf '  OK   %s\n' "$1"; }
mal() { printf '  MAL  %s\n' "$1"; fallos=$((fallos+1)); }
echo "test-mergear-pr-veredicto-en-el-remoto"

BASH_BIN="$(command -v bash)"
REVISADO=1111111111111111111111111111111111111111
mkdir -p "$T/bin"
# shellcheck source=scripts/lib/gh-stub.sh
. "$ROOT/scripts/lib/gh-stub.sh"

# 🔴 ERA EL QUINTO STUB WILDCARD, y mi propio inventario lo nombraba. El header de
# `scripts/lib/gh-stub.sh` cita «5 stubs wildcard, 4 de ellos en test-ci-verde-veredicto-monotono.sh»
# — o sea el fix de STUBGH (`3de96b14`) cubrio CUATRO y dejo vivo justo al que contaba aparte, porque
# vive en un archivo que ese PR no tocaba. **Un inventario que nombra el hueco no lo tapa**, y el
# hueco quedo en el unico lugar donde nadie iba a mirar: el que el propio texto declaraba como «el
# otro».
#
# Lo que el `*)` hacia: devolver el array del rollup ante CUALQUIER invocacion. Cadena del rojo de
# #772, medida por auditoria con diferencial de una variable: `mergear-pr.sh:46` delega el gate a
# `ci-verde.sh` -> este pide `--json mergeable,mergeStateStatus --jq` -> el fake cae en su `*)` y le
# devuelve el rollup -> `ci-verde.sh` sale 2 («SIN MEDIR: no informa si el PR es mergeable») ->
# `mergear-pr.sh` frena en el Paso 1 con rc=1, y el Caso 4 esperaba 3.
#
# El parche comodo —ensenarle a este fake a contestar `MERGEABLE/CLEAN`— deja el `*)` vivo y el
# proximo campo vuelve a romper igual. Por eso se migra al helper, que falla con rc=64 ante un
# `--json` no declarado. El fake propio tampoco implementaba `--jq`, que `gh` aplica del lado del
# CLIENTE: ahi murio el primer intento de arreglarlo.
fabricar_gh_stub "$T/bin"
rollup_con() {   # rollup_con <conclusion-del-primer-job> -> JSON para GH_STUB_ROLLUP
  printf '[{"name":"backend","conclusion":"%s","status":"COMPLETED"},' "$1"
  printf '{"name":"core","conclusion":"SUCCESS","status":"COMPLETED"},'
  printf '{"name":"web","conclusion":"SUCCESS","status":"COMPLETED"},'
  printf '{"name":"mobile","conclusion":"SUCCESS","status":"COMPLETED"},'
  printf '{"name":"lint","conclusion":"SUCCESS","status":"COMPLETED"},'
  printf '{"name":"drift","conclusion":"SUCCESS","status":"COMPLETED"}]'
}

# `git` de mentira: la rama "existe" mientras exista su archivo marca.
cat > "$T/bin/git" <<'STUB'
#!/usr/bin/env bash
case "$1" in
  ls-remote) [ -f "$MARCA_RAMA" ] && echo "deadbeef	refs/heads/plan/rama-de-prueba"; exit 0 ;;
  push)      [ "${RAMA_INDESTRUCTIBLE:-0}" = "1" ] || rm -f "$MARCA_RAMA"; exit 0 ;;
  *)         exit 0 ;;
esac
STUB
chmod +x "$T/bin/git"

correr() {   # correr <nombre=valor>... -> deja $rc y $out; la rama arranca EXISTIENDO
  : > "$T/testigo-merge"; : > "$T/marca-rama"
  out="$(env "$@" GH_STUB_MERGE_TESTIGO="$T/testigo-merge" MARCA_RAMA="$T/marca-rama" GH_STUB_ROLLUP="${ROLLUP:-$(rollup_con SUCCESS)}" GH_STUB_HEADREF="plan/rama-de-prueba" GH_STUB_HEADOID="${PUNTA:-$REVISADO}" PATH="$T/bin:$PATH" "$BASH_BIN" "$SCRIPT" 999 ${REV-$REVISADO} 2>&1)"
  rc=$?
}
testigo_vacio() { [ ! -s "$T/testigo-merge" ]; }
rama_existe()   { [ -f "$T/marca-rama" ]; }

echo "-- Caso 1: gh AUSENTE"
ROLLUP="$(rollup_con SUCCESS)"
: > "$T/marca-rama"
out="$(PATH="" MARCA_RAMA="$T/marca-rama" "$BASH_BIN" "$SCRIPT" 999 "$REVISADO" 2>&1)"; rc=$?
if [ "$rc" -eq 2 ]; then ok "exit 2: no-pude-medir no se confunde con no-verde"
else mal "rc=$rc; compartir exit con no-verde obliga al mensaje a elegir una causa"; fi

echo "-- Caso 2: PR NO VERDE"
ROLLUP="$(rollup_con FAILURE)"
correr GH_STUB_STATE=OPEN
if [ "$rc" -eq 1 ] && testigo_vacio; then
  ok "exit 1 sin invocar el merge: el gate frena"
else mal "rc=$rc testigo=$(wc -c < "$T/testigo-merge")B; iba a mergear con un job en FAILURE"; fi

echo "-- Caso 2.bis: el CI TODAVÍA CORRIENDO no es «no verde»"
# Este script DELEGA el gate, así que hereda las fusiones de `ci-verde.sh`. Con los 6 jobs
# IN_PROGRESS/QUEUED y CERO fallados (el estado real del PR #948, medido por auditoría el
# 2026-10-08) el gate da rc=3 y esto tiene que salir por 5, no por el 1 del Caso 2: el mensaje
# de «no está verde» manda a mirar código que no tiene nada. El testigo sigue vacío en los dos
# casos — lo que cambia no es si frena, es QUÉ noticia da.
rollup_corriendo() {
  printf '[{"name":"backend","conclusion":"","status":"IN_PROGRESS"},'
  printf '{"name":"core","conclusion":"","status":"IN_PROGRESS"},'
  printf '{"name":"web","conclusion":"","status":"QUEUED"},'
  printf '{"name":"mobile","conclusion":"","status":"QUEUED"},'
  printf '{"name":"lint","conclusion":"","status":"IN_PROGRESS"},'
  printf '{"name":"drift","conclusion":"","status":"IN_PROGRESS"}]'
}
ROLLUP="$(rollup_corriendo)"
correr GH_STUB_STATE=OPEN
if [ "$rc" -eq 5 ] && testigo_vacio; then
  ok "exit 5 sin invocar el merge: «corriendo» no se confunde con «falló»"
else mal "rc=$rc (esperaba 5) testigo=$(wc -c < "$T/testigo-merge")B; con rc=1 el mensaje manda a cazar un bug inexistente"; fi
case "$out" in *"NO está verde"*) mal "2.bis dijo «NO está verde» con cero jobs fallados" ;; esac

echo "-- Caso 3: gh rc=1 y el remoto dice MERGED (el caso real)"
ROLLUP="$(rollup_con SUCCESS)"
correr GH_STUB_STATE=MERGED GH_STUB_MERGE_RC=1
if [ "$rc" -eq 0 ] && ! rama_existe; then ok "rc=0 y rama borrada, aunque gh hubiera fallado"
else mal "rc=$rc rama=$(rama_existe && echo presente || echo borrada); salida: $(tr '\n' '|' <<<"$out" | cut -c1-160)"; fi

echo "-- Caso 4: el remoto NO dice MERGED aunque gh saliera 0"
correr GH_STUB_STATE=OPEN GH_STUB_MERGE_RC=0
if [ "$rc" -eq 3 ] && grep -q -- "--match-head-commit $REVISADO" "$T/testigo-merge"; then ok "exit 3: el remoto manda sobre el rc=0 de gh"
else mal "rc=$rc; un rc=0 no puede declarar mergeado lo que el remoto dice OPEN"; fi

echo "-- Caso 5: la rama sobrevive al borrado"
correr GH_STUB_STATE=MERGED RAMA_INDESTRUCTIBLE=1
if [ "$rc" -eq 4 ] && grep -q "a medias" <<<"$out"; then
  ok "exit 4 y lo nombra: mergeado pero el trabajo quedo a medias"
else mal "rc=$rc; la rama huerfana necesita un codigo propio"; fi

echo "-- Caso 6: PR ya MERGED, idempotente"
correr GH_STUB_STATE=MERGED
if [ "$rc" -eq 0 ] && testigo_vacio; then
  ok "no reinvoco el merge y cerro la rama (corrible N veces)"
else mal "rc=$rc testigo=$(wc -c < "$T/testigo-merge")B; reintentar un merge hecho es el otro modo de fallar"; fi

echo "-- Caso 7: la punta del PR no es el sha revisado"
PUNTA=2222222222222222222222222222222222222222 correr GH_STUB_STATE=OPEN
if [ "$rc" -eq 6 ] && testigo_vacio && rama_existe; then ok "exit 6 sin invocar el merge"
else mal "rc=$rc testigo=$(wc -c < "$T/testigo-merge")B; iba a mergear algo que nadie reviso"; fi

echo "-- Caso 7.bis: ya MERGED, con una punta que no es la revisada"
PUNTA=2222222222222222222222222222222222222222 correr GH_STUB_STATE=MERGED
if [ "$rc" -eq 7 ] && testigo_vacio && rama_existe; then ok "exit 7 y la rama sigue: hay que mirar que entro"
else mal "rc=$rc rama=$(rama_existe && echo presente || echo borrada); daria por bueno lo que nadie reviso"; fi

echo "-- Caso 8: sin sha, o abreviado"
for corto in "" 11111111; do
  REV="$corto" correr GH_STUB_STATE=OPEN
  if [ "$rc" -eq 64 ] && testigo_vacio; then ok "exit 64 con sha '$corto'"
  else mal "rc=$rc con sha '$corto'"; fi
done

echo
if [ "$fallos" -eq 0 ]; then
  echo "TODO VERDE -- el veredicto sale del remoto, y la rama se cierra o se denuncia"
  exit 0
fi
echo "$fallos fallo(s)"; exit 1
