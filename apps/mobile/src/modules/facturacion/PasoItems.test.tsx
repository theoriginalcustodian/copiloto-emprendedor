/** `PasoItems` solo: qué manda cuando se tipea un importe y qué dice cuando no puede (E1.45). */
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { ApiError, type EstadoFacturaResp } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { PasoItems, type PasoItemsProps } from './PasoItems';

const ESTADO = {
  items: [{ descripcion: 'Cable', cantidad: '1.500', precioUnitario: '2500.00', subtotal: '3750.00' }],
  total: '3750.00',
} as unknown as EstadoFacturaResp;

const ID = 'facturacion-paso-items';

async function montar(over: Partial<PasoItemsProps> = {}) {
  const props = { estado: ESTADO, onAgregar: jest.fn().mockResolvedValue(undefined), onQuitar: jest.fn(), ...over };
  await render(
    <ThemeProvider>
      <PasoItems {...props} />
    </ThemeProvider>,
  );
  return props;
}

const escribir = (campo: string, texto: string) => fireEvent.changeText(screen.getByTestId(`${ID}-${campo}-input`), texto);
const valor = (campo: string) => screen.getByTestId(`${ID}-${campo}-input`).props.value as string;
const agregar = () => fireEvent.press(screen.getByTestId(`${ID}-agregar`));

async function completar(precio: string, cantidad = '1') {
  await escribir('descripcion', 'Mano de obra');
  await escribir('cantidad', cantidad);
  await escribir('precio-unitario', precio);
}

describe('PasoItems — importes tipeados', () => {
  it('«1.500,50» se manda como 1500.50', async () => {
    const { onAgregar } = await montar();
    await completar('1.500,50', '1.500');
    await agregar();
    await waitFor(() =>
      expect(onAgregar).toHaveBeenCalledWith({ descripcion: 'Mano de obra', cantidad: '1500', precioUnitario: '1500.50' }),
    );
    expect(screen.queryByTestId(`${ID}-error`)).toBeNull();
  });

  it.each([
    ['precio', '12.34.5', '1', 'Revisá el precio: escribilo como 1.500,50.'],
    ['cantidad', '100', '1,2,3', 'Revisá la cantidad: escribila como 1.500,50.'],
  ])('%s que no es un número: no manda nada y lo dice', async (_campo, precio, cantidad, aviso) => {
    const { onAgregar } = await montar();
    await completar(precio, cantidad);
    await agregar();
    expect(screen.getByTestId(`${ID}-error`)).toHaveTextContent(aviso);
    expect(screen.getByTestId(`${ID}-error`).props.accessibilityRole).toBe('alert');
    expect(onAgregar).not.toHaveBeenCalled();
    expect(valor('precio-unitario')).toBe(precio);
  });

  it('un 400 muestra su texto, lo tipeado queda y el botón vuelve a servir', async () => {
    const onAgregar = jest
      .fn()
      .mockRejectedValueOnce(new ApiError(400, 'x', 'La descripción es muy larga.'))
      .mockResolvedValue(undefined);
    await montar({ onAgregar });
    await completar('100');
    await agregar();
    await waitFor(() => expect(screen.getByTestId(`${ID}-error`)).toHaveTextContent('La descripción es muy larga.'));
    expect(valor('descripcion')).toBe('Mano de obra');
    expect(valor('precio-unitario')).toBe('100');
    await agregar();
    await waitFor(() => expect(onAgregar).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(valor('descripcion')).toBe(''));
    expect(screen.queryByTestId(`${ID}-error`)).toBeNull();
  });

  it.each([
    ['red caída', new TypeError('Network request failed'), 'No pudimos confirmar si el ítem se guardó.'],
    ['400 sin detalle', new ApiError(400, ''), 'No pudimos guardar el ítem. Probá de nuevo.'],
  ])('%s: avisa y no borra', async (_caso, error, aviso) => {
    await montar({ onAgregar: jest.fn().mockRejectedValue(error) });
    await completar('100');
    await agregar();
    await waitFor(() => expect(screen.getByTestId(`${ID}-error`)).toHaveTextContent(new RegExp(aviso)));
    expect(valor('descripcion')).toBe('Mano de obra');
  });

  it('«Editar» muestra con coma lo del servidor y guardar sin tocar manda los mismos números', async () => {
    const onReemplazar = jest.fn().mockResolvedValue(undefined);
    await montar({ onReemplazar, onAgregar: jest.fn().mockRejectedValue(new Error('no')) });
    await fireEvent.press(screen.getByTestId(`${ID}-editar-0`));
    expect(valor('cantidad')).toBe('1,500');
    expect(valor('precio-unitario')).toBe('2500,00');
    await agregar();
    await waitFor(() =>
      expect(onReemplazar).toHaveBeenCalledWith(0, { descripcion: 'Cable', cantidad: '1.500', precioUnitario: '2500.00' }),
    );
  });

  it('el aviso se va al empezar y al dejar de editar un ítem', async () => {
    await montar({ onReemplazar: jest.fn() });
    await completar('12.34.5');
    await agregar();
    expect(screen.getByTestId(`${ID}-error`)).toBeTruthy();
    await fireEvent.press(screen.getByTestId(`${ID}-editar-0`));
    expect(screen.queryByTestId(`${ID}-error`)).toBeNull();
    await escribir('precio-unitario', '12.34.5');
    await agregar();
    expect(screen.getByTestId(`${ID}-error`)).toBeTruthy();
    await fireEvent.press(screen.getByTestId(`${ID}-editar-cancelar`));
    expect(screen.queryByTestId(`${ID}-error`)).toBeNull();
  });
});
