/**
 * Última identidad confirmada por `/me`, para abrir la app sin red. Sólo decide qué se dibuja: cada
 * dato lo sigue autorizando el servidor con el token. La guarda y la borra cada plataforma junto con
 * sus tokens.
 */
import type { MeResponse } from './api/types';

export const CLAVE_IDENTIDAD = 'copiloto-identidad';
/** Cuánto espera el arranque a `/me` antes de abrir con lo guardado. */
export const ESPERA_ARRANQUE_MS = 5_000;
/** Pausa entre un intento de confirmar la sesión y el siguiente. */
export const REINTENTO_SESION_MS = 15_000;
export const MENSAJE_SIN_CONEXION = 'Sin conexión. Tu sesión sigue guardada y se abre cuando vuelva la red.';

/** Sin `onboarding_completado`: con un dato viejo se abriría la bienvenida de nuevo. */
export function serializarIdentidad(me: MeResponse): string {
  const copia: MeResponse = { ...me };
  delete copia.onboarding_completado;
  return JSON.stringify(copia);
}

/** `null` si no hay nada, si no es JSON o si no tiene forma de identidad. */
export function leerIdentidad(crudo: string | null): MeResponse | null {
  if (crudo === null) return null;
  try {
    const dato: unknown = JSON.parse(crudo);
    if (dato && typeof dato === 'object' && typeof (dato as { cliente_id?: unknown }).cliente_id === 'string') {
      return dato as MeResponse;
    }
  } catch {
    // almacenamiento ilegible: es como no tener nada guardado
  }
  return null;
}
