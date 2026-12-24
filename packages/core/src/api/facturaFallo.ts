import type { MotivoCodigo } from './afip';

/** Qué pasó con una factura que no salió, según el código estable del servidor. Sin punto final. */
const TITULOS: Readonly<Record<string, string>> = {
  rechazo_afip: 'ARCA rechazó la factura',
  emision_sin_confirmar: 'No sabemos si la factura salió',
  comprobante_por_revisar: 'No sabemos si la factura salió',
  factura_recuperada: 'Esa factura ya había salido',
};

/**
 * El título de una factura que terminó en `rechazada`. Ese estado lo comparten un rechazo de ARCA y
 * otros finales, así que sólo se culpa a ARCA ante `rechazo_afip`; lo desconocido no afirma de más.
 */
export function tituloDeFacturaNoEmitida(codigo: MotivoCodigo | null): string {
  return (codigo != null && Object.hasOwn(TITULOS, codigo) && TITULOS[codigo]) || 'La factura no salió';
}

/** Sólo un rechazo confirmado de ARCA se pinta como error. */
export function esRechazoDeArca(codigo: MotivoCodigo | null): boolean {
  return codigo === 'rechazo_afip';
}
