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

// Volver sin sesión se recuerda para avisar al entrar. En `sessionStorage`, porque entrar con Google sale
// de la página; vale lo mismo que el enlace de vuelta y se usa una sola vez.
const CLAVE_SIN_SESION = 'copiloto-mp-sin-sesion';
const VIGENCIA_SIN_SESION_MS = 10 * 60 * 1000;

export function recordarVueltaSinSesion(): void {
  try {
    window.sessionStorage.setItem(CLAVE_SIN_SESION, String(Date.now()));
  } catch {
    // Sin almacenamiento tampoco queda la sesión: no hay ingreso al que avisarle.
  }
}

/** ¿Hay un aviso pendiente y vigente? Lo borra. */
export function tomarVueltaSinSesion(): boolean {
  try {
    const desde = window.sessionStorage.getItem(CLAVE_SIN_SESION);
    window.sessionStorage.removeItem(CLAVE_SIN_SESION);
    return desde !== null && Date.now() - Number(desde) <= VIGENCIA_SIN_SESION_MS;
  } catch {
    return false;
  }
}

/** Termina la conexión con la sesión guardada. Nunca rechaza. */
export async function terminarVueltaMercadoPago(vuelta: string): Promise<void> {
  const { status } = await completarMercadoPago(vuelta);
  avisarVueltaMercadoPago(status);
}
