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
const SIN_CUENTA = 'Tu cuenta de ARCA ya no está vinculada y no se emitió nada. Para emitir, volvé a vincularla.';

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

describe('PantallaFacturacion (mobile) — ARCA no atiende (E1.173)', () => {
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

  it.each([AVISO, SIN_CUENTA])('(e) en «emitiendo» y después corte: resumen con lo cargado y el recuadro (%#)', async (aviso) => {
    t.c.modo = 'emitiendo';
    await montar();
    await tocar(`${BASE}-confirmar`);
    expect(screen.getByTestId('facturacion-paso-emitiendo')).toBeTruthy();
    t.c.noSalio({ aviso_no_salio: aviso });
    await pasar(2000);
    avisado(aviso);
  });

  it('(e) si además venció un dato: el recuadro va arriba del paso que falta', async () => {
    t.c.modo = 'emitiendo';
    await montar();
    await tocar(`${BASE}-confirmar`);
    t.c.noSalio({ estado: 'borrador', token_confirmacion: null, faltantes: [{ campo: 'fecha', mensaje: 'Falta la fecha.' }] });
    await pasar(2000);
    expect(screen.getByTestId('facturacion-no-salio')).toHaveTextContent(AVISO);
    expect(screen.queryByTestId(BASE)).toBeNull();
  });

  it.each([true, false])('(f) en duda y después corte (pasando por «emitiendo»: %s): sale de la duda y deja de mirar', async (pasaPorEmitiendo) => {
    await montar();
    t.s.cortar = true;
    await tocar(`${BASE}-confirmar`);
    expect(screen.getByTestId(`${BASE}-aviso-no-op`)).toHaveTextContent(MOTIVO_EN_DUDA);
    Object.assign(t.s.estado, { estado: 'emitiendo', terminado: false, resultado: null, token_confirmacion: null });
    if (pasaPorEmitiendo) {
      await pasar(5500);
      expect(screen.getByTestId('facturacion-paso-emitiendo')).toBeTruthy();
    }
    t.c.noSalio();
    await pasar(5500);
    avisado();
    const lecturas = t.c.lecturas;
    await pasar(20000);
    expect(t.c.lecturas).toBe(lecturas);
    t.c.sinRed = true;
    await tocar(`${BASE}-confirmar`);
    expect(screen.getByTestId(`${BASE}-aviso-no-op`)).not.toHaveTextContent(MOTIVO_EN_DUDA);
  });

  it('(f) en duda: no se afirma que no salió mientras no se sabe', async () => {
    t.c.noSalio();
    await montar();
    await enDuda();
    expect(screen.queryByTestId(`${BASE}-no-salio`)).toBeNull();
  });

  it('(g) dos cortes seguidos: el aviso vuelve y se puede tocar Emitir', async () => {
    t.c.modo = 'ya';
    await montar();
    await tocar(`${BASE}-confirmar`);
    await pasar(500);
    avisado();
    await tocar(`${BASE}-confirmar`);
    await pasar(500);
    avisado();
    expect(t.s.confirmados).toEqual(['tok-1', 'tok-c1']);
  });

  it('(i) doble toque después del corte: un solo pedido', async () => {
    t.c.noSalio();
    await montar();
    avisado();
    const boton = screen.getByTestId(`${BASE}-confirmar`);
    await fireEvent.press(boton);
    await fireEvent.press(boton);
    await pasar(3500);
    expect(t.s.confirmados).toEqual(['tok-c1']);
    expect(screen.getByTestId('facturacion-comprobante-cae')).toBeTruthy();
  });
});
