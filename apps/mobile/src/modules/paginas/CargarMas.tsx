import { Text, View } from 'react-native';

import { FilaBotones } from '../../theme/glass/campos';
import { useTema } from '../../theme/ThemeProvider';

export interface CargarMasProps {
  hayMas: boolean;
  cargando: boolean;
  error: boolean;
  onCargarMas: () => void;
  testID: string;
}

/** El pie de una lista paginada (E1.21a): sin más páginas no dibuja nada. */
export function CargarMas({ hayMas, cargando, error, onCargarMas, testID }: CargarMasProps) {
  const tema = useTema();
  if (!hayMas) return null;
  return (
    <View style={{ gap: tema.espacio.sm }}>
      {error && (
        <Text testID={`${testID}-error`} style={{ color: tema.color.peligro, fontSize: tema.tipo.chico }}>
          No pudimos traer más. Probá de nuevo.
        </Text>
      )}
      <FilaBotones
        compacto
        botones={[{ etiqueta: cargando ? 'Cargando…' : 'Cargar más', onPress: onCargarMas, deshabilitado: cargando, testID }]}
      />
    </View>
  );
}
