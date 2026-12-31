/**
 * `PanelFunciones` — el escritorio de funciones **colgado del borde de arriba**, sobre la base.
 *
 * 🔴 **Es la mitad que faltaba del modelo de capas** (`odobi-ui/CLAUDE.md` §Modelo de capas):
 * *«Dos gestos verticales OPUESTOS, uno por borde: arriba trae el escritorio de funciones, abajo
 * trae la conversación. No compiten por el mismo movimiento: se reparten el eje.»*
 *
 * Hasta el 2026-09-18 mobile tenía un solo gesto y dos capas: el escritorio ERA el fondo y la
 * conversación se deslizaba sobre él. Mi día vivía como una ruta más del grid, o sea que la pantalla
 * que el sistema define como la base se alcanzaba entrando a una función. Acá se invierte: la base es
 * Mi día (`children`), el escritorio pasa a ser esta capa, y la conversación sigue siendo la de
 * `PanelDeslizable`, que va por encima de las dos.
 *
 * **Siempre asoma su borde** (`ALTO_PESTANA`), y eso es deliberado: como la capa vecina se ve, la
 * posición se lee sin ningún indicador de estado. La pestaña además es **tocable**, no sólo
 * arrastrable — WCAG 2.5.1 pide una alternativa de un solo puntero para cualquier función que se
 * consiga con un gesto de trayectoria.
 *
 * ⚠️ **El gesto vive SÓLO en la pestaña, no en todo el panel.** Adentro del escritorio hay una lista
 * de actividad que scrollea; un Pan sobre toda la superficie competiría con ese scroll, que es
 * exactamente el defecto que este repo ya pagó dos veces (el scroll de Apps, el glass apilado). La
 * pestaña es una zona chica y sin contenido scrolleable: ahí no hay con quién competir.
 */
import type { PropsWithChildren, ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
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

import { useHayCapturaEnCurso } from '../navegacion/capturaEnCurso';
import { useTema } from '../theme/ThemeProvider';
import { CristalVidrio } from '../theme/glass/CristalVidrio';
import { espacioSuperior } from './PanelDeslizable';

/** Lo que asoma del escritorio cuando está cerrado: la pestaña con su rótulo. */
const ALTO_PESTANA = 44;

/**
 * SM-N23 — alto REAL de la pestaña: su contenido (`ALTO_PESTANA`) más el aire fijo bajo la barra de estado
 * (`espacioSuperior`, el mismo margen que el asa del chat). Cerrado, la pestaña asoma en el borde de arriba; sin
 * este aire la barra quedaba a ~20 px, DENTRO de la barra de estado, y el gesto del shade del sistema (todo lo que
 * cae en y < ~48) le ganaba el arrastre. Fijo, nunca animado: no depende de `y`.
 */
export function altoPestanaCon(insetTop: number): number {
  return ALTO_PESTANA + espacioSuperior(insetTop);
}

// Mismas curvas y umbrales que `PanelDeslizable`, y **locales a propósito**: se leen dentro de
// worklets de Reanimated, que corren en el runtime de UI y no resuelven bindings importados de otro
// módulo (ya reventó una vez en device con `Property 'VELOCIDAD_FLICK' doesn't exist`).
const CONFIG_SNAP = { duration: 420, easing: Easing.bezier(0.2, 0.8, 0.2, 1) };
const CONFIG_SNAP_GESTO = { duration: 420, dampingRatio: 1, overshootClamping: true };
const VELOCIDAD_FLICK = 500;
const UMBRAL_TAP = 5;

export interface PanelFuncionesProps extends PropsWithChildren {
  /** El escritorio: lo que baja desde arriba. */
  escritorio: ReactNode;
  /**
   * Señal para CERRAR el escritorio desde afuera: cada vez que este número cambia, el escritorio sube
   * y vuelve a quedar sólo la pestaña. La manda `PantallaPrincipal` cuando la conversación empieza a
   * bajar — regla A del operador (2026-10-12): *«al bajar el chat, el escritorio se cierra; el reposo
   * es único: siempre Mi día»*.
   *
   * 🔴 Es un contador y no un booleano `abierto`, por la misma razón que `PanelDeslizable.senalSubir`:
   * con un booleano el estado viviría en dos lugares (el gesto y el prop) y la primera divergencia
   * mandaría el siguiente toque para el lado equivocado. El contador sólo dice *«cerralo ahora»*; el
   * dueño del estado sigue siendo el gesto, que es quien lo ve de verdad. `y` tiene dos dueños: el
   * gesto de la pestaña y esta señal.
   */
  senalCerrar?: number;
  /** Publica cuánto está abierto, de 0 a 1, para que la tira del chat se vaya a la par. Ver `y`. */
  progreso?: SharedValue<number>;
  /** Espejo de lectura del estado asentado, para el BACK de Android. No mueve nada. */
  onAbiertoChange?: (abierto: boolean) => void;
  testID?: string;
}

/**
 * Cuánto se ve el rótulo de abierto: 0 hasta el 40 % del recorrido, 1 desde el 60 %, y a la inversa el de cerrado.
 *
 * 🔴 **SM-I6: lo decide la posición en el hilo de UI, no el estado de React**, igual que
 * `PanelDeslizable.opacidadRotuloAbajo` y por lo mismo: SM-G4 midió el escritorio cerrado a +1,7 s y la pestaña
 * diciendo «Subí para volver a Mi día» hasta +2,9 s. Sólo lee `y`: no es un dueño más. Local a propósito: ver el
 * comentario de `CONFIG_SNAP`.
 */
export function opacidadRotuloAbierto(y: number, alto: number): number {
  'worklet';
  if (alto <= 0) return 0;
  return Math.min(Math.max((1 + y / alto - 0.4) / 0.2, 0), 1);
}

/**
 * Cuánto se ve el escritorio: nada cerrado, entero apenas empieza a bajar. Cerrado, la pestaña asoma sobre los
 * últimos renglones de la lista y no tienen que verse bajo la barra de estado.
 */
export function opacidadContenido(y: number, alto: number): number {
  'worklet';
  if (alto <= 0) return 0;
  return Math.min(Math.max((1 + y / alto) / 0.05, 0), 1);
}

/** Cuánto baja la capa desde su lugar cerrado: 0 cerrada (o sin medir), `alto` abierta. */
export function desplazamientoCapa(y: number, alto: number): number {
  'worklet';
  return alto <= 0 ? 0 : y + alto;
}

export function PanelFunciones({
  escritorio,
  children,
  senalCerrar,
  progreso,
  onAbiertoChange,
  testID = 'panel-funciones',
}: PanelFuncionesProps) {
  const tema = useTema();
  const insets = useSafeAreaInsets();
  const espacio = espacioSuperior(insets.top);
  const altoPestana = altoPestanaCon(insets.top);
  // Alto de la capa tal como lo midió `onLayout`; el recorrido se recalcula si la pestaña cambia de alto.
  const altoCapa = useRef(0);
  // `y` va de `-alto` (cerrado: sólo asoma la pestaña) a 0 (abierto: el escritorio tapa la base).
  const y = useSharedValue(0);
  const inicio = useSharedValue(0);
  const alto = useSharedValue(0);
  // Espejo en el hilo de UI de «hay un audio sin resolver» (ver `navegacion/capturaEnCurso`): los gestos lo leen sin
  // reconstruirse. Mismo criterio que `PanelDeslizable`.
  const capturaViva = useSharedValue(false);
  const hayCaptura = useHayCapturaEnCurso();
  useEffect(() => {
    capturaViva.value = hayCaptura;
  }, [hayCaptura, capturaViva]);
  const [abierto, setAbierto] = useState(false);

  // Por `ref`, como en `PanelDeslizable`: `marcar` entra en las dependencias del gesto y tiene que ser estable.
  const onAbiertoChangeRef = useRef(onAbiertoChange);
  useEffect(() => {
    onAbiertoChangeRef.current = onAbiertoChange;
  }, [onAbiertoChange]);
  const marcar = useCallback((v: boolean) => {
    setAbierto(v);
    onAbiertoChangeRef.current?.(v);
  }, []);

  const asentarCerrada = useCallback(() => {
    'worklet';
    // El alto pudo cambiar mientras cerraba (la barra de Android). Mismo criterio que `PanelDeslizable.asentarAbajo`.
    if (y.value !== -alto.value) y.value = -alto.value;
    runOnJS(marcar)(false);
  }, [y, alto, marcar]);

  /**
   * 🔴 **La capa llega al borde de la pantalla porque la tira ya no está ahí (SM-I4, D1).** Hasta #1084 la
   * capa terminaba arriba de la tira: con el escritorio abierto la pestaña vive en el borde inferior, justo
   * donde asomaba la tira (`zIndex: 3`), y quedaba tapada (DEVICE15 H1). Era la única vuelta a Mi día con un
   * solo puntero. El mapa muestra una sola solapa, así que la tira se va mientras el escritorio baja: las dos
   * no se cruzan en ningún punto del recorrido, y volver a dejar la capa corta devolvería las dos solapas.
   */
  useAnimatedReaction(
    () => (alto.value > 0 ? 1 + y.value / alto.value : 0),
    (p) => {
      if (progreso != null) progreso.value = p;
    },
  );

  // Cierra cuando llega la señal. Se ignora el primer render: montar la pantalla no es un pedido de
  // cerrar, y el escritorio ya nace cerrado. Mismo criterio que `PanelDeslizable.senalSubir`: el
  // estado se actualiza cuando la animación TERMINA, para no commitear el árbol mientras se mueve.
  const senalPrevia = useRef(senalCerrar);
  useEffect(() => {
    if (senalCerrar === undefined || senalCerrar === senalPrevia.current) return;
    senalPrevia.current = senalCerrar;
    if (alto.value <= 0) return; // sin medir todavía: no hay nada abierto que cerrar
    y.value = withTiming(-alto.value, CONFIG_SNAP, (finished) => {
      if (finished) asentarCerrada();
    });
  }, [senalCerrar, y, alto, asentarCerrada]);

  const gesto = useMemo(() => {
    const alternar = () => {
      'worklet';
      const max = alto.value;
      if (max <= 0) return; // sin medir todavía: no inventamos un destino
      const destino = y.value < -max / 2 ? 0 : -max;
      y.value = withTiming(destino, CONFIG_SNAP, (finished) => {
        if (!finished) return;
        if (destino === 0) runOnJS(marcar)(true);
        else asentarCerrada();
      });
    };

    // 🔴 **SM-A1 (issue 1010) — el toque NO puede vivir en el `onEnd` de un Pan.** Un `Pan` sólo se
    // ACTIVA al moverse más que el slop (`PanGestureHandler.kt`: `ACTION_UP → if (state == ACTIVE)
    // end() else fail()`). Un toque quieto lo deja en BEGAN → FAILED y su `onEnd` **nunca corre**: la
    // rama «`|Δy| < UMBRAL_TAP` ⇒ alternar» de abajo sólo se alcanzaba si el dedo se corría de costado
    // más que el slop pero casi nada en vertical — o sea, al azar del temblor del dedo. Eso es la
    // «intermitencia» medida (abre 1 de 6 al primer toque, 2026-10-11). Un `adb input motionevent`
    // con DOWN y UP en la MISMA coordenada no tiene temblor: el toque quieto no abre NUNCA.
    // El toque es un `Gesture.Tap()` propio, en `Race` con el Pan: gana el que reconoce primero —
    // soltar rápido sin moverse es del Tap, moverse más que el slop es del Pan.
    const toque = Gesture.Tap()
      .withTestId(`${testID}-toque`)
      .maxDuration(500)
      .onEnd((_e, success) => {
        if (success && !capturaViva.value) alternar();
      });

    const arrastre = Gesture.Pan()
      .onBegin(() => {
        inicio.value = y.value;
      })
      .onUpdate((e) => {
        if (capturaViva.value) return; // orden 2026-11-06: con un audio sin resolver el escritorio no se mueve
        y.value = Math.min(Math.max(inicio.value + e.translationY, -alto.value), 0);
      })
      .onEnd((e) => {
        if (capturaViva.value) return;
        // Un toque de verdad es quieto en las DOS cosas: poco desplazamiento y poca velocidad. Un
        // flick corto llega acá con `translationY` casi en cero y no es un toque.
        if (Math.abs(e.translationY) < UMBRAL_TAP && Math.abs(e.velocityY) < VELOCIDAD_FLICK) {
          alternar();
          return;
        }
        const max = alto.value;
        if (max <= 0) return;
        const destino =
          Math.abs(e.velocityY) > VELOCIDAD_FLICK
            ? e.velocityY > 0
              ? 0
              : -max
            : y.value > -max / 2
              ? 0
              : -max;
        y.value = withSpring(destino, { ...CONFIG_SNAP_GESTO, velocity: e.velocityY }, (finished) => {
          if (!finished) return;
          if (destino === 0) runOnJS(marcar)(true);
          else asentarCerrada();
        });
      });

    return Gesture.Race(arrastre, toque);
  }, [y, inicio, alto, marcar, asentarCerrada, testID, capturaViva]);

  /**
   * El recorrido es el alto REAL de la capa menos lo que queda asomando (la pestaña, con su aire de arriba).
   * Medido, no preguntado a `Dimensions`: la ventana no es el contenedor (mismo criterio que `PanelDeslizable`).
   */
  const aplicarMedida = () => {
    if (altoCapa.current <= 0) return;
    const h = Math.max(altoCapa.current - altoPestana, 0);
    const primeraMedida = alto.value === 0;
    // Si la capa estaba cerrada y su alto cambia (los insets llegan tarde), sigue cerrada: sin
    // esto quedaría asomando de más o de menos justo el tamaño de la diferencia.
    const estabaCerrada = y.value <= -alto.value + 0.5;
    alto.value = h;
    // Arranca CERRADO: la app abre en la base. Sin animación — no se "desliza" al abrir.
    if ((primeraMedida || estabaCerrada) && h > 0) y.value = -h;
    // Escribir `y` corta el cierre en curso y su aviso de fin no llega: se dice acá.
    if (!primeraMedida && estabaCerrada) marcar(false);
  };
  // Los insets pueden llegar después del primer layout: el layout de la capa no cambia, pero la pestaña sí.
  useEffect(aplicarMedida, [altoPestana]);

  // 🔴 Cerrada es 0: la capa nace cerrada por su posición (`styles.capa`), no por una escritura. La que se hace
  // durante el montaje puede no llegar a la vista (medido en `PanelDeslizable` y también acá): el modelo quedaba
  // cerrado y la capa dibujada abierta.
  const estilo = useAnimatedStyle(() => ({ transform: [{ translateY: desplazamientoCapa(y.value, alto.value) }] }));

  const estiloRotuloCerrado = useAnimatedStyle(() => ({ opacity: 1 - opacidadRotuloAbierto(y.value, alto.value) }));
  const estiloRotuloAbierto = useAnimatedStyle(() => ({ opacity: opacidadRotuloAbierto(y.value, alto.value) }));

  const estiloContenido = useAnimatedStyle(() => ({ opacity: opacidadContenido(y.value, alto.value) }));

  return (
    <View style={styles.raiz} testID={testID}>
      {/* La BASE — Mi día. Ocupa todo; el escritorio le cae encima. */}
      {/* SM-N23: la pestaña creció en `espacio` por arriba; la base baja lo mismo para que su cabecera (que ya
          cuenta los 44 de la pestaña en su propio `paddingTop`) no quede tapada por ella. */}
      <View testID={`${testID}-base`} style={[StyleSheet.absoluteFill, { paddingTop: espacio }]}>{children}</View>

      <Animated.View
        style={[styles.capa, { marginTop: altoPestana }, estilo]}
        testID={`${testID}-capa`}
        onLayout={(e) => {
          altoCapa.current = e.nativeEvent.layout.height;
          aplicarMedida();
        }}
      >
        <CristalVidrio nivel="conversacion" style={styles.cristal}>
          <Animated.View style={[styles.contenido, estiloContenido]} testID={`${testID}-contenido`}>
            {escritorio}
          </Animated.View>
          <GestureDetector gesture={gesto}>
            {/* Abierta, la pestaña no necesita el aire de la barra de estado: se lo deja a la lista. El tirador no
                se mueve, porque va fijada abajo. */}
            <View style={[styles.pestana, abierto ? null : { height: altoPestana, paddingTop: espacio }]} testID={`${testID}-pestana`} accessible accessibilityRole="button"
              accessibilityLabel={abierto ? 'Cerrar funciones' : 'Ver funciones'}
              accessibilityState={{ expanded: abierto }}
            >
              <View style={[styles.barra, { backgroundColor: tema.glass.pill }]} />
              <View style={styles.rotulos}>
                <Animated.Text
                  style={[styles.rotulo, { color: tema.color.textoTenue, fontFamily: tema.fuente.mono }, estiloRotuloCerrado]}
                >
                  Bajá para tus funciones
                </Animated.Text>
                <Animated.Text
                  style={[
                    styles.rotulo,
                    StyleSheet.absoluteFill,
                    { color: tema.color.textoTenue, fontFamily: tema.fuente.mono },
                    estiloRotuloAbierto,
                  ]}
                >
                  Subí para volver a Mi día
                </Animated.Text>
              </View>
            </View>
          </GestureDetector>
        </CristalVidrio>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  raiz: { flex: 1 },
  // `zIndex: 2`: por encima de la base y por debajo del panel de conversación (`zIndex: 3`), que es
  // el orden del modelo de capas — la conversación es lo que uno tiene entre manos.
  // Cuelga por encima del borde de arriba: con el `marginTop` de la pestaña, sin transform sólo asoma ella.
  capa: { position: 'absolute', top: '-100%', right: 0, left: 0, height: '100%', zIndex: 2 },
  cristal: { flex: 1 },
  // Termina donde empieza la pestaña ABIERTA; cerrada, la pestaña (más alta) le queda encima.
  contenido: { flex: 1, marginBottom: ALTO_PESTANA },
  // La pestaña va ABAJO de la capa: es el borde que asoma cuando el escritorio está arriba, fuera de
  // pantalla. Cerrada, su alto es `altoPestanaCon(insets.top)` (inline), el mismo número que se le resta al
  // recorrido; el `paddingTop` inline es el aire fijo bajo la barra de estado (SM-N23). Abierta mide `ALTO_PESTANA`.
  pestana: {
    position: 'absolute',
    right: 0,
    bottom: 0,
    left: 0,
    height: ALTO_PESTANA,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  barra: { width: 44, height: 5, borderRadius: 3 },
  // `.grip .txt` del prototipo (`index.html:78`): 11 px, `letter-spacing: .02em`, sin mayúsculas.
  rotulos: { alignSelf: 'stretch' },
  rotulo: { fontSize: 11, letterSpacing: 0.2, textAlign: 'center' },
});
