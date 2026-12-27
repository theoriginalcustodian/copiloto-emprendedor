import { act, render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return { ...original, listarImpagos: vi.fn() };
});

import { listarImpagos } from '@copiloto/core';

import { SeccionMeDeben, type SeccionMeDebenHandle } from './SeccionMeDeben';

const listarMock = vi.mocked(listarImpagos);

function fila(over: Record<string, unknown> = {}) {
  return {
    id: 86,
    nro: 901,
    receptorNombre: 'Panadería',
    fechaEmision: '2026-07-22',
    total: '10000.00',
    cobrado: '0.00',
    saldo: '10000.00',
    estadoCobro: 'impaga',
    dias: 0,
    ...over,
  } as never;
}

beforeEach(() => vi.resetAllMocks());

type Resp = Awaited<ReturnType<typeof listarImpagos>>;
const ID = 'facturacion-me-deben';

function lista(id: number): Resp {
  return { status: 'ok', comprobantes: [fila({ id })], totalAdeudado: '10000.00' };
}

function diferida() {
  let resolver!: (r: Resp) => void;
  let rechazar!: (e: Error) => void;
  const promesa = new Promise<Resp>((si, no) => {
    resolver = si;
    rechazar = no;
  });
  return { promesa, resolver, rechazar };
}

describe('SeccionMeDeben — relecturas (E1.113)', () => {
  it.each(['contesta', 'falla'])('la primera lectura %s después de la segunda: queda la segunda', async (modo) => {
    const primera = diferida();
    listarMock.mockReturnValueOnce(primera.promesa).mockResolvedValueOnce(lista(2));
    const ref = createRef<SeccionMeDebenHandle>();
    render(<SeccionMeDeben ref={ref} />);
    await act(async () => {
      await ref.current!.recargar();
    });
    await act(async () => {
      if (modo === 'contesta') primera.resolver(lista(1));
      else primera.rechazar(new Error('red'));
    });
    expect(screen.queryByTestId(`${ID}-fila-2`)).not.toBeNull();
    expect(screen.queryByTestId(`${ID}-fila-1`)).toBeNull();
    expect(screen.queryByTestId(`${ID}-desactualizada`)).toBeNull();
  });

  it.each(['no_disponible', 'excepcion'])('con lista y relectura fallida (%s): filas, total y aviso', async (modo) => {
    listarMock.mockResolvedValueOnce(lista(2));
    if (modo === 'excepcion') listarMock.mockRejectedValueOnce(new Error('red'));
    else listarMock.mockResolvedValueOnce({ status: 'no_disponible' });
    const ref = createRef<SeccionMeDebenHandle>();
    render(<SeccionMeDeben ref={ref} />);
    await waitFor(() => expect(screen.queryByTestId(`${ID}-fila-2`)).not.toBeNull());
    await act(async () => {
      await ref.current!.recargar();
    });
    expect(screen.queryByTestId(`${ID}-fila-2`)).not.toBeNull();
    expect(screen.queryByTestId(`${ID}-total`)).not.toBeNull();
    expect(screen.queryByTestId(`${ID}-desactualizada`)).not.toBeNull();
    expect(screen.queryByTestId(`${ID}-no-disponible`)).toBeNull();
  });

  it('lista vacía buena y relectura fallida: nunca dice que no hay impagas', async () => {
    listarMock.mockResolvedValueOnce({ status: 'ok', comprobantes: [], totalAdeudado: '0.00' });
    listarMock.mockResolvedValueOnce({ status: 'no_disponible' });
    const ref = createRef<SeccionMeDebenHandle>();
    render(<SeccionMeDeben ref={ref} />);
    await waitFor(() => expect(screen.queryByTestId(`${ID}-vacia`)).not.toBeNull());
    await act(async () => {
      await ref.current!.recargar();
    });
    expect(screen.queryByTestId(`${ID}-no-disponible`)).not.toBeNull();
    expect(screen.queryByTestId(`${ID}-vacia`)).toBeNull();
  });
});
