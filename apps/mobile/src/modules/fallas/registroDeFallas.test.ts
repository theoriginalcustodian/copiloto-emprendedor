import { ApiError, apiClient } from '@copiloto/core';
import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  armarFalla,
  CLAVE_FALLAS,
  enviarPendientes,
  ESPERA_GUARDADO_MS,
  fijarRutaActual,
  instalarCapturaGlobal,
  registrarFalla,
  type Manejador,
} from './registroDeFallas';

const mockConfig: { expoConfig?: { version?: string } } = {};
jest.mock('expo-constants', () => ({
  __esModule: true,
  default: {
    get expoConfig() {
      return mockConfig.expoConfig;
    },
  },
}));

const cola = async () => JSON.parse((await AsyncStorage.getItem(CLAVE_FALLAS)) ?? '[]') as { tipo: string }[];
const conNombre = (nombre: string) => Object.assign(new Error('x'), { name: nombre, stack: `${nombre}: x\n    at f (app.js:1:2)` });

let post: jest.SpyInstance;

// El doble de AsyncStorage ya es `jest.fn`: `restoreAllMocks` no le devuelve su implementación.
let arreglar: (() => void)[] = [];
function romper(metodo: 'getItem' | 'setItem', falla: () => Promise<never>) {
  const mock = AsyncStorage[metodo] as jest.Mock;
  const original = mock.getMockImplementation()!;
  mock.mockImplementation(falla);
  arreglar.push(() => mock.mockImplementation(original));
}
const roto = () => Promise.reject(new Error('roto'));

beforeEach(async () => {
  await AsyncStorage.clear();
  mockConfig.expoConfig = { version: '1.2.3' };
  fijarRutaActual('/');
  post = jest.spyOn(apiClient, 'post').mockResolvedValue({ recibida: true });
});

afterEach(() => {
  arreglar.forEach((f) => f());
  arreglar = [];
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('armarFalla', () => {
  const PRIVADO = 'Juan Pérez 20-12345678-9';

  it.each([
    ['de una línea', PRIVADO],
    ['de varias líneas, alguna con forma de posición', `${PRIVADO}\n    at Juan Pérez:20:12345678\nfin`],
  ])('(a) el mensaje %s no está en ningún campo', (_caso, mensaje) => {
    const falla = armarFalla(new TypeError(mensaje), 'render');
    expect(falla.tipo).toBe('TypeError');
    expect(falla.pila.length).toBeGreaterThan(0);
    expect(JSON.stringify(falla)).not.toContain('Juan');
    expect(JSON.stringify(falla)).not.toContain('12345678');
  });

  it('(a) si el mensaje cambió después de armarse la pila, no va ninguna línea', () => {
    const error = new Error(`${PRIVADO}\n    at Juan:1:2`);
    void error.stack;
    error.message = 'otro';
    expect(armarFalla(error, 'render').pila).toEqual([]);
  });

  it('(b) de una pila larga quedan las primeras 5 líneas con forma, sin espacios al principio', () => {
    const error = new Error('x');
    const lineas = Array.from({ length: 12 }, (_, i) => `    at f${i} (index.android.bundle:1:${i})`);
    error.stack = ['Error: x', '    at sinPosicion (native)', `    at ${'a'.repeat(200)}:1:2`, ...lineas].join('\n');
    expect(armarFalla(error, 'global').pila).toEqual(lineas.slice(0, 5).map((l) => l.trim()));
  });

  it.each([['un texto', 'Juan'], ['null', null], ['un objeto sin nombre', {}], ['un objeto con nombre', { name: 'Juan' }]])(
    '(c) %s lanzado: ErrorDesconocido y pila vacía',
    (_caso, lanzado) => {
      expect(armarFalla(lanzado, 'render')).toMatchObject({ tipo: 'ErrorDesconocido', pila: [] });
    },
  );

  it('(c) un Error con un nombre sin forma de clase: ErrorDesconocido', () => {
    expect(armarFalla(conNombre('Juan Pérez'), 'render').tipo).toBe('ErrorDesconocido');
  });

  it.each([[undefined], [{}], [{ version: '1.0' }]])('(j) sin versión con forma (%j) va 0.0.0', (expoConfig) => {
    mockConfig.expoConfig = expoConfig;
    expect(armarFalla(new Error('x'), 'render').version).toBe('0.0.0');
  });

  it('(j) una ruta sin la forma va como /', () => {
    fijarRutaActual('/gastos');
    expect(armarFalla(new Error('x'), 'render')).toMatchObject({ ruta: '/gastos', version: '1.2.3' });
    fijarRutaActual('/Algo/otro');
    expect(armarFalla(new Error('x'), 'render').ruta).toBe('/');
  });
});

describe('cola', () => {
  it('(d) la misma falla dos veces queda una; seis distintas a la vez quedan cinco', async () => {
    const error = conNombre('A');
    await registrarFalla(error, 'render');
    await registrarFalla(error, 'render');
    expect(await cola()).toHaveLength(1);

    await AsyncStorage.clear();
    await Promise.all(['A', 'B', 'C', 'D', 'E', 'F'].map((n) => registrarFalla(conNombre(n), 'global')));
    expect((await cola()).map((f) => f.tipo)).toEqual(['A', 'B', 'C', 'D', 'E']);
  });

  it.each([['ilegible', '{'], ['de otra forma', '{"a":1}'], ['con entradas de otra forma', '[{"mensaje":"Juan"},null]']])(
    'una cola %s cuenta como vacía y no se manda',
    async (_caso, guardado) => {
      await AsyncStorage.setItem(CLAVE_FALLAS, guardado);
      await enviarPendientes();
      expect(post).not.toHaveBeenCalled();
      await registrarFalla(conNombre('A'), 'render');
      expect((await cola()).map((f) => f.tipo)).toEqual(['A']);
    },
  );

  it('de una entrada guardada sólo viajan los campos del contrato', async () => {
    const falla = armarFalla(conNombre('A'), 'render');
    await AsyncStorage.setItem(CLAVE_FALLAS, JSON.stringify([{ ...falla, mensaje: 'Juan' }]));
    await enviarPendientes();
    expect(post).toHaveBeenCalledWith('/app/fallas', falla);
  });
});

describe('envío', () => {
  const dos = async () => {
    await registrarFalla(conNombre('A'), 'render');
    await registrarFalla(conNombre('B'), 'render');
  };

  it('(e) 202: manda en orden y la cola queda vacía', async () => {
    await dos();
    await enviarPendientes();
    expect(post.mock.calls.map(([, f]) => (f as { tipo: string }).tipo)).toEqual(['A', 'B']);
    expect(await cola()).toEqual([]);
  });

  it('(e) 422: la saca y sigue con la próxima', async () => {
    await dos();
    post.mockRejectedValueOnce(new ApiError(422, 'forma'));
    await enviarPendientes();
    expect(post).toHaveBeenCalledTimes(2);
    expect(await cola()).toEqual([]);
  });

  it.each([429, 401, 403, 404, 405, 503, 'sin red'] as const)('(e) %s: queda guardada y el envío se corta', async (caso) => {
    await dos();
    post.mockRejectedValue(caso === 'sin red' ? new TypeError('sin red') : new ApiError(caso, 'x'));
    await enviarPendientes();
    expect(post).toHaveBeenCalledTimes(1);
    expect(await cola()).toHaveLength(2);
  });

  it('(e) una respuesta buena que no dice «recibida» no la saca', async () => {
    await dos();
    post.mockResolvedValue(undefined);
    await enviarPendientes();
    expect(await cola()).toHaveLength(2);
  });

  it('(f) dos llamadas a la vez: un pedido por falla', async () => {
    await dos();
    const primera = enviarPendientes();
    expect(enviarPendientes()).toBe(primera);
    await primera;
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('(i) con el almacenamiento roto nada lanza', async () => {
    romper('getItem', roto);
    romper('setItem', roto);
    await expect(registrarFalla(conNombre('A'), 'render')).resolves.toBeUndefined();
    await expect(enviarPendientes()).resolves.toBeUndefined();
  });

  it('si no se puede sacar de la cola, cada falla se manda una sola vez por envío', async () => {
    await dos();
    romper('setItem', roto);
    await enviarPendientes();
    expect(post).toHaveBeenCalledTimes(2);
  });
});

describe('captura global', () => {
  function instalar() {
    const anterior = jest.fn<void, [unknown, boolean?]>();
    let actual: Manejador = anterior;
    const eu = {
      getGlobalHandler: () => actual,
      setGlobalHandler: (m: Manejador) => {
        actual = m;
      },
    };
    instalarCapturaGlobal(eu);
    instalarCapturaGlobal(eu);
    return { anterior, lanzar: (e: unknown, fatal?: boolean) => actual(e, fatal) };
  }

  it('(g) llama una vez al anterior, con lo mismo y después de guardar', async () => {
    const { anterior, lanzar } = instalar();
    const error = conNombre('A');
    let guardadas = -1;
    const listo = new Promise<void>((ok) =>
      anterior.mockImplementation(() => {
        void cola().then((c) => {
          guardadas = c.length;
          ok();
        });
      }),
    );
    lanzar(error, true);
    expect(anterior).not.toHaveBeenCalled();
    await listo;
    expect(anterior).toHaveBeenCalledTimes(1);
    expect(anterior).toHaveBeenCalledWith(error, true);
    expect(guardadas).toBe(1);
  });

  it('(g) si guardar no termina, el anterior se llama al cumplirse 1 segundo', async () => {
    jest.useFakeTimers();
    let soltar!: () => void;
    romper('getItem', () => new Promise<never>((_ok, mal) => (soltar = () => mal(new Error('roto')))));
    const { anterior, lanzar } = instalar();
    lanzar(conNombre('A'), false);
    await jest.advanceTimersByTimeAsync(ESPERA_GUARDADO_MS - 1);
    expect(anterior).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(anterior).toHaveBeenCalledTimes(1);
    soltar();
  });
});
