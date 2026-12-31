import { formatearImporte } from '../dinero/formatoDinero';
import type { ReplyChoice } from '../api/types';
import type { ChatMessage } from './chatMachine';
import { CLAVE_IMPORTE, CLAVE_PARA, leerDetalleGate, type DetalleGate } from './detalleGate';

/**
 * Detección del gate de negocio (confirmar/cancelar) — adaptado del `hitlMapping.ts` de origen.
 * Mecanismo GENÉRICO heredado del copiloto de emprendedores original
 * (`isConfirmCancelPair`/`classifyChoices` allá, sin cambios de comportamiento acá): un reply con
 * EXACTAMENTE 2 choices, uno que matchea confirmar y otro cancelar, es un gate. En el proyecto de
 * origen (DocuMed) el ÚNICO gate que existía era el clínico; acá cualquier confirm/cancel de negocio
 * se mapea igual, nunca a una tarjeta de HITL genérica separada.
 *
 * **Cero React, cero DOM.** A diferencia del `hitlMapping.ts` original —que recibía un callback
 * `onChoice` y devolvía closures `onConfirm`/`onCancel` listos para pasarle a la vista— acá
 * `mapearGate` devuelve sólo DATOS (markdown + labels + los `value` de confirmar/cancelar). Armar el
 * callback que efectivamente dispara el envío (`send`/`dispatch` de cada plataforma) es
 * responsabilidad de la vista, no de esta capa: así `mapearGate` es reusable tal cual desde
 * cualquier UI, sin que el core conozca la firma de `onChoice` de ninguna de las dos apps.
 */

const CONFIRM_VALUE_RE = /confirm|aceptar|^si[_-]|^yes\b|^ok[_-]/i;
const CANCEL_VALUE_RE = /cancel|^no[_-]|reject/i;

export function esParConfirmarCancelar(choices?: ReplyChoice[] | null): boolean {
  if (!choices || choices.length !== 2) return false;
  const hasConfirm = choices.some((choice) => CONFIRM_VALUE_RE.test(choice.value));
  const hasCancel = choices.some((choice) => CANCEL_VALUE_RE.test(choice.value));
  return hasConfirm && hasCancel;
}

export type TipoMensaje = 'plain' | 'choices' | 'hitl';

export function clasificarChoices(choices?: ReplyChoice[] | null): TipoMensaje {
  if (!choices || choices.length === 0) return 'plain';
  return esParConfirmarCancelar(choices) ? 'hitl' : 'choices';
}

const CONFIRM_FALLBACK: ReplyChoice = { label: 'Confirmar', value: 'confirm' };
const CANCEL_FALLBACK: ReplyChoice = { label: 'Cancelar', value: 'cancel' };

export interface Gate {
  markdown: string;
  confirmLabel: string;
  cancelLabel: string;
  /** El `value` que hay que mandar (en `onChoice` / `ChatRequest`) para confirmar el gate. */
  confirmValue: string;
  /** El `value` que hay que mandar para cancelarlo. */
  cancelValue: string;
  /** Servicio que manda el backend en `card.service` (minúsculas); `''` si el gate no lo trae. */
  service: string;
  /** Nombre visible del servicio (`card.label`); nunca vacío — «Confirmación» si falta. */
  label: string;
  /** Destinatario: primer **negrita** del texto. */
  name?: string;
  /** Monto YA FORMATEADO (`formatearImporte`, separador de miles argentino), sin el signo `$` — el
   * consumidor lo agrega aparte con su propio token (ver `HitlCard`/`TarjetaConfirmacion`). Sólo
   * servicios que lo muestran, hoy Mercado Pago. */
  amount?: string;
  /**
   * C-D3 — el detalle estructurado del gate (`card.detalle`), armado por el backend desde los
   * `arguments` que se van a ejecutar. Si está, la UI pinta de acá `titulo`/`filas`/`cita` en vez del
   * `markdown`, y `name`/`amount` salen de sus filas (ver `mapearGate`). Ausente = servicio sin detalle
   * (todos menos Gmail hoy) o un payload ilegible: se muestra el `markdown` de siempre.
   */
  detalle?: DetalleGate;
  /** Riesgo intrínseco del servicio: etiqueta del badge y si no se puede deshacer. */
  riesgo?: { badge: string; tono: 'warning' | 'danger'; irreversible: boolean };
  /** H-A4-9 — si esta card ya fue respondida (`mensaje.hitlRespondido`). Presente => la vista debe
   * renderizar la card DESHABILITADA (sin `onPress`/`onClick` activo), nunca ocultarla. */
  respondido?: ChatMessage['hitlRespondido'];
}

const BOLD_NAME_RE = /\*\*(.+?)\*\*/;
// Empieza y termina en dígito: no captura la puntuación de la oración ("$15.000, confirmá").
const AMOUNT_RE = /\$\s?(\d+(?:[.,]\d+)*)/;

/** Riesgo POR SERVICIO (intrínseco al servicio, no al texto). Sin entrada = tarjeta neutra.
 *
 * Exportado (RIESGOPROMESAWEB) para que `serviceRisk.contrato.paridad.test.ts` pueda verificar, sin
 * una copia propia, que cada clave de acá tiene una tool VIVA detrás (`service_risk_contrato.py`,
 * espejo de la regla que el backend ya se puso en `system_prompt.py:28-32`) — con `instagram` como
 * única excepción declarada (`service-risk-excepciones.json`), no borrado: un mensaje viejo real
 * sigue teniendo ese `card.service`, y la advertencia de riesgo sigue siendo cierta aunque hoy no
 * exista forma de generar uno nuevo. */
export const SERVICE_RISK: Record<
  string,
  { badge: string; tono: 'warning' | 'danger'; irreversible: boolean; showAmount?: boolean }
> = {
  mercadopago: { badge: 'REVISAR', tono: 'warning', irreversible: false, showAmount: true },
  instagram: { badge: 'IRREVERSIBLE', tono: 'danger', irreversible: true },
};

/**
 * Convierte un `ChatMessage` en el gate de negocio a mostrar, o `null` si no lo es
 * (`clasificarChoices(mensaje.choices) !== 'hitl'`).
 *
 * El markdown a editar viaja PRIMARIO en `mensaje.text` (el motor manda el preview como texto del
 * reply en el gate de negocio; la card del gate es sólo `{kind:'confirm', service, label}`, NUNCA
 * lleva el MD). `mensaje.card?.markdown` es un fallback defensivo por si un reply futuro empieza a
 * incluirlo ahí — nunca la fuente hoy.
 */
export function mapearGate(mensaje: ChatMessage): Gate | null {
  if (clasificarChoices(mensaje.choices) !== 'hitl') return null;

  const choices = mensaje.choices ?? [];
  const confirmChoice =
    choices.find((choice) => CONFIRM_VALUE_RE.test(choice.value)) ?? choices[0] ?? CONFIRM_FALLBACK;
  const cancelChoice =
    choices.find((choice) => CANCEL_VALUE_RE.test(choice.value)) ?? choices[1] ?? CANCEL_FALLBACK;

  const service = (mensaje.card?.service ?? '').toLowerCase();
  const risk = SERVICE_RISK[service];
  const markdown = mensaje.card?.markdown ?? mensaje.text;
  // C-D3: con `detalle`, la fuente de verdad es lo que se va a ejecutar (sus filas), no una regex del
  // texto. Gana sobre `AMOUNT_RE` y sobre la negrita; ésas quedan como fallback para mensajes SIN
  // `detalle` (historial viejo rehidratado, y todo servicio que el backend no migró).
  const detalle = leerDetalleGate(mensaje.card) ?? undefined;
  const filaImporte = detalle?.filas.find((f) => f.clave === CLAVE_IMPORTE)?.valor;
  const filaPara = detalle?.filas.find((f) => f.clave === CLAVE_PARA)?.valor;
  // El backend manda el monto CRUDO dentro del texto (`f"...por ${amount}..."`, sin separador de
  // miles — ver `dispatcher_emprendedor.py`). `formatearImporte(raw, '')` lo formatea sin agregar el
  // signo `$` (ya lo pone el consumidor). H-A4-12.
  const amountRaw =
    (risk?.showAmount ? (filaImporte ?? markdown.match(AMOUNT_RE)?.[1]) : undefined);

  return {
    service,
    label: mensaje.card?.label || 'Confirmación',
    name: filaPara ?? markdown.match(BOLD_NAME_RE)?.[1],
    amount: amountRaw !== undefined ? formatearImporte(amountRaw, '') : undefined,
    detalle,
    riesgo: risk && { badge: risk.badge, tono: risk.tono, irreversible: risk.irreversible },
    markdown,
    confirmLabel: confirmChoice.label,
    cancelLabel: cancelChoice.label,
    confirmValue: confirmChoice.value,
    cancelValue: cancelChoice.value,
    respondido: mensaje.hitlRespondido,
  };
}

/** Qué pasó con un gate ya respondido. `indeterminado` = contestó escribiendo, o tocó Confirmar y el servidor
 * no avisó que lo hizo: lo que haya pasado lo dice el hilo, no la card. */
export type DesenlaceGate = 'confirmado' | 'cancelado' | 'indeterminado';

/**
 * SM-H7 — el desenlace sale de comparar `value` contra los `value` del gate, nunca del texto del botón.
 * «Confirmado» exige además que el servidor haya avisado que lo hizo (`ejecutada`): tocar el botón no alcanza,
 * porque la card pudo haber quedado sin efecto antes de que el toque llegara.
 */
export function desenlaceGate(gate: Gate): DesenlaceGate | null {
  if (!gate.respondido) return null;
  if (gate.respondido.value === gate.confirmValue && gate.respondido.ejecutada) return 'confirmado';
  if (gate.respondido.value === gate.cancelValue) return 'cancelado';
  return 'indeterminado';
}

/** Token técnico LEGACY (pre-#624/BL-D4): antes de ese fix, la burbuja optimista del usuario pintaba
 * el `value` crudo del choice elegido (`cancel:<turn>:<step>` / `confirm:<turn>:<step>`) en vez del
 * label que vio y tocó. Sólo sirve para RECONOCER ese formato viejo al rehidratar — nunca se manda
 * al backend en ese formato "sanitizado", el value real sigue viajando tal cual estaba. */
const LEGACY_TOKEN_RE = /^(cancel|confirm):/i;

/**
 * H-A4-9 — migra un historial rehidratado (`localStorage`/`AsyncStorage`) para que una card HITL ya
 * respondida quede marcada `hitlRespondido` — sin esto, `HitlCard`/`TarjetaConfirmacion` la vuelven a
 * mostrar activa en cada reload/remount, y un click tardío reenvía confirm/cancel aunque el turno ya
 * se haya resuelto (incluso con un "Listo 👍" falso, ver hallazgo).
 *
 * Heurística: un mensaje `assistant` clasificado `'hitl'` (`clasificarChoices`) SIN `hitlRespondido`
 * con un mensaje POSTERIOR de la persona que el servidor pudo recibir ya no se puede contestar: cualquier
 * turno nuevo descarta lo pendiente en el servidor (`conversation_workflow`, supersede), y tocar esa card
 * no ejecuta nada. Por eso vale también con el chat abierto, no sólo al rehidratar. El texto de esa respuesta llega en dos
 * formatos posibles, según cuándo se generó:
 *  - el LABEL que el usuario tocó (post-#624, ej. "Cancelar"/"Confirmar" o el label real del choice).
 *  - el token TÉCNICO crudo LEGACY (pre-#624, `cancel:2:0`/`confirm:2:0` — `LEGACY_TOKEN_RE`).
 * En los dos casos alcanza con saber QUE fue respondida para deshabilitar la card; el `label` se
 * normaliza a "Cancelar"/"Confirmar" cuando el formato es el token legacy — mostrar `cancel:2:0` en
 * cualquier lugar sería peor que no mostrar nada.
 *
 * SM-H7 — `value` es el del choice elegido, que es contra lo que compara `desenlaceGate`. Guardar el
 * texto de la burbuja hacía que una card cancelada se leyera «Confirmado» al recargar. Esta función es
 * el único lugar que lee ese texto, porque el historial no guarda otra cosa; lo compara contra los
 * `label` y `value` que trajo el mensaje, no contra un rótulo fijo. Lo que no coincide (texto libre) se
 * guarda tal cual y da `indeterminado`. Las marcas mal guardadas por la versión anterior se corrigen
 * acá. Una marca cuyo `value` ya es el de un choice pasa de largo: la migración es idempotente.
 */
export function sanitizarHitlRespondido(mensajes: readonly ChatMessage[]): ChatMessage[] {
  const ejecutadas = cardsEjecutadas(mensajes);
  return mensajes.map((mensaje, index) => {
    if (mensaje.role !== 'assistant') return mensaje;
    if (clasificarChoices(mensaje.choices) !== 'hitl') return mensaje;
    const choices = mensaje.choices ?? [];

    const marca = mensaje.hitlRespondido;
    if (ejecutadas.has(mensaje.id)) {
      const confirmar = choices.find((choice) => CONFIRM_VALUE_RE.test(choice.value))!;
      return { ...mensaje, hitlRespondido: { value: confirmar.value, label: confirmar.label, ejecutada: true } };
    }
    if (marca) {
      if (choices.some((choice) => choice.value === marca.value)) return mensaje;
      const elegido = reconocerChoice(choices, marca.value) ?? reconocerChoice(choices, marca.label);
      return elegido ? { ...mensaje, hitlRespondido: { value: elegido.value, label: marca.label } } : mensaje;
    }

    const siguiente = mensajes.slice(index + 1).find(descartaLoPendiente);
    if (!siguiente) return mensaje; // sin respuesta después -> sigue activa

    // Otra card de confirmar reemplaza a ésta, y escribir o decir «Confirmar» no es tocar el botón: en los dos casos
    // el servidor no hizo nada. Sin texto en la marca, la corrección de arriba tampoco la reconoce al recargar.
    if (siguiente.role === 'assistant' || siguiente.escrito || siguiente.porVoz) return { ...mensaje, hitlRespondido: { value: '', label: '' } };

    const legacyMatch = LEGACY_TOKEN_RE.exec(siguiente.text);
    const legacyKind = legacyMatch?.[1]?.toLowerCase();
    const label = legacyKind ? (legacyKind === 'cancel' ? 'Cancelar' : 'Confirmar') : siguiente.text;
    const elegido = reconocerChoice(choices, siguiente.text);

    return { ...mensaje, hitlRespondido: { value: elegido?.value ?? siguiente.text, label } };
  });
}

/**
 * Las cards que el servidor avisó que ejecutó. El aviso (`confirmed_tool`) llega en la respuesta a la confirmación
 * y no dice de qué card es, pero el servidor guarda una sola y atiende en orden: es la última que hay arriba.
 */
function cardsEjecutadas(mensajes: readonly ChatMessage[]): ReadonlySet<string> {
  const ejecutadas = new Set<string>();
  let ultima: string | undefined;
  for (const mensaje of mensajes) {
    if (mensaje.role !== 'assistant') continue;
    if (clasificarChoices(mensaje.choices) === 'hitl') ultima = mensaje.id;
    else if (ultima && (mensaje.card?.confirmed_tool as { status?: unknown } | undefined)?.status === 'ok') ejecutadas.add(ultima);
  }
  return ejecutadas;
}

/**
 * El servidor guarda una sola confirmación: otra card la reemplaza y un mensaje la descarta. Uno que seguro no
 * llegó no descarta nada; una foto tampoco, porque no pasa por la conversación del servidor.
 */
function descartaLoPendiente(mensaje: ChatMessage): boolean {
  if (mensaje.role === 'assistant') return clasificarChoices(mensaje.choices) === 'hitl';
  return mensaje.role === 'user' && !mensaje.noLlego && !mensaje.esFoto && !mensaje.soloLocal;
}

/** El choice que nombra `texto`, por su `value` o por su `label` exactos; el token legacy, por su tipo. */
function reconocerChoice(choices: readonly ReplyChoice[], texto: string): ReplyChoice | undefined {
  const exacto = choices.find((choice) => choice.value === texto || choice.label === texto);
  if (exacto) return exacto;
  const legacyKind = LEGACY_TOKEN_RE.exec(texto)?.[1]?.toLowerCase();
  if (!legacyKind) return undefined;
  const re = legacyKind === 'cancel' ? CANCEL_VALUE_RE : CONFIRM_VALUE_RE;
  return choices.find((choice) => re.test(choice.value));
}
