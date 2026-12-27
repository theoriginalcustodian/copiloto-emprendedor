// Prende en Android un arreglo que React Native 0.86 trae apagado (`fixFindShadowNodeByTagRaceCondition`).
// Al tocar un campo dentro de una pantalla que se desplaza, Android busca el campo siguiente recorriendo el árbol
// de React; si otro hilo lo reemplaza en ese momento, se lee memoria ya liberada y la app se cierra
// (https://github.com/expo/expo/issues/51995). Va después de `loadReactNative`, que ya fija las opciones: por eso
// `dangerouslyForceOverride`. React Native 0.87 lo trae siempre prendido y sin la opción: ahí se saca este plugin.
const { withMainApplication } = require('expo/config-plugins');

const ANCLA = '    loadReactNative(this)\n';
const OPCIONES = 'com.facebook.react.internal.featureflags';
const CODIGO = `    // apps/mobile/plugins/busquedaDeCampoSegura.js
    val previas = ${OPCIONES}.ReactNativeFeatureFlags.dangerouslyForceOverride(
      object : ${OPCIONES}.ReactNativeNewArchitectureFeatureFlagsDefaults() {
        override fun fixFindShadowNodeByTagRaceCondition(): Boolean = true
      }
    )
    android.util.Log.i("E199", "override=" + previas + " valor=" + ${OPCIONES}.ReactNativeFeatureFlags.fixFindShadowNodeByTagRaceCondition())
`;

module.exports = function busquedaDeCampoSegura(config) {
  return withMainApplication(config, (c) => {
    const texto = c.modResults.contents;
    if (texto.includes(CODIGO)) return c;
    // Si Expo cambia su plantilla, se corta la compilación: sin esto el arreglo faltaría sin aviso.
    if (texto.split(ANCLA).length !== 2) throw new Error('busquedaDeCampoSegura: no encontré loadReactNative(this)');
    c.modResults.contents = texto.replace(ANCLA, ANCLA + CODIGO);
    return c;
  });
};
