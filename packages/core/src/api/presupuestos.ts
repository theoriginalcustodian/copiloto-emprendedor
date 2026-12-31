import { conSessionIdActividad } from './actividadAlHilo';
import { apiClient } from './client';
import { ApiError, codigoDeConflicto, mensajeDeConflicto, esRespuestaIlegible } from './errors';
import type { ConDisponibilidad } from './afip';
import { formatearCantidad, formatearImporteSinCentavosCero } from '../dinero/formatoDinero';

/**
 * `/presupuestos` — los presupuestos del emprendedor: alta, listado, detalle y el atajo a facturar.
 *
 * Contrato: `coordinacion/abierto/2026-07-21_contrato_backend-perfil-negocio-y-presupuestos.md` §2,
 * **con las correcciones del `addendum_backend-control-corregido-y-los-huecos-cerrados.md`**, que
 * cambió tres cosas del contrato original y hay que leerlas juntas:
 *   1. el `id` es un **entero**, no un uuid (la convención de `provision_tables.py` es `bigserial`),
 *   2. el objeto trae `reemplazado_por`, que el contrato no tenía,
 *   3. el listado devuelve **sólo los vigentes** salvo que se pida lo contrario.
 *
 * 🔴 **Los montos son STRINGS y no se convierten a número en ninguna parte de este archivo.** Son
 * plata: el `float` de JavaScript pierde precisión (`0.1 + 0.2 !== 0.3`), y un redondeo de un centavo
 * en un presupuesto que después se factura es un problema fiscal, no un detalle de formato. Se
 * transportan y se muestran como string. El backend garantiza **siempre 2 decimales** (`"45000.00"`,
 * nunca `"45000"` ni `"45000.0"`), así que formatear no requiere normalizar antes.
 *
 * 🔴 **El `total` lo calcula el BACKEND** (`Σ cantidad × precio_unitario`). No se manda al crear; si
 * se mandara, se ignora. Una sola fuente para la aritmética del dinero.
 *
 * 🔴 **`cliente_id` sale del JWT.** Nada de acá lo acepta ni lo manda. Pedir `/presupuestos/13`
 * cuando 13 es de otro tenant devuelve 404 — el backend no confirma la existencia de recursos ajenos,
 * y tiene test adversarial de eso.
 */

/** El receptor del presupuesto — a quién se le presupuesta. */
export interface ReceptorPresupuesto {
  nombre: string;
  /** 96=DNI · 80=CUIT · 99=sin identificar. */
  docTipo: number | null;
  docNro: string;
  /** 5 = consumidor final. */
  condicionIva: number | null;
  domicilio: string;
  /** Mail o teléfono — por dónde mandárselo. */
  contacto: string;
}

/** Un ítem del presupuesto. `cantidad` y `precioUnitario` son STRINGS decimales (ver el docstring). */
export interface ItemPresupuesto {
  orden: number;
  descripcion: string;
  cantidad: string;
  precioUnitario: string;
  codigo: string;
}

export interface Presupuesto {
  /** 🔴 **Entero**, no uuid — corregido por el addendum del 2026-07-21. */
  id: number;
  /** Correlativo POR TENANT, lo asigna el backend. Un reemplazo **consume número nuevo**. */
  numero: number;
  /** ISO-8601 UTC. */
  fecha: string;
  /** Título corto — es lo que se lee en la card. */
  concepto: string;
  receptor: ReceptorPresupuesto;
  /**
   * 🔴 **Sólo viene en el DETALLE.** El listado lo omite a propósito (respuestas más chicas): ahí
   * llega `[]` y lo que hay que mostrar es `cantidadItems`, que sí viene siempre. Confundirlos haría
   * que toda card diga "0 ítems".
   */
  items: ItemPresupuesto[];
  /** SIEMPRE presente — en listado y en detalle. Es lo que va en la card. */
  cantidadItems: number;
  /** String decimal con 2 decimales. Ver el docstring del módulo. */
  total: string;
  moneda: string;
  /**
   * El Doc de Google generado, o `null`.
   *
   * 🔴 **`null` NO es un error.** El presupuesto se crea igual aunque el emprendedor no tenga
   * `googledocs` conectado o Google falle — misma decisión que el archivado en Drive de las facturas.
   * Y el link **puede morir después**: el Doc vive en el Drive del usuario, que lo puede borrar,
   * mover o renombrar. La card no depende del Doc; el Doc es una proyección, no la fuente.
   */
  docLink: string | null;
  docId: string | null;
  sheetFila: string | null;
  /** Id del presupuesto al que este reemplaza, o `null`. Sirve para decir "reemplaza al N° 7". */
  reemplazaA: number | null;
  /**
   * Id del presupuesto que reemplazó a este, o `null`.
   *
   * 🔴 **Es la mitad que faltaba, y la pidió esta sesión.** Con sólo `reemplazaA` —que apunta hacia
   * atrás— saber si a ESTE lo reemplazaron exigía escanear la lista entera buscando quién lo
   * referencia, y con paginación el que lo reemplaza puede no estar en la página pedida: una
   * respuesta que a veces acierta. El backend lo resuelve en SQL (`NOT EXISTS`), así que es correcto
   * sin importar la paginación.
   */
  reemplazadoPor: number | null;
  /** Id del **borrador** de factura, si alguien tocó Facturar. Ver `facturado`. */
  facturaId: string | null;
  /**
   * 🔴 **Este es el campo del badge, y NO es `facturaId != null`.** Son distintos a propósito: un
   * borrador que el usuario canceló deja `facturaId` puesto y `facturado: false`. Derivar el badge de
   * `facturaId` marcaría como facturados presupuestos cuya factura nunca se emitió.
   *
   * → badge: `facturado`. Link a la factura: `facturaId`.
   */
  facturado: boolean;
  /**
   * ¿Se lo tomaron? — hito 3, forma declarada por backend antes de implementar.
   *
   * 🔴 **`null` significa «el backend todavía no manda este campo», NO «pendiente».** Es la
   * distinción que sostiene la pantalla entera: el contrato separa **ganado** (`aprobado`),
   * **perdido** (`desestimado`) y **no sé** (`pendiente`), y *«el que cuenta los no-marcados como
   * rechazos miente sobre la tasa de conversión»*. Si acá cayera a `'pendiente'` por defecto, antes
   * del deploy **todos** los presupuestos se verían como pendientes de verdad — un dato afirmado
   * sobre uno inexistente, y encima indistinguible del bueno.
   */
  estado: EstadoPresupuesto | null;
  /** Cuándo se marcó el estado actual. `null` si nunca se tocó o si el backend no lo manda. */
  estadoActualizadoEn: string | null;
  /**
   * 🔴 **Es un MATIZ de `pendiente`, no una cuarta categoría.** Lo deriva el backend (pendiente + más
   * de 30 días, parametrizable) y no existe como estado guardado. Pintarlo como si fuera un estado
   * propio volvería a mezclar «no sé» con «me dijeron que no».
   *
   * `null` = el backend no lo manda todavía. `false` sobre un presupuesto de hace un año sería una
   * afirmación falsa.
   */
  sinRespuesta: boolean | null;
}

/** Los tres valores ESCRIBIBLES. `sin_respuesta` no está acá a propósito: es derivado. */
export type EstadoPresupuesto = 'pendiente' | 'aprobado' | 'desestimado';

interface ReceptorCrudo {
  nombre?: string;
  doc_tipo?: number | null;
  doc_nro?: string | null;
  condicion_iva?: number | null;
  domicilio?: string | null;
  contacto?: string | null;
}

interface ItemCrudo {
  orden?: number;
  descripcion?: string;
  cantidad?: string;
  precio_unitario?: string;
  codigo?: string | null;
}

interface PresupuestoCrudo {
  id: number;
  numero?: number;
  fecha?: string;
  concepto?: string;
  receptor?: ReceptorCrudo | null;
  items?: ItemCrudo[] | null;
  cantidad_items?: number;
  total?: string;
  moneda?: string;
  doc_link?: string | null;
  doc_id?: string | null;
  sheet_fila?: string | null;
  reemplaza_a?: number | null;
  reemplazado_por?: number | null;
  factura_id?: string | null;
  facturado?: boolean;
  estado?: string | null;
  estado_actualizado_en?: string | null;
  sin_respuesta?: boolean | null;
}

function normalizarReceptor(r: ReceptorCrudo | null | undefined): ReceptorPresupuesto {
  return {
    nombre: r?.nombre ?? '',
    docTipo: r?.doc_tipo ?? null,
    docNro: r?.doc_nro ?? '',
    condicionIva: r?.condicion_iva ?? null,
    domicilio: r?.domicilio ?? '',
    contacto: r?.contacto ?? '',
  };
}

function normalizarItem(i: ItemCrudo, indice: number): ItemPresupuesto {
  return {
    orden: i.orden ?? indice,
    descripcion: i.descripcion ?? '',
    // `?? '0.00'` y no `?? ''`: un ítem sin cantidad es un dato roto, pero mostrar vacío donde va
    // plata se lee como "gratis". Un cero es visiblemente inconsistente con el total y se reporta.
    cantidad: i.cantidad ?? '0',
    precioUnitario: i.precio_unitario ?? '0.00',
    codigo: i.codigo ?? '',
  };
}

function normalizar(p: PresupuestoCrudo): Presupuesto {
  const items = (p.items ?? []).map(normalizarItem);
  return {
    id: p.id,
    numero: p.numero ?? 0,
    fecha: p.fecha ?? '',
    concepto: p.concepto ?? '',
    receptor: normalizarReceptor(p.receptor),
    items,
    // 🔴 `?? items.length` y NO `items.length` a secas: en el listado `items` viene vacío a
    // propósito, así que invertir la precedencia haría que toda card dijera "0 ítems".
    cantidadItems: p.cantidad_items ?? items.length,
    total: p.total ?? '0.00',
    moneda: p.moneda ?? 'ARS',
    docLink: p.doc_link ?? null,
    docId: p.doc_id ?? null,
    sheetFila: p.sheet_fila ?? null,
    reemplazaA: p.reemplaza_a ?? null,
    reemplazadoPor: p.reemplazado_por ?? null,
    facturaId: p.factura_id ?? null,
    facturado: p.facturado === true,
    // ⛔ Sin `?? 'pendiente'` — ver el docstring del campo. Un valor que no reconocemos también cae
    // en `null`: si el backend agrega un cuarto estado, mostrarlo como pendiente sería peor que no
    // mostrar nada.
    estado: estadoValido(p.estado),
    estadoActualizadoEn: p.estado_actualizado_en ?? null,
    // ⛔ Sin `=== true`: eso colapsaría "no vino" a `false`, y `false` sobre un presupuesto de hace
    // un año es una afirmación, no una ausencia.
    sinRespuesta: typeof p.sin_respuesta === 'boolean' ? p.sin_respuesta : null,
  };
}

/** Sólo los tres del contrato. Cualquier otra cosa —o nada— es `null` = "no sé". */
function estadoValido(v: unknown): EstadoPresupuesto | null {
  return v === 'pendiente' || v === 'aprobado' || v === 'desestimado' ? v : null;
}

/**
 * "Esta capacidad no está en este deploy" — **el 404 NO entra acá**.
 *
 * El backend declaró los códigos endpoint por endpoint: en `/presupuestos/{id}` el 404 es semántico
 * ("no existe para este tenant", que incluye el caso de un id ajeno). Tratarlo como "no desplegado"
 * le diría al usuario "todavía no está disponible" sobre un endpoint vivo contestando bien.
 *
 * El `405` sí: el front-door monta un catch-all `@app.get("/{full_path}")` para servir el SPA
 * (`apps/copiloto/web.py:141`), y una ruta no desplegada matchea ese handler → FastAPI contesta 405 a
 * todo verbo que no sea GET. **Para GET no hay 405** — de eso se ocupa `esRespuestaDelEndpoint`.
 */
function noDesplegado(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 405 || err.status === 501);
}

/**
 * 🔴 **Un `GET` a una ruta no desplegada devuelve `200` con `<!doctype html>`, no 404 ni 405.**
 *
 * Medido contra el servicio vivo el 2026-07-21 sobre las tres rutas de este contrato. El status por
 * sí solo diría "desplegado y todo bien" sobre una ruta que no existe — el instrumento que confirma
 * en vez de verificar. Por eso la respuesta se valida por su **forma**: si el 200 no trae la clave
 * que el contrato promete, no fue este endpoint el que contestó.
 *
 * (El propio backend cayó en esta trampa: propuso un control por GET tres párrafos después de
 * escribir la advertencia de que los GET no discriminan. Lo reconoció y adoptó el control por POST.)
 */
function esRespuestaDelEndpoint(raw: unknown, clave: string): boolean {
  return typeof raw === 'object' && raw !== null && clave in raw;
}

/**
 * Tope del listado del backend (`LIMITE_LISTADO_MAX`, `apps/copiloto/presupuestos_web.py`). Sin `limit`
 * el endpoint corta en 50 (`LIMITE_LISTADO_DEFAULT`) y **no avisa**: quien derive una CIFRA del listado
 * (el resumen «Esperando respuesta») tiene que pedir este tope explícito y llamar a
 * `listadoLlegoAlTope` — una suma sobre una página truncada se lee como el total y no lo es (SM-D2 punto 3).
 */
export const LIMITE_LISTADO_PRESUPUESTOS = 200;

/**
 * `true` si la página llegó al tope pedido: puede haber más presupuestos de los que se ven, así que
 * cualquier agregado calculado sobre ella es PARCIAL y la pantalla lo tiene que decir.
 */
export function listadoLlegoAlTope(cantidad: number, limite: number = LIMITE_LISTADO_PRESUPUESTOS): boolean {
  return cantidad >= limite;
}

/**
 * `true` si el listado NO trae todos los presupuestos del tenant: «hay 50 de 200», no «hay 50».
 *
 * Con `total` (el backend lo manda desde `72b85cba`) la respuesta es un HECHO: faltan filas ⇔
 * `cantidad < total`. Sin `total` (backend anterior al deploy, o un mock) cae a la heurística de
 * `listadoLlegoAlTope`, que sólo sabe que la página se llenó. Un listado cortado por el tope sin
 * avisarlo se lee como «no tenés ese trabajo» cuando es «no entró en la página».
 */
export function listadoTruncado(
  cantidad: number,
  total: number | undefined,
  limite: number = LIMITE_LISTADO_PRESUPUESTOS,
): boolean {
  return total !== undefined ? cantidad < total : listadoLlegoAlTope(cantidad, limite);
}

export interface ListarPresupuestosParams {
  /** Default 50, máximo 200 del lado del backend. */
  limit?: number;
  /** El `cursor` de la página anterior. Opaco. */
  cursor?: string;
  /**
   * `true` trae también los que ya fueron reemplazados — el historial.
   *
   * Por default el backend devuelve **sólo los vigentes**, y eso resuelve el caso común: corregir un
   * presupuesto tres veces dejaría cuatro cards del mismo trabajo sin forma de saber cuál vale.
   */
  incluirReemplazados?: boolean;
}

/**
 * El listado para las cards. **Sin `items`** — usar `cantidadItems`.
 *
 * Tenant sin presupuestos → `{ status: 'ok', presupuestos: [] }`. **Nunca 404, y `[]` no es un
 * error**: es el estado normal del primer día.
 */
export async function listarPresupuestos(
  params: ListarPresupuestosParams = {},
): Promise<ConDisponibilidad<{ presupuestos: Presupuesto[]; total?: number; cursor?: string }>> {
  const query = new URLSearchParams();
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.incluirReemplazados === true) query.set('incluir_reemplazados', 'true');
  if (params.cursor !== undefined) query.set('cursor', params.cursor);
  const qs = query.toString();
  try {
    const raw = await apiClient.get<{ presupuestos: PresupuestoCrudo[]; total?: unknown; cursor?: unknown }>(
      qs ? `/presupuestos?${qs}` : '/presupuestos',
    );
    if (!esRespuestaDelEndpoint(raw, 'presupuestos')) return { status: 'no_disponible' };
    // `total` = presupuestos del TENANT con el mismo filtro, ignorando `limit`. Opcional a propósito:
    // se OMITE si el backend no lo manda (o manda algo que no es un entero), en vez de inventar un 0.
    const total = typeof raw.total === 'number' && Number.isInteger(raw.total) && raw.total >= 0 ? raw.total : undefined;
    return {
      status: 'ok',
      presupuestos: (raw.presupuestos ?? []).map(normalizar),
      ...(total !== undefined ? { total } : {}),
      ...(typeof raw.cursor === 'string' && raw.cursor !== '' ? { cursor: raw.cursor } : {}),
    };
  } catch (err) {
    if (noDesplegado(err)) return { status: 'no_disponible' };
    // Un 200 con HTML (el catch-all sirviendo el SPA) explota en `res.json()`, no en `mapearError`:
    // llega acá como error de parseo, no como `ApiError`.
    if (esRespuestaIlegible(err)) return { status: 'no_disponible' };
    throw err;
  }
}

/**
 * El detalle, **con `items`** — lo que se muestra en el glass.
 *
 * `{ status: 'no_encontrado' }` cubre el 404: no existe, **o es de otro tenant**. El backend no
 * distingue los dos casos a propósito (no confirma recursos ajenos), y esta capa tampoco inventa la
 * diferencia.
 */
export async function obtenerPresupuesto(
  id: number,
): Promise<ConDisponibilidad<{ presupuesto: Presupuesto }> | { status: 'no_encontrado' }> {
  try {
    const raw = await apiClient.get<{ presupuesto: PresupuestoCrudo }>(`/presupuestos/${id}`);
    if (!esRespuestaDelEndpoint(raw, 'presupuesto')) return { status: 'no_disponible' };
    return { status: 'ok', presupuesto: normalizar(raw.presupuesto) };
  } catch (err) {
    if (noDesplegado(err)) return { status: 'no_disponible' };
    if (err instanceof ApiError && err.status === 404) return { status: 'no_encontrado' };
    if (esRespuestaIlegible(err)) return { status: 'no_disponible' };
    throw err;
  }
}

/** Un ítem a presupuestar. `cantidad` y `precioUnitario` van como STRING — ver el docstring. */
export interface NuevoItemPresupuesto {
  descripcion: string;
  cantidad: string;
  precioUnitario: string;
  codigo?: string;
}

export interface CrearPresupuestoRequest {
  /** Requerido, ≤120. */
  concepto: string;
  receptor: {
    /** Requerido. */
    nombre: string;
    docTipo?: number;
    docNro?: string;
    /** Default 5 (consumidor final) del lado del backend. */
    condicionIva?: number;
    domicilio?: string;
    contacto?: string;
  };
  /** Requerido, ≥1. */
  items: NuevoItemPresupuesto[];
  /** Default `'ARS'`. */
  moneda?: string;
  /**
   * Id del presupuesto que este reemplaza.
   *
   * 🔴 **Editar = crear de nuevo con esto puesto.** No hay `PUT` ni `PATCH`: es append, no mutación.
   * El reemplazo **consume correlativo nuevo** (el N° 7 corregido genera el N° 8), porque un
   * presupuesto ya enviado existe afuera del sistema y dos documentos distintos con el mismo número
   * circulando serían indistinguibles para el emprendedor.
   */
  reemplazaA?: number;
  /**
   * Clave de idempotencia (K-01 / BL-D1): un UUID generado UNA vez por instancia de formulario. Mismo
   * `idemKey` ⇒ el backend devuelve el presupuesto ya creado en vez de crear otro (doble toque, reintento
   * de red). Un cliente que no la manda se comporta como antes. No se regenera en un reintento del mismo
   * submit — regenerarla anula la protección.
   */
  idemKey?: string;
}

function aBodyCrudo(req: CrearPresupuestoRequest): Record<string, unknown> {
  const receptor: Record<string, unknown> = { nombre: req.receptor.nombre };
  if (req.receptor.docTipo !== undefined) receptor.doc_tipo = req.receptor.docTipo;
  if (req.receptor.docNro !== undefined) receptor.doc_nro = req.receptor.docNro;
  if (req.receptor.condicionIva !== undefined) receptor.condicion_iva = req.receptor.condicionIva;
  if (req.receptor.domicilio !== undefined) receptor.domicilio = req.receptor.domicilio;
  if (req.receptor.contacto !== undefined) receptor.contacto = req.receptor.contacto;

  const body: Record<string, unknown> = {
    concepto: req.concepto,
    receptor,
    // El `total` NO va: lo calcula el backend. Ver el docstring del módulo.
    items: req.items.map((i) => ({
      descripcion: i.descripcion,
      cantidad: i.cantidad,
      precio_unitario: i.precioUnitario,
      ...(i.codigo !== undefined ? { codigo: i.codigo } : {}),
    })),
  };
  if (req.moneda !== undefined) body.moneda = req.moneda;
  if (req.reemplazaA !== undefined) body.reemplaza_a = req.reemplazaA;
  if (req.idemKey !== undefined) body.idem_key = req.idemKey;
  return body;
}

/**
 * Crea el presupuesto. 201 con el objeto completo (con `items`).
 *
 * ⚠️ **`docLink` puede volver `null` y eso NO es un fallo de la creación.** Si el emprendedor no
 * tiene `googledocs` conectado —o Google falla— el presupuesto se crea igual, sin Doc. Quien llame a
 * esto no puede tratar `docLink === null` como error.
 *
 * Lanza `ApiError` 400 (body inválido: ítems vacíos, número no numérico) o 422 (falta un requerido).
 */
export async function crearPresupuesto(
  req: CrearPresupuestoRequest,
): Promise<ConDisponibilidad<{ presupuesto: Presupuesto; repetido?: boolean; sugerencias?: SugerenciasPresupuesto | null }>> {
  try {
    const raw = await apiClient.post<{
      presupuesto: PresupuestoCrudo;
      repetido?: boolean;
      sugerencias?: { mandar_por_mail?: { doc_link?: string | null } | null } | null;
    }>(
      '/presupuestos',
      conSessionIdActividad(aBodyCrudo(req)),
    );
    if (!esRespuestaDelEndpoint(raw, 'presupuesto')) return { status: 'no_disponible' };
    // `repetido` informa, no ramifica: el destino visual es el mismo presupuesto en los dos casos.
    return {
      status: 'ok',
      presupuesto: normalizar(raw.presupuesto),
      repetido: raw.repetido === true,
      sugerencias: normalizarSugerencias(raw.sugerencias),
    };
  } catch (err) {
    if (noDesplegado(err)) return { status: 'no_disponible' };
    throw err;
  }
}

/**
 * K-07 — acciones que el backend sugiere tras guardar. **Aditivo**: un backend viejo no manda el campo y
 * eso es `null` (cliente viejo = comportamiento de antes). `mandarPorMail` sólo viene con un Doc ya
 * generado; al cliente va el texto, no su enlace. Ofrecer NO envía: el mail lo compone el usuario en su app de correo.
 */
export interface SugerenciasPresupuesto {
  mandarPorMail: { docLink: string } | null;
}

function normalizarSugerencias(
  raw: { mandar_por_mail?: { doc_link?: string | null } | null } | null | undefined,
): SugerenciasPresupuesto | null {
  const docLink = raw?.mandar_por_mail?.doc_link;
  if (typeof docLink !== 'string' || docLink === '') return null;
  return { mandarPorMail: { docLink } };
}

/**
 * Lo que recibe el cliente, por WhatsApp o por mail: el presupuesto como TEXTO.
 *
 * 🔴 Nunca el enlace del documento de Google: nace privado y nadie le da permiso al cliente, que vería
 * «Solicitar acceso». El documento es la copia del emprendedor.
 *
 * No calcula nada: el total es el del backend y los ítems van como vinieron. Si el presupuesto llegó sin
 * ítems (el listado no los trae), el texto los omite en vez de inventarlos.
 */
export function textoPresupuesto(p: Pick<Presupuesto, 'numero' | 'concepto' | 'receptor' | 'items' | 'total'>): string {
  const lineas = [`Presupuesto N° ${p.numero}${p.concepto.trim() !== '' ? ` — ${p.concepto.trim()}` : ''}`];
  if (p.receptor.nombre.trim() !== '') lineas.push(`Para: ${p.receptor.nombre.trim()}`);
  if (p.items.length > 0) {
    lineas.push('');
    for (const it of p.items) lineas.push(`• ${it.descripcion} — ${formatearCantidad(it.cantidad)} × ${formatearImporteSinCentavosCero(it.precioUnitario)}`);
  }
  lineas.push('', `Total: ${formatearImporteSinCentavosCero(p.total)}`);
  return lineas.join('\n');
}

/** El asunto del mail, el mismo por cualquiera de los dos caminos. */
export function asuntoPresupuesto(p: Pick<Presupuesto, 'numero'>): string {
  return `Presupuesto N° ${p.numero}`;
}

/** `mailto:` con el presupuesto adentro — «Mandalo por mail» abre el correo del usuario, no manda nada solo. */
export function mailtoMandarPresupuesto(p: Parameters<typeof textoPresupuesto>[0]): string {
  const contacto = p.receptor.contacto;
  const para = contacto.includes('@') ? encodeURIComponent(contacto.trim()) : '';
  const asunto = encodeURIComponent(asuntoPresupuesto(p));
  const cuerpo = encodeURIComponent(`Hola, te paso el presupuesto:

${textoPresupuesto(p)}`);
  return `mailto:${para}?subject=${asunto}&body=${cuerpo}`;
}

/** Igual que el del presupuesto: abre el mail de quien factura, no manda nada solo. El receptor fiscal no
 * trae contacto, así que el destinatario lo elige esa persona. */
export function mailtoMandarFactura(numero: string, link: string): string {
  const asunto = encodeURIComponent(`Factura N° ${numero}`);
  const cuerpo = encodeURIComponent(`Hola, te paso la factura:
${link}`);
  return `mailto:?subject=${asunto}&body=${cuerpo}`;
}

/**
 * Resultado de tocar "Facturar".
 *
 * 🔴 **`ok` NO significa "se emitió la factura".** Significa que hay un **borrador** armado con el
 * receptor y los ítems. Emitir es un acto fiscal y **el gate de confirmación no se saltea**: quien
 * llame tiene que llevar al usuario a la pantalla de confirmación que YA existe, con este
 * `facturaId` (`GET /afip/facturas/{id}` → `POST /afip/facturas/{id}/confirmar`). No hay pantalla
 * nueva de facturación que construir.
 */
export type ResultadoFacturar =
  | {
      status: 'ok';
      facturaId: string;
      /**
       * `false` = *"te devuelvo el borrador que ya tenías"*.
       *
       * 🔴 **Facturar es IDEMPOTENTE desde el 2026-07-21, y esto es la evidencia de que lo es.**
       * Antes cada toque creaba un borrador nuevo —medido: dos ids distintos para el mismo
       * presupuesto—, y por ese camino se podían emitir dos facturas del mismo trabajo. El backend lo
       * cerró con un `factura_id` determinístico (`presu-{id}`) que Temporal rechaza duplicar de forma
       * atómica: no hay ventana entre "consultar si existe" y "crearlo".
       *
       * **No hace falta ramificar por este campo**: el destino es el mismo borrador en los dos casos.
       * Se transporta porque permite ajustar el copy ("Continuar la factura" en vez de "Facturar")
       * sin volver a consultar el presupuesto, y porque un dato del contrato que no se expone es un
       * dato que el próximo vuelve a descubrir.
       */
      borradorNuevo: boolean | null;
    }
  /** El presupuesto no existe para este tenant. */
  | { status: 'no_encontrado' }
  /** Ya fue facturado. Trae el `facturaId` de aquella vez, para poder ir a verla. */
  | { status: 'ya_facturado'; facturaId: string | null }
  /** El tenant todavía no cargó su perfil fiscal (CUIT) — hay que mandarlo a Ajustes → Facturación. */
  | { status: 'falta_perfil_fiscal' }
  /**
   * 🔴 **El presupuesto está en un estado que no se puede facturar** — hoy, `desestimado`.
   *
   * Facturar IMPLICA aprobar (`presupuestos_web.py:318`), y `desestimado → aprobado` no existe: el
   * camino es emitir un presupuesto nuevo. El backend **no lo revive en silencio** a propósito, y esta
   * rama es lo que permite decírselo al emprendedor en vez de mandarlo a arreglar otra cosa.
   */
  | { status: 'estado_incompatible'; estado: string | null; motivo: string }
  | { status: 'no_disponible' };

/**
 * Los **tres** 409 de este endpoint se distinguen por la ESTRUCTURA del `detail`, no por su texto.
 *
 * 🔴 Atarse a la redacción (`"el presupuesto ya fue facturado"`) sería depender de un string que el
 * backend puede reescribir sin que eso sea un cambio de contrato — y el día que lo haga, "ya
 * facturado" pasaría a mostrarse como "falta tu perfil fiscal", mandando al usuario a cargar un dato
 * que ya tiene. La presencia de un campo es estructura; el texto es copy.
 */
function facturaIdDelBody(body: unknown): string | null | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  // 🔴 **Y bajo `detail`, que es donde REALMENTE viene.** `HTTPException(409, detail={...})` de
  // FastAPI serializa `{"detail": {"mensaje": …, "factura_id": …}}`: en la raíz no hay ningún
  // `factura_id`. Mirando sólo la raíz, este discriminador devolvía `undefined` **siempre**, y el
  // "ya se facturó" se mostraba como *«falta tu perfil fiscal»* — mandando al emprendedor a Ajustes
  // a cargar un CUIT que ya tenía, por una factura que ya existía. Verificado leyendo
  // `presupuestos_web.py:264` el 2026-07-22; el test viejo montaba el body plano, así que confirmaba
  // la misma creencia equivocada que el código en vez de verificarla.
  const raiz = body as Record<string, unknown>;
  const detalle = typeof raiz.detail === 'object' && raiz.detail !== null
    ? (raiz.detail as Record<string, unknown>)
    : {};
  for (const nivel of [raiz, detalle]) {
    if ('factura_id' in nivel) {
      const valor = nivel.factura_id;
      return typeof valor === 'string' ? valor : null;
    }
  }
  return undefined;
}

/** El `estado` de un `detail` estructurado. `undefined` = el body no lo trae (no es este caso). */
function estadoDelBody(body: unknown): string | null | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const detalle = (body as { detail?: unknown }).detail;
  if (typeof detalle !== 'object' || detalle === null || !('estado' in detalle)) return undefined;
  const v = (detalle as { estado?: unknown }).estado;
  return typeof v === 'string' ? v : null;
}

/**
 * El texto que el backend puso en un `detail` que es OBJETO. `ApiError.detail` sólo se llena cuando el
 * `detail` era string (`client.ts:59`), así que con un detalle estructurado queda `undefined` y el
 * motivo real —el único dato que le dice al emprendedor qué hacer en su lugar— se perdía.
 */
function mensajeDelBody(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const detalle = (body as { detail?: unknown }).detail;
  if (typeof detalle === 'string') return detalle;
  if (typeof detalle === 'object' && detalle !== null) {
    const m = (detalle as { mensaje?: unknown }).mensaje;
    if (typeof m === 'string' && m.trim() !== '') return m;
  }
  return null;
}

/**
 * El botón "Facturar": arma un borrador de factura desde el presupuesto. **NO emite** — ver
 * `ResultadoFacturar`.
 *
 * Después de que el usuario confirme la emisión en la pantalla de factura, el `facturado` del
 * presupuesto pasa a `true` solo (no hay que avisarle nada al backend): hay que **re-consultar** el
 * presupuesto para refrescar el badge.
 */
export async function facturarPresupuesto(id: number): Promise<ResultadoFacturar> {
  try {
    const raw = await apiClient.post<{ factura_id: string; borrador_nuevo?: boolean }>(
      `/presupuestos/${id}/facturar`,
      {},
    );
    if (!esRespuestaDelEndpoint(raw, 'factura_id')) return { status: 'no_disponible' };
    // `?? null` y no `?? true`: un deploy anterior a la idempotencia no manda el campo, y asumir
    // "es nuevo" ahí sería inventar un hecho. `null` dice "no sé", que es lo que se sabe.
    return { status: 'ok', facturaId: raw.factura_id, borradorNuevo: raw.borrador_nuevo ?? null };
  } catch (err) {
    if (noDesplegado(err)) return { status: 'no_disponible' };
    if (err instanceof ApiError && err.status === 404) return { status: 'no_encontrado' };
    if (err instanceof ApiError && err.status === 409) {
      // 🔴 **Primero el CÓDIGO, que es lo que el caso TRAE.** Desde el 2026-07-22 todo 409 del backend
      // viaja con `codigo` (`errores_web.CODIGOS`), y eso es lo que retira de acá la rama que se
      // reconocía por descarte — la que convertía cualquier caso nuevo en «falta tu CUIT».
      const codigo = codigoDeConflicto(err.body);
      if (codigo === 'presupuesto_ya_facturado') {
        return { status: 'ya_facturado', facturaId: facturaIdDelBody(err.body) ?? null };
      }
      if (codigo === 'falta_cuit') return { status: 'falta_perfil_fiscal' };
      if (codigo === 'presupuesto_no_facturable') {
        return {
          status: 'estado_incompatible',
          estado: estadoDelBody(err.body) ?? null,
          motivo: mensajeDeConflicto(err.body) ?? 'Ese presupuesto no se puede facturar como está.',
        };
      }
      // ⚠️ Y si no vino código, la discriminación por ESTRUCTURA de abajo sigue viva: un deploy
      // anterior al cambio no lo manda, y tirarla convertiría cada 409 en genérico tras un rollback.
      const facturaId = facturaIdDelBody(err.body);
      if (facturaId !== undefined) return { status: 'ya_facturado', facturaId };
      // 🔴 El TERCER 409, que apareció con los estados: el presupuesto está `desestimado`. Viene con
      // `{mensaje, estado}` y **sin** `factura_id`, así que antes de esta rama caía en
      // `falta_perfil_fiscal` — o sea que intentar facturar un presupuesto que el emprendedor había
      // dado por perdido le decía *«cargá tu CUIT»*. Verificado leyendo `presupuestos_web.py:319`.
      const estado = estadoDelBody(err.body);
      if (estado !== undefined) {
        return {
          status: 'estado_incompatible',
          estado,
          motivo: mensajeDelBody(err.body) ?? 'Ese presupuesto no se puede facturar como está.',
        };
      }
      // ⚠️ Lo que queda es el `detail` STRING de "falta el perfil fiscal (CUIT)". Es el único 409 sin
      // estructura hoy, y por eso el default cae acá — pero un cuarto 409 sin estructura aterrizaría
      // en la misma rama y volvería a mandar al emprendedor a Ajustes por algo que no es. Es
      // exactamente el fallo que este bloque acaba de arreglar dos veces; pedido a backend que todo
      // 409 nuevo venga con un campo que lo identifique.
      return { status: 'falta_perfil_fiscal' };
    }
    throw err;
  }
}

/**
 * El resultado de marcar un presupuesto como ganado o perdido.
 *
 * `transicion_invalida` NO es un fallo de la app: el backend **protege información**. Volver a
 * `pendiente` borraría el hecho de que alguien ya respondió, y revivir un `desestimado` haría
 * desaparecer que lo rechazaron — el contrato pide emitir uno nuevo. La pantalla explica, no reintenta.
 */
export type ResultadoCambiarEstado =
  | { status: 'ok'; presupuesto: Presupuesto }
  | { status: 'no_disponible' }
  | { status: 'no_encontrado' }
  | { status: 'transicion_invalida'; motivo: string };

/**
 * `PATCH /presupuestos/{id}/estado` — *«No me lo tomaron»* y su opuesto.
 *
 * 🔴 **`aprobado` casi nunca se manda desde acá.** El contrato decidió que **no tiene botón propio**:
 * lo implican *Facturar* y *Cobrar*. Facturar un `pendiente` lo pasa a `aprobado` **solo**. Ofrecer
 * además un botón "Aprobar" crearía dos caminos para el mismo hecho y el emprendedor tendría que
 * acordarse de usar los dos.
 *
 * 🔴 **Y lo que NO hay que hacer con la respuesta: derivar la tasa de conversión contando pendientes
 * como perdidos.** Son tres categorías —ganado, perdido y **no sé**— y `sinRespuesta` es un matiz de
 * la tercera, no una cuarta. Mezclarlas quema la pantalla de métricas para siempre, porque el número
 * se ve razonable.
 */
export async function cambiarEstadoPresupuesto(
  id: number,
  estado: EstadoPresupuesto,
): Promise<ResultadoCambiarEstado> {
  try {
    const raw = await apiClient.patch<unknown>(`/presupuestos/${id}/estado`, { estado });
    const crudo = presupuestoDeLaRespuesta(raw);
    // El control de que esto es un presupuesto y no el HTML del catch-all del SPA ni un `{detail}`.
    if (crudo == null) return { status: 'no_disponible' };
    return { status: 'ok', presupuesto: normalizar(crudo) };
  } catch (err) {
    if (noDesplegado(err)) return { status: 'no_disponible' };
    if (err instanceof ApiError && err.status === 404) return { status: 'no_encontrado' };
    if (err instanceof ApiError && err.status === 409) {
      // El backend explica cuál de las dos transiciones prohibidas fue. Reescribirlo acá perdería
      // el único dato que le sirve al emprendedor para saber qué hacer en su lugar.
      return {
        status: 'transicion_invalida',
        motivo:
          err.detail ??
          mensajeDeConflicto(err.body) ??
          mensajeDelBody(err.body) ??
          'Ese cambio de estado no se puede hacer.',
      };
    }
    throw err;
  }
}

/**
 * El presupuesto de la respuesta del `PATCH`, venga **envuelto** o pelado.
 *
 * Tolera las dos formas por lo mismo que `comprobanteDeLaRespuesta` de AFIP: este sistema tiene las
 * dos convenciones vivas —`POST /clientes` devuelve el recurso pelado, `GET /clientes/{id}` devuelve
 * secciones— y acertar de memoria ya falló una vez, sin ruido: el `GET` daba 200, el id llegaba, y
 * la pantalla simplemente no mostraba nada.
 */
function presupuestoDeLaRespuesta(raw: unknown): PresupuestoCrudo | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const envuelto = (raw as { presupuesto?: unknown }).presupuesto;
  const candidato = (typeof envuelto === 'object' && envuelto !== null ? envuelto : raw) as PresupuestoCrudo;
  return typeof candidato.id === 'number' ? candidato : null;
}

/** Reemplazar uno aprobado, facturado o ya reemplazado dejaría dos documentos en juego. */
export function sePuedeReemplazar(p: Presupuesto): boolean {
  return p.estado === 'pendiente' && !p.facturado && p.facturaId === null && p.reemplazadoPor === null;
}

/**
 * El presupuesto que hoy está vigente a partir de `id`, siguiendo sus reemplazos, cuando no se sabe si
 * un reemplazo entró. `undefined` = no se pudo leer.
 */
export async function presupuestoVigente(id: number): Promise<Presupuesto | undefined> {
  try {
    let siguiente: number | null = id;
    for (let salto = 0; salto < 5 && siguiente !== null; salto++) {
      const res: Awaited<ReturnType<typeof obtenerPresupuesto>> = await obtenerPresupuesto(siguiente);
      if (res.status !== 'ok') return undefined;
      siguiente = res.presupuesto.reemplazadoPor;
      if (siguiente === null) return res.presupuesto;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
