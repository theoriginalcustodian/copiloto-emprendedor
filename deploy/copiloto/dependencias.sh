#!/usr/bin/env bash
# deploy/copiloto/dependencias.sh — los paquetes de Python del servidor, con las versiones de requirements.txt (E1.7e).
#
#   dependencias.sh comprobar <venv> <requirements>   dice qué cambiaría; no cambia nada
#   dependencias.sh aplicar   <venv> <requirements>   instala y comprueba que haya quedado así
#   dependencias.sh foto      <venv>                  escribe lo instalado (`pip freeze`)
#
# No desinstala nada. También viaja delante de volver_atras_remoto.sh, que usa sus funciones: por eso
# todo es función y sólo se ejecuta cuando se invoca como programa.
set -euo pipefail

deps_pip() { local venv="$1"; shift; "$venv/bin/python" -I -m pip --disable-pip-version-check "$@"; }

deps_foto() { deps_pip "$1" freeze; }

deps_comprobar() {
  local salida
  if ! salida="$(deps_pip "$1" install --dry-run -r "$2" 2>&1)"; then
    printf '%s\n' "$salida" >&2
    echo "ERROR: no se pueden instalar las versiones de $2; no se cambió nada." >&2
    return 1
  fi
  grep '^Would install' <<<"$salida" || echo "Los paquetes ya son los de requirements.txt."
}

deps_aplicar() {
  local chequeo
  deps_pip "$1" install -q -r "$2" || { echo "ERROR: falló la instalación de $2." >&2; return 1; }
  chequeo="$(deps_pip "$1" check 2>&1)" && chequeo="" || true
  "$1/bin/python" -I - "$2" "$chequeo" <<'PY'
import re, sys
from importlib.metadata import distributions


def norm(nombre):
    return re.sub(r"[-_.]+", "-", nombre).lower()


pedidos = {}
for linea in open(sys.argv[1], encoding="utf-8"):
    linea = linea.split("#", 1)[0].strip()
    if not linea:
        continue
    m = re.fullmatch(r"([A-Za-z0-9._-]+)==([^\s;=]+)", linea)
    if not m:
        sys.exit(f"ERROR: se esperaba nombre==versión en requirements.txt y hay: {linea!r}")
    pedidos[norm(m[1])] = m[2]
puestos = {}
for d in distributions():
    puestos.setdefault(norm(d.metadata["Name"]), d.version)

mal = [f"{n}: pedido {v}, instalado {puestos.get(n, 'ninguno')}" for n, v in pedidos.items() if puestos.get(n) != v]
rotos = []
for aviso in sys.argv[2].splitlines():
    print(f"AVISO pip check: {aviso}", file=sys.stderr)
    if {norm(p) for p in re.findall(r"[A-Za-z0-9._-]+", aviso)} & set(pedidos):
        rotos.append(aviso)
otros = sorted(set(puestos) - set(pedidos) - {"pip", "setuptools", "wheel"})
if otros:
    print("Instalados que requirements.txt no nombra (no se tocan): " + ", ".join(otros))
if mal or rotos:
    sys.exit("ERROR: las dependencias no quedaron como dice requirements.txt:\n  " + "\n  ".join(mal + rotos))
print(f"Dependencias comprobadas: {len(pedidos)} paquetes con su versión exacta.")
PY
}

deps_uso() { echo "uso: dependencias.sh comprobar|aplicar <venv> <requirements> | foto <venv>" >&2; exit 2; }

# Por `ssh … bash -s` BASH_SOURCE viene vacío: ahí sólo se definen las funciones.
if [ "${BASH_SOURCE[0]:-}" = "$0" ]; then
  case "${1:-}" in
    comprobar|aplicar) [ "$#" -eq 3 ] || deps_uso; "deps_$1" "$2" "$3" ;;
    foto) [ "$#" -eq 2 ] || deps_uso; deps_foto "$2" ;;
    *) deps_uso ;;
  esac
fi
