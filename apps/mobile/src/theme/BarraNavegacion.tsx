import type { NavigationBarStyle } from 'expo-navigation-bar';

import { useSkin } from './ThemeProvider';
import type { NombreSkin } from './tokens';

/**
 * Color de los BOTONES, no del fondo: el nativo hace `isAppearanceLightNavigationBars = (style == "dark")`, así que
 * `'dark'` son botones oscuros, igual que en `BarraEstado`. El comentario de `NavigationBar.types.ts` dice lo contrario.
 */
const BOTONES_POR_PIEL: Record<NombreSkin, NavigationBarStyle> = {
  claro: 'dark',
  oscuro: 'light',
};

/**
 * E1.119 — la barra de Android queda SIEMPRE visible: ocultada, a veces quedaba «fantasma» encima de la app y se
 * comía los toques de «Enviar» (E1.112). El lugar lo reserva `MargenBarraSistema`. No volver a pedir `hidden`.
 *
 * El módulo es nativo y se pide en runtime: en un APK que no lo traiga, un `import` estático tira el layout raíz.
 */
export function BarraNavegacion() {
  const [skin] = useSkin();
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- ver arriba: nativo opcional
    const Barra = require('expo-navigation-bar')?.NavigationBar;
    return Barra ? <Barra style={BOTONES_POR_PIEL[skin]} hidden={false} /> : null;
  } catch {
    return null;
  }
}
