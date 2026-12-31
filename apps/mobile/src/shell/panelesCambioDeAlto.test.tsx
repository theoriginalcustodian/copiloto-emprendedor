/** Panel real + `valueSetter` y `withSpring`/`withTiming` REALES de Reanimated, con reloj propio. */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { useRef } from 'react';
import { Keyboard, Text } from 'react-native';
import { Gesture } from 'react-native-gesture-handler';
import * as Reanimated from 'react-native-reanimated';
import { ThemeProvider } from '../theme/ThemeProvider';
import { PanelDeslizable } from './PanelDeslizable';
import { PanelFunciones } from './PanelFunciones';

let ahora = 1000, cola: ((t: number) => void)[] = [], pans: any[], taps: any[], vals: any[], reac: any[];
const g = global as any;
jest.mock('react-native-reanimated/src/animation/util', () => ({
  defineAnimation: (_: unknown, f: () => unknown) => f(), getReduceMotionForAnimation: () => false,
  assertEasingIsWorklet: () => {}, 
}), { virtual: false });
beforeEach(() => {
  pans = []; taps = []; vals = []; reac = []; cola = []; ahora = 1000;
  g._getAnimationTimestamp = () => ahora;
  const { valueSetter } = jest.requireActual('react-native-reanimated/src/valueSetter');
  const { withSpring } = jest.requireActual('react-native-reanimated/src/animation/spring/spring');
  const { withTiming } = jest.requireActual('react-native-reanimated/src/animation/timing');
  jest.spyOn(Reanimated, 'withSpring').mockImplementation(withSpring);
  jest.spyOn(Reanimated, 'withTiming').mockImplementation(((v: any, c: any, f: any) => withTiming(v, { ...c, easing: jest.requireActual('react-native-reanimated/src/Bezier').Bezier(0.2, 0.8, 0.2, 1) }, f)) as never);
  jest.spyOn(Reanimated, 'useSharedValue').mockImplementation(((v: any) => {
    const r = useRef<any>(null);
    if (!r.current) { r.current = { _value: v, _animation: null, get value() { return this._value; }, set value(n: any) { valueSetter(this, n); } }; vals.push(r.current); }
    return r.current;
  }) as never);
  jest.spyOn(Reanimated, 'useAnimatedReaction').mockImplementation(((leer: any, f: any) => {
    const r = useRef<any>(null);
    if (!r.current) { r.current = { previo: null }; reac.push(r.current); }
    r.current.leer = leer; r.current.f = f;
  }) as never);
  jest.spyOn(global, 'requestAnimationFrame').mockImplementation(((f: any) => cola.push(f)) as never);
  const pan = Gesture.Pan;
  jest.spyOn(Gesture, 'Pan').mockImplementation(() => {
    const x: any = pan(); const cap: any = {}; pans.push(cap);
    for (const n of ['onBegin', 'onUpdate', 'onEnd']) { const o = x[n].bind(x); x[n] = (f: any) => o((cap[n] = f)); }
    return x;
  });
  const tap = Gesture.Tap;
  jest.spyOn(Gesture, 'Tap').mockImplementation(() => {
    const x: any = tap(); const cap: any = {}; taps.push(cap);
    const o = x.onEnd.bind(x); x.onEnd = (f: any) => o((cap.onEnd = f));
    return x;
  });
  jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());
const cuadro = async () => act(async () => {
  ahora += 1000 / 60; const c = cola; cola = []; c.forEach((f) => f(ahora));
  for (const r of reac) { const v = r.leer(); if (v !== r.previo) { const p = r.previo; r.previo = v; r.f(v, p); } }
});
const medir = (id: string, height: number) => fireEvent(screen.getByTestId(id, { includeHiddenElements: true }), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 384, height } } });
const ALTO = 853, BARRA = 48;
/** Corre 1,5 s y a los `corte` ms la barra del sistema cambia de estado (null: nunca). */
async function correr(id: string, corte: number | null, altoFinal: number) {
  const t0 = ahora; let hecho = corte == null;
  for (let i = 0; i < 90; i++) { if (!hecho && ahora - t0 >= corte!) { hecho = true; await medir(id, altoFinal); } await cuadro(); }
}
const CORTES = [null, 0, 50, 100, 150, 200, 250, 300, 350, 375, 400, 425, 450, 475, 500, 525, 550, 575, 600, 650, 800];
const tocar = (g: any) => act(async () => { g.onBegin({}); g.onEnd({ translationY: 0, velocityY: 0 }); });
const lanzar = (g: any, dy: number, v: number) => act(async () => { g.onBegin({}); g.onUpdate({ translationY: dy }); g.onEnd({ translationY: dy, velocityY: v }); });
const prop = (id: string) => screen.getByTestId(id, { includeHiddenElements: true }).props;

describe.each([['la barra se oculta', ALTO - BARRA, ALTO], ['la barra aparece', ALTO, ALTO - BARRA]])('chat: %s', (_n, antes, despues) => {
  const arbol = (baja: number) => <ThemeProvider><PanelDeslizable testID="panel" fondo={<Text>f</Text>} pieAbajo={<Text>campo</Text>} altoPieAbajo={80} arrancaAbajo senalBajar={baja}><Text>chat</Text></PanelDeslizable></ThemeProvider>;
  describe.each(['arrastre', 'lanzamiento', 'toque', 'senal'])('bajar con %s', (forma) => {
    it.each(CORTES)('a los %s ms', async (corte) => {
      const v = await render(arbol(0));
      await medir('panel', antes); for (let i = 0; i < 5; i++) await cuadro();
      await tocar(pans[0]); await correr('panel', null, 0);
      expect(vals[0]._value).toBe(0); expect(prop('panel-pie-abajo').pointerEvents).toBe('none');
      if (forma === 'toque') await tocar(pans[0]);
      else if (forma === 'senal') await v.rerender(arbol(1));
      else await lanzar(pans[0], forma === 'arrastre' ? 400 : 100, forma === 'arrastre' ? 300 : 2000);
      await correr('panel', corte, despues);
      const techo = (corte == null ? antes : despues) - 13 - 12 - 80;
      expect({ campo: prop('panel-pie-abajo').pointerEvents, y: vals[0]._value }).toEqual({ campo: 'auto', y: techo });
      expect(prop('panel-handle').accessibilityLabel).toBe('Subir la conversación');
    });
  });
  describe.each(['arrastre', 'lanzamiento', 'toque'])('subir con %s', (forma) => {
    it.each(CORTES)('a los %s ms', async (corte) => {
      await render(arbol(0)); await medir('panel', antes); for (let i = 0; i < 5; i++) await cuadro();
      if (forma === 'toque') await tocar(pans[0]);
      else await lanzar(pans[0], forma === 'arrastre' ? -500 : -100, forma === 'arrastre' ? -300 : -2000);
      await correr('panel', corte, despues);
      expect({ campo: prop('panel-pie-abajo').pointerEvents, y: vals[0]._value }).toEqual({ campo: 'none', y: 0 });
    });
  });
});
describe.each([['se oculta', ALTO - BARRA, ALTO], ['aparece', ALTO, ALTO - BARRA]])('Tus funciones: la barra %s', (_n, antes, despues) => {
  const arbol = (cierra: number) => <ThemeProvider><PanelFunciones senalCerrar={cierra} escritorio={<Text>e</Text>}><Text>base</Text></PanelFunciones></ThemeProvider>;
  const abrir = async () => {
    const v = await render(arbol(0));
    await medir('panel-funciones-capa', antes); for (let i = 0; i < 5; i++) await cuadro();
    await lanzar(pans[0], 500, 300); await correr('panel-funciones-capa', null, 0);
    expect(prop('panel-funciones-pestana').accessibilityState.expanded).toBe(true);
    return v;
  };
  describe.each(['arrastre', 'toque', 'senal'])('cerrar con %s', (forma) => {
    it.each(CORTES)('a los %s ms', async (corte) => {
      const v = await abrir();
      if (forma === 'arrastre') await lanzar(pans[0], -500, -300);
      else if (forma === 'senal') await v.rerender(arbol(1));
      else await act(async () => { taps[0].onEnd({}, true); });
      await correr('panel-funciones-capa', corte, despues);
      expect(prop('panel-funciones-pestana').accessibilityState.expanded).toBe(false);
      const [y, , alto] = vals; expect(y._value + alto._value).toBeCloseTo(0);
    });
  });
  it('abierta y quieta, sigue abierta', async () => {
    await abrir(); await correr('panel-funciones-capa', 100, despues);
    expect(prop('panel-funciones-pestana').accessibilityState.expanded).toBe(true);
    expect(vals[0]._value).toBe(0);
  });
});
