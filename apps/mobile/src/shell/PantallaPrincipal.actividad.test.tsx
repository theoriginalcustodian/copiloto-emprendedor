import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';

// Guardado para poder «volver a la pantalla» desde un test.
const mockFocos = new Set<() => void>();
const mockVolver = () => mockFocos.forEach((cb) => cb());
jest.mock('expo-router', () => {
  const { useEffect } = require('react');
  return {
    router: { push: jest.fn() },
    useFocusEffect: (cb: () => void) => {
      useEffect(() => {
        mockFocos.add(cb);
        const salir = cb() as unknown;
        return () => {
          mockFocos.delete(cb);
          if (typeof salir === 'function') salir();
        };
      }, [cb]);
    },
  };
});

jest.mock('../modules/auth/useSession', () => ({
  useSession: () => ({ me: { cliente_id: 'cli-principal-test', email: 'usuario@copiloto.test' } }),
}));

jest.mock('@copiloto/core', () => ({ ...jest.requireActual('@copiloto/core'), listarActividad: jest.fn() }));

import { listarActividad } from '@copiloto/core';

import { ThemeProvider } from '../theme/ThemeProvider';
import { PantallaPrincipal } from './PantallaPrincipal';

const envolver = () =>
  render(
    <ThemeProvider>
      <PantallaPrincipal />
    </ThemeProvider>,
  );

describe('PantallaPrincipal — no poder preguntar no es «no hay movimientos» (F32)', () => {
  it('sin red (`no_disponible`) lo dice, y «Probar de nuevo» vuelve a pedir', async () => {
    jest.mocked(listarActividad).mockReset().mockResolvedValue({ status: 'no_disponible' });
    await envolver();
    await waitFor(() => expect(screen.getByTestId('escritorio-actividad-fallo')).toHaveTextContent('No pudimos cargar tu actividad.'));
    expect(screen.queryByTestId('escritorio-actividad-vacia')).toBeNull();

    jest.mocked(listarActividad).mockResolvedValue({ status: 'ok', items: [], cursor: null });
    await fireEvent.press(within(screen.getByTestId('escritorio-actividad-fallo-fila')).getByText('Probar de nuevo'));
    await waitFor(() => expect(screen.getByTestId('escritorio-actividad-vacia')).toBeTruthy());
    expect(screen.queryByTestId('escritorio-actividad-fallo')).toBeNull();
  });

  it.each([
    ['sin red', () => jest.mocked(listarActividad).mockRejectedValue(new Error('sin red'))],
    ['no disponible', () => jest.mocked(listarActividad).mockResolvedValue({ status: 'no_disponible' })],
  ])('si falla la recarga (%s), la lista que se veía se queda y avisa', async (_, fallar) => {
    const item = { id: 'gasto:1', tipo: 'gasto', titulo: 'Nafta', subtitulo: null, monto: '10.00', fecha: '2026-11-05T10:00:00-03:00' };
    jest.mocked(listarActividad).mockReset().mockResolvedValue({ status: 'ok', items: [item as never], cursor: null });
    await envolver();
    await waitFor(() => expect(screen.getByText('Nafta')).toBeTruthy());

    fallar();
    await act(async () => void mockVolver());
    await waitFor(() => expect(screen.getByTestId('escritorio-actividad-fallo')).toBeTruthy());
    expect(screen.getByText('Nafta')).toBeTruthy();
  });

  it('una respuesta vieja no pisa la nueva', async () => {
    const item = (titulo: string) =>
      ({ id: `gasto:${titulo}`, tipo: 'gasto', titulo, subtitulo: null, monto: '10.00', fecha: '2026-11-05T10:00:00-03:00' }) as never;
    let contestarVieja!: () => void;
    jest
      .mocked(listarActividad)
      .mockReset()
      .mockReturnValueOnce(new Promise((r) => (contestarVieja = () => r({ status: 'ok', items: [item('Vieja')], cursor: null }))))
      .mockResolvedValue({ status: 'ok', items: [item('Nueva')], cursor: null });
    await envolver();
    await act(async () => void mockVolver());
    await waitFor(() => expect(screen.getByText('Nueva')).toBeTruthy());

    await act(async () => contestarVieja());
    expect(screen.getByText('Nueva')).toBeTruthy();
    expect(screen.queryByText('Vieja')).toBeNull();
  });

  it('si el pedido revienta, también lo dice', async () => {
    jest.mocked(listarActividad).mockReset().mockRejectedValue(new Error('500'));
    await envolver();
    await waitFor(() => expect(screen.getByTestId('escritorio-actividad-fallo')).toBeTruthy());
    expect(screen.queryByTestId('escritorio-actividad-vacia')).toBeNull();
  });
});
