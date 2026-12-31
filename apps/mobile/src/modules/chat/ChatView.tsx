import { useFocusEffect } from 'expo-router';
import { LinearGradient } from 'expo-linear-gradient';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { KeyboardAvoidingView, Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import type { FlatList } from 'react-native-gesture-handler';

import {
  ROTULO_VOLVER_AL_TABLERO,
  type ArchivoSubida,
  type AvisoAlChat,
  type CierreAviso,
} from '@copiloto/core';

import { registrarDespachoChat } from '../../navegacion/despachoAlChat';
import { useSession } from '../auth/useSession';
import { DockEntrada } from './DockEntrada';
import { ListaMensajes } from './ListaMensajes';
import { tomarPendiente } from './mensajePendiente';
import { SheetRequiereConexion } from './SheetRequiereConexion';
import { conAlfa } from '../../theme/glass/conAlfa';
import { ScrimDock } from '../../theme/glass/ScrimDock';
import { PRESS_FADE, pressableStyle } from '../../theme/glass/presion';
import { useTema } from '../../theme/ThemeProvider';
import { useCapturaFoto } from './useCapturaFoto';
import { useChat } from './useChat';
import { useConexionRequerida } from './useConexionRequerida';

export interface ChatViewProps {
  /**
   * SM-N22 — alto que hay entre el borde SUPERIOR de la pantalla y este chat (asa + margen del panel). `KeyboardAvoidingView`
   * resta su `frame.y` RELATIVO al padre, no el de pantalla, así que sin esto el padding queda corto justo en esa cantidad
   * y el teclado tapa el campo (medido en device: padding 363 px donde hacían falta 537, la diferencia = 174 px = la tira).
   */
  desplazamientoTeclado?: number;
  /** Alto de la pestaña de vidrio que flota sobre el borde de arriba del chat: el contenido arranca debajo. */
  margenSuperior?: number;
  /**
   * `hitl (a)` — el aviso de una tarjeta de Mi día que el emprendedor llevó al chat. Entra **sembrado en
   * el composer** (lo manda él) y trae el chip «Desde tu aviso · …». `id` crece con cada aviso: el mismo
   * aviso dos veces vuelve a sembrar. Lo dueña quien monta el chat (`PantallaPrincipal`), porque Mi día
   * y el chat son la MISMA pantalla — no hay navegación ni buzón de módulo de por medio.
   */
  avisoEntrante?: { aviso: AvisoAlChat; id: number } | null;
  /**
   * La salida del chip: baja la conversación y devuelve al tablero. Sin ella el chip no la ofrece.
   * El chip la llama SIN argumento (salir de la charla no resuelve la tarjeta); con un `CierreAviso`
   * `hecha` el shell además cierra la tarjeta de origen (a.5 — lo invoca el recibo, a.4, de frontend1).
   */
  onVolverAlTablero?: (cierre?: CierreAviso) => void;
  /**
   * SM-I2 — lo que se grabó en el dock de Mi día, que vive en la misma pantalla: baja por props, como
   * `avisoEntrante`. `id` crece con cada audio.
   */
  audioEntrante?: { audio: ArchivoSubida; duracionSeg: number; id: number } | null;
  /** La foto de un ticket sacada desde Mi día: baja por props y se manda una vez por `id`, como el audio. */
  fotoEntrante?: { foto: ArchivoSubida; id: number } | null;
  /**
   * SM-P1 — el chat acaba de tomar y mandar un mensaje que otra pantalla le dejó (`dejarPendiente`: «Cómo usar»,
   * «Nuevo evento»…). Esa pantalla cierra su glass y el usuario queda donde estaba —con el escritorio abierto si
   * venía de Ajustes—, con el chat abajo: la pregunta se mandó pero el destino no se alcanzó. Lo dueña el shell,
   * que es quien sube el chat y cierra el escritorio.
   */
  onPendienteMandado?: () => void;
}

/**
 * El copiloto: lista de mensajes + dock de entrada (`DockEntrada`: campo + mic chico). Fork mobile de `ChatView.tsx` de
 * DocuMed (`_staging/documed/apps/mobile/src/modules/chat/ChatView.tsx`), ahora con voz-comando (F6)
 * cableada:
 *
 * 🔴 **Lo que el origen tenía y este módulo SIGUE sin portar, a propósito:**
 *  - **Selector de cliente activo / toggle de modo** (`usePacienteActivo`/`ModoClinicoToggle`) — no
 *    existe todavía ningún selector de cliente en NINGÚN shell del copiloto (verificado leyendo
 *    `apps/copiloto-web/src/modules/chat/useChat.ts`, la versión en producción, antes de portar: ni
 *    ella lo manda). Sin ese selector no hay `cliente_id`/`alcance`/`modo` honestos que mandar — ver
 *    el docstring de `useChat.ts`.
 *  - **Artefactos post-confirmación** (`useArtefactosClinicos`/`TarjetaArtefacto`) — específicos de
 *    DocuMed (persistencia de nota clínica + PDF), sin equivalente en este sprint.
 *
 * 🔴 **Dictado por voz (F6) — hold-graba / soltar-envía / deslizar-fija, SIN glass.** Reescrito contra
 * `contrato_planificacion-a-frontend_dictado-por-voz-sin-glass-hold-graba-soltar-envia-deslizar-fija`:
 * la versión anterior (toque simple → HUD glass) mis-citó una decisión de RETENCIÓN de audio (D6) como
 * si fuera autoridad de una decisión de UX nunca tomada. Ver el docstring de `useVozComando.ts` y
 * `BotonVoz.tsx` para el resto. El único feedback visual es la onda flotante (`Onda`) + los controles
 * flotantes (`ControlesFlotantes`) una vez que el usuario desliza para fijar — nunca un glass.
 *
 * 🔴 **`scrollRef` es la costura de la composición de gestos.** `BotonVoz` queda sobre
 * `ListaMensajes` y su gesto necesita saber del `FlatList` de la lista (`simultaneousWithExternalGesture`, C6: antes era un `ScrollView`) para no comerle el toque ni
 * que el scroll se lo coma a él — es la causa raíz del bug de device que este contrato vino a cerrar
 * (§2 del contrato).
 *
 * 🔴 **El chat y Mi día llevan botón de cámara** (pedido del operador, 2026-12-30; reemplaza a SM-N24): la
 * foto del ticket se saca desde Gastos, desde el chat o desde Mi día. Las dos últimas van por el chat
 * (`enviarFoto`), que devuelve la tarjeta del gasto. Soporte no lleva cámara (decisión del 2026-11-04).
 *
 * 🔴 **El mic MANDA el audio** (decisión del operador, 2026-11-04: «funciona igual que en WhatsApp», igual en toda la app):
 * mantener y soltar envía; deslizar arriba fija y se envía con el botón. Es el mismo camino que el dock de Mi día
 * (udioEntrante). Revierte el «pegar el texto» de SM-P3.
 *
 * Toda la lógica de envío/polling/durabilidad (texto y voz) vive en `useChat`; este componente
 * sólo arma los callbacks que conectan la vista con esa máquina.
 *
 * 🔴 **Sin fondo ni título propios.** Vive DENTRO del panel de vidrio (`PanelDeslizable`, fuera de
 * este ownership) que ya aporta el chrome — mismo criterio que `PantallaFacturacion`/`PantallaApps`
 * en `escritorio/`. Un `backgroundColor` acá taparía el vidrio detrás.
 */
export function ChatView({ avisoEntrante = null, onVolverAlTablero, audioEntrante = null, fotoEntrante = null, desplazamientoTeclado = 0, margenSuperior = 0, onPendienteMandado }: ChatViewProps = {}) {
  const tema = useTema();
  // `''` sólo si `me` todavía no resolvió (no debería pasar: el guard de `_layout.tsx` exige
  // `estado === 'autenticado'` antes de montar este árbol) — `useChat` degrada ese caso a sesión
  // efímera sin persistir, nunca a una clave compartida entre tenants. Ver el hallazgo del
  // 2026-07-23 en `memoria/`.
  const { me } = useSession();
  const scrollRef = useRef<FlatList>(null);
  const mensajesRef = useRef<readonly { id: string }[]>([]);
  const mostrarTarjeta = useCallback((id: string) => {
    const index = mensajesRef.current.findIndex((m) => m.id === id);
    if (index >= 0) scrollRef.current?.scrollToIndex({ index, viewPosition: 0.5 });
  }, []);
  const { estado, send, enviarAudio, enviarFoto, descartarConexion, marcarCardResuelta, responderPregunta } = useChat(
    me?.cliente_id ?? '',
    mostrarTarjeta,
  );
  mensajesRef.current = estado?.messages ?? [];
  const captura = useCapturaFoto();

  const manejarEnvio = useCallback((text: string) => void send(text, { kind: 'text' }), [send]);
  // El composer toma UNA semilla (el aviso de Mi día) y la aplica una vez por id.
  const avisoVisto = useRef<number | null>(null);
  if (avisoEntrante != null && avisoEntrante.id !== avisoVisto.current) avisoVisto.current = avisoEntrante.id;
  const semilla = useMemo(
    () => (avisoEntrante != null ? { texto: avisoEntrante.aviso.texto, id: avisoEntrante.id * 2 } : null),
    [avisoEntrante],
  );

  // K-11 / BL-J8: gate `requiere_conexion` → sheet en contexto; al volver de conectar se reenvía el pedido.
  const conexion = useConexionRequerida(estado?.messages ?? [], manejarEnvio, descartarConexion);

  // hitl (a.4) — «Volver al tablero →» dentro del recibo. Sólo hay salida si esta conversación nació de un
  // aviso Y el shell dejó volver. Cuenta desde cuántos mensajes había cuando ESE aviso entró (por `id`, no
  // por objeto): el recibo de una tarea vieja del historial no es el resultado de este aviso. El ref se
  // fija una vez por aviso durante el render (idempotente: re-renderizar no lo mueve).
  // 🔴 Sólo con `estado` hidratado: antes de eso `messages` es `[]` y fijar la base en 0 volvería «posteriores»
  // a TODOS los recibos del historial cuando éste termine de cargar.
  const mensajesAlEntrarElAviso = useRef<{ id: number; n: number } | null>(null);
  if (avisoEntrante == null) mensajesAlEntrarElAviso.current = null;
  else if (estado != null && mensajesAlEntrarElAviso.current?.id !== avisoEntrante.id) {
    mensajesAlEntrarElAviso.current = { id: avisoEntrante.id, n: estado.messages.length };
  }
  const tarjetaDelAviso = avisoEntrante?.aviso.tarjetaId ?? null;
  const alVolverDelRecibo = useCallback(() => {
    if (tarjetaDelAviso != null) onVolverAlTablero?.({ tarjetaId: tarjetaDelAviso, resultado: 'hecha' });
  }, [onVolverAlTablero, tarjetaDelAviso]);

  /**
   * 🔴 **El puente de la Decisión C**: lo que otra pantalla dejó pendiente entra ACÁ, en el chat
   * principal, no en una conversación aparte. Hoy lo usa «Cómo usar la app»: tocás un tema, se cierra
   * el glass y la pregunta aparece dicha en el hilo, con tus propios datos a mano.
   *
   * Va en `useFocusEffect` y no en un `useEffect` de montaje: este componente **no se desmonta**
   * cuando se abre un glass encima (los glass son `transparentModal`), así que un efecto de montaje
   * no volvería a correr nunca. El foco, en cambio, vuelve exactamente cuando el glass se cerró.
   *
   * `tomarPendiente` vacía el buzón al leerlo — sin eso, cada cierre de cualquier glass reenviaría el
   * mismo mensaje.
   *
   * 🔴 **Sólo con el estado hidratado.** `useChat` arranca con `estado === null` (la hidratación lee
   * AsyncStorage) y `send` DESCARTA en silencio mientras sea `null`. Con el chat ya montado debajo de
   * un glass eso no importa; pero el onboarding se renderiza EN LUGAR del chat, y al cerrarse éste se
   * monta de cero: tomar el buzón en ese primer foco lo vaciaba y el pedido se perdía sin rastro.
   * `hidratado` está en las deps, así que el efecto corre de nuevo cuando el estado llega.
   */
  const hidratado = estado !== null;

  // SM-I2: lo grabado en el dock de Mi día se manda acá, con la conversación que sube. Por `id`, una vez por
  // audio, y recién con el estado hidratado: `enviarAudio` descarta en silencio mientras sea `null`.
  const ultimoAudio = useRef<number | null>(null);
  useEffect(() => {
    if (audioEntrante == null || !hidratado || audioEntrante.id === ultimoAudio.current) return;
    ultimoAudio.current = audioEntrante.id;
    void enviarAudio(audioEntrante.audio, audioEntrante.duracionSeg);
  }, [audioEntrante, hidratado, enviarAudio]);

  // La foto sacada en el dock de Mi día, con el mismo criterio que el audio.
  const ultimaFoto = useRef<number | null>(null);
  useEffect(() => {
    if (fotoEntrante == null || !hidratado || fotoEntrante.id === ultimaFoto.current) return;
    ultimaFoto.current = fotoEntrante.id;
    void enviarFoto(fotoEntrante.foto);
  }, [fotoEntrante, hidratado, enviarFoto]);

  // Las pantallas de función (y Mi día) despachan ACÁ sin desmontar este chat: ver `despachoAlChat.ts`. Sólo con el
  // estado hidratado, por la misma razón que arriba: `send`/`enviarAudio` descartan en silencio mientras sea `null`.
  useEffect(() => {
    if (!hidratado) return;
    // Tras mandar, el shell SUBE el chat y cierra el escritorio (`onPendienteMandado`): sin eso el mensaje se manda pero el
    // emprendedor queda viendo Funciones, con el chat abajo (medido en device 2026-11-06, SM-P14). Es el mismo aviso que ya
    // da el camino `dejarPendiente`.
    return registrarDespachoChat({
      texto: (t) => {
        void send(t, { kind: 'text' });
        onPendienteMandado?.();
      },
      audio: (a, d) => {
        void enviarAudio(a, d);
        onPendienteMandado?.();
      },
    });
  }, [hidratado, send, enviarAudio, onPendienteMandado]);

  useFocusEffect(
    useCallback(() => {
      if (!hidratado) return;
      const texto = tomarPendiente();
      if (texto != null) {
        void send(texto, { kind: 'text' });
        onPendienteMandado?.();
      }
    }, [send, hidratado, onPendienteMandado]),
  );

  // El confirm/cancel del gate (`ListaMensajes`/`mapearGate`) reenvía acá como `kind:'callback'` —
  // mismo criterio que `handleChoice` en `ChatScreen.tsx` de la PWA.
  const manejarEleccion = useCallback(
    (
      value: string,
      opts?: { payload?: Record<string, unknown> | null; displayText?: string; hitlMessageId?: string },
    ) =>
      // SM-H7 — `hitlMessageId` es lo que marca la card como respondida y activa la guarda de doble toque.
      void send(value, {
        kind: 'callback',
        payload: opts?.payload,
        displayText: opts?.displayText,
        hitlMessageId: opts?.hitlMessageId,
      }),
    [send],
  );

  // El mic MANDA el audio (como WhatsApp: soltar o Enviar tras fijar), igual que en Mi día y en las funciones.
  const alAudio = useCallback((audio: ArchivoSubida, duracionSeg: number) => void enviarAudio(audio, duracionSeg), [enviarAudio]);

  // Cámara del chat: elegir o sacar la foto del ticket y mandarla. Cancelar no hace nada.
  const alFoto = useCallback(async () => {
    const foto = await captura.elegir();
    if (foto !== null) await enviarFoto(foto);
  }, [captura, enviarFoto]);

  // SM-N25 — alto real del dock flotante: es el padding que la lista reserva al final. Medido, no supuesto.
  const [altoDock, setAltoDock] = useState(0);
  const alMedirDock = useCallback((e: LayoutChangeEvent) => setAltoDock(Math.round(e.nativeEvent.layout.height)), []);

  return (
    /**
     * `behavior="padding"` en ambas plataformas: agrega abajo exactamente el alto del teclado para
     * que el composer suba sin que la lista se redimensione (mismo criterio verificado en device por
     * el origen DocuMed, mismo tipo de panel absoluto de pantalla completa).
     */
    <KeyboardAvoidingView testID="chat-view" behavior="padding" keyboardVerticalOffset={desplazamientoTeclado} style={styles.contenedor}>
      {/* SM-N26: SIN indicador de modo de ceremonia en la cabecera (decisión del operador, 2026-11-02:
          «ensucia la pantalla; sólo dejar el tirador»). Ningún control escribe `modoCeremonia`, así que
          el cartel pintaba una constante («Pedir confirmación» para todo tenant). El contrato de modos
          §4 («estado siempre visible») hoy NO se cumple a propósito: cuando el usuario pueda ELEGIR el
          modo, la señal permanente vuelve con esa opción — `IndicadorModoCeremonia` queda en el repo,
          fail-closed, para ese día. */}

      {/* `.ctx-chip` del prototipo (`index.html:2750`): de dónde viene lo que está por decirse. SÓLO UI —
          el texto que viaja es el del composer. La salida es la del recibo del prototipo (`:2774`). */}
      {/* Con el chip, el que baja es el chip: queda entero debajo de la pestaña y el hilo arranca tras él. */}
      {avisoEntrante != null && margenSuperior > 0 && <View style={{ height: margenSuperior }} />}
      {avisoEntrante != null && (
        <View
          testID="chat-contexto-aviso"
          style={[styles.contextoAviso, { borderColor: tema.color.borde, backgroundColor: tema.glass.chip }]}
        >
          <Text
            testID="chat-contexto-aviso-texto"
            numberOfLines={1}
            style={{ flexShrink: 1, color: tema.color.textoTenue, fontSize: tema.tipo.chico, fontFamily: tema.fuente.uiMedium }}
          >
            {avisoEntrante.aviso.contexto}
          </Text>
          {onVolverAlTablero != null && (
            <Pressable
              testID="chat-contexto-aviso-volver"
              accessibilityRole="button"
              accessibilityLabel={ROTULO_VOLVER_AL_TABLERO}
              onPress={() => onVolverAlTablero?.()}
              hitSlop={10}
              style={pressableStyle(undefined, PRESS_FADE)}
            >
              <Text style={{ color: tema.color.acentoTinta, fontSize: tema.tipo.chico, fontFamily: tema.fuente.uiSemibold }}>
                {ROTULO_VOLVER_AL_TABLERO}
              </Text>
            </Pressable>
          )}
        </View>
      )}

      {/* SM-N25 — el campo y el mic FLOTAN: la lista ocupa TODA el área y corre por debajo del dock (antes la
          lista terminaba en un borde duro sobre el composer, así que nada se veía pasar por detrás). `area` es el
          que encoge con el teclado (`KeyboardAvoidingView` agrega el padding al contenedor), y el dock se ancla a
          SU borde inferior, no al de la pantalla. */}
      <View testID="chat-area" style={styles.area}>
      <View style={StyleSheet.absoluteFill}>
      <ListaMensajes
        ref={scrollRef}
        messages={estado?.messages ?? []}
        sendStatus={estado?.sendStatus}
        onChoice={manejarEleccion}
        onResolverTarjeta={marcarCardResuelta}
        onResponder={responderPregunta}
        onVolverDelRecibo={tarjetaDelAviso != null && onVolverAlTablero != null ? alVolverDelRecibo : undefined}
        volverDesdeIndice={mensajesAlEntrarElAviso.current?.n}
        margenInferior={altoDock}
        margenSuperior={avisoEntrante != null ? 0 : margenSuperior}
      />
      </View>

      {/* `box-none`: la sangría alrededor del campo no captura toques — se sigue scrolleando la lista por ahí.
          Scrim (SM-N25 DoD 4): degradé de `fondo` que sube desde el borde inferior; es lo que garantiza el contraste
          del texto del campo cuando por detrás pasa una card CLARA. Corto y que se desvanece a 0 arriba: el contenido
          sigue viéndose correr, el scrim sólo le baja el contraste justo bajo el campo. */}
      {/* SM-N25 DoD 5 — el fondo de ARRIBA. Medido en código: no sale de `ChatView` (sin backgroundColor, ver abajo) sino de
          `CristalVidrio.tsx:108` (`backgroundColor: tema.color.fondo`, la superficie opaca del panel entero: tiene que ser
          opaca porque detrás está Mi día). Esa superficie no se puede volver transparente; lo que sí se puede es lo que pasó
          abajo: que la lista NO termine en un corte duro contra el asa. Scrim espejo del dock — `fondo` opaco bajo el asa que se
          desvanece a 0 hacia abajo — y la lista corre por DEBAJO de él. */}
      <LinearGradient
        testID="chat-scrim-superior"
        pointerEvents="none"
        colors={[conAlfa(tema.color.fondo, ALFA_SCRIM_ARRIBA), conAlfa(tema.color.fondo, 0)]}
        locations={[0, 1]}
        style={styles.scrimSuperior}
      />
      <View testID="chat-dock-flotante" onLayout={alMedirDock} pointerEvents="box-none" style={styles.dockFlotante}>
        <ScrimDock testID="chat-dock-scrim" />
      <DockEntrada
        motivoFallo={estado?.motivoFallo ?? null}
        sendStatus={estado?.sendStatus ?? 'idle'}
        onEnviarTexto={manejarEnvio}
        onAudio={alAudio}
        onFoto={() => void alFoto()}
        disabled={estado === null}
        semilla={semilla}
        scrollRef={scrollRef}
      />
      </View>

      {/* ÚLTIMO hijo de `chat-area` a propósito. Último: el sheet es `position:absolute` y lo que va después lo tapa
          (medido en device 2026-10-15: «Conectar» / «Ahora no» quedaban bajo el composer). Adentro de `chat-area`: el
          relleno del `KeyboardAvoidingView` no mueve a un hijo absoluto, y con el teclado abierto quedaba detrás (E1.121). */}
      <SheetRequiereConexion
        conexion={conexion.pendiente?.conexion ?? null}
        onConectar={conexion.conectar}
        onAhoraNo={conexion.ahoraNo}
        ocupado={conexion.ocupado}
        error={conexion.error}
        margenSuperior={avisoEntrante != null ? 0 : margenSuperior}
      />
      </View>

    </KeyboardAvoidingView>
  );
}

/** Opacidad del scrim en el borde inferior del dock. Alta pero no 1: el chat se sigue viendo correr, sólo atenuado. */
/** Opacidad del scrim bajo el asa (borde superior de la lista) y su alto. Mismo criterio que el de abajo. */
const ALFA_SCRIM_ARRIBA = 0.9;
const ALTO_SCRIM_ARRIBA = 28;

const styles = StyleSheet.create({
  // SIN `backgroundColor` a propósito — ver docstring del módulo.
  contenedor: { flex: 1 },
  area: { flex: 1 },
  scrimSuperior: { position: 'absolute', top: 0, left: 0, right: 0, height: ALTO_SCRIM_ARRIBA },
  dockFlotante: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  contextoAviso: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    marginHorizontal: 16,
    marginTop: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderWidth: 1,
    borderRadius: 999,
  },
});
