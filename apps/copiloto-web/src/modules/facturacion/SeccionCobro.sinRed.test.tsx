import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return { ...original, listarCobros: vi.fn() };
});

import { listarCobros } from '@copiloto/core';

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
