import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { deleteAsync } from 'expo-file-system/legacy';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

jest.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/',
  deleteAsync: jest.fn(),
  writeAsStringAsync: jest.fn(),
}));

jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, apiReal: { ...actual.apiReal, login: jest.fn(), me: jest.fn() } };
});

jest.mock('@react-native-google-signin/google-signin', () => ({
  GoogleSignin: { configure: jest.fn(), hasPlayServices: jest.fn().mockResolvedValue(true), signIn: jest.fn() },
  isSuccessResponse: (r: { type: string }) => r.type === 'success',
}));

import {
  apiClient,
  apiReal as api,
  configurarApi,
  NOMBRE_ARCHIVO_DATOS,
  type MeResponse,
} from '@copiloto/core';

import { guardarCuitCacheado, leerCuitCacheado } from '../modules/afip/cuitCache';
import { SessionProvider } from '../modules/auth/SessionProvider';
import { useSession } from '../modules/auth/useSession';
import { almacenClave, almacenTokens } from './almacen';

const CUIT = '20111111112';
const identidad = { cliente_id: 'cli-1', email: 'ana@copiloto.test' } as MeResponse;

beforeEach(async () => {
  jest.mocked(deleteAsync).mockReset().mockResolvedValue(undefined);
  jest.mocked(api.login).mockReset();
  jest.mocked(api.me).mockReset().mockResolvedValue(identidad);
  await AsyncStorage.clear();
});

async function sesionAbierta() {
  await almacenTokens.guardarToken('tok-A');
  await almacenTokens.guardarRefresh('rt-A');
  const hook = await renderHook(() => useSession(), { wrapper: SessionProvider });
  await waitFor(() => expect(hook.result.current.estado).toBe('autenticado'));
  await guardarCuitCacheado(CUIT);
  expect(await leerCuitCacheado()).toBe(CUIT);
  return hook.result;
}

describe('leer cuando el almacenamiento falla', () => {
  it('con `avisarFalla` rechaza; sin eso devuelve null', async () => {
    jest.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('disco')).mockRejectedValueOnce(new Error('disco'));
    await expect(almacenClave.leer('x', { avisarFalla: true })).rejects.toThrow('disco');
    expect(await almacenClave.leer('x')).toBeNull();
    expect(await almacenClave.leer('x', { avisarFalla: true })).toBeNull();
  });
});

describe('al terminar la sesión se olvida lo guardado de la cuenta (E1.10d)', () => {
  it('(a) limpiar() borra el CUIT del alta de ARCA', async () => {
    await guardarCuitCacheado(CUIT);
    await almacenTokens.limpiar();
    expect(await leerCuitCacheado()).toBeNull();
  });

  it('(b) al salir', async () => {
    const sesion = await sesionAbierta();
    await act(async () => { sesion.current.logout(); });
    expect(await leerCuitCacheado()).toBeNull();
  });

  it('(b) al vencer la sesión', async () => {
    const sesion = await sesionAbierta();
    configurarApi({
      tokens: almacenTokens,
      http: { enviar: async () => ({ ok: false, status: 401, json: async () => ({}) }) },
    });
    await act(async () => {
      await apiClient.get('/algo').catch(() => undefined);
    });
    await waitFor(() => expect(sesion.current.estado).toBe('anon'));
    expect(await leerCuitCacheado()).toBeNull();
  });

  it('(b) al entrar otra cuenta sin salir antes', async () => {
    const sesion = await sesionAbierta();
    jest.mocked(api.login).mockResolvedValue({ access_token: 'tok-B', refresh_token: 'rt-B' } as never);
    await act(async () => {
      await sesion.current.login('beto@copiloto.test', 'secreta');
    });
    expect(await leerCuitCacheado()).toBeNull();
    expect(await almacenTokens.leerToken()).toBe('tok-B');
  });

  it('(c) lo que escribe la sesión siguiente, sin esperar el borrado, queda', async () => {
    await Promise.all([almacenTokens.limpiar(), guardarCuitCacheado(CUIT), almacenTokens.guardarToken('tok-B')]);
    expect(await leerCuitCacheado()).toBe(CUIT);
    expect(await almacenTokens.leerToken()).toBe('tok-B');
  });

  it('(d) quedan exactamente las claves de la cuenta nombrada y las del aparato', async () => {
    const seBorran = ['copiloto-token', 'copiloto-refresh', 'copiloto-identidad', 'copiloto-afip-cuit'];
    const quedan = [
      // conversaciones: la clave lleva la cuenta y sólo están en el teléfono
      'copiloto-chat-session-id:cli-1',
      'copiloto-chat-msgs:cli-1:s1',
      'copiloto-soporte-session-id:cli-1:ayuda',
      'copiloto-soporte-msgs:cli-1:ayuda:s1',
      // número al azar que vence a los 10 minutos: borrarlo podría dejar un borrador repetido
      'copiloto-facturacion-idem-key',
      // del aparato, sin datos de nadie
      'odobi-fallas-pendientes',
      'copiloto.tema.skin',
      'odobi-aviso-conectar-google',
      'odobi-calma-dias',
    ];
    for (const clave of [...seBorran, ...quedan]) await AsyncStorage.setItem(clave, 'x');
    await almacenTokens.limpiar();
    expect([...(await AsyncStorage.getAllKeys())].sort()).toEqual([...quedan].sort());
  });

  it('(d) toda escritura local está decidida: si sumás una, decidí si se borra al salir', () => {
    const raiz = join(__dirname, '..');
    const patron = /almacenClave\.guardar\(|AsyncStorage\.setItem\(|writeAsStringAsync\(/g;
    const hay: Record<string, number> = {};
    for (const nombre of readdirSync(raiz, { recursive: true, encoding: 'utf8' })) {
      const ruta = join(raiz, nombre);
      if (!/\.tsx?$/.test(ruta) || /\.test\./.test(ruta)) continue;
      const cantidad = readFileSync(ruta, 'utf8').match(patron)?.length ?? 0;
      if (cantidad > 0) hay[relative(raiz, ruta).split('\\').join('/')] = cantidad;
    }
    expect(hay).toEqual({
      'adapters/almacen.ts': 4,
      'modules/afip/cuitCache.ts': 1,
      'modules/chat/useChat.ts': 2,
      'modules/facturacion/PantallaFacturacion.tsx': 1,
      'modules/fallas/registroDeFallas.ts': 2,
      'modules/misDatos/compartirDatos.ts': 1,
      'modules/soporte/useChatSoporte.ts': 4,
      'theme/EstadoVacio.tsx': 1,
      'theme/ThemeProvider.tsx': 1,
      'util/avisoUnaVez.ts': 1,
    });
  });

  it('(e) pide borrar el archivo de «Descargar mis datos» en el mismo paso, y no lanza si falla', async () => {
    jest.mocked(deleteAsync).mockRejectedValue(new Error('sin permiso'));
    const borrado = almacenTokens.limpiar();
    expect(deleteAsync).toHaveBeenCalledWith(`file:///cache/${NOMBRE_ARCHIVO_DATOS}`, { idempotent: true });
    await expect(borrado).resolves.toBeUndefined();
    expect(NOMBRE_ARCHIVO_DATOS).toBe('odobi-mis-datos.json');
  });
});

describe('al terminar la sesión se borran los temporales de la app (E1.10g)', () => {
  const PEDIDOS = ['Audio', 'ExpoAudio', 'ImagePicker'].map((c) => [`file:///cache/${c}`, { idempotent: true }]);
  const pideLasTres = () => PEDIDOS.forEach((p) => expect(deleteAsync).toHaveBeenCalledWith(...p));

  it('(a) limpiar() pide las tres carpetas en el mismo paso', async () => {
    const borrado = almacenTokens.limpiar();
    pideLasTres();
    await borrado;
  });

  it('(b) si una falla y otra tarda, se piden todas, se espera a la que tarda y no lanza', async () => {
    let soltar!: () => void;
    jest.mocked(deleteAsync).mockImplementation((ruta) => {
      if (ruta.endsWith('/Audio')) return Promise.reject(new Error('sin permiso'));
      if (ruta.endsWith('/ImagePicker')) return new Promise<void>((r) => (soltar = r));
      return Promise.resolve();
    });
    let terminado = false;
    const borrado = almacenTokens.limpiar().then(() => void (terminado = true));
    pideLasTres();
    await new Promise((r) => setTimeout(r, 20));
    expect(terminado).toBe(false);
    soltar();
    await expect(borrado).resolves.toBeUndefined();
  });

  it('(c) al salir', async () => {
    const sesion = await sesionAbierta();
    jest.mocked(deleteAsync).mockClear();
    await act(async () => { sesion.current.logout(); });
    pideLasTres();
  });

  it('(c) al vencer la sesión', async () => {
    const sesion = await sesionAbierta();
    jest.mocked(deleteAsync).mockClear();
    configurarApi({
      tokens: almacenTokens,
      http: { enviar: async () => ({ ok: false, status: 401, json: async () => ({}) }) },
    });
    await act(async () => {
      await apiClient.get('/algo').catch(() => undefined);
    });
    await waitFor(() => expect(sesion.current.estado).toBe('anon'));
    pideLasTres();
  });

  it('(c) al entrar otra cuenta sin salir antes', async () => {
    const sesion = await sesionAbierta();
    jest.mocked(deleteAsync).mockClear();
    jest.mocked(api.login).mockResolvedValue({ access_token: 'tok-B', refresh_token: 'rt-B' } as never);
    await act(async () => {
      await sesion.current.login('beto@copiloto.test', 'secreta');
    });
    pideLasTres();
  });

  it('(d) no se pide borrar nada más', async () => {
    await almacenTokens.limpiar();
    expect(jest.mocked(deleteAsync).mock.calls.map(([ruta]) => ruta).sort()).toEqual(
      [...PEDIDOS.map(([ruta]) => ruta), `file:///cache/${NOMBRE_ARCHIVO_DATOS}`].sort(),
    );
  });
});
