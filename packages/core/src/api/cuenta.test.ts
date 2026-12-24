import { beforeEach, describe, expect, it } from 'vitest';

import { configurarApi } from './config';
import { borrarCuenta, exportarCuenta, motivoFalloBorrado } from './cuenta';
import type { HttpPort, PeticionHttp, RespuestaHttp } from './http';
import type { AlmacenTokens } from './tokens';

function respuesta(status: number, body: unknown): RespuestaHttp {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

const tokens: AlmacenTokens = {
  async leerToken() { return 'tok-123'; },
  async guardarToken() {},
  async leerRefresh() { return null; },
  async guardarRefresh() {},
  async limpiar() {},
};

let peticiones: PeticionHttp[];
let responder: () => RespuestaHttp;

beforeEach(() => {
  peticiones = [];
  responder = () => respuesta(200, {});
  const http: HttpPort = {
    async enviar(p) {
      peticiones.push(p);
      return responder();
    },
  };
  configurarApi({ http, tokens });
});

describe('cuenta', () => {
  it('borrar manda DELETE /cuenta con la confirmación y sin cliente_id', async () => {
    responder = () => respuesta(202, { estado: 'en_curso' });
    await expect(borrarCuenta('BORRAR MI CUENTA')).resolves.toEqual({ estado: 'en_curso' });
    expect(peticiones).toHaveLength(1);
    expect(peticiones[0]).toMatchObject({ metodo: 'DELETE', path: '/cuenta' });
    expect(peticiones[0]!.cuerpoJson).toEqual({ confirmar: 'BORRAR MI CUENTA' });
  });

  it('exportar manda GET /cuenta/exportar sin cliente_id', async () => {
    await exportarCuenta();
    expect(peticiones[0]).toMatchObject({ metodo: 'GET', path: '/cuenta/exportar' });
    expect(peticiones[0]!.cuerpoJson).toBeUndefined();
  });

  it.each([
    [403, 'inactiva'],
    [503, 'sin_servicio'],
    [422, 'sin_servicio'],
    [408, 'sin_confirmar'],
    [500, 'sin_confirmar'],
    [401, 'sin_confirmar'],
  ])('un %i da %s', async (status, motivo) => {
    responder = () => respuesta(status, { detail: 'x' });
    const error = await borrarCuenta('BORRAR MI CUENTA').catch((e: unknown) => e);
    expect(motivoFalloBorrado(error)).toBe(motivo);
  });

  it('un corte de red no afirma nada', async () => {
    responder = () => {
      throw new TypeError('Network request failed');
    };
    const error = await borrarCuenta('BORRAR MI CUENTA').catch((e: unknown) => e);
    expect(motivoFalloBorrado(error)).toBe('sin_confirmar');
  });
});
