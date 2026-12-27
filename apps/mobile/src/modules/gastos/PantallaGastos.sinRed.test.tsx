jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, listarGastos: jest.fn(), obtenerResumenGastos: jest.fn(), obtenerGasto: jest.fn() };
});
jest.mock('expo-file-system/legacy', () => ({ deleteAsync: jest.fn().mockResolvedValue(undefined) }));
const mockVoz = { fase: 'inactivo' as const, niveles: [] as number[], iniciar: jest.fn(), pausar: jest.fn(), reanudar: jest.fn(), detener: jest.fn(), descartar: jest.fn(), tomar: jest.fn() };
jest.mock('../chat/useVozComando', () => ({ useVozComando: () => mockVoz }));

import { render, screen, waitFor } from '@testing-library/react-native';

import { listarGastos, obtenerResumenGastos, obtenerGasto } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { PantallaGastos } from './PantallaGastos';

const sinRed = () => new TypeError('Network request failed');

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(listarGastos).mockResolvedValue({ status: 'ok', gastos: [{ id: 2, monto: '15000.50', montoSugerido: null, fecha: '2026-07-21', categoria: 'mercaderia', proveedor: 'Distribuidora Sur', medioPago: 'efectivo', descripcion: null, origen: 'manual' as const, creadoEn: '2026-07-22T01:41:08+00:00', imputacion: null }], total: 1 });
  jest.mocked(obtenerResumenGastos).mockRejectedValue(sinRed());
  jest.mocked(obtenerGasto).mockRejectedValue(sinRed());
});

describe('PantallaGastos sin red (E1.100)', () => {
  it('cae el resumen y la lista se ve igual', async () => {
    await render(<ThemeProvider><PantallaGastos /></ThemeProvider>);
    await waitFor(() => expect(screen.getByText(/Distribuidora Sur/)).toBeTruthy());
    expect(screen.queryByTestId('gastos-error')).toBeNull();
  });

  it('abrir por id sin red no deja una promesa sin atrapar', async () => {
    await render(<ThemeProvider><PantallaGastos gastoIdInicial={2} /></ThemeProvider>);
    await waitFor(() => expect(obtenerGasto).toHaveBeenCalledWith(2));
    await waitFor(() => expect(screen.getByText(/Distribuidora Sur/)).toBeTruthy());
  });
});
