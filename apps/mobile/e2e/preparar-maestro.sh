# preparar-maestro.sh — se carga con `source` desde correr-web.sh y correr-android.sh (que definen `no_pude`).
# Deja `MAESTRO` apuntando al programa, bajado y comprobado, y sus variables puestas.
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
# El navegador, el aparato y los guiones usan el día de Argentina, como el producto.
export TZ=America/Argentina/Buenos_Aires
# Sin esto, los acentos que escribe un guion llegan como «?».
export LANG=C.UTF-8 LC_ALL=C.UTF-8
