import type { EstadoFacturaResp, MotivoCodigo } from './afip';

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

/**
 * Si la última lectura del servidor dice que la factura salió. Confirmar no alcanza: ahí el servidor sólo
 * tomó el pedido y ARCA todavía no contestó.
 */
export function facturaSalio(estado: EstadoFacturaResp | null): boolean {
  return estado != null && (estado.resultado != null || estado.estado === 'emitida' || estado.estado === 'entregada');
}

/** Confirmada y ARCA sin contestar. */
export const FACTURA_EMITIENDO = {
  titulo: 'Emitiendo la factura…',
  nota: 'Todavía no sabemos si salió. Cuando ARCA conteste, lo vas a ver acá.',
} as const;

/** Confirmada y sin ninguna lectura todavía. */
export const FACTURA_CONSULTANDO = {
  titulo: 'Consultando la factura…',
  nota: 'Ya la mandaste a emitir. Estamos mirando cómo salió.',
} as const;
