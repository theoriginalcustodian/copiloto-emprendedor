#!/usr/bin/env bash
# comprobar-direccion.sh <apk, carpeta o paquete> <dirección esperada>
#
# Lee el paquete ya compilado y dice a qué servidor le habla. Hace falta porque la memoria de Metro puede
# dejar una dirección vieja adentro aunque las variables de esta corrida estén bien.
#   0  está la esperada y no está la de producción
#   1  no está la esperada, o está la de producción
#   2  no se pudo mirar
set -euo pipefail

no_pude() { echo "comprobar-direccion: no pude mirar: $*" >&2; exit 2; }

[ $# -eq 2 ] || no_pude "uso: $0 <apk, carpeta o paquete> <dirección esperada>"
destino=$1
esperada=$2
[ -n "$esperada" ] || no_pude "la dirección esperada está vacía"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# La de producción sale de `eas.json`: todas las que fijen sus perfiles, sin `https://`.
producciones="$(node -e '
  const perfiles = Object.values(require(process.argv[1]).build);
  for (const p of perfiles) {
    const base = p.env && p.env.EXPO_PUBLIC_API_BASE;
    if (base) console.log(new URL(base).host);
  }
' "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/eas.json")" || no_pude "no se pudo leer eas.json"
[ -n "$producciones" ] || no_pude "eas.json no fija ninguna dirección de producción"

paquetes=()
if [ -d "$destino" ]; then
  find "$destino" -type f \( -name '*.hbc' -o -name '*.js' -o -name '*.bundle' \) -print0 > "$tmp/lista" \
    || no_pude "no se pudo recorrer $destino"
  mapfile -d '' paquetes < "$tmp/lista"
elif [ -f "$destino" ] && [[ "$destino" == *.apk ]]; then
  # A un archivo y no por tubería: con `pipefail`, `unzip -p … | grep -q` da «no está» cuando sí está.
  unzip -p "$destino" assets/index.android.bundle > "$tmp/paquete" || no_pude "$destino no trae el paquete"
  paquetes=("$tmp/paquete")
elif [ -f "$destino" ]; then
  paquetes=("$destino")
fi
[ ${#paquetes[@]} -gt 0 ] || no_pude "no hay ningún paquete en $destino"

# 0 = está · 1 = no está. Cualquier otra salida de grep es que no se pudo leer.
esta() {
  local rc=0
  grep -aqF -e "$1" -- "${paquetes[@]}" || rc=$?
  [ "$rc" -le 1 ] || no_pude "no se pudo leer $destino"
  return "$rc"
}

while IFS= read -r produccion; do
  if esta "$produccion"; then
    echo "comprobar-direccion: el paquete trae la dirección de producción ($produccion)" >&2
    exit 1
  fi
done <<< "$producciones"

if ! esta "$esperada"; then
  echo "comprobar-direccion: el paquete no trae $esperada" >&2
  exit 1
fi
echo "comprobar-direccion: ok, el paquete trae $esperada y no la de producción"
