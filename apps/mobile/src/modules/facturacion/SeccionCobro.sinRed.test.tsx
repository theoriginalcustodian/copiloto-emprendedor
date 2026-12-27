jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, listarCobros: jest.fn() };
});

import { render, screen, waitFor } from '@testing-library/react-native';

import { listarCobros } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { SeccionCobro } from './SeccionCobro';

describe('SeccionCobro sin red (E1.100)', () => {
  it('no se queda «Consultando…»: dice que no pudo consultar', async () => {
    (listarCobros as jest.Mock).mockRejectedValue(new TypeError('Network request failed'));
    await render(
      <ThemeProvider>
        <SeccionCobro comprobanteId={9} cobrable />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByText('No pudimos consultar si esta factura está cobrada.')).toBeTruthy());
  });
});
