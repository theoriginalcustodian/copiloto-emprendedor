import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return { ...original, listarPresupuestos: vi.fn(), obtenerPresupuesto: vi.fn() };
});

import { listarPresupuestos, obtenerPresupuesto, type Presupuesto } from '@copiloto/core';

import { DetallePresupuesto } from './DetallePresupuesto';
import { PresupuestosScreen } from './PresupuestosScreen';

const sinRed = () => new TypeError('Failed to fetch');

describe('Presupuestos sin red (E1.100)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listarPresupuestos).mockResolvedValue({ status: 'ok', presupuestos: [] });
    vi.mocked(obtenerPresupuesto).mockRejectedValue(sinRed());
  });

  it('abrir por id sin red no deja una promesa sin atrapar', async () => {
    render(<PresupuestosScreen onFacturar={vi.fn()} presupuestoIdInicial={12} />);
    await waitFor(() => expect(obtenerPresupuesto).toHaveBeenCalledWith(12));
    expect(await screen.findByTestId('presupuestos-nuevo')).toBeInTheDocument();
  });

  it('el detalle sin red deja lo que trajo la card', async () => {
    render(<DetallePresupuesto presupuesto={{ id: 12, numero: 8, fecha: '2026-07-21T22:14:03Z', concepto: 'Obra', receptor: { nombre: 'Juan', docTipo: 96, docNro: '1', condicionIva: 5, domicilio: '', contacto: '' }, items: [], cantidadItems: 2, total: '45000.00', moneda: 'ARS', docLink: null, docId: null, sheetFila: null, reemplazaA: null, reemplazadoPor: null } as unknown as Presupuesto} onCerrar={vi.fn()} onFacturar={vi.fn()} onCorregir={vi.fn()} />);
    await waitFor(() => expect(obtenerPresupuesto).toHaveBeenCalledWith(12));
    expect(await screen.findByText(/Obra/)).toBeInTheDocument();
    expect(await screen.findByTestId('detalle-presupuesto-items-error')).toHaveTextContent('No pudimos traer los ítems de este presupuesto.');
  });
});
