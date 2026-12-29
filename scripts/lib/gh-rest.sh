#!/usr/bin/env bash
# gh-rest.sh — traduce a REST las llamadas `gh pr …` de los scripts de merge. Se usa con `source`.
#
# POR QUÉ: en las sesiones de Claude Code en la nube el proxy de GitHub rechaza GraphQL, y `gh pr` lo
# usa siempre (docs: cloud-environments.md §GitHub proxy). `gh api` REST sí pasa.
#
# Se activa sólo con CLAUDE_CODE_REMOTE=true (lo pone la nube) o UC_GH_REST=1 (para probarlo en
# local). Sin eso no define nada y los scripts usan el `gh` de siempre.
#
# Soporta lo que esos scripts piden, y ante cualquier otra cosa FALLA con 64 en vez de adivinar:
#   gh pr view <N> --json <campos> [--jq <filtro>]   ·   gh pr merge <N> --squash --match-head-commit <sha>
# El resto de los subcomandos pasa al `gh` real.

[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || [ "${UC_GH_REST:-}" = "1" ] || return 0

# owner/repo desde el remoto: en la nube `origin` puede apuntar al proxy y no a github.com, y ahí el
# comodín {owner}/{repo} de `gh` no resuelve. Los dos últimos segmentos valen en los dos casos.
_gh_rest_repo() {
  [ -n "${GH_REPO:-}" ] && { printf '%s' "$GH_REPO"; return 0; }
  git remote get-url origin 2>/dev/null | sed -E 's#/+$##; s#\.git$##; s#^.*[/:]([^/:]+/[^/]+)$#\1#'
}

_gh_rest_pr_view() {
  local n="$1" campos="$2" filtro="$3" repo pr checks='[]' sha c
  for c in ${campos//,/ }; do
    case "$c" in
      state|mergeable|mergeStateStatus|headRefOid|headRefName|mergeCommit|statusCheckRollup) ;;
      *) echo "[gh-rest] campo --json no soportado: '$c'" >&2; return 64 ;;
    esac
  done
  repo="$(_gh_rest_repo)"
  pr="$(command gh api "repos/$repo/pulls/$n")" || return 1
  case ",$campos," in *,statusCheckRollup,*)
    sha="$(printf '%s' "$pr" | jq -r '.head.sha')"
    checks="$(command gh api "repos/$repo/commits/$sha/check-runs?per_page=100")" || return 1
    checks="$(printf '%s' "$checks" | jq -c '[.check_runs[] | {name, startedAt: .started_at,
      status: ((.status // "") | ascii_upcase), conclusion: ((.conclusion // "") | ascii_upcase)}]')" ;;
  esac
  # `merge_commit_sha` en un PR abierto es el commit de PRUEBA de GitHub, no un merge: sólo vale si merged.
  printf '%s' "$pr" | jq -c --argjson checks "$checks" --arg campos "$campos" '
    { state: (if .merged then "MERGED" else (.state | ascii_upcase) end),
      mergeable: (if .mergeable == true then "MERGEABLE" elif .mergeable == false then "CONFLICTING" else "UNKNOWN" end),
      mergeStateStatus: ((.mergeable_state // "unknown") | ascii_upcase),
      headRefOid: .head.sha, headRefName: .head.ref,
      mergeCommit: (if .merged then {oid: .merge_commit_sha} else null end),
      statusCheckRollup: $checks }
    | with_entries(select(.key as $k | $campos | split(",") | index($k)))' \
  | jq -rc "${filtro:-.}"
}

gh() {
  [ "${1:-}" = "pr" ] || { command gh "$@"; return; }
  local sub="${2:-}" n="${3:-}" campos="" filtro="" prev="" a sha
  [[ "$n" =~ ^[0-9]+$ ]] || { echo "[gh-rest] falta el número de PR: gh $*" >&2; return 64; }
  for a in "$@"; do
    [ "$prev" = "--json" ] && campos="$a"
    [ "$prev" = "--jq" ] && filtro="$a"
    prev="$a"
  done
  case "$sub" in
    view)
      [ -n "$campos" ] || { echo "[gh-rest] 'pr view' sin --json no está soportado" >&2; return 64; }
      _gh_rest_pr_view "$n" "$campos" "$filtro" ;;
    merge)
      [ "$#" -eq 6 ] && [ "$4" = "--squash" ] && [ "$5" = "--match-head-commit" ] && [ -n "$6" ] \
        || { echo "[gh-rest] sólo 'pr merge <N> --squash --match-head-commit <sha>': gh $*" >&2; return 64; }
      # Con `sha`, GitHub rechaza el merge si alguien pusheó después de medir.
      sha="$6"
      command gh api -X PUT "repos/$(_gh_rest_repo)/pulls/$n/merge" -f merge_method=squash -f "sha=$sha" ;;
    *) echo "[gh-rest] subcomando no soportado: gh pr $sub" >&2; return 64 ;;
  esac
}
