/**
 * «Pendientes de emitir»: las facturas cargadas que no salieron. La lista se le pide al servidor cada vez;
 * desde acá no se emite nada, sólo se abre la factura.
 *
 * Queda montada aunque no se vea (`visible`), para no perder lo ya mostrado si la próxima lectura falla.
 */
import { useFocusEffect } from 'expo-router';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import {
  ETIQUETA_REINTENTAR,
  ETIQUETA_VOLVER_A_LEER,
  facturasPendientes,
  filasDePendientes,
  formatearImporte,
  sinLasTerminadas,
  TEXTO_HAY_MAS_PENDIENTES,
  TEXTO_PENDIENTES_SIN_LECTURA,
  textoDeSinLeer,
  TITULO_PENDIENTES,
  type FacturasPendientes,
} from '@copiloto/core';

import { useTema } from '../../theme/ThemeProvider';
import { elevacion } from '../../theme/BloqueCifra';
import { FilaBotones } from '../../theme/glass/campos';

/** La lista del servidor puede atrasarse un instante: tras dejar una factura se lee otra vez. */
const ESPERA_RELECTURA_MS = 2000;

export interface SeccionPendientesHandle {
  /** El tirón-para-actualizar. */
  recargar: () => Promise<void>;
}

export interface SeccionPendientesProps {
  visible: boolean;
  /** La factura a la vista, si ya salió o terminó. */
  terminada: string | null;
  onAbrir: (facturaId: string) => void;
}

export const SeccionPendientes = forwardRef<SeccionPendientesHandle, SeccionPendientesProps>(
  function SeccionPendientes({ visible, terminada, onAbrir }, ref) {
    const tema = useTema();
    const [datos, setDatos] = useState<(FacturasPendientes & { pedido: number }) | null>(null);
    const [fallo, setFallo] = useState(false);
    const ultimoPedido = useRef(0);

    const cargar = useCallback(async () => {
      const pedido = ++ultimoPedido.current;
      try {
        const res = await facturasPendientes();
        // Una respuesta vieja no pisa a una nueva.
        if (pedido !== ultimoPedido.current) return;
        setDatos(res.status === 'ok' ? { ...res, pedido } : null);
        setFallo(false);
      } catch {
        if (pedido === ultimoPedido.current) setFallo(true);
      }
    }, []);

    useImperativeHandle(ref, () => ({ recargar: cargar }), [cargar]);

    // Antes que los efectos que piden la lista: lo que se pida desde acá ya sabe cómo quedó.
    const [terminadas, setTerminadas] = useState<Readonly<Record<string, number>>>({});
    useEffect(() => {
      if (terminada === null) return;
      const hasta = ultimoPedido.current; // acá y no adentro: React puede correr esa función después del próximo pedido
      setTerminadas((t) => ({ ...t, [terminada]: hasta }));
    }, [terminada]);

    // Al abrir, al volver a la pantalla y al volver a la lista.
    useFocusEffect(
      useCallback(() => {
        if (visible) void cargar();
      }, [visible, cargar]),
    );

    const estuvoOculta = useRef(!visible);
    useEffect(() => {
      if (!visible) {
        estuvoOculta.current = true;
        return;
      }
      if (!estuvoOculta.current) return;
      const otra = setTimeout(() => void cargar(), ESPERA_RELECTURA_MS);
      return () => clearTimeout(otra);
    }, [visible, cargar]);

    const filas = filasDePendientes(datos ? sinLasTerminadas(datos, terminadas, terminada) : []);
    const sinLeer = datos?.sinLeer ?? 0;
    const hayMas = datos?.hayMas === true;
    if (!visible || (!fallo && filas.length === 0 && sinLeer === 0 && !hayMas)) return null;

    const texto = { color: tema.color.texto, fontSize: tema.tipo.base };
    const tenue = { color: tema.color.textoTenue, fontSize: tema.tipo.chico };

    return (
      <View testID="facturacion-pendientes" style={styles.seccion}>
        <Text
          accessibilityRole="header"
          style={{ color: tema.color.texto, fontFamily: tema.fuente.display, fontSize: tema.tipo.grande, paddingHorizontal: 4 }}
        >
          {TITULO_PENDIENTES}
        </Text>

        {fallo && (
          <View style={styles.bloque}>
            <Text testID="facturacion-pendientes-error" accessibilityRole="alert" style={tenue}>
              {TEXTO_PENDIENTES_SIN_LECTURA}
            </Text>
            <FilaBotones
              compacto
              botones={[{ etiqueta: ETIQUETA_VOLVER_A_LEER, onPress: () => void cargar(), testID: 'facturacion-pendientes-releer' }]}
            />
          </View>
        )}

        {filas.map((f) => (
          <View
            key={f.facturaId}
            testID={`facturacion-pendientes-fila-${f.facturaId}`}
            style={[styles.tarjeta, elevacion(tema.color.sombra), { backgroundColor: tema.color.superficie }]}
          >
            <View style={styles.cabeza}>
              <Text style={[texto, styles.cliente, { fontFamily: tema.fuente.uiSemibold }]}>{f.cliente}</Text>
              <Text style={[texto, { fontFamily: tema.fuente.display }]}>
                {f.total == null ? 'Sin total' : formatearImporte(f.total)}
              </Text>
            </View>
            {f.renglones.map((r) => (
              <Text key={r} style={texto}>
                {r}
              </Text>
            ))}
            {f.boton != null && (
              <FilaBotones
                testID={`facturacion-pendientes-botones-${f.facturaId}`}
                botones={[{ etiqueta: f.boton, variante: f.boton === ETIQUETA_REINTENTAR ? 'primario' : 'secundario', onPress: () => onAbrir(f.facturaId), testID: `facturacion-pendientes-abrir-${f.facturaId}` }]}
              />
            )}
          </View>
        ))}

        {sinLeer > 0 && (
          <Text testID="facturacion-pendientes-sin-leer" style={tenue}>
            {textoDeSinLeer(sinLeer)}
          </Text>
        )}
        {hayMas && (
          <Text testID="facturacion-pendientes-hay-mas" style={tenue}>
            {TEXTO_HAY_MAS_PENDIENTES}
          </Text>
        )}
      </View>
    );
  },
);

const styles = StyleSheet.create({
  seccion: { gap: 12 },
  bloque: { gap: 8 },
  tarjeta: { borderRadius: 22, paddingHorizontal: 20, paddingVertical: 16, gap: 8 },
  // `wrap`: con letra grande el total baja a su renglón en vez de apretar el nombre.
  cabeza: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8 },
  cliente: { flexShrink: 1 },
});
