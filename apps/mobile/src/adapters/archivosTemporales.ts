import { cacheDirectory, deleteAsync } from 'expo-file-system/legacy';

/**
 * Carpetas de la caché donde las librerías dejan los audios y las fotos que se mandan por el chat. Los nombres
 * los ponen ellas: `expo-audio` 57.0.2 usa `Audio` (Android) y `ExpoAudio` (iOS); `expo-image-picker` 57.0.8
 * usa `ImagePicker` en las dos. Al subir cualquiera de las dos, revisarlos (`archivosTemporales.test.ts`).
 * La carpeta se vuelve a crear sola: al elegir otra foto, al preparar cada grabación (Android) y al crear el
 * grabador (iOS), que se crea al montar la pantalla.
 */
export const CARPETAS_TEMPORALES = ['Audio', 'ExpoAudio', 'ImagePicker'];

/** Vacía esas carpetas. Los pedidos salen juntos, antes de cualquier `await`. Nunca rechaza. */
export async function borrarArchivosTemporales(): Promise<void> {
  if (!cacheDirectory) return; // en el navegador no hay
  await Promise.all(
    CARPETAS_TEMPORALES.map(async (carpeta) => {
      try {
        await deleteAsync(`${cacheDirectory}${carpeta}`, { idempotent: true });
      } catch {
        // Best-effort: que falle una no frena la salida ni deja sin borrar las otras.
      }
    }),
  );
}
