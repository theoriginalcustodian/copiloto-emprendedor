#!/usr/bin/env bash
# `gh` de reemplazo para previas.sh en el servidor (lo instala bajar-version.sh con el nombre `gh`): sólo
# `gh api RUTA --jq FILTRO`, contra la API pública y sin credencial (el repo es público).
set -euo pipefail
[ "$#" -eq 4 ] && [ "$1" = api ] && [ "$3" = --jq ] || { echo "gh de reemplazo: uso no soportado" >&2; exit 2; }
curl -fsS --max-time 30 -H 'User-Agent: uc-bajar-version' "https://api.github.com/$2" | jq -r "$4"
