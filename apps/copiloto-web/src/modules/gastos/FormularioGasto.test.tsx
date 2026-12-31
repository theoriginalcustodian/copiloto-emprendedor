import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode, type ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Partial mock: solo la red. Mismo arnes que `TarjetaGastoPropuesto.test.tsx`: lo demas, REAL. */
vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return {
    ...original,
    crearGasto: vi.fn(),
    corregirGasto: vi.fn(),
  };
});

import {
  ApiError,
  corregirGasto,
  crearGasto,
  ETIQUETA_ORIGEN_GASTO,
  type Gasto,
  type OrigenGasto,
} from '@copiloto/core';

import '../../design-system/themes.css';
import { leerGastoPropuesto } from '@copiloto/core';
import { TarjetaGastoPropuesto } from '../chat/TarjetaGastoPropuesto';
import { FormularioGasto } from './FormularioGasto';

const ORIGENES: OrigenGasto[] = ['voz', 'foto', 'manual'];
const mockCrear = vi.mocked(crearGasto);

describe('FormularioGasto — origen de la propuesta (BL-C4)', () => {
  it.each(ORIGENES)('muestra de dónde salió el gasto cuando origen=%s', (origen) => {
    render(<FormularioGasto origen={origen} onCreado={vi.fn()} onCancelar={vi.fn()} />);
    const linea = screen.getByTestId('gasto-origen');
    expect(linea).toHaveTextContent(ETIQUETA_ORIGEN_GASTO[origen]);
    expect(linea).toHaveAttribute('data-origen', origen);
  });

  it('las tres etiquetas son distintas entre sí (el usuario distingue una lectura de foto de algo que tipeó)', () => {
    expect(new Set(ORIGENES.map((o) => ETIQUETA_ORIGEN_GASTO[o])).size).toBe(ORIGENES.length);
  });
});

/**
 * IDEM-gasto/BL-V33 — **el gemelo web del test de mobile**
 * (`apps/mobile/src/modules/gastos/FormularioGasto.test.tsx:38-93`).
 *
 * Por qué hacía falta acá, y no es redundante con el guard: web YA tenía el guard cross-reload en
 * `TarjetaGastoPropuesto.test.tsx` («card guardada + remount ⇒ estado terminal»), pero ése ejercita
 * **otra capa** — la marca que sobrevive en `localStorage`. Si esa capa no aplica (otro dispositivo,
 * otra sesión, `localStorage` limpio o fallando abierto), la **segunda** defensa es que la `idemKey`
 * sea la MISMA entre dos montajes, y eso no lo ejercitaba ningún test web: el único
 * `FormularioGasto.test.tsx` de web no mencionaba `idemKey`. El verde de web no decía que estuviera
 * bien — decía que nadie había preguntado por esta capa.
 *
 * Qué verifica: el mecanismo REAL, la prop `mensajeId` tal como la pasa `TarjetaGastoPropuesto`
 * (`:113`), sin mockear más que la red. Lo medido es la `idemKey` que `FormularioGasto` efectivamente
 * manda a `crearGasto` (`FormularioGasto.tsx:68,87`).
 */
describe('FormularioGasto — idemKey deriva del mensajeId (BL-V33, gemelo del de mobile)', () => {
  const GASTO_GUARDADO = { id: 1, monto: '15000.00' } as unknown as Gasto;

  beforeEach(() => {
    mockCrear.mockClear();
    mockCrear.mockResolvedValue({ status: 'ok', gasto: GASTO_GUARDADO });
  });

  /** Monta, completa lo mínimo para habilitar «Guardar el gasto», guarda y DESMONTA — como una card real. */
  async function montarCompletarGuardarYDesmontar(mensajeId: string | undefined) {
    const { unmount } = render(
      <FormularioGasto origen="manual" mensajeId={mensajeId} onCreado={() => {}} onCancelar={() => {}} />,
    );
    fireEvent.change(screen.getByTestId('gasto-monto'), { target: { value: '15000' } });
    fireEvent.click(screen.getByTestId('gasto-guardar'));
    await waitFor(() => expect(mockCrear).toHaveBeenCalled());
    unmount();
  }

  it('🔴 CONTROL POSITIVO: mismo mensajeId, tras DESMONTAR y volver a montar ⇒ MISMA idemKey', async () => {
    // Sin el fix (`idemKey = useRef(generarId())`) este test da ROJO: cada montaje generaría un UUID
    // distinto y el backend no podría dedupear el remount — el bug real de esta clase (BL-V32/K-01).
    // Medido por efecto, no afirmado: ver el `cierre_` de A2-web con las tres corridas.
    await montarCompletarGuardarYDesmontar('assistant-123');
    await montarCompletarGuardarYDesmontar('assistant-123');

    expect(mockCrear).toHaveBeenCalledTimes(2);
    expect(mockCrear.mock.calls[0]?.[0]?.idemKey).toBe('gasto:assistant-123');
    expect(mockCrear.mock.calls[1]?.[0]?.idemKey).toBe('gasto:assistant-123');
  });

  it('CONTROL NEGATIVO: dos mensajeId legítimamente distintos ⇒ idemKey DISTINTAS (no se rompe el alta)', async () => {
    await montarCompletarGuardarYDesmontar('assistant-123');
    await montarCompletarGuardarYDesmontar('assistant-456');

    const primera = mockCrear.mock.calls[0]?.[0]?.idemKey;
    const segunda = mockCrear.mock.calls[1]?.[0]?.idemKey;
    expect(primera).toBe('gasto:assistant-123');
    expect(segunda).toBe('gasto:assistant-456');
    expect(primera).not.toBe(segunda);
  });

  it('sin mensajeId (alta manual desde Gastos, sin card): una clave por instancia — comportamiento previo intacto', async () => {
    await montarCompletarGuardarYDesmontar(undefined);
    await montarCompletarGuardarYDesmontar(undefined);

    const primera = mockCrear.mock.calls[0]?.[0]?.idemKey;
    const segunda = mockCrear.mock.calls[1]?.[0]?.idemKey;
    expect(primera).toMatch(/^[0-9a-f-]{36}$/);
    expect(segunda).toMatch(/^[0-9a-f-]{36}$/);
    expect(primera).not.toBe(segunda);
  });
});
// Rótulo del botón de guardar = copy de planificación 2026-10-13 (nombra el OBJETO, no el verbo suelto). Lo citan
// los avisos de las cards del chat («tocá …»): si cambia, cambian los dos juntos.
describe('FormularioGasto — rótulo del botón', () => {
  it('el alta dice «Guardar el gasto» (nombra el objeto), no «Guardar» suelto', () => {
    render(<FormularioGasto origen="manual" onCreado={vi.fn()} onCancelar={vi.fn()} />);
    expect(screen.getByTestId('gasto-guardar')).toHaveTextContent('Guardar el gasto');
  });
});

describe('FormularioGasto — corregir (E1.11)', () => {
  const mockCorregir = vi.mocked(corregirGasto);
  const ORIGINAL: Gasto = {
    id: 7,
    monto: '1500.00',
    montoSugerido: null,
    fecha: '2026-10-14',
    categoria: 'transporte',
    proveedor: 'Estación de prueba',
    medioPago: 'efectivo',
    descripcion: 'nafta',
    origen: 'manual',
    creadoEn: '2026-10-14T01:00:00+00:00',
    imputacion: null,
  };

  beforeEach(() => {
    mockCrear.mockReset();
    mockCorregir.mockReset();
  });

  function montar() {
    const props = { onCreado: vi.fn(), onCancelar: vi.fn(), onNoEncontrado: vi.fn(), onReleer: vi.fn() };
    render(<FormularioGasto origen="manual" corrige={ORIGINAL} {...props} />);
    return props;
  }

  const boton = () => screen.getByTestId('gasto-guardar') as HTMLButtonElement;
  const cambiarMonto = (valor: string) =>
    fireEvent.change(screen.getByTestId('gasto-monto'), { target: { value: valor } });
  const guardar = async () => {
    await act(async () => { fireEvent.click(boton()); });
  };

  it('(e) los campos salen llenos, con la fecha, y guardar sin tocar nada no pide nada', async () => {
    const props = montar();
    expect(screen.getByText('Corregir el gasto')).toBeInTheDocument();
    expect(screen.getByTestId('gasto-monto')).toHaveValue('1500,00');
    expect(screen.getByTestId('gasto-fecha')).toHaveValue('2026-10-14');
    expect(screen.getByTestId('gasto-categoria')).toHaveValue('transporte');
    expect(screen.getByTestId('gasto-proveedor')).toHaveValue('Estación de prueba');
    expect(screen.getByTestId('gasto-medio-pago')).toHaveValue('efectivo');
    expect(screen.getByTestId('gasto-descripcion')).toHaveValue('nafta');
    expect(boton()).toHaveTextContent('Guardar los cambios');

    await guardar();

    expect(mockCorregir).not.toHaveBeenCalled();
    expect(props.onCreado).toHaveBeenCalledWith(ORIGINAL, true);
  });

  it('escribir «1.500» sobre 1500.00 no cambia nada (E1.45)', async () => {
    montar();
    cambiarMonto('1.500');
    await guardar();
    expect(mockCorregir).not.toHaveBeenCalled();
  });

  it('al salir del campo con «12.34.5» avisa, y con un número bueno se va (E1.45)', () => {
    montar();
    cambiarMonto('12.34.5');
    fireEvent.blur(screen.getByTestId('gasto-monto'));
    expect(screen.getByTestId('gasto-error')).toHaveTextContent('Revisá el monto: escribilo como 1.500,50.');
    cambiarMonto('1.500,50');
    fireEvent.blur(screen.getByTestId('gasto-monto'));
    expect(screen.queryByTestId('gasto-error')).toBeNull();
  });

  it('(f) dos toques en el mismo turno mandan una sola corrección', () => {
    mockCorregir.mockReturnValue(new Promise(() => {}));
    montar();
    cambiarMonto('1600');
    const b = boton();
    act(() => { b.click(); b.click(); });
    expect(mockCorregir).toHaveBeenCalledTimes(1);
  });

  it('(f) dos toques en el mismo turno mandan una sola alta', () => {
    mockCrear.mockReturnValue(new Promise(() => {}));
    render(<FormularioGasto origen="manual" onCreado={vi.fn()} onCancelar={vi.fn()} />);
    cambiarMonto('1600');
    const b = boton();
    act(() => { b.click(); b.click(); });
    expect(mockCrear).toHaveBeenCalledTimes(1);
  });

  it('(g) red caída: no afirma que no se guardó, conserva lo escrito y deja reintentar', async () => {
    mockCorregir.mockRejectedValue(new TypeError('Failed to fetch'));
    montar();
    cambiarMonto('1600');
    await guardar();

    expect(screen.getByTestId('gasto-error')).toHaveTextContent(
      'No pudimos confirmar si se guardó. Probá de nuevo.',
    );
    expect(screen.getByTestId('gasto-monto')).toHaveValue('1600');
    await guardar();
    expect(mockCorregir).toHaveBeenCalledTimes(2);
  });

  it('(g) cancelar después de un resultado incierto relee y cancela', async () => {
    mockCorregir.mockRejectedValue(new TypeError('Failed to fetch'));
    const props = montar();
    cambiarMonto('1600');
    await guardar();
    fireEvent.click(screen.getByTestId('gasto-cancelar'));
    expect(props.onReleer).toHaveBeenCalledTimes(1);
    expect(props.onCancelar).toHaveBeenCalledTimes(1);
  });

  it('(h) 400 con `detail` muestra ese texto y no relee al cancelar', async () => {
    mockCorregir.mockRejectedValue(new ApiError(400, 'monto inválido', 'monto inválido'));
    const props = montar();
    cambiarMonto('1600');
    await guardar();
    expect(screen.getByTestId('gasto-error')).toHaveTextContent('monto inválido');
    fireEvent.click(screen.getByTestId('gasto-cancelar'));
    expect(props.onReleer).not.toHaveBeenCalled();
  });

  it('404 avisa al padre; sin desplegar lo dice', async () => {
    mockCorregir.mockResolvedValueOnce({ status: 'no_disponible' });
    mockCorregir.mockResolvedValueOnce({ status: 'no_encontrado' });
    const props = montar();
    cambiarMonto('1600');
    await guardar();
    expect(screen.getByTestId('gasto-error')).toHaveTextContent(
      'Todavía no se puede corregir gastos en tu copiloto.',
    );
    await guardar();
    expect(props.onNoEncontrado).toHaveBeenCalledTimes(1);
  });

  it('(i) con la fecha vacía no se puede guardar', () => {
    montar();
    fireEvent.change(screen.getByTestId('gasto-fecha'), { target: { value: '' } });
    expect(boton()).toBeDisabled();
  });
});

describe('FormularioGasto — cortes y respuestas tardías (E1.11b)', () => {
  const mockCorregir = vi.mocked(corregirGasto);
  const BASE: Gasto = {
    id: 7, monto: '1500.00', montoSugerido: null, fecha: '2026-10-14', categoria: 'otros',
    proveedor: null, medioPago: null, descripcion: null, origen: 'manual',
    creadoEn: '2026-10-14T01:00:00+00:00', imputacion: null,
  };
  const corte = () => new TypeError('Failed to fetch');
  let props: ReturnType<typeof nuevasProps>;
  const nuevasProps = () => ({ onCreado: vi.fn(), onCancelar: vi.fn(), onReleer: vi.fn(), onNoEncontrado: vi.fn() });

  beforeEach(() => {
    mockCrear.mockReset();
    mockCorregir.mockReset();
    props = nuevasProps();
  });

  // `StrictMode`, como la app: monta, desmonta y vuelve a montar.
  const montar = (corrige?: Gasto) =>
    render(<FormularioGasto origen="manual" corrige={corrige} {...props} />, { wrapper: StrictMode });
  const escribir = (testID: string, value: string) =>
    fireEvent.change(screen.getByTestId(testID), { target: { value } });
  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.click(screen.getByTestId(testID)); });
  };
  const guardarMonto = async (monto: string) => {
    escribir('gasto-monto', monto);
    await tocar('gasto-guardar');
  };

  it('(h) tras un corte, volver al valor original manda igual el campo', async () => {
    mockCorregir.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', gasto: BASE });
    montar(BASE);
    await guardarMonto('15000');
    await guardarMonto('1500');
    expect(mockCorregir).toHaveBeenLastCalledWith(7, { monto: '1500' });
  });

  it('(h) y con el proveedor cambiado además, van los dos', async () => {
    mockCorregir.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', gasto: BASE });
    montar(BASE);
    await guardarMonto('15000');
    escribir('gasto-proveedor', 'Otro');
    await guardarMonto('1500');
    expect(mockCorregir).toHaveBeenLastCalledWith(7, { monto: '1500', proveedor: 'Otro' });
  });

  it('(i) dos cortes con campos distintos: el tercer pedido lleva los dos', async () => {
    mockCorregir.mockRejectedValueOnce(corte()).mockRejectedValueOnce(corte())
      .mockResolvedValue({ status: 'ok', gasto: BASE });
    montar(BASE);
    await guardarMonto('15000');
    escribir('gasto-proveedor', 'Otro');
    await guardarMonto('1500');
    escribir('gasto-proveedor', '');
    await tocar('gasto-guardar');
    expect(mockCorregir).toHaveBeenCalledTimes(3);
    expect(mockCorregir).toHaveBeenLastCalledWith(7, { monto: '1500', proveedor: null });
  });

  async function altaConCorte() {
    mockCrear.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', gasto: BASE });
    await guardarMonto('1500');
    await guardarMonto('1600');
  }

  it('(j) el alta repetida que no es lo escrito se corrige sola', async () => {
    mockCorregir.mockResolvedValue({ status: 'ok', gasto: { ...BASE, monto: '1600.00' } });
    montar();
    await altaConCorte();
    expect(mockCorregir.mock.calls).toEqual([[7, { monto: '1600' }]]);
    expect(props.onCreado).toHaveBeenCalledWith({ ...BASE, monto: '1600.00' }, true);
  });

  it('(k) si esa corrección se corta se dice, y el reintento repite la clave y corrige', async () => {
    mockCorregir.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', gasto: BASE });
    montar();
    await altaConCorte();
    expect(screen.getByTestId('gasto-error')).toHaveTextContent('No pudimos confirmar si se guardó. Probá de nuevo.');
    await tocar('gasto-guardar');
    expect(mockCrear.mock.calls[2]?.[0]?.idemKey).toBe(mockCrear.mock.calls[0]?.[0]?.idemKey);
    expect(mockCorregir).toHaveBeenCalledTimes(2);
    expect(props.onCreado).toHaveBeenCalledTimes(1);
  });

  /** El alta corregida queda cortada y en camino; se vuelve al primer valor. */
  it('(r) tras cortarse la corrección del alta, volver al primer valor manda el importe', async () => {
    mockCorregir.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', gasto: BASE });
    montar();
    await altaConCorte();
    await guardarMonto('1500');
    expect(mockCorregir).toHaveBeenCalledTimes(2);
    expect(mockCorregir).toHaveBeenLastCalledWith(7, { monto: '1500' });
  });

  it('(r2) y con el proveedor cambiado además, van los dos', async () => {
    mockCorregir.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', gasto: BASE });
    montar();
    await altaConCorte();
    escribir('gasto-proveedor', 'Otro');
    await guardarMonto('1500');
    expect(mockCorregir).toHaveBeenLastCalledWith(7, { monto: '1500', proveedor: 'Otro' });
  });

  it('(k2) con la corrección sin salir, «Cancelar» no dice que no se anotó', async () => {
    mockCorregir.mockResolvedValue({ status: 'no_disponible' });
    montar();
    await altaConCorte();
    expect(screen.getByTestId('gasto-error')).toHaveTextContent('Todavía no se puede corregir gastos en tu copiloto.');
    await tocar('gasto-cancelar');
    expect(props.onCreado).toHaveBeenCalledWith(BASE, true);
    expect(props.onCancelar).not.toHaveBeenCalled();
  });

  it('(k3) si la corrección da 404, el gasto no está: «Cancelar» cancela y relee', async () => {
    mockCorregir.mockResolvedValue({ status: 'no_encontrado' });
    montar();
    await altaConCorte();
    expect(screen.getByTestId('gasto-error')).toHaveTextContent('No pudimos guardar el gasto.');
    expect(props.onNoEncontrado).not.toHaveBeenCalled();
    await tocar('gasto-cancelar');
    expect(props.onCancelar).toHaveBeenCalledTimes(1);
    expect(props.onReleer).toHaveBeenCalledTimes(1);
    expect(props.onCreado).not.toHaveBeenCalled();
  });

  it.each([
    ['corte', corte()],
    ['error que se sabe', new ApiError(400, 'x')],
    ['404', { status: 'no_encontrado' as const }],
  ])('(k4) cerrado con la corrección en curso y falla (%s): relee', async (_nombre, fallo) => {
    let terminar: () => void = () => {};
    mockCorregir.mockReturnValue(new Promise((ok, mal) => {
      terminar = () => (fallo instanceof Error ? mal(fallo) : ok(fallo));
    }));
    const vista = montar();
    await altaConCorte();
    vista.unmount();
    expect(props.onReleer).not.toHaveBeenCalled();
    await act(async () => { terminar(); });
    expect(props.onReleer).toHaveBeenCalledTimes(1);
  });

  it('(l) sin un corte previo no se compara nada, devuelva lo que devuelva el servidor', async () => {
    mockCrear.mockResolvedValue({ status: 'ok', gasto: BASE });
    montar();
    await guardarMonto('1600');
    expect(mockCorregir).not.toHaveBeenCalled();
    expect(props.onCreado).toHaveBeenCalledWith(BASE, true);
  });

  it('(m) cerrado antes de que conteste: no se escribe nada más y se avisa como cerrado', async () => {
    let contestar: () => void = () => {};
    mockCrear.mockRejectedValueOnce(corte()).mockReturnValue(new Promise((r) => {
      contestar = () => r({ status: 'ok', gasto: BASE });
    }));
    const vista = montar();
    await guardarMonto('1500');
    await guardarMonto('1600');
    await tocar('gasto-cancelar');
    expect(props.onReleer).toHaveBeenCalledTimes(1);
    vista.unmount();
    await act(async () => { contestar(); });
    expect(mockCorregir).not.toHaveBeenCalled();
    expect(props.onCreado).toHaveBeenCalledWith(BASE, false);
  });
});

describe('FormularioGasto — monto sugerido por la foto (E1.45)', () => {
  it('entra solo y con coma: «1.500» es uno y medio', () => {
    render(<FormularioGasto origen="foto" iniciales={{ monto: '', montoSugerido: '1.500' }} onCreado={vi.fn()} onCancelar={vi.fn()} />);
    expect(screen.getByTestId('gasto-monto')).toHaveValue('1,500');
  });
});

describe('FormularioGasto — sin respuesta y monto del ticket (E1.111)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('sin respuesta no afirma que falló, aunque el error traiga detalle', async () => {
    mockCrear.mockRejectedValue(new ApiError(500, 'error interno', 'error interno'));
    render(<FormularioGasto origen="manual" iniciales={{ monto: '100' }} onCreado={vi.fn()} onCancelar={vi.fn()} />);
    fireEvent.click(screen.getByTestId('gasto-guardar'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('No pudimos confirmar si se guardó. Probá de nuevo.'));
  });

  it('el monto leído del ticket entra solo en el campo', () => {
    render(<FormularioGasto origen="foto" iniciales={{ monto: '', montoSugerido: '12345.67' }} onCreado={vi.fn()} onCancelar={vi.fn()} />);
    expect(screen.getByTestId('gasto-monto')).toHaveValue('12345,67');
    expect(screen.queryByTestId('gasto-monto-sugerido')).toBeNull();
  });
});

describe('FormularioGasto — signo y fecha futura (E1.128)', () => {
  it.each(['-50', '- 50', '5-0', '\u201050', '\u201150', '\u201250', '\u201350', '\u201450', '\u201550', '\u221250', '\uFE6350', '\uFF0D50'])('«%s»: avisa al salir y no sale ningún pedido', (texto) => {
    mockCrear.mockClear();
    render(<FormularioGasto origen="manual" onCreado={vi.fn()} onCancelar={vi.fn()} />);
    fireEvent.change(screen.getByTestId('gasto-monto'), { target: { value: texto } });
    fireEvent.blur(screen.getByTestId('gasto-monto'));
    expect(screen.getByTestId('gasto-error')).toHaveTextContent('Revisá el monto');
    fireEvent.click(screen.getByTestId('gasto-guardar'));
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it.each([
    ['2026-12-27', null],
    ['2026-12-28', 'Esa fecha todavía no llegó.'],
    ['2027-01-01', 'Esa fecha todavía no llegó: no va a contar en este mes.'],
  ])('fecha %s: %s, y se puede guardar', (fecha, texto) => {
    vi.useFakeTimers({ now: new Date('2026-12-27T23:30:00-03:00') });
    const gasto = { id: 7, monto: '100.00', categoria: 'otros', origen: 'manual', fecha, proveedor: null, medioPago: null, descripcion: null } as unknown as Gasto;
    render(<FormularioGasto origen="manual" corrige={gasto} onCreado={vi.fn()} onCancelar={vi.fn()} />);
    if (texto === null) expect(screen.queryByTestId('gasto-fecha-futura')).toBeNull();
    else expect(screen.getByTestId('gasto-fecha-futura').textContent).toBe(texto);
    expect(screen.getByTestId('gasto-guardar')).not.toBeDisabled();
    vi.useRealTimers();
  });
});

describe('FormularioGasto — el gasto que sale de la foto (E1.158)', () => {
  const GUARDADO = {
    id: 7, monto: '186000.00', montoSugerido: '186000.00', categoria: 'otros', origen: 'foto', fecha: '2026-12-02',
    proveedor: 'Hotel Prueba', medioPago: null, descripcion: null,
  } as unknown as Gasto;
  const FOTO = {
    monto: '', montoSugerido: '186000.00', proveedor: 'Hotel Prueba', fecha: '2026-12-02',
    renglones: ['HABITACION DOBLE', 'TOTAL ARS 186.000,00'],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ now: new Date('2026-12-27T12:00:00-03:00'), toFake: ['Date'] });
  });
  afterEach(() => vi.useRealTimers());

  function montar(props: Partial<ComponentProps<typeof FormularioGasto>> = {}) {
    render(<FormularioGasto origen="foto" iniciales={FOTO} onCreado={vi.fn()} onCancelar={vi.fn()} {...props} />);
  }
  const escribir = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
  const tocar = (id: string) => fireEvent.click(screen.getByTestId(id));

  it('el campo nace con el total y se guarda sin tocar nada más', async () => {
    mockCrear.mockResolvedValue({ status: 'ok', gasto: GUARDADO });
    montar();
    expect(screen.getByTestId('gasto-monto')).toHaveValue('186000,00');
    expect(mockCrear).not.toHaveBeenCalled();
    tocar('gasto-guardar');
    await waitFor(() => expect(mockCrear).toHaveBeenCalledTimes(1));
    expect(mockCrear.mock.calls[0]![0]).toMatchObject({ monto: '186000.00', montoSugerido: '186000.00', fecha: '2026-12-02' });
  });

  it('borrado queda vacío y no vuelve solo', () => {
    montar();
    escribir('gasto-monto', '');
    fireEvent.blur(screen.getByTestId('gasto-monto'));
    expect(screen.getByTestId('gasto-monto')).toHaveValue('');
    expect(screen.getByTestId('gasto-guardar')).toBeDisabled();
  });

  it.each([
    [false, 'No encontramos ese total entre los renglones: revisalo.'],
    [undefined, 'Leído de la foto: revisalo antes de guardar.'],
  ])('montoVisto=%s avisa sin frenar guardar', (montoVisto, aviso) => {
    montar({ iniciales: { ...FOTO, montoVisto } });
    expect(screen.getByTestId('gasto-monto-aviso')).toHaveTextContent(aviso);
    expect(screen.getByTestId('gasto-guardar')).toBeEnabled();
  });

  it('sin total leído no hay aviso y el campo está vacío', () => {
    montar({ iniciales: { monto: '', fecha: '2026-12-02' } });
    expect(screen.getByTestId('gasto-monto')).toHaveValue('');
    expect(screen.queryByTestId('gasto-monto-aviso')).toBeNull();
  });

  it('«Ver lo que leímos» muestra los datos y los renglones sin campos editables', () => {
    montar();
    expect(screen.queryByTestId('gasto-ticket-detalle')).toBeNull();
    tocar('gasto-ticket-ver');
    const detalle = screen.getByTestId('gasto-ticket-detalle');
    for (const t of ['Hotel Prueba', '2 dic 2026', '$186.000,00', 'HABITACION DOBLE', 'TOTAL ARS 186.000,00']) {
      expect(detalle).toHaveTextContent(t);
    }
    expect(detalle.querySelector('input, textarea, select')).toBeNull();
  });

  it('fecha que no se leyó: se dice en el detalle y en el campo hasta que se cambia', () => {
    montar({ iniciales: { ...FOTO, fechaLeida: false } });
    expect(screen.getByTestId('gasto-fecha-futura')).toHaveTextContent('No leímos la fecha: pusimos la del día en que mandaste la foto.');
    expect(screen.getByTestId('gasto-guardar')).toBeEnabled();
    tocar('gasto-ticket-ver');
    expect(screen.getByTestId('gasto-ticket-detalle')).toHaveTextContent('no la leímos');
    expect(screen.getByTestId('gasto-ticket-detalle')).not.toHaveTextContent('2 dic 2026');
  });

  it('fecha que no se leyó: al cambiarla se va el aviso', () => {
    montar({ iniciales: { ...FOTO, fechaLeida: false } });
    escribir('gasto-fecha', '2026-12-05');
    expect(screen.queryByText(/No leímos la fecha/)).toBeNull();
  });

  it('fecha que no se leyó y de otro mes: se leen los dos avisos', () => {
    montar({ iniciales: { ...FOTO, fecha: '2026-11-30', fechaLeida: false } });
    expect(screen.getByTestId('gasto-fecha-futura')).toHaveTextContent('No leímos la fecha: pusimos la del día en que mandaste la foto. Va a contar en noviembre de 2026.');
  });

  it.each([true, undefined])('fechaLeida=%s: queda como hoy', (fechaLeida) => {
    montar({ iniciales: { ...FOTO, fechaLeida } });
    expect(screen.queryByText(/No leímos la fecha/)).toBeNull();
    tocar('gasto-ticket-ver');
    expect(screen.getByTestId('gasto-ticket-detalle')).toHaveTextContent('2 dic 2026');
  });

  it('sin renglones muestra el resto', () => {
    montar({ iniciales: { ...FOTO, renglones: undefined } });
    tocar('gasto-ticket-ver');
    expect(screen.getByTestId('gasto-ticket-detalle')).toHaveTextContent('Hotel Prueba');
    expect(screen.queryByText('Renglones del ticket')).toBeNull();
  });

  it('la fecha corregida es la que se manda, también en el reintento', async () => {
    mockCrear.mockRejectedValueOnce(new ApiError(500, 'x', 'x')).mockResolvedValueOnce({ status: 'ok', gasto: GUARDADO });
    vi.mocked(corregirGasto).mockResolvedValue({ status: 'ok', gasto: GUARDADO });
    montar();
    tocar('gasto-guardar');
    await screen.findByTestId('gasto-error');
    escribir('gasto-fecha', '2026-12-05');
    tocar('gasto-guardar');
    await waitFor(() => expect(corregirGasto).toHaveBeenCalledWith(7, { fecha: '2026-12-05' }));
  });

  it('el reintento del alta a mano no manda fecha', async () => {
    mockCrear
      .mockRejectedValueOnce(new ApiError(500, 'x', 'x'))
      .mockResolvedValueOnce({ status: 'ok', gasto: { ...GUARDADO, origen: 'manual', monto: '100', proveedor: null } });
    vi.mocked(corregirGasto).mockResolvedValue({ status: 'ok', gasto: GUARDADO });
    montar({ origen: 'manual', iniciales: undefined });
    escribir('gasto-monto', '100');
    tocar('gasto-guardar');
    await screen.findByTestId('gasto-error');
    escribir('gasto-monto', '200');
    tocar('gasto-guardar');
    await waitFor(() => expect(corregirGasto).toHaveBeenCalledWith(7, { monto: '200' }));
    expect(mockCrear.mock.calls[0]![0]).not.toHaveProperty('fecha');
    expect(screen.queryByTestId('gasto-fecha')).toBeNull();
  });

  it('borrar la fecha leída no deja guardar', () => {
    montar();
    escribir('gasto-fecha', '');
    expect(screen.getByTestId('gasto-guardar')).toBeDisabled();
  });

  it.each([
    ['2026-09-30', 'Va a contar en septiembre de 2026.'],
    ['2026-12-28', 'Esa fecha todavía no llegó.'],
  ])('fecha %s avisa', (fecha, aviso) => {
    montar({ iniciales: { ...FOTO, fecha } });
    expect(screen.getByTestId('gasto-fecha-futura')).toHaveTextContent(aviso);
  });

  it('el ejemplo del campo vacío no se confunde con un importe', () => {
    montar({ origen: 'manual', iniciales: undefined });
    expect(screen.getByTestId('gasto-monto')).toHaveAttribute('placeholder', 'Ej.: 15.000,50');
  });
});

describe('FormularioGasto — una fecha dudosa se pregunta antes de guardar (E1.170)', () => {
  const PREGUNTA = 'La fecha es 22 de septiembre de 2025. ¿Está bien?';
  const VIEJA = { monto: '1500.00', fecha: '2025-09-22' };
  const GUARDADO = { id: 7, monto: '1500.00', categoria: 'otros', origen: 'foto', fecha: '2025-09-22' } as unknown as Gasto;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ now: new Date('2026-12-31T12:00:00-03:00') });
    mockCrear.mockResolvedValue({ status: 'ok', gasto: GUARDADO });
  });
  afterEach(() => vi.useRealTimers());

  function montar(props: Partial<ComponentProps<typeof FormularioGasto>> = {}) {
    render(<FormularioGasto origen="foto" iniciales={VIEJA} onCreado={vi.fn()} onCancelar={vi.fn()} {...props} />);
  }
  const escribir = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
  const tocar = (id: string) => act(async () => { fireEvent.click(screen.getByTestId(id)); });
  const acomodar = () => act(async () => { vi.advanceTimersByTime(600); });

  it.each(['foto', 'voz'] as const)('Guardar no manda nada y pregunta (%s)', async (origen) => {
    montar({ origen });
    await tocar('gasto-guardar');
    expect(mockCrear).not.toHaveBeenCalled();
    expect(screen.getByText(PREGUNTA)).toBeInTheDocument();
    expect(screen.queryByTestId('gasto-guardar')).toBeNull();
  });

  it('«Sí, es esa» guarda una sola vez con esa fecha, aun con doble toque', async () => {
    montar();
    await tocar('gasto-guardar');
    expect(screen.getByTestId('gasto-fecha-si')).toBeDisabled();
    await acomodar();
    const si = screen.getByTestId('gasto-fecha-si');
    await act(async () => {
      fireEvent.click(si);
      fireEvent.click(si);
    });
    expect(mockCrear).toHaveBeenCalledTimes(1);
    expect(mockCrear.mock.calls[0]![0]).toMatchObject({ fecha: '2025-09-22' });
  });

  it('«Cambiarla» y una fecha escrita a mano guardan sin volver a preguntar', async () => {
    montar();
    await tocar('gasto-guardar');
    await acomodar();
    await tocar('gasto-fecha-cambiarla');
    escribir('gasto-fecha', '2026-09-22');
    await tocar('gasto-guardar');
    expect(mockCrear).toHaveBeenCalledTimes(1);
    expect(mockCrear.mock.calls[0]![0]).toMatchObject({ fecha: '2026-09-22' });
  });

  it('una fecha vieja escrita a mano no pregunta', async () => {
    montar({ iniciales: { monto: '1500.00', fecha: '2026-12-30' } });
    escribir('gasto-fecha', '2025-09-22');
    await tocar('gasto-guardar');
    expect(mockCrear).toHaveBeenCalledTimes(1);
  });

  it('el alta a mano no pregunta', async () => {
    montar({ origen: 'manual', iniciales: undefined });
    escribir('gasto-monto', '1500');
    await tocar('gasto-guardar');
    expect(mockCrear).toHaveBeenCalledTimes(1);
  });

  it('corregir un gasto viejo no pregunta', async () => {
    montar({ origen: 'manual', iniciales: undefined, corrige: GUARDADO });
    await tocar('gasto-guardar');
    expect(screen.queryByTestId('gasto-fecha-pregunta')).toBeNull();
  });
});

describe('FormularioGasto — al irse la pregunta de la fecha, «Cancelar» espera (E1.170)', () => {
  const PROPUESTA = leerGastoPropuesto({
    kind: 'gasto_propuesto',
    data: { monto: '1500.00', fecha: '2025-09-22', categoria: 'otros', origen: 'voz' },
  })!;
  const onCancelar = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    vi.useFakeTimers({ now: new Date('2026-12-31T12:00:00-03:00') });
    mockCrear.mockReturnValue(new Promise(() => {}));
  });
  afterEach(() => vi.useRealTimers());

  const tocar = (id: string) => act(async () => { fireEvent.click(screen.getByTestId(id)); });
  const acomodar = () => act(async () => { vi.advanceTimersByTime(600); });

  describe.each(['chat', 'gastos'] as const)('en %s', (donde) => {
    const cancelado = () =>
      donde === 'chat' ? screen.queryByText(/No lo anotamos/) != null : onCancelar.mock.calls.length > 0;

    function montar() {
      render(
        donde === 'chat' ? (
          <TarjetaGastoPropuesto propuesta={PROPUESTA} mensajeId="m-1" />
        ) : (
          <FormularioGasto origen="voz" iniciales={{ monto: '1500.00', fecha: '2025-09-22' }} onCreado={vi.fn()} onCancelar={onCancelar} />
        ),
      );
    }
    async function preguntar() {
      montar();
      await tocar('gasto-guardar');
      await acomodar();
    }

    it('(j) «Sí, es esa» y enseguida «Cancelar»: no cancela, un solo pedido y se ve que no se pudo confirmar', async () => {
      let cortar: (e: Error) => void = () => {};
      mockCrear.mockReturnValue(new Promise((_r, reject) => { cortar = reject; }));
      await preguntar();
      await tocar('gasto-fecha-si');
      await tocar('gasto-cancelar');
      await act(async () => { cortar(new TypeError('Failed to fetch')); });
      expect(cancelado()).toBe(false);
      expect(mockCrear).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('gasto-error')).toHaveTextContent('No pudimos confirmar si se guardó. Probá de nuevo.');
    });

    it('(k) «Cambiarla» y enseguida «Cancelar»: sigue abierto con lo leído', async () => {
      await preguntar();
      await tocar('gasto-fecha-cambiarla');
      await tocar('gasto-cancelar');
      expect(cancelado()).toBe(false);
      expect(screen.getByTestId('gasto-fecha')).toHaveValue('2025-09-22');
    });

    it('(l) pasada la espera, «Cancelar» cancela', async () => {
      await preguntar();
      await tocar('gasto-fecha-cambiarla');
      await acomodar();
      await tocar('gasto-cancelar');
      expect(cancelado()).toBe(true);
    });

    it('(m) sin pregunta, «Cancelar» responde al primer toque', async () => {
      montar();
      await tocar('gasto-cancelar');
      expect(cancelado()).toBe(true);
    });

    it('(n) con el reloj atrasado después de la pregunta, «Cancelar» responde', async () => {
      await preguntar();
      await tocar('gasto-fecha-cambiarla');
      vi.setSystemTime(Date.now() - 3_600_000);
      await tocar('gasto-cancelar');
      expect(cancelado()).toBe(true);
    });
  });
});
