import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { EstadoFacturaResp } from '@copiloto/core';

import { PasoCliente } from './PasoCliente';
import { PasoDatosVenta } from './PasoDatosVenta';
import { PasoItems } from './PasoItems';

const ESTADO = { faltantes: [], items: [], total: '0', datosVenta: null, receptor: null, motivo: null } as unknown as EstadoFacturaResp;

describe('Factura — un botón apagado dice qué falta', () => {
  it('Datos de venta: nombra todo lo que falta', () => {
    render(<PasoDatosVenta estado={ESTADO} onGuardar={vi.fn()} />);
    const ID = 'facturacion-paso-datos-venta';
    expect(screen.getByTestId(`${ID}-falta`)).toHaveTextContent('Falta completar: fecha y condición de venta.');
    expect(screen.getByTestId(`${ID}-continuar`)).toBeDisabled();

    fireEvent.change(screen.getByTestId(`${ID}-concepto`), { target: { value: '2' } });
    expect(screen.getByTestId(`${ID}-falta`)).toHaveTextContent('Falta completar: fecha, condición de venta, servicio desde, servicio hasta y vencimiento de pago.');
  });

  it('Datos de venta ya cargados: no dice nada y «Continuar» está prendido', () => {
    const datosVenta = { fecha: '2026-12-29', concepto: 1, condicionVenta: 'Contado' };
    render(<PasoDatosVenta estado={{ ...ESTADO, datosVenta } as EstadoFacturaResp} onGuardar={vi.fn()} />);
    expect(screen.queryByTestId('facturacion-paso-datos-venta-falta')).toBeNull();
    expect(screen.getByTestId('facturacion-paso-datos-venta-continuar')).toBeEnabled();
  });

  it('Cliente: pide el número sólo si el tipo de documento lo lleva', () => {
    render(<PasoCliente estado={ESTADO} onGuardar={vi.fn()} />);
    const ID = 'facturacion-paso-cliente';
    fireEvent.change(screen.getByTestId(`${ID}-condicion-iva`), { target: { value: '5' } });
    fireEvent.change(screen.getByTestId(`${ID}-tipo-doc`), { target: { value: '80' } });
    expect(screen.getByTestId(`${ID}-falta`)).toHaveTextContent('Falta completar: número de documento.');
    expect(screen.getByTestId(`${ID}-continuar`)).toBeDisabled();
    fireEvent.change(screen.getByTestId(`${ID}-tipo-doc`), { target: { value: '99' } });
    expect(screen.queryByTestId(`${ID}-falta`)).toBeNull();
    expect(screen.getByTestId(`${ID}-continuar`)).toBeEnabled();
  });

  it('Ítems: callado con todo vacío, y nombra lo que falta al empezar a cargar', () => {
    render(<PasoItems estado={ESTADO} onAgregar={vi.fn()} onQuitar={vi.fn()} onActualizar={vi.fn()} />);
    const ID = 'facturacion-paso-items';
    expect(screen.queryByTestId(`${ID}-falta`)).toBeNull();
    fireEvent.change(screen.getByTestId(`${ID}-descripcion`), { target: { value: 'Mano de obra' } });
    expect(screen.getByTestId(`${ID}-falta`)).toHaveTextContent('Falta completar: cantidad y precio unitario.');
    expect(screen.getByTestId(`${ID}-agregar`)).toBeDisabled();
  });
});
