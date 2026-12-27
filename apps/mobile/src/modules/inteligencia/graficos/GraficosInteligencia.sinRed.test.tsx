jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  const caer = jest.fn(async () => {
    throw new TypeError('Network request failed');
  });
  return { ...actual, leerGraficoCategorias: caer, leerGraficoMargenTrabajo: caer };
});

import { render, screen, waitFor } from '@testing-library/react-native';

import { ThemeProvider } from '../../../theme/ThemeProvider';
import { GraficosInteligencia } from './GraficosInteligencia';

describe('Gráficos sin red (E1.100)', () => {
  it('ninguna tarjeta se queda cargando', async () => {
    await render(
      <ThemeProvider>
        <GraficosInteligencia />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.queryAllByTestId(/-cargando$/)).toHaveLength(0));
  });
});
