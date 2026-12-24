import { deleteAsync } from 'expo-file-system/legacy';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

jest.mock('expo-file-system/legacy', () => ({ cacheDirectory: null, deleteAsync: jest.fn() }));

import { borrarArchivosTemporales, CARPETAS_TEMPORALES } from './archivosTemporales';

/** La línea que arma la carpeta en cada librería instalada. */
const FUENTES = [
  ['expo-audio', 'android/src/main/java/expo/modules/audio/AudioRecorder.kt', /File\(parentDirectory, "([^"]+)"\)/, 'Audio'],
  ['expo-audio', 'ios/AudioUtils.swift', /dir\.appendingPathComponent\("([^"]+)"\)/, 'ExpoAudio'],
  [
    'expo-image-picker',
    'android/src/main/java/expo/modules/imagepicker/ImagePickerConstants.kt',
    /CACHE_DIR_NAME = "([^"]+)"/,
    'ImagePicker',
  ],
  ['expo-image-picker', 'ios/MediaHandler.swift', /hasSuffix\("\/"\) \? "" : "\/" \+ "([^"]+)"/, 'ImagePicker'],
] as const;

it.each(FUENTES)('(e) %s sigue dejando sus archivos en la carpeta que se borra: %s', (paquete, archivo, linea, carpeta) => {
  const raiz = dirname(require.resolve(`${paquete}/package.json`));
  const nombre = linea.exec(readFileSync(join(raiz, archivo), 'utf8'))?.[1];
  // El archivo va en la comparación para que un cambio de la librería diga dónde mirar.
  expect([archivo, nombre]).toEqual([archivo, carpeta]);
  expect(CARPETAS_TEMPORALES).toContain(nombre);
});

it('(f) sin `cacheDirectory` (navegador) no pide nada', async () => {
  await borrarArchivosTemporales();
  expect(deleteAsync).not.toHaveBeenCalled();
});
