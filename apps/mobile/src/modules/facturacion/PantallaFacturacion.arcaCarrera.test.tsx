import { act, fireEvent, render, screen } from '@testing-library/react-native';

import { configurarApi, MOTIVO_EN_DUDA } from '@copiloto/core';

import { servidorRepetida, tokensDePrueba } from '../../../../../packages/core/src/api/facturaRepetida.fake';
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
const AVISO = 'No pudimos comunicarnos con ARCA y no se emitió nada. Puede tardar horas en volver: probá más tarde.';

/** El servidor de la repetida, más el corte al pedir el número: `ya` vuelve a esperar en el acto, `emitiendo` queda ahí. */
function servidorConCorte() {
  const s = servidorRepetida();
  s.freno = null;
  const real = s.http.enviar;
  const c = {
    modo: null as 'ya' | 'emitiendo' | null,
    intentos: 0,
    lecturas: 0,
    sinRed: false,
    retener: null as null | 'falla' | 'atrasada',
    desde: 1,
    demora: 8000,
    noSalio(extra: Record<string, unknown> = {}) {
      c.intentos += 1;
      Object.assign(s.estado, {
        estado: 'esperando_confirmacion',
        token_confirmacion: `tok-c${c.intentos}`,
        intentos_sin_salir: c.intentos,
        aviso_no_salio: AVISO,
        ...extra,
      });
    },
  };
  const enviar: typeof real = async (p) => {
    if (c.sinRed) throw new Error('sin red');
    if (c.retener && p.metodo === 'GET' && p.path.startsWith('/afip/facturas/') && s.confirmados.length >= c.desde) {
      const modo = c.retener; c.retener = null;
      const foto = JSON.parse(JSON.stringify(s.estado));
      await new Promise((r) => setTimeout(r, c.demora));
      if (modo === 'falla') throw new Error('timeout');
      return { ok: true, status: 200, json: async () => foto };
    }
    if (p.metodo === 'GET' && p.path.startsWith('/afip/facturas/')) c.lecturas += 1;
    if (c.modo !== null && p.path.endsWith('/confirmar')) {
      s.confirmados.push((p.cuerpoJson as { token: string }).token);
      Object.assign(s.estado, { estado: 'emitiendo', token_confirmacion: null, aviso_no_salio: null });
      if (c.modo === 'ya') c.noSalio();
      return { ok: true, status: 200, json: async () => ({ ok: true, aceptado: true }) };
    }
    return real(p);
  };
  return { s, c, http: { enviar } };
}

describe('PantallaFacturacion (mobile) — ARCA no atiende: lecturas cruzadas y duda (E1.173)', () => {
  let t: ReturnType<typeof servidorConCorte>;
  beforeEach(() => {
    jest.useFakeTimers();
    t = servidorConCorte();
    configurarApi({ http: t.http, tokens: tokensDePrueba });
  });
  afterEach(() => jest.useRealTimers());

  const pasar = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
  const tocar = async (testId: string) => {
    await fireEvent.press(screen.getByTestId(testId));
    await pasar(20);
  };
  const montar = async () => {
    await render(
      <ThemeProvider>
        <PantallaFacturacion facturaIdInicial="f-1" />
      </ThemeProvider>,
    );
    await pasar(50);
    screen.getByTestId(BASE);
  };
  const avisado = (texto = AVISO) => {
    expect(screen.getByTestId(`${BASE}-no-salio`)).toHaveTextContent(texto);
    expect(screen.getByText('Service de aire')).toBeTruthy();
    expect(screen.getByTestId(`${BASE}-confirmar`)).not.toBeDisabled();
    expect(screen.queryByTestId(`${BASE}-aviso-no-op`)).toBeNull();
    expect(screen.getByTestId(`${BASE}-confirmar`)).toHaveTextContent('Reintentar');
  };
  const enDuda = async () => {
    t.s.cortar = true;
    await tocar(`${BASE}-confirmar`);
    expect(screen.getByTestId(`${BASE}-aviso-no-op`)).toHaveTextContent(MOTIVO_EN_DUDA);
    // Vuelve a la espera sin que el contador cambie todavía: la confirmación llegó y no se sabe.
    Object.assign(t.s.estado, { estado: 'esperando_confirmacion', token_confirmacion: 'tok-1', terminado: false, resultado: null });
    t.s.emitidas = 0;
  };


  it('B1 en duda y segundo toque que se corta entero, con una lectura que vio el corte en el medio', async () => {
    await montar();
    await enDuda();
    t.c.modo = 'emitiendo'; t.c.retener = 'falla'; t.c.desde = 2;
    t.s.estado.token_confirmacion = 'tok-1';
    await tocar(`${BASE}-confirmar`);
    expect(t.s.confirmados).toHaveLength(2);
    t.c.noSalio();
    for (let i = 0; i < 20; i += 1) await pasar(1500);
    avisado();
  });
  it('B1b igual, pero también se pierde la respuesta de confirmar', async () => {
    await montar();
    await enDuda();
    const base = t.http.enviar;
    configurarApi({ http: { enviar: async (p: any) => {
      const r = await base(p);
      if (p.path.endsWith('/confirmar')) throw new Error('se cortó');
      return r;
    } } as any, tokens: tokensDePrueba });
    t.c.modo = 'emitiendo'; t.c.retener = 'falla'; t.c.desde = 2;
    await tocar(`${BASE}-confirmar`);
    t.c.noSalio();
    for (let i = 0; i < 20; i += 1) await pasar(1500);
    avisado();
  });
  it('B2 en duda tras un corte: ir a Editar y volver no dice que no salió', async () => {
    t.c.noSalio();
    await montar();
    await enDuda();
    Object.assign(t.s.estado, { token_confirmacion: 'tok-c1' });
    expect(screen.queryByTestId(`${BASE}-no-salio`)).toBeNull();
    await tocar(`${BASE}-editar`); await tocar(`${BASE}-editar-cliente`);
    await tocar("facturacion-paso-cliente-volver");
    screen.getByTestId(BASE);
    expect(screen.queryByTestId(`${BASE}-no-salio`)).toBeNull();
  });
  it('B3 servidor anterior, sin los campos', async () => {
    await montar();
    expect(screen.queryByTestId(`${BASE}-no-salio`)).toBeNull();
    expect(screen.getByTestId(`${BASE}-confirmar`)).toHaveTextContent('Confirmar y emitir');
  });
});
