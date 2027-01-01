import { fireEvent, render, screen } from '@testing-library/react-native';

import type { EstadoFacturaResp } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { PasoResumen } from './PasoResumen';

/**
 * El resumen es **el único lugar donde se puede evitar el error caro de este flujo**: emitir un
 * comprobante fiscal real creyendo que se está probando. Lo pidió explícitamente la sesión de backend
 * (`coordinacion/2026-07-21_respuesta_backend-a-frontend-afip.md` §3) y lo vivieron en producción.
 *
 * Estos tests fijan las tres reglas que lo hacen cumplir, y las tres son de COPY, no de lógica — que es
 * justo la clase de cosa que se rompe en un refactor sin que nadie note nada.
 */

const ESTADO_LISTO: EstadoFacturaResp = {
  estado: 'esperando_confirmacion',
  faltantes: [],
  items: [{ clave: 'c-1', descripcion: 'Consultoría', cantidad: '1', precioUnitario: '1000.00', subtotal: '1000.00' }],
  total: '1000.00',
  tokenConfirmacion: '1:1000.00:99:0',
  resultado: null,
  pdf: null,
  drive: null,
  receptor: null,
  datosVenta: null,
  motivo: null,
  motivoCodigo: null,
  terminado: false,
};

function montar(ambiente: 'dev' | 'prod' | null) {
  return render(
    <ThemeProvider>
      <PasoResumen
        estado={ESTADO_LISTO}
        ambiente={ambiente}
        datosVenta={null}
        cliente={null}
        onConfirmar={async () => ({ emitida: true, estado: ESTADO_LISTO })}
        onCancelar={async () => {}}
        onEditar={() => {}}
      />
    </ThemeProvider>,
  );
}

describe('PasoResumen — el ambiente, que es la defensa contra emitir en producción sin querer', () => {
  it('en producción el botón dice "Emitir factura real", no "Confirmar"', async () => {
    await montar('prod');

    // La etiqueta del botón es lo ÚLTIMO que se lee antes de apretarlo — y lo único que se lee de
    // verdad. "Confirmar y emitir" no distingue una prueba de un comprobante fiscal.
    expect(screen.getByText('Emitir factura real')).toBeTruthy();
    expect(screen.queryByText('Confirmar y emitir')).toBeNull();
  });

  it('en producción el aviso nombra que el comprobante es REAL y que anularlo emite una NC', async () => {
    await montar('prod');

    const aviso = screen.getByTestId('facturacion-paso-resumen-ambiente-prod');
    expect(aviso.props.children).toContain('REAL');
    expect(aviso.props.children).toContain('nota de crédito');
  });

  it('en homologación avisa que es una prueba sin efecto fiscal', async () => {
    await montar('dev');

    expect(screen.getByTestId('facturacion-paso-resumen-ambiente-dev')).toBeTruthy();
    expect(screen.getByText('Confirmar y emitir')).toBeTruthy();
  });

  /**
   * 🔴 El caso más importante de los cuatro. Ante el dato ausente, la tentación es asumir homologación
   * ("la opción segura") — y esa suposición ES el error caro: alguien mirando un cartel que dice
   * "prueba" mientras emite un comprobante fiscal real. La pantalla tiene que admitir que no sabe.
   */
  it('sin ambiente confirmado NO asume homologación: lo dice', async () => {
    await montar(null);

    const aviso = screen.getByTestId('facturacion-paso-resumen-ambiente-desconocido');
    expect(aviso.props.children).toContain('No pudimos confirmar');
    // Y no se pinta como si fuera una prueba inocua.
    expect(screen.queryByTestId('facturacion-paso-resumen-ambiente-dev')).toBeNull();
  });

  it('los tres botones del gate HITL están presentes', async () => {
    await montar('dev');

    expect(screen.getByTestId('facturacion-paso-resumen-confirmar')).toBeTruthy();
    expect(screen.getByTestId('facturacion-paso-resumen-cancelar')).toBeTruthy();
    expect(screen.getByTestId('facturacion-paso-resumen-editar')).toBeTruthy();
  });

  it('"Editar y confirmar" ofrece volver a cualquiera de los 3 pasos, sin rehacer el resto', async () => {
    await montar('dev');

    await fireEvent.press(screen.getByTestId('facturacion-paso-resumen-editar'));

    expect(screen.getByTestId('facturacion-paso-resumen-editar-datos-venta')).toBeTruthy();
    expect(screen.getByTestId('facturacion-paso-resumen-editar-items')).toBeTruthy();
    expect(screen.getByTestId('facturacion-paso-resumen-editar-cliente')).toBeTruthy();
  });
});

describe('PasoResumen — lo que se compara al confirmar se ve (F98)', () => {
  const venta = { fecha: '2026-11-05', concepto: 2 as const, condicionVenta: 'contado', fechaServicioDesde: '2026-11-01', fechaServicioHasta: '2026-11-04', fechaVtoPago: '2026-11-20' };
  const receptor = { condicionIva: 5, tipoDoc: 96, nroDoc: '30111222', nombre: '', domicilio: '' };
  const con = (datosVenta: React.ComponentProps<typeof PasoResumen>['datosVenta'], cliente: typeof receptor) =>
    render(
      <ThemeProvider>
        <PasoResumen estado={ESTADO_LISTO} ambiente="dev" datosVenta={datosVenta} cliente={cliente}
          onConfirmar={async () => ({ emitida: true })} onCancelar={async () => {}} onEditar={() => {}} />
      </ThemeProvider>,
    );

  it('muestra el documento, las fechas de servicio, el vencimiento y la condición de IVA', async () => {
    await con(venta, receptor);
    expect(screen.getByText('DNI 30111222')).toBeTruthy();
    expect(screen.queryByText(/sin identificar/)).toBeNull();
    expect(screen.getByText('Servicio: del 1 nov 2026 al 4 nov 2026')).toBeTruthy();
    expect(screen.getByText('Vence el pago: 20 nov 2026')).toBeTruthy();
    expect(screen.getByText('IVA: Consumidor Final')).toBeTruthy();
  });

  it('sin documento ni fechas de servicio no inventa renglones', async () => {
    // Lo que manda el servidor cuando no hay datos del cliente (`afip_rules.Receptor`).
    await con({ fecha: '2026-11-05', concepto: 1, condicionVenta: 'contado' }, { condicionIva: 5, tipoDoc: 99, nroDoc: '0', nombre: 'Consumidor Final', domicilio: '-' });
    expect(screen.getByText('Consumidor Final')).toBeTruthy();
    expect(screen.queryByText(/Servicio: |Vence el pago|DNI| · -|Consumidor Final 0/)).toBeNull();
  });

  it('con tipo de documento 99 el IVA dice «Consumidor Final», y un número cargado no se oculta', async () => {
    await con(venta, { ...receptor, condicionIva: 1, tipoDoc: 99 });
    expect(screen.getByText('IVA: Consumidor Final')).toBeTruthy();
    expect(screen.getByText(/30111222/)).toBeTruthy();
  });
});

it('los importes del resumen se leen con formato (E1.90)', async () => {
  await montar('dev');
  expect(screen.getByText('1 × $1.000,00 = $1.000,00')).toBeTruthy();
  expect(screen.getByText('Total: $1.000,00')).toBeTruthy();
});

describe('PasoResumen — la cantidad', () => {
  it('se lee sin ceros de relleno', async () => {
    const estado = { ...ESTADO_LISTO, items: [{ ...ESTADO_LISTO.items[0]!, cantidad: '2.00' }] };
    await render(
      <ThemeProvider>
        <PasoResumen
          estado={estado}
          ambiente="dev"
          datosVenta={null}
          cliente={null}
          onConfirmar={async () => ({ emitida: true, estado })}
          onCancelar={async () => {}}
          onEditar={() => {}}
        />
      </ThemeProvider>,
    );
    expect(screen.getByText(/^2 ×/)).toBeTruthy();
    expect(screen.queryByText(/2\.00 ×/)).toBeNull();
  });
});

describe('PasoResumen — no salió (E1.173)', () => {
  it('el aviso va en un recuadro arriba de la pregunta por repetida', async () => {
    const estado = {
      ...ESTADO_LISTO,
      avisoNoSalio: 'No se emitió nada.',
      intentosSinSalir: 1,
      motivoCodigo: 'factura_repetida',
      motivo: '¿Es otra venta?',
      repetida: { id: 1 },
    } as unknown as EstadoFacturaResp;
    await render(
      <ThemeProvider>
        <PasoResumen
          estado={estado}
          ambiente="dev"
          datosVenta={null}
          cliente={null}
          onConfirmar={async () => ({ emitida: false })}
          onCancelar={async () => {}}
          onEditar={() => {}}
        />
      </ThemeProvider>,
    );
    const ids = screen.getAllByTestId(/-(no-salio|repetida)$/).map((n) => n.props.testID);
    expect(ids).toEqual(['facturacion-paso-resumen-no-salio', 'facturacion-paso-resumen-repetida']);
  });

  it.each([
    ['dev', 'No se emitió nada.', null, 'Reintentar'],
    ['prod', 'No se emitió nada.', null, 'Reintentar factura real'],
    ['prod', 'No se emitió nada.', { id: 1 }, 'Emitir otra igual'],
    ['prod', null, null, 'Emitir factura real'],
    ['dev', null, null, 'Confirmar y emitir'],
  ] as const)('(l) %s, aviso %s, repetida %o: «%s»', async (ambiente, avisoNoSalio, repetida, rotulo) => {
    const estado = { ...ESTADO_LISTO, avisoNoSalio, repetida } as unknown as EstadoFacturaResp;
    await render(
      <ThemeProvider>
        <PasoResumen
          estado={estado}
          ambiente={ambiente}
          datosVenta={null}
          cliente={null}
          onConfirmar={async () => ({ emitida: false })}
          onCancelar={async () => {}}
          onEditar={() => {}}
        />
      </ThemeProvider>,
    );
    expect(screen.getByText(rotulo)).toBeTruthy();
  });
});
