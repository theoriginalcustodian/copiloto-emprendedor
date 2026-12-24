import { marcarSesionViva, notificarSesionExpirada, TIMEOUT_HTTP_MS } from '@copiloto/core';

import { clearToken, getRefreshToken, getToken, setRefreshToken, setToken } from '../../auth/session';

/** Vacío = mismo-origen (la SPA se sirve desde el dominio del backend); ver vite-env.d.ts. */
const API_BASE = import.meta.env.VITE_API_BASE ?? '';

/** Error base de la API — siempre trae el status HTTP para que el caller pueda ramificar. */
export class ApiError extends Error {
  readonly status: number;
  readonly detail?: string;
  /** Campos extra de un 409 `errores_web.conflicto(codigo, mensaje, **extra)` (ej. `vigente`,
   * `factura_id`, `candidato`) -- `detail` ya se resolvió al `mensaje` legible, esto es lo que
   * queda para el caller que necesita el dato estructurado, no sólo el texto. */
  readonly extra?: Record<string, unknown>;

  constructor(status: number, message: string, detail?: string, extra?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
    this.extra = extra;
  }
}

/** 401 — token ausente/inválido/expirado. El caller debe volver a login. */
export class UnauthorizedError extends ApiError {
  constructor(detail?: string) {
    super(401, detail ?? 'No autorizado', detail);
    this.name = 'UnauthorizedError';
  }
}

/** 403 — token válido pero sin tenant habilitado. */
export class ForbiddenError extends ApiError {
  constructor(detail?: string) {
    super(403, detail ?? 'Cuenta no habilitada', detail);
    this.name = 'ForbiddenError';
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  body?: unknown;
  /** Default true: inyecta `Authorization: Bearer <token>` si hay token persistido. */
  auth?: boolean;
  /** Tope de cada envío. Ausente → sin tope (hoy sólo lo pasa `me()`). */
  timeoutMs?: number;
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

/** ¿Es el aborto de `AbortSignal.timeout`, y no otro fallo? (algunos navegadores tiran `AbortError`) */
function esCorteDeTiempo(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) return false;
  const { name } = error as { name?: unknown };
  return name === 'TimeoutError' || name === 'AbortError';
}

/** El corte por tiempo como error del cliente; cualquier otro fallo sale tal cual. */
function traducirCorte(error: unknown): unknown {
  if (!esCorteDeTiempo(error)) return error;
  return new ApiError(408, 'la conexión tardó demasiado; probá de nuevo', 'timeout');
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
 * ÚNICO lugar de este cliente que borra la sesión, en el mismo paso en que se comprueba qué
 * credencial se rechazó. El aviso (CTA5) va pegado: quien destruye la sesión es quien sabe que murió.
 */
function rechazar(): Renovacion {
  clearToken();
  notificarSesionExpirada();
  return { tipo: 'rechazada' };
}

async function doRefresh(): Promise<Renovacion> {
  const enviado = getRefreshToken();
  if (!enviado) return rechazar(); // sesión legacy sin refresh token -> no se puede renovar

  let res: Response;
  let data: Partial<Record<string, unknown>> | null | undefined;
  try {
    // fetch CRUDO (no via `request`) para no recursar el interceptor de 401.
    res = await fetch(`${API_BASE}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: enviado }),
      signal: AbortSignal.timeout(TIMEOUT_HTTP_MS),
    });
    if (res.status === 200) {
      data = (await res.json().catch((error: unknown) => {
        if (esCorteDeTiempo(error)) throw error;
        return undefined; // cuerpo ilegible
      })) as typeof data;
    }
  } catch (error) {
    return sinConfirmar(traducirCorte(error));
  }

  // Antes que el código de la respuesta: si mientras tanto la persona salió, entró otra cuenta u otra
  // pestaña ya renovó, la respuesta habla de una sesión que no es la guardada.
  if (getRefreshToken() !== enviado) return sinConfirmar();
  if (res.status === 401) return rechazar();

  const access = data?.access_token;
  const refresh = data?.refresh_token;
  if (typeof access !== 'string' || !access || typeof refresh !== 'string' || !refresh) return sinConfirmar();

  setToken(access);
  setRefreshToken(refresh); // GoTrue ROTA -> persistir el nuevo
  // Hay sesión viva otra vez: rearma el aviso para que una muerte POSTERIOR no salga muda (CTA5).
  marcarSesionViva();
  return { tipo: 'renovada' };
}

/**
 * Bearer para una request autenticada, **renovando si el access token FALTA pero hay refresh**.
 *
 * Gemelo de `bearerVigente()` en `@copiloto/core` (CTA7). Va acá también porque este cliente es el
 * que usan chat, conexiones y cuenta: arreglar sólo el del core dejaba la web con el defecto vivo, y
 * se verificó en el navegador — con el access borrado a mano, la app terminaba en el login.
 *
 * `null` = nunca hubo sesión. Si la renovación no dio un token, LANZA y el pedido no sale sin
 * credencial: su respuesta llegaría tarde y ya no diría nada de la sesión que haya guardada.
 */
async function bearerVigente(): Promise<string | null> {
  const token = getToken();
  if (token) return token;
  if (!getRefreshToken()) return null;
  const renovacion = await refreshSession(); // single-flight: N requests sin token = UN solo /auth/refresh
  if (renovacion.tipo === 'sin_confirmar') throw renovacion.error;
  if (renovacion.tipo === 'rechazada') throw new UnauthorizedError();
  return getToken();
}

interface ErrorDetail {
  mensaje?: string;
  /** `{codigo, ...extra}` de `errores_web.conflicto()` -- `codigo` viaja adentro para que el
   * caller pueda discriminar sin volver a tocar `client.ts` (ver BL-O6 parte B: `vigente`). */
  extra?: Record<string, unknown>;
}

async function readErrorDetail(res: Response): Promise<ErrorDetail> {
  try {
    const data: unknown = await res.json();
    if (data && typeof data === 'object' && 'detail' in data) {
      const detail = (data as { detail?: unknown }).detail;
      if (typeof detail === 'string') return { mensaje: detail };
      // `detail` OBJETO: es la forma de `errores_web.conflicto(codigo, mensaje, **extra)` —
      // `{codigo, mensaje, ...extra}`. Su docstring dice que `mensaje` "sigue siendo el texto que
      // el emprendedor puede leer: el código es para la app, no para la persona". Hasta el
      // 2026-08-07 acá se caía al piso y la UI mostraba el texto genérico del status en su lugar,
      // que no explica nada. El resto de los campos (`codigo`, `vigente`, `factura_id`,
      // `candidato`, ...) viajaban ya en el body pero `client.ts` los descartaba enteros -- ningún
      // caller podía leerlos sin re-implementar el parseo. `extra` es lo que faltaba.
      if (detail && typeof detail === 'object') {
        const { mensaje, ...resto } = detail as Record<string, unknown>;
        const mensajeStr = typeof mensaje === 'string' ? mensaje : undefined;
        return { mensaje: mensajeStr, extra: Object.keys(resto).length > 0 ? resto : undefined };
      }
    }
  } catch {
    // body no-JSON o vacío — sin detail, se usa el mensaje genérico del status.
  }
  return {};
}

/** Un envío con su propio tope: cada intento (el original y el reintento) arranca un plazo nuevo. */
async function enviar(url: string, init: RequestInit, timeoutMs: number | undefined): Promise<Response> {
  if (timeoutMs === undefined) return fetch(url, init);
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw traducirCorte(error);
  }
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, auth = true, timeoutMs } = opts;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };

  if (auth) {
    const token = await bearerVigente();
    if (token) headers.Authorization = `Bearer ${token}`;
  }

  const init: RequestInit = {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  };
  // Sólo reintentamos un 401 si REALMENTE mandamos un Bearer (hay sesión). Sin token, un 401 es
  // definitivo (no logueado) y reintentar sería inútil.
  const sentBearer = auth && headers.Authorization !== undefined;

  let res = await enviar(`${API_BASE}${path}`, init, timeoutMs);

  // Refresh-on-401: si una request CON sesión da 401 (token vencido), renovamos en silencio y
  // reintentamos con el token nuevo. El usuario nunca ve un logout por expiración. Si el refresh
  // es rechazada (refresh token muerto), `res` sigue 401 y cae al manejo de 401 de abajo
  // (clearToken + throw) = logout real. Si no se pudo confirmar (sin red, 5xx), no se borra nada.
  if (res.status === 401 && sentBearer) {
    const renovacion = await refreshSession();
    if (renovacion.tipo === 'sin_confirmar') throw renovacion.error;
    if (renovacion.tipo === 'renovada') {
      const fresh = getToken();
      if (fresh) headers.Authorization = `Bearer ${fresh}`;
      res = await enviar(`${API_BASE}${path}`, init, timeoutMs);
    }
  }

  if (res.ok) {
    if (res.status === 204) return undefined as T;
    try {
      return (await res.json()) as T;
    } catch (error) {
      throw traducirCorte(error); // el tope también puede vencer mientras baja el cuerpo
    }
  }

  const { mensaje, extra } = await readErrorDetail(res);

  if (res.status === 401) {
    // Sólo se informa: la sesión la borra `rechazar`, nunca la respuesta de un pedido.
    throw new UnauthorizedError(mensaje);
  }
  if (res.status === 403) {
    throw new ForbiddenError(mensaje);
  }
  throw new ApiError(res.status, mensaje ?? `Error HTTP ${res.status}`, mensaje, extra);
}

export const apiClient = {
  get<T>(path: string, opts?: Omit<RequestOptions, 'method' | 'body'>): Promise<T> {
    return request<T>(path, { ...opts, method: 'GET' });
  },
  post<T>(path: string, body?: unknown, opts?: Omit<RequestOptions, 'method' | 'body'>): Promise<T> {
    return request<T>(path, { ...opts, method: 'POST', body });
  },
  delete<T>(path: string, opts?: Omit<RequestOptions, 'method' | 'body'>): Promise<T> {
    return request<T>(path, { ...opts, method: 'DELETE' });
  },
};

/**
 * POST `multipart/form-data` compartido — usado por las rutas que suben un archivo (ej.
 * `/chat/audio`). NO fuerza `Content-Type`: el browser tiene que poner el boundary del multipart él
 * mismo; pisarlo a mano rompe el parseo en el backend. Por eso no pasa por `request()` (esa función
 * fuerza `Content-Type: application/json` + `JSON.stringify(body)`, incompatible con `FormData`).
 *
 * Mismo refresh-on-401 que `request()`: sin esto, un dictado con token vencido desloguea en vez de
 * reintentar, y el audio ya grabado se pierde en silencio.
 */
export async function postMultipart<T>(path: string, form: FormData): Promise<T> {
  const headers: Record<string, string> = {};
  // Mismo criterio que `request()`: acá pesa el doble — un dictado ya grabado se perdería por no
  // intentar renovar cuando el access token simplemente falta.
  const token = await bearerVigente();
  if (token) headers.Authorization = `Bearer ${token}`;
  const sentBearer = headers.Authorization !== undefined;

  let res = await fetch(`${API_BASE}${path}`, { method: 'POST', headers, body: form });

  if (res.status === 401 && sentBearer) {
    const renovacion = await refreshSession();
    if (renovacion.tipo === 'sin_confirmar') throw renovacion.error;
    if (renovacion.tipo === 'renovada') {
      const fresh = getToken();
      if (fresh) headers.Authorization = `Bearer ${fresh}`;
      res = await fetch(`${API_BASE}${path}`, { method: 'POST', headers, body: form });
    }
  }

  if (res.ok) return (await res.json()) as T;

  const { mensaje, extra } = await readErrorDetail(res);

  if (res.status === 401) {
    throw new UnauthorizedError(mensaje);
  }
  if (res.status === 403) {
    throw new ForbiddenError(mensaje);
  }
  throw new ApiError(res.status, mensaje ?? `Error HTTP ${res.status}`, mensaje, extra);
}
