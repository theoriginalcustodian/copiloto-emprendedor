#!/usr/bin/env bash
# comprobar-arranque.sh <carpeta de salida>
# 0 = arrancó y abre Ajustes · 1 = algo no dio (dice qué) · 2 = no hay adb o no hay ningún aparato
set -uo pipefail
salida=${1:?uso: comprobar-arranque.sh <carpeta de salida>}
esperada=${ANDROID_API_ESPERADA:?falta ANDROID_API_ESPERADA}
espera_ventana=${ESPERA_VENTANA_S:-20}
mkdir -p "$salida"

command -v adb >/dev/null || { echo "comprobar-arranque: no hay adb" >&2; exit 2; }
[ "$(timeout 20 adb get-state 2>/dev/null | tr -d '\r')" = device ] || { echo "comprobar-arranque: no hay ningún aparato" >&2; exit 2; }

leer() { timeout 20 adb shell "$@" 2>/dev/null | tr -d '\r'; }
motivo=""
terminar() {
  local rc=$?
  timeout 30 adb logcat -d > "$salida/logcat.txt" 2>&1 || true
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    { echo "### Repetición ${REPETICION:-1}: ${motivo:-bien}"
      echo "- Segundos desde que el Android prendió: ${uptime:-sin dato}"
      echo "- Segundos desde que empezó el paso: $([ -n "${INICIO_PASO:-}" ] && echo $(( $(date +%s) - INICIO_PASO )) || echo 'sin dato')"
      echo "- Emulador: ${version:-sin dato}"
    } >> "$GITHUB_STEP_SUMMARY"
  fi
  exit "$rc"
}
trap terminar EXIT
fallar() { motivo=$1; echo "comprobar-arranque: $1" >&2; exit 1; }
igual() { local v; v=$(leer getprop "$1"); [ "$v" = "$2" ] || fallar "$1 es «$v» y se esperaba «$2»"; }

uptime=$(leer cat /proc/uptime | cut -d' ' -f1)
# La del emulador que está corriendo sale en su propia salida; si no está, se le pregunta al programa.
version=$(grep -ahm1 -i 'emulator version' "$salida/emulador.txt" 2>/dev/null \
  || timeout 20 "${ANDROID_HOME:-/no-hay}/emulator/emulator" -version 2>&1 | grep -m1 -i 'emulator version' || true)
echo "comprobar-arranque: ${version:-emulador sin versión}"
igual sys.boot_completed 1
igual ro.build.version.sdk "$esperada"
igual ro.product.cpu.abi x86_64

# En /data/local/tmp y no en /sdcard: recién prendido, /sdcard todavía puede no estar montado aunque
# boot_completed ya sea 1, y la grabación falla con «Operation not permitted».
video=/data/local/tmp/arranque.mp4
timeout 40 adb shell screenrecord --time-limit 15 "$video" & grabacion=$!
timeout 60 adb shell am start -W -a android.settings.SETTINGS || fallar "no se pudieron abrir los Ajustes"
# mCurrentFocus y no mFocusedApp: con un cartel del sistema encima, mFocusedApp sigue diciendo Ajustes.
limite=$(( $(date +%s) + espera_ventana ))
while :; do
  foco=$(leer dumpsys window displays | grep -m1 'mCurrentFocus=Window' || true)
  [[ $foco == *" com.android.settings/"* ]] && break
  [ "$(date +%s)" -lt "$limite" ] || { timeout 30 adb exec-out screencap -p > "$salida/captura.png"; fallar "la ventana al frente es otra: ${foco:-ninguna}"; }
  sleep 1
done
timeout 30 adb exec-out screencap -p > "$salida/captura.png" || fallar "no se pudo sacar la captura"
wait "$grabacion" || fallar "la grabación terminó con error"
timeout 60 adb pull "$video" "$salida/arranque.mp4" >/dev/null || fallar "no se pudo traer el video"
[ -s "$salida/captura.png" ] || fallar "la captura está vacía"
[ -s "$salida/arranque.mp4" ] || fallar "el video está vacío"
# Sin «moov» el video se cortó a la mitad y no se puede ver, aunque pese.
grep -aq moov "$salida/arranque.mp4" || fallar "el video quedó cortado"
echo "comprobar-arranque: ok"
