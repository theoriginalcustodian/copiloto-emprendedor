import { render, screen } from '@testing-library/react';
import type { Comprobante } from '@copiloto/core';
import { describe, expect, it, vi } from 'vitest';

import { DetalleComprobante } from './DetalleComprobante';

vi.mock('./SeccionCobro', () => ({ SeccionCobro: () => null }));

function montar(over: Partial<Comprobante>) {
  const c = {
    id: 1, cuit: '20111111112', tipoCbte: 11, puntoVenta: 6, nro: 9, cae: '123', caeVto: null, fechaEmision: null,
    total: '1000.00', estado: 'emitida', pdfUrl: null, cbteAsocNro: 16, driveFileId: null, driveLink: null,
    receptorNombre: null, docTipo: null, docNro: null, ...over,
  } as Comprobante;
  render(<DetalleComprobante comprobante={c} onCerrar={() => {}} />);
}

describe('DetalleComprobante: con qué otro comprobante está asociado', () => {
  it('una factura anulada dice qué nota la anuló', () => {
    montar({ estado: 'anulada' });
    expect(screen.getByTestId('detalle-comprobante-anulada-por')).toHaveTextContent('Anulada por la nota de crédito N° 16.');
  });

  it.each([
    [13, 'nota_credito'],
    [13, 'emitida'],
    [8, 'nota_credito'],
  ])('una nota de crédito (tipo %i, %s) dice qué factura anula', (tipoCbte, estado) => {
    montar({ tipoCbte, estado });
    expect(screen.getByTestId('detalle-comprobante-anula-a')).toHaveTextContent('Anula la factura N° 16.');
    expect(screen.queryByText(/Anulada por/)).toBeNull();
  });
});
