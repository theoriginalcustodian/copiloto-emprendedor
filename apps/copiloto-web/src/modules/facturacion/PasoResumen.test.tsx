import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { EstadoFacturaResp } from '@copiloto/core';

import { PasoResumen } from './PasoResumen';

const ESTADO = {
  faltantes: [],
  items: [{ clave: 'c-1', descripcion: 'Cable', cantidad: '2.00', precioUnitario: '10.00', subtotal: '20.00' }],
  total: '20.00',
} as unknown as EstadoFacturaResp;

describe('PasoResumen — la cantidad', () => {
  it('se lee sin ceros de relleno', () => {
    render(
      <PasoResumen
        estado={ESTADO}
        ambiente="dev"
        datosVenta={null}
        cliente={null}
        onConfirmar={vi.fn()}
        onCancelar={vi.fn()}
        onEditar={vi.fn()}
      />,
    );
    expect(screen.getByText(/^2 ×/)).toBeInTheDocument();
    expect(screen.queryByText(/2\.00 ×/)).not.toBeInTheDocument();
  });
});
