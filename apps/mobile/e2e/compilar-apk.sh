#!/usr/bin/env bash
# compilar-apk.sh <apk de salida> — compila el APK de prueba (release, x86_64) que habla con el servidor de
# prueba visto desde un Android virtual. La firma es la de desarrollo que genera Expo: ese APK no se publica.
# Necesita Node 22, Java 17, el SDK de Android y `npm ci` en la raíz. No deja nada en el árbol.
set -euo pipefail

[ $# -eq 1 ] || { echo "uso: $0 <apk de salida>" >&2; exit 2; }
AQUI="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP="$(cd "$AQUI/.." && pwd)"
mkdir -p "$(dirname "$1")"
salida="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
[ ! -e "$APP/android" ] || { echo "compilar-apk: ya existe $APP/android y prebuild --clean lo borraría" >&2; exit 2; }

# En los DOS pasos: Gradle vuelve a leer app.config.js.
export CI=1 UC_APK_PRUEBA=1 EXPO_PUBLIC_API_BASE=http://10.0.2.2:18099

copia="$(mktemp)"
cp "$APP/package.json" "$copia"
al_salir() {
  cp "$copia" "$APP/package.json"
  rm -rf "$APP/android" "$copia"
}
trap al_salir EXIT

cd "$APP"
npx expo prebuild --platform android --clean --no-install
(cd android && ./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64 \
  -Dorg.gradle.jvmargs="-Xmx4g -XX:MaxMetaspaceSize=1g")
cp android/app/build/outputs/apk/release/app-release.apk "$salida"
# Sin esto, Android 14 en adelante cierra la app en algunos arranques (plugins/sinGwpAsan.js). `never` es 0.
aapt2="$(ls "$ANDROID_HOME"/build-tools/*/aapt2 | sort -V | tail -1)"
manifiesto="$("$aapt2" dump xmltree --file AndroidManifest.xml "$salida")" # si aapt2 falla, corta acá
modo="$(grep gwpAsanMode <<<"$manifiesto" || true)"
echo "compilar-apk: ${modo:-sin gwpAsanMode}"
[[ "$modo" == *=0 ]] || { echo "compilar-apk: el APK no apaga GWP-ASan" >&2; exit 1; }
bash "$AQUI/comprobar-direccion.sh" "$salida" "$EXPO_PUBLIC_API_BASE"
