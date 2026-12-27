jest.mock('@copiloto/core', () => ({ ...jest.requireActual('@copiloto/core'), crearPresupuesto: jest.fn(), listarConceptos: jest.fn() }));

import { fireEvent, render as renderRaw, screen, waitFor } from '@testing-library/react-native';

import { ApiError, crearPresupuesto, listarConceptos, type Presupuesto } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { FormularioPresupuesto } from './FormularioPresupuesto';

const crearPresupuestoMock = crearPresupuesto as unknown as jest.Mock;
const listarConceptosMock = listarConceptos as unknown as jest.Mock;
const escribir = async (id: string, v: string) => { await fireEvent.changeText(screen.getByTestId(id), v); };
const tocar = async (id: string) => { await fireEvent.press(screen.getByTestId(id)); };
const render = async (el: React.ReactElement) => renderRaw(<ThemeProvider>{el}</ThemeProvider>);

const fila = (over: Partial<Presupuesto> = {}) =>
  ({
    id: 4, numero: 3, concepto: 'Pintura',
    receptor: { nombre: 'Ana', docTipo: 99, docNro: '', contacto: '', condicionIva: 5, domicilio: '' },
    items: [{ orden: 0, descripcion: 'Pared', cantidad: '1.00', precioUnitario: '100.00', codigo: '' }],
    estado: 'pendiente', facturado: false, facturaId: null, reemplazadoPor: null, ...over,
  }) as Presupuesto;
const corte = () => new TypeError('Network request failed');
const NO_CONFIRMADO = 'No pudimos confirmar si se guardó. Probá de nuevo.';
const onCreado = jest.fn();
const onCancelar = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  crearPresupuestoMock.mockReset();
  listarConceptosMock.mockResolvedValue({ status: 'ok', conceptos: [] });
});

const pedido = (n: number) => crearPresupuestoMock.mock.calls[n]?.[0];
async function guardar(veces: number) {
  await tocar('formulario-presupuesto-guardar');
  await waitFor(() => expect(crearPresupuestoMock).toHaveBeenCalledTimes(veces));
}
async function primerIntentoCortado(cantidad = '1') {
  const r = await render(<FormularioPresupuesto onCreado={onCreado} onCancelar={onCancelar} />);
  await escribir('formulario-presupuesto-concepto-input', 'Pintura');
  await escribir('formulario-presupuesto-nombre-input', 'Ana');
  await escribir('formulario-presupuesto-item-0-descripcion-input', 'Pared');
  await escribir('formulario-presupuesto-item-0-cantidad-input', cantidad);
  await escribir('formulario-presupuesto-item-0-precio-input', '100');
  await guardar(1);
  await waitFor(() => expect(screen.getByText(NO_CONFIRMADO)).toBeTruthy());
  return r;
}

describe('FormularioPresupuesto — lo corregido tras un corte (E1.111)', () => {
  it('crea otro que reemplaza al devuelto, con clave nueva; un segundo corte la conserva', async () => {
    const nuevo = fila({ id: 5, numero: 4 });
    crearPresupuestoMock
      .mockRejectedValueOnce(corte())
      .mockResolvedValueOnce({ status: 'ok', presupuesto: fila() })
      .mockRejectedValueOnce(corte())
      .mockResolvedValue({ status: 'ok', presupuesto: nuevo });
    await primerIntentoCortado();
    await escribir('formulario-presupuesto-item-0-precio-input', '120');
    await guardar(3);
    await waitFor(() => expect(screen.getByText(NO_CONFIRMADO)).toBeTruthy());
    expect(onCreado).not.toHaveBeenCalled();
    expect(pedido(1).idemKey).toBe(pedido(0).idemKey);
    expect(pedido(1).reemplazaA).toBeUndefined();
    expect(pedido(2).reemplazaA).toBe(4);
    expect(pedido(2).idemKey).not.toBe(pedido(0).idemKey);
    expect(pedido(2).items[0].precioUnitario).toBe('120');
    // El reintento del reemplazo devuelve lo mismo que ya está escrito: no hay nada más que hacer.
    crearPresupuestoMock.mockReset();
    crearPresupuestoMock.mockResolvedValue({ status: 'ok', presupuesto: nuevo });
    const claveDelReemplazo = jest.fn();
    crearPresupuestoMock.mockImplementation(async (p: { idemKey: string; reemplazaA?: number }) => {
      claveDelReemplazo(p.idemKey, p.reemplazaA);
      return { status: 'ok', presupuesto: nuevo };
    });
    await guardar(1);
    await waitFor(() => expect(onCreado).toHaveBeenCalledWith(nuevo, null));
    expect(claveDelReemplazo.mock.calls[0]?.[1]).toBe(4);
  });

  it('la clave del reemplazo no cambia entre sus reintentos', async () => {
    crearPresupuestoMock
      .mockRejectedValueOnce(corte())
      .mockResolvedValueOnce({ status: 'ok', presupuesto: fila() })
      .mockRejectedValueOnce(corte())
      .mockResolvedValue({ status: 'ok', presupuesto: fila({ id: 5, items: [{ orden: 0, descripcion: 'Pared', cantidad: '1.00', precioUnitario: '120.00', codigo: '' }] }) });
    await primerIntentoCortado();
    await escribir('formulario-presupuesto-item-0-precio-input', '120');
    await guardar(3);
    await waitFor(() => expect(screen.getByText(NO_CONFIRMADO)).toBeTruthy());
    await guardar(4);
    await waitFor(() => expect(onCreado).toHaveBeenCalled());
    expect(pedido(3).idemKey).toBe(pedido(2).idemKey);
    expect(pedido(3).reemplazaA).toBe(4);
  });

  it('reintento idéntico con cantidad 1,234 no crea reemplazo', async () => {
    crearPresupuestoMock.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', presupuesto: fila() });
    await primerIntentoCortado('1,234');
    await guardar(2);
    await waitFor(() => expect(onCreado).toHaveBeenCalledWith(fila(), null));
  });

  it('un cambio que no llega a los dos decimales tampoco', async () => {
    const devuelto = fila({ items: [{ orden: 0, descripcion: 'Pared', cantidad: '1.23', precioUnitario: '100.00', codigo: '' }] });
    crearPresupuestoMock.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', presupuesto: devuelto });
    await primerIntentoCortado('1,234');
    await escribir('formulario-presupuesto-item-0-cantidad-input', '1,233');
    await guardar(2);
    await waitFor(() => expect(onCreado).toHaveBeenCalledWith(devuelto, null));
  });

  it('si ya está aprobado no lo reemplaza: avisa y lo abre', async () => {
    const aprobado = fila({ estado: 'aprobado' });
    crearPresupuestoMock.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', presupuesto: aprobado });
    await primerIntentoCortado();
    await escribir('formulario-presupuesto-item-0-precio-input', '120');
    await guardar(2);
    await waitFor(() => expect(screen.getByText(/Quedó guardado lo del primer intento, como N° 3/)).toBeTruthy());
    expect(screen.getByText('Ver el N° 3')).toBeTruthy();
    expect(onCreado).not.toHaveBeenCalled();
    await tocar('formulario-presupuesto-guardar');
    expect(onCreado).toHaveBeenCalledWith(aprobado, null);
    expect(crearPresupuestoMock).toHaveBeenCalledTimes(2);
  });

  it('tras un rechazo, que no es un corte, no reemplaza aunque lo devuelto difiera', async () => {
    crearPresupuestoMock
      .mockRejectedValueOnce(new ApiError(400, 'no', 'no'))
      .mockResolvedValue({ status: 'ok', presupuesto: fila() });
    await render(<FormularioPresupuesto onCreado={onCreado} onCancelar={onCancelar} />);
    await escribir('formulario-presupuesto-concepto-input', 'Pintura');
    await escribir('formulario-presupuesto-nombre-input', 'Ana');
    await escribir('formulario-presupuesto-item-0-descripcion-input', 'Pared');
    await escribir('formulario-presupuesto-item-0-precio-input', '100');
    await guardar(1);
    await escribir('formulario-presupuesto-item-0-precio-input', '120');
    await guardar(2);
    await waitFor(() => expect(onCreado).toHaveBeenCalledWith(fila(), null));
    expect(crearPresupuestoMock).toHaveBeenCalledTimes(2);
  });

  it('cancelar con el reemplazo sin confirmar avisa lo que sí quedó', async () => {
    crearPresupuestoMock
      .mockRejectedValueOnce(corte())
      .mockResolvedValueOnce({ status: 'ok', presupuesto: fila() })
      .mockRejectedValue(corte());
    await primerIntentoCortado();
    await escribir('formulario-presupuesto-item-0-precio-input', '120');
    await guardar(3);
    await waitFor(() => expect(screen.getByText(NO_CONFIRMADO)).toBeTruthy());
    await tocar('formulario-presupuesto-cancelar');
    expect(onCreado).toHaveBeenCalledWith(fila(), null);
    expect(onCancelar).not.toHaveBeenCalled();
  });

  it('si la respuesta llega con el formulario cerrado, no reemplaza', async () => {
    let soltar: (v: unknown) => void = () => {};
    crearPresupuestoMock.mockRejectedValueOnce(corte()).mockImplementationOnce(() => new Promise((r) => { soltar = r; }));
    const r = await primerIntentoCortado();
    await escribir('formulario-presupuesto-item-0-precio-input', '120');
    await guardar(2);
    await r.unmount();
    soltar({ status: 'ok', presupuesto: fila() });
    await waitFor(() => expect(onCreado).toHaveBeenCalledWith(fila(), null));
    expect(crearPresupuestoMock).toHaveBeenCalledTimes(2);
  });
});
