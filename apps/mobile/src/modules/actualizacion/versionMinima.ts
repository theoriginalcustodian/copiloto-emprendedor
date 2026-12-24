/**
 * Versión mínima de la app (E1.22b). Contrato con `GET /app/version` (sin sesión, siempre 200):
 * `{"android": null}` o `{"android": {"version_minima": "N.N.N", "enlace": "https://…", "obligatoria": bool}}`.
 *
 * Ante cualquier duda la app deja trabajar: un error de red o de configuración no deja a nadie afuera.
 */
import { apiClient } from '@copiloto/core';

export interface PedidoDeActualizacion {
  enlace: string;
  obligatoria: boolean;
}

const VERSION = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;

/** `true` si `instalada` es anterior a `minima`; `null` si alguna no es `N.N.N`. */
export function esMenor(instalada: string, minima: string): boolean | null {
  const a = VERSION.exec(instalada);
  const b = VERSION.exec(minima);
  if (!a || !b) return null;
  for (let i = 1; i <= 3; i += 1) {
    const diferencia = Number(a[i]) - Number(b[i]);
    if (diferencia !== 0) return diferencia < 0;
  }
  return false;
}

function esObjeto(valor: unknown): valor is Record<string, unknown> {
  return typeof valor === 'object' && valor !== null;
}

export function pedidoDeActualizacion(respuesta: unknown, instalada: string | undefined): PedidoDeActualizacion | null {
  if (!esObjeto(respuesta) || !esObjeto(respuesta.android) || instalada === undefined) return null;
  const { version_minima: minima, enlace, obligatoria } = respuesta.android;
  if (typeof minima !== 'string' || typeof enlace !== 'string' || !enlace.startsWith('https://')) return null;
  if (esMenor(instalada, minima) !== true) return null;
  return { enlace, obligatoria: obligatoria === true };
}

export async function consultarVersion(instalada: string | undefined): Promise<PedidoDeActualizacion | null> {
  try {
    return pedidoDeActualizacion(await apiClient.get<unknown>('/app/version', { auth: false }), instalada);
  } catch {
    // Por contrato: sin red, 404, 429, 5xx o un servidor viejo que contesta HTML no se avisa nada.
    return null;
  }
}
