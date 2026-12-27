/**
 * Aviso de versión vieja (E1.22b). Sólo Android: la web siempre carga la versión publicada.
 *
 * Va por fuera de la sesión, así también lo ve quien no puede entrar. Es un `Modal` y no un `Alert`
 * porque cuando la actualización es obligatoria tiene que quedar fijo, sin desmontar lo de atrás.
 */
import Constants from 'expo-constants';
import { useEffect, useRef, useState } from 'react';
import { AppState, Modal, Platform, StyleSheet, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

import { FilaBotones, type BotonFila } from '../../theme/glass/campos';
import { useMargenBarraSistema } from '../../theme/MargenBarraSistema';
import { useTema } from '../../theme/ThemeProvider';
import { abrirLink } from '../../util/abrirYCompartir';
import { consultarVersion, type PedidoDeActualizacion } from './versionMinima';

export const ENTRE_CONSULTAS_MS = 3_600_000;

export function AvisoActualizacion() {
  const tema = useTema();
  const margenBarra = useMargenBarraSistema();
  const [pedido, setPedido] = useState<PedidoDeActualizacion | null>(null);
  const [descartado, setDescartado] = useState(false);
  const ultimaConsulta = useRef<number | null>(null);

  useEffect(() => {
    if (Platform.OS !== 'android') return undefined;
    const consultar = () => {
      const ahora = Date.now();
      if (ultimaConsulta.current !== null && ahora - ultimaConsulta.current < ENTRE_CONSULTAS_MS) return;
      ultimaConsulta.current = ahora;
      void consultarVersion(Constants.expoConfig?.version).then(setPedido);
    };
    consultar();
    const suscripcion = AppState.addEventListener('change', (estado) => {
      if (estado === 'active') consultar();
    });
    return () => suscripcion.remove();
  }, []);

  if (!pedido || (descartado && !pedido.obligatoria)) return null;

  const { enlace, obligatoria } = pedido;
  const cerrar = () => {
    if (!obligatoria) setDescartado(true);
  };
  const botones: BotonFila[] = [
    {
      etiqueta: 'Actualizar',
      variante: 'primario',
      testID: 'actualizacion-si',
      onPress: () => void abrirLink(enlace, 'el enlace para actualizar'),
    },
  ];
  if (!obligatoria) {
    botones.push({ etiqueta: 'Ahora no', variante: 'secundario', testID: 'actualizacion-no', onPress: cerrar });
  }

  return (
    <Modal transparent testID="actualizacion-aviso" onRequestClose={cerrar}>
      {/* Un `Modal` es otra ventana nativa: sin su propia raíz de gestos, los botones no responden. */}
      {/* E1.119: tampoco la alcanza el margen de la raíz. */}
      <GestureHandlerRootView style={[styles.raiz, { paddingBottom: margenBarra, backgroundColor: tema.color.fondo }]}>
        <View
          style={[styles.contenido, { backgroundColor: tema.color.fondo, padding: tema.espacio.lg, gap: tema.espacio.md }]}
        >
          <Text style={{ color: tema.color.texto, fontFamily: tema.fuente.uiBold, fontSize: tema.tipo.titulo }}>
            Hay una versión nueva de Odobi
          </Text>
          <Text style={{ color: tema.color.texto, fontFamily: tema.fuente.ui, fontSize: tema.tipo.base }}>
            {obligatoria ? 'Actualizá la app para seguir usándola.' : 'Te recomendamos actualizarla.'}
          </Text>
          <FilaBotones botones={botones} />
        </View>
      </GestureHandlerRootView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  raiz: { flex: 1 },
  contenido: { flex: 1, justifyContent: 'center' },
});
