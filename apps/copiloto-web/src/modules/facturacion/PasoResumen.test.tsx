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

describe('PasoResumen — no salió (E1.173)', () => {
  it('el aviso va en un recuadro arriba de la pregunta por repetida', () => {
    const estado = {
      ...ESTADO,
      estado: 'esperando_confirmacion',
      avisoNoSalio: 'No se emitió nada.',
      intentosSinSalir: 1,
      motivoCodigo: 'factura_repetida',
      motivo: '¿Es otra venta?',
      repetida: { id: 1 },
    } as unknown as EstadoFacturaResp;
    render(
      <PasoResumen estado={estado} ambiente="dev" datosVenta={null} cliente={null} onConfirmar={vi.fn()} onCancelar={vi.fn()} onEditar={vi.fn()} />,
    );
    const alertas = screen.getAllByRole('alert').map((a) => a.textContent);
    expect(alertas).toEqual(['No se emitió nada.', '¿Es otra venta?']);
  });

  it.each([
    ['dev', 'No se emitió nada.', null, 'Reintentar'],
    ['prod', 'No se emitió nada.', null, 'Reintentar factura real'],
    ['prod', 'No se emitió nada.', { id: 1 }, 'Emitir otra igual'],
    ['prod', null, null, 'Emitir factura real'],
    ['dev', null, null, 'Confirmar y emitir'],
  ] as const)('(l) %s, aviso %s, repetida %o: «%s»', (ambiente, avisoNoSalio, repetida, rotulo) => {
    const estado = { ...ESTADO, estado: 'esperando_confirmacion', avisoNoSalio, repetida } as unknown as EstadoFacturaResp;
    render(
      <PasoResumen estado={estado} ambiente={ambiente} datosVenta={null} cliente={null} onConfirmar={vi.fn()} onCancelar={vi.fn()} onEditar={vi.fn()} />,
    );
    expect(screen.getByTestId('facturacion-paso-resumen-confirmar').textContent).toBe(rotulo);
  });
});
