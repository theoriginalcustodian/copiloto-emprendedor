#!/usr/bin/env bash
# deploy/copiloto/volver-atras.sh — guardar lo que corre en el VPS y volver a esa versión (E1.6).
# Corre DESDE la PC, como deploy.sh. La lógica del servidor vive en volver_atras_remoto.sh.
#
#   volver-atras.sh guardar [--motivo TEXTO] [--empieza]
#   volver-atras.sh listar
#   volver-atras.sh volver ID [--aceptar base] [--aceptar workflows]
#
# `--empieza` lo usa sólo deploy.sh: además de copiar, anota en el manifiesto que empieza una publicación.
#
# Parámetros (mismos nombres y defaults que deploy.sh):
#   UC_DEPLOY_HOST (unreal-copilot) · UC_DEPLOY_PATH (/opt/uc-repos/copiloto) · UC_ENV_DIR (/etc/unreal-copilot)
#   UC_VENV (/opt/uc-copiloto-app-venv) · COPILOTO_WEB_PORT (8099) · UC_POLLER_TIMEOUT (60)
#   UC_COPIAS_DIR (<UC_DEPLOY_PATH>-copias) · UC_COPIAS_MAX (6) · UC_UNIT_DIR (/etc/systemd/system)
#   UC_CANDADO_TOMADO=1  lo pasan deploy.sh y sync-web.sh, que ya tienen el candado.
#
# Salida: 0 bien · 1 falla · 2 mal uso · 3 copia inexistente o dañada · 4 versiones no compatibles ·
#         5 la versión vieja no importa.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOCAL="$(cd "$HERE/../.." && pwd)"
HOST="${UC_DEPLOY_HOST:-unreal-copilot}"
REMOTE="${UC_DEPLOY_PATH:-/opt/uc-repos/copiloto}"
ENVDIR="${UC_ENV_DIR:-/etc/unreal-copilot}"
VENV="${UC_VENV:-/opt/uc-copiloto-app-venv}"
WEB_PORT="${COPILOTO_WEB_PORT:-8099}"
COPIAS_DIR="${UC_COPIAS_DIR:-${REMOTE}-copias}"
COPIAS_MAX="${UC_COPIAS_MAX:-6}"
UNIT_DIR="${UC_UNIT_DIR:-/etc/systemd/system}"
POLLER_TIMEOUT="${UC_POLLER_TIMEOUT:-60}"

uso() {
  echo "uso: volver-atras.sh guardar [--motivo TEXTO] [--empieza] | listar | volver ID [--aceptar base] [--aceptar workflows]" >&2
  exit 2
}

[ "$#" -ge 1 ] || uso
MODO="$1"; shift
MOTIVO=""; EMPIEZA=0; ID=""; ACEPTA_BASE=0; ACEPTA_WORKFLOWS=0
case "$MODO" in
  guardar)
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --motivo) [ "$#" -ge 2 ] || uso; MOTIVO="$2"; shift 2 ;;
        --empieza) EMPIEZA=1; shift ;;
        *) uso ;;
      esac
    done ;;
  listar) [ "$#" -eq 0 ] || uso ;;
  volver)
    [ "$#" -ge 1 ] || uso
    ID="$1"; shift
    [[ "$ID" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$ ]] || { echo "ID inválido: '$ID'" >&2; uso; }
    while [ "$#" -gt 0 ]; do
      [ "$1" = --aceptar ] && [ "$#" -ge 2 ] || uso
      case "$2" in
        base) ACEPTA_BASE=1 ;;
        workflows) ACEPTA_WORKFLOWS=1 ;;
        *) uso ;;
      esac
      shift 2
    done ;;
  *) uso ;;
esac
[[ "$COPIAS_MAX" =~ ^[1-9][0-9]*$ ]] || { echo "UC_COPIAS_MAX tiene que ser un entero mayor que 0: '$COPIAS_MAX'" >&2; exit 2; }

if [ "$MODO" = volver ]; then
  # shellcheck source=dependencias.sh
  source "$HERE/dependencias.sh"
  deps_exigir_entorno "$LOCAL" "$VENV" || exit 1
fi

if [ "$MODO" != listar ] && [ "${UC_CANDADO_TOMADO:-}" != 1 ]; then
  # shellcheck source=guard-deploy.sh
  source "$HERE/guard-deploy.sh"
  UC_DEPLOY_FUERA_DE_MAIN=1 guard_deploy "$LOCAL" "volver-atras.sh" || exit 1
fi

if [ "$MODO" = volver ]; then
  echo "Esto repone el código, la web y los servicios. No vuelve atrás: los datos y las tablas de la base, las conversaciones que ya avanzaron, las tareas programadas, la configuración (.env), Caddy, los términos que la gente ya aceptó ni la app instalada en los teléfonos."
fi

# ssh junta los argumentos en un solo texto y el servidor los vuelve a partir: cada uno viaja con %q, y
# los vacíos con un sentinel (ARGVSSHVACIO, ver deploy.sh).
argumentos=("$MODO" "$REMOTE" "$ENVDIR" "$VENV" "$WEB_PORT" "$COPIAS_DIR" "$COPIAS_MAX" "$UNIT_DIR"
  "$MOTIVO" "$EMPIEZA" "$ID" "$ACEPTA_BASE" "$ACEPTA_WORKFLOWS" "$POLLER_TIMEOUT")
citados=()
for a in "${argumentos[@]}"; do
  [ -n "$a" ] || a=__UC_VACIO__
  citados+=("$(printf '%q' "$a")")
done
# Sin `exec`: el `trap` del candado tiene que correr al salir. `set -e` propaga el código remoto.
cat "$HERE/dependencias.sh" "$HERE/volver_atras_remoto.sh" | ssh "$HOST" bash -s -- "${citados[@]}"
