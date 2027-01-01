import { beforeEach, describe, expect, it } from 'vitest';

import { confirmarConTokenFresco, estadoFactura, MOTIVO_REPETIDA, textoDeRepetida, type FacturaALaVista } from './afip';
import { configurarApi } from './config';
import { MOTIVO_SERVIDOR, REPETIDA, servidorRepetida, tokensDePrueba } from './facturaRepetida.fake';

const LEIDA = { id: 123, puntoVenta: 1, nro: 45, emitidaAt: '2026-12-27T13:05:00+00:00', token: 'tok-2' };

describe('factura repetida (E1.120)', () => {
  let s: ReturnType<typeof servidorRepetida>;
  beforeEach(() => {
    s = servidorRepetida();
    configurarApi({ http: s.http, tokens: tokensDePrueba });
  });
  const vista = () => estadoFactura('f-1');

  it('lee `repetida`; `null` cuando no frenó', async () => {
    expect((await vista()).repetida).toBeNull();
    s.frenar();
    expect(await vista()).toMatchObject({ repetida: LEIDA, motivoCodigo: 'factura_repetida', motivo: MOTIVO_SERVIDOR });
  });

  it('servidor viejo sin el campo: se lee `null` y se emite como siempre', async () => {
    delete s.estado.repetida;
    s.freno = null;
    const v = await vista();
    expect(v.repetida).toBeNull();
    delete s.estado.repetida;
    expect(await confirmarConTokenFresco('f-1', v)).toMatchObject({ emitida: true });
    expect(s.emitidas).toBe(1);
  });

  it('frenada que la persona NO vio: no manda nada y devuelve `cambio`', async () => {
    const v = await vista();
    s.frenar();
    const r = await confirmarConTokenFresco('f-1', v);
    expect(r).toMatchObject({ emitida: false, cambio: true, motivo: MOTIVO_SERVIDOR, estado: { repetida: LEIDA } });
    expect(s.confirmados).toEqual([]);
  });

  it('frenada que SÍ vio: confirma con el token nuevo y emite', async () => {
    s.frenar();
    const r = await confirmarConTokenFresco('f-1', await vista());
    expect(r.emitida).toBe(true);
    expect(s.confirmados).toEqual(['tok-2']);
    expect(s.emitidas).toBe(1);
  });

  it('vio otra repetida (otro id): no manda nada', async () => {
    s.frenar();
    const v: FacturaALaVista = await vista();
    s.estado.repetida = { ...REPETIDA, id: 124, nro: 47 };
    const r = await confirmarConTokenFresco('f-1', v);
    expect(r).toMatchObject({ emitida: false, cambio: true, estado: { repetida: { id: 124 } } });
    expect(s.confirmados).toEqual([]);
  });

  it('la frena al confirmar y la lectura ya lo muestra: NO dice que salió', async () => {
    const r = await confirmarConTokenFresco('f-1', await vista());
    expect(r).toMatchObject({ emitida: false, cambio: true, estado: { repetida: LEIDA } });
    expect(s.emitidas).toBe(0);
  });

  it('al confirmar «otra igual», una lectura atrasada con la misma `repetida` no cuenta como freno', async () => {
    s.frenar();
    const v = await vista();
    const vieja = JSON.parse(JSON.stringify(s.estado)) as typeof s.estado;
    const real = s.http.enviar;
    let confirmado = false;
    configurarApi({
      tokens: tokensDePrueba,
      http: {
        enviar: async (p) => {
          const res = await real(p);
          if (p.path.endsWith('/confirmar')) confirmado = true;
          else if (confirmado) return { ok: true, status: 200, json: async () => vieja };
          return res;
        },
      },
    });
    expect(await confirmarConTokenFresco('f-1', v)).toEqual({ emitida: true, estado: expect.objectContaining({ estado: 'emitiendo', repetida: null }) });
  });

  it('corte al confirmar y la frenó: la relectura lo dice, no queda «en duda»', async () => {
    const v = await vista();
    const real = s.http.enviar;
    configurarApi({
      tokens: tokensDePrueba,
      http: {
        enviar: async (p) => {
          const res = await real(p);
          if (p.path.endsWith('/confirmar')) throw new Error('se cortó');
          return res;
        },
      },
    });
    const r = await confirmarConTokenFresco('f-1', v);
    expect(r).toMatchObject({ emitida: false, cambio: true, estado: { repetida: LEIDA } });
    expect(r.enDuda).toBeUndefined();
  });

  it('corte al confirmar la segunda y sigue frenada: en duda, no vuelve a preguntar', async () => {
    s.frenar();
    const v = await vista();
    const real = s.http.enviar;
    configurarApi({
      tokens: tokensDePrueba,
      http: { enviar: async (p) => (p.path.endsWith('/confirmar') ? Promise.reject(new Error('se cortó')) : real(p)) },
    });
    const r = await confirmarConTokenFresco('f-1', v);
    expect(r).toMatchObject({ emitida: false, enDuda: true });
    expect(r.cambio).toBeUndefined();
  });

  it('frenada: el token va sólo en `repetida`', async () => {
    s.frenar();
    expect(await vista()).toMatchObject({ tokenConfirmacion: null, repetida: { token: 'tok-2' } });
  });

  it('otro `motivo` con `repetida` puesta no se muestra como la pregunta', () => {
    const estado = { estado: 'esperando_confirmacion', repetida: LEIDA, motivo: 'ítem inválido: x', motivoCodigo: 'item_invalido' };
    expect(textoDeRepetida(estado as never)).toBe(MOTIVO_REPETIDA);
    expect(textoDeRepetida({ ...estado, motivo: MOTIVO_SERVIDOR, motivoCodigo: 'factura_repetida' } as never)).toBe(MOTIVO_SERVIDOR);
  });

  it('editada y frenada otra vez por la MISMA: pregunta, no dice que salió', async () => {
    s.frenar();
    const v = await vista();
    s.editar();
    const r = await confirmarConTokenFresco('f-1', v);
    expect(r).toMatchObject({ emitida: false, cambio: true, estado: { repetida: LEIDA } });
    expect(s.confirmados).toEqual(['tok-3']);
    expect(s.emitidas).toBe(0);
  });
});
