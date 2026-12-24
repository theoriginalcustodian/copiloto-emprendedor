#!/usr/bin/env bash
# correr-web.sh [etiqueta] — corre los recorridos en la versión web de la app, contra el servidor de prueba.
# Cómo se usa, qué cubre cada uno y qué no se puede ver en web: README.md de esta carpeta.
#   0  corrieron todos los que hay con esa etiqueta y pasaron
#   1  falló alguno, o corrieron menos de los que hay (ninguno, también)
#   2  no se pudo preparar la corrida
set -euo pipefail

AQUI="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP="$(cd "$AQUI/.." && pwd)"
RAIZ="$(cd "$APP/../.." && pwd)"
ENTORNO="$RAIZ/scripts/entorno-prueba/entorno.sh"
DIR="${UC_ENTORNO_DIR:-/tmp/uc-entorno-prueba}"
PUERTO="${UC_ENTORNO_WEB_PORT:-18099}"
PUERTO_PUENTE="${UC_E2E_PUENTE_PORT:-$((PUERTO + 100))}"
SERVIDOR="http://127.0.0.1:$PUERTO"
PUENTE="http://127.0.0.1:$PUERTO_PUENTE"
ETIQUETA="${1:-}"

no_pude() { echo "correr-web: $*" >&2; exit 2; }

# ---------------------------------------------------------------- qué se corre
# Un guion por archivo sin `_` adelante. Los de `solo-android` no corren acá.
guiones=()
for f in "$AQUI"/flujos/[!_]*.yaml; do
  etiquetas="$(sed -n 's/^tags: *\[\(.*\)\] *$/,\1,/p' "$f" | tr -d ' ')"
  [[ "$etiquetas" == *,solo-android,* ]] && continue
  [ -z "$ETIQUETA" ] || [[ "$etiquetas" == *",$ETIQUETA,"* ]] || continue
  guiones+=("$(basename "$f")")
done
esperados=${#guiones[@]}
[ "$esperados" -gt 0 ] || { echo "correr-web: no hay ningún guion con la etiqueta «$ETIQUETA»: 0 corridos" >&2; exit 1; }

# ---------------------------------------------------------------- Maestro, fuera del repo y comprobado
MAESTRO_VERSION=2.14.0
MAESTRO_SHA256=8ec4d45b57d8fe1cabac5063fba93fe8badd1b0768a01918be2c192b28b96500
HERRAMIENTAS="${UC_E2E_HERRAMIENTAS:-$HOME/.cache/odobi-recorridos}/maestro-$MAESTRO_VERSION"
MAESTRO="$HERRAMIENTAS/maestro/bin/maestro"
if [ ! -x "$MAESTRO" ]; then
  mkdir -p "$HERRAMIENTAS"
  curl -sSfL -o "$HERRAMIENTAS/maestro.zip" \
    "https://github.com/mobile-dev-inc/Maestro/releases/download/cli-$MAESTRO_VERSION/maestro.zip" \
    || no_pude "no se pudo bajar Maestro $MAESTRO_VERSION"
  echo "$MAESTRO_SHA256  $HERRAMIENTAS/maestro.zip" | sha256sum -c --quiet - \
    || no_pude "el Maestro bajado no es el publicado (sha256 distinto)"
  unzip -q -o "$HERRAMIENTAS/maestro.zip" -d "$HERRAMIENTAS"
fi
# Sin datos de uso, sin buscar versiones ni navegadores en internet.
export MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_DISABLE_UPDATE_CHECK=true MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
export SE_AVOID_STATS=true SE_OFFLINE=true
# El navegador y los guiones usan el día de Argentina, como el producto.
export TZ=America/Argentina/Buenos_Aires
# Sin esto, los acentos que escribe un guion llegan como «?».
export LANG=C.UTF-8 LC_ALL=C.UTF-8

SALIDA="${UC_E2E_SALIDA:-$(mktemp -d /tmp/odobi-recorridos-XXXXXX)}"
mkdir -p "$SALIDA"
TRABAJO="$(mktemp -d)"
levantado=0
puente_pid=""
al_salir() {
  [ -z "$puente_pid" ] || kill "$puente_pid" 2>/dev/null || true
  [ "$levantado" = 0 ] || bash "$ENTORNO" bajar >>"$SALIDA/entorno.log" 2>&1 || true
  rm -rf "$TRABAJO"
}
trap al_salir EXIT

# ---------------------------------------------------------------- el servidor de prueba
local_() { curl -s --noproxy '*' --max-time 10 "$@"; }
contesta="$(local_ "$SERVIDOR/_prueba/id" || true)"
if [ -z "$contesta" ]; then
  echo "correr-web: levantando el servidor de prueba…"
  levantado=1
  bash "$ENTORNO" subir >"$SALIDA/entorno.log" 2>&1 || no_pude "no levantó el servidor de prueba: $SALIDA/entorno.log"
  contesta="$(local_ "$SERVIDOR/_prueba/id" || true)"
fi
mio="$(sed -n 's/^UC_ENTORNO_ID=//p' "$DIR/app.env" 2>/dev/null || true)"
[ -n "$mio" ] && [[ "$contesta" == *"\"$mio\""* ]] \
  || no_pude "lo que contesta en el puerto $PUERTO no es el servidor de prueba de $DIR"

# ---------------------------------------------------------------- la app para web
echo "correr-web: exportando la app…"
(cd "$APP" && EXPO_OFFLINE=1 EXPO_PUBLIC_API_BASE="$PUENTE" npx expo export -p web --clear --output-dir "$TRABAJO/app") \
  >"$SALIDA/export.log" 2>&1 || no_pude "falló la exportación: $SALIDA/export.log"
bash "$AQUI/comprobar-direccion.sh" "$TRABAJO/app" "$PUENTE" || no_pude "la app exportada no habla con el puente"

# Un puente que quedó de antes contestaría con la app vieja y la corrida la daría por buena.
! local_ -o /dev/null "$PUENTE/" || no_pude "el puerto $PUERTO_PUENTE ya está ocupado: cerrá ese proceso o usá UC_E2E_PUENTE_PORT"
node "$AQUI/web/puente.mjs" "$TRABAJO/app" "$PUERTO_PUENTE" "$PUERTO" >"$SALIDA/pedidos.log" 2>&1 &
puente_pid=$!
for _ in $(seq 50); do local_ -o /dev/null "$PUENTE/" && break; sleep 0.1; done
kill -0 "$puente_pid" 2>/dev/null || no_pude "no levantó el puente: $SALIDA/pedidos.log"

# En web Maestro abre una dirección en vez de una app: la única línea que cambia entre los dos.
cp -r "$AQUI/flujos" "$AQUI/scripts" "$TRABAJO/"
sed -i "s#^appId: .*#url: $PUENTE#" "$TRABAJO"/flujos/*.yaml

# ---------------------------------------------------------------- de a uno
# Caídas de Maestro (no de la app): ese guion se repite una vez. Una comprobación que falla, nunca.
CAIDA='null cannot be cast to non-null type kotlin\.Int|No message with id .* received'
# El motivo está en `maestro.log`, no en la consola. Sólo cuenta si es lo que cortó el guion.
se_cayo_maestro() { grep -rqsE --include=maestro.log "CommandFailed: .*($CAIDA)" "$1"; }
corridos=0
fallados=()
repetidos=()

correr() { # correr <archivo> <intento>
  local nombre="${1%.yaml}" alto correo log
  alto="$(sed -n 's/^# alto-web: *\([0-9]*\).*/\1/p' "$TRABAJO/flujos/$1")"
  correo="$nombre-$(date +%s)@copiloto.test"
  log="$SALIDA/$nombre-$2.log"
  (cd "$TRABAJO" && "$MAESTRO" --platform web test --headless --screen-size "500x${alto:-1600}" \
    --format junit --output "$SALIDA/$nombre-$2.xml" --test-output-dir "$SALIDA/$nombre-$2" \
    -e API="$SERVIDOR" -e CORREO="$correo" -e CLAVE=prueba1234 \
    -e DIA="$(date +%d)" -e MES="$(date +%m)" -e ANIO="$(date +%Y)" \
    "flujos/$1") >"$log" 2>&1
}

for guion in "${guiones[@]}"; do
  nombre="${guion%.yaml}"
  rc=0
  correr "$guion" 1 || rc=$?
  if [ "$rc" != 0 ] && se_cayo_maestro "$SALIDA/$nombre-1"; then
    repetidos+=("$nombre")
    rc=0
    correr "$guion" 2 || rc=$?
  fi
  corridos=$((corridos + 1))
  if [ "$rc" = 0 ]; then echo "PASA   $nombre"; else echo "FALLA  $nombre"; fallados+=("$nombre"); fi
done

echo
echo "correr-web: corrieron $corridos de $esperados; fallaron ${#fallados[@]}${fallados[*]:+ (${fallados[*]})}"
[ ${#repetidos[@]} -eq 0 ] || echo "correr-web: repetidos una vez por una caída de Maestro: ${repetidos[*]}"
echo "correr-web: resultados, capturas y pedidos en $SALIDA"
[ "$corridos" -eq "$esperados" ] && [ ${#fallados[@]} -eq 0 ]
