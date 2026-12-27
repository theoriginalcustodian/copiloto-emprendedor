import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return { ...original, listarGastos: vi.fn(), obtenerResumenGastos: vi.fn(), obtenerGasto: vi.fn() };
});

import { listarGastos, obtenerResumenGastos, obtenerGasto } from '@copiloto/core';

import { GastosScreen } from './GastosScreen';

const sinRed = () => new TypeError('Failed to fetch');

describe('GastosScreen sin red (E1.100)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listarGastos).mockResolvedValue({ status: 'ok', gastos: [{ id: 2, monto: '15000.50', montoSugerido: null, fecha: '2026-07-21', categoria: 'mercaderia', proveedor: 'Distribuidora Sur', medioPago: 'efectivo', descripcion: null, origen: 'manual' as const, creadoEn: '2026-07-22T01:41:08+00:00', imputacion: null }], total: 1 });
    vi.mocked(obtenerResumenGastos).mockRejectedValue(sinRed());
    vi.mocked(obtenerGasto).mockRejectedValue(sinRed());
  });

  it('cae el resumen y la lista se ve igual', async () => {
    render(<GastosScreen />);
    expect(await screen.findByText(/Distribuidora Sur/)).toBeInTheDocument();
    expect(screen.queryByTestId('gastos-error')).not.toBeInTheDocument();
  });

  it('abrir por id sin red no deja una promesa sin atrapar', async () => {
    render(<GastosScreen gastoIdInicial={2} />);
    await waitFor(() => expect(obtenerGasto).toHaveBeenCalledWith(2));
    expect(await screen.findByText(/Distribuidora Sur/)).toBeInTheDocument();
  });
});
