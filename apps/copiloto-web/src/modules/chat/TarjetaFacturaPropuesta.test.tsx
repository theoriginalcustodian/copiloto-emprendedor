import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Partial mock: sólo la red. `leerFacturaPropuesta`, REAL — mismo arnés que
 *  `TarjetaClientePropuesto.test.tsx`. */
vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return {
    ...original,
    confirmarConTokenFresco: vi.fn(),
    estadoFactura: vi.fn(),
  };
});

import { confirmarConTokenFresco, estadoFactura, leerFacturaPropuesta, type EstadoFacturaResp } from '@copiloto/core';
import { ApiError, MOTIVO_EN_DUDA } from '@copiloto/core';

import { TarjetaFacturaPropuesta } from './TarjetaFacturaPropuesta';

const mockConfirmar = vi.mocked(confirmarConTokenFresco);
const mockEstado = vi.mocked(estadoFactura);

function estadoEmitido(over: Partial<EstadoFacturaResp> = {}): EstadoFacturaResp {
  return {
    estado: 'emitida',
    faltantes: [],
    items: [],
    total: '50000',
    tokenConfirmacion: null,
    resultado: {
      ok: true,
      duplicado: false,
      cae: '74123456789012',
      caeVto: '2026-10-01',
      nro: 42,
      tipoCbte: 11,
      puntoVenta: 1,
      id: null,
      alertaDobleEmision: false,
    },
    pdf: null,
    drive: null,
    receptor: null,
    datosVenta: null,
    motivo: null,
    motivoCodigo: null,
    terminado: false,
    ...over,
  };
}

function propuesta(over: Record<string, unknown> = {}) {
  const p = leerFacturaPropuesta({
    kind: 'factura_propuesta',
    data: {
      factura_id: 'presu-12',
      faltantes: [],
      items: [{ descripcion: 'Service de aire', cantidad: 1, precio_unitario: 50000 }],
      // Forma REAL del wire (`tool_catalog.py`): `.name` del enum, no la letra ni un código.
      cliente: { razon_social: 'Juan Pérez', cuit: '20304050607', condicion_iva: 'CONSUMIDOR_FINAL', del_registro: false },
      total: 50000,
      tipo_comprobante: 'FACTURA_C',
      ...over,
    },
  });
  if (p == null) throw new Error('la propuesta de prueba no debería ser null');
  return p;
}

const MENSAJE_ID = 'assistant-1';

describe('TarjetaFacturaPropuesta', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEstado.mockReset().mockResolvedValue(estadoEmitido({ estado: 'esperando_confirmacion', resultado: null }));
  });

  it('dice explícitamente que TODAVÍA no la mandó', () => {
    render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);

    expect(screen.getByText('Esto entendí. Revisalo y tocá Emitir la factura — todavía no la mandé.')).toBeInTheDocument();
  });

  it('🔴 avisa ANTES de emitir que se anula con nota de crédito, no se borra (H-23)', () => {
    render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);

    expect(screen.getByTestId('factura-propuesta-aviso-anulacion')).toHaveTextContent('nota de crédito');
  });

  describe('`cliente.del_registro` (D7): el CUIT que NO dictó la persona se marca', () => {
    const delRegistro = {
      razon_social: 'Panadería La Esquina',
      cuit: '30712345678',
      condicion_iva: 'RESPONSABLE_INSCRIPTO',
      del_registro: true,
    };

    it('del registro: se ve la marca y la condición de IVA del registro', () => {
      render(<TarjetaFacturaPropuesta propuesta={propuesta({ cliente: delRegistro })} mensajeId={MENSAJE_ID} />);

      expect(screen.getByTestId(`factura-propuesta-cliente-registro-${MENSAJE_ID}`)).toHaveTextContent(
        'De tu registro de clientes',
      );
      expect(screen.getByTestId(`factura-propuesta-cliente-condicion-${MENSAJE_ID}`)).toHaveTextContent(
        'Responsable Inscripto',
      );
    });

    it('control negativo: dictado por la persona NO lleva la marca', () => {
      render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);

      expect(screen.queryByTestId(`factura-propuesta-cliente-registro-${MENSAJE_ID}`)).toBeNull();
      expect(screen.getByTestId(`factura-propuesta-cliente-condicion-${MENSAJE_ID}`)).toHaveTextContent(
        'Consumidor Final',
      );
    });
  });

  it('muestra cliente, ítems y total', () => {
    render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);

    expect(screen.getByText('Juan Pérez · 20304050607')).toBeInTheDocument();
    expect(screen.getByText('Service de aire')).toBeInTheDocument();
    expect(screen.getByText('1 × 50000')).toBeInTheDocument();
    expect(screen.getByTestId('factura-propuesta-total')).toHaveTextContent('Total: 50000');
  });

  it('🔴 no permite editar ítems en el chat — no hay ningún input, sólo lectura + acción', () => {
    render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);

    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('si la factura cambió, no ofrece Emitir otra vez: manda a revisarla', async () => {
    mockConfirmar.mockResolvedValue({ emitida: false, cambio: true, motivo: 'cambió', estado: estadoEmitido() });
    const abrir = vi.fn();
    render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} onCompletarAMano={abrir} />);
    fireEvent.click(screen.getByTestId('factura-propuesta-emitir'));

    await waitFor(() => expect(screen.getByTestId('factura-propuesta-error')).toHaveTextContent('Revisala en Facturación'));
    expect(screen.queryByTestId('factura-propuesta-emitir')).toBeNull();
    fireEvent.click(screen.getByText('Revisar la factura'));
    expect(abrir).toHaveBeenCalledWith('presu-12');
  });

  it.each([
    ['emitida', { terminado: true }, 'factura-propuesta-emitida'],
    ['rechazada', { terminado: true, resultado: null, motivo: 'ARCA dijo que no' }, 'factura-propuesta-rechazada'],
    ['cancelada', { terminado: true, resultado: null, motivo: 'el borrador venció', motivoCodigo: 'dictado_vencido' }, 'factura-propuesta-cancelada'],
  ])('al recargar, una factura %s muestra cómo terminó y no ofrece Emitir', async (estado, over, testId) => {
    mockEstado.mockResolvedValue(estadoEmitido({ estado, ...over }));
    render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);

    const recibo = await screen.findByTestId(testId);
    if ('motivo' in over) expect(recibo).toHaveTextContent(over.motivo);
    expect(screen.queryByTestId('factura-propuesta-emitir')).toBeNull();
  });

  it('de una cancelada no se muestra un motivo que quedó de la carga', async () => {
    mockEstado.mockResolvedValue(
      estadoEmitido({ estado: 'cancelada', resultado: null, motivo: 'todavía faltan datos', motivoCodigo: 'faltan_datos' }),
    );
    render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);
    expect(await screen.findByTestId('factura-propuesta-cancelada')).toHaveTextContent('No se mandó nada a ARCA.');
  });

  it('si la factura ya no se puede consultar (404), no ofrece Emitir', async () => {
    mockEstado.mockRejectedValue(new ApiError(404, 'no encontrada'));
    render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);
    expect(await screen.findByTestId('factura-propuesta-no-disponible')).toHaveTextContent('está en Facturación');
    expect(screen.queryByTestId('factura-propuesta-emitir')).toBeNull();
  });

  it('la lectura de apertura que llega tarde no pisa el comprobante', async () => {
    let contestar!: (e: EstadoFacturaResp) => void;
    mockEstado.mockReturnValueOnce(new Promise((ok) => (contestar = ok)));
    mockConfirmar.mockResolvedValue({ emitida: true, estado: estadoEmitido({ terminado: true }) });
    render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);
    fireEvent.click(screen.getByTestId('factura-propuesta-emitir'));
    await screen.findByTestId('factura-propuesta-emitida');

    await act(async () => contestar(estadoEmitido({ estado: 'emitiendo', resultado: null })));
    expect(screen.getByTestId('factura-propuesta-emitida')).toBeInTheDocument();
  });

  it('un 404 de la lectura de apertura que llega tarde no pisa el comprobante', async () => {
    let fallar!: (e: unknown) => void;
    mockEstado.mockReturnValueOnce(new Promise((_, mal) => (fallar = mal)));
    mockConfirmar.mockResolvedValue({ emitida: true, estado: estadoEmitido({ terminado: true }) });
    render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);
    fireEvent.click(screen.getByTestId('factura-propuesta-emitir'));
    await screen.findByTestId('factura-propuesta-emitida');

    await act(async () => fallar(new ApiError(404, 'no encontrada')));
    expect(screen.getByTestId('factura-propuesta-emitida')).toBeInTheDocument();
  });

  it('si cambia la factura de la tarjeta, la lectura de la anterior no la marca emitida', async () => {
    let contestar!: (e: EstadoFacturaResp) => void;
    mockEstado.mockReturnValueOnce(new Promise((ok) => (contestar = ok)));
    const vista = render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);
    vista.rerender(
      <TarjetaFacturaPropuesta propuesta={propuesta({ factura_id: 'presu-13' })} mensajeId={MENSAJE_ID} />,
    );

    await act(async () => contestar(estadoEmitido()));
    expect(screen.getByTestId('factura-propuesta-emitir')).toBeInTheDocument();
  });

  it('si cambia la factura de la tarjeta, el 404 de la anterior no le saca Emitir', async () => {
    let fallar!: (e: unknown) => void;
    mockEstado.mockReturnValueOnce(new Promise((_, mal) => (fallar = mal)));
    const vista = render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);
    vista.rerender(
      <TarjetaFacturaPropuesta propuesta={propuesta({ factura_id: 'presu-13' })} mensajeId={MENSAJE_ID} />,
    );

    await act(async () => fallar(new ApiError(404, 'no encontrada')));
    expect(screen.getByTestId('factura-propuesta-emitir')).toBeInTheDocument();
  });

  it('si al abrirse no se puede consultar, queda como estaba', async () => {
    mockEstado.mockRejectedValue(new ApiError(503, 'red'));
    render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);
    await act(async () => undefined);
    expect(screen.getByTestId('factura-propuesta-emitir')).toBeEnabled();
    expect(mockEstado).toHaveBeenCalledTimes(1);
  });

  it('faltantes vacío → botón Emitir; al tocarlo, confía en `confirmarConTokenFresco`', async () => {
    mockConfirmar.mockResolvedValue({ emitida: true, estado: estadoEmitido({ terminado: true }) });
    render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);

    expect(screen.queryByTestId('factura-propuesta-completar')).toBeNull();
    expect(screen.getByTestId('factura-propuesta-emitir')).toHaveTextContent(/^Emitir la factura$/);
    fireEvent.click(screen.getByTestId('factura-propuesta-emitir'));

    expect(mockConfirmar).toHaveBeenCalledWith('presu-12', { ...propuesta(), ambiente: null });
    await waitFor(() => expect(screen.getByTestId('factura-propuesta-emitida')).toBeInTheDocument());
    expect(screen.getByTestId('factura-propuesta-emitida')).toHaveTextContent('Factura emitida.');
  });

  it('BL-C2: tras emitir muestra número, CAE y vencimiento; el PDF que llega después aparece sin recargar', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mockConfirmar.mockResolvedValue({ emitida: true, estado: estadoEmitido() });
      mockEstado.mockResolvedValue(
        estadoEmitido({ terminado: true, pdf: { url: 'https://afip.test/f.pdf', nombre: 'f.pdf', expiraAt: null } }),
      );
      render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);

      fireEvent.click(screen.getByTestId('factura-propuesta-emitir'));

      await waitFor(() => expect(screen.getByTestId('factura-emitida-cae')).toHaveTextContent('74123456789012'));
      expect(screen.getByTestId('factura-emitida-numero')).toHaveTextContent('0001-00000042');
      expect(screen.getByTestId('factura-emitida-vto')).toHaveTextContent('2026-10-01');
      expect(screen.getByTestId('factura-emitida-preparando')).toBeInTheDocument();
      expect(screen.queryByTestId('factura-emitida-pdf')).toBeNull();

      await vi.advanceTimersByTimeAsync(1600);

      const pdf = await screen.findByTestId('factura-emitida-pdf');
      expect(pdf).toHaveAttribute('href', 'https://afip.test/f.pdf');
      expect(screen.queryByTestId('factura-emitida-preparando')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('BL-C2: terminado sin PDF ni Drive dice que se emitió (CAE válido), no que falló', async () => {
    mockConfirmar.mockResolvedValue({ emitida: true, estado: estadoEmitido({ terminado: true }) });
    render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);
    fireEvent.click(screen.getByTestId('factura-propuesta-emitir'));
    expect(await screen.findByTestId('factura-emitida-sin-pdf')).toHaveTextContent('CAE es válido');
    expect(screen.getByTestId('factura-emitida-cae')).toBeInTheDocument();
  });

  it('BL-C2: Drive gana sobre el link de AFIP (no vence)', async () => {
    mockConfirmar.mockResolvedValue({
      emitida: true,
      estado: estadoEmitido({
        terminado: true,
        pdf: { url: 'https://afip.test/f.pdf', nombre: 'f.pdf', expiraAt: null },
        drive: { guardado: true, link: 'https://drive.test/f' },
      }),
    });
    render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);
    fireEvent.click(screen.getByTestId('factura-propuesta-emitir'));
    expect(await screen.findByTestId('factura-emitida-pdf')).toHaveAttribute('href', 'https://drive.test/f');
  });

  it('🔴 `emitida:false` (no-op del backend) NO pasa a terminal — muestra el motivo y se puede reintentar', async () => {
    mockConfirmar.mockResolvedValue({
      emitida: false,
      motivo: 'los datos cambiaron, revisá el resumen antes de confirmar',
    });
    render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);

    fireEvent.click(screen.getByTestId('factura-propuesta-emitir'));

    await waitFor(() => expect(screen.getByTestId('factura-propuesta-error')).toBeInTheDocument());
    expect(screen.getByTestId('factura-propuesta-error')).toHaveTextContent(
      'los datos cambiaron, revisá el resumen antes de confirmar',
    );
    expect(screen.queryByTestId('factura-propuesta-emitida')).toBeNull();
    expect(screen.getByTestId('factura-propuesta-emitir')).toBeInTheDocument();
  });

  it('faltantes no vacío + sin onCompletarAMano → ni Emitir ni el botón (caller no ofrece el handoff)', () => {
    render(<TarjetaFacturaPropuesta propuesta={propuesta({ faltantes: ['cliente'] })} mensajeId={MENSAJE_ID} />);

    expect(screen.queryByTestId('factura-propuesta-emitir')).toBeNull();
    expect(screen.queryByTestId('factura-propuesta-completar')).toBeNull();
    expect(mockConfirmar).not.toHaveBeenCalled();
  });

  it('faltantes no vacío + onCompletarAMano → ofrece "Completar a mano" con el facturaId del borrador', () => {
    const onCompletarAMano = vi.fn();
    render(
      <TarjetaFacturaPropuesta
        propuesta={propuesta({ faltantes: ['cliente'] })}
        mensajeId={MENSAJE_ID}
        onCompletarAMano={onCompletarAMano}
      />,
    );

    fireEvent.click(screen.getByTestId('factura-propuesta-completar'));

    expect(onCompletarAMano).toHaveBeenCalledWith('presu-12');
    expect(mockConfirmar).not.toHaveBeenCalled();
  });
});

describe('TarjetaFacturaPropuesta — factura que no salió (#166)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEstado.mockReset().mockResolvedValue(estadoEmitido({ estado: 'esperando_confirmacion', resultado: null }));
  });

  const EMITIENDO = () => estadoEmitido({ estado: 'emitiendo', resultado: null });

  async function emitirYEsperar(ms: number) {
    render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);
    fireEvent.click(screen.getByTestId('factura-propuesta-emitir'));
    // Dos `act`: el primero deja correr el efecto que arma el sondeo, el segundo lo adelanta.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  it.each([
    ['rechazo_afip', 'ARCA rechazó la factura.'],
    ['emision_sin_confirmar', 'No sabemos si la factura salió.'],
  ])('se confirmó y terminó en %s: dice «%s», no «emitida»', async (motivoCodigo, titulo) => {
    vi.useFakeTimers();
    try {
      mockConfirmar.mockResolvedValue({ emitida: true, estado: EMITIENDO() });
      mockEstado.mockResolvedValue(
        estadoEmitido({ estado: 'rechazada', resultado: null, motivo: 'Motivo del servidor', motivoCodigo, terminado: true }),
      );

      await emitirYEsperar(1600);

      const recibo = screen.getByTestId('factura-propuesta-rechazada');
      expect(recibo).toHaveTextContent(titulo);
      expect(recibo).toHaveTextContent('Motivo del servidor');
      expect(recibo).not.toHaveTextContent(/emitida|CAE/);
      if (motivoCodigo !== 'rechazo_afip') expect(recibo).not.toHaveTextContent(/rechaz/i);
      expect(screen.queryByTestId('factura-propuesta-emitida')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('se agota el sondeo sin ninguna respuesta: no afirma que salió', async () => {
    vi.useFakeTimers();
    try {
      mockConfirmar.mockResolvedValue({ emitida: true, estado: EMITIENDO() });
      mockEstado.mockRejectedValue(new ApiError(503, 'red'));

      await emitirYEsperar(1500 * 41);

      const recibo = screen.getByTestId('factura-propuesta-sin-confirmar');
      expect(recibo).toHaveTextContent('No sabemos si la factura salió.');
      expect(recibo).toHaveTextContent('Fijate en Facturación antes de hacerla de nuevo.');
      expect(recibo).not.toHaveTextContent(/emitida|CAE/);
      expect(screen.queryByTestId('factura-propuesta-emitida')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('TarjetaFacturaPropuesta — «emitida» sólo cuando ARCA contestó (#195)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEstado.mockReset().mockResolvedValue(estadoEmitido({ estado: 'esperando_confirmacion', resultado: null }));
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const emitiendo = (over: Partial<EstadoFacturaResp> = {}) =>
    estadoEmitido({ estado: 'emitiendo', resultado: null, ...over });

  async function avanzar(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  async function confirmar() {
    render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);
    fireEvent.click(screen.getByTestId('factura-propuesta-emitir'));
    await avanzar(0);
  }

  function esperaSinAfirmarNada() {
    const recibo = screen.getByTestId('factura-propuesta-emitiendo');
    expect(recibo).toHaveTextContent('Emitiendo la factura…');
    expect(recibo).toHaveTextContent('Todavía no sabemos si salió. Cuando ARCA conteste, lo vas a ver acá.');
    expect(recibo).not.toHaveTextContent(/emitida|PDF/);
    // La clase de éxito va en la superficie de adentro, no en el nodo del `testId`.
    expect(screen.getByRole('status')).not.toHaveClass('propuesta-card--exito');
    expect(screen.queryByTestId('factura-propuesta-emitida')).toBeNull();
  }

  it('(b) sigue `emitiendo` → espera; con el CAE y todavía sin PDF → «Factura emitida.»', async () => {
    mockConfirmar.mockResolvedValue({ emitida: true, estado: emitiendo() });
    mockEstado.mockResolvedValue(estadoEmitido({ estado: 'emitida' }));

    await confirmar();
    esperaSinAfirmarNada();

    await avanzar(1600);
    expect(screen.getByTestId('factura-propuesta-emitida')).toHaveTextContent('Factura emitida.');
    expect(screen.getByTestId('factura-emitida-numero')).toHaveTextContent('0001-00000042');
  });

  it('(c) `emitiendo` y después `rechazada`: «emitida» no aparece nunca', async () => {
    mockConfirmar.mockResolvedValue({ emitida: true, estado: emitiendo() });
    mockEstado.mockResolvedValue(emitiendo({ estado: 'rechazada', motivoCodigo: 'rechazo_afip', terminado: true }));

    await confirmar();
    esperaSinAfirmarNada();

    await avanzar(1600);
    expect(screen.getByTestId('factura-propuesta-rechazada')).toHaveTextContent('ARCA rechazó la factura.');
    expect(document.body).not.toHaveTextContent(/emitida/);
  });

  it('(d) se confirma sin estado → espera y vuelve a consultar', async () => {
    mockConfirmar.mockResolvedValue({ emitida: true });
    mockEstado.mockResolvedValue(estadoEmitido({ terminado: true }));

    await confirmar();
    esperaSinAfirmarNada();

    await avanzar(1600);
    expect(mockEstado).toHaveBeenCalledWith('presu-12');
    expect(screen.getByTestId('factura-propuesta-emitida')).toBeInTheDocument();
  });

  it('(i) 80 respuestas seguidas `emitiendo` no la dan por perdida', async () => {
    mockConfirmar.mockResolvedValue({ emitida: true, estado: emitiendo() });
    mockEstado.mockImplementation(async () => emitiendo());

    await confirmar();
    for (let i = 0; i < 80; i += 1) await avanzar(1500);

    expect(mockEstado.mock.calls.length).toBeGreaterThanOrEqual(80);
    esperaSinAfirmarNada();

    mockEstado.mockResolvedValue(estadoEmitido({ terminado: true }));
    await avanzar(1500);
    expect(screen.getByTestId('factura-propuesta-emitida')).toBeInTheDocument();
  });

  it('(j) confirmada que vuelve `cancelada` y terminada → no sabemos', async () => {
    mockConfirmar.mockResolvedValue({ emitida: true, estado: emitiendo({ estado: 'cancelada', terminado: true }) });

    await confirmar();

    expect(screen.getByTestId('factura-propuesta-sin-confirmar')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/emitida/);
  });
});

describe('TarjetaFacturaPropuesta — sin saber si salió (E1.55)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEstado.mockReset().mockResolvedValue(estadoEmitido({ estado: 'esperando_confirmacion', resultado: null }));
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const EN_DUDA = { emitida: false, enDuda: true as const, motivo: MOTIVO_EN_DUDA };
  const esperando = () => estadoEmitido({ estado: 'esperando_confirmacion', resultado: null });
  const avanzar = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const emitir = async () => {
    fireEvent.click(screen.getByTestId('factura-propuesta-emitir'));
    await avanzar(0);
  };
  const montar = () => render(<TarjetaFacturaPropuesta propuesta={propuesta()} mensajeId={MENSAJE_ID} />);
  const error = () => screen.queryByTestId('factura-propuesta-error')?.textContent ?? null;

  it('(h) en duda: lo dice, deja Emitir activo y se corrige sola', async () => {
    mockConfirmar.mockResolvedValue(EN_DUDA);
    mockEstado.mockResolvedValue(esperando());
    montar();
    await emitir();

    expect(error()).toBe(MOTIVO_EN_DUDA);
    expect(screen.getByTestId('factura-propuesta-emitir')).toBeEnabled();
    await avanzar(5000);
    expect(error()).toBe(MOTIVO_EN_DUDA);

    mockEstado.mockResolvedValue(estadoEmitido({ terminado: true }));
    await avanzar(5000);
    expect(screen.getByTestId('factura-propuesta-emitida')).toBeInTheDocument();
  });

  it('(h2) en duda y se desmonta: ninguna consulta más', async () => {
    mockConfirmar.mockResolvedValue(EN_DUDA);
    mockEstado.mockResolvedValue(esperando());
    const vista = montar();
    await emitir();
    vista.unmount();

    await avanzar(20_000);
    expect(mockEstado).toHaveBeenCalledTimes(1); // la de abrirse
  });

  it('(h3) en duda, se toca Emitir y lanza: sigue en duda y se corrige sola', async () => {
    mockConfirmar.mockResolvedValueOnce(EN_DUDA).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    mockEstado.mockResolvedValue(esperando());
    montar();
    await emitir();
    await emitir();

    expect(error()).toBe(MOTIVO_EN_DUDA);
    mockEstado.mockResolvedValue(estadoEmitido({ terminado: true }));
    await avanzar(5000);
    expect(screen.getByTestId('factura-propuesta-emitida')).toBeInTheDocument();
  });

  it('(h4) en duda y resulta cancelada: lo dice y deja de consultar', async () => {
    mockConfirmar.mockResolvedValue(EN_DUDA);
    mockEstado
      .mockResolvedValueOnce(esperando())
      .mockResolvedValue(estadoEmitido({ estado: 'cancelada', resultado: null }));
    montar();
    await emitir();
    await avanzar(5000);

    expect(error()).toBe('La factura se canceló y no se emitió.');
    await avanzar(20_000);
    expect(mockEstado).toHaveBeenCalledTimes(2);
  });

  it('(h5) cambio de sesión: ningún aviso; otro error sin duda previa: el de siempre', async () => {
    mockConfirmar
      .mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'SesionCambiadaError' }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    montar();
    await emitir();
    expect(error()).toBeNull();

    await emitir();
    expect(error()).toBe('No pudimos emitirla. Probá de nuevo.');
  });
});
