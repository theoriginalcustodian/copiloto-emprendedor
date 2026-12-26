import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  CLAVE_IDENTIDAD,
  leerIdentidad,
  serializarIdentidad,
  type AlmacenClave,
  type AlmacenTokens,
  type MeResponse,
} from '@copiloto/core';

import { CLAVE_CUIT_AFIP } from '../modules/afip/claveCuit';
import { borrarArchivoDeDatos } from '../modules/misDatos/compartirDatos';
import { borrarArchivosTemporales } from './archivosTemporales';

/**
 * Almacén clave-valor, async. Un solo adaptador para las dos plataformas: AsyncStorage usa
 * `localStorage` en web (verificado empíricamente en `almacen.test.web.ts` -- no se asume, ver esa
 * verificación para la evidencia). Best-effort: si el almacenamiento falla (cuota, modo privado), se
 * degrada en silencio en vez de tirar la app abajo — perder una preferencia no puede romper la sesión.
 *
 * Nace en la Task 3 (el `ThemeProvider` lo usa para persistir el skin elegido); la Task 4 suma acá
 * `almacenTokens` para los tokens de sesión; la Task 7 la reusa para persistir sesión/historial del
 * chat (`modules/chat/useChat.ts`). Un solo puerto, tres consumidores.
 *
 * `AlmacenClave` se IMPORTA de `@copiloto/core` (no se redeclara acá) — hallazgo de la Task 6: esta
 * interfaz nació acá antes de que el core tuviera un módulo `chat`, y quedó duplicada (misma forma,
 * dos declaraciones) cuando `packages/core/src/chat/ports.ts` la sumó. Una sola fuente de verdad.
 */
export const almacenClave: Omit<AlmacenClave, 'leer'> & {
  /** Con `avisarFalla`, una lectura que falla rechaza: `null` queda sólo para «no hay nada guardado». */
  leer(clave: string, opciones?: { avisarFalla: boolean }): Promise<string | null>;
} = {
  async leer(clave, opciones) {
    try {
      return await AsyncStorage.getItem(clave);
    } catch (error) {
      if (opciones?.avisarFalla) throw error;
      return null;
    }
  },
  async guardar(clave, valor) {
    try {
      await AsyncStorage.setItem(clave, valor);
    } catch {
      // Best-effort: ver docstring de AlmacenClave — una preferencia perdida no puede romper la sesión.
    }
  },
  async borrar(clave) {
    try {
      await AsyncStorage.removeItem(clave);
    } catch {
      // Best-effort: ver docstring de AlmacenClave.
    }
  },
};

/** Deja el aparato sin nada local (tokens, historial del chat, tema). Se usa al borrar la cuenta. Nunca rechaza. */
export async function borrarTodoLoLocal(): Promise<void> {
  try {
    await AsyncStorage.clear();
  } catch {
    // Best-effort: ver docstring de AlmacenClave.
  }
}

/** Última identidad confirmada, para abrir sin red. Se borra junto con los tokens. */
export const almacenIdentidad = {
  async leer(): Promise<MeResponse | null> {
    return leerIdentidad(await almacenClave.leer(CLAVE_IDENTIDAD));
  },
  guardar: (me: MeResponse): Promise<void> => almacenClave.guardar(CLAVE_IDENTIDAD, serializarIdentidad(me)),
  borrar: (): Promise<void> => almacenClave.borrar(CLAVE_IDENTIDAD),
};

// MISMAS keys que la PWA: un usuario que ya tenía sesión en la web no la pierde.
const CLAVE_TOKEN = 'copiloto-token';
const CLAVE_REFRESH = 'copiloto-refresh';

/**
 * `AlmacenTokens` (ADR-010) para React Native/web -- reusa `almacenClave` de arriba en vez de
 * duplicar el try/catch best-effort: el core no le pregunta a la plataforma si el almacenamiento
 * pudo fallar, así que la degradación silenciosa vive UNA sola vez, acá arriba.
 */
let sesion = 0;

export const almacenTokens: Required<AlmacenTokens> = {
  marca: () => String(sesion),
  leerToken: () => almacenClave.leer(CLAVE_TOKEN),
  guardarToken: (token) => almacenClave.guardar(CLAVE_TOKEN, token),
  leerRefresh: () => almacenClave.leer(CLAVE_REFRESH),
  guardarRefresh: (token) => almacenClave.guardar(CLAVE_REFRESH, token),
  /**
   * Fin de sesión. Regla: una clave nueva que no lleve la cuenta en su nombre se borra acá, o se anota
   * con su motivo en el test (d) de `almacen.test.ts`.
   */
  async limpiar() {
    sesion += 1; // antes de cualquier `await`
    // Todos los borrados salen juntos: una escritura posterior (otra cuenta) queda detrás de todos.
    await Promise.all([
      almacenClave.borrar(CLAVE_TOKEN),
      almacenClave.borrar(CLAVE_REFRESH),
      almacenIdentidad.borrar(),
      almacenClave.borrar(CLAVE_CUIT_AFIP),
      borrarArchivoDeDatos(),
      borrarArchivosTemporales(),
    ]);
  },
};
