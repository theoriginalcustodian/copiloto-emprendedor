#!/usr/bin/env bash
# ensayar.sh <apk de prueba> — corre telefono.sh en el Android virtual, contra el servidor de prueba. Sólo para probar los guiones.
set -euo pipefail
AQUI="$(cd "$(dirname "$0")" && pwd)"
export SALIDA="${RUNNER_TEMP:-/tmp}/telefono" APK="$1" SERIAL=emulator-5554 PKG=app.copiloto.emprendedor.e2e
export CORREO_DE_PRUEBA=completo@copiloto.test ENV_E2E="${RUNNER_TEMP:-/tmp}/prueba.env" VUELTAS_LIMPIAS=3 VUELTAS_CON_SESION=3
APK_SHA256="$(sha256sum "$APK" | cut -d' ' -f1)"; export APK_SHA256
echo 'E2E_DEVICE_PASSWORD="prueba1234"' >"$ENV_E2E" # cuenta inventada del servidor de prueba
adb shell settings put secure show_ime_with_hard_keyboard 1
adb shell settings put secure immersive_mode_confirmations confirmed
rc=0; bash "$AQUI/telefono.sh" todo || rc=$?
grep -rlF prueba1234 "$SALIDA" && { echo "ensayar: la clave quedó en un registro"; rc=1; }
echo "Fuera de SALIDA, Maestro dejó:"; find ~/.maestro -newer "$ENV_E2E" -type f 2>/dev/null | head -n 20 || true
mkdir -p salida && cp -r "$SALIDA" salida/
tail -n 25 "$SALIDA"/*/consola.txt || true
exit "$rc"
