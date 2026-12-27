import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return { ...original, listarConceptos: vi.fn(), crearConcepto: vi.fn() };
});

import { crearConcepto, listarConceptos } from '@copiloto/core';

import { SeccionCatalogo } from './SeccionCatalogo';

describe('SeccionCatalogo sin red (E1.100)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('la carga dice que falló (no que no existe) y deja reintentar', async () => {
    vi.mocked(listarConceptos).mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue({ status: 'ok', conceptos: [] });
    render(<SeccionCatalogo />);
    expect(await screen.findByTestId('catalogo-error')).toHaveTextContent('No pudimos cargar tu lista de trabajos.');
    expect(screen.queryByTestId('catalogo-no-disponible')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Reintentar'));
    expect(await screen.findByTestId('catalogo-nombre')).toBeInTheDocument();
  });

  it('guardar dice que no sabe si se guardó', async () => {
    vi.mocked(listarConceptos).mockResolvedValue({ status: 'ok', conceptos: [] });
    vi.mocked(crearConcepto).mockRejectedValue(new TypeError('Failed to fetch'));
    render(<SeccionCatalogo />);
    fireEvent.change(await screen.findByTestId('catalogo-nombre'), { target: { value: 'Barba' } });
    fireEvent.click(screen.getByTestId('catalogo-guardar'));
    expect(await screen.findByText('No pudimos confirmar si se guardó. Probá de nuevo.')).toBeInTheDocument();
  });
});
