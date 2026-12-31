import { conSessionIdActividad } from './actividadAlHilo';
import { apiClient } from './client';
import { normalizarDecimal } from '../dinero/formatoDinero';
import { ApiError, codigoDeConflicto, esRespuestaIlegible } from './errors';
import type { ConDisponibilidad } from './afip';
import { nombreDeEslabon, type DestinoTrabajo } from './trabajos';

/**
 * `/gastos` — lo que sale. La otra mitad de la contabilidad de gestión (facturación es lo que entra).
 *
 * Contrato: `coordinacion/en-curso/2026-07-21_contrato_planificacion-a-todos_gastos-fase1.md`.
 * **Toda la forma de este archivo está medida contra el servicio vivo**, no leída del contrato:
 * sonda campo por campo, 28/28, el 2026-07-21 (`scratchpad/sonda_gastos.py`). El contrato y el
 * backend coincidieron, pero eso se verificó — no se asumió.
 *
 * 🔴 **`monto` es un STRING decimal y no se convierte a número en ninguna parte.** Es plata: el
 * `float` de JavaScript pierde centavos, y acá los centavos se suman al resumen del mes, que es
 * justamente el número que el emprendedor va a mirar para decidir. Se transporta y se muestra como
 * string (ver `dinero/formatoDinero.ts`).
 *
 * 🔴 **La fecha la pone el backend en hora de Argentina**, no en UTC, y eso importa más de lo que
 * parece: un gasto cargado a las 21:30 de Argentina ya es "mañana" en UTC, y los días 30 y 31 caerían
 * en el **mes siguiente** — o sea, justo en el resumen. Cuando esta capa manda `fecha`, la manda
 * explícita; cuando la omite, confía en ese default. *(Verificado por accidente afortunado: la sonda
 * corrió 01:41 UTC = 22:41 ART del día anterior, y el gasto salió con la fecha argentina.)*
 *
 * **Corregir y borrar** (`PATCH` / `DELETE /gastos/{id}`, E1.4 en el backend) sirven para cualquier
 * origen del gasto. A qué trabajo pertenece se sigue cambiando por `imputarGasto`, no por acá.
 */

/**
 * Las ocho categorías, **lista cerrada**. Un valor fuera de esto es 400 del backend (medido).
 *
 * Fijas y no libres a propósito: si el LLM inventa el nombre, «mercadería» y «stock» quedan como
 * rubros distintos y *«¿en qué se me va la plata?»* deja de tener respuesta. Lo que el emprendedor
 * dijo textual vive en `descripcion`, que sí es libre.
 */
export const CATEGORIAS_GASTO = [
  'mercaderia',
  'servicios',
  'alquiler',
  'sueldos',
  'impuestos',
  'transporte',
  'herramientas',
  'otros',
] as const;

export type CategoriaGasto = (typeof CATEGORIAS_GASTO)[number];

/** Etiquetas para mostrar. El valor que viaja al backend es siempre la clave, nunca esto. */
export const ETIQUETA_CATEGORIA: Record<CategoriaGasto, string> = {
  mercaderia: 'Mercadería',
  servicios: 'Servicios',
  alquiler: 'Alquiler',
  sueldos: 'Sueldos',
  impuestos: 'Impuestos',
  transporte: 'Transporte',
  herramientas: 'Herramientas',
  otros: 'Otros',
};

export function esCategoriaValida(valor: string): valor is CategoriaGasto {
  return (CATEGORIAS_GASTO as readonly string[]).includes(valor);
}

/** De dónde salió el gasto. **No es decorativo** — ver `Gasto.origen`. */
export type OrigenGasto = 'voz' | 'manual' | 'foto';

/**
 * Cómo se le dice al usuario de dónde salió el gasto (BL-C4). Un solo mapa para web y mobile: los
 * tres valores son los que acepta el backend (`gasto_store.ORIGENES`) — no hay un `mail` porque el
 * backend no lo distingue todavía, y una etiqueta sobre un valor que nunca llega sería inventar.
 * `Record<OrigenGasto, …>` hace que agregar un origen nuevo sin etiqueta rompa la compilación.
 */
export const ETIQUETA_ORIGEN_GASTO: Record<OrigenGasto, string> = {
  voz: 'Lo dictaste',
  foto: 'Salió de una foto',
  manual: 'Lo cargaste a mano',
};

export interface Gasto {
  /** Entero (`bigserial`), no uuid — igual que presupuestos. */
  id: number;
  /** String decimal con 2 decimales. **Nunca `Number()`** — ver el docstring del módulo. */
  monto: string;
  /**
   * Lo que leyó el OCR de la foto, o `null`.
   *
   * 🔴 **Existe para que la precisión del OCR se pueda MEDIR en producción**, y lo pidió esta sesión
   * antes de que existiera el DDL (cuando agregar una columna todavía era gratis). Sin él, un monto
   * aceptado de la sugerencia del OCR queda indistinguible de uno tipeado a mano, y dentro de un mes
   * la pregunta *"¿el OCR acierta?"* no tiene mejor respuesta que una impresión.
   *
   * `monto === montoSugerido` → acertó · distintos → el usuario corrigió · `null` con `origen: 'foto'`
   * → no pudo leer. Es un `SELECT`, no una llamada extra.
   */
  montoSugerido: string | null;
  /** `YYYY-MM-DD`, en hora de Argentina. Ver el docstring del módulo. */
  fecha: string;
  categoria: CategoriaGasto;
  proveedor: string | null;
  medioPago: string | null;
  /** Lo que el emprendedor dijo textual, cuando vino por voz. */
  descripcion: string | null;
  /**
   * 🔴 **Es cómo vamos a saber si la voz se usa de verdad**, en vez de discutirlo de memoria dentro
   * de un mes. La puerta principal de esta función es hablar; si todos terminan tipeando, el dato lo
   * dice este campo y nada más.
   */
  origen: OrigenGasto;
  /**
   * ISO-8601. ⚠️ **Llega como `2026-07-22T01:41:08.185511+00:00`, NO terminado en `Z`** (medido).
   * El ejemplo del contrato mostraba `Z`. No hacer `endsWith('Z')` con esto.
   */
  creadoEn: string;
  /**
   * A qué trabajo está imputado, o `null`.
   *
   * 🔴 **`null` NO significa «sin imputar»: significa «este backend no lo dijo».** Son dos cosas
   * distintas y la UI tiene que poder distinguirlas, porque «sin imputar» es una afirmación sobre
   * la plata del emprendedor. La clave `imputacion` entró al `GET` el 2026-10-14
   * (`apps/copiloto/gasto_store.py`, PR #1175): contra un deploy anterior no viene, y pintar «sin
   * imputar» ahí sería inventar un dato que nadie midió. Sin imputar de verdad son las **tres
   * referencias en `null`** — eso lo contesta `destinoDeImputacion`, no la ausencia del objeto.
   */
  imputacion: ImputacionGasto | null;
}

/**
 * «A qué trabajo está imputado este gasto» — la forma **única**, la misma que devuelve el `PUT` y la
 * que traen `GET /gastos` y `GET /gastos/{id}` (`imputacion_de()`, `apps/copiloto/gasto_store.py:61`).
 *
 * Las tres referencias viajan **siempre**, y a lo sumo UNA es no nula: es invariante de `imputar()`,
 * que escribe las tres columnas en el mismo `UPDATE`. Las tres en `null` = sin imputar.
 *
 * ⚠️ **No se lee campo por campo desde la UI.** Usar `destinoDeImputacion`: si alguna vez llegaran
 * dos refs no nulas, un lector ingenuo mostraría la primera que mira y cada pantalla elegiría una
 * distinta.
 */
export interface ImputacionGasto {
  gastoId: number;
  presupuestoRef: number | null;
  comprobanteRef: number | null;
  cobroRef: number | null;
  /**
   * El rótulo humano del trabajo imputado, ya armado por el backend (`«asesoría contable · #3»`:
   * concepto + **número**, nunca el id). `null` = el backend no lo trajo o no pudo resolver el trabajo.
   * Opcional en el TIPO sólo para no romper a quien arma el objeto a mano (mocks): `parsearImputacion`
   * lo emite siempre. Para pintarlo, `rotuloDeImputacion` — no leerlo campo por campo.
   */
  etiqueta?: string | null;
}

/**
 * El trabajo al que está imputado el gasto, o `null` si no está imputado a ninguno.
 *
 * Es la **única** forma de preguntarlo. `null` tapa dos casos distintos a propósito —las tres refs en
 * `null`, o el backend que no manda `imputacion`— porque para la pregunta *«¿a qué trabajo?»* la
 * respuesta es la misma: a ninguno conocido. Lo que **no** se puede derivar de acá es «está sin
 * imputar», y para eso está `gasto.imputacion !== null` como condición previa.
 */
export function destinoDeImputacion(imp: ImputacionGasto | null): DestinoTrabajo | null {
  if (imp === null) return null;
  if (imp.presupuestoRef != null) return { eslabon: 'presupuesto', ref: imp.presupuestoRef };
  if (imp.comprobanteRef != null) return { eslabon: 'comprobante', ref: imp.comprobanteRef };
  if (imp.cobroRef != null) return { eslabon: 'cobro', ref: imp.cobroRef };
  return null;
}

/**
 * El rótulo con el que se muestra «a qué trabajo está imputado este gasto», o `null` si no hay
 * trabajo imputado.
 *
 * 🔴 **Dos números para el mismo trabajo fue el defecto** (`contrato_` 2026-10-15): el selector rotula
 * `concepto · #numero` y el detalle re-derivaba `Presupuesto #id` desde el id interno. El rótulo viaja
 * con el dato (`imputacion.etiqueta`); acá no se re-deriva. **Sin etiqueta no se inventa un número**:
 * queda el nombre del eslabón solo (`Presupuesto`), que es verdad; un `#` armado con el `ref` no lo es.
 */
export function rotuloDeImputacion(imp: ImputacionGasto | null): string | null {
  if (imp === null) return null;
  const destino = destinoDeImputacion(imp);
  if (destino === null) return null;
  return imp.etiqueta ?? nombreDeEslabon(destino.eslabon);
}

function refNumerica(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * Parsea la clave `imputacion` del wire. **Ausente o no-objeto ⇒ `null`**, que es «no lo dijo», no
 * «sin imputar» (ver `Gasto.imputacion`).
 */
function parsearImputacion(v: unknown, gastoId: number): ImputacionGasto | null {
  if (typeof v !== 'object' || v === null) return null;
  const r = v as Record<string, unknown>;
  // `gasto_id` viene en el objeto, pero manda el id del gasto que estamos normalizando: si el
  // backend mandara otro, el que vale es el del recurso que se pidió.
  return {
    gastoId,
    presupuestoRef: refNumerica(r.presupuesto_ref),
    comprobanteRef: refNumerica(r.comprobante_ref),
    cobroRef: refNumerica(r.cobro_ref),
    // Un string no vacío o `null`: un rótulo en blanco pintaría una fila sin texto.
    etiqueta: typeof r.etiqueta === 'string' && r.etiqueta.trim() !== '' ? r.etiqueta.trim() : null,
  };
}

interface GastoCrudo {
  id: number;
  monto?: string;
  monto_sugerido?: string | null;
  fecha?: string;
  categoria?: string;
  proveedor?: string | null;
  medio_pago?: string | null;
  descripcion?: string | null;
  origen?: string;
  creado_en?: string;
  /** `unknown` y no un tipo: la forma la valida `parsearImputacion`, no la declaración. */
  imputacion?: unknown;
}

function normalizar(g: GastoCrudo): Gasto {
  const categoria = g.categoria ?? '';
  const origen = g.origen ?? '';
  return {
    id: g.id,
    // `?? '0.00'` y no `?? ''`: un gasto sin monto es un dato roto, pero un campo de plata vacío se
    // lee como "gratis". Un cero es visiblemente inconsistente con el resumen y se reporta.
    monto: g.monto ?? '0.00',
    montoSugerido: g.monto_sugerido ?? null,
    fecha: g.fecha ?? '',
    // Cae en 'otros' si el backend mandara algo fuera de la lista. No se inventa una categoría nueva
    // del lado del cliente: la lista cerrada es lo que hace que el resumen tenga sentido.
    categoria: esCategoriaValida(categoria) ? categoria : 'otros',
    proveedor: g.proveedor ?? null,
    medioPago: g.medio_pago ?? null,
    descripcion: g.descripcion ?? null,
    origen: origen === 'voz' || origen === 'foto' ? origen : 'manual',
    creadoEn: g.creado_en ?? '',
    imputacion: parsearImputacion(g.imputacion, g.id),
  };
}

/**
 * "Esta capacidad no está en este deploy" — **el 404 NO entra acá**.
 *
 * En `/gastos/{id}` el 404 es **semántico**: no existe *para este tenant* (incluye el caso de un id
 * ajeno — el backend no confirma la existencia de recursos de otros, y tiene test adversarial).
 * Tratarlo como "no desplegado" le diría "todavía no está disponible" sobre un endpoint vivo.
 */
function noDesplegado(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 405 || err.status === 501);
}

/**
 * 🔴 **Un `GET` a una ruta no desplegada devuelve `200` con `<!doctype html>`**, no 404 ni 405: el
 * front-door monta un catch-all `@app.get("/{full_path}")` para servir el SPA
 * (`apps/copiloto/web.py:141`). El status diría "todo bien" sobre una ruta que no existe.
 *
 * Por eso los GET se validan por **forma**, no por status. La sonda de despliegue, en cambio, va por
 * **POST** (`POST /gastos {}` → 400/422 = vivo · 405 = no desplegado), que es el único verbo que
 * discrimina. Verificado en negativo contra `/gastos` cuando todavía no existía: dio 405.
 */
function esRespuestaDelEndpoint(raw: unknown, clave: string): boolean {
  return typeof raw === 'object' && raw !== null && clave in raw;
}

/**
 * 🔴 **`POST /gastos` y `GET /gastos/{id}` devuelven el gasto PELADO, no `{gasto: …}`.**
 *
 * A diferencia de presupuestos (`{presupuesto: …}`) y perfil (`{perfil: …}`), que sí envuelven.
 * Medido contra el vivo el 2026-07-22 en un barrido de los 8 endpoints: los únicos dos sin envoltura
 * son estos.
 *
 * **Esto ya causó un bug en device y vale contarlo:** el cliente exigía `'gasto' in raw`, la
 * condición era falsa, y `crearGasto` devolvía `no_disponible` **sobre un `201` exitoso**. La card
 * guardaba el gasto y a la vez mostraba *«los gastos todavía no están disponibles»* — con lo cual el
 * emprendedor volvía a tocar Guardar y **creaba un segundo gasto**. El efecto ocurría y el mensaje lo
 * negaba.
 *
 * Lo más incómodo: **mi propia sonda ya había medido esta forma** (verificó las 9 claves del gasto
 * sobre la respuesta cruda) y los tests unitarios pasaban — porque estaban escritos desde la MISMA
 * creencia equivocada que el código. Un test que comparte el supuesto del código no lo verifica.
 *
 * Se valida por `monto` además de `id`: `id` solo aparece en cualquier objeto, `monto` es de acá.
 */
function esGastoPelado(raw: unknown): boolean {
  return typeof raw === 'object' && raw !== null && 'id' in raw && 'monto' in raw;
}

export interface ListarGastosParams {
  /** Default 50 del lado del backend. */
  limit?: number;
  /** El `cursor` de la página anterior. Opaco. */
  cursor?: string;
}

/**
 * El listado del tenant, `fecha DESC`.
 *
 * `total` es **el conteo del tenant, no el largo de la página** — se usa para "37 gastos" aunque la
 * página traiga 50. Tenant sin gastos → `{ status: 'ok', gastos: [], total: 0 }`. **`[]` no es un
 * error**: es el estado normal del primer día.
 */
export async function listarGastos(
  params: ListarGastosParams = {},
): Promise<ConDisponibilidad<{ gastos: Gasto[]; total: number; cursor?: string }>> {
  const query = new URLSearchParams();
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.cursor !== undefined) query.set('cursor', params.cursor);
  const qs = query.toString();
  try {
    const raw = await apiClient.get<{ gastos: GastoCrudo[]; total: number; cursor?: unknown }>(
      qs ? `/gastos?${qs}` : '/gastos',
    );
    if (!esRespuestaDelEndpoint(raw, 'gastos')) return { status: 'no_disponible' };
    const gastos = (raw.gastos ?? []).map(normalizar);
    // `?? gastos.length` y no al revés: `total` es el conteo real y la página puede ser más corta.
    return {
      status: 'ok',
      gastos,
      total: raw.total ?? gastos.length,
      ...(typeof raw.cursor === 'string' && raw.cursor !== '' ? { cursor: raw.cursor } : {}),
    };
  } catch (err) {
    if (noDesplegado(err)) return { status: 'no_disponible' };
    // Un 200 con HTML explota en `res.json()`, no en `mapearError`: llega acá como error de parseo.
    if (esRespuestaIlegible(err)) return { status: 'no_disponible' };
    throw err;
  }
}

/** El detalle. `no_encontrado` cubre el 404 semántico: no existe, **o es de otro tenant**. */
export async function obtenerGasto(
  id: number,
): Promise<ConDisponibilidad<{ gasto: Gasto }> | { status: 'no_encontrado' }> {
  try {
    const raw = await apiClient.get<GastoCrudo>(`/gastos/${id}`);
    // Pelado, no `{gasto: …}` — ver `esGastoPelado`.
    if (!esGastoPelado(raw)) return { status: 'no_disponible' };
    return { status: 'ok', gasto: normalizar(raw) };
  } catch (err) {
    if (noDesplegado(err)) return { status: 'no_disponible' };
    if (err instanceof ApiError && err.status === 404) return { status: 'no_encontrado' };
    if (esRespuestaIlegible(err)) return { status: 'no_disponible' };
    throw err;
  }
}

export interface CrearGastoRequest {
  /** **El único obligatorio.** String decimal > 0. Cero, negativo o no numérico → 400 (medido). */
  monto: string;
  /** Obligatorio. `'voz' | 'manual' | 'foto'`; otro valor → 400 (medido). */
  origen: OrigenGasto;
  /** `YYYY-MM-DD`. Omitido → hoy en Argentina, lo pone el backend. */
  fecha?: string;
  /** Omitida → `'otros'`. Fuera de la lista → 400 (medido). */
  categoria?: CategoriaGasto;
  /** ≤120. */
  proveedor?: string;
  /** ≤40. */
  medioPago?: string;
  /** ≤500. Es donde va lo que el emprendedor dijo textual. */
  descripcion?: string;
  /** Lo que leyó el OCR, cuando `origen: 'foto'`. Ver `Gasto.montoSugerido`. */
  montoSugerido?: string;
  /**
   * Clave de idempotencia (IDEM-gasto/BL-V33): mismo mecanismo que `idemKey` de
   * `CrearPresupuestoRequest` — misma clave ⇒ el backend devuelve el gasto ya creado en vez de
   * duplicarlo (`GastoStore.crear`, PR #666). Sin ella, dos toques de Guardar sobre la misma card
   * crean dos gastos con la misma plata.
   */
  idemKey?: string;
  /** Que avise si ya hay uno parecido: contesta 409 `gasto_duplicado_probable`. */
  avisarParecido?: boolean;
  /** «Es otro»: se guarda igual. */
  confirmarDuplicado?: boolean;
}

/** La pregunta del servidor si el error es «ya hay un gasto parecido»; `null` para cualquier otro. */
export function preguntaGastoParecido(err: unknown): string | null {
  if (!(err instanceof ApiError) || codigoDeConflicto(err.body) !== 'gasto_duplicado_probable') return null;
  const detalle = (err.body as { detail?: { mensaje?: unknown } }).detail;
  return typeof detalle?.mensaje === 'string' && detalle.mensaje.trim() !== ''
    ? detalle.mensaje
    : 'Hay un gasto parecido de estos días. ¿Es otro gasto o el mismo?';
}

/**
 * Las claves ausentes **no se mandan** — no viajan como `null`. Mandar `null` explícito sería pedirle
 * al backend que sobrescriba con vacío en vez de usar su default; en `fecha` eso significaría perder
 * el default de zona horaria argentina, que es exactamente lo que no queremos.
 */
function aBodyCrudo(req: CrearGastoRequest): Record<string, unknown> {
  const body: Record<string, unknown> = { monto: req.monto, origen: req.origen };
  if (req.fecha !== undefined) body.fecha = req.fecha;
  if (req.categoria !== undefined) body.categoria = req.categoria;
  if (req.proveedor !== undefined) body.proveedor = req.proveedor;
  if (req.medioPago !== undefined) body.medio_pago = req.medioPago;
  if (req.descripcion !== undefined) body.descripcion = req.descripcion;
  if (req.montoSugerido !== undefined) body.monto_sugerido = req.montoSugerido;
  if (req.idemKey !== undefined) body.idem_key = req.idemKey;
  if (req.avisarParecido === true) body.avisar_parecido = true;
  if (req.confirmarDuplicado === true) body.confirmar_duplicado = true;
  return body;
}

/**
 * Crea el gasto. **201** con el objeto completo.
 *
 * 🔴 **Nada que venga de voz llega acá sin que el emprendedor lo haya visto y podido corregir**
 * (contrato §5, regla dura). Si Whisper transcribe *«cincuenta mil»* donde dijo *«quince mil»*, ese
 * número entra a la base, envenena la rentabilidad —que es *la razón* por la que carga gastos— y nadie
 * lo va a poder rastrear después: no se ve el gasto mal cargado, se ve el total.
 *
 * Lanza `ApiError` 400 con el `detail` del campo (`"falta monto"`), que es mostrable tal cual.
 */
export async function crearGasto(
  req: CrearGastoRequest,
): Promise<ConDisponibilidad<{ gasto: Gasto }>> {
  try {
    const raw = await apiClient.post<GastoCrudo>('/gastos', conSessionIdActividad(aBodyCrudo(req)));
    // Pelado, no `{gasto: …}` — ver `esGastoPelado`. Este era el bug de la card en device.
    if (!esGastoPelado(raw)) return { status: 'no_disponible' };
    return { status: 'ok', gasto: normalizar(raw) };
  } catch (err) {
    if (noDesplegado(err)) return { status: 'no_disponible' };
    throw err;
  }
}

export interface CategoriaResumen {
  categoria: CategoriaGasto;
  /** String decimal. */
  total: string;
  /**
   * Decimal con 1 posición (`33.3`).
   *
   * 🔴 **NO está garantizado que los porcentajes sumen 100** — lo dice el contrato §6 y hay que
   * creerle: con tres categorías iguales dan `33.3` tres veces. **Quien dibuje barras normaliza sobre
   * la suma real**, no confía en que cierre. Es número (no plata), así que acá sí es `number`.
   */
  porcentaje: number;
}

export interface ResumenGastos {
  /** `YYYY-MM`. */
  periodo: string;
  /** String decimal. `'0.00'` cuando no hubo gastos — que es un dato, no una ausencia. */
  total: string;
  /** Ordenado por total desc, **sin las categorías en cero**. */
  porCategoria: CategoriaResumen[];
  /** `null` si no hay datos del mes anterior. Sirve para "gastaste más/menos que el mes pasado". */
  mesAnterior: string | null;
}

interface CategoriaResumenCruda {
  categoria?: string;
  total?: string;
  porcentaje?: number;
}

interface ResumenCrudo {
  periodo?: string;
  total?: string;
  por_categoria?: CategoriaResumenCruda[] | null;
  mes_anterior?: string | null;
}

/**
 * El resumen del mes — **la recompensa de la función**, no un extra.
 *
 * Sin esto, cargar gastos es trabajo que el emprendedor hace *para* el sistema y se abandona en una
 * semana; con esto, es trabajo que el sistema le devuelve.
 *
 * Un período sin gastos responde **200** con `total: '0.00'` y `porCategoria: []` — **no 404**:
 * "no gastaste nada" es un dato. Medido contra el vivo antes y después de crear un gasto: pasó de
 * `0.00` a `15000.50` con `mercaderia` en `porCategoria` (el control del **efecto**, no de la
 * respuesta).
 */
export async function obtenerResumenGastos(
  periodo?: string,
): Promise<ConDisponibilidad<{ resumen: ResumenGastos }>> {
  const qs = periodo !== undefined ? `?periodo=${encodeURIComponent(periodo)}` : '';
  try {
    const raw = await apiClient.get<ResumenCrudo>(`/gastos/resumen${qs}`);
    // `periodo` y no `total`: `total` podría existir en otra respuesta cualquiera; `periodo` es de
    // este endpoint. Y si la ruta no estuviera declarada ANTES de `/gastos/{id}`, esto llegaría como
    // un 422 `int_parsing` sobre un parámetro que nunca mandamos — el síntoma que hizo falta señalar.
    if (!esRespuestaDelEndpoint(raw, 'periodo')) return { status: 'no_disponible' };
    const porCategoria: CategoriaResumen[] = (raw.por_categoria ?? []).map((c) => ({
      categoria: esCategoriaValida(c.categoria ?? '') ? (c.categoria as CategoriaGasto) : 'otros',
      total: c.total ?? '0.00',
      porcentaje: typeof c.porcentaje === 'number' ? c.porcentaje : 0,
    }));
    return {
      status: 'ok',
      resumen: {
        periodo: raw.periodo ?? '',
        total: raw.total ?? '0.00',
        porCategoria,
        mesAnterior: raw.mes_anterior ?? null,
      },
    };
  } catch (err) {
    if (noDesplegado(err)) return { status: 'no_disponible' };
    if (esRespuestaIlegible(err)) return { status: 'no_disponible' };
    throw err;
  }
}
/**
 * Imputa el gasto a un trabajo, o lo **desimputa** con `destino: null`.
 *
 * 🔴 **Esto NO es la corrección del gasto** (`corregirGasto`): no toca ningún campo del gasto, escribe
 * **a qué trabajo pertenece**, por su propio endpoint (`PUT /gastos/{id}/imputacion`, addendum del
 * hito 3), que el backend expone aparte justamente porque es otra decisión.
 *
 * 🔴 **Imputar nunca es obligatorio** — lo dice el endpoint en su propio docstring
 * (`apps/copiloto/gastos_web.py:162`): *«el gasto ya entró a la caja sin esto; si imputar se volviera
 * un requisito, el emprendedor dejaría de cargar gastos — y perderíamos el dato bueno por exigir el
 * perfecto»*. Ninguna pantalla puede bloquear nada esperando esto.
 *
 * `no_encontrado` cubre el 404, que el backend usa para **dos** casos a propósito: el gasto no existe
 * (o es de otro tenant) **y** el trabajo no existe (o es de otro tenant). No se inventa la diferencia
 * acá: el backend no confirma recursos ajenos, y tiene test adversarial.
 *
 * Un eslabón desconocido es 400 y se propaga como `ApiError` — es un bug del llamador, no un estado
 * del usuario: `destino.eslabon` sale de `EslabonTrabajo`, así que sólo puede pasar por un cast.
 */
export async function imputarGasto(
  id: number,
  destino: DestinoTrabajo | null,
): Promise<ConDisponibilidad<{ imputacion: ImputacionGasto }> | { status: 'no_encontrado' }> {
  // Desimputar manda `{eslabon: null}` SIN `ref`: así lo lee el backend (`ImputacionBody`), y mandar
  // una `ref` junto a un eslabón nulo describiría un destino que no existe.
  const body: Record<string, unknown> = destino === null
    ? { eslabon: null }
    : { eslabon: destino.eslabon, ref: destino.ref };
  try {
    const raw = await apiClient.put<Record<string, unknown>>(`/gastos/${id}/imputacion`, body);
    if (!esRespuestaDelEndpoint(raw, 'imputacion')) return { status: 'no_disponible' };
    const imputacion = parsearImputacion(raw.imputacion, id);
    // `imputacion` envuelta pero ilegible es respuesta rota, no «sin imputar»: no se traduce a un
    // objeto vacío que la UI mostraría como desimputado exitoso.
    if (imputacion === null) return { status: 'no_disponible' };
    return { status: 'ok', imputacion };
  } catch (err) {
    if (noDesplegado(err)) return { status: 'no_disponible' };
    if (err instanceof ApiError && err.status === 404) return { status: 'no_encontrado' };
    throw err;
  }
}

/** Sólo lo que cambia. En los tres opcionales, `null` vacía el dato. */
export type CambiosGasto = Partial<{
  monto: string;
  fecha: string;
  categoria: CategoriaGasto;
  proveedor: string | null;
  medioPago: string | null;
  descripcion: string | null;
}>;

/** «1500», «1500,00» y «1500.00» son el mismo importe. Se compara como texto, nunca con `Number`. */
export function importeComparable(n: string): string {
  return n.includes('.') ? n.replace(/0+$/, '').replace(/\.$/, '') : n;
}

/**
 * Qué cambió entre el gasto y lo que quedó en el formulario. `{}` = no cambió nada.
 *
 * `siempre` son los campos que van aunque sean iguales al original: los de un pedido que salió y no se
 * sabe cómo terminó, así que lo que hay en el servidor puede no ser `original` (E1.11b).
 */
export function cambiosDeGasto(
  original: Gasto,
  editado: {
    monto: string;
    fecha: string;
    categoria: CategoriaGasto;
    proveedor: string;
    medioPago: string;
    descripcion: string;
  },
  siempre: ReadonlySet<keyof CambiosGasto> = new Set(),
): CambiosGasto {
  const cambios: CambiosGasto = {};
  if (siempre.has('monto') || importeComparable(normalizarDecimal(editado.monto)) !== importeComparable(original.monto)) {
    cambios.monto = normalizarDecimal(editado.monto);
  }
  if (siempre.has('fecha') || editado.fecha !== original.fecha) cambios.fecha = editado.fecha;
  if (siempre.has('categoria') || editado.categoria !== original.categoria) cambios.categoria = editado.categoria;
  for (const campo of ['proveedor', 'medioPago', 'descripcion'] as const) {
    const nuevo = editado[campo].trim();
    if (siempre.has(campo) || nuevo !== (original[campo] ?? '').trim()) cambios[campo] = nuevo === '' ? null : nuevo;
  }
  return cambios;
}

/**
 * Corrige un gasto. **200** con el gasto pelado, igual que `GET /gastos/{id}`.
 *
 * A diferencia de las lecturas, **una red caída no se convierte en `no_disponible`**: el servidor pudo
 * haber guardado, así que se lanza y la pantalla lo distingue con `esResultadoIncierto`. Lo mismo un
 * `200` ilegible o con otra forma. Un 400 llega como `ApiError` con el `detail` mostrable.
 */
export async function corregirGasto(
  id: number,
  cambios: CambiosGasto,
): Promise<{ status: 'ok'; gasto: Gasto } | { status: 'no_encontrado' } | { status: 'no_disponible' }> {
  const { medioPago, ...resto } = cambios;
  const body: Record<string, unknown> = medioPago === undefined ? resto : { ...resto, medio_pago: medioPago };
  try {
    const raw = await apiClient.patch<GastoCrudo>(`/gastos/${id}`, body);
    if (!esGastoPelado(raw)) throw new Error('respuesta inesperada al corregir el gasto');
    return { status: 'ok', gasto: normalizar(raw) };
  } catch (err) {
    if (noDesplegado(err)) return { status: 'no_disponible' };
    if (err instanceof ApiError && err.status === 404) return { status: 'no_encontrado' };
    throw err;
  }
}

/** Borra un gasto. **200** con `{"borrado": id}`; `404` = no existe, es ajeno o ya se borró. */
export async function borrarGasto(
  id: number,
): Promise<{ status: 'ok' } | { status: 'no_encontrado' } | { status: 'no_disponible' }> {
  try {
    const raw = await apiClient.del<{ borrado?: number } | null>(`/gastos/${id}`);
    // Sin `borrado` con ese id no se sabe qué pasó: es un resultado incierto, no «no disponible».
    if (raw?.borrado !== id) throw new Error('respuesta inesperada al borrar el gasto');
    return { status: 'ok' };
  } catch (err) {
    if (noDesplegado(err)) return { status: 'no_disponible' };
    if (err instanceof ApiError && err.status === 404) return { status: 'no_encontrado' };
    throw err;
  }
}
