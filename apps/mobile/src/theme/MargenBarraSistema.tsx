import { createContext, useContext, useMemo, type PropsWithChildren } from 'react';
import { Platform, View } from 'react-native';
import { SafeAreaInsetsContext, useSafeAreaInsets } from 'react-native-safe-area-context';

import { useTema } from './ThemeProvider';

const MargenReal = createContext(0);

/**
 * E1.119 — el margen que la raíz ya reservó abajo. Sólo para quien mide contra la VENTANA (teclado, tutorial) o
 * dibuja en otra ventana (`<Modal>`): al resto `insets.bottom` le llega en 0 y no tiene que sumar nada.
 */
export function useMargenBarraSistema(): number {
  return useContext(MargenReal);
}

/**
 * E1.119 — toda la app le reserva lugar acá, una sola vez, a la barra del sistema (botones o gestos), según el margen
 * real: con la barra oculta (`BarraNavegacion`) es 0. Adentro `insets.bottom` vale 0, para que nadie lo cuente dos veces.
 *
 * Sólo Android: en iPhone y web no reserva nada y el contexto de áreas seguras pasa intacto.
 */
export function MargenBarraSistema({ children }: PropsWithChildren) {
  const tema = useTema();
  const insets = useSafeAreaInsets();
  const android = Platform.OS === 'android';
  const margen = android ? insets.bottom : 0;
  const adentro = useMemo(() => (android ? { ...insets, bottom: 0 } : insets), [android, insets]);
  return (
    <MargenReal.Provider value={margen}>
      <View style={{ flex: 1, paddingBottom: margen, backgroundColor: tema.color.fondo }}>
        <SafeAreaInsetsContext.Provider value={adentro}>{children}</SafeAreaInsetsContext.Provider>
      </View>
    </MargenReal.Provider>
  );
}
