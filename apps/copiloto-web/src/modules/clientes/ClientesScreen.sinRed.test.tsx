import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return { ...original, listarClientes: vi.fn(), obtenerCliente: vi.fn(), crearCliente: vi.fn() };
});

import { listarClientes, obtenerCliente, crearCliente } from '@copiloto/core';

import { ClientesScreen } from './ClientesScreen';

const sinRed = () => new TypeError('Failed to fetch');

describe('ClientesScreen sin red (E1.100)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listarClientes).mockResolvedValue({ status: 'ok', clientes: [], total: 0, agregadosEsteMes: 0 });
    vi.mocked(obtenerCliente).mockRejectedValue(sinRed());
    vi.mocked(crearCliente).mockResolvedValue({ status: 'duplicado', duplicado: { por: 'documento', dueno: { id: 7, nombre: 'Ana', docTipo: null, docNro: null, condicionIva: null, domicilio: null, email: null, telefono: null, notas: null, origen: 'derivado' as const, creadoEn: '2026-08-01T00:00:00Z' } } });
  });

  it('abrir el que ya existía, sin red, deja el aviso para volver a tocar', async () => {
    render(<ClientesScreen />);
    fireEvent.click(await screen.findByTestId('clientes-nuevo'));
    fireEvent.change(screen.getByTestId('cliente-nombre'), { target: { value: 'Ana' } });
    fireEvent.click(screen.getByTestId('cliente-guardar'));
    fireEvent.click(await screen.findByTestId('clientes-duplicado-abrir'));
    await waitFor(() => expect(obtenerCliente).toHaveBeenCalledWith(7));
    expect(screen.getByTestId('clientes-duplicado')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('clientes-duplicado-abrir'));
    await waitFor(() => expect(obtenerCliente).toHaveBeenCalledTimes(2));
  });
});
