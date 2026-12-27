import { createRef } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, act } from '@testing-library/react-native';

import {
  ApiError,
  anularComprobante,
  estadoAnulacion,
  listarComprobantes,
  type Comprobante,
  type EstadoAnulacion,
} from '@copiloto/core';

jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    listarComprobantes: jest.fn(),
    anularComprobante: jest.fn(),
    estadoAnulacion: jest.fn(),
    confirmarAnulacion: jest.fn(),
  };
});

import { ThemeProvider } from '../../theme/ThemeProvider';
import { SeccionMisComprobantes, type SeccionMisComprobantesHandle } from './SeccionMisComprobantes';

const CUIT = '20111111112';
const TESTID = 'facturacion-mis-comprobantes';
// tipoCbte-puntoVenta-nro del comprobante de abajo.
const CLAVE = '11-6-8';
// El id de la anulación = la fórmula del backend (`make_iniciar_anulacion`).
const ID_ANULACION = `${CUIT}-11-6-8`;

function comprobanteMock(over: Partial<Comprobante> = {}): Comprobante {
  return {
    cuit: CUIT,
    tipoCbte: 11,
    puntoVenta: 6,
    nro: 8,
    cae: '86294776469171',
    caeVto: '2026-08-01',
    fechaEmision: '2026-07-21T00:00:00Z',
    total: '1000.00',
    estado: 'emitida',
    pdfUrl: null,
    cbteAsocNro: null,
    ...over,
  } as Comprobante;
}

const estadoEsperando: EstadoAnulacion = {
  paso: 'esperando_confirmacion',
  original: null,
  errores: [],
  resultado: null,
  motivo: null,
  terminado: false,
  marcada: false,
};

function montar() {
  return render(
    <ThemeProvider>
      <SeccionMisComprobantes cuit={CUIT} onVerDetalle={() => {}} />
    </ThemeProvider>,
  );
}

async function abrirAnulacion() {
  await waitFor(() => expect(screen.getByTestId(`${TESTID}-anular-${CLAVE}`)).toBeTruthy());
  fireEvent.press(screen.getByTestId(`${TESTID}-anular-${CLAVE}`));
}

describe('SeccionMisComprobantes — anulación derivada del comprobante', () => {
  beforeEach(() => {
    jest.mocked(listarComprobantes).mockReset().mockResolvedValue({ status: 'ok', comprobantes: [comprobanteMock()] });
    jest.mocked(anularComprobante).mockReset();
    jest.mocked(estadoAnulacion).mockReset().mockRejectedValue(new ApiError(404, 'anulación no encontrada'));
  });

  it('al abrir el flujo consulta el id DERIVADO del comprobante (cuit-tipo-pv-nro), una sola vez', async () => {
    montar();
    await abrirAnulacion();

    await waitFor(() => expect(estadoAnulacion).toHaveBeenCalledWith(ID_ANULACION));
    expect(estadoAnulacion).toHaveBeenCalledTimes(1);
  });

  it('404 = no hay anulación en curso: se ofrece «Sí, anular» y no se pinta ningún error', async () => {
    montar();
    await abrirAnulacion();

    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anulacion-${CLAVE}-si`)).toBeTruthy());
    expect(screen.queryByTestId(`${TESTID}-error`)).toBeNull();
  });

  it('una anulación en curso en esperando_confirmacion retoma en «Confirmar», no en «Sí, anular»', async () => {
    jest.mocked(estadoAnulacion).mockReset().mockResolvedValue(estadoEsperando);
    montar();
    await abrirAnulacion();

    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anulacion-${CLAVE}-confirmar`)).toBeTruthy());
    expect(screen.queryByTestId(`${TESTID}-anulacion-${CLAVE}-si`)).toBeNull();
  });

  /**
   * 🔴 DoD de A3: recargar la app entre «Sí, anular» y «Confirmar» NO vuelve a ofrecer «Sí, anular» para
   * esa factura. Se simula la recarga desmontando y remontando la sección: el estado en memoria se pierde,
   * y lo único que queda es lo que el backend contesta.
   *
   * Control positivo: sin la consulta previa (`consultarPrevia`) (el `useState` pelado de antes), este
   * test da ROJO — ver el registro de mutación en el avance de A3.
   */
  it('recargar entre «Sí, anular» y «Confirmar» retoma en «Confirmar» (no vuelve a «Sí, anular»)', async () => {
    jest.mocked(anularComprobante).mockResolvedValue({ status: 'ok', ok: true, anulacionId: ID_ANULACION });
    montar();
    await abrirAnulacion();
    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anulacion-${CLAVE}-si`)).toBeTruthy());
    fireEvent.press(screen.getByTestId(`${TESTID}-anulacion-${CLAVE}-si`));
    await waitFor(() => expect(anularComprobante).toHaveBeenCalled());

    // «Recarga»: el backend ya tiene la NC en curso; el estado en memoria de la pantalla se pierde.
    // await es EMPÍRICO, no derivado: sin él, este caso falla con «waitFor was aborted by cleanup» (medido
    // 4/10 en CI-like, 2/2 local; con él, 10/10 verde). El mecanismo exacto de RNTL 14 no está aislado:
    // si alguien quita el await «por simplificar», el flake vuelve. Main rojo desde #803.
    await cleanup();
    jest.mocked(estadoAnulacion).mockReset().mockResolvedValue(estadoEsperando);
    montar();
    await abrirAnulacion();

    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anulacion-${CLAVE}-confirmar`)).toBeTruthy());
    expect(screen.queryByTestId(`${TESTID}-anulacion-${CLAVE}-si`)).toBeNull();
  });
});

/**
 * 🔴 `F1.3` del sprint «app lista para usuarios reales» (issue #1015) — **el caso HOSTIL del
 * predicado `esAnulable`**. Mitad mobile; la de web es el gemelo
 * (`apps/copiloto-web/src/modules/facturacion/SeccionMisComprobantes.test.tsx`).
 *
 * El control estaba escrito (`esAnulable` = `estado === 'emitida'`) y **nada lo ejercitaba**: los
 * tests de arriba sólo construyen comprobantes `emitida`, así que `return true` los dejaba a todos
 * verdes. El síntoma era ofrecer **anular una nota de crédito** — anular la anulación.
 *
 * ⚠️ El predicado vive DOS veces, una por app: `SeccionMisComprobantes.tsx:26` acá y `:24` en web.
 * Por eso el test va en las dos mitades y no en una — un fix que viaje a una sola deja el agujero
 * abierto en la otra, y el verde de la que sí lo tiene lo tapa.
 *
 * Los tres estados van en la MISMA lista a propósito: un test que renderiza sólo la NC pasa igual
 * si la sección no renderizó nada. El botón de la `emitida` es el control positivo interno.
 */
describe('SeccionMisComprobantes — sólo una factura emitida se puede anular', () => {
  const EMITIDA = '11-6-8';
  const NOTA_CREDITO = '13-6-9';
  const ANULADA = '11-6-10';

  beforeEach(() => {
    jest
      .mocked(listarComprobantes)
      .mockReset()
      .mockResolvedValue({
        status: 'ok',
        comprobantes: [
          comprobanteMock(),
          comprobanteMock({ tipoCbte: 13, nro: 9, estado: 'nota_credito' }),
          comprobanteMock({ nro: 10, estado: 'anulada' }),
        ],
      });
    jest.mocked(anularComprobante).mockReset();
    jest.mocked(estadoAnulacion).mockReset().mockRejectedValue(new ApiError(404, 'anulación no encontrada'));
  });

  it('una nota de crédito NO ofrece «Anular» — y la factura emitida de al lado SÍ', async () => {
    montar();

    // Control positivo interno: sin esto, un `queryByTestId` null no distingue «el filtro filtró»
    // de «la lista nunca se renderizó».
    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anular-${EMITIDA}`)).toBeTruthy());

    expect(screen.queryByTestId(`${TESTID}-anular-${NOTA_CREDITO}`)).toBeNull();
  });

  it('un comprobante ya anulado tampoco ofrece «Anular»', async () => {
    montar();
    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anular-${EMITIDA}`)).toBeTruthy());

    expect(screen.queryByTestId(`${TESTID}-anular-${ANULADA}`)).toBeNull();
  });
});

describe('SeccionMisComprobantes — «Cargar más» (E1.21b)', () => {
  /** Una respuesta que se contesta a mano, para que llegue después de otra. */
  function retenida<T>() {
    let soltar!: (v: T) => void;
    const promesa = new Promise<T>((resolve) => { soltar = resolve; });
    return {
      promesa,
      contestar: (v: T) => act(async () => { soltar(v); }),
    };
  }
  
  const fila = (nro: number) => comprobanteMock({ nro });
  const pagina = (nros: number[], cursor?: string) => ({
    status: 'ok' as const,
    comprobantes: nros.map(fila),
    ...(cursor ? { cursor } : {}),
  });
  const listar = jest.mocked(listarComprobantes);
  const visibles = () =>
    screen.queryAllByTestId(new RegExp(`^${TESTID}-fila-`)).map((f) => String(f.props.testID).split('-').pop());

  beforeEach(() => {
    listar.mockReset().mockImplementation(async (_cuit, _limite, cursor) =>
      cursor === 'c2' ? pagina([3, 4]) : pagina([1, 2], 'c2'),
    );
    jest.mocked(anularComprobante).mockReset().mockResolvedValue({ status: 'ok', ok: true, anulacionId: 'x' });
    jest.mocked(estadoAnulacion).mockReset().mockRejectedValue(new ApiError(404, 'no hay'));
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  async function empezar() {
    const ref = createRef<SeccionMisComprobantesHandle>();
    await render(
      <ThemeProvider>
        <SeccionMisComprobantes ref={ref} cuit={CUIT} onVerDetalle={() => {}} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(visibles()).toEqual(['1', '2']));
    return ref;
  }
  const tocar = async (testID: string) => {
    await act(async () => {
      fireEvent.press(screen.getByTestId(testID));
    });
  };

  it('(e) agrega abajo, y anular uno de la segunda página pide sobre ése', async () => {
    await empezar();
    await tocar('comprobantes-cargar-mas');

    expect(visibles()).toEqual(['1', '2', '3', '4']);
    expect(screen.queryByTestId('comprobantes-cargar-mas')).toBeNull();
    expect(listar).toHaveBeenLastCalledWith(CUIT, 50, 'c2');
    await tocar(`${TESTID}-anular-11-6-3`);
    await tocar(`${TESTID}-anulacion-11-6-3-si`);
    expect(anularComprobante).toHaveBeenCalledWith({ cuit: CUIT, tipoCbte: 11, puntoVenta: 6, nro: 3 });
  });

  it('(f) recargar con una página en vuelo deja sólo la primera página nueva, con el botón', async () => {
    const ref = await empezar();
    const masVieja = retenida<ReturnType<typeof pagina>>();
    listar.mockReturnValueOnce(masVieja.promesa);
    await tocar('comprobantes-cargar-mas');
    // Además de la página, una relectura anterior que todavía no contestó.
    const relecturaVieja = retenida<ReturnType<typeof pagina>>();
    listar.mockReturnValueOnce(relecturaVieja.promesa);
    await act(async () => { void ref.current!.recargar(); });
    await act(async () => { await ref.current!.recargar(); });

    await masVieja.contestar(pagina([3]));
    await relecturaVieja.contestar(pagina([9]));

    expect(visibles()).toEqual(['1', '2']);
    expect(screen.getByTestId('comprobantes-cargar-mas')).toBeEnabled();
  });

  it('(f2) recargar con el panel en la segunda página lo cierra y no consulta más', async () => {
    const ref = await empezar();
    await tocar('comprobantes-cargar-mas');
    jest.mocked(estadoAnulacion).mockResolvedValue({ ...estadoEsperando, paso: 'emitiendo_nota_credito' });
    jest.useFakeTimers();
    await tocar(`${TESTID}-anular-11-6-3`);
    expect(screen.getByTestId(`${TESTID}-anulacion-11-6-3-espera`)).toBeTruthy();

    await act(async () => { await ref.current!.recargar(); });

    expect(screen.queryByTestId(`${TESTID}-anulacion-11-6-3`)).toBeNull();
    const consultas = jest.mocked(estadoAnulacion).mock.calls.length;
    await act(async () => { await jest.advanceTimersByTimeAsync(6000); });
    expect(estadoAnulacion).toHaveBeenCalledTimes(consultas);
  });

  it('(f2) con el panel en la primera página, recargar lo deja abierto', async () => {
    const ref = await empezar();
    await tocar(`${TESTID}-anular-11-6-1`);
    await act(async () => { await ref.current!.recargar(); });

    expect(screen.getByTestId(`${TESTID}-anulacion-11-6-1-si`)).toBeTruthy();
  });
});

describe('SeccionMisComprobantes — no poder preguntar no es «no hay» (F32)', () => {
  it.each([
    ['sin red', () => jest.mocked(listarComprobantes).mockRejectedValue(new TypeError('Network request failed'))],
    ['ruta sin montar', () => jest.mocked(listarComprobantes).mockResolvedValue({ status: 'no_disponible' })],
  ])('%s: lo dice y ofrece probar de nuevo', async (_, preparar) => {
    jest.mocked(listarComprobantes).mockReset();
    preparar();
    await render(
      <ThemeProvider>
        <SeccionMisComprobantes cuit={CUIT} onVerDetalle={() => {}} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByText('No pudimos cargar tus comprobantes.')).toBeTruthy());
    expect(screen.queryByText(/Todavía no hay/)).toBeNull();

    jest.mocked(listarComprobantes).mockResolvedValue({ status: 'ok', comprobantes: [] });
    await fireEvent.press(screen.getByText('Probar de nuevo'));
    await waitFor(() => expect(screen.getByTestId(`${TESTID}-vacio`)).toBeTruthy());
  });
});

describe('SeccionMisComprobantes — falla la recarga en segundo plano', () => {
  it.each([
    ['sin red', () => jest.mocked(listarComprobantes).mockRejectedValue(new Error('sin red'))],
    ['no disponible', () => jest.mocked(listarComprobantes).mockResolvedValue({ status: 'no_disponible' })],
  ])('%s: la lista que se veía se queda, avisa y se puede reintentar', async (_, fallar) => {
    jest.mocked(listarComprobantes).mockReset().mockResolvedValue({ status: 'ok', comprobantes: [comprobanteMock()] });
    const ref = createRef<SeccionMisComprobantesHandle>();
    await render(
      <ThemeProvider>
        <SeccionMisComprobantes ref={ref} cuit={CUIT} onVerDetalle={() => {}} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId(`${TESTID}-fila-${CLAVE}`)).toBeTruthy());

    fallar();
    await act(async () => { await ref.current!.recargar(); });
    expect(screen.getByTestId(`${TESTID}-fila-${CLAVE}`)).toBeTruthy();
    expect(screen.getByText('No pudimos actualizar tus comprobantes.')).toBeTruthy();

    jest.mocked(listarComprobantes).mockResolvedValue({ status: 'ok', comprobantes: [comprobanteMock()] });
    await act(async () => { fireEvent.press(screen.getByText('Probar de nuevo')); });
    await waitFor(() => expect(screen.queryByText('No pudimos actualizar tus comprobantes.')).toBeNull());
  });
});

describe('SeccionMisComprobantes — lo que se lee (E1.127)', () => {
  beforeEach(() => {
    jest.mocked(estadoAnulacion).mockReset().mockRejectedValue(new ApiError(404, 'anulación no encontrada'));
  });

  it('dice «Nota de crédito», nunca `nota_credito`', async () => {
    jest.mocked(listarComprobantes).mockReset().mockResolvedValue({
      status: 'ok',
      comprobantes: [comprobanteMock({ tipoCbte: 13, estado: 'nota_credito' })],
    });
    await montar();
    await waitFor(() => expect(screen.getByText(/· Nota de crédito$/)).toBeTruthy());
    expect(screen.queryByText(/nota_credito/)).toBeNull();
  });

  it('la pregunta de anular no muestra «--»', async () => {
    jest.mocked(listarComprobantes).mockReset().mockResolvedValue({ status: 'ok', comprobantes: [comprobanteMock()] });
    await montar();
    await abrirAnulacion();
    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anulacion-${CLAVE}-aviso`)).toHaveTextContent('Anular emite una nota de crédito: otro comprobante fiscal que neutraliza esta factura. No se borra.'));
  });
});
