#!/usr/bin/env bash
# En la nube `gh pr` está bloqueado: ci-verde.sh y mergear-pr.sh tienen que medir y mergear SÓLO con
# `gh api`. El stub replica al proxy: cualquier `gh pr` falla como falla allá.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"; fallos=0
ok()  { echo "✅ $1"; }
mal() { echo "❌ $1"; fallos=$((fallos+1)); }

cat > "$T/bin/gh" <<'S'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$LOG"
[ "$1" = api ] || { echo "GitHub GraphQL is not available from Claude Code sessions" >&2; exit 1; }
case "$*" in
  *"-X PUT"*/pulls/7/merge*) touch "$MERGEADO"
    [ -z "${GANA_OTRO:-}" ] || { echo "Head branch was modified" >&2; exit 1; }
    echo '{"merged":true}' ;;
  *check-runs*) for j in backend core web mobile lint drift; do
      c='"success"'; s=completed
      [ "$j" = "${ROJO:-}" ] && c='"failure"'
      [ "$j" = "${CORRE:-}" ] && { c=null; s=in_progress; }
      echo "{\"name\":\"$j\",\"status\":\"$s\",\"conclusion\":$c,\"started_at\":\"2026-01-01T00:00:00Z\"}"
    done | jq -sc '{check_runs:.}' ;;
  */pulls/7) m=false; e=open; [ -f "$MERGEADO" ] && { m=true; e=closed; [ -z "${GANA_OTRO:-}" ] || PUNTA="$OTRO"; }
    echo "{\"state\":\"$e\",\"merged\":$m,\"mergeable\":${MERGEABLE:-true},\"mergeable_state\":\"clean\",\"merge_commit_sha\":\"feedbeef00\",\"head\":{\"sha\":\"${PUNTA:-$REVISADO}\",\"ref\":\"rama-inexistente-gh-rest\"}}" ;;
  *) echo "endpoint no declarado: $*" >&2; exit 64 ;;
esac
S
chmod +x "$T/bin/gh"
export LOG="$T/log" MERGEADO="$T/mergeado" GH_REPO=dueno/repo PATH="$T/bin:$PATH"
unset UC_GH_REST
export REVISADO=1111111111111111111111111111111111111111 OTRO=2222222222222222222222222222222222222222

caso() { # <nombre> <rc esperado> <VAR=valor…>
  local nombre="$1" espera="$2" rc; shift 2; : > "$LOG"
  env "$@" bash "$ROOT/scripts/ci-verde.sh" 7 >"$T/out" 2>&1; rc=$?
  [ "$rc" -eq "$espera" ] && ok "$nombre (rc=$rc)" || { mal "$nombre: rc=$rc, esperaba $espera"; cat "$T/out"; }
}
caso "verde"                    0 CLAUDE_CODE_REMOTE=true
grep -q '^pr ' "$LOG" && mal "usó 'gh pr', bloqueado en la nube" || ok "no usó 'gh pr'"
caso "un job rojo"              1 CLAUDE_CODE_REMOTE=true ROJO=web
caso "un job corriendo"         3 CLAUDE_CODE_REMOTE=true CORRE=backend
caso "conflicto"                4 CLAUDE_CODE_REMOTE=true MERGEABLE=false
# Control: fuera de la nube el traductor queda inerte y el `gh pr` bloqueado se nota.
caso "sin nube no traduce"      2 CLAUDE_CODE_REMOTE=
grep -q '^pr ' "$LOG" && ok "sin nube usa 'gh pr'" || mal "sin nube debía usar 'gh pr'"

# Merge: con un job rojo no mergea; en verde mergea fijando el sha medido.
CLAUDE_CODE_REMOTE=true ROJO=web bash "$ROOT/scripts/mergear-pr.sh" 7 "$REVISADO" >"$T/out" 2>&1
[ -f "$MERGEADO" ] && mal "mergeó en rojo" || ok "en rojo no mergea"
: > "$LOG"
CLAUDE_CODE_REMOTE=true PUNTA="$OTRO" bash "$ROOT/scripts/mergear-pr.sh" 7 "$REVISADO" >"$T/out" 2>&1; rc=$?
[ "$rc" -eq 6 ] && [ ! -f "$MERGEADO" ] && ok "la punta no es lo revisado: no mergea (rc=6)" || { mal "punta distinta: rc=$rc"; cat "$T/out"; }
: > "$LOG"
# Mientras se miraba el CI, otro mergeó otra punta: GitHub rechaza la nuestra y el PR figura MERGED.
CLAUDE_CODE_REMOTE=true GANA_OTRO=1 bash "$ROOT/scripts/mergear-pr.sh" 7 "$REVISADO" >"$T/out" 2>&1; rc=$?
[ "$rc" -eq 7 ] && ok "entró otra punta durante el CI: lo dice (rc=7)" || { mal "carrera: rc=$rc"; cat "$T/out"; }
rm -f "$MERGEADO"; : > "$LOG"
CLAUDE_CODE_REMOTE=true bash "$ROOT/scripts/mergear-pr.sh" 7 "$REVISADO" >"$T/out" 2>&1
grep -q "PUT repos/dueno/repo/pulls/7/merge -f merge_method=squash -f sha=$REVISADO" "$LOG" \
  && grep -q 'MERGED en el remoto' "$T/out" && ok "en verde mergea con el sha revisado" || { mal "merge"; cat "$T/out" "$LOG"; }

# Un campo o subcomando que nadie declaró falla, no se inventa.
( export CLAUDE_CODE_REMOTE=true; . "$ROOT/scripts/lib/gh-rest.sh"
  gh pr view 7 --json title >/dev/null 2>&1; [ $? -eq 64 ] && gh pr close 7 >/dev/null 2>&1; [ $? -eq 64 ] ) \
  && ok "lo no soportado falla con 64" || mal "lo no soportado no falló con 64"

[ "$fallos" -eq 0 ] && echo "OK" || { echo "$fallos fallo(s)"; exit 1; }
