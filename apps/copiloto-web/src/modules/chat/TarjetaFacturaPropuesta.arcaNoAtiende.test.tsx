import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configurarApi, leerFacturaPropuesta } from '@copiloto/core';

import { casosDeRed, type Pantalla } from '../../../../../packages/core/src/api/facturaRed.fake';
import { MOTIVO_SERVIDOR, REPETIDA, servidorRepetida, tokensDePrueba } from '../../../../../packages/core/src/api/facturaRepetida.fake';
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

describe('TarjetaFacturaPropuesta (web) — ARCA no atiende (E1.173)', () => {
  let t: ReturnType<typeof servidorConCorte>;
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    t = servidorConCorte();
    configurarApi({ http: t.http, tokens: tokensDePrueba });
  });
  afterEach(() => vi.useRealTimers());

  const pasar = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const tocar = async (testId: string) => {
    fireEvent.click(screen.getByTestId(testId));
    await pasar(20);
  };
  const montar = async () => {
    const r = render(<TarjetaFacturaPropuesta propuesta={propuesta} mensajeId="m-1" />);
    await pasar(20);
    return r;
  };
  const avisado = () => {
    expect(screen.getByTestId('factura-propuesta-no-salio')).toHaveTextContent(AVISO);
    expect(screen.getByTestId('factura-propuesta-emitir')).not.toBeDisabled();
    expect(screen.queryByTestId('factura-propuesta-error')).toBeNull();
  };

  it.each(['ya', 'emitiendo'] as const)('(h) corte (%s): vuelve a los botones con el aviso', async (modo) => {
    t.c.modo = modo;
    await montar();
    await tocar('factura-propuesta-emitir');
    if (modo === 'emitiendo') {
      expect(screen.getByTestId('factura-propuesta-emitiendo')).toBeInTheDocument();
      t.c.noSalio();
    }
    await pasar(2000);
    avisado();
    expect(screen.getByTestId('factura-propuesta-emitir')).toHaveTextContent('Reintentar');
    expect(screen.queryByTestId('factura-propuesta-cancelar')).toBeNull();
  });

  it('(h) con una repetida ya aceptada: vuelven la pregunta y el aviso', async () => {
    t.s.frenar();
    await montar();
    t.c.modo = 'emitiendo';
    await tocar('factura-propuesta-emitir');
    t.c.noSalio({ repetida: REPETIDA, motivo: MOTIVO_SERVIDOR, motivo_codigo: 'factura_repetida' });
    await pasar(2000);
    avisado();
    expect(screen.getByTestId('factura-propuesta-repetida')).toHaveTextContent(MOTIVO_SERVIDOR);
    expect(screen.getByTestId('factura-propuesta-emitir')).toHaveTextContent('Emitir otra igual');
  });

  it('(i) doble toque después del corte: un solo pedido', async () => {
    t.c.noSalio();
    await montar();
    const boton = screen.getByTestId('factura-propuesta-emitir');
    fireEvent.click(boton);
    fireEvent.click(boton);
    await pasar(3500);
    expect(t.s.confirmados).toEqual(['tok-c1']);
    expect(screen.getByTestId('factura-propuesta-emitida')).toBeInTheDocument();
  });

  it('(j) cerrar y abrir el chat después del corte: aviso y botones', async () => {
    t.c.modo = 'ya';
    const r = await montar();
    await tocar('factura-propuesta-emitir');
    r.unmount();
    await montar();
    avisado();
  });

  it('(j) abrir durante «emitiendo» y después corte: aviso y botones', async () => {
    t.c.noSalio();
    Object.assign(t.s.estado, { estado: 'emitiendo', token_confirmacion: null });
    await montar();
    expect(screen.getByTestId('factura-propuesta-emitiendo')).toBeInTheDocument();
    t.c.noSalio();
    await pasar(2000);
    avisado();
  });

  it('(k) cuatro minutos en «emitiendo» y después corte: muestra el aviso, nunca «no pudimos consultar»', async () => {
    t.c.modo = 'emitiendo';
    await montar();
    await tocar('factura-propuesta-emitir');
    // De a un sondeo: dentro de un solo `act` React no vuelve a armar el tope de cada lectura.
    for (let i = 0; i < 160; i += 1) await pasar(1500);
    expect(screen.queryByTestId('factura-propuesta-sin-confirmar')).toBeNull();
    t.c.noSalio();
    await pasar(2000);
    avisado();
  });

  it('si además venció un dato, no ofrece emitir', async () => {
    t.c.noSalio({ estado: 'borrador', token_confirmacion: null, faltantes: [{ campo: 'fecha', mensaje: 'Falta la fecha.' }] });
    await montar();
    expect(screen.getByTestId('factura-propuesta-no-salio')).toHaveTextContent(AVISO);
    expect(screen.queryByTestId('factura-propuesta-emitir')).toBeNull();
  });
});

describe('TarjetaFacturaPropuesta (web) — confirmar con mala conexión (E1.173)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  const pasar = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const ver = (id: string) => screen.queryByTestId(id) != null;
  const habilitado = (id: string) => {
    const b = screen.queryByTestId(id) as HTMLElement | null;
    return b != null && !((b as HTMLButtonElement).disabled);
  };
  const tocar = async (id: string) => {
    if (habilitado(id)) {
      const b = screen.getByTestId(id);
      fireEvent.click(b);
    }
    await pasar(20);
  };
  const pantalla: Pantalla = {
    usar: (w) => configurarApi({ http: w.http, tokens: tokensDePrueba }),
    montar: async () => { render(<TarjetaFacturaPropuesta propuesta={propuesta} mensajeId="m-1" />); await pasar(600); },
    desmontar: async () => { await cleanup(); },
    pasar,
    tocar: () => tocar('factura-propuesta-emitir'),
    enDuda: () => screen.queryByText(/No sabemos si la factura sali/) != null,
    ve: () => ({ aviso: ver('factura-propuesta-no-salio'), emitiendo: ver('factura-propuesta-emitiendo'), emitida: ver('factura-propuesta-emitida'), boton: habilitado('factura-propuesta-emitir') }),
  };
  casosDeRed(pantalla, it, expect);
});
