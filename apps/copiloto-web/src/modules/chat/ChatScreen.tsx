import { useCallback, useEffect, useRef, type FormEvent, type PointerEvent } from 'react';

import { tomarPendiente } from '@copiloto/core';

import { Composer } from './Composer';
import { MessageList } from './MessageList';
import { SheetRequiereConexion } from './SheetRequiereConexion';
import { empezarEntrada, terminarEntrada } from './tarjetasMontadas';
import { useChat } from './useChat';
import { useConexionRequerida } from './useConexionRequerida';
import './chat.css';

// Verbatim `Prototipo frontend/odobi-ui/prototipo/index.html:1886` (`.contrato`) — matriz web
// A4 Criterio 3 fila 1: la app decía otra cosa, se alinea al texto literal del proto.
const WELCOME_TEXT = 'Antes de ejecutar algo importante, te lo muestro para que lo confirmes.';

/**
 * Pantalla de Chat completa. Toda la lógica de envío/polling/durabilidad vive en `useChat`; acá
 * SOLO presentación, reusándolo tal cual.
 *
 * Chrome del MÓVIL (pedido del operador 2026-07-04): el móvil NO lleva header — ni el `StatusBar`
 * mock (hora/batería; ya la pinta el OS) ni el header de marca `ChatHeader` ("Copiloto" · ES-AR ·
 * "en línea · durable" · avatar/contador). La interfaz arranca lo más limpia posible: directo con
 * los mensajes + el composer. El logout vive en Cuenta (AccountScreen). El ESCRITORIO también
 * arranca sin header (pedido operador 2026-07-04): solo el chat, sin la barra de sesión ni el botón
 * "Nueva conversación".
 *
 * `handleSend` reenvía el texto a `useChat().send(text)`. `handleSendAudio` reenvía el blob grabado por `Composer`/
 * `MicButton` a `useChat().sendAudio(blob)` — es la única instancia de `useChat()` (el estado
 * de mensajes/polling vive acá).
 */
export interface ChatScreenProps {
  /** Hide-on-scroll (EXTRACT §2.3): el shell lo usa para ocultar la tab-bar al scrollear el chat.
   * Opcional — el ChatScreen corre standalone (sin shell) sin él. */
  onHideChange?: (hidden: boolean) => void;
  /** Tap en el área de mensajes que NO cae sobre un control: el shell lo usa para togglear el chrome
   * (tab-bar + composer). Sólo el shell mobile lo pasa. */
  onSurfaceTap?: () => void;
  /**
   * `'desktop'` aplica ajustes de escritorio (sin `onSurfaceTap` ni marker de sesión); NINGÚN
   * variant monta header ni hint del composer (pedido operador 2026-07-04: solo el chat). Lo setea
   * `DesktopShell`.
   */
  variant?: 'mobile' | 'desktop';
  /** D14 — id de cliente a abrir en el tab Clientes (botón "Ver cliente" de
   * `TarjetaClientePropuesto` en `ya_existe`). Lo pasan ambos shells (`abrirCliente`). */
  onAbrirCliente?: (id: number) => void;
  /** D12 — navega a `PantallaFacturacion` sobre el `facturaId` de una `factura_propuesta`
   * incompleta (botón "Completar a mano" de `TarjetaFacturaPropuesta`). Ambos shells pasan el mismo
   * `irAFacturar` que ya usa `PresupuestosScreen` — mismo handoff, sin estado nuevo. */
  onFacturar?: (facturaId: string) => void;
}

export function ChatScreen({
  onHideChange,
  onSurfaceTap,
  variant = 'mobile',
  onAbrirCliente,
  onFacturar,
}: ChatScreenProps = {}) {
  const mostrarRef = useRef<((mensajeId: string) => void) | null>(null);
  const mostrarTarjeta = useCallback((mensajeId: string) => mostrarRef.current?.(mensajeId), []);
  const { messages, sendStatus, send, marcarConexionDescartada, marcarCardResuelta, responderPregunta } =
    useChat(mostrarTarjeta);
  const isDesktop = variant === 'desktop';
  const ultimoPropio = messages.filter((m) => m.role === 'user' && !m.soloLocal).pop();
  // Por la marca y no por `avisosDeEnvio`: cuando llega la respuesta, el envío sigue en `error` y no debe invitar a repetir.
  const envioEnDuda = ultimoPropio?.noEnviado === true && !ultimoPropio.noLlego;
  // K-11 / BL-J8: gate `requiere_conexion` → sheet en contexto; al volver de conectar se reenvía el
  // pedido. HOJA: `marcarConexionDescartada` persiste «Ahora no» en el mensaje (sobrevive a un reload).
  const conexion = useConexionRequerida(messages, send, undefined, marcarConexionDescartada);

  // BL-W9: una pantalla de ayuda dejó una pregunta en el buzón — se manda al montar el chat, UNA vez
  // (`tomarPendiente` vacía el buzón, así que no se reenvía sola al volver a esta pantalla).
  useEffect(() => {
    const pendiente = tomarPendiente();
    if (pendiente != null) void send(pendiente);
  }, [send]);

  const handleSend = useCallback((text: string) => void send(text), [send]);
  // BL-D4: `label` es lo que el usuario vio y "eligió" (p. ej. "Cancelar") — se pinta en su burbuja
  // optimista. `value` es el token técnico que espera el backend (`cancel:<turn>:<step>`) y sigue
  // siendo lo que se manda en el POST; nunca se muestra.
  // H-A4-9: `messageId` (3er arg, sólo desde `HitlCard`) marca esa card `hitlRespondido` en la MISMA
  // actualización que agrega la burbuja — así queda deshabilitada aun después de un reload.
  const handleChoice = useCallback(
    (value: string, label: string, messageId?: string) =>
      void send(value, { kind: 'callback', displayText: label, hitlMessageId: messageId }),
    [send],
  );

  // Lo que estaba en pantalla al empezar a escribir o a grabar es lo único que un «sí» puede contestar.
  function alEscribir(event: FormEvent<HTMLDivElement>) {
    const campo = event.target as HTMLTextAreaElement;
    if (!campo.classList.contains('composer__input')) return;
    if (campo.value === '') terminarEntrada();
    else empezarEntrada();
  }
  function alTocar(event: PointerEvent<HTMLDivElement>) {
    if ((event.target as HTMLElement).closest('.composer button:not([type="submit"])')) empezarEntrada();
  }

  return (
    <div className="app-frame chat-screen" data-testid="chat-screen" onChange={alEscribir} onPointerDownCapture={alTocar}>
      <MessageList
        messages={messages}
        sendStatus={sendStatus}
        onChoice={handleChoice}
        emptyHint={WELCOME_TEXT}
        onHideChange={onHideChange}
        onSurfaceTap={isDesktop ? undefined : onSurfaceTap}
        sessionMarker={isDesktop ? undefined : 'SESIÓN ACTIVA · HOY'}
        onAbrirCliente={onAbrirCliente}
        onFacturar={onFacturar}
        onResolverTarjeta={marcarCardResuelta}
        onResponder={responderPregunta}
        mostrarRef={mostrarRef}
      />
      <Composer sendStatus={sendStatus} onSend={handleSend} envioEnDuda={envioEnDuda} />
      <SheetRequiereConexion
        conexion={conexion.pendiente?.conexion ?? null}
        onConectar={conexion.conectar}
        onAhoraNo={conexion.ahoraNo}
        ocupado={conexion.ocupado}
        error={conexion.error}
      />
    </div>
  );
}
