jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, crearCliente: jest.fn(), editarCliente: jest.fn() };
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { crearCliente, editarCliente, type Cliente } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { FormularioCliente } from './FormularioCliente';

const crearMock = crearCliente as jest.MockedFunction<typeof crearCliente>;
const editarMock = editarCliente as jest.MockedFunction<typeof editarCliente>;
const INCIERTO = 'No pudimos confirmar si se guardó. Probá de nuevo.';

async function montar(edita?: Cliente) {
  return render(
    <ThemeProvider>
      <FormularioCliente edita={edita} onGuardado={() => {}} onDuplicado={() => {}} onAbrirCliente={() => {}} onCancelar={() => {}} />
    </ThemeProvider>,
  );
}

beforeEach(() => jest.clearAllMocks());

describe('FormularioCliente sin red (E1.100)', () => {
  it('alta: no dice que la función no existe, y el reintento manda la misma idemKey (el backend hoy la ignora)', async () => {
    crearMock.mockRejectedValue(new TypeError('Network request failed'));
    await montar();
    await fireEvent.changeText(screen.getByTestId('formulario-cliente-nombre-input'), 'Ana');
    await fireEvent.press(screen.getByTestId('formulario-cliente-guardar'));
    await waitFor(() => expect(screen.getByText(INCIERTO)).toBeTruthy());
    await fireEvent.press(screen.getByTestId('formulario-cliente-guardar'));
    await waitFor(() => expect(crearMock).toHaveBeenCalledTimes(2));
    expect(crearMock.mock.calls[0][1]?.idemKey).toBeTruthy();
    expect(crearMock.mock.calls[1][1]?.idemKey).toBe(crearMock.mock.calls[0][1]?.idemKey);
  });

  it('edición: mismo texto', async () => {
    editarMock.mockRejectedValue(new TypeError('Network request failed'));
    await montar({ id: 1, nombre: 'Ana' } as unknown as Cliente);
    await fireEvent.press(screen.getByTestId('formulario-cliente-guardar'));
    await waitFor(() => expect(screen.getByText(INCIERTO)).toBeTruthy());
  });
});
