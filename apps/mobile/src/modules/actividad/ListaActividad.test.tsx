import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { ApiError, type ActividadItem, type ActividadResult } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { ListaActividad, type FuenteActividad } from './ListaActividad';

/**
 * `ListaActividad` es el componente REUSABLE del feed. Estos tests lo ejercitan **standalone** (sin
 * `PantallaRecientes`), que es el punto: prueban que la fuente y el `testIDBase` parametrizan de
 * verdad, no que "recientes" siga andando (eso lo cubre `PantallaRecientes.test.tsx`, la
 * characterization suite de la extracción).
 *
 * La fuente es un spy plano — el componente NO llama a `listarActividad` directo, recibe `fuente`. Así
 * el listado por función (`funcion=gastos`) es el MISMO componente con otra fuente, y eso es lo que
 * acá se verifica.
 */

function item(over: Partial<ActividadItem> = {}): ActividadItem {
  return {
    id: 'factura:42',
    tipo: 'factura',
    fecha: '2026-07-22T14:30:00Z',
    titulo: 'Factura B 0001-00000042',
    detalle: 'Panadería Los Tilos',
    monto: '136000.00',
    signo: 'entra',
    ...over,
  };
}

function montar(props: Partial<React.ComponentProps<typeof ListaActividad>> & { fuente: FuenteActividad }) {
  return render(
    <ThemeProvider>
      <ListaActividad testIDBase="feed" {...props} />
    </ThemeProvider>,
  );
}

describe('ListaActividad', () => {
  it('pide la primera página con {limit} y SIN cursor', async () => {
    const fuente = jest.fn<Promise<ActividadResult>, [{ limit: number; cursor?: string | null }]>(
      async () => ({ status: 'ok', items: [item()], cursor: null }),
    );

    await montar({ fuente });

    await waitFor(() => expect(screen.getByTestId('feed-lista')).toBeTruthy());
    expect(fuente).toHaveBeenCalledWith({ limit: 20 });
  });

  it('🔴 el testIDBase namespacea los testID — dos listas en la misma pantalla no colisionan', async () => {
    // CONTROL de la parametrización: el mismo componente montado con otra base produce otros testID.
    // Sin esto, recientes-global y recientes-por-función se pisarían el `-lista`.
    const fuente: FuenteActividad = async () => ({ status: 'ok', items: [item()], cursor: null });

    await montar({ fuente, testIDBase: 'recientes-gastos' });

    await waitFor(() => expect(screen.getByTestId('recientes-gastos-lista')).toBeTruthy());
    expect(screen.queryByTestId('feed-lista')).toBeNull();
  });

  it('🔴 el scroll infinito manda el cursor OPACO tal cual vino', async () => {
    const cursorDelServidor = '2026-07-22T14:30:00Z|factura:42';
    const fuente = jest
      .fn<Promise<ActividadResult>, [{ limit: number; cursor?: string | null }]>()
      .mockResolvedValueOnce({ status: 'ok', items: [item()], cursor: cursorDelServidor })
      .mockResolvedValueOnce({ status: 'ok', items: [item({ id: 'gasto:9' })], cursor: null });

    await montar({ fuente });
    await waitFor(() => expect(screen.getByTestId('feed-lista')).toBeTruthy());

    await act(async () => {
      fireEvent(screen.getByTestId('feed-lista'), 'onEndReached');
    });

    expect(fuente).toHaveBeenLastCalledWith({ limit: 20, cursor: cursorDelServidor });
    await waitFor(() => expect(screen.getByTestId('actividad-gasto:9-titulo')).toBeTruthy());
    // La página anterior sigue: se concatena, no se reemplaza.
    expect(screen.getByTestId('actividad-factura:42-titulo')).toBeTruthy();
  });

  it('con `cursor: null` NO pide más — el final lo dice el cursor, no el largo de la página', async () => {
    const fuente = jest.fn<Promise<ActividadResult>, [{ limit: number; cursor?: string | null }]>(
      async () => ({ status: 'ok', items: [item()], cursor: null }),
    );

    await montar({ fuente });
    await waitFor(() => expect(screen.getByTestId('feed-lista')).toBeTruthy());

    await act(async () => {
      fireEvent(screen.getByTestId('feed-lista'), 'onEndReached');
    });

    expect(fuente).toHaveBeenCalledTimes(1);
  });

  it('no_disponible muestra el aviso con «Probar de nuevo», no explota', async () => {
    const fuente: FuenteActividad = async () => ({ status: 'no_disponible' });

    await montar({ fuente });

    await waitFor(() => expect(screen.getByTestId('feed-no-disponible')).toBeTruthy());
    expect(screen.getByTestId('feed-no-disponible')).toHaveTextContent('No pudimos cargar tu actividad.');
    expect(screen.getByTestId('feed-no-disponible-reintentar')).toBeTruthy();
  });

  it('sin items muestra el vacío PARAMETRIZADO, nunca datos de nadie', async () => {
    const fuente: FuenteActividad = async () => ({ status: 'ok', items: [], cursor: null });

    await montar({ fuente, textoVacio: 'Todavía no hay gastos.' });

    await waitFor(() => expect(screen.getByTestId('feed-vacio')).toBeTruthy());
    expect(screen.getByTestId('feed-vacio')).toHaveTextContent('Todavía no hay gastos.');
  });
});

describe('ListaActividad · E1.33b', () => {
  type Fuente = jest.Mock<Promise<ActividadResult>, [{ limit: number; cursor?: string | null }]>;
  const nuevaFuente = (): Fuente => jest.fn<Promise<ActividadResult>, [{ limit: number; cursor?: string | null }]>();
  const ok = (id: string, cursor: string | null): ActividadResult => ({ status: 'ok', items: [item({ id })], cursor });
  const fila = (id: string) => screen.queryByTestId(`actividad-${id}-titulo`);

  function diferida() {
    let resolver: (r: ActividadResult) => void = () => {};
    const promesa = new Promise<ActividadResult>((r) => { resolver = r; });
    return { promesa, resolver };
  }

  async function alFinal(veces = 1) {
    await act(async () => {
      for (let i = 0; i < veces; i += 1) fireEvent(screen.getByTestId('feed-lista'), 'onEndReached');
    });
  }

  async function refrescar() {
    await act(async () => { screen.getByTestId('feed-lista').props.refreshControl.props.onRefresh(); });
  }

  async function conPrimera(fuente: Fuente) {
    await montar({ fuente });
    await screen.findByTestId('feed-lista');
  }

  it.each([
    ['no_disponible', () => ({ status: 'no_disponible' }) as ActividadResult],
    ['una excepción', (): ActividadResult => { throw new Error('sin red'); }],
  ])('(c) la página siguiente con %s: quedan las filas, sale el aviso y el toque usa el mismo cursor', async (_caso, fallo) => {
    const fuente = nuevaFuente()
      .mockResolvedValueOnce(ok('gasto:1', 'c1'))
      .mockImplementationOnce(async () => fallo())
      .mockResolvedValueOnce(ok('gasto:2', null));
    await conPrimera(fuente);

    await alFinal();

    expect(await screen.findByTestId('feed-cargar-mas-error')).toBeTruthy();
    expect(fila('gasto:1')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('feed-cargar-mas'));

    await waitFor(() => expect(fila('gasto:2')).toBeTruthy());
    expect(fuente).toHaveBeenLastCalledWith({ limit: 20, cursor: 'c1' });
    expect(screen.queryByTestId('feed-cargar-mas')).toBeNull();
  });

  it('(d) con el aviso a la vista, llegar al final no pide nada', async () => {
    const fuente = nuevaFuente()
      .mockResolvedValueOnce(ok('gasto:1', 'c1'))
      .mockResolvedValue({ status: 'no_disponible' });
    await conPrimera(fuente);
    await alFinal();
    await screen.findByTestId('feed-cargar-mas-error');

    await alFinal();
    await alFinal();
    await alFinal();

    expect(fuente).toHaveBeenCalledTimes(2);
  });

  it('(e) dos llegadas al final en el mismo instante son un pedido', async () => {
    const fuente = nuevaFuente().mockResolvedValueOnce(ok('gasto:1', 'c1')).mockReturnValue(new Promise(() => {}));
    await conPrimera(fuente);

    await alFinal(2);

    expect(fuente).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('feed-cargando-mas')).toBeTruthy();
  });

  it('(f) refrescar con una página en vuelo que contesta tarde: quedan sólo las filas nuevas', async () => {
    const tarde = diferida();
    const fuente = nuevaFuente()
      .mockResolvedValueOnce(ok('gasto:1', 'c1'))
      .mockReturnValueOnce(tarde.promesa)
      .mockResolvedValueOnce(ok('gasto:nuevo', 'n1'))
      .mockResolvedValueOnce(ok('gasto:sig', null));
    await conPrimera(fuente);
    await alFinal();

    await refrescar();
    await act(async () => { tarde.resolver(ok('gasto:viejo', 'v1')); });

    expect(fila('gasto:nuevo')).toBeTruthy();
    expect(fila('gasto:viejo')).toBeNull();
    expect(fila('gasto:1')).toBeNull();
    await alFinal();
    expect(fuente).toHaveBeenLastCalledWith({ limit: 20, cursor: 'n1' });
  });

  it('(f2) dos refrescos y el primero contesta último: quedan las filas del segundo', async () => {
    const primero = diferida();
    const fuente = nuevaFuente()
      .mockResolvedValueOnce(ok('gasto:1', 'c1'))
      .mockReturnValueOnce(primero.promesa)
      .mockResolvedValueOnce(ok('gasto:segundo', null));
    await conPrimera(fuente);

    await refrescar();
    await refrescar();
    await act(async () => { primero.resolver(ok('gasto:primero', 'p1')); });

    expect(fila('gasto:segundo')).toBeTruthy();
    expect(fila('gasto:primero')).toBeNull();
  });

  it('(f3) cursor vencido: se va la lista y se relee una sola vez desde el principio', async () => {
    const relectura = diferida();
    const fuente = nuevaFuente()
      .mockResolvedValueOnce(ok('gasto:1', 'c1'))
      .mockRejectedValueOnce(new ApiError(400, 'x'))
      .mockReturnValueOnce(relectura.promesa);
    await conPrimera(fuente);

    await alFinal();

    expect(screen.queryByTestId('feed-lista')).toBeNull();
    expect(screen.getByTestId('feed-cargando')).toBeTruthy();
    expect(fuente.mock.calls.slice(2)).toEqual([[{ limit: 20 }]]);

    await act(async () => { relectura.resolver(ok('gasto:fresco', null)); });
    expect(fila('gasto:fresco')).toBeTruthy();
  });

  it('(g) sin más páginas no hay pie', async () => {
    await conPrimera(nuevaFuente().mockResolvedValue(ok('gasto:1', null)));

    expect(screen.queryByTestId('feed-cargar-mas')).toBeNull();
    expect(screen.queryByTestId('feed-cargando-mas')).toBeNull();
  });

  it('(h) la primera página se pide una sola vez al montar', async () => {
    const fuente = nuevaFuente().mockResolvedValueOnce(ok('gasto:1', 'c1')).mockReturnValue(new Promise(() => {}));

    await conPrimera(fuente);
    await act(async () => {});

    expect(fuente).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no_disponible', (): ActividadResult => ({ status: 'no_disponible' }), 'feed-no-disponible'],
    ['una excepción', (): ActividadResult => { throw new Error('sin red'); }, 'feed-error'],
  ])('(a) la primera página con %s: reintentar trae las filas', async (_caso, fallo, testID) => {
    const fuente = nuevaFuente().mockImplementationOnce(async () => fallo()).mockResolvedValue(ok('gasto:1', null));
    await montar({ fuente });
    await screen.findByTestId(testID);

    await fireEvent.press(screen.getByTestId(`${testID}-reintentar`));

    await waitFor(() => expect(fila('gasto:1')).toBeTruthy());
  });
});
