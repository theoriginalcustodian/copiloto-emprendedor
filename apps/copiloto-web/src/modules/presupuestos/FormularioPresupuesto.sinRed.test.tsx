import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return { ...original, crearPresupuesto: vi.fn(), listarConceptos: vi.fn() };
});

import { crearPresupuesto, listarConceptos } from '@copiloto/core';

import { FormularioPresupuesto } from './FormularioPresupuesto';

describe('FormularioPresupuesto sin red (E1.100)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listarConceptos).mockRejectedValue(new TypeError('Failed to fetch'));
    vi.mocked(crearPresupuesto).mockRejectedValue(new TypeError('Failed to fetch'));
  });

  it('dice que no sabe si se guardó, y el reintento usa la misma idemKey', async () => {
    render(<FormularioPresupuesto onCreado={() => {}} onCancelar={() => {}} />);
    fireEvent.change(screen.getByTestId('presupuesto-concepto'), { target: { value: 'Pintura' } });
    fireEvent.change(screen.getByTestId('presupuesto-nombre'), { target: { value: 'Ana' } });
    fireEvent.change(screen.getByTestId('presupuesto-item-0-descripcion'), { target: { value: 'Pared' } });
    fireEvent.change(screen.getByTestId('presupuesto-item-0-precio'), { target: { value: '100' } });
    fireEvent.click(screen.getByTestId('presupuesto-guardar'));
    expect(await screen.findByText('No pudimos confirmar si se guardó. Probá de nuevo.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('presupuesto-guardar')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('presupuesto-guardar'));
    await waitFor(() => expect(crearPresupuesto).toHaveBeenCalledTimes(2));
    const [a, b] = vi.mocked(crearPresupuesto).mock.calls;
    expect(a?.[0].idemKey).toBeTruthy();
    expect(b?.[0].idemKey).toBe(a?.[0].idemKey);
  });
});
