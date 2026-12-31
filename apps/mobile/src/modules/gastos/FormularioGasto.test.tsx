jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, crearGasto: jest.fn(), corregirGasto: jest.fn() };
});

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import type { ComponentProps } from 'react';

import { ApiError, corregirGasto, crearGasto, ETIQUETA_ORIGEN_GASTO, type Gasto, type OrigenGasto } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { leerGastoPropuesto } from '@copiloto/core';

import { TarjetaGastoPropuesto } from '../chat/TarjetaGastoPropuesto';
import { FormularioGasto } from './FormularioGasto';

const ORIGENES: OrigenGasto[] = ['voz', 'foto', 'manual'];
const crearMock = crearGasto as jest.MockedFunction<typeof crearGasto>;

describe('FormularioGasto — origen de la propuesta (BL-C4)', () => {
  it.each(ORIGENES)('muestra de dónde salió el gasto cuando origen=%s', async (origen) => {
    // `render` es asíncrono en RNTL 14 + React 19: sin `await` el árbol todavía no existe.
    const { getByTestId } = await render(
      <ThemeProvider>
        <FormularioGasto origen={origen} onCreado={jest.fn()} onCancelar={jest.fn()} />
      </ThemeProvider>,
    );
    expect(getByTestId('gasto-origen')).toHaveTextContent(ETIQUETA_ORIGEN_GASTO[origen]);
  });
});

/**
 * `FormularioGasto` — IDEM-gasto/BL-V33: la `idemKey` se deriva de `mensajeId`, mismo mecanismo
 * (y mismo bug de origen) que `FormularioPresupuesto` (BL-V32/K-01 ampliado, ver su test para el
 * porqué). Gastos no tenía idempotencia en NINGUNA capa: un remount de la card (scroll, recarga del
 * hilo, reabrir la app) mientras seguía "sin guardar" para el backend, con el guard cross-remount de
 * `TarjetaGastoPropuesto` fallando abierto, dejaba tocar Guardar dos veces y crear dos gastos con la
 * misma plata, en silencio. Ejercita el mecanismo REAL (la prop `mensajeId` tal como la pasa
 * `TarjetaGastoPropuesto`), sin mockear el store: lo que se verifica es la `idemKey` que
 * `FormularioGasto` efectivamente manda a `crearGasto`.
 */
describe('FormularioGasto — idemKey deriva del mensajeId (BL-V33)', () => {
  const GASTO_GUARDADO = { id: 1, monto: '15000.00' } as unknown as Gasto;

  beforeEach(() => {
    crearMock.mockClear();
    crearMock.mockResolvedValue({ status: 'ok', gasto: GASTO_GUARDADO });
  });

  /** Monta, completa lo mínimo para habilitar "Guardar el gasto", guarda, y DESMONTA — como una card real. */
  async function montarCompletarGuardarYDesmontar(mensajeId: string | undefined) {
    const r = await render(
      <ThemeProvider>
        <FormularioGasto origen="manual" mensajeId={mensajeId} onCreado={() => {}} onCancelar={() => {}} />
      </ThemeProvider>,
    );
    await fireEvent.changeText(screen.getByTestId('gasto-monto-input'), '15000');
    await fireEvent.press(screen.getByTestId('gasto-guardar'));
    await waitFor(() => expect(crearMock).toHaveBeenCalled());
    await r.unmount();
  }

  it('🔴 CONTROL POSITIVO: mismo mensajeId, tras DESMONTAR y volver a montar ⇒ MISMA idemKey', async () => {
    // Sin el fix (idemKey = useRef(generarId())) este test da ROJO: cada montaje generaría un UUID
    // distinto y el backend no podría dedupear el remount — el bug real de esta clase (BL-V32/K-01).
    await montarCompletarGuardarYDesmontar('assistant-123');
    await montarCompletarGuardarYDesmontar('assistant-123');

    expect(crearMock).toHaveBeenCalledTimes(2);
    const primera = crearMock.mock.calls[0]?.[0]?.idemKey;
    const segunda = crearMock.mock.calls[1]?.[0]?.idemKey;
    expect(primera).toBe('gasto:assistant-123');
    expect(segunda).toBe('gasto:assistant-123');
  });

  it('CONTROL NEGATIVO: dos mensajeId legítimamente distintos ⇒ idemKey DISTINTAS (no se rompe el alta)', async () => {
    await montarCompletarGuardarYDesmontar('assistant-123');
    await montarCompletarGuardarYDesmontar('assistant-456');

    const primera = crearMock.mock.calls[0]?.[0]?.idemKey;
    const segunda = crearMock.mock.calls[1]?.[0]?.idemKey;
    expect(primera).toBe('gasto:assistant-123');
    expect(segunda).toBe('gasto:assistant-456');
    expect(primera).not.toBe(segunda);
  });

  it('sin mensajeId (alta manual, sin card): se mantiene una clave por instancia — comportamiento previo intacto', async () => {
    await montarCompletarGuardarYDesmontar(undefined);
    await montarCompletarGuardarYDesmontar(undefined);

    const primera = crearMock.mock.calls[0]?.[0]?.idemKey;
    const segunda = crearMock.mock.calls[1]?.[0]?.idemKey;
    expect(primera).toMatch(/^[0-9a-f-]{36}$/);
    expect(segunda).toMatch(/^[0-9a-f-]{36}$/);
    expect(primera).not.toBe(segunda);
  });
});
// Rótulo del botón de guardar = copy de planificación 2026-10-13 (nombra el OBJETO, no el verbo suelto). Lo citan
// los avisos de las cards del chat («tocá …»): si cambia, cambian los dos juntos.
describe('FormularioGasto — rótulo del botón', () => {
  it('el alta dice «Guardar el gasto» (nombra el objeto), no «Guardar» suelto', async () => {
    await render(
      <ThemeProvider>
        <FormularioGasto origen="manual" onCreado={jest.fn()} onCancelar={jest.fn()} />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('gasto-guardar')).toHaveTextContent('Guardar el gasto');
  });
});

describe('FormularioGasto — corregir (E1.11)', () => {
  const corregirMock = corregirGasto as jest.MockedFunction<typeof corregirGasto>;
  const original: Gasto = {
    id: 7,
    monto: '1500.00',
    montoSugerido: null,
    fecha: '2026-10-14',
    categoria: 'transporte',
    proveedor: 'YPF',
    medioPago: 'efectivo',
    descripcion: 'nafta',
    origen: 'manual',
    creadoEn: '2026-10-14T01:00:00+00:00',
    imputacion: null,
  };
  const onCreado = jest.fn();
  const onCancelar = jest.fn();
  const onReleer = jest.fn();
  const onNoEncontrado = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    corregirMock.mockResolvedValue({ status: 'ok', gasto: original });
  });

  async function montar(corrige?: Gasto) {
    await render(
      <ThemeProvider>
        <FormularioGasto
          origen="manual"
          corrige={corrige}
          onCreado={onCreado}
          onCancelar={onCancelar}
          onReleer={onReleer}
          onNoEncontrado={onNoEncontrado}
        />
      </ThemeProvider>,
    );
  }
  const valor = (testID: string) => screen.getByTestId(testID).props.value as string;
  const escribir = async (testID: string, texto: string) => {
    await act(async () => { fireEvent.changeText(screen.getByTestId(testID), texto); });
  };
  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.press(screen.getByTestId(testID)); });
  };

  it('(e) los campos salen llenos con la fecha, y guardar sin tocar nada no pide nada', async () => {
    await montar(original);
    expect(screen.getByText('Corregir el gasto')).toBeTruthy();
    expect(screen.getByText('Guardar los cambios')).toBeTruthy();
    expect(valor('gasto-monto-input')).toBe('1500,00');
    expect(valor('gasto-fecha-dia')).toBe('14');
    expect(valor('gasto-fecha-mes')).toBe('10');
    expect(valor('gasto-fecha-anio')).toBe('2026');
    await tocar('gasto-guardar');
    expect(corregirMock).not.toHaveBeenCalled();
    expect(onCreado).toHaveBeenCalledWith(original, true);
  });

  it('manda sólo lo que cambió, con la fecha de otro mes', async () => {
    await montar(original);
    await escribir('gasto-fecha-mes', '09');
    await tocar('gasto-guardar');
    expect(corregirMock).toHaveBeenCalledWith(7, { fecha: '2026-09-14' });
  });

  it('(f) dos toques en guardar en el mismo turno → una corrección', async () => {
    corregirMock.mockReturnValue(new Promise(() => {}));
    await montar(original);
    await escribir('gasto-monto-input', '15000');
    const boton = screen.getByTestId('gasto-guardar');
    await act(async () => { fireEvent.press(boton); fireEvent.press(boton); });
    expect(corregirMock).toHaveBeenCalledTimes(1);
  });

  it('(f) lo mismo en el alta', async () => {
    crearMock.mockReturnValue(new Promise(() => {}));
    await montar();
    await escribir('gasto-monto-input', '15000');
    const boton = screen.getByTestId('gasto-guardar');
    await act(async () => { fireEvent.press(boton); fireEvent.press(boton); });
    expect(crearMock).toHaveBeenCalledTimes(1);
  });

  it('(g) red caída: no afirma nada, deja lo escrito y el segundo intento sale', async () => {
    corregirMock.mockRejectedValueOnce(new TypeError('Network request failed'));
    await montar(original);
    await escribir('gasto-monto-input', '15000');
    await tocar('gasto-guardar');
    expect(screen.getByTestId('gasto-error')).toHaveTextContent('No pudimos confirmar si se guardó. Probá de nuevo.');
    expect(valor('gasto-monto-input')).toBe('15000');
    await tocar('gasto-guardar');
    expect(corregirMock).toHaveBeenCalledTimes(2);
    expect(onCreado).toHaveBeenCalledTimes(1);
  });

  it('(g) si tras el incierto se cancela, se relee', async () => {
    corregirMock.mockRejectedValue(new ApiError(503, 'x'));
    await montar(original);
    await escribir('gasto-monto-input', '15000');
    await tocar('gasto-guardar');
    await tocar('gasto-cancelar');
    expect(onReleer).toHaveBeenCalledTimes(1);
    expect(onCancelar).toHaveBeenCalledTimes(1);
  });

  it.each([
    [new ApiError(400, 'x', 'monto inválido'), 'monto inválido'],
    [new ApiError(409, 'x'), 'No pudimos guardar el gasto.'],
  ])('(h) un error que se sabe dice su detalle y no obliga a releer (%#)', async (error, texto) => {
    corregirMock.mockRejectedValue(error);
    await montar(original);
    await escribir('gasto-monto-input', '15000');
    await tocar('gasto-guardar');
    expect(screen.getByTestId('gasto-error')).toHaveTextContent(texto);
    await tocar('gasto-cancelar');
    expect(onReleer).not.toHaveBeenCalled();
  });

  it('no disponible lo dice; no encontrado avisa al padre', async () => {
    corregirMock.mockResolvedValueOnce({ status: 'no_disponible' });
    corregirMock.mockResolvedValueOnce({ status: 'no_encontrado' });
    await montar(original);
    await escribir('gasto-monto-input', '15000');
    await tocar('gasto-guardar');
    expect(screen.getByTestId('gasto-error')).toHaveTextContent('Todavía no se puede corregir gastos en tu copiloto.');
    await tocar('gasto-guardar');
    expect(onNoEncontrado).toHaveBeenCalledTimes(1);
    expect(onCreado).not.toHaveBeenCalled();
  });

  it('(i) con la fecha vacía no se puede guardar', async () => {
    await montar(original);
    await escribir('gasto-monto-input', '15000');
    await escribir('gasto-fecha-dia', '');
    await tocar('gasto-guardar');
    expect(corregirMock).not.toHaveBeenCalled();
    expect(onCreado).not.toHaveBeenCalled();
  });
});

describe('FormularioGasto — cortes y respuestas tardías (E1.11b)', () => {
  const corregirMock = corregirGasto as jest.MockedFunction<typeof corregirGasto>;
  const base: Gasto = {
    id: 7, monto: '1500.00', montoSugerido: null, fecha: '2026-10-14', categoria: 'otros',
    proveedor: null, medioPago: null, descripcion: null, origen: 'manual',
    creadoEn: '2026-10-14T01:00:00+00:00', imputacion: null,
  };
  const corte = () => new TypeError('Network request failed');
  let props: { onCreado: jest.Mock; onCancelar: jest.Mock; onReleer: jest.Mock; onNoEncontrado: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    crearMock.mockReset();
    corregirMock.mockReset();
    props = { onCreado: jest.fn(), onCancelar: jest.fn(), onReleer: jest.fn(), onNoEncontrado: jest.fn() };
  });

  const montar = (extra: { corrige?: Gasto; resumido?: boolean } = {}) =>
    render(
      <ThemeProvider>
        <FormularioGasto origen="manual" {...extra} {...props} />
      </ThemeProvider>,
    );
  const escribir = async (testID: string, texto: string) => {
    await act(async () => { fireEvent.changeText(screen.getByTestId(`${testID}-input`), texto); });
  };
  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.press(screen.getByTestId(testID)); });
  };
  const guardarMonto = async (monto: string) => {
    await escribir('gasto-monto', monto);
    await tocar('gasto-guardar');
  };

  it('(h) tras un corte, volver al valor original manda igual el campo', async () => {
    corregirMock.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', gasto: base });
    await montar({ corrige: base });
    await guardarMonto('15000');
    await guardarMonto('1500');
    expect(corregirMock).toHaveBeenLastCalledWith(7, { monto: '1500' });
  });

  it('(h) y con el proveedor cambiado además, van los dos', async () => {
    corregirMock.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', gasto: base });
    await montar({ corrige: base });
    await guardarMonto('15000');
    await escribir('gasto-proveedor', 'Otro');
    await guardarMonto('1500');
    expect(corregirMock).toHaveBeenLastCalledWith(7, { monto: '1500', proveedor: 'Otro' });
  });

  it('(i) dos cortes con campos distintos: el tercer pedido lleva los dos', async () => {
    corregirMock.mockRejectedValueOnce(corte()).mockRejectedValueOnce(corte())
      .mockResolvedValue({ status: 'ok', gasto: base });
    await montar({ corrige: base });
    await guardarMonto('15000');
    await escribir('gasto-proveedor', 'Otro');
    await guardarMonto('1500');
    await escribir('gasto-proveedor', '');
    await tocar('gasto-guardar');
    expect(corregirMock).toHaveBeenCalledTimes(3);
    expect(corregirMock).toHaveBeenLastCalledWith(7, { monto: '1500', proveedor: null });
  });

  /** Alta por 1.500 que se corta; se cambia a 1.600 y el reintento devuelve la de 1.500. */
  async function altaConCorte() {
    crearMock.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', gasto: base });
    await guardarMonto('1500');
    await guardarMonto('1600');
  }

  it('(j) el alta repetida que no es lo escrito se corrige sola', async () => {
    corregirMock.mockResolvedValue({ status: 'ok', gasto: { ...base, monto: '1600.00' } });
    await montar();
    await altaConCorte();
    expect(corregirMock.mock.calls).toEqual([[7, { monto: '1600' }]]);
    expect(props.onCreado).toHaveBeenCalledWith({ ...base, monto: '1600.00' }, true);
  });

  it('(k) si esa corrección se corta se dice, y el reintento repite la clave y corrige', async () => {
    corregirMock.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', gasto: base });
    await montar();
    await altaConCorte();
    expect(screen.getByTestId('gasto-error')).toHaveTextContent('No pudimos confirmar si se guardó. Probá de nuevo.');
    await tocar('gasto-guardar');
    expect(crearMock.mock.calls[2]?.[0]?.idemKey).toBe(crearMock.mock.calls[0]?.[0]?.idemKey);
    expect(corregirMock).toHaveBeenCalledTimes(2);
    expect(props.onCreado).toHaveBeenCalledTimes(1);
  });

  /** El alta corregida queda cortada y en camino; se vuelve al primer valor. */
  it('(r) tras cortarse la corrección del alta, volver al primer valor manda el importe', async () => {
    corregirMock.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', gasto: base });
    await montar();
    await altaConCorte();
    await guardarMonto('1500');
    expect(corregirMock).toHaveBeenCalledTimes(2);
    expect(corregirMock).toHaveBeenLastCalledWith(7, { monto: '1500' });
  });

  it('(r2) y con el proveedor cambiado además, van los dos', async () => {
    corregirMock.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', gasto: base });
    await montar();
    await altaConCorte();
    await escribir('gasto-proveedor', 'Otro');
    await guardarMonto('1500');
    expect(corregirMock).toHaveBeenLastCalledWith(7, { monto: '1500', proveedor: 'Otro' });
  });

  it.each([false, true])('(k2) con la corrección sin salir, «Cancelar» no dice que no se anotó (resumido=%s)', async (resumido) => {
    corregirMock.mockResolvedValue({ status: 'no_disponible' });
    await montar({ resumido });
    // En `resumido` el monto se cierra al perder el foco, no al escribir: el campo sigue abierto.
    await altaConCorte();
    expect(screen.getByTestId('gasto-error')).toHaveTextContent('Todavía no se puede corregir gastos en tu copiloto.');
    await tocar('gasto-cancelar');
    expect(props.onCreado).toHaveBeenCalledWith(base, true);
    expect(props.onCancelar).not.toHaveBeenCalled();
  });

  it('(k3) si la corrección da 404, el gasto no está: «Cancelar» cancela y relee', async () => {
    corregirMock.mockResolvedValue({ status: 'no_encontrado' });
    await montar();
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
    corregirMock.mockReturnValue(new Promise((ok, mal) => {
      terminar = () => (fallo instanceof Error ? mal(fallo) : ok(fallo));
    }));
    const vista = await montar();
    await altaConCorte();
    await vista.unmount();
    expect(props.onReleer).not.toHaveBeenCalled();
    await act(async () => { terminar(); });
    expect(props.onReleer).toHaveBeenCalledTimes(1);
  });

  it('(l) sin un corte previo no se compara nada, devuelva lo que devuelva el servidor', async () => {
    crearMock.mockResolvedValue({ status: 'ok', gasto: base });
    await montar();
    await guardarMonto('1600');
    expect(corregirMock).not.toHaveBeenCalled();
    expect(props.onCreado).toHaveBeenCalledWith(base, true);
  });

  it('(m) cerrado antes de que conteste: no se escribe nada más y se avisa como cerrado', async () => {
    let contestar: () => void = () => {};
    crearMock.mockRejectedValueOnce(corte()).mockReturnValue(new Promise((r) => {
      contestar = () => r({ status: 'ok', gasto: base });
    }));
    const vista = await montar();
    await guardarMonto('1500');
    await guardarMonto('1600');
    await tocar('gasto-cancelar');
    expect(props.onReleer).toHaveBeenCalledTimes(1);
    await vista.unmount();
    await act(async () => { contestar(); });
    expect(corregirMock).not.toHaveBeenCalled();
    expect(props.onCreado).toHaveBeenCalledWith(base, false);
  });
});

describe('FormularioGasto — importes con punto de miles (E1.45)', () => {
  const AVISO = 'Revisá el monto: escribilo como 1.500,50.';
  const gasto = { id: 7, monto: '1500.00', fecha: '2026-10-14', categoria: 'otros', proveedor: null, medioPago: null, descripcion: null } as unknown as Gasto;
  const corregirMock = corregirGasto as jest.MockedFunction<typeof corregirGasto>;

  beforeEach(() => jest.clearAllMocks());

  async function montar(props: { corrige?: Gasto; resumido?: boolean; iniciales?: { monto: string } } = {}) {
    await render(
      <ThemeProvider>
        <FormularioGasto origen="manual" onCreado={jest.fn()} onCancelar={jest.fn()} {...props} />
      </ThemeProvider>,
    );
  }
  const campo = () => screen.getByTestId('gasto-monto-input');
  const escribir = async (texto: string) => { await act(async () => { fireEvent.changeText(campo(), texto); }); };
  const salir = async () => { await act(async () => { fireEvent(campo(), 'blur'); }); };

  it('corregir un gasto de 1500.00 escribiendo «1.500» no lo cambia', async () => {
    await montar({ corrige: gasto });
    await escribir('1.500');
    await act(async () => { fireEvent.press(screen.getByTestId('gasto-guardar')); });
    expect(corregirMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('al salir del campo con «12.34.5» avisa, y con un número bueno se va (resumido=%s)', async (resumido) => {
    await montar({ resumido });
    await escribir('12.34.5');
    await salir();
    expect(screen.getByTestId('gasto-error')).toHaveTextContent(AVISO);
    await escribir('1.500,50');
    await salir();
    expect(screen.queryByTestId('gasto-error')).toBeNull();
  });
});

describe('FormularioGasto — sin respuesta y monto del ticket (E1.111)', () => {
  beforeEach(() => jest.clearAllMocks());

  async function montar(props: { iniciales?: { monto?: string; montoSugerido?: string }; resumido?: boolean }) {
    await render(
      <ThemeProvider>
        <FormularioGasto origen="foto" onCreado={jest.fn()} onCancelar={jest.fn()} {...props} />
      </ThemeProvider>,
    );
  }

  it('sin respuesta no afirma que falló, aunque el error traiga detalle', async () => {
    crearMock.mockRejectedValue(new ApiError(500, 'error interno', 'error interno'));
    await montar({ iniciales: { monto: '100' } });
    await act(async () => { fireEvent.press(screen.getByTestId('gasto-guardar')); });
    expect(screen.getByTestId('gasto-error')).toHaveTextContent('No pudimos confirmar si se guardó. Probá de nuevo.');
  });

  it.each([false, true])('el monto leído del ticket entra solo en el campo, con formato (resumido=%s)', async (resumido) => {
    await montar({ iniciales: { monto: '', montoSugerido: '12345.67' }, resumido });
    if (resumido) expect(screen.getByTestId('gasto-monto-cifra')).toHaveTextContent('$12.345,67');
    else expect(screen.getByTestId('gasto-monto-input').props.value).toBe('12345,67');
    expect(screen.queryByTestId('gasto-monto-sugerido')).toBeNull();
  });
});

describe('FormularioGasto — un monto con signo no se guarda (E1.128)', () => {
  beforeEach(() => crearMock.mockClear());

  it.each([false, true].flatMap((resumido) => ['-50', '- 50', '5-0', '\u201050', '\u201150', '\u201250', '\u201350', '\u201450', '\u201550', '\u221250', '\uFE6350', '\uFF0D50'].map((texto) => [texto, resumido] as const)))(
    '«%s» (resumido: %s): avisa al salir y no sale ningún pedido',
    async (texto, resumido) => {
      await render(
        <ThemeProvider>
          <FormularioGasto origen="manual" resumido={resumido} onCreado={jest.fn()} onCancelar={jest.fn()} />
        </ThemeProvider>,
      );
      await fireEvent.changeText(screen.getByTestId('gasto-monto-input'), texto);
      await fireEvent(screen.getByTestId('gasto-monto-input'), 'blur');
      expect(screen.getByTestId('gasto-error')).toHaveTextContent('Revisá el monto', { exact: false });
      expect(screen.getByTestId('gasto-monto-input').props.value).toBe(texto.replace(' ', ''));
      await fireEvent.press(screen.getByTestId('gasto-guardar'));
      expect(crearMock).not.toHaveBeenCalled();
    },
  );
});

describe('FormularioGasto — fecha que todavía no llegó (E1.128)', () => {
  const GASTO = {
    id: 7, monto: '100.00', categoria: 'otros', origen: 'manual', fecha: '2026-12-10',
    proveedor: null, medioPago: null, descripcion: null,
  } as unknown as Gasto;

  beforeEach(() => jest.useFakeTimers({ now: new Date('2026-12-27T23:30:00-03:00') }));
  afterEach(() => jest.useRealTimers());

  async function conFecha(fecha: string) {
    await render(
      <ThemeProvider>
        <FormularioGasto origen="manual" corrige={{ ...GASTO, fecha }} onCreado={jest.fn()} onCancelar={jest.fn()} />
      </ThemeProvider>,
    );
    return screen.queryByTestId('gasto-fecha-futura');
  }

  it.each(['2026-12-26', '2026-12-27'])('%s no avisa', async (fecha) => {
    expect(await conFecha(fecha)).toBeNull();
  });

  it.each([
    ['2026-12-28', 'Esa fecha todavía no llegó.'],
    ['2027-01-01', 'Esa fecha todavía no llegó: no va a contar en este mes.'],
    ['2030-12-28', 'Esa fecha todavía no llegó: no va a contar en este mes.'],
  ])('%s avisa y deja guardar', async (fecha, texto) => {
    expect(await conFecha(fecha)).toHaveTextContent(texto, { exact: true });
    expect(screen.getByTestId('gasto-guardar').props.accessibilityState?.disabled ?? false).toBe(false);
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
    jest.clearAllMocks();
    jest.useFakeTimers({ now: new Date('2026-12-27T12:00:00-03:00') });
  });
  afterEach(() => jest.useRealTimers());

  async function montar(props: Partial<ComponentProps<typeof FormularioGasto>> = {}) {
    await render(
      <ThemeProvider>
        <FormularioGasto origen="foto" iniciales={FOTO} onCreado={jest.fn()} onCancelar={jest.fn()} {...props} />
      </ThemeProvider>,
    );
  }
  const tocar = (id: string) => act(async () => { fireEvent.press(screen.getByTestId(id)); });
  const escribir = (id: string, v: string) => act(async () => { fireEvent.changeText(screen.getByTestId(id), v); });
  const valor = (id: string) => screen.getByTestId(id).props.value;

  it.each([false, true])('el campo nace con el total y se guarda sin tocar nada más (resumido=%s)', async (resumido) => {
    crearMock.mockResolvedValue({ status: 'ok', gasto: GUARDADO });
    await montar({ resumido });
    if (resumido) expect(screen.queryByTestId('gasto-monto-input')).toBeNull();
    else expect(valor('gasto-monto-input')).toBe('186000,00');
    expect(crearMock).not.toHaveBeenCalled();
    await tocar('gasto-guardar');
    expect(crearMock).toHaveBeenCalledTimes(1);
    expect(crearMock.mock.calls[0]![0]).toMatchObject({ monto: '186000.00', montoSugerido: '186000.00', fecha: '2026-12-02' });
  });

  it('borrado queda vacío, no vuelve solo y no deja guardar', async () => {
    await montar();
    await escribir('gasto-monto-input', '');
    await act(async () => { fireEvent(screen.getByTestId('gasto-monto-input'), 'blur'); });
    expect(valor('gasto-monto-input')).toBe('');
    expect(screen.getByTestId('gasto-guardar').props.accessibilityState?.disabled).toBe(true);
  });

  it.each([
    [false, 'No encontramos ese total entre los renglones: revisalo.'],
    [true, 'Leído de la foto: revisalo antes de guardar.'],
    [null, 'Leído de la foto: revisalo antes de guardar.'],
    [undefined, 'Leído de la foto: revisalo antes de guardar.'],
  ])('montoVisto=%s avisa sin frenar guardar', async (montoVisto, aviso) => {
    await montar({ iniciales: { ...FOTO, montoVisto } });
    expect(screen.getByTestId('gasto-monto-aviso')).toHaveTextContent(aviso);
    expect(screen.getByTestId('gasto-guardar').props.accessibilityState?.disabled).toBeFalsy();
  });

  it('el aviso se va al escribir otro monto', async () => {
    await montar();
    await escribir('gasto-monto-input', '500');
    expect(screen.queryByTestId('gasto-monto-aviso')).toBeNull();
  });

  it.each([false, true])('sin total leído no hay aviso y el campo está abierto (resumido=%s)', async (resumido) => {
    await montar({ iniciales: { monto: '', fecha: '2026-12-02' }, resumido });
    expect(valor('gasto-monto-input')).toBe('');
    expect(screen.queryByTestId('gasto-monto-aviso')).toBeNull();
  });

  it.each([false, true])('«Ver lo que leímos» abre comercio, fecha, total y renglones, sin campos (resumido=%s)', async (resumido) => {
    await montar({ resumido });
    expect(screen.queryByTestId('gasto-ticket-detalle')).toBeNull();
    await tocar('gasto-ticket-ver');
    const detalle = screen.getByTestId('gasto-ticket-detalle');
    for (const t of ['Hotel Prueba', '2 dic 2026', '$186.000,00', 'HABITACION DOBLE', 'TOTAL ARS 186.000,00']) {
      expect(detalle).toHaveTextContent(t, { exact: false });
    }
    expect(within(detalle).queryByTestId(/-input$/)).toBeNull();
  });

  it.each([false, true])('fecha que no se leyó: se dice en el detalle y en el campo hasta que se cambia (resumido=%s)', async (resumido) => {
    await montar({ iniciales: { ...FOTO, fechaLeida: false }, resumido });
    expect(screen.getByTestId('gasto-fecha-futura')).toHaveTextContent('No leímos la fecha: pusimos la del día en que mandaste la foto.', { exact: false });
    expect(screen.getByTestId('gasto-guardar').props.accessibilityState?.disabled).toBeFalsy();
    await tocar('gasto-ticket-ver');
    expect(screen.getByTestId('gasto-ticket-detalle')).toHaveTextContent('Fecha: no la leímos', { exact: false });
    expect(screen.getByTestId('gasto-ticket-detalle')).not.toHaveTextContent('2 dic 2026', { exact: false });
  });

  it.each([false, true])('fecha que no se leyó: al cambiarla se va el aviso (resumido=%s)', async (resumido) => {
    await montar({ iniciales: { ...FOTO, fechaLeida: false }, resumido });
    if (resumido) await tocar('gasto-fecha-cambiar');
    await escribir('gasto-fecha-dia', '05');
    expect(screen.queryByText(/No leímos la fecha/)).toBeNull();
  });

  it('fecha que no se leyó y de otro mes: se leen los dos avisos', async () => {
    await montar({ iniciales: { ...FOTO, fecha: '2026-11-30', fechaLeida: false } });
    expect(screen.getByTestId('gasto-fecha-futura')).toHaveTextContent('No leímos la fecha: pusimos la del día en que mandaste la foto. Va a contar en noviembre de 2026.', { exact: false });
  });

  it.each([true, undefined])('fechaLeida=%s: queda como hoy', async (fechaLeida) => {
    await montar({ iniciales: { ...FOTO, fechaLeida } });
    expect(screen.queryByText(/No leímos la fecha/)).toBeNull();
    await tocar('gasto-ticket-ver');
    expect(screen.getByTestId('gasto-ticket-detalle')).toHaveTextContent('2 dic 2026', { exact: false });
  });

  it('sin renglones muestra el resto', async () => {
    await montar({ iniciales: { ...FOTO, renglones: undefined } });
    await tocar('gasto-ticket-ver');
    expect(screen.getByTestId('gasto-ticket-detalle')).toHaveTextContent('Hotel Prueba', { exact: false });
    expect(screen.queryByText('Renglones del ticket')).toBeNull();
  });

  it('muestra 60 renglones como máximo', async () => {
    await montar({ iniciales: { ...FOTO, renglones: Array.from({ length: 70 }, (_, i) => `renglon ${i + 1}.`) } });
    await tocar('gasto-ticket-ver');
    expect(screen.getByText('renglon 60.')).toBeTruthy();
    expect(screen.queryByText('renglon 61.')).toBeNull();
  });

  it('una propuesta dictada muestra la fecha y no el detalle del ticket', async () => {
    await montar({ origen: 'voz', iniciales: { monto: '100', fecha: '2026-12-26' } });
    expect(valor('gasto-fecha-dia')).toBe('26');
    expect(screen.queryByTestId('gasto-ticket-ver')).toBeNull();
    expect(screen.queryByTestId('gasto-monto-aviso')).toBeNull();
  });

  it('la fecha corregida es la que se manda', async () => {
    crearMock.mockResolvedValue({ status: 'ok', gasto: GUARDADO });
    await montar();
    await escribir('gasto-fecha-dia', '05');
    await tocar('gasto-guardar');
    expect(crearMock.mock.calls[0]![0]).toMatchObject({ fecha: '2026-12-05' });
  });

  it('en el resumen la fecha es una fila, se abre y queda abierta', async () => {
    await montar({ resumido: true });
    expect(screen.getByTestId('gasto-fecha-cambiar')).toHaveTextContent('2 dic 2026', { exact: false });
    await tocar('gasto-fecha-cambiar');
    await escribir('gasto-fecha-dia', '05');
    expect(valor('gasto-fecha-dia')).toBe('05');
  });

  it.each([false, true])('borrar la fecha leída no deja guardar (resumido=%s)', async (resumido) => {
    await montar({ resumido });
    if (resumido) await tocar('gasto-fecha-cambiar');
    await escribir('gasto-fecha-dia', '');
    expect(screen.getByTestId('gasto-guardar').props.accessibilityState?.disabled).toBe(true);
  });

  it('en el reintento sin respuesta se corrige con la fecha corregida', async () => {
    crearMock
      .mockRejectedValueOnce(new ApiError(500, 'x', 'x'))
      .mockResolvedValueOnce({ status: 'ok', gasto: GUARDADO });
    jest.mocked(corregirGasto).mockResolvedValue({ status: 'ok', gasto: GUARDADO });
    await montar();
    await tocar('gasto-guardar');
    await escribir('gasto-fecha-dia', '05');
    await tocar('gasto-guardar');
    expect(jest.mocked(corregirGasto)).toHaveBeenCalledWith(7, { fecha: '2026-12-05' });
  });

  it('el reintento del alta a mano no manda fecha', async () => {
    crearMock
      .mockRejectedValueOnce(new ApiError(500, 'x', 'x'))
      .mockResolvedValueOnce({ status: 'ok', gasto: { ...GUARDADO, origen: 'manual', monto: '100', proveedor: null } });
    jest.mocked(corregirGasto).mockResolvedValue({ status: 'ok', gasto: GUARDADO });
    await montar({ origen: 'manual', iniciales: undefined });
    await escribir('gasto-monto-input', '100');
    await tocar('gasto-guardar');
    await escribir('gasto-monto-input', '200');
    await tocar('gasto-guardar');
    expect(crearMock.mock.calls[0]![0]).not.toHaveProperty('fecha');
    expect(jest.mocked(corregirGasto)).toHaveBeenCalledWith(7, { monto: '200' });
    expect(screen.queryByTestId('gasto-fecha')).toBeNull();
  });

  it.each([
    ['2026-09-30', 'Va a contar en septiembre de 2026.'],
    ['2025-12-30', 'Va a contar en diciembre de 2025.'],
    ['2026-12-28', 'Esa fecha todavía no llegó.'],
  ])('fecha %s: un solo aviso, también al corregir', async (fecha, aviso) => {
    await montar({ iniciales: { ...FOTO, fecha } });
    expect(screen.getByTestId('gasto-fecha-futura')).toHaveTextContent(aviso);
    await render(
      <ThemeProvider>
        <FormularioGasto origen="manual" corrige={{ ...GUARDADO, fecha }} onCreado={jest.fn()} onCancelar={jest.fn()} />
      </ThemeProvider>,
    );
    expect(screen.getAllByTestId('gasto-fecha-futura').at(-1)).toHaveTextContent(aviso);
  });

  it('el ejemplo del campo vacío no se confunde con un importe', async () => {
    await montar({ origen: 'manual', iniciales: undefined });
    expect(screen.getByTestId('gasto-monto-input').props.placeholder).toBe('Ej.: 15.000,50');
  });
});

describe('FormularioGasto — una fecha dudosa se pregunta antes de guardar (E1.170)', () => {
  const PREGUNTA = 'La fecha es 22 de septiembre de 2025. ¿Está bien?';
  const VIEJA = { monto: '1500.00', fecha: '2025-09-22' };
  const GUARDADO = { id: 7, monto: '1500.00', categoria: 'otros', origen: 'foto', fecha: '2025-09-22' } as unknown as Gasto;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ now: new Date('2026-12-31T12:00:00-03:00') });
    crearMock.mockResolvedValue({ status: 'ok', gasto: GUARDADO });
  });
  afterEach(() => jest.useRealTimers());

  async function montar(props: Partial<ComponentProps<typeof FormularioGasto>> = {}) {
    await render(
      <ThemeProvider>
        <FormularioGasto origen="foto" iniciales={VIEJA} onCreado={jest.fn()} onCancelar={jest.fn()} {...props} />
      </ThemeProvider>,
    );
  }
  const tocar = (id: string) => act(async () => { fireEvent.press(screen.getByTestId(id)); });
  const escribir = (id: string, v: string) => act(async () => { fireEvent.changeText(screen.getByTestId(id), v); });
  const acomodar = () => act(async () => { jest.advanceTimersByTime(600); });

  describe.each([
    ['foto', false],
    ['foto', true],
    ['voz', false],
    ['voz', true],
  ] as const)('origen=%s resumido=%s', (origen, resumido) => {
    it('Guardar no manda nada y pregunta', async () => {
      await montar({ origen, resumido });
      await tocar('gasto-guardar');
      expect(crearMock).not.toHaveBeenCalled();
      expect(screen.getByText(PREGUNTA)).toBeTruthy();
      expect(screen.queryByTestId('gasto-guardar')).toBeNull();
    });

    it('«Sí, es esa» guarda una sola vez con esa fecha, aun con doble toque', async () => {
      await montar({ origen, resumido });
      await tocar('gasto-guardar');
      await tocar('gasto-fecha-si');
      expect(crearMock).not.toHaveBeenCalled();
      await acomodar();
      const si = screen.getByTestId('gasto-fecha-si');
      await act(async () => {
        fireEvent.press(si);
        fireEvent.press(si);
      });
      expect(crearMock).toHaveBeenCalledTimes(1);
      expect(crearMock.mock.calls[0]![0]).toMatchObject({ fecha: '2025-09-22' });
    });

    it('«Cambiarla» y una fecha escrita a mano guardan sin volver a preguntar', async () => {
      await montar({ origen, resumido });
      await tocar('gasto-guardar');
      await acomodar();
      await tocar('gasto-fecha-cambiarla');
      expect(crearMock).not.toHaveBeenCalled();
      await escribir('gasto-fecha-anio', '2026');
      await tocar('gasto-guardar');
      expect(crearMock).toHaveBeenCalledTimes(1);
      expect(crearMock.mock.calls[0]![0]).toMatchObject({ fecha: '2026-09-22' });
    });
  });

  it.each([false, true])('una fecha vieja escrita a mano no pregunta (resumido=%s)', async (resumido) => {
    await montar({ iniciales: { monto: '1500.00', fecha: '2026-12-30' }, resumido });
    if (resumido) await tocar('gasto-fecha-cambiar');
    await escribir('gasto-fecha-anio', '2025');
    await tocar('gasto-guardar');
    expect(crearMock).toHaveBeenCalledTimes(1);
  });

  it('el alta a mano no pregunta', async () => {
    await montar({ origen: 'manual', iniciales: undefined });
    await escribir('gasto-monto-input', '1500');
    await tocar('gasto-guardar');
    expect(crearMock).toHaveBeenCalledTimes(1);
  });

  it('corregir un gasto viejo no pregunta', async () => {
    await montar({ origen: 'manual', iniciales: undefined, corrige: { ...GUARDADO, fecha: '2025-09-22' } });
    await tocar('gasto-guardar');
    expect(screen.queryByTestId('gasto-fecha-pregunta')).toBeNull();
  });
});

describe('FormularioGasto — al irse la pregunta de la fecha, «Cancelar» espera (E1.170)', () => {
  const PROPUESTA = leerGastoPropuesto({
    kind: 'gasto_propuesto',
    data: { monto: '1500.00', fecha: '2025-09-22', categoria: 'otros', origen: 'voz' },
  })!;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ now: new Date('2026-12-31T12:00:00-03:00') });
    crearMock.mockReturnValue(new Promise(() => {}));
  });
  afterEach(() => jest.useRealTimers());

  const tocar = (id: string) => act(async () => { fireEvent.press(screen.getByTestId(id)); });
  const acomodar = () => act(async () => { jest.advanceTimersByTime(600); });

  describe.each(['chat', 'gastos'] as const)('en %s', (donde) => {
    const onCancelar = jest.fn();
    const cancelado = () =>
      donde === 'chat' ? screen.queryByText('No lo anotamos.') != null : onCancelar.mock.calls.length > 0;

    async function preguntar() {
      await render(
        <ThemeProvider>
          {donde === 'chat' ? (
            <TarjetaGastoPropuesto propuesta={PROPUESTA} />
          ) : (
            <FormularioGasto origen="voz" iniciales={{ monto: '1500.00', fecha: '2025-09-22' }} onCreado={jest.fn()} onCancelar={onCancelar} />
          )}
        </ThemeProvider>,
      );
      await tocar('gasto-guardar');
      await acomodar();
    }

    it('(j) «Sí, es esa» y enseguida «Cancelar»: no cancela, un solo pedido y se ve que no se pudo confirmar', async () => {
      let cortar: (e: Error) => void = () => {};
      crearMock.mockReturnValue(new Promise((_r, reject) => { cortar = reject; }));
      await preguntar();
      await tocar('gasto-fecha-si');
      await tocar('gasto-cancelar');
      await act(async () => { cortar(new TypeError('Network request failed')); });
      expect(cancelado()).toBe(false);
      expect(crearMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('gasto-error')).toHaveTextContent('No pudimos confirmar si se guardó. Probá de nuevo.');
    });

    it('(k) «Cambiarla» y enseguida «Cancelar»: sigue abierto con lo leído', async () => {
      await preguntar();
      await tocar('gasto-fecha-cambiarla');
      await tocar('gasto-cancelar');
      expect(cancelado()).toBe(false);
      expect(screen.getByTestId('gasto-guardar')).toBeTruthy();
    });

    it('(l) pasada la espera, «Cancelar» cancela', async () => {
      await preguntar();
      await tocar('gasto-fecha-cambiarla');
      await acomodar();
      await tocar('gasto-cancelar');
      expect(cancelado()).toBe(true);
    });

    it('(m) sin pregunta, «Cancelar» responde al primer toque', async () => {
      await render(
        <ThemeProvider>
          {donde === 'chat' ? (
            <TarjetaGastoPropuesto propuesta={PROPUESTA} />
          ) : (
            <FormularioGasto origen="voz" iniciales={{ monto: '1500.00', fecha: '2025-09-22' }} onCreado={jest.fn()} onCancelar={onCancelar} />
          )}
        </ThemeProvider>,
      );
      await tocar('gasto-cancelar');
      expect(cancelado()).toBe(true);
    });

    it('(n) con el reloj atrasado después de la pregunta, «Cancelar» responde', async () => {
      await preguntar();
      await tocar('gasto-fecha-cambiarla');
      jest.setSystemTime(Date.now() - 3_600_000);
      await tocar('gasto-cancelar');
      expect(cancelado()).toBe(true);
    });

    beforeEach(() => onCancelar.mockClear());
  });
});
