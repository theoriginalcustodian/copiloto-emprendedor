import type { NavigationBarStyle } from 'expo-navigation-bar';

import { useMovimientoReducidoConocido } from './movimientoReducido';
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
 * E1.157 — la barra de Android se oculta; se desliza desde el borde de abajo para verla. Queda a la vista si la
 * persona tiene las animaciones apagadas, y mientras no se sepa: en E1.112 la barra oculta a veces quedaba «fantasma»
 * encima de la app y se comía los toques de «Enviar», y eso sólo se midió con las animaciones apagadas (Android
 * virtual). El lugar, cuando está a la vista, lo reserva `MargenBarraSistema`.
 *
 * El módulo es nativo y se pide en runtime: en un APK que no lo traiga, un `import` estático tira el layout raíz.
 */
export function BarraNavegacion() {
  const [skin] = useSkin();
  const reducido = useMovimientoReducidoConocido();
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- ver arriba: nativo opcional
    const Barra = require('expo-navigation-bar')?.NavigationBar;
    return Barra ? <Barra style={BOTONES_POR_PIEL[skin]} hidden={reducido === false} /> : null;
  } catch {
    return null;
  }
}
