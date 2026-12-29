import { fireEvent, render, screen } from '@testing-library/react-native';

import type { EstadoFacturaResp } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { PasoCliente } from './PasoCliente';
import { PasoDatosVenta } from './PasoDatosVenta';
import { PasoItems } from './PasoItems';

const ESTADO = { faltantes: [], items: [], total: '0', datosVenta: null, receptor: null, motivo: null } as unknown as EstadoFacturaResp;

describe('Factura — un botón apagado dice qué falta', () => {
  it('Datos de venta: nombra todo lo que falta', async () => {
    await render(<ThemeProvider><PasoDatosVenta estado={ESTADO} onGuardar={jest.fn()} /></ThemeProvider>);
    const ID = 'facturacion-paso-datos-venta';
    expect(screen.getByTestId(`${ID}-falta`)).toHaveTextContent('Falta completar: fecha y condición de venta.');
    expect(screen.getByTestId(`${ID}-continuar`)).toBeDisabled();

    await fireEvent.press(screen.getByTestId(`${ID}-concepto-opcion-2`));
    expect(screen.getByTestId(`${ID}-falta`)).toHaveTextContent('Falta completar: fecha, condición de venta, servicio desde, servicio hasta y vencimiento de pago.');
  });

  it('Datos de venta ya cargados: no dice nada y «Continuar» está prendido', async () => {
    const datosVenta = { fecha: '2026-12-29', concepto: 1, condicionVenta: 'Contado' };
    await render(<ThemeProvider><PasoDatosVenta estado={{ ...ESTADO, datosVenta } as EstadoFacturaResp} onGuardar={jest.fn()} /></ThemeProvider>);
    expect(screen.queryByTestId('facturacion-paso-datos-venta-falta')).toBeNull();
    expect(screen.getByTestId('facturacion-paso-datos-venta-continuar')).toBeEnabled();
  });

  it('Cliente: pide el número sólo si el tipo de documento lo lleva', async () => {
    await render(<ThemeProvider><PasoCliente estado={ESTADO} onGuardar={jest.fn()} /></ThemeProvider>);
    const ID = 'facturacion-paso-cliente';
    await fireEvent.press(screen.getByTestId(`${ID}-condicion-iva-opcion-5`));
    await fireEvent.press(screen.getByTestId(`${ID}-tipo-doc-opcion-80`));
    expect(screen.getByTestId(`${ID}-falta`)).toHaveTextContent('Falta completar: número de documento.');
    expect(screen.getByTestId(`${ID}-continuar`)).toBeDisabled();
    await fireEvent.press(screen.getByTestId(`${ID}-tipo-doc-opcion-99`));
    expect(screen.queryByTestId(`${ID}-falta`)).toBeNull();
    expect(screen.getByTestId(`${ID}-continuar`)).toBeEnabled();
  });

  it('Ítems: callado con todo vacío, y nombra lo que falta al empezar a cargar', async () => {
    await render(<ThemeProvider><PasoItems estado={ESTADO} onAgregar={jest.fn()} onQuitar={jest.fn()} onActualizar={jest.fn()} /></ThemeProvider>);
    const ID = 'facturacion-paso-items';
    expect(screen.queryByTestId(`${ID}-falta`)).toBeNull();
    await fireEvent.changeText(screen.getByTestId(`${ID}-descripcion-input`), 'Mano de obra');
    expect(screen.getByTestId(`${ID}-falta`)).toHaveTextContent('Falta completar: cantidad y precio unitario.');
    expect(screen.getByTestId(`${ID}-agregar`)).toBeDisabled();
  });

  it('Ítems: corregir uno y vaciarlo también dice qué falta', async () => {
    const items = [{ clave: 'k1', descripcion: 'Flete', cantidad: '1', precioUnitario: '100', subtotal: '100' }];
    await render(
      <ThemeProvider>
        <PasoItems
          estado={{ ...ESTADO, items } as unknown as EstadoFacturaResp}
          onAgregar={jest.fn()}
          onQuitar={jest.fn()}
          onActualizar={jest.fn()}
          permiteEditar
        />
      </ThemeProvider>,
    );
    const ID = 'facturacion-paso-items';
    await fireEvent.press(screen.getByTestId(`${ID}-editar-0`));
    for (const c of ['descripcion', 'cantidad', 'precio-unitario']) {
      await fireEvent.changeText(screen.getByTestId(`${ID}-${c}-input`), '');
    }
    expect(screen.getByTestId(`${ID}-falta`)).toHaveTextContent(
      'Falta completar: descripción, cantidad y precio unitario.',
    );
  });
});
