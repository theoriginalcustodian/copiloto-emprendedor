import { LEGAL_VERSION } from '@copiloto/core';

import { api, ApiError } from '../lib/api';

/** ¿Sigue siendo la sesión para la que se empezó esto? */
type Vigente = () => boolean;

/** Cuánto espera el ingreso a que se registre la aceptación antes de seguir sin ella. */
export const ESPERA_MAXIMA_ACEPTACION_MS = 4000;

/**
 * Registra la versión de los términos que aceptó una cuenta recién creada. Informa, no bloquea:
 * reintenta una sola vez si falló la red y nunca rechaza.
 */
async function registrarAceptacion(vigente: Vigente): Promise<void> {
  for (let intento = 1; intento <= 2; intento += 1) {
    // El reintento puede llegar cuando ya hay otra cuenta: no se le registra la aceptación ajena.
    if (intento > 1 && !vigente()) return;
    try {
      await api.aceptarLegal(LEGAL_VERSION);
      return;
    } catch (err) {
      const falloDeRed = !(err instanceof ApiError) || err.status === 408;
      if (!falloDeRed) return;
    }
  }
}

/** El registro con plazo, para los dos caminos de alta: un pedido colgado no deja afuera a nadie. */
export async function registrarAceptacionSinFrenar(vigente: Vigente): Promise<void> {
  let temporizador: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    registrarAceptacion(vigente),
    new Promise<void>((resolve) => {
      temporizador = setTimeout(resolve, ESPERA_MAXIMA_ACEPTACION_MS);
    }),
  ]);
  clearTimeout(temporizador);
}
