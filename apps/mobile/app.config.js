/**
 * `app.json` sigue siendo la fuente de la configuración. Lo único que se cambia encima es el APK de prueba
 * (`UC_APK_PRUEBA=1`): otro nombre e identificador, para que conviva con la app de verdad, y HTTP sin
 * cifrar sólo hacia la propia máquina. Un APK de prueba nunca puede compilarse contra otro servidor.
 */
const LOCAL = '(10\\.0\\.2\\.2|127\\.0\\.0\\.1|localhost)';
// Modo de prueba: puerto obligatorio y nada detrás, tampoco una barra.
const API_DE_PRUEBA = new RegExp(`^http://${LOCAL}:\\d+$`);
// Sin la marca se sigue pudiendo desarrollar contra la propia máquina.
const HTTP_LOCAL = new RegExp(`^http://${LOCAL}(:\\d+)?/?$`);

module.exports = ({ config }) => {
  const marca = process.env.UC_APK_PRUEBA ?? '';
  const base = process.env.EXPO_PUBLIC_API_BASE ?? '';

  // Un `true` no puede dar por error un APK de producción.
  if (marca !== '' && marca !== '1') {
    throw new Error(`UC_APK_PRUEBA tiene que ser 1 o ir vacía, no "${marca}"`);
  }
  if (marca === '') {
    if (/^\s*http:/i.test(base) && !HTTP_LOCAL.test(base)) {
      throw new Error(`EXPO_PUBLIC_API_BASE "${base}" es HTTP sin cifrar: sólo se permite hacia la propia máquina`);
    }
    return config;
  }
  if (!API_DE_PRUEBA.test(base)) {
    throw new Error(`APK de prueba: EXPO_PUBLIC_API_BASE tiene que ser local y con puerto, no "${base}"`);
  }
  return {
    ...config,
    name: `${config.name} prueba`,
    android: { ...config.android, package: `${config.android.package}.e2e` },
    plugins: [...config.plugins, './e2e/plugin/conRedDePrueba'],
  };
};
