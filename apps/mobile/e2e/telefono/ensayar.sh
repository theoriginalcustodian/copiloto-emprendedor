#!/usr/bin/env bash
# ensayar.sh <apk de prueba> — corre telefono.sh en el Android virtual, contra el servidor de prueba. Sólo para probar los guiones.
set -euo pipefail
AQUI="$(cd "$(dirname "$0")" && pwd)"
export SALIDA="${RUNNER_TEMP:-/tmp}/telefono" APK="$1" SERIAL=emulator-5554 PKG=app.copiloto.emprendedor.e2e
export CORREO_DE_PRUEBA=completo@copiloto.test ENV_E2E="${RUNNER_TEMP:-/tmp}/prueba.env" VUELTAS_LIMPIAS=3 VUELTAS_CON_SESION=3
CLAVE=prueba1234 # cuenta inventada del servidor de prueba
APK_SHA256="$(sha256sum "$APK" | cut -d' ' -f1)"; export APK_SHA256
echo "E2E_DEVICE_PASSWORD=\"$CLAVE\"" >"$ENV_E2E"
adb shell settings put secure show_ime_with_hard_keyboard 1
adb shell settings put secure immersive_mode_confirmations confirmed
adb logcat -G 16M || true
que_paso() { # qué quedó en pantalla y por qué
  adb shell dumpsys activity activities | grep -E "ResumedActivity" || true
  adb logcat -d -b system,events,crash | grep -E "ActivityTaskManager: START|has died|FATAL|am_crash|am_anr|wm_finish_activity|Force stopping|Killing" | tail -n 40 || true
}
rc=0; bash "$AQUI/telefono.sh" todo || { rc=$?; que_paso; }
if [ "$rc" = 2 ] && [ ! -e "$SALIDA/con-sesion" ]; then
  # Si falló el ingreso, se entra como en los otros recorridos para probar igual el resto.
  source "$AQUI/../preparar-maestro.sh"
  "$MAESTRO" --udid "$SERIAL" test -e CORREO="$CORREO_DE_PRUEBA" -e CLAVE="$CLAVE" "$AQUI/../flujos/_entrar.yaml" >/tmp/entrar.txt 2>&1 </dev/null || que_paso
  : >"$SALIDA/con-sesion"; bash "$AQUI/telefono.sh" todo || true
fi
! grep -rlF "$CLAVE" "$SALIDA" || { echo "ensayar: la clave quedó en un registro"; rc=1; }
echo "Fuera de SALIDA, Maestro dejó:"; find ~/.maestro/tests -newer "$ENV_E2E" -type f 2>/dev/null | head -n 20 || true
mkdir -p salida && cp -r "$SALIDA" salida/
for c in "$SALIDA"/*/consola.txt; do grep -q FAILED "$c" && { echo "== $c"; grep -B12 -A3 -m1 FAILED "$c"; cat "$(dirname "$c")/caidas.txt"; } || true; done
python3 -m venv /tmp/pil && /tmp/pil/bin/pip -q install pillow==11.0.0 && /tmp/pil/bin/python "$AQUI/mostrar.py" "$SALIDA" 300 || true
exit "$rc"
