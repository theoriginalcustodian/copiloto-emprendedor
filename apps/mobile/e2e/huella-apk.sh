#!/usr/bin/env bash
# huella-apk.sh [raíz del repo] — huella de todo lo que puede cambiar el APK de prueba. Lee lo versionado en
# HEAD, más las versiones de Node y de la imagen del ejecutor. Si dos corridas dan la misma, el APK sirve.
#   0  imprime sólo la huella (64 hexadecimales)
#   2  no se pudo calcular (el motivo va a stderr)
set -Eeuo pipefail

no_pude() { echo "huella-apk: $*" >&2; exit 2; }
trap 'no_pude "falló la línea $LINENO"' ERR

# Lo que NO entra: expresiones ancladas al inicio de la ruta. Todo lo demás entra, también lo desconocido.
# Regla: ante la duda, no se agrega (de más se compila; de menos se prueba un APK viejo).
# `apps/mobile/app/` no tiene excepción para pruebas: expo-router toma toda esa carpeta.
EXCLUIR=(
  'apps/mobile/e2e/flujos/'
  'apps/mobile/e2e/scripts/'
  'apps/mobile/e2e/web/'
  'apps/mobile/e2e/recorrida/'
  'apps/mobile/e2e/README\.md$'
  'apps/mobile/e2e/correr-android\.sh$'
  'apps/mobile/e2e/correr-web\.sh$'
  'apps/mobile/e2e/preparar-maestro\.sh$'
  'apps/mobile/e2e/comprobar-arranque\.sh$'
  'apps/mobile/src/.*\.test\.tsx?$'
  'packages/.*\.test\.tsx?$'
  'docs/'
  'memoria/'
  'motor/'
  'apps/copiloto/'
  'apps/copiloto-web/'
  'deploy/'
  'spikes/'
  'scripts/'
  'Prototipo frontend/'
  '[^/]*\.md$'
)
# Si falta alguno, se está mirando otra cosa.
NECESARIOS=(package-lock.json apps/mobile/app.json apps/mobile/e2e/compilar-apk.sh)

raiz="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}"
[ -n "${ImageOS:-}" ] || no_pude "falta ImageOS"
[ -n "${ImageVersion:-}" ] || no_pude "falta ImageVersion"
node_version="$(node -v)" || no_pude "no se pudo leer la versión de Node"
[ -n "$node_version" ] || no_pude "node -v no dijo nada"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# `--full-tree`: la misma lista, con rutas desde la raíz, se llame desde la carpeta que se llame.
git -C "$raiz" ls-tree -r --full-tree -z HEAD > "$tmp/arbol" || no_pude "git no pudo listar $raiz"

excluido="^($(IFS='|'; echo "${EXCLUIR[*]}"))"
declare -A entraron=()
cuantos=0
while IFS= read -r -d '' renglon; do
  ruta="${renglon#*$'\t'}"
  [[ "$ruta" =~ $excluido ]] && continue
  printf '%s\0' "$renglon"
  entraron["$ruta"]=1
  cuantos=$((cuantos + 1))
done < "$tmp/arbol" > "$tmp/entrada"

[ "$cuantos" -gt 0 ] || no_pude "la lista quedó vacía"
for necesario in "${NECESARIOS[@]}"; do
  [ -n "${entraron[$necesario]:-}" ] || no_pude "no está $necesario"
done

printf 'node=%s\nImageOS=%s\nImageVersion=%s\n' "$node_version" "$ImageOS" "$ImageVersion" >> "$tmp/entrada"
huella="$(sha256sum < "$tmp/entrada")"
echo "${huella%% *}"
