import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Partial mock: sólo la red — mismo arnés que `ClientesScreen.test.tsx`/`GastosScreen.test.tsx`. */
vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return {
    ...original,
    dictarPorChat: vi.fn(),
    listarIngresos: vi.fn(),
    obtenerResumenIngresos: vi.fn(),
    registrarIngreso: vi.fn(),
    borrarIngreso: vi.fn(),
  };
});

import { ApiError, borrarIngreso, listarIngresos, obtenerResumenIngresos, registrarIngreso, dictarPorChat, tomarPendiente, type Ingreso } from '@copiloto/core';

import { IngresosScreen } from './IngresosScreen';

const mockListar = vi.mocked(listarIngresos);
const mockResumen = vi.mocked(obtenerResumenIngresos);
const mockRegistrar = vi.mocked(registrarIngreso);

describe('IngresosScreen — SM-P19 mitad A (dock del pie: el dictado prellena la función, sin chat)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tomarPendiente();
    mockListar.mockResolvedValue({ status: 'ok', ingresos: [], total: '0.00' });
    mockResumen.mockResolvedValue({ status: 'ok', resumen: { periodo: '2026-09', total: '0.00', mesAnterior: null } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('escribir en el dock prellena el alta EN la función (dictado) — sin chat, sin onAbrirChat, sin guardar nada', async () => {
    vi.mocked(dictarPorChat).mockResolvedValue({ status: 'ok', resultado: { destino: 'ingreso', propuesta: { monto: '1500.00', clienteNombre: 'Panadería', medio: null, concepto: 'venta de pan dulce', fecha: '' } } } as never);
    render(<IngresosScreen />);
    await screen.findByTestId('ingresos-nuevo');

    const campo = screen.getByPlaceholderText('Contale un cobro al copiloto…');
    fireEvent.change(campo, { target: { value: 'venta de pan dulce' } });
    fireEvent.keyDown(campo, { key: 'Enter' });

    expect(await screen.findByTestId('ingreso-concepto')).toHaveValue('venta de pan dulce');
    expect(dictarPorChat).toHaveBeenCalledWith(expect.objectContaining({ destino: 'ingreso', texto: 'venta de pan dulce' }), expect.anything());
    expect(tomarPendiente()).toBeFalsy();
    expect(mockRegistrar).not.toHaveBeenCalled();
  });

  it('el dictado NO depende del chat: sin onAbrirChat (chat sin hidratar) el dock está montado y no aparece CHAT_NO_LISTO', async () => {
    render(<IngresosScreen />);
    await screen.findByTestId('ingresos-nuevo');

    expect(screen.getByTestId('dock-funcion')).toBeInTheDocument();
    expect(screen.queryByText(/chat todavía no está listo/i)).not.toBeInTheDocument();
  });

  it('dictado sin card (respuesta sin sentido): avisa en el dock y NO abre un alta vacía', async () => {
    vi.mocked(dictarPorChat).mockResolvedValue({ status: 'sin_propuesta', motivo: 'respuesta_sin_card' } as never);
    render(<IngresosScreen />);
    await screen.findByTestId('ingresos-nuevo');

    const campo = screen.getByPlaceholderText('Contale un cobro al copiloto…');
    fireEvent.change(campo, { target: { value: 'mmm' } });
    fireEvent.keyDown(campo, { key: 'Enter' });

    expect(await screen.findByText(/No alcancé a armar/)).toBeInTheDocument();
    expect(screen.queryByTestId('ingreso-concepto')).not.toBeInTheDocument();
  });
  it('el campo del dock se puede escribir: no está deshabilitado y tocarlo NO redirige', async () => {
    const onAbrirChat = vi.fn();
    render(<IngresosScreen onAbrirChat={onAbrirChat} />);
    await screen.findByTestId('ingresos-nuevo');

    const campo = screen.getByPlaceholderText('Contale un cobro al copiloto…');
    expect(campo).not.toBeDisabled();
    fireEvent.focus(campo);
    fireEvent.click(campo);

    expect(onAbrirChat).not.toHaveBeenCalled();
  });

  it('«Anotar que me pagaron» sigue abriendo el alta EN BLANCO — el dock no le pisa el flujo manual', async () => {
    render(<IngresosScreen onAbrirChat={vi.fn()} />);
    await screen.findByTestId('ingresos-nuevo');

    fireEvent.click(screen.getByTestId('ingresos-nuevo'));

    expect(await screen.findByTestId('ingreso-concepto')).toHaveValue('');
  });
});

/** E1.94: borrar son dos clics, y los botones de la pregunta se habilitan cuando se acomodó. */
async function preguntarBorrado(id: number) {
  await act(async () => { fireEvent.click(screen.getByTestId(`ingreso-${id}-borrar`)); });
  await waitFor(() => expect(screen.getByTestId(`ingreso-${id}-borrar-si`)).toBeEnabled(), { timeout: 3000 });
}

describe('IngresosScreen — «Cargar más» (E1.21a)', () => {
  const mockBorrar = vi.mocked(borrarIngreso);
  type Listado = Awaited<ReturnType<typeof listarIngresos>>;

  const fila = (id: number): Ingreso => ({
    id, monto: '1000.00', fecha: '2026-10-01', clienteNombre: `Cliente ${id}`, concepto: null, medio: null,
    origen: 'manual', comprobanteNro: null, borrable: true,
  }) as Ingreso;
  const pagina = (ids: number[], cursor?: string): Listado => ({
    status: 'ok', ingresos: ids.map(fila), total: '0.00', ...(cursor ? { cursor } : {}),
  });
  function retenida() {
    let ok: (v: Listado) => void = () => {};
    let mal: (e: unknown) => void = () => {};
    const promesa = new Promise<Listado>((a, b) => { ok = a; mal = b; });
    return {
      promesa,
      ok: async (v: Listado) => { await act(async () => { ok(v); }); },
      mal: async (e: unknown) => { await act(async () => { mal(e); }); },
    };
  }
  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.click(screen.getByTestId(testID)); });
  };
  const filas = () => screen.getAllByTestId(/^ingreso-\d+$/).map((e) => e.getAttribute('data-testid'));
  async function empezar() {
    render(<IngresosScreen />, { wrapper: StrictMode });
    await screen.findByTestId('ingreso-1');
  }

  beforeEach(() => {
    vi.resetAllMocks();
    tomarPendiente();
    mockResumen.mockResolvedValue({ status: 'ok', resumen: { periodo: '2026-10', total: '0.00', mesAnterior: null } });
    mockBorrar.mockResolvedValue({ status: 'ok' } as never);
    mockListar.mockImplementation(async (params) => (params?.cursor === 'c1' ? pagina([3]) : pagina([1, 2], 'c1')));
  });

  it('(j) la página siguiente se agrega abajo, con el cursor de la propia lista, y el botón se va en la última', async () => {
    await empezar();
    await tocar('ingresos-cargar-mas');
    expect(mockListar).toHaveBeenLastCalledWith({ cursor: 'c1' });
    expect(filas()).toEqual(['ingreso-1', 'ingreso-2', 'ingreso-3']);
    expect(screen.queryByTestId('ingresos-cargar-mas')).toBeNull();
  });

  it('(k) si falla la segunda página, la primera sigue a la vista con el error', async () => {
    await empezar();
    mockListar.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await tocar('ingresos-cargar-mas');
    expect(filas()).toEqual(['ingreso-1', 'ingreso-2']);
    expect(screen.getByTestId('ingresos-cargar-mas-error')).toBeInTheDocument();
    expect(screen.getByTestId('ingresos-cargar-mas')).toBeEnabled();
  });

  it('(l) refrescar con una página en vuelo deja sólo la primera página nueva', async () => {
    await empezar();
    const vuelo = retenida();
    mockListar.mockReturnValueOnce(vuelo.promesa);
    await tocar('ingresos-cargar-mas');
    await tocar('ingresos-actualizar');
    await vuelo.ok(pagina([3]));
    expect(filas()).toEqual(['ingreso-1', 'ingreso-2']);
    expect(screen.getByTestId('ingresos-cargar-mas')).toBeEnabled();
  });

  it('(l2) una recarga vieja que contesta después de borrar no resucita lo borrado', async () => {
    await empezar();
    const vieja = retenida();
    mockListar.mockReturnValueOnce(vieja.promesa);
    await tocar('ingresos-actualizar');
    mockListar.mockResolvedValue(pagina([2]));
    await preguntarBorrado(1);
    await tocar('ingreso-1-borrar-si');
    await vieja.ok(pagina([1, 2], 'c1'));
    expect(filas()).toEqual(['ingreso-2']);
    expect(screen.queryByTestId('ingresos-cargar-mas')).toBeNull();
  });

  it('una recarga vieja que falla después de otra más nueva no la tapa con el error', async () => {
    await empezar();
    const vieja = retenida();
    mockListar.mockReturnValueOnce(vieja.promesa);
    await tocar('ingresos-actualizar');
    await preguntarBorrado(1);
    await tocar('ingreso-1-borrar-si');
    await vieja.mal(new TypeError('Failed to fetch'));
    expect(screen.getByTestId('ingreso-2')).toBeInTheDocument();
    expect(screen.queryByTestId('ingresos-error-carga')).toBeNull();
  });

  it('(m) con un servidor sin `cursor` no hay botón', async () => {
    mockListar.mockResolvedValue(pagina([1, 2]));
    await empezar();
    expect(screen.queryByTestId('ingresos-cargar-mas')).toBeNull();
  });

  it('con el cursor roto relee desde el principio, en silencio', async () => {
    await empezar();
    mockListar.mockRejectedValueOnce(new ApiError(400, 'cursor inválido: pedí la lista de nuevo desde el principio'));
    const antes = mockListar.mock.calls.length;
    await tocar('ingresos-cargar-mas');
    expect(mockListar).toHaveBeenCalledTimes(antes + 2);
    expect(mockListar.mock.calls.at(-1)?.[0]?.cursor).toBeUndefined();
    expect(filas()).toEqual(['ingreso-1', 'ingreso-2']);
    expect(screen.queryByTestId('ingresos-cargar-mas-error')).toBeNull();
    expect(screen.queryByTestId('ingresos-cargando')).toBeNull();
  });
});

describe('E1.83 · una recarga que falla no borra lo que se está cargando', () => {
  type Listado = Awaited<ReturnType<typeof listarIngresos>>;
  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.click(screen.getByTestId(testID)); });
  };
  const escribir = (value: string) => fireEvent.change(screen.getByTestId('ingreso-monto'), { target: { value } });
  const dictarCobro = async () => {
    vi.mocked(dictarPorChat).mockResolvedValue({ status: 'ok', resultado: { destino: 'ingreso', propuesta: { monto: '1500.00', clienteNombre: null, medio: null, concepto: 'pan', fecha: '' } } } as never);
    const campo = screen.getByPlaceholderText('Contale un cobro al copiloto…');
    fireEvent.change(campo, { target: { value: 'pan' } });
    await act(async () => { fireEvent.keyDown(campo, { key: 'Enter' }); });
  };
  const FALLAS = [
    ['rechazo', () => mockListar.mockRejectedValue(new ApiError(500, 'x')), 'ingresos-error-carga'],
    ['no disponible', () => mockListar.mockResolvedValue({ status: 'no_disponible' }), 'ingresos-no-disponible'],
  ] as const;

  beforeEach(() => {
    vi.resetAllMocks();
    tomarPendiente();
    mockListar.mockResolvedValue({ status: 'ok', ingresos: [], total: '0.00' });
    mockResumen.mockResolvedValue({ status: 'ok', resumen: { periodo: '2026-10', total: '0.00', mesAnterior: null } });
  });

  async function empezar() {
    render(<IngresosScreen />, { wrapper: StrictMode });
    await screen.findByTestId('ingresos-nuevo');
  }

  it.each(FALLAS)('%s: el formulario sigue con lo escrito y al volver se ve el error', async (_caso, fallar, testID) => {
    await empezar();
    await tocar('ingresos-nuevo');
    escribir('20');
    fallar();
    await tocar('ingresos-actualizar');
    expect(screen.getByTestId('ingreso-monto')).toHaveValue('20');
    expect(screen.queryByTestId(testID)).toBeNull();
    await tocar('ingreso-cancelar');
    expect(screen.getByTestId(testID)).toBeInTheDocument();
    if (testID === 'ingresos-error-carga') expect(screen.getByText('Reintentar')).toBeInTheDocument();
  });

  it('una carga en vuelo al abrir el formulario que falla no lo saca', async () => {
    await empezar();
    let fallar: () => void = () => {};
    mockListar.mockReturnValueOnce(new Promise<Listado>((_ok, mal) => { fallar = () => mal(new ApiError(500, 'x')); }));
    await tocar('ingresos-actualizar');
    await tocar('ingresos-nuevo');
    escribir('20');
    await act(async () => { fallar(); });
    expect(screen.getByTestId('ingreso-monto')).toHaveValue('20');
  });

  it('dictar con la lista en error muestra el formulario', async () => {
    mockListar.mockRejectedValue(new ApiError(500, 'x'));
    render(<IngresosScreen />);
    await screen.findByTestId('ingresos-error-carga');
    await dictarCobro();
    expect(await screen.findByTestId('ingreso-concepto')).toHaveValue('pan');
  });

  it('dictar con la primera carga en vuelo muestra el formulario', async () => {
    mockListar.mockReturnValue(new Promise<Listado>(() => {}));
    render(<IngresosScreen />);
    await dictarCobro();
    expect(await screen.findByTestId('ingreso-concepto')).toHaveValue('pan');
    expect(screen.queryByTestId('ingresos-cargando')).toBeNull();
  });
});

describe('IngresosScreen — borrar pregunta antes (E1.94)', () => {
  const mockBorrar = vi.mocked(borrarIngreso);
  type Listado = Awaited<ReturnType<typeof listarIngresos>>;
  const fila = (id: number, monto: string | null = '85000.00'): Ingreso => ({
    id, monto, fecha: '2026-10-01', clienteNombre: `Cliente ${id}`, concepto: null, medio: null,
    origen: 'manual', comprobanteNro: null, borrable: true,
  }) as Ingreso;
  const pagina = (...ingresos: Ingreso[]): Listado => ({ status: 'ok', ingresos, total: '0.00' });
  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.click(screen.getByTestId(testID)); });
  };
  const id = (testID: string) => screen.queryByTestId(testID);
  const sinRed = () => new TypeError('Failed to fetch');

  beforeEach(() => {
    vi.resetAllMocks();
    tomarPendiente();
    mockResumen.mockResolvedValue({ status: 'ok', resumen: { periodo: '2026-10', total: '0.00', mesAnterior: null } });
    mockBorrar.mockResolvedValue({ status: 'ok' });
    mockListar.mockResolvedValue(pagina(fila(1), fila(3, null)));
  });

  async function montada() {
    render(<IngresosScreen />, { wrapper: StrictMode });
    await screen.findByTestId('ingreso-1');
  }

  it('un clic en «Borrar» no borra: pregunta, con el monto', async () => {
    await montada();
    await tocar('ingreso-1-borrar');
    expect(screen.getByTestId('ingreso-1-borrar-confirmar')).toHaveTextContent(
      '¿Borramos este ingreso de $85.000,00? No se puede deshacer.',
    );
    expect(mockBorrar).not.toHaveBeenCalled();
  });

  it('un doble clic no borra: los botones esperan y «Borrar» ya no responde', async () => {
    await montada();
    await tocar('ingreso-1-borrar');
    await tocar('ingreso-1-borrar');
    await tocar('ingreso-1-borrar-si');
    expect(screen.getByTestId('ingreso-1-borrar')).toBeDisabled();
    expect(screen.getByTestId('ingreso-1-borrar-si')).toBeDisabled();
    expect(screen.getByTestId('ingreso-1-borrar-no')).toBeDisabled();
    expect(mockBorrar).not.toHaveBeenCalled();
  });

  it('«No» cierra la pregunta sin borrar', async () => {
    await montada();
    await preguntarBorrado(1);
    await tocar('ingreso-1-borrar-no');
    expect(id('ingreso-1-borrar-confirmar')).toBeNull();
    expect(mockBorrar).not.toHaveBeenCalled();
  });

  it('una sola pregunta a la vez, y sin monto no inventa uno', async () => {
    await montada();
    await preguntarBorrado(1);
    await tocar('ingreso-3-borrar');
    expect(id('ingreso-1-borrar-confirmar')).toBeNull();
    expect(screen.getByTestId('ingreso-3-borrar-confirmar')).toHaveTextContent('¿Borramos este ingreso? No se puede');
  });

  it('dos clics en «Sí, borrar» borran una vez, y con el borrado en marcha nada más responde', async () => {
    let contestar: () => void = () => {};
    mockBorrar.mockImplementation(() => new Promise((ok) => { contestar = () => ok({ status: 'ok' }); }));
    await montada();
    await preguntarBorrado(1);
    const si = screen.getByTestId('ingreso-1-borrar-si');
    await act(async () => { fireEvent.click(si); fireEvent.click(si); });
    expect(mockBorrar).toHaveBeenCalledTimes(1);
    expect(si).toBeDisabled();
    await tocar('ingreso-3-borrar');
    expect(id('ingreso-3-borrar-confirmar')).toBeNull();
    mockListar.mockResolvedValue(pagina(fila(3)));
    await act(async () => { contestar(); });
    expect(id('ingreso-1')).toBeNull();
  });

  it('si ya estaba borrado, se cierra y se relee, sin error', async () => {
    mockBorrar.mockResolvedValue({ status: 'no_encontrado' });
    await montada();
    await preguntarBorrado(1);
    mockListar.mockResolvedValue(pagina(fila(3)));
    await tocar('ingreso-1-borrar-si');
    expect(id('ingreso-1')).toBeNull();
    expect(id('ingreso-1-borrar-error')).toBeNull();
  });

  it('sin red avisa que no se sabe, deja la pregunta y se puede reintentar', async () => {
    mockBorrar.mockRejectedValueOnce(sinRed());
    await montada();
    await preguntarBorrado(1);
    await tocar('ingreso-1-borrar-si');
    expect(screen.getByTestId('ingreso-1-borrar-error')).toHaveTextContent('No pudimos confirmar si se borró. Probá de nuevo.');
    mockListar.mockResolvedValue(pagina(fila(3)));
    await tocar('ingreso-1-borrar-si');
    expect(mockBorrar).toHaveBeenCalledTimes(2);
    expect(id('ingreso-1')).toBeNull();
    expect(id('ingreso-1-borrar-error')).toBeNull();
  });

  it.each([
    ['rechazada', () => mockListar.mockRejectedValue(new ApiError(500, 'x'))],
    ['no disponible', () => mockListar.mockResolvedValue({ status: 'no_disponible' })],
  ])('incierto y la relectura %s: quedan la lista y el aviso', async (_caso, romper) => {
    mockBorrar.mockRejectedValue(sinRed());
    await montada();
    await preguntarBorrado(1);
    const antes = mockListar.mock.calls.length;
    romper();
    await tocar('ingreso-1-borrar-si');
    expect(mockListar.mock.calls.length).toBe(antes + 1);
    expect(screen.getByTestId('ingreso-1')).toBeInTheDocument();
    expect(screen.getByTestId('ingreso-1-borrar-error')).toBeInTheDocument();
    expect(id('ingresos-error-carga')).toBeNull();
    expect(id('ingresos-no-disponible')).toBeNull();
  });

  it('incierto y la fila ya no está al releer: el aviso se ve igual', async () => {
    mockBorrar.mockRejectedValue(sinRed());
    await montada();
    await preguntarBorrado(1);
    mockListar.mockResolvedValue(pagina());
    await tocar('ingreso-1-borrar-si');
    expect(id('ingreso-1')).toBeNull();
    expect(screen.getByTestId('ingreso-1-borrar-error')).toHaveTextContent('No pudimos confirmar');
  });

  it.each([
    ['un rechazo con motivo', () => mockBorrar.mockRejectedValue(new ApiError(409, 'x', 'Ese cobro está en uso.')), 'Ese cobro está en uso.'],
    ['la ruta que no está', () => mockBorrar.mockResolvedValue({ status: 'no_disponible' }), 'Todavía no se puede borrar ingresos en tu copiloto.'],
  ])('%s: lo dice en la fila y no relee', async (_caso, preparar, texto) => {
    preparar();
    await montada();
    await preguntarBorrado(1);
    const antes = mockListar.mock.calls.length;
    await tocar('ingreso-1-borrar-si');
    expect(screen.getByTestId('ingreso-1-borrar-error')).toHaveTextContent(texto);
    expect(mockListar.mock.calls.length).toBe(antes);
  });

  it('anotar otro y volver deja la pregunta como estaba', async () => {
    await montada();
    await preguntarBorrado(1);
    await tocar('ingresos-nuevo');
    await tocar('ingreso-cancelar');
    expect(screen.getByTestId('ingreso-1-borrar-confirmar')).toBeInTheDocument();
    expect(mockBorrar).not.toHaveBeenCalled();
  });
});

describe('IngresosScreen — el período es un mes (E1.128)', () => {
  it('dice «Diciembre», no «1 dic»', async () => {
    mockListar.mockResolvedValue({ status: 'ok', ingresos: [], total: '0.00' });
    mockResumen.mockResolvedValue({ status: 'ok', resumen: { periodo: '2026-12', total: '0.00', mesAnterior: null } });
    render(<IngresosScreen />);
    expect(await screen.findByText('Diciembre')).toBeTruthy();
  });
});
