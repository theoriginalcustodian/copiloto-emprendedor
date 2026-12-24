import { describe, expect, it } from 'vitest';

import type { EstadoAnulacion } from './afip';
import { ApiError } from './errors';
import {
  TEXTO_ANULACION_FALLO,
  textoDeFalloAlConfirmar,
  textoDeFalloDeAnulacion,
  vistaDeAnulacion,
} from './anulacionFallo';

describe('textoDeFalloDeAnulacion', () => {
  it('prefiere el `motivo` del 409 de confirmar', () => {
    const err = new ApiError(409, 'conflict', 'otro', { motivo: 'La anulación ya quedó fallida', motivo_codigo: 'x' });
    expect(textoDeFalloDeAnulacion(err)).toBe('La anulación ya quedó fallida');
  });
  it('sin motivo, el detail del backend', () => {
    expect(textoDeFalloDeAnulacion(new ApiError(400, 'bad', 'CAE vencido', {}))).toBe('CAE vencido');
  });
  it('un ApiError sin nada legible, o un error cualquiera, da el texto genérico (nunca vacío)', () => {
    expect(textoDeFalloDeAnulacion(new ApiError(500, 'boom'))).toBe(TEXTO_ANULACION_FALLO);
    expect(textoDeFalloDeAnulacion(new Error('network'))).toBe(TEXTO_ANULACION_FALLO);
    expect(textoDeFalloDeAnulacion(undefined)).toBe(TEXTO_ANULACION_FALLO);
    expect(textoDeFalloDeAnulacion(new ApiError(409, 'c', '  ', { motivo: '   ' }))).toBe(TEXTO_ANULACION_FALLO);
  });
});

const estado = (over: Partial<EstadoAnulacion>): EstadoAnulacion => ({
  paso: 'fallida',
  original: null,
  errores: [],
  resultado: null,
  motivo: null,
  terminado: false,
  marcada: false,
  ...over,
});
const falta = (codigo: string) => ({ codigo, campo: 'comprobante', mensaje: `mensaje de ${codigo}` });

const DUDA =
  'No pudimos confirmar si ARCA emitió la nota de crédito. Antes de intentar otra, fijate en ARCA si ya figura.';

describe('vistaDeAnulacion', () => {
  it.each([
    [
      estado({ paso: 'iniciado' }),
      'espera',
      'Estamos leyendo la factura en ARCA. Si tarda más de un minuto, cerrá y tocá «Anular» de nuevo.',
    ],
    [
      estado({ paso: 'emitiendo_nota_credito' }),
      'espera',
      'Estamos emitiendo la nota de crédito. Puede tardar unos minutos. Si cerrás, sigue sola.',
    ],
    [
      estado({ paso: 'anulada', terminado: true, marcada: true, motivo: 'ignorado' }),
      'anulada',
      'Nota de crédito emitida. El comprobante quedó anulado.',
    ],
    [estado({ paso: 'cancelada', terminado: true }), 'reintentable', 'La anulación se canceló y no se emitió nada.'],
    [estado({ paso: 'cancelada', terminado: true, motivo: 'Venció' }), 'reintentable', 'Venció'],
  ] as const)('(a) %o → %s', (e, tipo, texto) => {
    expect(vistaDeAnulacion(e)).toEqual({ tipo, texto });
  });

  it('(a) esperando confirmación → confirmar', () => {
    expect(vistaDeAnulacion(estado({ paso: 'esperando_confirmacion' }))).toEqual({ tipo: 'confirmar' });
  });

  it.each(['datos_fiscales_no_disponibles', 'anulacion_desactualizada', 'emision_no_iniciada', 'rechazo_afip', 'emision_sin_confirmar'])(
    '(b) fallida con %s se puede reintentar',
    (codigo) => {
      expect(vistaDeAnulacion(estado({ errores: [falta(codigo)], motivo: 'Motivo' }))).toEqual({
        tipo: 'reintentable',
        texto: 'Motivo',
      });
    },
  );

  it('(b) un solo código que no es seguro alcanza para no ofrecer repetir', () => {
    expect(vistaDeAnulacion(estado({ errores: [falta('ya_anulada')] })).tipo).toBe('final');
    expect(vistaDeAnulacion(estado({ errores: [falta('rechazo_afip'), falta('ya_anulada')] })).tipo).toBe('final');
    expect(vistaDeAnulacion(estado({ errores: [falta('codigo_nuevo')] })).tipo).toBe('final');
    expect(vistaDeAnulacion(estado({ errores: [falta('comprobante_por_revisar')] })).tipo).toBe('final');
  });

  it('(b) sin motivo usa el mensaje del primer error, y sin eso el genérico', () => {
    expect(vistaDeAnulacion(estado({ errores: [falta('ya_anulada')] }))).toMatchObject({
      texto: 'mensaje de ya_anulada',
    });
    expect(vistaDeAnulacion(estado({ errores: [{ codigo: 'x', campo: 'c', mensaje: '' }] }))).toMatchObject({
      texto: 'No se pudo completar la anulación.',
    });
  });

  it('(b) fallida sin errores es dudosa y no repite el texto interno', () => {
    const vista = vistaDeAnulacion(estado({ terminado: true, motivo: 'Activity task failed' }));
    expect(vista).toEqual({ tipo: 'dudosa', texto: DUDA });
  });

  it('(c) anulada sin marcar muestra el motivo', () => {
    expect(vistaDeAnulacion(estado({ paso: 'anulada', motivo: 'Falta marcarla' }))).toEqual({
      tipo: 'anulada',
      texto: 'Falta marcarla',
    });
  });

  it('(d) un paso desconocido espera mientras no termine; terminado es dudoso', () => {
    expect(vistaDeAnulacion(estado({ paso: 'nuevo' }))).toEqual({
      tipo: 'espera',
      texto: 'Estamos procesando la anulación.',
    });
    expect(vistaDeAnulacion(estado({ paso: 'nuevo', terminado: true }))).toEqual({ tipo: 'dudosa', texto: DUDA });
  });
});

describe('textoDeFalloAlConfirmar', () => {
  it('(e) si no se sabe si entró (red, 503, 408, 404), pide confirmar de nuevo', () => {
    for (const err of [new Error('network'), new ApiError(503, 'x'), new ApiError(408, 'x'), new ApiError(404, 'x')]) {
      expect(textoDeFalloAlConfirmar(err)).toBe(
        'No pudimos saber si se tomó la confirmación. Si te la seguimos pidiendo, confirmá de nuevo: no se emite dos veces.',
      );
    }
  });
  it('(e) un 409 con motivo muestra ese motivo', () => {
    expect(textoDeFalloAlConfirmar(new ApiError(409, 'conflict', 'x', { motivo: 'Ya venció' }))).toBe('Ya venció');
  });
});
