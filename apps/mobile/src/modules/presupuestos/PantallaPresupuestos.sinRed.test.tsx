jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, listarPresupuestos: jest.fn(), obtenerPresupuesto: jest.fn() };
});
jest.mock('expo-file-system/legacy', () => ({ deleteAsync: jest.fn().mockResolvedValue(undefined) }));
const mockVoz = { fase: 'inactivo' as const, niveles: [] as number[], iniciar: jest.fn(), pausar: jest.fn(), reanudar: jest.fn(), detener: jest.fn(), descartar: jest.fn(), tomar: jest.fn() };
jest.mock('../chat/useVozComando', () => ({ useVozComando: () => mockVoz }));

import { render, screen, waitFor } from '@testing-library/react-native';

import { listarPresupuestos, obtenerPresupuesto, type Presupuesto } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { DetallePresupuesto } from './DetallePresupuesto';
import { PantallaPresupuestos } from './PantallaPresupuestos';

const sinRed = () => new TypeError('Network request failed');

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(listarPresupuestos).mockResolvedValue({ status: 'ok', presupuestos: [] });
  jest.mocked(obtenerPresupuesto).mockRejectedValue(sinRed());
});

describe('Presupuestos sin red (E1.100)', () => {
  it('abrir por id sin red no deja una promesa sin atrapar', async () => {
    await render(<ThemeProvider><PantallaPresupuestos onFacturar={jest.fn()} presupuestoIdInicial={12} /></ThemeProvider>);
    await waitFor(() => expect(obtenerPresupuesto).toHaveBeenCalledWith(12));
    await waitFor(() => expect(screen.getByTestId('presupuestos-nuevo')).toBeTruthy());
  });

  it('el detalle sin red deja lo que trajo la card', async () => {
    await render(<ThemeProvider><DetallePresupuesto presupuesto={{ id: 12, numero: 8, fecha: '2026-07-21T22:14:03Z', concepto: 'Obra', receptor: { nombre: 'Juan', docTipo: 96, docNro: '1', condicionIva: 5, domicilio: '', contacto: '' }, items: [], cantidadItems: 2, total: '45000.00', moneda: 'ARS', docLink: null, docId: null, sheetFila: null, reemplazaA: null, reemplazadoPor: null } as unknown as Presupuesto} onCerrar={jest.fn()} onFacturar={jest.fn()} onCorregir={jest.fn()} /></ThemeProvider>);
    await waitFor(() => expect(obtenerPresupuesto).toHaveBeenCalledWith(12));
    await waitFor(() => expect(screen.getAllByText(/Obra/).length).toBeGreaterThan(0));
    expect(await screen.findByTestId('detalle-presupuesto-items-error')).toHaveTextContent('No pudimos traer los ítems de este presupuesto.');
  });
});
