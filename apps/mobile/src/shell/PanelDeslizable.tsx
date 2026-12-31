/**
 * `PanelDeslizable` — el mecanismo del rediseño Z-Depth: dos capas de profundidad y el gesto que
 * mueve una sobre la otra.
 *
 *   - **Capa 0** (`fondo`, atrás): el escritorio de funciones. Estática, `inset:0`.
 *   - **Capa 1** (`children`, frente): la conversación, envuelta en `CristalVidrio nivel="conversacion"`.
 *     Se desliza vertical `translateY(0 → MAX)`: en 0 tapa todo (conversación full); arrastrada hacia
 *     abajo revela el escritorio detrás. El grab-handle superior queda siempre agarrable.
 *
 * El gesto = la metáfora: la conversación (lo que el agente/usuario tienen entre manos) está ADELANTE;
 * al deslizarla se descubre el escritorio archivado que hay detrás. Ver [[reference-design-tokens-glass]]
 * §Layout/capas Z y `docs/Implementacion_Desarrollo/2026-07-18_PLAN...` Tarea 2.4.
 *
 * Stack CONFIRMADO por el spike de Fase 1 (`spikes/panel-gesto/RESULT.md`): reanimated 4 +
 * gesture-handler corren el drag a 60fps/0% jank en el A21s (gama baja). El drag es GPU-barato.
 *
 * Detalles del diseño respetados: transición `none` mientras se arrastra (el dedo manda 1:1), y al
 * soltar `transform .42s cubic-bezier(.2,.8,.2,1)` (≈ `Easing.bezier(.2,.8,.2,1)`, 420ms) hacia el
 * borde más cercano según posición + velocidad. Un toque casi sin desplazamiento (`|Δ| < 5px`) hace
 * TOGGLE (abre/cierra), sin arrastrar.
 */
import type { PropsWithChildren, ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useHayCapturaEnCurso } from '../navegacion/capturaEnCurso';
import { BlurView } from 'expo-blur';
import { LinearGradient } from 'expo-linear-gradient';
import { Dimensions, Keyboard, Platform, StyleSheet, TextInput, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useMargenBarraSistema } from '../theme/MargenBarraSistema';
import Animated, {
  Easing,
  runOnJS,
  type SharedValue,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';

import { useInerteAlPerderFoco } from '../navegacion/inerteAlPerderFoco';
import { ArrastreCuerpoContext } from './arrastreCuerpo';
import { useTema } from '../theme/ThemeProvider';
import { elevacion } from '../theme/BloqueCifra';
import { CristalVidrio } from '../theme/glass/CristalVidrio';
import { FondoIluminado } from '../theme/glass/FondoIluminado';
import { ScrimDock } from '../theme/glass/ScrimDock';

/** Alto del handle deslizable = SÓLO la línea (SM-N38, orden del operador 2026-11-03): barra 44×5 con el padding
 *  del prototipo (`mockups/09-mi-dia/index.html:123-124`, `.grip{padding:6px 0 2px}`) = 13. Sin texto: el camino
 *  que no es arrastrar es tocar el composer que asoma debajo (`pieAbajo`, `alTocarCampoDeMiDia`), no un cartel.
 *  NO se le hornea el inset de la status bar (eso engrosaba la tira de abajo con espacio muerto). La clearance
 *  de la status bar la da un spacer superior FIJO, y el recorrido se acorta en esa misma cantidad (ver
 *  `estiloSpacer`). */
export const ALTO_HANDLE = 13;
/**
 * SM-N23 — aire FIJO entre la barra de estado y el tirador de arriba. Con 0 la zona de agarre arrancaba
 * pegada al borde (medido en device: frontera exacta en y=47 px, y desde y=30 gana el sistema) y se
 * confundía con el gesto de la sombra del sistema. Va fijo, nunca animado (ver `estiloSpacer`).
 */
export const MARGEN_TIRADOR = 12;

/**
 * Aire bajo la línea con la conversación arriba (Martin 15/11): la línea deja de flotar sobre el hilo y vive en
 * una pestaña propia —otra superficie, borde de abajo redondeado— como la de «Bajá para tus funciones» en Mi día.
 * Va en el flujo y es fijo: abajo no se ve (el contenido está apagado y el campo de Mi día es absoluto), así que
 * no toca la tira ni el recorrido.
 *
 * La pestaña es de VIDRIO (prueba, Martin 15/11): la conversación ocupa el panel entero y pasa desenfocada por
 * detrás. Por eso el contenido sube con margen negativo hasta el borde y el chat recibe ese alto como
 * `margenSuperior`; la pestaña y la línea van por encima (`zIndex`).
 */
export const AIRE_PESTANA = 44;

/** Cuánto baja la línea dentro de la pestaña al subir la conversación. Transform, no layout. */
const BAJADA_LINEA = 20;

/** Alto de la zona que agarra el arrastre del tirador de abajo: el mismo blanco de 44 dp que `PanelFunciones` (SM-N38). */
export const ALTO_ZONA_ARRASTRE = 44;

/** Cuánto se extiende el agarre por ENCIMA del asa: lo que falta para los 44 dp, sin pasar del spacer del panel. */
export function holguraArrastreArriba(insetTop: number): number {
  return Math.min(ALTO_ZONA_ARRASTRE - ALTO_HANDLE, espacioSuperior(insetTop));
}

/** Lo que ocupa el spacer superior: la barra de estado más el margen del tirador. */
export function espacioSuperior(insetTop: number): number {
  return insetTop + MARGEN_TIRADOR;
}

/**
 * Techo del arrastre: el alto medido menos el handle y el spacer. Acortado en `MARGEN_TIRADOR` a la par
 * del spacer, así `recorrido + espacioSuperior = alto - ALTO_HANDLE`: el handle de abajo cae donde siempre.
 */
export function recorridoDesdeAlto(alto: number, insetTop: number, altoPieAbajo = 0): number {
  return Math.max(alto - ALTO_HANDLE - espacioSuperior(insetTop) - altoPieAbajo, 0);
}
/**
 * 🔴 **El alto se MIDE, no se pregunta.** Antes esto era
 * `const { height: ALTO_PANTALLA } = Dimensions.get('window')`, y estaba mal por dos motivos que se
 * suman:
 *
 * 1. Con **edge-to-edge** (default del SDK) la app dibuja detrás de las barras del sistema, así que
 *    esta raíz ocupa la pantalla ENTERA — pero `Dimensions.get('window')` devuelve sólo el área útil,
 *    sin la barra de navegación. Medido en el SM-A217M: display `720x1600`, área de app `720x1448`.
 *    **152 px de diferencia**, que es exactamente lo que el vidrio no cubría.
 * 2. Se leía UNA vez al cargar el módulo, así que no seguía rotaciones ni cambios de insets.
 *
 * El síntoma tenía dos caras y una sola causa: por esa franja de abajo **asomaba el escritorio**
 * (la última card de "Actividad reciente", opaca, fuera del vidrio) y el **composer quedaba
 * levantado** del borde real de la pantalla. Un solo defecto explicando las dos cosas.
 *
 * Ahora el panel es `absoluteFill` (cubre la raíz exactamente, sea cual sea) y el recorrido sale del
 * `onLayout` de la raíz. `Dimensions` ya no participa: preguntarle el alto de la pantalla a la
 * pantalla equivocada es el mismo error de siempre, disfrazado de constante.
 */
const RECORRIDO_SIN_MEDIR = 0;
/** Curva del diseño cuando el movimiento NO viene de un dedo: `.42s cubic-bezier(.2,.8,.2,1)`. */
const CONFIG_SNAP = { duration: 420, easing: Easing.bezier(0.2, 0.8, 0.2, 1) };
/**
 * Curva para cuando el movimiento **viene de un dedo**: un resorte que ARRANCA con la velocidad que
 * traía el gesto.
 *
 * 🔴 **Por qué no alcanza `withTiming` acá, que es la causa del defecto más difícil de esta sesión.**
 * `withTiming` no acepta velocidad inicial: ignora por completo cómo venía el movimiento y reinicia
 * con su propia curva, prácticamente desde cero. Si el dedo soltó el panel viajando a 3000 px/s, el
 * panel **frena en seco** y vuelve a acelerar. Eso, en un instante, se percibe como un retroceso —
 * el operador lo describió como *"amaga a volver, pero luego sigue"*.
 *
 * `dampingRatio: 1` es amortiguamiento crítico: llega al destino sin rebote, que en un panel importa
 * (un overshoot lo haría pasarse del borde). `duration` mantiene los .42s del diseño, así que la
 * sensación de tiempo no cambia — lo que cambia es que el arranque **empalma** con el dedo en vez de
 * cortarlo. Ver `swmansion-rn-gestures/continuous-gestures.md` §"Fling with Decay".
 */
// 🔴 Local A PROPÓSITO, no duplicación por descuido. Se intentó centralizarlas en
// `canonGlass` y la app reventó en device con `ReferenceError: Property 'VELOCIDAD_FLICK'
// doesn't exist`: estos valores se leen DENTRO de un worklet de Reanimated, que corre en el
// runtime de UI y no resuelve bindings importados de otro módulo como lo haría el de JS.
// documed las tiene locales en cada archivo por la misma razón. Si algún día se comparten,
// tiene que ser con valores inlineados por el plugin de Babel, no con un import.
const CONFIG_SNAP_GESTO = { duration: 420, dampingRatio: 1, overshootClamping: true };
const VELOCIDAD_FLICK = 500;
const UMBRAL_TAP = 5;
/** SM-P16: desplazamiento (px) hacia abajo desde el que el dedo, sobre el cuerpo, es un arrastre del panel. */
const UMBRAL_ACTIVAR_CUERPO = 12;
/** SM-P16: desplazamiento hacia ARRIBA (px) que descarta el arrastre del panel: es scroll de la lista o un toque. */
const UMBRAL_DESCARTAR_CUERPO = 8;

export type DecisionCuerpo = 'activar' | 'fallar' | 'esperar';

/**
 * SM-P16 — qué hace el Pan del CUERPO con cada movimiento del dedo. Pura y worklet (la corre el hilo de UI).
 *
 *  - Panel ABAJO (`panelY > 1`): el cuerpo es invisible, no hay nada que arrastrar desde acá → `fallar`.
 *  - Lista FUERA del tope: el dedo es del scroll → `fallar`.
 *  - Dedo hacia ARRIBA: empuja contenido, no baja el panel → `fallar`.
 *  - Dedo hacia ABAJO más que el umbral, con la lista en el tope → `activar`.
 *  - Todo lo demás → `esperar` (un toque quieto sigue siendo de la tarjeta/botón de adentro).
 */
export function decidirArrastreCuerpo(dy: number, enTope: boolean, panelY: number): DecisionCuerpo {
  'worklet';
  if (panelY > 1) return 'fallar';
  if (!enTope) return 'fallar';
  if (dy < -UMBRAL_DESCARTAR_CUERPO) return 'fallar';
  if (dy > UMBRAL_ACTIVAR_CUERPO) return 'activar';
  return 'esperar';
}
/**
 * Velocidad (px/s) a partir de la cual el gesto se considera un **flick**: un lanzamiento con
 * intención de dirección, no un arrastre que se soltó donde quedó.
 *
 * 🔴 **Por qué existe.** El snap decidía el destino proyectando la posición 120 ms hacia adelante y
 * comparándola contra la mitad del recorrido. Ese criterio le da todo el peso a la POSICIÓN y casi
 * ninguno a la INTENCIÓN, y se rompe justo donde más se nota: un flick corto y rápido disparado
 * cerca de un borde nunca llega a cruzar la mitad, por decidido que sea.
 *
 * El criterio canónico de cualquier bottom sheet separa las dos preguntas: si hubo flick, manda la
 * DIRECCIÓN del flick; si no lo hubo, manda el borde más cercano. 500 px/s es el umbral habitual —
 * bien por encima del arrastre lento (que ronda los 0-300) y bien por debajo de un flick real (que
 * en las mediciones dio entre 1000 y 5500).
 */

export interface PanelDeslizableProps extends PropsWithChildren {
  /** Capa 0 — contenido de fondo (escritorio de funciones). */
  fondo: ReactNode;
  /**
   * Señal para SUBIR el panel desde afuera: cada vez que este número cambia, la conversación vuelve
   * a tapar la pantalla. Lo usa el tile de chat del escritorio.
   *
   * 🔴 Es un contador y no un booleano `abierto` a propósito. Con un booleano, el estado del panel
   * pasaría a vivir en dos lugares — el gesto del dedo y el prop — y habría que sincronizarlos en
   * cada arrastre; la primera divergencia deja el panel visualmente arriba con el prop diciendo
   * "abajo", y el siguiente tap va para el lado equivocado. Un contador sólo dice *"subilo ahora"*:
   * el dueño del estado sigue siendo el gesto, que es quien lo ve de verdad.
   */
  senalSubir?: number;
  /**
   * La gemela de `senalSubir`: cada vez que este número cambia, la conversación BAJA y deja la base a la
   * vista. Lo usa «Volver al tablero» (`hitl a`): el emprendedor llegó al chat desde una tarjeta de Mi día
   * y la salida es la que muestra el prototipo (`index.html:2774`, `bajarChat`).
   *
   * Es el MISMO tipo de dueño que `senalSubir` —un evento externo, sin estado propio—, no un writer
   * nuevo atado a foco o layout. Avisa la bajada igual que el gesto (`alBajar`), así que la regla A
   * (el escritorio se cierra al bajar el chat) se cumple por la misma puerta.
   */
  senalBajar?: number;
  /**
   * Publica cuánto está desplegada la conversación (0 abajo, 1 arriba), para que `PantallaPrincipal` lo lea
   * al tocar «atrás». Sigue a `panelY` en el hilo de UI: no lo escribe, no es otro dueño.
   */
  progreso?: SharedValue<number>;
  /**
   * Avisa en el instante en que la conversación **EMPIEZA a bajar** (al soltar, no al terminar de
   * asentarse): quien sostenga una capa que no deba sobrevivir al chat bajado —el escritorio de
   * funciones, regla A del operador 2026-10-12: «al bajar el chat el escritorio se cierra, el reposo es
   * único: siempre Mi día»— se cierra EN PARALELO con la bajada, en vez de mostrarse abierto durante
   * 420 ms y recién después cerrarse.
   *
   * 🔴 Es un evento, no un estado asentado: con el estado al final de la animación,
   * la capa se vería abierta mientras el chat termina de bajar y se cerraría DESPUÉS — el defecto que
   * esto evita.
   */
  alBajar?: () => void;
  /**
   * Arrancar con el panel ABAJO, o sea con la base a la vista y la conversación asomando por el
   * borde inferior.
   *
   * 🔴 **Es el modelo de capas del sistema (Ola 4):** *«Base: Mi día. El copiloto habla primero»* —
   * la app abre en la portada del negocio, no adentro del chat. Hasta el 2026-09-18 abría con la
   * conversación tapando todo, que es lo que hacía que el emprendedor tuviera que deslizar para ver
   * cómo viene su negocio.
   *
   * No rompe el invariante de los dos dueños de `panelY` (el gesto y `senalSubir`): esto no es un
   * writer permanente, es la POSICIÓN INICIAL, y se aplica una sola vez —cuando el `onLayout` da la
   * primera medida real—, con un `ref` que lo impide de ahí en más. Un segundo writer atado al
   * layout sí reintroduciría la carrera que documenta el bloque de arriba.
   */
  arrancaAbajo?: boolean;
  /**
   * Cuánto del escritorio de funciones está abierto, de 0 a 1 (SM-I4, D1): con el escritorio abierto la tira
   * del chat sale por abajo y queda una sola solapa. Sólo se LEE al calcular el estilo, no escribe `panelY`:
   * no es un tercer dueño. Ver `translacionPanel`.
   */
  ocultarTira?: SharedValue<number>;
  /**
   * SM-N22 — lo que asoma BAJO el asa con el panel abajo (el campo de Mi día). El mapa pone la barrita de arrastre
   * INMEDIATAMENTE ENCIMA de «Escribí, o hablá…»; antes el campo vivía en el escritorio y el asa del panel quedaba
   * debajo. Va DENTRO del panel, absoluto bajo el asa, así que viaja con él (también cuando el escritorio de funciones
   * lo baja) sin un segundo dueño de posición. Con el panel arriba se desvanece (lo reemplaza el dock del chat).
   * Requiere `altoPieAbajo`: el recorrido se acorta en esa cantidad para que el campo no salga de pantalla.
   */
  pieAbajo?: ReactNode;
  /** Alto FIJO que reserva `pieAbajo` (no se mide ni se anima: ver `estiloSpacer`). Ausente = 0. */
  altoPieAbajo?: number;
  testID?: string;
}

/**
 * Dónde se dibuja el panel. Suma al recorrido el alto de la tira en proporción a `panelY`, y por eso con el
 * chat arriba (`panelY` 0) el escritorio abierto no lo corre. `altoTira` es lo que asoma con el chat abajo: el
 * handle más el spacer de la status bar.
 */
export function translacionPanel(
  panelY: number,
  recorrido: number,
  ocultarTira: number,
  altoTira: number,
): number {
  'worklet';
  if (recorrido <= 0) return panelY;
  return panelY + ocultarTira * altoTira * (panelY / recorrido);
}

/**
 * SM-P5 (device, 2026-11-05): dónde queda `panelY` cuando el `recorrido` CAMBIA con la app ya abierta.
 *
 * 🔴 **Con el teclado abierto el campo de Mi día desaparecía.** El teclado achica la ventana (`ADJUST_RESIZE`), el
 * `onLayout` baja `recorrido` (de ~819 a ~330) pero `panelY` se quedaba en el valor viejo, y `translacionPanel` no lo
 * limita: el panel se dibujaba a 819 px en una ventana de 925 → el campo quedaba DEBAJO del teclado. Se escribía sin
 * ver lo escrito. Medido en device con el build 7d278a2c: `mServedView=null`, captura sin campo sobre el teclado.
 *
 * Regla: si el panel estaba ABAJO (tocando el techo viejo) sigue al techo nuevo — baja con el teclado y vuelve al
 * cerrarlo —; en cualquier otra posición sólo se le prohíbe pasar del techo nuevo. La PRIMERA medida (`previo` 0) no
 * se toca: la posición inicial la fija el `onLayout` en el frame siguiente.
 */
export function panelYAlCambiarRecorrido(panelY: number, previo: number, nuevo: number): number {
  'worklet';
  if (previo <= 0 || nuevo <= 0) return panelY;
  if (panelY >= previo - 1) return nuevo;
  return Math.min(panelY, nuevo);
}

/** Cuánto está desplegada la conversación: 0 abajo (o sin medir: nace abajo), 1 arriba. */
export function progresoConversacion(panelY: number, recorrido: number): number {
  'worklet';
  if (recorrido <= 0) return 0;
  return Math.min(Math.max(1 - panelY / recorrido, 0), 1);
}

/**
 * Cuánto se ve el rótulo de abajo: 0 hasta el 40 % del recorrido, 1 desde el 60 %, y a la inversa el de arriba.
 *
 * 🔴 **SM-I6: lo decide la posición en el hilo de UI, no el estado de React.** El estado se fija al terminar la
 * animación y tiene que cruzar al hilo de JS: SM-G4 midió el chat en su lugar a +0,1 s de soltar y el rótulo
 * viejo hasta +2,6 s. Leído de `panelY` no puede quedar atrás del panel, y no agrega ningún render en pleno snap
 * (ver `alternar`). Sólo lee `panelY`: no es un dueño más.
 */
export function opacidadRotuloAbajo(panelY: number, recorrido: number): number {
  'worklet';
  if (recorrido <= 0) return 0;
  return Math.min(Math.max((panelY / recorrido - 0.4) / 0.2, 0), 1);
}

/**
 * 🔴 **El campo de Mi día NO viaja con la conversación (Martin 14/11/2026).** Hasta acá el campo y el micrófono
 * de Mi día (`pieAbajo`) subían pegados al asa y se iban desvaneciendo a mitad de camino. No tiene sentido que
 * se muevan: la conversación trae su PROPIO campo, en el mismo lugar. Ahora el de Mi día se queda quieto en el
 * borde de abajo mientras la hoja sube, y recién se apaga al final, cuando llega el del chat.
 *
 * El campo sigue viviendo DENTRO del panel (no se tocó el árbol ni los gestos: el arrastre desde la franja del
 * campo y el levantarse con el teclado dependen de eso). Lo que cambia es que se le resta el desplazamiento
 * del panel: `compensacionPie` es exactamente lo que el panel se movió desde su reposo de abajo. No compensa el
 * teclado (ahí el campo SÍ tiene que subir con el panel) ni la tira que se esconde al abrir las funciones
 * (en reposo la compensación es 0, así que el campo se va con la tira como siempre).
 */
export function compensacionPie(panelY: number, recorrido: number, ocultarTira: number, altoTira: number): number {
  'worklet';
  if (recorrido <= 0) return 0;
  return translacionPanel(recorrido, recorrido, ocultarTira, altoTira) - translacionPanel(panelY, recorrido, ocultarTira, altoTira);
}

/**
 * Cuánto se ve la conversación (su superficie y su contenido) mientras la hoja sube.
 *
 * 🔴 **Casi al instante (Martin 14/11/2026).** Antes aparecía recién entre el 60 % y el 40 % del recorrido
 * (`1 - opacidadRotuloAbajo`): durante la primera mitad del gesto subía una barra sola sobre Mi día y la hoja
 * «se materializaba» a mitad de camino. Ahora está entera a los 28 px de haber salido del reposo, así que lo
 * que el dedo levanta es una hoja desde el primer momento.
 *
 * En reposo abajo sigue en 0: ahí no puede quedar ninguna tarjeta detrás del campo (SM-N38). Arriba o sin
 * medir, 1: manda el chat (SM-I6).
 */
export function opacidadConversacion(panelY: number, recorrido: number): number {
  'worklet';
  if (recorrido <= 0) return 1;
  return Math.min(Math.max((recorrido - panelY) / 28, 0), 1);
}

/**
 * Cuánto se ve la pestaña de la línea: sólo con la conversación desplegada del todo (Martin 15/11). En el viaje
 * sube la línea sola; la pestaña aparece en los últimos 24 px, cuando la hoja ya llegó arriba. Sin medir, 1.
 */
export function opacidadPestana(panelY: number, recorrido: number): number {
  'worklet';
  if (recorrido <= 0) return 1;
  return Math.min(Math.max(1 - panelY / 24, 0), 1);
}

/**
 * Cuánto se ve el campo de Mi día ahora que no viaja: entero durante todo el recorrido, y se apaga en los
 * últimos 24 px, que es cuando el campo del chat termina de entrar desde abajo al mismo lugar. Con el panel
 * arriba (`panelY` 0) o sin medir, no se ve: ahí manda el campo del chat (mismo contrato que SM-I6).
 */
export function opacidadPieFijo(panelY: number, recorrido: number): number {
  'worklet';
  if (recorrido <= 0) return 0;
  return Math.min(Math.max(panelY / 24, 0), 1);
}

/**
 * SM-P5 (device 2026-11-06, build 3ff9c040): cuánto se levanta el panel para que el campo de Mi día (`pieAbajo`) quede
 * SOBRE el teclado.
 *
 * 🔴 **La causa NO era la que describe `panelYAlCambiarRecorrido`.** Con edge-to-edge el teclado no redimensiona la
 * ventana: medido con logs, un solo `onLayout` (al arrancar) y ninguno al abrir el teclado, o sea `recorrido` no cambia
 * y esa reacción nunca corre. El campo de Mi día no está en ningún `KeyboardAvoidingView` (el del chat y el de `DockFuncion`
 * sólo cubren a sus propios hijos), así que el teclado lo tapaba. Se levanta el alto que el teclado ocupa de la ventana
 * (`teclado` = alto de ventana − `screenY` del teclado, que es su tope real), en proporción a cuánto campo se ve
 * (`opacidadRotuloAbajo`): con el panel arriba el campo es el del chat y lo maneja su `KeyboardAvoidingView`, así que no
 * se suma.
 * 🔴 **No se usa `endCoordinates.height`**: Samsung emite un 2º `keyboardDidShow` con `height` 310 y el MISMO `screenY`
 * (495) que el 1º (height 358) — medido en device (scale 1,875, ventana 853 dp). Con 310 el campo quedaba 48 dp detrás
 * del teclado; `screenY` es el que no miente.
 * E1.119: la ventana incluye la franja de la barra del sistema, pero el panel ya termina por encima de ella
 * (`MargenBarraSistema`), así que a `teclado` hay que restarle ese margen o el campo queda despegado del teclado.
 * Limitación: si algún dispositivo SÍ achicara la ventana, `recorrido` bajaría y esto sumaría de más; no se midió ninguno.
 */
export function levantarPorTeclado(panelY: number, recorrido: number, teclado: number): number {
  'worklet';
  if (recorrido <= 0 || teclado <= 0) return 0;
  // SM-P12 punto 2: nunca levantar más que el recorrido — con más, el campo salía por arriba de la pantalla.
  return Math.min(teclado, recorrido) * opacidadRotuloAbajo(panelY, recorrido);
}

/** Un teclado real no ocupa más de esta fracción de la ventana (medido: 358 dp de 853 ≈ 42 %; tablets/splits, menos). */
export const TECLADO_MAX_FRACCION_VENTANA = 0.6;

/**
 * SM-P12 punto 2 (foto del operador, 2026-11-06 07:39): el campo de Mi día quedó PEGADO ARRIBA, por encima del
 * encabezado, con el teclado cerrado — el panel se levantó ~725 dp, el doble de los 358 dp del teclado medido. Un
 * `keyboardDidShow` con un `screenY` absurdo (≈ 0, un teclado flotante o un evento de Samsung fuera de orden) daba
 * `teclado` = alto de ventana y nada lo corregía. Una altura que ningún teclado tiene no es geometría de teclado:
 * se ignora (0) en vez de levantar el panel. 🔴 La causa del `screenY` absurdo NO está reproducida: esto acota el
 * daño, no la atribuye.
 */
export function alturaDeTecladoPlausible(alturaVentana: number, screenY: number): number {
  if (!(alturaVentana > 0) || !Number.isFinite(screenY)) return 0;
  const alto = alturaVentana - screenY;
  if (alto <= 0 || alto > alturaVentana * TECLADO_MAX_FRACCION_VENTANA) return 0;
  return alto;
}

/** Cada cuánto se reconcilia el alto del teclado con el foco real (sólo hace algo mientras el panel está levantado). */
export const RECONCILIAR_TECLADO_MS = 500;

/**
 * SM-P12 punto 2, DoD 4 — el panel tiene que VOLVER aunque el `keyboardDidHide` no llegue. El alto del teclado lo
 * escribe SÓLO un evento; si el `hide` se pierde, nada lo corregía y el panel quedaba levantado con el teclado
 * cerrado (la foto del operador). Un teclado levantando el panel exige un campo enfocado: sin foco, el alto vale 0.
 * 🔴 Límite medido: no cubre un `hide` perdido con el campo AÚN enfocado (ahí el foco lo baja el arreglo (a)).
 */
export function reconciliarTeclado(teclado: number, hayCampoEnfocado: boolean): number {
  return hayCampoEnfocado ? teclado : 0;
}

/**
 * 🔴 **Bloqueo durante la grabación (orden del operador, 2026-11-06; REVIERTE la decisión D6).** D6 había
 * omitido el guard de DocuMed argumentando que el dictado es un mensaje corto y no se puede «dejar corriendo».
 * Medido en device: sí se puede — se grababa en Mi día, se deslizaba al chat y el audio seguía corriendo sin
 * pantalla que lo mostrara. Ahora, mientras haya un audio sin resolver (grabando / pausado / listo, ver
 * `navegacion/capturaEnCurso`), el panel NO se mueve (ni arrastre ni toque en el asa) hasta que el usuario
 * lo envíe o lo cancele. El guard va en los callbacks de los gestos vía un shared value, no con `enabled`,
 * para no reconstruir los gestos.
 */
export function PanelDeslizable({
  fondo,
  children,
  senalSubir,
  senalBajar,
  progreso,
  alBajar,
  arrancaAbajo = false,
  ocultarTira,
  pieAbajo,
  altoPieAbajo = 0,
  testID,
}: PanelDeslizableProps) {
  const tema = useTema();
  const inercia = useInerteAlPerderFoco();
  const insets = useSafeAreaInsets();
  const insetTop = insets.top;
  // 0 = abierto (conversación tapa todo) · RECORRIDO_MAX = abajo (revela el escritorio).
  const panelY = useSharedValue(0);
  const inicio = useSharedValue(0);
  // Espejo en el hilo de UI de «hay un audio sin resolver»: los gestos lo leen sin reconstruirse (el `useMemo`
  // de abajo se arma UNA vez) y sin cruzar al hilo de JS en cada movimiento.
  const capturaViva = useSharedValue(false);
  const hayCaptura = useHayCapturaEnCurso();
  useEffect(() => {
    capturaViva.value = hayCaptura;
  }, [hayCaptura, capturaViva]);
  // SM-P16: `enTope` lo escribe la lista del cuerpo (vía contexto); `cuerpoY0` es dónde apoyó el dedo.
  const enTope = useSharedValue(true);
  const cuerpoY0 = useSharedValue(0);
  const cuerpoActivo = useSharedValue(false);
  const refGestoCuerpo = useRef<unknown>(null);
  const arrastreCuerpo = useMemo(() => ({ enTope, refGestoCuerpo }), [enTope, refGestoCuerpo]);
  // SM-P5: alto del teclado visible (0 = cerrado). Ver `levantarPorTeclado`. `keyboardDid*` porque Android no emite `Will*`.
  const teclado = useSharedValue(0);
  const margenBarra = useMargenBarraSistema();
  useEffect(() => {
    const abre = Keyboard.addListener('keyboardDidShow', (e) => {
      teclado.value = alturaDeTecladoPlausible(Dimensions.get('window').height, e.endCoordinates.screenY);
    });
    const cierra = Keyboard.addListener('keyboardDidHide', () => {
      teclado.value = 0;
      // SM-P12 punto 2: con «atrás» el IME se oculta pero el campo sigue ENFOCADO, y un tap siguiente no reabre
      // el teclado (medido 7/7 en el Samsung). `dismiss` baja el foco aunque el teclado ya esté oculto.
      Keyboard.dismiss();
    });
    // DoD 4: si el `hide` no llega, el alto no puede quedar pegado — se reconcilia con el foco real del campo.
    const reconciliador = setInterval(() => {
      if (teclado.value > 0) {
        teclado.value = reconciliarTeclado(teclado.value, TextInput.State.currentlyFocusedInput() != null);
      }
    }, RECONCILIAR_TECLADO_MS);
    return () => {
      abre.remove();
      cierra.remove();
      clearInterval(reconciliador);
    };
  }, [teclado]);
  /**
   * Recorrido real, medido con `onLayout` de la raíz. Vive en un shared value porque lo leen los
   * worklets del gesto (hilo de UI), no React.
   *
   * Arranca en 0 = "todavía no medí". Mientras valga 0, el gesto no puede bajar el panel: preferible
   * un panel que no se mueve durante el primer frame a uno que se desliza a una posición inventada.
   */
  const recorrido = useSharedValue(RECORRIDO_SIN_MEDIR);
  // Espejo en React del estado del panel, SÓLO para decirle al lector de pantalla cuál de los dos rótulos leer:
  // lo que se VE lo decide `opacidadRotuloAbajo`. Se actualiza vía `runOnJS` en cada snap; el drag en sí sigue
  // 100% en el hilo de UI (no re-renderiza).
  const [panelAbajo, setPanelAbajo] = useState(arrancaAbajo);
  /** Que la posición inicial se aplique UNA sola vez, en la primera medida. Ver `arrancaAbajo`. */
  const inicialAplicada = useRef(false);

  /** Por `ref`: el gesto se construye UNA vez y no puede depender de un callback inline de quien nos monta. */
  const alBajarRef = useRef(alBajar);
  useEffect(() => {
    alBajarRef.current = alBajar;
  }, [alBajar]);
  /**
   * E1.146: Mi día y el chat tienen cada uno su campo, y el que se deja de ver no suelta el foco solo: el teclado
   * queda abierto y lo que se escribe cae en el campo escondido. Se suelta ANTES de mover el panel, para que nada
   * de lo tecleado durante la animación se pierda.
   */
  const soltarTeclado = useCallback(() => Keyboard.dismiss(), []);
  const avisarBajada = useCallback(() => {
    alBajarRef.current?.();
  }, []);

  /**
   * ⚠️ **NO agregar un writer de `panelY` atado al foco (`useFocusEffect`).** Se probó (2026-07-20)
   * para arreglar un supuesto "panel clavado al volver de un glass", y CLAVÓ el chat principal: metía
   * un tercer dueño que pisaba `panelY` en cada foco (o sea en cada apertura/cierre de glass), leyendo
   * `recorrido`/`panelAbajo` que podían estar sin actualizar, y peleando con el gesto. El "clavado al
   * volver" que decía arreglar no existía: `PanelDeslizable` NO se desmonta cuando se abre un glass
   * (el glass se monta encima), así que `panelY` conserva su valor y el panel queda donde se dejó.
   *
   * 🔴 **Invariante: a `panelY` la mueven el gesto y las señales externas (`senalSubir`, y su gemela
   * `senalBajar`: el mismo canal, la otra dirección).** Aparte sólo escriben la posición inicial y la reacción al
   * cambio de techo (`recorrido`). Un writer nuevo (foco, efecto de sincronización) reintroduce la carrera. Si vuelve
   * a aparecer un desajuste real al navegar, se instrumenta y se busca la causa; NO se agrega otro writer.
   *
   * 🔴 E1.166: el que escribe `panelY` corta la animación en curso y su aviso de fin llega con `finished = false`.
   * Por eso la reacción avisa ella misma el estado, que decide quién recibe los toques (`pointerEvents`).
   */

  const asentarAbajo = useCallback(() => {
    'worklet';
    // El techo pudo cambiar durante la bajada (la barra de Android se oculta al cerrar el teclado).
    if (panelY.value !== recorrido.value) panelY.value = recorrido.value;
    runOnJS(setPanelAbajo)(true);
  }, [panelY, recorrido, setPanelAbajo]);

  // Sube el panel cuando llega la señal. Se ignora el primer render (`senalSubir` inicial): montar
  // la pantalla no es un pedido de subir, y el panel ya arranca arriba.
  const senalPrevia = useRef(senalSubir);
  useEffect(() => {
    if (senalSubir === undefined || senalSubir === senalPrevia.current) return;
    senalPrevia.current = senalSubir;
    if (panelY.value > 0) soltarTeclado(); // con el chat ya arriba, el teclado es suyo
    // Mismo criterio que el snap del gesto: el estado se actualiza cuando la animación TERMINA,
    // para no commitear el árbol de React mientras el panel se está moviendo.
    panelY.value = withTiming(0, CONFIG_SNAP, (finished) => {
      if (finished) runOnJS(setPanelAbajo)(false);
    });
  }, [senalSubir, panelY, setPanelAbajo, soltarTeclado]);

  // Baja el panel cuando llega la señal. Mismo criterio que la de subir: el primer render no cuenta y el
  // estado se asienta cuando la animación TERMINA. Sin recorrido medido no se inventa un destino (igual
  // que `alternar`). La bajada se AVISA antes de animar, como en el gesto, para que el escritorio se cierre
  // en paralelo y no después.
  const senalBajarPrevia = useRef(senalBajar);
  useEffect(() => {
    if (senalBajar === undefined || senalBajar === senalBajarPrevia.current) return;
    senalBajarPrevia.current = senalBajar;
    const max = recorrido.value;
    if (max <= 0) return;
    soltarTeclado();
    avisarBajada();
    panelY.value = withTiming(max, CONFIG_SNAP, (finished) => {
      if (finished) asentarAbajo();
    });
  }, [senalBajar, panelY, recorrido, avisarBajada, soltarTeclado, asentarAbajo]);

  // 🔴 **El `useMemo` no es una optimización: Gesture Handler v2 lo exige.** Sin él se construye un
  // objeto de gesto NUEVO en cada render y `GestureDetector` re-adjunta el recognizer, que pierde su
  // estado. Si eso ocurre con el dedo apoyado, `translationY` vuelve a 0 mientras `inicio.value`
  // sigue marcando dónde empezó el arrastre, así que `inicio + translationY` devuelve el panel a su
  // punto de partida por un instante — el defecto se percibe como "el panel salta, se maximiza y
  // sigue bajando".
  //
  // `alternar` vive DENTRO del memo a propósito: si quedara afuera se recrearía en cada render y,
  // como dependencia, invalidaría el memo en cada render — o sea el `useMemo` no serviría de nada,
  // que es la forma más común de "memoizar" sin memoizar. Sólo usa shared values y
  // `setPanelAbajo`, todos estables, así que no necesita estar afuera.
  //
  // Las dependencias son shared values estables (`useSharedValue` devuelve el mismo objeto entre
  // renders) + `setPanelAbajo` (estable, deps `[]`), así que el gesto se construye UNA sola vez.
  const gestos = useMemo(() => {
    const alternar = () => {
      'worklet';
      const max = recorrido.value;
      if (max <= 0) return; // sin medir todavía: no inventamos un destino
      const destino = panelY.value < max / 2 ? max : 0;
      // 🔴 `setPanelAbajo` va en el CALLBACK de la animación, no al lado. Llamarlo acá al lado
      // dispara un render de React en pleno snap, y un render es un commit del shadow tree: la vista
      // se re-aplica desde el árbol de React, donde `styles.panel` no tiene transform — el panel
      // salta arriba por un cuadro. `finished` es false si otra escritura cortó a esta (otra animación, el dedo o
      // la reacción al cambio de techo): el estado lo fija quien cortó, y pisarlo dejaría el espejo mintiendo.
      runOnJS(soltarTeclado)();
      if (destino === max) runOnJS(avisarBajada)();
      panelY.value = withTiming(destino, CONFIG_SNAP, (finished) => {
        if (!finished) return;
        if (destino === max) asentarAbajo();
        else runOnJS(setPanelAbajo)(false);
      });
    };

    // 🔴 SM-N38b — UN solo comportamiento de arrastre, DOS superficies que lo llevan. Un objeto `Gesture` no
    // puede colgar de dos `GestureDetector`, así que el Pan se FABRICA: el del asa (la línea + el agarre hacia
    // arriba) y el del pie (el campo «Escribile a Odobi» que asoma debajo con el panel abajo) salen de la misma
    // función y comparten shared values, o sea el mismo arrastre. Antes el pie quedaba FUERA del detector: el
    // dedo sobre el campo no arrastraba, sólo lo hacía sobre la línea de 13 dp (hallazgo del operador, 2026-11-03).
    const crearPan = () => Gesture.Pan()
      // `onBegin` (al APOYAR el dedo), no `onStart` (al activarse el recognizer, ya pasado su umbral
      // de desplazamiento): es el patrón que documenta Software Mansion. Con `onStart`, el primer
      // `onUpdate` llega con un `translationY` que ya acumuló el umbral, y el panel arranca de un
      // saltito en vez de seguir al dedo desde el primer píxel.
      .onBegin(() => {
        inicio.value = panelY.value;
      })
      .onUpdate((e) => {
        if (capturaViva.value) return; // orden 2026-11-06: con un audio sin resolver el panel no se mueve
        // `none` mientras arrastra: seguimos el dedo 1:1, con clamp a [0, MAX].
        panelY.value = Math.min(Math.max(inicio.value + e.translationY, 0), recorrido.value);
      })
      .onEnd((e) => {
        if (capturaViva.value) return; // ni el toque (alternar) ni el flick: el panel queda donde está
        // 🔴 **Un lanzamiento rápido NO es un toque, por poco que se haya desplazado.** El chequeo
        // miraba sólo `translationY`, y un flick corto y veloz llega acá con el desplazamiento casi
        // en cero: el dedo se levanta antes de que el gesto acumule recorrido. Un toque de verdad es
        // quieto en AMBAS cosas: poco desplazamiento **y** poca velocidad.
        if (Math.abs(e.translationY) < UMBRAL_TAP && Math.abs(e.velocityY) < VELOCIDAD_FLICK) {
          // Toque casi sin desplazamiento Y sin impulso → toggle.
          alternar();
          return;
        }
        const max = recorrido.value;
        if (max <= 0) return;
        // Un flick decide por DIRECCIÓN; sin flick, gana el borde más cercano. Ver `VELOCIDAD_FLICK`:
        // mezclar ambas cosas en una sola proyección hacía que un lanzamiento claro hacia abajo
        // volviera arriba por no llegar a la mitad del recorrido.
        const destino =
          Math.abs(e.velocityY) > VELOCIDAD_FLICK
            ? e.velocityY > 0
              ? max
              : 0
            : panelY.value > max / 2
              ? max
              : 0;
        // Un arrastre que vuelve a su lugar no cambia de campo: ahí el teclado sigue.
        if (destino > 0 !== inicio.value > 0) runOnJS(soltarTeclado)();
        if (destino === max) runOnJS(avisarBajada)();
        panelY.value = withSpring(
          destino,
          { ...CONFIG_SNAP_GESTO, velocity: e.velocityY },
          (finished) => {
            if (!finished) return;
            if (destino === max) asentarAbajo();
            else runOnJS(setPanelAbajo)(false);
          }
        );
      });

    return {
      // SM-N38: la zona de arrastre del asa crece HACIA ARRIBA hasta `ALTO_ZONA_ARRASTRE` (la misma pestaña de
      // 44 dp del tirador de Mi día que funciona) SIN mover lo visible: `ALTO_HANDLE` está en la aritmética del
      // layout. Hacia arriba solo hay el spacer de status bar del propio panel, así que no le roba toques.
      gestoAsa: crearPan().hitSlop({ top: holguraArrastreArriba(insetTop) }),
      // El pie lleva el MISMO Pan sin holgura: su superficie ya es toda la franja del campo.
      gestoPie: crearPan(),
      // Martin 15/11: con la conversación arriba, TODA la pestaña de vidrio baja el panel, no sólo la línea.
      gestoPestana: crearPan(),
      // SM-P16: el MISMO arrastre sobre el CUERPO (la conversación). Activación MANUAL: el recognizer no se activa
      // solo al pasar un umbral —eso le quitaría el scroll a la lista—, sino cuando `decidirArrastreCuerpo` lo
      // decide (panel arriba, lista en su tope, dedo hacia abajo). Mientras no se active, el dedo es de la lista o
      // de la tarjeta de adentro; al activarse, el panel sigue al dedo y la lista (en su tope) no tiene a dónde ir.
      gestoCuerpo: crearPan()
        .manualActivation(true)
        // El scroll nativo de la lista y este Pan corren A LA VEZ (quién se queda con el dedo lo decide
        // `decidirArrastreCuerpo`, vía `activate()`/`fail()`). La simultaneidad la declara la LISTA con
        // `simultaneousHandlers={refGestoCuerpo}`: ver `ArrastreCuerpo.refGestoCuerpo`.
        .withRef(refGestoCuerpo as never)
        // 🔴 `'worklet'` EXPLÍCITO: el plugin de Babel sólo auto-workletiza las cadenas que ARRANCAN en
        // `Gesture.Pan()`; éstas cuelgan de `crearPan()`, y sin la directiva el handler tira «Some of the
        // callbacks in the gesture are worklets and some are not» (medido en device, 2026-11-06).
        .onTouchesDown((e) => {
          'worklet';
          cuerpoY0.value = e.allTouches[0]?.absoluteY ?? 0;
          cuerpoActivo.value = false;
        })
        .onTouchesMove((e, estado) => {
          'worklet';
          // 🔴 La decisión vale SOLO hasta activarse. Ya activo, el panel se mueve (`panelY > 1`) y la misma
          // regla devolvería `fallar` en el movimiento siguiente: mataría el arrastre a mitad de camino (medido
          // en device: `activar` con panelY=0 y, un movimiento después, `fallar` con panelY=320).
          if (cuerpoActivo.value) return;
          if (capturaViva.value) {
            estado.fail(); // con un audio sin resolver el cuerpo no arrastra el panel; el scroll de la lista sigue
            return;
          }
          const dy = (e.allTouches[0]?.absoluteY ?? cuerpoY0.value) - cuerpoY0.value;
          const decision = decidirArrastreCuerpo(dy, enTope.value, panelY.value);
          if (decision === 'activar') {
            cuerpoActivo.value = true;
            estado.activate();
          } else if (decision === 'fallar') estado.fail();
        }),
    };
  }, [panelY, inicio, recorrido, setPanelAbajo, asentarAbajo, avisarBajada, soltarTeclado, insetTop, cuerpoY0, cuerpoActivo, enTope, refGestoCuerpo, capturaViva]);
  const { gestoAsa, gestoPie, gestoPestana, gestoCuerpo } = gestos;

  // SM-P5: el techo del recorrido cambia cuando entra/sale el teclado; `panelY` lo sigue si estaba abajo. En el hilo
  // de UI (no en el `onLayout`: ahí una escritura se pierde, ver más abajo) y sin estado de React.
  useAnimatedReaction(
    () => recorrido.value,
    (actual, previo) => {
      if (previo == null) return;
      const y = panelYAlCambiarRecorrido(panelY.value, previo, actual);
      if (y === panelY.value) return;
      // Escribir `panelY` corta la animación en curso y su aviso de fin no llega. Acá el panel siempre quedó en el techo.
      panelY.value = y;
      runOnJS(setPanelAbajo)(true);
    },
  );

  useAnimatedReaction(
    () => progresoConversacion(panelY.value, recorrido.value),
    (p) => {
      if (progreso != null) progreso.value = p;
    },
  );

  // E1.146: «Tus funciones» también se lleva el campo de Mi día (ver `translacionPanel`).
  useAnimatedReaction(
    () => (ocultarTira?.value ?? 0) > 0.01,
    (tapado, antes) => {
      if (tapado && antes === false) runOnJS(soltarTeclado)();
    },
  );

  // SM-N22: con el panel abajo se ve el campo de Mi día (`pieAbajo`) y el chat se oculta; arriba, al revés. Mismo
  // criterio que los rótulos: lo decide `panelY` en el hilo de UI, no un estado de React.
  // Martin 14/11: el campo de Mi día ya no se desvanece a mitad de camino ni viaja con el asa — ver `compensacionPie`.
  // El scrim está anclado a la pantalla (no al panel): sólo necesita la opacidad.
  const estiloScrimAbajo = useAnimatedStyle(() => ({ opacity: opacidadPieFijo(panelY.value, recorrido.value) }));
  // En el viaje no hay pestaña, así que el aire que el hilo le reserva sería un hueco bajo la línea: el contenido
  // sube ese tramo y vuelve a su lugar a la par que la pestaña aparece. Transform, no layout.
  const estiloContenido = useAnimatedStyle(() => ({
    flex: 1,
    opacity: opacidadConversacion(panelY.value, recorrido.value),
    transform: [{ translateY: -AIRE_PESTANA * (1 - opacidadPestana(panelY.value, recorrido.value)) }],
  }));

  const estiloSuperficie = useAnimatedStyle(() => ({ opacity: opacidadConversacion(panelY.value, recorrido.value) }));
  // La línea baja a su lugar dentro de la pestaña a la par que la pestaña aparece.
  const estiloLinea = useAnimatedStyle(() => ({
    transform: [{ translateY: BAJADA_LINEA * opacidadPestana(panelY.value, recorrido.value) }],
  }));
  const estiloPestana = useAnimatedStyle(() => ({ opacity: opacidadPestana(panelY.value, recorrido.value) }));

  const altoTira = ALTO_HANDLE + espacioSuperior(insets.top) + altoPieAbajo;
  const estiloPieAbajo = useAnimatedStyle(() => ({
    opacity: opacidadPieFijo(panelY.value, recorrido.value),
    transform: [{ translateY: compensacionPie(panelY.value, recorrido.value, ocultarTira?.value ?? 0, altoTira) }],
  }));
  const estiloPanel = useAnimatedStyle(() => ({
    transform: [
      {
        translateY:
          translacionPanel(panelY.value, recorrido.value, ocultarTira?.value ?? 0, altoTira) -
          levantarPorTeclado(panelY.value, recorrido.value, teclado.value - margenBarra),
      },
    ],
  }));

  /**
   * Clearance de la status bar: el handle tiene que caer DEBAJO del reloj cuando el panel está
   * arriba, y la tira de abajo tiene que medir exactamente una card (`ALTO_HANDLE`), sin espacio
   * muerto.
   *
   * 🔴 **Antes esto se lograba ANIMANDO `height`** (de `insets.top` a 0 según `panelY`), y era la
   * causa de un defecto que costó días: *«se desliza, salta, se maximiza un instante y sigue
   * bajando»*.
   *
   * `height` es una propiedad de LAYOUT. Software Mansion lo marca como anti-patrón explícito
   * (`references/animations/animations-performance.md` §"Prefer Non-Layout Properties"): animarla
   * fuerza un layout pass por frame, y cada layout pass es un **commit del shadow tree**. En la New
   * Architecture, un commit re-aplica la vista desde el árbol de React — y en el árbol de React
   * `styles.panel` NO tiene transform, o sea `translateY: 0`, o sea **el panel arriba, tapando la
   * pantalla**. Un cuadro, hasta que Reanimated lo vuelve a pisar. Es el mismo mecanismo que la
   * documentación describe como *"flickering on the New Architecture"*.
   *
   * **La solución no necesita animar nada.** El spacer queda FIJO en `insets.top` y el recorrido se
   * acorta en esa misma cantidad. La geometría final es idéntica:
   *
   *     handle_top (abajo) = panelY_max + insets.top = (alto - ALTO_HANDLE - insets.top) + insets.top
   *                        = alto - ALTO_HANDLE          ← la tira mide exactamente una card ✓
   *     handle_top (arriba) = 0 + insets.top             ← el handle cae debajo del reloj ✓
   *
   * Mismo resultado visual, cero propiedades de layout animadas, cero commits durante el arrastre.
   */
  const estiloSpacer = { height: espacioSuperior(insets.top) };
  const altoPestana = espacioSuperior(insets.top) + ALTO_HANDLE + AIRE_PESTANA;

  return (
    /* El lienzo es un DEGRADÉ ASCENDENTE (`CLAUDE.md` §5): arena abajo, crema arriba. No es un
       adorno — el fondo plano fue justamente el diagnóstico del 19/08 («insulso»), y el degradé es
       lo que permite que las superficies de arriba no necesiten borde.
       ⚠️ Invertirlo al estilo Quizlet (tinte arriba) SE PROBÓ Y SE DESCARTÓ el 20/08. `fondoDegradado`
       viene `[pie, cabeza]`, así que el gradiente va de abajo hacia arriba: `start` abajo. */
    <LinearGradient
      colors={tema.color.fondoDegradado}
      start={{ x: 0.5, y: 1 }}
      end={{ x: 0.5, y: 0 }}
      style={styles.raiz}
      testID={testID}
      /**
       * 🔴 **Con una función abierta encima, este escritorio deja de existir para el lector de
       * pantalla.** Las funciones entran como `transparentModal`, así que esta pantalla sigue montada
       * a propósito —es lo que se ve a través del vidrio—, y el árbol de accesibilidad **no sabe nada
       * de opacidad**: para él los seis tiles de atrás siguen disponibles y activables. Medido por
       * backend en un `uiautomator dump` con el formulario de cliente abierto: los seis, con nombre.
       * Ver `inerteAlPerderFoco`.
       */
      {...inercia}
      // 🔴 La medida REAL de lo que el panel tiene que cubrir. Es la raíz de esta pantalla, así que
      // incluye lo que el edge-to-edge agrega y que `Dimensions.get('window')` no ve.
      onLayout={(e) => {
        // Se resta también `insets.top` porque el spacer superior ya no colapsa: es fijo. Ver el
        // comentario de `estiloSpacer` — la resta es lo que mantiene la tira de abajo del tamaño de
        // una card ahora que el spacer no se anima.
        // 🔴 Este `onLayout` es el ÚNICO escritor del techo del clamp del arrastre. Se instrumentó el
        // 2026-07-21 sospechando que al volver de un glass volvía a medir 0 (lo que dejaría el panel
        // clampeado a [0,0], o sea muerto): medido en device, NO ocurre — `recorrido` se fija en 819
        // al montar y no vuelve a cambiar. La causa del "panel bloqueado" era otra, ver
        // `PantallaPrincipal.alFuncion`. Queda escrito para que nadie vuelva a sospechar de acá.
        const medido = recorridoDesdeAlto(e.nativeEvent.layout.height, insets.top, altoPieAbajo);
        recorrido.value = medido;
        // La posición inicial necesita el recorrido medido: antes de esta primera medida, "abajo" no
        // es ningún número. Sin animación — el panel no se "desliza" al abrir la app, ya nace ahí.
        //
        // 🔴 **Se usa `medido`, NO `recorrido.value`.** Leer el shared value en el hilo JS inmediatamente
        // después de escribirlo devuelve el valor VIEJO (la escritura viaja al hilo de UI y la lectura no
        // espera): con `recorrido.value > 0` el panel arrancaba ARRIBA en 3/3 arranques en frío con el hint
        // diciendo «Escribile a Odobi» (DEVICE15 H3). Medido con un `console.log` en este mismo `onLayout`:
        // `h=853 insetsTop=24 recorrido=0` — un único layout, y el `if` nunca entraba.
        //
        // 🔴 **La escritura va en el frame SIGUIENTE (`requestAnimationFrame`), no en el `onLayout`.** En
        // el camino «cerrar sesión → Entrar con otra cuenta → login» (mismo proceso, `PanelDeslizable`
        // nuevo) el valor llegaba al modelo —`panelY` 0 → 773,33 en el hilo de UI, `recorrido` 773,33,
        // sin escrituras posteriores— pero la VISTA nativa quedaba en `translateY` 0: chat arriba con el
        // hint «Escribile a Odobi» y el gesto del asidero «no bajaba» porque operaba sobre un modelo que
        // ya creía estar abajo. La escritura hecha dentro del `onLayout` se pierde; diferida un frame
        // aplica. Medido en device (3/3 re-logins con la escritura diferida; antes, 2/2 arriba) y el
        // arranque en frío sigue abajo. Causa de fondo no aislada (update de estilo animado que no llega
        // a la vista durante el montaje): por eso queda el comentario y no un «arreglo definitivo».
        if (arrancaAbajo && !inicialAplicada.current && medido > 0) {
          inicialAplicada.current = true;
          requestAnimationFrame(() => {
            panelY.value = medido;
          });
        }
      }}
    >
      {/* Capas -1 y 0: lo que se ve, atenuado, a través del vidrio de la Capa 1. */}
      <View style={StyleSheet.absoluteFill}>
        {/* Capa -1 — zonas de luz del fondo (`--dm-phonebg`), lo más profundo. El escritorio (Capa 0) es
            transparente, así que este glow se ve detrás de él y, difuso, a través del vidrio de la Capa 1. */}
        <FondoIluminado />
        {/* Capa 0 — escritorio (fondo, estático). */}
        <View style={StyleSheet.absoluteFill}>{fondo}</View>
      </View>

      {/* SM-N38: el MISMO scrim del chat (`ScrimDock`), ANCLADO AL BORDE DE PANTALLA (`bottom: 0`, como
          `chat-dock-flotante`) y fuera del panel que se desliza: su extremo opaco (0.9) coincide siempre con el
          borde de la pantalla y no hay canto que ver. Dentro de la caja acotada del pie (top + height) el borde de
          abajo caía a mitad de pantalla durante el arrastre y mostraba un salto de color (medido en device).
          Hereda la opacidad de `panelY` (`estiloPieAbajo`): arriba y a mitad del recorrido no existe. */}
      {pieAbajo != null && (
        <Animated.View
          testID="panel-pie-scrim-dock"
          pointerEvents="none"
          style={[styles.scrimAbajo, { height: altoPieAbajo }, estiloScrimAbajo]}
        >
          <ScrimDock testID="panel-pie-scrim" />
        </Animated.View>
      )}

      {/* Capa 1 — conversación en cristal, deslizable. */}
      {/* Abajo, el panel es transparente y queda encima del final de Mi día: sus capas no toman el toque
          (`box-none`), sólo sus hijos —la línea y el campo—. Si no, el tramo vacío sobre la línea se quedaba con
          el toque de la última tarjeta de «Para hoy» (Martin 15/11). Arriba vuelve a ser una hoja opaca. */}
      <Animated.View testID="panel-capa" pointerEvents={panelAbajo ? 'box-none' : 'auto'} style={[styles.panel, estiloPanel]}>
        <CristalVidrio
          nivel="conversacion"
          style={styles.cristal}
          sinFondo={pieAbajo != null}
          pointerEvents={panelAbajo ? 'box-none' : 'auto'}
        >
          {/* SM-N38: la superficie del panel es una capa propia cuya opacidad la decide `panelY` (no animamos
              layout): con el panel abajo no queda tarjeta detrás del campo y «Para hoy» se ve entera. */}
          {pieAbajo != null && (
            <Animated.View
              testID="panel-superficie"
              pointerEvents="none"
              style={[StyleSheet.absoluteFill, styles.superficie, { backgroundColor: tema.color.fondo, borderColor: tema.glass.bd }, estiloSuperficie]}
            />
          )}
          {/* SM-N38: NO hay capa de fondo detrás del campo colapsado. Se probó `panel-fondo-plano` (#1487) y en
              device pintaba un bloque de esquinas redondeadas (el radio 40 del cristal) sobre «Para hoy»: un plano
              sobre un degradé muestra su canto aunque el color coincida. El chat no tiene esa capa; Mi día tampoco. */}
          {/* La pestaña de la línea. Sólo existe con la conversación arriba del todo: en el viaje sube la línea
              sola (`opacidadPestana`). */}
          <Animated.View
            testID="panel-pestana"
            pointerEvents="none"
            style={[styles.pestana, elevacion(tema.color.sombra), { height: altoPestana }, estiloPestana]}
          >
            <View style={[styles.vidrioPestana, { borderColor: tema.color.superficie }]}>
              {Platform.OS === 'ios' && (
                <BlurView intensity={36} tint={tema.glass.esLight ? 'light' : 'dark'} style={StyleSheet.absoluteFill} />
              )}
              {/* El velo: en iOS apenas tiñe el desenfoque; en Android no hay desenfoque, así que casi tapa. */}
              <View
                testID="panel-pestana-velo"
                style={[StyleSheet.absoluteFill, { backgroundColor: tema.color.superficie, opacity: Platform.OS === 'ios' ? 0.38 : 0.94 }]}
              />
            </View>
          </Animated.View>
          {/* Spacer de status bar (fijo) — no intercepta toques. */}
          <Animated.View style={[estiloSpacer, styles.sobreHilo]} pointerEvents="none" />
          {/* La zona de agarre de la pestaña: transparente, encima del hilo y del tamaño del vidrio. Sólo con el
              panel arriba: abajo no hay pestaña y este rectángulo taparía el final de Mi día. La línea, que va
              después, queda por encima y conserva su propio gesto. */}
          <GestureDetector gesture={gestoPestana}>
            <View
              testID="panel-pestana-agarre"
              collapsable={false}
              pointerEvents={panelAbajo ? 'none' : 'auto'}
              style={[styles.agarrePestana, { height: altoPestana }]}
            />
          </GestureDetector>
          <GestureDetector gesture={gestoAsa}>
            <View
              style={[styles.zonaHandle, styles.sobreHilo]}
              testID="panel-handle"
              accessible
              accessibilityRole="button"
              accessibilityLabel={panelAbajo ? 'Subir la conversación' : 'Bajar a Mi día'}
            >
              <Animated.View style={[styles.barraHandle, { backgroundColor: tema.glass.pill }, estiloLinea]} />
            </View>
          </GestureDetector>
          <View style={styles.airePestana} pointerEvents="none" />
          <GestureDetector gesture={gestoCuerpo}>
            {/* Abajo, la conversación no recibe toques: desde que sube hasta el borde (pestaña de vidrio) su tramo
                de arriba cae sobre el final de Mi día, y aunque no se vea se quedaba con el toque de la última
                tarjeta de «Para hoy» (Martin 15/11). */}
            <Animated.View
              testID="panel-contenido"
              pointerEvents={panelAbajo ? 'none' : 'auto'}
              style={[estiloContenido, { marginTop: -altoPestana }]}
            >
              <ArrastreCuerpoContext.Provider value={arrastreCuerpo}>{children}</ArrastreCuerpoContext.Provider>
            </Animated.View>
          </GestureDetector>
          {pieAbajo != null && (
            <Animated.View
              testID="panel-pie-abajo"
              pointerEvents={panelAbajo ? 'auto' : 'none'}
              style={[styles.pieAbajo, { top: espacioSuperior(insets.top) + ALTO_HANDLE, height: altoPieAbajo }, estiloPieAbajo]}
            >
              {/* SM-N38b: el arrastre vale en TODA la franja del campo, no sólo en la línea. El toque sobre el
                  campo sigue siendo del `Pressable` de adentro (`onTocarCampo`): el Pan sólo se activa al moverse más
                  que su slop y ahí cancela el toque; quieto, el dedo es del campo. `collapsable={false}` para que el
                  detector tenga una vista nativa propia a la que colgarse. */}
              <GestureDetector gesture={gestoPie}>
                <View style={styles.pieGesto} collapsable={false} testID="panel-pie-gesto">
                  {pieAbajo}
                </View>
              </GestureDetector>
            </Animated.View>
          )}
        </CristalVidrio>
      </Animated.View>
    </LinearGradient>
  );
}

const styles = StyleSheet.create({
  raiz: { flex: 1 },
  // `absoluteFill` (top/right/bottom/left: 0) en vez de un alto fijo: el vidrio cubre EXACTAMENTE la
  // raíz, mida lo que mida. Con un alto tomado de `Dimensions` quedaba corto y por esa franja asomaba
  // el escritorio -- ver el comentario de `RECORRIDO_SIN_MEDIR` arriba.
  panel: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: 3 },
  cristal: { flex: 1 },
  superficie: { borderTopLeftRadius: 40, borderTopRightRadius: 40, borderTopWidth: 1 },
  // Arriba copia el radio de la superficie del panel; abajo, el redondeo propio de la pestaña.
  pestana: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    borderTopLeftRadius: 40,
    borderTopRightRadius: 40,
    borderBottomLeftRadius: 28,
    borderBottomRightRadius: 28,
    zIndex: 1,
  },
  // Recorta el desenfoque a la forma de la pestaña; el filo claro de abajo es el canto del vidrio.
  vidrioPestana: {
    flex: 1,
    overflow: 'hidden',
    borderTopLeftRadius: 40,
    borderTopRightRadius: 40,
    borderBottomLeftRadius: 28,
    borderBottomRightRadius: 28,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  agarrePestana: { position: 'absolute', top: 0, left: 0, right: 0, zIndex: 2 },
  // Lo que va por encima del hilo, que ahora llega hasta el borde de arriba.
  sobreHilo: { zIndex: 2 },
  airePestana: { height: AIRE_PESTANA },
  pieAbajo: { position: 'absolute', left: 0, right: 0, zIndex: 3 },
  pieGesto: { flex: 1 },
  scrimAbajo: { position: 'absolute', left: 0, right: 0, bottom: 0, zIndex: 2 },
  // SM-N38: sólo la línea — `.grip{padding:6px 0 2px}` del prototipo (6 + 5 + 2 = ALTO_HANDLE).
  zonaHandle: { height: ALTO_HANDLE, alignItems: 'center', paddingTop: 6 },
  // barra del handle (diseño: 44×5, radio 3).
  barraHandle: { width: 44, height: 5, borderRadius: 3 },
});
