import { conSessionIdActividad } from './actividadAlHilo';
import { apiClient } from './client';
import type { Pagina } from './paginas';
import { ApiError } from './errors';
import type { ConDisponibilidad } from './afip';
import { formatearImporte } from '../dinero/formatoDinero';

/**
 * `/clientes` — la cartera. **Se DERIVA de lo que ya se emitió**, no es una agenda que arranca vacía.
 *
 * Contrato: `coordinacion/abierto/2026-07-21_contrato_planificacion-a-todos_clientes.md`, con las
 * cuatro correcciones del `hallazgo_frontend-...-clientes-ya-hay-un-cliente-muerto-...`. La forma está
 * **medida contra el servicio vivo por HTTP público** el 2026-07-22, no leída del contrato.
 *
 * ⚠️ **Este archivo es NUEVO. El anterior se borró** (`8761d54`): llamaba a `/clientes/opciones` y a un
 * `ClienteDetalle` con `genero`/`dni_parcial` — un cliente HTTP de la app clínica, apuntando a un
 * backend que en este repo **nunca existió**. Si alguien encuentra ese código en la historia, no es
 * una versión anterior de esto: es otra cosa con el mismo nombre.
 *
 * 🔴 **`doc_tipo` de un cliente NUNCA vale 99.** El 99 es "consumidor final" de AFIP, y el sistema
 * emite a consumidor final sin nombre ni documento. Si esas ventas generaran cliente, la
 * deduplicación por documento las colapsaría **todas** en un registro fantasma con el grueso de la
 * facturación adentro — que además encabezaría el ranking de mejores clientes. Una venta a consumidor
 * final es una venta sin cliente, que es exactamente lo que es.
 *
 * 🔴 **La ficha devuelve SECCIONES, no un objeto plano.** `{cliente, presupuestos, facturas}`, y las
 * dos listas llegan **vacías y declaradas** hasta el hito 3 — que es distinto de no estar. Sumar
 * "sus gastos" después no rompe a ningún consumidor.
 */

/** De dónde salió el cliente. `derivado` = lo armó el backfill de lo ya facturado. */
export type OrigenCliente = 'derivado' | 'manual' | 'voz';

export interface Cliente {
  id: number;
  /** Lo único que no puede faltar. */
  nombre: string;
  /** 80=CUIT · 96=DNI · `null` si no se sabe. **Nunca 99** — ver el docstring del módulo. */
  docTipo: number | null;
  /** Sin puntos ni guiones. `null` si no se sabe. */
  docNro: string | null;
  /** Código de AFIP, o `null`. Los mismos que usa el WSFE — no hay catálogo paralelo. */
  condicionIva: number | null;
  domicilio: string | null;
  /**
   * 🔴 **`email` y `telefono` son DOS campos, no un `contacto` de texto libre.**
   *
   * El destino los usa distinto: este producto ya manda el PDF por WhatsApp y va a mandar
   * presupuestos por mail. Con un campo único, **cada envío tendría que adivinar qué guardó el
   * emprendedor** — y adivinar en el momento de mandar es adivinar en el peor momento: o no se manda,
   * o se manda a un destino que no existe. Dos campos convierten una pregunta que se repite en cada
   * envío en un dato que se responde **una vez, al cargarlo**, por el único que lo sabe.
   *
   * Misma familia que `docTipo`/`docNro` separados: el que consume no puede deducir el tipo del valor
   * sin heurística, y una heurística en el borde de salida falla callada.
   */
  email: string | null;
  telefono: string | null;
  notas: string | null;
  origen: OrigenCliente;
  /**
   * ⚠️ **`creado_en`, no `creado_at`.** El contrato decía `creado_at` y se corrigió antes de que
   * existiera el código: `creado_en` es el único deletreo de "timestamp de creación" en toda la API
   * (gastos), y dos deletreos del mismo concepto es cómo el normalizador lee la clave que no vino,
   * cae al default, y el dato desaparece **sin error**.
   */
  creadoEn: string;
  /**
   * BL-V18 (A12). Sólo lo trae el **listado** (`GET /clientes`), y siempre como entero (`0` = real).
   * Ausente en detalle, alta y edición: `undefined`, nunca `0`. Un `0` donde el backend no lo declara
   * mentiría — la tarjeta muestra «—» en ese caso.
   */
  comprobantesCantidad?: number;
  /**
   * C-D1 (2026-10-13). Neto facturado del cliente (facturas − notas de crédito), **string decimal**
   * tal como viaja (`"320.50"`, `"0.00"`; **puede ser negativo**). Sólo lo trae el **listado**:
   * `undefined` en detalle/alta/edición y contra un backend anterior — nunca `0`, que mentiría.
   * 🔴 **No se interpreta sin `facturasAtribuibles`**: ver `facturacionDeCliente`, que es la ÚNICA
   * lectura permitida de este par.
   */
  montoFacturado?: string;
  /**
   * C-D1. «¿Se puede atribuir facturación a este cliente?» — `false` cuando le falta documento o tipo
   * (`bool(doc) and doc_tipo is not None`, la MISMA definición que `resumen_operaciones`). Con `false`
   * el `"0.00"` de `montoFacturado` significa «no se puede saber», **no** «no compró».
   */
  facturasAtribuibles?: boolean;
  /** Cuándo se archivó; `null` = activo. Ausente: el servidor es de antes y no archiva. */
  archivadoEn?: string | null;
}

interface ClienteCrudo {
  id: number;
  nombre?: string;
  doc_tipo?: number | null;
  doc_nro?: string | null;
  condicion_iva?: number | null;
  domicilio?: string | null;
  email?: string | null;
  telefono?: string | null;
  /**
   * 🧾 **Acá vivía `contacto`, el campo viejo, con un shim que lo repartía por el `@`.** Existió
   * mientras el hito 8 estaba escrito y sin desplegar, porque su ausencia se veía **igual que un
   * cliente sin teléfono** — un dato desapareciendo sin error.
   *
   * **Deuda pagada el 2026-07-22**, y no por confianza: se leyó el contrato. `_COLS` de
   * `cliente_store.py` ya no incluye `contacto`, y las siete consultas del store se arman con
   * `_COLS`, así que ningún endpoint puede emitirlo. La migración además aborta si alguna fila queda
   * con `contacto` y sin ninguno de los dos campos nuevos. La columna quedó huérfana en la base
   * (deuda declarada de backend), pero **no viaja por el wire**.
   */
  notas?: string | null;
  origen?: string;
  creado_en?: string;
  comprobantes_cantidad?: number;
  monto_facturado?: string;
  facturas_atribuibles?: boolean;
  archivado_en?: string | null;
}

/** Decimal del wire: sin separador de miles, `.` decimal, signo opcional. Nada más es un monto. */
const DECIMAL_WIRE_RE = /^-?\d+(\.\d+)?$/;

function normalizar(c: ClienteCrudo): Cliente {
  const origen = c.origen;
  return {
    id: c.id,
    nombre: c.nombre ?? '',
    docTipo: c.doc_tipo ?? null,
    docNro: c.doc_nro ?? null,
    condicionIva: c.condicion_iva ?? null,
    domicilio: c.domicilio ?? null,
    email: c.email ?? null,
    telefono: c.telefono ?? null,
    notas: c.notas ?? null,
    origen: origen === 'manual' || origen === 'voz' ? origen : 'derivado',
    creadoEn: c.creado_en ?? '',
    ...(typeof c.comprobantes_cantidad === 'number' ? { comprobantesCantidad: c.comprobantes_cantidad } : {}),
    // C-D1: este objeto se arma A MANO, así que una clave que no se lee acá se pierde sin error (ya pasó
    // con `monto_facturado`). Estrictos: un string que no es decimal o un no-booleano NO se acepta.
    ...(typeof c.monto_facturado === 'string' && DECIMAL_WIRE_RE.test(c.monto_facturado.trim())
      ? { montoFacturado: c.monto_facturado.trim() }
      : {}),
    ...(typeof c.facturas_atribuibles === 'boolean' ? { facturasAtribuibles: c.facturas_atribuibles } : {}),
    ...(typeof c.archivado_en === 'string' || c.archivado_en === null ? { archivadoEn: c.archivado_en } : {}),
  };
}

/**
 * Lo que la fila de un cliente puede decir de su facturación. Es la regla de C-D1 **binaria y
 * testeable**, en UN lugar para que mobile y web no la reimplementen:
 *
 * - `sin_documento` — `facturasAtribuibles === false`: **nunca un número**. El `"0.00"` es «no se puede
 *   saber», y pintarlo como «Todavía sin comprar» sería afirmar lo que no se midió.
 * - `sin_compras` — `facturasAtribuibles === true` y el neto es cero («Todavía sin comprar»). Ojo: puede
 *   tener comprobantes (una factura anulada + su NC dan neto 0 con 2 comprobantes).
 * - `con_monto` — hay neto distinto de cero (puede ser negativo); `importe` ya viene formateado.
 * - `desconocida` — el backend no declaró el par (versión anterior, o fila de detalle/alta/edición):
 *   la UI cae a lo que mostraba antes. **No** se deduce nada.
 */
export type FacturacionCliente =
  | { tipo: 'sin_documento' }
  | { tipo: 'sin_compras'; importe: string }
  | { tipo: 'con_monto'; importe: string }
  | { tipo: 'desconocida' };

const CERO_WIRE_RE = /^-?0+(\.0+)?$/;

export function facturacionDeCliente(
  c: Pick<Cliente, 'montoFacturado' | 'facturasAtribuibles'>,
): FacturacionCliente {
  if (c.facturasAtribuibles === false) return { tipo: 'sin_documento' };
  if (c.facturasAtribuibles !== true || c.montoFacturado === undefined) return { tipo: 'desconocida' };
  const importe = formatearImporte(c.montoFacturado);
  return CERO_WIRE_RE.test(c.montoFacturado)
    ? { tipo: 'sin_compras', importe }
    : { tipo: 'con_monto', importe };
}

/**
 * BL-V18 (A12): cantidad de comprobantes en el slot del monto. `undefined` (el listado no lo trajo)
 * cae a «—»: un cero que el backend no declaró sería mentira. El backend declara `0` cuando el cliente
 * no tiene comprobantes, y ahí sí se muestra.
 */
export function textoComprobantes(n: number | undefined): string {
  if (n == null) return '—';
  return n === 1 ? '1 comprobante' : `${n} comprobantes`;
}

/**
 * Texto del slot del monto de una fila de cliente — **un solo lugar para web y mobile** (la regla vive en
 * `facturacionDeCliente`; esto es lo que dice cada caso):
 *
 * - `sin_documento` → «—» (NUNCA un número: el `"0.00"` ahí es «no se puede saber»).
 * - `sin_compras` / `con_monto` → «$importe · N comprobantes» (sólo `$importe` si el conteo no vino).
 * - `desconocida` → la cantidad de comprobantes (BL-V18) y, sin ella, «—»: nunca un cero inventado.
 */
export function textoMontoCliente(
  c: Pick<Cliente, 'montoFacturado' | 'facturasAtribuibles' | 'comprobantesCantidad'>,
): string {
  const f = facturacionDeCliente(c);
  switch (f.tipo) {
    case 'sin_documento':
      return '—';
    case 'sin_compras':
    case 'con_monto':
      return c.comprobantesCantidad != null
        ? `${f.importe} · ${textoComprobantes(c.comprobantesCantidad)}`
        : f.importe;
    case 'desconocida':
      return textoComprobantes(c.comprobantesCantidad);
  }
}

/**
 * El chip de estado de la fila, o `null` si no hay nada que afirmar (cliente con compras cargado a mano).
 * Dice lo MEDIDO — «Sin CUIT cargado» / «Todavía sin comprar» — y sólo sin esa señal cae a `origen`
 * (`derivado` → «Se agregó solo», el `.estado.auto` del prototipo). `esAuto` = `origen === 'derivado'`.
 */
export function estadoFacturacionCliente(
  f: FacturacionCliente,
  esAuto: boolean,
): { texto: string; auto: boolean } | null {
  switch (f.tipo) {
    case 'sin_documento':
      return { texto: 'Sin CUIT cargado', auto: false };
    case 'sin_compras':
      return { texto: 'Todavía sin comprar', auto: false };
    case 'con_monto':
      return esAuto ? { texto: 'Se agregó solo', auto: true } : null;
    case 'desconocida':
      return esAuto ? { texto: 'Se agregó solo', auto: true } : { texto: 'Todavía sin comprar', auto: false };
  }
}

const ETIQUETA_DOC_CLIENTE: Record<number, string> = { 80: 'CUIT', 96: 'DNI' };

/**
 * Etiquetas abreviadas de la condición IVA para una fila angosta — un mapa de PRESENTACIÓN, no el catálogo
 * completo de `<select>` de Facturación. Los códigos son los de AFIP; acá sólo se lee un dato que ya llegó.
 */
const ETIQUETA_CONDICION_IVA_CLIENTE: Record<number, string> = {
  1: 'Resp. Inscripto',
  4: 'Exento',
  5: 'Consumidor Final',
  6: 'Monotributo',
};

/**
 * El subtítulo de la fila de un cliente — **una sola regla para web y mobile**.
 *
 * - **Con documento**: «CUIT 20-12345678-9 · Resp. Inscripto» (el formato del prototipo, `index.html:2213`).
 *   Una condición ausente se DICE («sin condición cargada»), y una que no está en el mapa también
 *   («Condición no identificada»): ninguna se omite en silencio.
 * - **Sin documento** — el caso NORMAL de una cartera derivada de presupuestos—: el PRIMER dato que
 *   identifique (teléfono, mail, domicilio, notas). No es adorno: desde `forzar` (el alta de un homónimo
 *   legítimo) la cartera puede tener dos clientes con el mismo nombre y, sin esto, quedan dos filas idénticas.
 * - `null` si no hay ninguno: la fila queda con el nombre solo, que es honesto.
 */
export function subtituloDeCliente(
  c: Pick<Cliente, 'docTipo' | 'docNro' | 'condicionIva' | 'telefono' | 'email' | 'domicilio' | 'notas'>,
): string | null {
  if (c.docNro != null && c.docNro !== '') {
    const doc = `${ETIQUETA_DOC_CLIENTE[c.docTipo ?? 0] ?? 'Doc'} ${c.docNro}`;
    const condicion =
      c.condicionIva != null
        ? (ETIQUETA_CONDICION_IVA_CLIENTE[c.condicionIva] ?? 'Condición no identificada')
        : 'sin condición cargada';
    return `${doc} · ${condicion}`;
  }
  return (
    [c.telefono, c.email, c.domicilio, c.notas]
      .map((x) => (x != null && x.trim() !== '' ? x.trim() : null))
      .find((x) => x != null) ?? null
  );
}

/**
 * "Esta capacidad no está en este deploy" — **el 404 NO entra acá**: en `/clientes/{cliente}` es
 * semántico ("no existe para este tenant", que incluye el id ajeno; el backend no confirma recursos
 * de otros y tiene test adversarial de eso).
 */
function noDesplegado(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 405 || err.status === 501);
}

/**
 * 🔴 **Un `GET` a una ruta no desplegada devuelve `200` con el HTML del SPA**, no 404 ni 405 — el
 * front-door monta un catch-all `@app.get("/{full_path}")`. Medido otra vez el 2026-07-22 sobre
 * `/clientes-que-no-existe-jamas`: `200 <!doctype html>`. Por eso los GET se validan por **forma**.
 */
function esRespuestaDelEndpoint(raw: unknown, clave: string): boolean {
  return typeof raw === 'object' && raw !== null && clave in raw;
}

export interface ListarClientesParams {
  /** Búsqueda por nombre. El backend ignora tildes y mayúsculas — no normalizar acá. */
  q?: string;
  limit?: number;
  /** `true` = sólo los archivados. */
  archivados?: boolean;
  /** El `cursor` de la página anterior. Opaco. */
  cursor?: string;
}

/**
 * La cartera. Tenant sin clientes → `{status:'ok', clientes: [], total: 0}` — **`[]` no es un error**.
 *
 * `total` es el conteo del tenant, no el largo de la página. `agregadosEsteMes` (BL-J6) también: los
 * `derivado` del mes de TODA la cartera, sin importar `q` ni `limit`. Aditivo — un backend que todavía
 * no lo manda da `null` («—», nunca 0: un cero inventado subcontaría la cartera).
 */
export async function listarClientes(
  params: ListarClientesParams = {},
): Promise<
  ConDisponibilidad<{ clientes: Cliente[]; total: number; agregadosEsteMes: number | null; cursor?: string }>
> {
  const query = new URLSearchParams();
  if (params.q !== undefined && params.q !== '') query.set('q', params.q);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.archivados === true) query.set('archivados', 'true');
  if (params.cursor !== undefined) query.set('cursor', params.cursor);
  const qs = query.toString();
  try {
    const raw = await apiClient.get<{ clientes: ClienteCrudo[]; total: number; agregados_este_mes?: number | null; cursor?: unknown }>(
      qs ? `/clientes?${qs}` : '/clientes',
    );
    if (!esRespuestaDelEndpoint(raw, 'clientes')) return { status: 'no_disponible' };
    const clientes = (raw.clientes ?? []).map(normalizar);
    // Un servidor de antes ignora `archivados` y contesta la cartera entera: un cliente activo nunca se
    // muestra como archivado.
    if (params.archivados === true && clientes.some((c) => !c.archivadoEn)) {
      return { status: 'ok', clientes: [], total: 0, agregadosEsteMes: null };
    }
    const agregados = raw.agregados_este_mes;
    return {
      status: 'ok',
      clientes,
      total: raw.total ?? clientes.length,
      agregadosEsteMes: typeof agregados === 'number' && Number.isFinite(agregados) ? agregados : null,
      ...(typeof raw.cursor === 'string' && raw.cursor !== '' ? { cursor: raw.cursor } : {}),
    };
  } catch (err) {
    if (noDesplegado(err)) return { status: 'no_disponible' };
    // Un 200 con HTML explota en `res.json()`, no en `mapearError`.
    if (!(err instanceof ApiError)) return { status: 'no_disponible' };
    throw err;
  }
}

/* ---------------------------------------------------------------------------
 * Alta y edición — hito 7 del contrato (§6.bis). Precondición: el hito 3 de BACKEND.
 * ------------------------------------------------------------------------- */

/**
 * Lo que se manda a dar de alta. **Sólo `nombre` es obligatorio** — §6.bis.2, y no es una comodidad:
 * exigir el CUIT para poder guardar traba el caso más común (el cliente de mostrador del que sólo se
 * sabe el nombre) **y esconde bugs de las dos capas**, porque el formulario nunca llega a mandar el
 * body que el backend rechazaría.
 *
 * Las claves ausentes **no se mandan**. En la edición eso es la diferencia entre no tocar un campo y
 * borrarlo.
 */
export interface DatosCliente {
  nombre?: string;
  /** 80=CUIT · 96=DNI · `null` para "sin documento". **Nunca 99** — ver el docstring del módulo. */
  docTipo?: number | null;
  docNro?: string | null;
  condicionIva?: number | null;
  domicilio?: string | null;
  /** ⛔ **Sin validación de formato.** Ver el docstring de `Cliente.email`. */
  email?: string | null;
  telefono?: string | null;
  notas?: string | null;
  /**
   * De dónde salió el alta. **Sólo se manda al CREAR** — ver `cambiosDeCliente`, que nunca lo emite.
   *
   * 🔴 El backend lo **ignora en la edición** a propósito: el origen dice cómo NACIÓ el cliente, y un
   * campo de procedencia reescribible deja de responder la única pregunta para la que existe
   * (*«¿la cartera se armó sola o la cargaron?»*). Que además lo descarte del lado de allá es la
   * garantía; esto es para no mandárselo.
   */
  origen?: OrigenCliente;
}

/**
 * Traduce a las claves del wire **omitiendo lo que no vino**.
 *
 * 🔴 **`undefined` (no tocar) y `null` (borrar) NO son lo mismo, y ésta es la función donde esa
 * diferencia se conserva.** `POST /clientes/{cliente}` es parcial: mandar el objeto entero con los
 * campos vacíos **borra** lo que había — incluido el domicilio que vino de las facturas de AFIP, que
 * el emprendedor nunca tipeó y no sabe que puede perder. Un `for...in` sobre el formulario completo
 * sería exactamente ese bug, y se ve idéntico a un guardado exitoso.
 */
function aWire(datos: DatosCliente): Record<string, unknown> {
  const wire: Record<string, unknown> = {};
  if (datos.nombre !== undefined) wire.nombre = datos.nombre;
  if (datos.docTipo !== undefined) wire.doc_tipo = datos.docTipo;
  if (datos.docNro !== undefined) wire.doc_nro = datos.docNro;
  if (datos.condicionIva !== undefined) wire.condicion_iva = datos.condicionIva;
  if (datos.domicilio !== undefined) wire.domicilio = datos.domicilio;
  if (datos.email !== undefined) wire.email = datos.email;
  if (datos.telefono !== undefined) wire.telefono = datos.telefono;
  if (datos.notas !== undefined) wire.notas = datos.notas;
  // Sólo viaja si vino: en la edición nunca viene (`cambiosDeCliente` no lo emite).
  if (datos.origen !== undefined) wire.origen = datos.origen;
  return wire;
}

/**
 * El cliente que devuelve un alta/edición, venga envuelto o pelado.
 *
 * ✅ **MEDIDO el 2026-07-22** (backend, `avance_..._clientes-hito3`): la respuesta viene **PELADA** —
 * `201 {"id": 7, "nombre": …}` en el alta, `200` con la ficha ya actualizada en la edición.
 *
 * Se conserva la tolerancia a la forma envuelta, y no por indecisión: el sistema **no es consistente**
 * — aunque la regla que sí lo sostiene es más limpia de lo que yo había leído: **un `POST` que crea o
 * edita devuelve el recurso pelado; un `GET` de ficha devuelve SECCIONES** (`{cliente, presupuestos,
 * facturas}` no envuelve un recurso: `cliente` es una de las tres). Aun así la envoltura es el detalle
 * que alguien cambia sin pensar que rompe algo. Errar acá **no daría error**: el
 * normalizador leería `undefined` y el alta mostraría un cliente en blanco con id `NaN` — que se lee
 * como bug del backend. Tolerar las dos cuesta tres líneas.
 */
function clienteDeLaRespuesta(raw: unknown): Cliente | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const envuelto = (raw as { cliente?: unknown }).cliente;
  const candidato = (typeof envuelto === 'object' && envuelto !== null ? envuelto : raw) as ClienteCrudo;
  // El control de que esto es un cliente y no otra cosa: sin `id` no hay a dónde navegar después.
  return typeof candidato.id === 'number' ? normalizar(candidato) : null;
}

/**
 * Contra qué chocó el alta.
 *
 * 🔴 **`nombre` NO estaba en la tabla de errores del contrato (§7) — lo agregó el backend** y es un
 * caso real: repetir un nombre normalizado **sin documento** también choca, porque el índice parcial
 * por nombre lo impide (§3.3). Importa para el texto: decir *"ese documento ya es de X"* a alguien
 * que **no tipeó ningún documento** es una explicación falsa de algo que sí pasó — el usuario busca
 * un documento que no puso y concluye que la app se equivocó.
 *
 * `desconocido` cubre un `por` que el backend agregue mañana: se avisa igual, en genérico.
 *
 * 🔴 **Los dos NO se resuelven igual, y ésa es la razón de que el campo exista.** `documento` es el
 * mismo cliente: no hay nada que decidir, se lo lleva a su ficha. `nombre` **es una pregunta que sólo
 * el emprendedor puede responder** —¿es otro Juan Pérez?— y necesita la salida de crearlo igual con
 * `forzar`. Tratarlos igual es peor que el error: **parece que funcionó**, y el emprendedor se va
 * creyendo que cargó a su cliente mientras mira a otro.
 */
export type MotivoDuplicadoCliente = 'documento' | 'nombre' | 'desconocido';

export interface DuplicadoCliente {
  por: MotivoDuplicadoCliente;
  /**
   * El dueño **entero**, no su id.
   *
   * ✅ **MEDIDO el 2026-07-22.** El `409` llega como
   * `{detail, por, cliente: {…ficha completa…}}` — el backend manda la ficha a propósito, porque el
   * mensaje que pide el contrato (*"ese documento ya es de Juan Pérez, ¿querés abrirlo?"*) **necesita
   * el nombre**, y con el id pelado haría falta un `GET` extra sólo para poder escribir la frase.
   *
   * `null` si el body no trae nada reconocible: la UI avisa igual, sin el botón de abrirlo.
   */
  dueno: Cliente | null;
}

/**
 * Lee el dueño del `409`.
 *
 * ⚠️ **Acá me equivoqué y vale dejarlo escrito.** Mientras el `POST` daba 405 supuse que el id venía
 * como `cliente_id`/`id` en la raíz o bajo `detail`, porque §3.4 decía *"con su id en el body"*. Venía
 * la ficha entera bajo `cliente`. **La suposición no habría dado error**: `duenoId` quedaba `null`, el
 * aviso salía sin el botón, y eso se ve como *"el backend no manda el id"* — un bug atribuido al otro
 * lado, indistinguible de la realidad hasta que alguien leyera el body. Los fallbacks siguen porque
 * son baratos; lo que cambió es cuál se prueba primero y por qué.
 */
function duplicadoDelBody(body: unknown): DuplicadoCliente {
  if (typeof body !== 'object' || body === null) return { por: 'desconocido', dueno: null };
  const raiz = body as Record<string, unknown>;
  const detalle =
    typeof raiz.detail === 'object' && raiz.detail !== null
      ? (raiz.detail as Record<string, unknown>)
      : {};

  const porCrudo = raiz.por ?? detalle.por;
  const por: MotivoDuplicadoCliente =
    porCrudo === 'documento' || porCrudo === 'nombre' ? porCrudo : 'desconocido';

  // La forma medida: la ficha completa bajo `cliente`.
  for (const nivel of [raiz, detalle]) {
    const c = nivel.cliente;
    if (typeof c === 'object' && c !== null && typeof (c as ClienteCrudo).id === 'number') {
      return { por, dueno: normalizar(c as ClienteCrudo) };
    }
  }

  // Fallbacks: un id suelto alcanza para navegar, aunque no para nombrarlo.
  for (const clave of ['cliente_id', 'id', 'duplicado_id']) {
    for (const nivel of [raiz, detalle]) {
      const v = nivel[clave];
      const id = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : null;
      if (id != null) return { por, dueno: normalizar({ id }) };
    }
  }
  return { por, dueno: null };
}

/**
 * Resultado de guardar. **El `409` no es un error**: es el resultado útil de §6.bis.3 —ese cliente ya
 * existe— y la UI lo pinta como *"ya lo tenés en la cartera"*, no en rojo.
 */
export type ResultadoGuardarCliente =
  | { status: 'ok'; cliente: Cliente }
  | { status: 'no_disponible' }
  | { status: 'duplicado'; duplicado: DuplicadoCliente };

/**
 * 🔴 **`forzar` aplica SÓLO al choque por NOMBRE, y el backend lo ignora contra un documento
 * repetido.** Dos clientes pueden llamarse igual de verdad —dos «Juan Pérez», dos «Kiosco»—; dos CUIT
 * iguales no son dos personas, son un error de tipeo. Por eso no es un campo del cliente: es una
 * confirmación del humano, se saca del body antes del store y no se guarda.
 *
 * Sólo viaja cuando es `true`: mandar `forzar:false` en cada alta sería ruido en un body que además
 * es parcial en la edición.
 */
export interface OpcionesGuardarCliente {
  forzar?: boolean;
  /**
   * Uuid **por gesto del usuario**, mismo patrón que `ingresos.ts`/`cobros.ts`: sin él, un reintento
   * de red (o el paso de "crear igual" tras el 409 por nombre) puede dejar dos clientes idénticos. El
   * caller lo retiene entre reintentos y lo descarta recién cuando el alta entra — ver
   * `FormularioCliente.tsx`. Sólo tiene sentido en el alta: `editarCliente` puede omitirlo.
   */
  idemKey?: string;
}

async function guardar(
  ruta: string,
  datos: DatosCliente,
  opciones: OpcionesGuardarCliente = {},
): Promise<ResultadoGuardarCliente> {
  try {
    const cuerpo: Record<string, unknown> = { ...aWire(datos) };
    if (opciones.forzar === true) cuerpo.forzar = true;
    if (opciones.idemKey !== undefined) cuerpo.idem_key = opciones.idemKey;
    // SM-P19 B: sólo el ALTA es un turno nuevo en el chat; la edición no.
    const raw = await apiClient.post<unknown>(ruta, ruta === '/clientes' ? conSessionIdActividad(cuerpo) : cuerpo);
    const cliente = clienteDeLaRespuesta(raw);
    // Un 200 con el HTML del SPA llega hasta acá como string: no es un cliente, y decirlo "no
    // disponible" es más cierto que fabricar uno vacío.
    return cliente != null ? { status: 'ok', cliente } : { status: 'no_disponible' };
  } catch (err) {
    if (noDesplegado(err)) return { status: 'no_disponible' };
    if (err instanceof ApiError && err.status === 409) {
      return { status: 'duplicado', duplicado: duplicadoDelBody(err.body) };
    }
    if (!(err instanceof ApiError)) return { status: 'no_disponible' };
    // 400/422 (falta el nombre, doc_tipo 99, un campo largo) sube: son accionables y el formulario
    // los muestra tal cual los explica el backend.
    throw err;
  }
}

/**
 * Alta a mano. **Se escribe nueva y NO copiando el `crearCliente` del archivo borrado** (§2.ter): aquél
 * llamaba al `HttpPort` directo para poder leer el body del error y por eso **se salteaba el refresh de
 * token** — un token vencido justo en el alta desloguea al emprendedor en el peor momento. Ese rodeo
 * ya no hace falta: `ApiError.body` existe desde el 2026-07-21 para esto.
 */
export function crearCliente(
  datos: DatosCliente,
  opciones?: OpcionesGuardarCliente,
): Promise<ResultadoGuardarCliente> {
  return guardar('/clientes', datos, opciones);
}

/**
 * Edición parcial. **Pasar sólo lo que cambió** — ver `aWire`: lo que no se manda no se toca, y
 * mandar todo borra lo que el usuario no tipeó nunca.
 */
export function editarCliente(
  id: number,
  cambios: DatosCliente,
  opciones?: OpcionesGuardarCliente,
): Promise<ResultadoGuardarCliente> {
  return guardar(`/clientes/${id}`, cambios, opciones);
}

/**
 * Qué cambió entre el cliente que se está editando y lo que quedó en el formulario. **El corazón de
 * la edición parcial**: si esto devolviera todas las claves, guardar sin tocar nada reescribiría el
 * cliente entero.
 *
 * Devuelve `{}` cuando no cambió nada — y ese caso vale la pena mirarlo antes de mandar el request.
 */
export function cambiosDeCliente(original: Cliente, editado: DatosCliente): DatosCliente {
  // ⚠️ `origen` NO entra en el diff, y no es un olvido: no es editable (ver `DatosCliente.origen`).
  const cambios: DatosCliente = {};
  if (editado.nombre !== undefined && editado.nombre !== original.nombre) cambios.nombre = editado.nombre;
  if (editado.docTipo !== undefined && editado.docTipo !== original.docTipo) cambios.docTipo = editado.docTipo;
  if (editado.docNro !== undefined && editado.docNro !== original.docNro) cambios.docNro = editado.docNro;
  if (editado.condicionIva !== undefined && editado.condicionIva !== original.condicionIva) {
    cambios.condicionIva = editado.condicionIva;
  }
  if (editado.domicilio !== undefined && editado.domicilio !== original.domicilio) {
    cambios.domicilio = editado.domicilio;
  }
  // 🔴 DOS claves independientes. Llenar el mail y dejar el teléfono vacío tiene que mandar SÓLO
  // `email`: si viajara `telefono: ""`, la edición parcial lo lee como "borralo" y se lleva puesto el
  // que el backfill sacó de un presupuesto viejo — sin ningún error, y sin que nadie lo haya tipeado.
  if (editado.email !== undefined && editado.email !== original.email) cambios.email = editado.email;
  if (editado.telefono !== undefined && editado.telefono !== original.telefono) {
    cambios.telefono = editado.telefono;
  }
  if (editado.notas !== undefined && editado.notas !== original.notas) cambios.notas = editado.notas;
  return cambios;
}

/** Una operación del historial del cliente. Llega vacío hasta el hito 3 del backend. */
export interface OperacionCliente {
  id: number;
  fecha: string;
  /** String decimal — **nunca `Number()`**. Es plata. */
  total: string;
  /** Título corto de la operación (el concepto del presupuesto, el número de la factura). */
  detalle: string;
  /** Sólo en las facturas. El `total` de una nota de crédito viene en positivo: ver `importeDeOperacion`. */
  tipo?: 'factura' | 'nota_credito';
}

export type SeccionHistorial = 'presupuestos' | 'facturas' | 'cobros';
/** Sólo las secciones que tienen más para pedir. */
export type CursoresHistorial = Partial<Record<SeccionHistorial, string>>;
export type PaginaHistorial = Partial<Record<SeccionHistorial, OperacionCliente[]>>;

const SECCIONES_HISTORIAL: readonly SeccionHistorial[] = ['presupuestos', 'facturas', 'cobros'];

export interface FichaCliente {
  cliente: Cliente;
  presupuestos: OperacionCliente[];
  facturas: OperacionCliente[];
  /** Todo lo que sigue falta si el servidor es de antes, y la pantalla no muestra esa parte. */
  cobros?: OperacionCliente[];
  /** `null` = sin documento, no se puede saber. **Nunca es cero.** Ver `deudaDeCliente`. */
  deuda?: string | null;
  hayMas?: { presupuestos: boolean; facturas: boolean; cobros: boolean };
  /** Desde dónde sigue cada sección. Falta si ninguna tiene más, o si el servidor es de antes. */
  cursores?: CursoresHistorial;
}

interface OperacionCruda {
  id?: number;
  fecha?: string;
  total?: string;
  detalle?: string;
  concepto?: string;
  numero?: number;
  tipo?: string;
}

function normalizarOperacion(o: OperacionCruda, indice: number): OperacionCliente {
  return {
    id: o.id ?? indice,
    fecha: o.fecha ?? '',
    total: o.total ?? '0.00',
    // El backend todavía no fijó el nombre del título (las listas llegan vacías hasta el hito 3), así
    // que se aceptan los dos candidatos del resto de la API. Si manda otro, la ficha muestra el
    // número en vez de un renglón en blanco — visiblemente pobre, no invisiblemente vacío.
    detalle: o.detalle ?? o.concepto ?? (o.numero != null ? `N° ${o.numero}` : ''),
    ...(o.tipo === 'factura' || o.tipo === 'nota_credito' ? { tipo: o.tipo } : {}),
  };
}

function cursoresDe(crudos: Partial<Record<SeccionHistorial, unknown>>): CursoresHistorial | undefined {
  const cursores: CursoresHistorial = {};
  for (const seccion of SECCIONES_HISTORIAL) {
    const cursor = crudos[seccion];
    if (typeof cursor === 'string' && cursor !== '') cursores[seccion] = cursor;
  }
  return Object.keys(cursores).length > 0 ? cursores : undefined;
}

/**
 * La ficha: datos + qué compró. `no_encontrado` cubre el 404 semántico.
 *
 * ⚠️ **`presupuestos` y `facturas` llegan `[]` hasta el hito 3 del backend, y eso NO es un error ni
 * un "todavía no disponible"**: son secciones declaradas y vacías. Pintarlas como error haría que la
 * ficha parezca rota durante todo el tiempo que dure el hito.
 */
export async function obtenerCliente(
  id: number,
): Promise<ConDisponibilidad<{ ficha: FichaCliente }> | { status: 'no_encontrado' }> {
  try {
    const raw = await apiClient.get<{
      cliente: ClienteCrudo;
      presupuestos?: OperacionCruda[] | null;
      facturas?: OperacionCruda[] | null;
      cobros?: OperacionCruda[] | null;
      deuda?: unknown;
      hay_mas?: { presupuestos?: unknown; facturas?: unknown; cobros?: unknown } | null;
      cursores?: Partial<Record<SeccionHistorial, unknown>> | null;
    }>(`/clientes/${id}`);
    if (!esRespuestaDelEndpoint(raw, 'cliente')) return { status: 'no_disponible' };
    const cursores = raw.cursores != null ? cursoresDe(raw.cursores) : undefined;
    return {
      status: 'ok',
      ficha: {
        ...(cursores ? { cursores } : {}),
        cliente: normalizar(raw.cliente),
        presupuestos: (raw.presupuestos ?? []).map(normalizarOperacion),
        facturas: (raw.facturas ?? []).map(normalizarOperacion),
        ...(Array.isArray(raw.cobros) ? { cobros: raw.cobros.map(normalizarOperacion) } : {}),
        ...(raw.deuda === null || (typeof raw.deuda === 'string' && DECIMAL_WIRE_RE.test(raw.deuda))
          ? { deuda: raw.deuda }
          : {}),
        ...(raw.hay_mas != null
          ? {
              hayMas: {
                presupuestos: raw.hay_mas.presupuestos === true,
                facturas: raw.hay_mas.facturas === true,
                cobros: raw.hay_mas.cobros === true,
              },
            }
          : {}),
      },
    };
  } catch (err) {
    if (noDesplegado(err)) return { status: 'no_disponible' };
    if (err instanceof ApiError && err.status === 404) return { status: 'no_encontrado' };
    if (!(err instanceof ApiError)) return { status: 'no_disponible' };
    throw err;
  }
}

/**
 * La página que sigue de cada sección con cursor, todas a la vez (E1.21b). Entra entera o no entra: si una
 * falla se lanza, y los cursores de quien llama quedan como estaban.
 */
export async function cargarMasHistorial(
  id: number,
  cursores: CursoresHistorial,
): Promise<Pagina<PaginaHistorial, CursoresHistorial>> {
  const paginas = await Promise.all(
    SECCIONES_HISTORIAL.filter((seccion) => cursores[seccion] !== undefined).map(async (seccion) => {
      const query = new URLSearchParams({ seccion, cursor: cursores[seccion]! });
      const raw = await apiClient.get<{ items?: unknown; cursor?: unknown }>(
        `/clientes/${id}/historial?${query.toString()}`,
      );
      if (!Array.isArray(raw?.items)) throw new ApiError(502, 'el historial llegó sin renglones');
      return { seccion, items: (raw.items as OperacionCruda[]).map(normalizarOperacion), cursor: raw.cursor };
    }),
  );
  const filas: PaginaHistorial = {};
  for (const p of paginas) filas[p.seccion] = p.items;
  const siguen = cursoresDe(Object.fromEntries(paginas.map((p) => [p.seccion, p.cursor])));
  return { status: 'ok', filas: [filas], ...(siguen ? { cursor: siguen } : {}) };
}

/**
 * Cuánto debe, según el servidor: la pantalla no suma el historial ni calcula nada.
 * `sin_documento` no es cero: sin CUIT ni DNI no se le pueden atar facturas.
 */
export type DeudaCliente =
  | { tipo: 'debe'; importe: string }
  | { tipo: 'al_dia' }
  | { tipo: 'sin_documento' }
  | { tipo: 'desconocida' };

export function deudaDeCliente(ficha: Pick<FichaCliente, 'deuda'>): DeudaCliente {
  const d = ficha.deuda;
  if (d === null) return { tipo: 'sin_documento' };
  if (d === undefined || !DECIMAL_WIRE_RE.test(d)) return { tipo: 'desconocida' };
  return CERO_WIRE_RE.test(d) ? { tipo: 'al_dia' } : { tipo: 'debe', importe: formatearImporte(d) };
}

export function textoDeuda(d: DeudaCliente): string | null {
  switch (d.tipo) {
    case 'debe':
      return `Te debe ${d.importe}`;
    case 'al_dia':
      return 'No te debe nada.';
    case 'sin_documento':
      return 'Cargale el CUIT o el DNI para saber cuánto te debe.';
    case 'desconocida':
      return null;
  }
}

/** Archiva o recupera. Repetirlo da lo mismo. Con la red caída se lanza: no se sabe si quedó guardado. */
export async function archivarCliente(
  id: number,
  archivado: boolean,
): Promise<{ status: 'ok'; cliente: Cliente } | { status: 'no_encontrado' } | { status: 'no_disponible' }> {
  try {
    const raw = await apiClient.put<unknown>(`/clientes/${id}/archivado`, { archivado });
    const cliente = clienteDeLaRespuesta(raw);
    if (cliente == null) throw new Error('respuesta sin cliente al archivar');
    return { status: 'ok', cliente };
  } catch (err) {
    if (noDesplegado(err)) return { status: 'no_disponible' };
    if (err instanceof ApiError && err.status === 404) return { status: 'no_encontrado' };
    throw err;
  }
}

/** El importe de un renglón del historial; la nota de crédito resta. */
export function importeDeOperacion(o: OperacionCliente): string {
  const importe = formatearImporte(o.total);
  return o.tipo === 'nota_credito' ? `-${importe}` : importe;
}

/** `tel:` con sólo números y `+`; `null` si no hay ningún número al que llamar. */
export function enlaceTelefono(t: string | null): string | null {
  const numero = (t ?? '').replace(/[^0-9+]/g, '');
  return /\d/.test(numero) ? `tel:${numero}` : null;
}

/** `mailto:` con la dirección codificada y la `@` a la vista; `null` si está vacía. */
export function enlaceMail(m: string | null): string | null {
  const direccion = (m ?? '').trim();
  return direccion !== '' ? `mailto:${encodeURIComponent(direccion).replace(/%40/g, '@')}` : null;
}

/** Lo que se agrega al nombre del dueño en los avisos de duplicado. */
export function sufijoArchivado(c: Pick<Cliente, 'archivadoEn'> | null): string {
  return c?.archivadoEn ? ', que está archivado' : '';
}
