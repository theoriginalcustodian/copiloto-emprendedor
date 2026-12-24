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
  apiClient,
  apiReal as api,
  configurarApi,
  marcarSesionViva,
  MENSAJE_SESION_EXPIRADA,
  ForbiddenError,
  ESPERA_ARRANQUE_MS,
  LEGAL_VERSION,
  MENSAJE_SIN_CONEXION,
  REINTENTO_SESION_MS,
  registrarCuenta,
  UnauthorizedError,
  type MeResponse,
} from '@copiloto/core';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { GoogleSignin } from '@react-native-google-signin/google-signin';

import { almacenIdentidad, almacenTokens } from '../../adapters/almacen';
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
    jest.mocked(registrarCuenta).mockReset().mockResolvedValue({ ok: true, cuentaNueva: true });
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

  const existente = () => jest.mocked(registrarCuenta).mockResolvedValue({ ok: true, cuentaNueva: false });

  it('E1.27b (c) el alta dice que la cuenta ya existía y la clave es correcta: entra y no registra', async () => {
    existente();
    const { result, salida } = await altaPorMail();
    expect(salida).toEqual({ ok: true });
    expect(result.current.estado).toBe('autenticado');
    expect(aceptarLegal).not.toHaveBeenCalled();
  });

  it('E1.27b (d) cuenta existente y clave equivocada: credenciales, sin registrar', async () => {
    existente();
    jest.mocked(api.login).mockReset().mockRejectedValue(new UnauthorizedError('bad creds'));
    const { salida } = await altaPorMail();
    expect(salida).toEqual({ ok: false, error: 'credenciales' });
    expect(aceptarLegal).not.toHaveBeenCalled();
  });

  async function altaCortadaYReintento(correoDelReintento: string) {
    jest
      .mocked(registrarCuenta)
      .mockReset()
      .mockResolvedValueOnce({ ok: true, cuentaNueva: true })
      .mockResolvedValue({ ok: true, cuentaNueva: false });
    jest.mocked(api.login).mockRejectedValueOnce(new Error('sin red'));
    const { result, salida } = await altaPorMail();
    expect(salida).toEqual({ ok: false, error: 'red' });
    expect(aceptarLegal).not.toHaveBeenCalled();
    let segunda: unknown;
    await act(async () => {
      segunda = await result.current.registrar(correoDelReintento, 'contraseña1');
    });
    expect(segunda).toEqual({ ok: true });
    return result;
  }

  it('E1.27b (k) el ingreso se corta tras crear la cuenta y el reintento la registra una sola vez', async () => {
    const result = await altaCortadaYReintento('nueva@copiloto.test');
    expect(aceptarLegal).toHaveBeenCalledTimes(1);

    // Ya registrada: otra alta con el mismo correo (el servidor dice que existe) no vuelve a registrar.
    await act(async () => {
      result.current.logout();
    });
    await act(async () => {
      await result.current.registrar('nueva@copiloto.test', 'contraseña1');
    });
    expect(aceptarLegal).toHaveBeenCalledTimes(1);
  });

  it('E1.27b (k) si el reintento es con otro correo, no registra', async () => {
    await altaCortadaYReintento('otra@copiloto.test');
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

  it('(u) el reintento tardío no le registra la aceptación a la cuenta que entró después', async () => {
    jest.useFakeTimers();
    try {
      let fallar: (e: Error) => void = () => {};
      jest.mocked(aceptarLegal).mockReset().mockImplementationOnce(() => new Promise((_ok, no) => { fallar = no; }));
      const result = await sesionAnonima();

      let salida: Promise<unknown> = Promise.resolve();
      await act(async () => {
        salida = result.current.registrar('nueva@copiloto.test', 'contraseña1');
        await jest.advanceTimersByTimeAsync(ESPERA_MAXIMA_ACEPTACION_MS);
        await salida;
      });
      expect(result.current.estado).toBe('autenticado');

      await act(async () => {
        result.current.logout();
      });
      await act(async () => {
        await result.current.login('otra@copiloto.test', 'contraseña2');
      });
      await act(async () => {
        fallar(new Error('sin red'));
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(aceptarLegal).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

/** E1.10 — un corte de red no cierra la sesión, y la app abre sin red. */
describe('arranque sin red (E1.10)', () => {
  const identidadDe = (cliente_id: string): MeResponse => ({ cliente_id, email: `${cliente_id}@copiloto.test`, es_admin: false, mp_connected: false, composio_connected: [], legal_aceptado: true, legal_version_aceptada: LEGAL_VERSION });
  const A = identidadDe('cli-a');
  const NUEVA = { ...A, mp_connected: true };
  const sinRed = () => new TypeError('Network request failed');
  const loginDeB = { access_token: 'tok-b', token_type: 'bearer', expires_in: 3600, expires_at: 0, refresh_token: 'r-b', user: {}, weak_password: null };

  beforeEach(async () => {
    await almacenTokens.limpiar();
    jest.mocked(api.login).mockReset().mockResolvedValue(loginDeB);
    jest.mocked(api.me).mockReset().mockRejectedValue(sinRed());
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  const avanzar = (ms = 0) =>
    act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });
  const llamadasAMe = () => jest.mocked(api.me).mock.calls.length;

  async function arrancar({ conIdentidad }: { conIdentidad: boolean }) {
    await almacenTokens.guardarToken('tok-a');
    await almacenTokens.guardarRefresh('r-a');
    if (conIdentidad) await almacenIdentidad.guardar(A);
    const hook = await renderHook(() => useSession(), { wrapper });
    await avanzar();
    return hook;
  }

  async function sigueLaSesionGuardada() {
    expect(await almacenTokens.leerToken()).toBe('tok-a');
    expect(await almacenTokens.leerRefresh()).toBe('r-a');
  }

  it('(i) con tokens e identidad y sin red: abre con la identidad guardada', async () => {
    const { result } = await arrancar({ conIdentidad: true });
    expect(result.current.estado).toBe('autenticado');
    expect(result.current.me).toEqual(A);
    expect(result.current.avisoSesion).toBeUndefined();
    await sigueLaSesionGuardada();
  });

  it('(j) /me no contesta: a los 5 segundos abre con lo guardado', async () => {
    jest.mocked(api.me).mockReset().mockImplementation(() => new Promise(() => {}));
    const { result } = await arrancar({ conIdentidad: true });
    await avanzar(ESPERA_ARRANQUE_MS - 1);
    expect(result.current.estado).toBe('verificando');
    await avanzar(1);
    expect(result.current.estado).toBe('autenticado');
    expect(result.current.me).toEqual(A);
    expect(llamadasAMe()).toBe(1);
  });

  it('(k) sin identidad guardada y sin red: anon con el aviso, y los tokens siguen', async () => {
    const { result } = await arrancar({ conIdentidad: false });
    expect(result.current.estado).toBe('anon');
    expect(result.current.avisoSesion).toBe(MENSAJE_SIN_CONEXION);
    expect(result.current.primeraVez).toBe(false);
    await sigueLaSesionGuardada();
  });

  it.each([true, false])('(l) vuelve la red (identidad guardada: %s): entra con lo nuevo y no reintenta más', async (conIdentidad) => {
    const { result } = await arrancar({ conIdentidad });
    jest.mocked(api.me).mockResolvedValue(NUEVA);
    await avanzar(REINTENTO_SESION_MS);
    expect(result.current.estado).toBe('autenticado');
    expect(result.current.me).toEqual(NUEVA);
    expect(result.current.avisoSesion).toBeUndefined();
    await avanzar(60_000);
    expect(llamadasAMe()).toBe(2);
    expect(await almacenIdentidad.leer()).toEqual(NUEVA);
  });

  it('(m) después /me da 401: anon, sin tokens ni identidad', async () => {
    const { result } = await arrancar({ conIdentidad: true });
    jest.mocked(api.me).mockRejectedValue(new UnauthorizedError('vencida'));
    await avanzar(REINTENTO_SESION_MS);
    expect(result.current.estado).toBe('anon');
    expect(result.current.me).toBeNull();
    expect(await almacenTokens.leerToken()).toBeNull();
    expect(await almacenTokens.leerRefresh()).toBeNull();
    expect(await almacenIdentidad.leer()).toBeNull();
    await avanzar(60_000);
    expect(llamadasAMe()).toBe(2);
  });

  it('(n) después /me da 403: no-habilitada y se borra la identidad guardada', async () => {
    const { result } = await arrancar({ conIdentidad: true });
    jest.mocked(api.me).mockRejectedValue(new ForbiddenError('sin tenant'));
    await avanzar(REINTENTO_SESION_MS);
    expect(result.current.estado).toBe('no-habilitada');
    expect(result.current.me).toBeNull();
    expect(await almacenIdentidad.leer()).toBeNull();
    await avanzar(60_000);
    expect(llamadasAMe()).toBe(2);
  });

  it('(o) entra otra cuenta y /me falla por red: no se muestra ni queda la identidad de la anterior', async () => {
    const { result } = await arrancar({ conIdentidad: true });
    let salida: unknown;
    await act(async () => {
      salida = await result.current.login('b@copiloto.test', 'secreta');
    });
    expect(salida).toEqual({ ok: false, error: 'red' });
    expect(result.current.estado).toBe('anon');
    expect(result.current.me).toBeNull();
    expect(await almacenIdentidad.leer()).toBeNull();
    expect(await almacenTokens.leerToken()).toBe('tok-b');
    const antes = llamadasAMe();
    await avanzar(60_000);
    expect(llamadasAMe()).toBe(antes);
  });

  it('(p) salir con un /me en vuelo que después contesta bien: sigue en anon, sin identidad ni reintentos', async () => {
    let contestar: (me: MeResponse) => void = () => {};
    jest.mocked(api.me).mockReset().mockImplementation(() => new Promise((ok) => { contestar = ok; }));
    const { result } = await arrancar({ conIdentidad: true });
    await avanzar(ESPERA_ARRANQUE_MS);
    await act(async () => {
      result.current.logout();
    });
    await act(async () => {
      contestar(NUEVA);
    });
    await avanzar(60_000);
    expect(result.current.estado).toBe('anon');
    expect(result.current.me).toBeNull();
    expect(await almacenIdentidad.leer()).toBeNull();
    expect(llamadasAMe()).toBe(1);
  });

  it('(q) al desmontar no queda ningún reintento', async () => {
    const hook = await arrancar({ conIdentidad: false });
    await hook.unmount();
    await avanzar(60_000);
    expect(llamadasAMe()).toBe(1);
  });

  it.each([
    ['401', () => new UnauthorizedError('vencida'), 'anon'],
    ['403', () => new ForbiddenError('sin tenant'), 'no-habilitada'],
  ])('(r) después del aviso de sin conexión, /me da %s: el aviso desaparece', async (_status, error, estado) => {
    const { result } = await arrancar({ conIdentidad: false });
    jest.mocked(api.me).mockRejectedValue(error());
    await avanzar(REINTENTO_SESION_MS);
    expect(result.current.estado).toBe(estado);
    expect(result.current.avisoSesion).toBeUndefined();
  });

  it('(s) un ingreso que falla por red no corta los reintentos de la sesión guardada', async () => {
    const { result } = await arrancar({ conIdentidad: false });
    jest.mocked(api.login).mockRejectedValue(sinRed());
    await act(async () => {
      await result.current.login('b@copiloto.test', 'secreta');
    });
    jest.mocked(api.me).mockResolvedValue(NUEVA);
    await avanzar(REINTENTO_SESION_MS);
    expect(result.current.estado).toBe('autenticado');
    expect(result.current.me).toEqual(NUEVA);
    await sigueLaSesionGuardada();
  });
});

describe('la sesión de cada pedido', () => {
  beforeEach(async () => {
    await almacenTokens.limpiar();
    marcarSesionViva();
    jest.mocked(aceptarLegal).mockReset();
    jest.mocked(api.login).mockReset();
    jest.mocked(api.me).mockReset();
  });

  const unRato = () => new Promise((seguir) => setTimeout(seguir, 10));

  it('(m) la marca cambia al limpiar, antes de que termine el borrado, y no al guardar tokens', async () => {
    const antes = almacenTokens.marca();
    const borrado = almacenTokens.limpiar();
    const despues = almacenTokens.marca();
    expect(despues).not.toBe(antes);
    await borrado;
    await almacenTokens.guardarToken('x');
    await almacenTokens.guardarRefresh('x');
    expect(almacenTokens.marca()).toBe(despues);
  });

  it.each([['el pedido', false, 0], ['la renovación', true, 1]])(
    '(ñ) salir con %s en curso: sin aviso de «se cerró por seguridad» y con el mail de quien salió',
    async (_que, enRenovacion, renovaciones) => {
      await almacenTokens.guardarToken('tok-A');
      await almacenTokens.guardarRefresh('rt-A');
      const r = (status: number) => ({ ok: status < 300, status, json: async () => ({}) });
      const envios: string[] = [];
      let soltar!: (respuesta: ReturnType<typeof r>) => void;
      configurarApi({
        tokens: almacenTokens,
        http: {
          enviar: async (p) => {
            envios.push(p.path);
            if (enRenovacion && p.path === '/algo') return r(401);
            return new Promise<ReturnType<typeof r>>((ok) => { soltar = ok; });
          },
        },
      });
      jest.mocked(api.me).mockResolvedValue({ cliente_id: 'c', email: 'ana@x.com' } as MeResponse);
      const { result } = await renderHook(() => useSession(), { wrapper });
      await waitFor(() => expect(result.current.estado).toBe('autenticado'));
      const resultado = apiClient.get('/algo').catch((e: unknown) => e);
      await act(async () => { await unRato(); });

      await act(async () => { result.current.logout(); });
      await act(async () => {
        soltar(r(401));
        await resultado;
      });

      expect(result.current.avisoSesion).not.toBe(MENSAJE_SESION_EXPIRADA);
      expect(result.current.cierreVoluntario).toEqual({ email: 'ana@x.com' });
      expect(envios.filter((path) => path === '/auth/refresh')).toHaveLength(renovaciones);
    },
  );

  it('(n) salir mientras se guardan los tokens del alta: no se registra ninguna aceptación', async () => {
    jest.mocked(registrarCuenta).mockResolvedValue({ ok: true, cuentaNueva: true });
    jest.mocked(api.login).mockResolvedValue({ access_token: 'tok-alta', refresh_token: 'rt-alta' } as never);
    const { result } = await renderHook(() => useSession(), { wrapper });
    await waitFor(() => expect(result.current.estado).toBe('anon'));
    const guardar = AsyncStorage.setItem;
    let soltar!: () => void;
    const espera = new Promise<void>((ok) => { soltar = ok; });
    const doble = AsyncStorage as { setItem: unknown };
    doble.setItem = async (clave: string, valor: string) => {
      if (valor === 'tok-alta') await espera;
      return guardar(clave, valor);
    };
    try {
      let alta!: Promise<unknown>;
      await act(async () => {
        alta = result.current.registrar('ana@x.com', 'secreta');
        await unRato();
      });
      await act(async () => {
        result.current.logout();
        soltar();
        await alta;
      });
    } finally {
      doble.setItem = guardar;
    }
    expect(aceptarLegal).not.toHaveBeenCalled();
  });
});
