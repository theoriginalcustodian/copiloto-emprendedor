import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import {
  ApiError,
  anularComprobante,
  confirmarAnulacion,
  estadoAnulacion,
  listarComprobantes,
  type Comprobante,
  type EstadoAnulacion,
} from '@copiloto/core';

// SM-D7 (#1009) — anular un comprobante NO falla en silencio. Antes: `try/finally` sin `catch` y sin
// `else` sobre `status !== 'ok'`: cualquier fallo dejaba el flujo igual que antes, sin una palabra. Tres
// vías de silencio, tres tests: anular que lanza, anular que devuelve `no_disponible`, confirmar que lanza.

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
import { SeccionMisComprobantes } from './SeccionMisComprobantes';

const CUIT = '20111111112';
const TESTID = 'facturacion-mis-comprobantes';
const CLAVE = '11-6-8';
const ID_ANULACION = `${CUIT}-11-6-8`;

const comprobante = {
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
} as Comprobante;

const estadoEsperando: EstadoAnulacion = {
  paso: 'esperando_confirmacion',
  original: null,
  errores: [],
  resultado: null,
  motivo: null,
  terminado: false,
  marcada: false,
};

const ID = (sufijo: string) => `${TESTID}-anulacion-${CLAVE}-${sufijo}`;

function montar() {
  return render(
    <ThemeProvider>
      <SeccionMisComprobantes cuit={CUIT} onVerDetalle={() => {}} />
    </ThemeProvider>,
  );
}

async function irAlPedido() {
  await waitFor(() => expect(screen.getByTestId(`${TESTID}-anular-${CLAVE}`)).toBeTruthy());
  fireEvent.press(screen.getByTestId(`${TESTID}-anular-${CLAVE}`));
  await waitFor(() => expect(screen.getByTestId(ID('si'))).toBeTruthy());
}

describe('SeccionMisComprobantes — SM-D7: el fallo de anular se VE', () => {
  beforeEach(() => {
    jest.mocked(listarComprobantes).mockReset().mockResolvedValue({ status: 'ok', comprobantes: [comprobante] });
    jest.mocked(anularComprobante).mockReset();
    jest.mocked(confirmarAnulacion).mockReset();
    jest.mocked(estadoAnulacion).mockReset().mockRejectedValue(new ApiError(404, 'anulación no encontrada'));
  });
  afterEach(() => cleanup());

  it('«Sí, anular» con el backend rechazando: se ve el motivo y se puede reintentar (no queda a medias)', async () => {
    jest.mocked(anularComprobante).mockRejectedValue(new ApiError(400, 'bad', 'El CAE ya no admite anulación', {}));
    montar();
    await irAlPedido();

    fireEvent.press(screen.getByTestId(ID('si')));

    await waitFor(() => expect(screen.getByTestId(ID('error'))).toBeTruthy());
    expect(screen.getByTestId(ID('error'))).toHaveTextContent('El CAE ya no admite anulación');
    // No avanzó al paso de confirmar, y el botón volvió a estar disponible para reintentar.
    expect(screen.queryByTestId(ID('confirmar'))).toBeNull();
    expect(screen.getByTestId(ID('si'))).toBeTruthy();
    expect(screen.getByText('Sí, anular')).toBeTruthy();
  });

  it('«Sí, anular» con `no_disponible`: lo dice (antes: ni error ni aviso)', async () => {
    jest.mocked(anularComprobante).mockResolvedValue({ status: 'no_disponible' });
    montar();
    await irAlPedido();

    fireEvent.press(screen.getByTestId(ID('si')));

    await waitFor(() => expect(screen.getByTestId(ID('error'))).toBeTruthy());
    expect(screen.getByTestId(ID('error'))).toHaveTextContent(/todavía no está disponible/);
    expect(screen.queryByTestId(ID('confirmar'))).toBeNull();
  });

  it('confirmar la nota de crédito con el 409 del backend: se ve su `motivo`', async () => {
    // La anulación ya existe y espera confirmación (recarga entre «Sí, anular» y «Confirmar»).
    jest.mocked(estadoAnulacion).mockReset().mockResolvedValue(estadoEsperando);
    jest
      .mocked(confirmarAnulacion)
      .mockRejectedValue(new ApiError(409, 'conflict', 'otro', { motivo: 'La anulación ya quedó fallida', motivo_codigo: 'fallida' }));
    montar();
    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anular-${CLAVE}`)).toBeTruthy());
    fireEvent.press(screen.getByTestId(`${TESTID}-anular-${CLAVE}`));
    await waitFor(() => expect(screen.getByTestId(ID('confirmar'))).toBeTruthy());
    expect(estadoAnulacion).toHaveBeenCalledWith(ID_ANULACION);

    fireEvent.press(screen.getByTestId(ID('confirmar')));

    await waitFor(() => expect(screen.getByTestId(ID('error'))).toBeTruthy());
    expect(screen.getByTestId(ID('error'))).toHaveTextContent('La anulación ya quedó fallida');
    // El botón de confirmar sigue ahí: no se dio por anulada.
    expect(screen.getByTestId(ID('confirmar'))).toBeTruthy();
    expect(screen.queryByTestId(ID('resultado'))).toBeNull();
  });

  it('control: cuando anular SÍ sale bien no se pinta ningún error', async () => {
    jest.mocked(anularComprobante).mockResolvedValue({ status: 'ok', ok: true, anulacionId: ID_ANULACION });
    montar();
    await irAlPedido();

    fireEvent.press(screen.getByTestId(ID('si')));

    await waitFor(() => expect(screen.queryByTestId(ID('si'))).toBeNull());
    expect(screen.queryByTestId(ID('error'))).toBeNull();
    expect(anularComprobante).toHaveBeenCalledTimes(1);
  });

  it('un reintento exitoso borra el error anterior', async () => {
    jest
      .mocked(anularComprobante)
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce({ status: 'ok', ok: true, anulacionId: ID_ANULACION });
    montar();
    await irAlPedido();

    fireEvent.press(screen.getByTestId(ID('si')));
    await waitFor(() => expect(screen.getByTestId(ID('error'))).toBeTruthy());

    fireEvent.press(screen.getByTestId(ID('si')));
    await waitFor(() => expect(screen.queryByTestId(ID('error'))).toBeNull());
    expect(anularComprobante).toHaveBeenCalledTimes(2);
  });
});

describe('SeccionMisComprobantes — E1.30: una respuesta vieja no toca el panel de otra factura', () => {
  const CLAVE_B = '11-6-9';
  const ID_B = (sufijo: string) => `${TESTID}-anulacion-${CLAVE_B}-${sufijo}`;

  beforeEach(() => {
    jest.mocked(listarComprobantes)
      .mockReset()
      .mockResolvedValue({ status: 'ok', comprobantes: [comprobante, { ...comprobante, nro: 9 }] });
    jest.mocked(anularComprobante).mockReset();
    jest.mocked(confirmarAnulacion).mockReset();
    jest.mocked(estadoAnulacion).mockReset().mockImplementation(async (id) => {
      if (id === ID_ANULACION && jest.mocked(anularComprobante).mock.calls.length > 0) return estadoEsperando;
      throw new ApiError(404, 'anulación no encontrada');
    });
  });
  afterEach(() => cleanup());

  it('(r) «Sí, anular» sin contestar, «No», se abre otra y contesta la primera: no aparece «Confirmar»', async () => {
    let contestar: (v: { status: 'ok'; ok: true; anulacionId: string }) => void = () => {};
    jest.mocked(anularComprobante).mockImplementation(
      () => new Promise((resolve) => { contestar = resolve; }),
    );
    montar();
    await irAlPedido();
    await fireEvent.press(screen.getByTestId(ID('si')));
    await fireEvent.press(screen.getByTestId(ID('no')));
    await waitFor(() => expect(screen.queryByTestId(ID('si'))).toBeNull());
    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anular-${CLAVE_B}`)).toBeTruthy());
    await fireEvent.press(screen.getByTestId(`${TESTID}-anular-${CLAVE_B}`));
    await waitFor(() => expect(screen.getByTestId(ID_B('si'))).toBeTruthy());

    contestar({ status: 'ok', ok: true, anulacionId: ID_ANULACION });
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(screen.queryByTestId(ID_B('confirmar'))).toBeNull();
    expect(screen.getByTestId(ID_B('si'))).toBeTruthy();
  });
});

describe('SeccionMisComprobantes — E1.30: reintentar, esperas y salidas', () => {
  const DUDA =
    'No pudimos confirmar si ARCA emitió la nota de crédito. Antes de intentar otra, fijate en ARCA si ya figura.';
  const estado = (over: Partial<EstadoAnulacion>): EstadoAnulacion => ({ ...estadoEsperando, ...over });
  const fallida = (codigo?: string) =>
    estado({
      paso: 'fallida',
      terminado: true,
      motivo: codigo ? 'ARCA no dio los datos' : 'Activity task failed',
      errores: codigo ? [{ codigo, campo: 'comprobante', mensaje: 'x' }] : [],
    });
  const noHay = () => Promise.reject(new ApiError(404, 'anulación no encontrada'));
  const LENTO = { timeout: 4000 };
  const ver = (sufijo: string) => waitFor(() => expect(screen.getByTestId(ID(sufijo))).toBeTruthy(), LENTO);
  const noEsta = (sufijo: string) => expect(screen.queryByTestId(ID(sufijo))).toBeNull();
  const panelCerrado = () => waitFor(() => expect(screen.queryByTestId(`${TESTID}-anulacion-${CLAVE}`)).toBeNull());

  async function abrir() {
    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anular-${CLAVE}`)).toBeTruthy());
    await fireEvent.press(screen.getByTestId(`${TESTID}-anular-${CLAVE}`));
  }
  async function tocar(sufijo: string) {
    await fireEvent.press(screen.getByTestId(ID(sufijo)));
  }
  /** Una respuesta que se entrega cuando el test quiere. */
  function pendiente() {
    let contestar: (v: EstadoAnulacion) => void = () => {};
    let fallar: (e: unknown) => void = () => {};
    const promesa = new Promise<EstadoAnulacion>((resolve, reject) => {
      contestar = resolve;
      fallar = reject;
    });
    return { promesa, contestar, fallar };
  }
  const asentar = () => new Promise((resolve) => setTimeout(resolve, 100));

  let actual: () => Promise<EstadoAnulacion>;

  beforeEach(() => {
    actual = noHay;
    jest.mocked(listarComprobantes).mockReset().mockResolvedValue({ status: 'ok', comprobantes: [comprobante] });
    jest.mocked(anularComprobante).mockReset().mockResolvedValue({ status: 'ok', ok: true, anulacionId: ID_ANULACION });
    jest.mocked(confirmarAnulacion).mockReset().mockResolvedValue({ ok: true });
    jest.mocked(estadoAnulacion).mockReset().mockImplementation(() => actual());
  });
  afterEach(() => cleanup());

  it('(f, o) sin respuesta no hay «Sí, anular»; con 404 (inexistente o de otra cuenta) aparece', async () => {
    const previa = pendiente();
    actual = () => previa.promesa;
    montar();
    await abrir();
    await ver('cargando');
    noEsta('si');

    previa.fallar(new ApiError(404, 'anulación no encontrada'));
    await ver('si');
  });

  it('(g) la consulta previa con 503 no se lee como «no hay»: avisa y deja probar de nuevo', async () => {
    actual = () => Promise.reject(new ApiError(503, 'x'));
    montar();
    await abrir();
    await ver('error');
    expect(screen.getByTestId(ID('error'))).toHaveTextContent('No pudimos consultar si esta factura ya tiene una anulación. Probá de nuevo.');
    noEsta('si');

    actual = noHay;
    await tocar('reconsultar');
    await ver('si');
    expect(estadoAnulacion).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['(h) fallida con código seguro', fallida('datos_fiscales_no_disponibles')],
    ['(q) `iniciado`', estado({ paso: 'iniciado' })],
    ['cancelada (vencida)', estado({ paso: 'cancelada', terminado: true })],
  ])('%s al abrir → «Sí, anular»', async (_nombre, previa) => {
    actual = () => Promise.resolve(previa);
    montar();
    await abrir();
    await ver('si');
  });

  it('(i) «Sí, anular» → leyendo en ARCA → falla segura → «Probar de nuevo» → confirmar', async () => {
    montar();
    await abrir();
    await ver('si');
    actual = () => Promise.resolve(estado({ paso: 'iniciado' }));
    await tocar('si');
    await ver('espera');
    expect(screen.getByTestId(ID('espera'))).toHaveTextContent('Estamos leyendo la factura en ARCA. Si tarda más de un minuto, cerrá y tocá «Anular» de nuevo.');

    actual = () => Promise.resolve(fallida('datos_fiscales_no_disponibles'));
    await ver('reintentar');
    actual = () => Promise.resolve(estadoEsperando);
    await tocar('reintentar');
    await ver('confirmar');
    expect(anularComprobante).toHaveBeenCalledTimes(2);
  }, 15000);

  it('(j) fallida sin errores al abrir: duda, sin ofrecer repetir', async () => {
    actual = () => Promise.resolve(fallida());
    montar();
    await abrir();
    await ver('resultado');
    expect(screen.getByTestId(ID('resultado'))).toHaveTextContent(DUDA);
    await ver('cerrar');
    noEsta('reintentar');
    noEsta('si');
    expect(anularComprobante).not.toHaveBeenCalled();
  });

  it('(j) fallida sin errores durante el recorrido: duda, sin ofrecer repetir', async () => {
    actual = () => Promise.resolve(estadoEsperando);
    montar();
    await abrir();
    await ver('confirmar');
    await waitFor(() => expect(estadoAnulacion).toHaveBeenCalledTimes(2));
    actual = () => Promise.resolve(fallida());
    await tocar('confirmar');
    await ver('resultado');
    expect(screen.getByTestId(ID('resultado'))).toHaveTextContent(DUDA);
    noEsta('reintentar');
    noEsta('si');
    expect(anularComprobante).not.toHaveBeenCalled();
  });

  it('(k) emitiendo: lo dice, y «Cerrar» sólo cierra y relee la lista', async () => {
    actual = () => Promise.resolve(estado({ paso: 'emitiendo_nota_credito' }));
    montar();
    await abrir();
    await ver('espera');
    expect(screen.getByTestId(ID('espera'))).toHaveTextContent('Estamos emitiendo la nota de crédito. Puede tardar unos minutos. Si cerrás, sigue sola.');
    await tocar('salir');
    await panelCerrado();
    expect(listarComprobantes).toHaveBeenCalledTimes(2);
    expect(anularComprobante).not.toHaveBeenCalled();
    expect(confirmarAnulacion).not.toHaveBeenCalled();
  });

  it('(l) esperando confirmación: no dice que se generó nada, y «Ahora no» no confirma', async () => {
    actual = () => Promise.resolve(estadoEsperando);
    montar();
    await abrir();
    await ver('confirmar');
    expect(screen.getByTestId(ID('confirmar-aviso'))).toHaveTextContent('Todavía no se emitió nada. Al confirmar se emite la nota de crédito, y no se puede deshacer.');
    await tocar('salir');
    await panelCerrado();
    expect(confirmarAnulacion).not.toHaveBeenCalled();
  });

  it('(m) confirmar falla por red pero había entrado: se ve el éxito y se borra el error', async () => {
    actual = () => Promise.resolve(estadoEsperando);
    jest.mocked(confirmarAnulacion).mockRejectedValue(new Error('network'));
    montar();
    await abrir();
    await ver('confirmar');
    await waitFor(() => expect(estadoAnulacion).toHaveBeenCalledTimes(2));
    actual = () => Promise.resolve(estado({ paso: 'anulada', terminado: true, marcada: true }));
    await tocar('confirmar');
    await ver('resultado');
    expect(screen.getByTestId(ID('resultado'))).toHaveTextContent('Nota de crédito emitida. El comprobante quedó anulado.');
    noEsta('error');
  });

  it('(n) confirmar falla por red y sigue esperando: se ve el error y se puede confirmar otra vez', async () => {
    actual = () => Promise.resolve(estadoEsperando);
    jest.mocked(confirmarAnulacion).mockRejectedValue(new Error('network'));
    montar();
    await abrir();
    await ver('confirmar');
    await tocar('confirmar');
    await ver('error');
    await asentar();
    expect(screen.getByTestId(ID('error'))).toHaveTextContent('No pudimos saber si se tomó la confirmación. Si te la seguimos pidiendo, confirmá de nuevo: no se emite dos veces.');
    await tocar('confirmar');
    await waitFor(() => expect(confirmarAnulacion).toHaveBeenCalledTimes(2));
  });

  it('(p) la consulta previa de un panel cerrado no se dibuja en el de otra factura', async () => {
    const previa = pendiente();
    jest.mocked(listarComprobantes).mockResolvedValue({ status: 'ok', comprobantes: [comprobante, { ...comprobante, nro: 9 }] });
    jest.mocked(estadoAnulacion).mockImplementation((id) => (id === ID_ANULACION ? previa.promesa : noHay()));
    montar();
    await abrir();
    await tocar('salir');
    await panelCerrado();
    await fireEvent.press(screen.getByTestId(`${TESTID}-anular-11-6-9`));
    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anulacion-11-6-9-si`)).toBeTruthy());

    previa.contestar(estadoEsperando);
    await asentar();
    expect(screen.queryByTestId(`${TESTID}-anulacion-11-6-9-confirmar`)).toBeNull();
    expect(screen.getByTestId(`${TESTID}-anulacion-11-6-9-si`)).toBeTruthy();
  });

  it('(s) una consulta vieja que contesta tarde no vuelve atrás el panel', async () => {
    const vieja = pendiente();
    montar();
    await abrir();
    await ver('si');
    let consultas = 0;
    actual = () => (++consultas === 1 ? vieja.promesa : Promise.resolve(estadoEsperando));
    await tocar('si');
    await ver('confirmar');

    vieja.contestar(estado({ paso: 'iniciado' }));
    await asentar();
    await ver('confirmar');
    noEsta('espera');
  }, 15000);

  it('(t) con la consulta previa sin contestar, «Cerrar» cierra el panel', async () => {
    actual = () => new Promise(() => {});
    montar();
    await abrir();
    await tocar('salir');
    await panelCerrado();
  });

  it('doble toque en «Sí, anular»: un solo pedido', async () => {
    jest.mocked(anularComprobante).mockImplementation(() => new Promise(() => {}));
    montar();
    await abrir();
    await ver('si');
    await tocar('si');
    await tocar('si');
    expect(anularComprobante).toHaveBeenCalledTimes(1);
  });
});

describe('SeccionMisComprobantes — E1.30: dos toques antes del redibujado no cruzan facturas', () => {
  const B = `${TESTID}-anulacion-11-6-9`;
  const noHay = () => Promise.reject(new ApiError(404, 'anulación no encontrada'));

  beforeEach(() => {
    jest.mocked(listarComprobantes)
      .mockReset()
      .mockResolvedValue({ status: 'ok', comprobantes: [comprobante, { ...comprobante, nro: 9 }] });
    jest.mocked(anularComprobante).mockReset().mockResolvedValue({ status: 'ok', ok: true, anulacionId: ID_ANULACION });
    jest.mocked(confirmarAnulacion).mockReset().mockResolvedValue({ ok: true });
    jest.mocked(estadoAnulacion).mockReset().mockImplementation(noHay);
  });
  afterEach(() => cleanup());

  async function abrir8(sufijo: string) {
    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anular-${CLAVE}`)).toBeTruthy());
    await fireEvent.press(screen.getByTestId(`${TESTID}-anular-${CLAVE}`));
    await waitFor(() => expect(screen.getByTestId(ID(sufijo))).toBeTruthy());
  }
  /** «Anular» en la 9 y enseguida un botón del panel de la 8, sin redibujado en el medio. */
  async function cruzar(sufijo: string) {
    const otra = screen.getByTestId(`${TESTID}-anular-11-6-9`);
    const boton = screen.getByTestId(ID(sufijo));
    await act(async () => {
      void fireEvent.press(otra);
      void fireEvent.press(boton);
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  it('«Sí, anular» de la factura anterior no pide nada ni toca el panel nuevo', async () => {
    montar();
    await abrir8('si');
    jest.mocked(estadoAnulacion).mockImplementation((id) =>
      id === ID_ANULACION ? Promise.resolve(estadoEsperando) : noHay(),
    );
    await cruzar('si');

    expect(anularComprobante).not.toHaveBeenCalled();
    expect(screen.queryByTestId(`${B}-confirmar`)).toBeNull();
    expect(screen.getByTestId(`${B}-si`)).toBeTruthy();
  });

  it('«Confirmar anulación» de la factura anterior no confirma', async () => {
    jest.mocked(estadoAnulacion).mockImplementation((id) =>
      id === ID_ANULACION ? Promise.resolve(estadoEsperando) : noHay(),
    );
    montar();
    await abrir8('confirmar');
    await cruzar('confirmar');

    expect(confirmarAnulacion).not.toHaveBeenCalled();
    expect(screen.getByTestId(`${B}-si`)).toBeTruthy();
  });

  it('«Probar de nuevo» de la consulta anterior no dibuja su anulación en el panel nuevo', async () => {
    jest.mocked(estadoAnulacion).mockImplementation(() => Promise.reject(new ApiError(503, 'x')));
    montar();
    await abrir8('reconsultar');
    jest.mocked(estadoAnulacion).mockImplementation((id) =>
      id === ID_ANULACION ? Promise.resolve(estadoEsperando) : noHay(),
    );
    await cruzar('reconsultar');

    expect(screen.queryByTestId(`${B}-confirmar`)).toBeNull();
    expect(screen.getByTestId(`${B}-si`)).toBeTruthy();
  });

  it('la respuesta tardía de confirmar no deja su error en el panel de otra factura', async () => {
    jest.mocked(estadoAnulacion).mockImplementation((id) =>
      id === ID_ANULACION ? Promise.resolve(estadoEsperando) : noHay(),
    );
    let fallar: (e: unknown) => void = () => {};
    jest.mocked(confirmarAnulacion).mockImplementation(() => new Promise((_resolve, reject) => { fallar = reject; }));
    montar();
    await abrir8('confirmar');
    await fireEvent.press(screen.getByTestId(ID('confirmar')));
    await fireEvent.press(screen.getByTestId(ID('salir')));
    await waitFor(() => expect(screen.getByTestId(`${TESTID}-anular-11-6-9`)).toBeTruthy());
    await fireEvent.press(screen.getByTestId(`${TESTID}-anular-11-6-9`));
    await waitFor(() => expect(screen.getByTestId(`${B}-si`)).toBeTruthy());

    fallar(new Error('network'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.queryByTestId(`${B}-error`)).toBeNull();
  });
});
