import { act, renderHook, waitFor } from '@testing-library/react-native';

// Jest (jest-expo) — describe/it/expect/jest son globales, no se importan de vitest.

/**
 * Partial mock de `@copiloto/core`: reusa las clases de error REALES (`UnauthorizedError` /
 * `ForbiddenError`) para que el `instanceof` que hace `SessionProvider` contra el MISMO módulo
 * mockeado siga funcionando — sólo se reemplazan `login`/`me` por fns espiables. Port de
 * `_staging/documed/apps/mobile/src/modules/auth/session.test.tsx` (mismo patrón).
 */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    aceptarLegal: jest.fn(),
    registrarCuenta: jest.fn(),
    apiReal: {
      ...actual.apiReal,
      login: jest.fn(),
      me: jest.fn(),
      ensureOauthTenant: jest.fn(),
    },
  };
});

// Este archivo no ejercita el camino Google, pero `SessionProvider` importa `oauth.ts` -> el módulo
// nativo de sign-in a nivel de módulo -- sin mockear, `TurboModuleRegistry.getEnforcing` explota en
// el entorno de test (no hay binario nativo). Mismo mock mínimo que `oauth.test.ts`/`PantallaLogin.test.tsx`.
jest.mock('@react-native-google-signin/google-signin', () => ({
  GoogleSignin: { configure: jest.fn(), hasPlayServices: jest.fn().mockResolvedValue(true), signIn: jest.fn() },
  isSuccessResponse: (r: { type: string }) => r.type === 'success',
}));

import {
  aceptarLegal,
  ApiError,
  apiReal as api,
  ForbiddenError,
  LEGAL_VERSION,
  registrarCuenta,
  UnauthorizedError,
  type MeResponse,
} from '@copiloto/core';
import { GoogleSignin } from '@react-native-google-signin/google-signin';

import { almacenTokens } from '../../adapters/almacen';
import { ESPERA_MAXIMA_ACEPTACION_MS, SessionProvider } from './SessionProvider';
import { useSession } from './useSession';

// La sesión es compartida vía contexto: el hook se consume SIEMPRE dentro de <SessionProvider>.
const wrapper = SessionProvider;

describe('useSession (vía SessionProvider)', () => {
  beforeEach(async () => {
    await almacenTokens.limpiar();
    jest.mocked(api.login).mockReset();
    jest.mocked(api.me).mockReset();
  });

  it('sin token persistido -> anon (nunca llama a /me), primeraVez true (BL-X10 fila 2)', async () => {
    const { result } = await renderHook(() => useSession(), { wrapper });
    await waitFor(() => expect(result.current.estado).toBe('anon'));
    expect(api.me).not.toHaveBeenCalled();
    expect(result.current.primeraVez).toBe(true);
  });

  it('con token persistido válido -> autenticado (chequeo de montaje vía /me) y expone la identidad', async () => {
    await almacenTokens.guardarToken('tok-valido');
    jest.mocked(api.me).mockResolvedValueOnce({ cliente_id: 'cli-1', email: 'emprendedor@copiloto.test', es_admin: false, mp_connected: false, composio_connected: [], legal_aceptado: false, legal_version_aceptada: null });

    const { result } = await renderHook(() => useSession(), { wrapper });

    await waitFor(() => expect(result.current.estado).toBe('autenticado'));
    expect(api.me).toHaveBeenCalled();
    expect(result.current.me).toEqual({ cliente_id: 'cli-1', email: 'emprendedor@copiloto.test', es_admin: false, mp_connected: false, composio_connected: [], legal_aceptado: false, legal_version_aceptada: null });
  });

  it('login exitoso -> autenticado', async () => {
    jest.mocked(api.login).mockResolvedValueOnce({
      access_token: 'nuevo-token',
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: 'r',
      user: {},
      weak_password: null,
    });
    jest.mocked(api.me).mockResolvedValueOnce({ cliente_id: 'cli-1', email: 'emprendedor@copiloto.test', es_admin: false, mp_connected: false, composio_connected: [], legal_aceptado: false, legal_version_aceptada: null });

    const { result } = await renderHook(() => useSession(), { wrapper });
    await waitFor(() => expect(result.current.estado).toBe('anon'));

    let loginResult: Awaited<ReturnType<typeof result.current.login>> | undefined;
    await act(async () => {
      loginResult = await result.current.login('a@a.com', 'secreta');
    });

    expect(loginResult).toEqual({ ok: true });
    expect(result.current.estado).toBe('autenticado');
    expect(result.current.primeraVez).toBe(false);
  });

  it('login con 401 -> error de credenciales, estado queda anon', async () => {
    jest.mocked(api.login).mockRejectedValueOnce(new UnauthorizedError('bad creds'));

    const { result } = await renderHook(() => useSession(), { wrapper });
    await waitFor(() => expect(result.current.estado).toBe('anon'));

    let loginResult: Awaited<ReturnType<typeof result.current.login>> | undefined;
    await act(async () => {
      loginResult = await result.current.login('a@a.com', 'mala');
    });

    expect(loginResult).toEqual({ ok: false, error: 'credenciales' });
    expect(result.current.estado).toBe('anon');
  });

  it('un 403 en /me NO es lo mismo que un 401: login ok pero /me responde 403 -> no-habilitada', async () => {
    // 401 -> 'anon' (mostrar login); 403 -> 'no-habilitada' (mostrar login CON aviso: la cuenta
    // existe pero no está habilitada). Confundirlos deja al usuario mirando un login que "no
    // funciona", tipeando la contraseña correcta una y otra vez, sin ninguna pista de que el
    // problema no es su contraseña.
    jest.mocked(api.login).mockResolvedValueOnce({
      access_token: 'tok',
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: 'r',
      user: {},
      weak_password: null,
    });
    jest.mocked(api.me).mockRejectedValueOnce(new ForbiddenError('sin tenant'));

    const { result } = await renderHook(() => useSession(), { wrapper });
    await waitFor(() => expect(result.current.estado).toBe('anon'));

    let loginResult: Awaited<ReturnType<typeof result.current.login>> | undefined;
    await act(async () => {
      loginResult = await result.current.login('a@a.com', 'secreta');
    });

    expect(loginResult).toEqual({ ok: false, error: 'no-habilitada' });
    expect(result.current.estado).toBe('no-habilitada');
  });

  it('error de red en login -> aviso genérico, estado queda anon', async () => {
    jest.mocked(api.login).mockRejectedValueOnce(new Error('network down'));

    const { result } = await renderHook(() => useSession(), { wrapper });
    await waitFor(() => expect(result.current.estado).toBe('anon'));

    let loginResult: Awaited<ReturnType<typeof result.current.login>> | undefined;
    await act(async () => {
      loginResult = await result.current.login('a@a.com', 'secreta');
    });

    expect(loginResult).toEqual({ ok: false, error: 'red' });
    expect(result.current.estado).toBe('anon');
  });

  it('logout limpia token, identidad y vuelve a anon', async () => {
    await almacenTokens.guardarToken('tok-valido');
    jest.mocked(api.me).mockResolvedValueOnce({ cliente_id: 'cli-1', email: 'emprendedor@copiloto.test', es_admin: false, mp_connected: false, composio_connected: [], legal_aceptado: false, legal_version_aceptada: null });

    const { result } = await renderHook(() => useSession(), { wrapper });
    await waitFor(() => expect(result.current.estado).toBe('autenticado'));

    await act(() => {
      result.current.logout();
    });

    expect(result.current.estado).toBe('anon');
    expect(result.current.me).toBeNull();
  });
});

/** E1.8 — la aceptación se registra sólo cuando nace la cuenta, e informa: nunca frena el ingreso. */
describe('registro de la aceptación legal al nacer la cuenta (E1.8)', () => {
  const identidad: MeResponse = { cliente_id: 'cli-1', email: 'nueva@copiloto.test', es_admin: false, mp_connected: false, composio_connected: [], legal_aceptado: false, legal_version_aceptada: null };
  const tokens = { access_token: 'tok', token_type: 'bearer', expires_in: 3600, expires_at: 0, refresh_token: 'r', user: {}, weak_password: null };
  const orden: string[] = [];

  beforeEach(async () => {
    await almacenTokens.limpiar();
    orden.length = 0;
    jest.mocked(api.login).mockReset().mockImplementation(async () => {
      orden.push('login');
      return tokens;
    });
    jest.mocked(api.me).mockReset().mockImplementation(async () => {
      orden.push('me');
      return identidad;
    });
    jest.mocked(api.ensureOauthTenant).mockReset().mockResolvedValue({ cliente_id: 'cli-1' });
    jest.mocked(registrarCuenta).mockReset().mockResolvedValue({ ok: true });
    jest.mocked(aceptarLegal).mockReset().mockImplementation(async (version) => {
      orden.push('aceptar');
      return { aceptado: true, version, en: '' };
    });
    jest.mocked(GoogleSignin.signIn).mockReset().mockResolvedValue({ type: 'success', data: { idToken: 'id', user: {} } } as any);
    jest.mocked(GoogleSignin.hasPlayServices).mockReset().mockResolvedValue(true);
    (global as any).fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ access_token: 'tok-g', refresh_token: 'r-g' }) });
    process.env.EXPO_PUBLIC_API_BASE = 'https://copilotoemprendedor.duckdns.org';
  });

  async function sesionAnonima() {
    const { result } = await renderHook(() => useSession(), { wrapper });
    await waitFor(() => expect(result.current.estado).toBe('anon'));
    return result;
  }

  async function altaPorMail() {
    const result = await sesionAnonima();
    let salida: unknown;
    await act(async () => {
      salida = await result.current.registrar('nueva@copiloto.test', 'contraseña1');
    });
    return { result, salida };
  }

  const cuentaNuevaDeGoogle = () => jest.mocked(api.me).mockRejectedValueOnce(new ForbiddenError('sin tenant'));

  async function entrarConGoogle() {
    const result = await sesionAnonima();
    await act(async () => {
      await result.current.loginConGoogle();
    });
    return result;
  }

  it('(a) alta por mail: una sola llamada, con la versión vigente, después de iniciar sesión y antes de cargar /me', async () => {
    const { result, salida } = await altaPorMail();
    expect(salida).toEqual({ ok: true });
    expect(aceptarLegal).toHaveBeenCalledTimes(1);
    expect(aceptarLegal).toHaveBeenCalledWith(LEGAL_VERSION);
    expect(orden).toEqual(['login', 'aceptar', 'me']);
    expect(result.current.estado).toBe('autenticado');
  });

  it('(b) alta rechazada porque el mail ya tenía cuenta: entra con su clave y no registra', async () => {
    jest.mocked(registrarCuenta).mockResolvedValueOnce({ ok: false, motivo: 'rechazada', mensaje: 'x' });
    const { salida } = await altaPorMail();
    expect(salida).toEqual({ ok: true });
    expect(aceptarLegal).not.toHaveBeenCalled();
  });

  it('ingreso por mail de una cuenta existente: no registra', async () => {
    const result = await sesionAnonima();
    await act(async () => {
      await result.current.login('a@a.com', 'secreta');
    });
    expect(aceptarLegal).not.toHaveBeenCalled();
  });

  it('(c) Google con cuenta nueva (403, alta, 200): una llamada', async () => {
    cuentaNuevaDeGoogle();
    const result = await entrarConGoogle();
    expect(aceptarLegal).toHaveBeenCalledTimes(1);
    expect(aceptarLegal).toHaveBeenCalledWith(LEGAL_VERSION);
    expect(result.current.estado).toBe('autenticado');
  });

  it('(d) Google con cuenta existente: ninguna llamada', async () => {
    const result = await entrarConGoogle();
    expect(result.current.estado).toBe('autenticado');
    expect(aceptarLegal).not.toHaveBeenCalled();
  });

  it.each([
    ['la red falla dos veces', () => new Error('sin red'), 2],
    ['el cliente corta por tiempo dos veces', () => new ApiError(408, 'tardó'), 2],
    ['la versión cambió (409), sin reintento', () => new ApiError(409, 'vieja'), 1],
  ])('(f) %s: entra igual', async (_caso, error, llamadas) => {
    jest.mocked(aceptarLegal).mockRejectedValue(error());
    const { result, salida } = await altaPorMail();
    expect(salida).toEqual({ ok: true });
    expect(result.current.estado).toBe('autenticado');
    expect(aceptarLegal).toHaveBeenCalledTimes(llamadas);
    // Lo que «Mi cuenta» usa para seguir ofreciendo aceptar: la identidad cargada no la trae.
    expect(result.current.me?.legal_aceptado).toBe(false);
  });

  it('corte de red una vez: el reintento la deja registrada', async () => {
    jest.mocked(aceptarLegal).mockRejectedValueOnce(new Error('sin red'));
    await altaPorMail();
    expect(aceptarLegal).toHaveBeenCalledTimes(2);
  });

  it('un registro colgado no retiene el ingreso más que la espera máxima', async () => {
    jest.mocked(aceptarLegal).mockImplementation(() => new Promise(() => {}));
    const result = await sesionAnonima();
    jest.useFakeTimers();
    try {
      let salida: unknown;
      await act(async () => {
        const alta = result.current.registrar('nueva@copiloto.test', 'contraseña1');
        await jest.advanceTimersByTimeAsync(ESPERA_MAXIMA_ACEPTACION_MS);
        salida = await alta;
      });
      expect(salida).toEqual({ ok: true });
      expect(result.current.estado).toBe('autenticado');
    } finally {
      jest.useRealTimers();
    }
  });
});
