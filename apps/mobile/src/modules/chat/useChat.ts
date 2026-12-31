import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
// `deleteAsync` de la misma familia `/legacy` que usa `adapters/http.native.ts` para `uploadAsync` --
// consistencia de versión del SDK, no una preferencia (ver el porqué de `/legacy` en ese archivo).
import { deleteAsync } from 'expo-file-system/legacy';

import {
  alGuardarActividad,
  apiReal as api,
  decidirRespuesta,
  mapearGate,
  tarjetasAbiertas,
  tarjetasParaEnviar,
  transcribir,
  fijarSessionIdActividad,
  hidratarEstado,
  marcarNoEnviado,
  MAX_MENSAJES_HISTORIAL,
  quitarAcuse,
  motivoDeEnvio,
  motivoDeError,
  noLlegoAlServidor,
  quedaRespuestaPendiente,
  reducirChat,
  sanitizarHitlRespondido,
  type ArchivoSubida,
  type ChatMessage,
  type ChatMessageKind,
  type EstadoChat,
  type PatchTarjeta,
} from '@copiloto/core';

import { almacenClave } from '../../adapters/almacen';
// `generarId` vivía privado acá. Se movió a `util/id` cuando apareció el segundo consumidor (la
// `idem_key` de un cobro): un helper encerrado en un módulo se duplica en vez de reusarse.
import { generarId } from '../../util/id';
import { anotarEnPantalla, borradorDe, tarjetaMontada, terminarEntrada, vistaAlEmpezar, type Resultado } from './tarjetasMontadas';

/**
 * Hook de EFECTOS del chat mobile — fork del `useChat` de DocuMed
 * (`_staging/documed/apps/mobile/src/modules/chat/useChat.ts`), adaptado al copiloto de
 * emprendedores. Corre sobre la MISMA máquina PURA (`reducirChat`/`hidratarEstado`,
 * `@copiloto/core/chat`) en vez de reescribir su lógica acá. Lo que vive en este archivo es SÓLO lo
 * que el core no puede saber:
 *  - Red: `api.sendChat`/`api.getReply` (`apiReal` de `@copiloto/core`, configurado por
 *    `adapters/plataforma.ts`).
 *  - Timers del polling (`POLL_INTERVAL_MS`/`WAIT_TIMEOUT_MS`) — el reducer sólo reacciona al
 *    evento `tiempo_agotado`; arrancar/parar el `setInterval`/`setTimeout` es de acá.
 *  - Persistencia vía `AlmacenClave` (`AsyncStorage`). A diferencia del `localStorage` sincrónico de
 *    `apps/copiloto-web`, ACÁ ES ASYNC — no hay forma de leer sincrónicamente al primer render. Por
 *    eso `estado` arranca en `null` y sólo pasa a `EstadoChat` cuando la hidratación (sessionId +
 *    historial persistido) termina.
 *  - Generación de ids (`crypto.randomUUID` con fallback) — el reducer no tiene fuente de
 *    aleatoriedad propia.
 *
 * 🔴 **F6 agregó `enviarAudio`** (voz-comando corta, `useVozComando.ts`/`GlassGrabacionCopiloto.tsx`,
 * ambos en este mismo módulo). Sigue deliberadamente SIN:
 *  - **`cliente_id`/`alcance`/`modo`** — los tres ejes exigen un selector de cliente activo / modo de
 *    negocio que hoy no existe en NINGÚN shell del copiloto, ni siquiera en
 *    `apps/copiloto-web/src/modules/chat/useChat.ts` (la versión YA EN PRODUCCIÓN — verificado leyendo
 *    ese archivo antes de portar: su `SendOptions` tampoco los manda). Inventar acá un valor
 *    "razonable" sería exactamente *codificar la esperanza*: se agregan cuando el selector exista, con
 *    su propio spike, no antes. `enviarAudio` manda `cliente_id: ''` — el propio contrato de
 *    `sendAudio` (`packages/core/src/api/audio.ts`) documenta que se manda SIEMPRE, aunque venga
 *    vacío, para que un backend que lo exija responda 422 en vez de que un default silencioso
 *    esconda "sin cliente activo".
 *
 * Si acá aparece un `if` que decida QUÉ mensaje agregar, qué dispara qué gate, o si un id ya se vio —
 * está mal ubicado: eso es responsabilidad de `reducirChat` (`@copiloto/core`), no de este hook.
 */

/** MISMAS keys que `apps/copiloto-web/src/modules/chat/useChat.ts` (`SESSION_STORAGE_KEY`/
 * `MESSAGES_STORAGE_PREFIX`) — mismo criterio que `almacenTokens` en `adapters/almacen.ts` ("un
 * usuario que ya tenía sesión en la web no la pierde"). AsyncStorage nativo y el `localStorage` de un
 * origin web están físicamente aislados, así que no hay riesgo real de colisión — es sólo
 * consistencia de nombres entre plataformas del mismo producto. */
const PREFIJO_SESSION = 'copiloto-chat-session-id';
const PREFIJO_MENSAJES = 'copiloto-chat-msgs';
const POLL_INTERVAL_MS = 1500;
/** Long-poll de `/reply`: el servidor retiene la request hasta 15 s y responde APENAS hay turno, en
 *  vez de que la app descubra la respuesta en el próximo tick (hasta 1,5 s tarde). Debajo del corte
 *  HTTP de 20 s (`TIMEOUT_HTTP_MS`). Mientras una espera está en vuelo, `pollingRef` hace que los
 *  ticks del intervalo no disparen otra: el intervalo queda sólo como reintento si la espera falla. */
const LONG_POLL_WAIT_S = 15;
/** Ritmo tras el timeout: se sigue preguntando, pero sin quemar una request cada 1.5s durante media
 *  hora. Esperar 20 minutos cuesta 120 requests en vez de 800. */
const POLL_INTERVAL_LENTO_MS = 10_000;
/** Cuánto esperar por una respuesta antes de avisar que está tardando (agente durable = lento). */
const WAIT_TIMEOUT_MS = 60_000;

/**
 * 🔴 **Las claves de storage van scoped por `clienteId` (el tenant autenticado, `MeResponse.
 * cliente_id`) — hallazgo en device 2026-07-23.** Antes, `CLAVE_SESSION` era una clave GLOBAL: un
 * segundo login en el MISMO device (otro tenant) hidrataba el `sessionId` — y por lo tanto el
 * historial completo — de la sesión anterior, ajena. El `session_id` que viaja al servidor
 * (`api.sendChat`/`getReply`) NO cambia de forma por esto — sigue siendo el mismo opaco que siempre
 * fue; sólo cambia bajo qué clave se lo busca/guarda LOCALMENTE. `clienteId` vacío (sesión aún no
 * resuelta) degrada a NO persistir — ningún fallback a una clave compartida.
 */
function claveSession(clienteId: string): string {
  return `${PREFIJO_SESSION}:${clienteId}`;
}

function claveMensajes(clienteId: string, sessionId: string): string {
  return `${PREFIJO_MENSAJES}:${clienteId}:${sessionId}`;
}

/** Lee (o crea) el `session_id` activo PARA ESTE `clienteId`. Best-effort: si `AlmacenClave` falla,
 * degrada a una sesión nueva en memoria, sin guardarla: pisaría la que tiene el historial. */
export async function leerOCrearSessionId(clienteId: string): Promise<string> {
  if (clienteId === '') return generarId(); // sin identidad todavía -- efímero, nunca compartido.
  try {
    const clave = claveSession(clienteId);
    const existente = await almacenClave.leer(clave, { avisarFalla: true });
    if (existente) return existente;
    const creado = generarId();
    await almacenClave.guardar(clave, creado);
    return creado;
  } catch {
    return generarId();
  }
}

/** Historial guardado de esta sesión. `null`: no se pudo leer, y entonces nadie lo pisa. Un JSON corrupto no
 * tiene arreglo y cuenta como vacío. Nunca rechaza. */
async function leerMensajesPersistidos(clienteId: string, sessionId: string): Promise<ChatMessage[] | null> {
  let raw: string | null;
  try {
    raw = await almacenClave.leer(claveMensajes(clienteId, sessionId), { avisarFalla: true });
  } catch {
    return null;
  }
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ChatMessage[]) : [];
  } catch {
    return [];
  }
}

function persistirMensajes(clienteId: string, sessionId: string, messages: ChatMessage[]): void {
  if (clienteId === '') return; // sin identidad resuelta todavía -- nunca a una clave compartida.
  const clave = claveMensajes(clienteId, sessionId);
  const lista = conEstadoDeEnvio(messages);
  void escribirEnCola(clave, async () => {
    if (!sinLeer.has(clave)) return lista;
    const guardados = await leerMensajesPersistidos(clienteId, sessionId);
    return guardados && conEstadoDeEnvio(sumarAlHistorial(guardados, lista));
  });
}

/**
 * Historiales que alguna vez no se pudieron leer al abrir: esa pantalla no los tiene, así que lo que guarda se les
 * suma. No se saca al reabrir: la pantalla anterior todavía puede guardar (una foto que termina de subir).
 */
const sinLeer = new Set<string>();

/**
 * En el orden guardado; una tarjeta conserva si ya se respondió. Sin historial la pantalla pide todas las respuestas
 * desde el principio: las anteriores al cursor guardado ya estuvieron, y las que faltan salieron por el tope.
 */
function sumarAlHistorial(guardados: ChatMessage[], nuevos: ChatMessage[]): ChatMessage[] {
  const porId = new Map(nuevos.map((m) => [m.id, m]));
  const juntos = guardados.map((m) => ({ ...porId.get(m.id), ...m }));
  const ids = new Set(guardados.map((m) => m.id));
  const cursor = hidratarEstado('', guardados).nextId;
  const esNuevo = (m: ChatMessage) => {
    const respuesta = hidratarEstado('', [m]).nextId; // 0 si no es una respuesta del servidor
    return !ids.has(m.id) && (respuesta === 0 || respuesta > cursor);
  };
  return [...juntos, ...nuevos.filter(esNuevo)].slice(-MAX_MENSAJES_HISTORIAL);
}

/**
 * Envíos que fallaron, a nivel de módulo: el que falla con el chat ya cerrado (o reabierto) lo tiene que ver la
 * pantalla nueva, que no comparte memoria con la que mandó.
 */
const enviosFallidos = new Map<string, boolean>(); // id -> noLlego: el servidor seguro no lo aceptó
/** Envíos de este proceso: `false` mientras salen, `true` cuando ya se sabe cómo terminaron. */
const enviosResueltos = new Map<string, boolean>();

/**
 * Lo que se guarda lleva lo que se sabe de cada envío, aunque la lista se haya armado antes de saberlo. Lo que
 * sale queda `sinAcuse` en disco: si la app se cierra ahí, al volver no se lo da por recibido.
 */
function conEstadoDeEnvio(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) => {
    const noLlego = enviosFallidos.get(m.id);
    const marcado = noLlego === undefined ? m : marcarNoEnviado([m], m.id, noLlego)[0]!;
    const resuelto = enviosResueltos.get(m.id);
    if (resuelto === undefined) return marcado;
    return resuelto ? quitarAcuse(marcado) : { ...marcado, sinAcuse: true as const };
  });
}

/** Lo guardado se toca de a uno por clave: nadie escribe entre una lectura y su escritura. */
const colas = new Map<string, Promise<void>>();
function enCola(clave: string, tarea: () => Promise<void>): Promise<void> {
  const siguiente = (colas.get(clave) ?? Promise.resolve()).then(tarea).catch(() => {});
  colas.set(clave, siguiente);
  return siguiente;
}

/** Única escritura de mensajes: lo que decida `lista` se guarda sin nadie en el medio. Con `null` no se escribe. */
function escribirEnCola(clave: string, lista: () => ChatMessage[] | null | Promise<ChatMessage[] | null>): Promise<void> {
  return enCola(clave, async () => {
    const mensajes = await lista();
    if (mensajes) await almacenClave.guardar(clave, JSON.stringify(mensajes));
  });
}

/** Marca en lo guardado, sin escribir la lista de memoria: pisaría lo que mandó un chat reabierto. */
async function guardarNoEnviado(clienteId: string, sessionId: string, mensajeId: string): Promise<void> {
  if (clienteId === '') return;
  const clave = claveMensajes(clienteId, sessionId);
  await escribirEnCola(clave, async () => {
    const guardados = await leerMensajesPersistidos(clienteId, sessionId);
    return guardados?.length ? conEstadoDeEnvio(marcarNoEnviado(guardados, mensajeId, enviosFallidos.get(mensajeId))) : null;
  });
}

/** El servidor aceptó: se quita `sinAcuse` de lo guardado, esté o no el chat que lo mandó. */
async function guardarAcuse(clienteId: string, sessionId: string): Promise<void> {
  if (clienteId === '') return;
  const clave = claveMensajes(clienteId, sessionId);
  await escribirEnCola(clave, async () => {
    const guardados = await leerMensajesPersistidos(clienteId, sessionId);
    return guardados?.length ? conEstadoDeEnvio(guardados) : null;
  });
}

export interface SendOptions {
  kind?: ChatMessageKind;
  /** El confirm/cancel del gate de confirmación genérico (ver `mapearGate`, `@copiloto/core/chat`) —
   * viaja tal cual a `ChatRequest.payload`. `null`/ausente en cualquier otro turno. */
  payload?: Record<string, unknown> | null;
  /** BL-D4 — texto a mostrar en la burbuja optimista del usuario cuando difiere del `text` que se
   * manda al backend. Lo usa el gate confirmar/cancelar (`kind:'callback'`): el backend espera el
   * `value` crudo del choice elegido (`confirm:<turn>:<step>`), pero el usuario nunca escribió eso —
   * tocó un botón con un label ("Confirmar"/"Cancelar", `gate.confirmLabel`/`gate.cancelLabel`). Sin
   * este campo, la burbuja pintaba el `value` técnico tal cual. Ausente: se usa `text` como siempre. */
  displayText?: string;
  /** H-A4-9 — id del `ChatMessage` HITL que esta respuesta resuelve (`mensaje.id` de la card en
   * `ListaMensajes`). Presente en el confirm/cancel del gate: además de mandar la respuesta, marca
   * ESE mensaje `hitlRespondido` (atómico, ver `reducirChat`) para que quede deshabilitado aun
   * después de un reload. Ausente en cualquier otro `send` (texto libre, voz, foto). */
  hitlMessageId?: string;
  porVoz?: { duracionSeg: number };
  /** Las tarjetas que estaban en pantalla al empezar a grabar. */
  vista?: readonly string[] | null;
}

/** Cuánto se espera a que la lista monte una tarjeta a la que se acaba de desplazar. */
const ESPERA_AL_DESPLAZAR_MS = 400;

export interface UseChatResult {
  /** El botón de una pregunta de la app («¿Cuál guardo?»). */
  responderPregunta: (mensajeId: string, tarjetaId: string) => void;
  /** `null` mientras la sesión/historial todavía no terminaron de hidratarse desde `AlmacenClave`
   * (async — ver docstring del módulo). La vista deshabilita el composer mientras tanto. */
  estado: EstadoChat | null;
  send: (text: string, opts?: SendOptions) => Promise<void>;
  /** Sube un dictado corto (`useVozComando`) para transcribir y despachar -- ver el docstring de
   * `enviarAudio` más abajo. `duracionSeg` (BL-J7 H-A3-7) alimenta el chip «Por voz · m:ss». */
  enviarAudio: (audio: ArchivoSubida, duracionSeg: number) => Promise<void>;
  /** Sube una foto de ticket (`useCapturaFoto`) para OCR y despachar -- ver el docstring de
   * `enviarFoto` más abajo. */
  enviarFoto: (foto: ArchivoSubida) => Promise<void>;
  /** K-11 / BL-J8 Parte 1 — marca la card `requiere_conexion` de `mensajeId` como descartada
   * («Ahora no» en `useConexionRequerida.ts`) y persiste el cambio. Síncrono y sin red, a diferencia
   * de `send`/`enviarAudio`/`enviarFoto`: no hay ciclo de envío, sólo una transición de estado sobre
   * un mensaje ya existente. */
  descartarConexion: (mensajeId: string) => void;
  /** GUARDM parte 2 — marca el campo terminal (`gastoResuelto`/`ingresoResuelto`/`clienteResuelto`/
   * `facturaResuelta`/`presupuestoResuelto`) de `mensajeId` y persiste, mismo mecanismo síncrono y sin
   * red que `descartarConexion` (patrón B: la marca vive DENTRO del mensaje, no en una clave
   * `AsyncStorage` aparte). Genérico entre las 5 cards porque todas necesitan exactamente lo mismo:
   * pisar un campo del mensaje ya existente sin tocar el resto del estado. La transición vive en
   * `reducirChat` (evento `tarjeta_resuelta`) — este hook sólo dispara el evento y persiste, mismo
   * criterio que el resto de las acciones del módulo. */
  marcarCardResuelta: (mensajeId: string, patch: PatchTarjeta) => void;
}

/**
 * Best-effort: borra el archivo (audio O foto) del filesystem tras usarlo. Nunca lanza -- un fallo
 * acá (permiso, archivo ya borrado, plataforma sin `deleteAsync`) no puede tumbar el envío que ya
 * terminó. `datos` es OPACO al core (`ArchivoSubida`, ver `packages/core/src/api/http.ts`): sólo el
 * adaptador nativo sabe que en esta plataforma es una URI de archivo (string) -- de ahí el guard de
 * tipo antes de intentar borrar. Genérico desde que `enviarFoto` lo sumó como segundo consumidor --
 * el nombre viejo (`borrarAudioLocal`) ya era una mentira parcial antes de renombrarlo.
 */
async function borrarArchivoLocal(archivo: ArchivoSubida): Promise<void> {
  if (typeof archivo.datos !== 'string') return;
  try {
    await deleteAsync(archivo.datos, { idempotent: true });
  } catch {
    // Best-effort: no hay ningún camino de negocio que dependa de que esto salga bien -- ver el
    // docstring de `enviarAudio`/`enviarFoto` sobre CERO retención y por qué el borrado es "mejor
    // esfuerzo", no una condición de éxito del envío.
  }
}

/**
 * `clienteId` — `MeResponse.cliente_id` del tenant autenticado (`useSession().me`), NO el "selector de
 * cliente activo" del docstring de arriba (ese es otro eje, todavía inexistente). Scopea DÓNDE se
 * persiste el chat, no QUÉ cliente-del-emprendedor está seleccionado.
 */
export function useChat(clienteId: string, mostrarTarjeta?: (mensajeId: string) => void): UseChatResult {
  const [estado, setEstado] = useState<EstadoChat | null>(null);
  // Espejo síncrono de `estado` para que los callbacks de polling/envío (estables vía `useCallback`)
  // siempre lean el valor más reciente sin encadenar todo a las dependencias de React.
  const estadoRef = useRef<EstadoChat | null>(null);
  const montadoRef = useRef(true);

  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const waitTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollingRef = useRef(false);

  const mostrarRef = useRef(mostrarTarjeta);
  mostrarRef.current = mostrarTarjeta;
  // `send` se define más abajo y lo necesita quien contesta una tarjeta de confirmar.
  const enviarRef = useRef<(text: string, opts?: SendOptions) => Promise<void>>(async () => {});

  useEffect(() => {
    anotarEnPantalla(tarjetasAbiertas(estado?.messages ?? []).map((t) => t.id));
  }, [estado?.messages]);

  const actualizarEstado = useCallback((next: EstadoChat) => {
    estadoRef.current = next;
    // La conversación activa la publica sólo el chat montado: un envío que termina tarde no la repone.
    if (!montadoRef.current) return;
    // SM-P19 B: los guardados de las funciones (gasto, cobro, factura, presupuesto, cliente) mandan este
    // `session_id` para que su actividad aparezca como turno en ESTE hilo. Cubre hidratación y rotación.
    fijarSessionIdActividad(next.sessionId);
    setEstado(next);
  }, []);

  const detenerPolling = useCallback(() => {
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
      detenerPolling();
    };
  }, [detenerPolling]);

  const poll = useCallback(async () => {
    const actual = estadoRef.current;
    if (!actual) return;
    // Lo que no salió (quizá desde una apertura anterior) se marca antes de decidir qué se espera.
    const fallidos = actual.messages.filter((m) => !m.noEnviado && enviosFallidos.has(m.id));
    if (fallidos.length > 0) {
      // Si alguno quedó en duda, el aviso de abajo no invita a repetir.
      const motivo = fallidos.some((m) => !enviosFallidos.get(m.id)) ? ('sin_confirmar' as const) : undefined;
      const marcado = fallidos.reduce(
        (e, m) => reducirChat(e, { tipo: 'envio_fallo', motivo, mensajeId: m.id, noLlego: enviosFallidos.get(m.id) }),
        actual,
      );
      actualizarEstado(marcado);
      if (!quedaRespuestaPendiente(marcado.messages, Date.now())) {
        detenerPolling();
        return;
      }
    }
    // Lo aceptado después de reabrir el chat: la marca también se va de la pantalla.
    const conMarca = estadoRef.current ?? actual;
    if (conMarca.messages.some((m) => m.sinAcuse && enviosResueltos.get(m.id))) {
      actualizarEstado({ ...conMarca, messages: conEstadoDeEnvio(conMarca.messages) });
    }
    if (pollingRef.current) return;
    pollingRef.current = true;
    try {
      // Sólo se espera del lado del servidor si HAY una respuesta en camino. La hidratación y el regreso
      // a primer plano, que son lecturas de «ponerse al día», siguen siendo inmediatos.
      const esperando = pollTimerRef.current !== null;
      const response = await api.getReply(actual.sessionId, actual.nextId, esperando ? LONG_POLL_WAIT_S : 0);
      // Se RELEE el estado después del `await` en vez de reusar la foto de antes: entre la request y
      // su respuesta pueden haber pasado cosas (un timeout marcando `timeout`, un envío nuevo
      // marcando `sending`) — derivar de la foto vieja las pisaría.
      const base = estadoRef.current ?? actual;
      // Con el chat cerrado u otra sesión, esta respuesta ya no es de esta pantalla.
      if (!montadoRef.current || base.sessionId !== actual.sessionId) return;
      const ahora = Date.now();
      const next = reducirChat(base, {
        tipo: 'respuestas_recibidas',
        replies: response.replies,
        nextId: response.next_id,
        ahora,
      });
      if (!quedaRespuestaPendiente(next.messages, ahora)) detenerPolling();
      // Se guarda sólo si llegó algo: guardar en vacío borraría la marca `noEnviado` de lo guardado.
      if (next.messages !== base.messages) persistirMensajes(clienteId, next.sessionId, next.messages);
      actualizarEstado(next);
    } catch {
      // Error transitorio de red/servidor: el intervalo sigue reintentando. No hay un momento en que
      // se deje de reintentar: tras el timeout el ritmo baja, pero nunca se abandona.
    } finally {
      pollingRef.current = false;
    }
  }, [actualizarEstado, detenerPolling, clienteId]);

  const iniciarEsperaDeRespuesta = useCallback(() => {
    // Un envío que termina con el chat cerrado no deja un intervalo que nadie corta: al volver, la
    // hidratación pide la respuesta. Y con dos envíos solapados, queda un solo intervalo.
    if (!montadoRef.current) return;
    detenerPolling();
    pollTimerRef.current = setInterval(() => {
      void poll();
    }, POLL_INTERVAL_MS);

    // 🔴 A los 60s NO se abandona: se BAJA EL RITMO. El backend ES durable (Temporal, ver
    // `conversacion-permanente-continue-as-new` en la memoria del proyecto) — el único que se podría
    // rendir es el cliente, y un cliente que deja de preguntar pierde una respuesta que ya existe en
    // el servidor. El intervalo lento existe para que esperar 20 minutos no cueste 800 requests.
    waitTimeoutRef.current = setTimeout(() => {
      const actual = estadoRef.current;
      if (actual) actualizarEstado(reducirChat(actual, { tipo: 'tiempo_agotado' }));

      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
      pollTimerRef.current = setInterval(() => {
        void poll();
      }, POLL_INTERVAL_LENTO_MS);
    }, WAIT_TIMEOUT_MS);

    void poll(); // primer intento inmediato — no esperar un intervalo completo para el 1er check.
  }, [poll, actualizarEstado, detenerPolling]);

  /** Un envío que falló cortó la espera al empezar: si falta la respuesta de otro, se retoma. */
  const retomarEspera = useCallback(() => {
    const actual = estadoRef.current;
    if (actual && quedaRespuestaPendiente(actual.messages, Date.now())) iniciarEsperaDeRespuesta();
  }, [iniciarEsperaDeRespuesta]);

  // Hidratación: resuelve sessionId + historial persistido (ASYNC — AsyncStorage), siembra el reducer
  // con `hidratarEstado`, y consulta para traer cualquier respuesta que haya llegado mientras
  // la app estaba cerrada (durabilidad real: la app en background no pierde respuestas que ya
  // llegaron server-side). Re-corre si `clienteId` cambia (cambio de tenant en un árbol que sigue
  // montado) — vuelve a hidratar contra las claves del tenant nuevo, nunca deja las del anterior.
  useEffect(() => {
    detenerPolling(); // una espera de la cuenta anterior no sigue con la nueva.
    let vigente = true; // la carga de una cuenta que ya no es la de la pantalla no la pisa.
    void (async () => {
      const sessionId = await leerOCrearSessionId(clienteId);
      await colas.get(claveMensajes(clienteId, sessionId)); // lo que un chat anterior dejó a medio guardar
      const persistidos = await leerMensajesPersistidos(clienteId, sessionId);
      if (!montadoRef.current || !vigente) return;
      const clave = claveMensajes(clienteId, sessionId);
      if (!persistidos) sinLeer.add(clave);
      // H-A4-9 — migra historial viejo (sin `hitlRespondido`, o con el token legacy pre-#624) ANTES
      // de sembrar el reducer: ver el docstring de `sanitizarHitlRespondido`.
      const hidratado = hidratarEstado(sessionId, sanitizarHitlRespondido(persistidos ?? []));
      // Si quedó una pregunta sin contestar, se la espera como recién enviada.
      if (quedaRespuestaPendiente(hidratado.messages, Date.now())) {
        actualizarEstado(reducirChat(hidratado, { tipo: 'envio_ok' }));
        iniciarEsperaDeRespuesta();
      } else {
        actualizarEstado(hidratado);
        void poll();
      }
    })();
    return () => {
      vigente = false;
    };
    // render de `clienteId` reiniciaría el timer de espera en curso, y no cambia entre renders de la
    // MISMA sesión (sólo cuando cambia `clienteId`, que sí está en las deps).
  }, [clienteId]);

  // Al volver a primer plano, preguntar YA. Android congela los timers de una app en background:
  // volver tras 10 minutos significaría esperar hasta un intervalo entero más para ver una respuesta
  // que ya está en el servidor desde hace rato.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (siguiente) => {
      if (siguiente !== 'active') return;
      const actual = estadoRef.current;
      if (actual && pollTimerRef.current !== null) void poll();
    });
    return () => sub.remove();
  }, [poll]);

  // SM-P19 B (device 2026-11-07): un guardado en una función deja el turno `actividad_registrada` en el servidor,
  // pero este polling sólo corre mientras se espera la respuesta de un mensaje ENVIADO — sin esto el turno
  // aparecía recién al reiniciar la app. Al disparar un guardado se consulta `/reply` dos veces (el backend
  // inserta el turno después de guardar): una lectura inmediata no lo vería.
  useEffect(() => {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const cancelar = alGuardarActividad(() => {
      for (const ms of [1500, 4000]) {
        const t = setTimeout(() => {
          timers.delete(t);
          void poll();
        }, ms);
        timers.add(t);
      }
    });
    return () => {
      cancelar();
      timers.forEach(clearTimeout);
    };
  }, [poll]);

  const marcarCardResuelta = useCallback(
    (mensajeId: string, patch: PatchTarjeta) => {
      const actual = estadoRef.current;
      if (!actual) return;
      const siguiente = reducirChat(actual, { tipo: 'tarjeta_resuelta', mensajeId, patch });
      persistirMensajes(clienteId, siguiente.sessionId, siguiente.messages);
      actualizarEstado(siguiente);
    },
    [actualizarEstado, clienteId],
  );

  /** La burbuja de algo que se contestó sin salir de la app. */
  const agregarLocal = useCallback(
    (mensaje: Pick<ChatMessage, 'text' | 'porVoz' | 'nota'>): string => {
      const actual = estadoRef.current;
      if (!actual) return '';
      const id = `user-${generarId()}`;
      const siguiente = reducirChat(actual, {
        tipo: 'mensaje_usuario_agregado',
        mensaje: { id, role: 'user', creadoEn: Date.now(), soloLocal: true, ...mensaje },
      });
      persistirMensajes(clienteId, siguiente.sessionId, siguiente.messages);
      actualizarEstado(siguiente);
      return id;
    },
    [actualizarEstado, clienteId],
  );

  /** Hace con la tarjeta lo que hace su botón. Lo que no se pudo se dice bajo la burbuja. */
  const aplicar = useCallback(
    async (tarjetaId: string, que: 'si' | 'no', burbujaId: string | null, dicho?: SendOptions & { text: string }) => {
      const card = estadoRef.current?.messages.find((m) => m.id === tarjetaId);
      if (!card) return;
      const anotar = (texto: string, id = burbujaId) => {
        if (id != null) marcarCardResuelta(id, { nota: { texto } });
        else agregarLocal({ text: dicho!.text, porVoz: dicho!.porVoz, nota: { texto } });
      };
      const gate = mapearGate(card);
      if (gate) {
        if (estadoRef.current?.sendStatus === 'sending') {
          anotar('Todavía se está mandando otra cosa. Probá de nuevo.');
          return;
        }
        const value = que === 'si' ? gate.confirmValue : gate.cancelValue;
        const label = que === 'si' ? gate.confirmLabel : gate.cancelLabel;
        await enviarRef.current(value, {
          kind: 'callback',
          displayText: dicho?.text ?? label,
          porVoz: dicho?.porVoz,
          hitlMessageId: tarjetaId,
        });
        return;
      }
      const id = burbujaId ?? agregarLocal({ text: dicho!.text, porVoz: dicho!.porVoz });
      let tarjeta = tarjetaMontada(tarjetaId);
      if (!tarjeta) {
        mostrarRef.current?.(tarjetaId);
        await new Promise((listo) => setTimeout(listo, ESPERA_AL_DESPLAZAR_MS));
        tarjeta = tarjetaMontada(tarjetaId);
      }
      if (!tarjeta) {
        anotar(que === 'si' ? 'No se guardó: tocá Guardar en la tarjeta.' : 'No la descarté: tocá Cancelar en la tarjeta.', id);
        return;
      }
      if (que === 'no') {
        tarjeta.descartar();
        return;
      }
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
      const actual = estadoRef.current;
      const que = actual?.messages.find((m) => m.id === mensajeId)?.nota?.que;
      // El primer toque se lleva la pregunta: el segundo ya no la encuentra.
      if (!actual || !que || !tarjetasAbiertas(actual.messages).some((t) => t.id === tarjetaId)) return;
      marcarCardResuelta(mensajeId, { nota: undefined });
      void aplicar(tarjetaId, que, mensajeId);
    },
    [aplicar, marcarCardResuelta],
  );

  /** `true`: el mensaje contestaba una tarjeta y no sale de la app. */
  const contestar = useCallback(
    (texto: string, opts: SendOptions | undefined): boolean => {
      const vista = opts?.vista !== undefined ? opts.vista : vistaAlEmpezar();
      terminarEntrada();
      const actual = estadoRef.current;
      if (!actual) return false;
      const d = decidirRespuesta({ texto, mensajes: actual.messages, vistaAlEmpezar: vista, ahora: Date.now() });
      if (d.accion === 'servidor') return false;
      const porVoz = opts?.porVoz;
      if (d.accion === 'disparar') void aplicar(d.id, d.que, null, { text: texto, porVoz });
      else if (d.accion === 'solo_boton') agregarLocal({ text: texto, porVoz, nota: { texto: d.aviso } });
      else agregarLocal({ text: texto, porVoz, nota: { texto: d.pregunta, que: d.que, opciones: d.opciones } });
      return true;
    },
    [agregarLocal, aplicar],
  );

  const send = useCallback(
    async (text: string, opts?: SendOptions) => {
      const trimmed = text.trim();
      const actual = estadoRef.current;
      if (!trimmed || !actual) return;

      // SM-D5 (#1007) — una card HITL se responde UNA vez. La marca `hitlRespondido` se aplica en la
      // misma transición que agrega la burbuja y `estadoRef` se actualiza en el acto, así que un segundo
      // toque en el mismo frame (antes de que React repinte la card como `Recibo`) llega acá YA con la
      // card marcada: se descarta. Sin esto el segundo callback se mandaba tal cual — un `confirm` repetido
      // sobre un turno ya resuelto. La guarda vive en el estado y no en el botón: vale para cualquier vía.
      if (opts?.hitlMessageId) {
        // Con otro envío saliendo (un audio todavía no tiene burbuja) no se sabe si la card sigue viva.
        if (actual.sendStatus === 'sending') return;
        const card = sanitizarHitlRespondido(actual.messages).find((m) => m.id === opts.hitlMessageId);
        if (card?.hitlRespondido) return;
      }

      // Contestar una tarjeta abierta es tocar su botón: no sale de la app (#523).
      const contestacion = (opts?.kind ?? 'text') === 'text' && !opts?.hitlMessageId && opts?.displayText == null;
      if (contestacion && contestar(trimmed, opts)) return;
      const tarjetas = contestacion
        ? tarjetasParaEnviar(
            tarjetasAbiertas(actual.messages).map((t) => ({ ...t, data: { ...t.data, ...borradorDe(t.id) } })),
          )
        : undefined;

      detenerPolling();

      // BL-D4: `opts.displayText` es lo que el usuario vio y "eligió" (p. ej. "Cancelar") — se pinta
      // en su burbuja. `trimmed` sigue siendo lo que se manda al backend (`cancel:<turn>:<step>`).
      const mensajeUsuario: ChatMessage = {
        id: `user-${generarId()}`,
        role: 'user',
        text: opts?.displayText ?? trimmed,
        creadoEn: Date.now(),
        ...(opts?.porVoz ? { porVoz: opts.porVoz } : {}),
        ...(opts?.displayText == null && !opts?.hitlMessageId && !opts?.porVoz ? { escrito: true as const } : {}),
      };
      // Dos eventos separados: agregar el mensaje NO toca `sendStatus` — ese cambio es explícito vía
      // `envio_iniciado`, así el mensaje aparece OPTIMISTA (antes de que la red responda).
      // H-A4-9 — `opts.hitlMessageId` viaja como `hitlRespondido` del evento: el reducer marca la
      // card HITL respondida en la MISMA transición que agrega esta burbuja.
      let siguiente = reducirChat(actual, {
        tipo: 'mensaje_usuario_agregado',
        mensaje: mensajeUsuario,
        hitlRespondido: opts?.hitlMessageId
          ? { mensajeId: opts.hitlMessageId, value: trimmed, label: mensajeUsuario.text }
          : undefined,
      });
      siguiente = reducirChat(siguiente, { tipo: 'envio_iniciado' });
      // SM-H7 — la respuesta a una card se persiste recién cuando el servidor la acepta: si la app muere
      // antes, al volver la card sigue activa en vez de decir «Confirmado» sin que haya salido nada.
      enviosResueltos.set(mensajeUsuario.id, false);
      if (!opts?.hitlMessageId) persistirMensajes(clienteId, siguiente.sessionId, siguiente.messages);
      actualizarEstado(siguiente);

      try {
        await api.sendChat({
          session_id: siguiente.sessionId,
          text: trimmed,
          kind: opts?.kind ?? 'text',
          payload: opts?.payload ?? null,
          ...(tarjetas ? { tarjetas } : {}),
        });
      } catch (e) {
        const noLlego = noLlegoAlServidor(e);
        if (!opts?.hitlMessageId) {
          enviosResueltos.set(mensajeUsuario.id, true);
          enviosFallidos.set(mensajeUsuario.id, noLlego);
          void guardarNoEnviado(clienteId, siguiente.sessionId, mensajeUsuario.id);
        }
        const conError = estadoRef.current ?? siguiente;
        // `motivoDeEnvio` distingue sesión vencida (401) de un fallo genérico de servidor/red — un
        // solo mensaje para todo mandaría a diagnosticar lo que no es (ver `motivoFallo.ts`).
        actualizarEstado(
          reducirChat(conError, {
            tipo: 'envio_fallo',
            motivo: motivoDeEnvio(e),
            mensajeId: opts?.hitlMessageId ? undefined : mensajeUsuario.id,
            noLlego,
            revertirHitl: opts?.hitlMessageId
              ? { mensajeId: opts.hitlMessageId, respuestaId: mensajeUsuario.id }
              : undefined,
          }),
        );
        retomarEspera();
        return;
      }

      const enviado = estadoRef.current ?? siguiente;
      enviosResueltos.set(mensajeUsuario.id, true);
      if (opts?.hitlMessageId) persistirMensajes(clienteId, enviado.sessionId, enviado.messages);
      else void guardarAcuse(clienteId, siguiente.sessionId);
      actualizarEstado(reducirChat(enviado, { tipo: 'envio_ok' }));
      iniciarEsperaDeRespuesta();
    },
    [detenerPolling, actualizarEstado, iniciarEsperaDeRespuesta, retomarEspera, contestar, clienteId],
  );
  enviarRef.current = send;

  /**
   * VOZ-COMANDO. El usuario habla, el servidor transcribe y el copiloto responde.
   *
   * 🔴 A diferencia de `send`, acá NO hay mensaje optimista: hasta que el servidor no devuelve el
   * transcript, no sabemos qué dijo el usuario. Un placeholder ("🎤 audio…") reemplazado después
   * mostraría, por un instante, algo que el usuario nunca dijo. El mensaje aparece cuando existe la
   * palabra real, no antes -- mismo criterio que documed.
   *
   * 🔴 **CERO retención (D6): el archivo se borra del filesystem SIEMPRE que `sendAudio` termina**,
   * haya salido bien o mal -- por eso el `try/finally` envuelve sólo esa llamada, no el resto de la
   * función. Tiene que seguir existiendo mientras `uploadAsync` (`adapters/http.native.ts`) lo está
   * leyendo del disco; borrarlo antes rompería la subida, borrarlo nunca dejaría un archivo huérfano
   * en la caché de `expo-audio` por cada dictado.
   */
  const enviarAudio = useCallback(
    async (audio: ArchivoSubida, duracionSeg: number) => {
      const actual = estadoRef.current;
      if (!actual) return;

      const vista = vistaAlEmpezar();
      terminarEntrada();
      // Con una tarjeta abierta primero se transcribe: puede ser un «sí», que no sale de la app.
      const hayTarjetas = tarjetasAbiertas(actual.messages).length > 0;
      detenerPolling();
      actualizarEstado(reducirChat(actual, { tipo: 'envio_iniciado' }));

      let transcript: string;
      try {
        try {
          // `cliente_id` se manda SIEMPRE, aunque venga vacío -- ver el docstring del módulo.
          const respuesta = hayTarjetas
            ? { transcript: (await transcribir(audio)).transcript }
            : await api.sendAudio(actual.sessionId, audio, '');
          transcript = respuesta.transcript.trim();
        } finally {
          await borrarArchivoLocal(audio);
        }
      } catch (e) {
        const conError = estadoRef.current ?? actual;
        actualizarEstado(reducirChat(conError, { tipo: 'envio_fallo', motivo: motivoDeError(e) }));
        retomarEspera();
        return;
      }

      if (transcript === '') {
        // El servidor respondió OK y el STT no entendió nada. El envío FUNCIONÓ: decirle "no
        // pudimos enviar" mandaría a revisar la conexión cuando lo que hay que repetir es el audio.
        // No se agrega un mensaje vacío ni se espera una respuesta que no viene.
        const vacio = estadoRef.current ?? actual;
        actualizarEstado(reducirChat(vacio, { tipo: 'envio_fallo', motivo: 'audio_no_entendido' }));
        retomarEspera();
        return;
      }

      if (hayTarjetas) {
        const transcripto = estadoRef.current ?? actual;
        actualizarEstado(reducirChat(transcripto, { tipo: 'envio_descartado', ahora: Date.now() }));
        retomarEspera();
        await enviarRef.current(transcript, { kind: 'text', porVoz: { duracionSeg }, vista });
        return;
      }

      const mensajeUsuario: ChatMessage = {
        id: `user-${generarId()}`,
        role: 'user',
        text: transcript,
        creadoEn: Date.now(),
        porVoz: { duracionSeg },
      };
      const base = estadoRef.current ?? actual;
      let siguiente = reducirChat(base, { tipo: 'mensaje_usuario_agregado', mensaje: mensajeUsuario });
      siguiente = reducirChat(siguiente, { tipo: 'envio_ok' });
      persistirMensajes(clienteId, siguiente.sessionId, siguiente.messages);
      actualizarEstado(siguiente);

      iniciarEsperaDeRespuesta();
    },
    [detenerPolling, actualizarEstado, iniciarEsperaDeRespuesta, retomarEspera, clienteId],
  );

  /**
   * FOTO DE TICKET (Gastos Fase 2, OCR). El usuario elige/saca una foto, el servidor la lee con
   * `gpt-4o` y arma el `gasto_propuesto` -- ver `contrato_..._POST-chat-foto-gastos-fase2.md`.
   *
   * 🔴 A diferencia de `enviarAudio`, acá NUNCA hay transcript que mostrar como mensaje del usuario
   * -- `SendFotoResponse` no lo trae (a propósito, ver su docstring en `packages/core`): la respuesta
   * de negocio es la card `gasto_propuesto` que llega por `/reply`, no un texto. El mensaje optimista
   * (`'📷 Foto del ticket enviada'`) se agrega recién cuando el upload YA confirmó `accepted`, mismo
   * criterio que `enviarAudio` esperando el transcript real: nunca mostrar algo antes de saber que
   * pasó de verdad.
   *
   * 🔴 **CERO retención**: mismo `try/finally` que `enviarAudio` alrededor de la llamada de red --
   * `borrarArchivoLocal` corre haya salido bien o mal.
   */
  const enviarFoto = useCallback(
    async (foto: ArchivoSubida) => {
      const actual = estadoRef.current;
      if (!actual) return;

      detenerPolling();
      actualizarEstado(reducirChat(actual, { tipo: 'envio_iniciado' }));

      try {
        try {
          // `cliente_id` vacío, mismo criterio que `enviarAudio`: es el "cliente del emprendedor"
          // opcional (ver docstring del módulo), no el tenant -- el chat general no tiene selector.
          await api.sendFoto(actual.sessionId, foto, '');
        } finally {
          await borrarArchivoLocal(foto);
        }
      } catch (e) {
        const conError = estadoRef.current ?? actual;
        actualizarEstado(reducirChat(conError, { tipo: 'envio_fallo', motivo: motivoDeError(e, 'foto') }));
        retomarEspera();
        return;
      }

      const mensajeUsuario: ChatMessage = {
        id: `user-${generarId()}`,
        role: 'user',
        text: '📷 Foto del ticket enviada',
        esFoto: true,
        creadoEn: Date.now(),
      };
      const base = estadoRef.current ?? actual;
      let siguiente = reducirChat(base, { tipo: 'mensaje_usuario_agregado', mensaje: mensajeUsuario });
      siguiente = reducirChat(siguiente, { tipo: 'envio_ok' });
      persistirMensajes(clienteId, siguiente.sessionId, siguiente.messages);
      actualizarEstado(siguiente);

      iniciarEsperaDeRespuesta();
    },
    [detenerPolling, actualizarEstado, iniciarEsperaDeRespuesta, retomarEspera, clienteId],
  );

  /**
   * K-11 / BL-J8 Parte 1 — «Ahora no» del sheet de conexión. Sin red, sin ciclo `envio_*`: sólo
   * marca `conexionDescartada` en el mensaje existente y persiste, mismo patrón B que
   * `hitlRespondido` (la marca vive DENTRO del mensaje, sin la fuga de una clave separada).
   */
  const descartarConexion = useCallback(
    (mensajeId: string) => {
      const actual = estadoRef.current;
      if (!actual) return;
      const siguiente = reducirChat(actual, { tipo: 'conexion_descartada', mensajeId });
      persistirMensajes(clienteId, siguiente.sessionId, siguiente.messages);
      actualizarEstado(siguiente);
    },
    [actualizarEstado, clienteId],
  );

  return { estado, send, enviarAudio, enviarFoto, descartarConexion, marcarCardResuelta, responderPregunta };
}
