/**
 * `PantallaIngresos` — la plata que entra.
 *
 * Lo que se fija acá es lo que hace que la función SIRVA: que anotar cueste un campo, que el duplicado
 * se pregunte en vez de prohibirse, y que no se ofrezca borrar lo que el sistema vio.
 *
 * ⚠️ Todo `fireEvent` va con `await` — ver el docstring de `jest.config.js`.
 */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    listarIngresos: jest.fn(),
    obtenerResumenIngresos: jest.fn(),
    registrarIngreso: jest.fn(),
    completarIngreso: jest.fn(),
    borrarIngreso: jest.fn(),
    listarActividad: jest.fn().mockResolvedValue({ status: 'ok', items: [], cursor: null }),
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

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Gesture } from 'react-native-gesture-handler';

import {
  ApiError,
  borrarIngreso,
  completarIngreso,
  listarIngresos,
  obtenerResumenIngresos,
  registrarIngreso,
  transcribir,
  type Ingreso,
} from '@copiloto/core';

import { FormularioIngreso } from './FormularioIngreso';
import { conEspacioDelDock, PantallaIngresos } from './PantallaIngresos';
import { ThemeProvider } from '../../theme/ThemeProvider';

const listarMock = listarIngresos as jest.MockedFunction<typeof listarIngresos>;
const resumenMock = obtenerResumenIngresos as jest.MockedFunction<typeof obtenerResumenIngresos>;
const registrarMock = registrarIngreso as jest.MockedFunction<typeof registrarIngreso>;
const completarMock = completarIngreso as jest.MockedFunction<typeof completarIngreso>;
const borrarMock = borrarIngreso as jest.MockedFunction<typeof borrarIngreso>;
const transcribirMock = transcribir as jest.MockedFunction<typeof transcribir>;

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

const DICTADO: Ingreso = {
  id: 1, monto: '85000.00', medio: 'efectivo', fecha: '2026-07-22', origen: 'manual',
  clienteNombre: 'Panadería', concepto: null, comprobanteId: null, comprobanteNro: null,
  presupuestoRef: null, falta: null, borrable: true,
};

const DE_FACTURA: Ingreso = {
  id: 2, monto: '10000.00', medio: null, fecha: '2026-07-21', origen: 'factura',
  clienteNombre: 'Kiosco', concepto: null, comprobanteId: 86, comprobanteNro: 901,
  presupuestoRef: null, falta: null, borrable: false,
};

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

async function montar() {
  return render(
    <ThemeProvider>
      <PantallaIngresos />
    </ThemeProvider>,
  );
}

/** E1.94: borrar son dos toques, y los botones de la pregunta se habilitan cuando se acomodó. */
async function preguntarBorrado(id: number) {
  await fireEvent.press(screen.getByTestId(`ingresos-borrar-${id}`));
  await waitFor(
    () => expect(screen.getByTestId(`ingresos-borrar-${id}-si`).props.accessibilityState.disabled).toBe(false),
    { timeout: 3000 },
  );
}
const responder = async (id: number, boton: 'si' | 'no') =>
  fireEvent.press(screen.getByTestId(`ingresos-borrar-${id}-${boton}`));

async function tipear(testID: string, texto: string) {
  await fireEvent.changeText(screen.getByTestId(testID), texto);
  await waitFor(() => expect(screen.getByTestId(testID).props.value).toBe(texto));
}

beforeEach(() => {
  jest.clearAllMocks();
  listarMock.mockResolvedValue({ status: 'ok', ingresos: [DICTADO, DE_FACTURA], total: '95000.00' });
  resumenMock.mockResolvedValue({
    status: 'ok',
    resumen: { periodo: 'agosto', total: '95000.00', mesAnterior: '112000.00' },
  });
  registrarMock.mockResolvedValue({ status: 'ok', ingreso: { ...DICTADO, id: 9, falta: [] } });
  completarMock.mockResolvedValue({ status: 'ok', ingreso: { ...DICTADO, id: 9, falta: [] } });
  borrarMock.mockResolvedValue({ status: 'ok' });
});

describe('PantallaIngresos — el listado', () => {
  it('muestra lo cobrado del mes — del ENDPOINT de resumen, no de sumar la lista', async () => {
    await montar();

    await waitFor(() => expect(screen.getByTestId('ingresos-resumen-cifra')).toBeTruthy());
    expect(screen.getByTestId('ingresos-resumen-cifra').props.children).toContain('95.000');
    expect(screen.getByTestId('ingresos-resumen-rotulo')).toHaveTextContent('Cobraste este mes');
    expect(screen.getByTestId('ingresos-resumen-chip')).toHaveTextContent('Mes anterior: $112.000,00');
  });

  /**
   * 🔴 `listarIngresos().total` suma filas recientes SIN recortar por fecha. Si el resumen no está
   * disponible, la pantalla no puede caer a ese número: sería «lo del mes» con otra cosa adentro.
   * Prefiere no mostrar nada.
   */
  it('sin resumen no inventa un total con la suma de la lista', async () => {
    resumenMock.mockResolvedValue({ status: 'no_disponible' } as Awaited<ReturnType<typeof obtenerResumenIngresos>>);
    await montar();

    await waitFor(() => expect(screen.getByTestId('ingresos-lista')).toBeTruthy());
    expect(screen.queryByTestId('ingresos-resumen')).toBeNull();
  });

  it('ya no hay cartel «los cobros de MercadoPago no entran solos»: el cobro entra solo', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('ingresos-resumen')).toBeTruthy());
    expect(screen.queryByTestId('ingresos-aviso-mercadopago')).toBeNull();
  });

  it('🔴 la procedencia se ve en TODAS las filas, también en las que anotó el emprendedor', async () => {
    // Sin la marca, en tres meses nadie sabe qué dato es duro y cuál es de memoria.
    await montar();

    await waitFor(() => expect(screen.getByTestId('ingresos-fila-1')).toBeTruthy());
    expect(screen.getByText(/lo anotaste vos/)).toBeTruthy();
    expect(screen.getByText(/de una factura/)).toBeTruthy();
  });

  it('🔴 sólo se ofrece borrar lo que el backend marcó borrable', async () => {
    // Borrar el rastro de un cobro que el sistema VIO sería inventar que esa factura no se cobró — y
    // el backend contestaría 404 sobre algo que está en pantalla.
    await montar();

    await waitFor(() => expect(screen.getByTestId('ingresos-borrar-1')).toBeTruthy());
    expect(screen.queryByTestId('ingresos-borrar-2')).toBeNull();
  });

  it('🔴 `borrable` en null tampoco ofrece borrar — "no sé" no habilita una acción destructiva', async () => {
    listarMock.mockResolvedValue({ status: 'ok', ingresos: [{ ...DICTADO, borrable: null }], total: '1' });

    await montar();

    await waitFor(() => expect(screen.getByTestId('ingresos-fila-1')).toBeTruthy());
    expect(screen.queryByTestId('ingresos-borrar-1')).toBeNull();
  });

  it('borrar RELEE en vez de sacar la fila local — el total lo suma el backend', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('ingresos-borrar-1')).toBeTruthy());

    await preguntarBorrado(1);
    await responder(1, 'si');

    await waitFor(() => expect(borrarMock).toHaveBeenCalledWith(1));
    // Sacarla de la lista local dejaría el total viejo al lado de la lista nueva.
    await waitFor(() => expect(listarMock).toHaveBeenCalledTimes(2));
  });

  it('sin ingresos lo dice, y no muestra un cero como si fuera un dato', async () => {
    listarMock.mockResolvedValue({ status: 'ok', ingresos: [], total: '0.00' });

    await montar();

    await waitFor(() => expect(screen.getByTestId('ingresos-vacio')).toBeTruthy());
  });

  it('sin endpoint desplegado lo dice, en vez de una caja vacía', async () => {
    listarMock.mockResolvedValue({ status: 'no_disponible' });

    await montar();

    await waitFor(() => expect(screen.getByTestId('ingresos-no-disponible')).toBeTruthy());
    expect(screen.queryByTestId('ingresos-vacio')).toBeNull();
  });
});

describe('PantallaIngresos — anotar', () => {
  async function abrirFormulario() {
    await montar();
    await waitFor(() => expect(screen.getByTestId('ingresos-nuevo')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('ingresos-nuevo'));
    await waitFor(() => expect(screen.getByTestId('ingreso-form-guardar')).toBeTruthy());
  }

  it('🔴 con SÓLO el monto se puede anotar — nada más viaja', async () => {
    // Un formulario que exige medio y cliente para anotar que te pagaron es lo que hace que el
    // emprendedor deje de anotar, y la caja vuelve a mentir.
    await abrirFormulario();

    await tipear('ingreso-form-monto-input', '85000');
    await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));

    await waitFor(() => expect(registrarMock).toHaveBeenCalled());
    const datos = registrarMock.mock.calls[0][0];
    expect(datos.monto).toBe('85000');
    expect(datos.clienteNombre).toBeUndefined();
    expect(datos.medio).toBeUndefined();
    // Y con clave por gesto, igual que el cobro de una factura.
    expect(typeof datos.idemKey).toBe('string');
  });

  it('🔴 acepta el monto escrito con COMA y lo manda con punto', async () => {
    // Mismo bug que tuvo FormularioGasto: el teclado numérico entrega coma en configuración
    // regional argentina, y el backend hace `Decimal("5678,90")` → InvalidOperation → 400.
    await abrirFormulario();

    await tipear('ingreso-form-monto-input', '5678,90');
    await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));

    await waitFor(() => expect(registrarMock).toHaveBeenCalled());
    expect(registrarMock.mock.calls[0][0].monto).toBe('5678.90');
  });

  it('«12.000» son doce mil (E1.45)', async () => {
    await abrirFormulario();
    await tipear('ingreso-form-monto-input', '12.000');
    await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
    await waitFor(() => expect(registrarMock).toHaveBeenCalled());
    expect(registrarMock.mock.calls[0][0].monto).toBe('12000');
  });

  it('«12.34.5» no sale a la red, y lo dice (E1.45)', async () => {
    await abrirFormulario();
    await tipear('ingreso-form-monto-input', '12.34.5');
    await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
    await waitFor(() => expect(screen.getByText('Revisá el monto: escribilo como 1.500,50.')).toBeTruthy());
    expect(registrarMock).not.toHaveBeenCalled();
  });

  it('card resumida: con un monto que no sirve, el campo sigue abierto al salir y mientras se corrige (E1.45)', async () => {
    await render(
      <ThemeProvider>
        <FormularioIngreso resumido onGuardado={jest.fn()} onCancelar={jest.fn()} />
      </ThemeProvider>,
    );
    await tipear('ingreso-form-monto-input', '12.34.5');
    await fireEvent(screen.getByTestId('ingreso-form-monto-input'), 'blur');
    await tipear('ingreso-form-monto-input', '12.34');
    expect(screen.getByTestId('ingreso-form-monto-input')).toBeTruthy();
  });

  it('sin monto no sale a la red, y lo dice', async () => {
    await abrirFormulario();

    await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));

    await waitFor(() => expect(screen.getByTestId('ingreso-form-error')).toBeTruthy());
    expect(registrarMock).not.toHaveBeenCalled();
  });

  it('🔴 el duplicado se PREGUNTA con su candidato, y se puede guardar igual', async () => {
    // Avisa, no prohíbe: el emprendedor sabe mejor que el sistema si le pagaron dos veces.
    registrarMock.mockResolvedValueOnce({
      status: 'posible_duplicado',
      mensaje: 'hay un ingreso parecido de estos días — ¿es otro cobro o el mismo?',
      candidato: DICTADO,
    });
    await abrirFormulario();

    await tipear('ingreso-form-monto-input', '85000');
    await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
    await waitFor(() => expect(screen.getByTestId('ingreso-form-duplicado')).toBeTruthy());
    expect(screen.getByTestId('ingreso-form-duplicado-candidato')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('ingreso-form-confirmar-duplicado'));

    await waitFor(() => expect(registrarMock).toHaveBeenCalledTimes(2));
    expect(registrarMock.mock.calls[1][0].confirmarDuplicado).toBe(true);
  });

  it('🔴 el reintento del duplicado reusa la MISMA clave de gesto', async () => {
    registrarMock.mockResolvedValueOnce({ status: 'posible_duplicado', mensaje: 'parecido', candidato: null });
    await abrirFormulario();

    await tipear('ingreso-form-monto-input', '85000');
    await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
    await waitFor(() => expect(screen.getByTestId('ingreso-form-duplicado')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('ingreso-form-confirmar-duplicado'));

    await waitFor(() => expect(registrarMock).toHaveBeenCalledTimes(2));
    expect(registrarMock.mock.calls[1][0].idemKey).toBe(registrarMock.mock.calls[0][0].idemKey);
  });

  it('🔴 lo que faltó se avisa DESPUÉS de guardar, y completar usa el MISMO ingreso', async () => {
    // Si contestar el aviso creara otro registro, el aviso duplicaría la caja.
    registrarMock.mockResolvedValue({
      status: 'ok',
      ingreso: { ...DICTADO, id: 9, falta: ['cliente', 'medio'] },
    });
    await abrirFormulario();

    await tipear('ingreso-form-monto-input', '85000');
    await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
    await waitFor(() => expect(screen.getByTestId('ingreso-form-falta')).toBeTruthy());

    await tipear('ingreso-form-medio-input', 'efectivo');
    await fireEvent.press(screen.getByTestId('ingreso-form-completar'));

    await waitFor(() => expect(completarMock).toHaveBeenCalledWith(9, { medio: 'efectivo' }));
    // Y NO un alta nueva.
    expect(registrarMock).toHaveBeenCalledTimes(1);
  });
});

describe('PantallaIngresos — BL-J7/K-10 (mic en la fila del rótulo)', () => {
  let espiaPan: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    listarMock.mockResolvedValue({ status: 'ok', ingresos: [], total: '0.00' });
    mockVoz.fase = 'inactivo';
    mockVoz.niveles = [];
    mockVoz.iniciar.mockResolvedValue(true);
    mockVoz.detener.mockResolvedValue(undefined);
    mockVoz.descartar.mockResolvedValue(undefined);
    mockVoz.tomar.mockReset();
    transcribirMock.mockReset();
    // `Gesture.Pan` se espía DESDE ANTES del `render`: `MicFuncion` vive en el listado.
    espiaPan = jest.spyOn(Gesture, 'Pan');
  });

  afterEach(() => {
    espiaPan.mockRestore();
  });

  it('dictado → abre el alta con `concepto` prellenado, y NO guarda nada solo (DoD FE2 §4)', async () => {
    mockVoz.tomar.mockReturnValue({ nombre: 'voz.m4a', mime: 'audio/m4a', datos: 'file:///cache/voz.m4a' });
    transcribirMock.mockResolvedValue({ transcript: 'venta de pan dulce' });

    await montar();
    await waitFor(() => expect(screen.getByTestId('ingresos-nuevo')).toBeTruthy());

    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('ingreso-form-concepto-input')).toBeTruthy());
    expect(screen.getByTestId('ingreso-form-concepto-input').props.value).toBe('venta de pan dulce');
    expect(registrarMock).not.toHaveBeenCalled();
  });

  it('transcripción vacía NO abre el alta — se queda en el listado con el error del mic', async () => {
    mockVoz.tomar.mockReturnValue({ nombre: 'voz.m4a', mime: 'audio/m4a', datos: 'file:///cache/voz.m4a' });
    transcribirMock.mockResolvedValue({ transcript: '   ' });

    await montar();
    await waitFor(() => expect(screen.getByTestId('ingresos-nuevo')).toBeTruthy());

    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('ingresos-mic-error')).toBeTruthy());
    expect(screen.getByTestId('ingresos-mic-error')).toHaveTextContent('No se entendió el audio. Probá de nuevo.');
    expect(screen.queryByTestId('ingreso-form-concepto-input')).toBeNull();
    expect(registrarMock).not.toHaveBeenCalled();
  });

  it('«Anotar que me pagaron» sigue abriendo el alta EN BLANCO — el mic no le pisa el flujo manual', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('ingresos-nuevo')).toBeTruthy());

    await act(async () => {
      fireEvent.press(screen.getByTestId('ingresos-nuevo'));
    });

    await waitFor(() => expect(screen.getByTestId('ingreso-form-concepto-input')).toBeTruthy());
    expect(screen.getByTestId('ingreso-form-concepto-input').props.value).toBeFalsy();
    expect(transcribirMock).not.toHaveBeenCalled();
  });
});

describe('PantallaIngresos — dictado por chat (contrato 2026-10-13)', () => {
  let espiaPan: ReturnType<typeof jest.spyOn>;
  const mockDictar = jest.fn();
  function hook(over: { ocupado?: boolean; aviso?: string | null } = {}) {
    mockUseDictado.mockReturnValue({ ocupado: false, aviso: null, dictar: mockDictar, ...over });
  }

  beforeEach(() => {
    listarMock.mockResolvedValue({ status: 'ok', ingresos: [], total: '0.00' });
    mockVoz.fase = 'inactivo';
    mockVoz.niveles = [];
    mockVoz.iniciar.mockResolvedValue(true);
    mockVoz.detener.mockResolvedValue(undefined);
    mockVoz.descartar.mockResolvedValue(undefined);
    mockVoz.tomar.mockReset();
    mockVoz.tomar.mockReturnValue({ nombre: 'voz.m4a', mime: 'audio/m4a', datos: 'file:///cache/voz.m4a' });
    transcribirMock.mockReset();
    transcribirMock.mockResolvedValue({ transcript: 'me pagó Kiosco 85 mil en efectivo' });
    mockDictar.mockReset();
    hook();
    espiaPan = jest.spyOn(Gesture, 'Pan');
  });

  afterEach(() => {
    mockUseDictado.mockReset();
    espiaPan.mockRestore();
  });

  it('la propuesta del motor abre el alta con monto/cliente/medio YA extraídos y guarda con origen «voz»', async () => {
    mockDictar.mockResolvedValue({
      monto: '85000.00', medio: 'efectivo', clienteNombre: 'Kiosco', concepto: 'pan dulce', fecha: '',
    });

    await montar();
    await waitFor(() => expect(screen.getByTestId('ingresos-nuevo')).toBeTruthy());
    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('ingreso-form-monto-input')).toBeTruthy());
    expect(mockUseDictado).toHaveBeenCalledWith('ingreso');
    expect(mockDictar).toHaveBeenCalledWith('me pagó Kiosco 85 mil en efectivo');
    expect(screen.getByTestId('ingreso-form-monto-input').props.value).toBe('85000,00');
    expect(screen.getByTestId('ingreso-form-cliente-input').props.value).toBe('Kiosco');
    expect(screen.getByTestId('ingreso-form-concepto-input').props.value).toBe('pan dulce');
    // La card se REVISA: dictar no guarda.
    expect(registrarMock).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
    await waitFor(() => expect(registrarMock).toHaveBeenCalled());
    expect(registrarMock.mock.calls[0][0].origen).toBe('voz');
  });

  it('🔴 si el motor no devuelve la card, cae al texto crudo en `concepto` Y LO DICE', async () => {
    mockDictar.mockResolvedValue(null);
    hook({ aviso: 'No pude consultar al asistente. Te dejé lo que dijiste para que lo completes a mano.' });

    await montar();
    await waitFor(() => expect(screen.getByTestId('ingresos-nuevo')).toBeTruthy());
    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('ingreso-form-concepto-input')).toBeTruthy());
    expect(screen.getByTestId('ingreso-form-concepto-input').props.value).toBe('me pagó Kiosco 85 mil en efectivo');
    expect(screen.getByTestId('ingreso-form-monto-input').props.value).toBeFalsy();
    expect(screen.getByTestId('ingresos-dictado-aviso')).toHaveTextContent(/No pude consultar al asistente/);

    // Sin `origen`: el backend asume 'manual', como siempre que el texto es crudo.
    await tipear('ingreso-form-monto-input', '85000');
    await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
    await waitFor(() => expect(registrarMock).toHaveBeenCalled());
    expect(registrarMock.mock.calls[0][0].origen).toBeUndefined();
  });

  it('mientras espera la card se ve «Entendiendo…» y el alta no abre todavía', async () => {
    mockDictar.mockReturnValue(new Promise(() => {}));
    hook({ ocupado: true });

    await montar();
    await waitFor(() => expect(screen.getByTestId('ingresos-nuevo')).toBeTruthy());
    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('ingresos-dictado-ocupado')).toBeTruthy());
    expect(screen.queryByTestId('ingreso-form-monto-input')).toBeNull();
  });
});

// Fila `ingresos` (TRIAJE15, H10): el prototipo pone el período junto al título (`.atras .per`,
// `index.html:2248`) y rotula la lista «Últimos» (`.lista-lbl`, `:2255`). DEVICE15 midió ninguno de los dos.
describe('PantallaIngresos — período junto al título y rótulo «Últimos»', () => {
  it('el período del resumen aparece junto al título, como nombre de mes', async () => {
    resumenMock.mockResolvedValue({
      status: 'ok',
      resumen: { periodo: '2026-08', total: '95000.00', mesAnterior: '112000.00' },
    });
    await montar();

    await waitFor(() => expect(screen.getByTestId('glass-etiqueta')).toBeTruthy());
    expect(screen.getByTestId('glass-etiqueta')).toHaveTextContent('Agosto');
    expect(screen.getByTestId('glass-titulo')).toHaveTextContent('Ingresos');
  });

  it('sin resumen no hay período: no se inventa uno con la fecha del teléfono', async () => {
    resumenMock.mockResolvedValue({ status: 'no_disponible' } as Awaited<ReturnType<typeof obtenerResumenIngresos>>);
    await montar();

    await waitFor(() => expect(screen.getByTestId('ingresos-lista')).toBeTruthy());
    expect(screen.queryByTestId('glass-etiqueta')).toBeNull();
  });

  it('la lista lleva el rótulo «Últimos» mientras no hay búsqueda', async () => {
    await montar();

    await waitFor(() => expect(screen.getByTestId('ingresos-busqueda-rotulo')).toBeTruthy());
    expect(screen.getByTestId('ingresos-busqueda-rotulo')).toHaveTextContent('Últimos');
  });
});

describe('PantallaIngresos — «Cargar más» (E1.21a)', () => {
  const ing = (id: number): Ingreso => ({ ...DICTADO, id });
  const pagina = (ingresos: Ingreso[], cursor?: string) => ({
    status: 'ok' as const,
    ingresos,
    total: '1.00',
    ...(cursor ? { cursor } : {}),
  });
  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.press(screen.getByTestId(testID)); });
  };
  const refrescar = async () => {
    const onRefresh = screen.getByTestId('ingresos-lista').props.refreshControl.props.onRefresh as () => void;
    await act(async () => { onRefresh(); });
  };
  const fila = (id: number) => screen.queryByTestId(`ingresos-fila-${id}`);

  beforeEach(() => {
    [listarMock, resumenMock, borrarMock].forEach((m) => m.mockReset());
    listarMock.mockImplementation(async (p) => (p?.cursor === 'c1' ? pagina([ing(1)]) : pagina([ing(2)], 'c1')));
    resumenMock.mockResolvedValue({ status: 'no_disponible' });
    borrarMock.mockResolvedValue({ status: 'ok' });
  });

  async function montada() {
    await render(
      <ThemeProvider>
        <PantallaIngresos />
      </ThemeProvider>,
    );
    await waitFor(() => expect(fila(2)).toBeTruthy());
  }

  it('(j) trae la página siguiente con su cursor, la agrega abajo y el botón se va', async () => {
    await montada();
    await tocar('ingresos-cargar-mas');
    expect(listarMock).toHaveBeenLastCalledWith({ cursor: 'c1' });
    expect(fila(2)).toBeTruthy();
    expect(fila(1)).toBeTruthy();
    expect(screen.queryByTestId('ingresos-cargar-mas')).toBeNull();
  });

  it('(k) falla la segunda página: la primera sigue a la vista, con el error', async () => {
    await montada();
    listarMock.mockResolvedValueOnce({ status: 'no_disponible' });
    await tocar('ingresos-cargar-mas');
    expect(fila(2)).toBeTruthy();
    expect(screen.getByTestId('ingresos-cargar-mas-error')).toBeTruthy();
  });

  it('(l) refrescar con una página en vuelo deja sólo la primera página nueva', async () => {
    await montada();
    let soltar!: (v: ReturnType<typeof pagina>) => void;
    listarMock.mockImplementationOnce(() => new Promise((ok) => { soltar = ok; }));
    await tocar('ingresos-cargar-mas');
    listarMock.mockResolvedValue(pagina([ing(3)], 'c3'));
    await refrescar();
    await act(async () => { soltar(pagina([ing(1)])); });
    expect(fila(3)).toBeTruthy();
    expect(fila(1)).toBeNull();
  });

  it.each([['contesta', false], ['falla', true]])(
    '(l2) una recarga vieja que %s después de borrar no pisa la nueva',
    async (_que, falla) => {
      await montada();
      let soltar!: () => void;
      listarMock.mockImplementationOnce(
        () => new Promise((ok, mal) => { soltar = () => (falla ? mal(new Error('sin red')) : ok(pagina([ing(9)]))); }),
      );
      await refrescar();
      listarMock.mockResolvedValue(pagina([ing(3)]));
      await preguntarBorrado(2);
      await tocar('ingresos-borrar-2-si');
      await act(async () => { soltar(); });
      expect(fila(3)).toBeTruthy();
      expect(fila(9)).toBeNull();
      expect(screen.queryByTestId('ingresos-no-disponible')).toBeNull();
    },
  );

  it('(m) un servidor sin cursor no muestra el botón', async () => {
    listarMock.mockResolvedValue(pagina([ing(2)]));
    await montada();
    expect(screen.queryByTestId('ingresos-cargar-mas')).toBeNull();
  });

  it('con el cursor roto relee desde el principio', async () => {
    await montada();
    listarMock.mockRejectedValueOnce(new ApiError(400, 'cursor inválido'));
    await tocar('ingresos-cargar-mas');
    expect(listarMock).toHaveBeenLastCalledWith();
    expect(screen.queryByTestId('ingresos-cargar-mas-error')).toBeNull();
  });
});

describe('E1.33b · «Probar de nuevo»', () => {
  beforeEach(() => {
    listarMock.mockReset();
    listarMock.mockResolvedValue({ status: 'ok', ingresos: [DICTADO], total: '95000.00' });
  });

  it.each([
    ['no_disponible', () => listarMock.mockResolvedValueOnce({ status: 'no_disponible' }), 'ingresos-no-disponible'],
    ['un 500', () => listarMock.mockRejectedValueOnce(new ApiError(500, 'x')), 'ingresos-no-disponible'],
  ])('(a) %s: se ve el aviso y reintentar trae el contenido', async (_caso, fallar, testID) => {
    fallar();
    await montar();

    expect(await screen.findByTestId(testID)).toHaveTextContent('No pudimos cargar tus ingresos.');
    expect(screen.queryByText(/Tirá hacia abajo|todavía no/i)).toBeNull();

    await fireEvent.press(screen.getByTestId(`${testID}-reintentar`));

    expect(await screen.findByTestId('ingresos-lista')).toBeTruthy();
    expect(listarMock).toHaveBeenCalledTimes(2);
  });
});

describe('PantallaIngresos — al cambiar de vista la pantalla vuelve arriba (E1.70)', () => {
  it('🔴 de la lista al formulario cambia el contenido declarado; al escribir, no', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('ingresos-nuevo')).toBeTruthy());
    expect(mockContenidos.at(-1)).toBe('listado');
    await act(async () => { fireEvent.press(screen.getByTestId('ingresos-nuevo')); });
    expect(mockContenidos.at(-1)).toBe('formulario');
    const antes = mockContenidos.length;
    await act(async () => { fireEvent.changeText(screen.getByTestId('ingreso-form-monto-input'), '12'); });
    expect(screen.getByTestId('ingreso-form-monto-input').props.value).toBe('12');
    expect(new Set(mockContenidos.slice(antes - 1))).toEqual(new Set(['formulario']));
  });
});

describe('E1.83 · una recarga que falla no borra lo que se está cargando', () => {
  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.press(screen.getByTestId(testID)); });
  };
  const monto = () => screen.getByTestId('ingreso-form-monto-input').props.value;
  const tiron = () => screen.getByTestId('ingresos-lista').props.refreshControl.props.onRefresh as () => void;
  const FALLAS = [
    ['rechazo', () => listarMock.mockRejectedValue(new ApiError(500, 'x'))],
    ['no disponible', () => listarMock.mockResolvedValue({ status: 'no_disponible' })],
  ] as const;

  async function empezar() {
    await montar();
    await waitFor(() => expect(screen.getByTestId('ingresos-nuevo')).toBeTruthy());
  }

  it.each(FALLAS)('%s: el formulario sigue con lo escrito y al volver se ve el error', async (_caso, fallar) => {
    await empezar();
    const refrescar = tiron();
    await tocar('ingresos-nuevo');
    await tipear('ingreso-form-monto-input', '20');
    fallar();
    await act(async () => { refrescar(); });
    expect(monto()).toBe('20');
    expect(screen.queryByTestId('ingresos-no-disponible')).toBeNull();
    await tocar('ingreso-form-cancelar');
    expect(screen.getByTestId('ingresos-no-disponible-reintentar')).toBeTruthy();
  });

  it('una carga en vuelo al abrir el formulario que falla no lo saca', async () => {
    await empezar();
    let fallar!: () => void;
    listarMock.mockImplementationOnce(() => new Promise((_ok, mal) => { fallar = () => mal(new ApiError(500, 'x')); }));
    await act(async () => { tiron()(); });
    await tocar('ingresos-nuevo');
    await tipear('ingreso-form-monto-input', '20');
    await act(async () => { fallar(); });
    expect(monto()).toBe('20');
  });

  it('guardado y relectura que falla: la confirmación sigue', async () => {
    await empezar();
    await tocar('ingresos-nuevo');
    await tipear('ingreso-form-monto-input', '20');
    listarMock.mockRejectedValue(new ApiError(500, 'x'));
    await tocar('ingreso-form-guardar');
    await waitFor(() => expect(listarMock).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('ingreso-form-completo')).toBeTruthy();
  });
});

describe('PantallaIngresos — borrar pregunta antes (E1.94)', () => {
  const otro: Ingreso = { ...DICTADO, id: 3, monto: null, clienteNombre: 'Verdulería' };
  const pagina = (ingresos: Ingreso[]) => ({ status: 'ok' as const, ingresos, total: '1.00' });
  const fila = (id: number) => screen.queryByTestId(`ingresos-fila-${id}`);
  const id = (testID: string) => screen.queryByTestId(testID);
  const inhabilitado = (testID: string) => screen.getByTestId(testID).props.accessibilityState?.disabled;

  beforeEach(() => listarMock.mockResolvedValue(pagina([DICTADO, otro])));

  async function montada() {
    await montar();
    await waitFor(() => expect(fila(1)).toBeTruthy());
  }

  it('un toque en «Borrar» no borra: pregunta, con el monto', async () => {
    await montada();
    await fireEvent.press(screen.getByTestId('ingresos-borrar-1'));
    expect(screen.getByTestId('ingresos-borrar-1-confirmar')).toHaveTextContent(
      /¿Borramos este ingreso de \$85\.000,00\? No se puede deshacer\./,
    );
    expect(borrarMock).not.toHaveBeenCalled();
  });

  it('los botones no responden hasta que la pregunta se acomodó, ni el segundo toque sobre «Borrar»', async () => {
    await montada();
    await fireEvent.press(screen.getByTestId('ingresos-borrar-1'));
    await fireEvent.press(screen.getByTestId('ingresos-borrar-1'));
    await responder(1, 'si');
    expect(inhabilitado('ingresos-borrar-1-si')).toBe(true);
    expect(inhabilitado('ingresos-borrar-1-no')).toBe(true);
    expect(borrarMock).not.toHaveBeenCalled();
  });

  it('la pregunta se revela por encima del dock: se mide como si fuera 120 más alta', () => {
    const medido = jest.fn();
    conEspacioDelDock({ measureInWindow: (listo) => listo(1, 700, 300, 90) }).measureInWindow(medido);
    expect(medido).toHaveBeenCalledWith(1, 700, 300, 210);
  });

  it('«No» cierra la pregunta sin borrar', async () => {
    await montada();
    await preguntarBorrado(1);
    await responder(1, 'no');
    expect(id('ingresos-borrar-1-confirmar')).toBeNull();
    expect(borrarMock).not.toHaveBeenCalled();
  });

  it('una sola pregunta a la vez, y sin monto no inventa uno', async () => {
    await montada();
    await preguntarBorrado(1);
    await fireEvent.press(screen.getByTestId('ingresos-borrar-3'));
    expect(id('ingresos-borrar-1-confirmar')).toBeNull();
    expect(screen.getByTestId('ingresos-borrar-3-confirmar')).toHaveTextContent(/¿Borramos este ingreso\? No se puede/);
  });

  it('dos toques en «Sí, borrar» borran una vez, y con el borrado en marcha nada más responde', async () => {
    let contestar: () => void = () => {};
    borrarMock.mockImplementation(() => new Promise((ok) => { contestar = () => ok({ status: 'ok' }); }));
    await montada();
    await preguntarBorrado(1);
    const si = screen.getByTestId('ingresos-borrar-1-si');
    await act(async () => {
      fireEvent.press(si);
      fireEvent.press(si);
    });
    expect(borrarMock).toHaveBeenCalledTimes(1);
    expect(inhabilitado('ingresos-borrar-1-si')).toBe(true);
    await fireEvent.press(screen.getByTestId('ingresos-borrar-3'));
    expect(id('ingresos-borrar-3-confirmar')).toBeNull();
    expect(id('ingresos-borrar-1-confirmar')).toBeTruthy();
    listarMock.mockResolvedValue(pagina([otro]));
    await act(async () => { contestar(); });
    await waitFor(() => expect(fila(1)).toBeNull());
  });

  it('si ya estaba borrado, se cierra y se relee, sin error', async () => {
    borrarMock.mockResolvedValue({ status: 'no_encontrado' });
    await montada();
    await preguntarBorrado(1);
    listarMock.mockResolvedValue(pagina([otro]));
    await responder(1, 'si');
    await waitFor(() => expect(fila(1)).toBeNull());
    expect(id('ingresos-borrar-1-error')).toBeNull();
    expect(id('ingresos-borrar-1-confirmar')).toBeNull();
  });

  it('sin red avisa que no se sabe, deja la pregunta y se puede reintentar', async () => {
    borrarMock.mockRejectedValueOnce(new TypeError('Network request failed'));
    await montada();
    await preguntarBorrado(1);
    await responder(1, 'si');
    await waitFor(() => expect(screen.getByTestId('ingresos-borrar-1-error')).toHaveTextContent(
      'No pudimos confirmar si se borró. Probá de nuevo.',
    ));
    listarMock.mockResolvedValue(pagina([otro]));
    await waitFor(() => expect(inhabilitado('ingresos-borrar-1-si')).toBe(false));
    await responder(1, 'si');
    await waitFor(() => expect(fila(1)).toBeNull());
    expect(borrarMock).toHaveBeenCalledTimes(2);
    expect(id('ingresos-borrar-1-error')).toBeNull();
  });

  it.each([
    ['rechazada', () => listarMock.mockRejectedValue(new ApiError(500, 'x'))],
    ['no disponible', () => listarMock.mockResolvedValue({ status: 'no_disponible' })],
  ])('incierto y la relectura %s: quedan la lista y el aviso', async (_caso, romper) => {
    borrarMock.mockRejectedValue(new TypeError('Network request failed'));
    await montada();
    await preguntarBorrado(1);
    romper();
    await responder(1, 'si');
    await waitFor(() => expect(listarMock).toHaveBeenCalledTimes(2));
    expect(fila(1)).toBeTruthy();
    expect(screen.getByTestId('ingresos-borrar-1-error')).toBeTruthy();
    expect(id('ingresos-no-disponible')).toBeNull();
  });

  it('incierto y la fila ya no está al releer: el aviso se ve igual', async () => {
    borrarMock.mockRejectedValue(new TypeError('Network request failed'));
    await montada();
    await preguntarBorrado(1);
    listarMock.mockResolvedValue(pagina([]));
    await responder(1, 'si');
    await waitFor(() => expect(fila(1)).toBeNull());
    expect(screen.getByTestId('ingresos-borrar-1-error')).toHaveTextContent(/No pudimos confirmar/);
  });

  it.each([
    ['un rechazo con motivo', () => borrarMock.mockRejectedValue(new ApiError(409, 'x', 'Ese cobro está en uso.')), 'Ese cobro está en uso.'],
    ['la ruta que no está', () => borrarMock.mockResolvedValue({ status: 'no_disponible' }), 'Todavía no se puede borrar ingresos en tu copiloto.'],
  ])('%s: lo dice en la fila y no relee', async (_caso, preparar, texto) => {
    preparar();
    await montada();
    await preguntarBorrado(1);
    await responder(1, 'si');
    await waitFor(() => expect(screen.getByTestId('ingresos-borrar-1-error')).toHaveTextContent(texto));
    expect(listarMock).toHaveBeenCalledTimes(1);
  });

  it('buscar y volver deja la pregunta abierta', async () => {
    await montada();
    await preguntarBorrado(1);
    await tipear('ingresos-busqueda-input', 'pan');
    await waitFor(() => expect(id('ingresos-borrar-1-confirmar')).toBeNull(), { timeout: 3000 });
    await tipear('ingresos-busqueda-input', '');
    await waitFor(() => expect(id('ingresos-borrar-1-confirmar')).toBeTruthy(), { timeout: 3000 });
    expect(borrarMock).not.toHaveBeenCalled();
  });
});
