import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ApiError, type EstadoFacturaResp } from '@copiloto/core';

import { PasoItems, type PasoItemsProps } from './PasoItems';

const ESTADO = { items: [], total: '0' } as unknown as EstadoFacturaResp;
const ID = 'facturacion-paso-items';

function montar(onAgregar: PasoItemsProps['onAgregar'] = vi.fn().mockResolvedValue(undefined)) {
  render(<PasoItems estado={ESTADO} onAgregar={onAgregar} onQuitar={vi.fn()} />);
  return onAgregar;
}

const campo = (c: string) => screen.getByTestId(`${ID}-${c}`);
const escribir = (c: string, value: string) => fireEvent.change(campo(c), { target: { value } });
const agregar = () => fireEvent.click(campo('agregar'));

function completar(precio: string, cantidad = '1') {
  escribir('descripcion', 'Mano de obra');
  escribir('cantidad', cantidad);
  escribir('precio-unitario', precio);
}

describe('PasoItems — importes tipeados (E1.45)', () => {
  it('«1.500,50» se manda como 1500.50', async () => {
    const onAgregar = montar();
    completar('1.500,50', '1.500');
    agregar();
    await waitFor(() =>
      expect(onAgregar).toHaveBeenCalledWith({ descripcion: 'Mano de obra', cantidad: '1500', precioUnitario: '1500.50' }),
    );
  });

  it.each([
    ['12.34.5', '1', 'Revisá el precio: escribilo como 1.500,50.'],
    ['100', '1,2,3', 'Revisá la cantidad: escribila como 1.500,50.'],
  ])('precio «%s» y cantidad «%s»: no manda nada y lo dice', (precio, cantidad, aviso) => {
    const onAgregar = montar();
    completar(precio, cantidad);
    agregar();
    expect(screen.getByRole('alert')).toHaveTextContent(aviso);
    expect(onAgregar).not.toHaveBeenCalled();
    expect(campo('precio-unitario')).toHaveValue(precio);
  });

  it('un 400 muestra su texto, lo tipeado queda y el botón vuelve a servir', async () => {
    const onAgregar = vi.fn().mockRejectedValueOnce(new ApiError(400, 'x', 'La descripción es muy larga.')).mockResolvedValue(undefined);
    montar(onAgregar);
    completar('100');
    agregar();
    expect(await screen.findByTestId(`${ID}-error`)).toHaveTextContent('La descripción es muy larga.');
    expect(campo('descripcion')).toHaveValue('Mano de obra');
    agregar();
    await waitFor(() => expect(campo('descripcion')).toHaveValue(''));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['red caída', new TypeError('Failed to fetch'), 'No pudimos confirmar si el ítem se guardó.'],
    ['400 sin detalle', new ApiError(400, ''), 'No pudimos guardar el ítem. Probá de nuevo.'],
  ])('%s: avisa y no borra', async (_caso, error, aviso) => {
    montar(vi.fn().mockRejectedValue(error));
    completar('100');
    agregar();
    expect(await screen.findByTestId(`${ID}-error`)).toHaveTextContent(aviso);
    expect(campo('descripcion')).toHaveValue('Mano de obra');
  });
});
