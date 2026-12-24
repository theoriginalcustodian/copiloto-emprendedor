import { act, fireEvent, render, screen } from '@testing-library/react';
import { LEGAL_VERSION } from '@copiloto/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** El alta con la app entera montada: router, sesión y pantallas reales; sólo estos pedidos son de mentira. */
vi.mock('./lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, signup: vi.fn(), login: vi.fn(), me: vi.fn(), aceptarLegal: vi.fn() },
  };
});

import './design-system/themes.css';
import { App } from './App';
import { getToken } from './auth/session';
import { api, ApiError } from './lib/api';

const NUEVA = 'nueva@example.com';
const OTRA = 'otra@example.com';

/** Orden en que salieron los pedidos, y qué tokens ya aceptaron. */
let pedidos: string[] = [];
const aceptadas = new Set<string | null>();

const yo = () => {
  const aceptada = aceptadas.has(getToken());
  return {
    cliente_id: `c-${getToken()}`,
    mp_connected: false,
    composio_connected: [],
    es_admin: false,
    legal_aceptado: aceptada,
    legal_version_aceptada: aceptada ? LEGAL_VERSION : null,
  };
};
const aceptaBien = async () => {
  aceptadas.add(getToken());
  return { aceptado: true, version: LEGAL_VERSION, en: '' };
};
const sinRed = async (): Promise<never> => {
  throw new TypeError('Failed to fetch');
};
const alta = (cuenta_nueva: boolean) => ({
  cliente_id: 'c-nueva',
  auth_user_id: 'u-nueva',
  email: NUEVA,
  cuenta_nueva,
});

function aceptarLegalCon(respuesta: () => ReturnType<typeof api.aceptarLegal>) {
  vi.mocked(api.aceptarLegal).mockImplementation(() => {
    pedidos.push('aceptarLegal');
    return respuesta();
  });
}

const avanzar = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

async function avanzarHasta(buscar: () => HTMLElement | null): Promise<HTMLElement> {
  for (let i = 0; i < 200; i += 1) {
    const elemento = buscar();
    if (elemento) return elemento;
    await avanzar(100);
  }
  return expect.fail('no apareció en 20 s') as never;
}

const porTestId = (id: string) => () => screen.queryByTestId(id);
const porBoton = (name: string) => () => screen.queryByRole('button', { name });

async function enviar(email: string, boton: string) {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: email } });
  fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'unaClaveLarga1' } });
  fireEvent.click(screen.getByRole('button', { name: boton }));
  await avanzar(0);
}

async function crearCuenta() {
  render(<App />);
  await enviar(NUEVA, 'Crear cuenta');
}

async function irAMiCuenta() {
  fireEvent.click(await avanzarHasta(porBoton('Mi día')));
  fireEvent.click(await avanzarHasta(porTestId('avatar-cuenta')));
  fireEvent.click(await avanzarHasta(() => screen.queryByText('Mi cuenta')));
  return avanzarHasta(porTestId('account-legal-estado'));
}

describe('App: alta de una cuenta nueva y registro de la aceptación (E1.35b)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    window.history.pushState({}, '', '/?signup=1');
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    pedidos = [];
    aceptadas.clear();
    vi.mocked(api.signup).mockReset().mockResolvedValue(alta(true));
    vi.mocked(api.login)
      .mockReset()
      .mockImplementation(async (email: string) => ({
        access_token: `tok-${email}`,
        token_type: 'bearer',
        expires_in: 3600,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        refresh_token: `r-${email}`,
        user: {},
        weak_password: null,
      }));
    vi.mocked(api.me)
      .mockReset()
      .mockImplementation(async () => {
        pedidos.push('me');
        return yo();
      });
    vi.mocked(api.aceptarLegal).mockReset();
    aceptarLegalCon(aceptaBien);
  });

  afterEach(() => {
    window.history.pushState({}, '', '/');
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('(a) registra antes del /me que abre la sesión y aterriza en Conexiones', async () => {
    await crearCuenta();
    await avanzarHasta(porTestId('connections-screen'));

    expect(api.aceptarLegal).toHaveBeenCalledTimes(1);
    expect(api.aceptarLegal).toHaveBeenCalledWith(LEGAL_VERSION);
    expect(pedidos).toEqual(['aceptarLegal', 'me']);
  });

  it('(b) sin red en los dos intentos entra igual, y Mi cuenta ofrece aceptar', async () => {
    aceptarLegalCon(sinRed);
    await crearCuenta();
    await avanzarHasta(porTestId('connections-screen'));
    expect(api.aceptarLegal).toHaveBeenCalledTimes(2);

    expect(await irAMiCuenta()).toHaveTextContent('Todavía no aceptaste ninguna versión.');
    expect(
      screen.getByRole('button', { name: `Aceptar la versión vigente (${LEGAL_VERSION})` }),
    ).toBeInTheDocument();
  });

  it('(c) falla una vez y después anda: dos pedidos y queda aceptada', async () => {
    let intento = 0;
    aceptarLegalCon(() => (++intento === 1 ? sinRed() : aceptaBien()));
    await crearCuenta();
    await avanzarHasta(porTestId('connections-screen'));

    expect(api.aceptarLegal).toHaveBeenCalledTimes(2);
    expect(await irAMiCuenta()).toHaveTextContent(`Aceptaste la versión vigente (${LEGAL_VERSION}).`);
  });

  it('(d) 409: un solo pedido y entra', async () => {
    aceptarLegalCon(async () => {
      throw new ApiError(409, 'version_desactualizada');
    });
    await crearCuenta();
    await avanzarHasta(porTestId('connections-screen'));

    expect(api.aceptarLegal).toHaveBeenCalledTimes(1);
  });

  it('(e) si el pedido queda colgado, entra a los 4 s y no antes', async () => {
    aceptarLegalCon(() => new Promise(() => {}));
    await crearCuenta();
    await avanzar(3900);
    expect(screen.getByTestId('signup-screen')).toBeInTheDocument();
    expect(api.me).not.toHaveBeenCalled();

    await avanzar(100);
    expect(api.me).toHaveBeenCalledTimes(1);
    await avanzarHasta(porTestId('connections-screen'));
  });

  it('(l) si el /me falla por red, el reintento entra a Conexiones y vuelve a registrar', async () => {
    vi.mocked(api.signup).mockResolvedValueOnce(alta(true)).mockResolvedValueOnce(alta(false));
    vi.mocked(api.me).mockImplementationOnce(sinRed);
    await crearCuenta();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'No pudimos crear tu cuenta. Probá de nuevo en un toque.',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Crear cuenta' }));
    await avanzarHasta(porTestId('connections-screen'));
    expect(api.aceptarLegal).toHaveBeenCalledTimes(2);
  });

  it('(m) si mientras espera se entra con otra cuenta, a esa no se le toca nada', async () => {
    let cortar: (motivo: Error) => void = () => {};
    aceptarLegalCon(() => new Promise((_, rechazar) => (cortar = rechazar)));
    await crearCuenta();

    fireEvent.click(screen.getByRole('button', { name: 'Iniciá sesión.' }));
    fireEvent.click(await avanzarHasta(porBoton('Empecemos')));
    await avanzarHasta(() => screen.queryByLabelText('Email'));
    await enviar(OTRA, 'Entrar');

    await act(async () => cortar(new TypeError('Failed to fetch')));
    await avanzar(10_000);

    expect(api.aceptarLegal).toHaveBeenCalledTimes(1);
    expect(api.me).toHaveBeenCalledTimes(1);
    expect(getToken()).toBe(`tok-${OTRA}`);
    expect(screen.queryByTestId('connections-screen')).not.toBeInTheDocument();
  });
});
