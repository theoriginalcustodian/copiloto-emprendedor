import { act, fireEvent, render, screen, waitFor, within, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Partial mock: sólo la red — mismo arnés que `ClientesScreen.test.tsx`/`TarjetaClientePropuesto.test.tsx`. */
vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return {
    ...original,
    guardarItem: vi.fn(),
    cancelarFactura: vi.fn(),
    confirmarConTokenFresco: vi.fn(),
    crearFactura: vi.fn(),
    estadoAfip: vi.fn(),
    esperarEcoDelSignal: vi.fn(),
    esperarEstadoEstable: vi.fn(),
    estadoFactura: vi.fn(),
    leerPortada: vi.fn(),
    listarComprobantes: vi.fn(original.listarComprobantes),
    listarImpagos: vi.fn(original.listarImpagos),
    obtenerComprobante: vi.fn(),
    listarCobros: vi.fn(),
    estadoAnulacion: vi.fn(original.estadoAnulacion),
    confirmarAnulacion: vi.fn(original.confirmarAnulacion),
    registrarCobro: vi.fn(),
    quitarItemYLeer: vi.fn(),
    setCliente: vi.fn(),
    setDatosVenta: vi.fn(),
  };
});

/** El dictado viaja por la capa de red de la WEB (`lib/api`), no por el core. */
vi.mock('../../lib/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../lib/api')>();
  return { ...original, api: { ...original.api, sendChat: vi.fn(), getReply: vi.fn() } };
});

import { api } from '../../lib/api';
import {
  cancelarFactura,
  confirmarConTokenFresco,
  crearFactura,
  esperarEcoDelSignal,
  setCliente,
  setDatosVenta,
  estadoAfip,
  estadoFactura,
  esperarEstadoEstable,
  guardarItem,
  quitarItemYLeer,
  leerPortada,
  listarComprobantes,
  estadoAnulacion,
  confirmarAnulacion,
  listarImpagos,
  listarCobros,
  obtenerComprobante,
  registrarCobro,
  ApiError,
  MOTIVO_EN_DUDA,
  tomarPendiente,
  type EstadoAfip,
  type EstadoFacturaResp,
} from '@copiloto/core';

import { PantallaFacturacion } from './PantallaFacturacion';

/** Como el de verdad: con `emitida` o `enDuda` siempre vuelve el estado contra el que comparar. */
const seMando = (r: Awaited<ReturnType<typeof confirmarConTokenFresco>>): typeof confirmarConTokenFresco => async (_id, vista) => ({
  ...r,
  estado: r.estado ?? ({ ...vista, ...(r.emitida ? { estado: 'emitiendo', tokenConfirmacion: null } : {}) } as never),
});


const mockCrearFactura = vi.mocked(crearFactura);
const mockEstadoAfip = vi.mocked(estadoAfip);
const mockEsperarEstadoEstable = vi.mocked(esperarEstadoEstable);
const mockSendChat = vi.mocked(api.sendChat);
const mockGetReply = vi.mocked(api.getReply);
const mockConfirmar = vi.mocked(confirmarConTokenFresco);

function estadoMock(over: Partial<EstadoFacturaResp> = {}): EstadoFacturaResp {
  return {
    estado: 'borrador',
    faltantes: [],
    items: [],
    total: '0.00',
    tokenConfirmacion: null,
    resultado: null,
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

function estadoAfipMock(over: Partial<EstadoAfip> = {}): { status: 'ok' } & EstadoAfip {
  return {
    status: 'ok',
    cuit: '20111111112',
    conectado: true,
    wsAutorizados: ['wsfe'],
    perfilCompleto: true,
    puedeFacturar: true,
    ambiente: 'dev',
    onboarding: null,
    ...over,
  };
}

/**
 * 🔴 **El gap real que encontró la pasada de device de D12** (misma historia que el test hermano de
 * `apps/mobile`): `estadoFacturaActual` es un eco del backend, pero `clienteLocal` es un eco LOCAL que
 * sólo `guardarClienteYActualizar` alimentaba -- si el borrador llega de afuera (`facturaIdInicial`, p.
 * ej. "Facturar desde presupuesto") con `receptor` ya cargado, `PasoResumen` mostraba "no tenemos el
 * detalle del cliente" aunque el dato estuviera ahí, viajando en `EstadoFacturaResp.receptor`.
 *
 * Sin archivo de test propio hasta ahora en este árbol -- este es el primero, con el arnés mínimo para
 * el camino "adoptar un borrador externo" (`facturaIdInicial`), que es el que exhibe el gap.
 */
describe('PantallaFacturacion (web) — adoptar un borrador ya creado (facturaIdInicial)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEstadoAfip.mockResolvedValue(estadoAfipMock());
    mockCrearFactura.mockResolvedValue({ status: 'ok', ok: true, facturaId: 'factura-1' });
  });

  it('NO crea un borrador nuevo', async () => {
    mockEsperarEstadoEstable.mockResolvedValue({ convergio: true, estado: estadoMock() });

    render(<PantallaFacturacion facturaIdInicial="presu-12" />);

    await waitFor(() => expect(mockEsperarEstadoEstable).toHaveBeenCalledWith('presu-12'));
    expect(mockCrearFactura).not.toHaveBeenCalled();
  });

  it('con receptor ya cargado en el borrador -- siembra clienteLocal, PasoResumen lo muestra sin pedirlo de nuevo', async () => {
    mockEsperarEstadoEstable.mockResolvedValue({
      convergio: true,
      estado: estadoMock({
        estado: 'esperando_confirmacion',
        items: [{ clave: 'c-1', descripcion: 'Mano de obra', cantidad: '1', precioUnitario: '30000.00', subtotal: '30000.00' }],
        total: '30000.00',
        tokenConfirmacion: 'tok-confirmar',
        receptor: {
          condicionIva: 1,
          tipoDoc: 80,
          nroDoc: '20111111112',
          nombre: 'Doña Repuestos SRL',
          domicilio: 'Av. Siempre Viva 742',
        },
      }),
    });

    render(<PantallaFacturacion facturaIdInicial="presu-12" />);

    await waitFor(() => expect(screen.getByText(/Doña Repuestos SRL/)).toBeInTheDocument());
    expect(screen.queryByTestId('facturacion-paso-resumen-cliente-no-disponible')).not.toBeInTheDocument();
    expect(mockCrearFactura).not.toHaveBeenCalled();
  });

  /**
   * 🔴 **Mismo gap que `clienteLocal`, mismo mecanismo.** `datosVentaLocal` también es un eco LOCAL
   * (ver docstring de `PasoResumen`): sin sembrarlo desde `estado.datosVenta` al adoptar un borrador
   * externo, `PasoResumen` mostraba "no tenemos el detalle de la venta" aunque el dato ya viajara en
   * `EstadoFacturaResp.datosVenta` (PR #457).
   */
  it('con datos_venta ya cargados en el borrador -- siembra datosVentaLocal, PasoResumen lo muestra sin pedirlo de nuevo', async () => {
    mockEsperarEstadoEstable.mockResolvedValue({
      convergio: true,
      estado: estadoMock({
        estado: 'esperando_confirmacion',
        items: [{ clave: 'c-1', descripcion: 'Mano de obra', cantidad: '1', precioUnitario: '30000.00', subtotal: '30000.00' }],
        total: '30000.00',
        tokenConfirmacion: 'tok-confirmar',
        receptor: {
          condicionIva: 1,
          tipoDoc: 80,
          nroDoc: '20111111112',
          nombre: 'Doña Repuestos SRL',
          domicilio: 'Av. Siempre Viva 742',
        },
        datosVenta: {
          fecha: '2026-08-14',
          concepto: 1,
          condicionVenta: 'contado',
        },
      }),
    });

    render(<PantallaFacturacion facturaIdInicial="presu-12" />);

    await waitFor(() => expect(screen.getByTestId('facturacion-paso-resumen-datos-venta')).toBeInTheDocument());
    expect(screen.queryByTestId('facturacion-paso-resumen-datos-venta-no-disponible')).not.toBeInTheDocument();
    expect(mockCrearFactura).not.toHaveBeenCalled();
  });

  /**
   * 🔴 **SM-P13 — medido en navegador real (build ef9f9bef, usuario canónico).** Desde el resumen,
   * «Editar y confirmar» → «Datos de venta» / «Cliente» abría el formulario **vacío** (fecha "",
   * condición "", «Continuar» deshabilitado) aunque el backend devolvía `datos_venta` y `receptor`
   * completos: el resumen los mostraba y los pasos de edición no. Era el gemelo del SM-H1 de mobile
   * (`useState(cargado?.x ?? '')`), que no viajó a la web. Este test lo ejerce por el camino de
   * producción (resumen → editar), no montando el paso suelto.
   */
  it('SM-P13: editar desde el resumen abre «Datos de venta» y «Cliente» PRECARGADOS con lo guardado', async () => {
    mockEsperarEstadoEstable.mockResolvedValue({
      convergio: true,
      estado: estadoMock({
        estado: 'esperando_confirmacion',
        items: [{ clave: 'c-1', descripcion: 'Mano de obra', cantidad: '1', precioUnitario: '30000.00', subtotal: '30000.00' }],
        total: '30000.00',
        tokenConfirmacion: 'tok-confirmar',
        receptor: { condicionIva: 5, tipoDoc: 99, nroDoc: '0', nombre: 'Doña Repuestos SRL', domicilio: 'Av. Siempre Viva 742' },
        datosVenta: {
          fecha: '2026-11-05',
          concepto: 2,
          condicionVenta: 'contado',
          fechaServicioDesde: '2026-11-01',
          fechaServicioHasta: '2026-11-05',
          fechaVtoPago: '2026-11-20',
        },
      }),
    });

    render(<PantallaFacturacion facturaIdInicial="presu-12" />);
    await waitFor(() => expect(screen.getByTestId('facturacion-paso-resumen-editar')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('facturacion-paso-resumen-editar'));
    fireEvent.click(screen.getByTestId('facturacion-paso-resumen-editar-datos-venta'));
    expect(screen.getByTestId('facturacion-paso-datos-venta-fecha')).toHaveValue('2026-11-05');
    expect(screen.getByTestId('facturacion-paso-datos-venta-concepto')).toHaveValue('2');
    expect(screen.getByTestId('facturacion-paso-datos-venta-condicion-venta')).toHaveValue('contado');
    expect(screen.getByTestId('facturacion-paso-datos-venta-servicio-desde')).toHaveValue('2026-11-01');
    expect(screen.getByTestId('facturacion-paso-datos-venta-servicio-hasta')).toHaveValue('2026-11-05');
    expect(screen.getByTestId('facturacion-paso-datos-venta-vto-pago')).toHaveValue('2026-11-20');
    expect(screen.getByTestId('facturacion-paso-datos-venta-continuar')).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: /volver al resumen/i }));
    fireEvent.click(screen.getByTestId('facturacion-paso-resumen-editar'));
    fireEvent.click(screen.getByTestId('facturacion-paso-resumen-editar-cliente'));
    expect(screen.getByTestId('facturacion-paso-cliente-condicion-iva')).toHaveValue('5');
    expect(screen.getByTestId('facturacion-paso-cliente-tipo-doc')).toHaveValue('99');
    expect(screen.getByTestId('facturacion-paso-cliente-nombre')).toHaveValue('Doña Repuestos SRL');
    expect(screen.getByTestId('facturacion-paso-cliente-domicilio')).toHaveValue('Av. Siempre Viva 742');
    expect(screen.getByTestId('facturacion-paso-cliente-continuar')).toBeEnabled();
  });

  it('sin receptor en el borrador -- PasoResumen sigue mostrando "no disponible" (control diferencial)', async () => {
    mockEsperarEstadoEstable.mockResolvedValue({
      convergio: true,
      estado: estadoMock({
        estado: 'esperando_confirmacion',
        items: [{ clave: 'c-1', descripcion: 'Mano de obra', cantidad: '1', precioUnitario: '30000.00', subtotal: '30000.00' }],
        total: '30000.00',
        tokenConfirmacion: 'tok-confirmar',
      }),
    });

    render(<PantallaFacturacion facturaIdInicial="presu-12" />);

    await waitFor(() =>
      expect(screen.getByTestId('facturacion-paso-resumen-cliente-no-disponible')).toBeInTheDocument(),
    );
  });
});

/**
 * 🔴 **H-A4-5 (auditoría 2026-09-22).** Antes de este fix, abrir la pantalla SIN un borrador externo
 * (`facturaIdInicial`) creaba uno solo -- el efecto 3 llamaba `crearFactura` apenas el gate resolvía
 * `puedeFacturar:true`, así que el aterrizaje era el wizard, no «Te deben»/«Mis comprobantes». El
 * mockup fuente (`Prototipo frontend/odobi-ui/mockups/05-facturacion/DECISIONES.md`) es explícito:
 * la pantalla standalone de Facturación es historial/listado, no flujo de creación -- crear vive en el
 * chat. Control negativo: con el código viejo, `mockCrearFactura` SÍ se llama sin ninguna acción del
 * usuario -- este test falla contra ese código.
 */
describe('PantallaFacturacion (web) — aterrizaje en listado, wizard detrás de "Nueva factura" (H-A4-5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEstadoAfip.mockResolvedValue(estadoAfipMock());
    mockCrearFactura.mockResolvedValue({ status: 'ok', ok: true, facturaId: 'factura-1' });
  });

  it('sin facturaIdInicial -- aterriza en el listado y NO crea un borrador solo', async () => {
    render(<PantallaFacturacion />);

    // El pill "Nueva factura" (de «Mis comprobantes») es la señal de que el listado ya pintó.
    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeInTheDocument());

    expect(mockCrearFactura).not.toHaveBeenCalled();
    expect(screen.queryByTestId('facturacion-paso-datos-venta')).not.toBeInTheDocument();
    expect(screen.queryByTestId('facturacion-cargando')).not.toBeInTheDocument();
  });

  it('tocar "Nueva factura" -- recién ahí crea el borrador y entra al wizard', async () => {
    mockEsperarEstadoEstable.mockResolvedValue({ convergio: true, estado: estadoMock() });

    render(<PantallaFacturacion />);

    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeInTheDocument());
    expect(mockCrearFactura).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('facturacion-nueva-factura-pill'));

    // FACTID (2026-09-29): `crearFactura` ahora manda una `idem_key` -- ver el describe de abajo para
    // el ciclo de vida completo. Acá sólo importa que se llame con CUIT + alguna clave.
    await waitFor(() => expect(mockCrearFactura).toHaveBeenCalledWith('20111111112', expect.any(String)));
    await waitFor(() => expect(screen.getByTestId('facturacion-paso-datos-venta')).toBeInTheDocument());
  });
});

/**
 * FACTID (`contrato_planificacion-a-todos_FACTID-mitad-frontend-idem-key-en-nueva-factura`,
 * 2026-09-29, §2): la `idem_key` se genera al primer intento de crear el borrador, se REUSA mientras
 * el intento no terminó (reintento, remonte, segunda pestaña) y se BORRA en cuanto llega el
 * `facturaId` -- nunca al emitir. `localStorage` para sobrevivir al remonte, con TTL de 10 min.
 */
describe('PantallaFacturacion (web) — idem_key en "Nueva factura" (FACTID)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockEstadoAfip.mockResolvedValue(estadoAfipMock());
  });

  it('dos corridas del efecto SIN éxito mandan la MISMA clave (reintentoBorrador)', async () => {
    mockCrearFactura.mockResolvedValueOnce({ status: 'no_disponible' });
    render(<PantallaFacturacion />);

    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('facturacion-nueva-factura-pill'));
    await waitFor(() => expect(screen.getByTestId('facturacion-error-borrador')).toBeInTheDocument());
    const claveInicial = mockCrearFactura.mock.calls[0]![1];
    expect(claveInicial).toEqual(expect.any(String));

    mockCrearFactura.mockResolvedValueOnce({ status: 'no_disponible' });
    fireEvent.click(screen.getByTestId('facturacion-error-borrador-reintentar'));

    await waitFor(() => expect(mockCrearFactura).toHaveBeenCalledTimes(2));
    expect(mockCrearFactura.mock.calls[1]![1]).toBe(claveInicial);
  });

  /**
   * 🔴 Control negativo obligatorio (§3 del contrato): sin esto, «se reusa la clave» pasa igual con una
   * constante hardcodeada -- que sería una clave fija para siempre, deduplicando TODAS las facturas del
   * tenant contra la primera.
   */
  it('después de un éxito, el intento siguiente manda una clave DISTINTA', async () => {
    mockCrearFactura.mockResolvedValueOnce({ status: 'ok', ok: true, facturaId: 'factura-1' });
    mockEsperarEstadoEstable.mockResolvedValueOnce({ convergio: true, estado: estadoMock() });
    render(<PantallaFacturacion />);

    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('facturacion-nueva-factura-pill'));
    await waitFor(() => expect(mockCrearFactura).toHaveBeenCalledTimes(1));
    const claveInicial = mockCrearFactura.mock.calls[0]![1];

    mockCrearFactura.mockResolvedValueOnce({ status: 'ok', ok: true, facturaId: 'factura-2' });
    mockEsperarEstadoEstable.mockResolvedValueOnce({ convergio: true, estado: estadoMock() });
    fireEvent.click(screen.getByTestId('facturacion-nueva-factura-pill'));

    await waitFor(() => expect(mockCrearFactura).toHaveBeenCalledTimes(2));
    expect(mockCrearFactura.mock.calls[1]![1]).not.toBe(claveInicial);
  });

  it('la clave sobrevive a un remonte dentro del TTL -- mismo POST en vuelo, mismo borrador', async () => {
    mockCrearFactura.mockImplementation(() => new Promise(() => {})); // nunca resuelve: intento en vuelo
    const { unmount } = render(<PantallaFacturacion />);

    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('facturacion-nueva-factura-pill'));
    await waitFor(() => expect(mockCrearFactura).toHaveBeenCalledTimes(1));
    const claveInicial = mockCrearFactura.mock.calls[0]![1];
    unmount();

    mockCrearFactura.mockClear();
    mockCrearFactura.mockImplementation(() => new Promise(() => {}));
    render(<PantallaFacturacion />);

    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('facturacion-nueva-factura-pill'));
    await waitFor(() => expect(mockCrearFactura).toHaveBeenCalledTimes(1));
    expect(mockCrearFactura.mock.calls[0]![1]).toBe(claveInicial);
  });

  it('la clave NO sobrevive fuera del TTL -- se genera una nueva', async () => {
    window.localStorage.setItem(
      'copiloto-facturacion-idem-key',
      JSON.stringify({ clave: 'clave-vieja-huerfana', ts: Date.now() - 11 * 60 * 1000 }),
    );
    mockCrearFactura.mockResolvedValueOnce({ status: 'ok', ok: true, facturaId: 'factura-1' });
    mockEsperarEstadoEstable.mockResolvedValueOnce({ convergio: true, estado: estadoMock() });
    render(<PantallaFacturacion />);

    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('facturacion-nueva-factura-pill'));

    await waitFor(() => expect(mockCrearFactura).toHaveBeenCalledTimes(1));
    expect(mockCrearFactura.mock.calls[0]![1]).not.toBe('clave-vieja-huerfana');
  });
});

/**
 * SM-P7 — el dock del pie va SIEMPRE (decisión del operador 2026-11-04): con el gate bloqueado y con el
 * wizard abierto también. Antes un test afirmaba lo contrario (gate listo Y vista listado) y estaba
 * verde POR la condición que había que eliminar.
 */
describe('PantallaFacturacion (web) — SM-P7: el dock del pie va siempre', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCrearFactura.mockResolvedValue({ status: 'ok', ok: true, facturaId: 'factura-1' });
  });

  it('gate listo + listado: hay dock y el campo se puede escribir', async () => {
    mockEstadoAfip.mockResolvedValue(estadoAfipMock());
    render(<PantallaFacturacion />);
    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeInTheDocument());

    expect(screen.getByPlaceholderText('Pedile una factura al copiloto…')).not.toBeDisabled();
  });

  it('gate bloqueado: el dock sigue estando', async () => {
    mockEstadoAfip.mockResolvedValue(estadoAfipMock({ puedeFacturar: false, motivoNoPuedeFacturar: null }));
    render(<PantallaFacturacion onConfigurar={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('facturacion-cta-configurar')).toBeInTheDocument());

    expect(screen.getByTestId('dock-funcion')).toBeInTheDocument();
  });

  it('wizard abierto (borrador externo): el dock sigue estando', async () => {
    mockEstadoAfip.mockResolvedValue(estadoAfipMock());
    mockEsperarEstadoEstable.mockResolvedValue({ convergio: true, estado: estadoMock() });
    render(<PantallaFacturacion facturaIdInicial="factura-1" />);
    await waitFor(() => expect(screen.getByTestId('facturacion-paso-datos-venta')).toBeInTheDocument());

    expect(screen.getByTestId('dock-funcion')).toBeInTheDocument();
  });
});

/**
 * SM-P13 — Facturación PRELLENA como las otras cuatro funciones: lo dictado NO va al chat, viaja a `/chat`
 * con `kind="dictado:factura"` y la card `factura_propuesta` se pinta ACÁ. El backend propone, nunca emite.
 * Los `waitFor` esperan el sondeo real de `dictarPorChat` (1 s por tick).
 */
describe('PantallaFacturacion (web) — SM-P13: dictado de factura prellena, no manda al chat', () => {
  const EFECTIVA = 'dictado:factura:sid-1';
  const ESPERA = { timeout: 5000 };

  const cardFactura = (faltantes: string[]) => ({
    kind: 'factura_propuesta',
    data: {
      factura_id: 'fac-7',
      faltantes,
      items: [{ descripcion: 'Instalación', cantidad: 1, precio_unitario: 150000 }],
      cliente: { razon_social: 'Panadería La Esquina', cuit: '30712345678', condicion_iva: 'RESPONSABLE_INSCRIPTO', del_registro: false },
      total: 150000,
      tipo_comprobante: 'FACTURA_C',
    },
  });

  function dictar(texto: string) {
    const campo = screen.getByPlaceholderText('Pedile una factura al copiloto…');
    fireEvent.change(campo, { target: { value: texto } });
    fireEvent.keyDown(campo, { key: 'Enter' });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    tomarPendiente();
    mockEstadoAfip.mockResolvedValue(estadoAfipMock());
    vi.mocked(estadoFactura).mockResolvedValue(estadoMock({ estado: 'esperando_confirmacion' }));
    mockSendChat.mockResolvedValue({ wf_id: 'wf-1', accepted: true, session_id: EFECTIVA });
    mockEsperarEstadoEstable.mockResolvedValue({ convergio: true, estado: estadoMock() });
  });

  it('caso COMPLETO: manda kind="dictado:factura", pinta la card prellenada y NO emite ni va al chat', async () => {
    mockGetReply.mockResolvedValue({ next_id: 3, replies: [{ id: 3, text: '', card: cardFactura([]) as never }] });
    render(<PantallaFacturacion />);
    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeInTheDocument());

    dictar('facturale 150 mil a la panadería');

    expect(await screen.findByTestId('factura-propuesta', undefined, ESPERA)).toBeInTheDocument();
    expect(mockSendChat).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'facturale 150 mil a la panadería', kind: 'dictado:factura' }),
    );
    expect(screen.getByTestId('factura-propuesta-total')).toHaveTextContent('150000');
    expect(screen.getByTestId('factura-propuesta-emitir')).toBeInTheDocument();
    // Prellenar no es emitir: el gate sigue en manos de quien toca «Emitir la factura».
    expect(mockConfirmar).not.toHaveBeenCalled();
    expect(mockCrearFactura).not.toHaveBeenCalled();
    expect(tomarPendiente()).toBeNull();
  });

  it('navegador real (SM-P13): la card se trae a la vista y el campo recupera el foco al terminar el dictado', async () => {
    const scroll = vi.fn();
    const previo = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    try {
      mockGetReply.mockResolvedValue({ next_id: 3, replies: [{ id: 3, text: '', card: cardFactura([]) as never }] });
      render(<PantallaFacturacion />);
      await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeInTheDocument());
      const campo = within(screen.getByTestId('dock-funcion')).getByRole('textbox');
      campo.focus();

      dictar('facturale 150 mil a la panadería');

      expect(await screen.findByTestId('factura-propuesta', undefined, ESPERA)).toBeInTheDocument();
      await waitFor(() => expect(scroll).toHaveBeenCalled());
      await waitFor(() => expect(campo).toHaveFocus());
    } finally {
      Element.prototype.scrollIntoView = previo;
    }
  });

  it('caso INCOMPLETO: el 1er turno es una PREGUNTA SIN CARD (nada que prellenar) y el 2º, por el MISMO hilo, trae la card', async () => {
    mockGetReply
      .mockResolvedValueOnce({ next_id: 2, replies: [{ id: 2, text: '¿A quién le facturo?' }] })
      .mockResolvedValueOnce({ next_id: 5, replies: [{ id: 5, text: '', card: cardFactura(['receptor']) as never }] });
    render(<PantallaFacturacion />);
    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeInTheDocument());

    dictar('facturá 150 mil');

    // La pregunta se ve y NO hay card (ni vacía).
    expect(await screen.findByText('¿A quién le facturo?', undefined, ESPERA)).toBeInTheDocument();
    expect(screen.queryByTestId('factura-propuesta')).not.toBeInTheDocument();

    dictar('a la panadería');

    expect(await screen.findByTestId('factura-propuesta', undefined, ESPERA)).toBeInTheDocument();
    // Misma sesión y lectura DESDE el cursor del turno 1: sin eso relee la pregunta vieja.
    expect(mockSendChat).toHaveBeenCalledTimes(2);
    expect(mockSendChat.mock.calls[1]![0].session_id).toBe(mockSendChat.mock.calls[0]![0].session_id);
    expect(mockGetReply).toHaveBeenLastCalledWith(EFECTIVA, 2);
    // Incompleta: no se ofrece emitir; se ofrece completar a mano sobre el mismo borrador.
    expect(screen.queryByTestId('factura-propuesta-emitir')).not.toBeInTheDocument();
    expect(screen.getByTestId('factura-propuesta-completar')).toBeInTheDocument();
    expect(mockConfirmar).not.toHaveBeenCalled();
  });

  it('«Completar a mano» sigue sobre el MISMO borrador, en el wizard', async () => {
    mockGetReply.mockResolvedValue({ next_id: 3, replies: [{ id: 3, text: '', card: cardFactura(['receptor']) as never }] });
    render(<PantallaFacturacion />);
    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeInTheDocument());

    dictar('facturá 150 mil');
    fireEvent.click(await screen.findByTestId('factura-propuesta-completar', undefined, ESPERA));

    await waitFor(() => expect(mockEsperarEstadoEstable).toHaveBeenCalledWith('fac-7'));
    expect(await screen.findByTestId('facturacion-paso-datos-venta')).toBeInTheDocument();
    expect(screen.queryByTestId('factura-propuesta')).not.toBeInTheDocument();
    expect(mockCrearFactura).not.toHaveBeenCalled();
  });

  it('«Revisar la factura» abre la factura aunque ya fuera la del asistente', async () => {
    vi.mocked(confirmarConTokenFresco).mockResolvedValue({ emitida: false, cambio: true, motivo: 'cambió' });
    mockGetReply.mockResolvedValue({ next_id: 3, replies: [{ id: 3, text: '', card: cardFactura([]) as never }] });
    render(<PantallaFacturacion facturaIdInicial="fac-7" />);
    await waitFor(() => expect(screen.getByTestId('facturacion-paso-datos-venta')).toBeInTheDocument());

    dictar('facturá 150 mil');
    fireEvent.click(await screen.findByTestId('factura-propuesta-emitir', undefined, ESPERA));
    fireEvent.click(await screen.findByText('Revisar la factura'));

    expect(await screen.findByTestId('facturacion-paso-datos-venta')).toBeInTheDocument();
    expect(mockEsperarEstadoEstable).toHaveBeenCalledTimes(2);
  });

  it('si el backend no responde: aviso visible y ninguna card (no se degrada en silencio)', async () => {
    mockSendChat.mockRejectedValue(new Error('red'));
    render(<PantallaFacturacion />);
    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeInTheDocument());

    dictar('facturá 150 mil');

    expect(await screen.findByText('No pude consultar al asistente. Probá de nuevo.', undefined, ESPERA)).toBeInTheDocument();
    expect(screen.queryByTestId('factura-propuesta')).not.toBeInTheDocument();
  });
});

describe('PantallaFacturacion (web) — SM-E1: puedeFacturar:false por condición IVA NO es «configurá»', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Responsable Inscripto con perfil cargado: explica que A/B no está disponible y NO ofrece configurar', async () => {
    mockEstadoAfip.mockResolvedValue(
      estadoAfipMock({ puedeFacturar: false, motivoNoPuedeFacturar: 'condicion_iva_no_soportada' }),
    );
    render(<PantallaFacturacion onConfigurar={() => {}} />);

    await waitFor(() => expect(screen.getByTestId('facturacion-no-puede-facturar')).toBeInTheDocument());
    expect(screen.getByTestId('facturacion-no-puede-facturar')).toHaveTextContent(/Responsables Inscriptos/);
    expect(screen.queryByTestId('facturacion-cta-configurar')).not.toBeInTheDocument();
    expect(screen.queryByText(/Todavía no configuraste/)).not.toBeInTheDocument();
    expect(mockCrearFactura).not.toHaveBeenCalled();
  });

  it('control del par: SIN motivo (falta configurar) sí muestra el CTA y no el aviso', async () => {
    mockEstadoAfip.mockResolvedValue(estadoAfipMock({ puedeFacturar: false, motivoNoPuedeFacturar: null }));
    render(<PantallaFacturacion onConfigurar={() => {}} />);

    await waitFor(() => expect(screen.getByTestId('facturacion-cta-configurar')).toBeInTheDocument());
    expect(screen.getByText(/Todavía no configuraste/)).toBeInTheDocument();
    expect(screen.queryByTestId('facturacion-no-puede-facturar')).not.toBeInTheDocument();
  });

  it('un motivo que la app no conoce NO cae en «configurá» (sería el mismo lazo)', async () => {
    mockEstadoAfip.mockResolvedValue(
      estadoAfipMock({ puedeFacturar: false, motivoNoPuedeFacturar: 'desconocido' }),
    );
    render(<PantallaFacturacion onConfigurar={() => {}} />);

    await waitFor(() => expect(screen.getByTestId('facturacion-no-puede-facturar')).toBeInTheDocument());
    expect(screen.queryByTestId('facturacion-cta-configurar')).not.toBeInTheDocument();
  });
});

/**
 * SM-N44 (contrato de NO-DIVERGENCIA con mobile). En mobile el gate se CORRIGE con `cuitVinculado` porque
 * mobile CACHEA el CUIT en el teléfono y lo manda al backend: un CUIT cacheado que no es del tenant se
 * re-escribía a sí mismo para siempre. Web NO tiene esa caché y por eso NO necesita esa corrección: pregunta
 * `estadoAfip()` SIN parámetro y el backend resuelve el CUIT del propio tenant (`primer_cuit()`,
 * afip_web.py:709), así que `res.cuit` ya es suyo. Esto lo sostenía sólo un comentario; si alguien le agrega
 * un CUIT a la llamada «para ser consistente con mobile», revive el defecto y nada lo frenaba.
 */
describe('PantallaFacturacion (web) — SM-N44: el gate pregunta SIN CUIT (no hay caché que corregir)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('llama estadoAfip() sin argumentos aunque la respuesta traiga cuitVinculado', async () => {
    mockEstadoAfip.mockResolvedValue(estadoAfipMock({ cuit: '20111111112', cuitVinculado: '27999999995' }));
    render(<PantallaFacturacion />);

    await waitFor(() => expect(mockEstadoAfip).toHaveBeenCalled());
    // Invariante: web nunca manda un CUIT en el gate. Con argumento, el backend podría rechazarlo.
    expect(mockEstadoAfip.mock.calls.every((c) => c.length === 0)).toBe(true);
    // Y el gate llega a «listo» con `res.cuit` (el del tenant): no se re-pregunta con el `cuitVinculado`.
    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeInTheDocument());
  });
});

describe('PantallaFacturacion (web) — factura que no salió (#166)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEstadoAfip.mockResolvedValue(estadoAfipMock());
  });

  async function montarRechazada(over: Partial<EstadoFacturaResp>) {
    mockEsperarEstadoEstable.mockResolvedValue({
      convergio: true,
      estado: estadoMock({ estado: 'rechazada', terminado: true, ...over }),
    });
    render(<PantallaFacturacion facturaIdInicial="presu-12" />);
    return screen.findByTestId('facturacion-rechazada');
  }

  it.each([
    ['rechazo_afip', 'ARCA rechazó la factura', true],
    ['emision_sin_confirmar', 'No sabemos si la factura salió', false],
  ])('%s: título «%s» y en color de error sólo si fue ARCA', async (motivoCodigo, titulo, peligro) => {
    const bloque = await montarRechazada({ motivo: 'Motivo del servidor', motivoCodigo });

    const encabezado = screen.getByRole('heading', { name: titulo });
    expect(encabezado.classList.contains('facturacion-screen__placeholder-titulo--peligro')).toBe(peligro);
    expect(bloque).toHaveTextContent('Motivo del servidor');
    if (!peligro) expect(bloque).not.toHaveTextContent(/rechaz/i);
  });

  it.each([null, '   '])('sin motivo (%j): título y «Nueva factura», sin línea vacía', async (motivo) => {
    await montarRechazada({ motivo });

    expect(screen.getByRole('heading', { name: 'La factura no salió' })).toBeInTheDocument();
    expect(screen.queryByTestId('facturacion-rechazada-motivo')).toBeNull();
    expect(screen.getByTestId('facturacion-rechazada-nueva')).toBeInTheDocument();
  });
});

describe('PantallaFacturacion — sin saber si salió (E1.55)', () => {
  const EN_DUDA = { emitida: false, enDuda: true as const, motivo: MOTIVO_EN_DUDA };
  const ITEM = { clave: 'c-1', descripcion: 'Mano de obra', cantidad: '1', precioUnitario: '30000.00', subtotal: '30000.00' };
  const enResumen = () =>
    estadoMock({ estado: 'esperando_confirmacion', items: [ITEM], total: '30000.00', tokenConfirmacion: 'tok' });
  const conCae = () =>
    estadoMock({
      estado: 'emitida',
      terminado: true,
      resultado: {
        ok: true, duplicado: false, cae: '74123456789012', caeVto: '2026-10-01', nro: 42,
        tipoCbte: 11, puntoVenta: 1, id: null, alertaDobleEmision: false,
      },
    });
  const mockLeer = vi.mocked(estadoFactura);

  const avanzar = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const tocar = async (id: string) => {
    await act(async () => void fireEvent.click(screen.getByTestId(id)));
    await avanzar();
  };
  const montarEnResumen = async () => {
    render(<PantallaFacturacion facturaIdInicial="presu-12" />);
    await avanzar();
    await avanzar();
  };
  const confirmar = () => tocar('facturacion-paso-resumen-confirmar');
  const esta = (id: string) => expect(screen.getByTestId(id)).toBeInTheDocument();
  const aviso = (texto: string) =>
    expect(screen.getByTestId('facturacion-paso-resumen-aviso-no-op')).toHaveTextContent(texto);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.mocked(estadoAfip).mockResolvedValue(estadoAfipMock());
    vi.mocked(esperarEstadoEstable).mockResolvedValue({ convergio: true, estado: enResumen() });
    vi.mocked(crearFactura).mockResolvedValue({ status: 'ok', ok: true, facturaId: 'factura-2' });
    vi.mocked(confirmarConTokenFresco).mockReset();
    mockLeer.mockReset().mockResolvedValue(enResumen());
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('(i) confirmada sin estado: paso «emitiendo» y, con el CAE, el comprobante', async () => {
    vi.mocked(confirmarConTokenFresco).mockImplementation(seMando({ emitida: true }));
    await montarEnResumen();
    await confirmar();

    esta('facturacion-paso-emitiendo');
    mockLeer.mockResolvedValue(conCae());
    await avanzar(1500);
    esta('facturacion-comprobante');
  });

  it('(i2) confirma con lo que está a la vista; si cambió, muestra la nueva y el próximo toque va con ésa', async () => {
    const vieja = { ...enResumen(), receptor: { condicionIva: 5, tipoDoc: 96, nroDoc: '30111222', nombre: 'Cliente Viejo', domicilio: '' } };
    vi.mocked(esperarEstadoEstable).mockResolvedValue({ convergio: true, estado: vieja });
    const nueva = { ...enResumen(), total: '999.00', receptor: { condicionIva: 5, tipoDoc: 96, nroDoc: '30111222', nombre: 'Cliente Nuevo', domicilio: '' } };
    vi.mocked(confirmarConTokenFresco).mockResolvedValueOnce({ emitida: false, cambio: true, motivo: 'cambió', estado: nueva });
    vi.mocked(confirmarConTokenFresco).mockImplementation(seMando({ emitida: true }));
    await montarEnResumen();
    await confirmar();
    expect(confirmarConTokenFresco).toHaveBeenLastCalledWith(expect.any(String), vieja);
    esta('facturacion-paso-resumen');
    aviso('cambió');
    expect(screen.getByTestId('facturacion-paso-resumen')).toHaveTextContent(/Cliente Nuevo/);
    expect(screen.getByTestId('facturacion-paso-resumen')).toHaveTextContent(/999/);
    await confirmar();
    expect(confirmarConTokenFresco).toHaveBeenLastCalledWith(expect.any(String), nueva);
  });

  it('(j) en duda: el motivo en el resumen y después el comprobante', async () => {
    vi.mocked(confirmarConTokenFresco).mockImplementation(seMando(EN_DUDA));
    await montarEnResumen();
    await confirmar();

    aviso(MOTIVO_EN_DUDA);
    mockLeer.mockResolvedValue(conCae());
    await avanzar(5000);
    esta('facturacion-comprobante');
  });

  it('(j2) en duda y editando, una lectura atrasada no pisa lo que se ve', async () => {
    vi.mocked(confirmarConTokenFresco).mockImplementation(seMando(EN_DUDA));
    await montarEnResumen();
    await confirmar();
    await tocar('facturacion-paso-resumen-editar');
    await tocar('facturacion-paso-resumen-editar-items');
    mockLeer.mockResolvedValue(estadoMock({ estado: 'items_ok', items: [] }));
    await avanzar(10_000);

    expect(mockLeer).toHaveBeenCalled();
    esta('facturacion-paso-items');
    expect(screen.getByText(/Mano de obra/)).toBeInTheDocument();
  });

  it('(j3) en duda y cancelada: paso «cancelada» y ninguna consulta más', async () => {
    vi.mocked(confirmarConTokenFresco).mockImplementation(seMando(EN_DUDA));
    await montarEnResumen();
    await confirmar();
    mockLeer.mockResolvedValue(estadoMock({ estado: 'cancelada' }));
    await avanzar(5000);

    esta('facturacion-cancelada');
    await avanzar(20_000);
    expect(mockLeer).toHaveBeenCalledTimes(1);
  });

  it('(k) si lanza: el texto de siempre; con una duda previa, la duda', async () => {
    vi.mocked(confirmarConTokenFresco)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockImplementationOnce(seMando(EN_DUDA))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await montarEnResumen();
    await confirmar();
    aviso('No pudimos emitirla. Probá de nuevo.');

    await confirmar();
    await confirmar();
    aviso(MOTIVO_EN_DUDA);
  });

  it('(l) en duda y «Nueva factura»: ninguna consulta más, de la anterior ni de la nueva', async () => {
    vi.mocked(confirmarConTokenFresco).mockImplementation(seMando(EN_DUDA));
    await montarEnResumen();
    await confirmar();
    await tocar('facturacion-nueva-factura-pill');
    await avanzar(20_000);

    esta('facturacion-paso-resumen');
    expect(mockLeer).not.toHaveBeenCalled();
  });

  it('(l2) «Nueva factura» con la confirmación sin contestar: la respuesta no toca la nueva', async () => {
    let contestar!: () => void;
    vi.mocked(confirmarConTokenFresco).mockReturnValue(
      new Promise((ok) => (contestar = () => ok({ emitida: true }))),
    );
    vi.mocked(esperarEstadoEstable)
      .mockResolvedValueOnce({ convergio: true, estado: enResumen() })
      .mockResolvedValue({ convergio: true, estado: estadoMock() });
    await montarEnResumen();
    await confirmar();
    await tocar('facturacion-nueva-factura-pill');
    await avanzar();
    await act(async () => contestar());

    esta('facturacion-paso-datos-venta');
    expect(screen.queryByTestId('facturacion-paso-emitiendo')).toBeNull();
  });
});

describe('PantallaFacturacion — «Facturado este mes» (E1.35a)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(estadoAfip).mockResolvedValue(estadoAfipMock());
    vi.mocked(leerPortada).mockResolvedValue({ status: 'ok', portada: { mes: { facturado: '10.00' } } } as never);
  });

  it('(n) una factura que termina vuelve a pedir la portada', async () => {
    let terminar!: () => void;
    vi.mocked(esperarEstadoEstable).mockReturnValue(
      new Promise((ok) => {
        terminar = () => ok({ convergio: true, estado: estadoMock({ estado: 'emitida', terminado: true }) });
      }),
    );
    render(<PantallaFacturacion facturaIdInicial="presu-12" />);
    await waitFor(() => expect(screen.getByTestId('facturacion-resumen-total')).toHaveTextContent('$10,00'));
    expect(leerPortada).toHaveBeenCalledTimes(1);

    await act(async () => terminar());
    await waitFor(() => expect(leerPortada).toHaveBeenCalledTimes(2));
  });
});

describe('PantallaFacturacion — ítem sin ver (E1.47b)', () => {
  const item = (clave: string, descripcion: string) => ({
    clave, descripcion, cantidad: '1', precioUnitario: '100', subtotal: '100.00',
  });
  const VIEJO = item('c-0', 'Cable');
  const resumenCon = (...items: ReturnType<typeof item>[]) =>
    estadoMock({ estado: 'esperando_confirmacion', items, total: '100.00', tokenConfirmacion: 'tok' });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(estadoAfip).mockResolvedValue(estadoAfipMock());
    vi.mocked(esperarEstadoEstable).mockResolvedValue({ convergio: true, estado: resumenCon(VIEJO) });
    vi.mocked(guardarItem).mockReset().mockResolvedValue(null);
  });

  it('(i) «Actualizar» relee y el ítem se ve una sola vez', async () => {
    vi.mocked(estadoFactura).mockResolvedValue(resumenCon(VIEJO, item('c-1', 'Mano de obra')));
    render(<PantallaFacturacion facturaIdInicial="presu-12" />);
    await screen.findByTestId('facturacion-paso-resumen');
    fireEvent.click(screen.getByTestId('facturacion-paso-resumen-editar'));
    fireEvent.click(screen.getByTestId('facturacion-paso-resumen-editar-items'));
    await screen.findByTestId('facturacion-paso-items');
    fireEvent.change(screen.getByTestId('facturacion-paso-items-descripcion'), { target: { value: 'Mano de obra' } });
    fireEvent.change(screen.getByTestId('facturacion-paso-items-cantidad'), { target: { value: '1' } });
    fireEvent.change(screen.getByTestId('facturacion-paso-items-precio-unitario'), { target: { value: '100' } });
    fireEvent.click(screen.getByTestId('facturacion-paso-items-agregar'));
    await screen.findByTestId('facturacion-paso-items-actualizar');
    fireEvent.click(screen.getByTestId('facturacion-paso-items-actualizar'));

    await screen.findByTestId('facturacion-paso-items-fila-1');
    expect(screen.queryByTestId('facturacion-paso-items-fila-2')).toBeNull();
    await waitFor(() => expect(screen.queryByTestId('facturacion-paso-items-actualizar')).toBeNull());
    expect(guardarItem).toHaveBeenCalledTimes(1);
  });
});

describe('PantallaFacturacion (web) — lo que pinta el resumen y «Reintentar»', () => {
  const venta = { fecha: '2026-11-05', concepto: 2 as const, condicionVenta: 'contado', fechaServicioDesde: '2026-11-01', fechaServicioHasta: '2026-11-04', fechaVtoPago: '2026-11-20' };
  const receptor = { condicionIva: 5, tipoDoc: 96, nroDoc: '30111222', nombre: '', domicilio: '' };
  const enResumen = (over: Partial<EstadoFacturaResp> = {}) =>
    estadoMock({
      estado: 'esperando_confirmacion',
      items: [{ clave: 'c-1', descripcion: 'Mano de obra', cantidad: '1', precioUnitario: '10.00', subtotal: '10.00' }],
      total: '10.00',
      tokenConfirmacion: 'tok',
      datosVenta: venta,
      receptor,
      ...over,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mockEstadoAfip.mockResolvedValue(estadoAfipMock());
  });

  it('F98: muestra el documento, las fechas de servicio, el vencimiento y la condición de IVA', async () => {
    mockEsperarEstadoEstable.mockResolvedValue({ convergio: true, estado: enResumen() });
    render(<PantallaFacturacion facturaIdInicial="presu-12" />);
    const resumen = await screen.findByTestId('facturacion-paso-resumen');
    expect(resumen).toHaveTextContent('DNI 30111222');
    expect(resumen).not.toHaveTextContent('sin identificar');
    expect(resumen).toHaveTextContent('Servicio: del 1 nov 2026 al 4 nov 2026');
    expect(resumen).toHaveTextContent('Vence el pago: 20 nov 2026');
    expect(resumen).toHaveTextContent('IVA: Consumidor Final');
  });

  it('F98: sin documento ni fechas de servicio no inventa renglones', async () => {
    mockEsperarEstadoEstable.mockResolvedValue({
      convergio: true,
      // Lo que manda el servidor cuando no hay datos del cliente (`afip_rules.Receptor`).
      estado: enResumen({ datosVenta: { fecha: '2026-11-05', concepto: 1, condicionVenta: 'contado' }, receptor: { condicionIva: 5, tipoDoc: 99, nroDoc: '0', nombre: 'Consumidor Final', domicilio: '-' } }),
    });
    render(<PantallaFacturacion facturaIdInicial="presu-12" />);
    const resumen = await screen.findByTestId('facturacion-paso-resumen');
    expect(within(resumen).getByText('Consumidor Final')).toBeInTheDocument();
    expect(resumen).not.toHaveTextContent(/Servicio: |Vence el pago|DNI| · -|Consumidor Final 0/);
  });

  it('con tipo de documento 99 el IVA dice «Consumidor Final», y un número cargado no se oculta', async () => {
    mockEsperarEstadoEstable.mockResolvedValue({
      convergio: true,
      estado: enResumen({ receptor: { ...receptor, condicionIva: 1, tipoDoc: 99 } }),
    });
    render(<PantallaFacturacion facturaIdInicial="presu-12" />);
    const resumen = await screen.findByTestId('facturacion-paso-resumen');
    expect(resumen).toHaveTextContent('IVA: Consumidor Final');
    expect(resumen).toHaveTextContent('30111222');
  });

  it('crear sale bien y falla la primera lectura: «Reintentar» crea con la MISMA clave', async () => {
    window.localStorage.clear();
    mockCrearFactura.mockResolvedValue({ status: 'ok', ok: true, facturaId: 'factura-1' });
    mockEsperarEstadoEstable.mockRejectedValueOnce(new Error('sin red')).mockResolvedValue({ convergio: true, estado: estadoMock() });
    render(<PantallaFacturacion />);
    fireEvent.click(await screen.findByTestId('facturacion-nueva-factura-pill'));
    fireEvent.click(await screen.findByTestId('facturacion-error-borrador-reintentar'));
    await waitFor(() => expect(mockCrearFactura).toHaveBeenCalledTimes(2));
    expect(mockCrearFactura.mock.calls[1]![1]).toBe(mockCrearFactura.mock.calls[0]![1]);
  });

  it('F247-1: si la venta cambió, el resumen pinta la del servidor y no la que se tenía', async () => {
    mockEsperarEstadoEstable.mockResolvedValue({ convergio: true, estado: enResumen() });
    mockConfirmar.mockResolvedValueOnce({ emitida: false, cambio: true, motivo: 'cambió', estado: enResumen({ datosVenta: { ...venta, fecha: '2026-12-09' } }) });
    render(<PantallaFacturacion facturaIdInicial="presu-12" />);
    fireEvent.click(await screen.findByTestId('facturacion-paso-resumen-confirmar'));
    await screen.findByTestId('facturacion-paso-resumen-aviso-no-op');
    expect(screen.getByTestId('facturacion-paso-resumen-datos-venta')).toHaveTextContent('9 dic 2026');
  });

  it('F247-2: si falla la lectura de una factura existente, «Reintentar» vuelve a leerla', async () => {
    mockEsperarEstadoEstable.mockRejectedValueOnce(new Error('sin red')).mockResolvedValue({ convergio: true, estado: enResumen() });
    render(<PantallaFacturacion facturaIdInicial="presu-12" />);
    expect(await screen.findByText('No pudimos abrir esta factura.')).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('facturacion-error-borrador-reintentar'));
    expect(await screen.findByTestId('facturacion-paso-resumen')).toBeInTheDocument();
    expect(mockEsperarEstadoEstable).toHaveBeenCalledTimes(2);
    expect(mockCrearFactura).not.toHaveBeenCalled();
  });
});

describe('PantallaFacturacion (web) — dice por qué no avanza (E1.90)', () => {
  const f = (codigo: string, campo: string, mensaje: string) => ({ codigo, campo, mensaje });
  const CUIT_MALO = f('cuit_receptor_invalido', 'receptor.nro_doc', 'El CUIT del cliente no es válido.');
  const receptor = { condicionIva: 1, tipoDoc: 80, nroDoc: '20111111111', nombre: '', domicilio: '' };
  const conCliente = (over: Partial<EstadoFacturaResp> = {}) => estadoMock({ estado: 'items_ok', receptor, ...over });
  const enResumen = () =>
    estadoMock({
      estado: 'esperando_confirmacion',
      items: [{ clave: 'c-1', descripcion: 'Cable', cantidad: '1', precioUnitario: '10.00', subtotal: '10.00' }],
      total: '10.00',
      tokenConfirmacion: 'tok',
      receptor,
    });
  const AVISOS: [string, string, Partial<EstadoFacturaResp>][] = [
    ['CUIT malo', 'cliente', { estado: 'items_ok', faltantes: [CUIT_MALO] }],
    ['monto sobre el tope', 'cliente', { estado: 'items_ok', faltantes: [f('supera_tope_sin_identificar', 'receptor.nro_doc', 'Por el monto hay que identificar al cliente.')] }],
    ['fecha a más de 10 días', 'datos-venta', { estado: 'borrador', faltantes: [f('fecha_fuera_de_rango', 'fecha', 'ARCA sólo acepta ±10 días.')] }],
    ['perfil incompleto', 'cliente', { estado: 'cliente_ok', faltantes: [f('razon_social_vacio', 'razon_social', 'Falta completar razón social en Ajustes.')] }],
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    mockEstadoAfip.mockResolvedValue(estadoAfipMock());
    vi.mocked(setCliente).mockReset().mockResolvedValue({ ok: true });
    vi.mocked(setDatosVenta).mockReset().mockResolvedValue({ ok: true });
    vi.mocked(cancelarFactura).mockReset().mockResolvedValue({ ok: true });
    vi.mocked(esperarEcoDelSignal).mockReset();
    vi.mocked(estadoFactura).mockReset();
  });

  async function abrir(estado: EstadoFacturaResp, paso: string) {
    mockEsperarEstadoEstable.mockReset().mockResolvedValue({ convergio: true, estado });
    render(<PantallaFacturacion facturaIdInicial="presu-12" />);
    await screen.findByTestId(`facturacion-paso-${paso}`);
  }
  const tocar = (id: string) => fireEvent.click(screen.getByTestId(`facturacion-paso-${id}`));
  const nombrar = (nombre: string) =>
    fireEvent.change(screen.getByTestId('facturacion-paso-cliente-nombre'), { target: { value: nombre } });
  const eco = (estado: EstadoFacturaResp, cambio = true) =>
    vi.mocked(esperarEcoDelSignal).mockResolvedValue({ estado, cambio });

  it.each([
    ['cliente', 'items_ok', CUIT_MALO],
    ['datos-venta', 'borrador', f('fecha_fuera_de_rango', 'fecha', 'ARCA sólo acepta ±10 días.')],
  ] as const)('el aviso de %s se trae a la vista, y sin aviso no se mueve nada', async (paso, estado, falta) => {
    const traer = vi.fn();
    Element.prototype.scrollIntoView = traer;
    await abrir(estadoMock({ estado, faltantes: [] }), paso);
    expect(traer).not.toHaveBeenCalled();
    cleanup();

    await abrir(estadoMock({ estado, faltantes: [falta] }), paso);
    expect(traer).toHaveBeenCalledWith({ block: 'nearest' });
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it.each(AVISOS)('%s: se ve el texto del servidor', async (_caso, paso, over) => {
    await abrir(estadoMock(over), paso);
    const aviso = screen.getByTestId(`facturacion-paso-${paso}-motivo`);
    expect(aviso).toHaveTextContent(over.faltantes![0]!.mensaje);
    expect(aviso).toHaveAttribute('role', 'alert');
  });

  it('un paso recién abierto no muestra avisos', async () => {
    await abrir(estadoMock({ estado: 'items_ok', faltantes: [f('receptor_ausente', 'receptor', 'Faltan los datos del cliente.')] }), 'cliente');
    expect(screen.queryByTestId('facturacion-paso-cliente-motivo')).not.toBeInTheDocument();
  });

  it('corregido el CUIT, el aviso se va', async () => {
    await abrir(conCliente({ faltantes: [CUIT_MALO] }), 'cliente');
    eco(conCliente());
    expect(screen.getByTestId('facturacion-paso-cliente-motivo')).toBeInTheDocument();
    tocar('cliente-continuar');
    await waitFor(() => expect(screen.queryByTestId('facturacion-paso-cliente-motivo')).not.toBeInTheDocument());
  });

  it('guardar sin red lo dice', async () => {
    await abrir(conCliente(), 'cliente');
    vi.mocked(setCliente).mockRejectedValue(new TypeError('Failed to fetch'));
    tocar('cliente-continuar');
    expect(await screen.findByText('No pudimos confirmar si se guardó. Probá de nuevo.')).toBeInTheDocument();
  });

  it('eco agotado: avisa que todavía no se ve el cambio', async () => {
    await abrir(conCliente(), 'cliente');
    eco(conCliente(), false);
    nombrar('Ana');
    tocar('cliente-continuar');
    expect(await screen.findByText('Todavía no vemos el cambio. Probá de nuevo.')).toBeInTheDocument();
  });

  it.each([
    ['con un cambio', 'Ana', true],
    ['sin cambiar nada', '', false],
  ])('editar el cliente desde el Resumen %s vuelve al Resumen', async (_caso, nombre, cambio) => {
    await abrir(enResumen(), 'resumen');
    tocar('resumen-editar');
    tocar('resumen-editar-cliente');
    eco(enResumen(), cambio);
    nombrar(nombre);
    tocar('cliente-continuar');
    expect(await screen.findByTestId('facturacion-paso-resumen')).toBeInTheDocument();
  });

  it.each([
    ['sigue abierta', () => Promise.resolve(enResumen()), 'No pudimos cancelarla. Probá de nuevo.'],
    ['no se pudo leer', () => Promise.reject(new TypeError('sin red')), 'No pudimos confirmar si se canceló. Probá de nuevo.'],
  ])('cancelar con 409 y la factura que %s: avisa', async (_caso, lectura, texto) => {
    await abrir(enResumen(), 'resumen');
    vi.mocked(cancelarFactura).mockRejectedValue(new ApiError(409, 'no se puede'));
    vi.mocked(estadoFactura).mockImplementation(lectura);
    tocar('resumen-cancelar');
    expect(await screen.findByText(texto)).toBeInTheDocument();
  });

  it('cancelar con 409 y la factura ya cancelada: muestra cómo quedó', async () => {
    await abrir(enResumen(), 'resumen');
    vi.mocked(cancelarFactura).mockRejectedValue(new ApiError(409, 'no se puede'));
    vi.mocked(estadoFactura).mockResolvedValue(estadoMock({ estado: 'cancelada', terminado: true }));
    tocar('resumen-cancelar');
    expect(await screen.findByTestId('facturacion-cancelada')).toBeInTheDocument();
    expect(screen.queryByText('No pudimos cancelarla. Probá de nuevo.')).not.toBeInTheDocument();
  });

  const venta = { fecha: '2026-12-09', concepto: 1 as const, condicionVenta: 'contado' };
  const conVenta = (over: Partial<EstadoFacturaResp> = {}) => estadoMock({ estado: 'borrador', datosVenta: venta, ...over });
  async function editarDesdeElResumen(estado: EstadoFacturaResp, que: 'cliente' | 'datos-venta') {
    await abrir(estado, 'resumen');
    tocar('resumen-editar');
    tocar(`resumen-editar-${que}`);
  }

  it('datos de venta: guardar sin red lo dice', async () => {
    await abrir(conVenta(), 'datos-venta');
    vi.mocked(setDatosVenta).mockRejectedValue(new TypeError('sin red'));
    tocar('datos-venta-continuar');
    expect(await screen.findByText('No pudimos confirmar si se guardó. Probá de nuevo.')).toBeInTheDocument();
  });

  it('datos de venta: eco agotado sobre datos distintos avisa', async () => {
    await abrir(conVenta({ datosVenta: null }), 'datos-venta');
    eco(conVenta({ datosVenta: null }), false);
    fireEvent.change(screen.getByTestId('facturacion-paso-datos-venta-fecha'), { target: { value: '2026-12-09' } });
    
    
    fireEvent.change(screen.getByTestId('facturacion-paso-datos-venta-condicion-venta'), { target: { value: 'contado' } });
    tocar('datos-venta-continuar');
    expect(await screen.findByText('Todavía no vemos el cambio. Probá de nuevo.')).toBeInTheDocument();
  });

  it('datos de venta sin cambiar nada desde el Resumen vuelve al Resumen', async () => {
    await editarDesdeElResumen({ ...enResumen(), datosVenta: venta }, 'datos-venta');
    eco({ ...enResumen(), datosVenta: venta }, false);
    tocar('datos-venta-continuar');
    expect(await screen.findByTestId('facturacion-paso-resumen')).toBeInTheDocument();
  });

  it('si el cambio no se ve, la edición no vuelve al Resumen', async () => {
    await editarDesdeElResumen(enResumen(), 'cliente');
    eco(enResumen(), false);
    nombrar('Ana');
    tocar('cliente-continuar');
    expect(await screen.findByText('Todavía no vemos el cambio. Probá de nuevo.')).toBeInTheDocument();
    expect(screen.queryByTestId('facturacion-paso-resumen')).not.toBeInTheDocument();
  });

  it('si el servidor no tomó el dato, la edición queda abierta y dice por qué', async () => {
    await editarDesdeElResumen({ ...enResumen(), datosVenta: venta }, 'datos-venta');
    eco({ ...enResumen(), datosVenta: venta, motivo: 'datos de venta inválidos: fecha', motivoCodigo: 'datos_venta_invalidos' });
    tocar('datos-venta-continuar');
    expect(await screen.findByText('datos de venta inválidos: fecha')).toBeInTheDocument();
    expect(screen.queryByTestId('facturacion-paso-resumen')).not.toBeInTheDocument();
  });

  it('consumidor final: lo que el servidor rellena no cuenta como cambio', async () => {
    const relleno = { condicionIva: 5, tipoDoc: 99, nroDoc: '0', nombre: 'Consumidor Final', domicilio: '-' };
    await editarDesdeElResumen({ ...enResumen(), receptor: relleno }, 'cliente');
    eco({ ...enResumen(), receptor: relleno }, false);
    nombrar('');
    tocar('cliente-continuar');
    expect(await screen.findByTestId('facturacion-paso-resumen')).toBeInTheDocument();
  });

  it('cancelar aceptado y sin poder releer: no afirma que no se canceló', async () => {
    await abrir(enResumen(), 'resumen');
    vi.mocked(estadoFactura).mockRejectedValue(new ApiError(404, 'no está'));
    tocar('resumen-cancelar');
    expect(await screen.findByText('No pudimos confirmar si se canceló. Probá de nuevo.')).toBeInTheDocument();
  });

  it('cancelar con 409 y la factura ya emitida: muestra el comprobante', async () => {
    await abrir(enResumen(), 'resumen');
    vi.mocked(cancelarFactura).mockRejectedValue(new ApiError(409, 'ya se emitió'));
    vi.mocked(estadoFactura).mockResolvedValue(estadoMock({ estado: 'emitida', resultado: { ok: true, duplicado: false, cae: '86294776469171', caeVto: '2026-12-31', nro: 8, tipoCbte: 11, puntoVenta: 6, id: null, alertaDobleEmision: false } }));
    tocar('resumen-cancelar');
    expect(await screen.findByTestId('facturacion-comprobante-cae')).toBeInTheDocument();
    expect(screen.queryByText('No pudimos cancelarla. Probá de nuevo.')).not.toBeInTheDocument();
  });
});

describe('PantallaFacturacion — las listas tras emitir (E1.107)', () => {
  const CUIT_E = '20111111112';
  const ITEM = { clave: 'c-1', descripcion: 'Mano de obra', cantidad: '1', precioUnitario: '30000.00', subtotal: '30000.00' };
  const enResumen = () =>
    estadoMock({ estado: 'esperando_confirmacion', items: [ITEM], total: '30000.00', tokenConfirmacion: 'tok' });
  const resultado = {
    ok: true, duplicado: false, cae: '74123456789012', caeVto: '2026-10-01', nro: 18,
    tipoCbte: 11, puntoVenta: 6, id: null, alertaDobleEmision: false,
  };
  const conCae = (estado: 'emitida' | 'entregada', terminado: boolean) => estadoMock({ estado, terminado, resultado });
  const FILA = 'facturacion-mis-comprobantes-fila-11-6-18';
  const DEUDA = 'facturacion-me-deben-fila-99';

  const mockLeer = vi.mocked(estadoFactura);
  const avanzar = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  /** Lo que el servidor tiene en sus listas; `salioLaFactura` la suma. */
  let emitida = false;
  const salioLaFactura = () => {
    emitida = true;
  };
  const tocar = async (id: string) => {
    await act(async () => {
      fireEvent.click(screen.getByTestId(id));
    });
    await avanzar();
  };
  const emitir = async () => {
    await act(async () => void render(<PantallaFacturacion facturaIdInicial="presu-12" />));
    await avanzar();
    await avanzar();
    await tocar('facturacion-paso-resumen-confirmar');
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    emitida = false;
    vi.mocked(estadoAfip).mockResolvedValue(estadoAfipMock({ cuit: CUIT_E }));
    vi.mocked(esperarEstadoEstable).mockResolvedValue({ convergio: true, estado: enResumen() });
    vi.mocked(confirmarConTokenFresco).mockReset().mockImplementation(seMando({ emitida: true }));
    mockLeer.mockReset().mockResolvedValue(estadoMock({ estado: 'emitiendo' }));
    vi.mocked(listarComprobantes).mockReset().mockImplementation(async () => ({
      status: 'ok',
      comprobantes: emitida
        ? [{
            cuit: CUIT_E, tipoCbte: 11, puntoVenta: 6, nro: 18, cae: '74123456789012', caeVto: '2026-10-01',
            fechaEmision: '2026-07-21T00:00:00Z', total: '30000.00', estado: 'emitida', pdfUrl: null,
            cbteAsocNro: null, driveFileId: null, driveLink: null, receptorNombre: null, docTipo: null, docNro: null,
          }]
        : [],
    }));
    vi.mocked(listarImpagos).mockReset().mockImplementation(async () => ({
      status: 'ok',
      totalAdeudado: emitida ? '30000.00' : '0.00',
      comprobantes: emitida
        ? [{
            id: 99, nro: 18, receptorNombre: null, fechaEmision: '2026-07-21T00:00:00Z', total: '30000.00',
            cobrado: '0.00', saldo: '30000.00', estadoCobro: 'pendiente', dias: 0,
          }]
        : [],
    }) as never);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('relee al salir y otra vez al terminar, y después no pregunta más', async () => {
    await emitir();
    await avanzar(1500);
    expect(listarComprobantes).toHaveBeenCalledTimes(1);

    salioLaFactura();
    mockLeer.mockResolvedValue(conCae('entregada', false));
    await avanzar(1500);
    expect(listarComprobantes).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId(FILA)).toBeTruthy();

    mockLeer.mockResolvedValue(conCae('entregada', true));
    await avanzar(1500);
    expect(listarComprobantes).toHaveBeenCalledTimes(3);

    const consultas = mockLeer.mock.calls.length;
    await avanzar(10000);
    expect(mockLeer).toHaveBeenCalledTimes(consultas);
    expect(listarComprobantes).toHaveBeenCalledTimes(3);
  });

  it.each(['emitida', 'entregada'] as const)(
    '«Nueva factura» tocada en %s, sin terminar: la lista ya la tiene',
    async (estado) => {
      await emitir();
      salioLaFactura();
      mockLeer.mockResolvedValue(conCae(estado, false));
      await avanzar(1500);
      await tocar('facturacion-nueva-factura-pill');
      expect(screen.getByTestId(FILA)).toBeTruthy();
    },
  );

  it('«Te deben» la muestra apenas sale', async () => {
    await emitir();
    expect(screen.queryByTestId(DEUDA)).toBeNull();
    salioLaFactura();
    mockLeer.mockResolvedValue(conCae('entregada', false));
    await avanzar(1500);
    expect(screen.getByTestId(DEUDA)).toBeTruthy();
  });

  it('rechazada: termina y no pregunta más', async () => {
    await emitir();
    mockLeer.mockResolvedValue(estadoMock({ estado: 'rechazada', terminado: true, motivo: 'no' }));
    await avanzar(1500);
    const consultas = mockLeer.mock.calls.length;
    await avanzar(10000);
    expect(mockLeer).toHaveBeenCalledTimes(consultas);
  });

  it('un borrador que nace terminado no consulta el estado', async () => {
    vi.mocked(esperarEstadoEstable).mockResolvedValue({
      convergio: true,
      estado: estadoMock({ estado: 'rechazada', terminado: true, motivo: 'sin_certificado_afip' }),
    });
    await act(async () => void render(<PantallaFacturacion facturaIdInicial="presu-12" />));
    await avanzar(10000);
    expect(mockLeer).not.toHaveBeenCalled();
  });
});

describe('PantallaFacturacion (web) — ningún botón sin efecto (E1.113)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockEstadoAfip.mockReset().mockResolvedValue(estadoAfipMock());
    mockCrearFactura.mockReset().mockResolvedValue({ status: 'ok', ok: true, facturaId: 'factura-1' });
    mockEsperarEstadoEstable.mockReset().mockResolvedValue({ convergio: true, estado: estadoMock() });
  });

  async function tocarNueva() {
    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('facturacion-nueva-factura-pill'));
  }

  it.each([null, 'condicion_iva_no_soportada' as const])(
    'cuenta bloqueada (motivo %s): no está «Nueva factura» y sí las listas',
    async (motivo) => {
      mockEstadoAfip.mockResolvedValue(estadoAfipMock({ puedeFacturar: false, motivoNoPuedeFacturar: motivo }));
      render(<PantallaFacturacion />);
      await waitFor(() => expect(screen.getByTestId('facturacion-me-deben')).toBeInTheDocument());
      expect(screen.queryByTestId('facturacion-nueva-factura-pill')).not.toBeInTheDocument();
    },
  );

  it('falló crear el borrador: «Nueva factura» vuelve a intentar, con la misma clave', async () => {
    mockCrearFactura.mockResolvedValueOnce({ status: 'no_disponible' });
    render(<PantallaFacturacion />);
    await tocarNueva();
    await waitFor(() => expect(screen.getByTestId('facturacion-error-borrador')).toBeInTheDocument());

    await tocarNueva();

    await waitFor(() => expect(screen.getByTestId('facturacion-paso-datos-venta')).toBeInTheDocument());
    expect(mockCrearFactura).toHaveBeenCalledTimes(2);
    expect(mockCrearFactura.mock.calls[1]![1]).toBe(mockCrearFactura.mock.calls[0]![1]);
  });

  it('sin error, tocar «Nueva factura» dos veces no manda un pedido de más', async () => {
    mockCrearFactura.mockReturnValue(new Promise(() => {}));
    render(<PantallaFacturacion />);
    await tocarNueva();
    await tocarNueva();
    await act(async () => {});
    expect(mockCrearFactura).toHaveBeenCalledTimes(1);
  });
});

describe('PantallaFacturacion (web) — la lectura lenta del borrador adoptado no pisa a la nueva', () => {
  it('«Nueva factura» antes de que llegue: los datos del anterior no aparecen', async () => {
    vi.clearAllMocks();
    mockEstadoAfip.mockResolvedValue(estadoAfipMock());
    mockCrearFactura.mockResolvedValue({ status: 'ok', ok: true, facturaId: 'factura-2' });
    let llegar!: (v: { convergio: boolean; estado: EstadoFacturaResp }) => void;
    mockEsperarEstadoEstable
      .mockReturnValueOnce(new Promise((r) => (llegar = r)))
      .mockResolvedValue({ convergio: true, estado: estadoMock() });

    render(<PantallaFacturacion facturaIdInicial="presu-12" />);
    fireEvent.click(await screen.findByTestId('facturacion-nueva-factura-pill'));
    await screen.findByTestId('facturacion-paso-datos-venta');
    await act(async () => llegar({ convergio: true, estado: estadoMock({ estado: 'datos_venta_ok' }) }));

    expect(screen.getByTestId('facturacion-paso-datos-venta')).toBeTruthy();
    expect(screen.queryByTestId('facturacion-paso-items')).toBeNull();
  });
});

describe('PantallaFacturacion (web) — lo que contesta la factura anterior no toca a la nueva', () => {
  const ITEM = { clave: 'c-1', descripcion: 'Mano de obra', cantidad: '1', precioUnitario: '100.00', subtotal: '100.00' };
  const RECEPTOR = { condicionIva: 5, tipoDoc: 99, nroDoc: '', nombre: 'Ana', domicilio: '' };
  const VENTA = { fecha: '2026-12-01', concepto: 1 as const, condicionVenta: 'Contado' };
  const resumen = () =>
    estadoMock({
      estado: 'esperando_confirmacion', items: [ITEM], total: '100.00', tokenConfirmacion: 'tok',
      datosVenta: VENTA, receptor: RECEPTOR,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mockEstadoAfip.mockResolvedValue(estadoAfipMock());
    mockCrearFactura.mockResolvedValue({ status: 'ok', ok: true, facturaId: 'factura-2' });
  });

  const tocar = async (id: string) => {
    fireEvent.click(await screen.findByTestId(id));
    await act(async () => {});
  };
  const escribir = (id: string, texto: string) =>
    fireEvent.change(screen.getByTestId(id), { target: { value: texto } });
  const adoptar = async (inicial: EstadoFacturaResp) => {
    mockEsperarEstadoEstable.mockResolvedValueOnce({ convergio: true, estado: inicial });
    mockEsperarEstadoEstable.mockResolvedValue({ convergio: true, estado: estadoMock() });
    render(<PantallaFacturacion facturaIdInicial="presu-12" />);
    await act(async () => {});
  };
  const pendiente = <T,>() => {
    let contestar!: (v: T) => void;
    const promesa = new Promise<T>((r) => (contestar = r));
    return { promesa, contestar: (v: T) => act(async () => contestar(v)) };
  };
  const laNuevaIntacta = () => {
    expect(screen.getByTestId('facturacion-paso-datos-venta')).toBeTruthy();
    for (const p of ['items', 'cliente', 'resumen']) expect(screen.queryByTestId(`facturacion-paso-${p}`)).toBeNull();
    expect(screen.queryByTestId('facturacion-cancelada')).toBeNull();
  };
  const llenarItem = () => {
    escribir('facturacion-paso-items-descripcion', 'Flete');
    escribir('facturacion-paso-items-cantidad', '1');
    escribir('facturacion-paso-items-precio-unitario', '10');
  };

  it('guardando el cliente', async () => {
    const pedido = pendiente<{ ok: true }>();
    vi.mocked(setCliente).mockReturnValue(pedido.promesa);
    vi.mocked(esperarEcoDelSignal).mockResolvedValue({ estado: resumen(), cambio: true });
    await adoptar(estadoMock({ estado: 'items_ok', items: [ITEM], receptor: RECEPTOR }));
    await tocar('facturacion-paso-cliente-continuar');
    expect(setCliente).toHaveBeenCalled();
    await tocar('facturacion-nueva-factura-pill');
    await pedido.contestar({ ok: true });
    laNuevaIntacta();
  });

  it('guardando los datos de venta', async () => {
    const pedido = pendiente<{ ok: true }>();
    vi.mocked(setDatosVenta).mockReturnValue(pedido.promesa);
    vi.mocked(esperarEcoDelSignal).mockResolvedValue({ estado: resumen(), cambio: true });
    await adoptar(estadoMock({ datosVenta: VENTA }));
    await tocar('facturacion-paso-datos-venta-continuar');
    await tocar('facturacion-nueva-factura-pill');
    await pedido.contestar({ ok: true });
    laNuevaIntacta();
  });

  it('agregando un ítem', async () => {
    const pedido = pendiente<EstadoFacturaResp>();
    vi.mocked(guardarItem).mockReturnValue(pedido.promesa);
    await adoptar(estadoMock({ estado: 'datos_venta_ok' }));
    llenarItem();
    await tocar('facturacion-paso-items-agregar');
    await tocar('facturacion-nueva-factura-pill');
    await pedido.contestar(estadoMock({ estado: 'items_ok', items: [ITEM] }));
    laNuevaIntacta();
  });

  it('quitando un ítem', async () => {
    const pedido = pendiente<EstadoFacturaResp>();
    vi.mocked(quitarItemYLeer).mockReturnValue(pedido.promesa);
    await adoptar(resumen());
    await tocar('facturacion-paso-resumen-editar');
    await tocar('facturacion-paso-resumen-editar-items');
    await tocar('facturacion-paso-items-eliminar-0');
    await tocar('facturacion-nueva-factura-pill');
    await pedido.contestar(resumen());
    laNuevaIntacta();
  });

  it('releyendo tras un ítem en duda', async () => {
    const lectura = pendiente<EstadoFacturaResp>();
    vi.mocked(guardarItem).mockRejectedValue(new Error('red'));
    vi.mocked(estadoFactura).mockReturnValue(lectura.promesa);
    await adoptar(estadoMock({ estado: 'datos_venta_ok' }));
    llenarItem();
    await tocar('facturacion-paso-items-agregar');
    await tocar('facturacion-paso-items-actualizar');
    await tocar('facturacion-nueva-factura-pill');
    await lectura.contestar(estadoMock({ estado: 'items_ok', items: [ITEM] }));
    laNuevaIntacta();
  });

  it('cancelando: no aparece «Factura cancelada» sobre la nueva', async () => {
    const pedido = pendiente<{ ok: true }>();
    vi.mocked(cancelarFactura).mockReturnValue(pedido.promesa as never);
    vi.mocked(estadoFactura).mockResolvedValue(estadoMock({ estado: 'cancelada', terminado: true }));
    await adoptar(resumen());
    await tocar('facturacion-paso-resumen-cancelar');
    await tocar('facturacion-nueva-factura-pill');
    await pedido.contestar({ ok: true });
    expect(estadoFactura).toHaveBeenCalled();
    laNuevaIntacta();
  });
});

describe('PantallaFacturacion (web) — «Te deben» abre la factura (E1.127)', () => {
  const FILA = 'facturacion-me-deben-abrir-99';
  const OTRA = 'facturacion-mis-comprobantes-detalle-11-6-8';
  const comprobante = (id: number, nro: number) => ({
    id, cuit: '20111111112', tipoCbte: 11, puntoVenta: 6, nro, cae: '86294776469171', caeVto: '2026-08-01',
    fechaEmision: '2026-07-21', total: '1000.00', estado: 'emitida', pdfUrl: null, cbteAsocNro: null,
    driveFileId: null, driveLink: null, receptorNombre: null, docTipo: null, docNro: null,
  });
  let cobrada = false;
  let llegar!: () => Promise<void>;
  const tocar = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));
  const detalle = () => screen.queryByTestId('detalle-comprobante');

  beforeEach(() => {
    vi.clearAllMocks();
    cobrada = false;
    window.localStorage.clear();
    vi.mocked(estadoAfip).mockReset().mockResolvedValue(estadoAfipMock());
    vi.mocked(crearFactura).mockReset().mockReturnValue(new Promise(() => {}));
    vi.mocked(listarComprobantes).mockReset().mockResolvedValue({ status: 'ok', comprobantes: [comprobante(8, 8)] });
    vi.mocked(listarImpagos).mockReset().mockImplementation(async () => ({
      status: 'ok',
      totalAdeudado: cobrada ? '0.00' : '1000.00',
      comprobantes: cobrada ? [] : [{
        id: 99, nro: 18, receptorNombre: null, fechaEmision: '2026-07-21', total: '1000.00',
        cobrado: '0.00', saldo: '1000.00', estadoCobro: 'impaga', dias: 0,
      }],
    }) as never);
    vi.mocked(obtenerComprobante).mockReset().mockImplementation(
      () => new Promise((si) => {
        llegar = () => act(async () => si({ status: 'ok', comprobante: comprobante(99, 18) }));
      }),
    );
    vi.mocked(listarCobros).mockReset().mockImplementation(async () => ({
      status: 'ok',
      cobros: cobrada ? [{ id: 1, monto: '1000.00', fecha: '2026-12-26', medio: 'transferencia' } as never] : [],
      comprobante: { id: 99, total: '1000.00', saldo: cobrada ? '0.00' : '1000.00', estadoCobro: cobrada ? 'cobrada' : 'impaga' } as never,
    }));
    vi.mocked(registrarCobro).mockReset().mockImplementation(async () => {
      cobrada = true;
      return { status: 'ok', cobro: null, comprobante: null } as never;
    });
  });

  async function pedir() {
    const vista = render(<PantallaFacturacion />);
    await waitFor(() => expect(screen.getByTestId(FILA)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId(OTRA)).toBeInTheDocument());
    await tocar(FILA);
    return vista;
  }

  it('abre esa factura; cobrada desde ahí, se va de «Te deben» y «Mis comprobantes» se relee', async () => {
    await pedir();
    await llegar();
    expect(screen.getByTestId('detalle-comprobante-numero')).toHaveTextContent('0006-00000018');
    expect(screen.getByTestId('detalle-comprobante-total')).toHaveTextContent('$1.000,00');
    expect(screen.getByText('21 jul 2026')).toBeInTheDocument();
    expect(screen.getByText('1 ago 2026')).toBeInTheDocument();
    const antes = vi.mocked(listarComprobantes).mock.calls.length;
    await waitFor(() => expect(screen.getByTestId('detalle-comprobante-cobro-marcar')).toBeInTheDocument());
    await tocar('detalle-comprobante-cobro-marcar');
    await waitFor(() => expect(screen.queryByTestId(FILA)).toBeNull());
    expect(vi.mocked(listarComprobantes).mock.calls.length).toBeGreaterThan(antes);
    expect(screen.getByText(/26 dic 2026/)).toBeInTheDocument();
  });

  it('empezar una factura mientras llega: no se abre nada encima', async () => {
    await pedir();
    await tocar('facturacion-nueva-factura-pill');
    await llegar();
    expect(detalle()).toBeNull();
  });

  it('abrir otro comprobante mientras llega: queda el otro, también después de cerrarlo', async () => {
    await pedir();
    await tocar(OTRA);
    await llegar();
    expect(screen.getByTestId('detalle-comprobante-numero')).toHaveTextContent('0006-00000008');
    await tocar('detalle-comprobante-cerrar');
    expect(detalle()).toBeNull();
  });

  it('salir mientras llega: no se abre nada', async () => {
    const vista = await pedir();
    vista.unmount();
    await llegar();
    expect(detalle()).toBeNull();
  });

  it('el rótulo de la lista es «Mis comprobantes», como en el chat', async () => {
    render(<PantallaFacturacion />);
    await waitFor(() => expect(screen.getByText('Mis comprobantes')).toBeInTheDocument());
    expect(screen.queryByText(/Últimas emitidas/)).toBeNull();
  });
});

describe('PantallaFacturacion — anular una factura actualiza lo que se debe', () => {
  const PANEL = 'facturacion-mis-comprobantes-anulacion-11-6-8';
  const FACTURA = {
    id: 99, cuit: '20111111112', tipoCbte: 11, puntoVenta: 6, nro: 8, cae: '1', caeVto: '2026-08-01', fechaEmision: '2026-07-21',
    total: '1000.00', estado: 'emitida', pdfUrl: null, cbteAsocNro: null, driveFileId: null, driveLink: null,
    receptorNombre: null, docTipo: null, docNro: null,
  };
  const paso = (p: string, extra = {}) => ({
    paso: p, original: null, errores: [], resultado: null, motivo: null, terminado: p !== 'esperando_confirmacion', marcada: p === 'anulada', ...extra,
  }) as never;
  /** Lo que el servidor tiene: la nota de crédito ya salió. */
  let anulada = false;

  beforeEach(() => {
    vi.clearAllMocks();
    anulada = false;
    vi.mocked(estadoAfip).mockReset().mockResolvedValue(estadoAfipMock({ cuit: FACTURA.cuit }));
    vi.mocked(leerPortada).mockReset().mockResolvedValue({ status: 'no_disponible' } as never);
    vi.mocked(listarComprobantes).mockReset().mockImplementation(async () => ({
      status: 'ok', comprobantes: [{ ...FACTURA, estado: anulada ? 'anulada' : 'emitida' }],
    }) as never);
    vi.mocked(listarImpagos).mockReset().mockImplementation(async () => ({
      status: 'ok',
      totalAdeudado: anulada ? '0.00' : '1000.00',
      comprobantes: anulada ? [] : [{
        id: 99, nro: 8, receptorNombre: null, fechaEmision: '2026-07-21', total: '1000.00',
        cobrado: '0.00', saldo: '1000.00', estadoCobro: 'impaga', dias: 0,
      }],
    }) as never);
    // Hay una anulación esperando el «Confirmar».
    vi.mocked(estadoAnulacion).mockReset().mockResolvedValue(paso('esperando_confirmacion'));
    vi.mocked(confirmarAnulacion).mockReset().mockResolvedValue({ ok: true } as never);
  });
  // El mock no se resetea entre bloques: sin esto, el estado de la anulación se filtra.
  afterEach(() => void vi.mocked(estadoAnulacion).mockReset());

  const abrirPanel = async () => {
    render(<PantallaFacturacion />);
    await screen.findByTestId('facturacion-me-deben-fila-99');
    fireEvent.click(await screen.findByTestId('facturacion-mis-comprobantes-anular-11-6-8'));
    await screen.findByTestId(`${PANEL}-confirmar`);
  };

  it('apenas se anula, «Te deben» y «Facturado este mes» se releen, sin tocar «Listo»', async () => {
    await abrirPanel();
    const portadas = vi.mocked(leerPortada).mock.calls.length;
    vi.mocked(estadoAnulacion).mockImplementation(async () => {
      anulada = true;
      return paso('anulada');
    });
    fireEvent.click(screen.getByTestId(`${PANEL}-confirmar`));

    await screen.findByTestId(`${PANEL}-resultado`);
    await waitFor(() => expect(screen.queryByTestId('facturacion-me-deben-fila-99')).toBeNull());
    expect(leerPortada).toHaveBeenCalledTimes(portadas + 1);
    // El resultado sigue a la vista: releer no cierra el panel.
    expect(screen.getByTestId(`${PANEL}-resultado`)).toBeTruthy();
  });

  it('al cerrar el panel también las relee: ve la anulación que el servidor ya terminó', async () => {
    await abrirPanel();
    anulada = true;
    fireEvent.click(screen.getByTestId(`${PANEL}-salir`));
    await waitFor(() => expect(screen.queryByTestId('facturacion-me-deben-fila-99')).toBeNull());
  });

  it('control negativo: si la anulación falla, la deuda queda', async () => {
    await abrirPanel();
    vi.mocked(estadoAnulacion).mockResolvedValue(paso('fallida'));
    fireEvent.click(screen.getByTestId(`${PANEL}-confirmar`));
    await screen.findByTestId(`${PANEL}-resultado`);
    expect(screen.getByTestId('facturacion-me-deben-fila-99')).toBeTruthy();
    expect(listarImpagos).toHaveBeenCalledTimes(2);
  });
});
