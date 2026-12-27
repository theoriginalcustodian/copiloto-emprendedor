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

import { conectarArca, guardarPerfil } from './afip';
import { apiClient, postMultipart } from './client';
import { configurarApi } from './config';
import { ApiError, SesionCambiadaError, UnauthorizedError, esResultadoIncierto } from './errors';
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
  let marca = 0; // cambia con `limpiar()` y cuando entra otra cuenta, no al rotar los tokens
  const entrar = (token: string | null, refresh: string | null) => {
    marca += 1;
    estado.token = token;
    estado.refresh = refresh;
  };
  const tokens: AlmacenTokens = {
    marca: () => String(marca),
    async leerToken() { return estado.token; },
    async guardarToken(t) { estado.token = t; },
    async leerRefresh() { return estado.refresh; },
    async guardarRefresh(t) { estado.refresh = t; },
    async limpiar() { marca += 1; estado.limpiados += 1; estado.token = null; estado.refresh = null; },
  };
  return { estado, tokens, entrar };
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
    // del endpoint. Antes cualquier 401 deslogueaba, y el usuario se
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
    await expect(apiClient.get('/clientes')).rejects.toMatchObject({ status: 408, detail: 'la conexión tardó demasiado; probá de nuevo' });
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
    const armado = preparar(() => {
      armado.estado.refresh = nuevo;
      armado.estado.token = nuevo === null ? null : 'tok-de-otra';
      return respuesta(status, PAR);
    });
    await expect(apiClient.get('/clientes')).rejects.toMatchObject({ status: 502 });
    expect(armado.estado).toEqual({ token: nuevo === null ? null : 'tok-de-otra', refresh: nuevo, limpiados: 0 });
    expect(avisos).not.toHaveBeenCalled();
  });

  const audio = () =>
    postMultipart('/chat/audio', {}, 'audio', { nombre: 'a.m4a', tipo: 'audio/mp4', datos: 'file:///a.m4a' } as never);

  it('`postMultipart`: con la renovación sin confirmar sale ese error y nada se borra', async () => {
    const caida = new TypeError('Network request failed');
    const { estado } = preparar(() => Promise.reject(caida));
    await expect(audio()).rejects.toBe(caida);
    intactos(estado);
  });

  /** Sale un pedido de A que queda colgado; antes de que conteste 401 entra B. */
  async function tardio(pedir: () => Promise<unknown>, token: string | null) {
    const { estado, tokens, entrar } = almacen({ token, refresh: 'rt-de-A' });
    configurarApi({ http: httpFake, tokens });
    let soltar: (r: RespuestaHttp) => void = () => {};
    responder = (p) =>
      p.path === '/auth/refresh' ? respuesta(401) : new Promise<RespuestaHttp>((ok) => { soltar = ok; });
    const resultado = pedir().catch((e: unknown) => e);
    await new Promise((seguir) => setTimeout(seguir, 0));
    avisos.mockReset();
    marcarSesionViva();
    entrar('tok-de-B', 'rt-de-B');
    estado.limpiados = 0;
    soltar(respuesta(401));
    await expect(resultado).resolves.toBeInstanceOf(SesionCambiadaError);
    expect(estado).toEqual({ token: 'tok-de-B', refresh: 'rt-de-B', limpiados: 0 });
    expect(avisos).not.toHaveBeenCalled();
  }

  /** Como `tardio`, pero el pedido de A nunca puede salir sin credencial: se corta al renovar. */
  it.each([
    ['apiClient', () => apiClient.get('/me')],
    ['postMultipart', audio],
  ])('con el token rechazado, %s no manda el pedido y sale UnauthorizedError', async (_nombre, pedir) => {
    const { estado } = preparar(() => respuesta(401), null);
    await expect(pedir()).rejects.toBeInstanceOf(UnauthorizedError);
    expect(peticiones.map((p) => p.path)).toEqual(['/auth/refresh']);
    expect(estado).toEqual({ token: null, refresh: null, limpiados: 1 });
    expect(avisos).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['apiClient', () => apiClient.get('/me')],
    ['postMultipart', audio],
  ])('sin access y con el refresh rechazado, un %s lento no saca a la cuenta que entró después', async (_n, pedir) => {
    const { estado, tokens } = almacen({ token: null, refresh: 'rt-de-A' });
    configurarApi({ http: httpFake, tokens });
    let soltar: ((r: RespuestaHttp) => void) | undefined;
    responder = (p) =>
      p.path === '/auth/refresh' ? respuesta(401) : new Promise<RespuestaHttp>((ok) => { soltar = ok; });
    const resultado = pedir().catch((e: unknown) => e);
    await new Promise((seguir) => setTimeout(seguir, 0));
    estado.token = 'tok-de-B';
    estado.refresh = 'rt-de-B';
    soltar?.(respuesta(401));
    await resultado;
    expect(estado).toMatchObject({ token: 'tok-de-B', refresh: 'rt-de-B' });
  });

  it('el 401 tardío de un pedido directo (ARCA) no toca la sesión de la cuenta que entró después', async () => {
    await tardio(() => conectarArca({ cuit: '20111111112', usuario: 'u', claveFiscal: 'inventada' }), 'tok-de-A');
  });
});

describe('cada pedido queda atado a la sesión con la que salió', () => {
  const avisos = vi.fn();
  let desuscribir: () => void = () => {};

  beforeEach(() => {
    marcarSesionViva();
    avisos.mockReset();
    desuscribir();
    desuscribir = alExpirarSesion(avisos);
  });

  const r = (status: number, cuerpo: unknown = {}): RespuestaHttp => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => cuerpo,
  });
  const PAR = { access_token: 'tok-nuevo', refresh_token: 'rt-rotado' };
  const BUENA = { ok: true, workflow_id: 'w', mensaje: 'm' };

  /** Una promesa que el test resuelve cuando quiere. */
  function pendiente<T = RespuestaHttp>() {
    let soltar!: (valor: T) => void;
    let fallar!: (error: unknown) => void;
    const promesa = new Promise<T>((ok, mal) => { soltar = ok; fallar = mal; });
    return { promesa, soltar, fallar };
  }
  const unTurno = () => new Promise((seguir) => setTimeout(seguir, 0));

  function preparar(token: string | null = 'tok-A') {
    const armado = almacen({ token, refresh: 'rt-A' });
    configurarApi({ http: httpFake, tokens: armado.tokens });
    return { ...armado, entraB: () => armado.entrar('tok-B', 'rt-B') };
  }
  const deB = { token: 'tok-B', refresh: 'rt-B', limpiados: 0 };
  const rutas = () => peticiones.map((p) => p.path);
  const bearer = (p: PeticionHttp) => p.headers?.Authorization;

  const pedidos: [string, () => Promise<unknown>][] = [
    ['lectura', () => apiClient.get('/algo')],
    ['alta', () => apiClient.post('/algo', {})],
    ['archivo', () => postMultipart('/chat/audio', {}, 'audio', { nombre: 'a.m4a', tipo: 'audio/mp4' } as never)],
    ['guardarPerfil', () => guardarPerfil({} as never)],
    ['conectarArca', () => conectarArca({ cuit: '20111111112', usuario: 'u', claveFiscal: 'inventada' })],
  ];

  describe.each(pedidos)('%s', (_nombre, pedir) => {
    it.each([401, 200, 500])('(a) otra cuenta entra con el pedido en curso y contesta %i: un envío, no se entrega', async (status) => {
      const { estado, entraB } = preparar();
      const vuelo = pendiente();
      responder = () => vuelo.promesa;
      const resultado = pedir().catch((e: unknown) => e);
      await unTurno();
      entraB();
      vuelo.soltar(r(status, BUENA));
      expect(await resultado).toBeInstanceOf(SesionCambiadaError);
      expect(peticiones).toHaveLength(1);
      expect(estado).toEqual(deB);
      expect(avisos).not.toHaveBeenCalled();
    });

    it('(b) lo mismo si se corta la red', async () => {
      const { entraB } = preparar();
      const vuelo = pendiente();
      responder = () => vuelo.promesa;
      const resultado = pedir().catch((e: unknown) => e);
      await unTurno();
      entraB();
      vuelo.fallar(new TypeError('sin red'));
      expect(await resultado).toBeInstanceOf(SesionCambiadaError);
      expect(peticiones).toHaveLength(1);
    });

    it('(c) el cambio llega durante la renovación: no se repite ni se guarda lo renovado', async () => {
      const { estado, entraB } = preparar();
      const renovacion = pendiente();
      responder = (p) => (p.path === '/auth/refresh' ? renovacion.promesa : r(401));
      const resultado = pedir().catch((e: unknown) => e);
      await unTurno();
      entraB();
      renovacion.soltar(r(200, PAR));
      expect(await resultado).toBeInstanceOf(SesionCambiadaError);
      expect(peticiones).toHaveLength(2);
      expect(estado).toEqual(deB);
    });

    it('(c2) el cambio llega mientras se guarda lo renovado: la repetición no sale', async () => {
      const { tokens, entraB } = preparar();
      const guardado = pendiente<void>();
      const guardar = tokens.guardarToken;
      tokens.guardarToken = async (t) => { await guardar(t); await guardado.promesa; };
      responder = (p) => (p.path === '/auth/refresh' ? r(200, PAR) : r(401));
      const resultado = pedir().catch((e: unknown) => e);
      await unTurno();
      entraB();
      guardado.soltar();
      expect(await resultado).toBeInstanceOf(SesionCambiadaError);
      expect(peticiones).toHaveLength(2);
    });

    it('(c2) el cambio llega mientras se lee el token: el pedido no sale', async () => {
      const { tokens, entraB } = preparar();
      const lectura = pendiente<void>();
      const leer = tokens.leerToken;
      tokens.leerToken = async () => { const t = await leer(); await lectura.promesa; return t; };
      const resultado = pedir().catch((e: unknown) => e);
      await unTurno();
      entraB();
      lectura.soltar();
      expect(await resultado).toBeInstanceOf(SesionCambiadaError);
      expect(peticiones).toHaveLength(0);
    });

    it('(d) sin token de acceso y con cambio durante la renovación: el pedido no sale', async () => {
      const { entraB } = preparar(null);
      const renovacion = pendiente();
      responder = () => renovacion.promesa;
      const resultado = pedir().catch((e: unknown) => e);
      await unTurno();
      entraB();
      renovacion.soltar(r(200, PAR));
      expect(await resultado).toBeInstanceOf(SesionCambiadaError);
      expect(rutas()).toEqual(['/auth/refresh']);
    });

    it('(e) misma sesión con el token vencido: renueva, repite una vez y sale bien', async () => {
      preparar();
      responder = (p) => {
        if (p.path === '/auth/refresh') return r(200, PAR);
        return bearer(p) === 'Bearer tok-nuevo' ? r(200, BUENA) : r(401);
      };
      await expect(pedir()).resolves.toBeDefined();
      expect(peticiones).toHaveLength(3);
      expect(bearer(peticiones[2]!)).toBe('Bearer tok-nuevo');
    });
  });

  it.each([['primero', true], ['después', false]])(
    '(f) la sesión nueva renueva por su cuenta aunque haya otra renovación en curso (la vieja contesta %s)',
    async (_cuando, viejaPrimero) => {
      const { estado, entraB } = preparar();
      const vieja = pendiente();
      const nueva = pendiente();
      let renovaciones = 0;
      responder = (p) => {
        if (p.path === '/auth/refresh') return (renovaciones++ === 0 ? vieja : nueva).promesa;
        return bearer(p) === 'Bearer tok-nuevo' ? r(200, 'ok') : r(401);
      };
      const deA = apiClient.get('/a').catch((e: unknown) => e);
      await unTurno();
      entraB();
      const primero = apiClient.get('/b1');
      await unTurno();
      expect(renovaciones).toBe(2);
      if (viejaPrimero) {
        vieja.soltar(r(401));
        expect(await deA).toBeInstanceOf(SesionCambiadaError);
      }
      const segundo = apiClient.get('/b2'); // comparte la renovación en curso de su sesión
      await unTurno();
      nueva.soltar(r(200, PAR));
      await expect(primero).resolves.toBe('ok');
      await expect(segundo).resolves.toBe('ok');
      if (!viejaPrimero) {
        vieja.soltar(r(401));
        expect(await deA).toBeInstanceOf(SesionCambiadaError);
      }
      expect(renovaciones).toBe(2);
      expect(estado).toEqual({ token: 'tok-nuevo', refresh: 'rt-rotado', limpiados: 0 });
      expect(avisos).not.toHaveBeenCalled();
    },
  );

  it('(g) si otro cliente rotó los tokens de la misma sesión, la respuesta se entrega', async () => {
    const { estado } = preparar();
    const vuelo = pendiente();
    responder = () => vuelo.promesa;
    const resultado = apiClient.get('/algo');
    await unTurno();
    estado.token = 'tok-rotado';
    estado.refresh = 'rt-rotado';
    vuelo.soltar(r(200, 'ok'));
    await expect(resultado).resolves.toBe('ok');
  });

  it.each([['con token de acceso', 'tok-A'], ['sin token de acceso', null]])(
    '(h) vencimiento real con dos pedidos juntos, %s: los dos «no autorizado» y un solo aviso',
    async (_caso, token) => {
      preparar(token);
      responder = () => r(401);
      const salidas = await Promise.all([
        apiClient.get('/a').catch((e: unknown) => e),
        apiClient.get('/b').catch((e: unknown) => e),
      ]);
      for (const salida of salidas) expect(salida).toBeInstanceOf(UnauthorizedError);
      expect(avisos).toHaveBeenCalledTimes(1);
    },
  );

  it('(h) el que contesta con la sesión ya cerrada no vuelve a avisar', async () => {
    preparar();
    const lento = pendiente();
    responder = (p) => (p.path === '/b' ? lento.promesa : r(401));
    const segundo = apiClient.get('/b').catch((e: unknown) => e);
    await expect(apiClient.get('/a')).rejects.toBeInstanceOf(UnauthorizedError);
    lento.soltar(r(401));
    expect(await segundo).toBeInstanceOf(SesionCambiadaError);
    expect(avisos).toHaveBeenCalledTimes(1);
  });

  it('(i) para quien decide si algo se guardó, el resultado es incierto', () => {
    expect(esResultadoIncierto(new SesionCambiadaError())).toBe(true);
  });

  it.each([
    ['lectura', 200], ['lectura', 500], ['conectarArca', 422],
  ])('(j) el cambio llega mientras baja el cuerpo (%s, %i)', async (nombre, status) => {
    const pedir = pedidos.find(([n]) => n === nombre)![1];
    for (const corta of [false, true]) {
      const { entraB } = preparar();
      const cuerpo = pendiente<unknown>();
      responder = () => ({ ok: status < 300, status, json: () => cuerpo.promesa });
      const resultado = pedir().catch((e: unknown) => e);
      await unTurno();
      entraB();
      if (corta) cuerpo.fallar(new TypeError('corte'));
      else cuerpo.soltar({ detail: 'de la sesión anterior' });
      expect(await resultado).toBeInstanceOf(SesionCambiadaError);
    }
  });

  it('(j2) salir mientras se lee el refresh: ni se renueva ni se avisa', async () => {
    const { tokens } = preparar();
    const lectura = pendiente<void>();
    const leer = tokens.leerRefresh;
    tokens.leerRefresh = async () => { await lectura.promesa; return leer(); };
    responder = () => r(401);
    const resultado = apiClient.get('/a').catch((e: unknown) => e);
    await unTurno();
    await tokens.limpiar();
    lectura.soltar();
    expect(await resultado).toBeInstanceOf(SesionCambiadaError);
    expect(rutas()).toEqual(['/a']);
    expect(avisos).not.toHaveBeenCalled();
  });
});
