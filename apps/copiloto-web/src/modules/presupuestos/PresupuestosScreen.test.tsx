import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Partial mock: sólo la red — mismo arnés que `ClientesScreen.test.tsx`/`GastosScreen.test.tsx`. */
vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return {
    ...original,
    dictarPorChat: vi.fn(),
    listarPresupuestos: vi.fn(),
    crearPresupuesto: vi.fn(),
    obtenerPresupuesto: vi.fn(),
    cambiarEstadoPresupuesto: vi.fn(),
    listarConceptos: vi.fn(async () => ({ status: 'ok' as const, conceptos: [] })),
  };
});

import { ApiError, cambiarEstadoPresupuesto, obtenerPresupuesto, crearPresupuesto, listarConceptos, listarPresupuestos, dictarPorChat, tomarPendiente, type Presupuesto } from '@copiloto/core';

import { PresupuestosScreen } from './PresupuestosScreen';

const mockListar = vi.mocked(listarPresupuestos);
const mockCrear = vi.mocked(crearPresupuesto);

describe('PresupuestosScreen — SM-P19 mitad A (dock del pie: el dictado prellena la función, sin chat)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tomarPendiente();
    mockListar.mockResolvedValue({ status: 'ok', presupuestos: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('escribir en el dock prellena el alta EN la función (dictado) — sin chat, sin onAbrirChat, sin guardar nada', async () => {
    vi.mocked(dictarPorChat).mockResolvedValue({ status: 'ok', resultado: { destino: 'presupuesto', propuesta: { concepto: 'reforma del local', receptor: { nombre: 'Juan', docTipo: 99, docNro: '0', contacto: '' }, items: [] } } } as never);
    render(<PresupuestosScreen onFacturar={vi.fn()} />);
    await screen.findByTestId('presupuestos-nuevo');

    const campo = screen.getByPlaceholderText('Pedile un presupuesto al copiloto…');
    fireEvent.change(campo, { target: { value: 'reforma del local' } });
    fireEvent.keyDown(campo, { key: 'Enter' });

    expect(await screen.findByTestId('presupuesto-concepto')).toHaveValue('reforma del local');
    expect(dictarPorChat).toHaveBeenCalledWith(expect.objectContaining({ destino: 'presupuesto', texto: 'reforma del local' }), expect.anything());
    expect(tomarPendiente()).toBeFalsy();
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('el dictado NO depende del chat: sin onAbrirChat (chat sin hidratar) el dock está montado y no aparece CHAT_NO_LISTO', async () => {
    render(<PresupuestosScreen onFacturar={vi.fn()} />);
    await screen.findByTestId('presupuestos-nuevo');

    expect(screen.getByTestId('dock-funcion')).toBeInTheDocument();
    expect(screen.queryByText(/chat todavía no está listo/i)).not.toBeInTheDocument();
  });

  it('dictado sin card (respuesta sin sentido): avisa en el dock y NO abre un alta vacía', async () => {
    vi.mocked(dictarPorChat).mockResolvedValue({ status: 'sin_propuesta', motivo: 'respuesta_sin_card' } as never);
    render(<PresupuestosScreen onFacturar={vi.fn()} />);
    await screen.findByTestId('presupuestos-nuevo');

    const campo = screen.getByPlaceholderText('Pedile un presupuesto al copiloto…');
    fireEvent.change(campo, { target: { value: 'mmm' } });
    fireEvent.keyDown(campo, { key: 'Enter' });

    expect(await screen.findByText(/No alcancé a armar/)).toBeInTheDocument();
    expect(screen.queryByTestId('presupuesto-concepto')).not.toBeInTheDocument();
  });
  it('el campo del dock se puede escribir: no está deshabilitado y tocarlo NO redirige', async () => {
    const onAbrirChat = vi.fn();
    render(<PresupuestosScreen onFacturar={vi.fn()} onAbrirChat={onAbrirChat} />);
    await screen.findByTestId('presupuestos-nuevo');

    const campo = screen.getByPlaceholderText('Pedile un presupuesto al copiloto…');
    expect(campo).not.toBeDisabled();
    fireEvent.focus(campo);
    fireEvent.click(campo);

    expect(onAbrirChat).not.toHaveBeenCalled();
  });

  it('«Nuevo presupuesto» sigue abriendo el alta EN BLANCO, nunca una corrección — el dock no le pisa el flujo manual', async () => {
    render(<PresupuestosScreen onFacturar={vi.fn()} onAbrirChat={vi.fn()} />);
    await screen.findByTestId('presupuestos-nuevo');

    fireEvent.click(screen.getByTestId('presupuestos-nuevo'));

    expect(await screen.findByTestId('presupuesto-concepto')).toHaveValue('');
    expect(screen.queryByTestId('presupuesto-aviso-correccion')).not.toBeInTheDocument();
  });

  it('contrato foco-en-BODY: al abrir el alta el foco cae en el PRIMER campo editable, no en BODY', async () => {
    render(<PresupuestosScreen onFacturar={vi.fn()} onAbrirChat={vi.fn()} />);
    await screen.findByTestId('presupuestos-nuevo');

    fireEvent.click(screen.getByTestId('presupuestos-nuevo'));

    const concepto = await screen.findByTestId('presupuesto-concepto');
    expect(document.activeElement).toBe(concepto);
  });
});

describe('PresupuestosScreen — importes con punto de miles (E1.45)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tomarPendiente();
    mockListar.mockResolvedValue({ status: 'ok', presupuestos: [] });
    mockCrear.mockResolvedValue({ status: 'no_disponible' } as never);
  });

  async function guardarCon(precio: string) {
    render(<PresupuestosScreen onFacturar={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('presupuestos-nuevo'));
    const escribir = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
    escribir('presupuesto-concepto', 'Obra');
    escribir('presupuesto-nombre', 'Juan');
    escribir('presupuesto-item-0-descripcion', 'Mano de obra');
    escribir('presupuesto-item-0-precio', precio);
    fireEvent.click(screen.getByTestId('presupuesto-guardar'));
  }

  it('«12.000» son doce mil', async () => {
    await guardarCon('12.000');
    await waitFor(() => expect(mockCrear).toHaveBeenCalled());
    expect(mockCrear.mock.calls[0]?.[0]?.items[0]?.precioUnitario).toBe('12000');
  });

  it('«12.34.5» no se manda, y lo dice', async () => {
    await guardarCon('12.34.5');
    expect(screen.getByTestId('presupuesto-error')).toHaveTextContent(
      'Revisá el precio de «Mano de obra»: escribilo como 1.500,50.',
    );
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('el concepto elegido del catálogo entra con coma: «1.500» es uno y medio', async () => {
    vi.mocked(listarConceptos).mockResolvedValueOnce({ status: 'ok', conceptos: [{ id: 1, nombre: 'Cable', precioReferencia: '1.500', activo: true }] });
    render(<PresupuestosScreen onFacturar={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('presupuestos-nuevo'));
    fireEvent.click(await screen.findByTestId('presupuesto-catalogo-1'));
    expect(screen.getByTestId('presupuesto-item-0-precio')).toHaveValue('1,500');
  });

  it('lo dictado aparece con coma en los campos', async () => {
    vi.mocked(dictarPorChat).mockResolvedValue({ status: 'ok', resultado: { destino: 'presupuesto', propuesta: { concepto: 'obra', receptor: { nombre: 'Juan', docTipo: 99, docNro: '0', contacto: '' }, items: [{ descripcion: 'Cable', cantidad: '1.500', precioUnitario: '2500.00' }] } } } as never);
    render(<PresupuestosScreen onFacturar={vi.fn()} />);
    await screen.findByTestId('presupuestos-nuevo');
    const campo = screen.getByPlaceholderText('Pedile un presupuesto al copiloto…');
    fireEvent.change(campo, { target: { value: 'obra' } });
    fireEvent.keyDown(campo, { key: 'Enter' });
    expect(await screen.findByTestId('presupuesto-item-0-precio')).toHaveValue('2500,00');
    expect(screen.getByTestId('presupuesto-item-0-cantidad')).toHaveValue('1,500');
  });
});

describe('PresupuestosScreen — «Cargar más» (E1.21a)', () => {
  type Listado = Awaited<ReturnType<typeof listarPresupuestos>>;

  const p = (id: number): Presupuesto => ({
    id, numero: id, fecha: '2026-10-01T10:00:00Z', concepto: `Trabajo ${id}`,
    receptor: { nombre: 'Cliente', docTipo: 99, docNro: '0', condicionIva: 5, domicilio: '', contacto: '' },
    items: [], cantidadItems: 1, total: '1000.00', moneda: 'ARS', docLink: null, docId: null, sheetFila: null,
    reemplazaA: null, reemplazadoPor: null, facturaId: null, facturado: false,
    estado: 'pendiente', estadoActualizadoEn: null, sinRespuesta: false,
  }) as Presupuesto;
  const pagina = (ids: number[], cursor?: string): Listado => ({
    status: 'ok', presupuestos: ids.map(p), total: 3, ...(cursor ? { cursor } : {}),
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
  const filas = () => screen.getAllByTestId(/^presupuesto-\d+$/).map((e) => e.getAttribute('data-testid'));
  async function empezar() {
    render(<PresupuestosScreen onFacturar={vi.fn()} />, { wrapper: StrictMode });
    await screen.findByTestId('presupuesto-1');
  }

  beforeEach(() => {
    vi.resetAllMocks();
    tomarPendiente();
    mockListar.mockImplementation(async (params) => (params?.cursor === 'c1' ? pagina([3]) : pagina([1, 2], 'c1')));
  });

  it('(j) la página siguiente se agrega abajo, con el cursor de la propia lista, y el botón se va en la última', async () => {
    await empezar();
    await tocar('presupuestos-cargar-mas');
    expect(mockListar).toHaveBeenLastCalledWith({ limit: 200, cursor: 'c1' });
    expect(filas()).toEqual(['presupuesto-1', 'presupuesto-2', 'presupuesto-3']);
    expect(screen.queryByTestId('presupuestos-cargar-mas')).toBeNull();
  });

  it('(k) si falla la segunda página, la primera sigue a la vista con el error', async () => {
    await empezar();
    mockListar.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await tocar('presupuestos-cargar-mas');
    expect(filas()).toEqual(['presupuesto-1', 'presupuesto-2']);
    expect(screen.getByTestId('presupuestos-cargar-mas-error')).toBeInTheDocument();
    expect(screen.getByTestId('presupuestos-cargar-mas')).toBeEnabled();
  });

  it('(l) refrescar con una página en vuelo deja sólo la primera página nueva', async () => {
    await empezar();
    const vuelo = retenida();
    mockListar.mockReturnValueOnce(vuelo.promesa);
    await tocar('presupuestos-cargar-mas');
    await tocar('presupuestos-actualizar');
    await vuelo.ok(pagina([3]));
    expect(filas()).toEqual(['presupuesto-1', 'presupuesto-2']);
    expect(screen.getByTestId('presupuestos-cargar-mas')).toBeEnabled();
  });

  it('(l2) una recarga vieja que contesta después de cambiar el filtro no la pisa', async () => {
    await empezar();
    const vieja = retenida();
    mockListar.mockReturnValueOnce(vieja.promesa);
    await tocar('presupuestos-actualizar');
    mockListar.mockResolvedValue(pagina([5]));
    await tocar('presupuestos-toggle-historial');
    await vieja.ok(pagina([1, 2], 'c1'));
    expect(filas()).toEqual(['presupuesto-5']);
    expect(screen.queryByTestId('presupuestos-cargar-mas')).toBeNull();
  });

  it('una recarga vieja que falla después de otra más nueva no la tapa con el error', async () => {
    await empezar();
    const vieja = retenida();
    mockListar.mockReturnValueOnce(vieja.promesa);
    await tocar('presupuestos-actualizar');
    await tocar('presupuestos-toggle-historial');
    await vieja.mal(new TypeError('Failed to fetch'));
    expect(screen.getByTestId('presupuesto-1')).toBeInTheDocument();
    expect(screen.queryByTestId('presupuestos-error')).toBeNull();
  });

  it('(m) con un servidor sin `cursor` no hay botón', async () => {
    mockListar.mockResolvedValue(pagina([1, 2]));
    await empezar();
    expect(screen.queryByTestId('presupuestos-cargar-mas')).toBeNull();
  });

  it('(p) viendo los reemplazados, la segunda página se pide con el mismo filtro', async () => {
    await empezar();
    await tocar('presupuestos-toggle-historial');
    await screen.findByTestId('presupuesto-1');
    await tocar('presupuestos-cargar-mas');
    expect(mockListar).toHaveBeenLastCalledWith({ limit: 200, incluirReemplazados: true, cursor: 'c1' });
  });

  it('con el cursor roto relee desde el principio, en silencio', async () => {
    await empezar();
    mockListar.mockRejectedValueOnce(new ApiError(400, 'cursor inválido: pedí la lista de nuevo desde el principio'));
    const antes = mockListar.mock.calls.length;
    await tocar('presupuestos-cargar-mas');
    expect(mockListar).toHaveBeenCalledTimes(antes + 2);
    expect(mockListar).toHaveBeenLastCalledWith({ limit: 200 });
    expect(filas()).toEqual(['presupuesto-1', 'presupuesto-2']);
    expect(screen.queryByTestId('presupuestos-cargar-mas-error')).toBeNull();
    expect(screen.queryByTestId('presupuestos-cargando')).toBeNull();
  });
});

describe('E1.83 · una recarga que falla no borra lo que se está cargando', () => {
  type Listado = Awaited<ReturnType<typeof listarPresupuestos>>;
  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.click(screen.getByTestId(testID)); });
  };
  const escribir = (value: string) => fireEvent.change(screen.getByTestId('presupuesto-concepto'), { target: { value } });
  const dictarPresupuesto = async () => {
    vi.mocked(dictarPorChat).mockResolvedValue({ status: 'ok', resultado: { destino: 'presupuesto', propuesta: { concepto: 'reforma', receptor: { nombre: 'Juan', docTipo: 99, docNro: '0', contacto: '' }, items: [] } } } as never);
    const campo = screen.getByPlaceholderText('Pedile un presupuesto al copiloto…');
    fireEvent.change(campo, { target: { value: 'reforma' } });
    await act(async () => { fireEvent.keyDown(campo, { key: 'Enter' }); });
  };
  const FALLAS = [
    ['rechazo', (_ok: (v: Listado) => void, mal: (e: unknown) => void) => mal(new ApiError(500, 'x')), 'presupuestos-error'],
    ['no disponible', (ok: (v: Listado) => void) => ok({ status: 'no_disponible' }), 'presupuestos-no-disponible'],
  ] as const;

  beforeEach(() => {
    vi.resetAllMocks();
    tomarPendiente();
    vi.mocked(listarConceptos).mockResolvedValue({ status: 'ok', conceptos: [] });
    mockListar.mockResolvedValue({ status: 'ok', presupuestos: [] });
  });

  // «Actualizar» no se ve con el formulario abierto: la recarga sale antes y contesta después.
  it.each(FALLAS)('%s con una carga en vuelo: el formulario sigue con lo escrito y al volver se ve el error', async (_caso, contestar, testID) => {
    render(<PresupuestosScreen onFacturar={vi.fn()} />, { wrapper: StrictMode });
    await screen.findByTestId('presupuestos-nuevo');
    let responder: () => void = () => {};
    mockListar.mockReturnValueOnce(new Promise<Listado>((ok, mal) => { responder = () => contestar(ok, mal); }));
    await tocar('presupuestos-actualizar');
    await tocar('presupuestos-nuevo');
    escribir('Obra');
    await act(async () => { responder(); });
    expect(screen.getByTestId('presupuesto-concepto')).toHaveValue('Obra');
    expect(screen.queryByTestId(testID)).toBeNull();
    await tocar('presupuesto-cancelar');
    expect(screen.getByTestId(testID)).toBeInTheDocument();
    if (testID === 'presupuestos-error') expect(screen.getByText('Reintentar')).toBeInTheDocument();
  });

  it('dictar con la lista en error muestra el formulario', async () => {
    mockListar.mockRejectedValue(new ApiError(500, 'x'));
    render(<PresupuestosScreen onFacturar={vi.fn()} />);
    await screen.findByTestId('presupuestos-error');
    await dictarPresupuesto();
    expect(await screen.findByTestId('presupuesto-concepto')).toHaveValue('reforma');
  });

  it('dictar con la primera carga en vuelo muestra el formulario', async () => {
    mockListar.mockReturnValue(new Promise<Listado>(() => {}));
    render(<PresupuestosScreen onFacturar={vi.fn()} />);
    await dictarPresupuesto();
    expect(await screen.findByTestId('presupuesto-concepto')).toHaveValue('reforma');
    expect(screen.queryByTestId('presupuestos-cargando')).toBeNull();
  });
});

describe('E1.114 · el detalle queda a la vista y no se reabre solo', () => {
  const mockObtener = vi.mocked(obtenerPresupuesto);
  const mockCambiar = vi.mocked(cambiarEstadoPresupuesto);
  const fila = (id: number, over: Partial<Presupuesto> = {}) =>
    ({
      id, numero: id, concepto: `Trabajo ${id}`, fecha: '2026-07-20', total: '100.00', items: [],
      receptor: { nombre: `Cliente ${id}`, docTipo: null, docNro: '', condicionIva: null, domicilio: '', contacto: '' },
      docLink: null, facturado: false, facturaId: null, reemplazaA: null, reemplazadoPor: null,
      estado: 'pendiente', estadoActualizadoEn: null, sinRespuesta: false, ...over,
    }) as Presupuesto;
  let contestar: () => void = () => {};

  beforeEach(() => {
    vi.clearAllMocks();
    tomarPendiente();
    mockListar.mockResolvedValue({ status: 'ok', presupuestos: [fila(1), fila(2)] });
    mockObtener.mockImplementation(async (id) => ({ status: 'ok', presupuesto: fila(id) }));
    mockCambiar.mockImplementation(
      (id) => new Promise((r) => { contestar = () => r({ status: 'ok', presupuesto: fila(id, { estado: 'desestimado' }) }); }),
    );
  });

  const tocar = (testId: string) => fireEvent.click(screen.getByTestId(testId));
  const abrir = async (id: number) => {
    fireEvent.click(await screen.findByTestId(`presupuesto-${id}`));
    await screen.findByTestId('detalle-presupuesto-desestimar');
  };
  /** Deja el pedido de «No me lo tomaron» en curso sobre el N° 1. */
  async function marcandoElPrimero() {
    render(<PresupuestosScreen onFacturar={vi.fn()} />);
    await abrir(1);
    tocar('detalle-presupuesto-desestimar');
    await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-desestimar-si')).toBeEnabled(), { timeout: 2000 });
    tocar('detalle-presupuesto-desestimar-si');
  }
  const filaMarcada = () => expect(screen.getByTestId('presupuesto-1-chip')).toHaveTextContent(/rechazado/i);

  it('(a) el detalle no queda dentro de lo que se desplaza, y el dock sí', async () => {
    render(<PresupuestosScreen onFacturar={vi.fn()} />);
    await abrir(1);
    const desplazable = screen.getByTestId('pantalla-presupuestos').querySelector('.presupuestos-screen__scroll')!;
    expect(desplazable).toContainElement(screen.getByTestId('presupuesto-1'));
    expect(desplazable).toContainElement(screen.getByTestId('dock-funcion'));
    expect(desplazable).not.toContainElement(screen.getByTestId('detalle-presupuesto'));
  });

  it('(c) cerrado, la respuesta actualiza la fila y no abre nada', async () => {
    await marcandoElPrimero();
    tocar('detalle-presupuesto-cerrar');
    await act(async () => { contestar(); });
    expect(screen.queryByTestId('detalle-presupuesto')).not.toBeInTheDocument();
    filaMarcada();
  });

  it('(c) con otro abierto, sigue ése', async () => {
    await marcandoElPrimero();
    tocar('detalle-presupuesto-cerrar');
    await abrir(2);
    await act(async () => { contestar(); });
    expect(screen.getByTestId('detalle-presupuesto-titulo')).toHaveTextContent('N° 2');
    filaMarcada();
  });

  it('(c) un dictado abre el formulario: la respuesta no abre el detalle encima ni después', async () => {
    vi.mocked(dictarPorChat).mockResolvedValue({ status: 'ok', resultado: { destino: 'presupuesto', propuesta: { concepto: 'reforma', receptor: { nombre: 'Juan', docTipo: 99, docNro: '0', contacto: '' }, items: [] } } } as never);
    await marcandoElPrimero();
    const campo = screen.getByPlaceholderText('Pedile un presupuesto al copiloto…');
    fireEvent.change(campo, { target: { value: 'reforma' } });
    fireEvent.keyDown(campo, { key: 'Enter' });
    await screen.findByTestId('presupuesto-concepto');
    await act(async () => { contestar(); });
    expect(screen.queryByTestId('detalle-presupuesto')).not.toBeInTheDocument();
    tocar('presupuesto-cancelar');
    await waitFor(() => expect(screen.getByTestId('presupuesto-1')).toBeInTheDocument());
    expect(screen.queryByTestId('detalle-presupuesto')).not.toBeInTheDocument();
  });

  it('un detalle pedido desde afuera no tapa un formulario abierto', async () => {
    let llega: () => void = () => {};
    mockObtener.mockImplementationOnce(() => new Promise((r) => { llega = () => r({ status: 'ok', presupuesto: fila(1) }); }));
    render(<PresupuestosScreen onFacturar={vi.fn()} presupuestoIdInicial={1} />);
    fireEvent.click(await screen.findByTestId('presupuestos-nuevo'));
    await act(async () => { llega(); });
    expect(screen.queryByTestId('detalle-presupuesto')).not.toBeInTheDocument();
    expect(screen.getByTestId('presupuesto-concepto')).toBeInTheDocument();
  });
});
