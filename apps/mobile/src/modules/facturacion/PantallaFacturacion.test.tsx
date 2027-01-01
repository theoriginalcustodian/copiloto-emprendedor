import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { BackHandler, StyleSheet } from 'react-native';

// Jest (jest-expo) -- describe/it/expect/jest son globales. `render`/`fireEvent` de RNTL 14 son
// ASYNC acá (devuelven Promise) -- hay que `await`-earlos, mismo criterio que
// `PantallaPrincipal.test.tsx:66` y el resto de la suite.

/**
 * Mock de `expo-router` -- mismo criterio que `PantallaPrincipal.test.tsx`: el CTA de "Configurar
 * facturación" navega vía `empujarUnaVez` (que llama `router.push`), y `MarcoGlass` usa `router.back`
 * en su gesto de cierre. Sin este mock, ambos tocan el módulo real de expo-router fuera de un
 * `NavigationContainer` montado por el harness de test.
 */
jest.mock('expo-router', () => {
  const { useEffect } = require('react');
  return {
    router: { push: jest.fn(), back: jest.fn(), dismissAll: jest.fn() },
    // Ejecuta el callback, no lo ignora: es lo que reabre la puerta de `empujarUnaVez`. Un
    // `() => {}` acá dejaría el test verde con el CTA muerto, que es justo el defecto que se cazó
    // en device.
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
  };
});

/** Qué contenido declara la pantalla en cada dibujo: `ScrollFormulario` vuelve arriba cuando cambia. */
const mockContenidos: Array<string | undefined> = [];
const mockRevelar = jest.fn();
jest.mock('../../theme/glass/campos/ScrollFormulario', () => {
  const real = jest.requireActual('../../theme/glass/campos/ScrollFormulario');
  return {
    ...real,
    useRevelarCampo: () => mockRevelar,
    ScrollFormulario: (props: { contenidoVisible?: string }) => {
      mockContenidos.push(props.contenidoVisible);
      return real.ScrollFormulario(props);
    },
  };
});

/** Partial mock de `../../adapters/almacen` -- mismo patrón que `PantallaSkins.test.tsx`/
 *  `ChatView.test.tsx`: reemplaza el ADAPTADOR, no `AsyncStorage` (que ya está mockeado globalmente en
 *  `jest.setup.js`), para poder controlar determinísticamente qué CUIT "encuentra" `cuitCache.ts`. */
jest.mock('../../adapters/almacen', () => ({
  almacenClave: {
    leer: jest.fn(),
    guardar: jest.fn(),
    borrar: jest.fn(),
  },
}));

/**
 * Partial mock de `@copiloto/core`: se reemplazan las funciones de `/afip/*` que
 * `PantallaFacturacion`/`SeccionMisComprobantes` llaman DIRECTO.
 *
 * 🔴 **`esperarEstadoEstable`/`confirmarConTokenFresco` se mockean DIRECTO, no compuestos desde
 * `estadoFactura`/`confirmarFactura` mockeados.** Son funciones COMPUESTAS: `afip.ts` las define
 * llamando a `estadoFactura`/`confirmarFactura` como referencias LOCALES al módulo, no a través del
 * barrel de `@copiloto/core` -- así que reemplazar el export del barrel NO cambia a qué función llaman
 * por dentro. Si se dejaran como `actual` (heredadas de `jest.requireActual`), terminarían pegándole a
 * `apiClient.get`/`fetch` de verdad. Mockearlas directo evita ese hueco.
 */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    estadoAfip: jest.fn(),
    crearFactura: jest.fn(),
    esperarEstadoEstable: jest.fn(),
    estadoFactura: jest.fn(),
    esperarEcoDelSignal: jest.fn(),
    setDatosVenta: jest.fn(),
    guardarItem: jest.fn(),
    quitarItemYLeer: jest.fn(),
    setCliente: jest.fn(),
    confirmarConTokenFresco: jest.fn(),
    cancelarFactura: jest.fn(),
    listarComprobantes: jest.fn(),
    listarImpagos: jest.fn(actual.listarImpagos),
    // `ResumenFacturado`: sin portada no hay resumen. El default no tiene que pegarle a la red.
    leerPortada: jest.fn().mockResolvedValue({ status: 'no_disponible' }),
    obtenerComprobante: jest.fn(),
    listarCobros: jest.fn(),
    registrarCobro: jest.fn(),
    anularComprobante: jest.fn(),
    estadoAnulacion: jest.fn(),
    confirmarAnulacion: jest.fn(),
  };
});

const mockUseDictado = jest.fn();
jest.mock('./useDictadoFactura', () => {
  const actual = jest.requireActual('./useDictadoFactura');
  return {
    ...actual,
    useDictadoFactura: (...args: unknown[]) => {
      const sobreescrito = mockUseDictado(...args);
      return sobreescrito !== undefined
        ? sobreescrito
        : { ocupado: false, pregunta: null, aviso: null, dictar: async () => null };
    },
  };
});

import { router } from 'expo-router';

import {
  ApiError,
  guardarItem,
  anularComprobante,
  cancelarFactura,
  confirmarAnulacion,
  confirmarConTokenFresco,
  crearFactura,
  estadoAfip,
  estadoAnulacion,
  estadoFactura,
  esperarEcoDelSignal,
  esperarEstadoEstable,
  leerPortada,
  listarComprobantes,
  listarImpagos,
  listarCobros,
  obtenerComprobante,
  registrarCobro,
  MOTIVO_EN_DUDA,
  quitarItemYLeer,
  setCliente,
  setDatosVenta,
  type Comprobante,
  type EstadoAfip,
  type EstadoFacturaResp,
} from '@copiloto/core';

import { almacenClave } from '../../adapters/almacen';
import { ThemeProvider } from '../../theme/ThemeProvider';
import { registrarDespachoChat } from '../../navegacion/despachoAlChat';
import { empujarUnaVez } from '../../navegacion/empujarUnaVez';
import { CLAVE_CUIT_AFIP } from '../afip/cuitCache';
import { CLAVE_IDEM_STORAGE_KEY, PantallaFacturacion } from './PantallaFacturacion';

/** Como el de verdad: con `emitida` o `enDuda` siempre vuelve el estado contra el que comparar. */
const seMando = (r: Awaited<ReturnType<typeof confirmarConTokenFresco>>): typeof confirmarConTokenFresco => async (_id, vista) => ({
  ...r,
  estado: r.estado ?? ({ ...vista, ...(r.emitida ? { estado: 'emitiendo', tokenConfirmacion: null } : {}) } as never),
});


const CUIT = '20111111112';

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
    conectado: true,
    wsAutorizados: ['wsfe'],
    perfilCompleto: true,
    puedeFacturar: true,
    onboarding: null,
    ...over,
  };
}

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
    // Los comprobantes viejos vienen así del backend: el receptor y la copia en Drive no existían
    // antes del 2026-07-21. El default los deja en `null` a propósito — es el caso que la UI tiene
    // que tolerar, no la excepción.
    driveFileId: null,
    driveLink: null,
    receptorNombre: null,
    docTipo: null,
    docNro: null,
    ...over,
  };
}

async function montar(props: { facturaIdInicial?: string } = {}) {
  return render(
    <ThemeProvider>
      <PantallaFacturacion {...props} />
    </ThemeProvider>,
  );
}

/**
 * H-A4-5: el wizard queda detrás de "Nueva factura" -- monta la pantalla y toca el pill para llegar al
 * mismo punto de partida que tenía toda esta suite antes del guard. El resto de los tests de esta
 * describe no verifican el guard en sí (eso vive en su propia describe, más abajo), así que este
 * helper les evita repetir el mismo `waitFor` + `press` en cada uno.
 */
async function montarYEntrarAlWizard(props: { facturaIdInicial?: string } = {}) {
  const utils = await montar(props);
  await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeTruthy());
  await fireEvent.press(screen.getByTestId('facturacion-nueva-factura-pill'));
  return utils;
}

describe('PantallaFacturacion', () => {
  beforeEach(() => {
    // Diferenciado por clave: `CLAVE_CUIT_AFIP` (caché de CUIT, mismo default de siempre) vs
    // `CLAVE_IDEM_STORAGE_KEY` (FACTID) -- un `mockResolvedValue` único devolvía el CUIT también para
    // la idem_key, y `leerClaveIdemGuardada` lo hubiera tratado como storage corrupto (inofensivo por
    // casualidad, pero no es lo que este mock dice probar).
    jest.mocked(almacenClave.leer).mockReset().mockImplementation(async (clave: string) =>
      clave === CLAVE_CUIT_AFIP ? CUIT : null,
    );
    jest.mocked(almacenClave.guardar).mockReset().mockResolvedValue(undefined);
    jest.mocked(almacenClave.borrar).mockReset().mockResolvedValue(undefined);

    jest.mocked(estadoAfip).mockReset().mockResolvedValue(estadoAfipMock());
    jest.mocked(crearFactura).mockReset().mockResolvedValue({ status: 'ok', ok: true, facturaId: 'factura-1' });
    jest.mocked(esperarEstadoEstable).mockReset().mockResolvedValue({ estado: estadoMock(), convergio: true });
    jest.mocked(estadoFactura).mockReset().mockResolvedValue(estadoMock());
    jest.mocked(setDatosVenta).mockReset().mockResolvedValue({ ok: true });
    jest.mocked(guardarItem).mockReset();
    jest.mocked(quitarItemYLeer).mockReset();
    jest.mocked(setCliente).mockReset().mockResolvedValue({ ok: true });
    jest.mocked(confirmarConTokenFresco).mockReset().mockImplementation(seMando({ emitida: true }));
    jest.mocked(cancelarFactura).mockReset().mockResolvedValue({ ok: true });
    jest.mocked(listarComprobantes).mockReset().mockResolvedValue({ status: 'ok', comprobantes: [] });
    jest.mocked(anularComprobante).mockReset().mockResolvedValue({ status: 'ok', ok: true, anulacionId: 'anulacion-1' });
    // Por defecto NO hay anulación en curso: el backend contesta 404 (`estado_anulacion`). Si este mock
    // devolviera un estado, abrir el flujo retomaría esa anulación en vez de ofrecer «Sí, anular».
    jest.mocked(estadoAnulacion).mockReset().mockRejectedValue(new ApiError(404, 'anulación no encontrada'));
    jest.mocked(confirmarAnulacion).mockReset().mockResolvedValue({ ok: true });

    jest.mocked(router.push).mockClear();
  });

  /**
   * 🔴 **Sin caché local NO se corta: se le pregunta al backend.**
   *
   * Este test afirmaba lo contrario hasta el 2026-07-21, cuando la caché local era la única fuente
   * posible del CUIT. Desde que el backend resuelve `primer_cuit()` en `GET /afip/estado` sin
   * parámetro (pedido §2), cortar acá sería el defecto que ese pedido vino a arreglar: quien cambia de
   * teléfono no tiene caché, y vería *"configurá tu facturación"* sobre un perfil que existe en la
   * base — el peor error posible en esta pantalla, porque lo empuja a rehacer el alta.
   */
  it('sin CUIT cacheado -- igual le pregunta al backend, que lo resuelve solo', async () => {
    jest.mocked(almacenClave.leer).mockResolvedValueOnce(null);
    jest.mocked(estadoAfip).mockResolvedValueOnce({
      status: 'ok',
      cuit: '20111222339',
      conectado: true,
      wsAutorizados: ['wsfe'],
      perfilCompleto: true,
      puedeFacturar: true,
      onboarding: null,
    });

    await montar();

    await waitFor(() => expect(estadoAfip).toHaveBeenCalledWith(undefined));
    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('facturacion-nueva-factura-pill'));
    await waitFor(() => expect(crearFactura).toHaveBeenCalledWith('20111222339', expect.any(String)));
  });

  /** Sin caché Y sin CUIT del backend sí es el estado inicial legítimo: el tenant no vinculó nada. */
  it('sin CUIT en ningún lado -- muestra el CTA de configurar y no crea borrador', async () => {
    jest.mocked(almacenClave.leer).mockResolvedValueOnce(null);
    jest.mocked(estadoAfip).mockResolvedValueOnce({
      status: 'ok',
      cuit: null,
      conectado: false,
      wsAutorizados: [],
      perfilCompleto: false,
      puedeFacturar: false,
      onboarding: null,
    });

    await montar();

    await waitFor(() => expect(screen.getByTestId('facturacion-cta-configurar')).toBeTruthy());
    expect(crearFactura).not.toHaveBeenCalled();
  });

  /** SM-E1 — `puedeFacturar:false` ya no tiene UNA causa. Un Responsable Inscripto con el perfil cargado
   *  NO tiene que leer «Todavía no configuraste» (le pide rehacer lo ya hecho: un lazo). El par: el motivo
   *  de «sin configurar» (`null`) sigue mostrando el CTA — sin esa mitad, un verde no distingue el fix de
   *  haber borrado el CTA. */
  it('SM-E1: RI con perfil cargado -- explica que A/B no está disponible y NO ofrece configurar', async () => {
    jest
      .mocked(estadoAfip)
      .mockResolvedValueOnce(estadoAfipMock({ puedeFacturar: false, motivoNoPuedeFacturar: 'condicion_iva_no_soportada' }));

    await montar();

    await waitFor(() => expect(screen.getByTestId('facturacion-no-puede-facturar')).toBeTruthy());
    expect(screen.getByTestId('facturacion-no-puede-facturar')).toHaveTextContent(/Responsables Inscriptos/);
    expect(screen.queryByTestId('facturacion-cta-configurar')).toBeNull();
    expect(screen.queryByText(/Todavía no configuraste/)).toBeNull();
    expect(crearFactura).not.toHaveBeenCalled();
  });

  it('SM-E1 control del par: SIN motivo (falta configurar) sí muestra el CTA y no el aviso', async () => {
    jest
      .mocked(estadoAfip)
      .mockResolvedValueOnce(estadoAfipMock({ puedeFacturar: false, motivoNoPuedeFacturar: null }));

    await montar();

    await waitFor(() => expect(screen.getByTestId('facturacion-cta-configurar')).toBeTruthy());
    expect(screen.getByText(/Todavía no configuraste/)).toBeTruthy();
    expect(screen.queryByTestId('facturacion-no-puede-facturar')).toBeNull();
  });

  it('SM-E1: un motivo que la app no conoce NO cae en «configurá» (sería el mismo lazo)', async () => {
    jest
      .mocked(estadoAfip)
      .mockResolvedValueOnce(estadoAfipMock({ puedeFacturar: false, motivoNoPuedeFacturar: 'desconocido' }));

    await montar();

    await waitFor(() => expect(screen.getByTestId('facturacion-no-puede-facturar')).toBeTruthy());
    expect(screen.queryByTestId('facturacion-cta-configurar')).toBeNull();
  });

  /**
   * SM-N44 — la caché NO se re-escribe con su propia entrada rechazada. El backend echa el CUIT pedido con
   * `conectado:false` cuando no es del tenant y manda el vinculado en `cuitVinculado`; el cliente persistía
   * `res.cuit ?? cuit` (el rechazado) y la próxima lectura volvía a preguntar por él, para siempre. Un test
   * que sólo afirme el happy-path no distingue el fix del estado pegado: éste mira QUÉ se guarda.
   */
  describe('SM-N44 — la caché converge al CUIT vinculado', () => {
    const AJENO = CUIT;
    const PROPIO = '27222333449'; // distinto de CUIT: si fueran iguales el test no distinguiría nada

    it('🔴 con `conectado:false` + `cuitVinculado`: guarda el VINCULADO, nunca el rechazado, y re-verifica con él', async () => {
      jest
        .mocked(estadoAfip)
        .mockResolvedValueOnce(
          estadoAfipMock({ cuit: AJENO, conectado: false, perfilCompleto: false, puedeFacturar: false, cuitVinculado: PROPIO }),
        )
        .mockResolvedValueOnce(estadoAfipMock({ cuit: PROPIO, conectado: true }));

      await montar();

      await waitFor(() => expect(almacenClave.guardar).toHaveBeenCalledWith(CLAVE_CUIT_AFIP, PROPIO));
      await waitFor(() => expect(estadoAfip).toHaveBeenLastCalledWith(PROPIO));
      expect(almacenClave.guardar).not.toHaveBeenCalledWith(CLAVE_CUIT_AFIP, AJENO);
    });

    it('control negativo: `conectado:false` SIN vinculado no re-escribe la caché con la respuesta que dijo «no»', async () => {
      jest
        .mocked(estadoAfip)
        .mockResolvedValueOnce(estadoAfipMock({ cuit: AJENO, conectado: false, puedeFacturar: false }));

      await montar();

      await waitFor(() => expect(estadoAfip).toHaveBeenCalled());
      await waitFor(() => expect(screen.getByTestId('facturacion-cta-configurar')).toBeTruthy());
      expect(almacenClave.guardar).not.toHaveBeenCalledWith(CLAVE_CUIT_AFIP, AJENO);
    });

    it('control positivo: `conectado:true` sigue guardando el CUIT (la caché no se apagó)', async () => {
      jest.mocked(estadoAfip).mockResolvedValueOnce(estadoAfipMock({ cuit: AJENO, conectado: true }));

      await montar();

      await waitFor(() => expect(almacenClave.guardar).toHaveBeenCalledWith(CLAVE_CUIT_AFIP, AJENO));
    });
  });

  it('lee el CUIT de la MISMA clave que usa cuitCache.ts (contrato compartido con F5)', async () => {
    await montar();

    await waitFor(() => expect(almacenClave.leer).toHaveBeenCalledWith(CLAVE_CUIT_AFIP));
  });

  it('puedeFacturar:false -- muestra el CTA de configurar y NUNCA llama a crearFactura', async () => {
    jest.mocked(estadoAfip).mockResolvedValueOnce(estadoAfipMock({ puedeFacturar: false }));

    await montar();

    await waitFor(() => expect(screen.getByTestId('facturacion-cta-configurar')).toBeTruthy());
    expect(crearFactura).not.toHaveBeenCalled();
  });

  it('el CTA de configurar navega a /ajustes-afip con empujarUnaVez', async () => {
    jest.mocked(estadoAfip).mockResolvedValueOnce(estadoAfipMock({ puedeFacturar: false }));

    await montar();
    await waitFor(() => expect(screen.getByTestId('facturacion-cta-configurar-boton')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('facturacion-cta-configurar-boton'));

    expect(router.push).toHaveBeenCalledWith('/ajustes-afip');
  });

  /**
   * 🔴 **El test de arriba pasaba verde CON el defecto, y por eso existe éste.**
   *
   * Verificado en device el 2026-07-21: en la app real el CTA no hacía nada. La causa es que
   * `empujarUnaVez` cierra su puerta al lanzar y sólo la reabre la pantalla lanzadora al ganar foco —
   * el escritorio la cerró al abrir `/facturacion`, así que desde adentro el `push` era un no-op
   * silencioso. El test de arriba no lo veía porque monta la pantalla con la puerta ABIERTA (el flag
   * de módulo arranca en `true`): nunca ejercitaba la condición real.
   *
   * Éste reproduce la secuencia de verdad — cerrar la puerta primero, como haría el escritorio — y
   * verifica que Facturación la reabre por su cuenta al montar. El control que aisló la causa en
   * device fue tocar "Volver" (que usa `router.back`, no la puerta): respondía, así que los toques
   * llegaban y lo roto no era el botón.
   */
  it('el CTA funciona aunque el escritorio haya cerrado la puerta al lanzar esta pantalla', async () => {
    // Simula exactamente lo que pasa en la app: el escritorio lanzó /facturacion y cerró la puerta.
    empujarUnaVez('/facturacion');
    jest.mocked(router.push).mockClear();

    jest.mocked(estadoAfip).mockResolvedValueOnce(estadoAfipMock({ puedeFacturar: false }));

    await montar();
    await waitFor(() => expect(screen.getByTestId('facturacion-cta-configurar-boton')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('facturacion-cta-configurar-boton'));

    expect(router.push).toHaveBeenCalledWith('/ajustes-afip');
  });

  it.each([
    ['borrador', 'facturacion-paso-datos-venta'],
    ['datos_venta_ok', 'facturacion-paso-items'],
    ['items_ok', 'facturacion-paso-cliente'],
    ['cliente_ok', 'facturacion-paso-cliente'],
    ['esperando_confirmacion', 'facturacion-paso-resumen'],
    ['emitida', 'facturacion-comprobante'],
    ['entregada', 'facturacion-comprobante'],
    ['cancelada', 'facturacion-cancelada'],
  ] as const)('estado=%s -> renderiza %s', async (estado, testIdEsperado) => {
    jest.mocked(esperarEstadoEstable).mockResolvedValueOnce({
      estado: estadoMock({ estado, terminado: estado === 'emitida' || estado === 'entregada' || estado === 'cancelada' }),
      convergio: true,
    });

    await montarYEntrarAlWizard();

    await waitFor(() => expect(screen.getByTestId(testIdEsperado)).toBeTruthy());
  });

  it('rechazada con un motivoCodigo fiscal real (no sin_certificado_afip) -> paso de rechazo, con el motivo', async () => {
    jest.mocked(esperarEstadoEstable).mockResolvedValueOnce({
      estado: estadoMock({
        estado: 'rechazada',
        motivo: 'todavía faltan datos para emitir',
        motivoCodigo: 'faltan_datos',
        terminado: true,
      }),
      convergio: true,
    });

    await montarYEntrarAlWizard();

    await waitFor(() => expect(screen.getByTestId('facturacion-rechazada')).toBeTruthy());
    expect(screen.getByText('todavía faltan datos para emitir')).toBeTruthy();
  });

  it.each([
    ['rechazo_afip', 'ARCA rechazó la factura', true],
    ['emision_sin_confirmar', 'No sabemos si la factura salió', false],
  ])('rechazada con %s: título «%s» y en color de error sólo si fue ARCA', async (motivoCodigo, titulo, peligro) => {
    jest.mocked(esperarEstadoEstable).mockResolvedValueOnce({
      estado: estadoMock({ estado: 'rechazada', motivo: 'Motivo del servidor', motivoCodigo, terminado: true }),
      convergio: true,
    });

    await montarYEntrarAlWizard();

    await waitFor(() => expect(screen.getByTestId('facturacion-rechazada')).toBeTruthy());
    expect(screen.getByText('Motivo del servidor')).toBeTruthy();
    const color = StyleSheet.flatten(screen.getByText(titulo).props.style).color;
    const colorDeTexto = StyleSheet.flatten(screen.getByTestId('facturacion-rechazada-motivo').props.style).color;
    expect(color !== colorDeTexto).toBe(peligro);
    if (!peligro) expect(screen.queryByText(/rechaz/i)).toBeNull();
  });

  it.each([null, '   '])('rechazada sin motivo (%p): título y «Nueva factura», sin línea vacía', async (motivo) => {
    jest.mocked(esperarEstadoEstable).mockResolvedValueOnce({
      estado: estadoMock({ estado: 'rechazada', motivo, motivoCodigo: null, terminado: true }),
      convergio: true,
    });

    await montarYEntrarAlWizard();

    await waitFor(() => expect(screen.getByText('La factura no salió')).toBeTruthy());
    expect(screen.queryByTestId('facturacion-rechazada-motivo')).toBeNull();
    expect(screen.getByTestId('facturacion-rechazada-nueva')).toBeTruthy();
  });

  it('rechazada + motivoCodigo=sin_certificado_afip -- muestra el CTA de configurar, NUNCA "rechazo fiscal"', async () => {
    jest.mocked(esperarEstadoEstable).mockResolvedValueOnce({
      estado: estadoMock({
        estado: 'rechazada',
        motivo: 'sin_certificado_afip',
        motivoCodigo: 'sin_certificado_afip',
        terminado: true,
      }),
      convergio: true,
    });

    await montarYEntrarAlWizard();

    await waitFor(() => expect(screen.getByTestId('facturacion-cta-configurar')).toBeTruthy());
    expect(screen.queryByTestId('facturacion-rechazada')).toBeNull();
  });

  it('el resumen muestra los TRES botones: Confirmar, Cancelar, Editar y confirmar', async () => {
    jest.mocked(esperarEstadoEstable).mockResolvedValueOnce({
      estado: estadoMock({ estado: 'esperando_confirmacion' }),
      convergio: true,
    });

    await montarYEntrarAlWizard();

    await waitFor(() => expect(screen.getByTestId('facturacion-paso-resumen-confirmar')).toBeTruthy());
    expect(screen.getByTestId('facturacion-paso-resumen-cancelar')).toBeTruthy();
    expect(screen.getByTestId('facturacion-paso-resumen-editar')).toBeTruthy();
  });

  it('confirmarConTokenFresco no-op -- re-muestra el resumen con el motivo, no avanza de pantalla', async () => {
    const enResumen = estadoMock({ estado: 'esperando_confirmacion' });
    jest.mocked(esperarEstadoEstable).mockResolvedValueOnce({ estado: enResumen, convergio: true });
    jest.mocked(confirmarConTokenFresco).mockResolvedValueOnce({
      emitida: false,
      motivo: 'los datos cambiaron, revisá el resumen antes de confirmar',
      estado: enResumen,
    });

    await montarYEntrarAlWizard();
    await waitFor(() => expect(screen.getByTestId('facturacion-paso-resumen-confirmar')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('facturacion-paso-resumen-confirmar'));

    await waitFor(() => expect(screen.getByTestId('facturacion-paso-resumen-aviso-no-op')).toBeTruthy());
    expect(screen.getByText('los datos cambiaron, revisá el resumen antes de confirmar')).toBeTruthy();
    // Sigue en el resumen -- un no-op no puede saltar a "emitiendo"/comprobante.
    expect(screen.getByTestId('facturacion-paso-resumen')).toBeTruthy();
  });

  it('emitida SIN pdf se muestra como ÉXITO con el CAE visible -- la palabra "falló" nunca aparece', async () => {
    jest.mocked(esperarEstadoEstable).mockResolvedValueOnce({
      estado: estadoMock({
        estado: 'emitida',
        terminado: true,
        pdf: null,
        motivo: 'la factura se emitió (CAE 86294776469171) pero falló el PDF: timeout',
        motivoCodigo: 'emitida_sin_pdf',
        resultado: { ok: true, duplicado: false, cae: '86294776469171', caeVto: '2026-08-01', nro: 8, tipoCbte: 11, puntoVenta: 6, id: null, alertaDobleEmision: false },
      }),
      convergio: true,
    });

    await montarYEntrarAlWizard();

    await waitFor(() => expect(screen.getByTestId('facturacion-comprobante-sin-pdf')).toBeTruthy());
    expect(screen.getByTestId('facturacion-comprobante-cae')).toHaveTextContent('86294776469171', { exact: false });
    // Ni en el aviso propio ni en ningún otro texto de la pantalla aparece "falló"/"falla".
    expect(screen.queryByText(/fall[oó]/i)).toBeNull();
  });

  it('el aviso de 24 h está presente cuando el PDF SÍ está disponible', async () => {
    jest.mocked(esperarEstadoEstable).mockResolvedValueOnce({
      estado: estadoMock({
        estado: 'emitida',
        terminado: true,
        pdf: { url: 'https://copiloto.example/facturas/f1.pdf', nombre: 'factura.pdf', expiraAt: '2026-07-22T00:00:00Z' },
        resultado: { ok: true, duplicado: false, cae: '86294776469171', caeVto: '2026-08-01', nro: 8, tipoCbte: 11, puntoVenta: 6, id: null, alertaDobleEmision: false },
      }),
      convergio: true,
    });

    await montarYEntrarAlWizard();

    await waitFor(() => expect(screen.getByTestId('facturacion-comprobante-aviso-24h')).toBeTruthy());
    expect(screen.getByTestId('facturacion-comprobante-aviso-24h')).toHaveTextContent('24 horas', { exact: false });
  });

  it('la confirmación de anular un comprobante NOMBRA la nota de crédito, no dice que se borra', async () => {
    jest.mocked(listarComprobantes).mockResolvedValueOnce({ status: 'ok', comprobantes: [comprobanteMock()] });

    await montar();

    const clave = '11-6-8'; // tipoCbte-puntoVenta-nro del `comprobanteMock()`.
    await waitFor(() => expect(screen.getByTestId(`facturacion-mis-comprobantes-anular-${clave}`)).toBeTruthy());
    await fireEvent.press(screen.getByTestId(`facturacion-mis-comprobantes-anular-${clave}`));

    await waitFor(() =>
      expect(screen.getByTestId(`facturacion-mis-comprobantes-anulacion-${clave}-aviso`)).toBeTruthy(),
    );
    expect(screen.getByText(/nota de crédito/i)).toBeTruthy();
    expect(anularComprobante).not.toHaveBeenCalled(); // todavía no tocó "Sí, anular".
  });

  /**
   * 🔴 **El bug que reportó el operador el 2026-07-21: "no tengo ninguna factura 18, solo veo hasta
   * la 15".** La lista se cargaba UNA vez al montar y no volvía a preguntar nunca. El control por
   * HTTP contra la base mostró que el backend sí tenía las 24 filas, con la 18 primera: lo que
   * estaba viejo era la pantalla, no el dato.
   *
   * El test miente si sólo cuenta llamadas — hay que ver el comprobante NUEVO en pantalla. Por eso
   * la primera respuesta no lo trae y la segunda sí: sin recarga, la N° 18 no aparece jamás.
   */
  it('al terminar una emisión, "Mis comprobantes" vuelve a preguntar y muestra la factura nueva', async () => {
    jest.mocked(esperarEstadoEstable).mockResolvedValue({
      estado: estadoMock({ estado: 'entregada', terminado: true }),
      convergio: true,
    });
    jest.mocked(listarComprobantes)
      .mockResolvedValueOnce({ status: 'ok', comprobantes: [comprobanteMock({ nro: 15 })] })
      .mockResolvedValue({ status: 'ok', comprobantes: [comprobanteMock({ nro: 18 }), comprobanteMock({ nro: 15 })] });

    await montarYEntrarAlWizard();

    await waitFor(() => expect(screen.getByTestId('facturacion-mis-comprobantes-fila-11-6-18')).toBeTruthy());
  });

  /**
   * 🔴 **SM-D2 (#1018) — «Facturado este mes» es la cifra del BACKEND, no la suma del listado.**
   *
   * El listado de este mes trae una factura vigente de 100.000, una de 50.000 que después se anuló y
   * su nota de crédito (estado `emitida`, como todo lo que tiene CAE): sumarlo en el cliente daría
   * 200.000 (o 150.000 sin la NC). El backend, con el predicado único de «lo facturado» (B-3), dice
   * 100.000: la anulada y su NC se cancelan. Si el bloque derivara su cifra del listado, esta
   * igualdad no cerraría — y con un listado paginado, tampoco sería «el mes».
   *
   * El control de ceguera es que el listado SE VE (las 3 filas): sin él, un listado que no cargó
   * dejaría el test verde por la razón equivocada.
   */
  it('SM-D2: «Facturado este mes» muestra la cifra del backend aunque el listado sume otra cosa', async () => {
    jest.mocked(listarComprobantes).mockResolvedValue({
      status: 'ok',
      comprobantes: [
        comprobanteMock({ nro: 21, total: '100000.00' }),
        comprobanteMock({ nro: 22, total: '50000.00', estado: 'anulada' }),
        comprobanteMock({ nro: 23, tipoCbte: 13, total: '50000.00', cbteAsocNro: 22 }),
      ],
    });
    jest.mocked(leerPortada).mockResolvedValue({
      status: 'ok',
      portada: {
        mes: { ingresos: null, gastos: null, rentabilidad: null, facturado: '100000.00', cobrado: null },
      },
    } as unknown as Awaited<ReturnType<typeof leerPortada>>);
    try {
      await montar();
      await waitFor(() => expect(screen.getByTestId('facturacion-mis-comprobantes-fila-11-6-21')).toBeTruthy());
      expect(screen.getByTestId('facturacion-mis-comprobantes-fila-11-6-22')).toBeTruthy();
      expect(screen.getByTestId('facturacion-mis-comprobantes-fila-13-6-23')).toBeTruthy();

      await waitFor(() => expect(screen.getByTestId('facturacion-resumen-cifra')).toBeTruthy());
      expect(screen.getByTestId('facturacion-resumen-cifra')).toHaveTextContent('$100.000,00');
    } finally {
      jest.mocked(leerPortada).mockReset().mockResolvedValue({ status: 'no_disponible' });
    }
  });

  /**
   * 🔴 **El único camino para lo que cambió AFUERA.** Si la factura se emitió desde otro teléfono, la
   * web, o el agente por chat, esta app no ejecutó ninguna acción que pudiera disparar un refresco —
   * ningún "recargar después de X" alcanza, porque nunca hubo X. El tirón es lo que le devuelve al
   * usuario la capacidad de preguntar.
   *
   * ⚠️ **Lo que este test NO prueba.** Dispara el `onRefresh` por la prop porque el `RefreshControl`
   * no es un nodo del árbol —es una prop del `ScrollView`, así que no hay `testID` que consultar—, y
   * porque jsdom no tiene gesto táctil. Verifica el CABLEADO (tirar vuelve a pedir y repinta), no que
   * el arrastre funcione en el teléfono. Eso último sólo lo dice el device.
   */
  it('el tirón-para-actualizar vuelve a pedir la lista', async () => {
    jest.mocked(listarComprobantes)
      .mockResolvedValueOnce({ status: 'ok', comprobantes: [comprobanteMock({ nro: 15 })] })
      .mockResolvedValue({ status: 'ok', comprobantes: [comprobanteMock({ nro: 18 }), comprobanteMock({ nro: 15 })] });

    await montar();
    await waitFor(() => expect(screen.getByTestId('facturacion-mis-comprobantes-fila-11-6-15')).toBeTruthy());
    expect(screen.queryByTestId('facturacion-mis-comprobantes-fila-11-6-18')).toBeNull();

    const refresco = screen.getByTestId('facturacion-lista').props.refreshControl;
    expect(refresco.props.refreshing).toBe(false);
    await act(async () => {
      await refresco.props.onRefresh();
    });

    await waitFor(() => expect(screen.getByTestId('facturacion-mis-comprobantes-fila-11-6-18')).toBeTruthy());
  });

  /**
   * 🔴 **El camino "Facturar desde un presupuesto", que es el que el operador recorre en el device.**
   *
   * El contrato es explícito en que Facturar **no emite**: arma un borrador con los ítems del
   * presupuesto y deposita al usuario en ESTE gate. Si esta pantalla creara igual un borrador propio,
   * el usuario perdería los ítems que ya había cargado — y no lo notaría, porque un borrador vacío se
   * ve idéntico al arranque normal de la pantalla.
   */
  describe('adoptar un borrador ya creado (facturaIdInicial)', () => {
    it('NO crea un borrador nuevo', async () => {
      await montar({ facturaIdInicial: 'presu-12' });

      await waitFor(() => expect(esperarEstadoEstable).toHaveBeenCalledWith('presu-12'));
      // El control que importa: el borrador del presupuesto ya existe; pedir otro lo dejaría huérfano
      // y perdería sus ítems.
      expect(crearFactura).not.toHaveBeenCalled();
    });

    it('muestra los datos que el borrador YA trae, sin mandar al usuario a cargarlos de nuevo', async () => {
      // El backend deja el borrador con receptor e ítems puestos: si la pantalla arrancara igual en
      // el paso 1, el atajo no ahorraría nada y encima haría dudar de si se guardó algo.
      jest.mocked(esperarEstadoEstable).mockResolvedValue({
        convergio: true,
        estado: estadoMock({
          estado: 'esperando_confirmacion',
          items: [{ clave: 'c-1', descripcion: 'Mano de obra', cantidad: '1', precioUnitario: '30000.00', subtotal: '30000.00' }],
          total: '30000.00',
          tokenConfirmacion: 'tok-confirmar',
        }),
      });

      await montar({ facturaIdInicial: 'presu-12' });

      await waitFor(() => expect(screen.getByText(/Mano de obra/)).toBeTruthy());
      expect(crearFactura).not.toHaveBeenCalled();
    });

    /**
     * 🔴 **El gap real que encontró la pasada de device de D12.** `estadoFacturaActual` es un eco del
     * backend, pero `clienteLocal` es un eco LOCAL que sólo `guardarClienteYActualizar` alimentaba —
     * si el borrador llega de afuera con `receptor` ya cargado, `PasoResumen` mostraba "no tenemos el
     * detalle del cliente" aunque el dato estuviera ahí, viajando en `EstadoFacturaResp.receptor`.
     */
    it('con receptor ya cargado en el borrador -- siembra clienteLocal, PasoResumen lo muestra sin pedirlo de nuevo', async () => {
      jest.mocked(esperarEstadoEstable).mockResolvedValue({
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

      await montar({ facturaIdInicial: 'presu-12' });

      await waitFor(() => expect(screen.getByText(/Doña Repuestos SRL/)).toBeTruthy());
      expect(screen.queryByTestId('facturacion-paso-resumen-cliente-no-disponible')).toBeNull();
    });

    /**
     * 🔴 **Mismo gap que `clienteLocal`, mismo mecanismo.** `datosVentaLocal` también es un eco LOCAL
     * (ver docstring de `PasoResumen`): sin sembrarlo desde `estado.datosVenta` al adoptar un borrador
     * externo, `PasoResumen` mostraba "no tenemos el detalle de la venta" aunque el dato ya viajara en
     * `EstadoFacturaResp.datosVenta` (PR #457).
     */
    it('con datos_venta ya cargados en el borrador -- siembra datosVentaLocal, PasoResumen lo muestra sin pedirlo de nuevo', async () => {
      jest.mocked(esperarEstadoEstable).mockResolvedValue({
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

      await montar({ facturaIdInicial: 'presu-12' });

      await waitFor(() => expect(screen.getByTestId('facturacion-paso-resumen-datos-venta')).toBeTruthy());
      expect(screen.queryByTestId('facturacion-paso-resumen-datos-venta-no-disponible')).toBeNull();
    });

    it('sin el parámetro -- aterriza en el listado en vez de crear su propio borrador (H-A4-5)', async () => {
      // Contraparte del guard: CON `facturaIdInicial` arranca directo en el wizard (acción explícita ya
      // ocurrida en la pantalla de origen); SIN él, arranca en el listado y espera el pill -- ver la
      // describe "aterrizaje en listado" (más abajo) para el mecanismo completo. Antes de H-A4-5 este
      // test afirmaba lo opuesto (`crearFactura` SÍ se llamaba sin ninguna acción): era el bug, no el
      // control diferencial que el comentario decía ser.
      await montar();

      await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeTruthy());
      expect(crearFactura).not.toHaveBeenCalled();
    });
  });
});

/**
 * 🔴 **H-A4-5 (contrato `planificacion-a-todos_FACTID-mitad-frontend-idem-key-en-nueva-factura`,
 * 2026-09-29, §4).** Antes de este fix, abrir la pantalla SIN un borrador externo (`facturaIdInicial`)
 * creaba uno solo -- el efecto 3 llamaba `crearFactura` apenas el gate resolvía `puedeFacturar:true`,
 * así que tocar el tile "Facturación" del escritorio creaba un borrador por el solo hecho de montar.
 * Mismo mockup fuente que web (`Prototipo frontend/odobi-ui/mockups/05-facturacion/DECISIONES.md`): la
 * pantalla standalone de Facturación es historial/listado, no flujo de creación. Control negativo: con
 * el código viejo, `crearFactura` SÍ se llama sin ninguna acción del usuario -- este test falla contra
 * ese código.
 */
describe('PantallaFacturacion (mobile) — aterrizaje en listado, wizard detrás de "Nueva factura" (H-A4-5)', () => {
  // Describe TOP-LEVEL (hermano de `describe('PantallaFacturacion', ...)`, no anidado): no hereda el
  // `beforeEach` de la línea 175, así que `crearFactura.mock.calls` arrastraría el conteo del último
  // test ejecutado ahí sin este reset propio -- mismo patrón que el test web (`vi.clearAllMocks()` en
  // su describe H-A4-5).
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(almacenClave.leer).mockImplementation(async (clave: string) =>
      clave === CLAVE_CUIT_AFIP ? CUIT : null,
    );
    jest.mocked(almacenClave.guardar).mockResolvedValue(undefined);
    jest.mocked(almacenClave.borrar).mockResolvedValue(undefined);
    jest.mocked(estadoAfip).mockResolvedValue(estadoAfipMock());
    jest.mocked(crearFactura).mockResolvedValue({ status: 'ok', ok: true, facturaId: 'factura-1' });
    jest.mocked(esperarEstadoEstable).mockResolvedValue({ estado: estadoMock(), convergio: true });
  });

  it('sin facturaIdInicial -- aterriza en el listado y NO crea un borrador solo', async () => {
    await montar();

    // El pill "Nueva factura" es la señal de que el listado ya pintó.
    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeTruthy());

    expect(crearFactura).not.toHaveBeenCalled();
    expect(screen.queryByTestId('facturacion-paso-datos-venta')).toBeNull();
    expect(screen.queryByTestId('facturacion-cargando')).toBeNull();
  });

  it('tocar "Nueva factura" -- recién ahí crea el borrador y entra al wizard', async () => {
    await montar();

    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeTruthy());
    expect(crearFactura).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('facturacion-nueva-factura-pill'));

    // FACTID (2026-09-29): `crearFactura` ahora manda una `idem_key` -- ver la describe de abajo para
    // el ciclo de vida completo. Acá sólo importa que se llame con CUIT + alguna clave.
    await waitFor(() => expect(crearFactura).toHaveBeenCalledWith(CUIT, expect.any(String)));
    await waitFor(() => expect(screen.getByTestId('facturacion-paso-datos-venta')).toBeTruthy());
  });
});

/**
 * FACTID (`contrato_planificacion-a-todos_FACTID-mitad-frontend-idem-key-en-nueva-factura`,
 * 2026-09-29, §2): la `idem_key` se genera al primer intento de crear el borrador, se REUSA mientras
 * el intento no terminó (reintento, remonte) y se BORRA en cuanto llega el `facturaId` -- nunca al
 * emitir. `AsyncStorage` (vía `almacenClave`, mismo adapter que `cuitCache.ts`) para sobrevivir al
 * remonte, con TTL de 10 min. Mismos cuatro tests que la contraparte web -- mismo mecanismo, mismo
 * contrato, ver `apps/copiloto-web/.../PantallaFacturacion.test.tsx` para el original.
 */
describe('PantallaFacturacion (mobile) — idem_key en "Nueva factura" (FACTID)', () => {
  // Mismo motivo que el describe de arriba: top-level, sin `beforeEach` propio el conteo de
  // `crearFactura` se arrastra entre tests (medido: "Expected 1, Received 4/5/6" antes de este fix).
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(almacenClave.leer).mockImplementation(async (clave: string) =>
      clave === CLAVE_CUIT_AFIP ? CUIT : null,
    );
    jest.mocked(almacenClave.guardar).mockResolvedValue(undefined);
    jest.mocked(almacenClave.borrar).mockResolvedValue(undefined);
    jest.mocked(estadoAfip).mockResolvedValue(estadoAfipMock());
    jest.mocked(crearFactura).mockResolvedValue({ status: 'ok', ok: true, facturaId: 'factura-1' });
    jest.mocked(esperarEstadoEstable).mockResolvedValue({ estado: estadoMock(), convergio: true });
  });

  async function irAlWizard() {
    await montar();
    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('facturacion-nueva-factura-pill'));
  }

  it('dos corridas del efecto SIN éxito mandan la MISMA clave (reintentoBorrador)', async () => {
    jest.mocked(crearFactura).mockResolvedValueOnce({ status: 'no_disponible' });
    await irAlWizard();

    await waitFor(() => expect(screen.getByTestId('facturacion-error-borrador')).toBeTruthy());
    const claveInicial = jest.mocked(crearFactura).mock.calls[0]![1];
    expect(claveInicial).toEqual(expect.any(String));

    jest.mocked(crearFactura).mockResolvedValueOnce({ status: 'no_disponible' });
    await fireEvent.press(screen.getByTestId('facturacion-error-borrador-reintentar'));

    await waitFor(() => expect(crearFactura).toHaveBeenCalledTimes(2));
    expect(jest.mocked(crearFactura).mock.calls[1]![1]).toBe(claveInicial);
  });

  /**
   * 🔴 Control negativo obligatorio (§3 del contrato): sin esto, «se reusa la clave» pasa igual con una
   * constante hardcodeada -- que sería una clave fija para siempre, deduplicando TODAS las facturas del
   * tenant contra la primera.
   */
  it('después de un éxito, el intento siguiente manda una clave DISTINTA', async () => {
    jest.mocked(esperarEstadoEstable).mockResolvedValueOnce({ convergio: true, estado: estadoMock({ estado: 'cancelada', terminado: true }) });
    await irAlWizard();
    await waitFor(() => expect(crearFactura).toHaveBeenCalledTimes(1));
    const claveInicial = jest.mocked(crearFactura).mock.calls[0]![1];

    jest.mocked(crearFactura).mockResolvedValueOnce({ status: 'ok', ok: true, facturaId: 'factura-2' });
    jest.mocked(esperarEstadoEstable).mockResolvedValueOnce({ convergio: true, estado: estadoMock() });
    // Con la factura terminada vuelve a estar «Nueva factura».
    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('facturacion-nueva-factura-pill'));

    await waitFor(() => expect(crearFactura).toHaveBeenCalledTimes(2));
    expect(jest.mocked(crearFactura).mock.calls[1]![1]).not.toBe(claveInicial);
  });

  it('la clave sobrevive a un remonte dentro del TTL -- mismo POST en vuelo, mismo borrador', async () => {
    // `almacenClave.guardar` ES el storage acá: lo que esta corrida guarda, la corrida siguiente (tras
    // el remonte) lo tiene que poder leer -- por eso el mock de `leer` lee de `clavePersistida` en vez
    // de un valor fijo.
    let clavePersistida: string | null = null;
    jest.mocked(almacenClave.guardar).mockImplementation(async (clave: string, valor: string) => {
      if (clave === CLAVE_IDEM_STORAGE_KEY) clavePersistida = valor;
    });
    jest.mocked(almacenClave.leer).mockImplementation(async (clave: string) => {
      if (clave === CLAVE_CUIT_AFIP) return CUIT;
      if (clave === CLAVE_IDEM_STORAGE_KEY) return clavePersistida;
      return null;
    });
    jest.mocked(crearFactura).mockImplementation(() => new Promise(() => {})); // nunca resuelve: intento en vuelo
    const { unmount } = await montar();

    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('facturacion-nueva-factura-pill'));
    await waitFor(() => expect(crearFactura).toHaveBeenCalledTimes(1));
    const claveInicial = jest.mocked(crearFactura).mock.calls[0]![1];
    await act(async () => {
      unmount();
    });

    jest.mocked(crearFactura).mockClear();
    jest.mocked(crearFactura).mockImplementation(() => new Promise(() => {}));
    await irAlWizard();

    await waitFor(() => expect(crearFactura).toHaveBeenCalledTimes(1));
    expect(jest.mocked(crearFactura).mock.calls[0]![1]).toBe(claveInicial);
  });

  it('la clave NO sobrevive fuera del TTL -- se genera una nueva', async () => {
    jest.mocked(almacenClave.leer).mockImplementation(async (clave: string) => {
      if (clave === CLAVE_CUIT_AFIP) return CUIT;
      if (clave === CLAVE_IDEM_STORAGE_KEY) {
        return JSON.stringify({ clave: 'clave-vieja-huerfana', ts: Date.now() - 11 * 60 * 1000 });
      }
      return null;
    });

    await irAlWizard();

    await waitFor(() => expect(crearFactura).toHaveBeenCalledTimes(1));
    expect(jest.mocked(crearFactura).mock.calls[0]![1]).not.toBe('clave-vieja-huerfana');
  });

  /**
   * SM-P19 (orden 2026-11-06, reemplaza a SM-P14) — el dock de Facturación funciona como el de Gastos: dictar abre la
   * card/wizard PRELLENADA con el borrador que propuso el backend (`dictado:factura`), DENTRO de la función y sin pasar
   * por el chat; jamás emite (el gate es `confirmar` con token en el wizard). Dictado incompleto → la PREGUNTA queda en
   * el dock (el hilo lo guarda el hook, ver `useDictadoFactura.test.tsx`).
   */
  describe('dock de Facturación → dictado:factura (prellena, no emite, no depende del chat)', () => {
    let baja: () => void;
    const despacho = { texto: jest.fn(), audio: jest.fn() };
    const dictar = jest.fn();
    function hook(over: Record<string, unknown> = {}) {
      mockUseDictado.mockReturnValue({ ocupado: false, pregunta: null, aviso: null, dictar, ...over });
    }
    beforeEach(() => {
      despacho.texto.mockReset().mockReturnValue(true);
      despacho.audio.mockReset().mockReturnValue(true);
      dictar.mockReset();
      hook();
      jest.mocked(router.back).mockClear();
      jest.mocked(router.dismissAll).mockClear();
      baja = registrarDespachoChat(despacho);
    });
    afterEach(() => {
      baja();
      mockUseDictado.mockReset();
    });

    async function conCuit() {
      jest.mocked(almacenClave.leer).mockImplementation(async (clave: string) => (clave === CLAVE_CUIT_AFIP ? '20111222339' : null));
      jest.mocked(estadoAfip).mockResolvedValue(estadoAfipMock());
      jest.mocked(listarComprobantes).mockResolvedValue({ status: 'ok', comprobantes: [] });
      await montar();
      await waitFor(() => expect(screen.getByTestId('dock-funcion')).toBeTruthy());
    }

    async function escribir(texto: string) {
      await fireEvent.changeText(screen.getByTestId('chat-composer'), texto);
      await fireEvent.press(screen.getByTestId('chat-enviar'));
    }

    it('dictado COMPLETO: adopta el borrador propuesto (facturaId) y abre el wizard; NO emite ni crea otro', async () => {
      dictar.mockResolvedValue({ facturaId: 'fac-dictada-1' });
      jest.mocked(esperarEstadoEstable).mockResolvedValue({ estado: { estado: 'borrador', faltantes: [], items: [] } } as never);
      jest.mocked(estadoFactura).mockResolvedValue({ estado: 'borrador', faltantes: [], items: [] } as never);
      await conCuit();

      await escribir('Factura a Pérez por 1500');

      expect(dictar).toHaveBeenCalledWith('Factura a Pérez por 1500');
      // Adoptó el borrador Y cargó su estado (sin esto la pantalla queda muerta: estado null para siempre).
      await waitFor(() => expect(jest.mocked(esperarEstadoEstable)).toHaveBeenCalledWith('fac-dictada-1'));
      expect(despacho.texto).not.toHaveBeenCalled();
      expect(router.dismissAll).not.toHaveBeenCalled();
      expect(crearFactura).not.toHaveBeenCalled();
      expect(confirmarConTokenFresco).not.toHaveBeenCalled();
    });

    it('ORDEN 2026-11-06: el dictado NO depende del chat — sin chat registrado no sale «todavía no está listo»', async () => {
      baja(); // sin chat hidratado: era la causa de CHAT_NO_LISTO cuando el dock despachaba al chat
      dictar.mockResolvedValue({ facturaId: 'fac-sin-chat' });
      jest.mocked(esperarEstadoEstable).mockResolvedValue({ estado: { estado: 'borrador', faltantes: [], items: [] } } as never);
      jest.mocked(estadoFactura).mockResolvedValue({ estado: 'borrador', faltantes: [], items: [] } as never);
      await conCuit();

      await escribir('Facturale a Pérez por 1500');

      expect(dictar).toHaveBeenCalledWith('Facturale a Pérez por 1500');
      await waitFor(() => expect(jest.mocked(esperarEstadoEstable)).toHaveBeenCalledWith('fac-sin-chat'));
      expect(screen.queryByText(/El chat todavía no está listo/)).toBeNull();
      expect(screen.queryByTestId('dock-alchat-aviso')).toBeNull();
      expect(despacho.texto).not.toHaveBeenCalled();
      expect(confirmarConTokenFresco).not.toHaveBeenCalled();
    });

    it('dictado INCOMPLETO: la pregunta queda en el dock; NO va al chat, NO navega, NO emite', async () => {
      dictar.mockResolvedValue(null);
      hook({ pregunta: '¿A quién le facturo?' });
      await conCuit();

      expect(screen.getByTestId('facturacion-dictado-pregunta').props.children).toBe('¿A quién le facturo?');
      await escribir('Una factura');

      await waitFor(() => expect(dictar).toHaveBeenCalledWith('Una factura'));
      expect(despacho.texto).not.toHaveBeenCalled();
      expect(router.dismissAll).not.toHaveBeenCalled();
      expect(crearFactura).not.toHaveBeenCalled();
      expect(confirmarConTokenFresco).not.toHaveBeenCalled();
    });

    it('NO hay barra de confirmación sobre el campo (nunca la definió el operador)', async () => {
      await conCuit();
      expect(screen.queryByTestId('dock-funcion-confirmar')).toBeNull();
    });

    it('si el motor no pudo (aviso del degradado) se DICE en el dock; nada se pierde en silencio', async () => {
      hook({ aviso: 'Tardó demasiado en responder. Probá de nuevo.' });
      await conCuit();
      expect(screen.getByTestId('facturacion-mic-error').props.children).toBe('Tardó demasiado en responder. Probá de nuevo.');
      expect(router.dismissAll).not.toHaveBeenCalled();
    });

    it('SM-P6 — el dock está SIEMPRE: aun sin CUIT/gate listo', async () => {
      jest.mocked(almacenClave.leer).mockResolvedValue(null);
      await montar();
      await waitFor(() => expect(screen.getByTestId('dock-funcion')).toBeTruthy());
    });
  });
});

describe('E1.33c — la verificación inicial falla', () => {
  beforeEach(() => {
    jest.mocked(almacenClave.leer).mockReset().mockResolvedValue(null);
    jest.mocked(almacenClave.guardar).mockReset().mockResolvedValue(undefined);
    jest.mocked(estadoAfip).mockReset();
    jest.mocked(listarComprobantes).mockReset().mockResolvedValue({ status: 'no_disponible' });
  });

  it.each([
    ['(a) con CUIT guardado', CUIT, CUIT],
    ['(b) sin CUIT guardado', null, undefined],
  ])('%s: «Probar de nuevo» vuelve a preguntar igual y sigue como siempre', async (_caso, guardado, pedido) => {
    jest.mocked(almacenClave.leer).mockImplementation(async (clave) => (clave === CLAVE_CUIT_AFIP ? guardado : null));
    jest
      .mocked(estadoAfip)
      .mockRejectedValueOnce(new Error('Network request failed'))
      .mockResolvedValue(estadoAfipMock({ cuit: CUIT }));

    await montar();
    expect(await screen.findByTestId('facturacion-error-estado')).toHaveTextContent(
      'No pudimos verificar tu estado de facturación.',
    );
    await fireEvent.press(screen.getByTestId('facturacion-error-estado-reintentar'));

    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeTruthy());
    expect(jest.mocked(estadoAfip).mock.calls).toEqual([[pedido], [pedido]]);
    expect(screen.queryByTestId('facturacion-error-estado')).toBeNull();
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
  const mockLeer = jest.mocked(estadoFactura);

  const avanzar = (ms = 0) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
  const tocar = async (id: string) => {
    await act(async () => {
      fireEvent.press(screen.getByTestId(id));
    });
    await avanzar();
  };
  const montarEnResumen = async () => {
    await montar({ facturaIdInicial: 'presu-12' });
    await avanzar();
    await avanzar();
  };
  const confirmar = () => tocar('facturacion-paso-resumen-confirmar');
  const esta = (id: string) => expect(screen.getByTestId(id)).toBeTruthy();
  const aviso = (texto: string) =>
    expect(screen.getByTestId('facturacion-paso-resumen-aviso-no-op')).toHaveTextContent(texto);

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.mocked(almacenClave.leer).mockReset().mockResolvedValue(null);
    jest.mocked(listarComprobantes).mockResolvedValue({ status: 'no_disponible' } as never);
    jest.mocked(estadoAfip).mockResolvedValue(estadoAfipMock({ cuit: CUIT }));
    jest.mocked(esperarEstadoEstable).mockResolvedValue({ convergio: true, estado: enResumen() });
    jest.mocked(crearFactura).mockResolvedValue({ status: 'ok', ok: true, facturaId: 'factura-2' });
    jest.mocked(confirmarConTokenFresco).mockReset();
    mockLeer.mockReset().mockResolvedValue(enResumen());
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('(i) confirmada sin estado: paso «emitiendo» y, con el CAE, el comprobante', async () => {
    jest.mocked(confirmarConTokenFresco).mockImplementation(seMando({ emitida: true }));
    await montarEnResumen();
    await confirmar();

    esta('facturacion-paso-emitiendo');
    mockLeer.mockResolvedValue(conCae());
    await avanzar(1500);
    esta('facturacion-comprobante');
  });

  it('🔴 con el CAE la pantalla vuelve arriba: confirmar está al pie y el comprobante empieza arriba', async () => {
    jest.mocked(confirmarConTokenFresco).mockImplementation(seMando({ emitida: true, estado: conCae() }));
    await montarEnResumen();
    const antes = mockContenidos.length;
    await confirmar();
    esta('facturacion-comprobante-cae');
    expect([mockContenidos[antes - 1], mockContenidos.at(-1)]).toEqual(['resumen', 'comprobante']);
  });

  it('(i2) confirma con lo que está a la vista; si cambió, muestra la nueva y el próximo toque va con ésa', async () => {
    const vieja = { ...enResumen(), receptor: { condicionIva: 5, tipoDoc: 96, nroDoc: '30111222', nombre: 'Cliente Viejo', domicilio: '' } };
    jest.mocked(esperarEstadoEstable).mockResolvedValue({ convergio: true, estado: vieja });
    const nueva = { ...enResumen(), total: '999.00', receptor: { condicionIva: 5, tipoDoc: 96, nroDoc: '30111222', nombre: 'Cliente Nuevo', domicilio: '' } };
    jest.mocked(confirmarConTokenFresco).mockResolvedValueOnce({ emitida: false, cambio: true, motivo: 'cambió', estado: nueva });
    jest.mocked(confirmarConTokenFresco).mockImplementation(seMando({ emitida: true }));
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
    jest.mocked(confirmarConTokenFresco).mockImplementation(seMando(EN_DUDA));
    await montarEnResumen();
    await confirmar();

    aviso(MOTIVO_EN_DUDA);
    mockLeer.mockResolvedValue(conCae());
    await avanzar(5000);
    esta('facturacion-comprobante');
  });

  it('(j2) en duda y editando, una lectura atrasada no pisa lo que se ve', async () => {
    jest.mocked(confirmarConTokenFresco).mockImplementation(seMando(EN_DUDA));
    await montarEnResumen();
    await confirmar();
    await tocar('facturacion-paso-resumen-editar');
    await tocar('facturacion-paso-resumen-editar-items');
    mockLeer.mockResolvedValue(estadoMock({ estado: 'items_ok', items: [] }));
    await avanzar(10_000);

    expect(mockLeer).toHaveBeenCalled();
    esta('facturacion-paso-items');
    expect(screen.getByText(/Mano de obra/)).toBeTruthy();
  });

  it('(j3) en duda y cancelada: paso «cancelada» y ninguna consulta más', async () => {
    jest.mocked(confirmarConTokenFresco).mockImplementation(seMando(EN_DUDA));
    await montarEnResumen();
    await confirmar();
    mockLeer.mockResolvedValue(estadoMock({ estado: 'cancelada' }));
    await avanzar(5000);

    esta('facturacion-cancelada');
    await avanzar(20_000);
    expect(mockLeer).toHaveBeenCalledTimes(1);
  });

  it('(k) si lanza: el texto de siempre; con una duda previa, la duda', async () => {
    jest.mocked(confirmarConTokenFresco)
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

  it('(l) con la emisión en duda no se ofrece otra factura', async () => {
    jest.mocked(confirmarConTokenFresco).mockImplementation(seMando(EN_DUDA));
    await montarEnResumen();
    await confirmar();

    esta('facturacion-paso-resumen');
    expect(screen.queryByTestId('facturacion-nueva-factura-pill')).toBeNull();
    expect(screen.getByTestId('dock-funcion', { includeHiddenElements: true })).not.toBeVisible();
  });

  it('(l2) con la confirmación sin contestar no se ofrece otra factura', async () => {
    let contestar!: () => void;
    jest.mocked(confirmarConTokenFresco).mockReturnValue(
      new Promise((ok) => (contestar = () => ok({ emitida: true }))),
    );
    await montarEnResumen();
    await confirmar();

    expect(screen.queryByTestId('facturacion-nueva-factura-pill')).toBeNull();
    expect(screen.getByTestId('dock-funcion', { includeHiddenElements: true })).not.toBeVisible();
    await act(async () => contestar());
  });

  it('la respuesta de un paso que llega cuando ya hay otra factura no la toca', async () => {
    jest.mocked(confirmarConTokenFresco).mockImplementation(seMando(EN_DUDA));
    await montarEnResumen();
    await confirmar();
    await tocar('facturacion-paso-resumen-editar');
    await tocar('facturacion-paso-resumen-editar-items');
    let contestar!: () => void;
    jest.mocked(quitarItemYLeer).mockReturnValue(new Promise((ok) => (contestar = () => ok(enResumen()))));
    await tocar('facturacion-paso-items-eliminar-0');
    // El seguimiento de la emisión en duda descubre que salió: la factura termina con el pedido todavía en vuelo.
    mockLeer.mockResolvedValue(conCae());
    await avanzar(60_000);
    jest.mocked(esperarEstadoEstable).mockResolvedValue({ convergio: true, estado: estadoMock() });
    jest.mocked(crearFactura).mockResolvedValueOnce({ status: 'ok', ok: true, facturaId: 'factura-2' });
    await tocar('facturacion-nueva-factura-pill');
    await act(async () => contestar());
    await avanzar();

    esta('facturacion-paso-datos-venta');
    expect(screen.queryByTestId('facturacion-paso-items')).toBeNull();
    expect(screen.queryByTestId('facturacion-paso-resumen')).toBeNull();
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
    jest.clearAllMocks();
    jest.mocked(almacenClave.leer).mockReset().mockResolvedValue(null);
    jest.mocked(listarComprobantes).mockResolvedValue({ status: 'no_disponible' } as never);
    jest.mocked(estadoAfip).mockResolvedValue(estadoAfipMock({ cuit: CUIT }));
    jest.mocked(esperarEstadoEstable).mockResolvedValue({ convergio: true, estado: resumenCon(VIEJO) });
    jest.mocked(guardarItem).mockReset().mockResolvedValue(null);
  });

  it('(i) «Actualizar» relee y el ítem se ve una sola vez', async () => {
    jest.mocked(estadoFactura).mockResolvedValue(resumenCon(VIEJO, item('c-1', 'Mano de obra')));
    await montar({ facturaIdInicial: 'presu-12' });
    await screen.findByTestId('facturacion-paso-resumen');
    await fireEvent.press(screen.getByTestId('facturacion-paso-resumen-editar'));
    await fireEvent.press(screen.getByTestId('facturacion-paso-resumen-editar-items'));
    await screen.findByTestId('facturacion-paso-items');
    await fireEvent.changeText(screen.getByTestId('facturacion-paso-items-descripcion-input'), 'Mano de obra');
    await fireEvent.changeText(screen.getByTestId('facturacion-paso-items-cantidad-input'), '1');
    await fireEvent.changeText(screen.getByTestId('facturacion-paso-items-precio-unitario-input'), '100');
    await fireEvent.press(screen.getByTestId('facturacion-paso-items-agregar'));
    await screen.findByTestId('facturacion-paso-items-actualizar');
    await fireEvent.press(screen.getByTestId('facturacion-paso-items-actualizar'));

    await screen.findByTestId('facturacion-paso-items-fila-1');
    expect(screen.queryByTestId('facturacion-paso-items-fila-2')).toBeNull();
    await waitFor(() => expect(screen.queryByTestId('facturacion-paso-items-actualizar')).toBeNull());
    expect(guardarItem).toHaveBeenCalledTimes(1);
  });
});

describe('PantallaFacturacion (mobile) — lo que pinta el resumen y «Reintentar»', () => {
  const venta = { fecha: '2026-11-05', concepto: 2 as const, condicionVenta: 'contado', fechaServicioDesde: '2026-11-01', fechaServicioHasta: '2026-11-04', fechaVtoPago: '2026-11-20' };
  const enResumen = (over: Partial<EstadoFacturaResp> = {}) =>
    estadoMock({
      estado: 'esperando_confirmacion',
      items: [{ clave: 'c-1', descripcion: 'Mano de obra', cantidad: '1', precioUnitario: '10.00', subtotal: '10.00' }],
      total: '10.00',
      tokenConfirmacion: 'tok',
      datosVenta: venta,
      receptor: { condicionIva: 5, tipoDoc: 96, nroDoc: '30111222', nombre: '', domicilio: '' },
      ...over,
    });

  beforeEach(() => {
    jest.mocked(almacenClave.leer).mockReset().mockResolvedValue(null);
    jest.mocked(almacenClave.guardar).mockReset().mockResolvedValue(undefined);
    jest.mocked(estadoAfip).mockReset().mockResolvedValue(estadoAfipMock({ cuit: CUIT }));
    jest.mocked(crearFactura).mockReset();
    jest.mocked(listarComprobantes).mockReset().mockResolvedValue({ status: 'ok', comprobantes: [] });
    jest.mocked(esperarEstadoEstable).mockReset().mockResolvedValue({ convergio: true, estado: enResumen() });
  });

  it('crear sale bien y falla la primera lectura: «Reintentar» crea con la MISMA clave', async () => {
    jest.mocked(almacenClave.leer).mockImplementation(async (clave: string) => (clave === CLAVE_CUIT_AFIP ? CUIT : null));
    jest.mocked(crearFactura).mockResolvedValue({ status: 'ok', ok: true, facturaId: 'factura-1' });
    jest.mocked(esperarEstadoEstable).mockReset().mockRejectedValueOnce(new Error('sin red')).mockResolvedValue({ convergio: true, estado: estadoMock() });
    await montar();
    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('facturacion-nueva-factura-pill'));
    await waitFor(() => expect(screen.getByTestId('facturacion-error-borrador-reintentar')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('facturacion-error-borrador-reintentar'));
    await waitFor(() => expect(crearFactura).toHaveBeenCalledTimes(2));
    const [primera, segunda] = jest.mocked(crearFactura).mock.calls;
    expect(segunda![1]).toBe(primera![1]);
  });

  it('F247-1: si la venta cambió, el resumen pinta la del servidor y no la que se tenía', async () => {
    jest.mocked(confirmarConTokenFresco).mockReset().mockResolvedValueOnce({
      emitida: false, cambio: true, motivo: 'cambió', estado: enResumen({ datosVenta: { ...venta, fecha: '2026-12-09' } }),
    });
    await montar({ facturaIdInicial: 'presu-12' });
    await waitFor(() => expect(screen.getByTestId('facturacion-paso-resumen-confirmar')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('facturacion-paso-resumen-confirmar'));
    await waitFor(() => expect(screen.getByTestId('facturacion-paso-resumen-aviso-no-op')).toBeTruthy());
    expect(screen.getByText(/9 dic 2026/)).toBeTruthy();
  });

  it('F247-2: si falla la lectura de una factura existente, «Reintentar» vuelve a leerla', async () => {
    jest.mocked(esperarEstadoEstable).mockReset().mockRejectedValueOnce(new Error('sin red')).mockResolvedValue({ convergio: true, estado: enResumen() });
    await montar({ facturaIdInicial: 'presu-12' });
    await waitFor(() => expect(screen.getByText('No pudimos abrir esta factura.')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('facturacion-error-borrador-reintentar'));
    await waitFor(() => expect(screen.getByTestId('facturacion-paso-resumen')).toBeTruthy());
    expect(crearFactura).not.toHaveBeenCalled();
  });
});

describe('PantallaFacturacion (mobile) — dice por qué no avanza (E1.90)', () => {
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
    jest.clearAllMocks();
    jest.mocked(almacenClave.leer).mockReset().mockResolvedValue(null);
    jest.mocked(estadoAfip).mockReset().mockResolvedValue(estadoAfipMock({ cuit: CUIT }));
    jest.mocked(listarComprobantes).mockReset().mockResolvedValue({ status: 'ok', comprobantes: [] });
    jest.mocked(setCliente).mockReset().mockResolvedValue({ ok: true });
    jest.mocked(setDatosVenta).mockReset().mockResolvedValue({ ok: true });
    jest.mocked(cancelarFactura).mockReset().mockResolvedValue({ ok: true });
    jest.mocked(esperarEcoDelSignal).mockReset();
    jest.mocked(estadoFactura).mockReset();
  });

  async function abrir(estado: EstadoFacturaResp, paso: string) {
    jest.mocked(esperarEstadoEstable).mockReset().mockResolvedValue({ convergio: true, estado });
    await montar({ facturaIdInicial: 'presu-12' });
    await screen.findByTestId(`facturacion-paso-${paso}`);
  }
  const tocar = (id: string) => fireEvent.press(screen.getByTestId(`facturacion-paso-${id}`));
  const eco = (estado: EstadoFacturaResp, cambio = true) =>
    jest.mocked(esperarEcoDelSignal).mockResolvedValue({ estado, cambio });

  it.each(AVISOS)('%s: el aviso se trae a la vista', async (_caso, paso, over) => {
    await abrir(estadoMock(over), paso);
    expect(mockRevelar).toHaveBeenCalledTimes(1);
  });

  it('sin aviso no se mueve nada', async () => {
    await abrir(estadoMock({ estado: 'items_ok', faltantes: [] }), 'cliente');
    expect(mockRevelar).not.toHaveBeenCalled();
  });

  it.each(AVISOS)('%s: se ve el texto del servidor', async (_caso, paso, over) => {
    await abrir(estadoMock(over), paso);
    const aviso = screen.getByTestId(`facturacion-paso-${paso}-motivo`);
    expect(aviso).toHaveTextContent(over.faltantes![0]!.mensaje, { exact: false });
    expect(aviso.props.accessibilityRole).toBe('alert');
  });

  it('un paso recién abierto no muestra avisos', async () => {
    await abrir(estadoMock({ estado: 'items_ok', faltantes: [f('receptor_ausente', 'receptor', 'Faltan los datos del cliente.')] }), 'cliente');
    expect(screen.queryByTestId('facturacion-paso-cliente-motivo')).toBeNull();
  });

  it('corregido el CUIT, el aviso se va', async () => {
    await abrir(conCliente({ faltantes: [CUIT_MALO] }), 'cliente');
    eco(conCliente());
    expect(screen.getByTestId('facturacion-paso-cliente-motivo')).toBeTruthy();
    await tocar('cliente-continuar');
    await waitFor(() => expect(screen.queryByTestId('facturacion-paso-cliente-motivo')).toBeNull());
  });

  it('guardar sin red lo dice', async () => {
    await abrir(conCliente(), 'cliente');
    jest.mocked(setCliente).mockRejectedValue(new TypeError('Network request failed'));
    await tocar('cliente-continuar');
    expect(await screen.findByText('No pudimos confirmar si se guardó. Probá de nuevo.')).toBeTruthy();
  });

  it('eco agotado: avisa que todavía no se ve el cambio', async () => {
    await abrir(conCliente(), 'cliente');
    eco(conCliente(), false);
    await fireEvent.changeText(screen.getByTestId('facturacion-paso-cliente-nombre-input'), 'Ana');
    await tocar('cliente-continuar');
    expect(await screen.findByText('Todavía no vemos el cambio. Probá de nuevo.')).toBeTruthy();
  });

  it.each([
    ['con un cambio', 'Ana', true],
    ['sin cambiar nada', '', false],
  ])('editar el cliente desde el Resumen %s vuelve al Resumen', async (_caso, nombre, cambio) => {
    await abrir(enResumen(), 'resumen');
    await tocar('resumen-editar');
    await tocar('resumen-editar-cliente');
    eco(enResumen(), cambio);
    await fireEvent.changeText(screen.getByTestId('facturacion-paso-cliente-nombre-input'), nombre);
    await tocar('cliente-continuar');
    expect(await screen.findByTestId('facturacion-paso-resumen')).toBeTruthy();
  });

  it.each([
    ['sigue abierta', () => Promise.resolve(enResumen()), 'No pudimos cancelarla. Probá de nuevo.'],
    ['no se pudo leer', () => Promise.reject(new TypeError('sin red')), 'No pudimos confirmar si se canceló. Probá de nuevo.'],
  ])('cancelar con 409 y la factura que %s: avisa', async (_caso, lectura, texto) => {
    await abrir(enResumen(), 'resumen');
    jest.mocked(cancelarFactura).mockRejectedValue(new ApiError(409, 'no se puede'));
    jest.mocked(estadoFactura).mockImplementation(lectura);
    await tocar('resumen-cancelar');
    expect(await screen.findByText(texto)).toBeTruthy();
  });

  it('cancelar con 409 y la factura ya cancelada: muestra cómo quedó', async () => {
    await abrir(enResumen(), 'resumen');
    jest.mocked(cancelarFactura).mockRejectedValue(new ApiError(409, 'no se puede'));
    jest.mocked(estadoFactura).mockResolvedValue(estadoMock({ estado: 'cancelada', terminado: true }));
    await tocar('resumen-cancelar');
    expect(await screen.findByTestId('facturacion-cancelada')).toBeTruthy();
    expect(screen.queryByText('No pudimos cancelarla. Probá de nuevo.')).toBeNull();
  });

  const venta = { fecha: '2026-12-09', concepto: 1 as const, condicionVenta: 'contado' };
  const conVenta = (over: Partial<EstadoFacturaResp> = {}) => estadoMock({ estado: 'borrador', datosVenta: venta, ...over });
  async function editarDesdeElResumen(estado: EstadoFacturaResp, que: 'cliente' | 'datos-venta') {
    await abrir(estado, 'resumen');
    await tocar('resumen-editar');
    await tocar(`resumen-editar-${que}`);
  }

  it('datos de venta: guardar sin red lo dice', async () => {
    await abrir(conVenta(), 'datos-venta');
    jest.mocked(setDatosVenta).mockRejectedValue(new TypeError('sin red'));
    await tocar('datos-venta-continuar');
    expect(await screen.findByText('No pudimos confirmar si se guardó. Probá de nuevo.')).toBeTruthy();
  });

  it('datos de venta: eco agotado sobre datos distintos avisa', async () => {
    await abrir(conVenta({ datosVenta: null }), 'datos-venta');
    eco(conVenta({ datosVenta: null }), false);
    await fireEvent.changeText(screen.getByTestId('facturacion-paso-datos-venta-fecha-dia'), '09');
    await fireEvent.changeText(screen.getByTestId('facturacion-paso-datos-venta-fecha-mes'), '12');
    await fireEvent.changeText(screen.getByTestId('facturacion-paso-datos-venta-fecha-anio'), '2026');
    await tocar('datos-venta-condicion-venta-opcion-contado');
    await tocar('datos-venta-continuar');
    expect(await screen.findByText('Todavía no vemos el cambio. Probá de nuevo.')).toBeTruthy();
  });

  it('datos de venta sin cambiar nada desde el Resumen vuelve al Resumen', async () => {
    await editarDesdeElResumen({ ...enResumen(), datosVenta: venta }, 'datos-venta');
    eco({ ...enResumen(), datosVenta: venta }, false);
    await tocar('datos-venta-continuar');
    expect(await screen.findByTestId('facturacion-paso-resumen')).toBeTruthy();
  });

  it('si el cambio no se ve, la edición no vuelve al Resumen', async () => {
    await editarDesdeElResumen(enResumen(), 'cliente');
    eco(enResumen(), false);
    await fireEvent.changeText(screen.getByTestId('facturacion-paso-cliente-nombre-input'), 'Ana');
    await tocar('cliente-continuar');
    expect(await screen.findByText('Todavía no vemos el cambio. Probá de nuevo.')).toBeTruthy();
    expect(screen.queryByTestId('facturacion-paso-resumen')).toBeNull();
  });

  it('si el servidor no tomó el dato, la edición queda abierta y dice por qué', async () => {
    await editarDesdeElResumen({ ...enResumen(), datosVenta: venta }, 'datos-venta');
    eco({ ...enResumen(), datosVenta: venta, motivo: 'datos de venta inválidos: fecha', motivoCodigo: 'datos_venta_invalidos' });
    await tocar('datos-venta-continuar');
    expect(await screen.findByText('datos de venta inválidos: fecha')).toBeTruthy();
    expect(screen.queryByTestId('facturacion-paso-resumen')).toBeNull();
  });

  it('consumidor final: lo que el servidor rellena no cuenta como cambio', async () => {
    const relleno = { condicionIva: 5, tipoDoc: 99, nroDoc: '0', nombre: 'Consumidor Final', domicilio: '-' };
    await editarDesdeElResumen({ ...enResumen(), receptor: relleno }, 'cliente');
    eco({ ...enResumen(), receptor: relleno }, false);
    await fireEvent.changeText(screen.getByTestId('facturacion-paso-cliente-nombre-input'), '');
    await tocar('cliente-continuar');
    expect(await screen.findByTestId('facturacion-paso-resumen')).toBeTruthy();
  });

  it('cancelar aceptado y sin poder releer: no afirma que no se canceló', async () => {
    await abrir(enResumen(), 'resumen');
    jest.mocked(estadoFactura).mockRejectedValue(new ApiError(404, 'no está'));
    await tocar('resumen-cancelar');
    expect(await screen.findByText('No pudimos confirmar si se canceló. Probá de nuevo.')).toBeTruthy();
  });

  it('cancelar con 409 y la factura ya emitida: muestra el comprobante', async () => {
    await abrir(enResumen(), 'resumen');
    jest.mocked(cancelarFactura).mockRejectedValue(new ApiError(409, 'ya se emitió'));
    jest.mocked(estadoFactura).mockResolvedValue(estadoMock({ estado: 'emitida', resultado: { ok: true, duplicado: false, cae: '86294776469171', caeVto: '2026-12-31', nro: 8, tipoCbte: 11, puntoVenta: 6, id: null, alertaDobleEmision: false } }));
    await tocar('resumen-cancelar');
    expect(await screen.findByTestId('facturacion-comprobante-cae')).toBeTruthy();
    expect(screen.queryByText('No pudimos cancelarla. Probá de nuevo.')).toBeNull();
  });

  it('tocar un campo de fecha pide su lugar, para que el teclado no vuelva al aviso', async () => {
    await abrir(conVenta(), 'datos-venta');
    for (const parte of ['dia', 'mes', 'anio']) {
      mockRevelar.mockClear();
      await fireEvent(screen.getByTestId(`facturacion-paso-datos-venta-fecha-${parte}`), 'focus');
      expect(mockRevelar).toHaveBeenCalledTimes(1);
    }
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

  const mockLeer = jest.mocked(estadoFactura);
  const avanzar = (ms = 0) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
  /** Lo que el servidor tiene en sus listas; `salioLaFactura` la suma. */
  let emitida = false;
  const salioLaFactura = () => {
    emitida = true;
  };
  const tocar = async (id: string) => {
    await act(async () => {
      fireEvent.press(screen.getByTestId(id));
    });
    await avanzar();
  };
  const emitir = async () => {
    await montar({ facturaIdInicial: 'presu-12' });
    await avanzar();
    await avanzar();
    await tocar('facturacion-paso-resumen-confirmar');
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    emitida = false;
    jest.mocked(almacenClave.leer).mockReset().mockResolvedValue(null);
    jest.mocked(estadoAfip).mockResolvedValue(estadoAfipMock({ cuit: CUIT_E }));
    jest.mocked(esperarEstadoEstable).mockResolvedValue({ convergio: true, estado: enResumen() });
    jest.mocked(confirmarConTokenFresco).mockReset().mockImplementation(seMando({ emitida: true }));
    mockLeer.mockReset().mockResolvedValue(estadoMock({ estado: 'emitiendo' }));
    jest.mocked(listarComprobantes).mockReset().mockImplementation(async () => ({
      status: 'ok',
      comprobantes: emitida
        ? [{
            cuit: CUIT_E, tipoCbte: 11, puntoVenta: 6, nro: 18, cae: '74123456789012', caeVto: '2026-10-01',
            fechaEmision: '2026-07-21T00:00:00Z', total: '30000.00', estado: 'emitida', pdfUrl: null,
            cbteAsocNro: null, driveFileId: null, driveLink: null, receptorNombre: null, docTipo: null, docNro: null,
          }]
        : [],
    }));
    jest.mocked(listarImpagos).mockReset().mockImplementation(async () => ({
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
    jest.useRealTimers();
  });

  it('relee al salir y otra vez al terminar, y después no pregunta más', async () => {
    await emitir();
    await avanzar(1500);
    // Emitiendo, las listas no están.
    expect(listarComprobantes).not.toHaveBeenCalled();

    salioLaFactura();
    mockLeer.mockResolvedValue(conCae('entregada', false));
    await avanzar(1500);
    // Una al volver a montarse la lista y otra al salir la factura.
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
    jest.mocked(esperarEstadoEstable).mockResolvedValue({
      convergio: true,
      estado: estadoMock({ estado: 'rechazada', terminado: true, motivo: 'sin_certificado_afip' }),
    });
    await montar({ facturaIdInicial: 'presu-12' });
    await avanzar(10000);
    expect(mockLeer).not.toHaveBeenCalled();
  });
});

/** `BackHandler` simulado: manda el último que se registró, como en Android. */
function simularAtras() {
  let manejadores: Parameters<typeof BackHandler.addEventListener>[1][] = [];
  beforeEach(() => {
    manejadores = [];
    jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_evento, fn) => {
      manejadores.push(fn);
      return { remove: () => { manejadores = manejadores.filter((m) => m !== fn); } };
    });
  });
  afterEach(() => jest.mocked(BackHandler.addEventListener).mockRestore());
  /** `false` = nadie lo tomó: sale de la ruta. */
  return async () => {
    let tomado = false;
    await act(async () => { tomado = manejadores.at(-1)?.({} as never) === true; });
    return tomado;
  };
}

describe('E1.110 · «atrás» cierra el detalle del comprobante, no Facturación', () => {
  const atras = simularAtras();

  it('(a) cierra el detalle y queda la lista; el segundo «atrás» ya sale', async () => {
    jest.mocked(listarComprobantes).mockReset().mockResolvedValue({ status: 'ok', comprobantes: [comprobanteMock()] });
    jest.mocked(estadoAfip).mockReset().mockResolvedValue(estadoAfipMock());
    jest.mocked(almacenClave.leer).mockReset().mockImplementation(async (clave: string) => (clave === CLAVE_CUIT_AFIP ? CUIT : null));
    await montar();
    await fireEvent.press(await screen.findByTestId('facturacion-mis-comprobantes-detalle-11-6-8'));
    expect(screen.getByTestId('detalle-comprobante')).toBeTruthy();
    expect(await atras()).toBe(true);
    expect(screen.queryByTestId('detalle-comprobante')).toBeNull();
    expect(screen.getByTestId('facturacion-mis-comprobantes-detalle-11-6-8')).toBeTruthy();
    expect(await atras()).toBe(false);
  });
});

describe('PantallaFacturacion (mobile) — ningún botón sin efecto (E1.113)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(almacenClave.leer).mockImplementation(async (clave: string) =>
      clave === CLAVE_CUIT_AFIP ? CUIT : null,
    );
    jest.mocked(almacenClave.guardar).mockResolvedValue(undefined);
    jest.mocked(almacenClave.borrar).mockResolvedValue(undefined);
    jest.mocked(estadoAfip).mockReset().mockResolvedValue(estadoAfipMock());
    jest.mocked(crearFactura).mockReset().mockResolvedValue({ status: 'ok', ok: true, facturaId: 'factura-1' });
    jest.mocked(esperarEstadoEstable).mockReset().mockResolvedValue({ estado: estadoMock(), convergio: true });
    jest.mocked(listarComprobantes).mockReset().mockResolvedValue({ status: 'ok', comprobantes: [] });
    jest.mocked(guardarItem).mockReset();
  });

  async function tocarNueva() {
    await waitFor(() => expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('facturacion-nueva-factura-pill'));
  }

  it('un ítem se corrige desde el resumen: misma clave y sin un ítem de más', async () => {
    const item = { clave: 'c-1', descripcion: 'Cable', cantidad: '1', precioUnitario: '2500.00', subtotal: '2500.00' };
    const estado = estadoMock({ estado: 'esperando_confirmacion', items: [item], total: '2500.00', tokenConfirmacion: 't' });
    jest.mocked(esperarEstadoEstable).mockResolvedValue({ estado, convergio: true });
    jest.mocked(guardarItem).mockResolvedValue({ ...estado, items: [{ ...item, precioUnitario: '3000.00', subtotal: '3000.00' }] });
    await montar({ facturaIdInicial: 'presu-12' });

    await waitFor(() => expect(screen.getByTestId('facturacion-paso-resumen-editar')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('facturacion-paso-resumen-editar'));
    await fireEvent.press(screen.getByTestId('facturacion-paso-resumen-editar-items'));
    await fireEvent.press(screen.getByTestId('facturacion-paso-items-editar-0'));
    await fireEvent.changeText(screen.getByTestId('facturacion-paso-items-precio-unitario-input'), '3000');
    await fireEvent.press(screen.getByTestId('facturacion-paso-items-agregar'));

    await waitFor(() => expect(guardarItem).toHaveBeenCalledTimes(1));
    expect(jest.mocked(guardarItem).mock.calls[0]![1]).toMatchObject({ clave: 'c-1', precioUnitario: '3000' });
    await waitFor(() => expect(screen.queryByTestId('facturacion-paso-items-editar-cancelar')).toBeNull());
    expect(screen.queryByTestId('facturacion-paso-items-fila-1')).toBeNull();
  });

  it.each([null, 'condicion_iva_no_soportada' as const])(
    'cuenta bloqueada (motivo %s): no está «Nueva factura» y sí las listas',
    async (motivo) => {
      jest.mocked(estadoAfip).mockResolvedValue(estadoAfipMock({ cuit: CUIT, puedeFacturar: false, motivoNoPuedeFacturar: motivo }));
      await montar();
      await waitFor(() => expect(screen.getByTestId('facturacion-me-deben')).toBeTruthy());
      expect(screen.queryByTestId('facturacion-nueva-factura-pill')).toBeNull();
    },
  );

  it('falló crear el borrador: «Nueva factura» vuelve a intentar, con la misma clave', async () => {
    jest.mocked(crearFactura).mockResolvedValueOnce({ status: 'no_disponible' });
    await montar();
    await tocarNueva();
    await waitFor(() => expect(screen.getByTestId('facturacion-error-borrador')).toBeTruthy());

    await tocarNueva();

    await waitFor(() => expect(screen.getByTestId('facturacion-paso-datos-venta')).toBeTruthy());
    expect(crearFactura).toHaveBeenCalledTimes(2);
    expect(jest.mocked(crearFactura).mock.calls[1]![1]).toBe(jest.mocked(crearFactura).mock.calls[0]![1]);
  });

  it('mientras se crea el borrador no está «Nueva factura»: no hay cómo mandar un pedido de más', async () => {
    jest.mocked(crearFactura).mockReturnValue(new Promise(() => {}));
    await montar();
    await tocarNueva();
    await waitFor(() => expect(crearFactura).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('facturacion-nueva-factura-pill')).toBeNull();
    await act(async () => {});
    expect(crearFactura).toHaveBeenCalledTimes(1);
  });
});

describe('PantallaFacturacion — «Te deben» abre la factura (E1.127)', () => {
  const FILA = 'facturacion-me-deben-abrir-99';
  const OTRA = 'facturacion-mis-comprobantes-detalle-11-6-8';
  const comprobante = (id: number, nro: number) => ({
    id, cuit: '20111111112', tipoCbte: 11, puntoVenta: 6, nro, cae: '86294776469171', caeVto: '2026-08-01',
    fechaEmision: '2026-07-21', total: '1000.00', estado: 'emitida', pdfUrl: null, cbteAsocNro: null,
    driveFileId: null, driveLink: null, receptorNombre: null, docTipo: null, docNro: null,
  });
  let cobrada = false;
  let llegar!: () => Promise<void>;
  const tocar = (id: string) => act(async () => void (await fireEvent.press(screen.getByTestId(id))));
  const detalle = () => screen.queryByTestId('detalle-comprobante');

  beforeEach(() => {
    jest.clearAllMocks();
    cobrada = false;
    jest.mocked(almacenClave.leer).mockReset().mockImplementation(async (c: string) => (c === CLAVE_CUIT_AFIP ? CUIT : null));
    jest.mocked(estadoAfip).mockReset().mockResolvedValue(estadoAfipMock());
    jest.mocked(crearFactura).mockReset().mockReturnValue(new Promise(() => {}));
    jest.mocked(listarComprobantes).mockReset().mockResolvedValue({ status: 'ok', comprobantes: [comprobante(8, 8)] });
    jest.mocked(listarImpagos).mockReset().mockImplementation(async () => ({
      status: 'ok',
      totalAdeudado: cobrada ? '0.00' : '1000.00',
      comprobantes: cobrada ? [] : [{
        id: 99, nro: 18, receptorNombre: null, fechaEmision: '2026-07-21', total: '1000.00',
        cobrado: '0.00', saldo: '1000.00', estadoCobro: 'impaga', dias: 0,
      }],
    }) as never);
    jest.mocked(obtenerComprobante).mockReset().mockImplementation(
      () => new Promise((si) => {
        llegar = () => act(async () => si({ status: 'ok', comprobante: comprobante(99, 18) }));
      }),
    );
    jest.mocked(listarCobros).mockReset().mockImplementation(async () => ({
      status: 'ok',
      cobros: cobrada ? [{ id: 1, monto: '1000.00', fecha: '2026-12-26', medio: 'transferencia' } as never] : [],
      comprobante: { id: 99, total: '1000.00', saldo: cobrada ? '0.00' : '1000.00', estadoCobro: cobrada ? 'cobrada' : 'impaga' } as never,
    }));
    jest.mocked(registrarCobro).mockReset().mockImplementation(async () => {
      cobrada = true;
      return { status: 'ok', cobro: null, comprobante: null } as never;
    });
  });

  async function pedir() {
    const vista = await montar();
    await waitFor(() => expect(screen.getByTestId(FILA)).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId(OTRA)).toBeTruthy());
    await tocar(FILA);
    return vista;
  }

  it('abre esa factura; cobrada desde ahí, se va de «Te deben» y «Mis comprobantes» se relee', async () => {
    await pedir();
    await llegar();
    expect(screen.getByTestId('detalle-comprobante-numero')).toHaveTextContent('0006-00000018');
    const antes = jest.mocked(listarComprobantes).mock.calls.length;
    await waitFor(() => expect(screen.getByTestId('detalle-comprobante-cobro-marcar')).toBeTruthy());
    await tocar('detalle-comprobante-cobro-marcar');
    await waitFor(() => expect(screen.queryByTestId(FILA)).toBeNull());
    expect(jest.mocked(listarComprobantes).mock.calls.length).toBeGreaterThan(antes);
    expect(screen.getByText(/26 dic 2026/)).toBeTruthy();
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
    await vista.unmount();
    await llegar();
    expect(detalle()).toBeNull();
  });

  it.each(['antes de que conteste el dictado', 'tocada con el dictado en curso'])(
    'dictar una factura: la fila %s no abre nada encima',
    async (cuando) => {
      let contestar!: () => Promise<void>;
      const dictar = () =>
        new Promise((si) => {
          contestar = () => act(async () => si({ facturaId: 'factura-dictada' }));
        });
      mockUseDictado.mockReturnValue({ ocupado: false, pregunta: null, aviso: null, dictar });
      jest.mocked(esperarEstadoEstable).mockReset().mockResolvedValue({ convergio: true, estado: estadoMock() });
      const escribir = async () => {
        await act(async () => void (await fireEvent.changeText(screen.getByTestId('chat-composer'), 'facturale a Juan')));
        await tocar('chat-enviar');
      };
      await montar();
      await waitFor(() => expect(screen.getByTestId(FILA)).toBeTruthy());
      if (cuando === 'antes de que conteste el dictado') {
        await tocar(FILA);
        await escribir();
        await llegar();
        expect(detalle()).toBeNull();
        await contestar();
      } else {
        await escribir();
        await tocar(FILA);
        await contestar();
        await llegar();
      }
      expect(detalle()).toBeNull();
      mockUseDictado.mockReset();
    },
  );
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
    jest.clearAllMocks();
    anulada = false;
    jest.mocked(estadoAfip).mockReset().mockResolvedValue(estadoAfipMock({ cuit: FACTURA.cuit }));
    jest.mocked(leerPortada).mockReset().mockResolvedValue({ status: 'no_disponible' } as never);
    jest.mocked(listarComprobantes).mockReset().mockImplementation(async () => ({
      status: 'ok', comprobantes: [{ ...FACTURA, estado: anulada ? 'anulada' : 'emitida' }],
    }) as never);
    jest.mocked(listarImpagos).mockReset().mockImplementation(async () => ({
      status: 'ok',
      totalAdeudado: anulada ? '0.00' : '1000.00',
      comprobantes: anulada ? [] : [{
        id: 99, nro: 8, receptorNombre: null, fechaEmision: '2026-07-21', total: '1000.00',
        cobrado: '0.00', saldo: '1000.00', estadoCobro: 'impaga', dias: 0,
      }],
    }) as never);
    // Hay una anulación esperando el «Confirmar».
    jest.mocked(estadoAnulacion).mockReset().mockResolvedValue(paso('esperando_confirmacion'));
    jest.mocked(confirmarAnulacion).mockReset().mockResolvedValue({ ok: true } as never);
  });
  // El mock no se resetea entre bloques: sin esto, el estado de la anulación se filtra.
  afterEach(() => void jest.mocked(estadoAnulacion).mockReset());

  const abrirPanel = async () => {
    await montar();
    await screen.findByTestId('facturacion-me-deben-fila-99');
    await fireEvent.press(await screen.findByTestId('facturacion-mis-comprobantes-anular-11-6-8'));
    await screen.findByTestId(`${PANEL}-confirmar`);
  };

  it('apenas se anula, «Te deben» y «Facturado este mes» se releen, sin tocar «Listo»', async () => {
    await abrirPanel();
    const portadas = jest.mocked(leerPortada).mock.calls.length;
    jest.mocked(estadoAnulacion).mockImplementation(async () => {
      anulada = true;
      return paso('anulada');
    });
    await fireEvent.press(screen.getByTestId(`${PANEL}-confirmar`));

    await screen.findByTestId(`${PANEL}-resultado`);
    await waitFor(() => expect(screen.queryByTestId('facturacion-me-deben-fila-99')).toBeNull());
    expect(leerPortada).toHaveBeenCalledTimes(portadas + 1);
    // El resultado sigue a la vista: releer no cierra el panel.
    expect(screen.getByTestId(`${PANEL}-resultado`)).toBeTruthy();
  });

  it('al cerrar el panel también las relee: ve la anulación que el servidor ya terminó', async () => {
    await abrirPanel();
    anulada = true;
    await fireEvent.press(screen.getByTestId(`${PANEL}-salir`));
    await waitFor(() => expect(screen.queryByTestId('facturacion-me-deben-fila-99')).toBeNull());
  });

  it('control negativo: si la anulación falla, la deuda queda', async () => {
    await abrirPanel();
    jest.mocked(estadoAnulacion).mockResolvedValue(paso('fallida'));
    await fireEvent.press(screen.getByTestId(`${PANEL}-confirmar`));
    await screen.findByTestId(`${PANEL}-resultado`);
    expect(screen.getByTestId('facturacion-me-deben-fila-99')).toBeTruthy();
    expect(listarImpagos).toHaveBeenCalledTimes(1);
  });
});
