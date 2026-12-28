#!/usr/bin/env bash
# telefono.sh — prueba el APK en un teléfono conectado por USB. Desde Git Bash en la PC, o en Linux.
#   bash telefono.sh controles|instalar|aperturas|entrar|guiones|letra|chica|reaperturas|restaurar|todo
# `todo` corre las partes en ese orden y para si fallan controles, instalar o entrar. Se puede repetir una parte sola.
# El repo tiene que estar en el commit del APK: de ahí salen los guiones. Variables: APK · APK_SHA256 · ENV_E2E · SERIAL · SALIDA.
# Salida: 0 todo bien · 1 falló algo (ver resumen.md) · 2 no se pudo seguir.
set -uo pipefail
AQUI="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG="${PKG:-app.copiloto.emprendedor}"
CORREO_DE_PRUEBA="${CORREO_DE_PRUEBA:-e2e-device@copiloto.test}"
VUELTAS_LIMPIAS="${VUELTAS_LIMPIAS:-40}"; VUELTAS_CON_SESION="${VUELTAS_CON_SESION:-20}"
no_pude() { echo "telefono: $*" >&2; exit 2; }
[ -n "${SERIAL:-}" ] || no_pude "falta SERIAL"
[ -n "${SALIDA:-}" ] || no_pude "falta SALIDA, una carpeta fuera de cualquier repo"
export ANDROID_SERIAL="$SERIAL"
mkdir -p "$SALIDA" && cd "$SALIDA" || no_pude "no se pudo crear $SALIDA"
[ -z "$(git rev-parse --show-toplevel 2>/dev/null)" ] || no_pude "SALIDA está adentro de un repo: las capturas no van ahí"
SALIDA="$(pwd -W 2>/dev/null || pwd)" # en Git Bash, con letra de unidad: Java no entiende /c/…
AJUSTES="$SALIDA/ajustes-originales.txt"; RESUMEN="$SALIDA/resumen.md"
fallas=0
anotar() { echo "$*" | tee -a "$RESUMEN"; }
bien() { anotar "- OK     $*"; }
mal() { anotar "- FALLA  $*"; fallas=$((fallas + 1)); }
# Git Bash cambia /sdcard y parecidos por rutas de Windows: acá no.
tel() { MSYS_NO_PATHCONV=1 timeout 60 adb shell "$@" </dev/null 2>/dev/null | tr -d '\r'; }
al_frente() { tel dumpsys activity activities | grep -m1 -E "topResumedActivity|ResumedActivity:" | grep -q " $PKG/"; }
foto() { # foto <nombre>: sólo si la app está al frente
  al_frente || { echo "telefono: sin captura de $1, hay otra app al frente"; return 0; }
  adb exec-out screencap -p >"$1.png" </dev/null
}
avion_no() { tel cmd connectivity airplane-mode disable >/dev/null; }

guardar_ajustes() { # una sola vez: una segunda corrida no pisa lo original
  [ ! -s "$AJUSTES" ] || return 0
  { echo "font_scale=$(tel settings get system font_scale)"
    echo "stay_on=$(tel settings get global stay_on_while_plugged_in)"
    echo "heads_up=$(tel settings get global heads_up_notifications_enabled)"
    echo "avion=$(tel settings get global airplane_mode_on)"
    echo "size=$(tel wm size | sed -n 's/^Override size: //p')"
    echo "density=$(tel wm density | sed -n 's/^Override density: //p')"; } >"$AJUSTES"
}
original() { sed -n "s/^$1=//p" "$AJUSTES"; }
poner() { # poner <tabla> <clave> <valor original>
  if [ "$3" = null ] || [ -z "$3" ]; then tel settings delete "$1" "$2" >/dev/null; else tel settings put "$1" "$2" "$3" >/dev/null; fi
}
pantalla_original() {
  poner system font_scale "$(original font_scale)"
  if [ -n "$(original size)" ]; then tel wm size "$(original size)"; else tel wm size reset; fi
  if [ -n "$(original density)" ]; then tel wm density "$(original density)"; else tel wm density reset; fi
}

controles() {
  command -v adb >/dev/null || no_pude "no está adb"
  adb start-server >/dev/null 2>&1; timeout 20 adb wait-for-device || no_pude "no responde ningún teléfono con el serial pedido"
  [ "$(adb devices | tr -d '\r' | grep -c "[[:space:]]device$")" = 1 ] || no_pude "tiene que haber un solo aparato conectado y autorizado"
  [ "$(tel echo vivo)" = vivo ] || no_pude "el teléfono no contesta"
  anotar "## Teléfono"
  anotar "- Modelo $(tel getprop ro.product.model) · Android $(tel getprop ro.build.version.release) (API $(tel getprop ro.build.version.sdk)) · $(tel getprop ro.product.cpu.abi)"
  anotar "- Pantalla: $(tel wm size | tr '\n' ' ')· $(tel wm density | tr '\n' ' ')· letra $(tel settings get system font_scale) · navegación $(tel settings get secure navigation_mode) (0 o 1 botones, 2 gestos)"
  [ -z "${MODELO:-}" ] || [ "$(tel getprop ro.product.model)" = "$MODELO" ] || no_pude "el modelo no es $MODELO"
  # Sólo se pregunta por nuestra app: la lista completa es información del dueño.
  local usuarios; usuarios="$(tel pm list users | grep -c UserInfo)"
  anotar "- Perfiles de usuario: $usuarios"
  local bateria; bateria="$(tel dumpsys battery | sed -n 's/^ *level: //p')"
  [ "${bateria:-0}" -ge 30 ] || no_pude "batería en ${bateria:-?} %: hace falta 30"
  tel dumpsys window | grep -qE "mDreamingLockscreen=true|isKeyguardShowing=true" && no_pude "el teléfono está bloqueado"
  guardar_ajustes
}
# Pantalla prendida mientras esté enchufado, y sin avisos de otras apps encima de las capturas.
sin_avisos() { tel settings put global stay_on_while_plugged_in 3; tel settings put global heads_up_notifications_enabled 0; }
instalada() { tel pm list packages "$PKG" | grep -qx "package:$PKG"; }
instalar() {
  if instalada; then
    [ -e "$SALIDA/instalada-por-la-prueba" ] || no_pude "ya hay una $PKG instalada: no se pisa ni se borra. La saca el dueño"
    return 0
  fi
  [ -f "${APK:-}" ] || no_pude "no está el APK"
  [ "$(sha256sum <"$APK" | cut -d' ' -f1)" = "${APK_SHA256:?falta APK_SHA256}" ] || no_pude "el APK no es el esperado"
  timeout 300 adb install "$APK" >instalar.txt 2>&1 || no_pude "no se pudo instalar: $(tail -n 1 instalar.txt)"
  : >"$SALIDA/instalada-por-la-prueba"
  [ "$(tel pm list packages "$PKG" | grep -cx "package:$PKG")" = 1 ] || no_pude "no quedó una sola instalación"
  anotar "- Instalada: $(tel dumpsys package "$PKG" | grep -m2 -oE "version(Name|Code)=[^ ]+" | tr '\n' ' ')"
}
propia() { [ -e "$SALIDA/instalada-por-la-prueba" ] && instalada || no_pude "la app no la instaló esta prueba: corré antes «instalar»"; }

abrir_y_mirar() { # abrir_y_mirar <vueltas> <limpia|sesion>
  local actividad i n=0 malas=0 desde
  actividad="$(tel cmd package resolve-activity --brief "$PKG" | tail -n 1)"
  for i in $(seq "$1"); do
    desde="$(tel "date '+%m-%d %H:%M:%S.000'")"
    if [ "$2" = limpia ]; then tel pm clear "$PKG" >/dev/null; else tel am force-stop "$PKG"; fi
    tel am start -n "$actividad" >/dev/null; sleep "${ESPERA_ABRIR_S:-12}"; n=$((n + 1))
    if al_frente; then [ "$i" != 1 ] || foto "apertura-$2"; else
      malas=$((malas + 1)); echo "apertura $2 $i: no quedó abierta" | tee -a aperturas-que-fallaron.txt
      caidas "$desde" >>aperturas-que-fallaron.txt
    fi
  done
  if [ "$malas" = 0 ]; then bien "abrir $n veces ($2): quedó abierta las $n"; else mal "abrir $n veces ($2): no quedó abierta $malas"; fi
}
caidas() { # sólo renglones de nuestra app
  MSYS_NO_PATHCONV=1 timeout 60 adb logcat -d -b main,system,events,crash -T "$1" 2>/dev/null </dev/null | tr -d '\r' | grep -F "$PKG" |
    grep -E "FATAL|has died|ANR in|am_crash|Force stopping|Cmdline|>>>" | tail -n 40
}
aperturas() { propia
  [ ! -e "$SALIDA/con-sesion" ] || no_pude "ya hay sesión iniciada: esta parte la borraría"
  abrir_y_mirar "$VUELTAS_LIMPIAS" limpia; }
reaperturas() { propia; abrir_y_mirar "$VUELTAS_CON_SESION" sesion; }

preparar() { # deja en $SALIDA/guiones los del commit del APK, apuntados a la app de verdad, más los propios
  [ -n "${MAESTRO:-}" ] && [ -d "$SALIDA/guiones" ] && return 0
  source "$AQUI/../preparar-maestro.sh"
  export MAESTRO_DRIVER_STARTUP_TIMEOUT=180000 MAESTRO_OPTS="${MAESTRO_OPTS:-} -Dfile.encoding=UTF-8"
  rm -rf "$SALIDA/guiones"; mkdir -p "$SALIDA/guiones"
  cp "$AQUI"/../flujos/{_abrir_funcion,atras,atras-formulario,midia,corte-de-red}.yaml "$SALIDA/guiones/"
  cp "$AQUI"/guiones/*.yaml "$SALIDA/guiones/"
  cp "$AQUI/guiones/_sesion.yaml" "$SALIDA/guiones/_entrar.yaml"; cp "$AQUI/guiones/_sesion.yaml" "$SALIDA/guiones/_alta.yaml"
  # `api.js` habla con el servidor de prueba, que acá no existe: se saca ese paso y la pantalla es la única prueba.
  sed -i '/^- runScript:/,$d' "$SALIDA/guiones/midia.yaml"
  sed -i "s/^appId: .*/appId: $PKG/" "$SALIDA"/guiones/*.yaml
  ! grep -rnE "^[^#]*(clearState: true|- clearState|clearKeychain|runScript|registro-submit|factura|misdatos)" "$SALIDA/guiones" ||
    no_pude "un guion borra datos, crea una cuenta, factura o corre un script: no se sigue"
}
guion() { # guion <archivo sin .yaml> <nombre de la corrida>
  local carpeta="$SALIDA/$2" desde rc=0
  mkdir -p "$carpeta"; desde="$(tel "date '+%m-%d %H:%M:%S.000'")"
  (cd "$carpeta" && "$MAESTRO" --udid "$SERIAL" test --test-output-dir "$carpeta" -e CORREO="$CORREO_DE_PRUEBA" \
    "$SALIDA/guiones/$1.yaml") >"$carpeta/consola.txt" 2>&1 </dev/null || rc=$?
  avion_no
  if [ "$rc" = 0 ]; then bien "$2"; else
    mal "$2: $(grep -m1 -E "FAILED|Exception|not visible|not found" "$carpeta/consola.txt" | cut -c1-200)"
    foto "$2/al-fallar"; caidas "$desde" >"$carpeta/caidas.txt"
  fi
  return "$rc"
}
entrar() {
  propia; preparar
  local clave
  clave="$(sed -n 's/^E2E_DEVICE_PASSWORD=//p' "${ENV_E2E:?falta ENV_E2E}" | tr -d '\r' | sed -E "s/^([\"'])(.*)\1\$/\2/")"
  [ -n "$clave" ] || no_pude "no está E2E_DEVICE_PASSWORD en el archivo"
  guion entrar-1 entrar-1 || no_pude "no se llegó a la pantalla de ingreso"
  # La lee la consola del teléfono: entre comillas simples, y el espacio como %s. No se imprime ni se guarda.
  clave="${clave// /%s}"; tel "input text '${clave//\'/\'\\\'\'}'" >/dev/null; clave=
  guion entrar-2 entrar-2 || no_pude "no se pudo entrar con la cuenta de prueba"
  : >"$SALIDA/con-sesion"
}
con_sesion() { propia; [ -e "$SALIDA/con-sesion" ] || no_pude "falta «entrar»"; preparar; }
guiones() { con_sesion
  local g; for g in abre-en-midia atras atras-formulario midia agregar-con-teclado corte-de-red gasto-sin-red; do guion "$g" "$g"; done; }
letra() { con_sesion; tel settings put system font_scale 1.3
  local g; for g in atras-formulario gasto-sin-red; do guion "$g" "letra-$g"; done; pantalla_original; }
chica() { con_sesion # 360×640, con letra 1,3
  tel wm size 720x1280; tel wm density 320; tel settings put system font_scale 1.3
  if ! tel wm size | grep -q "Override size: 720x1280"; then anotar "- NO PROBADO pantalla chica: el teléfono no deja cambiar el tamaño"; else
    local g; for g in atras-formulario gasto-sin-red; do guion "$g" "chica-$g"; done; fi
  pantalla_original; }
restaurar() {
  [ -s "$AJUSTES" ] || return 0
  pantalla_original
  poner global stay_on_while_plugged_in "$(original stay_on)"; poner global heads_up_notifications_enabled "$(original heads_up)"
  if [ "$(original avion)" = 1 ]; then tel cmd connectivity airplane-mode enable >/dev/null; else avion_no; fi
  # Los dos programas que Maestro instala en el teléfono para manejarlo.
  local p; for p in dev.mobile.maestro dev.mobile.maestro.test; do
    ! tel pm list packages "$p" | grep -qx "package:$p" || adb uninstall "$p" >/dev/null 2>&1; done
  local ahora; ahora="font_scale=$(tel settings get system font_scale) stay_on=$(tel settings get global stay_on_while_plugged_in) heads_up=$(tel settings get global heads_up_notifications_enabled) avion=$(tel settings get global airplane_mode_on)"
  anotar "- Ajustes al terminar: $ahora · $(tel wm size | tr '\n' ' ')$(tel wm density | tr '\n' ' ')"
  anotar "- Ajustes al empezar:  $(tr '\n' ' ' <"$AJUSTES")"
}

parte="${1:-}"
case "$parte" in
  controles|instalar|aperturas|entrar|guiones|letra|chica|reaperturas) trap restaurar EXIT; trap 'exit 2' INT TERM; controles; [ "$parte" = controles ] || { sin_avisos; "$parte"; } ;;
  restaurar) restaurar ;;
  todo) trap restaurar EXIT; trap 'exit 2' INT TERM
    controles; sin_avisos; instalar; aperturas; entrar; guiones; letra; chica; reaperturas ;;
  *) sed -n 2,7p "$0"; exit 2 ;;
esac
anotar "- Fallas: $fallas"
[ "$fallas" = 0 ]
