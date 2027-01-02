// E1.181: las dos pantallas de la app dicen en qué ambiente sale la factura, y no emiten en uno que no mostraron.
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { configurarApi, leerFacturaPropuesta, MOTIVO_OTRO_AMBIENTE } from '@copiloto/core';
import { servidorRepetida, tokensDePrueba } from '../../../../../packages/core/src/api/facturaRepetida.fake';
import { ThemeProvider } from '../../theme/ThemeProvider';
import { TarjetaFacturaPropuesta } from '../chat/TarjetaFacturaPropuesta';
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

const propuesta = leerFacturaPropuesta({
  kind: 'factura_propuesta',
  data: {
    factura_id: 'f-1', faltantes: [], items: [{ descripcion: 'Service de aire', cantidad: 1, precio_unitario: 50000 }],
    cliente: { razon_social: 'Juan Pérez', cuit: '20304050607', condicion_iva: 'CONSUMIDOR_FINAL', del_registro: false },
    total: 50000, tipo_comprobante: 'FACTURA_C',
  },
})!;
const PANTALLAS = {
  tarjeta: { ver: () => <ThemeProvider><TarjetaFacturaPropuesta propuesta={propuesta} /></ThemeProvider>, emitir: 'factura-propuesta-emitir', amb: 'factura-propuesta-ambiente-' },
  resumen: { ver: () => <ThemeProvider><PantallaFacturacion facturaIdInicial="f-1" /></ThemeProvider>, emitir: 'facturacion-paso-resumen-confirmar', amb: 'facturacion-paso-resumen-ambiente-' },
};

const AVISOS = {
  prod: 'No se emitió nada: tu cuenta de ARCA está en producción.',
  dev: 'No se emitió nada: tu cuenta de ARCA está en homologación.',
};

describe.each(Object.entries(PANTALLAS))('%s: ambiente a la vista', (_n, p) => {
  let s: ReturnType<typeof servidorRepetida>;
  beforeEach(() => {
    jest.useFakeTimers();
    s = servidorRepetida();
    s.freno = null;
    configurarApi({ http: s.http, tokens: tokensDePrueba });
  });
  afterEach(() => jest.useRealTimers());
  const pasar = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
  const montar = async (ambiente?: string) => { Object.assign(s.estado, { ambiente }); await render(p.ver()); await pasar(50); screen.getByTestId(p.emitir); };
  const tocar = async () => { await fireEvent.press(screen.getByTestId(p.emitir)); await pasar(50); };

  // El gate de `/afip/estado` dice siempre «dev»: la pantalla no puede tomarlo de ahí.
  it.each(['dev', 'prod'])('dice el de la factura (%s) y emite con un toque', async (a) => {
    await montar(a);
    screen.getByTestId(p.amb + a);
    await tocar();
    expect(s.emitidas).toBe(1);
  });
  it.each([['dev', 'prod'], ['prod', 'dev']])('mostraba %s y es %s: no manda nada, lo muestra, y el toque siguiente emite', async (a, b) => {
    await montar(a);
    // Cambia sólo el ambiente: ningún otro dato tiene que hacer falta para frenar.
    Object.assign(s.estado, { ambiente: b });
    await tocar();
    expect(s.confirmados).toEqual([]);
    screen.getByTestId(p.amb + b);
    screen.getByText(/No se emitió nada/);
    await tocar();
    expect(s.confirmados).toEqual(['tok-1']);
    expect(s.emitidas).toBe(1);
  });
  it('con un servidor que no lo informa lo dice, y emite como hoy', async () => {
    await montar();
    screen.getByTestId(p.amb + 'desconocido');
    screen.getByText(/No pudimos confirmar si tu cuenta/);
    await tocar();
    expect(s.emitidas).toBe(1);
  });
  it('el servidor frena dos veces: se ve el ambiente y el aviso nuevos, nunca los anteriores', async () => {
    const frenar = (a: 'dev' | 'prod', n: number) =>
      Object.assign(s.estado, { ambiente: a, aviso_no_salio: AVISOS[a], intentos_sin_salir: n, token_confirmacion: `t${n}` });
    frenar('prod', 1);
    await montar('prod');
    for (const [a, viejo, n] of [['dev', 'prod', 2], ['prod', 'dev', 3]] as const) {
      frenar(a, n);
      await tocar();
      expect(s.confirmados).toEqual([]);
      screen.getByTestId(p.amb + a);
      screen.getByText(AVISOS[a]);
      expect(screen.queryByText(AVISOS[viejo])).toBeNull();
      expect(screen.queryByText(MOTIVO_OTRO_AMBIENTE)).toBeNull();
    }
    await tocar();
    expect(s.confirmados).toEqual(['t3']);
    expect(s.emitidas).toBe(1);
  });
  it('doble toque cuando cambió el ambiente: no manda nada', async () => {
    await montar('dev');
    Object.assign(s.estado, { ambiente: 'prod', token_confirmacion: 'tok-9' });
    // Red lenta: el segundo toque llega con el primero todavía en vuelo.
    let soltar!: () => void;
    const red = new Promise<void>((listo) => (soltar = listo));
    const real = s.http.enviar;
    s.http.enviar = async (pedido) => {
      await red;
      return real(pedido);
    };
    await fireEvent.press(screen.getByTestId(p.emitir));
    await fireEvent.press(screen.getByTestId(p.emitir));
    await act(async () => soltar());
    await pasar(100);
    expect(s.confirmados).toEqual([]);
    expect(s.emitidas).toBe(0);
  });
  it('ya emitida desde otro lado y en otro ambiente: no dice que no se emitió', async () => {
    await montar('dev');
    Object.assign(s.estado, {
      estado: 'entregada', ambiente: 'prod', token_confirmacion: null, terminado: true,
      resultado: { ok: true, duplicado: false, cae: '74123456789012', cae_vto: '2027-01-06', nro: 46, tipo_cbte: 11, punto_venta: 1 },
    });
    await tocar();
    expect(s.confirmados).toEqual([]);
    expect(screen.queryByText(/No se emitió/)).toBeNull();
    expect(screen.queryByTestId(p.emitir)).toBeNull();
  });
});

it('tarjeta: sin la primera lectura no afirma un ambiente; al tocar lo muestra y pide otro toque', async () => {
  jest.useFakeTimers();
  const s = servidorRepetida();
  s.freno = null;
  s.lecturasRotas = 99;
  Object.assign(s.estado, { ambiente: 'prod' });
  configurarApi({ http: s.http, tokens: tokensDePrueba });
  // La primera lectura queda en vuelo: todavía no se afirma nada.
  let soltar!: () => void;
  const red = new Promise<void>((listo) => (soltar = listo));
  const real = s.http.enviar;
  s.http.enviar = async (pedido) => {
    await red;
    return real(pedido);
  };
  configurarApi({ http: s.http, tokens: tokensDePrueba });
  await render(PANTALLAS.tarjeta.ver());
  expect(screen.queryByTestId(/^factura-propuesta-ambiente-/)).toBeNull();
  await act(async () => soltar());
  await act(async () => { await jest.advanceTimersByTimeAsync(50); });
  screen.getByTestId('factura-propuesta-ambiente-desconocido');
  s.lecturasRotas = 0;
  const tocar = async () => {
    await fireEvent.press(screen.getByTestId('factura-propuesta-emitir'));
    await act(async () => { await jest.advanceTimersByTimeAsync(50); });
  };
  await tocar();
  expect(s.confirmados).toEqual([]);
  screen.getByTestId('factura-propuesta-ambiente-prod');
  screen.getByText(MOTIVO_OTRO_AMBIENTE);
  await tocar();
  expect(s.emitidas).toBe(1);
  jest.useRealTimers();
});

// La primera lectura es la que le da a la tarjeta qué decir: mientras no volvió no dijo nada, y no se puede emitir.
it.each([
  ['prod', 'vuelve', 'prod'], [undefined, 'vuelve', 'desconocido'], ['prod', 'se corta', 'desconocido'],
])('tarjeta: la primera lectura tarda (%s) y %s: no manda nada sin haber dicho el ambiente', async (a, como, dice) => {
  jest.useFakeTimers();
  const s = servidorRepetida();
  s.freno = null;
  Object.assign(s.estado, { ambiente: a });
  let soltar!: () => void;
  const lenta = new Promise<void>((ok, mal) => (soltar = como === 'vuelve' ? ok : () => mal(new Error('se cortó'))));
  let lecturas = 0;
  const enviar: typeof s.http.enviar = async (pedido) => {
    if (pedido.metodo === 'GET' && (lecturas += 1) === 1) await lenta; // sólo la primera; las demás contestan enseguida
    return s.http.enviar(pedido);
  };
  configurarApi({ http: { enviar }, tokens: tokensDePrueba });
  await render(PANTALLAS.tarjeta.ver());
  const pasar = () => act(async () => { await jest.advanceTimersByTimeAsync(50); });
  const tocar = async () => { await fireEvent.press(screen.getByTestId('factura-propuesta-emitir')); await pasar(); };
  await pasar();
  await tocar();
  await tocar();
  expect(screen.queryByTestId(/^factura-propuesta-ambiente-/)).toBeNull();
  expect(s.confirmados).toEqual([]);
  await act(async () => soltar());
  await pasar();
  screen.getByTestId(`factura-propuesta-ambiente-${dice}`);
  await tocar();
  if (como === 'se corta') { // recién ahora se sabe que es real: se dice y se vuelve a preguntar
    expect(s.confirmados).toEqual([]);
    screen.getByTestId('factura-propuesta-ambiente-prod');
    await tocar();
  }
  expect(s.confirmados).toEqual(['tok-1']);
  expect(s.emitidas).toBe(1);
  jest.useRealTimers();
});
