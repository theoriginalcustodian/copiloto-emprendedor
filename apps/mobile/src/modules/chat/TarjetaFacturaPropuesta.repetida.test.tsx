import { act, fireEvent, render, screen } from '@testing-library/react-native';

import { configurarApi, leerFacturaPropuesta, MOTIVO_CAMBIO, MOTIVO_EN_DUDA } from '@copiloto/core';

import { MOTIVO_SERVIDOR, servidorRepetida, tokensDePrueba } from '../../../../../packages/core/src/api/facturaRepetida.fake';
import { ThemeProvider } from '../../theme/ThemeProvider';
import { TarjetaFacturaPropuesta } from './TarjetaFacturaPropuesta';

const propuesta = leerFacturaPropuesta({
  kind: 'factura_propuesta',
  data: {
    factura_id: 'f-1',
    faltantes: [],
    items: [{ descripcion: 'Service de aire', cantidad: 1, precio_unitario: 50000 }],
    cliente: { razon_social: 'Juan Pérez', cuit: '20304050607', condicion_iva: 'CONSUMIDOR_FINAL', del_registro: false },
    total: 50000,
    tipo_comprobante: 'FACTURA_C',
  },
})!;

const ID = 'factura-propuesta';

describe('TarjetaFacturaPropuesta (mobile) — factura repetida (E1.120)', () => {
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
  const montar = async (resuelto?: true) => {
    const r = await render(
      <ThemeProvider>
        <TarjetaFacturaPropuesta propuesta={propuesta} resuelto={resuelto} />
      </ThemeProvider>,
    );
    await pasar(20);
    return r;
  };
  const preguntado = () => {
    expect(screen.getByTestId(`${ID}-repetida`)).toHaveTextContent(MOTIVO_SERVIDOR);
    expect(screen.getByTestId(`${ID}-emitir`)).toHaveTextContent('Emitir otra igual');
    expect(screen.getByTestId(`${ID}-cancelar`)).toHaveTextContent('No, era la misma');
    expect(screen.queryByTestId(`${ID}-error`)).toBeNull();
    expect(screen.queryByTestId(`${ID}-emitiendo`)).toBeNull();
    expect(screen.queryByText(MOTIVO_CAMBIO)).toBeNull();
    expect(s.emitidas).toBe(0);
  };

  it.each(['ya', 'despues'] as const)('la frena (%s): la tarjeta pregunta', async (freno) => {
    s.freno = freno;
    await montar();
    await tocar(`${ID}-emitir`);
    await pasar(8000);
    preguntado();
    expect(s.confirmados).toEqual(['tok-1']);
  });

  it('volver a abrir el chat (también si quedó marcada como resuelta): pregunta, sin mandar nada', async () => {
    s.frenar();
    const r = await montar();
    preguntado();
    await r.unmount();
    await montar(true);
    preguntado();
    expect(s.confirmados).toEqual([]);
  });

  it('«Emitir otra igual», con doble toque: un solo pedido con el token nuevo', async () => {
    await montar();
    await tocar(`${ID}-emitir`);
    await fireEvent.press(screen.getByTestId(`${ID}-emitir`));
    const otra = screen.queryByTestId(`${ID}-emitir`);
    if (otra) await fireEvent.press(otra);
    await pasar(3500);
    expect(s.confirmados).toEqual(['tok-1', 'tok-2']);
    expect(screen.getByTestId(`${ID}-emitida`)).toBeTruthy();
  });

  it('«No, era la misma»: cancela el borrador y dice que no se emitió otra', async () => {
    await montar();
    await tocar(`${ID}-emitir`);
    await tocar(`${ID}-cancelar`);
    expect(screen.getByTestId(`${ID}-cancelada`)).toHaveTextContent(/No se emitió otra/);
    expect(s.cancelados).toBe(1);
    expect(s.confirmados).toEqual(['tok-1']);
  });

  it('en duda y tocando «Emitir» de nuevo: pregunta, no emite', async () => {
    await montar();
    s.cortar = true;
    await tocar(`${ID}-emitir`);
    expect(screen.getByText(MOTIVO_EN_DUDA)).toBeTruthy();
    await tocar(`${ID}-emitir`);
    preguntado();
    expect(s.confirmados).toEqual(['tok-1']);
  });

  const cortarAlConfirmar = () => {
    const real = s.http.enviar;
    configurarApi({
      tokens: tokensDePrueba,
      http: { enviar: (p) => (p.path.endsWith('/confirmar') ? Promise.reject(new Error('corte')) : real(p)) },
    });
  };

  it.each(['ya', 'despues'] as const)('editada y frenada otra vez por la misma (%s): pregunta de nuevo', async (freno) => {
    s.freno = freno;
    s.frenar();
    await montar();
    s.editar();
    await tocar('factura-propuesta-emitir'); // la tarjeta se pone al día y avisa que cambió, sin mandar nada
    expect(s.confirmados).toEqual([]);
    await tocar('factura-propuesta-emitir');
    await pasar(8000);
    preguntado();
    expect(s.confirmados).toEqual(['tok-3']);
  });

  it('corte al aceptar «otra igual»: queda en duda, no dice que salió ni que se canceló', async () => {
    s.frenar();
    await montar();
    cortarAlConfirmar();
    await tocar('factura-propuesta-emitir');
    expect(screen.getByTestId('factura-propuesta-error')).toHaveTextContent(MOTIVO_EN_DUDA);
    expect(screen.queryByTestId('factura-propuesta-emitida')).toBeNull();
    expect(screen.queryByTestId('factura-propuesta-cancelada')).toBeNull();
    expect(s.emitidas).toBe(0);
  });

  it('«No, era la misma» que falla: no dice que canceló, ni después por otra vía', async () => {
    s.frenar();
    await montar();
    const real = s.http.enviar;
    configurarApi({
      tokens: tokensDePrueba,
      http: { enviar: (p) => (p.path.endsWith('/cancelar') ? Promise.reject(new Error('sin red')) : real(p)) },
    });
    await tocar('factura-propuesta-cancelar');
    expect(screen.queryByTestId('factura-propuesta-cancelada')).toBeNull();
    expect(screen.getByText(/No pudimos cancelarla/)).toBeTruthy();
  });

  it('«No, era la misma» que entra y pierde la respuesta: dice que no se emitió otra', async () => {
    s.frenar();
    await montar();
    const real = s.http.enviar;
    configurarApi({
      tokens: tokensDePrueba,
      http: {
        enviar: async (p) => {
          const res = await real(p);
          if (p.path.endsWith('/cancelar')) throw new Error('corte');
          return res;
        },
      },
    });
    await tocar('factura-propuesta-cancelar');
    expect(screen.getByTestId('factura-propuesta-cancelada')).toHaveTextContent(/No se emitió otra/);
  });

  // 'despues' es lo que hace el servidor real: primero se ve «emitiendo» y recién después llega el freno.
  it.each([
    ['ya', false],
    ['ya', true],
    ['despues', false],
    ['despues', true],
  ] as const)('frenada (%s) y editada después (reabriendo: %s): se puede volver a emitir', async (freno, reabrir) => {
    s.freno = freno;
    let resuelto: true | undefined;
    const tarjeta = () => (
      <ThemeProvider>
        <TarjetaFacturaPropuesta propuesta={propuesta} resuelto={resuelto} onResolver={() => { resuelto = true; }} />
      </ThemeProvider>
    );
    const r = await render(tarjeta());
    await pasar(20);
    await tocar('factura-propuesta-emitir');
    await pasar(8000);
    preguntado();
    s.editar(); // cambiar un ítem borra la pregunta y da un token nuevo
    if (reabrir) {
      await r.unmount();
      await render(tarjeta());
    }
    await pasar(20000);
    expect(s.emitidas).toBe(0);
    expect(screen.queryByTestId('factura-propuesta-emitiendo')).toBeNull();
    expect(screen.getByTestId('factura-propuesta-emitir')).toHaveTextContent('Emitir la factura');
    expect(screen.getByTestId('factura-propuesta-cancelar')).toBeTruthy();
  });
});
