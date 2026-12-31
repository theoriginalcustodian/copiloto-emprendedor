/**
 * Contestar «sí», «listo» o «no», escrito o hablado, es tocar el botón de la tarjeta (#523). Acá sólo se DECIDE;
 * quien guarda o manda es la misma función del botón.
 */

import { decimalParaEditar, formatearImporteSinCentavosCero, normalizarDecimal } from '../dinero/formatoDinero';
import { quedaRespuestaPendiente, type ChatMessage } from './chatMachine';
import { clasificarChoices, sanitizarHitlRespondido } from './hitl';

export type Lista = 'amplia' | 'corta';
export type Respuesta = 'si' | 'no' | 'otra';

export interface Regla {
  si: 'guardar' | 'confirmar' | 'solo_boton';
  no: 'descartar' | 'cancelar' | 'servidor';
  lista: Lista;
}

const SE_GUARDA: Regla = { si: 'guardar', no: 'descartar', lista: 'amplia' };
const SE_MANDA: Regla = { si: 'confirmar', no: 'cancelar', lista: 'corta' };
/** Lo que no está en la tabla: sólo con el botón. */
const REGLA_POR_DEFECTO: Regla = { si: 'solo_boton', no: 'cancelar', lista: 'amplia' };

/** Por `card.kind` en las que se guardan y por `card.service` en las de confirmar. */
export const CONFIRMACION_POR_TARJETA: Record<string, Regla> = {
  gasto_propuesto: SE_GUARDA,
  ingreso_propuesto: SE_GUARDA,
  cliente_propuesto: SE_GUARDA,
  presupuesto_propuesto: SE_GUARDA,
  gmail: SE_MANDA,
  googlecalendar: SE_MANDA,
  factura_propuesta: { si: 'solo_boton', no: 'servidor', lista: 'amplia' },
};

const PALABRAS_SI: Record<Lista, ReadonlySet<string>> = {
  amplia: new Set(
    'si sii listo dale ok oka okey okay perfecto confirmo confirmado confirmar confirmalo guardalo guardala guardar anotalo anotala anotar correcto exacto bueno genial joya'.split(' '),
  ),
  corta: new Set('si listo dale ok confirmo mandalo envialo agendalo'.split(' ')),
};
const PALABRAS_NO: ReadonlySet<string> = new Set(
  'no cancelar cancela cancelalo cancelala descartar descarta descartalo descartala'.split(' '),
);
/** No cambian el sentido, y solas no contestan nada. */
const RELLENO = /\b(?:muchas gracias|gracias|por favor|porfa|che)\b/g;

export const EDAD_MAXIMA_PARA_DISPARAR_MS = 24 * 60 * 60_000;
export const MAX_TARJETAS_ENVIADAS = 3;

export function clasificarRespuesta(texto: string, lista: Lista): Respuesta {
  if (/[?¿]/.test(texto)) return 'otra';
  const palabras = texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s\p{Extended_Pictographic}]/gu, ' ')
    .replace(RELLENO, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (palabras.length === 0) return 'otra';
  if (palabras.every((p) => PALABRAS_SI[lista].has(p))) return 'si';
  return palabras.every((p) => PALABRAS_NO.has(p)) ? 'no' : 'otra';
}

export interface TarjetaAbierta {
  id: string;
  /** La clave en `CONFIRMACION_POR_TARJETA`. */
  tipo: string;
  regla: Regla;
  creadoEn?: number;
  /** Lo que propuso el asistente; la app le pisa lo corregido a mano. */
  data: Record<string, unknown>;
}

const RESUELTA: Record<string, keyof ChatMessage> = {
  gasto_propuesto: 'gastoResuelto',
  ingreso_propuesto: 'ingresoResuelto',
  cliente_propuesto: 'clienteResuelto',
  presupuesto_propuesto: 'presupuestoResuelto',
  factura_propuesta: 'facturaResuelta',
};

/** Todas las que todavía se pueden contestar, en el orden del hilo. */
export function tarjetasAbiertas(mensajes: readonly ChatMessage[]): TarjetaAbierta[] {
  return sanitizarHitlRespondido(mensajes).flatMap((m) => {
    if (m.role !== 'assistant') return [];
    const kind = m.card?.kind ?? '';
    const deConfirmar = clasificarChoices(m.choices) === 'hitl';
    const resuelta = RESUELTA[kind];
    if (deConfirmar ? m.hitlRespondido : !resuelta || m[resuelta] || m.reemplazadaPor || bloqueoDeCorreccion(mensajes, m.id)) return [];
    const tipo = deConfirmar ? (m.card?.service ?? '').toLowerCase() : kind;
    const data = typeof m.card?.data === 'object' && m.card.data !== null ? (m.card.data as Record<string, unknown>) : {};
    return [{ id: m.id, tipo, regla: CONFIRMACION_POR_TARJETA[tipo] ?? REGLA_POR_DEFECTO, creadoEn: m.creadoEn, data }];
  });
}

const FUNCION: Record<string, string> = {
  gasto_propuesto: 'Gastos',
  ingreso_propuesto: 'Ingresos',
  cliente_propuesto: 'Clientes',
  presupuesto_propuesto: 'Presupuestos',
};

/** La corrección de algo que ya se guardó, o quizá se guardó, no ofrece guardarlo otra vez: dice por qué. */
export function bloqueoDeCorreccion(mensajes: readonly ChatMessage[], id: string): string | null {
  const vistos = new Set<string>();
  let actual = id;
  while (!vistos.has(actual)) {
    vistos.add(actual);
    const anterior = mensajes.find((m) => m.reemplazadaPor === actual);
    if (!anterior) return null;
    const kind = anterior.card?.kind ?? '';
    const resuelta = anterior[RESUELTA[kind] ?? 'facturaResuelta'] as { estado?: string; monto?: string } | undefined;
    if (resuelta?.estado === 'guardado') {
      const con = resuelta.monto ? ` con ${formatearImporteSinCentavosCero(resuelta.monto)}` : '';
      return `Ya estaba guardado${con}. Para cambiarlo, entrá a ${FUNCION[kind]}.`;
    }
    if (resuelta?.estado === 'en_duda' || (anterior.altaSinConfirmar && !resuelta)) {
      return `No sabemos si se guardó: mirá en ${FUNCION[kind]}.`;
    }
    actual = anterior.id;
  }
  return null;
}

const texto = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** Cómo se nombra una tarjeta en una pregunta o en «Sin guardar». */
export function nombreDeTarjeta({ tipo, data }: Pick<TarjetaAbierta, 'tipo' | 'data'>): string {
  const importe = texto(data.monto) || texto(data.monto_sugerido);
  const conImporte = (cosa: string) =>
    importe ? `${cosa} de ${formatearImporteSinCentavosCero(normalizarDecimal(importe))}` : cosa;
  const receptor = (data.receptor ?? {}) as Record<string, unknown>;
  switch (tipo) {
    case 'gasto_propuesto':
      return conImporte('gasto');
    case 'ingreso_propuesto':
      return conImporte('ingreso');
    case 'cliente_propuesto':
      return texto(data.nombre) ? `cliente ${texto(data.nombre)}` : 'cliente';
    case 'presupuesto_propuesto':
      return texto(receptor.nombre) ? `presupuesto para ${texto(receptor.nombre)}` : 'presupuesto';
    case 'gmail':
      return 'correo';
    case 'googlecalendar':
      return 'evento';
    case 'factura_propuesta':
      return 'factura';
    default:
      return 'pedido';
  }
}

/** «el correo», «la factura». */
function conArticulo(t: TarjetaAbierta): string {
  const nombre = nombreDeTarjeta(t);
  return `${t.tipo === 'factura_propuesta' ? 'la' : 'el'} ${nombre}`;
}

export type Decision =
  | { accion: 'servidor' }
  | { accion: 'disparar'; que: 'si' | 'no'; id: string }
  | { accion: 'preguntar'; que: 'si' | 'no'; pregunta: string; opciones: { id: string; etiqueta: string }[] }
  | { accion: 'solo_boton'; id: string; aviso: string };

const VERBO: Record<Regla['si'] | Regla['no'], string> = {
  guardar: 'Guardo',
  confirmar: 'Confirmo',
  solo_boton: '',
  descartar: 'Descarto',
  cancelar: 'Cancelo',
  servidor: '',
};

export function decidirRespuesta({
  texto: escrito,
  mensajes,
  vistaAlEmpezar,
  ahora,
}: {
  texto: string;
  mensajes: readonly ChatMessage[];
  /** Las tarjetas abiertas que ya estaban en pantalla cuando se empezó a escribir o a grabar. */
  vistaAlEmpezar: readonly string[] | null;
  ahora: number;
}): Decision {
  const abiertas = tarjetasAbiertas(mensajes);
  let que: 'si' | 'no' | null = null;
  let candidatas = abiertas.filter((t) => {
    const r = clasificarRespuesta(escrito, t.regla.lista);
    if (r !== 'otra') que = r;
    return r !== 'otra';
  });
  const respuesta = que as 'si' | 'no' | null;
  if (respuesta === null) return { accion: 'servidor' };

  const ultima = [...mensajes].reverse().find((m) => m.role === 'assistant' && m.card?.kind !== 'actividad_registrada');
  const esLaTarjeta = (id: string) => ultima?.id === id;
  if (ultima && !abiertas.some((t) => esLaTarjeta(t.id)) && ultima.text.includes('?')) return { accion: 'servidor' };

  if (respuesta === 'no') candidatas = candidatas.filter((t) => t.regla.no !== 'servidor');
  if (candidatas.length === 0) return { accion: 'servidor' };

  const disparables = respuesta === 'si' ? candidatas.filter((t) => t.regla.si !== 'solo_boton') : candidatas;
  if (disparables.length === 0) {
    const sola = candidatas[candidatas.length - 1]!;
    const hacer = sola.tipo === 'factura_propuesta' ? 'emitirla' : 'hacerlo';
    return { accion: 'solo_boton', id: sola.id, aviso: `Para ${hacer}, tocá el botón de la tarjeta.` };
  }

  const unica = abiertas.length === 1 ? disparables[0] : undefined;
  if (
    unica &&
    esLaTarjeta(unica.id) &&
    vistaAlEmpezar?.includes(unica.id) &&
    unica.creadoEn !== undefined &&
    ahora - unica.creadoEn < EDAD_MAXIMA_PARA_DISPARAR_MS &&
    !quedaRespuestaPendiente(mensajes, ahora)
  ) {
    return { accion: 'disparar', que: respuesta, id: unica.id };
  }

  const verbo = (t: TarjetaAbierta) => VERBO[respuesta === 'si' ? t.regla.si : t.regla.no];
  const primera = disparables[0]!;
  return {
    accion: 'preguntar',
    que: respuesta,
    pregunta: disparables.length === 1 ? `¿${verbo(primera)} ${conArticulo(primera)}?` : `¿Cuál ${verbo(primera).toLowerCase()}?`,
    opciones: disparables.map((t) => ({ id: t.id, etiqueta: nombreDeTarjeta(t) })),
  };
}

/** Los campos que se editan de cada tarjeta que se guarda. Nunca `renglones`. */
const CAMPOS: Record<string, readonly string[]> = {
  gasto_propuesto: ['monto', 'categoria', 'proveedor', 'medio_pago', 'descripcion', 'fecha', 'origen'],
  ingreso_propuesto: ['monto', 'medio', 'cliente_nombre', 'concepto', 'fecha', 'origen'],
  cliente_propuesto: ['nombre', 'doc_tipo', 'doc_nro', 'condicion_iva', 'domicilio', 'email', 'telefono', 'notas', 'origen'],
  presupuesto_propuesto: ['concepto', 'receptor', 'items'],
};

const canonico = (v: unknown) => (typeof v === 'string' ? normalizarDecimal(v) : v);
const delServidor = (v: unknown) => (typeof v === 'string' ? normalizarDecimal(decimalParaEditar(v)) : v);

export interface TarjetasEnviadas {
  total: number;
  lista: { id: string; kind: string; data: Record<string, unknown> }[];
}

/** Lo que viaja en `ChatRequest.tarjetas`: las que se guardan, hasta 3, las más nuevas, con los números canónicos. */
export function tarjetasParaEnviar(
  abiertas: readonly TarjetaAbierta[],
  borradorDe: (id: string) => Record<string, unknown>,
): TarjetasEnviadas | undefined {
  const seGuardan = abiertas.filter((t) => CAMPOS[t.tipo]);
  if (seGuardan.length === 0) return undefined;
  const lista = seGuardan.slice(-MAX_TARJETAS_ENVIADAS).map((t) => {
    const borrador = borradorDe(t.id);
    const data: Record<string, unknown> = {};
    for (const campo of CAMPOS[t.tipo]!) {
      const valor = campo in borrador ? borrador[campo] : t.data[campo];
      if (valor !== undefined) data[campo] = valor;
    }
    if (t.tipo === 'gasto_propuesto' && !('monto' in borrador)) {
      const mostrado = t.data.monto || t.data.monto_sugerido;
      if (mostrado) data.monto = mostrado;
    }
    if (data.monto !== undefined) data.monto = ('monto' in borrador ? canonico : delServidor)(data.monto);
    if (Array.isArray(data.items)) {
      const numero = 'items' in borrador ? canonico : delServidor;
      data.items = (data.items as Record<string, unknown>[]).map((i) => ({
        ...i,
        cantidad: numero(i.cantidad),
        precio_unitario: numero(i.precio_unitario),
      }));
    }
    return { id: t.id, kind: t.tipo, data };
  });
  return { total: seGuardan.length, lista };
}

/** La tarjeta original de una cadena de correcciones: de ella salen la clave de reintento y lo que no viajó. */
export function idOriginal(mensajes: readonly ChatMessage[], id: string): string {
  const vistos = new Set<string>();
  let actual = id;
  for (;;) {
    vistos.add(actual);
    const anterior = mensajes.find((m) => m.reemplazadaPor === actual)?.id;
    if (anterior === undefined || vistos.has(anterior)) return actual;
    actual = anterior;
  }
}
