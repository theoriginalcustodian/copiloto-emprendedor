// BlurView (lo trae `expo-blur`) está sólo en JitPack, pero la plantilla de Expo hace que Gradle pregunte antes en
// Maven Central. Si Central contesta 429 en vez de 404, Gradle no sigue con el repositorio siguiente y no compila
// (https://github.com/expo/eas-cli/issues/5203). Acá ese grupo se pide sólo a JitPack.
// Se saca cuando la plantilla de Expo ya lo traiga, o cuando `expo-blur` deje de usar BlurView.
const { withProjectBuildGradle } = require('expo/config-plugins');

const ANCLA = 'allprojects {\n  repositories {\n';
const CODIGO = `    // apps/mobile/plugins/jitpackSoloParaBlurView.js
    exclusiveContent {
      forRepository { maven { url 'https://www.jitpack.io' } }
      filter { includeGroup 'com.github.Dimezis' }
    }
`;

module.exports = function jitpackSoloParaBlurView(config) {
  return withProjectBuildGradle(config, (c) => {
    const texto = c.modResults.contents;
    if (texto.includes(CODIGO)) return c;
    // Si Expo cambia su plantilla, se corta la compilación: sin esto el arreglo faltaría sin aviso.
    if (texto.split(ANCLA).length !== 2) throw new Error('jitpackSoloParaBlurView: no encontré allprojects.repositories');
    c.modResults.contents = texto.replace(ANCLA, ANCLA + CODIGO);
    return c;
  });
};
