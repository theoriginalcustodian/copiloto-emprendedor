#!/usr/bin/env bash
# telefono.sh — prueba el APK en un teléfono conectado por USB. Desde Git Bash en la PC, o en Linux.
#   bash telefono.sh controles|instalar|aperturas|entrar|guiones|letra|chica|reaperturas|restaurar|todo
# `todo` corre las partes en ese orden y para si fallan controles, instalar o entrar. Se puede repetir una parte sola, o `todo` si se cortó.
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
AJUSTES="$SALIDA/ajustes-originales.txt"; MARCA="$SALIDA/instalada-por-la-prueba"; RESUMEN="$SALIDA/resumen.md"
fallas=0
anotar() { echo "$*" | tee -a "$RESUMEN"; }
bien() { anotar "- OK     $*"; }
mal() { anotar "- FALLA  $*"; fallas=$((fallas + 1)); }
# Git Bash cambia /sdcard y parecidos por rutas de Windows: acá no.
tel() { MSYS_NO_PATHCONV=1 timeout 60 adb shell "$@" </dev/null 2>/dev/null | tr -d '\r'; }
# `grep -q` y `-m1` cortan antes de leer todo y, con pipefail, eso cuenta como error: primero se lee entero.
tiene() { local todo; todo="$(cat)"; grep "$@" <<<"$todo"; }
al_frente() { tel dumpsys activity activities | tiene -m1 -E "topResumedActivity|ResumedActivity:" | tiene -q " $PKG/"; }
foto() { # foto <nombre>: sólo si la app está al frente
  al_frente || { echo "telefono: sin captura de $1, hay otra app al frente"; return 0; }
  adb exec-out screencap -p >"$1.png" </dev/null
}
avion_no() { tel cmd connectivity airplane-mode disable >/dev/null; }

# Todo lo que cambian esta prueba o Maestro. El modo avión, el tamaño y la densidad van aparte: se cambian con otra orden.
AJUSTES_DE_ANDROID="system/font_scale global/stay_on_while_plugged_in global/heads_up_notifications_enabled secure/autofill_service secure/default_input_method global/http_proxy"
leer_ajustes() { # un renglón por ajuste; sale 1 si el teléfono dejó de contestar en el medio
  local a v
  for a in $AJUSTES_DE_ANDROID global/airplane_mode_on; do
    v="$(tel "settings get ${a%/*} ${a#*/}; echo fin")"; [ "${v##*$'\n'}" = fin ] || return 1
    v="${v%fin}"; echo "$a=${v%$'\n'}"
  done
  for a in size density; do
    v="$(tel "wm $a; echo fin")"; [ "${v##*$'\n'}" = fin ] || return 1
    echo "$a=$(sed -n "s/^Override $a: //p" <<<"$v")"
  done
}
guardar_ajustes() { # lo guardado y todavía no restaurado no se pisa
  [ ! -s "$AJUSTES" ] || [ -e "$AJUSTES.restaurado" ] || return 0
  leer_ajustes >"$AJUSTES.nuevo" || no_pude "no se pudieron leer los ajustes del teléfono"
  mv "$AJUSTES.nuevo" "$AJUSTES"; rm -f "$AJUSTES.restaurado"
}
original() { sed -n "s|^$1=||p" "$AJUSTES"; }
poner() { # poner <tabla/clave>: vuelve al valor original
  local v; v="$(original "$1")"
  if [ "$v" = null ]; then tel settings delete "${1%/*}" "${1#*/}" >/dev/null; else tel "settings put ${1%/*} ${1#*/} '$v'" >/dev/null; fi
}
pantalla_original() {
  local a v
  poner system/font_scale
  for a in size density; do v="$(original "$a")"; tel wm "$a" "${v:-reset}" >/dev/null; done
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
  tel dumpsys window | tiene -qE "mDreamingLockscreen=true|isKeyguardShowing=true" && no_pude "el teléfono está bloqueado"
  if instalada; then anotar "- Ya hay una $PKG instalada$([ -e "$MARCA" ] && echo ", puesta por esta prueba" || echo ": la tiene que sacar el dueño antes de instalar")"; fi
}
# Pantalla prendida mientras esté enchufado, sin avisos de otras apps encima y sin el «¿guardar la contraseña?» de Android.
sin_avisos() {
  guardar_ajustes
  tel settings put global stay_on_while_plugged_in 3; tel settings put global heads_up_notifications_enabled 0
  tel settings delete secure autofill_service >/dev/null
}
instalada() { tel pm list packages "$PKG" | tiene -qx "package:$PKG"; }
cuando_se_instalo() { tel dumpsys package "$PKG" | tiene -m1 -oE "firstInstallTime=.*"; }
instalar() {
  if instalada; then propia; return 0; fi
  [ -f "${APK:-}" ] || no_pude "no está el APK"
  [ "$(sha256sum <"$APK" | cut -d' ' -f1)" = "${APK_SHA256:?falta APK_SHA256}" ] || no_pude "el APK no es el esperado"
  rm -f "$MARCA" "$SALIDA/con-sesion"
  timeout 300 adb install -R "$APK" >instalar.txt 2>&1 || no_pude "no se pudo instalar: $(tail -n 1 instalar.txt)"
  instalada || no_pude "el teléfono dice que instaló, pero la app no está"
  cuando_se_instalo >"$MARCA" || no_pude "no se pudo leer cuándo se instaló"
  anotar "- Instalada: $(tel dumpsys package "$PKG" | tiene -m2 -oE "version(Name|Code)=[^ ]+" | tr '\n' ' ')"
}
# Una app puesta por otro no se toca, ni aunque la nuestra haya estado antes.
propia() { instalada && [ -s "$MARCA" ] && [ "$(cuando_se_instalo)" = "$(cat "$MARCA")" ] ||
  no_pude "la $PKG del teléfono no la instaló esta prueba, o falta «instalar»: no se pisa ni se borra. La saca el dueño"; }
borrar_datos() { [ "$(tel pm clear "$PKG")" = Success ] || no_pude "el teléfono no dejó borrar los datos de la app"; }

abrir_y_mirar() { # abrir_y_mirar <vueltas> <limpia|sesion>
  local actividad i n=0 malas=0 desde
  actividad="$(tel cmd package resolve-activity --brief "$PKG" | tail -n 1)"
  for i in $(seq "$1"); do
    desde="$(tel "date '+%m-%d %H:%M:%S.000'")"
    if [ "$2" = limpia ]; then borrar_datos; else tel am force-stop "$PKG"; fi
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
  # Con letra grande el botón de anotar queda bajo el borde, y las tarjetas lo empujan al cargar: se espera y se baja hasta él.
  local g; for g in atras-formulario midia; do
    sed -z -i 's/- extendedWaitUntil:\n    visible:\n      id: midia-alta-abrir\n    timeout: 60000\n/- runFlow: _ir_a_anotar.yaml\n/' "$SALIDA/guiones/$g.yaml"
    grep -q _ir_a_anotar "$SALIDA/guiones/$g.yaml" || no_pude "cambió $g.yaml: no se pudo agregar la bajada hasta el botón"; done
  # Con el formulario abierto, el texto se encontraría en el campo y no en la tarjeta: se cierra antes de buscarla.
  sed -i '/^    id: midia-alta-enviar$/r '"$AQUI/guiones/_cerrar_alta.yaml" "$SALIDA/guiones/midia.yaml"
  grep -q midia-alta-cancelar "$SALIDA/guiones/midia.yaml" || no_pude "cambió midia.yaml: no se pudo agregar el cierre del formulario"
  # Maestro le da a la app el micrófono y la cámara al abrirla: sin eso, el pedido de Android tapa la pantalla al entrar.
  ! grep -rniE "^[^#]*(clearState: true|- clearState|clearKeychain|runScript|registro-submit|factura|misdatos|mercado|t[eé]rmino|legal|borrar|eliminar|cobr)" "$SALIDA/guiones" ||
    no_pude "un guion borra, crea una cuenta, factura, cobra, acepta términos o corre un script: no se sigue"
}
guion() { # guion <archivo sin .yaml> <nombre de la corrida>
  local carpeta="$SALIDA/$2" desde rc=0
  [ ! -d "$carpeta" ] || carpeta="$carpeta-$(date +%H%M%S)" # una segunda corrida no pisa la primera
  mkdir -p "$carpeta"; desde="$(tel "date '+%m-%d %H:%M:%S.000'")"
  (cd "$carpeta" && timeout -k 30 900 "$MAESTRO" --udid "$SERIAL" test --test-output-dir "$carpeta" -e CORREO="$CORREO_DE_PRUEBA" \
    "$SALIDA/guiones/$1.yaml") >"$carpeta/consola.txt" 2>&1 </dev/null || rc=$?
  avion_no
  if [ "$rc" = 0 ]; then bien "$2"; else
    mal "$2: $(tiene -m1 -E "FAILED|Exception" <"$carpeta/consola.txt" | cut -c1-200)"
    foto "$carpeta/al-fallar"; caidas "$desde" >"$carpeta/caidas.txt"
  fi
  return "$rc"
}
entrar() {
  propia; preparar; borrar_datos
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
letra_grande() {
  tel settings put system font_scale 1.3
  [ "$(tel settings get system font_scale)" = 1.3 ] || { anotar "- NO PROBADO con letra 1,3: el teléfono no deja cambiarla"; return 1; }
}
letra() { con_sesion; letra_grande || return 0
  local g; for g in atras-formulario gasto-sin-red; do guion "$g" "letra-$g"; done; pantalla_original; }
chica() { con_sesion # 360×640, con letra 1,3
  tel wm size 720x1280; tel wm density 320
  if ! tel wm size | tiene -q "Override size: 720x1280" || ! tel wm density | tiene -q "Override density: 320"; then anotar "- NO PROBADO pantalla chica: el teléfono no deja cambiar el tamaño"; elif letra_grande; then
    local g; for g in atras-formulario gasto-sin-red; do guion "$g" "chica-$g"; done; fi
  pantalla_original; }
restaurar() { # sale 1 si el teléfono no quedó como estaba
  [ -s "$AJUSTES" ] || { anotar "- Ajustes: no había nada guardado para restaurar"; return 0; }
  if [ "$(tel echo vivo)" != vivo ]; then
    mal "ajustes SIN RESTAURAR: el teléfono no contesta. Conectarlo y correr «restaurar»"; return 1; fi
  # Los dos programas que Maestro instala en el teléfono para manejarlo.
  local p a; for p in dev.mobile.maestro dev.mobile.maestro.test; do
    ! tel pm list packages "$p" | tiene -qx "package:$p" || adb uninstall "$p" >/dev/null 2>&1 </dev/null || mal "no se pudo sacar $p"; done
  pantalla_original
  for a in $AJUSTES_DE_ANDROID; do poner "$a"; done
  if [ "$(original global/airplane_mode_on)" = 1 ]; then tel cmd connectivity airplane-mode enable >/dev/null; else avion_no; fi
  sleep 2; leer_ajustes >"$AJUSTES.ahora" || { mal "ajustes: no se pudieron volver a leer. Correr «restaurar»"; return 1; }
  if diff "$AJUSTES" "$AJUSTES.ahora" >ajustes-distintos.txt; then
    : >"$AJUSTES.restaurado"; rm -f ajustes-distintos.txt; bien "ajustes del teléfono: iguales a los de antes"
  else mal "ajustes distintos de los de antes: ver ajustes-distintos.txt y correr «restaurar»"; return 1; fi
}
terminar() { # restaura primero y cuenta después: que algo no haya vuelto también es una falla
  local rc=$?; trap - EXIT; trap '' INT TERM HUP
  restaurar
  anotar "- Fallas: $fallas"
  [ "$rc" = 2 ] || { rc=0; [ "$fallas" = 0 ] || rc=1; }
  exit "$rc"
}

parte="${1:-}"
case "$parte" in
  controles) controles; anotar "- Fallas: $fallas" ;; # sólo lee
  restaurar) [ -s "$AJUSTES" ] || no_pude "no hay ajustes guardados en $SALIDA"; restaurar; anotar "- Fallas: $fallas"; [ "$fallas" = 0 ] ;;
  instalar|aperturas|entrar|guiones|letra|chica|reaperturas|todo)
    trap terminar EXIT; trap 'exit 2' INT TERM HUP
    controles; sin_avisos
    if [ "$parte" != todo ]; then "$parte"; else
      instalar
      # Si se cortó con la sesión ya iniciada, sigue desde ahí.
      [ -e "$SALIDA/con-sesion" ] || { aperturas; entrar; }
      guiones; letra; chica; reaperturas
    fi ;;
  *) sed -n 2,7p "$0"; exit 2 ;;
esac
