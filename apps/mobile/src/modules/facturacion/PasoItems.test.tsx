/** `PasoItems` solo: qué manda cuando se tipea un importe y qué dice cuando no puede (E1.45). */
import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { ApiError, type EstadoFacturaResp } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { PasoItems, type PasoItemsProps } from './PasoItems';

const ESTADO = {
  faltantes: [],
  items: [{ clave: 'c-0', descripcion: 'Cable', cantidad: '1.500', precioUnitario: '2500.00', subtotal: '3750.00' }],
  total: '3750.00',
} as unknown as EstadoFacturaResp;

const ID = 'facturacion-paso-items';

async function montar(over: Partial<PasoItemsProps> = {}) {
  const props = {
    estado: ESTADO,
    onAgregar: jest.fn().mockResolvedValue(ESTADO),
    onQuitar: jest.fn(),
    onActualizar: jest.fn(),
    ...over,
  };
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
      expect(onAgregar).toHaveBeenCalledWith({
        clave: expect.any(String),
        descripcion: 'Mano de obra',
        cantidad: '1500',
        precioUnitario: '1500.50',
      }),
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
      .mockResolvedValue(ESTADO);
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
    const onAgregar = jest.fn().mockResolvedValue(ESTADO);
    await montar({ onAgregar, permiteEditar: true });
    await fireEvent.press(screen.getByTestId(`${ID}-editar-0`));
    expect(valor('cantidad')).toBe('1,500');
    expect(valor('precio-unitario')).toBe('2500,00');
    await agregar();
    await waitFor(() =>
      expect(onAgregar).toHaveBeenCalledWith({
        clave: 'c-0',
        descripcion: 'Cable',
        cantidad: '1.500',
        precioUnitario: '2500.00',
      }),
    );
  });

  it('el aviso se va al empezar y al dejar de editar un ítem', async () => {
    await montar({ permiteEditar: true });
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

describe('PasoItems — repetir no duplica y cada falla tiene su aviso (E1.47b)', () => {
  const CABLE = { clave: 'c-1', descripcion: 'Cable', cantidad: '1', precioUnitario: '2500', subtotal: '2500.00' };
  const conItems = (...items: object[]) => ({ faltantes: [], items: items.map((i) => ({ subtotal: '0', ...i })), total: '0' }) as unknown as EstadoFacturaResp;
  const CORTE = new TypeError('Network request failed');
  const SIN_VER = 'Mandamos el cambio, pero no pudimos actualizar la lista.';
  const DUDA = 'No pudimos confirmar si el ítem se guardó.';
  const tocar = (c: string) => fireEvent.press(screen.getByTestId(`${ID}-${c}`));
  const boton = (c: string) => screen.queryByTestId(`${ID}-${c}`);
  const apagado = (c: string) => expect(screen.getByTestId(`${ID}-${c}`)).toBeDisabled();
  const prendido = (c: string) => expect(screen.getByTestId(`${ID}-${c}`)).toBeEnabled();
  const aviso = (texto: string) => waitFor(() => expect(screen.getByTestId(`${ID}-error`)).toHaveTextContent(texto));

  async function montarPaso(over: Partial<PasoItemsProps> = {}) {
    const props = {
      estado: conItems(CABLE),
      onAgregar: jest.fn().mockResolvedValue(conItems(CABLE)),
      onQuitar: jest.fn().mockResolvedValue(conItems()),
      onActualizar: jest.fn().mockResolvedValue(conItems(CABLE)),
      ...over,
    };
    await render(
      <ThemeProvider>
        <PasoItems {...props} />
      </ThemeProvider>,
    );
    return props;
  }

  const completarYMandar = async () => {
    await completar('100');
    await agregar();
  };
  const escrito = () => valor('descripcion');
  const fijo = () => {
    expect(screen.getByTestId(`${ID}-descripcion-input`).props.editable).toBe(false);
    expect(screen.getByTestId(`${ID}-cantidad-input`).props.editable).toBe(false);
    expect(screen.getByTestId(`${ID}-precio-unitario-input`).props.editable).toBe(false);
  };
  const suelto = () => {
    expect(screen.getByTestId(`${ID}-descripcion-input`).props.editable).toBe(true);
    expect(screen.getByTestId(`${ID}-cantidad-input`).props.editable).toBe(true);
    expect(screen.getByTestId(`${ID}-precio-unitario-input`).props.editable).toBe(true);
  };

  it('(b) corte: campos fijos y «Probar de nuevo» manda el mismo pedido; al salir bien se vacía', async () => {
    const onAgregar = jest.fn().mockRejectedValueOnce(CORTE).mockResolvedValue(conItems(CABLE));
    await montarPaso({ onAgregar });
    await completarYMandar();
    await aviso(DUDA);
    fijo();
    expect(screen.getByText('Probar de nuevo')).toBeTruthy();
    apagado('eliminar-0');

    await tocar('agregar');
    await waitFor(() => expect(escrito()).toBe(''));
    expect(onAgregar).toHaveBeenCalledTimes(2);
    expect(onAgregar.mock.calls[1]![0]).toEqual(onAgregar.mock.calls[0]![0]);
    expect(onAgregar.mock.calls[0]![0].clave).toBeTruthy();
    expect(boton('actualizar')).toBeNull();
  });

  it('(c) dos ítems seguidos llevan claves distintas', async () => {
    const { onAgregar } = await montarPaso();
    await completarYMandar();
    await waitFor(() => expect(escrito()).toBe(''));
    await completarYMandar();
    await waitFor(() => expect(onAgregar).toHaveBeenCalledTimes(2));
    const [a, b] = (onAgregar as jest.Mock).mock.calls;
    expect(a![0].clave).not.toBe(b![0].clave);
  });

  it('(b2) en duda, «Actualizar»: si falla sigue fijo; sin el ítem, se suelta con lo escrito', async () => {
    const onActualizar = jest.fn().mockRejectedValueOnce(CORTE).mockResolvedValue(conItems(CABLE));
    await montarPaso({ onAgregar: jest.fn().mockRejectedValue(CORTE), onActualizar });
    await completarYMandar();
    await aviso(DUDA);
    await tocar('actualizar');
    await waitFor(() => expect(onActualizar).toHaveBeenCalledTimes(1));
    fijo();

    await tocar('actualizar');
    await aviso('Fijate en la lista: si el cambio no está, volvé a guardarlo.');
    suelto();
    expect(escrito()).toBe('Mano de obra');
    expect(boton('actualizar')).toBeNull();
  });

  it('(b2) en duda, «Actualizar» trae el ítem: se vacía', async () => {
    const onAgregar = jest.fn().mockRejectedValue(CORTE);
    const onActualizar = jest.fn(async () => conItems({ ...onAgregar.mock.calls[0]![0], subtotal: '100.00' }));
    await montarPaso({ onAgregar, onActualizar });
    await completarYMandar();
    await aviso(DUDA);
    await tocar('actualizar');
    await waitFor(() => expect(escrito()).toBe(''));
    expect(boton('error')).toBeNull();
  });

  it('(d) sin ver: formulario vacío, aviso, y «Actualizar» lo saca', async () => {
    const { onActualizar } = await montarPaso({ onAgregar: jest.fn().mockResolvedValue(null) });
    await completarYMandar();
    await aviso(SIN_VER);
    expect(escrito()).toBe('');
    await tocar('actualizar');
    await waitFor(() => expect(boton('error')).toBeNull());
    expect(boton('actualizar')).toBeNull();
    expect(onActualizar).toHaveBeenCalledTimes(1);
  });

  it('(d) lo mismo al quitar', async () => {
    await montarPaso({ onQuitar: jest.fn().mockResolvedValue(null) });
    await tocar('eliminar-0');
    await aviso(SIN_VER);
    await tocar('actualizar');
    await waitFor(() => expect(boton('error')).toBeNull());
  });

  it('(d2) «Volver al resumen» relee antes; si no puede, no vuelve', async () => {
    const onVolverResumen = jest.fn();
    const onActualizar = jest.fn().mockRejectedValueOnce(CORTE).mockResolvedValue(conItems(CABLE));
    await montarPaso({ onAgregar: jest.fn().mockResolvedValue(null), onActualizar, onVolverResumen, modoEdicion: true });
    await completarYMandar();
    await aviso(SIN_VER);
    await tocar('volver');
    await waitFor(() => expect(onActualizar).toHaveBeenCalledTimes(1));
    expect(onVolverResumen).not.toHaveBeenCalled();
    await tocar('volver');
    await waitFor(() => expect(onVolverResumen).toHaveBeenCalledTimes(1));
  });

  it('(e) tras un 400 se corrige y va con otra clave', async () => {
    const onAgregar = jest.fn().mockRejectedValueOnce(new ApiError(400, 'x', 'Muy larga.')).mockResolvedValue(conItems(CABLE));
    await montarPaso({ onAgregar });
    await completarYMandar();
    await aviso('Muy larga.');
    suelto();
    await tocar('agregar');
    await waitFor(() => expect(onAgregar).toHaveBeenCalledTimes(2));
    expect(onAgregar.mock.calls[1]![0].clave).not.toBe(onAgregar.mock.calls[0]![0].clave);
  });

  it('(e2) 404 al guardar → su texto y «Actualizar»', async () => {
    const { onActualizar } = await montarPaso({
      onAgregar: jest.fn().mockRejectedValue(new ApiError(404, 'x', 'La factura no está abierta.')),
    });
    await completarYMandar();
    await aviso('La factura no está abierta.');
    await tocar('actualizar');
    await waitFor(() => expect(onActualizar).toHaveBeenCalledTimes(1));
  });

  it('(e2) 404 al quitar → su texto y «Actualizar»', async () => {
    await montarPaso({ onQuitar: jest.fn().mockRejectedValue(new ApiError(404, 'x', 'La factura no está abierta.')) });
    await tocar('eliminar-0');
    await aviso('La factura no está abierta.');
    expect(boton('actualizar')).not.toBeNull();
  });

  it('(f) quitar falla → lo dice, y repetir manda el mismo ítem', async () => {
    const onQuitar = jest.fn().mockRejectedValueOnce(CORTE).mockResolvedValue(conItems());
    await montarPaso({ onQuitar });
    await tocar('eliminar-0');
    await aviso('No pudimos confirmar si el ítem se quitó.');
    suelto();
    expect(boton('actualizar')).not.toBeNull();
    await tocar('eliminar-0');
    await waitFor(() => expect(onQuitar).toHaveBeenCalledTimes(2));
    expect(onQuitar.mock.calls[1]![0].clave).toBe('c-1');
  });

  it('(f) otro error al quitar, sin detalle', async () => {
    await montarPaso({ onQuitar: jest.fn().mockRejectedValue(new ApiError(400, '')) });
    await tocar('eliminar-0');
    await aviso('No pudimos quitar el ítem. Probá de nuevo.');
    expect(boton('actualizar')).toBeNull();
  });

  it('mientras se quita uno, los demás «Eliminar» quedan apagados', async () => {
    await montarPaso({
      estado: conItems(CABLE, { ...CABLE, clave: 'c-2' }),
      onQuitar: jest.fn(() => new Promise<null>(() => {})),
    });
    await tocar('eliminar-0');
    await waitFor(() => apagado('eliminar-1'));
  });

  it('(g) dos toques en el mismo instante → un pedido', async () => {
    const onAgregar = jest.fn(() => new Promise<null>(() => {}));
    await montarPaso({ onAgregar });
    await completar('100');
    await act(async () => {
      void fireEvent.press(screen.getByTestId(`${ID}-agregar`));
      void fireEvent.press(screen.getByTestId(`${ID}-agregar`));
    });
    expect(onAgregar).toHaveBeenCalledTimes(1);
  });

  it('(j) cambio de sesión → ningún aviso', async () => {
    const error = Object.assign(new Error('x'), { name: 'SesionCambiadaError' });
    const onAgregar = jest.fn().mockRejectedValue(error);
    await montarPaso({ onAgregar });
    await completarYMandar();
    await waitFor(() => prendido('agregar'));
    expect(onAgregar).toHaveBeenCalledTimes(1);
    expect(boton('error')).toBeNull();
  });

  it('(h) corregir manda un solo pedido, con la clave del ítem', async () => {
    const { onAgregar, onQuitar } = await montarPaso({ permiteEditar: true });
    await tocar('editar-0');
    await escribir('precio-unitario', '3000');
    await tocar('agregar');
    await waitFor(() => expect(onAgregar).toHaveBeenCalledTimes(1));
    expect(onAgregar).toHaveBeenCalledWith({ clave: 'c-1', descripcion: 'Cable', cantidad: '1', precioUnitario: '3000' });
    expect(onQuitar).not.toHaveBeenCalled();
  });

  it('(h2) tras corregir sin ver, «Editar» espera a que «Actualizar» relea', async () => {
    const onActualizar = jest.fn().mockRejectedValueOnce(CORTE).mockResolvedValue(conItems(CABLE));
    await montarPaso({
      estado: conItems(CABLE, { ...CABLE, clave: 'c-2' }),
      onAgregar: jest.fn().mockResolvedValue(null),
      onActualizar,
      permiteEditar: true,
    });
    await tocar('editar-0');
    await tocar('agregar');
    await aviso(SIN_VER);
    apagado('editar-0');
    apagado('editar-1');
    await tocar('actualizar');
    await waitFor(() => expect(onActualizar).toHaveBeenCalledTimes(1));
    apagado('editar-0');
    await tocar('actualizar');
    await waitFor(() => prendido('editar-0'));
  });

  it('(k) un ítem sin clave no ofrece «Editar» y sí «Eliminar»', async () => {
    await montarPaso({ estado: conItems({ ...CABLE, clave: null }), permiteEditar: true });
    expect(boton('editar-0')).toBeNull();
    expect(boton('eliminar-0')).not.toBeNull();
  });

  it('(l) mientras se manda, los campos quedan fijos', async () => {
    let soltar = (_: EstadoFacturaResp | null) => {};
    const onAgregar = jest.fn(() => new Promise<EstadoFacturaResp | null>((r) => (soltar = r)));
    await montarPaso({ onAgregar });
    await completarYMandar();
    await waitFor(fijo);
    await act(async () => soltar(conItems(CABLE)));
    await waitFor(suelto);
  });

  const FIJATE = 'Fijate en la lista: si el cambio no está, volvé a guardarlo.';
  type Alta = Parameters<PasoItemsProps['onAgregar']>[0];

  /** La pantalla real contra un servidor de mentira: una clave quitada no vuelve. El primer alta se corta. */
  async function conAltaCortada(over: Partial<PasoItemsProps> = {}) {
    const servidor = { items: [CABLE] as Alta[], quitadas: new Set<string | null>() };
    const llega = (i: Alta) => {
      if (servidor.quitadas.has(i.clave)) return;
      servidor.items = [...servidor.items.filter((x) => x.clave !== i.clave), i];
    };
    const quita = (clave: string | null) => {
      servidor.quitadas.add(clave);
      servidor.items = servidor.items.filter((x) => x.clave !== clave);
    };
    const leer = () => conItems(...servidor.items);
    const onAgregar = jest.fn(async (i: Alta) => (llega(i), leer())).mockRejectedValueOnce(CORTE);
    const onQuitar = jest.fn(async (i: { clave: string | null }) => (quita(i.clave), leer()) as EstadoFacturaResp | null);
    function Padre() {
      const [estado, setEstado] = useState(leer);
      const ver =
        <A extends unknown[], R extends EstadoFacturaResp | null>(pedir: (...a: A) => Promise<R>) =>
        async (...a: A) => {
          const leido = await pedir(...a);
          if (leido) setEstado(leido);
          return leido;
        };
      return (
        <PasoItems
          onActualizar={ver(async () => leer())}
          {...over}
          estado={estado}
          onAgregar={ver(onAgregar)}
          onQuitar={ver(onQuitar)}
        />
      );
    }
    await render(
      <ThemeProvider>
        <Padre />
      </ThemeProvider>,
    );
    await completarYMandar();
    await aviso(DUDA);
    const pedido = onAgregar.mock.calls[0]![0];
    return { servidor, llega, quita, onAgregar, onQuitar, pedido };
  }
  const anotado = (i: Alta) => [i.descripcion, i.precioUnitario];

  it('(m) si el alta no figura, se anula su clave; lo escrito queda y va con otra', async () => {
    const { servidor, llega, onAgregar, onQuitar, pedido } = await conAltaCortada();
    await tocar('actualizar');
    await aviso(FIJATE);
    expect(onQuitar.mock.calls.map(([i]) => i.clave)).toEqual([pedido.clave]);
    suelto();
    expect(escrito()).toBe('Mano de obra');
    await tocar('agregar');
    await waitFor(() => expect(escrito()).toBe(''));
    expect(onAgregar.mock.calls[1]![0].clave).not.toBe(pedido.clave);
    llega(pedido); // el primero, tarde
    expect(servidor.items.map(anotado)).toEqual([['Cable', '2500'], ['Mano de obra', '100']]);
  });

  it('(n) llega entre la lectura y la anulación: tampoco queda repetido', async () => {
    const { servidor, llega, onQuitar, pedido, quita } = await conAltaCortada();
    onQuitar.mockImplementationOnce(async (i) => (llega(pedido), quita(i.clave), conItems(...servidor.items)));
    await tocar('actualizar');
    await aviso(FIJATE);
    await tocar('agregar');
    await waitFor(() => expect(escrito()).toBe(''));
    expect(servidor.items.map(anotado)).toEqual([['Cable', '2500'], ['Mano de obra', '100']]);
  });

  it.each([
    ['se corta', () => Promise.reject(CORTE)],
    ['no se pudo ver', () => Promise.resolve(null)],
  ])('(o) la anulación %s: sigue en duda y esa clave no se vuelve a guardar', async (_caso, falla) => {
    const { llega, servidor, onAgregar, onQuitar, pedido, quita } = await conAltaCortada();
    onQuitar.mockImplementationOnce(falla);
    await tocar('actualizar');
    await waitFor(() => prendido('actualizar'));
    await aviso(DUDA);
    fijo();
    expect(screen.getByText('Probar de nuevo')).toBeTruthy();

    llega(pedido); // aunque ahora figure: la anulación que se cortó lo puede borrar después
    await tocar('agregar');
    await aviso(FIJATE);
    expect(onAgregar).toHaveBeenCalledTimes(1);
    expect(onQuitar).toHaveBeenCalledTimes(2);
    await tocar('agregar');
    await waitFor(() => expect(escrito()).toBe(''));
    quita(pedido.clave);
    expect(servidor.items.map(anotado)).toEqual([['Cable', '2500'], ['Mano de obra', '100']]);
  });

  it('(p) la factura ya se cerró: anular da 404 y no queda trabada', async () => {
    const { onQuitar } = await conAltaCortada();
    onQuitar.mockRejectedValueOnce(new ApiError(404, 'x', 'Esa factura no está abierta.'));
    await tocar('actualizar');
    await aviso(FIJATE);
    suelto();
    expect(boton('actualizar')).toBeNull();
  });

  it('(q) llegó y otra pantalla lo corrigió: figura con otro precio y no se anula', async () => {
    const { llega, onQuitar, pedido } = await conAltaCortada();
    llega({ ...pedido, precioUnitario: '300' });
    await tocar('actualizar');
    await waitFor(() => expect(escrito()).toBe(''));
    expect(onQuitar).not.toHaveBeenCalled();
  });

  it('(r) «Volver al resumen» con un alta en duda que no figura: avisa y se queda; después vuelve', async () => {
    const onVolverResumen = jest.fn();
    const { onQuitar } = await conAltaCortada({ onVolverResumen, modoEdicion: true });
    await tocar('volver');
    await aviso(FIJATE);
    expect(onQuitar).toHaveBeenCalledTimes(1);
    expect(onVolverResumen).not.toHaveBeenCalled();
    expect(escrito()).toBe('Mano de obra');
    await waitFor(() => prendido('volver'));
    await tocar('volver');
    await waitFor(() => expect(onVolverResumen).toHaveBeenCalledTimes(1));
  });

  it('(s) una corrección en duda que no figura no se anula', async () => {
    const onAgregar = jest.fn().mockRejectedValueOnce(CORTE).mockResolvedValue(conItems(CABLE));
    const { onQuitar } = await montarPaso({ onAgregar, permiteEditar: true });
    await tocar('editar-0');
    await escribir('precio-unitario', '300');
    await tocar('agregar');
    await aviso(DUDA);
    await tocar('actualizar');
    await aviso(FIJATE);
    expect(onQuitar).not.toHaveBeenCalled();
    await tocar('agregar');
    await waitFor(() => expect(onAgregar).toHaveBeenCalledTimes(2));
    expect(onAgregar.mock.calls[1]![0].clave).toBe('c-1');
  });
});

describe('PasoItems — qué frena y cómo se lee (E1.90)', () => {
  const f = (codigo: string, campo: string, mensaje: string) => ({ codigo, campo, mensaje });
  const item = (clave: string, precio: string) => ({ clave, descripcion: clave, cantidad: '2', precioUnitario: precio, subtotal: precio });
  const estado = (over: object = {}) =>
    ({
      faltantes: [f('item_precio_invalido', 'items[1].precio_unitario', 'El precio debe ser mayor a cero.')],
      items: [item('a', '1500.50'), item('b', '0')],
      total: '1500.50',
      receptor: null,
      motivo: null,
      motivoCodigo: null,
      ...over,
    }) as unknown as EstadoFacturaResp;

  it('dos ítems y uno con precio 0: dice cuál', async () => {
    await montar({ estado: estado() });
    expect(screen.getByTestId(`${ID}-avisos`)).toHaveTextContent('Ítem 2: El precio debe ser mayor a cero.');
  });

  it('sin cliente no muestra el total; con cliente, con formato', async () => {
    await montar({ estado: estado() });
    expect(screen.queryByTestId(`${ID}-total`)).toBeNull();
    expect(screen.getByText('2 × $1.500,50 = $1.500,50')).toBeTruthy();
    await montar({ estado: estado({ receptor: {} }) });
    expect(screen.getByText('Total: $1.500,50')).toBeTruthy();
  });
});

describe('PasoItems — la cantidad en la lista', () => {
  it('se lee sin ceros de relleno', async () => {
    await montar({ estado: { ...ESTADO, items: [{ ...ESTADO.items[0]!, cantidad: '2.00' }] } });
    expect(screen.getByText(/^2 ×/)).toBeTruthy();
    expect(screen.queryByText(/2\.00 ×/)).toBeNull();
  });
});

describe('PasoItems — un signo menos no se pierde (E1.128)', () => {
  const textos = ['-50', '- 50', '5-0', '\u201050', '\u201150', '\u201250', '\u201350', '\u201450', '\u201550', '\u221250', '\uFE6350', '\uFF0D50'];

  it.each(textos)('precio «%s»: avisa al agregar y no manda nada', async (texto) => {
    const { onAgregar } = await montar();
    await completar(texto);
    await agregar();
    expect(screen.getByTestId(`${ID}-error`)).toHaveTextContent('Revisá el precio', { exact: false });
    expect(onAgregar).not.toHaveBeenCalled();
  });

  it.each(textos)('cantidad «%s»: avisa al agregar y no manda nada', async (texto) => {
    const { onAgregar } = await montar();
    await completar('100', texto);
    await agregar();
    expect(screen.getByTestId(`${ID}-error`)).toHaveTextContent('Revisá la cantidad', { exact: false });
    expect(onAgregar).not.toHaveBeenCalled();
  });
});
