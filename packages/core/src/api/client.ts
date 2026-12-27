import { config } from './config';
import { ApiError, ForbiddenError, SesionCambiadaError, UnauthorizedError } from './errors';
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
let refreshInFlight: { marca: string; promesa: Promise<Renovacion> } | null = null;

const marcaActual = (): string => config().tokens.marca?.() ?? '';

/** Una renovación por sesión: la de una sesión anterior no le sirve a la nueva. */
function refreshSession(marca: string): Promise<Renovacion> {
  if (refreshInFlight?.marca === marca) return refreshInFlight.promesa;
  const vuelo = {
    marca,
    promesa: doRefresh(marca).finally(() => {
      if (refreshInFlight === vuelo) refreshInFlight = null;
    }),
  };
  refreshInFlight = vuelo;
  return vuelo.promesa;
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

async function doRefresh(marca: string): Promise<Renovacion> {
  const { tokens } = config();
  const enviado = await tokens.leerRefresh();
  if (marcaActual() !== marca) return sinConfirmar();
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
  if ((await tokens.leerRefresh()) !== enviado || marcaActual() !== marca) return sinConfirmar();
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
async function bearerVigente(marca: string): Promise<string | null> {
  const { tokens } = config();
  const token = await tokens.leerToken();
  if (token) return token;

  const refresh = await tokens.leerRefresh();
  if (!refresh) return null;

  const renovacion = await refreshSession(marca); // single-flight: N requests sin token disparan UN solo refresh
  if (renovacion.tipo === 'sin_confirmar') throw renovacion.error;
  if (renovacion.tipo === 'rechazada') throw new UnauthorizedError();
  return tokens.leerToken();
}

async function safeJson(res: RespuestaHttp): Promise<unknown> {
  try {
    return await res.json();
  } catch (error) {
    if (error instanceof SesionCambiadaError) throw error;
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

/** El detalle es el mismo texto: varias pantallas muestran `error.detail` tal cual. */
const CONEXION_LENTA = 'la conexión tardó demasiado; probá de nuevo';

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
    throw new ApiError(408, CONEXION_LENTA, CONEXION_LENTA);
  }
}

/**
 * Recuerda la sesión de ahora; lo que devuelve lanza `SesionCambiadaError` si ya es otra. La usan cada
 * pedido y las esperas hechas de varios pedidos. Sin API configurada (puertos propios) no hace nada.
 */
export function vigilarSesion(): () => void {
  let marca: string;
  try {
    marca = marcaActual();
  } catch {
    return () => {};
  }
  return () => {
    if (marcaActual() !== marca) throw new SesionCambiadaError();
  };
}

/**
 * ÚNICO camino de un pedido con sesión: pone el Bearer, renueva y repite UNA vez ante un 401, y ata
 * todo a la sesión con la que se lo pidió. Si cambió, no renueva, no repite y no entrega la respuesta:
 * lanza `SesionCambiadaError`.
 *
 * Devuelve la respuesta cruda para quien necesita leer el error por su cuenta (`afip.ts`).
 */
export async function enviarAutenticado(peticion: PeticionHttp): Promise<RespuestaHttp> {
  const marca = marcaActual(); // antes del primer `await`: es la sesión de quien pidió
  const verificar = vigilarSesion();
  const enviarCon = (token: string | null) => {
    verificar(); // sin `await` hasta el envío
    const headers = { ...peticion.headers, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    return enviarConCorte({ ...peticion, headers });
  };
  try {
    const token = await bearerVigente(marca);
    let res = await enviarCon(token);
    verificar();
    // Refresh-on-401: el token venció, se renueva en silencio y se repite. Sin Bearer un 401 es
    // definitivo. Rechazada: la sesión ya se borró y `res` sigue siendo el 401 que se informa.
    if (res.status === 401 && token) {
      const renovacion = await refreshSession(marca);
      if (renovacion.tipo === 'sin_confirmar') throw renovacion.error;
      if (renovacion.tipo === 'rechazada') return res;
      res = await enviarCon((await config().tokens.leerToken()) ?? token);
      verificar();
    }
    const final = res;
    return {
      ok: final.ok,
      status: final.status,
      json: async () => {
        try {
          return await final.json();
        } finally {
          verificar(); // el cuerpo también tarda en bajar
        }
      },
    };
  } catch (error) {
    // «No autorizado» se informa tal cual: puede ser esta misma sesión la que acaba de morir.
    if (!(error instanceof UnauthorizedError)) verificar();
    throw error;
  }
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, auth = true } = opts;
  const peticion: PeticionHttp = {
    metodo: method,
    path,
    headers: { 'Content-Type': 'application/json' },
    cuerpoJson: body,
  };
  const res = await (auth ? enviarAutenticado(peticion) : enviarConCorte(peticion));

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
  const res = await enviarAutenticado({
    metodo: 'POST',
    path,
    headers: {}, // sin `Content-Type`: el límite del multipart lo pone la plataforma
    multipart: { campos, campoArchivo, archivo },
    // Sin corte por tiempo, a propósito: subir un audio por una red lenta puede tardar mucho más que
    // cualquier request JSON, y abortarlo perdería una grabación que el usuario ya hizo. Además el
    // camino nativo del multipart no pasa por `fetch` (`uploadAsync` streamea desde disco) y no tiene
    // dónde enganchar el `AbortController` — declararlo explícito evita que parezca un olvido.
    timeoutMs: 0,
  });

  if (res.ok) return (await res.json()) as T;

  const errorBody = await safeJson(res);
  return mapearError(res.status, errorBody);
}

export { safeJson, stringDetail };
