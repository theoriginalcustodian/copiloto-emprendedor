/**
 * CTA7 en la web — **el mismo defecto vivía DOS veces**.
 *
 * El fix se hizo primero en `@copiloto/core`, y al verificarlo en el navegador la app igual terminaba
 * en el login: chat, conexiones y cuenta no usan el cliente del core sino ESTE (`lib/api/client.ts`),
 * que es una copia con la lógica vieja. El código viajó; el razonamiento que lo corrigió, no.
 *
 * Medido en el sitio desplegado antes de este arreglo: borrando sólo `copiloto-token` y recargando →
 * `copiloto-refresh` BORRADO y pantalla de login, con el refresh token todavía sano.
 *
 * Cada test dice qué hay que revertir para verlo en rojo: un test de sesión que pasa con el fix
 * revertido no prueba nada, porque "deslogueado" se parece demasiado a un estado legítimo.
 */
import { alExpirarSesion, marcarSesionViva } from '@copiloto/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearToken, getRefreshToken, getToken, setRefreshToken, setToken } from '../../auth/session';
import { ApiError, UnauthorizedError, apiClient, postMultipart } from './client';
import { me } from './me';

function respuesta(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as Response;
}

/** Cuántas veces se pidió renovar — el numerador del single-flight. */
function refrescos(mock: ReturnType<typeof vi.fn>): number {
  return mock.mock.calls.filter((c) => String(c[0]).includes('/auth/refresh')).length;
}

describe('access token AUSENTE con refresh guardado — el caso que dejó al operador afuera', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    window.localStorage.clear();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('EL QUE IMPORTA: renueva ANTES de mandar la request y la acción funciona', async () => {
    // Revertí `bearerVigente` (volver a `const token = getToken()`) y esto se pone rojo.
    setRefreshToken('rt-vivo');
    fetchMock
      .mockResolvedValueOnce(respuesta(200, { access_token: 'tok-nuevo', refresh_token: 'rt-rotado' }))
      .mockResolvedValueOnce(respuesta(200, { items: [] }));

    await expect(apiClient.get('/clientes')).resolves.toEqual({ items: [] });

    expect(refrescos(fetchMock)).toBe(1);
    const init = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok-nuevo');
    expect(getToken()).toBe('tok-nuevo');
    expect(getRefreshToken()).toBe('rt-rotado'); // GoTrue rota: se persistió el nuevo
  });

  it('si el refresh TAMBIÉN está muerto → UnauthorizedError y ahí sí se limpia (logout real)', async () => {
    setRefreshToken('rt-muerto');
    fetchMock
      .mockResolvedValueOnce(respuesta(401, { detail: 'refresh vencido' }))
      .mockResolvedValueOnce(respuesta(401, { detail: 'missing or malformed Authorization header' }));

    await expect(apiClient.get('/clientes')).rejects.toBeInstanceOf(UnauthorizedError);
    expect(getRefreshToken()).toBeNull(); // única situación que autoriza a borrar
  });

  it('control: sin NADA guardado (nunca logueado) no se pide refresh', async () => {
    // Sin este control, el test de arriba pasaría igual con un `clearToken()` incondicional.
    fetchMock.mockResolvedValueOnce(respuesta(401, { detail: 'no logueado' }));

    await expect(apiClient.get('/clientes')).rejects.toBeInstanceOf(UnauthorizedError);
    expect(refrescos(fetchMock)).toBe(0);
  });
});

describe('un 401 sólo destruye la sesión cuando la sesión es el problema', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    window.localStorage.clear();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('401 que persiste DESPUÉS de un refresh exitoso → NO borra los tokens', async () => {
    // El access token tiene un instante de vida: si el endpoint igual contesta 401, el problema es
    // del endpoint. Volvé a limpiar en `request` ante cualquier 401 y esto se pone rojo.
    setToken('tok-viejo');
    setRefreshToken('rt-vivo');
    fetchMock
      .mockResolvedValueOnce(respuesta(401, { detail: 'algo raro' }))
      .mockResolvedValueOnce(respuesta(200, { access_token: 'tok-nuevo', refresh_token: 'rt-rotado' }))
      .mockResolvedValueOnce(respuesta(401, { detail: 'algo raro' }));

    await expect(apiClient.get('/algo')).rejects.toBeInstanceOf(UnauthorizedError);

    expect(getToken()).toBe('tok-nuevo');
    expect(getRefreshToken()).toBe('rt-rotado'); // la sesión sigue viva y usable
  });

  it('control positivo: token vencido + refresh sano → renueva, reintenta y resuelve', async () => {
    // Si el reintento se rompiera, el test de arriba pasaría igual (sigue habiendo un 401 final).
    setToken('tok-viejo');
    setRefreshToken('rt-vivo');
    fetchMock
      .mockResolvedValueOnce(respuesta(401, { detail: 'expirado' }))
      .mockResolvedValueOnce(respuesta(200, { access_token: 'tok-nuevo', refresh_token: 'rt-rotado' }))
      .mockResolvedValueOnce(respuesta(200, { ok: true }));

    await expect(apiClient.get('/algo')).resolves.toEqual({ ok: true });
    expect(getToken()).toBe('tok-nuevo');
  });
});

/** E1.10 — sólo un 401 al renovar cierra la sesión; todo lo demás es «no pude confirmar». */
describe('renovación: rechazada vs. sin confirmar', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let avisos: ReturnType<typeof vi.fn>;
  let desuscribir: () => void;

  beforeEach(() => {
    window.localStorage.clear();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    marcarSesionViva();
    avisos = vi.fn();
    desuscribir = alExpirarSesion(avisos);
    setToken('tok-viejo');
    setRefreshToken('rt-vivo');
  });

  afterEach(() => {
    desuscribir();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const sigueGuardado = () => {
    expect(getToken()).toBe('tok-viejo');
    expect(getRefreshToken()).toBe('rt-vivo');
    expect(avisos).not.toHaveBeenCalled();
  };

  const pedidos = {
    'request': () => apiClient.get('/algo'),
    'postMultipart': () => postMultipart('/chat/audio', new FormData()),
  };

  for (const [nombre, pedir] of Object.entries(pedidos)) {
    it(`(a) ${nombre}: 401 y renovación sin red → sale el error de red y no se borra nada`, async () => {
      const deRed = new TypeError('Failed to fetch');
      fetchMock.mockResolvedValueOnce(respuesta(401, { detail: 'expirado' })).mockRejectedValueOnce(deRed);

      await expect(pedir()).rejects.toBe(deRed);
      sigueGuardado();
    });
  }

  const ilegible = { ok: true, status: 200, json: () => Promise.reject(new SyntaxError('no es JSON')) } as Response;
  for (const [caso, contesta] of [
    ['500', respuesta(500, {})],
    ['503', respuesta(503, {})],
    ['429', respuesta(429, {})],
    ['408', respuesta(408, {})],
    ['400', respuesta(400, {})],
    ['200 con cuerpo ilegible', ilegible],
    ['200 sin los dos tokens', respuesta(200, { access_token: 'tok-nuevo' })],
  ] as const) {
    it(`(b) renovación ${caso} → ApiError 502, tokens intactos, sin aviso`, async () => {
      fetchMock.mockResolvedValueOnce(respuesta(401, {})).mockResolvedValueOnce(contesta);

      const error = await apiClient.get('/algo').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).not.toBeInstanceOf(UnauthorizedError);
      expect((error as ApiError).status).toBe(502);
      sigueGuardado();
    });
  }

  for (const [nombre, pedir] of Object.entries(pedidos)) {
    it(`(c) ${nombre}: renovación 401 → limpia, avisa una vez y lanza UnauthorizedError`, async () => {
      fetchMock.mockResolvedValueOnce(respuesta(401, {})).mockResolvedValueOnce(respuesta(401, {}));

      await expect(pedir()).rejects.toBeInstanceOf(UnauthorizedError);
      expect(getToken()).toBeNull();
      expect(getRefreshToken()).toBeNull();
      expect(avisos).toHaveBeenCalledTimes(1);
    });
  }

  for (const [nombre, pedir] of Object.entries(pedidos)) {
    it(`(d) ${nombre}: sin access token y sin red → el pedido original no se manda`, async () => {
      window.localStorage.removeItem('copiloto-token');
      fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

      await expect(pedir()).rejects.toBeInstanceOf(TypeError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/auth/refresh');
      expect(getRefreshToken()).toBe('rt-vivo');
      expect(avisos).not.toHaveBeenCalled();
    });
  }

  it('(e) tres pedidos con la red caída: una sola renovación; al volver la red, el siguiente sale bien', async () => {
    window.localStorage.removeItem('copiloto-token');
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    const salidas = await Promise.allSettled([apiClient.get('/a'), apiClient.get('/b'), apiClient.get('/c')]);
    expect(salidas.map((s) => s.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(refrescos(fetchMock)).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1); // ninguno de los tres pedidos salió sin credencial
    expect(getRefreshToken()).toBe('rt-vivo');
    expect(avisos).not.toHaveBeenCalled();

    fetchMock
      .mockReset()
      .mockResolvedValueOnce(respuesta(200, { access_token: 'tok-nuevo', refresh_token: 'rt-rotado' }))
      .mockResolvedValueOnce(respuesta(200, { ok: true }));
    await expect(apiClient.get('/a')).resolves.toEqual({ ok: true });
    expect(getRefreshToken()).toBe('rt-rotado');
  });

  const cambios = {
    'la persona ya salió': { hacer: () => clearToken(), access: null, refresh: null },
    'ya entró otra cuenta': {
      hacer: () => {
        setToken('tok-B');
        setRefreshToken('rt-B');
      },
      access: 'tok-B',
      refresh: 'rt-B',
    },
  };
  for (const [caso, cambio] of Object.entries(cambios)) {
    for (const [status, cuerpo] of [
      [200, { access_token: 'tok-nuevo', refresh_token: 'rt-rotado' }],
      [401, {}],
    ] as const) {
      it(`(f) la renovación contesta ${status} cuando ${caso}: 502 y no toca lo guardado`, async () => {
        fetchMock.mockResolvedValueOnce(respuesta(401, {})).mockImplementationOnce(async () => {
          cambio.hacer();
          return respuesta(status, cuerpo);
        });

        const error = await apiClient.get('/algo').catch((e: unknown) => e);
        expect((error as ApiError).status).toBe(502);
        expect(getToken()).toBe(cambio.access);
        expect(getRefreshToken()).toBe(cambio.refresh);
        expect(avisos).not.toHaveBeenCalled();
      });
    }
  }

  /** Un `fetch` que no contesta nunca: sólo termina si el `signal` del pedido aborta. */
  const colgado = (_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolver, rechazar) => {
      init?.signal?.addEventListener('abort', () => rechazar(init.signal?.reason));
    });

  /** Deja el error a mano y dice si ya terminó. */
  function seguir(pedido: Promise<unknown>) {
    const estado: { error?: unknown; terminado: boolean } = { terminado: false };
    void pedido.catch((error: unknown) => {
      estado.error = error;
      estado.terminado = true;
    });
    return estado;
  }

  async function seCortaALos20s(estado: { error?: unknown; terminado: boolean }) {
    await vi.advanceTimersByTimeAsync(19_999);
    expect(estado.terminado).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(estado.error).toBeInstanceOf(ApiError);
    expect(estado.error).toMatchObject({ status: 408, detail: 'timeout' });
  }

  it('(g) la renovación que no contesta se corta a los 20 segundos y da 408', async () => {
    vi.useFakeTimers();
    window.localStorage.removeItem('copiloto-token');
    fetchMock.mockImplementation(colgado);

    await seCortaALos20s(seguir(apiClient.get('/algo')));
    expect(getRefreshToken()).toBe('rt-vivo');
    expect(avisos).not.toHaveBeenCalled();
  });

  it('(g) `me()` colgado se corta a los 20 segundos y da 408', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(colgado);

    await seCortaALos20s(seguir(me()));
    sigueGuardado();
  });

  it('(g) `me()`: el reintento tras renovar también lleva tope', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(respuesta(401, {}))
      .mockResolvedValueOnce(respuesta(200, { access_token: 'tok-nuevo', refresh_token: 'rt-rotado' }))
      .mockImplementation(colgado);

    await seCortaALos20s(seguir(me()));
  });

  for (const [nombre, pedir] of [
    ['apiClient', () => apiClient.get('/me')],
    ['postMultipart', () => postMultipart('/chat/audio', new FormData())],
  ] as const) {
    it(`sin access y con el refresh rechazado, un ${nombre} lento no saca a la cuenta que entró después`, async () => {
      window.localStorage.removeItem('copiloto-token');
      let soltar: ((r: Response) => void) | undefined;
      fetchMock.mockImplementation((url: unknown) =>
        String(url).includes('/auth/refresh')
          ? Promise.resolve(respuesta(401, {}))
          : new Promise<Response>((ok) => {
              soltar = ok;
            }),
      );
      const resultado = pedir().catch((e: unknown) => e);
      await new Promise((seguir) => setTimeout(seguir, 0));
      setToken('tok-B');
      setRefreshToken('rt-B');
      soltar?.(respuesta(401, {}));
      expect(await resultado).toBeInstanceOf(UnauthorizedError);
      expect(getToken()).toBe('tok-B');
      expect(getRefreshToken()).toBe('rt-B');
    });
  }

  it('control: los demás pedidos y `postMultipart` siguen sin tope', async () => {
    fetchMock.mockResolvedValue(respuesta(200, {}));
    await apiClient.get('/algo');
    await postMultipart('/chat/audio', new FormData());

    for (const llamada of fetchMock.mock.calls) expect((llamada[1] as RequestInit).signal).toBeUndefined();
  });
});
