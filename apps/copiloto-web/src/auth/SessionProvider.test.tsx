import { render, screen, waitFor, act } from '@testing-library/react';
import { StrictMode, useEffect, useLayoutEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@copiloto/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@copiloto/core')>()),
  completarMercadoPago: vi.fn(),
}));

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return {
    ...actual,
    api: {
      login: vi.fn(),
      ensureOauthTenant: vi.fn(),
      aceptarLegal: vi.fn(),
      me: vi.fn(),
      catalog: vi.fn(),
      connect: vi.fn(),
      sendChat: vi.fn(),
      getReply: vi.fn(),
    },
  };
});

import { api, ApiError, ForbiddenError, UnauthorizedError } from '../lib/api';
import {
  adoptarCuenta,
  clearToken,
  getIdentidad,
  getRefreshToken,
  getToken,
  setIdentidad,
  setRefreshToken,
  setToken,
  verSesionDeAfuera,
} from './session';
import { SessionProvider } from './SessionProvider';
import { apiClient } from '../lib/api/client';
import { useSession } from './useSession';
import {
  completarMercadoPago,
  LEGAL_VERSION,
  marcarSesionViva,
  MENSAJE_SESION_EXPIRADA,
  MENSAJE_SIN_CONEXION,
  notificarSesionExpirada,
} from '@copiloto/core';

/**
 * BL-X12w — `cierreVoluntario`, gemelo del de mobile (`modules/auth/SessionProvider.tsx`).
 * Integración real (`SessionProvider` real, sólo `lib/api` mockeado), mismo criterio que
 * `AccountScreen.test.tsx`/`useSession.test.ts`.
 */
function Sonda() {
  const { status, me, cierreVoluntario, logout } = useSession();
  return (
    <div>
      <span data-testid="sonda-status">{status}</span>
      {/* BL-X12w (X12WESPERA): expone `me.email` para que el test pueda esperar el sujeto que
          realmente lee en :69 (`cierreVoluntario`, derivado de `me` vía ref) — no un proxy (`status`)
          que puede committear un render antes. */}
      <span data-testid="sonda-email">{me?.email ?? ''}</span>
      <span data-testid="sonda-cierre">{cierreVoluntario ? cierreVoluntario.email : 'null'}</span>
      <button type="button" data-testid="sonda-logout" onClick={logout}>
        salir
      </button>
    </div>
  );
}

describe('SessionProvider — cierreVoluntario (BL-X12w)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.mocked(api.me).mockReset();
  });

  it('logout con sesión válida deja cierreVoluntario con el mail de la cuenta que salió', async () => {
    setToken('tok-valido');
    vi.mocked(api.me).mockResolvedValueOnce({
      cliente_id: 'c1',
      email: 'ana@x.com',
      mp_connected: false,
      composio_connected: [],
      es_admin: false,
      legal_aceptado: true, legal_version_aceptada: LEGAL_VERSION,
    });
    render(
      <SessionProvider>
        <Sonda />
      </SessionProvider>,
    );
    // X12WESPERA: esperar `status` solo no alcanza — `:69` lee `cierreVoluntario`, derivado de `me`
    // vía ref durante el render. Si `me` y `status` no commitean en el mismo render, el click llega
    // un render antes de tiempo y el logout guarda `{ email: null }`. Se espera el sujeto que se lee.
    await waitFor(() => {
      expect(screen.getByTestId('sonda-status')).toHaveTextContent('authed');
      expect(screen.getByTestId('sonda-email')).toHaveTextContent('ana@x.com');
    });

    act(() => screen.getByTestId('sonda-logout').click());

    expect(screen.getByTestId('sonda-status')).toHaveTextContent('anon');
    expect(screen.getByTestId('sonda-cierre')).toHaveTextContent('ana@x.com');
  });

  // Reproductor DETERMINISTA del flaky de #1149 (run 38553332206, `Received: null` en :79). El
  // mecanismo NO es que el click lea la ref vacía (`emailRef` se asigna en el render, antes de que el
  // click sea posible): es que el passive effect de `[status]` que corría `setCierreVoluntario(undefined)`
  // queda PENDIENTE tras el commit de `authed`, y si el logout cae en esa ventana React lo vacía antes de
  // procesar el click → su update queda DESPUÉS del `{ email }` del logout y lo pisa. En producción: un
  // logout dentro de la ventana entre el commit de `authed` y su passive effect perdía el cierre.
  //
  // Sin azar ni temporizadores: el click se dispara desde un LAYOUT effect, que React corre dentro del
  // commit de `authed` y SIEMPRE antes que cualquier passive effect de ese mismo commit. Es la ventana,
  // abierta por construcción. (El primer intento la abría con un render lento + MutationObserver y
  // dependía del scheduler: abría en la corrida aislada y se cerraba dentro del archivo completo.)
  it('logout dentro de la ventana commit(authed) → passive effect NO pierde el cierre voluntario', async () => {
    const pasivosAuthedAlClick: boolean[] = [];
    const pasivos: string[] = [];
    let clicks = 0;
    function SondaEnVentana() {
      const { status, me, cierreVoluntario, logout } = useSession();
      useEffect(() => {
        pasivos.push(status);
      }, [status]);
      useLayoutEffect(() => {
        if (status !== 'authed' || clicks > 0) return;
        clicks += 1;
        pasivosAuthedAlClick.push(pasivos.includes('authed'));
        screen.getByTestId('sonda-logout').click();
      }, [status]);
      return (
        <div>
          <span data-testid="sonda-status">{status}</span>
          <span data-testid="sonda-email">{me?.email ?? ''}</span>
          <span data-testid="sonda-cierre">{cierreVoluntario ? cierreVoluntario.email : 'null'}</span>
          <button type="button" data-testid="sonda-logout" onClick={logout}>
            salir
          </button>
        </div>
      );
    }

    setToken('tok-valido');
    vi.mocked(api.me).mockResolvedValueOnce({
      cliente_id: 'c1',
      email: 'ana@x.com',
      mp_connected: false,
      composio_connected: [],
      es_admin: false,
      legal_aceptado: true,
      legal_version_aceptada: LEGAL_VERSION,
    });
    render(
      <SessionProvider>
        <SondaEnVentana />
      </SessionProvider>,
    );
    await waitFor(() => expect(clicks).toBe(1));

    // Control de ceguera: el click cayó en la ventana (el passive effect de `authed` aún no había
    // corrido). Si no, el test pasaría por ausencia de la condición que dice probar.
    expect(pasivosAuthedAlClick).toEqual([false]);
    expect(screen.getByTestId('sonda-status')).toHaveTextContent('anon');
    // `toHaveTextContent('ana@x.com')` falla si el sujeto está vacío o es la cadena 'null'.
    expect(screen.getByTestId('sonda-cierre')).toHaveTextContent('ana@x.com');
  });

  it('control negativo: arranque limpio (sin token) nunca tiene cierreVoluntario', async () => {
    render(
      <SessionProvider>
        <Sonda />
      </SessionProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('sonda-status')).toHaveTextContent('anon'));
    expect(screen.getByTestId('sonda-cierre')).toHaveTextContent('null');
  });
});

describe('SessionProvider — aceptación legal al crear la cuenta con Google', () => {
  const ME = {
    cliente_id: 'c1',
    email: 'ana@x.com',
    mp_connected: false,
    composio_connected: [],
    es_admin: false,
    legal_aceptado: false,
    legal_version_aceptada: null,
  };
  const RESULTADO = { aceptado: true, version: LEGAL_VERSION, en: '2026-12-23T00:00:00Z' };
  let orden: string[] = [];
  let estados: string[] = [];

  function SondaEstados() {
    const { status } = useSession();
    if (estados[estados.length - 1] !== status) {
      estados.push(status);
      orden.push(status);
    }
    return <span data-testid="sonda-status">{status}</span>;
  }

  function volverDeGoogle() {
    window.location.hash = '#access_token=tok-google&refresh_token=r-google';
    render(
      <SessionProvider>
        <SondaEstados />
      </SessionProvider>,
    );
  }

  const entro = () =>
    waitFor(() => expect(screen.getByTestId('sonda-status')).toHaveTextContent('authed'));

  function cuentaNueva() {
    vi.mocked(api.me)
      .mockImplementationOnce(async () => {
        orden.push('me-403');
        throw new ForbiddenError('sin tenant');
      })
      .mockImplementation(async () => {
        orden.push('me-200');
        return ME;
      });
  }

  beforeEach(() => {
    window.localStorage.clear();
    window.location.hash = '';
    orden = [];
    estados = [];
    vi.mocked(api.login).mockReset();
    vi.mocked(api.me).mockReset();
    vi.mocked(api.ensureOauthTenant)
      .mockReset()
      .mockImplementation(async () => {
        orden.push('ensure');
        return {} as never;
      });
    vi.mocked(api.aceptarLegal)
      .mockReset()
      .mockImplementation(async () => {
        orden.push('aceptar');
        return RESULTADO;
      });
  });

  it('cuenta nueva: crea el tenant, registra la versión vigente y recién ahí queda authed', async () => {
    cuentaNueva();
    volverDeGoogle();
    await entro();

    expect(api.aceptarLegal).toHaveBeenCalledTimes(1);
    expect(api.aceptarLegal).toHaveBeenCalledWith(LEGAL_VERSION);
    expect(orden).toEqual(['checking', 'me-403', 'ensure', 'aceptar', 'me-200', 'authed']);
  });

  it('cuenta existente: no crea tenant ni registra nada', async () => {
    vi.mocked(api.me).mockResolvedValue(ME);
    volverDeGoogle();
    await entro();

    expect(api.ensureOauthTenant).not.toHaveBeenCalled();
    expect(api.aceptarLegal).not.toHaveBeenCalled();
  });

  it('la red falla dos veces: entra igual, con un solo reintento', async () => {
    cuentaNueva();
    vi.mocked(api.aceptarLegal).mockRejectedValue(new TypeError('network down'));
    volverDeGoogle();
    await entro();

    expect(api.aceptarLegal).toHaveBeenCalledTimes(2);
  });

  it('408: cuenta como fallo de red y se reintenta una vez', async () => {
    cuentaNueva();
    vi.mocked(api.aceptarLegal).mockRejectedValue(new ApiError(408, 'timeout'));
    volverDeGoogle();
    await entro();

    expect(api.aceptarLegal).toHaveBeenCalledTimes(2);
  });

  it('409: entra igual y no reintenta', async () => {
    cuentaNueva();
    vi.mocked(api.aceptarLegal).mockRejectedValue(new ApiError(409, 'versión vieja'));
    volverDeGoogle();
    await entro();

    expect(api.aceptarLegal).toHaveBeenCalledTimes(1);
  });

  it('el registro nunca responde: entra igual al vencer el plazo', async () => {
    vi.useFakeTimers();
    try {
      cuentaNueva();
      vi.mocked(api.aceptarLegal).mockReturnValue(new Promise(() => {}));
      volverDeGoogle();

      await act(() => vi.advanceTimersByTimeAsync(3999));
      expect(screen.getByTestId('sonda-status')).toHaveTextContent('checking');
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(screen.getByTestId('sonda-status')).toHaveTextContent('authed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('si falla el alta del tenant no registra y decide /me', async () => {
    vi.mocked(api.me).mockRejectedValue(new ForbiddenError('sin tenant'));
    vi.mocked(api.ensureOauthTenant).mockRejectedValue(new ApiError(500, 'boom'));
    volverDeGoogle();

    await waitFor(() =>
      expect(screen.getByTestId('sonda-status')).toHaveTextContent('no-habilitada'),
    );
    expect(api.aceptarLegal).not.toHaveBeenCalled();
  });

  it('ingreso por correo: no registra', async () => {
    vi.mocked(api.login).mockResolvedValueOnce({
      access_token: 'tok',
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: 'r',
      user: {},
      weak_password: null,
    });
    vi.mocked(api.me).mockResolvedValue(ME);

    function SondaLogin() {
      const { status, login } = useSession();
      return (
        <>
          <span data-testid="sonda-status">{status}</span>
          <button type="button" onClick={() => void login('ana@x.com', 'secreta')}>
            entrar
          </button>
        </>
      );
    }
    render(
      <SessionProvider>
        <SondaLogin />
      </SessionProvider>,
    );
    act(() => screen.getByRole('button', { name: 'entrar' }).click());
    await entro();

    expect(api.ensureOauthTenant).not.toHaveBeenCalled();
    expect(api.aceptarLegal).not.toHaveBeenCalled();
  });
});

/** E1.10 — abrir sin red, reintentar, y que ninguna respuesta vieja pise la sesión de ahora. */
describe('SessionProvider — sin red (E1.10)', () => {
  const identidad = (email: string) => ({
    cliente_id: `id-${email}`,
    email,
    mp_connected: false,
    composio_connected: [],
    es_admin: false,
    legal_aceptado: true,
    legal_version_aceptada: LEGAL_VERSION,
  });
  const GUARDADA = identidad('guardada@x.com');
  const NUEVA = identidad('nueva@x.com');
  const sinRed = () => new TypeError('Failed to fetch');
  const LOGIN_OK = {
    access_token: 'tok-B',
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: 4_000_000_000,
    refresh_token: 'rt-B',
    user: {},
    weak_password: null,
  };

  function diferido<T>() {
    let resolver!: (valor: T) => void;
    let rechazar!: (error: unknown) => void;
    const promesa = new Promise<T>((ok, mal) => {
      resolver = ok;
      rechazar = mal;
    });
    return { promesa, resolver, rechazar };
  }

  let vistos: string[] = [];
  let ultimoLogin: unknown;

  function Sonda() {
    const { status, me, avisoSesion, login, logout } = useSession();
    vistos.push(me?.email ?? '');
    return (
      <div>
        <span data-testid="status">{status}</span>
        <span data-testid="email">{me?.email ?? ''}</span>
        <span data-testid="aviso">{avisoSesion ?? ''}</span>
        <button type="button" onClick={() => void login('b@x.com', 'inventada').then((r) => (ultimoLogin = r))}>
          entrar
        </button>
        <button type="button" onClick={logout}>
          salir
        </button>
      </div>
    );
  }

  const avanzar = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
  const pulsar = async (nombre: 'entrar' | 'salir') => {
    act(() => screen.getByRole('button', { name: nombre }).click());
    await avanzar();
  };
  const montar = async () => {
    const vista = render(
      <SessionProvider>
        <Sonda />
      </SessionProvider>,
    );
    await avanzar();
    return vista;
  };
  const conSesion = () => {
    setToken('tok-A');
    setRefreshToken('rt-A');
  };
  const estado = (status: string, email = '', aviso = '') => {
    expect(screen.getByTestId('status').textContent).toBe(status);
    expect(screen.getByTestId('email').textContent).toBe(email);
    expect(screen.getByTestId('aviso').textContent).toBe(aviso);
  };
  const llamadasMe = () => vi.mocked(api.me).mock.calls.length;

  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    window.location.hash = '';
    vistos = [];
    ultimoLogin = undefined;
    marcarSesionViva();
    vi.mocked(api.me).mockReset();
    vi.mocked(api.login).mockReset().mockResolvedValue(LOGIN_OK);
    vi.mocked(api.ensureOauthTenant).mockReset().mockResolvedValue({} as never);
    vi.mocked(api.aceptarLegal)
      .mockReset()
      .mockResolvedValue({ aceptado: true, version: LEGAL_VERSION, en: '2026-12-23T00:00:00Z' });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('un `/me` bueno deja la identidad guardada', async () => {
    conSesion();
    vi.mocked(api.me).mockResolvedValue(NUEVA);
    await montar();

    estado('authed', 'nueva@x.com');
    expect(getIdentidad()).toEqual(NUEVA);
  });

  it('(i) con tokens e identidad y `/me` sin red: authed con la identidad guardada', async () => {
    conSesion();
    setIdentidad(GUARDADA);
    vi.mocked(api.me).mockRejectedValue(sinRed());
    await montar();

    estado('authed', 'guardada@x.com');
  });

  it('(j) `/me` no contesta: a los 5 segundos abre con lo guardado, y la respuesta tardía se aplica', async () => {
    conSesion();
    setIdentidad(GUARDADA);
    const colgado = diferido<typeof NUEVA>();
    vi.mocked(api.me).mockReturnValue(colgado.promesa);
    await montar();

    await avanzar(4999);
    estado('checking');
    await avanzar(1);
    estado('authed', 'guardada@x.com');

    await act(async () => colgado.resolver(NUEVA));
    estado('authed', 'nueva@x.com');
  });

  it('(k) sin identidad guardada y sin red: anon con el aviso, y los tokens siguen', async () => {
    conSesion();
    vi.mocked(api.me).mockRejectedValue(sinRed());
    await montar();

    estado('anon', '', MENSAJE_SIN_CONEXION);
    expect(getToken()).toBe('tok-A');
    expect(getRefreshToken()).toBe('rt-A');
  });

  it('(k) sin identidad y `/me` colgado: a los 5 segundos, anon con el aviso', async () => {
    conSesion();
    vi.mocked(api.me).mockReturnValue(new Promise(() => {}));
    await montar();

    await avanzar(5000);
    estado('anon', '', MENSAJE_SIN_CONEXION);
  });

  for (const conIdentidad of [true, false]) {
    it(`(l) ${conIdentidad ? 'con' : 'sin'} identidad: vuelve la red, entra al siguiente reintento y no hay más`, async () => {
      conSesion();
      if (conIdentidad) setIdentidad(GUARDADA);
      vi.mocked(api.me).mockRejectedValueOnce(sinRed()).mockResolvedValue(NUEVA);
      await montar();

      await avanzar(14_999);
      expect(llamadasMe()).toBe(1);
      await avanzar(1);
      estado('authed', 'nueva@x.com');

      await avanzar(60_000);
      expect(llamadasMe()).toBe(2);
    });
  }

  it('sigue reintentando mientras no hay confirmación, de a uno por vez', async () => {
    conSesion();
    vi.mocked(api.me)
      .mockRejectedValueOnce(sinRed())
      .mockRejectedValueOnce(sinRed())
      .mockReturnValue(new Promise(() => {}));
    await montar();

    await avanzar(15_000);
    await avanzar(15_000);
    expect(llamadasMe()).toBe(3);
    await avanzar(60_000);
    expect(llamadasMe()).toBe(3);
  });

  it('(m) después de (i), `/me` da 401: anon, sin tokens ni identidad', async () => {
    conSesion();
    setIdentidad(GUARDADA);
    vi.mocked(api.me).mockRejectedValueOnce(sinRed()).mockRejectedValue(new UnauthorizedError());
    await montar();
    await avanzar(15_000);

    estado('anon');
    expect(getToken()).toBeNull();
    expect(getRefreshToken()).toBeNull();
    expect(getIdentidad()).toBeNull();
    await avanzar(60_000);
    expect(llamadasMe()).toBe(2);
  });

  it('(n) después de (i), `/me` da 403: no-habilitada, sin identidad en pantalla ni guardada', async () => {
    conSesion();
    setIdentidad(GUARDADA);
    vi.mocked(api.me).mockRejectedValueOnce(sinRed()).mockRejectedValue(new ForbiddenError());
    await montar();
    await avanzar(15_000);

    estado('no-habilitada');
    expect(getIdentidad()).toBeNull();
    await avanzar(60_000);
    expect(llamadasMe()).toBe(2);
  });

  it('(o) se entra con otra cuenta y `/me` falla por red: nunca se muestra la anterior ni queda guardada', async () => {
    conSesion();
    setIdentidad(GUARDADA);
    vi.mocked(api.me).mockRejectedValue(sinRed());
    await montar();
    estado('authed', 'guardada@x.com');

    const ingreso = diferido<typeof LOGIN_OK>();
    vi.mocked(api.login).mockReturnValue(ingreso.promesa);
    await pulsar('entrar');
    vistos = []; // lo que se dibuje desde que el servidor acepta la otra cuenta
    await act(async () => ingreso.resolver(LOGIN_OK));
    await avanzar();

    estado('anon');
    expect(ultimoLogin).toEqual({ ok: false, error: 'red' });
    expect(vistos).not.toContain('guardada@x.com');
    expect(getIdentidad()).toBeNull();
    expect(getToken()).toBe('tok-B');
    await avanzar(60_000);
    expect(llamadasMe()).toBe(2); // sin reintentos desde el login
  });

  it('(o) regreso de Google con otra cuenta y sin red: no queda la identidad anterior', async () => {
    conSesion();
    setIdentidad(GUARDADA);
    window.location.hash = '#access_token=tok-google&refresh_token=r-google';
    vi.mocked(api.me).mockRejectedValue(sinRed());
    await montar();

    estado('anon');
    expect(vistos).not.toContain('guardada@x.com');
    expect(getIdentidad()).toBeNull();
  });

  for (const plazoVencido of [false, true]) {
    it(`(p) salir con un \`/me\` en vuelo (${plazoVencido ? 'reintento' : 'primer pedido'}) que después contesta bien`, async () => {
      conSesion();
      setIdentidad(GUARDADA);
      const colgado = diferido<typeof NUEVA>();
      if (plazoVencido) vi.mocked(api.me).mockRejectedValueOnce(sinRed());
      vi.mocked(api.me).mockReturnValue(colgado.promesa);
      await montar();
      await avanzar(plazoVencido ? 15_000 : 5_000);
      const antes = llamadasMe();

      await pulsar('salir');
      await act(async () => colgado.resolver(NUEVA));

      estado('anon');
      expect(getIdentidad()).toBeNull();
      await avanzar(60_000);
      expect(llamadasMe()).toBe(antes);
    });
  }

  it('(q) al desmontar no queda ningún temporizador (reintento pendiente)', async () => {
    conSesion();
    vi.mocked(api.me).mockRejectedValue(sinRed());
    const vista = await montar();

    vista.unmount();
    await avanzar();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('(q) desmontar con el primer `/me` en vuelo: ni plazo ni reintento', async () => {
    conSesion();
    const colgado = diferido<typeof NUEVA>();
    vi.mocked(api.me).mockReturnValue(colgado.promesa);
    const vista = await montar();

    vista.unmount();
    await act(async () => colgado.rechazar(sinRed()));
    await avanzar();
    expect(vi.getTimerCount()).toBe(0);
  });

  for (const [codigo, error, status] of [
    ['401', new UnauthorizedError(), 'anon'],
    ['403', new ForbiddenError(), 'no-habilitada'],
  ] as const) {
    it(`(r) después de (k), \`/me\` da ${codigo}: el aviso de sin conexión desaparece`, async () => {
      conSesion();
      vi.mocked(api.me).mockRejectedValueOnce(sinRed()).mockRejectedValue(error);
      await montar();
      estado('anon', '', MENSAJE_SIN_CONEXION);

      await avanzar(15_000);
      estado(status);
    });
  }

  it('(s) un ingreso que falla por red en el login no corta los reintentos de la sesión guardada', async () => {
    conSesion();
    vi.mocked(api.me).mockRejectedValueOnce(sinRed()).mockResolvedValue(NUEVA);
    vi.mocked(api.login).mockRejectedValue(sinRed());
    await montar();

    await pulsar('entrar');
    expect(ultimoLogin).toEqual({ ok: false, error: 'red' });
    expect(getToken()).toBe('tok-A');

    await avanzar(15_000);
    estado('authed', 'nueva@x.com');
  });

  it('la sesión vence con un reintento en vuelo: queda el aviso de vencida y la respuesta se ignora', async () => {
    conSesion();
    setIdentidad(GUARDADA);
    const colgado = diferido<typeof NUEVA>();
    vi.mocked(api.me).mockRejectedValueOnce(sinRed()).mockReturnValue(colgado.promesa);
    await montar();
    await avanzar(15_000);

    act(() => notificarSesionExpirada());
    await act(async () => colgado.resolver(NUEVA));

    estado('anon', '', MENSAJE_SESION_EXPIRADA);
    await avanzar(60_000);
    expect(llamadasMe()).toBe(2);
  });

  const volverDeGoogle = () => {
    window.location.hash = '#access_token=tok-google&refresh_token=r-google';
  };

  it('(t) al volver de Google `/me` falla por red: anon, sin alta ni aceptación, y los tokens siguen', async () => {
    volverDeGoogle();
    // Falla el primer `/me`; si se siguiera de largo, el alta correría igual.
    vi.mocked(api.me).mockRejectedValue(sinRed());
    await montar();

    estado('anon');
    expect(api.ensureOauthTenant).not.toHaveBeenCalled();
    expect(api.aceptarLegal).not.toHaveBeenCalled();
    expect(getToken()).toBe('tok-google');
    expect(getRefreshToken()).toBe('r-google');
  });

  it('(u) aceptación colgada: la primera falla cuando ya hay otra cuenta, y no se reintenta', async () => {
    volverDeGoogle();
    const aceptacion = diferido<never>();
    vi.mocked(api.me).mockRejectedValueOnce(new ForbiddenError()).mockResolvedValue(NUEVA);
    vi.mocked(api.aceptarLegal).mockReturnValueOnce(aceptacion.promesa);
    await montar();

    await avanzar(4000);
    estado('authed', 'nueva@x.com');
    await pulsar('salir');
    await pulsar('entrar');
    estado('authed', 'nueva@x.com');

    await act(async () => aceptacion.rechazar(sinRed()));
    await avanzar();
    expect(api.aceptarLegal).toHaveBeenCalledTimes(1);
  });

  it('StrictMode (efecto de montaje repetido): la cuenta nueva de Google termina authed', async () => {
    volverDeGoogle();
    let hayTenant = false;
    vi.mocked(api.ensureOauthTenant).mockImplementation(async () => {
      hayTenant = true;
      return {} as never;
    });
    vi.mocked(api.me).mockImplementation(async () => {
      if (!hayTenant) throw new ForbiddenError();
      return NUEVA;
    });
    render(
      <StrictMode>
        <SessionProvider>
          <Sonda />
        </SessionProvider>
      </StrictMode>,
    );
    await avanzar();

    estado('authed', 'nueva@x.com');
  });
});

describe('SessionProvider — salir con pedidos en curso', () => {
  beforeEach(() => {
    window.localStorage.clear();
    marcarSesionViva();
    vi.mocked(api.me).mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const r = (status: number) => ({ ok: status < 300, status, json: async () => ({}) }) as Response;

  it.each([['el pedido', false, 0], ['la renovación', true, 1]])(
    '(ñ) con %s en curso: sin aviso de «se cerró por seguridad» y con el mail de quien salió',
    async (_que, enRenovacion, renovaciones) => {
      setToken('tok-A');
      setRefreshToken('rt-A');
      vi.mocked(api.me).mockResolvedValueOnce({
        cliente_id: 'c1',
        email: 'ana@x.com',
        mp_connected: false,
        composio_connected: [],
        es_admin: false,
        legal_aceptado: true, legal_version_aceptada: LEGAL_VERSION,
      });
      const envios: string[] = [];
      let soltar!: (respuesta: Response) => void;
      vi.stubGlobal('fetch', async (url: unknown) => {
        envios.push(String(url));
        if (enRenovacion && String(url).endsWith('/algo')) return r(401);
        return new Promise<Response>((ok) => { soltar = ok; });
      });
      const sonda: { aviso?: string } = {};
      function Aviso() {
        sonda.aviso = useSession().avisoSesion;
        return null;
      }
      render(
        <SessionProvider>
          <Sonda />
          <Aviso />
        </SessionProvider>,
      );
      await waitFor(() => expect(screen.getByTestId('sonda-email')).toHaveTextContent('ana@x.com'));
      const resultado = apiClient.get('/algo').catch((e: unknown) => e);
      await act(async () => { await new Promise((seguir) => setTimeout(seguir, 0)); });

      act(() => screen.getByTestId('sonda-logout').click());
      await act(async () => {
        soltar(r(401));
        await resultado;
      });

      expect(sonda.aviso).toBeUndefined();
      expect(screen.getByTestId('sonda-cierre')).toHaveTextContent('ana@x.com');
      expect(envios.filter((url) => url.includes('/auth/refresh'))).toHaveLength(renovaciones);
    },
  );
});

describe('SessionProvider — cada cuenta que entra empieza limpia (E1.10e)', () => {
  const cuenta = (id: string) => ({
    cliente_id: id,
    email: `${id}@x.com`,
    mp_connected: false,
    composio_connected: [],
    es_admin: false,
    legal_aceptado: true,
    legal_version_aceptada: LEGAL_VERSION,
  });
  const CHAT = 'copiloto-chat-msgs:prueba';
  let alMontar: Array<string | null> = [];

  /** Como el chat: lee lo guardado en su primer render, y sólo existe con la sesión abierta. */
  function Chat() {
    const [guardado] = useState(() => window.localStorage.getItem(CHAT));
    alMontar.push(guardado);
    return <span data-testid="chat">{guardado ?? 'limpio'}</span>;
  }

  function Sonda() {
    const { status, login, logout } = useSession();
    return (
      <div>
        <span data-testid="status">{status}</span>
        {status === 'authed' && <Chat />}
        <button type="button" onClick={() => void login('x@x.com', 'inventada')}>
          entrar
        </button>
        <button type="button" onClick={logout}>
          salir
        </button>
      </div>
    );
  }

  const montar = () =>
    render(
      <StrictMode>
        <SessionProvider>
          <Sonda />
        </SessionProvider>
      </StrictMode>,
    );
  const esperar = (status: string) =>
    waitFor(() => expect(screen.getByTestId('status').textContent).toBe(status));
  const pulsar = (nombre: 'entrar' | 'salir') =>
    act(async () => screen.getByRole('button', { name: nombre }).click());

  /** Lo que dejó la cuenta A en este navegador, con su sesión abierta. */
  const sesionDeA = () => {
    adoptarCuenta('A');
    window.localStorage.setItem(CHAT, 'de A');
    setToken('tok-A');
    setRefreshToken('rt-A');
  };

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.location.hash = '';
    alMontar = [];
    marcarSesionViva();
    vi.mocked(api.me).mockReset().mockResolvedValue(cuenta('A'));
    vi.mocked(api.login).mockReset().mockResolvedValue({ access_token: 'tok-n', refresh_token: 'rt-n' } as never);
    vi.mocked(api.ensureOauthTenant).mockReset().mockResolvedValue({} as never);
  });

  async function salirYEntrar(otra: string) {
    sesionDeA();
    montar();
    await esperar('authed');
    await pulsar('salir');
    alMontar = [];
    vi.mocked(api.me).mockResolvedValue(cuenta(otra));
    await pulsar('entrar');
    await esperar('authed');
  }

  it('(e) sale A y entra B: lo de adentro se monta limpio', async () => {
    await salirYEntrar('B');
    expect(alMontar).not.toContain('de A');
    expect(screen.getByTestId('chat').textContent).toBe('limpio');
  });

  it('(f) A sale y vuelve a entrar: sigue donde estaba', async () => {
    await salirYEntrar('A');
    expect(screen.getByTestId('chat').textContent).toBe('de A');
  });

  it('(g) la sesión de A vence y A vuelve: sigue donde estaba', async () => {
    sesionDeA();
    montar();
    await esperar('authed');
    act(() => {
      clearToken();
      notificarSesionExpirada();
    });
    await esperar('anon');
    await pulsar('entrar');
    await esperar('authed');
    expect(screen.getByTestId('chat').textContent).toBe('de A');
  });

  it.each([
    ['A anotada', true],
    ['ninguna anotada', false],
  ])('(h) sin red con la identidad de B y %s: limpio al montarse', async (_caso, anotada) => {
    sesionDeA();
    if (!anotada) window.localStorage.removeItem('copiloto-cuenta-local');
    setIdentidad(cuenta('B'));
    vi.mocked(api.me).mockRejectedValue(new TypeError('Failed to fetch'));
    montar();
    await esperar('authed');
    expect(alMontar).not.toContain('de A');
  });

  it('(h2) sin red con B anotada: sigue donde estaba', async () => {
    adoptarCuenta('B');
    window.localStorage.setItem(CHAT, 'de B');
    setToken('tok-B');
    setIdentidad(cuenta('B'));
    vi.mocked(api.me).mockRejectedValue(new TypeError('Failed to fetch'));
    montar();
    await esperar('authed');
    expect(screen.getByTestId('chat').textContent).toBe('de B');
  });

  it('(k) regreso de Google con B y A anotada: limpio al montarse', async () => {
    sesionDeA();
    window.location.hash = '#access_token=tok-google&refresh_token=r-google';
    vi.mocked(api.me).mockResolvedValue(cuenta('B'));
    montar();
    await esperar('authed');
    expect(alMontar).not.toContain('de A');
  });

  it('(l) una cuenta sin permiso no se anota ni borra nada', async () => {
    sesionDeA();
    vi.mocked(api.me).mockRejectedValue(new ForbiddenError());
    montar();
    await esperar('no-habilitada');
    expect(window.localStorage.getItem(CHAT)).toBe('de A');
    expect(window.localStorage.getItem('copiloto-cuenta-local')).toBe('A');
  });
});

describe('SessionProvider — las otras pestañas siguen a la cuenta que entró (E1.10h)', () => {
  const AVISO = 'copiloto-sesion-aviso';
  const cuenta = (id: string) => ({
    cliente_id: id,
    email: `${id}@x.com`,
    mp_connected: false,
    composio_connected: [],
    es_admin: false,
    legal_aceptado: true,
    legal_version_aceptada: LEGAL_VERSION,
  });
  /** `/me` contesta según el token guardado, como el servidor. */
  const segunElToken = async () => cuenta((getToken() ?? '').replace('tok-', ''));
  let montajes = 0;
  let avisos = 0;

  function Adentro() {
    const [numero] = useState(() => (montajes += 1));
    return <span data-testid="adentro">{numero}</span>;
  }

  function Sonda() {
    const { status, me, avisoSesion, primeraVez, login, logout } = useSession();
    return (
      <div>
        <span data-testid="status">{status}</span>
        <span data-testid="email">{me?.email ?? ''}</span>
        <span data-testid="aviso">{avisoSesion ?? ''}</span>
        <span data-testid="primera">{String(primeraVez)}</span>
        {status === 'authed' && <Adentro />}
        <button type="button" onClick={() => void login('b@x.com', 'inventada')}>
          entrar
        </button>
        <button type="button" onClick={logout}>
          salir
        </button>
      </div>
    );
  }

  const texto = (id: string) => screen.getByTestId(id).textContent;
  const esperar = () => act(async () => {});
  const montar = async () => {
    const vista = render(
      <StrictMode>
        <SessionProvider>
          <Sonda />
        </SessionProvider>
      </StrictMode>,
    );
    await esperar();
    return vista;
  };
  const guardar = (id: string) => {
    window.localStorage.setItem('copiloto-token', `tok-${id}`);
    window.localStorage.setItem('copiloto-refresh', `rt-${id}`);
  };
  const cambiarAviso = () => window.localStorage.setItem(AVISO, `otra-${(avisos += 1)}`);
  const llega = (key: string | null) => window.dispatchEvent(new StorageEvent('storage', { key }));
  /** Dos `act`: con uno solo React junta `checking` y `authed`, y no se desmontaría nada. */
  const enOtra = async (hacer: () => void) => {
    act(hacer);
    await esperar();
  };
  const entraEnOtra = (id: string) =>
    enOtra(() => {
      guardar(id);
      cambiarAviso();
      llega(AVISO);
    });
  /** Adentro con la cuenta A y sin pedidos pendientes. */
  const adentroConA = async () => {
    guardar('A');
    const vista = await montar();
    expect(texto('email')).toBe('A@x.com');
    vi.mocked(api.me).mockClear();
    return vista;
  };

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.location.hash = '';
    verSesionDeAfuera();
    marcarSesionViva();
    vi.mocked(api.me).mockReset().mockImplementation(segunElToken);
    vi.mocked(api.login)
      .mockReset()
      .mockResolvedValue({ access_token: 'tok-B', refresh_token: 'rt-B' } as never);
    vi.mocked(api.ensureOauthTenant).mockReset();
    vi.mocked(api.aceptarLegal).mockReset().mockResolvedValue({} as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('(a) entra B en otra: esta pasa a B y lo de adentro se monta de nuevo', async () => {
    await adentroConA();
    const antes = texto('adentro');

    await entraEnOtra('B');

    expect(texto('email')).toBe('B@x.com');
    expect(texto('adentro')).not.toBe(antes);
    await enOtra(() => llega(AVISO)); // el mismo aviso, repetido
    expect(api.me).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'sale en otra',
      () => {
        window.localStorage.removeItem('copiloto-token');
        window.localStorage.removeItem('copiloto-refresh');
        cambiarAviso();
        llega(AVISO);
      },
    ],
    [
      'se vacía todo en otra',
      () => {
        window.localStorage.clear();
        llega(null);
      },
    ],
  ])('(b) %s: pasa al ingreso, sin avisar vencimiento ni pedir nada', async (_caso, hacer) => {
    await adentroConA();

    await enOtra(hacer);

    expect(texto('status')).toBe('anon');
    expect(texto('aviso')).toBe('');
    expect(api.me).not.toHaveBeenCalled();
  });

  it('(c) en el ingreso, entra B en otra: pasa adentro', async () => {
    await montar();
    expect(texto('status')).toBe('anon');

    await entraEnOtra('B');

    expect(texto('status')).toBe('authed');
    expect(texto('email')).toBe('B@x.com');
  });

  it('(d) la renovación en otra pestaña no interrumpe nada', async () => {
    await adentroConA();
    const antes = texto('adentro');

    await enOtra(() => {
      guardar('A2');
      llega('copiloto-token');
      llega('copiloto-refresh');
    });
    await enOtra(() => {
      cambiarAviso();
      llega('copiloto-token'); // se espera el del aviso
    });

    expect(texto('adentro')).toBe(antes);
    expect(api.me).not.toHaveBeenCalled();
  });

  it.each([
    ['vuelve a verse', () => document.dispatchEvent(new Event('visibilitychange'))],
    ['vuelve con `pageshow`', () => window.dispatchEvent(new Event('pageshow'))],
  ])('(e) sin evento de `storage`, la pestaña %s y se pone al día', async (_caso, volver) => {
    await adentroConA();
    const antes = texto('adentro');

    await enOtra(() => {
      guardar('B');
      cambiarAviso();
      volver();
    });

    expect(texto('email')).toBe('B@x.com');
    expect(texto('adentro')).not.toBe(antes);
  });

  it('(f) vuelve a verse sin cambios: nada', async () => {
    await adentroConA();
    const antes = texto('adentro');

    await enOtra(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('pageshow'));
    });

    expect(texto('adentro')).toBe(antes);
    expect(api.me).not.toHaveBeenCalled();
  });

  it('(g) un `/me` de A que contesta tarde no pisa a B', async () => {
    await adentroConA();
    let contestarA!: () => void;
    vi.mocked(api.me).mockImplementationOnce(
      () => new Promise((ok) => (contestarA = () => ok(cuenta('A')))),
    );
    await entraEnOtra('A');

    await entraEnOtra('B');
    await act(async () => contestarA());

    expect(texto('email')).toBe('B@x.com');
  });

  it('(h) primera visita, entra B en otra y no hay red: ingreso con aviso, y luego B', async () => {
    vi.useFakeTimers();
    await montar();
    expect(texto('primera')).toBe('true');
    vi.mocked(api.me).mockRejectedValue(new TypeError('Failed to fetch'));

    await entraEnOtra('B');

    expect(texto('status')).toBe('anon');
    expect(texto('primera')).toBe('false');
    expect(texto('aviso')).toBe(MENSAJE_SIN_CONEXION);

    vi.mocked(api.me).mockImplementation(segunElToken);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(texto('email')).toBe('B@x.com');
  });

  it('(i) entrar y salir acá no se toman como cambios de otra pestaña', async () => {
    await montar();
    const escribir = vi.spyOn(Storage.prototype, 'setItem');
    let alPedir: string[] = [];
    vi.mocked(api.me).mockImplementation(() => {
      alPedir = escribir.mock.calls.slice(-3).map(([clave]) => clave);
      return segunElToken();
    });
    const volver = () =>
      enOtra(() => {
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('pageshow'));
      });

    await act(async () => screen.getByRole('button', { name: 'entrar' }).click());
    const adentro = texto('adentro');
    await volver();

    expect(alPedir).toEqual(['copiloto-token', 'copiloto-refresh', AVISO]);
    expect(api.me).toHaveBeenCalledTimes(1);
    expect(texto('adentro')).toBe(adentro);

    act(() => screen.getByRole('button', { name: 'salir' }).click());
    expect(escribir.mock.calls.at(-1)?.[0]).toBe(AVISO);
    await volver();
    expect(api.me).toHaveBeenCalledTimes(1);
  });

  it('(j) desmontada, ningún evento hace nada', async () => {
    const vista = await adentroConA();
    vista.unmount();

    await enOtra(() => {
      guardar('B');
      cambiarAviso();
      llega(AVISO);
      llega(null);
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('pageshow'));
    });

    expect(api.me).not.toHaveBeenCalled();
  });

  it('(k) cuenta nueva de Google: avisa otra vez después del alta', async () => {
    let conAlta = false;
    let avisoAlDarDeAlta: string | null = null;
    vi.mocked(api.me).mockImplementation(async () => {
      if (!conAlta) throw new ForbiddenError('sin tenant');
      return cuenta('B');
    });
    vi.mocked(api.ensureOauthTenant).mockImplementation(async () => {
      avisoAlDarDeAlta = window.localStorage.getItem(AVISO);
      conAlta = true;
      return {} as never;
    });
    window.location.hash = '#access_token=tok-B&refresh_token=rt-B';

    await montar();

    await waitFor(() => expect(texto('status')).toBe('authed'));
    expect(window.localStorage.getItem(AVISO)).not.toBe(avisoAlDarDeAlta);
  });

  it('(l) entra en otra una cuenta sin permiso, y después una con permiso', async () => {
    await adentroConA();
    vi.mocked(api.me).mockRejectedValueOnce(new ForbiddenError());

    await entraEnOtra('C');
    expect(texto('status')).toBe('no-habilitada');

    await entraEnOtra('B');
    expect(texto('email')).toBe('B@x.com');
  });

  it('(m) con el aviso de sesión vencida a la vista, entra otra pestaña: el aviso se va', async () => {
    await adentroConA();
    await enOtra(() => notificarSesionExpirada());
    expect(texto('aviso')).toBe(MENSAJE_SESION_EXPIRADA);

    await entraEnOtra('B');

    expect(texto('email')).toBe('B@x.com');
    expect(texto('aviso')).toBe('');
  });

  it('(n) recién autenticada y otra pestaña cambia de cuenta: el origen vuelve a «restaurada»', async () => {
    function Origen() {
      const { status, origenSesion } = useSession();
      return <span data-testid="origen">{`${status} ${origenSesion}`}</span>;
    }
    window.location.hash = '#access_token=tok-B&refresh_token=rt-B';
    render(
      <SessionProvider>
        <Origen />
      </SessionProvider>,
    );
    await waitFor(() => expect(texto('origen')).toBe('authed recien-autenticada'));

    await entraEnOtra('A');

    await waitFor(() => expect(texto('origen')).toBe('authed restaurada'));
  });

  it('(o) el alta con Google termina cuando ya se entró con otra cuenta: no se avisa a las demás', async () => {
    let terminarAlta!: () => void;
    vi.mocked(api.me).mockImplementation(async () => {
      if (getToken() === 'tok-G') throw new ForbiddenError('sin tenant');
      return cuenta('B');
    });
    vi.mocked(api.ensureOauthTenant).mockResolvedValue({} as never);
    vi.mocked(api.aceptarLegal).mockImplementation(
      () => new Promise((ok) => (terminarAlta = () => ok({} as never))),
    );
    window.location.hash = '#access_token=tok-G&refresh_token=rt-G';
    await montar();
    await waitFor(() => expect(api.aceptarLegal).toHaveBeenCalled());
    await entraEnOtra('B');
    const aviso = window.localStorage.getItem(AVISO);

    await enOtra(() => terminarAlta());

    expect(window.localStorage.getItem(AVISO)).toBe(aviso);
    expect(texto('email')).toBe('B@x.com');
  });

  it('(p) la pestaña oculta no vuelve a preguntar por la sesión; al mostrarse, sí', async () => {
    await adentroConA();
    const visibilidad = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const cambiaVisibilidad = () => enOtra(() => void document.dispatchEvent(new Event('visibilitychange')));
    guardar('B');
    cambiarAviso();

    await cambiaVisibilidad();
    expect(api.me).not.toHaveBeenCalled();

    visibilidad.mockReturnValue('visible');
    await cambiaVisibilidad();
    expect(texto('email')).toBe('B@x.com');
  });
});

describe('SessionProvider — `alAbrirSesion` de `login` (E1.35b)', () => {
  let entrar: ReturnType<typeof useSession>['login'];
  function Puerta() {
    const { status, login } = useSession();
    entrar = login;
    return <span data-testid="puerta-status">{status}</span>;
  }

  beforeEach(() => {
    window.localStorage.clear();
    vi.mocked(api.login).mockReset().mockResolvedValue({
      access_token: 'tok',
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: 'r',
      user: {},
      weak_password: null,
    });
    vi.mocked(api.me).mockReset().mockResolvedValue({
      cliente_id: 'c1',
      mp_connected: false,
      composio_connected: [],
      es_admin: false,
      legal_aceptado: false,
      legal_version_aceptada: null,
    });
    vi.mocked(api.aceptarLegal).mockReset();
  });

  it.each([
    ['(i) sin el tercer parámetro', undefined],
    ['(j) con uno que se rechaza', () => Promise.reject(new Error('boom'))],
  ])('%s: entra con los mismos pedidos', async (_caso, alAbrirSesion) => {
    render(
      <SessionProvider>
        <Puerta />
      </SessionProvider>,
    );
    let resultado: unknown;
    await act(async () => {
      resultado = await entrar('ana@example.com', 'unaClaveLarga1', alAbrirSesion);
    });

    expect(resultado).toEqual({ ok: true });
    expect(screen.getByTestId('puerta-status')).toHaveTextContent('authed');
    expect(api.login).toHaveBeenCalledTimes(1);
    expect(api.me).toHaveBeenCalledTimes(1);
    expect(api.aceptarLegal).not.toHaveBeenCalled();
  });
});

describe('SessionProvider — vuelta de MercadoPago (E1.7c)', () => {
  let entrar: ReturnType<typeof useSession>['login'];
  let pedidos: string[] = [];
  const aviso = vi.fn();

  /** Como las pantallas: el catálogo se lee recién con la app abierta. */
  function Catalogo() {
    useEffect(() => void api.catalog(), []);
    return null;
  }
  function Puerta() {
    const { status, login } = useSession();
    entrar = login;
    return (
      <>
        <span data-testid="puerta-status">{status}</span>
        {status === 'authed' && <Catalogo />}
      </>
    );
  }
  const montar = () =>
    render(
      <StrictMode>
        <SessionProvider>
          <Puerta />
        </SessionProvider>
      </StrictMode>,
    );

  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, '', '/#mp_vuelta=dato-de-prueba');
    pedidos = [];
    aviso.mockReset();
    vi.stubGlobal('alert', aviso);
    vi.mocked(completarMercadoPago).mockReset();
    vi.mocked(api.catalog).mockReset().mockImplementation(async () => {
      pedidos.push('catalogo');
      return { services: [] } as never;
    });
    vi.mocked(api.me).mockReset().mockResolvedValue({
      cliente_id: 'c1',
      mp_connected: false,
      composio_connected: [],
      es_admin: false,
      legal_aceptado: true,
      legal_version_aceptada: LEGAL_VERSION,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  it('(a)(c)(e) con sesión: una sola llamada, con la dirección ya limpia, y el catálogo después', async () => {
    setToken('tok');
    let terminar: () => void = () => {};
    vi.mocked(completarMercadoPago).mockImplementation(async (vuelta) => {
      pedidos.push(`completar ${vuelta} hash="${window.location.hash}"`);
      await new Promise<void>((resolve) => (terminar = resolve));
      return { status: 'ok' };
    });
    montar();
    await act(async () => {});
    expect(screen.getByTestId('puerta-status')).toHaveTextContent('checking');
    expect(api.catalog).not.toHaveBeenCalled();

    await act(async () => terminar());
    await waitFor(() => expect(screen.getByTestId('puerta-status')).toHaveTextContent('authed'));
    await waitFor(() => expect(api.catalog).toHaveBeenCalled());
    expect(pedidos[0]).toBe('completar dato-de-prueba hash=""');
    expect(completarMercadoPago).toHaveBeenCalledTimes(1);
    expect(aviso).not.toHaveBeenCalled();
  });

  it('(b) sin sesión no llama ni guarda, y al entrar pide conectar de nuevo', async () => {
    vi.mocked(api.login).mockReset().mockResolvedValue({
      access_token: 'tok',
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: 'r',
      user: {},
      weak_password: null,
    });
    montar();
    await act(async () => {});
    expect(screen.getByTestId('puerta-status')).toHaveTextContent('anon');
    expect(window.location.hash).toBe('');
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain('dato-de-prueba');

    await act(async () => {
      await entrar('ana@example.com', 'unaClaveLarga1');
    });
    expect(completarMercadoPago).not.toHaveBeenCalled();
    expect(aviso).toHaveBeenCalledExactlyOnceWith('El enlace venció. Tocá Conectar otra vez');
  });

  describe('volver sin sesión y entrar con Google', () => {
    const AVISO = 'El enlace venció. Tocá Conectar otra vez';
    /** Vuelve de MercadoPago sin sesión y sale de la página hacia Google. */
    async function volverSinSesionYSalir() {
      const vista = montar();
      await act(async () => {});
      expect(screen.getByTestId('puerta-status')).toHaveTextContent('anon');
      vista.unmount(); // la navegación a Google se lleva todo lo que estaba en memoria
    }
    async function regresarDeGoogle() {
      window.history.replaceState(null, '', '/#access_token=tok-google&refresh_token=r-google');
      const vista = montar();
      await waitFor(() => expect(screen.getByTestId('puerta-status')).toHaveTextContent('authed'));
      return vista;
    }
    // Pestaña sin cuenta anotada, como la de quien vuelve sin sesión.
    beforeEach(() => window.sessionStorage.clear());
    afterEach(() => void vi.useRealTimers());

    it('pide conectar de nuevo, una sola vez', async () => {
      await volverSinSesionYSalir();
      const vista = await regresarDeGoogle();
      expect(aviso).toHaveBeenCalledExactlyOnceWith(AVISO);
      expect(completarMercadoPago).not.toHaveBeenCalled();

      vista.unmount();
      clearToken();
      await regresarDeGoogle(); // vuelve a entrar en la misma pestaña
      expect(aviso).toHaveBeenCalledTimes(1);
    });

    const entrarDesdeOtraPestana = async (mpConectado: boolean) => {
      vi.mocked(api.me).mockResolvedValue({
        cliente_id: 'c1',
        mp_connected: mpConectado,
        composio_connected: [],
        es_admin: false,
        legal_aceptado: true,
        legal_version_aceptada: LEGAL_VERSION,
      });
      window.localStorage.setItem('copiloto-token', 'tok-otra');
      window.localStorage.setItem('copiloto-sesion-aviso', String(Math.random()));
      await act(async () => void window.dispatchEvent(new StorageEvent('storage', { key: 'copiloto-sesion-aviso' })));
    };

    it('si la sesión se abre en otra pestaña, avisa una vez', async () => {
      montar();
      await act(async () => {});
      await entrarDesdeOtraPestana(false);
      await entrarDesdeOtraPestana(false);
      expect(aviso).toHaveBeenCalledTimes(1);
    });

    it('si ya la conectó en otra pestaña, no pide conectar', async () => {
      montar();
      await act(async () => {});
      await entrarDesdeOtraPestana(true);
      expect(aviso).not.toHaveBeenCalled();
    });

    it('volver con sesión descarta la marca de una vuelta anterior', async () => {
      window.sessionStorage.setItem('copiloto-mp-sin-sesion', String(Date.now()));
      setToken('tok');
      vi.mocked(completarMercadoPago).mockResolvedValue({ status: 'ok' });
      montar();
      await waitFor(() => expect(screen.getByTestId('puerta-status')).toHaveTextContent('authed'));
      expect(aviso).not.toHaveBeenCalled();
    });

    it('pasados los 10 minutos ya no avisa', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      await volverSinSesionYSalir();
      vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
      await regresarDeGoogle();
      expect(aviso).not.toHaveBeenCalled();
    });

    it('si esa cuenta no está habilitada, el aviso no queda para la siguiente', async () => {
      await volverSinSesionYSalir();
      vi.mocked(api.me).mockRejectedValue(new ForbiddenError('sin tenant'));
      vi.mocked(api.ensureOauthTenant).mockReset().mockRejectedValue(new Error('no'));
      window.history.replaceState(null, '', '/#access_token=tok-google&refresh_token=r-google');
      const vista = montar();
      await waitFor(() => expect(screen.getByTestId('puerta-status')).toHaveTextContent('no-habilitada'));
      vista.unmount();
      clearToken();
      vi.mocked(api.me).mockResolvedValue({
        cliente_id: 'c2',
        mp_connected: false,
        composio_connected: [],
        es_admin: false,
        legal_aceptado: true,
        legal_version_aceptada: LEGAL_VERSION,
      });
      await regresarDeGoogle();
      expect(aviso).not.toHaveBeenCalled();
    });
  });
});
