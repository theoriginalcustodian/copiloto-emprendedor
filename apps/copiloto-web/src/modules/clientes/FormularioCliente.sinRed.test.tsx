import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return { ...original, crearCliente: vi.fn(), editarCliente: vi.fn() };
});

import { ApiError, crearCliente, editarCliente, type Cliente } from '@copiloto/core';

import { FormularioCliente } from './FormularioCliente';

const INCIERTO = 'No pudimos confirmar si se guardó. Probá de nuevo.';

function montar(edita?: Cliente) {
  render(
    <FormularioCliente edita={edita} onGuardado={() => {}} onDuplicado={() => {}} onAbrirCliente={() => {}} onCancelar={() => {}} />,
  );
}

describe('FormularioCliente sin red (E1.100)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('alta: no dice que la función no existe, y el reintento manda la misma idemKey (el backend hoy la ignora)', async () => {
    vi.mocked(crearCliente).mockRejectedValue(new TypeError('Failed to fetch'));
    montar();
    fireEvent.change(screen.getByTestId('cliente-nombre'), { target: { value: 'Ana' } });
    fireEvent.click(screen.getByTestId('cliente-guardar'));
    expect(await screen.findByText(INCIERTO)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('cliente-guardar')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('cliente-guardar'));
    await waitFor(() => expect(crearCliente).toHaveBeenCalledTimes(2));
    const [a, b] = vi.mocked(crearCliente).mock.calls;
    expect(a?.[1]?.idemKey).toBeTruthy();
    expect(b?.[1]?.idemKey).toBe(a?.[1]?.idemKey);
  });

  it('edición: mismo texto', async () => {
    vi.mocked(editarCliente).mockRejectedValue(new TypeError('Failed to fetch'));
    montar({ id: 1, nombre: 'Ana' } as unknown as Cliente);
    fireEvent.click(screen.getByTestId('cliente-guardar'));
    expect(await screen.findByText(INCIERTO)).toBeInTheDocument();
  });

  it('un 400 sigue mostrando lo que explica el backend', async () => {
    vi.mocked(crearCliente).mockRejectedValue(new ApiError(400, 'falta el nombre', 'falta el nombre'));
    montar();
    fireEvent.change(screen.getByTestId('cliente-nombre'), { target: { value: 'Ana' } });
    fireEvent.click(screen.getByTestId('cliente-guardar'));
    expect(await screen.findByText('falta el nombre')).toBeInTheDocument();
  });
});
