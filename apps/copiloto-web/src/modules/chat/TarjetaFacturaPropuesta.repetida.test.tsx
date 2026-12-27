import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configurarApi, leerFacturaPropuesta, MOTIVO_EN_DUDA } from '@copiloto/core';

import { MOTIVO_SERVIDOR, servidorRepetida, tokensDePrueba } from '../../../../../packages/core/src/api/facturaRepetida.fake';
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

describe('TarjetaFacturaPropuesta (web) — factura repetida (E1.120)', () => {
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
    const r = render(<TarjetaFacturaPropuesta propuesta={propuesta} mensajeId="m-1" />);
    await pasar(20);
    return r;
  };
  const preguntado = () => {
    expect(screen.getByTestId('factura-propuesta-repetida')).toHaveTextContent(MOTIVO_SERVIDOR);
    expect(screen.getByTestId('factura-propuesta-emitir')).toHaveTextContent('Emitir otra igual');
    expect(screen.getByTestId('factura-propuesta-cancelar')).toHaveTextContent('No, era la misma');
    expect(screen.queryByTestId('factura-propuesta-error')).toBeNull();
    expect(s.emitidas).toBe(0);
  };

  it.each(['ya', 'despues'] as const)('la frena (%s): la tarjeta pregunta', async (freno) => {
    s.freno = freno;
    await montar();
    await tocar('factura-propuesta-emitir');
    await pasar(3500);
    preguntado();
    expect(s.confirmados).toEqual(['tok-1']);
  });

  it('volver a abrir el chat: pregunta de entrada, sin mandar nada', async () => {
    s.frenar();
    const r = await montar();
    preguntado();
    r.unmount();
    await montar();
    preguntado();
    expect(s.confirmados).toEqual([]);
  });

  it('«Emitir otra igual», con doble toque: un solo pedido con el token nuevo', async () => {
    await montar();
    await tocar('factura-propuesta-emitir');
    const boton = screen.getByTestId('factura-propuesta-emitir');
    fireEvent.click(boton);
    fireEvent.click(boton);
    await pasar(3500);
    expect(s.confirmados).toEqual(['tok-1', 'tok-2']);
    expect(screen.getByTestId('factura-propuesta-emitida')).toBeInTheDocument();
  });

  it('«No, era la misma»: cancela el borrador y dice que no se emitió otra', async () => {
    await montar();
    await tocar('factura-propuesta-emitir');
    await tocar('factura-propuesta-cancelar');
    expect(screen.getByTestId('factura-propuesta-cancelada')).toHaveTextContent('No se emitió otra');
    expect(s.cancelados).toBe(1);
    expect(s.confirmados).toEqual(['tok-1']);
  });

  it('«No, era la misma» con el servidor caído: no dice que canceló', async () => {
    s.frenar();
    await montar();
    configurarApi({ tokens: tokensDePrueba, http: { enviar: () => Promise.reject(new Error('sin red')) } });
    await tocar('factura-propuesta-cancelar');
    expect(screen.queryByTestId('factura-propuesta-cancelada')).toBeNull();
    expect(screen.getByTestId('factura-propuesta-error')).toHaveTextContent('No pudimos');
    expect(screen.getByTestId('factura-propuesta-cancelar')).not.toBeDisabled();
  });

  it('en duda y tocando «Emitir» de nuevo: pregunta, no emite', async () => {
    await montar();
    s.cortar = true;
    await tocar('factura-propuesta-emitir');
    expect(screen.getByTestId('factura-propuesta-error')).toHaveTextContent(MOTIVO_EN_DUDA);
    await tocar('factura-propuesta-emitir');
    preguntado();
    expect(s.confirmados).toEqual(['tok-1']);
  });

  it('en duda: la consulta periódica trae el freno', async () => {
    await montar();
    s.cortar = true;
    await tocar('factura-propuesta-emitir');
    await pasar(5500);
    preguntado();
  });

  /** El borrador dejó de existir en el servidor. */
  const borrarBorrador = () => {
    configurarApi({
      tokens: tokensDePrueba,
      http: { enviar: async (p) => (p.path.startsWith('/afip/facturas/') ? { ok: false, status: 404, json: async () => ({ detail: 'factura_no_existe' }) } : s.http.enviar(p)) },
    });
  };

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

  it.each(['factura-propuesta-emitir', 'factura-propuesta-cancelar'])('frenada y el borrador ya no existe (%s): lo dice', async (boton) => {
    s.frenar();
    await montar();
    borrarBorrador();
    await tocar(boton);
    expect(screen.getByTestId('factura-propuesta-no-disponible')).toBeInTheDocument();
    expect(screen.queryByTestId('factura-propuesta-cancelada')).toBeNull();
  });
});
