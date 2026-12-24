import { config } from './config';
import { ApiError, ForbiddenError, UnauthorizedError } from './errors';
import { marcarSesionViva, notificarSesionExpirada } from './sesion';
import type { ArchivoSubida, PeticionHttp, RespuestaHttp } from './http';

interface RequestOptions {
  /** Misma unión que `PeticionHttp['metodo']`: eran dos listas del mismo concepto y `PATCH` estaba
   *  en una sola, así que agregar el método al cliente no compilaba aunque el puerto ya lo aceptara. */
  method?: PeticionHttp['metodo'];
  body?: unknown;
  /** Default true: inyecta `Authorization: Bearer <token>` si hay token persistido. */
  auth?: boolean;
}

/**
 * Resultado de renovar. «Rechazada» es el servidor diciendo que la credencial no vale (401) o que no
 * hay con qué renovar; «sin confirmar» es todo lo demás, y NO autoriza a borrar nada.
 */
type Renovacion = { tipo: 'renovada' } | { tipo: 'rechazada' } | { tipo: 'sin_confirmar'; error: unknown };

function sinConfirmar(
  error: unknown = new ApiError(502, 'no pudimos renovar la sesión; probá de nuevo'),
): Renovacion {
  return { tipo: 'sin_confirmar', error };
}

// Single-flight: si varias requests dan 401 a la vez, un SOLO refresh corre (GoTrue ROTA el
// refresh en cada uso -> dos refresh concurrentes = el 2º falla por token ya rotado = logout
// espurio). Los 401 concurrentes esperan la MISMA promesa.
let refreshInFlight: Promise<Renovacion> | null = null;

function refreshSession(): Promise<Renovacion> {
  if (!refreshInFlight) {
    refreshInFlight = doRefresh().finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

/**
 * ÚNICO lugar del cliente que borra la sesión. Va pegado a la comprobación de qué credencial se
 * rechazó: borrar más tarde, al llegar la respuesta de un pedido, podría llevarse otra sesión.
 */
async function rechazar(): Promise<Renovacion> {
  const borrado = config().tokens.limpiar();
  // El aviso sale sin esperar el borrado, en el mismo paso (CTA5).
  notificarSesionExpirada();
  await borrado;
  return { tipo: 'rechazada' };
}

async function doRefresh(): Promise<Renovacion> {
  const { tokens } = config();
  const enviado = await tokens.leerRefresh();
  if (!enviado) return rechazar(); // sesión legacy sin refresh token -> no se puede renovar

  let res: RespuestaHttp;
  try {
    // Vía el HttpPort CRUDO (no via `apiClient`/`request`) para no recursar el interceptor de 401.
    res = await enviarConCorte({
      metodo: 'POST',
      path: '/auth/refresh',
      headers: { 'Content-Type': 'application/json' },
      cuerpoJson: { refresh_token: enviado },
    });
  } catch (error) {
    return sinConfirmar(error);
  }
  const data = res.status === 200 ? ((await safeJson(res)) as Partial<Record<string, unknown>> | null | undefined) : undefined;

  // Antes que el código de la respuesta: si mientras tanto la persona salió, entró otra cuenta o ya
  // se renovó por otro lado, la respuesta habla de una sesión que no es la guardada.
  if ((await tokens.leerRefresh()) !== enviado) return sinConfirmar();
  if (res.status === 401) return rechazar();

  const access = data?.access_token;
  const refresh = data?.refresh_token;
  if (typeof access !== 'string' || !access || typeof refresh !== 'string' || !refresh) return sinConfirmar();

  // Las dos escrituras salen juntas: un borrado posterior (logout) queda detrás de ambas.
  await Promise.all([tokens.guardarToken(access), tokens.guardarRefresh(refresh)]); // GoTrue ROTA
  // Hay sesión viva otra vez: rearma el aviso para que una muerte POSTERIOR no salga muda (CTA5).
  marcarSesionViva();
  return { tipo: 'renovada' };
}

/**
 * El Bearer para una request autenticada, **renovando si el access token FALTA pero hay refresh**.
 *
 * Antes se leía el token y listo: sin access token se mandaba la request pelada, el backend
 * respondía `missing or malformed Authorization header`, y como no habíamos mandado Bearer no se
 * intentaba ninguna renovación — el 401 caía derecho al logout. O sea que la recuperación cubría el
 * token *vencido* y no el token *perdido*, y perdido es lo que le pasó a la sesión del operador
 * (2026-08-07). El supuesto enterrado era «sin access token ⇒ no logueado», y son dos cosas
 * distintas: con refresh token guardado hay sesión, sólo falta el access.
 *
 * `null` = nunca hubo sesión. Si la renovación no dio un token, LANZA y el pedido no sale sin
 * credencial: su respuesta llegaría tarde y ya no diría nada de la sesión que haya guardada.
 */
async function bearerVigente(): Promise<string | null> {
  const { tokens } = config();
  const token = await tokens.leerToken();
  if (token) return token;

  const refresh = await tokens.leerRefresh();
  if (!refresh) return null;

  const renovacion = await refreshSession(); // single-flight: N requests sin token disparan UN solo refresh
  if (renovacion.tipo === 'sin_confirmar') throw renovacion.error;
  if (renovacion.tipo === 'rechazada') throw new UnauthorizedError();
  return tokens.leerToken();
}

async function safeJson(res: RespuestaHttp): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined; // body no-JSON o vacío
  }
}

function stringDetail(body: unknown): string | undefined {
  if (body && typeof body === 'object' && 'detail' in body) {
    const detail = (body as { detail?: unknown }).detail;
    if (typeof detail === 'string') return detail;
  }
  return undefined;
}

/**
 * Mapeo COMPARTIDO de un status HTTP no-ok + body ya parseado a la excepción tipada
 * correspondiente. En el proyecto de origen vivía TRIPLICADO (`audio.ts`, los endpoints
 * clínicos ahora descartados, `clientes.ts`); acá hay UN solo lugar. SIEMPRE lanza.
 *
 * Sólo traduce: un 401 de un pedido NO borra la sesión (ver `rechazar`).
 */
export async function mapearError(status: number, body: unknown): Promise<never> {
  const detail = stringDetail(body);

  if (status === 401) {
    throw new UnauthorizedError(detail, body);
  }
  if (status === 403) {
    throw new ForbiddenError(detail, body);
  }
  // `body` (no sólo el `detail` string): hay endpoints cuyo mismo status tiene dos causas y sólo se
  // distinguen por un campo que el backend adjunta. Ver el docstring de `ApiError.body`.
  throw new ApiError(status, detail ?? `Error HTTP ${status}`, detail, body);
}

/** ¿Es el aborto por timeout del adaptador, y no otro fallo de red? */
function esCorteDeTiempo(error: unknown): boolean {
  // `AbortError` es lo que tiran `fetch` (web) y el `fetch` de Expo (nativo) al abortar. Se mira el
  // `name` y no `instanceof DOMException` porque el core NO puede tocar tipos del DOM (ADR-010).
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

/**
 * Envía y convierte el corte por tiempo en un error del dominio del cliente.
 *
 * Sin esto, un `AbortError` crudo sube por toda la app: cada pantalla tendría que reconocer un tipo
 * del navegador para distinguir "tardó demasiado" de un bug. Como `ApiError` 408, entra por el mismo
 * camino que cualquier otro fallo HTTP y las pantallas que ya muestran `error.detail` lo muestran sin
 * cambiar una línea.
 */
async function enviarConCorte(peticion: PeticionHttp): Promise<RespuestaHttp> {
  const { http } = config();
  try {
    return await http.enviar(peticion);
  } catch (error) {
    if (!esCorteDeTiempo(error)) throw error;
    throw new ApiError(408, 'la conexión tardó demasiado; probá de nuevo', 'timeout');
  }
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, auth = true } = opts;
  const { tokens } = config();   // el `http` lo toma `enviarConCorte`, que envuelve el envío
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };

  if (auth) {
    const token = await bearerVigente();
    if (token) headers.Authorization = `Bearer ${token}`;
  }

  const peticion: PeticionHttp = { metodo: method, path, headers, cuerpoJson: body };
  // Sólo reintentamos un 401 si REALMENTE mandamos un Bearer (hay sesión). Sin token, un 401 es
  // definitivo (no logueado) y reintentar sería inútil.
  const sentBearer = auth && headers.Authorization !== undefined;

  let res = await enviarConCorte(peticion);

  // Refresh-on-401: si una request CON sesión da 401 (token vencido), renovamos en silencio y
  // reintentamos con el token nuevo. El usuario nunca ve un logout por expiración. Si la renovación
  // es rechazada (refresh token muerto), `res` sigue 401 y cae al manejo de 401 de abajo
  // (limpiar tokens + throw) = logout real. Si no se pudo confirmar (sin red, 5xx), no se borra nada.
  if (res.status === 401 && sentBearer) {
    const renovacion = await refreshSession();
    if (renovacion.tipo === 'sin_confirmar') throw renovacion.error;
    if (renovacion.tipo === 'renovada') {
      const fresh = await tokens.leerToken();
      if (fresh) headers.Authorization = `Bearer ${fresh}`;
      res = await enviarConCorte({ ...peticion, headers });
    }
  }

  if (res.ok) {
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  const errorBody = await safeJson(res);
  return mapearError(res.status, errorBody);
}

export const apiClient = {
  get<T>(path: string, opts?: Omit<RequestOptions, 'method' | 'body'>): Promise<T> {
    return request<T>(path, { ...opts, method: 'GET' });
  },
  post<T>(path: string, body?: unknown, opts?: Omit<RequestOptions, 'method' | 'body'>): Promise<T> {
    return request<T>(path, { ...opts, method: 'POST', body });
  },
  /**
   * `PUT` — lo usa `imputarGasto` (`PUT /gastos/{id}/imputacion`), el primer PUT del repo.
   *
   * Es `PUT` y no `PATCH` porque el backend trata la imputación como **el estado completo** del
   * destino: un solo `UPDATE` escribe las tres columnas de referencia en el mismo movimiento
   * (`apps/copiloto/trabajo_store.py`, `imputar()`), así que mandar «a este trabajo» reemplaza lo
   * que hubiera, y `{"eslabon": null}` lo deja sin imputar. No hay mezcla parcial que parchear.
   */
  put<T>(path: string, body?: unknown, opts?: Omit<RequestOptions, 'method' | 'body'>): Promise<T> {
    return request<T>(path, { ...opts, method: 'PUT', body });
  },
  /**
   * `PATCH` — lo usa `cambiarEstadoPresupuesto` (hito 3). El `HttpPort` ya declaraba `'PATCH'` en su
   * unión de métodos y los dos adaptadores lo pasan tal cual a `fetch()` sin ramificar, así que esto
   * es sólo el atajo que faltaba del lado del cliente: no hubo que tocar ninguna plataforma.
   *
   * *(El comentario de `http.ts` decía que lo usaba `actualizarCliente`. Esa función ya no existe —
   * la edición de cliente terminó siendo `POST /clientes/{id}` — así que hasta hoy no había ningún
   * PATCH vivo en el repo.)*
   */
  patch<T>(path: string, body?: unknown, opts?: Omit<RequestOptions, 'method' | 'body'>): Promise<T> {
    return request<T>(path, { ...opts, method: 'PATCH', body });
  },
  /** `DELETE`. El recurso viaja en el path (`/afip/facturas/{id}/items/{indice}`); el único con body es
   * `DELETE /cuenta`, que exige el texto de confirmación. */
  del<T>(path: string, opts?: Omit<RequestOptions, 'method'>): Promise<T> {
    return request<T>(path, { ...opts, method: 'DELETE' });
  },
};

/**
 * POST `multipart/form-data` compartido — usado por las rutas que suben un archivo (ej.
 * `/chat/audio`). Adjunta el Bearer si hay sesión, pero NO fuerza `Content-Type` (el adaptador de
 * plataforma tiene que poner el boundary del multipart él mismo — en web, el browser; pisarlo a
 * mano rompe el parseo en el backend).
 */
export async function postMultipart<T>(
  path: string,
  campos: Record<string, string>,
  campoArchivo: string,
  archivo: ArchivoSubida,
): Promise<T> {
  const { http, tokens } = config();
  const headers: Record<string, string> = {};
  // Mismo criterio que `request()`: el access token puede faltar sin que la sesión esté muerta.
  // Acá pesa el doble — un dictado ya grabado se perdería por no intentar la renovación.
  const token = await bearerVigente();
  if (token) headers.Authorization = `Bearer ${token}`;
  const sentBearer = headers.Authorization !== undefined;

  const peticion = {
    metodo: 'POST' as const,
    path,
    headers,
    multipart: { campos, campoArchivo, archivo },
    // Sin corte por tiempo, a propósito: subir un audio por una red lenta puede tardar mucho más que
    // cualquier request JSON, y abortarlo perdería una grabación que el usuario ya hizo. Además el
    // camino nativo del multipart no pasa por `fetch` (`uploadAsync` streamea desde disco) y no tiene
    // dónde enganchar el `AbortController` — declararlo explícito evita que parezca un olvido.
    timeoutMs: 0,
  };

  let res = await http.enviar(peticion);

  // Refresh-on-401 — mismo criterio que `request()`: sin esto, un dictado con token vencido
  // desloguea en vez de reintentar, y el audio ya grabado se pierde silenciosamente.
  if (res.status === 401 && sentBearer) {
    const renovacion = await refreshSession();
    if (renovacion.tipo === 'sin_confirmar') throw renovacion.error;
    if (renovacion.tipo === 'renovada') {
      const fresh = await tokens.leerToken();
      if (fresh) headers.Authorization = `Bearer ${fresh}`;
      res = await http.enviar({ ...peticion, headers });
    }
  }

  if (res.ok) return (await res.json()) as T;

  const errorBody = await safeJson(res);
  return mapearError(res.status, errorBody);
}

export { safeJson, stringDetail };
