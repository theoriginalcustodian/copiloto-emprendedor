jest.mock('@copiloto/core', () => ({ ...jest.requireActual('@copiloto/core'), registrarIngreso: jest.fn(), completarIngreso: jest.fn() }));

import { fireEvent, render as renderRaw, screen, waitFor } from '@testing-library/react-native';

import { ApiError, registrarIngreso, completarIngreso, type Ingreso } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { FormularioIngreso } from './FormularioIngreso';

const registrarIngresoMock = registrarIngreso as unknown as jest.Mock;
const completarIngresoMock = completarIngreso as unknown as jest.Mock;
const escribir = async (id: string, v: string) => { await fireEvent.changeText(screen.getByTestId(id), v); };
const tocar = async (id: string) => { await fireEvent.press(screen.getByTestId(id)); };
const render = async (el: React.ReactElement) => renderRaw(<ThemeProvider>{el}</ThemeProvider>);

const fila = (over: Partial<Ingreso> = {}) =>
  ({ id: 7, monto: '1000.00', medio: 'efectivo', clienteNombre: null, concepto: null, fecha: '2026-12-27', falta: [], ...over }) as Ingreso;
const corte = () => new TypeError('Network request failed');
const NO_CONFIRMADO = 'No pudimos confirmar si se guardó. Probá de nuevo.';
const onGuardado = jest.fn();
const onCancelar = jest.fn();
const onListo = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  registrarIngresoMock.mockReset();
  completarIngresoMock.mockReset();
});

async function montar() {
  const r = await render(<FormularioIngreso onGuardado={onGuardado} onCancelar={onCancelar} onListo={onListo} />);
  await escribir('ingreso-form-monto-input', '1000');
  await escribir('ingreso-form-medio-input', 'efectivo');
  return r;
}
async function guardar(veces: number) {
  await tocar('ingreso-form-guardar');
  await waitFor(() => expect(registrarIngresoMock).toHaveBeenCalledTimes(veces));
}
/** El primer intento se corta; el reintento devuelve la fila de ese intento. */
async function cortarYCambiar(monto: string, medio = 'efectivo') {
  registrarIngresoMock.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', ingreso: fila() });
  await montar();
  await guardar(1);
  await waitFor(() => expect(screen.getByText(NO_CONFIRMADO)).toBeTruthy());
  await escribir('ingreso-form-monto-input', monto);
  await escribir('ingreso-form-medio-input', medio);
  await guardar(2);
}

describe('FormularioIngreso — el monto corregido tras un corte (E1.111)', () => {
  it('corrige la fila con un PATCH y recién ahí avisa', async () => {
    completarIngresoMock.mockResolvedValue({ status: 'ok', ingreso: fila({ monto: '1500.00' }) });
    await cortarYCambiar('1500');
    await waitFor(() => expect(onGuardado).toHaveBeenCalledWith(fila({ monto: '1500.00' })));
    expect(completarIngresoMock).toHaveBeenCalledWith(7, { monto: '1500' });
    expect(onGuardado).toHaveBeenCalledTimes(1);
    expect(registrarIngresoMock.mock.calls[1]?.[0].idemKey).toBe(registrarIngresoMock.mock.calls[0]?.[0].idemKey);
  });

  it('también vacía el medio', async () => {
    completarIngresoMock.mockResolvedValue({ status: 'ok', ingreso: fila({ medio: null }) });
    await cortarYCambiar('1000', '');
    await waitFor(() => expect(completarIngresoMock).toHaveBeenCalledWith(7, { medio: '' }));
  });

  it('el reintento idéntico no escribe nada', async () => {
    await cortarYCambiar('1000');
    await waitFor(() => expect(onGuardado).toHaveBeenCalledWith(fila()));
    expect(completarIngresoMock).not.toHaveBeenCalled();
  });

  it('sin un corte previo no escribe, aunque lo devuelto difiera (tarjeta del chat remontada)', async () => {
    registrarIngresoMock.mockResolvedValue({ status: 'ok', ingreso: fila() });
    await montar();
    await escribir('ingreso-form-monto-input', '1500');
    await guardar(1);
    await waitFor(() => expect(onGuardado).toHaveBeenCalled());
    expect(completarIngresoMock).not.toHaveBeenCalled();
  });

  it('dos intentos distintos sin ningún corte tampoco escriben', async () => {
    registrarIngresoMock
      .mockResolvedValueOnce({ status: 'posible_duplicado', mensaje: 'Hay uno parecido', candidato: fila() })
      .mockResolvedValue({ status: 'ok', ingreso: fila() });
    await montar();
    await guardar(1);
    await waitFor(() => expect(screen.getByTestId('ingreso-form-confirmar-duplicado')).toBeTruthy());
    await escribir('ingreso-form-monto-input', '1500');
    await tocar('ingreso-form-confirmar-duplicado');
    await waitFor(() => expect(onGuardado).toHaveBeenCalled());
    expect(completarIngresoMock).not.toHaveBeenCalled();
  });

  it('una respuesta ilegible (`no_disponible`) también cuenta como corte', async () => {
    registrarIngresoMock.mockResolvedValueOnce({ status: 'no_disponible' }).mockResolvedValue({ status: 'ok', ingreso: fila() });
    completarIngresoMock.mockResolvedValue({ status: 'ok', ingreso: fila({ monto: '1500.00' }) });
    await montar();
    await guardar(1);
    await escribir('ingreso-form-monto-input', '1500');
    await guardar(2);
    await waitFor(() => expect(completarIngresoMock).toHaveBeenCalledWith(7, { monto: '1500' }));
  });

  for (const [caso, falla] of [
    ['se corta', () => completarIngresoMock.mockRejectedValueOnce(corte())],
    ['vuelve ilegible', () => completarIngresoMock.mockResolvedValueOnce({ status: 'no_disponible' })],
  ] as const) {
    it(`si el PATCH ${caso} no dice que guardó, y el reintento conserva la clave y vuelve a mandar el monto`, async () => {
      falla();
      completarIngresoMock.mockResolvedValue({ status: 'ok', ingreso: fila({ monto: '1500.00' }) });
      await cortarYCambiar('1500');
      await waitFor(() => expect(screen.getByText(NO_CONFIRMADO)).toBeTruthy());
      expect(onGuardado).not.toHaveBeenCalled();
      // Vuelve a lo del primer intento: el monto quedó en duda y se manda igual.
      await escribir('ingreso-form-monto-input', '1000');
      await guardar(3);
      await waitFor(() => expect(onGuardado).toHaveBeenCalledTimes(1));
      expect(completarIngresoMock).toHaveBeenLastCalledWith(7, { monto: '1000' });
      const claves = registrarIngresoMock.mock.calls.map((c) => c[0].idemKey);
      expect(new Set(claves).size).toBe(1);
    });
  }

  it('cancelar después de un PATCH fallido avisa lo que sí quedó', async () => {
    completarIngresoMock.mockRejectedValue(new ApiError(400, 'no', 'no'));
    await cortarYCambiar('1500');
    await waitFor(() => expect(completarIngresoMock).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('ingreso-form-error')).toBeTruthy());
    await tocar('ingreso-form-cancelar');
    expect(onGuardado).toHaveBeenCalledWith(fila());
    expect(onListo).toHaveBeenCalled();
    expect(onCancelar).not.toHaveBeenCalled();
  });

  it('tras «es otro cobro» también corrige, y el botón de guardar vuelve si el PATCH falla', async () => {
    registrarIngresoMock
      .mockRejectedValueOnce(corte())
      .mockResolvedValueOnce({ status: 'posible_duplicado', mensaje: 'Hay uno parecido', candidato: fila() })
      .mockResolvedValue({ status: 'ok', ingreso: fila() });
    completarIngresoMock.mockRejectedValue(corte());
    await montar();
    await guardar(1);
    await escribir('ingreso-form-monto-input', '1500');
    await guardar(2);
    await waitFor(() => expect(screen.getByTestId('ingreso-form-confirmar-duplicado')).toBeTruthy());
    await tocar('ingreso-form-confirmar-duplicado');
    await waitFor(() => expect(completarIngresoMock).toHaveBeenCalledWith(7, { monto: '1500' }));
    await waitFor(() => expect(screen.getByTestId('ingreso-form-guardar')).toBeTruthy());
    expect(onGuardado).not.toHaveBeenCalled();
  });

  it('si la respuesta llega con el formulario cerrado, no escribe: quien escucha relee', async () => {
    let soltar: (v: unknown) => void = () => {};
    registrarIngresoMock.mockRejectedValueOnce(corte()).mockImplementationOnce(() => new Promise((r) => { soltar = r; }));
    const r = await montar();
    await guardar(1);
    await escribir('ingreso-form-monto-input', '1500');
    await guardar(2);
    await r.unmount();
    soltar({ status: 'ok', ingreso: fila() });
    await waitFor(() => expect(onGuardado).toHaveBeenCalledWith(fila()));
    expect(completarIngresoMock).not.toHaveBeenCalled();
  });
});
