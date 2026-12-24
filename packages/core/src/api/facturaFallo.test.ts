import { describe, expect, it } from 'vitest';

import { esRechazoDeArca, tituloDeFacturaNoEmitida } from './facturaFallo';

describe('tituloDeFacturaNoEmitida', () => {
  it.each([
    ['rechazo_afip', 'ARCA rechazó la factura'],
    ['emision_sin_confirmar', 'No sabemos si la factura salió'],
    ['comprobante_por_revisar', 'No sabemos si la factura salió'],
    ['factura_recuperada', 'Esa factura ya había salido'],
    ['emision_no_iniciada', 'La factura no salió'],
    ['codigo_nuevo', 'La factura no salió'],
    ['toString', 'La factura no salió'],
    [null, 'La factura no salió'],
  ])('%s → %s', (codigo, titulo) => {
    expect(tituloDeFacturaNoEmitida(codigo)).toBe(titulo);
  });

  it('sólo `rechazo_afip` es un rechazo de ARCA', () => {
    expect(esRechazoDeArca('rechazo_afip')).toBe(true);
    for (const codigo of ['emision_sin_confirmar', 'faltan_datos', 'codigo_nuevo', null]) {
      expect(esRechazoDeArca(codigo)).toBe(false);
    }
  });
});
