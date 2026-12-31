import { useRef } from 'react';
import { act, render, screen, fireEvent } from '@testing-library/react-native';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccessibilityInfo, Dimensions, Keyboard, Platform, StyleSheet, Text } from 'react-native';
import * as Reanimated from 'react-native-reanimated';
import { SafeAreaInsetsContext, useSafeAreaInsets } from 'react-native-safe-area-context';

import LayoutRaiz from '../../app/_layout';
import { ALTO_COMPOSER_REPOSO } from '../modules/chat/Composer';
import { PanelDeslizable } from '../shell/PanelDeslizable';
import { TutorialPrimerIngreso } from '../shell/TutorialPrimerIngreso';
import { BarraNavegacion } from './BarraNavegacion';
import { MargenBarraSistema, useMargenBarraSistema } from './MargenBarraSistema';
import { ThemeProvider } from './ThemeProvider';
import { SKINS, type NombreSkin } from './tokens';

// E1.119 — la raíz le reserva lugar a la barra del sistema. E1.157 — y la barra se oculta según el ajuste.

const mockBarra = jest.fn((_props: { style?: string; hidden?: boolean }) => null);
jest.mock('expo-navigation-bar', () => ({ NavigationBar: (props: { style?: string; hidden?: boolean }) => mockBarra(props) }));
jest.mock('expo-router', () => ({ usePathname: () => '/', useFocusEffect: () => {}, Stack: Object.assign(() => null, { Screen: () => null }) }));
jest.mock('../modules/auth', () => ({ EntradaSesion: () => null, SessionProvider: () => null, useSession: () => ({}) }));
jest.mock('expo-status-bar', () => ({ StatusBar: () => null }));
jest.mock('@expo-google-fonts/inter', () => ({ useFonts: () => [false] }));
jest.mock('../modules/actualizacion/AvisoActualizacion', () => {
  const { Text } = require('react-native');
  const { useSafeAreaInsets } = require('react-native-safe-area-context');
  return { AvisoActualizacion: () => <Text testID="inset-adentro">{String(useSafeAreaInsets().bottom)}</Text> };
});

const insets = (bottom: number) => ({ top: 24, left: 0, right: 0, bottom });

function Sonda() {
  return (
    <>
      <Text testID="inset-adentro">{String(useSafeAreaInsets().bottom)}</Text>
      <Text testID="margen-real">{String(useMargenBarraSistema())}</Text>
    </>
  );
}

// Jest corre como iPhone, y el margen es sólo de Android.
const plataforma = Platform.OS;
const leerAjuste = jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled');
const escucharAjuste = jest.spyOn(AccessibilityInfo, 'addEventListener');
beforeEach(() => {
  Platform.OS = 'android';
  mockBarra.mockClear();
  leerAjuste.mockReset().mockResolvedValue(false);
  escucharAjuste.mockReset().mockReturnValue({ remove: jest.fn() } as never);
});
afterEach(() => {
  Platform.OS = plataforma;
});

async function montar(bottom: number, hijos: React.ReactNode) {
  return render(
    <SafeAreaInsetsContext.Provider value={insets(bottom)}>
      <ThemeProvider skinForzado="claro">
        <MargenBarraSistema>{hijos}</MargenBarraSistema>
      </ThemeProvider>
    </SafeAreaInsetsContext.Provider>,
  );
}

type Nodo = { props: { style?: unknown }; children?: unknown[] | null };
/** Los `paddingBottom` de todo el árbol: la raíz es la que reserva. */
function reservas(nodo: unknown): number[] {
  if (Array.isArray(nodo)) return nodo.flatMap(reservas);
  if (nodo == null || typeof nodo !== 'object') return [];
  const { props, children } = nodo as Nodo;
  const relleno = StyleSheet.flatten(props.style as never) as { paddingBottom?: number } | undefined;
  return [...(relleno?.paddingBottom != null ? [relleno.paddingBottom] : []), ...reservas(children ?? [])];
}

describe('MargenBarraSistema', () => {
  it.each([48, 24, 0])('con %i abajo la raíz reserva eso y adentro el inset vale 0', async (bottom) => {
    await montar(bottom, <Sonda />);
    expect(reservas(screen.toJSON())).toEqual([bottom]);
    expect(screen.getByTestId('inset-adentro')).toHaveTextContent('0');
    expect(screen.getByTestId('margen-real')).toHaveTextContent(String(bottom));
  });

  it.each(['ios', 'web'] as const)('en %s no reserva nada y el área segura llega intacta', async (os) => {
    Platform.OS = os;
    await montar(34, <Sonda />);
    expect(reservas(screen.toJSON())).toEqual([0]);
    expect(screen.getByTestId('inset-adentro')).toHaveTextContent('34');
    expect(screen.getByTestId('margen-real')).toHaveTextContent('0');
  });

  it('el layout raíz lo monta: reserva el margen y oculta la barra con las animaciones prendidas', async () => {
    const lib = require('react-native-safe-area-context').default ?? require('react-native-safe-area-context');
    const antes = lib.initialWindowMetrics.insets.bottom;
    lib.initialWindowMetrics.insets.bottom = 48;
    try {
      await render(<LayoutRaiz />);
      await act(async () => new Promise((r) => setImmediate(r)));
      expect(reservas(screen.toJSON())).toContain(48);
      expect(screen.getByTestId('inset-adentro')).toHaveTextContent('0');
      expect(mockBarra).toHaveBeenLastCalledWith({ style: 'dark', hidden: true });
    } finally {
      lib.initialWindowMetrics.insets.bottom = antes;
    }
  });
});

describe('BarraNavegacion', () => {
  it.each<[NombreSkin, string]>([
    ['claro', 'dark'],
    ['oscuro', 'light'],
  ])('en la piel %s: botones %s y fondo del color de la piel', async (skin, style) => {
    await render(
      <ThemeProvider skinForzado={skin}>
        <MargenBarraSistema>
          <BarraNavegacion />
        </MargenBarraSistema>
      </ThemeProvider>,
    );
    expect(mockBarra).toHaveBeenLastCalledWith({ style, hidden: true });
    const raiz = screen.toJSON() as unknown as Nodo;
    expect(StyleSheet.flatten(raiz.props.style as never)).toMatchObject({ backgroundColor: SKINS[skin].color.fondo });
  });

  const barra = () => (
    <ThemeProvider skinForzado="claro">
      <BarraNavegacion />
    </ThemeProvider>
  );
  const oculta = () => mockBarra.mock.lastCall?.[0].hidden;

  it('mientras Android no contesta queda visible', async () => {
    leerAjuste.mockReturnValue(new Promise(() => {}));
    await render(barra());
    expect(oculta()).toBe(false);
  });

  it('si la lectura del ajuste falla queda visible', async () => {
    leerAjuste.mockRejectedValue(new Error('sin soporte'));
    await render(barra());
    expect(leerAjuste).toHaveBeenCalled();
    expect(oculta()).toBe(false);
  });

  it.each([
    [true, false],
    [false, true],
  ])('con las animaciones apagadas = %s, oculta = %s', async (apagadas, esperada) => {
    leerAjuste.mockResolvedValue(apagadas);
    await render(barra());
    expect(oculta()).toBe(esperada);
  });

  const cambiarAjuste = (apagadas: boolean) =>
    act(async () => {
      for (const [evento, fn] of escucharAjuste.mock.calls as unknown as [string, (v: boolean) => void][]) {
        if (evento === 'reduceMotionChanged') fn(apagadas);
      }
    });

  it('cambia en vivo: apagar las animaciones la muestra y prenderlas la oculta', async () => {
    await render(barra());
    expect(oculta()).toBe(true);
    await cambiarAjuste(true);
    expect(oculta()).toBe(false);
    await cambiarAjuste(false);
    expect(oculta()).toBe(true);
  });

  it('un cambio en vivo no lo pisa la lectura inicial que llega tarde', async () => {
    let contestar: (v: boolean) => void = () => {};
    leerAjuste.mockReturnValue(new Promise<boolean>((r) => (contestar = r)));
    await render(barra());
    await cambiarAjuste(true);
    await act(async () => contestar(false));
    expect(oculta()).toBe(false);
  });

  it('🔴 un solo archivo toca la barra y la oculta sólo según el ajuste (E1.112: oculta puede comer toques)', () => {
    const raiz = join(__dirname, '..', '..');
    const fuentes = ['app', 'src', 'plugins'].flatMap((dir) =>
      (readdirSync(join(raiz, dir), { recursive: true }) as string[])
        .filter((f) => /\.[jt]sx?$/.test(f) && !/\.test\./.test(f))
        .map((f) => join(dir, f)),
    );
    // Un solo archivo toca la librería, con cualquier forma de importarla, y es el que decide según el ajuste.
    const importan = fuentes.filter((f) => /['"`]expo-navigation-bar(\/[^'"`]*)?['"`]/.test(readFileSync(join(raiz, f), 'utf8')));
    expect(importan).toEqual([join('src', 'theme', 'BarraNavegacion.tsx')]);
    const unico = readFileSync(join(raiz, importan[0]!), 'utf8');
    expect(unico.match(/\shidden=\{[^}]*\}|\shidden[\s/>]/g)).toEqual([' hidden={reducido === false}']);
    expect(unico).toContain('const reducido = useMovimientoReducidoConocido();');
    expect(unico).not.toMatch(/\.setHidden\(|setVisibilityAsync\(/);

    // La configuración nativa tampoco: ni el plugin con `hidden` ni la clave vieja de Expo.
    const { expo } = JSON.parse(readFileSync(join(raiz, 'app.json'), 'utf8'));
    const plugin = (expo.plugins as (string | [string, object])[]).find(
      (p) => (Array.isArray(p) ? p[0] : p) === 'expo-navigation-bar',
    );
    expect(JSON.stringify(plugin ?? '')).not.toMatch(/hidden|visib|immersive/i);
    expect(expo.androidNavigationBar?.visible).toBeUndefined();
  });
});

describe('quien mide contra la ventana descuenta el margen', () => {
  // La barra oculta reaparece con el teclado: el margen que vale es el de ahora, no el de cuando se abrió.
  it.each([[48, 48], [24, 24], [0, 0], [0, 48], [48, 0]])('Mi día: barra de %i al abrir el teclado y de %i después, el campo queda justo encima', async (alAbrir, despues) => {
    const ventana = Dimensions.get('window').height;
    const screenY = Math.round(ventana * 0.6);
    const manejadores: Record<string, (e?: unknown) => void> = {};
    const alta = jest.spyOn(Keyboard, 'addListener').mockImplementation(((evento: string, fn: (e?: unknown) => void) => {
      manejadores[evento] = fn;
      return { remove: jest.fn() };
    }) as never);
    const sv = jest.spyOn(Reanimated, 'useSharedValue').mockImplementation(((inicial: unknown) => useRef({ value: inicial }).current) as never);
    const estilo = jest.spyOn(Reanimated, 'useAnimatedStyle').mockImplementation(((f: () => object) => f()) as never);
    const panel = (
      <PanelDeslizable testID="panel" arrancaAbajo fondo={<Text>fondo</Text>} pieAbajo={<Text>campo</Text>} altoPieAbajo={60}>
        <Text>chat</Text>
      </PanelDeslizable>
    );
    const arbol = (bottom: number) => (
      <SafeAreaInsetsContext.Provider value={insets(bottom)}>
        <ThemeProvider skinForzado="claro">
          <MargenBarraSistema>{panel}</MargenBarraSistema>
        </ThemeProvider>
      </SafeAreaInsetsContext.Provider>
    );
    const y = () => (StyleSheet.flatten(screen.getByTestId('panel-capa').props.style) as { transform: { translateY: number }[] }).transform[0]!.translateY;
    try {
      const { rerender } = await render(arbol(alAbrir));
      await fireEvent(screen.getByTestId('panel'), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 400, height: ventana } } });
      await rerender(arbol(alAbrir + 1));
      await rerender(arbol(alAbrir));
      const reposo = y();
      expect(reposo).toBeGreaterThan(0);
      manejadores.keyboardDidShow?.({ endCoordinates: { screenY } });
      await rerender(arbol(despues + 1));
      await rerender(arbol(despues));
      expect(reposo - y()).toBe(ventana - screenY - despues);
      manejadores.keyboardDidHide?.();
      await rerender(arbol(despues + 1));
      await rerender(arbol(despues));
      expect(y()).toBe(reposo);
    } finally {
      alta.mockRestore();
      sv.mockRestore();
      estilo.mockRestore();
    }
  });

  it.each([48, 24, 0])('tutorial: con %i de barra, lo nítido es el campo donde está de verdad', async (margen) => {
    await montar(margen, <TutorialPrimerIngreso onFin={jest.fn()} muestraFunciones={<Text>funciones</Text>} />);
    await act(async () => {
      require('@testing-library/react-native').fireEvent.press(screen.getByTestId('tutorial-siguiente'));
    });
    const velo = StyleSheet.flatten(screen.getByTestId('tutorial-velo-arriba').props.style) as { height: number };
    expect(velo.height).toBe(Dimensions.get('window').height - margen - (ALTO_COMPOSER_REPOSO - 6));
  });
});
