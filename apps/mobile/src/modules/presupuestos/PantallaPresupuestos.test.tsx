import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert, BackHandler } from 'react-native';
import { Gesture } from 'react-native-gesture-handler';

/**
 * Partial mock de `@copiloto/core`: sólo las funciones de red. `ApiError` y los formateadores se
 * conservan REALES — el componente hace `e instanceof ApiError`, y una clase falsa declarada acá
 * rompe ese chequeo (la factory corre antes de que la `class` salga de su zona muerta temporal).
 */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    listarPresupuestos: jest.fn(),
    obtenerPresupuesto: jest.fn(),
    crearPresupuesto: jest.fn(),
    facturarPresupuesto: jest.fn(),
    cambiarEstadoPresupuesto: jest.fn(),
    transcribir: jest.fn(),
  };
});

// Dictado por chat (contrato 2026-10-13): el hook tiene su propio test (`voz/useDictadoPorFuncion.test`).
// Acá se reemplaza para ejercitar lo que la PANTALLA hace con su resultado. Sin override devuelve `null`
// (texto crudo, como antes del contrato) para no pegar a la red desde un test que no la mockeó.
const mockUseDictado = jest.fn();
jest.mock('../voz/useDictadoPorFuncion', () => {
  const actual = jest.requireActual('../voz/useDictadoPorFuncion');
  return {
    ...actual,
    useDictadoPorFuncion: (...args: unknown[]) => {
      const sobreescrito = mockUseDictado(...args);
      // Sin override, el dictado «no responde» (`null` = texto crudo, como antes de este contrato): el
      // hook real pegaría a la red desde un test que no la mockeó.
      return sobreescrito !== undefined ? sobreescrito : { ocupado: false, aviso: null, dictar: async () => null };
    },
  };
});

// BL-J7/K-10 — mismo arnés que `modules/voz/MicFuncion.test.tsx`: `MicFuncion` (mobile) envuelve
// `BotonVoz`/`useVozComando`, no `MediaRecorder` como en web.
jest.mock('expo-file-system/legacy', () => ({
  deleteAsync: jest.fn().mockResolvedValue(undefined),
}));

const mockVoz = {
  fase: 'inactivo' as 'inactivo' | 'grabando' | 'pausado' | 'listo',
  niveles: [] as number[],
  iniciar: jest.fn().mockResolvedValue(true),
  pausar: jest.fn(),
  reanudar: jest.fn(),
  detener: jest.fn().mockResolvedValue(undefined),
  descartar: jest.fn().mockResolvedValue(undefined),
  tomar: jest.fn(),
};
jest.mock('../chat/useVozComando', () => ({ useVozComando: () => mockVoz }));

import {
  ApiError,
  cambiarEstadoPresupuesto,
  crearPresupuesto,
  facturarPresupuesto,
  listarPresupuestos,
  obtenerPresupuesto,
  transcribir,
  type Presupuesto,
} from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { PantallaPresupuestos } from './PantallaPresupuestos';

const mockListar = listarPresupuestos as jest.MockedFunction<typeof listarPresupuestos>;
const mockObtener = obtenerPresupuesto as jest.MockedFunction<typeof obtenerPresupuesto>;
const mockCrear = crearPresupuesto as jest.MockedFunction<typeof crearPresupuesto>;
const mockFacturar = facturarPresupuesto as jest.MockedFunction<typeof facturarPresupuesto>;
const mockTranscribir = transcribir as jest.MockedFunction<typeof transcribir>;

/** Dispara el ciclo completo del gesto de `BotonVoz` (apretar `MIN_HOLD_MS` y soltar) — mismo
 * mecanismo que `modules/voz/MicFuncion.test.tsx` (mobile). `espiaPan` tiene que estar activo DESDE
 * ANTES del `render`: el recognizer se crea al montar `MicFuncion`, que vive en el listado. */
async function dictar(espiaPan: ReturnType<typeof jest.spyOn>) {
  const recognizer = espiaPan.mock.results[espiaPan.mock.results.length - 1]?.value as {
    handlers: { onBegin?: (e: unknown) => void; onFinalize?: (e: unknown, exito: boolean) => void };
  };
  // `BotonVoz` arranca la grabación al cumplirse DURACION_MINIMA_MS de mantener (temporizador).
  jest.useFakeTimers();
  await act(async () => {
    recognizer.handlers.onBegin?.({});
  });
  await act(async () => {
    jest.advanceTimersByTime(1100);
  });
  jest.useRealTimers();
  await act(async () => {
    recognizer.handlers.onFinalize?.({}, true);
  });
}

function presupuesto(over: Partial<Presupuesto> = {}): Presupuesto {
  return {
    id: 12,
    numero: 8,
    fecha: '2026-07-21T22:14:03.120Z',
    concepto: 'Instalación eléctrica',
    receptor: {
      nombre: 'Juan Pérez',
      docTipo: 96,
      docNro: '20123456',
      condicionIva: 5,
      domicilio: '',
      contacto: 'juan@mail.com',
    },
    items: [],
    cantidadItems: 2,
    total: '45000.00',
    moneda: 'ARS',
    docLink: 'https://docs.google.com/document/d/1HsL/edit',
    docId: '1HsL',
    sheetFila: null,
    reemplazaA: null,
    reemplazadoPor: null,
    facturaId: null,
    facturado: false,
    // 🔴 `null`, no `'pendiente'`: el backend del hito 3 todavía no manda estos campos, y el fixture
    // tiene que reflejar ESO. Poner 'pendiente' acá afirmaría un estado que nadie marcó — que es
    // justo la mezcla que arruina la tasa de conversión (no-marcado ≠ rechazado).
    estado: null,
    estadoActualizadoEn: null,
    sinRespuesta: null,
    ...over,
  };
}

const onFacturar = jest.fn();

/** Qué contenido declara la pantalla en cada dibujo: `ScrollFormulario` vuelve arriba cuando cambia. */
const mockContenidos: Array<string | undefined> = [];
jest.mock('../../theme/glass/campos/ScrollFormulario', () => {
  const real = jest.requireActual('../../theme/glass/campos/ScrollFormulario');
  return {
    ...real,
    ScrollFormulario: (props: { contenidoVisible?: string }) => {
      mockContenidos.push(props.contenidoVisible);
      return real.ScrollFormulario(props);
    },
  };
});

/**
 * 🔴 **`async` + `await`, y no es opcional.** Con RNTL 14 + React 19 `render()` devuelve una
 * **promesa** (está documentado en `jest.config.js`). Sin el await, el árbol queda a medio construir
 * y los `fireEvent.changeText` se pierden en silencio: el campo sigue vacío, el botón sigue
 * deshabilitado, y el fallo se lee como "el formulario no valida" en vez de "el render no terminó".
 * Costó una sonda descubrirlo — el error que jest tira (`render function has not been called`) no
 * menciona el await por ningún lado.
 */
async function montar() {
  return render(
    <ThemeProvider>
      <PantallaPresupuestos onFacturar={onFacturar} />
    </ThemeProvider>,
  );
}

/**
 * 🔴 **El `changeText` va envuelto en `act`, y sin eso NO llega.**
 *
 * El formulario se monta *después* del render inicial (al tocar "Nuevo presupuesto"), y ahí el
 * `fireEvent` suelto no alcanza a flushear el re-render: el campo queda vacío, el botón deshabilitado
 * y el fallo se lee como "el formulario no valida" en vez de "el evento no se aplicó". Medido con una
 * sonda: mismo evento sin `act` deja `value: ""`, con `act` deja `"Instalación"`.
 */
async function escribir(campo: string, texto: string) {
  await act(async () => {
    fireEvent.changeText(screen.getByTestId(`formulario-presupuesto-${campo}-input`), texto);
  });
}

/** Los tres campos que el backend exige, y nada más. */
async function completarMinimo() {
  await escribir('concepto', 'Instalación');
  await escribir('nombre', 'Juan Pérez');
  await escribir('item-0-descripcion', 'Mano de obra');
}

async function abrirFormularioNuevo() {
  await waitFor(() => expect(screen.getByTestId('presupuestos-nuevo')).toBeTruthy());
  fireEvent.press(screen.getByTestId('presupuestos-nuevo'));
  await waitFor(() => expect(screen.getByTestId('formulario-presupuesto')).toBeTruthy());
}

describe('PantallaPresupuestos', () => {
  beforeEach(() => {
    onFacturar.mockReset();
    mockListar.mockReset();
    mockObtener.mockReset();
    mockCrear.mockReset();
    mockFacturar.mockReset();
    mockListar.mockResolvedValue({ status: 'ok', presupuestos: [presupuesto()] });
    mockObtener.mockResolvedValue({ status: 'ok', presupuesto: presupuesto({ items: [] }) });
  });

  it('lista los presupuestos con su resumen derivado', async () => {
    await montar();

    await waitFor(() => expect(screen.getByTestId('presupuesto-card-12')).toBeTruthy());
    expect(screen.getByTestId('presupuesto-card-12-encabezado')).toHaveTextContent('Juan Pérez');
    // El total se formatea desde el STRING, sin pasar por `Number`.
    expect(screen.getByTestId('presupuesto-card-12-total')).toHaveTextContent('$45.000,00');
    expect(screen.getByTestId('presupuesto-card-12-detalle')).toHaveTextContent('2 ítems', { exact: false });
  });

  it('`presu`: el resumen «Esperando respuesta» suma los pendientes y cuenta sin contestar / aceptados', async () => {
    mockListar.mockResolvedValue({
      status: 'ok',
      presupuestos: [
        presupuesto({ id: 1, estado: 'pendiente', total: '200000.00', sinRespuesta: true }),
        presupuesto({ id: 2, estado: 'pendiente', total: '125000.00', sinRespuesta: false }),
        presupuesto({ id: 3, estado: 'aprobado', total: '45000.00' }),
      ],
    });
    await montar();

    await waitFor(() => expect(screen.getByTestId('presupuestos-resumen')).toBeTruthy());
    expect(screen.getByTestId('presupuestos-resumen-rotulo')).toHaveTextContent('Esperando respuesta');
    expect(screen.getByTestId('presupuestos-resumen-cifra')).toHaveTextContent('$325.000,00');
    expect(screen.getByTestId('presupuestos-resumen-chip')).toHaveTextContent('1 sin contestar · 1 aceptado');
  });

  describe('SM-D2 (3): el resumen no se deriva de una página truncada', () => {
    /** El backend de verdad: respeta `limit`, lo clampa a 200 y, sin él, devuelve 50
     * (`apps/copiloto/presupuestos_web.py`: `LIMITE_LISTADO_DEFAULT`/`LIMITE_LISTADO_MAX`). */
    function backendConTotal(total: number) {
      const todos = Array.from({ length: total }, (_, i) =>
        presupuesto({ id: i + 1, numero: i + 1, estado: 'pendiente', total: '1000.00', sinRespuesta: false }),
      );
      mockListar.mockImplementation(async (params) => ({
        status: 'ok',
        presupuestos: todos.slice(0, Math.max(1, Math.min(params?.limit ?? 50, 200))),
        total: todos.length,
      }));
    }

    it('🔴 con 60 pendientes la cifra es la de LOS 60, no la de los 50 que corta el default', async () => {
      backendConTotal(60);
      await montar();

      await waitFor(() => expect(screen.getByTestId('presupuestos-resumen')).toBeTruthy());
      expect(screen.getByTestId('presupuestos-resumen-cifra')).toHaveTextContent('$60.000,00');
      expect(screen.queryByTestId('presupuestos-resumen-aviso')).toBeNull();
    });

    it('🔴 si la página llegó al TOPE del backend (más de 200), la cifra se declara parcial', async () => {
      backendConTotal(250);
      await montar();

      await waitFor(() => expect(screen.getByTestId('presupuestos-resumen-aviso')).toBeTruthy());
      expect(screen.getByTestId('presupuestos-resumen-aviso')).toHaveTextContent('200', { exact: false });
    });

    it('control de no-regresión: la pantalla PIDE el tope — sin `limit` el listado se corta en 50 en silencio', async () => {
      backendConTotal(10);
      await montar();
      await waitFor(() => expect(screen.getByTestId('presupuestos-resumen')).toBeTruthy());

      expect(mockListar.mock.calls[0]?.[0]?.limit).toBe(200);
    });
  });

  it('🔴 `presu`: si el backend no manda `estado` NO hay resumen (no se afirma «$0 esperando»)', async () => {
    mockListar.mockResolvedValue({ status: 'ok', presupuestos: [presupuesto({ id: 1 })] });
    await montar();

    await waitFor(() => expect(screen.getByTestId('presupuesto-card-1')).toBeTruthy());
    expect(screen.queryByTestId('presupuestos-resumen')).toBeNull();
  });

  it('una lista vacía no es un error: invita a crear uno', async () => {
    mockListar.mockResolvedValue({ status: 'ok', presupuestos: [] });

    await montar();

    await waitFor(() => expect(screen.getByTestId('presupuestos-vacio')).toBeTruthy());
    expect(screen.queryByTestId('presupuestos-error')).toBeNull();
  });

  it('cuando el endpoint no está desplegado lo dice, sin ofrecer reintentar', async () => {
    mockListar.mockResolvedValue({ status: 'no_disponible' });

    await montar();

    await waitFor(() => expect(screen.getByTestId('presupuestos-no-disponible')).toBeTruthy());
  });

  /**
   * 🔴 El badge sale de `facturado`, NUNCA de `facturaId != null`. Un borrador cancelado deja
   * `facturaId` puesto y `facturado: false`; derivarlo del id marcaría como facturado un presupuesto
   * cuya factura nunca se emitió. Este test es rojo si alguien "simplifica" a `facturaId != null`.
   */
  it('un borrador CANCELADO (facturaId puesto, facturado false) NO muestra el badge', async () => {
    mockListar.mockResolvedValue({
      status: 'ok',
      presupuestos: [presupuesto({ facturaId: 'afip-factura-cancelada', facturado: false })],
    });

    await montar();

    await waitFor(() => expect(screen.getByTestId('presupuesto-card-12')).toBeTruthy());
    expect(screen.queryByTestId('presupuesto-card-12-badge-facturado')).toBeNull();
  });

  it('con facturado:true sí muestra el badge', async () => {
    mockListar.mockResolvedValue({
      status: 'ok',
      presupuestos: [presupuesto({ facturaId: 'afip-factura-abc', facturado: true })],
    });

    await montar();

    await waitFor(() => expect(screen.getByTestId('presupuesto-card-12-badge-facturado')).toBeTruthy());
  });

  /**
   * 🔴 La lección de "Mis comprobantes": la lista cargaba al montar y nada más, y el operador vio
   * hasta la N° 15 mientras la 18 ya existía. El tirón es el ÚNICO disparador que cubre lo que
   * cambió AFUERA de esta pantalla (el copiloto creando un presupuesto por chat, otro dispositivo).
   */
  it('el tirón vuelve a preguntar', async () => {
    await montar();
    await waitFor(() => expect(mockListar).toHaveBeenCalledTimes(1));

    // ⚠️ Lo que este test NO prueba: que el gesto llegue. Dispara el `onRefresh` por la prop porque
    // el `RefreshControl` no renderiza un nodo tocable en jsdom — el tirón real es de device.
    // Mismo patrón (y misma limitación declarada) que el de "Mis comprobantes".
    const refresco = screen.getByTestId('presupuestos-lista').props.refreshControl;
    expect(refresco.props.refreshing).toBe(false);
    await act(async () => {
      await refresco.props.onRefresh();
    });

    await waitFor(() => expect(mockListar).toHaveBeenCalledTimes(2));
  });

  it('el historial se pide al backend, no se filtra en el cliente', async () => {
    // Filtrar acá con `reemplazadoPor` sería correcto sólo si toda la cadena entrara en la página
    // pedida: una respuesta que a veces acierta.
    await montar();
    await waitFor(() => expect(screen.getByTestId('presupuestos-toggle-historial')).toBeTruthy());

    fireEvent.press(screen.getByTestId('presupuestos-toggle-historial'));

    await waitFor(() => expect(mockListar).toHaveBeenCalledWith({ limit: 200, incluirReemplazados: true }));
  });

  describe('el detalle', () => {
    it('se abre al tocar la card y pide los ítems, que el listado no trae', async () => {
      mockObtener.mockResolvedValue({
        status: 'ok',
        presupuesto: presupuesto({
          items: [
            { orden: 0, descripcion: 'Mano de obra', cantidad: '1', precioUnitario: '30000.00', codigo: '' },
            { orden: 1, descripcion: 'Materiales', cantidad: '1', precioUnitario: '15000.00', codigo: '' },
          ],
        }),
      });

      await montar();
      await waitFor(() => expect(screen.getByTestId('presupuesto-card-12-abrir')).toBeTruthy());
      fireEvent.press(screen.getByTestId('presupuesto-card-12-abrir'));

      await waitFor(() => expect(screen.getByTestId('detalle-presupuesto')).toBeTruthy());
      await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-item-0')).toBeTruthy());
      expect(mockObtener).toHaveBeenCalledWith(12);
      expect(screen.getByTestId('detalle-presupuesto-total')).toHaveTextContent('$45.000,00');
    });

    it('sin doc_link no muestra el botón de Google Docs y lo explica', async () => {
      // `docLink: null` NO es un error: el presupuesto se crea igual sin Google Docs conectado.
      mockListar.mockResolvedValue({ status: 'ok', presupuestos: [presupuesto({ docLink: null })] });
      mockObtener.mockResolvedValue({ status: 'ok', presupuesto: presupuesto({ docLink: null }) });

      await montar();
      await waitFor(() => expect(screen.getByTestId('presupuesto-card-12-abrir')).toBeTruthy());
      fireEvent.press(screen.getByTestId('presupuesto-card-12-abrir'));

      await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-sin-doc')).toBeTruthy());
      expect(screen.queryByTestId('detalle-presupuesto-ver-doc')).toBeNull();
    });

    it('Facturar deposita en el gate con el id del BORRADOR, no emite', async () => {
      mockFacturar.mockResolvedValue({ status: 'ok', facturaId: 'presu-12', borradorNuevo: true });

      await montar();
      await waitFor(() => expect(screen.getByTestId('presupuesto-card-12-abrir')).toBeTruthy());
      fireEvent.press(screen.getByTestId('presupuesto-card-12-abrir'));
      await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-facturar')).toBeTruthy());

      fireEvent.press(screen.getByTestId('detalle-presupuesto-facturar'));

      await waitFor(() => expect(onFacturar).toHaveBeenCalledWith('presu-12'));
    });

    /**
     * Con un borrador vivo el servidor devuelve ése; si se canceló, venció o se rechazó, abre otro. La app no
     * sabe cuál de las dos pasó, así que pregunta una vez y abre lo que le contestan. Este test es rojo si
     * alguien vuelve a colgar el botón sólo de `facturado`.
     */
    it('con un borrador pendiente el servidor dice cuál sigue, y se abre ése una sola vez', async () => {
      const conBorrador = presupuesto({ facturaId: 'afip-factura-borrador', facturado: false });
      mockListar.mockResolvedValue({ status: 'ok', presupuestos: [conBorrador] });
      mockObtener.mockResolvedValue({ status: 'ok', presupuesto: conBorrador });

      mockFacturar.mockResolvedValue({ status: 'ok', facturaId: 'afip-factura-borrador', borradorNuevo: false });

      await montar();
      await waitFor(() => expect(screen.getByTestId('presupuesto-card-12-abrir')).toBeTruthy());
      fireEvent.press(screen.getByTestId('presupuesto-card-12-abrir'));
      await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-continuar-factura')).toBeTruthy());

      fireEvent.press(screen.getByTestId('detalle-presupuesto-continuar-factura'));

      await waitFor(() => expect(onFacturar.mock.calls).toEqual([['afip-factura-borrador']]));
      expect(mockFacturar.mock.calls).toEqual([[12]]);
      expect(screen.queryByTestId('detalle-presupuesto-facturar')).toBeNull();
    });

    it('sin perfil fiscal manda a Ajustes, no a reintentar', async () => {
      mockFacturar.mockResolvedValue({ status: 'falta_perfil_fiscal' });

      await montar();
      await waitFor(() => expect(screen.getByTestId('presupuesto-card-12-abrir')).toBeTruthy());
      fireEvent.press(screen.getByTestId('presupuesto-card-12-abrir'));
      await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-facturar')).toBeTruthy());

      fireEvent.press(screen.getByTestId('detalle-presupuesto-facturar'));

      await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-falta-perfil')).toBeTruthy());
      expect(onFacturar).not.toHaveBeenCalled();
    });

    it('un presupuesto ya facturado no ofrece Facturar de nuevo', async () => {
      mockListar.mockResolvedValue({ status: 'ok', presupuestos: [presupuesto({ facturado: true })] });
      mockObtener.mockResolvedValue({ status: 'ok', presupuesto: presupuesto({ facturado: true }) });

      await montar();
      await waitFor(() => expect(screen.getByTestId('presupuesto-card-12-abrir')).toBeTruthy());
      fireEvent.press(screen.getByTestId('presupuesto-card-12-abrir'));

      await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-facturado')).toBeTruthy());
      expect(screen.queryByTestId('detalle-presupuesto-facturar')).toBeNull();
    });

    it('un presupuesto reemplazado lo dice — si no, se ve idéntico a uno vigente', async () => {
      mockListar.mockResolvedValue({ status: 'ok', presupuestos: [presupuesto({ reemplazadoPor: 15 })] });
      mockObtener.mockResolvedValue({ status: 'ok', presupuesto: presupuesto({ reemplazadoPor: 15 }) });

      await montar();
      await waitFor(() => expect(screen.getByTestId('presupuesto-card-12-abrir')).toBeTruthy());
      fireEvent.press(screen.getByTestId('presupuesto-card-12-abrir'));

      await waitFor(() =>
        expect(screen.getByTestId('detalle-presupuesto-reemplazado-por')).toHaveTextContent(
          'Este presupuesto fue reemplazado por otro más nuevo. Ya no es el vigente.',
        ),
      );
    });
  });

  describe('el alta', () => {
    it('crea con lo mínimo que el backend exige, y nada más', async () => {
      mockCrear.mockResolvedValue({ status: 'ok', presupuesto: presupuesto({ id: 13, numero: 9 }) });

      await montar();
      await abrirFormularioNuevo();
      await completarMinimo();
      await escribir('item-0-precio', '30000');

      fireEvent.press(screen.getByTestId('formulario-presupuesto-guardar'));

      await waitFor(() => expect(mockCrear).toHaveBeenCalled());
      const enviado = mockCrear.mock.calls[0][0];
      // 🔴 El total NO viaja: lo calcula el backend. Mandarlo sería una segunda aritmética del dinero.
      expect(enviado).not.toHaveProperty('total');
      expect(enviado.items).toEqual([
        { descripcion: 'Mano de obra', cantidad: '1', precioUnitario: '30000' },
      ]);
    });

    it('acepta la coma decimal del teclado argentino sin pasar por float', async () => {
      mockCrear.mockResolvedValue({ status: 'ok', presupuesto: presupuesto() });

      await montar();
      await abrirFormularioNuevo();
      await completarMinimo();
      await escribir('item-0-precio', '30000,50');

      fireEvent.press(screen.getByTestId('formulario-presupuesto-guardar'));

      await waitFor(() => expect(mockCrear).toHaveBeenCalled());
      // `"30000,50"` no es un decimal válido para el backend; el string sale string, no `Number`.
      expect(mockCrear.mock.calls[0][0].items[0].precioUnitario).toBe('30000.50');
    });

    /**
     * 🔴 No exigir MÁS que el backend. Un `puedeGuardar` que pide de más traba el caso legítimo Y
     * esconde desacuerdos entre las dos capas: el formulario nunca llega a mandar el body que el
     * backend rechazaría, así que la divergencia no da síntoma hasta que alguien pega por HTTP.
     */
    it('no exige contacto ni documento: el contrato pide concepto, nombre y ≥1 ítem', async () => {
      mockCrear.mockResolvedValue({ status: 'ok', presupuesto: presupuesto() });

      await montar();
      await abrirFormularioNuevo();
      await completarMinimo();

      fireEvent.press(screen.getByTestId('formulario-presupuesto-guardar'));

      await waitFor(() => expect(mockCrear).toHaveBeenCalled());
    });

    it('K-07: tras guardar con Doc el detalle ofrece «Mandalo por mail»; sin sugerencia no', async () => {
      mockCrear.mockResolvedValue({
        status: 'ok',
        presupuesto: presupuesto({ id: 13, docLink: 'https://docs.google.com/d/13' }),
        sugerencias: { mandarPorMail: { docLink: 'https://docs.google.com/d/13' } },
      });

      await montar();
      await abrirFormularioNuevo();
      await completarMinimo();
      fireEvent.press(screen.getByTestId('formulario-presupuesto-guardar'));

      await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-mandar-por-mail')).toBeTruthy());
    });

    it('K-07: guardar sin sugerencias (sin Doc) no ofrece «Mandalo por mail»', async () => {
      mockCrear.mockResolvedValue({ status: 'ok', presupuesto: presupuesto({ id: 13 }), sugerencias: null });

      await montar();
      await abrirFormularioNuevo();
      await completarMinimo();
      fireEvent.press(screen.getByTestId('formulario-presupuesto-guardar'));

      await waitFor(() => expect(screen.getByTestId('detalle-presupuesto')).toBeTruthy());
      expect(screen.queryByTestId('detalle-presupuesto-mandar-por-mail')).toBeNull();
    });

    it('relee la lista tras crear — el alta puede haber sacado a otro del listado vigente', async () => {
      mockCrear.mockResolvedValue({ status: 'ok', presupuesto: presupuesto({ id: 13 }) });

      await montar();
      await waitFor(() => expect(mockListar).toHaveBeenCalledTimes(1));
      await abrirFormularioNuevo();
      await completarMinimo();
      fireEvent.press(screen.getByTestId('formulario-presupuesto-guardar'));

      // Insertar el objeto devuelto en la lista local dejaría visibles a los DOS: al nuevo y al que
      // reemplazó. La relectura es lo que hace valer el filtro del backend.
      await waitFor(() => expect(mockListar).toHaveBeenCalledTimes(2));
    });

    it('corregir manda reemplazaA y avisa que el número va a cambiar', async () => {
      mockCrear.mockResolvedValue({ status: 'ok', presupuesto: presupuesto({ id: 13, numero: 9 }) });

      await montar();
      await waitFor(() => expect(screen.getByTestId('presupuesto-card-12-abrir')).toBeTruthy());
      fireEvent.press(screen.getByTestId('presupuesto-card-12-abrir'));
      await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-corregir')).toBeEnabled());
      fireEvent.press(screen.getByTestId('detalle-presupuesto-corregir'));

      // Que el número cambie sin aviso sería la clase de sorpresa que hace desconfiar justo donde
      // hay plata: el presupuesto viejo ya puede estar en manos del cliente.
      await waitFor(() => expect(screen.getByTestId('formulario-presupuesto-aviso-correccion')).toBeTruthy());
      await escribir('item-0-descripcion', 'Mano de obra');
      await escribir('item-0-precio', '32000');
      fireEvent.press(screen.getByTestId('formulario-presupuesto-guardar'));

      await waitFor(() => expect(mockCrear).toHaveBeenCalled());
      expect(mockCrear.mock.calls[0][0].reemplazaA).toBe(12);
    });
  });
});

describe('PantallaPresupuestos — BL-J7/K-10 (mic en la fila del rótulo)', () => {
  let espiaPan: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    onFacturar.mockReset();
    mockListar.mockReset();
    mockCrear.mockReset();
    mockListar.mockResolvedValue({ status: 'ok', presupuestos: [] });
    mockVoz.fase = 'inactivo';
    mockVoz.niveles = [];
    mockVoz.iniciar.mockResolvedValue(true);
    mockVoz.detener.mockResolvedValue(undefined);
    mockVoz.descartar.mockResolvedValue(undefined);
    mockVoz.tomar.mockReset();
    mockTranscribir.mockReset();
    // `Gesture.Pan` se espía DESDE ANTES del `render`: `MicFuncion` vive en el listado.
    espiaPan = jest.spyOn(Gesture, 'Pan');
  });

  afterEach(() => {
    espiaPan.mockRestore();
  });

  it('dictado → abre el alta con `concepto` prellenado, y NO guarda nada solo, nunca una corrección (DoD FE2 §4)', async () => {
    mockVoz.tomar.mockReturnValue({ nombre: 'voz.m4a', mime: 'audio/m4a', datos: 'file:///cache/voz.m4a' });
    mockTranscribir.mockResolvedValue({ transcript: 'reforma del local' });

    await montar();
    await waitFor(() => expect(screen.getByTestId('presupuestos-nuevo')).toBeTruthy());

    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('formulario-presupuesto-concepto-input')).toBeTruthy());
    expect(screen.getByTestId('formulario-presupuesto-concepto-input').props.value).toBe('reforma del local');
    expect(screen.queryByTestId('formulario-presupuesto-aviso-correccion')).toBeNull();
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('transcripción vacía NO abre el alta — se queda en el listado con el error del mic', async () => {
    mockVoz.tomar.mockReturnValue({ nombre: 'voz.m4a', mime: 'audio/m4a', datos: 'file:///cache/voz.m4a' });
    mockTranscribir.mockResolvedValue({ transcript: '   ' });

    await montar();
    await waitFor(() => expect(screen.getByTestId('presupuestos-nuevo')).toBeTruthy());

    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('presupuestos-mic-error')).toBeTruthy());
    expect(screen.getByTestId('presupuestos-mic-error')).toHaveTextContent('No se entendió el audio. Probá de nuevo.');
    expect(screen.queryByTestId('formulario-presupuesto-concepto-input')).toBeNull();
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('«Nuevo presupuesto» sigue abriendo el alta EN BLANCO — el mic no le pisa el flujo manual', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('presupuestos-nuevo')).toBeTruthy());

    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuestos-nuevo'));
    });

    await waitFor(() => expect(screen.getByTestId('formulario-presupuesto-concepto-input')).toBeTruthy());
    expect(screen.getByTestId('formulario-presupuesto-concepto-input').props.value).toBeFalsy();
    expect(mockTranscribir).not.toHaveBeenCalled();
  });
});

describe('PantallaPresupuestos — dictado por chat (contrato 2026-10-13)', () => {
  let espiaPan: ReturnType<typeof jest.spyOn>;
  const mockDictar = jest.fn();
  function hook(over: { ocupado?: boolean; aviso?: string | null } = {}) {
    mockUseDictado.mockReturnValue({ ocupado: false, aviso: null, dictar: mockDictar, ...over });
  }

  beforeEach(() => {
    onFacturar.mockReset();
    mockListar.mockReset();
    mockCrear.mockReset();
    mockListar.mockResolvedValue({ status: 'ok', presupuestos: [] });
    mockVoz.fase = 'inactivo';
    mockVoz.niveles = [];
    mockVoz.iniciar.mockResolvedValue(true);
    mockVoz.detener.mockResolvedValue(undefined);
    mockVoz.descartar.mockResolvedValue(undefined);
    mockVoz.tomar.mockReset();
    mockVoz.tomar.mockReturnValue({ nombre: 'voz.m4a', mime: 'audio/m4a', datos: 'file:///cache/voz.m4a' });
    mockTranscribir.mockReset();
    mockTranscribir.mockResolvedValue({ transcript: 'presupuesto para Marta, reforma del baño, 2 canillas a 12 mil' });
    mockDictar.mockReset();
    hook();
    espiaPan = jest.spyOn(Gesture, 'Pan');
  });

  afterEach(() => {
    mockUseDictado.mockReset();
    espiaPan.mockRestore();
  });

  it('la propuesta del motor abre el alta con concepto, receptor e ítems YA extraídos — nunca una corrección', async () => {
    mockDictar.mockResolvedValue({
      concepto: 'Reforma del baño',
      receptor: { nombre: 'Marta Gómez', docTipo: null, docNro: null, contacto: null },
      items: [{ descripcion: 'Canilla', cantidad: '2', precioUnitario: '12000.00' }],
    });

    await montar();
    await waitFor(() => expect(screen.getByTestId('presupuestos-nuevo')).toBeTruthy());
    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('formulario-presupuesto-concepto-input')).toBeTruthy());
    expect(mockUseDictado).toHaveBeenCalledWith('presupuesto');
    expect(mockDictar).toHaveBeenCalledWith('presupuesto para Marta, reforma del baño, 2 canillas a 12 mil');
    expect(screen.getByTestId('formulario-presupuesto-concepto-input').props.value).toBe('Reforma del baño');
    expect(screen.getByTestId('formulario-presupuesto-nombre-input').props.value).toBe('Marta Gómez');
    expect(screen.getByTestId('formulario-presupuesto-item-0-descripcion-input').props.value).toBe('Canilla');
    expect(screen.queryByTestId('formulario-presupuesto-aviso-correccion')).toBeNull();
    // La card se REVISA: dictar no guarda.
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('🔴 si el motor no devuelve la card, cae al texto crudo en `concepto` Y LO DICE', async () => {
    mockDictar.mockResolvedValue(null);
    hook({ aviso: 'No alcancé a armar la propuesta con lo que dijiste. Te dejé tu texto para que lo completes a mano.' });

    await montar();
    await waitFor(() => expect(screen.getByTestId('presupuestos-nuevo')).toBeTruthy());
    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('formulario-presupuesto-concepto-input')).toBeTruthy());
    expect(screen.getByTestId('formulario-presupuesto-concepto-input').props.value).toBe(
      'presupuesto para Marta, reforma del baño, 2 canillas a 12 mil',
    );
    expect(screen.getByTestId('presupuestos-dictado-aviso')).toHaveTextContent(/No alcancé a armar la propuesta/);
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('mientras espera la card se ve «Entendiendo…» y el alta no abre todavía', async () => {
    mockDictar.mockReturnValue(new Promise(() => {}));
    hook({ ocupado: true });

    await montar();
    await waitFor(() => expect(screen.getByTestId('presupuestos-nuevo')).toBeTruthy());
    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('presupuestos-dictado-ocupado')).toBeTruthy());
    expect(screen.queryByTestId('formulario-presupuesto-concepto-input')).toBeNull();
  });
});

describe('PantallaPresupuestos — «Cargar más» (E1.21a)', () => {
  const pr = (id: number) => presupuesto({ id, numero: id, estado: 'pendiente', total: '1000.00', sinRespuesta: false });
  const pagina = (presupuestos: Presupuesto[], cursor?: string, total?: number) => ({
    status: 'ok' as const,
    presupuestos,
    ...(cursor ? { cursor } : {}),
    ...(total !== undefined ? { total } : {}),
  });
  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.press(screen.getByTestId(testID)); });
  };
  const refrescar = async () => {
    const onRefresh = screen.getByTestId('presupuestos-lista').props.refreshControl.props.onRefresh as () => void;
    await act(async () => { onRefresh(); });
  };
  const tarjeta = (id: number) => screen.queryByTestId(`presupuesto-card-${id}`);

  beforeEach(() => {
    mockListar.mockReset();
    mockListar.mockImplementation(async (p) => (p?.cursor === 'c1' ? pagina([pr(1)]) : pagina([pr(2)], 'c1')));
  });

  async function montada() {
    await montar();
    await waitFor(() => expect(tarjeta(2)).toBeTruthy());
  }

  it('(j) trae la página siguiente con su cursor, la agrega abajo y el botón se va', async () => {
    await montada();
    await tocar('presupuestos-cargar-mas');
    expect(mockListar).toHaveBeenLastCalledWith({ limit: 200, cursor: 'c1' });
    expect(tarjeta(2)).toBeTruthy();
    expect(tarjeta(1)).toBeTruthy();
    expect(screen.queryByTestId('presupuestos-cargar-mas')).toBeNull();
    expect(mockListar).toHaveBeenCalledTimes(2);
  });

  it('(k) falla la segunda página: la primera sigue a la vista, con el error', async () => {
    await montada();
    mockListar.mockRejectedValueOnce(new Error('sin red'));
    await tocar('presupuestos-cargar-mas');
    expect(tarjeta(2)).toBeTruthy();
    expect(screen.getByTestId('presupuestos-cargar-mas-error')).toBeTruthy();
  });

  it('(l) refrescar con una página en vuelo deja sólo la primera página nueva', async () => {
    await montada();
    let soltar!: (v: ReturnType<typeof pagina>) => void;
    mockListar.mockImplementationOnce(() => new Promise((ok) => { soltar = ok; }));
    await tocar('presupuestos-cargar-mas');
    mockListar.mockResolvedValue(pagina([pr(3)], 'c3'));
    await refrescar();
    await act(async () => { soltar(pagina([pr(1)])); });
    expect(tarjeta(3)).toBeTruthy();
    expect(tarjeta(1)).toBeNull();
  });

  it.each([['contesta', false], ['falla', true]])(
    '(l2) una recarga vieja que %s después de cambiar el filtro no pisa la nueva',
    async (_que, falla) => {
      await montada();
      let soltar!: () => void;
      mockListar.mockImplementationOnce(
        () => new Promise((ok, mal) => { soltar = () => (falla ? mal(new Error('sin red')) : ok(pagina([pr(9)]))); }),
      );
      await refrescar();
      mockListar.mockResolvedValue(pagina([pr(3)]));
      await tocar('presupuestos-toggle-historial');
      await act(async () => { soltar(); });
      expect(tarjeta(3)).toBeTruthy();
      expect(tarjeta(9)).toBeNull();
      expect(screen.queryByTestId('presupuestos-error')).toBeNull();
    },
  );

  it('(m) un servidor sin cursor no muestra el botón', async () => {
    mockListar.mockResolvedValue(pagina([pr(2)]));
    await montada();
    expect(screen.queryByTestId('presupuestos-cargar-mas')).toBeNull();
  });

  it('(o) el aviso dice cuántos hay cargados y se va cuando están todos', async () => {
    const todos = Array.from({ length: 230 }, (_, i) => pr(i + 1));
    mockListar.mockImplementation(async (p) =>
      p?.cursor ? pagina(todos.slice(200), undefined, 230) : pagina(todos.slice(0, 200), 'c1', 230),
    );
    await montar();
    await waitFor(() => expect(screen.getByTestId('presupuestos-resumen-aviso')).toBeTruthy());
    expect(screen.getByTestId('presupuestos-resumen-aviso')).toHaveTextContent('200', { exact: false });
    await tocar('presupuestos-cargar-mas');
    expect(screen.queryByTestId('presupuestos-resumen-aviso')).toBeNull();
    expect(screen.getByTestId('presupuestos-resumen-cifra')).toHaveTextContent('$230.000,00');
  }, 30000);

  it('(p) viendo los reemplazados, la segunda página se pide con el mismo filtro', async () => {
    await montada();
    await tocar('presupuestos-toggle-historial');
    await tocar('presupuestos-cargar-mas');
    expect(mockListar).toHaveBeenLastCalledWith({ limit: 200, incluirReemplazados: true, cursor: 'c1' });
  });

  it('con el cursor roto relee desde el principio', async () => {
    await montada();
    mockListar.mockRejectedValueOnce(new ApiError(400, 'cursor inválido'));
    await tocar('presupuestos-cargar-mas');
    expect(mockListar).toHaveBeenLastCalledWith({ limit: 200 });
    expect(screen.queryByTestId('presupuestos-cargar-mas-error')).toBeNull();
  });
});

describe('E1.33b · «Probar de nuevo»', () => {
  beforeEach(() => {
    mockListar.mockReset();
    mockListar.mockResolvedValue({ status: 'ok', presupuestos: [presupuesto()] });
  });

  it.each([
    ['no_disponible', () => mockListar.mockResolvedValueOnce({ status: 'no_disponible' }), 'presupuestos-no-disponible'],
    ['un 500', () => mockListar.mockRejectedValueOnce(new ApiError(500, 'x')), 'presupuestos-error'],
  ])('(a) %s: se ve el aviso y reintentar trae el contenido', async (_caso, fallar, testID) => {
    fallar();
    await montar();

    expect(await screen.findByTestId(testID)).toHaveTextContent('No pudimos cargar tus presupuestos.');
    expect(screen.queryByText(/Tirá hacia abajo|todavía no/i)).toBeNull();

    await fireEvent.press(screen.getByTestId(`${testID}-reintentar`));

    expect(await screen.findByTestId('presupuestos-lista')).toBeTruthy();
    expect(mockListar).toHaveBeenCalledTimes(2);
  });
});

describe('PantallaPresupuestos — al cambiar de vista la pantalla vuelve arriba (E1.70)', () => {
  it('🔴 de la lista al formulario cambia el contenido declarado; al escribir, no', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('presupuestos-nuevo')).toBeTruthy());
    expect(mockContenidos.at(-1)).toBe('listado');
    await act(async () => { fireEvent.press(screen.getByTestId('presupuestos-nuevo')); });
    expect(mockContenidos.at(-1)).toBe('formulario');
    const antes = mockContenidos.length;
    await act(async () => { fireEvent.changeText(screen.getByTestId('formulario-presupuesto-concepto-input'), '12'); });
    expect(screen.getByTestId('formulario-presupuesto-concepto-input').props.value).toBe('12');
    expect(new Set(mockContenidos.slice(antes - 1))).toEqual(new Set(['formulario']));
  });
});

describe('E1.83 · una recarga que falla no borra lo que se está cargando', () => {
  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.press(screen.getByTestId(testID)); });
  };
  const concepto = () => screen.getByTestId('formulario-presupuesto-concepto-input').props.value;
  const tiron = () => screen.getByTestId('presupuestos-lista').props.refreshControl.props.onRefresh as () => void;
  const FALLAS = [
    ['rechazo', () => mockListar.mockRejectedValue(new ApiError(500, 'x')), 'presupuestos-error'],
    ['no disponible', () => mockListar.mockResolvedValue({ status: 'no_disponible' }), 'presupuestos-no-disponible'],
  ] as const;

  beforeEach(() => {
    mockListar.mockReset();
    mockObtener.mockReset();
    mockListar.mockResolvedValue({ status: 'ok', presupuestos: [presupuesto()] });
  });

  async function empezar() {
    await montar();
    await waitFor(() => expect(screen.getByTestId('presupuestos-nuevo')).toBeTruthy());
  }

  it.each(FALLAS)('%s: el formulario sigue con lo escrito y al volver se ve el error', async (_caso, fallar, testID) => {
    await empezar();
    const refrescar = tiron();
    await tocar('presupuestos-nuevo');
    await escribir('concepto', 'Obra');
    fallar();
    await act(async () => { refrescar(); });
    expect(concepto()).toBe('Obra');
    expect(screen.queryByTestId(testID)).toBeNull();
    await tocar('formulario-presupuesto-cancelar');
    expect(screen.getByTestId(`${testID}-reintentar`)).toBeTruthy();
  });

  it('una carga en vuelo al abrir el formulario que falla no lo saca', async () => {
    await empezar();
    let fallar!: () => void;
    mockListar.mockImplementationOnce(() => new Promise((_ok, mal) => { fallar = () => mal(new ApiError(500, 'x')); }));
    await act(async () => { tiron()(); });
    await tocar('presupuestos-nuevo');
    await escribir('concepto', 'Obra');
    await act(async () => { fallar(); });
    expect(concepto()).toBe('Obra');
  });

  it('corregir desde el detalle con la primera carga en vuelo muestra el formulario', async () => {
    mockListar.mockReturnValue(new Promise(() => {}));
    mockObtener.mockResolvedValue({ status: 'ok', presupuesto: presupuesto({ items: [] }) });
    await render(
      <ThemeProvider>
        <PantallaPresupuestos onFacturar={onFacturar} presupuestoIdInicial={12} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-corregir')).toBeEnabled());
    await tocar('detalle-presupuesto-corregir');
    expect(screen.getByTestId('formulario-presupuesto')).toBeTruthy();
    expect(screen.queryByTestId('presupuestos-cargando')).toBeNull();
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

describe('E1.110 · «atrás» cierra el detalle del presupuesto, no la función', () => {
  const atras = simularAtras();
  const mockCambiar = cambiarEstadoPresupuesto as jest.MockedFunction<typeof cambiarEstadoPresupuesto>;
  const mockDictar = jest.fn();
  let espiaPan: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockUseDictado.mockReset().mockReturnValue({ ocupado: false, aviso: null, dictar: mockDictar });
    mockDictar.mockReset().mockResolvedValue(null);
    mockListar.mockResolvedValue({ status: 'ok', presupuestos: [presupuesto()] });
    mockObtener.mockResolvedValue({ status: 'ok', presupuesto: presupuesto() });
    mockVoz.fase = 'inactivo';
    mockVoz.tomar.mockReturnValue({ nombre: 'voz.m4a', mime: 'audio/m4a', datos: 'file:///cache/voz.m4a' });
    mockTranscribir.mockResolvedValue({ transcript: 'presupuesto para Juan' });
    espiaPan = jest.spyOn(Gesture, 'Pan');
  });
  afterEach(() => {
    espiaPan.mockRestore();
    mockUseDictado.mockReset();
  });

  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.press(screen.getByTestId(testID)); });
  };
  async function empezar() {
    await montar();
    await waitFor(() => expect(screen.getByTestId('presupuesto-card-12')).toBeTruthy());
  }
  async function abrirDetalle() {
    await tocar('presupuesto-card-12-abrir');
    await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-desestimar')).toBeTruthy());
  }

  it('(a) cierra el detalle y queda la lista; el segundo «atrás» ya sale', async () => {
    await empezar();
    await abrirDetalle();
    expect(await atras()).toBe(true);
    expect(screen.queryByTestId('detalle-presupuesto')).toBeNull();
    expect(screen.getByTestId('presupuesto-card-12')).toBeTruthy();
    expect(await atras()).toBe(false);
  });

  it('(c) «No me lo tomaron» en curso y «atrás»: la respuesta tardía actualiza la fila y no reabre', async () => {
    let contestar: (v: Awaited<ReturnType<typeof cambiarEstadoPresupuesto>>) => void = () => {};
    mockCambiar.mockReturnValue(new Promise((r) => { contestar = r; }));
    mockListar.mockResolvedValue({ status: 'ok', presupuestos: [presupuesto({ estado: 'pendiente' })] });
    mockObtener.mockResolvedValue({ status: 'ok', presupuesto: presupuesto({ estado: 'pendiente' }) });
    await empezar();
    await abrirDetalle();
    await tocar('detalle-presupuesto-desestimar');
    await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-desestimar-si')).toBeEnabled());
    await tocar('detalle-presupuesto-desestimar-si');
    expect(mockCambiar).toHaveBeenCalledTimes(1);
    expect(await atras()).toBe(true);
    await act(async () => { contestar({ status: 'ok', presupuesto: presupuesto({ estado: 'desestimado' }) }); });
    expect(screen.queryByTestId('detalle-presupuesto')).toBeNull();
    expect(screen.getByTestId('presupuesto-card-12')).toHaveTextContent(/Desestimado/);
  });

  it('(d) un dictado que contesta con el detalle abierto: se ve sólo el formulario y «atrás» actúa sobre él', async () => {
    let contestar: (v: null) => void = () => {};
    mockDictar.mockReturnValue(new Promise<null>((r) => { contestar = r; }));
    await empezar();
    await dictar(espiaPan);
    await abrirDetalle();
    await act(async () => { contestar(null); });
    expect(screen.getByTestId('formulario-presupuesto')).toBeTruthy();
    expect(screen.queryByTestId('detalle-presupuesto')).toBeNull();
    const pregunta = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    expect(await atras()).toBe(true);
    expect(pregunta).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('formulario-presupuesto')).toBeTruthy();
    pregunta.mockRestore();
  });

  it('(e) «Corregir» y «atrás» hace lo mismo que Cancelar', async () => {
    await empezar();
    await abrirDetalle();
    await tocar('detalle-presupuesto-corregir');
    expect(await atras()).toBe(true);
    expect(screen.queryByTestId('formulario-presupuesto')).toBeNull();
    expect(screen.queryByTestId('detalle-presupuesto')).toBeNull();
    expect(await atras()).toBe(false);
  });
});

// Guarda de lo que ya andaba (filas 239 y 244).
describe('E1.114 · el detalle del presupuesto en la app', () => {
  const mockCambiar = cambiarEstadoPresupuesto as jest.MockedFunction<typeof cambiarEstadoPresupuesto>;
  const dos = [presupuesto({ estado: 'pendiente' }), presupuesto({ id: 13, numero: 9, estado: 'pendiente' })];

  beforeEach(() => {
    jest.clearAllMocks();
    mockListar.mockReset().mockResolvedValue({ status: 'ok', presupuestos: dos });
    mockObtener.mockReset().mockImplementation(async (id) => ({ status: 'ok', presupuesto: dos.find((p) => p.id === id)! }));
    mockCrear.mockReset();
  });

  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.press(screen.getByTestId(testID)); });
  };
  async function empezar() {
    await montar();
    await waitFor(() => expect(screen.getByTestId('presupuesto-card-12')).toBeTruthy());
  }

  it('la respuesta de un presupuesto no pisa el detalle de otro', async () => {
    let contestar: (v: Awaited<ReturnType<typeof cambiarEstadoPresupuesto>>) => void = () => {};
    mockCambiar.mockReturnValue(new Promise((r) => { contestar = r; }));
    await empezar();
    await tocar('presupuesto-card-12-abrir');
    await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-desestimar')).toBeTruthy());
    await tocar('detalle-presupuesto-desestimar');
    await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-desestimar-si')).toBeEnabled(), { timeout: 2000 });
    await tocar('detalle-presupuesto-desestimar-si');
    await tocar('detalle-presupuesto-cerrar');
    await tocar('presupuesto-card-13-abrir');
    await act(async () => { contestar({ status: 'ok', presupuesto: presupuesto({ estado: 'desestimado' }) }); });
    expect(screen.getByTestId('detalle-presupuesto-titulo')).toHaveTextContent('N° 9', { exact: false });
  });

  it('cerrar el detalle limpia la sugerencia de mail', async () => {
    mockCrear.mockResolvedValue({
      status: 'ok',
      presupuesto: dos[1],
      sugerencias: { mandarPorMail: { docLink: 'https://docs.google.com/d/13' } },
    });
    await empezar();
    await abrirFormularioNuevo();
    await completarMinimo();
    await tocar('formulario-presupuesto-guardar');
    await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-mandar-por-mail')).toBeTruthy());
    await tocar('detalle-presupuesto-cerrar');
    await tocar('presupuesto-card-12-abrir');
    expect(screen.getByTestId('detalle-presupuesto')).toBeTruthy();
    expect(screen.queryByTestId('detalle-presupuesto-mandar-por-mail')).toBeNull();
  });
});
