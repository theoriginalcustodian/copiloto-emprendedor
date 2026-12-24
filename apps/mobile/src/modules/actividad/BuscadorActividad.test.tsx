import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Text } from 'react-native';

/** Partial mock: sólo la red. `formatearImporte` REAL — la fila de resultado muestra plata. */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, listarActividad: jest.fn() };
});

import { ApiError, listarActividad, type ActividadItem } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { BuscadorActividad } from './BuscadorActividad';

const mockBuscar = listarActividad as jest.MockedFunction<typeof listarActividad>;

function item(over: Partial<ActividadItem> = {}): ActividadItem {
  return {
    id: 'gasto:8',
    tipo: 'gasto',
    fecha: '2026-07-22T14:00:00Z',
    titulo: 'Nafta YPF',
    detalle: 'combustible · efectivo',
    monto: '8500.00',
    signo: 'sale',
    ...over,
  };
}

function montar(props: Partial<React.ComponentProps<typeof BuscadorActividad>> = {}) {
  return render(
    <ThemeProvider>
      <BuscadorActividad funcion="gastos" testIDBase="busq" {...props}>
        <Text testID="lista-rica">lista rica del glass</Text>
      </BuscadorActividad>
    </ThemeProvider>,
  );
}

async function tipear(texto: string) {
  await act(async () => {
    fireEvent.changeText(screen.getByTestId('busq-input'), texto);
  });
}

describe('BuscadorActividad', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    mockBuscar.mockResolvedValue({ status: 'ok', items: [item()], cursor: null });
    // El mount no consulta el feed (no hay query todavía), así que los tests pueden sobreescribir el
    // mock ANTES de tipear y el override vale al momento del fetch.
    await montar();
  });

  it('sin query muestra la lista RICA y NO consulta el feed', async () => {
    expect(screen.getByTestId('lista-rica')).toBeTruthy();
    expect(mockBuscar).not.toHaveBeenCalled();
  });

  it('🔴 al buscar pega a `/actividad?funcion=X&q=` y muestra el card uniforme, no la lista rica', async () => {
    await tipearYEsperar('nafta', 'actividad-gasto:8-titulo');

    // Decisión C: la búsqueda va por el feed uniforme, con la función acotada.
    expect(mockBuscar).toHaveBeenLastCalledWith({ funcion: 'gastos', q: 'nafta', limit: 20 });
    expect(screen.getByTestId('actividad-gasto:8-titulo')).toHaveTextContent('Nafta YPF');
    expect(screen.getByTestId('actividad-gasto:8-monto')).toHaveTextContent('−$8.500,00');
    // Mientras hay query, la lista rica NO se muestra (el buscador la reemplaza, no la duplica).
    expect(screen.queryByTestId('lista-rica')).toBeNull();
  });

  it('sin resultados avisa honesto, sin datos de nadie', async () => {
    mockBuscar.mockResolvedValue({ status: 'ok', items: [], cursor: null });

    await tipearYEsperar('zzz', 'busq-vacio');
    expect(screen.getByTestId('busq-vacio')).toBeTruthy();
  });

  it('el feed no disponible degrada, no explota', async () => {
    mockBuscar.mockResolvedValue({ status: 'no_disponible' });

    await tipearYEsperar('nafta', 'busq-no-disponible');
    expect(screen.getByTestId('busq-no-disponible')).toBeTruthy();
  });

  it('si hay más de una página, pide refinar en vez de paginar', async () => {
    mockBuscar.mockResolvedValue({ status: 'ok', items: [item()], cursor: 'hay-mas' });

    await tipearYEsperar('n', 'busq-hay-mas');
    expect(screen.getByTestId('busq-hay-mas')).toBeTruthy();
  });

  it('borrar la query vuelve a la lista rica', async () => {
    await tipearYEsperar('nafta', 'actividad-gasto:8-titulo');

    await tipear('');
    await waitFor(() => expect(screen.getByTestId('lista-rica')).toBeTruthy(), { timeout: 2000 });
  });
});

describe('BuscadorActividad -- rótulo de la lista rica (`rotuloLista`)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockBuscar.mockResolvedValue({ status: 'ok', items: [item()], cursor: null });
  });

  it('sin la prop no hay rótulo: Gastos/Presupuestos/Facturación quedan como estaban', async () => {
    await montar();

    expect(screen.queryByTestId('busq-rotulo')).toBeNull();
    expect(screen.getByTestId('lista-rica')).toBeTruthy();
  });

  it('con la prop, el rótulo va ARRIBA de la lista rica mientras no hay query', async () => {
    await montar({ rotuloLista: 'Últimos' });

    expect(screen.getByTestId('busq-rotulo')).toHaveTextContent('Últimos');
    expect(screen.getByTestId('lista-rica')).toBeTruthy();
  });

  it('🔴 con query el rótulo desaparece con la lista rica: «Últimos» sobre resultados de búsqueda mentiría', async () => {
    await montar({ rotuloLista: 'Últimos' });

    await tipearYEsperar('nafta', 'actividad-gasto:8-titulo');

    expect(screen.queryByTestId('busq-rotulo')).toBeNull();
    expect(screen.queryByTestId('lista-rica')).toBeNull();
  });
});

/** Tipear + esperar (a través del debounce de 350 ms + el fetch) a que aparezca un testID. */
async function tipearYEsperar(texto: string, testIDEsperado: string) {
  await tipear(texto);
  await waitFor(() => expect(screen.getByTestId(testIDEsperado)).toBeTruthy(), { timeout: 2000 });
}

describe('BuscadorActividad -- no pudo buscar (E1.33a)', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    mockBuscar.mockResolvedValue({ status: 'ok', items: [item()], cursor: null });
    await montar();
  });

  it.each([
    ['busq-no-disponible', () => mockBuscar.mockResolvedValueOnce({ status: 'no_disponible' })],
    ['busq-error', () => mockBuscar.mockRejectedValueOnce(new ApiError(500, 'error'))],
  ])('%s: ofrece probar de nuevo y la segunda búsqueda muestra los resultados', async (testID, fallar) => {
    fallar();
    await tipearYEsperar('nafta', testID);

    expect(screen.getByTestId(testID)).toHaveTextContent('No pudimos buscar.');
    expect(screen.queryByText(/todavía no está disponible/)).toBeNull();
    await fireEvent.press(screen.getByTestId(`${testID}-reintentar`));

    await waitFor(() => expect(screen.getByTestId('actividad-gasto:8-titulo')).toBeTruthy());
    expect(screen.queryByTestId(testID)).toBeNull();
    expect(mockBuscar).toHaveBeenCalledTimes(2);
  });

  it('reintentar enseguida busca lo que está escrito AHORA, con un solo pedido', async () => {
    mockBuscar.mockResolvedValueOnce({ status: 'no_disponible' });
    await tipearYEsperar('ana', 'busq-no-disponible');

    await tipear('beto');
    await fireEvent.press(screen.getByTestId('busq-no-disponible-reintentar'));

    expect(mockBuscar).toHaveBeenCalledTimes(2);
    expect(mockBuscar).toHaveBeenLastCalledWith({ funcion: 'gastos', q: 'beto', limit: 20 });
    // Pasada la espera de tipeo, no sale un tercer pedido.
    await act(async () => new Promise((r) => setTimeout(r, 500)));
    expect(mockBuscar).toHaveBeenCalledTimes(2);
  });
});
