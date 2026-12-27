jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, registrarIngreso: jest.fn(), listarIngresos: jest.fn(), obtenerResumenIngresos: jest.fn(), borrarIngreso: jest.fn(), completarIngreso: jest.fn() };
});
jest.mock('expo-file-system/legacy', () => ({ deleteAsync: jest.fn().mockResolvedValue(undefined) }));
const mockVoz = { fase: 'inactivo' as const, niveles: [] as number[], iniciar: jest.fn(), pausar: jest.fn(), reanudar: jest.fn(), detener: jest.fn(), descartar: jest.fn(), tomar: jest.fn() };
jest.mock('../chat/useVozComando', () => ({ useVozComando: () => mockVoz }));

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { borrarIngreso, listarIngresos, obtenerResumenIngresos, registrarIngreso, completarIngreso, type Ingreso } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { FormularioIngreso } from './FormularioIngreso';
import { ACOMODAR_MS, PantallaIngresos } from './PantallaIngresos';

const registrar = registrarIngreso as jest.MockedFunction<typeof registrarIngreso>;

describe('FormularioIngreso sin red (E1.100)', () => {
  it('dice que no sabe si se guardó, y el reintento usa la misma idemKey', async () => {
    registrar.mockRejectedValue(new TypeError('Network request failed'));
    await render(
      <ThemeProvider>
        <FormularioIngreso onGuardado={() => {}} onCancelar={() => {}} />
      </ThemeProvider>,
    );
    await fireEvent.changeText(screen.getByTestId('ingreso-form-monto-input'), '100');
    await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
    await waitFor(() => expect(screen.getByText('No pudimos confirmar si se guardó. Probá de nuevo.')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
    await waitFor(() => expect(registrar).toHaveBeenCalledTimes(2));
    expect(registrar.mock.calls[1][0].idemKey).toBe(registrar.mock.calls[0][0].idemKey);
  });
});

describe('Completar un ingreso sin red (E1.100)', () => {
  it('dice que no sabe si se guardó, y el aviso para completar queda', async () => {
    registrar.mockResolvedValue({ status: 'ok', ingreso: { id: 9, monto: '100.00', origen: 'manual', falta: ['medio'] } as unknown as Ingreso });
    jest.mocked(completarIngreso).mockRejectedValue(new TypeError('Network request failed'));
    await render(<ThemeProvider><FormularioIngreso onGuardado={() => {}} onCancelar={() => {}} /></ThemeProvider>);
    await fireEvent.changeText(screen.getByTestId('ingreso-form-monto-input'), '100');
    await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
    await waitFor(() => expect(screen.getByTestId('ingreso-form-completar')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('ingreso-form-completar'));
    await waitFor(() => expect(screen.getByText('No pudimos confirmar si se guardó. Probá de nuevo.')).toBeTruthy());
    expect(screen.getByTestId('ingreso-form-completar')).toBeTruthy();
  });
});

describe('PantallaIngresos sin red (E1.100)', () => {
  const INGRESO = { id: 3, monto: '100.00', medio: null, fecha: '2026-09-01', origen: 'manual', clienteNombre: null, concepto: null, comprobanteId: null, comprobanteNro: null, presupuestoRef: null, falta: null, borrable: true } as Ingreso;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(listarIngresos).mockResolvedValue({ status: 'ok', ingresos: [INGRESO], total: '100.00' });
    jest.mocked(obtenerResumenIngresos).mockRejectedValue(new TypeError('Network request failed'));
  });

  it('el resumen que falla no voltea la lista', async () => {
    await render(<ThemeProvider><PantallaIngresos /></ThemeProvider>);
    await waitFor(() => expect(screen.getByTestId('ingresos-borrar-3')).toBeTruthy());
  });

  it('borrar: falla de red y después 404 cierra la pregunta sin error', async () => {
    jest.mocked(borrarIngreso).mockRejectedValueOnce(new TypeError('Network request failed')).mockResolvedValue({ status: 'no_encontrado' });
    await render(<ThemeProvider><PantallaIngresos /></ThemeProvider>);
    await waitFor(() => expect(screen.getByTestId('ingresos-borrar-3')).toBeTruthy());
    await act(async () => { fireEvent.press(screen.getByTestId('ingresos-borrar-3')); });
    await act(() => new Promise<void>((r) => setTimeout(r, ACOMODAR_MS + 50)));
    await act(async () => { fireEvent.press(screen.getByTestId('ingresos-borrar-3-si')); });
    expect(screen.getByTestId('ingresos-borrar-3-error')).toBeTruthy();
    await act(async () => { fireEvent.press(screen.getByTestId('ingresos-borrar-3-si')); });
    expect(borrarIngreso).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('ingresos-borrar-3-confirmar')).toBeNull();
    expect(screen.queryByTestId('ingresos-borrar-3-error')).toBeNull();
  });
});
