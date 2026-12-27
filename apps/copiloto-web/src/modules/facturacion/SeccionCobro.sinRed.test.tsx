import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return { ...original, listarCobros: vi.fn(), borrarCobro: vi.fn() };
});

import { borrarCobro, listarCobros } from '@copiloto/core';

import { ACOMODAR_MS } from '../ingresos/TarjetaIngreso';
import { SeccionCobro } from './SeccionCobro';

const sinRed = () => new TypeError('Failed to fetch');

describe('SeccionCobro sin red (E1.100)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('no se queda «Consultando…»', async () => {
    vi.mocked(listarCobros).mockRejectedValue(sinRed());
    render(<SeccionCobro comprobanteId={9} cobrable />);
    expect(await screen.findByTestId('cobro-sin-dato')).toBeInTheDocument();
    expect(screen.queryByTestId('cobro-cargando')).not.toBeInTheDocument();
  });
});

/** Lo que tardan los botones de una pregunta en habilitarse. */
async function acomodar() {
  await act(() => new Promise<void>((listo) => setTimeout(listo, ACOMODAR_MS + 50)));
}

describe('SeccionCobro — deshacer pregunta antes (E1.129)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listarCobros).mockResolvedValue({
      status: 'ok',
      cobros: [
        { id: 4, monto: '1000.00', medio: null, fecha: '', creadoEn: '' },
        { id: 5, monto: '2000.00', medio: null, fecha: '', creadoEn: '' },
      ],
      comprobante: { id: 9, total: '10000.00', cobrado: '3000.00', saldo: '7000.00', estadoCobro: 'parcial' },
    } as never);
    vi.mocked(borrarCobro).mockRejectedValue(sinRed());
  });

  const tocar = (id: string) => fireEvent.click(screen.getByTestId(id));

  it('el primer toque no deshace, y «No» tampoco', async () => {
    render(<SeccionCobro comprobanteId={9} cobrable />);
    await screen.findByTestId('cobro-deshacer-4');
    tocar('cobro-deshacer-4');
    expect(screen.getByText('¿Deshacemos este cobro de $1.000,00? Deja de contar como cobrado.')).toBeInTheDocument();
    await acomodar();
    tocar('cobro-deshacer-4-no');
    expect(screen.queryByTestId('cobro-deshacer-4-si')).not.toBeInTheDocument();
    expect(borrarCobro).not.toHaveBeenCalled();
  });

  it('uno a la vez; «Sí» enseguida no hace nada; después deshace ese una vez y, si falla, se ve el error', async () => {
    render(<SeccionCobro comprobanteId={9} cobrable />);
    await screen.findByTestId('cobro-deshacer-4');
    tocar('cobro-deshacer-4');
    tocar('cobro-deshacer-5');
    expect(screen.queryByTestId('cobro-deshacer-4-si')).not.toBeInTheDocument();
    tocar('cobro-deshacer-5-si');
    expect(borrarCobro).not.toHaveBeenCalled();
    await acomodar();
    tocar('cobro-deshacer-5-si');
    expect(screen.queryByTestId('cobro-deshacer-5-si')).not.toBeInTheDocument();
    expect(await screen.findByTestId('cobro-error')).toBeInTheDocument();
    expect(vi.mocked(borrarCobro).mock.calls).toEqual([[9, 5]]);
  });
});
