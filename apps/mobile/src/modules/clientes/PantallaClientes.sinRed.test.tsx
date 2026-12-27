jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, listarClientes: jest.fn(), obtenerCliente: jest.fn(), crearCliente: jest.fn() };
});
jest.mock('expo-file-system/legacy', () => ({ deleteAsync: jest.fn().mockResolvedValue(undefined) }));
const mockVoz = { fase: 'inactivo' as const, niveles: [] as number[], iniciar: jest.fn(), pausar: jest.fn(), reanudar: jest.fn(), detener: jest.fn(), descartar: jest.fn(), tomar: jest.fn() };
jest.mock('../chat/useVozComando', () => ({ useVozComando: () => mockVoz }));

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { listarClientes, obtenerCliente, crearCliente } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { PantallaClientes } from './PantallaClientes';

const sinRed = () => new TypeError('Network request failed');

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(listarClientes).mockResolvedValue({ status: 'ok', clientes: [], total: 0, agregadosEsteMes: 0 });
  jest.mocked(obtenerCliente).mockRejectedValue(sinRed());
  jest.mocked(crearCliente).mockResolvedValue({ status: 'duplicado', duplicado: { por: 'documento', dueno: { id: 7, nombre: 'Ana', docTipo: null, docNro: null, condicionIva: null, domicilio: null, email: null, telefono: null, notas: null, origen: 'derivado' as const, creadoEn: '2026-08-01T00:00:00Z' } } });
});

describe('PantallaClientes sin red (E1.100)', () => {
  it('abrir el que ya existía, sin red, deja el aviso para volver a tocar', async () => {
    await render(<ThemeProvider><PantallaClientes /></ThemeProvider>);
    await waitFor(() => expect(screen.getByTestId('clientes-nuevo')).toBeTruthy());
    await act(async () => { fireEvent.press(screen.getByTestId('clientes-nuevo')); });
    await act(async () => { fireEvent.changeText(screen.getByTestId('formulario-cliente-nombre-input'), 'Ana'); });
    await act(async () => { fireEvent.press(screen.getByTestId('formulario-cliente-guardar')); });
    await act(async () => { fireEvent.press(screen.getByTestId('clientes-duplicado-abrir')); });
    expect(obtenerCliente).toHaveBeenCalledWith(7);
    expect(screen.getByTestId('clientes-duplicado-abrir')).toBeTruthy();
  });

  it('abrir por id sin red no deja una promesa sin atrapar', async () => {
    await render(<ThemeProvider><PantallaClientes clienteIdInicial={7} /></ThemeProvider>);
    await waitFor(() => expect(obtenerCliente).toHaveBeenCalledWith(7));
    await waitFor(() => expect(screen.getByTestId('clientes-nuevo')).toBeTruthy());
  });
});
