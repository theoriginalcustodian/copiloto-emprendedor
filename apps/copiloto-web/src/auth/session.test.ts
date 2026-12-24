import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clearIdentidad,
  clearToken,
  getIdentidad,
  getRefreshToken,
  getToken,
  marcaDeSesion,
  setIdentidad,
  setRefreshToken,
  setToken,
} from './session';

describe('session token storage', () => {
  afterEach(() => {
    window.localStorage.clear();
  });

  it('getToken devuelve null si no hay nada persistido', () => {
    expect(getToken()).toBeNull();
  });

  it('setToken persiste y getToken lo recupera', () => {
    setToken('abc123');
    expect(getToken()).toBe('abc123');
  });

  it('clearToken lo borra', () => {
    setToken('abc123');
    clearToken();
    expect(getToken()).toBeNull();
  });

  it('getRefreshToken devuelve null si no hay nada persistido', () => {
    expect(getRefreshToken()).toBeNull();
  });

  it('setRefreshToken persiste y getRefreshToken lo recupera', () => {
    setRefreshToken('rt-abc123');
    expect(getRefreshToken()).toBe('rt-abc123');
  });

  it('clearToken borra AMBOS tokens (access + refresh)', () => {
    setToken('abc123');
    setRefreshToken('rt-abc123');
    clearToken();
    expect(getToken()).toBeNull();
    expect(getRefreshToken()).toBeNull();
  });
});

describe('identidad guardada (E1.10)', () => {
  const ME = {
    cliente_id: 'c1',
    email: 'ana@x.com',
    mp_connected: false,
    composio_connected: [],
    es_admin: false,
    legal_aceptado: true,
    legal_version_aceptada: 'v1',
  };

  afterEach(() => {
    window.localStorage.clear();
  });

  it('se guarda sin `onboarding_completado` y se recupera', () => {
    expect(getIdentidad()).toBeNull();
    setIdentidad({ ...ME, onboarding_completado: false });
    expect(getIdentidad()).toEqual(ME);
  });

  it('`clearIdentidad` la borra sin tocar los tokens; `clearToken` borra todo', () => {
    setToken('abc123');
    setIdentidad(ME);
    clearIdentidad();
    expect(getIdentidad()).toBeNull();
    expect(getToken()).toBe('abc123');

    setIdentidad(ME);
    clearToken();
    expect(getIdentidad()).toBeNull();
  });

  it('almacenamiento ilegible es como no tener nada', () => {
    window.localStorage.setItem('copiloto-identidad', 'x');
    expect(getIdentidad()).toBeNull();
  });
});

describe('marca de sesión', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('cambia con `clearToken`, no al guardar o rotar los tokens', () => {
    const antes = marcaDeSesion();
    setToken('a');
    setRefreshToken('r');
    expect(marcaDeSesion()).toBe(antes);
    clearToken();
    expect(marcaDeSesion()).not.toBe(antes);
  });

  it('cambia aunque el almacenamiento tire', () => {
    const antes = marcaDeSesion();
    for (const metodo of ['getItem', 'setItem', 'removeItem'] as const) {
      vi.spyOn(Storage.prototype, metodo).mockImplementation(() => {
        throw new Error('sin almacenamiento');
      });
    }
    clearToken();
    expect(marcaDeSesion()).not.toBe(antes);
  });

  it('si sólo falla la escritura, `clearToken` igual borra los dos tokens', () => {
    setToken('a');
    setRefreshToken('r');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('sin lugar');
    });
    clearToken();
    expect(getToken()).toBeNull();
    expect(getRefreshToken()).toBeNull();
  });
});
