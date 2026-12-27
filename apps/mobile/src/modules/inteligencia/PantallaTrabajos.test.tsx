/** `PantallaTrabajos`: sin red se puede probar de nuevo sin salir (E1.128). */
jest.mock('@copiloto/core', () => ({ ...jest.requireActual('@copiloto/core'), leerGraficoMargenTrabajo: jest.fn() }));

import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { leerGraficoMargenTrabajo } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { PantallaTrabajos } from './PantallaTrabajos';

const leer = jest.mocked(leerGraficoMargenTrabajo);

it('falla, se toca «Probar de nuevo» y la lista aparece', async () => {
  leer.mockRejectedValueOnce(new Error('sin red')).mockResolvedValue({
    status: 'ok', modo: 'lista', tipo: 'barras', sinIngreso: [],
    trabajos: [{ eslabon: 'comprobante', ref: 1, etiqueta: 'Factura #12', cobrado: '30.00', gastado: '10.00', margen: '20.00', gastosImputados: 1 }],
  });
  await render(
    <ThemeProvider>
      <PantallaTrabajos />
    </ThemeProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('trabajos-error')).toHaveTextContent('No pudimos cargar tus trabajos.'));
  await fireEvent.press(screen.getByTestId('trabajos-error-reintentar'));
  await waitFor(() => expect(screen.getByTestId('trabajos-lista')).toBeTruthy());
  expect(screen.queryByTestId('trabajos-error')).toBeNull();
  expect(leer).toHaveBeenCalledTimes(2);
});
