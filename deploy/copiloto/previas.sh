#!/usr/bin/env bash
# deploy/copiloto/previas.sh — ¿se puede publicar, o volver atrás? Una respuesta SI/NO por condición.
# Corre DESDE la PC, como deploy.sh, desde la segunda publicación. Sólo lee: mide acá el árbol y las
# pruebas, manda previas_remoto.py a una carpeta temporal del servidor (se borra al salir) y muestra su salida.
#
#   previas.sh publicar | volver
#
# Parámetros (mismos nombres y defaults que deploy.sh): UC_DEPLOY_HOST · UC_DEPLOY_PATH · UC_ENV_DIR ·
#   UC_VENV · UC_PUBLIC_HOST · UC_COPIA_NEGOCIO_DIR (/var/backups/uc/negocio) · UC_DISCO_MIN_GB (5) ·
#   UC_PREVIAS_TIEMPO (90, segundos por condición) · UC_COPILOTO_SUBDOMAIN · UC_BASE_DOMAIN · UC_ENV_E2E_PATH
#
# Salida: 0 todas SI · 1 alguna NO · 2 mal uso · 3 ninguna NO pero alguna no se pudo medir.
set -uo pipefail

case "$#:${1:-}" in
  1:publicar|1:volver) MODO="$1" ;;
  *) echo "uso: previas.sh publicar|volver" >&2; exit 2 ;;
esac

LOCAL="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HOST="${UC_DEPLOY_HOST:-unreal-copilot}"
REMOTE="${UC_DEPLOY_PATH:-/opt/uc-repos/copiloto}"
ENVDIR="${UC_ENV_DIR:-/etc/unreal-copilot}"
VENV="${UC_VENV:-/opt/uc-copiloto-app-venv}"

SHA="?"; MAIN="?"; SUCIOS="?"; JOBS="?"; E2E="?"
if [ "$MODO" = publicar ]; then
  SHA="$(git -C "$LOCAL" rev-parse HEAD 2>/dev/null)" || SHA="?"
  # `ls-remote`: la punta de main sin escribir nada en el repo local.
  MAIN="$(git -C "$LOCAL" ls-remote origin refs/heads/main 2>/dev/null | cut -f1)"
  # bajar-version.sh instala en el servidor un commit de main que puede no ser la punta: ahí vale ser ancestro.
  if [ -n "${UC_PREVIAS_ANCESTRO_DE_MAIN:-}" ] && git -C "$LOCAL" merge-base --is-ancestor "$SHA" origin/main 2>/dev/null; then
    MAIN="$SHA"
  fi
  if estado="$(git --no-optional-locks -C "$LOCAL" status --porcelain 2>/dev/null)"; then
    SUCIOS="$(printf '%s\n' "$estado" | grep -v '^?? \.ci-recibos/' | grep -c . || true)"
  fi
  # La misma búsqueda que hace deploy.sh; sólo dice si el archivo está, nunca lo lee.
  if source "$LOCAL/deploy/copiloto/durabilidad-gate.sh" 2>/dev/null; then
    if uc_durabilidad_env_e2e "$LOCAL" >/dev/null; then E2E=si; else E2E=no; fi
  fi
  # REST (`gh api`): sirve también donde GraphQL no. Sólo cuentan las corridas pedidas sobre este sha.
  repo="${GH_REPO:-$(git -C "$LOCAL" remote get-url origin 2>/dev/null | sed -E 's#/+$##; s#\.git$##; s#^.*[/:]([^/:]+/[^/]+)$#\1#')}"
  if corrida="$(gh api "repos/$repo/actions/workflows/tests.yml/runs?head_sha=$SHA&event=workflow_dispatch&per_page=1" \
                  --jq '.workflow_runs[0].id // "ninguna"' 2>/dev/null)"; then
    if [ "$corrida" = ninguna ]; then
      JOBS=ninguna
    elif [[ "$corrida" =~ ^[0-9]+$ ]]; then
      JOBS="$(gh api "repos/$repo/actions/runs/$corrida/jobs?per_page=100&filter=latest" \
                --jq '[.jobs[] | .name + "=" + (.conclusion // "pendiente")] | join(",")' 2>/dev/null)" || JOBS="?"
    fi
  fi
fi

args=("$MODO" --repo "$REMOTE" --env-dir "$ENVDIR" --venv "$VENV"
  --copia-dir "${UC_COPIA_NEGOCIO_DIR:-/var/backups/uc/negocio}" --disco-min-gb "${UC_DISCO_MIN_GB:-5}"
  --web-host "${UC_PUBLIC_HOST:-copilotoemprendedor.duckdns.org},${UC_COPILOTO_SUBDOMAIN:-copiloto}.${UC_BASE_DOMAIN:-178-105-191-1.sslip.io}"
  --tiempo "${UC_PREVIAS_TIEMPO:-90}" --env-e2e "$E2E"
  --sha "${SHA:-?}" --main "${MAIN:-?}" --sucios "${SUCIOS:-?}" --jobs "${JOBS:-?}")
citados="$(printf '%q ' "${args[@]}")"  # ssh junta los argumentos y el servidor los vuelve a partir
venv_citado="$(printf '%q' "$VENV")"

salida="$(mktemp)"
trap 'rm -f "$salida"' EXIT
tar -C "$LOCAL" -czf - deploy/copiloto/previas_remoto.py deploy/copiloto/dependencias.sh requirements.txt \
    apps/copiloto/serve.py apps/copiloto/worker_b.py apps/copiloto/worker_soporte.py packages/core/src/legal.ts \
  | ssh "$HOST" "d=\$(mktemp -d) && trap 'rm -rf \"\$d\"' EXIT && tar -C \"\$d\" -xzf - && $venv_citado/bin/python -I -B \"\$d/deploy/copiloto/previas_remoto.py\" $citados" \
  | tee "$salida"
codigo=("${PIPESTATUS[@]}")

# Cortado a mitad de línea: lo que se agregue va en una línea propia.
[ -z "$(tail -c1 "$salida")" ] || echo
# Sin la línea de veredicto, el código no dice nada de las condiciones: no se midió.
if ! grep -q "^VEREDICTO $MODO:" "$salida"; then
  echo "VEREDICTO $MODO: NO SE PUDO · el servidor no contestó (código ${codigo[1]})"
  exit 3
fi
# Otro código: la conexión o el proceso del servidor terminaron mal después del veredicto. No se da por medido.
case "${codigo[1]}" in
  0|1|3) exit "${codigo[1]}" ;;
  *) echo "VEREDICTO $MODO: NO SE PUDO · terminó mal después del veredicto (código ${codigo[1]})"; exit 3 ;;
esac
