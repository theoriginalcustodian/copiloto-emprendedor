import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';

import {
  avisosDeEnvio,
  bloqueoDeCorreccion,
  idOriginal,
  nombreDeTarjeta,
  sanitizarHitlRespondido,
  tarjetasAbiertas,
  type PatchTarjeta,
  type AvisoDeEnvio,
  idMensajeSinConfirmar,
  leerClientePropuesto,
  leerFacturaPropuesta,
  leerGastoPropuesto,
  leerIngresoPropuesto,
  leerPresupuestoPropuesto,
  leerRecibo,
  leerSugerenciaArmarFactura,
  separadoresDeDia,
} from '@copiloto/core';

import { Button, Recibo } from '../../design-system';
import type { ReplyCard } from '../../lib/api';
import { Marca } from '../../design-system/Marca';
import { Bubble } from './Bubble';
import { ChipArmarFactura } from './ChipArmarFactura';
import { DisambiguationChips } from './DisambiguationChips';
import { RodilloEjemplos } from './RodilloEjemplos';
import { HitlCard } from './HitlCard';
import { buildHitlCardProps, classifyChoices } from './hitlMapping';
import { TarjetaClientePropuesto } from './TarjetaClientePropuesto';
import { TarjetaFacturaPropuesta } from './TarjetaFacturaPropuesta';
import { TarjetaGastoPropuesto } from './TarjetaGastoPropuesto';
import { TarjetaIngresoPropuesto } from './TarjetaIngresoPropuesto';
import { TarjetaPresupuestoPropuesto } from './TarjetaPresupuestoPropuesto';
import { ACOMODAR_MS } from '../ingresos/TarjetaIngreso';
import { anotarPreguntaCerrada, borradorDe, useALaVista } from './tarjetasMontadas';
import type { ChatMessage, SendStatus } from './useChat';
import './chat.css';

/** Altura estimada de una fila (`chat.css`, burbuja de una línea + paddings) antes de que
 * `measureElement` la corrija con la altura real — sólo afecta el tamaño inicial del scrollbar/salto
 * de posición mientras se asientan las primeras filas, nunca el layout final. */
const ALTO_FILA_ESTIMADO_PX = 88;
/** Filas de colchón fuera del viewport (arriba y abajo) — evita el "pop-in" de texto sin renderizar
 * durante un scroll rápido; ver `js-lists-flatlist-flashlist.md` (mismo criterio que `windowSize`). */
const OVERSCAN_FILAS = 6;

export interface MessageListProps {
  messages: ChatMessage[];
  /** Estado del último envío: mientras no lo aceptó el servidor, ese mensaje no dice «recibido». */
  sendStatus?: SendStatus;
  /** H-A4-9 — `messageId` (3er arg, opcional) viaja SÓLO desde `HitlCard` (vía
   * `hitlMapping.buildHitlCardProps`) — `DisambiguationChips` sigue llamando con 2 args, la
   * marcación de "respondida" es específica de la card HITL, no de la desambiguación. */
  onChoice: (value: string, label: string, messageId?: string) => void;
  emptyHint?: string;
  /** Hide-on-scroll (EXTRACT §2.3): reporta si la tab-bar debe ocultarse. `true` al scrollear hacia
   * abajo por el historial, `false` al subir o cerca del tope/fondo. Opcional — sin él, la lista
   * scrollea normal. Thresholds del diseño: 6px de delta, 26px del tope. */
  onHideChange?: (hidden: boolean) => void;
  /** Tap en el área de mensajes que NO cae sobre un control (botón/chip/HITL/textarea/link): el
   * shell lo usa para togglear el chrome (tab-bar + composer). Opcional. */
  onSurfaceTap?: () => void;
  /** Marcador mono al tope del scroll (verbatim `Copiloto App.dc.html:64` — "SESIÓN ACTIVA · HOY").
   * Sólo el shell mobile lo pasa; en escritorio la sesión vive en `DesktopChatHeader`, así que va
   * `undefined`. Se muestra únicamente cuando ya hay mensajes (si el chat está vacío manda el
   * `emptyHint`). */
  sessionMarker?: string;
  /** D14 — id de cliente a abrir en el tab Clientes (botón "Ver cliente" de
   * `TarjetaClientePropuesto` en `ya_existe`). Pasa a través hasta `FilaMensaje`. Opcional — sin él
   * la card no ofrece el botón (mismo criterio que el resto de los callbacks del shell acá). */
  onAbrirCliente?: (id: number) => void;
  /** D12 — navega a `PantallaFacturacion` sobre el `facturaId` de una `factura_propuesta`
   * incompleta (botón "Completar a mano" de `TarjetaFacturaPropuesta`). Pasa a través hasta
   * `FilaMensaje`. Opcional — sin él la card no ofrece el botón. */
  onFacturar?: (facturaId: string) => void;
  /** H-A4-4: el rodillo de ejemplos ("Gasté 15 lucas en nafta"...) es del chat GENERAL de negocio —
   * no aplica al chat de Soporte, que tiene su propio `emptyHint` sin ejemplos que mostrar. Default
   * `true` (comportamiento previo del chat general, sin cambios). */
  mostrarEjemplos?: boolean;
  /** Guarda en el mensaje cómo terminó su tarjeta. Sin esto (chat de soporte) no hay tarjetas que guardar. */
  onResolverTarjeta?: (mensajeId: string, patch: PatchTarjeta) => void;
  /** El botón de una pregunta de la app («¿Cuál guardo?»). */
  onResponder?: (mensajeId: string, tarjetaId: string) => void;
  /** La lista deja acá cómo desplazarse hasta una tarjeta que no está montada. */
  mostrarRef?: MutableRefObject<((mensajeId: string) => void) | null>;
}

/** «Sin guardar: …» bajo las respuestas posteriores a una tarjeta que sigue abierta. */
function recordatorios(messages: readonly ChatMessage[]): ReadonlyMap<string, string> {
  const abiertas = new Map(
    tarjetasAbiertas(messages)
      .filter((t) => t.regla.si === 'guardar')
      .map((t) => [t.id, t]),
  );
  const textos = new Map<string, string>();
  const pendientes: string[] = [];
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    const abierta = abiertas.get(m.id);
    if (abierta) pendientes.push(nombreDeTarjeta({ tipo: abierta.tipo, data: { ...abierta.data, ...borradorDe(m.id) } }));
    else if (pendientes.length > 0 && m.card?.kind !== 'actividad_registrada') {
      textos.set(m.id, `Sin guardar: ${pendientes.join(', ')}`);
    }
  }
  return textos;
}

const notasDe = (messages: readonly ChatMessage[]): ReadonlyMap<string, string> =>
  new Map(messages.flatMap((m) => (m.nota ? [[m.id, m.nota.texto] as const] : [])));

function Recordatorio({ texto }: { texto: string }) {
  return (
    <p className="chat-sin-guardar" data-testid="chat-sin-guardar">
      {texto}
    </p>
  );
}

/** Lo que la app contesta bajo un mensaje. Los botones esperan a que la pantalla se acomode. */
function NotaDeRespuesta({
  nota,
  aparece,
  onElegir,
}: {
  nota: NonNullable<ChatMessage['nota']>;
  aparece: () => boolean;
  onElegir: (tarjetaId: string) => void;
}) {
  const [quieta, setQuieta] = useState(false);
  const hayOpciones = (nota.opciones?.length ?? 0) > 0;
  const caja = useALaVista<HTMLDivElement>(nota.texto, aparece);
  useEffect(() => {
    if (!hayOpciones) return;
    const t = setTimeout(() => setQuieta(true), ACOMODAR_MS);
    return () => {
      clearTimeout(t);
      anotarPreguntaCerrada();
    };
  }, [hayOpciones]);
  return (
    <div ref={caja} className="chat-nota" data-testid="chat-nota">
      <p className="chat-nota__texto" role="alert">
        {nota.texto}
      </p>
      {hayOpciones && (
        <div className="chat-nota__opciones" data-testid="chat-nota-opciones">
          {nota.opciones!.map((o) => (
            <Button
              key={o.id}
              type="button"
              variant="cancel"
              disabled={!quieta}
              onClick={() => onElegir(o.id)}
              data-testid={`chat-nota-opcion-${o.id}`}
            >
              {o.etiqueta}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Lista de mensajes (Task 12) — decide por mensaje qué renderizar:
 *  - usuario -> burbuja simple.
 *  - asistente con `choices` HITL-shaped -> SOLO la tarjeta HITL (el texto del mensaje se embebe
 *    como `concept` dentro de la card, ver hitlMapping — evita duplicar el mismo contenido en
 *    una burbuja Y una card).
 *  - asistente con `choices` de opciones múltiples -> burbuja + chips de desambiguación debajo
 *    (EXTRACT §2.5 "burbuja de texto + fila de chips").
 *  - asistente sin `choices` -> burbuja simple; si además trae `card` con un artefacto terminal
 *    (`kind` != 'confirm', Task 17), la burbuja monta `ArtifactView` debajo (link/share button).
 * Auto-scroll al último mensaje en cada cambio.
 */
export function MessageList({
  messages,
  sendStatus,
  onChoice,
  emptyHint,
  onHideChange,
  onSurfaceTap,
  sessionMarker,
  onAbrirCliente,
  onFacturar,
  mostrarEjemplos = true,
  onResolverTarjeta,
  onResponder,
  mostrarRef,
}: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastScrollTopRef = useRef(0);
  // ¿El dedo está APOYADO sobre el scroller ahora mismo? Sólo un scroll con el dedo apoyado cuenta
  // como gesto real del usuario (ver handleScroll). Se levanta en pointerdown y se baja al soltar.
  const pointerDownRef = useRef(false);

  // C6 (cotas de chat y listas): antes esto era un `.map()` liso + un `div` sentinela al fondo con
  // `scrollIntoView` — con `messages` ya acotado a `MAX_MENSAJES_HISTORIAL` (`chatMachine.ts`) igual
  // montaba hasta 300 burbujas/cards vivas en el DOM sin importar cuántas entraran en pantalla.
  // `useVirtualizer` sólo monta lo visible + el colchón de `OVERSCAN_FILAS`. `getItemKey` usa el
  // `id` del mensaje (no el índice) para que la identidad de cada fila sobreviva al agregado de
  // mensajes nuevos — mismo criterio que el `key={message.id}` que reemplaza.
  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ALTO_FILA_ESTIMADO_PX,
    overscan: OVERSCAN_FILAS,
    getItemKey: (index) => messages[index].id,
  });

  // BL-C3: un divisor por cambio de día (hora de Buenos Aires), dentro de la fila del primer mensaje
  // del día — así los índices del virtualizer no cambian.
  const separadores = useMemo(() => separadoresDeDia(messages, Date.now()), [messages]);

  const idSinConfirmar = idMensajeSinConfirmar(messages, sendStatus);
  // Una vez por lista, no por fila.
  const avisos = useMemo(() => avisosDeEnvio(messages), [messages]);
  // Una card de confirmar que quedó atrás no ofrece sus botones.
  const visibles = useMemo(() => sanitizarHitlRespondido(messages), [messages]);
  const sinGuardar = recordatorios(messages); // lo corregido a mano vive fuera de `messages`

  useEffect(() => {
    if (!mostrarRef) return;
    mostrarRef.current = (mensajeId) => {
      const index = messages.findIndex((m) => m.id === mensajeId);
      if (index >= 0) virtualizer.scrollToIndex(index, { align: 'center' });
    };
    return () => {
      mostrarRef.current = null;
    };
  }, [messages, virtualizer, mostrarRef]);

  // Las notas que ya estaban: volver a montar su fila no las trae a la vista. Este efecto corre después de los de
  // las filas, así que la nota recién llegada todavía no figura cuando su fila pregunta.
  const notasVistas = useRef(notasDe(messages));
  useEffect(() => {
    notasVistas.current = notasDe(messages);
  }, [messages]);

  useEffect(() => {
    // Con la lista virtualizada ya no hay un sentinela al fondo que `scrollIntoView` — el propio
    // virtualizer sabe llevar el scroll al último índice, midiendo su offset real.
    if (messages.length === 0) return;
    virtualizer.scrollToIndex(messages.length - 1, { align: 'end' });
  }, [messages.length, virtualizer]);

  function handlePointerDown() {
    pointerDownRef.current = true;
    // El pointerup/cancel suele caer FUERA del scroller (el dedo se levanta en cualquier lado), así
    // que se escucha en document, no en el div. Auto-desregistra al soltar.
    const release = () => {
      pointerDownRef.current = false;
      document.removeEventListener('pointerup', release);
      document.removeEventListener('pointercancel', release);
    };
    document.addEventListener('pointerup', release);
    document.addEventListener('pointercancel', release);
  }

  function handleScroll() {
    const el = scrollRef.current;
    if (!el || !onHideChange) return;
    const current = el.scrollTop;
    const delta = current - lastScrollTopRef.current;
    lastScrollTopRef.current = current; // baseline SIEMPRE al día, aunque ignoremos este scroll.
    // RAÍZ del loop "mostrar chrome -> resize -> scroll -> ocultar": al mostrar el chrome, el
    // clearance de la tab-bar (padding-bottom animado del ancestro `.app-shell__content`) achica el
    // alto de este scroller y el navegador emite un scroll que NO hizo el usuario. Ese scroll
    // inducido por layout ocurre SIEMPRE con el dedo levantado. Por eso el hide-on-scroll sólo
    // cuenta con el dedo APOYADO: no reaccionamos al eco de nuestra propia acción. Es por
    // construcción (no depende de timings de transición): ningún cambio de chrome pasa con el dedo
    // abajo (el tap togglea en `onClick`, ya con el dedo arriba; el cambio de tab es un botón; el
    // idle no toca la pantalla).
    if (!pointerDownRef.current) return;
    if (delta > 6 && current > 26) {
      onHideChange(true);
    }
  }

  function handleSurfaceClick(event: ReactMouseEvent<HTMLDivElement>) {
    if (!onSurfaceTap) return;
    // Sólo un tap "vacío" sobre el área de lectura togglea el chrome — ignorá taps sobre controles
    // (chips de desambiguación, botones de la tarjeta HITL, links) para no robarles el click.
    if ((event.target as HTMLElement).closest('button, a, textarea, input, [role="button"]')) {
      return;
    }
    onSurfaceTap();
  }

  return (
    <div
      className="chat-messages"
      data-testid="message-list"
      ref={scrollRef}
      onScroll={handleScroll}
      onPointerDown={handlePointerDown}
      onClick={handleSurfaceClick}
    >
      {messages.length === 0 && emptyHint && (
        mostrarEjemplos ? (
          // Verbatim `Prototipo frontend/odobi-ui/prototipo/index.html:1879-1886` (`#vacio`): isotipo
          // + headline centrados arriba del rodillo, y el texto de contrato AL FINAL — sólo el chat
          // GENERAL (matriz web A4 Criterio 3 fila 1); Soporte sigue con el `<p>` liso de antes.
          <div className="chat-messages__empty-state" data-testid="chat-vacio">
            <Marca size={96} />
            <h3 className="chat-messages__empty-headline">¿En qué te ayudo?</h3>
            <RodilloEjemplos />
            <p className="chat-messages__empty">{emptyHint}</p>
          </div>
        ) : (
          <p className="chat-messages__empty">{emptyHint}</p>
        )
      )}

      {sessionMarker && messages.length > 0 && (
        <div className="chat-messages__session-marker">{sessionMarker}</div>
      )}

      <div style={{ position: 'relative', height: virtualizer.getTotalSize(), width: '100%' }}>
        {virtualizer.getVirtualItems().map((virtualRow) => {
          const message = visibles[virtualRow.index];
          return (
            <div
              key={virtualRow.key}
              ref={virtualizer.measureElement}
              data-index={virtualRow.index}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${virtualRow.start}px)`,
              }}
            >
              {separadores.has(message.id) && (
                <div className="chat-messages__day-separator" role="separator" data-testid="separador-dia">
                  {separadores.get(message.id)}
                </div>
              )}
              <FilaMensaje
                message={message}
                notaAparece={() => notasVistas.current.get(message.id) !== message.nota?.texto}
                sinConfirmar={message.id === idSinConfirmar}
                aviso={avisos.get(message.id)}
                onChoice={onChoice}
                onAbrirCliente={onAbrirCliente}
                onFacturar={onFacturar}
                onResolverTarjeta={onResolverTarjeta}
                onResponder={onResponder}
                idClave={idOriginal(messages, message.id)}
                bloqueo={message.role === 'assistant' ? bloqueoDeCorreccion(messages, message.id) : null}
              />
              {sinGuardar.has(message.id) && (
                <Recordatorio texto={sinGuardar.get(message.id)!} />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface FilaMensajeProps {
  message: ChatMessage;
  /** Su nota acaba de llegar, y no es que la fila se volvió a montar. */
  notaAparece: () => boolean;
  sinConfirmar: boolean;
  aviso?: AvisoDeEnvio;
  onChoice: (value: string, label: string, messageId?: string) => void;
  onAbrirCliente?: (id: number) => void;
  onFacturar?: (facturaId: string) => void;
  onResolverTarjeta?: (mensajeId: string, patch: PatchTarjeta) => void;
  onResponder?: (mensajeId: string, tarjetaId: string) => void;
  /** El mensaje de la primera tarjeta: la corregida hereda su clave de reintento. */
  idClave: string;
  bloqueo: string | null;
}

/** Una fila de la lista — mismo árbol de decisión que antes, ahora aislado para que `measureElement`
 * mida exactamente el contenido de ESTA fila (no el scroller entero). */
function FilaMensaje({
  message,
  notaAparece,
  sinConfirmar,
  aviso,
  onChoice,
  onAbrirCliente,
  onFacturar,
  onResolverTarjeta,
  onResponder,
  idClave,
  bloqueo,
}: FilaMensajeProps) {
  if (message.role === 'user') {
    return (
      <>
        <Bubble
          role="user"
          text={message.text}
          porVoz={message.porVoz}
          aviso={aviso}
          recibido={!sinConfirmar && !message.noEnviado && !message.sinAcuse && !message.soloLocal}
        />
        {message.nota && <NotaDeRespuesta nota={message.nota} aparece={notaAparece} onElegir={(id) => onResponder?.(message.id, id)} />}
      </>
    );
  }

  if (message.reemplazadaPor) return (
      <div data-testid="tarjeta-corregida">
        <Recibo testId="recibo-corregida" titulo="Corregida más abajo." />
      </div>
    );
  if (bloqueo != null) return (
      <div data-testid="tarjeta-bloqueada">
        <Recibo testId="recibo-bloqueada" titulo={bloqueo} />
      </div>
    );

  const resolver = onResolverTarjeta ? (patch: PatchTarjeta) => onResolverTarjeta(message.id, patch) : undefined;
  // Lo que las cuatro tarjetas que dan un alta necesitan del mensaje.
  const alta = {
    mensajeId: message.id,
    idClave,
    altaSinConfirmar: message.altaSinConfirmar,
    onAltaSinConfirmar: (si: boolean) => resolver?.({ altaSinConfirmar: si ? true : undefined }),
  };

  // Ninguna card `*_propuesto` lleva `choices` (mismo motivo en las 4: `classifyChoices` las
  // ignoraría y caerían en `Bubble` lisa — el emprendedor vería sólo el texto y ningún lugar donde
  // corregir antes de guardar). Se chequean ANTES del gate HITL, igual que
  // `apps/mobile/src/modules/chat/ListaMensajes.tsx` (mismo orden: gasto → cliente → ingreso →
  // presupuesto → factura).
  const gastoPropuesto = leerGastoPropuesto(message.card);
  if (gastoPropuesto) {
    return (
      <TarjetaGastoPropuesto
        {...alta}
        propuesta={gastoPropuesto}
        resuelto={message.gastoResuelto}
        onResolver={(gastoResuelto) => resolver?.({ gastoResuelto })}
      />
    );
  }

  const clientePropuesto = leerClientePropuesto(message.card);
  if (clientePropuesto) {
    return (
      <TarjetaClientePropuesto
        {...alta}
        propuesta={clientePropuesto}
        resuelto={message.clienteResuelto}
        onResolver={(clienteResuelto) => resolver?.({ clienteResuelto })}
        texto={message.text}
        onAbrirCliente={onAbrirCliente}
      />
    );
  }

  const ingresoPropuesto = leerIngresoPropuesto(message.card);
  if (ingresoPropuesto) {
    return (
      <TarjetaIngresoPropuesto
        {...alta}
        propuesta={ingresoPropuesto}
        resuelto={message.ingresoResuelto}
        onResolver={(ingresoResuelto) => resolver?.({ ingresoResuelto })}
      />
    );
  }

  const presupuestoPropuesto = leerPresupuestoPropuesto(message.card);
  if (presupuestoPropuesto) {
    return (
      <TarjetaPresupuestoPropuesto
        {...alta}
        propuesta={presupuestoPropuesto}
        resuelto={message.presupuestoResuelto}
        onResolver={(presupuestoResuelto) => resolver?.({ presupuestoResuelto })}
      />
    );
  }

  const facturaPropuesta = leerFacturaPropuesta(message.card);
  if (facturaPropuesta) {
    return (
      <TarjetaFacturaPropuesta
        propuesta={facturaPropuesta}
        mensajeId={message.id}
        onCompletarAMano={onFacturar}
      />
    );
  }

  // BL-J9 — `sugerencia_armar_factura`: burbuja con el texto + chip. Sin `choices` (mismo motivo que las
  // `*_propuesto`), así que va antes del gate HITL.
  const sugerenciaFactura = leerSugerenciaArmarFactura(message.card);
  if (sugerenciaFactura) {
    return (
      <div className="chat-message-group">
        <Bubble role="assistant" text={message.text} />
        <ChipArmarFactura sugerencia={sugerenciaFactura} onFacturar={onFacturar} />
      </div>
    );
  }

  const kind = classifyChoices(message.choices);

  if (kind === 'hitl') {
    const hitlProps = buildHitlCardProps(message, onChoice);
    // Contestada escribiendo y no con el botón: no hay rótulo de botón que mostrar.
    if (hitlProps.resuelta && hitlProps.resuelta.titulo === '') {
      hitlProps.resuelta = { titulo: 'Respondida en el chat', tono: 'neutro' };
    }
    return <HitlCard {...hitlProps} />;
  }

  // C-D3 — `recibo`: la acción confirmada se EJECUTÓ bien. La card final no lleva `kind` ni `choices`, así
  // que ni el gate ni `ArtifactView` la ven. 🔴 La señal es la presencia de `card.recibo` — no
  // `confirmed_tool.status === 'ok'` ni el texto: sin `recibo` no se pinta «Mandado a…».
  const recibo = leerRecibo(message.card);

  return (
    <div className="chat-message-group">
      <Bubble role="assistant" text={message.text} card={message.card as ReplyCard | undefined} />
      {recibo && (
        <Recibo
          testId="recibo-ejecutado"
          tono="exito"
          titulo={recibo.titulo}
          lineas={recibo.meta != null ? [{ etiqueta: 'HORA', valor: recibo.meta }] : undefined}
        />
      )}
      {kind === 'choices' && message.choices && (
        <DisambiguationChips choices={message.choices} onSelect={onChoice} />
      )}
    </div>
  );
}
