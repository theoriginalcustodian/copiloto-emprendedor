jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, crearGasto: jest.fn(), corregirGasto: jest.fn() };
});

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { ApiError, corregirGasto, crearGasto, ETIQUETA_ORIGEN_GASTO, type Gasto, type OrigenGasto } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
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
    expect(valor('gasto-monto-input')).toBe('1500.00');
    expect(valor('gasto-fecha-dia')).toBe('14');
    expect(valor('gasto-fecha-mes')).toBe('10');
    expect(valor('gasto-fecha-anio')).toBe('2026');
    await tocar('gasto-guardar');
    expect(corregirMock).not.toHaveBeenCalled();
    expect(onCreado).toHaveBeenCalledWith(original);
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
