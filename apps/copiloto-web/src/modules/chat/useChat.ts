import { useCallback, useEffect, useRef, useState } from 'react';

import {
  MAX_MENSAJES_HISTORIAL,
  decidirRespuesta,
  estadoTrasConsulta,
  hidratarEstado,
  mapearGate,
  marcarNoEnviado,
  noLlegoAlServidor,
  quedaRespuestaPendiente,
  quitarAcuse,
  quitarAcuseContestado,
  reducirChat,
  sanitizarHitlRespondido,
  tarjetasAbiertas,
  tarjetasParaEnviar,
  type ChatMessage,
  type ChatRole,
  type PatchTarjeta,
} from '@copiloto/core';
import { api, type ChatMessageKind } from '../../lib/api';
import { generarId as generateId } from '../../util/id';
import { migrarMarcasViejas, podarResolucionesCard } from './resolucionCardPropuesta';
import {
  anotarEnPantalla,
  borradorDe,
  reiniciarTarjetas,
  tarjetaMontada,
  terminarEntrada,
  vistaAlEmpezar,
  type Resultado,
} from './tarjetasMontadas';

/**
 * Hook reusable de lógica del chat (Task 8) — agnóstico de presentación, consumible por ambos
 * shells (mobile/desktop). Maneja: session_id persistido, historial de mensajes, envío, y el
 * polling que absorbe la naturaleza DURABLE del agente (el backend procesa en background vía
 * Temporal — la respuesta no llega en el POST /chat, llega después vía GET /reply).
 *
 * **Durabilidad real (fix de review adversarial):** el hook se remontaba LIMPIO (`messages=[]`,
 * cursor 0) cada vez que se montaba `ChatScreen`, y el polling solo arrancaba en un `send`. Eso
 * hacía que Chat→Apps→Chat (o cruzar el breakpoint mobile/desktop) mostrara un chat VACÍO, y una
 * respuesta durable que llegó mientras no se miraba no aparecía hasta el próximo envío —
 * contradice el pitch "podés cerrar la app, te sigo respondiendo". Fix: `messages` se persiste en
 * `localStorage` keyed por `session_id`, se rehidrata al montar, y al montar se dispara UN poll
 * (reusando `poll()` tal cual, sin duplicar cursor/dedupe) con `after_id` = el mayor id de
 * assistant ya visto entre los mensajes rehidratados.
 */

const SESSION_STORAGE_KEY = 'copiloto-chat-session-id';
const MESSAGES_STORAGE_PREFIX = 'copiloto-chat-msgs';
const POLL_INTERVAL_MS = 1500;
/** Ritmo pasado `WAIT_TIMEOUT_MS`: se sigue preguntando, sin martillar. */
const POLL_INTERVAL_LENTO_MS = 10_000;
/** Cuánto esperar por una respuesta antes de avisar que tarda (agente durable = lento). */
const WAIT_TIMEOUT_MS = 60_000;
/** No re-warmear la memoria si ya se warmeó esta sesión hace menos que esto. El enfriamiento del grafo
 * en el server es LRU del page-cache (no un timer) → re-warmear a los segundos no aporta; este throttle
 * evita martillar Graphity en remounts rápidos (cruzar el breakpoint mobile/desktop) o flicks de pestaña. */
const WARM_THROTTLE_MS = 5 * 60_000;

/** Última vez (ms) que se disparó el warm por session_id. A NIVEL DE MÓDULO a propósito: sobrevive a los
 * remounts de `useChat` (un `useRef` se reinicia al remontar) — sin esto, cruzar el breakpoint o volver a
 * la pestaña de chat re-warmearía en cada remonte. */
const lastWarmAtBySession = new Map<string, number>();

/** Precalienta la memoria de largo plazo (best-effort, fire-and-forget). NUNCA toca el estado del chat ni
 * propaga: un fallo (Graphity caído/lento, sin token, sin `fetch` en jsdom, o `api.warm` ausente en un
 * mock viejo) se traga en silencio — es latencia, no correctitud. Throttle por sesión (WARM_THROTTLE_MS). */
function warmMemory(sessionId: string): void {
  const now = Date.now();
  const last = lastWarmAtBySession.get(sessionId);
  if (last !== undefined && now - last < WARM_THROTTLE_MS) return;
  lastWarmAtBySession.set(sessionId, now); // optimista: marcá ANTES de la llamada para no reintentar en ráfaga
  void (async () => {
    try {
      await api.warm();
    } catch {
      // best-effort — ignorar cualquier fallo del warm
    }
  })();
}

function readOrCreateSessionId(): string {
  if (typeof window === 'undefined') return generateId();
  try {
    const existing = window.localStorage.getItem(SESSION_STORAGE_KEY);
    if (existing) return existing;
    const created = generateId();
    window.localStorage.setItem(SESSION_STORAGE_KEY, created);
    return created;
  } catch {
    return generateId();
  }
}

function messagesStorageKey(sessionId: string): string {
  return `${MESSAGES_STORAGE_PREFIX}:${sessionId}`;
}

/** Rehidrata los mensajes persistidos de este `session_id` — best-effort (localStorage puede
 * fallar en modo privado/cuota llena, o traer basura si otro código escribió la key) y NUNCA debe
 * romper el mount: cualquier problema degrada a "sin historial", igual que `getToken` en
 * `auth/session.ts`. */
function loadPersistedMessages(sessionId: string): ChatMessage[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(messagesStorageKey(sessionId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    const messages = Array.isArray(parsed) ? (parsed as ChatMessage[]) : [];
    // H-A4-9 — sanitizar ANTES de derivar `nextIdRef`/`seenIdsRef` (más abajo en `useChat`): la
    // migración sólo agrega el campo `hitlRespondido`, nunca cambia ids ni cantidad de mensajes.
    return quitarAcuseContestado(sanitizarHitlRespondido(migrarMarcasViejas(messages)));
  } catch {
    return [];
  }
}

function persistMessages(sessionId: string, messages: ChatMessage[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(messagesStorageKey(sessionId), JSON.stringify(messages));
  } catch {
    // Persistencia best-effort — no romper el chat si localStorage falla.
  }
}

/** Envíos que fallaron, a nivel de módulo: los ve también el chat reabierto. */
// El valor es `noLlego`: hay certeza de que el servidor no lo aceptó.
const enviosFallidos = new Map<string, boolean>();
/** Envíos aceptados, por lo mismo: un chat reabierto deja de mostrarlos sin acuse. */
const enviosAceptados = new Set<string>();
const conAcuses = (messages: ChatMessage[]): ChatMessage[] =>
  messages.map((m) => (m.sinAcuse && enviosAceptados.has(m.id) ? quitarAcuse(m) : m));

/** IDs de `reply` (numéricos) ya vistos, derivados del formato `assistant-<id>` con el que `poll()`
 * arma el `id` del `ChatMessage` de abajo — es el único lugar que conoce ese formato. */
function parseAssistantReplyId(messageId: string): number | null {
  const match = /^assistant-(\d+)$/.exec(messageId);
  return match ? Number(match[1]) : null;
}

function collectSeenReplyIds(messages: ChatMessage[]): number[] {
  return messages.reduce<number[]>((ids, message) => {
    const parsed = parseAssistantReplyId(message.id);
    if (parsed !== null) ids.push(parsed);
    return ids;
  }, []);
}

/** `after_id` de arranque tras rehidratar: el mayor id de `assistant` ya visto, o 0 si no hay
 * historial (sesión nueva o solo hay mensajes de `user` todavía sin respuesta). */
function highestSeenReplyId(messages: ChatMessage[]): number {
  return collectSeenReplyIds(messages).reduce((max, id) => Math.max(max, id), 0);
}

/** Copia puente de la cota del núcleo, con su misma constante. */
function acotarMensajes(messages: ChatMessage[]): ChatMessage[] {
  return messages.slice(-MAX_MENSAJES_HISTORIAL);
}

function acotarSeenIds(seenIds: Set<number>): Set<number> {
  if (seenIds.size <= MAX_MENSAJES_HISTORIAL) return seenIds;
  return new Set([...seenIds].slice(-MAX_MENSAJES_HISTORIAL));
}

export type { ChatMessage, ChatRole };

export type SendStatus = 'idle' | 'sending' | 'waiting' | 'timeout' | 'error';

export interface SendOptions {
  kind?: ChatMessageKind;
  /** BL-D4 — texto a mostrar en la burbuja optimista del usuario cuando difiere del `text` que se
   * manda al backend. Lo usa el HITL (`kind:'callback'`): el backend espera el `value` crudo del
   * choice elegido (`confirm:<turn>:<step>`), pero el usuario nunca escribió eso — eligió un botón
   * con un label ("Confirmar"/"Cancelar"). Sin este campo, la burbuja pintaba el `value` técnico
   * tal cual (`hitlMapping.ts` → `ChatScreen.tsx` → acá). Ausente: se usa `text` como siempre. */
  displayText?: string;
  /** H-A4-9 — id del `ChatMessage` HITL que esta respuesta resuelve (`message.id` de la card en
   * `hitlMapping.buildHitlCardProps`). Presente en el confirm/cancel de la card: además de mandar la
   * respuesta, marca ESE mensaje `hitlRespondido` (atómico con la burbuja nueva, ver `send` abajo)
   * para que quede deshabilitado aun después de un reload. Ausente en cualquier otro `send`. */
  hitlMessageId?: string;
  /** El rótulo del botón que contestó la card, cuando la burbuja dice otra cosa («sí»). */
  hitlLabel?: string;
}

/** Cuánto se espera a que la lista monte una tarjeta a la que se acaba de desplazar. */
const ESPERA_AL_DESPLAZAR_MS = 400;

export interface UseChatResult {
  messages: ChatMessage[];
  sendStatus: SendStatus;
  send: (text: string, opts?: SendOptions) => Promise<void>;
  /** Sube una nota de voz grabada (Task 19, FASE 4) — ver doc arriba de la función.
   * `duracionSeg` (BL-J7 H-A3-7) alimenta el chip «Por voz · m:ss» en la burbuja del usuario. */
  sendAudio: (blob: Blob, duracionSeg: number) => Promise<void>;
  /** `session_id` activo (para mostrar un fragmento en el header de escritorio, ej. `sess_9f2a`). */
  sessionId: string;
  /** Arranca una conversación nueva: genera un `session_id` fresco, lo persiste, descarta el
   * historial viejo y vacía los mensajes. Lo consume el botón "Nueva conversación" del header
   * de escritorio (`Copiloto Web.dc.html:98-101`); el shell mobile no lo usa. */
  startNewSession: () => void;
  /** HOJA — marca el mensaje `mensajeId` (la card `requiere_conexion`) `conexionDescartada`, para
   * que «Ahora no» (`useConexionRequerida.ts`) sobreviva a un reload. Atómico vía `setMessages`,
   * mismo mecanismo que la marca `hitlRespondido` de `send`. */
  marcarConexionDescartada: (mensajeId: string) => void;
  /** Guarda en el mensaje cómo terminó su tarjeta. */
  marcarCardResuelta: (mensajeId: string, patch: PatchTarjeta) => void;
  /** El botón de una pregunta de la app («¿Cuál guardo?»). */
  responderPregunta: (mensajeId: string, tarjetaId: string) => void;
}

export function useChat(mostrarTarjeta?: (mensajeId: string) => void): UseChatResult {
  const sessionIdRef = useRef<string>(readOrCreateSessionId());
  // Rehidratación (fix de review): mensajes persistidos de este `session_id`, leídos una vez para
  // sembrar el estado inicial — mismo criterio "eager pero idempotente" que `readOrCreateSessionId`
  // arriba (barato: solo corre de nuevo en re-renders, el valor post-primer-render no se usa).
  const persistedMessages = loadPersistedMessages(sessionIdRef.current);
  // El cursor y el Set de dedupe se derivan del historial COMPLETO persistido (no del ya podado):
  // igual que en `hidratarEstado` de `chatMachine.ts`, si se derivaran de la ventana recortada un
  // historial viejo (de antes de este fix) dejaría el cursor atrasado y re-pediría respuestas ya
  // tenidas. `messages` en cambio SÍ arranca podado — es lo único que se muestra/persiste.
  const nextIdRef = useRef<number>(highestSeenReplyId(persistedMessages));
  const seenIdsRef = useRef<Set<number>>(
    acotarSeenIds(new Set(collectSeenReplyIds(persistedMessages))),
  );
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const waitTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollingRef = useRef(false);

  const [messages, setMessages] = useState<ChatMessage[]>(acotarMensajes(persistedMessages));
  // Espejo de `messages` para decidir qué falta sin esperar el próximo render.
  const mensajesRef = useRef<ChatMessage[]>(messages);
  const actualizarMensajes = useCallback((cambio: (prev: ChatMessage[]) => ChatMessage[]) => {
    mensajesRef.current = cambio(mensajesRef.current);
    setMessages(mensajesRef.current);
  }, []);
  const montadoRef = useRef(true);
  const mostrarRef = useRef(mostrarTarjeta);
  mostrarRef.current = mostrarTarjeta;
  // `send` se define más abajo y lo necesita quien contesta una card de confirmar.
  const enviarRef = useRef<(text: string, opts?: SendOptions) => Promise<void>>(async () => {});
  const enviandoRef = useRef(false);
  const [sendStatus, setSendStatus] = useState<SendStatus>('idle');
  // `sessionId` es estado (no solo el ref) para que el header de escritorio re-renderice al
  // arrancar una conversación nueva; el ref sigue siendo la fuente de verdad de los callbacks
  // de polling (identidad estable), y `startNewSession` mantiene ambos en sync.
  const [sessionId, setSessionId] = useState<string>(sessionIdRef.current);

  useEffect(() => {
    anotarEnPantalla(tarjetasAbiertas(messages).map((t) => t.id));
  }, [messages]);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (waitTimeoutRef.current !== null) {
      clearTimeout(waitTimeoutRef.current);
      waitTimeoutRef.current = null;
    }
  }, []);

  // Cleanup al desmontar — nunca dejar timers corriendo contra un componente ya fuera de pantalla.
  useEffect(() => {
    montadoRef.current = true;
    return () => {
      montadoRef.current = false;
      stopPolling();
    };
  }, [stopPolling]);

  // Persistencia (fix de review): cada cambio de `messages` (rehidratación inicial incluida, sin
  // efecto porque es un round-trip idéntico) se guarda bajo el `session_id` activo.
  useEffect(() => {
    persistMessages(sessionIdRef.current, messages);
  }, [messages]);

  const poll = useCallback(async () => {
    // Lo que no salió (quizá desde una apertura anterior) se marca antes de decidir qué se espera.
    const fallidos = mensajesRef.current.filter((m) => !m.noEnviado && enviosFallidos.has(m.id));
    if (fallidos.length > 0) {
      actualizarMensajes((prev) => fallidos.reduce((lista, m) => marcarNoEnviado(lista, m.id, enviosFallidos.get(m.id)), prev));
      setSendStatus('error');
      if (!quedaRespuestaPendiente(mensajesRef.current, Date.now())) {
        stopPolling();
        return;
      }
    }
    if (mensajesRef.current.some((m) => m.sinAcuse && enviosAceptados.has(m.id))) actualizarMensajes(conAcuses);
    if (pollingRef.current) return;
    pollingRef.current = true;
    const sesion = sessionIdRef.current;
    try {
      const response = await api.getReply(sesion, nextIdRef.current);
      // Con el chat cerrado u otra conversación, esta respuesta ya no es de esta pantalla.
      if (!montadoRef.current || sessionIdRef.current !== sesion) return;
      nextIdRef.current = response.next_id;

      // dedupe defensivo además del cursor next_id
      const nuevas = response.replies.filter((reply) => !seenIdsRef.current.has(reply.id));
      for (const reply of nuevas) seenIdsRef.current.add(reply.id);
      if (nuevas.length > 0) {
        seenIdsRef.current = acotarSeenIds(seenIdsRef.current);
        // Por el núcleo: una respuesta puede corregir una tarjeta anterior.
        actualizarMensajes(
          (prev) =>
            reducirChat(hidratarEstado(sesion, prev), {
              tipo: 'respuestas_recibidas',
              replies: nuevas,
              nextId: response.next_id,
              ahora: Date.now(),
            }).messages,
        );
      }
      const pendiente = quedaRespuestaPendiente(mensajesRef.current, Date.now());
      if (!pendiente) stopPolling();
      setSendStatus((current) => estadoTrasConsulta(current, pendiente));
    } catch {
      // Error transitorio de red/servidor: el intervalo sigue reintentando.
    } finally {
      pollingRef.current = false;
    }
  }, [stopPolling, actualizarMensajes]);

  /**
   * Arranca la espera de la respuesta durable: un solo intervalo, y ninguno con el chat cerrado. Al minuto no
   * abandona: baja el ritmo (E1.51, igual que la app).
   */
  const startWaitingForReply = useCallback(() => {
    if (!montadoRef.current) return;
    stopPolling();
    setSendStatus('waiting');
    pollTimerRef.current = setInterval(() => {
      void poll();
    }, POLL_INTERVAL_MS);
    waitTimeoutRef.current = setTimeout(() => {
      setSendStatus((current) => (current === 'waiting' ? 'timeout' : current));
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
      pollTimerRef.current = setInterval(() => {
        void poll();
      }, POLL_INTERVAL_LENTO_MS);
    }, WAIT_TIMEOUT_MS);

    void poll(); // primer intento inmediato — no esperar un intervalo completo para el 1er check.
  }, [poll, stopPolling]);

  /** Un envío que falló cortó la espera al empezar: si falta la respuesta de otro, se retoma. */
  const retomarEspera = useCallback(() => {
    if (quedaRespuestaPendiente(mensajesRef.current, Date.now())) startWaitingForReply();
  }, [startWaitingForReply]);

  // Poll-on-mount (fix de review — durabilidad real): reusa `poll()` tal cual (mismo cursor
  // `nextIdRef`, mismo dedupe `seenIdsRef` — ya sembrados arriba desde los mensajes rehidratados)
  // para traer, apenas se monta el componente (y esperarla si falta), cualquier respuesta que haya llegado mientras
  // estaba desmontado (Chat→Apps→Chat, cruzar el breakpoint mobile/desktop). `poll` es estable
  // (depende solo de `stopPolling`, sin deps) así que esto corre una única vez al montar.
  useEffect(() => {
    if (quedaRespuestaPendiente(mensajesRef.current, Date.now())) startWaitingForReply();
    else void poll();
  }, [poll, startWaitingForReply]);

  // Warm de la memoria dirigido por el ciclo de vida del front (perceived latency): precalentar el grafo
  // del emprendedor al ENTRAR al chat (este efecto corre al montar — abrir la app en chat, o volver
  // Apps→Chat que remonta `useChat`) y al volver la pestaña a VISIBLE tras estar oculta. Así el grafo
  // está caliente cuando el usuario empieza a tipear, en vez de que el 1er mensaje pague el cache-miss.
  // El warm apunta al grafo del TENANT (no a la sesión) → no depende de `session_id`, corre una vez al
  // montar (`[]`) + en cada visibilitychange. El throttle de `warmMemory` absorbe los disparos redundantes.
  useEffect(() => {
    warmMemory(sessionIdRef.current);
    if (typeof document === 'undefined') return undefined;
    const onVisibility = () => {
      if (document.visibilityState === 'visible') warmMemory(sessionIdRef.current);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const marcarCardResuelta = useCallback(
    (mensajeId: string, patch: PatchTarjeta) => {
      const sesion = sessionIdRef.current;
      const cambio = (lista: ChatMessage[]) => lista.map((m) => (m.id === mensajeId ? { ...m, ...patch } : m));
      // En el acto y también con el chat cerrado: la respuesta de un guardado puede llegar tarde.
      if (!montadoRef.current) return persistMessages(sesion, cambio(loadPersistedMessages(sesion)));
      actualizarMensajes(cambio);
      persistMessages(sesion, mensajesRef.current);
    },
    [actualizarMensajes],
  );

  /** La burbuja de algo que se contestó sin salir de la app. */
  const agregarLocal = useCallback(
    (mensaje: Pick<ChatMessage, 'text' | 'nota'>): string => {
      const id = `user-${generateId()}`;
      actualizarMensajes((prev) =>
        acotarMensajes([...prev, { id, role: 'user', creadoEn: Date.now(), soloLocal: true, ...mensaje }]),
      );
      return id;
    },
    [actualizarMensajes],
  );

  /** Hace con la tarjeta lo que hace su botón. Lo que no se pudo se dice bajo la burbuja. */
  const aplicar = useCallback(
    async (tarjetaId: string, que: 'si' | 'no', burbujaId: string | null, dicho?: string) => {
      const card = mensajesRef.current.find((m) => m.id === tarjetaId);
      if (!card) return;
      const anotar = (texto: string, id = burbujaId) => {
        if (id != null) marcarCardResuelta(id, { nota: { texto } });
        else agregarLocal({ text: dicho!, nota: { texto } });
      };
      const gate = mapearGate(card);
      if (gate) {
        if (enviandoRef.current) return anotar('Todavía se está mandando otra cosa. Probá de nuevo.');
        const value = que === 'si' ? gate.confirmValue : gate.cancelValue;
        const label = que === 'si' ? gate.confirmLabel : gate.cancelLabel;
        await enviarRef.current(value, {
          kind: 'callback',
          displayText: dicho ?? label,
          hitlMessageId: tarjetaId,
          hitlLabel: label,
        });
        return;
      }
      const id = burbujaId ?? agregarLocal({ text: dicho! });
      let tarjeta = tarjetaMontada(tarjetaId);
      if (!tarjeta) {
        mostrarRef.current?.(tarjetaId);
        await new Promise((listo) => setTimeout(listo, ESPERA_AL_DESPLAZAR_MS));
        tarjeta = tarjetaMontada(tarjetaId);
      }
      if (!tarjeta) {
        return anotar(que === 'si' ? 'No se guardó: tocá Guardar en la tarjeta.' : 'No la descarté: tocá Cancelar en la tarjeta.', id);
      }
      if (que === 'no') return tarjeta.descartar();
      const resultado: Resultado = await tarjeta.guardar();
      if (resultado.estado === 'fallo') anotar(`No se guardó: ${resultado.motivo}`, id);
      else if (resultado.estado === 'en_duda') anotar('No sabemos si se guardó: mirá la tarjeta.', id);
      else if (resultado.estado === 'pregunta') {
        anotar(resultado.texto, id);
        mostrarRef.current?.(tarjetaId);
      }
    },
    [agregarLocal, marcarCardResuelta],
  );

  const responderPregunta = useCallback(
    (mensajeId: string, tarjetaId: string) => {
      const que = mensajesRef.current.find((m) => m.id === mensajeId)?.nota?.que;
      // El primer toque se lleva la pregunta: el segundo ya no la encuentra.
      if (!que || !tarjetasAbiertas(mensajesRef.current).some((t) => t.id === tarjetaId)) return;
      marcarCardResuelta(mensajeId, { nota: undefined });
      void aplicar(tarjetaId, que, mensajeId);
    },
    [aplicar, marcarCardResuelta],
  );

  /** `true`: el mensaje contestaba una tarjeta y no sale de la app. */
  const contestar = useCallback(
    (texto: string): boolean => {
      const vista = vistaAlEmpezar();
      terminarEntrada();
      const d = decidirRespuesta({ texto, mensajes: mensajesRef.current, vistaAlEmpezar: vista, ahora: Date.now() });
      if (d.accion === 'servidor') return false;
      if (d.accion === 'disparar') void aplicar(d.id, d.que, null, texto);
      else if (d.accion === 'solo_boton') agregarLocal({ text: texto, nota: { texto: d.aviso } });
      else agregarLocal({ text: texto, nota: { texto: d.pregunta, que: d.que, opciones: d.opciones } });
      return true;
    },
    [agregarLocal, aplicar],
  );

  const send = useCallback(
    async (text: string, opts?: SendOptions) => {
      const trimmed = text.trim();
      if (!trimmed) return;

      // Una card de confirmar se contesta una sola vez, venga del botón o de un «sí».
      if (opts?.hitlMessageId) {
        const card = sanitizarHitlRespondido(mensajesRef.current).find((m) => m.id === opts.hitlMessageId);
        if (card?.hitlRespondido) return;
      }
      // Contestar una tarjeta abierta es tocar su botón: no sale de la app.
      const contestacion = (opts?.kind ?? 'text') === 'text' && !opts?.hitlMessageId && opts?.displayText == null;
      if (contestacion && contestar(trimmed)) return;
      const tarjetas = contestacion ? tarjetasParaEnviar(tarjetasAbiertas(mensajesRef.current), borradorDe) : undefined;

      stopPolling();
      const userMessage: ChatMessage = {
        id: `user-${generateId()}`,
        role: 'user',
        text: opts?.displayText ?? trimmed,
        creadoEn: Date.now(),
        sinAcuse: true,
        ...(contestacion ? { escrito: true as const } : {}),
      };
      // H-A4-9 — si `opts.hitlMessageId` está presente, marcar ESA card `hitlRespondido` en la
      // MISMA actualización que agrega la burbuja nueva: atómico, nunca hay un render intermedio
      // donde la card ya se respondió pero sigue activa.
      actualizarMensajes((prev) => {
        const marked = opts?.hitlMessageId
          ? prev.map((m) =>
              m.id === opts.hitlMessageId
                ? { ...m, hitlRespondido: { value: trimmed, label: opts.hitlLabel ?? userMessage.text } }
                : m,
            )
          : prev;
        return acotarMensajes([...marked, userMessage]);
      });
      setSendStatus('sending');
      enviandoRef.current = true;

      const sesion = sessionIdRef.current;
      try {
        await api.sendChat({
          session_id: sesion,
          text: trimmed,
          kind: opts?.kind ?? 'text',
          ...(tarjetas ? { tarjetas } : {}),
        });
      } catch (e) {
        enviandoRef.current = false;
        // La web no quita la burbuja (tampoco la de una card): se marca para no esperarla.
        const noLlego = noLlegoAlServidor(e);
        enviosFallidos.set(userMessage.id, noLlego);
        persistMessages(sesion, marcarNoEnviado(loadPersistedMessages(sesion), userMessage.id, noLlego));
        actualizarMensajes((prev) => marcarNoEnviado(prev, userMessage.id, noLlego));
        retomarEspera();
        setSendStatus('error');
        return;
      }

      enviandoRef.current = false;
      enviosAceptados.add(userMessage.id);
      const guardados = loadPersistedMessages(sesion);
      if (guardados.length > 0) persistMessages(sesion, conAcuses(guardados));
      actualizarMensajes(conAcuses);
      startWaitingForReply();
    },
    [startWaitingForReply, retomarEspera, stopPolling, actualizarMensajes, contestar],
  );
  enviarRef.current = send;

  /**
   * Sube una nota de voz grabada (Task 19, FASE 4). A diferencia de `send`, el mensaje de usuario
   * NO se puede mostrar de forma optimista (todavía no sabemos qué dijo) — se agrega recién con el
   * `transcript` que devuelve el backend tras transcribir (STT, Task 18); el POST YA disparó el
   * dispatch server-side (mismo pipeline que `/chat`), así que después solo queda pollear /reply
   * igual que `send`.
   */
  const sendAudio = useCallback(
    async (blob: Blob, duracionSeg: number) => {
      stopPolling();
      setSendStatus('sending');

      let transcript: string;
      try {
        const response = await api.sendAudio(sessionIdRef.current, blob);
        transcript = response.transcript;
      } catch {
        retomarEspera();
        setSendStatus('error');
        return;
      }

      const userMessage: ChatMessage = {
        id: `user-${generateId()}`,
        role: 'user',
        text: transcript,
        creadoEn: Date.now(),
        porVoz: { duracionSeg },
      };
      actualizarMensajes((prev) => acotarMensajes([...prev, userMessage]));

      startWaitingForReply();
    },
    [startWaitingForReply, retomarEspera, stopPolling, actualizarMensajes],
  );

  const startNewSession = useCallback(() => {
    stopPolling();
    const previous = sessionIdRef.current;
    const created = generateId();
    sessionIdRef.current = created;
    nextIdRef.current = 0;
    seenIdsRef.current = new Set();
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(SESSION_STORAGE_KEY, created);
        window.localStorage.removeItem(messagesStorageKey(previous));
      } catch {
        // best-effort — si localStorage falla, igual reseteamos el estado en memoria.
      }
    }
    reiniciarTarjetas(); // lo corregido a mano era de la conversación que se descarta
    // PODA (BL-V32): el guard A (`resolucionCardPropuesta.ts`) nunca borraba — sin esto, las
    // marcas de resolución de los mensajes de la sesión que se descarta quedaban huérfanas para
    // siempre. `prev` (no una dependencia de closure) para no arrastrar un `messages` desactualizado.
    actualizarMensajes((prev) => {
      podarResolucionesCard(prev.map((m) => m.id));
      return [];
    });
    setSessionId(created);
    setSendStatus('idle');
  }, [stopPolling, actualizarMensajes]);

  const marcarConexionDescartada = useCallback((mensajeId: string) => {
    actualizarMensajes((prev) => prev.map((m) => (m.id === mensajeId ? { ...m, conexionDescartada: true } : m)));
  }, [actualizarMensajes]);

  return {
    messages,
    sendStatus,
    send,
    sendAudio,
    sessionId,
    startNewSession,
    marcarConexionDescartada,
    marcarCardResuelta,
    responderPregunta,
  };
}
