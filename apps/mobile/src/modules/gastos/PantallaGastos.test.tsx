import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert, BackHandler, StyleSheet } from 'react-native';
import { Gesture } from 'react-native-gesture-handler';

/**
 * Partial mock de `@copiloto/core`: sólo las funciones de red. `ApiError`, `formatearImporte` y
 * `esDecimalPositivo` se conservan REALES — el formulario hace `e instanceof ApiError`, y una clase
 * falsa declarada acá rompe ese chequeo (la factory corre antes de que la `class` salga de su zona
 * muerta temporal). Ya se pagó ese error una vez en esta sesión.
 */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    listarGastos: jest.fn(),
    obtenerResumenGastos: jest.fn(),
    crearGasto: jest.fn(),
    obtenerGasto: jest.fn(),
    corregirGasto: jest.fn(),
    borrarGasto: jest.fn(),
    transcribir: jest.fn(),
    leerFotoGasto: jest.fn(),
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

// BL-J7 3er ítem del DoD — `FotoFuncion` (mobile) envuelve `useCapturaFoto` (Gastos Fase 2, YA
// existe en `chat/useCapturaFoto.ts`): se mockea acá para controlar qué "elige" el picker sin tocar
// `expo-image-picker` real.
const mockElegirFoto = jest.fn();
jest.mock('../chat/useCapturaFoto', () => ({ useCapturaFoto: () => ({ elegir: mockElegirFoto }) }));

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
  borrarGasto,
  corregirGasto,
  crearGasto,
  leerFotoGasto,
  listarGastos,
  obtenerGasto,
  obtenerResumenGastos,
  transcribir,
  type Gasto,
  type ResumenGastos,
} from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { PantallaGastos } from './PantallaGastos';

const mockListar = listarGastos as jest.MockedFunction<typeof listarGastos>;
const mockResumen = obtenerResumenGastos as jest.MockedFunction<typeof obtenerResumenGastos>;
const mockCrear = crearGasto as jest.MockedFunction<typeof crearGasto>;
const mockDetalle = obtenerGasto as jest.MockedFunction<typeof obtenerGasto>;
const mockTranscribir = transcribir as jest.MockedFunction<typeof transcribir>;
const mockLeerFoto = leerFotoGasto as jest.MockedFunction<typeof leerFotoGasto>;

/** Dispara el ciclo completo del gesto de `BotonVoz` (apretar `MIN_HOLD_MS` y soltar) — mismo
 * mecanismo que `MicFuncion.test.tsx` (mobile): `Gesture.Pan` tiene que estar espiado DESDE ANTES
 * del `render` (el recognizer se crea al montar `MicFuncion`, que vive en el listado, no dentro del
 * formulario) — por eso el `jest.spyOn` se arma en `beforeEach`, no acá adentro. */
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

function gasto(over: Partial<Gasto> = {}): Gasto {
  return {
    id: 2,
    monto: '15000.50',
    montoSugerido: null,
    fecha: '2026-07-21',
    categoria: 'mercaderia',
    proveedor: 'Distribuidora Sur',
    medioPago: 'efectivo',
    descripcion: null,
    origen: 'manual',
    creadoEn: '2026-07-22T01:41:08.185511+00:00',
    imputacion: null,
    ...over,
  };
}

describe('TarjetaGasto — nombre entero y año (E1.128)', () => {
  it('no limita el nombre, deja bajar el importe y muestra el año si no es el actual', async () => {
    mockListar.mockResolvedValue({ status: 'ok', gastos: [gasto({ fecha: '2030-10-26', proveedor: 'Distribuidora del Sur SRL' })], total: 1 });
    mockResumen.mockResolvedValue({ status: 'no_disponible' });
    await montar();
    await waitFor(() => expect(screen.getByTestId('gasto-2-titulo')).toBeTruthy());
    expect(screen.getByTestId('gasto-2-titulo').props.numberOfLines).toBeUndefined();
    expect(screen.getByTestId('gasto-2-sub')).toHaveTextContent('26 oct 2030', { exact: false });
    const importe = screen.getByTestId('gasto-2-monto');
    expect(StyleSheet.flatten(importe.props.style).marginLeft).toBe('auto');
    expect(StyleSheet.flatten(importe.parent?.props.style)).toMatchObject({ flexWrap: 'wrap', flex: 1 });
  });
});

function resumen(over: Partial<ResumenGastos> = {}): ResumenGastos {
  return {
    periodo: '2026-07',
    total: '15000.50',
    porCategoria: [{ categoria: 'mercaderia', total: '15000.50', porcentaje: 100 }],
    mesAnterior: null,
    ...over,
  };
}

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

/** 🔴 `render` es ASÍNCRONO en RNTL 14 + React 19 — sin `await` el árbol no existe todavía. */
async function montar() {
  return render(
    <ThemeProvider>
      <PantallaGastos />
    </ThemeProvider>,
  );
}

/** Escribir en un campo montado DESPUÉS del render inicial necesita su propio `act`. */
async function escribir(testID: string, texto: string) {
  await act(async () => {
    fireEvent.changeText(screen.getByTestId(`${testID}-input`), texto);
  });
}

describe('PantallaGastos', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListar.mockResolvedValue({ status: 'ok', gastos: [gasto()], total: 1 });
    mockResumen.mockResolvedValue({ status: 'ok', resumen: resumen() });
    mockDetalle.mockResolvedValue({ status: 'ok', gasto: gasto() });
  });

  describe('detalle', () => {
    it('🔴 abre directo el gasto que llegó por la lista de actividad, buscándolo por id', async () => {
      // Quien navega acá sólo trae un número: el objeto puede no estar en la página cargada, o la
      // lista puede estar vieja. Por eso se busca, no se toma de lo que ya se tenía.
      await render(
        <ThemeProvider>
          <PantallaGastos gastoIdInicial={2} />
        </ThemeProvider>,
      );

      await waitFor(() => expect(mockDetalle).toHaveBeenCalledWith(2));
      await waitFor(() => expect(screen.getByTestId('detalle-gasto-monto')).toBeTruthy());
    });

    it('si el id no existe NO abre nada — queda el listado', async () => {
      mockDetalle.mockResolvedValue({ status: 'no_encontrado' });

      await render(
        <ThemeProvider>
          <PantallaGastos gastoIdInicial={99999} />
        </ThemeProvider>,
      );

      await waitFor(() => expect(screen.getByTestId('gastos-lista')).toBeTruthy());
      expect(screen.queryByTestId('detalle-gasto')).toBeNull();
    });

    it('tocar una card lo abre y lo RE-PIDE por id', async () => {
      // El listado puede estar viejo —el copiloto pudo registrar algo por voz mientras la pantalla
      // estaba abierta— y el detalle es justo donde uno mira el número con atención.
      await montar();
      await waitFor(() => expect(screen.getByTestId('gasto-2')).toBeTruthy());

      await act(async () => {
        fireEvent.press(screen.getByTestId('gasto-2'));
      });

      await waitFor(() => expect(mockDetalle).toHaveBeenCalledWith(2));
      expect(screen.getByTestId('detalle-gasto-monto')).toHaveTextContent('$15.000,50');
    });

    it('un 404 dice "no encontramos", no "no disponible"', async () => {
      mockDetalle.mockResolvedValue({ status: 'no_encontrado' });
      await montar();
      await waitFor(() => expect(screen.getByTestId('gasto-2')).toBeTruthy());

      await act(async () => {
        fireEvent.press(screen.getByTestId('gasto-2'));
      });

      await waitFor(() => expect(screen.getByTestId('detalle-gasto-no-encontrado')).toBeTruthy());
    });
  });

  it('pinta el resumen del mes y el listado', async () => {
    await montar();

    await waitFor(() => expect(screen.getByTestId('gastos-resumen-cifra')).toBeTruthy());
    // El importe se muestra formateado en argentino, no crudo del backend.
    expect(screen.getByTestId('gastos-resumen-cifra')).toHaveTextContent('$15.000,50');
    // `gastos` (mapeo 2026-10-12): el importe por categoría lleva su porcentaje, como el prototipo.
    expect(screen.getByTestId('gastos-resumen-cat-mercaderia-importe')).toHaveTextContent('$15.000,50 · 100%');
    expect(screen.getByTestId('gasto-2-titulo')).toHaveTextContent('Distribuidora Sur');
    expect(screen.getByTestId('gasto-2-monto')).toHaveTextContent('$15.000,50');
  });

  it('un resumen caído NO tumba el listado', async () => {
    // Son dos endpoints. Tratarlos como uno haría que un fallo del agregado esconda los datos que sí
    // llegaron — y el usuario vería "no disponible" sobre gastos que existen.
    mockResumen.mockResolvedValue({ status: 'no_disponible' });

    await montar();

    await waitFor(() => expect(screen.getByTestId('gasto-2-titulo')).toBeTruthy());
    expect(screen.queryByTestId('gastos-resumen')).toBeNull();
  });

  it('el endpoint no desplegado avisa, no explota', async () => {
    mockListar.mockResolvedValue({ status: 'no_disponible' });

    await montar();

    await waitFor(() => expect(screen.getByTestId('gastos-no-disponible')).toBeTruthy());
  });

  it('sin gastos invita a usar la voz, sin parecer un error', async () => {
    mockListar.mockResolvedValue({ status: 'ok', gastos: [], total: 0 });
    mockResumen.mockResolvedValue({ status: 'ok', resumen: resumen({ total: '0.00', porCategoria: [] }) });

    await montar();

    await waitFor(() => expect(screen.getByTestId('gastos-vacio')).toBeTruthy());
    // `0.00` es un DATO ("no gastaste nada"), así que el resumen se muestra igual.
    expect(screen.getByTestId('gastos-resumen-cifra')).toHaveTextContent('$0,00');
  });

  it('avisa cuando la página muestra menos gastos que los que hay', async () => {
    mockListar.mockResolvedValue({ status: 'ok', gastos: [gasto()], total: 137 });

    await montar();

    await waitFor(() => expect(screen.getByTestId('gastos-total')).toBeTruthy());
    expect(screen.getByTestId('gastos-total')).toHaveTextContent('Mostrando 1 de 137 gastos.');
  });

  describe('alta manual', () => {
    async function abrirFormulario() {
      await montar();
      await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());
      await act(async () => {
        fireEvent.press(screen.getByTestId('gastos-nuevo'));
      });
    }

    it('no deja guardar sin monto, y sí con monto', async () => {
      await abrirFormulario();

      expect(screen.getByTestId('gasto-guardar').props.accessibilityState?.disabled).toBe(true);

      await escribir('gasto-monto', '15000');

      expect(screen.getByTestId('gasto-guardar').props.accessibilityState?.disabled).toBe(false);
    });

    it('🔴 acepta el monto escrito con COMA y lo manda con punto', async () => {
      // El teclado numérico entrega coma en configuración regional argentina, y el backend hace
      // `Decimal("15000,50")` → InvalidOperation → 400. Sin esta normalización, el emprendedor
      // escribe el importe como lo escribe todo el país y la app le dice que está mal.
      mockCrear.mockResolvedValue({ status: 'ok', gasto: gasto() });
      await abrirFormulario();

      await escribir('gasto-monto', '15000,50');
      await act(async () => {
        fireEvent.press(screen.getByTestId('gasto-guardar'));
      });

      expect(mockCrear).toHaveBeenCalledWith(expect.objectContaining({ monto: '15000.50' }));
    });

    it('un monto en cero no habilita el botón — el backend lo rechaza con 400', async () => {
      await abrirFormulario();

      await escribir('gasto-monto', '0');

      expect(screen.getByTestId('gasto-guardar').props.accessibilityState?.disabled).toBe(true);
    });

    it('NO manda `fecha` — el backend pone hoy en hora de Argentina', async () => {
      // Calcularla acá con `new Date().toISOString()` daría el día siguiente después de las 21:00
      // ART, y movería el gasto de MES los días 30 y 31 — justo en el resumen.
      mockCrear.mockResolvedValue({ status: 'ok', gasto: gasto() });
      await abrirFormulario();

      await escribir('gasto-monto', '900');
      await act(async () => {
        fireEvent.press(screen.getByTestId('gasto-guardar'));
      });

      expect(mockCrear.mock.calls[0][0]).not.toHaveProperty('fecha');
    });

    it('no manda los opcionales vacíos como string vacío', async () => {
      // Mandar `""` guardaría un proveedor vacío en vez de nulo, y el listado mostraría una card con
      // el título en blanco.
      mockCrear.mockResolvedValue({ status: 'ok', gasto: gasto() });
      await abrirFormulario();

      await escribir('gasto-monto', '900');
      await act(async () => {
        fireEvent.press(screen.getByTestId('gasto-guardar'));
      });

      expect(mockCrear.mock.calls[0][0]).not.toHaveProperty('proveedor');
      expect(mockCrear.mock.calls[0][0]).not.toHaveProperty('medioPago');
    });

    it('manda origen "manual" desde el formulario del escritorio', async () => {
      mockCrear.mockResolvedValue({ status: 'ok', gasto: gasto() });
      await abrirFormulario();

      await escribir('gasto-monto', '900');
      await act(async () => {
        fireEvent.press(screen.getByTestId('gasto-guardar'));
      });

      expect(mockCrear).toHaveBeenCalledWith(expect.objectContaining({ origen: 'manual' }));
    });

    it('al crear vuelve al listado y RE-LEE lista y resumen', async () => {
      // El resumen es un agregado del backend: no se puede recalcular a mano sin hacer aritmética de
      // plata del lado del cliente. Y dos números que se contradicen en la misma pantalla destruyen
      // la confianza en el que importa.
      mockCrear.mockResolvedValue({ status: 'ok', gasto: gasto() });
      await abrirFormulario();

      await escribir('gasto-monto', '900');
      await act(async () => {
        fireEvent.press(screen.getByTestId('gasto-guardar'));
      });

      await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());
      expect(mockListar).toHaveBeenCalledTimes(2);
      expect(mockResumen).toHaveBeenCalledTimes(2);
    });

    it('muestra el `detail` del backend tal cual cuando el alta falla', async () => {
      const { ApiError } = jest.requireActual('@copiloto/core');
      mockCrear.mockRejectedValue(new ApiError(400, 'falta monto', 'falta monto', { detail: 'falta monto' }));
      await abrirFormulario();

      await escribir('gasto-monto', '900');
      await act(async () => {
        fireEvent.press(screen.getByTestId('gasto-guardar'));
      });

      await waitFor(() => expect(screen.getByTestId('gasto-error')).toBeTruthy());
      expect(screen.getByTestId('gasto-error')).toHaveTextContent('falta monto');
    });
  });
});

describe('PantallaGastos — BL-J7/K-10 (mic en la fila del rótulo)', () => {
  let espiaPan: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockListar.mockResolvedValue({ status: 'ok', gastos: [], total: 0 });
    mockResumen.mockResolvedValue({ status: 'ok', resumen: resumen({ total: '0.00', porCategoria: [] }) });
    mockVoz.fase = 'inactivo';
    mockVoz.niveles = [];
    mockVoz.iniciar.mockResolvedValue(true);
    mockVoz.detener.mockResolvedValue(undefined);
    mockVoz.descartar.mockResolvedValue(undefined);
    mockVoz.tomar.mockReset();
    // `Gesture.Pan` se espía DESDE ANTES del `render`: `MicFuncion` vive en el listado y crea el
    // recognizer al montar, no al abrir el formulario.
    espiaPan = jest.spyOn(Gesture, 'Pan');
  });

  afterEach(() => {
    espiaPan.mockRestore();
  });

  it('dictado → abre el alta con `descripcion` prellenada, y NO guarda nada solo (DoD FE2 §4)', async () => {
    mockVoz.tomar.mockReturnValue({ nombre: 'voz.m4a', mime: 'audio/m4a', datos: 'file:///cache/voz.m4a' });
    mockTranscribir.mockResolvedValue({ transcript: 'cuarenta litros de nafta' });

    await montar();
    await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());

    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('gasto-descripcion-input')).toBeTruthy());
    expect(screen.getByTestId('gasto-descripcion-input').props.value).toBe('cuarenta litros de nafta');
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('transcripción vacía NO abre el alta — se queda en el listado con el error del mic', async () => {
    mockVoz.tomar.mockReturnValue({ nombre: 'voz.m4a', mime: 'audio/m4a', datos: 'file:///cache/voz.m4a' });
    mockTranscribir.mockResolvedValue({ transcript: '   ' });

    await montar();
    await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());

    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('gastos-mic-error')).toBeTruthy());
    expect(screen.getByTestId('gastos-mic-error')).toHaveTextContent('No se entendió el audio. Probá de nuevo.');
    expect(screen.queryByTestId('gasto-descripcion-input')).toBeNull();
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('«Nuevo gasto» sigue abriendo el alta EN BLANCO — el mic no le pisa el flujo manual', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());

    await act(async () => {
      fireEvent.press(screen.getByTestId('gastos-nuevo'));
    });

    await waitFor(() => expect(screen.getByTestId('gasto-descripcion-input')).toBeTruthy());
    expect(screen.getByTestId('gasto-descripcion-input').props.value).toBeFalsy();
    expect(mockTranscribir).not.toHaveBeenCalled();
  });
});

describe('PantallaGastos — dictado por chat (contrato 2026-10-13)', () => {
  let espiaPan: ReturnType<typeof jest.spyOn>;

  const PROPUESTA = {
    monto: '15000.00',
    montoSugerido: null,
    fecha: '2026-07-21',
    categoria: 'mercaderia' as const,
    proveedor: 'Distribuidora Sur',
    medioPago: null,
    descripcion: 'pagué 15 mil de mercadería',
    origen: 'voz' as const,
  };

  const mockDictar = jest.fn();
  function hook(over: { ocupado?: boolean; aviso?: string | null } = {}) {
    mockUseDictado.mockReturnValue({ ocupado: false, aviso: null, dictar: mockDictar, ...over });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockDictar.mockReset();
    hook();
    mockListar.mockResolvedValue({ status: 'ok', gastos: [], total: 0 });
    mockResumen.mockResolvedValue({ status: 'ok', resumen: resumen({ total: '0.00', porCategoria: [] }) });
    mockVoz.fase = 'inactivo';
    mockVoz.niveles = [];
    mockVoz.iniciar.mockResolvedValue(true);
    mockVoz.detener.mockResolvedValue(undefined);
    mockVoz.descartar.mockResolvedValue(undefined);
    mockVoz.tomar.mockReset();
    mockVoz.tomar.mockReturnValue({ nombre: 'voz.m4a', mime: 'audio/m4a', datos: 'file:///cache/voz.m4a' });
    mockTranscribir.mockResolvedValue({ transcript: 'pagué 15 mil de mercadería' });
    espiaPan = jest.spyOn(Gesture, 'Pan');
  });

  afterEach(() => {
    mockUseDictado.mockReset();
    espiaPan.mockRestore();
  });

  it('la propuesta del motor abre el alta con monto/categoría/proveedor YA extraídos, origen «voz», sin guardar', async () => {
    mockDictar.mockResolvedValue(PROPUESTA);

    await montar();
    await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());
    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('gasto-monto-input')).toBeTruthy());
    expect(screen.getByTestId('gasto-monto-input').props.value).toBe('15000,00');
    expect(screen.getByTestId('gasto-proveedor-input').props.value).toBe('Distribuidora Sur');
    expect(screen.getByTestId('gasto-origen')).toHaveTextContent('Lo dictaste');
    // El destino y el texto que viajan son los del dictado, no otra cosa.
    expect(mockUseDictado).toHaveBeenCalledWith('gasto');
    expect(mockDictar).toHaveBeenCalledTimes(1);
    expect(mockDictar).toHaveBeenCalledWith('pagué 15 mil de mercadería');
    // La card se REVISA: dictar no guarda.
    expect(mockCrear).not.toHaveBeenCalled();
    // Y no hay aviso de degradado: el camino nuevo funcionó.
    expect(screen.queryByTestId('gastos-dictado-aviso')).toBeNull();
  });

  it('🔴 ORDEN 2026-11-06: el dictado NO depende del chat — con el chat SIN hidratar la card igual se prellena y no sale «El chat todavía no está listo»', async () => {
    // En jest no hay `ChatView` montado, o sea `registrarDespachoChat` nunca corrió: es EXACTAMENTE el estado «chat
    // sin hidratar» en el que `DockAlChat` decía CHAT_NO_LISTO y el audio no llegaba a ninguna parte. Se espía el
    // despacho para probar además que dictar no manda nada al chat (eso pasa recién al GUARDAR, mitad B).
    const despacho = jest.requireActual('../../navegacion/despachoAlChat') as typeof import('../../navegacion/despachoAlChat');
    const espiaTexto = jest.spyOn(despacho, 'despacharTextoAlChat');
    const espiaAudio = jest.spyOn(despacho, 'despacharAudioAlChat');
    mockDictar.mockResolvedValue(PROPUESTA);

    await montar();
    await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());
    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('gasto-monto-input')).toBeTruthy());
    expect(screen.getByTestId('gasto-monto-input').props.value).toBe('15000,00');
    expect(screen.queryByText(/El chat todavía no está listo/)).toBeNull();
    expect(espiaTexto).not.toHaveBeenCalled();
    expect(espiaAudio).not.toHaveBeenCalled();
    expect(mockCrear).not.toHaveBeenCalled();
    espiaTexto.mockRestore();
    espiaAudio.mockRestore();
  });

  it('🔴 SM-I2: lo ESCRITO en el dock aprovecha la propuesta pero se guarda como «manual», nunca como dictado', async () => {
    mockDictar.mockResolvedValue(PROPUESTA);
    mockCrear.mockResolvedValue({ status: 'ok', gasto: gasto() });

    await montar();
    await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());
    await fireEvent.changeText(screen.getByTestId('chat-composer'), 'pagué 15 mil de mercadería');
    await fireEvent.press(screen.getByTestId('chat-enviar'));

    await waitFor(() => expect(screen.getByTestId('gasto-monto-input')).toBeTruthy());
    expect(screen.getByTestId('gasto-monto-input').props.value).toBe('15000,00');
    expect(screen.getByTestId('gasto-origen')).toHaveTextContent('Lo cargaste a mano');

    await fireEvent.press(screen.getByTestId('gasto-guardar'));
    await waitFor(() => expect(mockCrear).toHaveBeenCalledWith(expect.objectContaining({ origen: 'manual' })));
  });

  it('🔴 si el motor no devuelve la card, cae al texto crudo Y LO DICE (no degrada en silencio)', async () => {
    mockDictar.mockResolvedValue(null);
    hook({ aviso: 'Tardó demasiado en responder. Te dejé lo que dijiste para que lo completes a mano.' });

    await montar();
    await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());
    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('gasto-descripcion-input')).toBeTruthy());
    expect(screen.getByTestId('gasto-descripcion-input').props.value).toBe('pagué 15 mil de mercadería');
    expect(screen.getByTestId('gasto-monto-input').props.value).toBeFalsy();
    expect(screen.getByTestId('gastos-dictado-aviso')).toHaveTextContent(/Tardó demasiado en responder/);
    expect(screen.getByTestId('gasto-origen')).toHaveTextContent('Lo cargaste a mano');
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('mientras espera la card se ve «Entendiendo…» y el mic queda bloqueado', async () => {
    let resolver: (v: unknown) => void = () => {};
    // `ocupado` pasa a true recién al pedir la card (como el hook real): con el mic ya bloqueado
    // desde el primer render, `BotonVoz` no arranca la grabación y no hay dictado que esperar.
    const estado = { ocupado: false };
    mockDictar.mockImplementation(
      () =>
        new Promise((r) => {
          estado.ocupado = true;
          resolver = r;
        }),
    );
    mockUseDictado.mockImplementation(() => ({ ocupado: estado.ocupado, aviso: null, dictar: mockDictar }));

    const vista = await montar();
    await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());
    await dictar(espiaPan);
    // El hook real re-renderiza al pasar a `ocupado`; el mock estático necesita el empujón.
    vista.rerender(
      <ThemeProvider>
        <PantallaGastos />
      </ThemeProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('gastos-dictado-ocupado')).toBeTruthy());
    // Sigue en el listado: el formulario sólo abre cuando hay resultado.
    expect(screen.queryByTestId('gasto-monto-input')).toBeNull();

    await act(async () => {
      resolver(PROPUESTA);
    });
    await waitFor(() => expect(screen.getByTestId('gasto-monto-input')).toBeTruthy());
  });

  it('«Anotar un gasto» después de un dictado degradado abre en BLANCO y sin el aviso viejo', async () => {
    mockDictar.mockResolvedValue(null);
    hook({ aviso: 'No pude consultar al asistente. Te dejé lo que dijiste para que lo completes a mano.' });

    await montar();
    await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());
    await dictar(espiaPan);
    await waitFor(() => expect(screen.getByTestId('gastos-dictado-aviso')).toBeTruthy());

    // Cancelar el formulario y volver a abrir a mano.
    await act(async () => {
      fireEvent.press(screen.getByTestId('gasto-cancelar'));
    });
    await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());
    await act(async () => {
      fireEvent.press(screen.getByTestId('gastos-nuevo'));
    });

    await waitFor(() => expect(screen.getByTestId('gasto-descripcion-input')).toBeTruthy());
    expect(screen.getByTestId('gasto-descripcion-input').props.value).toBeFalsy();
    expect(screen.queryByTestId('gastos-dictado-aviso')).toBeNull();
  });
});

/** BL-J7 3er ítem del DoD — `POST /gastos/leer-foto`: forma EXACTA del contrato §2 (snake_case). */
function dataFotoGasto(over: Record<string, unknown> = {}) {
  return {
    monto: '',
    monto_sugerido: '4590.00',
    fecha: '2026-09-22',
    categoria: 'mercaderia',
    proveedor: 'Kiosco Once',
    medio_pago: null,
    descripcion: null,
    origen: 'foto',
    ...over,
  };
}

describe('PantallaGastos — BL-J7 3er ítem del DoD (foto del ticket sin chat, contrato §2/§3)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListar.mockResolvedValue({ status: 'ok', gastos: [], total: 0 });
    mockResumen.mockResolvedValue({ status: 'ok', resumen: resumen({ total: '0.00', porCategoria: [] }) });
  });

  it('200 → abre el alta con la propuesta del OCR: el total leído ya puesto, origen "foto"', async () => {
    mockElegirFoto.mockResolvedValue({ nombre: 'ticket.jpg', mime: 'image/jpeg', datos: 'file:///cache/ticket.jpg' });
    mockLeerFoto.mockResolvedValue({ gasto: dataFotoGasto() });

    await montar();
    await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());

    await act(async () => {
      fireEvent.press(screen.getByTestId('foto-funcion-boton'));
    });

    await waitFor(() => expect(screen.getByTestId('gasto-monto-input')).toBeTruthy());
    expect(screen.getByTestId('gasto-monto-input').props.value).toBe('4590,00');
    expect(screen.getByTestId('gasto-monto-aviso')).toBeTruthy();
    expect(screen.getByTestId('gasto-origen')).toHaveTextContent('Salió de una foto');
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('fecha que no se leyó: el alta que abre la foto lo dice', async () => {
    mockElegirFoto.mockResolvedValue({ nombre: 'ticket.jpg', mime: 'image/jpeg', datos: 'file:///cache/ticket.jpg' });
    mockLeerFoto.mockResolvedValue({ gasto: dataFotoGasto({ fecha_leida: false }) });

    await montar();
    await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());
    await act(async () => {
      fireEvent.press(screen.getByTestId('foto-funcion-boton'));
    });

    await waitFor(() => expect(screen.getByTestId('gasto-fecha-futura')).toBeTruthy());
    expect(screen.getByTestId('gasto-fecha-futura')).toHaveTextContent('No leímos la fecha: pusimos la del día en que mandaste la foto.', { exact: false });
  });

  it('archivo null (canceló el picker o sin permiso) es un no-op — no llama a `leerFotoGasto`', async () => {
    mockElegirFoto.mockResolvedValue(null);

    await montar();
    await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());

    await act(async () => {
      fireEvent.press(screen.getByTestId('foto-funcion-boton'));
    });

    expect(mockLeerFoto).not.toHaveBeenCalled();
    expect(screen.queryByTestId('formulario-gasto')).toBeNull();
  });

  it('422 → mensaje del error de foto Y el alta se abre igual, en blanco (nunca bloquea la carga manual)', async () => {
    const { ApiError } = jest.requireActual('@copiloto/core');
    mockElegirFoto.mockResolvedValue({ nombre: 'ticket.jpg', mime: 'image/jpeg', datos: 'file:///cache/ticket.jpg' });
    mockLeerFoto.mockRejectedValue(new ApiError(422, 'no se reconoció un ticket en la imagen'));

    await montar();
    await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());

    await act(async () => {
      fireEvent.press(screen.getByTestId('foto-funcion-boton'));
    });

    await waitFor(() => expect(screen.getByTestId('gastos-foto-error')).toBeTruthy());
    expect(screen.getByTestId('gastos-foto-error')).toHaveTextContent(
      'No pude leer el ticket. Probá con otra foto o cargalo a mano.',
    );
    expect(screen.getByTestId('gasto-monto-input')).toBeTruthy();
    expect(screen.getByTestId('gasto-origen')).toHaveTextContent('Lo cargaste a mano');
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('«Anotar un gasto» manual NO llama a `leerFotoGasto`', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());

    await act(async () => {
      fireEvent.press(screen.getByTestId('gastos-nuevo'));
    });

    await waitFor(() => expect(screen.getByTestId('gasto-descripcion-input')).toBeTruthy());
    expect(mockLeerFoto).not.toHaveBeenCalled();
  });
});

describe('PantallaGastos — corregir y borrar (E1.11)', () => {
  const mockCorregir = corregirGasto as jest.MockedFunction<typeof corregirGasto>;
  const mockBorrar = borrarGasto as jest.MockedFunction<typeof borrarGasto>;
  const g7 = (monto = '1500.00') => gasto({ id: 7, monto, proveedor: null });
  const lista = (...gastos: Gasto[]) => ({ status: 'ok' as const, gastos, total: gastos.length });
  const delMes = (total: string) => ({ status: 'ok' as const, resumen: resumen({ total, porCategoria: [] }) });

  beforeEach(() => {
    // No `resetAllMocks`: borraría los mocks globales (safe area).
    jest.clearAllMocks();
    [mockListar, mockResumen, mockDetalle, mockCrear, mockCorregir, mockBorrar, mockElegirFoto, mockLeerFoto]
      .forEach((m) => m.mockReset());
    mockListar.mockResolvedValue(lista(g7()));
    mockResumen.mockResolvedValue(delMes('1500.00'));
    mockDetalle.mockResolvedValue({ status: 'ok', gasto: g7() });
    mockBorrar.mockResolvedValue({ status: 'ok' });
  });

  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.press(screen.getByTestId(testID)); });
  };
  async function abrirDetalle() {
    await montar();
    await waitFor(() => expect(screen.getByTestId('gasto-7')).toBeTruthy());
    await tocar('gasto-7');
    await waitFor(() => expect(screen.getByTestId('detalle-gasto-borrar')).toBeTruthy());
  }
  async function abrirDesdeActividad() {
    await render(
      <ThemeProvider>
        <PantallaGastos gastoIdInicial={7} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('detalle-gasto-borrar')).toBeTruthy());
  }
  async function borrar() {
    await tocar('detalle-gasto-borrar');
    await tocar('detalle-gasto-borrar-si');
  }
  const total = () => screen.getByTestId('gastos-resumen-cifra');

  it('(o) corregir: la tarjeta muestra el importe nuevo y el resumen, el del segundo pedido', async () => {
    mockCorregir.mockResolvedValue({ status: 'ok', gasto: g7('15000.00') });
    await abrirDetalle();
    mockListar.mockResolvedValue(lista(g7('15000.00')));
    mockResumen.mockResolvedValue(delMes('15000.00'));

    await tocar('detalle-gasto-corregir');
    expect(screen.queryByTestId('detalle-gasto')).toBeNull();
    await escribir('gasto-monto', '15000');
    mockDetalle.mockResolvedValue({ status: 'ok', gasto: g7('15000.00') });
    await tocar('gasto-guardar');

    expect(mockCorregir).toHaveBeenCalledWith(7, { monto: '15000' });
    expect(screen.getByTestId('gasto-7-monto')).toHaveTextContent('$15.000,00');
    expect(total()).toHaveTextContent('$15.000,00');
    expect(screen.getByTestId('detalle-gasto')).toBeTruthy();
    expect(mockListar).toHaveBeenCalledTimes(2);
  });

  it('(p) borrar: el gasto no está y el resumen es el nuevo', async () => {
    await abrirDetalle();
    mockListar.mockResolvedValue(lista());
    mockResumen.mockResolvedValue(delMes('0.00'));
    await borrar();

    expect(screen.queryByTestId('gasto-7')).toBeNull();
    expect(screen.queryByTestId('detalle-gasto')).toBeNull();
    expect(total()).toHaveTextContent('$0,00');
  });

  it('(q) borrado bien y la relectura falla: se oculta el resumen viejo y «Reintentar» lo trae', async () => {
    mockListar.mockResolvedValue({ ...lista(g7()), total: 3 });
    await abrirDetalle();
    // Así informa `core` la red caída en las lecturas.
    mockListar.mockResolvedValue({ status: 'no_disponible' });
    mockResumen.mockResolvedValue({ status: 'no_disponible' });
    await borrar();

    expect(screen.queryByTestId('gasto-7')).toBeNull();
    expect(screen.queryByTestId('gastos-resumen-cifra')).toBeNull();
    expect(screen.getByTestId('gastos-totales-error')).toHaveTextContent('No pudimos actualizar los totales.');
    expect(screen.queryByTestId('gastos-no-disponible')).toBeNull();

    mockListar.mockResolvedValue(lista());
    mockResumen.mockResolvedValue(delMes('0.00'));
    await tocar('gastos-totales-reintentar');
    expect(total()).toHaveTextContent('$0,00');
    expect(screen.queryByTestId('gastos-totales-error')).toBeNull();
  });

  // Guarda de lo que ya andaba (filas 239 y 244).
  it('cancelar una corrección sin un borrado en duda no relee', async () => {
    await abrirDetalle();
    await tocar('detalle-gasto-corregir');
    await tocar('gasto-cancelar');
    await waitFor(() => expect(screen.getByTestId('detalle-gasto')).toBeTruthy());
    expect(mockListar).toHaveBeenCalledTimes(1);
  });

  it('(r) corregir, cancelar y abrir un alta: formulario vacío que crea, no corrige', async () => {
    mockCrear.mockResolvedValue({ status: 'ok', gasto: g7('10.00') });
    await abrirDetalle();
    await tocar('detalle-gasto-corregir');
    await tocar('gasto-cancelar');
    // Cancelar vuelve al detalle.
    await waitFor(() => expect(screen.getByTestId('detalle-gasto-cerrar')).toBeTruthy());
    await tocar('detalle-gasto-cerrar');
    await tocar('gastos-nuevo');

    expect(screen.getByTestId('gasto-monto-input').props.value).toBe('');
    expect(screen.queryByTestId('gasto-fecha')).toBeNull();
    await escribir('gasto-monto', '10');
    await tocar('gasto-guardar');
    expect(mockCrear).toHaveBeenCalledTimes(1);
    expect(mockCorregir).not.toHaveBeenCalled();
  });

  it('una foto leída en medio de una corrección abre un alta, no una corrección', async () => {
    let contestar: (v: Awaited<ReturnType<typeof leerFotoGasto>>) => void = () => {};
    mockElegirFoto.mockResolvedValue({ nombre: 'ticket.jpg', mime: 'image/jpeg', datos: 'file:///cache/ticket.jpg' });
    mockLeerFoto.mockReturnValue(new Promise((r) => { contestar = r; }));
    await montar();
    await waitFor(() => expect(screen.getByTestId('gasto-7')).toBeTruthy());
    await tocar('foto-funcion-boton');
    await tocar('gasto-7');
    await waitFor(() => expect(screen.getByTestId('detalle-gasto-corregir')).toBeTruthy());
    await tocar('detalle-gasto-corregir');
    await act(async () => {
      contestar({ gasto: dataFotoGasto() });
    });

    expect(screen.queryByText('Corregir el gasto')).toBeNull();
    expect(screen.getByTestId('gasto-origen')).toHaveTextContent('Salió de una foto');
  });

  it('404 al corregir: sale de la lista con el aviso, que se va al abrir el alta', async () => {
    mockCorregir.mockResolvedValue({ status: 'no_encontrado' });
    await abrirDetalle();
    await tocar('detalle-gasto-corregir');
    await escribir('gasto-monto', '2');
    mockListar.mockResolvedValue(lista());
    mockResumen.mockResolvedValue(delMes('0.00'));
    await tocar('gasto-guardar');

    expect(screen.queryByTestId('gasto-7')).toBeNull();
    expect(screen.queryByTestId('formulario-gasto')).toBeNull();
    expect(screen.getByTestId('gastos-aviso')).toHaveTextContent('Ese gasto ya no existe.');
    await tocar('gastos-nuevo');
    expect(screen.queryByTestId('gastos-aviso')).toBeNull();
  });

  it('(s) una carga vieja que contesta después de la relectura no pisa los números nuevos', async () => {
    let contestarVieja: (v: ReturnType<typeof lista>) => void = () => {};
    mockListar.mockReturnValueOnce(new Promise((r) => { contestarVieja = r; }));
    mockResumen.mockResolvedValueOnce(delMes('1500.00'));
    mockListar.mockResolvedValue(lista());
    mockResumen.mockResolvedValue(delMes('0.00'));
    await abrirDesdeActividad();
    await borrar();
    expect(total()).toHaveTextContent('$0,00');

    await act(async () => { contestarVieja(lista(g7())); });
    expect(screen.queryByTestId('gasto-7')).toBeNull();
    expect(total()).toHaveTextContent('$0,00');
  });

  it('(t) borrado con la lista todavía cargando y relectura fallida: error, no carga eterna', async () => {
    mockListar.mockReturnValueOnce(new Promise(() => {}));
    mockListar.mockResolvedValue({ status: 'no_disponible' });
    await abrirDesdeActividad();
    await borrar();

    expect(screen.getByTestId('gastos-error')).toBeTruthy();
    expect(screen.queryByTestId('gastos-cargando')).toBeNull();
  });

  it('(u) con la lista en error, «Corregir» abre el formulario igual', async () => {
    mockListar.mockRejectedValue(new ApiError(500, 'x'));
    await abrirDesdeActividad();
    await waitFor(() => expect(screen.getByTestId('gastos-error')).toBeTruthy());
    await tocar('detalle-gasto-corregir');

    expect(screen.getByTestId('formulario-gasto')).toBeTruthy();
    expect(screen.queryByTestId('gastos-error')).toBeNull();
  });
});

describe('PantallaGastos — respuestas tardías y cortes (E1.11b)', () => {
  const mockCorregir = corregirGasto as jest.MockedFunction<typeof corregirGasto>;
  const mockBorrar = borrarGasto as jest.MockedFunction<typeof borrarGasto>;
  const g7 = (monto = '1500.00') => gasto({ id: 7, monto, proveedor: null });
  const lista = (...gastos: Gasto[]) => ({ status: 'ok' as const, gastos, total: gastos.length });
  const delMes = (total: string) => ({ status: 'ok' as const, resumen: resumen({ total, porCategoria: [] }) });
  const corte = () => new TypeError('Network request failed');

  /** Una respuesta que se contesta a mano. */
  function retenida<T>() {
    let ok: (v: T) => void = () => {};
    let mal: (e: unknown) => void = () => {};
    const promesa = new Promise<T>((a, b) => { ok = a; mal = b; });
    return {
      promesa,
      ok: async (v: T) => { await act(async () => { ok(v); }); },
      mal: async (e: unknown) => { await act(async () => { mal(e); }); },
    };
  }
  type Corregido = Awaited<ReturnType<typeof corregirGasto>>;
  type Creado = Awaited<ReturnType<typeof crearGasto>>;
  type Borrado = Awaited<ReturnType<typeof borrarGasto>>;

  beforeEach(() => {
    jest.clearAllMocks();
    [mockListar, mockResumen, mockDetalle, mockCrear, mockCorregir, mockBorrar].forEach((m) => m.mockReset());
    mockListar.mockResolvedValue(lista(g7()));
    mockResumen.mockResolvedValue(delMes('1500.00'));
    mockDetalle.mockResolvedValue({ status: 'ok', gasto: g7() });
    mockBorrar.mockResolvedValue({ status: 'ok' });
  });

  /** El servidor ya tiene otro importe. */
  const servidorEn = (monto: string) => {
    mockListar.mockResolvedValue(lista(g7(monto)));
    mockResumen.mockResolvedValue(delMes(monto));
    mockDetalle.mockResolvedValue({ status: 'ok', gasto: g7(monto) });
  };
  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.press(screen.getByTestId(testID)); });
  };
  const valor = () => screen.getByTestId('gasto-monto-input').props.value as string;
  async function empezar() {
    await montar();
    await waitFor(() => expect(screen.getByTestId('gasto-7')).toBeTruthy());
  }
  async function abrirDetalle() {
    await tocar('gasto-7');
    await waitFor(() => expect(screen.getByTestId('detalle-gasto-corregir')).toBeTruthy());
  }
  async function guardarMonto(monto: string) {
    await escribir('gasto-monto', monto);
    await tocar('gasto-guardar');
  }
  /** Guardar un alta, cancelar sin esperar y empezar a escribir otra. */
  async function altaCanceladaYOtra() {
    await tocar('gastos-nuevo');
    await guardarMonto('10');
    await tocar('gasto-cancelar');
    await tocar('gastos-nuevo');
    await escribir('gasto-monto', '20');
  }
  /** Guardar una corrección y cancelar sin esperar: queda el detalle abierto. */
  async function correccionCancelada(monto = '15000') {
    await abrirDetalle();
    await tocar('detalle-gasto-corregir');
    await guardarMonto(monto);
    await tocar('gasto-cancelar');
    await waitFor(() => expect(screen.getByTestId('detalle-gasto-corregir')).toBeTruthy());
  }

  it('(b) el alta que contesta tarde no cierra el formulario nuevo, y relee', async () => {
    const primera = retenida<Creado>();
    mockCrear.mockReturnValue(primera.promesa);
    await empezar();
    await altaCanceladaYOtra();
    const lecturas = mockListar.mock.calls.length;
    await primera.ok({ status: 'ok', gasto: g7('10.00') });
    expect(valor()).toBe('20');
    expect(mockListar).toHaveBeenCalledTimes(lecturas + 1);
  });

  it.each([
    ['bien', { status: 'ok' as const, gasto: g7('15000.00') }],
    ['404', { status: 'no_encontrado' as const }],
  ])('(c) la corrección que contesta tarde (%s) no mueve la pantalla', async (_nombre, respuesta) => {
    const primera = retenida<Corregido>();
    mockCorregir.mockReturnValue(primera.promesa);
    await empezar();
    await correccionCancelada();
    await tocar('detalle-gasto-cerrar');
    await tocar('gastos-nuevo');
    await escribir('gasto-monto', '20');
    const lecturas = mockListar.mock.calls.length;
    await primera.ok(respuesta);
    expect(valor()).toBe('20');
    expect(screen.queryByTestId('gastos-aviso')).toBeNull();
    expect(screen.queryByTestId('detalle-gasto')).toBeNull();
    expect(mockListar).toHaveBeenCalledTimes(lecturas + 1);
  });

  it('(d) alta: cancelar y después se corta → se relee', async () => {
    const primera = retenida<Creado>();
    mockCrear.mockReturnValue(primera.promesa);
    await empezar();
    await tocar('gastos-nuevo');
    await guardarMonto('10');
    await tocar('gasto-cancelar');
    const lecturas = mockListar.mock.calls.length;
    await primera.mal(corte());
    expect(mockListar).toHaveBeenCalledTimes(lecturas + 1);
  });

  it('(d) corrección: cancelar y después se corta → se relee', async () => {
    const primera = retenida<Corregido>();
    mockCorregir.mockReturnValue(primera.promesa);
    await empezar();
    await correccionCancelada();
    await tocar('detalle-gasto-cerrar');
    const lecturas = mockListar.mock.calls.length;
    await primera.mal(corte());
    expect(mockListar).toHaveBeenCalledTimes(lecturas + 1);
  });

  it('(d) borrar, «Cerrar» y después se corta → se relee', async () => {
    const primera = retenida<Borrado>();
    mockBorrar.mockReturnValue(primera.promesa);
    await empezar();
    await abrirDetalle();
    await tocar('detalle-gasto-borrar');
    await tocar('detalle-gasto-borrar-si');
    await tocar('detalle-gasto-cerrar');
    const lecturas = mockListar.mock.calls.length;
    await primera.mal(corte());
    expect(mockListar).toHaveBeenCalledTimes(lecturas + 1);
  });

  it('(d2) con el detalle abierto, el corte que llega tarde lo pone al día junto con la lista', async () => {
    const primera = retenida<Corregido>();
    mockCorregir.mockReturnValue(primera.promesa);
    await empezar();
    await correccionCancelada();
    servidorEn('15000.00');
    await primera.mal(corte());
    expect(screen.getByTestId('gasto-7-monto')).toHaveTextContent('$15.000,00');
    expect(screen.getByTestId('detalle-gasto-monto')).toHaveTextContent('$15.000,00');
  });

  it('(e) con el detalle abierto, la respuesta tardía lo relee una vez y sigue abierto', async () => {
    const primera = retenida<Corregido>();
    mockCorregir.mockReturnValue(primera.promesa);
    await empezar();
    await correccionCancelada();
    const pedidos = mockDetalle.mock.calls.length;
    servidorEn('15000.00');
    await primera.ok({ status: 'ok', gasto: g7('15000.00') });
    expect(screen.getByTestId('detalle-gasto-monto')).toHaveTextContent('$15.000,00');
    expect(screen.getByTestId('gasto-7-monto')).toHaveTextContent('$15.000,00');
    expect(mockDetalle).toHaveBeenCalledTimes(pedidos + 1);
  });

  it('(e) y con 404 el detalle lo dice y la tarjeta no está', async () => {
    const primera = retenida<Corregido>();
    mockCorregir.mockReturnValue(primera.promesa);
    await empezar();
    await correccionCancelada();
    mockListar.mockResolvedValue(lista());
    mockDetalle.mockResolvedValue({ status: 'no_encontrado' });
    await primera.ok({ status: 'no_encontrado' });
    expect(screen.getByTestId('detalle-gasto-no-encontrado')).toHaveTextContent('No encontramos ese gasto.');
    expect(screen.queryByTestId('gasto-7')).toBeNull();
  });

  it.each(['antes de que conteste', 'después de que contestó bien', 'después de que se cortó'] as const)(
    '(f) volver a «Corregir» y guardar sin tocar nada manda el valor a la vista: %s',
    async (cuando) => {
      const primera = retenida<Corregido>();
      mockCorregir.mockReturnValueOnce(primera.promesa).mockResolvedValue({ status: 'ok', gasto: g7() });
      await empezar();
      await correccionCancelada();
      await tocar('detalle-gasto-corregir');
      if (cuando === 'después de que contestó bien') await primera.ok({ status: 'ok', gasto: g7('15000.00') });
      if (cuando === 'después de que se cortó') await primera.mal(corte());
      await tocar('gasto-guardar');
      expect(mockCorregir).toHaveBeenCalledTimes(2);
      expect(mockCorregir).toHaveBeenLastCalledWith(7, { monto: '1500.00' });
    },
  );

  it('(f2) la respuesta vieja que llega última no pisa lo corregido después', async () => {
    const primera = retenida<Corregido>();
    mockCorregir.mockReturnValueOnce(primera.promesa)
      .mockResolvedValue({ status: 'ok', gasto: g7('1600.00') });
    await empezar();
    await correccionCancelada();
    await tocar('detalle-gasto-corregir');
    servidorEn('1600.00');
    await guardarMonto('1600');
    mockListar.mockResolvedValue({ status: 'no_disponible' });
    await primera.ok({ status: 'ok', gasto: g7('15000.00') });
    expect(screen.getByTestId('gasto-7-monto')).toHaveTextContent('$1.600,00');
    expect(screen.getByTestId('detalle-gasto-monto')).toHaveTextContent('$1.600,00');
  });

  it('(g) si esa relectura falla, el formulario sigue con lo escrito y al cancelar la lista está', async () => {
    const primera = retenida<Creado>();
    mockCrear.mockReturnValue(primera.promesa);
    await empezar();
    await altaCanceladaYOtra();
    mockListar.mockResolvedValue({ status: 'no_disponible' });
    await primera.ok({ status: 'ok', gasto: g7('10.00') });
    expect(valor()).toBe('20');
    await tocar('gasto-cancelar');
    expect(screen.getByTestId('gasto-7')).toBeTruthy();
  });

  it('(g2) una recarga común que falla no saca el formulario a medio escribir', async () => {
    await empezar();
    const refrescar = screen.getByTestId('gastos-lista').props.refreshControl.props.onRefresh as () => void;
    await tocar('gastos-nuevo');
    await escribir('gasto-monto', '20');
    mockListar.mockRejectedValue(new ApiError(500, 'x'));
    await act(async () => { refrescar(); });
    expect(valor()).toBe('20');
  });

  it('(n) corregir, cancelar, cerrar y escribir en el dock un gasto: es un alta', async () => {
    mockCrear.mockResolvedValue({ status: 'ok', gasto: g7('10.00') });
    await empezar();
    await abrirDetalle();
    await tocar('detalle-gasto-corregir');
    await tocar('gasto-cancelar');
    await waitFor(() => expect(screen.getByTestId('detalle-gasto-cerrar')).toBeTruthy());
    await tocar('detalle-gasto-cerrar');
    await act(async () => { fireEvent.changeText(screen.getByTestId('chat-composer'), 'nafta'); });
    await tocar('chat-enviar');
    await waitFor(() => expect(screen.getByTestId('gasto-monto-input')).toBeTruthy());
    await guardarMonto('10');
    expect(mockCrear).toHaveBeenCalledTimes(1);
    expect(mockCorregir).not.toHaveBeenCalled();
  });
});

describe('PantallaGastos — «Cargar más» (E1.21a)', () => {
  const mockCorregir = corregirGasto as jest.MockedFunction<typeof corregirGasto>;
  const g = (id: number, over: Partial<Gasto> = {}) => gasto({ id, proveedor: null, ...over });
  const pagina = (gastos: Gasto[], cursor?: string) => ({ status: 'ok' as const, gastos, total: 2, ...(cursor ? { cursor } : {}) });
  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.press(screen.getByTestId(testID)); });
  };
  const refrescar = async () => {
    const onRefresh = screen.getByTestId('gastos-lista').props.refreshControl.props.onRefresh as () => void;
    await act(async () => { onRefresh(); });
  };

  beforeEach(() => {
    jest.clearAllMocks();
    [mockListar, mockResumen, mockDetalle, mockCorregir].forEach((m) => m.mockReset());
    mockListar.mockImplementation(async (p) => (p?.cursor === 'c1' ? pagina([g(1)]) : pagina([g(2)], 'c1')));
    mockResumen.mockResolvedValue({ status: 'ok', resumen: resumen() });
  });

  async function montada() {
    await montar();
    await waitFor(() => expect(screen.getByTestId('gasto-2')).toBeTruthy());
  }

  it('(j) trae la página siguiente con su cursor, la agrega abajo y el botón se va', async () => {
    await montada();
    await tocar('gastos-cargar-mas');
    expect(mockListar).toHaveBeenLastCalledWith({ cursor: 'c1' });
    expect(screen.getAllByTestId(/^gasto-\d+$/).map((n) => n.props.testID)).toEqual(['gasto-2', 'gasto-1']);
    expect(screen.queryByTestId('gastos-cargar-mas')).toBeNull();
  });

  it('(k) falla la segunda página: la primera sigue a la vista, con el error', async () => {
    await montada();
    mockListar.mockResolvedValueOnce({ status: 'no_disponible' });
    await tocar('gastos-cargar-mas');
    expect(screen.getByTestId('gasto-2')).toBeTruthy();
    expect(screen.getByTestId('gastos-cargar-mas-error')).toBeTruthy();
  });

  it('(l) refrescar con una página en vuelo deja sólo la primera página nueva', async () => {
    await montada();
    let soltar!: (v: ReturnType<typeof pagina>) => void;
    mockListar.mockImplementationOnce(() => new Promise((ok) => { soltar = ok; }));
    await tocar('gastos-cargar-mas');
    mockListar.mockResolvedValue(pagina([g(3)], 'c3'));
    await refrescar();
    await act(async () => { soltar(pagina([g(1)])); });
    expect(screen.getByTestId('gasto-3')).toBeTruthy();
    expect(screen.queryByTestId('gasto-1')).toBeNull();
    expect(screen.getByTestId('gastos-cargar-mas')).toHaveTextContent('Cargar más');
  });

  it('con el cursor roto relee desde el principio', async () => {
    await montada();
    mockListar.mockRejectedValueOnce(new ApiError(400, 'cursor inválido'));
    await tocar('gastos-cargar-mas');
    expect(mockListar).toHaveBeenCalledTimes(3);
    expect(mockListar).toHaveBeenLastCalledWith();
    expect(screen.queryByTestId('gastos-cargar-mas-error')).toBeNull();
  });

  it('(m) un servidor sin cursor no muestra el botón', async () => {
    mockListar.mockResolvedValue(pagina([g(2)]));
    await montada();
    expect(screen.queryByTestId('gastos-cargar-mas')).toBeNull();
  });

  it.each([['bien', true], ['mal', false]])(
    '(n) corregir un gasto de la segunda página, con la relectura %s',
    async (_que, releeBien) => {
      mockDetalle.mockResolvedValue({ status: 'ok', gasto: g(1) });
      mockCorregir.mockResolvedValue({ status: 'ok', gasto: g(1, { monto: '99.00' }) });
      await montada();
      await tocar('gastos-cargar-mas');
      await tocar('gasto-1');
      await waitFor(() => expect(screen.getByTestId('detalle-gasto-corregir')).toBeTruthy());
      if (!releeBien) mockListar.mockResolvedValue({ status: 'no_disponible' });
      mockDetalle.mockResolvedValue({ status: 'ok', gasto: g(1, { monto: '99.00' }) });
      await tocar('detalle-gasto-corregir');
      await escribir('gasto-monto', '99');
      await tocar('gasto-guardar');

      if (releeBien) {
        expect(screen.queryByTestId('gasto-1')).toBeNull();
        expect(screen.getByTestId('gastos-cargar-mas')).toBeTruthy();
      } else {
        expect(screen.getByTestId('gasto-1-monto')).toHaveTextContent('$99,00');
        expect(screen.getByTestId('gasto-2')).toBeTruthy();
        // La segunda era la última: sin cursor, no queda botón.
        expect(screen.queryByTestId('gastos-cargar-mas')).toBeNull();
      }
    },
  );

  it('(n) si la relectura falla, el botón pide con el mismo cursor de antes', async () => {
    mockListar.mockImplementation(async (p) => (p?.cursor === 'c1' ? pagina([g(1)], 'c2') : pagina([g(2)], 'c1')));
    mockDetalle.mockResolvedValue({ status: 'ok', gasto: g(1) });
    mockCorregir.mockResolvedValue({ status: 'ok', gasto: g(1, { monto: '99.00' }) });
    await montada();
    await tocar('gastos-cargar-mas');
    await tocar('gasto-1');
    await waitFor(() => expect(screen.getByTestId('detalle-gasto-corregir')).toBeTruthy());
    mockListar.mockResolvedValue({ status: 'no_disponible' });
    await tocar('detalle-gasto-corregir');
    await escribir('gasto-monto', '99');
    await tocar('gasto-guardar');
    await tocar('detalle-gasto-cerrar');
    await tocar('gastos-cargar-mas');
    expect(mockListar).toHaveBeenLastCalledWith({ cursor: 'c2' });
  });
});

describe('E1.33b · «Probar de nuevo»', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListar.mockResolvedValue({ status: 'ok', gastos: [gasto()], total: 1 });
    mockResumen.mockResolvedValue({ status: 'ok', resumen: resumen() });
  });

  it.each([
    ['no_disponible', () => mockListar.mockResolvedValueOnce({ status: 'no_disponible' }), 'gastos-no-disponible'],
    ['un 500', () => mockListar.mockRejectedValueOnce(new ApiError(500, 'x')), 'gastos-error'],
  ])('(a) %s: se ve el aviso y reintentar trae el contenido', async (_caso, fallar, testID) => {
    fallar();
    await montar();

    expect(await screen.findByTestId(testID)).toHaveTextContent('No pudimos cargar tus gastos.');
    expect(screen.queryByText(/Tirá hacia abajo|todavía no/i)).toBeNull();

    await fireEvent.press(screen.getByTestId(`${testID}-reintentar`));

    expect(await screen.findByTestId('gastos-lista')).toBeTruthy();
    expect(mockListar).toHaveBeenCalledTimes(2);
  });
});

describe('PantallaGastos — al cambiar de vista la pantalla vuelve arriba (E1.70)', () => {
  it('🔴 de la lista al formulario cambia el contenido declarado; al escribir, no', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('gastos-nuevo')).toBeTruthy());
    expect(mockContenidos.at(-1)).toBe('listado');
    await act(async () => { fireEvent.press(screen.getByTestId('gastos-nuevo')); });
    expect(mockContenidos.at(-1)).toBe('formulario');
    const antes = mockContenidos.length;
    await act(async () => { fireEvent.changeText(screen.getByTestId('gasto-monto-input'), '12'); });
    expect(screen.getByTestId('gasto-monto-input').props.value).toBe('12');
    expect(new Set(mockContenidos.slice(antes - 1))).toEqual(new Set(['formulario']));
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

describe('E1.110 · «atrás» cierra el detalle del gasto, no la función', () => {
  const atras = simularAtras();
  const borrarMock = borrarGasto as jest.MockedFunction<typeof borrarGasto>;
  const mockDictar = jest.fn();
  let espiaPan: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockUseDictado.mockReset().mockReturnValue({ ocupado: false, aviso: null, dictar: mockDictar });
    mockDictar.mockReset().mockResolvedValue(null);
    mockListar.mockResolvedValue({ status: 'ok', gastos: [gasto()], total: 1 });
    mockResumen.mockResolvedValue({ status: 'ok', resumen: resumen() });
    mockDetalle.mockResolvedValue({ status: 'ok', gasto: gasto() });
    mockVoz.fase = 'inactivo';
    mockVoz.tomar.mockReturnValue({ nombre: 'voz.m4a', mime: 'audio/m4a', datos: 'file:///cache/voz.m4a' });
    mockTranscribir.mockResolvedValue({ transcript: 'nafta 5000' });
    espiaPan = jest.spyOn(Gesture, 'Pan');
  });
  afterEach(() => {
    espiaPan.mockRestore();
    mockUseDictado.mockReset();
  });

  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.press(screen.getByTestId(testID)); });
  };
  async function abrirDetalle() {
    await tocar('gasto-2');
    await waitFor(() => expect(screen.getByTestId('detalle-gasto-corregir')).toBeTruthy());
  }
  async function empezar() {
    await montar();
    await waitFor(() => expect(screen.getByTestId('gasto-2')).toBeTruthy());
  }

  it('(a) cierra el detalle y queda la lista; el segundo «atrás» ya sale', async () => {
    await empezar();
    await abrirDetalle();
    expect(await atras()).toBe(true);
    expect(screen.queryByTestId('detalle-gasto')).toBeNull();
    expect(screen.getByTestId('gasto-2')).toBeTruthy();
    expect(await atras()).toBe(false);
  });

  it('(b) con un borrado incierto, «atrás» relee la lista', async () => {
    borrarMock.mockRejectedValue(new TypeError('Network request failed'));
    await empezar();
    await abrirDetalle();
    await tocar('detalle-gasto-borrar');
    await tocar('detalle-gasto-borrar-si');
    const antes = mockListar.mock.calls.length;
    expect(await atras()).toBe(true);
    expect(screen.queryByTestId('detalle-gasto')).toBeNull();
    expect(mockListar).toHaveBeenCalledTimes(antes + 1);
  });

  it('(a) con el borrado en curso, «atrás» cierra igual, como el botón', async () => {
    borrarMock.mockReturnValue(new Promise(() => {}));
    await empezar();
    await abrirDetalle();
    await tocar('detalle-gasto-borrar');
    await tocar('detalle-gasto-borrar-si');
    expect(await atras()).toBe(true);
    expect(screen.queryByTestId('detalle-gasto')).toBeNull();
  });

  /** Un dictado que contesta cuando el detalle ya está abierto. */
  async function dictadoConDetalleAbierto() {
    let contestar: (v: null) => void = () => {};
    mockDictar.mockReturnValue(new Promise<null>((r) => { contestar = r; }));
    await empezar();
    await dictar(espiaPan);
    await abrirDetalle();
    await act(async () => { contestar(null); });
  }

  it('(d) un dictado que contesta con el detalle abierto: se ve sólo el formulario y «atrás» actúa sobre él', async () => {
    await dictadoConDetalleAbierto();
    expect(screen.getByTestId('formulario-gasto')).toBeTruthy();
    expect(screen.queryByTestId('detalle-gasto')).toBeNull();
    // Lo dictado cuenta como cargado: «atrás» pregunta, no cierra el detalle tapado.
    const pregunta = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    expect(await atras()).toBe(true);
    expect(pregunta).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('formulario-gasto')).toBeTruthy();
    pregunta.mockRestore();
  });

  it('(d) el borrado incierto que el dictado tapó se relee al volver al detalle', async () => {
    borrarMock.mockRejectedValue(new TypeError('Network request failed'));
    let contestar: (v: null) => void = () => {};
    mockDictar.mockReturnValue(new Promise<null>((r) => { contestar = r; }));
    await empezar();
    await dictar(espiaPan);
    await abrirDetalle();
    await tocar('detalle-gasto-borrar');
    await tocar('detalle-gasto-borrar-si');
    await act(async () => { contestar(null); });
    const antes = mockListar.mock.calls.length;
    await tocar('gasto-cancelar');
    expect(screen.getByTestId('detalle-gasto')).toBeTruthy();
    expect(mockListar).toHaveBeenCalledTimes(antes + 1);
  });

  it('(e) «Corregir» y «atrás» hace lo mismo que Cancelar: vuelve al detalle', async () => {
    await empezar();
    await abrirDetalle();
    await tocar('detalle-gasto-corregir');
    expect(screen.queryByTestId('detalle-gasto')).toBeNull();
    expect(await atras()).toBe(true);
    expect(screen.queryByTestId('formulario-gasto')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('detalle-gasto')).toBeTruthy());
    expect(await atras()).toBe(true);
    expect(screen.queryByTestId('detalle-gasto')).toBeNull();
  });
});
