import { useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { FilaBotones } from './glass/campos';
import { useTema } from './ThemeProvider';

export interface AvisoReintentarProps {
  /** Va en el texto; el botón es `<testID>-reintentar`. */
  testID: string;
  texto: string;
  onReintentar: () => Promise<unknown> | void;
}

/**
 * `AvisoReintentar` — una pantalla no pudo cargar: se dice y se ofrece probar de nuevo, sin salir.
 *
 * El texto no habla de la conexión a propósito: el fallo también puede ser del servidor. No reintenta
 * solo: un toque es un pedido.
 */
export function AvisoReintentar({ testID, texto, onReintentar }: AvisoReintentarProps) {
  const tema = useTema();
  const [probando, setProbando] = useState(false);
  // El `ref` corta el segundo toque del mismo instante, antes de que se vea el botón deshabilitado.
  const enCurso = useRef(false);

  async function reintentar() {
    if (enCurso.current) return;
    enCurso.current = true;
    setProbando(true);
    try {
      await onReintentar();
    } catch {
      // El aviso queda como estaba, con el botón otra vez disponible: ya dice que no se pudo cargar.
    } finally {
      enCurso.current = false;
      setProbando(false);
    }
  }

  return (
    <View style={[styles.aviso, { gap: tema.espacio.md }]}>
      <Text testID={testID} style={[styles.texto, { color: tema.color.textoTenue, fontSize: tema.tipo.base }]}>
        {texto}
      </Text>
      <FilaBotones
        testID={`${testID}-fila`}
        compacto
        botones={[
          {
            etiqueta: probando ? 'Probando…' : 'Probar de nuevo',
            onPress: () => void reintentar(),
            deshabilitado: probando,
            testID: `${testID}-reintentar`,
          },
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  aviso: { alignItems: 'center' },
  texto: { textAlign: 'center' },
});
