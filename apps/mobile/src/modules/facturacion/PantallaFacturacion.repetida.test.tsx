import { act, fireEvent, render, screen } from '@testing-library/react-native';

import { configurarApi, MOTIVO_EN_DUDA } from '@copiloto/core';

import { MOTIVO_SERVIDOR, servidorRepetida, tokensDePrueba } from '../../../../../packages/core/src/api/facturaRepetida.fake';
import { ThemeProvider } from '../../theme/ThemeProvider';
import { PantallaFacturacion } from './PantallaFacturacion';

jest.mock('expo-router', () => {
  const { useEffect } = require('react');
  return {
    router: { push: jest.fn(), back: jest.fn(), dismissAll: jest.fn() },
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
  };
});
jest.mock('./useDictadoFactura', () => ({
  useDictadoFactura: () => ({ ocupado: false, pregunta: null, aviso: null, dictar: async () => null }),
}));

const BASE = 'facturacion-paso-resumen';

describe('PantallaFacturacion (mobile) — factura repetida (E1.120)', () => {
  let s: ReturnType<typeof servidorRepetida>;
  beforeEach(() => {
    jest.useFakeTimers();
    s = servidorRepetida();
    configurarApi({ http: s.http, tokens: tokensDePrueba });
  });
  afterEach(() => jest.useRealTimers());

  const pasar = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
  const tocar = async (testId: string) => {
    await fireEvent.press(screen.getByTestId(testId));
    await pasar(20);
  };
  const montar = async () => {
    const r = await render(
      <ThemeProvider>
        <PantallaFacturacion facturaIdInicial="f-1" />
      </ThemeProvider>,
    );
    await pasar(50);
    screen.getByTestId(BASE);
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
    await fireEvent.press(screen.getByTestId(`${BASE}-confirmar`));
    const otra = screen.queryByTestId(`${BASE}-confirmar`);
    if (otra) await fireEvent.press(otra);
    await pasar(3500);
    expect(s.confirmados).toEqual(['tok-1', 'tok-2']);
    expect(s.emitidas).toBe(1);
  });

  it('«No, era la misma»: cancela el borrador y dice que no se emitió otra', async () => {
    await montar();
    await tocar(`${BASE}-confirmar`);
    await tocar(`${BASE}-cancelar`);
    expect(screen.getByTestId('facturacion-cancelada-era-la-misma')).toHaveTextContent('No se emitió otra factura.');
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

  it('en duda: la consulta periódica trae el freno', async () => {
    await montar();
    s.cortar = true;
    await tocar(`${BASE}-confirmar`);
    await pasar(5500);
    preguntado();
  });

  it('salir y volver a la pantalla: sigue preguntando, sin mandar nada', async () => {
    s.frenar();
    const r = await montar();
    preguntado();
    await r.unmount();
    await montar();
    preguntado();
    expect(s.confirmados).toEqual([]);
  });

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
});
