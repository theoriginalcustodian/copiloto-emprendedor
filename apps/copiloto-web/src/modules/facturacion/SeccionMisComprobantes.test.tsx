import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Partial mock: sólo la red. Mismo arnés que el gemelo de mobile
 *  (`apps/mobile/src/modules/facturacion/SeccionMisComprobantes.test.tsx`). */
vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return {
    ...original,
    listarComprobantes: vi.fn(),
    anularComprobante: vi.fn(),
    estadoAnulacion: vi.fn(),
    confirmarAnulacion: vi.fn(),
  };
});

import {
  ApiError,
  anularComprobante,
  estadoAnulacion,
  listarComprobantes,
  type Comprobante,
  type EstadoAnulacion,
} from '@copiloto/core';

import '../../design-system/themes.css';
import { SeccionMisComprobantes, type SeccionMisComprobantesHandle } from './SeccionMisComprobantes';

const CUIT = '20111111112';
const TESTID = 'facturacion-mis-comprobantes';
/** tipoCbte-puntoVenta-nro del comprobante de abajo. */
const CLAVE = '11-6-8';
/** El id de la anulación = la fórmula del backend (`web.py:447`), derivada en la UI. */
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
  return render(<SeccionMisComprobantes cuit={CUIT} onVerDetalle={() => {}} />);
}

async function abrirAnulacion() {
  await waitFor(() => expect(screen.getByTestId(`${TESTID}-anular-${CLAVE}`)).toBeTruthy());
  fireEvent.click(screen.getByTestId(`${TESTID}-anular-${CLAVE}`));
}

/**
 * A3 · `BL-V31` — **la mitad web del gemelo**. El fix de mobile (FE1) y éste son el mismo código: la
 * anulación en curso NO se cachea en el dispositivo, se le pregunta al backend con un id **derivado**
 * del comprobante. Si el fix viajara sólo en una de las dos apps, el agujero seguiría vivo en la otra
 * — por eso el contrato pide las dos mitades juntas.
 */
describe('SeccionMisComprobantes — anulación derivada del comprobante (web)', () => {
  beforeEach(() => {
    vi.mocked(listarComprobantes).mockReset().mockResolvedValue({ status: 'ok', comprobantes: [comprobanteMock()] });
    vi.mocked(anularComprobante).mockReset();
    vi.mocked(estadoAnulacion).mockReset().mockRejectedValue(new ApiError(404, 'anulación no encontrada'));
  });

  it('al abrir el flujo consulta el id DERIVADO del comprobante (cuit-tipo-pv-nro), una sola vez', async () => {
    montar();
    await abrirAnulacion();

    await waitFor(() => expect(estadoAnulacion).toHaveBeenCalledWith(ID_ANULACION));
    // «Una consulta, no N»: 50 comprobantes en el listado no son 50 requests.
    expect(estadoAnulacion).toHaveBeenCalledTimes(1);
  });

  it('404 = no hay anulación en curso: se ofrece «Sí, anular» y no se pinta ningún error', async () => {
    montar();
    await abrirAnulacion();

    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anulacion-${CLAVE}-si`)).toBeTruthy());
    // El 404 es la respuesta NORMAL acá: pintarlo como fallo pondría un error en el camino feliz.
    expect(screen.queryByTestId(`${TESTID}-error`)).toBeNull();
  });

  it('una anulación en curso en esperando_confirmacion retoma en «Confirmar», no en «Sí, anular»', async () => {
    vi.mocked(estadoAnulacion).mockReset().mockResolvedValue(estadoEsperando);
    montar();
    await abrirAnulacion();

    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anulacion-${CLAVE}-confirmar`)).toBeTruthy());
    expect(screen.queryByTestId(`${TESTID}-anulacion-${CLAVE}-si`)).toBeNull();
  });

  /**
   * 🔴 DoD de A3: recargar la pestaña entre «Sí, anular» y «Confirmar» NO vuelve a ofrecer «Sí, anular»
   * para esa factura. La recarga se simula desmontando y remontando la sección: el estado en memoria se
   * pierde y lo único que queda es lo que el backend contesta.
   *
   * Control positivo: con la derivación anulada (`pedirAnulacion` sin la consulta, el `useState` pelado
   * de antes) este test da ROJO — medido por efecto, con la mutación registrada en el `avance_` de A3.
   */
  it('recargar entre «Sí, anular» y «Confirmar» retoma en «Confirmar» (no vuelve a «Sí, anular»)', async () => {
    vi.mocked(anularComprobante).mockResolvedValue({ status: 'ok', ok: true, anulacionId: ID_ANULACION });
    montar();
    await abrirAnulacion();
    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anulacion-${CLAVE}-si`)).toBeTruthy());
    fireEvent.click(screen.getByTestId(`${TESTID}-anulacion-${CLAVE}-si`));
    await waitFor(() => expect(anularComprobante).toHaveBeenCalled());

    // «Recarga»: el backend ya tiene la nota de crédito en curso; el estado en memoria se pierde.
    // `cleanup()` va SIN `await` a propósito, y la asimetría con el gemelo de `apps/mobile` es medida,
    // no estilística: acá RTL 16.3.2 define `cleanup` SÍNCRONO (`dist/pure.js:301`) y
    // `@testing-library/dom` no tiene cola de aborto (0 hits de `cleanupQueue`), así que no hay nada que
    // esperar. El gemelo de mobile SÍ necesita `await`: RNTL 14.0.1 lo define `async` (`dist/cleanup.js:11`)
    // y sin él el test falla 4 de 10 corridas con «waitFor was aborted by cleanup» (medido 2026-10-06,
    // 10 corridas por variante: 6/10 verdes sin el fix, 10/10 con el fix).
    // NO propagar ese `await` acá por simetría: sería un await sobre una función síncrona justificado
    // con una razón falsa. Si algún día RTL adopta la cola de aborto, este comentario queda falso y
    // detectable, que es exactamente lo que un `await` silencioso no daría.
    cleanup();
    await new Promise((r) => setTimeout(r, 0));
    vi.mocked(estadoAnulacion).mockReset().mockResolvedValue(estadoEsperando);
    montar();
    await abrirAnulacion();

    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anulacion-${CLAVE}-confirmar`)).toBeTruthy());
    expect(screen.queryByTestId(`${TESTID}-anulacion-${CLAVE}-si`)).toBeNull();
  });
});

/**
 * 🔴 `F1.3` del sprint «app lista para usuarios reales» (issue #1015) — **el caso HOSTIL del
 * predicado `esAnulable`**, que hasta hoy no existía en ninguna de las dos apps.
 *
 * El control ya estaba escrito (`esAnulable` = `estado === 'emitida'`, arriba en este módulo) pero
 * **nada lo ejercitaba**: los tests de arriba sólo construyen comprobantes `emitida`, así que
 * cambiar el predicado por `return true` los dejaba a TODOS verdes. Un control especificado y no
 * ejercitado por su caso hostil es indistinguible de uno ausente — y acá el síntoma era caro:
 * la app ofrecía **anular una nota de crédito**, que es anular la anulación.
 *
 * Por qué los tres estados van en la MISMA lista y no en tres tests: un test que renderiza sólo la
 * NC pasa igual si la sección no renderizó nada (lista vacía, error de red, mock mal armado) — la
 * ausencia del botón no prueba que el filtro filtre. Con la `emitida` al lado, su botón presente es
 * el **control positivo interno**: si ése falta, el test acusa al arnés, no al predicado.
 *
 * Gemelo de mobile: `apps/mobile/src/modules/facturacion/SeccionMisComprobantes.test.tsx`. El
 * predicado está definido DOS veces, una por app — si el fix viajara a una sola, el agujero
 * seguiría vivo en la otra.
 */
describe('SeccionMisComprobantes — sólo una factura emitida se puede anular (web)', () => {
  const EMITIDA = '11-6-8';
  const NOTA_CREDITO = '13-6-9';
  const ANULADA = '11-6-10';

  beforeEach(() => {
    vi.mocked(listarComprobantes)
      .mockReset()
      .mockResolvedValue({
        status: 'ok',
        comprobantes: [
          comprobanteMock(),
          comprobanteMock({ tipoCbte: 13, nro: 9, estado: 'nota_credito' }),
          comprobanteMock({ nro: 10, estado: 'anulada' }),
        ],
      });
    vi.mocked(anularComprobante).mockReset();
    vi.mocked(estadoAnulacion).mockReset().mockRejectedValue(new ApiError(404, 'anulación no encontrada'));
  });

  it('una nota de crédito NO ofrece «Anular» — y la factura emitida de al lado SÍ', async () => {
    montar();

    // Control positivo interno: si esto falla, el arnés no renderizó la lista y los `queryBy` de
    // abajo serían null por una razón que no tiene nada que ver con el predicado.
    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anular-${EMITIDA}`)).toBeTruthy());

    expect(screen.queryByTestId(`${TESTID}-anular-${NOTA_CREDITO}`)).toBeNull();
  });

  it('un comprobante ya anulado tampoco ofrece «Anular»', async () => {
    montar();
    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anular-${EMITIDA}`)).toBeTruthy());

    expect(screen.queryByTestId(`${TESTID}-anular-${ANULADA}`)).toBeNull();
  });
});

describe('SeccionMisComprobantes — «Cargar más» (web, E1.21b)', () => {
  type Listado = Awaited<ReturnType<typeof listarComprobantes>>;
  const nro = (n: number) => comprobanteMock({ nro: n });
  const pagina = (nros: number[], cursor?: string): Listado => ({
    status: 'ok',
    comprobantes: nros.map(nro),
    ...(cursor ? { cursor } : {}),
  });
  const filas = () =>
    screen.getAllByTestId(new RegExp(`^${TESTID}-fila-`)).map((e) => e.getAttribute('data-testid')!.split('-').pop());
  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.click(screen.getByTestId(testID)); });
  };
  const retenida = () => {
    let contestar!: (v: Listado) => void;
    const promesa = new Promise<Listado>((r) => { contestar = r; });
    return { promesa, contestar: async (v: Listado) => { await act(async () => { contestar(v); }); } };
  };
  async function empezar(cuit = CUIT) {
    const ref = createRef<SeccionMisComprobantesHandle>();
    const vista = render(<SeccionMisComprobantes ref={ref} cuit={cuit} onVerDetalle={() => {}} />);
    await screen.findByTestId(`${TESTID}-fila-11-6-1`);
    return { ref, vista };
  }
  const recargar = async (ref: { current: SeccionMisComprobantesHandle | null }) => {
    await act(async () => { void ref.current!.recargar(); });
  };

  beforeEach(() => {
    vi.mocked(listarComprobantes)
      .mockReset()
      .mockImplementation(async (_cuit, _limite, cursor) => (cursor === 'c1' ? pagina([3]) : pagina([1, 2], 'c1')));
    vi.mocked(anularComprobante).mockReset().mockResolvedValue({ status: 'ok', ok: true, anulacionId: `${CUIT}-11-6-3` });
    vi.mocked(estadoAnulacion).mockReset().mockRejectedValue(new ApiError(404, 'anulación no encontrada'));
  });

  afterEach(() => { vi.useRealTimers(); });

  it('(e) la página siguiente se agrega abajo, sin claves repetidas, y anular actúa sobre ese comprobante', async () => {
    await empezar();
    await tocar('comprobantes-cargar-mas');

    expect(listarComprobantes).toHaveBeenLastCalledWith(CUIT, 50, 'c1');
    expect(filas()).toEqual(['1', '2', '3']);
    expect(new Set(filas()).size).toBe(3);
    expect(screen.queryByTestId('comprobantes-cargar-mas')).toBeNull();

    await tocar(`${TESTID}-anular-11-6-3`);
    await tocar(`${TESTID}-anulacion-11-6-3-si`);
    expect(anularComprobante).toHaveBeenCalledWith({ cuit: CUIT, tipoCbte: 11, puntoVenta: 6, nro: 3 });
  });

  it('(f) recargar con una página en vuelo deja sólo la primera página nueva, con el botón', async () => {
    const { ref } = await empezar();
    const masVieja = retenida();
    vi.mocked(listarComprobantes).mockReturnValueOnce(masVieja.promesa);
    await tocar('comprobantes-cargar-mas');
    // Además de la página, una relectura anterior que todavía no contestó.
    const relecturaVieja = retenida();
    vi.mocked(listarComprobantes).mockReturnValueOnce(relecturaVieja.promesa);
    await recargar(ref);
    await recargar(ref);

    await masVieja.contestar(pagina([3]));
    await relecturaVieja.contestar(pagina([9]));

    expect(filas()).toEqual(['1', '2']);
    expect(screen.getByTestId('comprobantes-cargar-mas')).toBeEnabled();
  });

  it('(f2) recargar con el panel abierto en la segunda página lo cierra y no consulta más', async () => {
    const { ref } = await empezar();
    await tocar('comprobantes-cargar-mas');
    vi.mocked(estadoAnulacion).mockResolvedValue({ ...estadoEsperando, paso: 'emitiendo_nota_credito' });
    vi.useFakeTimers();
    await tocar(`${TESTID}-anular-11-6-3`);
    expect(screen.getByTestId(`${TESTID}-anulacion-11-6-3-espera`)).toBeInTheDocument();

    await recargar(ref);
    expect(screen.queryByTestId(`${TESTID}-anulacion-11-6-3`)).toBeNull();
    const consultas = vi.mocked(estadoAnulacion).mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(estadoAnulacion).toHaveBeenCalledTimes(consultas);
  });

  it('(f2) con el panel en la primera página, recargar lo deja abierto', async () => {
    const { ref } = await empezar();
    await tocar(`${TESTID}-anular-11-6-1`);
    await recargar(ref);
    expect(screen.getByTestId(`${TESTID}-anulacion-11-6-1-si`)).toBeInTheDocument();
  });

  it('al cambiar el CUIT se relee desde el principio, sin lo cargado antes', async () => {
    const { vista } = await empezar();
    await tocar('comprobantes-cargar-mas');
    await act(async () => {
      vista.rerender(<SeccionMisComprobantes cuit="" onVerDetalle={() => {}} />);
    });
    expect(listarComprobantes).toHaveBeenLastCalledWith('');
    expect(filas()).toEqual(['1', '2']);
  });
});

describe('SeccionMisComprobantes (web) — no poder preguntar no es «no hay»', () => {
  const sinRed = () => vi.mocked(listarComprobantes).mockRejectedValue(new TypeError('Failed to fetch'));
  const sinRuta = () => vi.mocked(listarComprobantes).mockResolvedValue({ status: 'no_disponible' });
  const bien = () => vi.mocked(listarComprobantes).mockResolvedValue({ status: 'ok', comprobantes: [comprobanteMock()] });

  it.each([['sin red', sinRed], ['no disponible', sinRuta]])('%s: lo dice y ofrece reintentar', async (_, fallar) => {
    vi.mocked(listarComprobantes).mockReset();
    fallar();
    montar();
    expect(await screen.findByText('No pudimos cargar tus comprobantes.')).toBeInTheDocument();
    expect(screen.queryByText(/Todavía no/)).toBeNull();
    bien();
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    expect(await screen.findByTestId(`${TESTID}-fila-${CLAVE}`)).toBeInTheDocument();
  });

  it.each([['sin red', sinRed], ['no disponible', sinRuta]])('%s al recargar: la lista se queda y avisa', async (_, fallar) => {
    vi.mocked(listarComprobantes).mockReset();
    bien();
    const ref = createRef<SeccionMisComprobantesHandle>();
    render(<SeccionMisComprobantes ref={ref} cuit={CUIT} onVerDetalle={() => {}} />);
    await screen.findByTestId(`${TESTID}-fila-${CLAVE}`);
    fallar();
    await act(async () => { await ref.current!.recargar(); });
    expect(screen.getByTestId(`${TESTID}-fila-${CLAVE}`)).toBeInTheDocument();
    expect(screen.getByText('No pudimos actualizar tus comprobantes.')).toBeInTheDocument();
    bien();
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    await waitFor(() => expect(screen.queryByText('No pudimos actualizar tus comprobantes.')).toBeNull());
  });
});

describe('SeccionMisComprobantes — la pregunta de anular (E1.127)', () => {
  it('no muestra «--»', async () => {
    vi.mocked(listarComprobantes).mockReset().mockResolvedValue({ status: 'ok', comprobantes: [comprobanteMock()] });
    vi.mocked(estadoAnulacion).mockReset().mockRejectedValue(new ApiError(404, 'anulación no encontrada'));
    render(<SeccionMisComprobantes cuit={CUIT} onVerDetalle={() => {}} />);
    fireEvent.click(await screen.findByTestId(`${TESTID}-anular-${CLAVE}`));
    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anulacion-${CLAVE}-aviso`).textContent).toBe('Anular emite una nota de crédito: otro comprobante fiscal que neutraliza esta factura. No se borra.'));
  });
});
