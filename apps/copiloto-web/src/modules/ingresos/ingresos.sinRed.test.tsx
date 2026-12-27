import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return { ...original, listarIngresos: vi.fn(), obtenerResumenIngresos: vi.fn(), registrarIngreso: vi.fn(), borrarIngreso: vi.fn(), completarIngreso: vi.fn() };
});

import { borrarIngreso, listarIngresos, obtenerResumenIngresos, registrarIngreso, completarIngreso, type Ingreso } from '@copiloto/core';

import { FormularioIngreso } from './FormularioIngreso';
import { IngresosScreen } from './IngresosScreen';

const sinRed = () => new TypeError('Failed to fetch');
const INGRESO = { id: 3, monto: '100.00', moneda: 'ARS', fecha: '2026-09-01', origen: 'manual', falta: [], borrable: true } as unknown as Ingreso;

describe('Ingresos sin red (E1.100)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listarIngresos).mockResolvedValue({ status: 'ok', ingresos: [INGRESO], total: '100.00' });
    vi.mocked(obtenerResumenIngresos).mockRejectedValue(sinRed());
  });

  it('el resumen que falla no voltea la lista', async () => {
    render(<IngresosScreen />);
    expect(await screen.findByTestId('ingreso-3-borrar')).toBeInTheDocument();
  });

  it('borrar: falla de red y después 404 cierra la pregunta sin error', async () => {
    vi.mocked(borrarIngreso).mockRejectedValueOnce(sinRed()).mockResolvedValue({ status: 'no_encontrado' });
    render(<IngresosScreen />);
    fireEvent.click(await screen.findByTestId('ingreso-3-borrar'));
    const si = () => screen.getByTestId('ingreso-3-borrar-si');
    await vi.waitFor(() => expect(si()).not.toBeDisabled());
    fireEvent.click(si());
    expect(await screen.findByTestId('ingreso-3-borrar-error')).toBeInTheDocument();
    await vi.waitFor(() => expect(si()).not.toBeDisabled());
    fireEvent.click(si());
    await vi.waitFor(() => expect(screen.queryByTestId('ingreso-3-borrar-si')).not.toBeInTheDocument());
    expect(screen.queryByTestId('ingreso-3-borrar-error')).not.toBeInTheDocument();
    expect(borrarIngreso).toHaveBeenCalledTimes(2);
  });

  it('anotar dice que no sabe si se guardó, y el reintento usa la misma idemKey', async () => {
    vi.mocked(registrarIngreso).mockRejectedValue(sinRed());
    render(<FormularioIngreso onGuardado={() => {}} onCancelar={() => {}} />);
    fireEvent.change(screen.getByTestId('ingreso-monto'), { target: { value: '100' } });
    fireEvent.click(screen.getByTestId('ingreso-guardar'));
    expect(await screen.findByText('No pudimos confirmar si se guardó. Probá de nuevo.')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ingreso-guardar'));
    await vi.waitFor(() => expect(registrarIngreso).toHaveBeenCalledTimes(2));
    const [a, b] = vi.mocked(registrarIngreso).mock.calls;
    expect(b?.[0].idemKey).toBe(a?.[0].idemKey);
  });

  it('completar sin red dice que no sabe si se guardó, y lo escrito queda', async () => {
    vi.mocked(registrarIngreso).mockResolvedValue({ status: 'ok', ingreso: { ...INGRESO, falta: ['medio'] } });
    vi.mocked(completarIngreso).mockRejectedValue(sinRed());
    render(<FormularioIngreso onGuardado={() => {}} onCancelar={() => {}} />);
    fireEvent.change(screen.getByTestId('ingreso-monto'), { target: { value: '100' } });
    fireEvent.click(screen.getByTestId('ingreso-guardar'));
    fireEvent.click(await screen.findByTestId('ingreso-completar'));
    expect(await screen.findByText('No pudimos confirmar si se guardó. Probá de nuevo.')).toBeInTheDocument();
    expect(screen.getByTestId('ingreso-completar')).toBeInTheDocument();
  });
});
