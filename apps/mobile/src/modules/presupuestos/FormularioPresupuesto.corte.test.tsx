jest.mock('@copiloto/core', () => ({ ...jest.requireActual('@copiloto/core'), crearPresupuesto: jest.fn(), listarConceptos: jest.fn(), presupuestoVigente: jest.fn() }));

import { fireEvent, render as renderRaw, screen, waitFor } from '@testing-library/react-native';

import { ApiError, crearPresupuesto, listarConceptos, presupuestoVigente, type Presupuesto } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { FormularioPresupuesto } from './FormularioPresupuesto';

const crearPresupuestoMock = crearPresupuesto as unknown as jest.Mock;
const listarConceptosMock = listarConceptos as unknown as jest.Mock;
const presupuestoVigenteMock = presupuestoVigente as unknown as jest.Mock;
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
      .mockResolvedValueOnce({ status: 'ok', repetido: true, presupuesto: fila() })
      .mockRejectedValueOnce(corte())
      .mockResolvedValue({ status: 'ok', repetido: true, presupuesto: nuevo });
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
    crearPresupuestoMock.mockResolvedValue({ status: 'ok', repetido: true, presupuesto: nuevo });
    const claveDelReemplazo = jest.fn();
    crearPresupuestoMock.mockImplementation(async (p: { idemKey: string; reemplazaA?: number }) => {
      claveDelReemplazo(p.idemKey, p.reemplazaA);
      return { status: 'ok', repetido: true, presupuesto: nuevo };
    });
    await guardar(1);
    await waitFor(() => expect(onCreado).toHaveBeenCalledWith(nuevo, null));
    expect(claveDelReemplazo.mock.calls[0]?.[1]).toBe(4);
  });

  it('la clave del reemplazo no cambia entre sus reintentos', async () => {
    crearPresupuestoMock
      .mockRejectedValueOnce(corte())
      .mockResolvedValueOnce({ status: 'ok', repetido: true, presupuesto: fila() })
      .mockRejectedValueOnce(corte())
      .mockResolvedValue({ status: 'ok', repetido: true, presupuesto: fila({ id: 5, items: [{ orden: 0, descripcion: 'Pared', cantidad: '1.00', precioUnitario: '120.00', codigo: '' }] }) });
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
    crearPresupuestoMock.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', repetido: true, presupuesto: fila() });
    await primerIntentoCortado('1,234');
    await guardar(2);
    await waitFor(() => expect(onCreado).toHaveBeenCalledWith(fila(), null));
  });

  it('1,234 cambiado a 1,231 sí se reemplaza, aunque el servidor devuelva los dos como 1,23', async () => {
    const devuelto = fila({ items: [{ orden: 0, descripcion: 'Pared', cantidad: '1.23', precioUnitario: '100.00', codigo: '' }] });
    crearPresupuestoMock.mockRejectedValueOnce(corte()).mockResolvedValueOnce({ status: 'ok', repetido: true, presupuesto: devuelto })
      .mockResolvedValue({ status: 'ok', repetido: false, presupuesto: fila({ id: 5 }) });
    await primerIntentoCortado('1,234');
    await escribir('formulario-presupuesto-item-0-cantidad-input', '1,231');
    await guardar(3);
    await waitFor(() => expect(onCreado).toHaveBeenCalledWith(fila({ id: 5 }), null));
    expect(pedido(2).reemplazaA).toBe(4);
    expect(pedido(2).items[0].cantidad).toBe('1.231');
  });

  it('si el servidor no dice «repetido», el alta es nueva y no se reemplaza', async () => {
    crearPresupuestoMock.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', repetido: false, presupuesto: fila() });
    await primerIntentoCortado();
    await escribir('formulario-presupuesto-item-0-precio-input', '120');
    await guardar(2);
    await waitFor(() => expect(onCreado).toHaveBeenCalledWith(fila(), null));
    expect(crearPresupuestoMock).toHaveBeenCalledTimes(2);
  });

  it('si ya está aprobado no lo reemplaza: avisa y lo abre', async () => {
    const aprobado = fila({ estado: 'aprobado' });
    crearPresupuestoMock.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', repetido: true, presupuesto: aprobado });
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
      .mockResolvedValue({ status: 'ok', repetido: true, presupuesto: fila() });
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

  async function reemplazoQueFalla(error: unknown, mensajeId?: string) {
    crearPresupuestoMock
      .mockRejectedValueOnce(corte())
      .mockResolvedValueOnce({ status: 'ok', repetido: true, presupuesto: fila() })
      .mockRejectedValue(error);
    await render(<FormularioPresupuesto mensajeId={mensajeId} onCreado={onCreado} onCancelar={onCancelar} />);
    await escribir('formulario-presupuesto-concepto-input', 'Pintura');
    await escribir('formulario-presupuesto-nombre-input', 'Ana');
    await escribir('formulario-presupuesto-item-0-descripcion-input', 'Pared');
    await escribir('formulario-presupuesto-item-0-precio-input', '100');
    await guardar(1);
    await waitFor(() => expect(screen.getByText(NO_CONFIRMADO)).toBeTruthy());
    await escribir('formulario-presupuesto-item-0-precio-input', '120');
    await guardar(3);
  }

  it('cancelar tras un reemplazo rechazado avisa lo que sí quedó, sin releer', async () => {
    await reemplazoQueFalla(new ApiError(400, 'no', 'no'));
    await waitFor(() => expect(screen.getByText('no')).toBeTruthy());
    await tocar('formulario-presupuesto-cancelar');
    expect(onCreado).toHaveBeenCalledWith(fila(), null);
    expect(presupuestoVigenteMock).not.toHaveBeenCalled();
  });

  for (const [quedo, vigente] of [['entró', { id: 5, numero: 4 }], ['no entró', {}]] as const) {
    it(`con el reemplazo sin confirmar (${quedo}), cancelar avisa el vigente`, async () => {
      // La lectura queda pendiente para que el segundo toque caiga mientras se relee.
      let soltar: (v: unknown) => void = () => {};
      presupuestoVigenteMock.mockImplementation(() => new Promise((r) => { soltar = r; }));
      await reemplazoQueFalla(corte(), 'm1');
      await waitFor(() => expect(screen.getByText(NO_CONFIRMADO)).toBeTruthy());
      await tocar('formulario-presupuesto-cancelar');
      await tocar('formulario-presupuesto-cancelar');
      expect(presupuestoVigenteMock).toHaveBeenCalledTimes(1);
      soltar(fila(vigente));
      await waitFor(() => expect(onCreado).toHaveBeenCalledWith(fila(vigente), null));
      expect(presupuestoVigenteMock).toHaveBeenCalledWith(4);
      expect(onCreado).toHaveBeenCalledTimes(1);
      expect(onCancelar).not.toHaveBeenCalled();
    });
  }

  for (const mensajeId of ['m1', undefined]) {
    it(`si no se puede releer no afirma nada (${mensajeId ? 'card' : 'pantalla'})`, async () => {
      presupuestoVigenteMock.mockResolvedValue(undefined);
      await reemplazoQueFalla(corte(), mensajeId);
      await waitFor(() => expect(screen.getByText(NO_CONFIRMADO)).toBeTruthy());
      await tocar('formulario-presupuesto-cancelar');
      if (mensajeId === undefined) await waitFor(() => expect(onCancelar).toHaveBeenCalled());
      else await waitFor(() => expect(screen.getByText(/No pudimos confirmar qué quedó guardado/)).toBeTruthy());
      expect(onCreado).not.toHaveBeenCalled();
      expect(onCancelar).toHaveBeenCalledTimes(mensajeId === undefined ? 1 : 0);
    });
  }

  it('si la respuesta llega con el formulario cerrado, no reemplaza', async () => {
    let soltar: (v: unknown) => void = () => {};
    crearPresupuestoMock.mockRejectedValueOnce(corte()).mockImplementationOnce(() => new Promise((r) => { soltar = r; }));
    const r = await primerIntentoCortado();
    await escribir('formulario-presupuesto-item-0-precio-input', '120');
    await guardar(2);
    await r.unmount();
    soltar({ status: 'ok', repetido: true, presupuesto: fila() });
    await waitFor(() => expect(onCreado).toHaveBeenCalledWith(fila(), null));
    expect(crearPresupuestoMock).toHaveBeenCalledTimes(2);
  });
});
