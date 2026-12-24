import type { EstadoAnulacion } from './afip';
import { ApiError, esResultadoIncierto } from './errors';

/** El texto que ve el emprendedor cuando anular un comprobante no pudo llevarse a cabo. */
export const TEXTO_ANULACION_FALLO = 'No pudimos completar la anulación. Probá de nuevo.';

/** `anularComprobante` devolvió `no_disponible` (503 / app de AFIP no montada): no es un error de red. */
export const TEXTO_ANULACION_NO_DISPONIBLE =
  'La anulación todavía no está disponible. Probá de nuevo en un rato.';

/**
 * Por qué falló anular o confirmar la nota de crédito, en palabras de la persona (SM-D7, #1009).
 *
 * Los dos pasos del flujo (`anularComprobante` → `confirmarAnulacion`) lanzan `ApiError` cuando el backend
 * contesta con error, y el 409 de confirmar trae `{motivo, motivo_codigo}` (la confirmación no se tomó,
 * p. ej. la anulación ya quedó `fallida`). Se prefiere el `motivo` que el backend ya redactó; sin él, el
 * `detail`; sin ninguno de los dos, un texto genérico — **nunca** silencio: que la persona crea que se
 * anuló una factura fiscal que sigue vigente es peor que un mensaje torpe.
 */
export function textoDeFalloDeAnulacion(err: unknown): string {
  if (err instanceof ApiError) {
    const body = err.body;
    if (typeof body === 'object' && body !== null) {
      const motivo = (body as { motivo?: unknown }).motivo;
      if (typeof motivo === 'string' && motivo.trim() !== '') return motivo.trim();
    }
    if (typeof err.detail === 'string' && err.detail.trim() !== '') return err.detail.trim();
  }
  return TEXTO_ANULACION_FALLO;
}

/** Lo que la pantalla muestra para un estado de `GET /afip/anulaciones/{id}`. */
export type VistaAnulacion =
  | { tipo: 'espera' | 'anulada' | 'reintentable' | 'final' | 'dudosa'; texto: string }
  | { tipo: 'confirmar' };

/**
 * Códigos de `errores` con los que se puede volver a intentar sin riesgo de emitir dos veces: o es seguro
 * que no salió, o el servidor busca en ARCA antes de emitir (`emision_sin_confirmar`, #128). Ante un
 * código que no está acá no se ofrece reintentar.
 */
const CODIGOS_REINTENTABLES: ReadonlySet<string> = new Set([
  'datos_fiscales_no_disponibles',
  'anulacion_desactualizada',
  'emision_no_iniciada',
  'rechazo_afip',
  'emision_sin_confirmar',
]);

const TEXTO_ESPERA_INICIADO =
  'Estamos leyendo la factura en ARCA. Si tarda más de un minuto, cerrá y tocá «Anular» de nuevo.';
const TEXTO_ESPERA_EMITIENDO =
  'Estamos emitiendo la nota de crédito. Puede tardar unos minutos. Si cerrás, sigue sola.';
const TEXTO_ESPERA_OTRA = 'Estamos procesando la anulación.';
const TEXTO_ANULADA = 'Nota de crédito emitida. El comprobante quedó anulado.';
const TEXTO_CANCELADA = 'La anulación se canceló y no se emitió nada.';
const TEXTO_NO_COMPLETADA = 'No se pudo completar la anulación.';
const TEXTO_DUDOSA =
  'No pudimos confirmar si ARCA emitió la nota de crédito. Antes de intentar otra, fijate en ARCA si ya figura.';
const TEXTO_CONFIRMACION_INCIERTA =
  'No pudimos saber si se tomó la confirmación. Si te la seguimos pidiendo, confirmá de nuevo: no se emite dos veces.';
export const TEXTO_CONSULTA_ANULACION_FALLO =
  'No pudimos consultar si esta factura ya tiene una anulación. Probá de nuevo.';

/**
 * Traduce el estado de una anulación a lo que la persona puede hacer. **Nunca** ofrece repetir una que
 * pudo haber salido sin que el servidor la busque antes: `fallida` sin `errores` es `dudosa` (otro intento emitiría una segunda nota de
 * crédito), y ahí tampoco se muestra `motivo`, que es texto interno.
 */
export function vistaDeAnulacion(e: EstadoAnulacion): VistaAnulacion {
  const motivo = e.motivo?.trim() ?? '';
  switch (e.paso) {
    case 'anulada':
      return { tipo: 'anulada', texto: !e.marcada && motivo ? motivo : TEXTO_ANULADA };
    case 'cancelada':
      return { tipo: 'reintentable', texto: motivo || TEXTO_CANCELADA };
    case 'fallida': {
      const errores = e.errores ?? [];
      if (errores.length === 0) return { tipo: 'dudosa', texto: TEXTO_DUDOSA };
      return {
        tipo: errores.every((f) => CODIGOS_REINTENTABLES.has(f.codigo)) ? 'reintentable' : 'final',
        texto: motivo || errores[0]?.mensaje || TEXTO_NO_COMPLETADA,
      };
    }
    case 'esperando_confirmacion':
      return { tipo: 'confirmar' };
    default:
      if (e.terminado) return { tipo: 'dudosa', texto: TEXTO_DUDOSA };
      if (e.paso === 'iniciado') return { tipo: 'espera', texto: TEXTO_ESPERA_INICIADO };
      if (e.paso === 'emitiendo_nota_credito') return { tipo: 'espera', texto: TEXTO_ESPERA_EMITIENDO };
      return { tipo: 'espera', texto: TEXTO_ESPERA_OTRA };
  }
}

/**
 * Por qué falló **confirmar**. Si no se sabe si el servidor la tomó (red, 408, 5xx) o ya no la encuentra
 * (404), se dice eso: confirmar dos veces la misma anulación no emite dos notas de crédito.
 */
export function textoDeFalloAlConfirmar(err: unknown): string {
  if (esResultadoIncierto(err) || (err instanceof ApiError && err.status === 404)) {
    return TEXTO_CONFIRMACION_INCIERTA;
  }
  return textoDeFalloDeAnulacion(err);
}
