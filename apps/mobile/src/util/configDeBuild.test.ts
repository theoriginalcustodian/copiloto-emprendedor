import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Config con la que se compila el APK. Nada de esto se ejecuta en la app, así que un valor viejo
 * sólo se vería en el teléfono: el ícono quedó con el diseño anterior (E1.13a).
 */
const RAIZ = join(__dirname, '..', '..');
const leerJson = (nombre: string) => JSON.parse(readFileSync(join(RAIZ, nombre), 'utf8'));
const API_PRODUCCION = 'https://copilotoemprendedor.duckdns.org';

/** Cabecera IHDR del PNG: ancho y alto en los bytes 16-23, tipo de color en el 25. */
const cabeceraPng = (ruta: string) => {
  const bytes = readFileSync(join(RAIZ, ruta));
  return { ancho: bytes.readUInt32BE(16), alto: bytes.readUInt32BE(20), tipoColor: bytes[25] };
};

describe('config de build de Android', () => {
  const { adaptiveIcon } = leerJson('app.json').expo.android;

  it('el ícono adaptable usa el fondo del diseño nuevo y sus tres imágenes existen', () => {
    expect(adaptiveIcon.backgroundColor).toBe('#DE7250');
    for (const clave of ['foregroundImage', 'backgroundImage', 'monochromeImage']) {
      expect(existsSync(join(RAIZ, adaptiveIcon[clave]))).toBe(true);
    }
  });

  it.each([
    ['foregroundImage', 6], // RGBA: la marca sobre transparente
    ['monochromeImage', 6],
    ['backgroundImage', 2], // RGB: fondo opaco
  ])('%s mide 1024×1024 con tipo de color %i', (clave, tipoColor) => {
    expect(cabeceraPng(adaptiveIcon[clave])).toEqual({ ancho: 1024, alto: 1024, tipoColor });
  });

  it('el perfil production genera un APK interno contra producción', () => {
    expect(leerJson('eas.json').build.production).toEqual({
      distribution: 'internal',
      autoIncrement: true,
      android: { buildType: 'apk' },
      env: { EXPO_PUBLIC_API_BASE: API_PRODUCCION },
    });
  });

  it('el perfil release-medicion no cambió', () => {
    expect(leerJson('eas.json').build['release-medicion']).toEqual({
      extends: 'preview',
      distribution: 'internal',
      android: { buildType: 'apk' },
      env: { EXPO_PUBLIC_API_BASE: API_PRODUCCION },
    });
  });
});
