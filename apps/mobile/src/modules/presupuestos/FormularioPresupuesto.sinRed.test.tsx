jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, listarConceptos: jest.fn(), crearPresupuesto: jest.fn() };
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { crearPresupuesto, listarConceptos } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { FormularioPresupuesto } from './FormularioPresupuesto';

const listarMock = listarConceptos as jest.MockedFunction<typeof listarConceptos>;
const crearMock = crearPresupuesto as jest.MockedFunction<typeof crearPresupuesto>;

beforeEach(() => {
  jest.clearAllMocks();
  listarMock.mockRejectedValue(new TypeError('Network request failed'));
  crearMock.mockRejectedValue(new TypeError('Network request failed'));
});

describe('FormularioPresupuesto sin red (E1.100)', () => {
  it('dice que no sabe si se guardó, y el reintento usa la misma idemKey', async () => {
    await render(
      <ThemeProvider>
        <FormularioPresupuesto onCreado={() => {}} onCancelar={() => {}} />
      </ThemeProvider>,
    );
    await fireEvent.changeText(screen.getByTestId('formulario-presupuesto-concepto-input'), 'Pintura');
    await fireEvent.changeText(screen.getByTestId('formulario-presupuesto-nombre-input'), 'Ana');
    await fireEvent.changeText(screen.getByTestId('formulario-presupuesto-item-0-descripcion-input'), 'Pared');
    await fireEvent.changeText(screen.getByTestId('formulario-presupuesto-item-0-precio-input'), '100');
    const boton = () => screen.getByTestId('formulario-presupuesto-guardar');
    await fireEvent.press(boton());
    await waitFor(() => expect(screen.getByText('No pudimos confirmar si se guardó. Probá de nuevo.')).toBeTruthy());
    await fireEvent.press(boton());
    await waitFor(() => expect(crearMock).toHaveBeenCalledTimes(2));
    expect(crearMock.mock.calls[0][0].idemKey).toBeTruthy();
    expect(crearMock.mock.calls[1][0].idemKey).toBe(crearMock.mock.calls[0][0].idemKey);
  });
});
