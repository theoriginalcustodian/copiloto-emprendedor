import type { ReplyCard } from '../api/types';
import { formatearMesDePeriodo } from '../dinero/formatoDinero';
import { esCategoriaValida, type CategoriaGasto, type OrigenGasto } from '../api/gastos';

/**
 * `gasto_propuesto` — la card que el motor manda cuando el emprendedor **dicta** un gasto.
 *
 * 🔴 **Propone, NO guarda.** La tool del motor no está en `WRITE_TOOLS` a propósito: el write ocurre
 * cuando el emprendedor toca Guardar y lo hace la app. Si alguien "arregla" eso metiéndola en las
 * write-tools, el gasto se persiste sin que nadie lo haya visto — que es exactamente lo que §5 del
 * contrato prohíbe.
 *
 * 🔴 **Por qué card editable y no el gate de sí/no que ya existía:** confirmar re-ejecuta los MISMOS
 * argumentos. Si Whisper transcribió *«cincuenta mil»* donde el emprendedor dijo *«quince mil»*, con
 * un sí/no sólo se puede **aceptar el error** o **repetir el dictado entero** — y repetir un dictado
 * es más tedioso que haber tipeado, que es donde se abandona la función. Un monto mal transcripto no
 * se ve después: se ve el total del mes, que es lo que se mira.
 *
 * `data` es **exactamente el body de `POST /gastos`** (verificado por el E2E del backend, que postea
 * la card tal cual y recibe 201). Esta función sólo traduce a camelCase y se defiende de lo que el
 * LLM pueda haber ensuciado — no reinterpreta ni completa nada.
 */

export interface GastoPropuesto {
  /**
   * String decimal. **Nunca `Number()`** — el backend ya resolvió los miles (`"15.000"` = quince mil).
   *
   * 🔴 **Puede venir `''` cuando `origen === 'foto'`, y NO es un dato roto.** Es la decisión de diseño
   * del addendum de Gastos Fase 2 (`gastos-fase2-la-foto`): el monto **no se pre-carga** desde el OCR
   * — el servidor no afirma un importe que no garantiza. La app lo resuelve con `montoSugerido`.
   */
  monto: string;
  /**
   * Lo que leyó el OCR de la foto del ticket, o `null` cuando no aplica (`origen` distinto de
   * `'foto'`) o el modelo no pudo leer nada. El formulario lo carga en el campo del monto, con un aviso
   * para que se revise (pedido del operador, 2026-12-30); nada se guarda sin tocar «Guardar el gasto».
   * Mismo campo que `Gasto.montoSugerido` (`gastos.ts`), acá leído de la card en vez de `GET /gastos`.
   */
  montoSugerido: string | null;
  /** Lo impreso en el ticket, renglón por renglón. Sólo foto; ausente si el servidor no lo manda. */
  renglones?: string[];
  /** Si el total leído aparece en algún renglón; `null` o ausente cuando no se pudo cruzar. */
  montoVisto?: boolean | null;
  /**
   * Ya resuelta por el backend: hoy, o lo que se dictó (*«ayer»*, *«el lunes»*).
   *
   * 🔴 **Viaja y se manda de vuelta explícita.** Es la única situación en la que la app manda `fecha`:
   * si se omitiera, el backend pondría "hoy" y un gasto dictado como *«lo de ayer»* se guardaría con
   * la fecha equivocada — y en los días 30 y 31 eso lo mueve de MES, o sea del resumen.
   */
  fecha: string;
  /** Sólo foto. `false`: la fecha no se leyó y `fecha` es la del día del envío. Ausente: no se sabe. */
  fechaLeida?: boolean;
  categoria: CategoriaGasto;
  proveedor: string | null;
  medioPago: string | null;
  /** Lo que dictó, textual — es contra esto que el emprendedor contrasta lo que la card entendió. */
  descripcion: string | null;
  origen: OrigenGasto;
}

/** Tope de renglones que la app muestra, aunque lleguen más. */
export const MAX_RENGLONES_TICKET = 60;

/** `renglones`, `monto_visto` y `fecha_leida` de la lectura de un ticket. Vacío o mal formado es igual que no venir. */
function datosDelTicket(d: Record<string, unknown>): Pick<GastoPropuesto, 'renglones' | 'montoVisto' | 'fechaLeida'> {
  const renglones = Array.isArray(d.renglones)
    ? d.renglones.filter((r): r is string => texto(r) != null).slice(0, MAX_RENGLONES_TICKET)
    : [];
  return {
    ...(renglones.length > 0 ? { renglones } : {}),
    ...(typeof d.monto_visto === 'boolean' ? { montoVisto: d.monto_visto } : {}),
    ...(typeof d.fecha_leida === 'boolean' ? { fechaLeida: d.fecha_leida } : {}),
  };
}

/** Lo que se dice debajo de un monto que salió de la foto. No frena guardar. */
export function avisoMontoLeido(montoVisto: boolean | null | undefined): string {
  return montoVisto === false
    ? 'No encontramos ese total entre los renglones: revisalo.'
    : 'Leído de la foto: revisalo antes de guardar.';
}

/** Lo que se dice mientras el campo tiene una fecha que no salió del ticket. No frena guardar. */
export const AVISO_FECHA_NO_LEIDA = 'No leímos la fecha: pusimos la del día en que mandaste la foto.';

/**
 * Aviso de la fecha que se va a guardar (`YYYY-MM-DD`): un mes pasado dice en cuál va a contar y una fecha
 * futura, que todavía no llegó. `null` si es de este mes y ya llegó, o si no hay fecha. No frena guardar.
 */
export function avisoFechaGasto(fecha: string, hoy: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return null;
  const mes = fecha.slice(0, 7);
  if (mes < hoy.slice(0, 7)) {
    return `Va a contar en ${formatearMesDePeriodo(mes).toLowerCase()} de ${fecha.slice(0, 4)}.`;
  }
  if (fecha <= hoy) return null;
  return mes > hoy.slice(0, 7)
    ? 'Esa fecha todavía no llegó: no va a contar en este mes.'
    : 'Esa fecha todavía no llegó.';
}

/** Días hacia atrás que una fecha propuesta puede tener y guardarse sin preguntar. */
export const DIAS_FECHA_SIN_PREGUNTAR = 180;

/**
 * La pregunta que se contesta antes de guardar una fecha (`YYYY-MM-DD`) futura o de hace más de
 * `DIAS_FECHA_SIN_PREGUNTAR` días, o `null` si no hace falta. Sólo para la fecha que la persona no escribió.
 */
export function fechaParaConfirmar(fecha: string, hoy: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return null;
  const dias = (Date.parse(hoy) - Date.parse(fecha)) / 86_400_000;
  if (dias >= 0 && dias <= DIAS_FECHA_SIN_PREGUNTAR) return null;
  const mes = formatearMesDePeriodo(fecha.slice(0, 7)).toLowerCase();
  return `La fecha es ${Number(fecha.slice(8))} de ${mes} de ${fecha.slice(0, 4)}. ¿Está bien?`;
}

function texto(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

/**
 * Devuelve la propuesta, o `null` si esta card no es una — incluido el caso de una `gasto_propuesto`
 * de **voz/manual sin monto**, que no se puede pintar. **`origen: 'foto'` es la excepción**: ahí el
 * monto vacío es el diseño (Gastos Fase 2, addendum de la foto), no un dato roto.
 *
 * `kind` se compara exacto porque el backend lo fija; el resto se valida porque lo llenó un LLM.
 */
export function leerGastoPropuesto(card: ReplyCard | undefined): GastoPropuesto | null {
  if (card?.kind !== 'gasto_propuesto') return null;
  return datosGastoPropuesto(card.data);
}

/**
 * El parseo puro, sin el paso previo de "es esta card" — BL-J7 3er ítem del DoD: `POST
 * /gastos/leer-foto` (`leerFotoGasto.ts`) devuelve `{ gasto: <data> }` con EXACTAMENTE esta misma
 * forma pero SIN pasar por una `ReplyCard` (no hay sesión de chat de por medio). Extraído de
 * `leerGastoPropuesto` para que las dos entradas compartan un solo parseo — duplicarlo sería la
 * misma deuda que el contrato le prohíbe al lado backend (helper único detrás de `/chat/foto` y
 * `/gastos/leer-foto`).
 */
export function datosGastoPropuesto(data: unknown): GastoPropuesto | null {
  if (typeof data !== 'object' || data === null) return null;

  const d = data as Record<string, unknown>;
  const origenCrudo = d.origen;
  const origen = origenCrudo === 'foto' || origenCrudo === 'manual' ? origenCrudo : 'voz';
  const monto = texto(d.monto);
  // 🔴 Discrimina por `origen`, no relaja la regla para todos: un `gasto_propuesto` de VOZ sin monto
  // sigue siendo un dato roto (nada que contrastar); uno de FOTO sin monto es la sugerencia esperada.
  if (monto == null && origen !== 'foto') return null;

  const categoria = typeof d.categoria === 'string' ? d.categoria : '';
  return {
    monto: monto ?? '',
    // Gateado por origen, no sólo por presencia: es un campo del contrato de FOTO. Si un `voz`
    // trajera este campo (no debería), mostrar "del ticket leímos" sobre un dictado sería la UI
    // inventando una fuente que no existió.
    montoSugerido: origen === 'foto' ? texto(d.monto_sugerido) : null,
    ...(origen === 'foto' ? datosDelTicket(d) : {}),
    // `?? ''` y no la fecha de hoy calculada acá: si el backend no la mandó, el que sabe qué día es
    // "hoy" para este negocio es él (zona horaria argentina), no el teléfono. Un `''` hace que el
    // formulario omita el campo y el backend aplique su default, que es lo correcto.
    fecha: texto(d.fecha) ?? '',
    // Cae en `otros` si el LLM inventó una categoría. El backend importa la lista del store para que
    // no pase, pero defenderse acá cuesta una línea y el costo de no hacerlo es que el emprendedor
    // vea FALLAR algo que el copiloto le ofreció — el peor tipo de error.
    categoria: esCategoriaValida(categoria) ? categoria : 'otros',
    proveedor: texto(d.proveedor),
    medioPago: texto(d.medio_pago),
    descripcion: texto(d.descripcion),
    origen,
  };
}
