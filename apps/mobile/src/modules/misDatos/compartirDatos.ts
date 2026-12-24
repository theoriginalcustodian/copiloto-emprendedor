import { NOMBRE_ARCHIVO_DATOS, type DatosDeCuenta } from '@copiloto/core';
import { cacheDirectory, deleteAsync, writeAsStringAsync } from 'expo-file-system/legacy';

/** Nombre fijo en la caché privada: cada exportación pisa la anterior. */
const rutaDelArchivo = () => `${cacheDirectory}${NOMBRE_ARCHIVO_DATOS}`;

/**
 * Escribe la exportación y abre la hoja de compartir. El archivo NO se borra al cerrarse la hoja: la app
 * que lo recibe puede estar leyéndolo. Lo borra `borrarArchivoDeDatos` al terminar la sesión y al borrar la cuenta.
 */
export async function compartirDatos(datos: DatosDeCuenta): Promise<'compartido' | 'sin_modulo'> {
  // `require` y no `import`: `expo-sharing` es nativo y un APK viejo puede no traerlo (ver
  // `BarraNavegacionOculta` en `app/_layout.tsx`).
  let compartir: typeof import('expo-sharing');
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- nativo opcional
    compartir = require('expo-sharing');
  } catch {
    return 'sin_modulo';
  }
  const ruta = rutaDelArchivo();
  await writeAsStringAsync(ruta, JSON.stringify(datos, null, 2));
  await compartir.shareAsync(ruta, { mimeType: 'application/json' });
  return 'compartido';
}

/** Nunca rechaza: si no había archivo, no hay nada que borrar. */
export async function borrarArchivoDeDatos(): Promise<void> {
  try {
    await deleteAsync(rutaDelArchivo(), { idempotent: true });
  } catch {
    // Best-effort: el archivo vive en la caché privada de la app.
  }
}
