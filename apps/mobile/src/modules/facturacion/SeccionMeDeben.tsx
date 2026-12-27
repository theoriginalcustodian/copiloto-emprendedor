/**
 * `SeccionMeDeben` — **la plata que facturaste y todavía no entró.**
 *
 * 🔴 **Sección de Facturación, no pantalla aparte.** Misma decisión que «Mis comprobantes» (plan §0):
 * lo que se debe *son* las facturas emitidas, y separarlo en otro destino obligaría a preguntarse en
 * cuál de los dos lugares está una factura concreta. Acá se ve arriba del listado completo porque es
 * la pregunta que se hace primero al abrir Facturación.
 *
 * 🔴 **El total lo suma el BACKEND (`total_adeudado`) y se muestra tal cual.** Sumar acá daría un
 * segundo número para la misma pregunta; el día que difieran —un redondeo, una página que no llegó— el
 * emprendedor ve dos verdades y deja de creerle a las dos. Y es plata: los importes viajan como string
 * decimal y no pasan por `Number` en ningún punto de este archivo.
 *
 * 🔴 **Vacío y "no pudimos consultar" NO son la misma pantalla.** «No te debe nadie» es la frase más
 * tranquilizadora que puede decir esta app, y dicha sobre la ausencia total del dato es una mentira
 * que nadie va a cuestionar. El cliente distingue los dos casos (`no_disponible` vs `[]`) y acá se
 * pintan distinto.
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import {
  formatearImporte,
  listarImpagos,
  obtenerComprobante,
  type Comprobante,
  type ComprobanteImpago,
} from '@copiloto/core';

import { useTema } from '../../theme/ThemeProvider';
import { elevacion } from '../../theme/BloqueCifra';
import { conAlfa } from '../../theme/glass/conAlfa';
import { pressableStyle } from '../../theme/glass/presion';

type EstadoLista = 'cargando' | 'ok' | 'no_disponible';

export interface SeccionMeDebenHandle {
  /** Vuelve a preguntar. La usa la pantalla después de un cobro y en el tirón-para-actualizar. */
  recargar: () => Promise<void>;
  /** Invalida la factura que se está pidiendo: la pantalla ya pasó a otra cosa y no debe abrirse encima. */
  olvidarApertura: () => void;
}

export interface SeccionMeDebenProps {
  /** Tocar una fila pide esa factura y, si llega, la entrega. El detalle lo dibuja la PANTALLA. */
  onVerDetalle?: (c: Comprobante) => void;
  testID?: string;
}

/**
 * Cuánto hace que está impaga, **dicho como lo diría alguien**. `dias` puede ser `null` —el backend no
 * lo calculó— y ahí no se escribe nada: «hace 0 días» sobre una factura de marzo es peor que el
 * silencio.
 */
function antiguedad(dias: number | null): string | null {
  if (dias == null) return null;
  if (dias <= 0) return 'de hoy';
  if (dias === 1) return 'de ayer';
  if (dias < 30) return `hace ${dias} días`;
  const meses = Math.floor(dias / 30);
  return meses === 1 ? 'hace más de un mes' : `hace más de ${meses} meses`;
}

export const SeccionMeDeben = forwardRef<SeccionMeDebenHandle, SeccionMeDebenProps>(
  function SeccionMeDeben({ onVerDetalle, testID = 'facturacion-me-deben' }, ref) {
    const tema = useTema();
    const [estado, setEstado] = useState<EstadoLista>('cargando');
    const [filas, setFilas] = useState<readonly ComprobanteImpago[]>([]);
    const [total, setTotal] = useState<string | null>(null);
    const ultimoPedido = useRef(0);

    const cargar = useCallback(async () => {
      const pedido = ++ultimoPedido.current;
      let res: Awaited<ReturnType<typeof listarImpagos>> | null;
      try {
        res = await listarImpagos();
      } catch {
        res = null;
      }
      // Una respuesta vieja no pisa a una nueva.
      if (pedido !== ultimoPedido.current) return;
      if (res?.status === 'ok') {
        setFilas(res.comprobantes);
        setTotal(res.totalAdeudado);
        setEstado('ok');
        return;
      }
      // Las filas quedan: son las de la última respuesta buena.
      setEstado('no_disponible');
    }, []);

    // La factura que se está abriendo. `turno` sube con cada pedido y con cada `olvidarApertura`: la
    // respuesta que vuelve con otro turno ya no abre nada.
    const [apertura, setApertura] = useState<{ id: number; fallo: boolean } | null>(null);
    const turno = useRef(0);
    const pidiendo = useRef<number | null>(null);
    const montada = useRef(true);
    useEffect(() => {
      montada.current = true;
      return () => {
        montada.current = false;
      };
    }, []);

    const olvidarApertura = useCallback(() => {
      turno.current += 1;
      pidiendo.current = null;
      setApertura(null);
    }, []);

    async function abrir(id: number) {
      // Dos toques en la misma fila: un solo pedido.
      if (!onVerDetalle || pidiendo.current === id) return;
      const mio = ++turno.current;
      pidiendo.current = id;
      setApertura({ id, fallo: false });
      let res: Awaited<ReturnType<typeof obtenerComprobante>> | null;
      try {
        res = await obtenerComprobante(id);
      } catch {
        res = null;
      }
      if (mio !== turno.current || !montada.current) return;
      pidiendo.current = null;
      if (res?.status === 'ok') {
        setApertura(null);
        onVerDetalle(res.comprobante);
      } else setApertura({ id, fallo: true });
    }

    useImperativeHandle(ref, () => ({ recargar: cargar, olvidarApertura }), [cargar, olvidarApertura]);

    useEffect(() => {
      void cargar();
    }, [cargar]);

    return (
      <View testID={testID} style={styles.seccion}>
        {/* El total va en el mismo renglón que el rótulo, a la derecha y en tinta: es un dato, no un botón
            (antes iba en terracota, que en Odobi marca lo que se toca). */}
        <View style={styles.rotulo}>
          <Text accessibilityRole="header" style={{ color: tema.color.texto, fontFamily: tema.fuente.display, fontSize: tema.tipo.grande }}>
            Te deben
          </Text>
          {filas.length > 0 && total != null && (
            <Text testID={`${testID}-total`} style={{ color: tema.color.texto, fontFamily: tema.fuente.display, fontSize: tema.tipo.grande }}>
              {formatearImporte(total)}
            </Text>
          )}
        </View>

        {estado === 'cargando' && <ActivityIndicator testID={`${testID}-cargando`} color={tema.color.acento} />}

        {estado === 'no_disponible' && filas.length === 0 && (
          // No «no te debe nadie»: eso sería afirmar sobre un dato que no tenemos.
          <Text
            testID={`${testID}-no-disponible`}
            style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}
          >
            No pudimos consultar las facturas impagas.
          </Text>
        )}

        {estado === 'ok' && filas.length === 0 && (
          <Text testID={`${testID}-vacia`} style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
            No tenés facturas impagas.
          </Text>
        )}

        {filas.length > 0 && (
          <>
            {estado === 'no_disponible' && (
              <Text
                testID={`${testID}-desactualizada`}
                accessibilityRole="alert"
                style={{ color: tema.color.peligro, fontSize: tema.tipo.chico }}
              >
                No pudimos actualizar esta lista. Puede faltar lo último.
              </Text>
            )}
            {/* Una tarjeta blanca con una fila por factura impaga, como el resto de las listas (Martin 15/11). */}
            <View style={[styles.tarjeta, elevacion(tema.color.sombra), { backgroundColor: tema.color.superficie }]}>
              {filas.map((f, n) => {
                const bajo = [f.nro != null && f.receptorNombre != null ? `N° ${f.nro}` : null, antiguedad(f.dias)]
                  .filter((x): x is string => x != null)
                  .join(' · ');
                return (
                  <View
                    key={f.id}
                    testID={`${testID}-fila-${f.id}`}
                    style={n > 0 && { borderTopWidth: 1, borderTopColor: conAlfa(tema.color.texto, 0.12) }}
                  >
                    {/* `Pressable` de RNGH y no de `react-native`: la lista vive dentro del scroll de gestos. */}
                    <Pressable
                      testID={`${testID}-abrir-${f.id}`}
                      accessibilityRole="button"
                      onPress={() => void abrir(f.id)}
                      style={pressableStyle(styles.fila)}
                    >
                      <View style={styles.textos}>
                        <Text numberOfLines={2} style={{ color: tema.color.texto, fontFamily: tema.fuente.uiSemibold, fontSize: tema.tipo.base, lineHeight: 21 }}>
                          {/* Sin nombre de receptor no se inventa «Cliente»: los comprobantes anteriores
                              al 2026-07-21 no lo tienen, y el número identifica igual. */}
                          {f.receptorNombre ?? (f.nro != null ? `N° ${f.nro}` : 'Sin datos del cliente')}
                        </Text>
                        {bajo !== '' && (
                          <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, lineHeight: 18 }}>{bajo}</Text>
                        )}
                        {apertura?.id === f.id && !apertura.fallo && (
                          <ActivityIndicator testID={`${testID}-abriendo-${f.id}`} color={tema.color.acento} size="small" style={styles.abriendo} />
                        )}
                        {apertura?.id === f.id && apertura.fallo && (
                          <Text testID={`${testID}-error-abrir`} accessibilityRole="alert" style={{ color: tema.color.peligro, fontSize: tema.tipo.chico }}>
                            No pudimos abrir esa factura. Probá de nuevo.
                          </Text>
                        )}
                      </View>
                      {/* El SALDO, no el total: si le pagaron la mitad, lo que le deben es la otra mitad. */}
                      {f.saldo != null && (
                        <Text
                          testID={`${testID}-saldo-${f.id}`}
                          style={{ color: tema.color.texto, fontFamily: tema.fuente.display, fontSize: tema.tipo.base, lineHeight: 21 }}
                        >
                          {formatearImporte(f.saldo)}
                        </Text>
                      )}
                    </Pressable>
                  </View>
                );
              })}
            </View>
          </>
        )}
      </View>
    );
  },
);

const styles = StyleSheet.create({
  seccion: { gap: 12 },
  rotulo: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 12, paddingHorizontal: 4 },
  tarjeta: { borderRadius: 22, paddingHorizontal: 20 },
  fila: { flexDirection: 'row', alignItems: 'flex-start', gap: 14, paddingVertical: 16 },
  // `flex: 1` para que el saldo quede pegado al borde derecho y los textos cedan ancho, no al revés:
  // el importe empujado fuera de la fila es justo el dato que la sección existe para mostrar.
  textos: { flex: 1, gap: 2 },
  abriendo: { alignSelf: 'flex-start' },
});
