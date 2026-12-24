import { dejarPendiente, tomarPendiente } from '@copiloto/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  adoptarCuenta,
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

describe('adoptarCuenta (E1.10e)', () => {
  const SE_QUEDAN = [
    'copiloto-token',
    'copiloto-refresh',
    'copiloto-sesion',
    'copiloto-identidad',
    'copiloto-theme',
    'odobi-calma-dias',
    'copiloto-soporte-msgs:A',
    'copiloto-soporte-session-id:A',
    'otra-cosa',
  ];
  const SE_BORRAN = [
    'copiloto-chat-msgs:A',
    'copiloto-chat-session-id:A',
    'copiloto-cliente-propuesto-resuelto:1',
    'copiloto-gasto-propuesto-resuelto:1',
    'copiloto-ingreso-propuesto-resuelto:1',
    'copiloto-presupuesto-propuesto-resuelto:1',
    'copiloto-facturacion-idem-key',
    'copiloto.conexion.pendiente',
    'copiloto-algo-nuevo',
    'odobi-algo-nuevo',
  ];
  const almacenes = () => [window.localStorage, window.sessionStorage];
  const vaciar = () => almacenes().forEach((a) => a.clear());
  const llenar = () =>
    almacenes().forEach((a) => [...SE_QUEDAN, ...SE_BORRAN].forEach((k) => a.setItem(k, `v-${k}`)));
  const contenido = (a: Storage) => Object.fromEntries(Object.keys(a).map((k) => [k, a.getItem(k)]));
  const limpio = (cuenta: string) => ({
    ...Object.fromEntries(SE_QUEDAN.map((k) => [k, `v-${k}`])),
    'copiloto-cuenta-local': cuenta,
  });
  const esperarLimpios = (cuenta: string) =>
    almacenes().forEach((a) => expect(contenido(a)).toEqual(limpio(cuenta)));

  beforeEach(vaciar);
  afterEach(() => {
    vi.restoreAllMocks();
    vaciar();
    tomarPendiente();
  });

  it('(a) otra cuenta: queda sólo lo que no es de la anterior, en los dos almacenamientos', () => {
    adoptarCuenta('A');
    llenar();
    adoptarCuenta('B');
    esperarLimpios('B');
  });

  it('(b) la misma cuenta: no cambia nada, tampoco el mensaje en espera', () => {
    adoptarCuenta('A');
    llenar();
    dejarPendiente('hola');
    const antes = almacenes().map(contenido);
    adoptarCuenta('A');
    expect(almacenes().map(contenido)).toEqual(antes);
    expect(tomarPendiente()).toBe('hola');
  });

  it('(c) sin ninguna anotada: como otra cuenta', () => {
    llenar();
    adoptarCuenta('B');
    esperarLimpios('B');
  });

  it.each([
    ['localStorage', 'sessionStorage'],
    ['sessionStorage', 'localStorage'],
  ] as const)('(d2) %s bloqueado: no lanza y %s se limpia igual', (bloqueado, otro) => {
    llenar();
    const almacen = window[otro];
    vi.spyOn(window, bloqueado, 'get').mockImplementation(() => {
      throw new Error('bloqueado');
    });
    expect(() => adoptarCuenta('B')).not.toThrow();
    expect(contenido(almacen)).toEqual(limpio('B'));
  });

  it('(d3) cada pestaña tiene su anotación: se limpia sólo lo que quedó atrás', () => {
    adoptarCuenta('A');
    llenar();
    window.localStorage.setItem('copiloto-cuenta-local', 'B'); // otra pestaña ya entró con B
    const compartido = contenido(window.localStorage);
    adoptarCuenta('B');
    expect(contenido(window.localStorage)).toEqual(compartido);
    expect(contenido(window.sessionStorage)).toEqual(limpio('B'));
  });

  it('(d4) el mensaje en espera es de la pestaña, aunque lo guardado ya esté al día', () => {
    adoptarCuenta('A');
    almacenes().forEach((a) => a.setItem('copiloto-cuenta-local', 'B'));
    dejarPendiente('hola');
    adoptarCuenta('B');
    expect(tomarPendiente()).toBeNull();
  });

  it('(d5) sin cuenta no hace nada', () => {
    llenar();
    const antes = almacenes().map(contenido);
    adoptarCuenta('');
    expect(almacenes().map(contenido)).toEqual(antes);
  });

  it('(d6) si el borrado falla no se anota, y la próxima vez se reintenta', () => {
    adoptarCuenta('A');
    llenar();
    const falla = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('no se puede borrar');
    });
    adoptarCuenta('B');
    almacenes().forEach((a) => expect(a.getItem('copiloto-cuenta-local')).toBe('A'));
    falla.mockRestore();
    adoptarCuenta('B');
    esperarLimpios('B');
  });
});
