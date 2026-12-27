import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  const caer = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
  return { ...original, leerGraficoEntroVsSalio: caer, leerGraficoCategorias: caer, leerGraficoMargenTrabajo: caer };
});

import { GraficosInteligencia } from './GraficosInteligencia';

describe('Gráficos sin red (E1.100)', () => {
  it('ninguna tarjeta se queda cargando', async () => {
    render(<GraficosInteligencia />);
    await waitFor(() => expect(screen.queryAllByTestId(/-cargando$/)).toHaveLength(0));
  });
});
