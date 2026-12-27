// Apaga GWP-ASan, el detector de errores de memoria que Android 14 en adelante prende solo en cerca del
// 1 % de los arranques. Al anotar una liberación de memoria recorre la pila; Hermes corre en una pila propia,
// el recorrido lee fuera de lugar y Android cierra la app (https://github.com/meta/hermes/issues/2225).
// No se saca sólo por subir Hermes: antes hay que forzar GWP-ASan en x86_64 y arm64 y ver que no se cae.
const { AndroidConfig, withAndroidManifest } = require('expo/config-plugins');

module.exports = function sinGwpAsan(config) {
  return withAndroidManifest(config, (c) => {
    AndroidConfig.Manifest.getMainApplicationOrThrow(c.modResults).$['android:gwpAsanMode'] = 'never';
    return c;
  });
};
