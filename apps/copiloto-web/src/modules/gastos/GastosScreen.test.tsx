import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, formatearImporte, type Gasto } from '@copiloto/core';

/** Partial mock: sólo la red — mismo arnés que `ClientesScreen.test.tsx`. */
vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return {
    ...original,
    dictarPorChat: vi.fn(),
    listarGastos: vi.fn(),
    obtenerResumenGastos: vi.fn(),
    crearGasto: vi.fn(),
    leerFotoGasto: vi.fn(),
    obtenerGasto: vi.fn(),
    corregirGasto: vi.fn(),
    borrarGasto: vi.fn(),
    listarTrabajosImputables: vi.fn(),
  };
});

import {
  borrarGasto,
  corregirGasto,
  crearGasto,
  leerFotoGasto,
  listarGastos,
  obtenerGasto,
  obtenerResumenGastos,
  dictarPorChat,
  tomarPendiente,
} from '@copiloto/core';

import { GastosScreen } from './GastosScreen';

const mockListar = vi.mocked(listarGastos);
const mockResumen = vi.mocked(obtenerResumenGastos);
const mockCrear = vi.mocked(crearGasto);
const mockLeerFoto = vi.mocked(leerFotoGasto);

describe('GastosScreen — SM-P19 mitad A (dock del pie: el dictado prellena la función, sin chat)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tomarPendiente();
    mockListar.mockResolvedValue({ status: 'ok', gastos: [], total: 0 });
    mockResumen.mockResolvedValue({
      status: 'ok',
      resumen: { periodo: '2026-09', total: '0.00', porCategoria: [], mesAnterior: null },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('escribir en el dock prellena el alta EN la función (dictado) — sin chat, sin onAbrirChat, sin guardar nada', async () => {
    vi.mocked(dictarPorChat).mockResolvedValue({ status: 'ok', resultado: { destino: 'gasto', propuesta: { monto: '40000.00', categoria: 'transporte', proveedor: null, medioPago: null, descripcion: 'cuarenta litros de nafta', montoSugerido: null, fecha: '' } } } as never);
    render(<GastosScreen />);
    await screen.findByTestId('gastos-nuevo');

    const campo = screen.getByPlaceholderText('Contale un gasto al copiloto…');
    fireEvent.change(campo, { target: { value: 'cuarenta litros de nafta' } });
    fireEvent.keyDown(campo, { key: 'Enter' });

    expect(await screen.findByTestId('gasto-descripcion')).toHaveValue('cuarenta litros de nafta');
    expect(dictarPorChat).toHaveBeenCalledWith(expect.objectContaining({ destino: 'gasto', texto: 'cuarenta litros de nafta' }), expect.anything());
    expect(tomarPendiente()).toBeFalsy();
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('el dictado NO depende del chat: sin onAbrirChat (chat sin hidratar) el dock está montado y no aparece CHAT_NO_LISTO', async () => {
    render(<GastosScreen />);
    await screen.findByTestId('gastos-nuevo');

    expect(screen.getByTestId('dock-funcion')).toBeInTheDocument();
    expect(screen.queryByText(/chat todavía no está listo/i)).not.toBeInTheDocument();
  });

  it('dictado sin card (respuesta sin sentido): avisa en el dock y NO abre un alta vacía', async () => {
    vi.mocked(dictarPorChat).mockResolvedValue({ status: 'sin_propuesta', motivo: 'respuesta_sin_card' } as never);
    render(<GastosScreen />);
    await screen.findByTestId('gastos-nuevo');

    const campo = screen.getByPlaceholderText('Contale un gasto al copiloto…');
    fireEvent.change(campo, { target: { value: 'mmm' } });
    fireEvent.keyDown(campo, { key: 'Enter' });

    expect(await screen.findByText(/No alcancé a armar/)).toBeInTheDocument();
    expect(screen.queryByTestId('gasto-descripcion')).not.toBeInTheDocument();
  });
  it('el campo del dock se puede escribir: no está deshabilitado y tocarlo NO redirige', async () => {
    const onAbrirChat = vi.fn();
    render(<GastosScreen onAbrirChat={onAbrirChat} />);
    await screen.findByTestId('gastos-nuevo');

    const campo = screen.getByPlaceholderText('Contale un gasto al copiloto…');
    expect(campo).not.toBeDisabled();
    fireEvent.focus(campo);
    fireEvent.click(campo);

    expect(onAbrirChat).not.toHaveBeenCalled();
  });

  it('«Nuevo gasto» sigue abriendo el alta EN BLANCO — el dock no le pisa el flujo manual', async () => {
    render(<GastosScreen onAbrirChat={vi.fn()} />);
    await screen.findByTestId('gastos-nuevo');

    fireEvent.click(screen.getByTestId('gastos-nuevo'));

    expect(await screen.findByTestId('gasto-descripcion')).toHaveValue('');
  });
});

/** BL-J7 3er ítem del DoD — `POST /gastos/leer-foto`: forma EXACTA del contrato §2 (snake_case). */
function dataFotoGasto(over: Record<string, unknown> = {}) {
  return {
    monto: '',
    monto_sugerido: '4590.00',
    fecha: '2026-09-22',
    categoria: 'mercaderia',
    proveedor: 'Kiosco Once',
    medio_pago: null,
    descripcion: null,
    origen: 'foto',
    ...over,
  };
}

async function elegirFoto(nombre = 'ticket.jpg', mime = 'image/jpeg') {
  const archivo = new File(['bytes'], nombre, { type: mime });
  const input = screen.getByTestId('foto-funcion-input');
  await act(async () => {
    fireEvent.change(input, { target: { files: [archivo] } });
  });
}

describe('GastosScreen — BL-J7 3er ítem del DoD (foto del ticket sin chat, contrato §2/§3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListar.mockResolvedValue({ status: 'ok', gastos: [], total: 0 });
    mockResumen.mockResolvedValue({
      status: 'ok',
      resumen: { periodo: '2026-09', total: '0.00', porCategoria: [], mesAnterior: null },
    });
  });

  it('200 → abre el alta con la propuesta del OCR: el total leído ya puesto, origen "foto"', async () => {
    mockLeerFoto.mockResolvedValue({ gasto: dataFotoGasto() });

    render(<GastosScreen />);
    await screen.findByTestId('gastos-nuevo');

    await elegirFoto();

    expect(await screen.findByTestId('gasto-monto')).toHaveValue('4590,00');
    expect(screen.getByTestId('gasto-monto-aviso')).toBeInTheDocument();
    expect(screen.getByTestId('gasto-origen')).toHaveAttribute('data-origen', 'foto');
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('fecha que no se leyó: el alta que abre la foto lo dice', async () => {
    mockLeerFoto.mockResolvedValue({ gasto: dataFotoGasto({ fecha_leida: false }) });

    render(<GastosScreen />);
    await screen.findByTestId('gastos-nuevo');
    await elegirFoto();

    expect(await screen.findByTestId('gasto-fecha-futura')).toHaveTextContent('No leímos la fecha: pusimos la del día en que mandaste la foto.');
  });

  it('422 → mensaje del mic-error de foto Y el alta se abre igual, en blanco (nunca bloquea la carga manual)', async () => {
    mockLeerFoto.mockRejectedValue(new ApiError(422, 'no se reconoció un ticket en la imagen'));

    render(<GastosScreen />);
    await screen.findByTestId('gastos-nuevo');

    await elegirFoto();

    expect(await screen.findByTestId('gastos-foto-error')).toHaveTextContent(
      'No pude leer el ticket. Probá con otra foto o cargalo a mano.',
    );
    expect(await screen.findByTestId('gasto-monto')).toHaveValue('');
    expect(screen.getByTestId('gasto-origen')).toHaveAttribute('data-origen', 'manual');
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('413 → usa el `detail` que manda el backend, no un texto genérico', async () => {
    mockLeerFoto.mockRejectedValue(new ApiError(413, 'imagen demasiado grande (máx 10 MB)', 'imagen demasiado grande (máx 10 MB)'));

    render(<GastosScreen />);
    await screen.findByTestId('gastos-nuevo');

    await elegirFoto();

    expect(await screen.findByTestId('gastos-foto-error')).toHaveTextContent('imagen demasiado grande (máx 10 MB)');
  });

  it('«Nuevo gasto» manual NO llama a `leerFotoGasto`', async () => {
    render(<GastosScreen />);
    await screen.findByTestId('gastos-nuevo');

    fireEvent.click(screen.getByTestId('gastos-nuevo'));

    await screen.findByTestId('gasto-descripcion');
    expect(mockLeerFoto).not.toHaveBeenCalled();
  });
});

describe('GastosScreen — corregir y borrar (E1.11)', () => {
  const mockObtener = vi.mocked(obtenerGasto);
  const mockCorregir = vi.mocked(corregirGasto);
  const mockBorrar = vi.mocked(borrarGasto);

  const gasto = (monto = '1500.00'): Gasto => ({
    id: 7,
    monto,
    montoSugerido: null,
    fecha: '2026-10-14',
    categoria: 'transporte',
    proveedor: null,
    medioPago: null,
    descripcion: null,
    origen: 'manual',
    creadoEn: '2026-10-14T01:00:00+00:00',
    imputacion: null,
  });
  const lista = (...gastos: Gasto[]) => ({ status: 'ok' as const, gastos, total: gastos.length });
  const resumen = (total: string) => ({
    status: 'ok' as const,
    resumen: { periodo: '2026-10', total, porCategoria: [], mesAnterior: null },
  });

  beforeEach(() => {
    vi.resetAllMocks();
    tomarPendiente();
    mockListar.mockResolvedValue(lista(gasto()));
    mockResumen.mockResolvedValue(resumen('1500.00'));
    mockObtener.mockResolvedValue({ status: 'ok', gasto: gasto() });
    mockBorrar.mockResolvedValue({ status: 'ok' });
  });

  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.click(screen.getByTestId(testID)); });
  };
  async function abrirDetalle() {
    await screen.findByTestId('gasto-7');
    await tocar('gasto-7');
    await screen.findByTestId('detalle-gasto-borrar');
  }
  async function borrar() {
    await tocar('detalle-gasto-borrar');
    await tocar('detalle-gasto-borrar-si');
  }
  const total = () => screen.getByTestId('gastos-resumen-total').textContent;

  it('(o) corregir: la tarjeta muestra el importe nuevo y el resumen, el del segundo pedido', async () => {
    mockCorregir.mockResolvedValue({ status: 'ok', gasto: gasto('15000.00') });
    render(<GastosScreen />);
    await abrirDetalle();
    mockListar.mockResolvedValue(lista(gasto('15000.00')));
    mockResumen.mockResolvedValue(resumen('15000.00'));

    await tocar('detalle-gasto-corregir');
    expect(screen.queryByTestId('detalle-gasto')).toBeNull();
    fireEvent.change(screen.getByTestId('gasto-monto'), { target: { value: '15000' } });
    mockObtener.mockResolvedValue({ status: 'ok', gasto: gasto('15000.00') });
    await tocar('gasto-guardar');

    expect(mockCorregir).toHaveBeenCalledWith(7, { monto: '15000' });
    expect(screen.getByTestId('gasto-7-monto').textContent).toBe(formatearImporte('15000.00'));
    expect(total()).toBe(formatearImporte('15000.00'));
    expect(screen.getByTestId('detalle-gasto')).toBeInTheDocument();
    expect(mockListar).toHaveBeenCalledTimes(2);
  });

  it('(p) borrar: el gasto no está y el resumen es el nuevo', async () => {
    render(<GastosScreen />);
    await abrirDetalle();
    mockListar.mockResolvedValue(lista());
    mockResumen.mockResolvedValue(resumen('0.00'));
    await borrar();

    expect(screen.queryByTestId('gasto-7')).toBeNull();
    expect(screen.queryByTestId('detalle-gasto')).toBeNull();
    expect(total()).toBe(formatearImporte('0.00'));
  });

  it('(q) borrado bien y la relectura falla: se oculta el resumen viejo y «Reintentar» lo trae', async () => {
    mockListar.mockResolvedValue({ ...lista(gasto()), total: 3 });
    render(<GastosScreen />);
    await abrirDetalle();
    // Así informa `core` la red caída en las lecturas.
    mockListar.mockResolvedValue({ status: 'no_disponible' });
    mockResumen.mockResolvedValue({ status: 'no_disponible' });
    await borrar();

    expect(screen.queryByTestId('gasto-7')).toBeNull();
    expect(screen.queryByTestId('gastos-resumen')).toBeNull();
    expect(screen.getByTestId('gastos-totales-error')).toHaveTextContent('No pudimos actualizar los totales.');
    expect(screen.queryByTestId('gastos-no-disponible')).toBeNull();

    mockListar.mockResolvedValue(lista());
    mockResumen.mockResolvedValue(resumen('0.00'));
    await tocar('gastos-totales-reintentar');
    expect(total()).toBe(formatearImporte('0.00'));
    expect(screen.queryByTestId('gastos-totales-error')).toBeNull();
  });

  it('(r) corregir, cancelar y abrir «Nuevo gasto»: es un alta', async () => {
    mockCrear.mockResolvedValue({ status: 'ok', gasto: gasto('10.00') });
    render(<GastosScreen />);
    await abrirDetalle();
    await tocar('detalle-gasto-corregir');
    await tocar('gasto-cancelar');
    // Cancelar vuelve al detalle.
    await screen.findByTestId('detalle-gasto');
    await tocar('detalle-gasto-cerrar');
    await tocar('gastos-nuevo');

    expect(screen.getByTestId('gasto-monto')).toHaveValue('');
    expect(screen.queryByTestId('gasto-fecha')).toBeNull();
    fireEvent.change(screen.getByTestId('gasto-monto'), { target: { value: '10' } });
    await tocar('gasto-guardar');
    expect(mockCrear).toHaveBeenCalledTimes(1);
    expect(mockCorregir).not.toHaveBeenCalled();
  });

  it('una foto leída en medio de una corrección abre un alta, no una corrección', async () => {
    render(<GastosScreen />);
    await abrirDetalle();
    // La foto se pide desde el listado y contesta con la corrección ya abierta.
    let contestar: (v: { gasto: ReturnType<typeof dataFotoGasto> }) => void = () => {};
    mockLeerFoto.mockReturnValue(new Promise((r) => { contestar = r; }));
    await tocar('detalle-gasto-cerrar');
    await elegirFoto();
    await tocar('gasto-7');
    await screen.findByTestId('detalle-gasto-corregir');
    await tocar('detalle-gasto-corregir');
    await act(async () => { contestar({ gasto: dataFotoGasto() }); });

    expect(screen.queryByText('Corregir el gasto')).toBeNull();
    expect(screen.getByTestId('gasto-origen')).toHaveAttribute('data-origen', 'foto');
  });

  it('404 al corregir: sale de la lista con el aviso, que se va al abrir el alta', async () => {
    mockCorregir.mockResolvedValue({ status: 'no_encontrado' });
    render(<GastosScreen />);
    await abrirDetalle();
    await tocar('detalle-gasto-corregir');
    fireEvent.change(screen.getByTestId('gasto-monto'), { target: { value: '2' } });
    mockListar.mockResolvedValue(lista());
    mockResumen.mockResolvedValue(resumen('0.00'));
    await tocar('gasto-guardar');

    expect(screen.queryByTestId('gasto-7')).toBeNull();
    expect(screen.queryByTestId('formulario-gasto')).toBeNull();
    expect(screen.getByTestId('gastos-aviso')).toHaveTextContent('Ese gasto ya no existe.');
    await tocar('gastos-nuevo');
    expect(screen.queryByTestId('gastos-aviso')).toBeNull();
  });

  it('(s) una carga vieja que contesta después de la relectura no pisa los números nuevos', async () => {
    let contestarVieja: (v: ReturnType<typeof lista>) => void = () => {};
    mockListar.mockReturnValueOnce(new Promise((r) => { contestarVieja = r; }));
    mockResumen.mockResolvedValueOnce(resumen('1500.00'));
    mockListar.mockResolvedValue(lista());
    mockResumen.mockResolvedValue(resumen('0.00'));
    render(<GastosScreen gastoIdInicial={7} />);
    await screen.findByTestId('detalle-gasto-borrar');
    await borrar();
    expect(total()).toBe(formatearImporte('0.00'));

    await act(async () => { contestarVieja(lista(gasto())); });
    expect(screen.queryByTestId('gasto-7')).toBeNull();
    expect(total()).toBe(formatearImporte('0.00'));
  });

  it('(t) borrado con la lista todavía cargando y relectura fallida: error, no carga eterna', async () => {
    mockListar.mockReturnValueOnce(new Promise(() => {}));
    mockListar.mockResolvedValue({ status: 'no_disponible' });
    render(<GastosScreen gastoIdInicial={7} />);
    await screen.findByTestId('detalle-gasto-borrar');
    await borrar();

    expect(screen.getByTestId('gastos-error')).toBeInTheDocument();
    expect(screen.queryByTestId('gastos-cargando')).toBeNull();
  });

  it('(u) con la lista en error, «Corregir» abre el formulario igual', async () => {
    mockListar.mockRejectedValue(new ApiError(500, 'x'));
    render(<GastosScreen gastoIdInicial={7} />);
    await screen.findByTestId('detalle-gasto-corregir');
    await waitFor(() => expect(screen.getByTestId('gastos-error')).toBeInTheDocument());
    await tocar('detalle-gasto-corregir');

    expect(screen.getByTestId('formulario-gasto')).toBeInTheDocument();
    expect(screen.queryByTestId('gastos-error')).toBeNull();
  });
});

describe('GastosScreen — respuestas tardías y cortes (E1.11b)', () => {
  const mockObtener = vi.mocked(obtenerGasto);
  const mockCorregir = vi.mocked(corregirGasto);
  const mockBorrar = vi.mocked(borrarGasto);
  const g7 = (monto = '1500.00'): Gasto => ({
    id: 7, monto, montoSugerido: null, fecha: '2026-10-14', categoria: 'transporte', proveedor: null,
    medioPago: null, descripcion: null, origen: 'manual', creadoEn: '2026-10-14T01:00:00+00:00', imputacion: null,
  });
  const lista = (...gastos: Gasto[]) => ({ status: 'ok' as const, gastos, total: gastos.length });
  const delMes = (total: string) => ({
    status: 'ok' as const,
    resumen: { periodo: '2026-10', total, porCategoria: [], mesAnterior: null },
  });
  const corte = () => new TypeError('Failed to fetch');
  const pesos = (monto: string) => formatearImporte(monto);

  /** Una respuesta que se contesta a mano. */
  function retenida<T>() {
    let ok: (v: T) => void = () => {};
    let mal: (e: unknown) => void = () => {};
    const promesa = new Promise<T>((a, b) => { ok = a; mal = b; });
    return {
      promesa,
      ok: async (v: T) => { await act(async () => { ok(v); }); },
      mal: async (e: unknown) => { await act(async () => { mal(e); }); },
    };
  }
  type Corregido = Awaited<ReturnType<typeof corregirGasto>>;
  type Creado = Awaited<ReturnType<typeof crearGasto>>;
  type Borrado = Awaited<ReturnType<typeof borrarGasto>>;

  beforeEach(() => {
    vi.resetAllMocks();
    tomarPendiente();
    mockListar.mockResolvedValue(lista(g7()));
    mockResumen.mockResolvedValue(delMes('1500.00'));
    mockObtener.mockResolvedValue({ status: 'ok', gasto: g7() });
    mockBorrar.mockResolvedValue({ status: 'ok' });
  });

  /** El servidor ya tiene otro importe. */
  const servidorEn = (monto: string) => {
    mockListar.mockResolvedValue(lista(g7(monto)));
    mockResumen.mockResolvedValue(delMes(monto));
    mockObtener.mockResolvedValue({ status: 'ok', gasto: g7(monto) });
  };
  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.click(screen.getByTestId(testID)); });
  };
  const escribir = (value: string) => fireEvent.change(screen.getByTestId('gasto-monto'), { target: { value } });
  const texto = (testID: string) => screen.getByTestId(testID).textContent;
  // `StrictMode`, como la app de verdad.
  async function empezar() {
    render(<GastosScreen />, { wrapper: StrictMode });
    await screen.findByTestId('gasto-7');
  }
  async function abrirDetalle() {
    await tocar('gasto-7');
    await screen.findByTestId('detalle-gasto-corregir');
  }
  async function guardarMonto(monto: string) {
    escribir(monto);
    await tocar('gasto-guardar');
  }
  async function altaCanceladaYOtra() {
    await tocar('gastos-nuevo');
    await guardarMonto('10');
    await tocar('gasto-cancelar');
    await tocar('gastos-nuevo');
    escribir('20');
  }
  async function correccionCancelada(monto = '15000') {
    await abrirDetalle();
    await tocar('detalle-gasto-corregir');
    await guardarMonto(monto);
    await tocar('gasto-cancelar');
    await screen.findByTestId('detalle-gasto-corregir');
  }

  it('(b) el alta que contesta tarde no cierra el formulario nuevo, y relee', async () => {
    const primera = retenida<Creado>();
    mockCrear.mockReturnValue(primera.promesa);
    await empezar();
    await altaCanceladaYOtra();
    const lecturas = mockListar.mock.calls.length;
    await primera.ok({ status: 'ok', gasto: g7('10.00') });
    expect(screen.getByTestId('gasto-monto')).toHaveValue('20');
    expect(mockListar).toHaveBeenCalledTimes(lecturas + 1);
  });

  it.each([
    ['bien', { status: 'ok' as const, gasto: g7('15000.00') }],
    ['404', { status: 'no_encontrado' as const }],
  ])('(c) la corrección que contesta tarde (%s) no mueve la pantalla', async (_nombre, respuesta) => {
    const primera = retenida<Corregido>();
    mockCorregir.mockReturnValue(primera.promesa);
    await empezar();
    await correccionCancelada();
    await tocar('detalle-gasto-cerrar');
    await tocar('gastos-nuevo');
    escribir('20');
    const lecturas = mockListar.mock.calls.length;
    await primera.ok(respuesta);
    expect(screen.getByTestId('gasto-monto')).toHaveValue('20');
    expect(screen.queryByTestId('gastos-aviso')).toBeNull();
    expect(screen.queryByTestId('detalle-gasto')).toBeNull();
    expect(mockListar).toHaveBeenCalledTimes(lecturas + 1);
  });

  it('(d) alta: cancelar y después se corta → se relee', async () => {
    const primera = retenida<Creado>();
    mockCrear.mockReturnValue(primera.promesa);
    await empezar();
    await tocar('gastos-nuevo');
    await guardarMonto('10');
    await tocar('gasto-cancelar');
    const lecturas = mockListar.mock.calls.length;
    await primera.mal(corte());
    expect(mockListar).toHaveBeenCalledTimes(lecturas + 1);
  });

  it('(d) corrección: cancelar y después se corta → se relee', async () => {
    const primera = retenida<Corregido>();
    mockCorregir.mockReturnValue(primera.promesa);
    await empezar();
    await correccionCancelada();
    await tocar('detalle-gasto-cerrar');
    const lecturas = mockListar.mock.calls.length;
    await primera.mal(corte());
    expect(mockListar).toHaveBeenCalledTimes(lecturas + 1);
  });

  it('(d) borrar, «Cerrar» y después se corta → se relee', async () => {
    const primera = retenida<Borrado>();
    mockBorrar.mockReturnValue(primera.promesa);
    await empezar();
    await abrirDetalle();
    await tocar('detalle-gasto-borrar');
    await tocar('detalle-gasto-borrar-si');
    await tocar('detalle-gasto-cerrar');
    const lecturas = mockListar.mock.calls.length;
    await primera.mal(corte());
    expect(mockListar).toHaveBeenCalledTimes(lecturas + 1);
  });

  it('(d2) con el detalle abierto, el corte que llega tarde lo pone al día junto con la lista', async () => {
    const primera = retenida<Corregido>();
    mockCorregir.mockReturnValue(primera.promesa);
    await empezar();
    await correccionCancelada();
    servidorEn('15000.00');
    await primera.mal(corte());
    expect(texto('gasto-7-monto')).toBe(pesos('15000.00'));
    expect(texto('detalle-gasto-monto')).toBe(pesos('15000.00'));
  });

  it('(e) con el detalle abierto, la respuesta tardía lo relee una vez y sigue abierto', async () => {
    const primera = retenida<Corregido>();
    mockCorregir.mockReturnValue(primera.promesa);
    await empezar();
    await correccionCancelada();
    const pedidos = mockObtener.mock.calls.length;
    servidorEn('15000.00');
    await primera.ok({ status: 'ok', gasto: g7('15000.00') });
    expect(texto('detalle-gasto-monto')).toBe(pesos('15000.00'));
    expect(texto('gasto-7-monto')).toBe(pesos('15000.00'));
    expect(mockObtener).toHaveBeenCalledTimes(pedidos + 1);
  });

  it('(e) y con 404 el detalle lo dice y la tarjeta no está', async () => {
    const primera = retenida<Corregido>();
    mockCorregir.mockReturnValue(primera.promesa);
    await empezar();
    await correccionCancelada();
    mockListar.mockResolvedValue(lista());
    mockObtener.mockResolvedValue({ status: 'no_encontrado' });
    await primera.ok({ status: 'no_encontrado' });
    expect(screen.getByTestId('detalle-gasto-no-encontrado')).toHaveTextContent('No encontramos ese gasto.');
    expect(screen.queryByTestId('gasto-7')).toBeNull();
  });

  it.each(['antes de que conteste', 'después de que contestó bien', 'después de que se cortó'] as const)(
    '(f) volver a «Corregir» y guardar sin tocar nada manda el valor a la vista: %s',
    async (cuando) => {
      const primera = retenida<Corregido>();
      mockCorregir.mockReturnValueOnce(primera.promesa).mockResolvedValue({ status: 'ok', gasto: g7() });
      await empezar();
      await correccionCancelada();
      await tocar('detalle-gasto-corregir');
      if (cuando === 'después de que contestó bien') await primera.ok({ status: 'ok', gasto: g7('15000.00') });
      if (cuando === 'después de que se cortó') await primera.mal(corte());
      await tocar('gasto-guardar');
      expect(mockCorregir).toHaveBeenCalledTimes(2);
      expect(mockCorregir).toHaveBeenLastCalledWith(7, { monto: '1500.00' });
    },
  );

  it('(f2) la respuesta vieja que llega última no pisa lo corregido después', async () => {
    const primera = retenida<Corregido>();
    mockCorregir.mockReturnValueOnce(primera.promesa)
      .mockResolvedValue({ status: 'ok', gasto: g7('1600.00') });
    await empezar();
    await correccionCancelada();
    await tocar('detalle-gasto-corregir');
    servidorEn('1600.00');
    await guardarMonto('1600');
    mockListar.mockResolvedValue({ status: 'no_disponible' });
    await primera.ok({ status: 'ok', gasto: g7('15000.00') });
    expect(texto('gasto-7-monto')).toBe(pesos('1600.00'));
    expect(texto('detalle-gasto-monto')).toBe(pesos('1600.00'));
  });

  it('(g) si esa relectura falla, el formulario sigue con lo escrito y al cancelar la lista está', async () => {
    const primera = retenida<Creado>();
    mockCrear.mockReturnValue(primera.promesa);
    await empezar();
    await altaCanceladaYOtra();
    mockListar.mockResolvedValue({ status: 'no_disponible' });
    await primera.ok({ status: 'ok', gasto: g7('10.00') });
    expect(screen.getByTestId('gasto-monto')).toHaveValue('20');
    await tocar('gasto-cancelar');
    expect(screen.getByTestId('gasto-7')).toBeInTheDocument();
  });

  it('(g2) una recarga común que falla no saca el formulario a medio escribir', async () => {
    await empezar();
    await tocar('gastos-nuevo');
    escribir('20');
    mockListar.mockRejectedValue(new ApiError(500, 'x'));
    await tocar('gastos-actualizar');
    expect(screen.getByTestId('gasto-monto')).toHaveValue('20');
  });

  it('(n) corregir, cancelar, cerrar y dictar un gasto: es un alta', async () => {
    mockCrear.mockResolvedValue({ status: 'ok', gasto: g7('10.00') });
    vi.mocked(dictarPorChat).mockResolvedValue({ status: 'ok', resultado: { destino: 'gasto', propuesta: { monto: '10.00', categoria: 'transporte', proveedor: null, medioPago: null, descripcion: 'nafta', montoSugerido: null, fecha: '' } } } as never);
    await empezar();
    await abrirDetalle();
    await tocar('detalle-gasto-corregir');
    await tocar('gasto-cancelar');
    await screen.findByTestId('detalle-gasto-cerrar');
    await tocar('detalle-gasto-cerrar');
    const campo = screen.getByPlaceholderText('Contale un gasto al copiloto…');
    fireEvent.change(campo, { target: { value: 'nafta' } });
    await act(async () => { fireEvent.keyDown(campo, { key: 'Enter' }); });
    await screen.findByTestId('gasto-monto');
    await tocar('gasto-guardar');
    expect(mockCrear).toHaveBeenCalledTimes(1);
    expect(mockCorregir).not.toHaveBeenCalled();
  });
});

describe('GastosScreen — «Cargar más» (E1.21a)', () => {
  const mockObtener = vi.mocked(obtenerGasto);
  const mockCorregir = vi.mocked(corregirGasto);
  const mockCrear = vi.mocked(crearGasto);
  type Listado = Awaited<ReturnType<typeof listarGastos>>;

  const g = (id: number, monto = '1500.00'): Gasto => ({
    id, monto, montoSugerido: null, fecha: '2026-10-14', categoria: 'transporte', proveedor: null,
    medioPago: null, descripcion: null, origen: 'manual', creadoEn: '2026-10-14T01:00:00+00:00', imputacion: null,
  });
  const pagina = (ids: number[], cursor?: string): Listado => ({
    status: 'ok', gastos: ids.map((id) => g(id)), total: 3, ...(cursor ? { cursor } : {}),
  });

  /** Primera página (ids 1 y 2) con cursor `c1`; la segunda (id 3) es la última. */
  function servidor() {
    mockListar.mockImplementation(async (params) => (params?.cursor === 'c1' ? pagina([3]) : pagina([1, 2], 'c1')));
  }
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
  const filas = () => screen.getAllByTestId(/^gasto-\d+$/).map((e) => e.getAttribute('data-testid'));
  const conCursor = () => mockListar.mock.calls.filter((c) => c[0]?.cursor !== undefined);
  async function empezar() {
    render(<GastosScreen />, { wrapper: StrictMode });
    await screen.findByTestId('gasto-1');
  }

  beforeEach(() => {
    vi.resetAllMocks();
    tomarPendiente();
    mockResumen.mockResolvedValue({
      status: 'ok', resumen: { periodo: '2026-10', total: '4500.00', porCategoria: [], mesAnterior: null },
    });
    mockObtener.mockResolvedValue({ status: 'ok', gasto: g(3) });
    servidor();
  });

  it('(j) la página siguiente se agrega abajo, con el cursor de la propia lista, y el botón se va en la última', async () => {
    await empezar();
    await tocar('gastos-cargar-mas');
    expect(mockListar).toHaveBeenLastCalledWith({ cursor: 'c1' });
    expect(filas()).toEqual(['gasto-1', 'gasto-2', 'gasto-3']);
    expect(screen.queryByTestId('gastos-cargar-mas')).toBeNull();
  });

  it('(k) si falla la segunda página, la primera sigue a la vista con el error, y se reintenta', async () => {
    await empezar();
    mockListar.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await tocar('gastos-cargar-mas');
    expect(filas()).toEqual(['gasto-1', 'gasto-2']);
    expect(screen.getByTestId('gastos-cargar-mas-error')).toBeInTheDocument();
    await tocar('gastos-cargar-mas');
    expect(filas()).toEqual(['gasto-1', 'gasto-2', 'gasto-3']);
  });

  it('(l) refrescar con una página en vuelo deja sólo la primera página nueva', async () => {
    await empezar();
    const vuelo = retenida();
    mockListar.mockReturnValueOnce(vuelo.promesa);
    await tocar('gastos-cargar-mas');
    await tocar('gastos-actualizar');
    await vuelo.ok(pagina([3]));
    expect(filas()).toEqual(['gasto-1', 'gasto-2']);
    expect(screen.getByTestId('gastos-cargar-mas')).toBeEnabled();
  });

  it('una recarga vieja que falla después de otra más nueva no la tapa con el error', async () => {
    await empezar();
    const vieja = retenida();
    mockListar.mockReturnValueOnce(vieja.promesa);
    await tocar('gastos-actualizar');
    await tocar('gastos-nuevo');
    fireEvent.change(screen.getByTestId('gasto-monto'), { target: { value: '10' } });
    mockCrear.mockResolvedValue({ status: 'ok', gasto: g(4) });
    await tocar('gasto-guardar');
    await vieja.mal(new TypeError('Failed to fetch'));
    expect(screen.getByTestId('gasto-1')).toBeInTheDocument();
    expect(screen.queryByTestId('gastos-error')).toBeNull();
  });

  it('(m) con un servidor sin `cursor` no hay botón', async () => {
    mockListar.mockResolvedValue(pagina([1, 2]));
    await empezar();
    expect(screen.queryByTestId('gastos-cargar-mas')).toBeNull();
  });

  async function corregirElTercero() {
    await tocar('gastos-cargar-mas');
    mockCorregir.mockResolvedValue({ status: 'ok', gasto: g(3, '15000.00') });
    mockObtener.mockResolvedValueOnce({ status: 'ok', gasto: g(3) }).mockResolvedValue({ status: 'ok', gasto: g(3, '15000.00') });
    await tocar('gasto-3');
    await tocar('detalle-gasto-corregir');
    fireEvent.change(screen.getByTestId('gasto-monto'), { target: { value: '15000' } });
  }

  it('(n) corregir un gasto de la segunda página: al releer vuelve la primera página con el botón', async () => {
    await empezar();
    await corregirElTercero();
    await tocar('gasto-guardar');
    expect(screen.getByTestId('detalle-gasto-monto')).toHaveTextContent(formatearImporte('15000.00'));
    expect(filas()).toEqual(['gasto-1', 'gasto-2']);
    expect(screen.getByTestId('gastos-cargar-mas')).toBeInTheDocument();
  });

  it('(n) y si esa relectura falla, quedan las dos páginas con el cambio y el botón pide con el mismo cursor', async () => {
    // Tres páginas: con dos, al llegar a la última ya no hay botón que probar.
    mockListar.mockImplementation(async (params) => {
      if (params?.cursor === 'c1') return pagina([3], 'c2');
      if (params?.cursor === 'c2') return pagina([4]);
      return pagina([1, 2], 'c1');
    });
    await empezar();
    await corregirElTercero();
    mockListar.mockResolvedValueOnce({ status: 'no_disponible' });
    await tocar('gasto-guardar');
    expect(filas()).toEqual(['gasto-1', 'gasto-2', 'gasto-3']);
    expect(screen.getByTestId('gasto-3-monto')).toHaveTextContent(formatearImporte('15000.00'));
    await tocar('gastos-cargar-mas');
    expect(mockListar).toHaveBeenLastCalledWith({ cursor: 'c2' });
    expect(filas()).toEqual(['gasto-1', 'gasto-2', 'gasto-3', 'gasto-4']);
  });

  it('con el cursor roto relee desde el principio, en silencio', async () => {
    await empezar();
    mockListar.mockRejectedValueOnce(new ApiError(400, 'cursor inválido: pedí la lista de nuevo desde el principio'));
    const antes = mockListar.mock.calls.length;
    await tocar('gastos-cargar-mas');
    expect(mockListar).toHaveBeenCalledTimes(antes + 2);
    expect(mockListar.mock.calls.at(-1)?.[0]?.cursor).toBeUndefined();
    expect(conCursor()).toHaveLength(1);
    expect(filas()).toEqual(['gasto-1', 'gasto-2']);
    expect(screen.queryByTestId('gastos-cargar-mas-error')).toBeNull();
    expect(screen.queryByTestId('gastos-cargando')).toBeNull();
  });
});

describe('E1.114 · el detalle del gasto queda a la vista', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tomarPendiente();
    const gasto = { id: 7, monto: '10.00', categoria: 'transporte', proveedor: null, medioPago: null, descripcion: 'nafta', fecha: '2026-09-01', origen: 'manual', imputacion: null } as never;
    mockListar.mockResolvedValue({ status: 'ok', gastos: [gasto], total: 1 });
    mockResumen.mockResolvedValue({ status: 'ok', resumen: { periodo: '2026-09', total: '10.00', porCategoria: [], mesAnterior: null } });
    vi.mocked(obtenerGasto).mockResolvedValue({ status: 'ok', gasto });
  });

  it('(a) el detalle no queda dentro de lo que se desplaza, y el dock sí', async () => {
    render(<GastosScreen />);
    fireEvent.click(await screen.findByTestId('gasto-7'));
    const detalle = await screen.findByTestId('detalle-gasto');
    const desplazable = screen.getByTestId('pantalla-gastos').querySelector('.gastos-screen__scroll')!;
    expect(desplazable).toContainElement(screen.getByTestId('gasto-7'));
    expect(desplazable).toContainElement(screen.getByTestId('dock-funcion'));
    expect(desplazable).not.toContainElement(detalle);
  });
});

describe('GastosScreen — mes del encabezado y año en la lista (E1.128)', () => {
  it('dice «Diciembre», y la fecha de otro año trae el año', async () => {
    const gasto = { id: 9, monto: '10.00', fecha: '2030-10-26', categoria: 'otros', origen: 'manual', proveedor: null } as never;
    mockListar.mockResolvedValue({ status: 'ok', gastos: [gasto], total: 1 });
    mockResumen.mockResolvedValue({ status: 'ok', resumen: { periodo: '2026-12', total: '10.00', porCategoria: [], mesAnterior: null } });
    render(<GastosScreen />);
    expect(await screen.findByText('Diciembre')).toBeTruthy();
    expect(screen.getByTestId('gasto-9-sub')).toHaveTextContent('26 oct 2030');
  });
});
