/**
 * CTA7 — **la sesión no se tiene que morir.**
 *
 * El operador quedó afuera de la app con el refresh token sano en el bolsillo. La causa no fue que
 * el access token venciera —para eso ya existía el refresh-on-401— sino que **desapareció**: el
 * backend contestó `missing or malformed Authorization header`, que es el mensaje de header AUSENTE,
 * no el de token inválido (`invalid token: Not enough segments`). Y con el header ausente el cliente
 * no intentaba renovar nada: `sentBearer` era false, así que iba derecho al 401 → limpiar tokens →
 * logout. Peor: ese limpiado se llevaba puesto el refresh token que podría haber salvado la sesión.
 *
 * Estos tests cubren las tres reglas que salen de ahí, y cada uno dice qué hay que romper para
 * verlo en rojo — un test de sesión que pasa con el fix revertido no prueba nada, porque el estado
 * "deslogueado" se parece demasiado a un estado legítimo.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { apiClient } from './client';
import { configurarApi } from './config';
import { ApiError, UnauthorizedError } from './errors';
import type { HttpPort, PeticionHttp, RespuestaHttp } from './http';
import { alExpirarSesion, marcarSesionViva } from './sesion';
import type { AlmacenTokens } from './tokens';

let peticiones: PeticionHttp[] = [];
let responder: (p: PeticionHttp) => RespuestaHttp | Promise<RespuestaHttp>;

const httpFake: HttpPort = {
  async enviar(p) {
    peticiones.push(p);
    return responder(p);
  },
};

/** Almacén en memoria que además CUENTA los limpiados: "no borró los tokens" es media assert. */
function almacen(inicial: { token?: string | null; refresh?: string | null }) {
  const estado = { token: inicial.token ?? null, refresh: inicial.refresh ?? null, limpiados: 0 };
  const tokens: AlmacenTokens = {
    async leerToken() { return estado.token; },
    async guardarToken(t) { estado.token = t; },
    async leerRefresh() { return estado.refresh; },
    async guardarRefresh(t) { estado.refresh = t; },
    async limpiar() { estado.limpiados += 1; estado.token = null; estado.refresh = null; },
  };
  return { estado, tokens };
}

/** ¿Cuántas veces se pidió renovar? Es el numerador del single-flight. */
function refrescos(): number {
  return peticiones.filter((p) => p.path === '/auth/refresh').length;
}

beforeEach(() => {
  peticiones = [];
  responder = () => ({ ok: true, status: 200, json: async () => ({}) });
});

describe('access token AUSENTE con refresh guardado — el caso que dejó al operador afuera', () => {
  it('EL QUE IMPORTA: renueva ANTES de mandar la request y la acción funciona', async () => {
    // Revertí `bearerVigente` (leer el token y listo) y esto se pone rojo: sin Bearer el fake
    // contesta 401 y `sentBearer` false hace que ni se intente el refresh.
    const { estado, tokens } = almacen({ token: null, refresh: 'rt-vivo' });
    configurarApi({ http: httpFake, tokens });
    responder = (p) => {
      if (p.path === '/auth/refresh') {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok-nuevo', refresh_token: 'rt-rotado' }) };
      }
      if (p.headers?.Authorization !== 'Bearer tok-nuevo') {
        return { ok: false, status: 401, json: async () => ({ detail: 'missing or malformed Authorization header' }) };
      }
      return { ok: true, status: 200, json: async () => ({ items: [] }) };
    };

    await expect(apiClient.get('/clientes')).resolves.toEqual({ items: [] });

    expect(refrescos()).toBe(1);
    expect(estado.limpiados).toBe(0);          // la sesión NO se tocó
    expect(estado.refresh).toBe('rt-rotado');  // GoTrue rota: se persistió el nuevo
  });

  it('si el refresh TAMBIÉN está muerto → UnauthorizedError y ahí sí se limpia (logout real)', async () => {
    const { estado, tokens } = almacen({ token: null, refresh: 'rt-muerto' });
    configurarApi({ http: httpFake, tokens });
    responder = (p) =>
      p.path === '/auth/refresh'
        ? { ok: false, status: 401, json: async () => ({ detail: 'refresh vencido' }) }
        : { ok: false, status: 401, json: async () => ({ detail: 'missing or malformed Authorization header' }) };

    await expect(apiClient.get('/clientes')).rejects.toBeInstanceOf(UnauthorizedError);
    expect(estado.limpiados).toBe(1); // esta es la única situación que autoriza a borrar
  });

  it('control: sin NADA guardado (nunca logueado) no se pide refresh ni se limpia de gusto', async () => {
    // Sin este control, el test de arriba pasaría igual con un `limpiar()` incondicional: borrar
    // siempre satisface "borró cuando había que borrar".
    const { estado, tokens } = almacen({ token: null, refresh: null });
    configurarApi({ http: httpFake, tokens });
    responder = () => ({ ok: false, status: 401, json: async () => ({ detail: 'no logueado' }) });

    await expect(apiClient.get('/clientes')).rejects.toBeInstanceOf(UnauthorizedError);
    expect(refrescos()).toBe(0);
    expect(estado.limpiados).toBe(0);
  });
});

describe('un 401 sólo destruye la sesión cuando la sesión es el problema', () => {
  it('401 que persiste DESPUÉS de un refresh exitoso → NO borra los tokens', async () => {
    // El access token tiene un instante de vida: si el endpoint igual contesta 401, el problema es
    // del endpoint. Antes (`limpiarTokens: auth`) cualquier 401 deslogueaba, y el usuario se
    // encontraba en el login sin haber hecho nada.
    const { estado, tokens } = almacen({ token: 'tok-viejo', refresh: 'rt-vivo' });
    configurarApi({ http: httpFake, tokens });
    responder = (p) =>
      p.path === '/auth/refresh'
        ? { ok: true, status: 200, json: async () => ({ access_token: 'tok-nuevo', refresh_token: 'rt-rotado' }) }
        : { ok: false, status: 401, json: async () => ({ detail: 'algo raro de este endpoint' }) };

    await expect(apiClient.get('/algo')).rejects.toBeInstanceOf(UnauthorizedError);

    expect(refrescos()).toBe(1);
    expect(estado.limpiados).toBe(0);
    expect(estado.refresh).toBe('rt-rotado'); // la sesión sigue viva y usable
  });

  it('control positivo del mismo mecanismo: token vencido + refresh sano → renueva, reintenta y resuelve', async () => {
    // Si el reintento se rompiera, el test de arriba pasaría igual (sigue habiendo un 401 final).
    const { estado, tokens } = almacen({ token: 'tok-viejo', refresh: 'rt-vivo' });
    configurarApi({ http: httpFake, tokens });
    responder = (p) => {
      if (p.path === '/auth/refresh') {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok-nuevo', refresh_token: 'rt-rotado' }) };
      }
      return p.headers?.Authorization === 'Bearer tok-nuevo'
        ? { ok: true, status: 200, json: async () => ({ ok: true }) }
        : { ok: false, status: 401, json: async () => ({ detail: 'expirado' }) };
    };

    await expect(apiClient.get('/algo')).resolves.toEqual({ ok: true });
    expect(estado.limpiados).toBe(0);
  });
});

describe('single-flight del refresh — el mecanismo YA existía y no tenía quien lo probara', () => {
  it('EL QUE IMPORTA: 3 requests concurrentes con el token vencido disparan UN solo /auth/refresh', async () => {
    // GoTrue ROTA el refresh en cada uso: dos renovaciones simultáneas dejan a la segunda con un
    // token ya consumido → logout espurio y silencioso. Quitá el `refreshInFlight` de `client.ts`
    // y este test pasa a contar 3.
    const { estado, tokens } = almacen({ token: 'tok-viejo', refresh: 'rt-vivo' });
    configurarApi({ http: httpFake, tokens });
    responder = (p) => {
      if (p.path === '/auth/refresh') {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok-nuevo', refresh_token: 'rt-rotado' }) };
      }
      return p.headers?.Authorization === 'Bearer tok-nuevo'
        ? { ok: true, status: 200, json: async () => ({ ok: true }) }
        : { ok: false, status: 401, json: async () => ({ detail: 'expirado' }) };
    };

    const todas = await Promise.all([
      apiClient.get('/a'),
      apiClient.get('/b'),
      apiClient.get('/c'),
    ]);

    expect(todas).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect(refrescos()).toBe(1); // ← el guard
    expect(estado.limpiados).toBe(0);
  });

  it('y el mismo guard aplica al token AUSENTE: 3 requests concurrentes, un solo refresh', async () => {
    // Camino nuevo: la renovación proactiva de `bearerVigente` también tiene que compartir la
    // promesa, si no el fix de CTA7 introduciría la carrera que el guard viejo ya evitaba.
    const { tokens } = almacen({ token: null, refresh: 'rt-vivo' });
    configurarApi({ http: httpFake, tokens });
    responder = (p) =>
      p.path === '/auth/refresh'
        ? { ok: true, status: 200, json: async () => ({ access_token: 'tok-nuevo', refresh_token: 'rt-rotado' }) }
        : { ok: true, status: 200, json: async () => ({ ok: true }) };

    await Promise.all([apiClient.get('/a'), apiClient.get('/b'), apiClient.get('/c')]);

    expect(refrescos()).toBe(1);
  });
});

describe('E1.10 — «no pude confirmar» no es «credencial rechazada»', () => {
  const avisos = vi.fn();
  let desuscribir: () => void = () => {};

  beforeEach(() => {
    marcarSesionViva();
    avisos.mockReset();
    desuscribir();
    desuscribir = alExpirarSesion(avisos);
  });

  const respuesta = (status: number, cuerpo: unknown = {}): RespuestaHttp => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => cuerpo,
  });
  const PAR = { access_token: 'tok-nuevo', refresh_token: 'rt-rotado' };

  /** El pedido da 401 con el token viejo y la renovación hace lo que diga `renovar`. */
  function preparar(renovar: () => RespuestaHttp | Promise<RespuestaHttp>, token: string | null = 'tok-viejo') {
    const { estado, tokens } = almacen({ token, refresh: 'rt-vivo' });
    configurarApi({ http: httpFake, tokens });
    responder = (p) => {
      if (p.path === '/auth/refresh') return renovar();
      return p.headers?.Authorization === 'Bearer tok-nuevo' ? respuesta(200, { items: [] }) : respuesta(401);
    };
    return { estado, tokens };
  }

  const intactos = (estado: { token: string | null; refresh: string | null; limpiados: number }) => {
    expect(estado).toEqual({ token: 'tok-viejo', refresh: 'rt-vivo', limpiados: 0 });
    expect(avisos).not.toHaveBeenCalled();
  };

  it('(a) la renovación falla por red: sale el error de red y nada se borra', async () => {
    const caida = new TypeError('Network request failed');
    const { estado } = preparar(() => Promise.reject(caida));
    await expect(apiClient.get('/clientes')).rejects.toBe(caida);
    intactos(estado);
  });

  it('la renovación que se corta por tiempo da 408', async () => {
    const { estado } = preparar(() => Promise.reject(Object.assign(new Error('abort'), { name: 'AbortError' })));
    await expect(apiClient.get('/clientes')).rejects.toMatchObject({ status: 408, detail: 'timeout' });
    intactos(estado);
  });

  it.each([500, 503, 429, 408, 400, 403, 201])('(b) renovación en %i: 502, sin aviso', async (status) => {
    const { estado } = preparar(() => respuesta(status, PAR));
    const error = await apiClient.get('/clientes').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).not.toBeInstanceOf(UnauthorizedError);
    expect(error).toMatchObject({ status: 502 });
    intactos(estado);
  });

  it('(b) un 200 con cuerpo ilegible o sin los dos tokens: 502', async () => {
    const ilegible: RespuestaHttp = { ok: true, status: 200, json: async () => Promise.reject(new Error('html')) };
    for (const r of [ilegible, respuesta(200, { access_token: 'solo-uno' }), respuesta(200, null)]) {
      const { estado } = preparar(() => r);
      await expect(apiClient.get('/clientes')).rejects.toMatchObject({ status: 502 });
      intactos(estado);
    }
  });

  it('(c) renovación en 401: limpia, avisa una vez y lanza UnauthorizedError', async () => {
    const { estado } = preparar(() => respuesta(401));
    await expect(apiClient.get('/clientes')).rejects.toBeInstanceOf(UnauthorizedError);
    expect(estado).toEqual({ token: null, refresh: null, limpiados: 1 });
    expect(avisos).toHaveBeenCalledTimes(1);
  });

  it('(d) sin token de acceso y sin red: el pedido original no sale', async () => {
    const { estado } = preparar(() => Promise.reject(new TypeError('sin red')), null);
    await expect(apiClient.get('/clientes')).rejects.toBeInstanceOf(TypeError);
    expect(peticiones.map((p) => p.path)).toEqual(['/auth/refresh']);
    expect(estado).toEqual({ token: null, refresh: 'rt-vivo', limpiados: 0 });
  });

  it('(e) tres pedidos con la red caída: una renovación; al volver la red, el siguiente sale bien', async () => {
    let hayRed = false;
    const { estado } = preparar(() => (hayRed ? respuesta(200, PAR) : Promise.reject(new TypeError('sin red'))));
    const fallidos = await Promise.allSettled([apiClient.get('/a'), apiClient.get('/b'), apiClient.get('/c')]);
    expect(fallidos.map((f) => f.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(refrescos()).toBe(1);
    intactos(estado);

    hayRed = true;
    await expect(apiClient.get('/a')).resolves.toEqual({ items: [] });
    expect(estado).toEqual({ token: 'tok-nuevo', refresh: 'rt-rotado', limpiados: 0 });
  });

  it.each([
    ['200 y la persona ya salió', 200, null],
    ['200 y ya entró otra cuenta', 200, 'rt-de-otra'],
    ['401 y la persona ya salió', 401, null],
    ['401 y ya entró otra cuenta', 401, 'rt-de-otra'],
  ])('(f) %s: 502, no pisa ni borra lo guardado', async (_caso, status, nuevo) => {
    let almacenado: { token: string | null; refresh: string | null; limpiados: number };
    const armado = preparar(() => {
      almacenado.refresh = nuevo;
      almacenado.token = nuevo === null ? null : 'tok-de-otra';
      return respuesta(status, PAR);
    });
    almacenado = armado.estado;
    await expect(apiClient.get('/clientes')).rejects.toMatchObject({ status: 502 });
    expect(almacenado).toEqual({ token: nuevo === null ? null : 'tok-de-otra', refresh: nuevo, limpiados: 0 });
    expect(avisos).not.toHaveBeenCalled();
  });
});
