import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import { formatearFechaLarga, formatearImporte, MAX_RENGLONES_TICKET } from '@copiloto/core';

import { PRESS_FADE, pressableStyle } from '../../theme/glass/presion';
import { useTema } from '../../theme/ThemeProvider';
import type { ValoresInicialesGasto } from './FormularioGasto';

/**
 * Lo que se leyó del ticket, de sólo lectura y desplegable en el lugar (no es una ventana: vive en la tarjeta
 * del chat y en la pantalla de Gastos). Muestra lo LEÍDO, no lo que el emprendedor corrigió en los campos.
 * No se escribe en ningún registro.
 */
export function LoLeidoDelTicket({ leido }: { leido: ValoresInicialesGasto }) {
  const tema = useTema();
  const [abierto, setAbierto] = useState(false);
  const renglones = (leido.renglones ?? []).slice(0, MAX_RENGLONES_TICKET);
  const datos = [
    ['Comercio', leido.proveedor ?? ''],
    ['Fecha', leido.fechaLeida === false ? 'no la leímos' : formatearFechaLarga(leido.fecha ?? '')],
    ['Total', leido.montoSugerido != null ? formatearImporte(leido.montoSugerido) : ''],
  ].filter(([, valor]) => valor !== '');

  if (datos.length === 0 && renglones.length === 0) return null;

  const tenue = { color: tema.color.textoTenue, fontSize: tema.tipo.chico };
  const normal = { color: tema.color.texto, fontSize: tema.tipo.chico };

  return (
    <View style={{ gap: tema.espacio.sm }}>
      <Pressable
        testID="gasto-ticket-ver"
        accessibilityRole="button"
        accessibilityState={{ expanded: abierto }}
        onPress={() => setAbierto((a) => !a)}
        style={pressableStyle(undefined, PRESS_FADE)}
        hitSlop={8}
      >
        <Text style={[tenue, { textDecorationLine: 'underline' }]}>
          {abierto ? 'Ocultar lo que leímos' : 'Ver lo que leímos'}
        </Text>
      </Pressable>
      {abierto && (
        <View testID="gasto-ticket-detalle" style={{ gap: 4 }}>
          {datos.map(([rotulo, valor]) => (
            <Text key={rotulo} style={normal}>
              <Text style={tenue}>{rotulo}: </Text>
              {valor}
            </Text>
          ))}
          {renglones.length > 0 && <Text style={[tenue, { marginTop: 6 }]}>Renglones del ticket</Text>}
          {renglones.map((renglon, i) => (
            <Text key={i} style={normal}>
              {renglon}
            </Text>
          ))}
        </View>
      )}
    </View>
  );
}
