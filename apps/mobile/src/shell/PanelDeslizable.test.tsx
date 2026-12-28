import { fireEvent, render, screen, within } from '@testing-library/react-native';
import type React from 'react';
import { useRef } from 'react';
import { Keyboard, StyleSheet, Text, TextInput } from 'react-native';
import { Gesture } from 'react-native-gesture-handler';
import * as Reanimated from 'react-native-reanimated';
import type { SharedValue } from 'react-native-reanimated';

// Jest (jest-expo) — render de RNTL 14 es ASYNC (await). El COMPORTAMIENTO del gesto (drag/snap/
// toggle) se valida en el device (Fase 6) + lo validó el spike de Fase 1; en jest cubrimos que las
// dos capas + el handle montan sin crashear (reanimated/gesture-handler no revientan bajo el harness).

import { ThemeProvider } from '../theme/ThemeProvider';
import {
  AIRE_PESTANA,
  opacidadPestana,
  ALTO_HANDLE,
  ALTO_ZONA_ARRASTRE,
  espacioSuperior,
  holguraArrastreArriba,
  levantarPorTeclado,
  alturaDeTecladoPlausible,
  MARGEN_TIRADOR,
  RECONCILIAR_TECLADO_MS,
  reconciliarTeclado,
  compensacionPie,
  opacidadConversacion,
  opacidadPieFijo,
  opacidadRotuloAbajo,
  PanelDeslizable,
  panelYAlCambiarRecorrido,
  progresoConversacion,
  recorridoDesdeAlto,
  translacionPanel,
} from './PanelDeslizable';

describe('SM-N38 — zona de arrastre del tirador de abajo', () => {
  it('el agarre llega a 44 dp (el blanco del tirador de Mi día) sin tocar ALTO_HANDLE', () => {
    expect(ALTO_HANDLE).toBe(13);
    expect(ALTO_HANDLE + holguraArrastreArriba(24)).toBe(ALTO_ZONA_ARRASTRE);
  });

  it('nunca se extiende más allá del spacer del panel (no le roba toques a lo de arriba)', () => {
    expect(holguraArrastreArriba(0)).toBeLessThanOrEqual(espacioSuperior(0));
    expect(holguraArrastreArriba(24)).toBeLessThanOrEqual(espacioSuperior(24));
  });
});

describe('SM-N23 — margen fijo del tirador de arriba', () => {
  const INSET = 24;
  const ALTO = 853;

  it('hay margen bajo la barra de estado (antes era 0) y el spacer lo incluye', () => {
    expect(MARGEN_TIRADOR).toBeGreaterThan(0);
    expect(espacioSuperior(INSET)).toBe(INSET + MARGEN_TIRADOR);
  });

  it('el recorrido se acorta EXACTAMENTE en el margen respecto de la geometría anterior', () => {
    const anterior = ALTO - ALTO_HANDLE - INSET;
    expect(recorridoDesdeAlto(ALTO, INSET)).toBe(anterior - MARGEN_TIRADOR);
  });

  it('el handle de abajo cae donde siempre: recorrido + spacer = alto - ALTO_HANDLE', () => {
    expect(recorridoDesdeAlto(ALTO, INSET) + espacioSuperior(INSET)).toBe(ALTO - ALTO_HANDLE);
  });

  it('con el alto sin medir no inventa un recorrido negativo', () => {
    expect(recorridoDesdeAlto(0, INSET)).toBe(0);
  });
});

async function envolver(props: Partial<React.ComponentProps<typeof PanelDeslizable>> = {}) {
  return render(
    <ThemeProvider>
      <PanelDeslizable testID="panel" fondo={<Text>escritorio-fondo</Text>} {...props}>
        <Text>conversacion-frente</Text>
      </PanelDeslizable>
    </ThemeProvider>,
  );
}

describe('PanelDeslizable (Tarea 2.4)', () => {
  it('monta las dos capas (fondo Capa 0 + children Capa 1) y el grab-handle', async () => {
    await envolver();
    expect(screen.getByTestId('panel')).toBeTruthy();
    expect(screen.getByText('escritorio-fondo')).toBeTruthy();
    expect(screen.getByText('conversacion-frente')).toBeTruthy();
    expect(screen.getByTestId('panel-handle')).toBeTruthy();
  });

  // SM-N38 (orden del operador, 2026-11-03): el asa es SÓLO la línea. Se asegura el MECANISMO —el asa no
  // tiene ningún texto y mide ALTO_HANDLE— y no la ausencia de una palabra concreta.
  it('🔴 SM-N38: el asa es sólo la barra — sin ningún texto adentro y de alto ALTO_HANDLE (13)', async () => {
    await envolver();
    const asa = screen.getByTestId('panel-handle');
    expect(ALTO_HANDLE).toBe(13);
    expect(StyleSheet.flatten(asa.props.style).height).toBe(ALTO_HANDLE);
    expect(within(asa).queryByText(/./)).toBeNull();
    expect(screen.queryByTestId('panel-hint', { includeHiddenElements: true })).toBeNull();
  });

  // Martin 15/11: con la conversación arriba la línea vive en una pestaña propia, como la de Mi día.
  it('la línea tiene su pestaña: de vidrio, borde de abajo redondeado, y cubre spacer + asa + aire', async () => {
    await envolver();
    const estilo = StyleSheet.flatten(screen.getByTestId('panel-pestana').props.style);
    expect(estilo.height).toBe(espacioSuperior(0) + ALTO_HANDLE + AIRE_PESTANA);
    expect(estilo.borderBottomLeftRadius).toBeGreaterThan(0);
    expect(estilo.borderBottomRightRadius).toBe(estilo.borderBottomLeftRadius);
    // De vidrio: el color no va en la pestaña sino en un velo translúcido sobre el desenfoque.
    expect(estilo.backgroundColor).toBeUndefined();
    expect(StyleSheet.flatten(screen.getByTestId('panel-pestana-velo').props.style).opacity).toBeLessThan(1);
    expect(screen.getByTestId('panel-pestana').props.pointerEvents).toBe('none');
  });

  it('la pestaña sólo aparece con la conversación desplegada del todo: en el viaje no existe', () => {
    expect(opacidadPestana(0, 800)).toBe(1);
    expect(opacidadPestana(24, 800)).toBe(0);
    expect(opacidadPestana(400, 800)).toBe(0);
    expect(opacidadPestana(800, 800)).toBe(0);
    expect(opacidadPestana(0, 0)).toBe(1);
  });

  it('con el panel arriba toda la pestaña de vidrio es zona de agarre; abajo no existe', async () => {
    await envolver();
    const agarre = screen.getByTestId('panel-pestana-agarre');
    expect(agarre.props.pointerEvents).toBe('auto');
    expect(StyleSheet.flatten(agarre.props.style).height).toBe(StyleSheet.flatten(screen.getByTestId('panel-pestana').props.style).height);
  });

  it('con el panel abajo la zona de agarre de la pestaña no toma toques', async () => {
    await envolver({ arrancaAbajo: true });
    expect(screen.getByTestId('panel-pestana-agarre', { includeHiddenElements: true }).props.pointerEvents).toBe('none');
  });

  it('con el panel abajo la conversación no se queda con los toques de Mi día', async () => {
    await envolver({ arrancaAbajo: true });
    expect(screen.getByTestId('panel-contenido', { includeHiddenElements: true }).props.pointerEvents).toBe('none');
    expect(screen.getByTestId('panel-capa', { includeHiddenElements: true }).props.pointerEvents).toBe('box-none');
  });

  it('🔴 SM-N38: sin texto, el asa conserva su nombre accesible y dice qué hace según dónde está el panel', async () => {
    await envolver();
    expect(screen.getByTestId('panel-handle').props.accessibilityLabel).toBe('Bajar a Mi día');
    expect(screen.getByTestId('panel-handle').props.accessibilityRole).toBe('button');
  });

  it('🔴 con `arrancaAbajo` el asa ofrece subir: la app abre en la base, no en el chat', async () => {
    await envolver({ arrancaAbajo: true });
    expect(screen.getByTestId('panel-handle').props.accessibilityLabel).toBe('Subir la conversación');
  });

  // 🔴 SM-I6. El crossfade se decidía con un estado de React que se fija al TERMINAR la animación y que además
  // tiene que cruzar al hilo de JS: SM-G4 midió el chat en su lugar a +0,1 s y el rótulo viejo hasta +2,6 s.
  describe('el crossfade lo decide la posición, no el estado de React (SM-I6)', () => {
    it('muestra el de abajo recién pasada la mitad del recorrido, y a los dos extremos uno solo', () => {
      expect(opacidadRotuloAbajo(0, 800)).toBe(0);
      expect(opacidadRotuloAbajo(320, 800)).toBe(0);
      expect(opacidadRotuloAbajo(400, 800)).toBeCloseTo(0.5);
      expect(opacidadRotuloAbajo(480, 800)).toBeCloseTo(1);
      expect(opacidadRotuloAbajo(800, 800)).toBe(1);
    });

    it('sin medir todavía no hay «abajo»: el panel está arriba', () => {
      expect(opacidadRotuloAbajo(0, 0)).toBe(0);
    });

    it('🔴 con el estado diciendo «abajo» y el panel todavía arriba, se ve el chat y NO el campo de Mi día', async () => {
      // `arrancaAbajo` deja el estado en «abajo» desde el primer render, y el stub deja `panelY` en 0: es
      // justo el desacuerdo entre los dos. Si el pie volviera a leer el estado, acá se vería el campo de Mi día.
      const espia = jest
        .spyOn(Reanimated, 'useAnimatedStyle')
        .mockImplementation(((actualizar: () => object) => actualizar()) as never);
      try {
        await envolver({ arrancaAbajo: true, pieAbajo: <Text>campo-de-mi-dia</Text>, altoPieAbajo: 80 });
        const opacidad = (el: { props: Record<string, unknown> }) =>
          (StyleSheet.flatten(el.props.style as never) as { opacity?: number }).opacity;
        expect(opacidad(screen.getByTestId('panel-pie-abajo', { includeHiddenElements: true }))).toBe(0);
      } finally {
        espia.mockRestore();
      }
    });
  });
});

// `senalBajar` — la gemela de `senalSubir` (hitl a: «Volver al tablero»). Jest mockea `withTiming` (no
// invoca su callback de fin y no mueve nada), así que lo que se ejercita es el WIRING: que la señal
// dispare la bajada y la AVISE por la misma puerta que el gesto (`alBajar`, regla A: el escritorio se
// cierra al bajar el chat). Que el panel BAJE de verdad es DoD de device, como el resto del gesto.
describe('PanelDeslizable — senalBajar', () => {
  // El stub global de `useSharedValue` (`jest.setup.js`) devuelve un objeto NUEVO por render: `recorrido`
  // volvería a «sin medir» en cada re-render y el test no vería nunca un panel ya medido. Acá se le da la
  // estabilidad que el hook real tiene (un `ref`), sólo para este bloque.
  beforeEach(() => {
    const Reanimated = require('react-native-reanimated');
    jest.spyOn(Reanimated, 'useSharedValue').mockImplementation((inicial: unknown) => useRef({ value: inicial }).current);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const MEDIDA = { nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 800 } } };

  function arbol(props: Partial<React.ComponentProps<typeof PanelDeslizable>>) {
    return (
      <ThemeProvider>
        <PanelDeslizable testID="panel" fondo={<Text>escritorio-fondo</Text>} {...props}>
          <Text>conversacion-frente</Text>
        </PanelDeslizable>
      </ThemeProvider>
    );
  }

  it('un cambio de la señal avisa la bajada UNA vez; el primer render no cuenta', async () => {
    const alBajar = jest.fn();
    const vista = await render(arbol({ alBajar, senalBajar: 0 }));
    await fireEvent(screen.getByTestId('panel'), 'layout', MEDIDA);
    expect(alBajar).not.toHaveBeenCalled();

    await vista.rerender(arbol({ alBajar, senalBajar: 1 }));
    expect(alBajar).toHaveBeenCalledTimes(1);

    // Mismo valor en otro render: ya fue atendida, no vuelve a bajar.
    await vista.rerender(arbol({ alBajar, senalBajar: 1 }));
    expect(alBajar).toHaveBeenCalledTimes(1);
  });

  it('🔴 sin recorrido medido no inventa un destino: no baja ni avisa', async () => {
    const alBajar = jest.fn();
    const vista = await render(arbol({ alBajar, senalBajar: 0 }));
    // sin `layout`: `recorrido` sigue en «todavía no medí».
    await vista.rerender(arbol({ alBajar, senalBajar: 1 }));
    expect(alBajar).not.toHaveBeenCalled();
  });
});

// 🔴 El bloqueo del panel por captura viva (orden 2026-11-06, revierte D6) vive en un shared value que leen los
// callbacks del gesto; el mock de Gesture Handler no ejecuta esos callbacks, así que el contrato del registro que
// lo alimenta se ejercita en `navegacion/capturaEnCurso.test.ts` y el de la navegación en `empujarUnaVez.test.ts`.
// El comportamiento del panel se verifica en device (gesto real).

/**
 * SM-I4 (D1): con el escritorio abierto la tira del chat sale por abajo y queda una sola solapa. La cuenta es
 * una función pura porque el mock de Reanimated no calcula estilos animados.
 */
// Martin 14/11/2026: al subir la conversación, el campo y el micrófono de Mi día no viajan con el asa ni se
// desvanecen a mitad de camino. Se quedan abajo y se apagan al final, cuando llega el campo del chat.
describe('el campo de Mi día no viaja con la conversación', () => {
  const recorrido = 700;
  const altoTira = 120;

  it('🔴 la compensación deshace EXACTAMENTE lo que el panel se movió: el campo queda donde estaba', () => {
    for (const panelY of [700, 560, 350, 100, 0]) {
      const reposo = translacionPanel(recorrido, recorrido, 0, altoTira);
      const ahora = translacionPanel(panelY, recorrido, 0, altoTira);
      // posición del campo en pantalla = la del panel + la compensación; tiene que ser siempre la del reposo
      expect(ahora + compensacionPie(panelY, recorrido, 0, altoTira)).toBeCloseTo(reposo);
    }
  });

  it('en reposo no compensa nada, tampoco con las funciones abiertas: el campo se va con la tira como siempre', () => {
    expect(compensacionPie(recorrido, recorrido, 0, altoTira)).toBe(0);
    expect(compensacionPie(recorrido, recorrido, 1, altoTira)).toBe(0);
  });

  it('se ve entero durante el recorrido y se apaga sólo al final', () => {
    expect(opacidadPieFijo(700, recorrido)).toBe(1);
    expect(opacidadPieFijo(350, recorrido)).toBe(1); // a mitad de camino antes ya estaba desvanecido
    expect(opacidadPieFijo(24, recorrido)).toBe(1);
    expect(opacidadPieFijo(12, recorrido)).toBeCloseTo(0.5);
    expect(opacidadPieFijo(0, recorrido)).toBe(0); // arriba manda el campo del chat
  });

  it('🔴 la conversación aparece casi al instante, no a mitad de camino', () => {
    expect(opacidadConversacion(700, recorrido)).toBe(0); // en reposo: ninguna tarjeta detrás del campo (SM-N38)
    expect(opacidadConversacion(686, recorrido)).toBeCloseTo(0.5);
    expect(opacidadConversacion(672, recorrido)).toBe(1); // a 28 px del reposo ya está entera
    expect(opacidadConversacion(560, recorrido)).toBe(1); // al 80 % del recorrido antes todavía era invisible
    expect(opacidadConversacion(0, recorrido)).toBe(1);
    expect(opacidadConversacion(0, 0)).toBe(1); // sin medir, el panel está arriba: manda el chat
  });

  it('sin medir no hay campo de Mi día (ni compensación que inventar)', () => {
    expect(opacidadPieFijo(0, 0)).toBe(0);
    expect(compensacionPie(0, 0, 0, altoTira)).toBe(0);
  });
});

describe('translacionPanel — la tira se va sólo con el chat abajo', () => {
  const recorrido = 700;
  const altoTira = 80;

  it('con el escritorio cerrado no cambia nada', () => {
    expect(translacionPanel(0, recorrido, 0, altoTira)).toBe(0);
    expect(translacionPanel(350, recorrido, 0, altoTira)).toBe(350);
    expect(translacionPanel(recorrido, recorrido, 0, altoTira)).toBe(recorrido);
  });

  it('con el escritorio abierto y el chat abajo, la tira entera queda fuera de pantalla', () => {
    expect(translacionPanel(recorrido, recorrido, 1, altoTira)).toBe(recorrido + altoTira);
  });

  it('🔴 con el chat ARRIBA el escritorio abierto no lo corre: si no, el chat quedaría desplazado', () => {
    expect(translacionPanel(0, recorrido, 1, altoTira)).toBe(0);
  });

  it('a mitad de camino se va en proporción', () => {
    expect(translacionPanel(recorrido, recorrido, 0.5, altoTira)).toBe(recorrido + altoTira / 2);
  });

  it('sin recorrido medido no inventa un destino', () => {
    expect(translacionPanel(0, 0, 1, altoTira)).toBe(0);
  });
});

/**
 * SM-P5 (device 2026-11-05): con el teclado abierto el campo de Mi día quedaba debajo del teclado. El teclado
 * achica la ventana, `recorrido` baja y `panelY` seguía en el valor viejo. Pura porque el mock de Reanimated no
 * dispara `useAnimatedReaction` con cambios de layout.
 */
describe('panelYAlCambiarRecorrido — el panel abajo sigue al techo cuando entra el teclado', () => {
  it('🔴 abajo y el techo baja (teclado abierto): el panel baja con él, no queda fuera de pantalla', () => {
    expect(panelYAlCambiarRecorrido(819, 819, 330)).toBe(330);
  });

  it('abajo y el techo sube (teclado cerrado): el panel vuelve al borde de abajo', () => {
    expect(panelYAlCambiarRecorrido(330, 330, 819)).toBe(819);
  });

  it('arriba (chat abierto) no se mueve aunque el techo cambie', () => {
    expect(panelYAlCambiarRecorrido(0, 819, 330)).toBe(0);
    expect(panelYAlCambiarRecorrido(0, 330, 819)).toBe(0);
  });

  it('a mitad de camino sólo se le prohíbe pasar del techo nuevo', () => {
    expect(panelYAlCambiarRecorrido(500, 819, 330)).toBe(330);
    expect(panelYAlCambiarRecorrido(200, 819, 330)).toBe(200);
  });

  it('la primera medida (previo 0) no se toca: la posición inicial la fija el onLayout', () => {
    expect(panelYAlCambiarRecorrido(0, 0, 819)).toBe(0);
  });

  it('un techo sin medir no inventa destino', () => {
    expect(panelYAlCambiarRecorrido(300, 819, 0)).toBe(300);
  });
});

/**
 * SM-P5 (device 2026-11-06, build 3ff9c040): con edge-to-edge el teclado NO redimensiona la ventana — midió UN solo
 * `onLayout` (al arrancar) y ninguno al abrir el teclado — así que `recorrido` no cambia, `panelYAlCambiarRecorrido`
 * nunca se dispara y el campo de Mi día (`pieAbajo`, dentro del panel) quedaba DEBAJO del teclado. El fix anterior
 * suponía una ventana que se achica; acá se levanta el panel lo que tapa el teclado.
 */
describe('levantarPorTeclado — el panel abajo sube lo que tapa el teclado', () => {
  const recorrido = 724;

  it('🔴 abajo y con teclado: sube el alto que el teclado ocupa de la ventana (medido: 358 dp)', () => {
    expect(levantarPorTeclado(recorrido, recorrido, 358)).toBe(358);
  });

  it('sin teclado no levanta nada', () => {
    expect(levantarPorTeclado(recorrido, recorrido, 0)).toBe(0);
  });

  it('arriba (chat abierto) no levanta: ahí manda el KeyboardAvoidingView del chat', () => {
    expect(levantarPorTeclado(0, recorrido, 358)).toBe(0);
  });

  it('a mitad de camino levanta en proporción a cuánto de campo se ve', () => {
    expect(levantarPorTeclado(recorrido * 0.5, recorrido, 358)).toBeCloseTo(179, 5);
    expect(levantarPorTeclado(recorrido * 0.8, recorrido, 358)).toBe(358);
  });

  it('sin recorrido medido no inventa nada', () => {
    expect(levantarPorTeclado(0, 0, 358)).toBe(0);
  });

  it('🔴 SM-P12 p.2: un teclado absurdo nunca levanta más que el recorrido (el campo no sale por arriba)', () => {
    expect(levantarPorTeclado(recorrido, recorrido, 5000)).toBe(recorrido);
  });
});

/** SM-P12 punto 2 (foto del operador): el campo quedó pegado arriba; ver `alturaDeTecladoPlausible`. */
describe('alturaDeTecladoPlausible — un teclado que ningún teclado tiene se ignora', () => {
  it('el caso medido (ventana 853, screenY 495) da 358', () => {
    expect(alturaDeTecladoPlausible(853, 495)).toBe(358);
  });

  it('🔴 screenY ≈ 0 (alto = toda la ventana) NO es un teclado: 0', () => {
    expect(alturaDeTecladoPlausible(853, 0)).toBe(0);
    expect(alturaDeTecladoPlausible(853, 128)).toBe(0);
  });

  it('screenY en el borde o fuera de la ventana: 0', () => {
    expect(alturaDeTecladoPlausible(853, 853)).toBe(0);
    expect(alturaDeTecladoPlausible(853, 900)).toBe(0);
  });

  it('entradas no finitas o ventana sin medir: 0', () => {
    expect(alturaDeTecladoPlausible(853, Number.NaN)).toBe(0);
    expect(alturaDeTecladoPlausible(0, 400)).toBe(0);
  });
});

describe('SM-N22 — el asa queda ENCIMA del campo (pieAbajo)', () => {
  const INSET = 24;
  const ALTO = 853;
  const PIE = 80;

  it('el recorrido se acorta en el alto del pie: el asa sube justo esa cantidad y el campo cabe bajo ella', () => {
    expect(recorridoDesdeAlto(ALTO, INSET, PIE)).toBe(recorridoDesdeAlto(ALTO, INSET) - PIE);
    // asa (arriba del pie) + pie = el borde inferior de la pantalla
    expect(recorridoDesdeAlto(ALTO, INSET, PIE) + espacioSuperior(INSET) + ALTO_HANDLE + PIE).toBe(ALTO);
  });

  it('sin pie el recorrido NO cambia (default 0: el resto de los montajes no se mueve)', () => {
    expect(recorridoDesdeAlto(ALTO, INSET, 0)).toBe(recorridoDesdeAlto(ALTO, INSET));
  });

  it('el pie se monta DENTRO del panel y DESPUÉS del asa (el campo queda debajo de la barrita, como el mapa)', async () => {
    await render(
      <ThemeProvider>
        <PanelDeslizable fondo={<Text>fondo</Text>} pieAbajo={<Text testID="campo-pie">Escribí</Text>} altoPieAbajo={PIE}>
          <Text>chat</Text>
        </PanelDeslizable>
      </ThemeProvider>,
    );
    const pie = screen.getByTestId('panel-pie-abajo');
    expect(screen.getByTestId('campo-pie')).toBeTruthy();
    const e = StyleSheet.flatten(pie.props.style);
    expect(e.position).toBe('absolute');
    expect(e.height).toBe(PIE);
    // `top` = spacer + handle: arranca justo bajo el asa, nunca por encima de ella
    expect(e.top).toBeGreaterThanOrEqual(ALTO_HANDLE);
  });

  it('SM-N38: detrás del campo colapsado no se monta ninguna capa de fondo propia (el chat no la tiene)', async () => {
    await render(
      <ThemeProvider>
        <PanelDeslizable fondo={<Text>fondo</Text>} pieAbajo={<Text>campo</Text>} altoPieAbajo={PIE}>
          <Text>chat</Text>
        </PanelDeslizable>
      </ThemeProvider>,
    );
    expect(screen.queryByTestId('panel-fondo-plano', { includeHiddenElements: true })).toBeNull();
  });

  it('SM-N38: el entorno del campo colapsado es el MISMO scrim del chat, dentro del pie (hereda su opacidad por panelY)', async () => {
    await render(
      <ThemeProvider>
        <PanelDeslizable fondo={<Text>fondo</Text>} pieAbajo={<Text>campo</Text>} altoPieAbajo={PIE}>
          <Text>chat</Text>
        </PanelDeslizable>
      </ThemeProvider>,
    );
    const dock = screen.getByTestId('panel-pie-scrim-dock', { includeHiddenElements: true });
    expect(within(dock).getByTestId('panel-pie-scrim', { includeHiddenElements: true })).toBeTruthy();
    // anclado a pantalla: NO dentro de la caja acotada del pie (su borde de abajo caía a mitad de pantalla)
    const pie = screen.getByTestId('panel-pie-abajo', { includeHiddenElements: true });
    expect(within(pie).queryByTestId('panel-pie-scrim', { includeHiddenElements: true })).toBeNull();
  });

  // 🔴 SM-N38b — el arrastre vale en TODA la franja del campo, y el toque sobre el campo sigue abriendo el teclado.
  // El COMPORTAMIENTO del Pan se mide en device (`adb input motionevent` DOWN/MOVE/UP); acá se asegura el MECANISMO:
  // el campo vive DENTRO de una superficie con detector propio (antes quedaba afuera y sólo agarraba la línea) y su
  // toque sigue llegando al `Pressable` de adentro.
  describe('SM-N38b — el campo (pieAbajo) también agarra el arrastre', () => {
    async function conCampo(props: Partial<React.ComponentProps<typeof PanelDeslizable>> = {}, alTocar = jest.fn()) {
      const { Pressable } = require('react-native');
      await render(
        <ThemeProvider>
          <PanelDeslizable
            fondo={<Text>fondo</Text>}
            altoPieAbajo={PIE}
            pieAbajo={
              <Pressable testID="campo-toque" onPress={alTocar}>
                <Text>Escribile a Odobi</Text>
              </Pressable>
            }
            {...props}
          >
            <Text>chat</Text>
          </PanelDeslizable>
        </ThemeProvider>,
      );
      return alTocar;
    }

    it('el campo está dentro de la superficie del detector, no al costado', async () => {
      await conCampo({ arrancaAbajo: true });
      const superficie = screen.getByTestId('panel-pie-gesto', { includeHiddenElements: true });
      expect(within(superficie).getByTestId('campo-toque', { includeHiddenElements: true })).toBeTruthy();
      // la superficie del detector llena toda la franja del pie (sin esto el agarre quedaba en la línea)
      expect(StyleSheet.flatten(superficie.props.style).flex).toBe(1);
    });

    it('con el panel abajo el pie recibe toques ENTEROS (antes `box-none`: sólo sus hijos, el detector no veía nada)', async () => {
      await conCampo({ arrancaAbajo: true });
      expect(screen.getByTestId('panel-pie-abajo', { includeHiddenElements: true }).props.pointerEvents).toBe('auto');
    });

    it('con el panel arriba el pie no recibe nada (el chat manda)', async () => {
      await conCampo({ arrancaAbajo: false });
      expect(screen.getByTestId('panel-pie-abajo', { includeHiddenElements: true }).props.pointerEvents).toBe('none');
    });

    it('🔴 el toque sobre el campo SIGUE llegando a su Pressable — la mitad que un fix apurado rompe', async () => {
      const alTocar = await conCampo({ arrancaAbajo: true });
      await fireEvent.press(screen.getByTestId('campo-toque'));
      expect(alTocar).toHaveBeenCalledTimes(1);
    });
  });

  it('control negativo: sin `pieAbajo` no se monta nada extra', async () => {
    await render(
      <ThemeProvider>
        <PanelDeslizable fondo={<Text>fondo</Text>}>
          <Text>chat</Text>
        </PanelDeslizable>
      </ThemeProvider>,
    );
    expect(screen.queryByTestId('panel-pie-abajo')).toBeNull();
  });
});

// 🔴 SM-P12 punto 2 — tras cerrar el teclado con «atrás», el campo quedaba ENFOCADO con el teclado oculto y un
// tap siguiente no reabría el IME (medido 7/7 en el Samsung). Al terminar de ocultarse el teclado se baja el foco.
describe('PanelDeslizable — al ocultarse el teclado se baja el foco del campo (SM-P12 punto 2)', () => {
  function espiarTeclado() {
    const manejadores: Record<string, (e?: unknown) => void> = {};
    const alta = jest.spyOn(Keyboard, 'addListener').mockImplementation(((evento: string, fn: (e?: unknown) => void) => {
      manejadores[evento] = fn;
      return { remove: jest.fn() };
    }) as never);
    const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => undefined);
    return { manejadores, dismiss, restaurar: () => { alta.mockRestore(); dismiss.mockRestore(); } };
  }

  it('keyboardDidHide baja el foco del campo; keyboardDidShow no lo toca (control positivo)', async () => {
    const t = espiarTeclado();
    try {
      await envolver();
      expect(t.manejadores.keyboardDidHide).toBeDefined();
      expect(t.manejadores.keyboardDidShow).toBeDefined();
      t.manejadores.keyboardDidShow?.({ endCoordinates: { screenY: 494 } } as never);
      expect(t.dismiss).not.toHaveBeenCalled();
      t.manejadores.keyboardDidHide?.();
      expect(t.dismiss).toHaveBeenCalledTimes(1);
    } finally {
      t.restaurar();
    }
  });
});
// 🔴 SM-P12 punto 2, DoD 4/5 — el panel vuelve aunque el keyboardDidHide NO llegue.
describe('reconciliarTeclado — un teclado sin campo enfocado no levanta el panel (SM-P12 DoD 4)', () => {
  it('hide perdido + campo sin foco: el alto vuelve a 0', () => {
    expect(reconciliarTeclado(358, false)).toBe(0);
  });

  it('control positivo: con el campo enfocado el alto del teclado se conserva', () => {
    expect(reconciliarTeclado(358, true)).toBe(358);
    expect(reconciliarTeclado(0, true)).toBe(0);
  });
});

describe('PanelDeslizable — el reconciliador corre sólo con el panel levantado (SM-P12 DoD 4)', () => {
  it('tras un show sin hide, el reconciliador consulta el foco; antes del show no consulta nada', async () => {
    jest.useFakeTimers();
    const manejadores: Record<string, (e?: unknown) => void> = {};
    const alta = jest.spyOn(Keyboard, 'addListener').mockImplementation(((evento: string, fn: () => void) => {
      manejadores[evento] = fn;
      return { remove: jest.fn() };
    }) as never);
    const foco = jest.spyOn(TextInput.State, 'currentlyFocusedInput').mockReturnValue(null as never);
    try {
      await envolver();
      jest.advanceTimersByTime(RECONCILIAR_TECLADO_MS * 3);
      expect(foco).not.toHaveBeenCalled();
      manejadores.keyboardDidShow?.({ endCoordinates: { screenY: 1000 } });
      jest.advanceTimersByTime(RECONCILIAR_TECLADO_MS + 10);
      expect(foco).toHaveBeenCalled();
    } finally {
      foco.mockRestore();
      alta.mockRestore();
      jest.useRealTimers();
    }
  });
});

describe('PanelDeslizable — publica cuánto está desplegada la conversación («atrás»)', () => {
  it('0 abajo, 1 arriba, y en el medio en proporción', () => {
    expect(progresoConversacion(800, 800)).toBe(0);
    expect(progresoConversacion(0, 800)).toBe(1);
    expect(progresoConversacion(600, 800)).toBe(0.25);
  });

  it('🔴 sin medir cuenta como abajo: la app nace en Mi día', () => {
    expect(progresoConversacion(0, 0)).toBe(0);
  });

  it('escribe `progreso` desde una reacción sobre `panelY`', async () => {
    const reacciones: [() => unknown, (v: unknown) => void][] = [];
    jest.spyOn(Reanimated, 'useSharedValue').mockImplementation(((inicial: unknown) => useRef({ value: inicial }).current) as never);
    jest.spyOn(Reanimated, 'useAnimatedReaction').mockImplementation(((leer: () => unknown, usar: (v: unknown) => void) => {
      reacciones.push([leer, usar]);
    }) as never);
    const progreso = { value: -1 };
    await envolver({ progreso: progreso as never });
    await fireEvent(screen.getByTestId('panel'), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 800 } } });
    // `panelY` nace en 0 (arriba); con el recorrido ya medido, eso es 1.
    for (const [leer, usar] of reacciones) usar(leer());
    expect(progreso.value).toBe(1);
    jest.restoreAllMocks();
  });
});

// E1.146: Mi día y el chat tienen cada uno su campo. Si el panel cambia cuál se ve, el teclado no puede quedar
// abierto sobre el que se fue. El gesto se ejercita con sus propios callbacks; que cierre de verdad lo mira Android.
describe('PanelDeslizable — cambiar de campo suelta el teclado (E1.146)', () => {
  type Manejador = (e: { translationY: number; velocityY: number }) => void;
  let onBegin: Manejador;
  let onEnd: Manejador;
  let dismiss: jest.SpyInstance;

  beforeEach(() => {
    jest.spyOn(Reanimated, 'useSharedValue').mockImplementation(((v: unknown) => useRef({ value: v }).current) as never);
    // La posición inicial se aplica un cuadro después de medir.
    jest.spyOn(global, 'requestAnimationFrame').mockImplementation(((fn: () => void) => (fn(), 0)) as never);
    const pan = Gesture.Pan;
    let primero = true;
    jest.spyOn(Gesture, 'Pan').mockImplementation(() => {
      const g = pan();
      if (primero) {
        primero = false;
        const [begin, end] = [g.onBegin.bind(g), g.onEnd.bind(g)];
        g.onBegin = ((fn: Manejador) => begin((onBegin = fn) as never)) as never;
        g.onEnd = ((fn: Manejador) => end((onEnd = fn) as never)) as never;
      }
      return g;
    });
    dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const arbol = (props: Partial<React.ComponentProps<typeof PanelDeslizable>> = {}) => (
    <ThemeProvider>
      <PanelDeslizable testID="panel" fondo={<Text>fondo</Text>} arrancaAbajo senalSubir={0} senalBajar={0} {...props}>
        <Text>frente</Text>
      </PanelDeslizable>
    </ThemeProvider>
  );
  const montar = async (props = {}) => {
    const vista = await render(arbol(props));
    await fireEvent(screen.getByTestId('panel'), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 800 } } });
    dismiss.mockClear();
    return vista;
  };
  const soltar = (translationY: number, velocityY: number) => {
    onBegin({ translationY: 0, velocityY: 0 });
    onEnd({ translationY, velocityY });
  };

  it('mandar desde Mi día (la señal de subir) lo suelta antes de mover; con el chat ya arriba, no', async () => {
    const vista = await montar();
    const mover = jest.spyOn(Reanimated, 'withTiming');
    await vista.rerender(arbol({ senalSubir: 1 }));
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(dismiss.mock.invocationCallOrder[0]).toBeLessThan(mover.mock.invocationCallOrder[0]);
    await vista.rerender(arbol({ senalSubir: 2 }));
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it('abrir «Tus funciones» lo suelta una vez; cerrarlas, no', async () => {
    const reacciones: { leer: () => unknown; reaccionar: (v: unknown, antes: unknown) => void }[] = [];
    jest.spyOn(Reanimated, 'useAnimatedReaction').mockImplementation(((leer: never, reaccionar: never) => {
      reacciones.push({ leer, reaccionar });
    }) as never);
    const ocultarTira = { value: 0 } as never as SharedValue<number>;
    await montar({ ocultarTira });
    let antes = reacciones.map((r) => r.leer());
    for (const [valor, veces] of [[0.5, 1], [1, 1], [0, 1]]) {
      ocultarTira.value = valor;
      const ahora = reacciones.map((r) => r.leer());
      reacciones.forEach((r, i) => { if (ahora[i] !== antes[i]) r.reaccionar(ahora[i], antes[i]); });
      antes = ahora;
      expect(dismiss).toHaveBeenCalledTimes(veces);
    }
  });

  it('«Volver al tablero» (la señal de bajar) lo suelta', async () => {
    const vista = await montar({ arrancaAbajo: false });
    await vista.rerender(arbol({ arrancaAbajo: false, senalBajar: 1 }));
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it('el toque en el asa lo suelta, al subir y al bajar', async () => {
    const alBajar = jest.fn();
    await montar({ alBajar });
    soltar(0, 0);
    expect([dismiss.mock.calls.length, alBajar.mock.calls.length]).toEqual([1, 0]);
    soltar(0, 0);
    expect([dismiss.mock.calls.length, alBajar.mock.calls.length]).toEqual([2, 1]);
  });

  it('el arrastre lo suelta si cambia de lado, y no si vuelve a su lugar', async () => {
    const alBajar = jest.fn();
    await montar({ alBajar });
    soltar(30, 2000); // abajo → abajo
    expect([dismiss.mock.calls.length, alBajar.mock.calls.length]).toEqual([0, 1]);
    soltar(-30, -2000); // abajo → arriba
    expect([dismiss.mock.calls.length, alBajar.mock.calls.length]).toEqual([1, 1]);
    soltar(-30, -2000); // arriba → arriba
    expect([dismiss.mock.calls.length, alBajar.mock.calls.length]).toEqual([1, 1]);
    soltar(30, 2000); // arriba → abajo
    expect([dismiss.mock.calls.length, alBajar.mock.calls.length]).toEqual([2, 2]);
  });
});
