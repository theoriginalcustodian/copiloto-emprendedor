import { completarMercadoPago, textoDeVueltaMercadoPago, type EstadoVueltaMercadoPago } from '@copiloto/core';

/** Lee `#mp_vuelta` y lo saca de la dirección y del historial antes de usarlo. No se guarda. */
export function consumirVueltaMercadoPago(): string | null {
  const vuelta = new URLSearchParams(window.location.hash.slice(1)).get('mp_vuelta');
  if (vuelta === null) return null;
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
  return vuelta === '' ? null : vuelta;
}

export function avisarVueltaMercadoPago(status: EstadoVueltaMercadoPago): void {
  const texto = textoDeVueltaMercadoPago(status);
  if (texto !== null) window.alert(texto);
}

/** Termina la conexión con la sesión guardada. Nunca rechaza. */
export async function terminarVueltaMercadoPago(vuelta: string): Promise<void> {
  const { status } = await completarMercadoPago(vuelta);
  avisarVueltaMercadoPago(status);
}
