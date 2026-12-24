import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

  it('200 → abre el alta con la propuesta del OCR: `monto` vacío, `montoSugerido` como sugerencia tocable, origen "foto"', async () => {
    mockLeerFoto.mockResolvedValue({ gasto: dataFotoGasto() });

    render(<GastosScreen />);
    await screen.findByTestId('gastos-nuevo');

    await elegirFoto();

    expect(await screen.findByTestId('gasto-monto')).toHaveValue('');
    expect(screen.getByTestId('gasto-monto-sugerido')).toHaveTextContent('4590.00');
    expect(screen.getByTestId('gasto-origen')).toHaveAttribute('data-origen', 'foto');
    expect(mockCrear).not.toHaveBeenCalled();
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

    expect(screen.queryByTestId('gasto-fecha')).toBeNull();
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
