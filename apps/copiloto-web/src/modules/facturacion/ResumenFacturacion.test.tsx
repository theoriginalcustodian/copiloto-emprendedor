import { createRef } from 'react';
import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return { ...original, leerPortada: vi.fn(), listarComprobantes: vi.fn(), listarImpagos: vi.fn() };
});

import { leerPortada, listarComprobantes, listarImpagos } from '@copiloto/core';
import { ResumenFacturacion, type ResumenFacturacionHandle } from './ResumenFacturacion';

const portada = (facturado: string | null) => ({ status: 'ok', portada: { mes: { facturado } } }) as never;
const NO_DISPONIBLE = { status: 'no_disponible' } as never;

const total = () => screen.getByTestId('facturacion-resumen-total');
const aviso = () => screen.queryByTestId('facturacion-resumen-error');

async function montar() {
  const ref = createRef<ResumenFacturacionHandle>();
  render(<ResumenFacturacion ref={ref} />);
  await act(async () => {});
  return { recargar: () => act(async () => ref.current!.recargar()) };
}

describe('ResumenFacturacion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(leerPortada).mockReset();
  });

  it('(h) la cifra es la del servidor, sin sumar comprobantes', async () => {
    vi.mocked(leerPortada).mockResolvedValue(portada('180000.00'));
    await montar();
    expect(total()).toHaveTextContent('$180.000,00');
    expect(listarComprobantes).not.toHaveBeenCalled();
    expect(listarImpagos).not.toHaveBeenCalled();
  });

  it.each([
    ['0.00', '$0,00'],
    [null, '—'],
    ['-5000.00', '-$5.000,00'],
  ])('(i)(m) facturado %s → %s, sin aviso', async (facturado, texto) => {
    vi.mocked(leerPortada).mockResolvedValue(portada(facturado));
    await montar();
    expect(total().textContent).toBe(texto);
    expect(aviso()).toBeNull();
  });

  it('(i2) una respuesta buena reemplaza siempre: null borra la cifra y la cifra saca el aviso', async () => {
    vi.mocked(leerPortada).mockResolvedValueOnce(portada('10.00')).mockResolvedValueOnce(portada(null));
    const { recargar } = await montar();
    await recargar();
    expect(total().textContent).toBe('—');
    expect(aviso()).toBeNull();
  });

  it('(i2) aviso a la vista y una relectura que sale bien', async () => {
    vi.mocked(leerPortada).mockResolvedValueOnce(NO_DISPONIBLE).mockResolvedValueOnce(portada('10.00'));
    const { recargar } = await montar();
    await recargar();
    expect(total()).toHaveTextContent('$10,00');
    expect(aviso()).toBeNull();
  });

  it('(j) no disponible → «—» y el aviso', async () => {
    vi.mocked(leerPortada).mockResolvedValue(NO_DISPONIBLE);
    await montar();
    expect(total().textContent).toBe('—');
    expect(aviso()).toBeInTheDocument();
  });

  it.each([
    ['no disponible', () => Promise.resolve(NO_DISPONIBLE)],
    ['lanza', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('(k) una relectura que falla (%s) no borra la cifra', async (_caso, falla) => {
    vi.mocked(leerPortada).mockResolvedValueOnce(portada('10.00')).mockImplementationOnce(falla);
    const { recargar } = await montar();
    await recargar();
    expect(total()).toHaveTextContent('$10,00');
    expect(aviso()).toBeNull();
  });

  it('(l) la primera lectura contesta después de la segunda → queda la segunda', async () => {
    let contestar!: () => void;
    vi.mocked(leerPortada)
      .mockReturnValueOnce(new Promise((ok) => (contestar = () => ok(portada('1.00')))))
      .mockResolvedValueOnce(portada('2.00'));
    const { recargar } = await montar();
    await recargar();
    await act(async () => contestar());
    expect(total()).toHaveTextContent('$2,00');
  });
});
