import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configurarApi, MOTIVO_EN_DUDA } from '@copiloto/core';

import { MOTIVO_SERVIDOR, servidorRepetida, tokensDePrueba } from '../../../../../packages/core/src/api/facturaRepetida.fake';
import { PantallaFacturacion } from './PantallaFacturacion';

const BASE = 'facturacion-paso-resumen';

describe('PantallaFacturacion (web) — factura repetida (E1.120)', () => {
  let s: ReturnType<typeof servidorRepetida>;
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    s = servidorRepetida();
    configurarApi({ http: s.http, tokens: tokensDePrueba });
  });
  afterEach(() => vi.useRealTimers());

  const pasar = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const tocar = async (testId: string) => {
    fireEvent.click(screen.getByTestId(testId));
    await pasar(20);
  };
  const montar = async () => {
    const r = render(<PantallaFacturacion facturaIdInicial="f-1" />);
    await screen.findByTestId(BASE);
    return r;
  };
  const preguntado = () => {
    expect(screen.getByTestId(`${BASE}-repetida`)).toHaveTextContent(MOTIVO_SERVIDOR);
    expect(screen.getByTestId(`${BASE}-confirmar`)).toHaveTextContent('Emitir otra igual');
    expect(screen.getByTestId(`${BASE}-cancelar`)).toHaveTextContent('No, era la misma');
    expect(screen.queryByTestId(`${BASE}-aviso-no-op`)).toBeNull();
    expect(s.emitidas).toBe(0);
  };

  it.each(['ya', 'despues'] as const)('la frena (%s): vuelve al resumen y pregunta', async (freno) => {
    s.freno = freno;
    await montar();
    await tocar(`${BASE}-confirmar`);
    await pasar(3500);
    preguntado();
    expect(s.confirmados).toEqual(['tok-1']);
  });

  it('«Emitir otra igual», con doble toque: un solo pedido con el token nuevo', async () => {
    await montar();
    await tocar(`${BASE}-confirmar`);
    const boton = screen.getByTestId(`${BASE}-confirmar`);
    fireEvent.click(boton);
    fireEvent.click(boton);
    await pasar(3500);
    expect(s.confirmados).toEqual(['tok-1', 'tok-2']);
    expect(screen.getByTestId('facturacion-comprobante-cae')).toHaveTextContent('74123456789012');
  });

  it('«No, era la misma»: cancela el borrador y dice que no se emitió otra', async () => {
    await montar();
    await tocar(`${BASE}-confirmar`);
    await tocar(`${BASE}-cancelar`);
    expect(screen.getByTestId('facturacion-cancelada')).toHaveTextContent('No se emitió otra factura.');
    expect(s.cancelados).toBe(1);
    expect(s.confirmados).toEqual(['tok-1']);
  });

  it('en duda y tocando «Emitir» de nuevo: pregunta, no emite', async () => {
    await montar();
    s.cortar = true;
    await tocar(`${BASE}-confirmar`);
    expect(screen.getByTestId(`${BASE}-aviso-no-op`)).toHaveTextContent(MOTIVO_EN_DUDA);
    await tocar(`${BASE}-confirmar`);
    preguntado();
    expect(s.confirmados).toEqual(['tok-1']);
  });

  it('en duda: la consulta periódica trae el freno y reemplaza el «no sabemos»', async () => {
    await montar();
    s.cortar = true;
    await tocar(`${BASE}-confirmar`);
    await pasar(5500);
    preguntado();
  });

  it('corte al confirmar la segunda: queda en duda y repetir no emite dos veces', async () => {
    await montar();
    await tocar(`${BASE}-confirmar`);
    const real = s.http.enviar;
    configurarApi({
      tokens: tokensDePrueba,
      http: { enviar: (p) => (p.path.endsWith('/confirmar') ? Promise.reject(new Error('corte')) : real(p)) },
    });
    await tocar(`${BASE}-confirmar`);
    await pasar(5500);
    expect(screen.getByTestId(`${BASE}-aviso-no-op`)).toHaveTextContent(MOTIVO_EN_DUDA);
    configurarApi({ http: s.http, tokens: tokensDePrueba });
    await tocar(`${BASE}-confirmar`);
    await pasar(3500);
    expect(s.emitidas).toBe(1);
  });

  it('salir y volver a la pantalla: sigue preguntando, sin mandar nada', async () => {
    s.frenar();
    const r = await montar();
    preguntado();
    r.unmount();
    await montar();
    preguntado();
    expect(s.confirmados).toEqual([]);
  });

  /** El borrador dejó de existir en el servidor. */
  const borrarBorrador = () => {
    configurarApi({
      tokens: tokensDePrueba,
      http: { enviar: async (p) => (p.path.startsWith('/afip/facturas/') ? { ok: false, status: 404, json: async () => ({ detail: 'factura_no_existe' }) } : s.http.enviar(p)) },
    });
  };

  it.each(['ya', 'despues'] as const)('editada y frenada otra vez por la misma (%s): pregunta de nuevo', async (freno) => {
    s.freno = freno;
    s.frenar();
    await montar();
    s.editar();
    await tocar(`${BASE}-confirmar`);
    await pasar(3500);
    preguntado();
    expect(s.confirmados).toEqual(['tok-3']);
  });

  it('«No, era la misma» que falla: no dice que canceló', async () => {
    s.frenar();
    await montar();
    const real = s.http.enviar;
    configurarApi({
      tokens: tokensDePrueba,
      http: { enviar: (p) => (p.path.endsWith('/cancelar') ? Promise.reject(new Error('sin red')) : real(p)) },
    });
    await tocar(`${BASE}-cancelar`);
    expect(screen.queryByTestId('facturacion-cancelada')).toBeNull();
    expect(screen.queryByTestId('facturacion-cancelada-era-la-misma')).toBeNull();
    expect(screen.getByTestId(`${BASE}-aviso-no-op`)).toHaveTextContent(/No pudimos/);
  });

  it.each(['confirmar', 'cancelar'])('frenada y el borrador ya no existe (%s): lo dice y deja salir', async (boton) => {
    s.frenar();
    await montar();
    borrarBorrador();
    await tocar(`${BASE}-${boton}`);
    expect(screen.getByTestId('facturacion-borrador-perdido')).toHaveTextContent('ya no existe');
    expect(screen.queryByTestId('facturacion-cancelada')).toBeNull();
    configurarApi({ http: s.http, tokens: tokensDePrueba });
    await tocar('facturacion-borrador-perdido-nueva');
    expect(screen.queryByTestId('facturacion-borrador-perdido')).toBeNull();
  });
});
