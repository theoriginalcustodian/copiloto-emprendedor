import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { Alert } from 'react-native';

import {
  borrarTarjetaMiDia,
  cambiarEstadoTarjetaMiDia,
  esResultadoIncierto,
  esSesionCambiada,
  leerTablero,
  type IdSolapa,
  type TableroMiDia,
} from '@copiloto/core';

export type EstadoLista = 'cargando' | 'ok' | 'no_disponible';

/**
 * El tablero del detector, para Mi día y Tu día. Se relee al recuperar el foco, no sólo al montar: una
 * tarjeta puede morir por una acción hecha en otra pantalla. Si algo falla degrada a `no_disponible`, que
 * cada pantalla DICE: nunca simula tarjetas.
 */
export function useTableroMiDia() {
  const [estado, setEstado] = useState<EstadoLista>('cargando');
  const [tablero, setTablero] = useState<TableroMiDia | null>(null);
  const vivo = useRef(true);

  const cargar = useCallback(async () => {
    try {
      const res = await leerTablero();
      if (!vivo.current) return;
      if (res.status === 'ok') {
        setTablero(res.tablero);
        setEstado('ok');
        return;
      }
      setEstado('no_disponible');
    } catch {
      if (vivo.current) setEstado('no_disponible');
    }
  }, []);

  // Las dos pantallas borran: la tarjeta anotada lleva «Borrar» a la vista en Mi día y en Tu día, y en Tu día
  // además por swipe. Se relee el tablero: la tarjeta se va porque el backend confirmó, no porque se asumió.
  const borrar = useCallback(
    async (id: string) => {
      try {
        const res = await borrarTarjetaMiDia(id);
        // `no_encontrado`: ya no está, que es lo que se pidió. Pasa al reintentar un borrado cuya respuesta se perdió.
        if (res.status === 'ok' || res.status === 'no_encontrado') {
          void cargar();
          return;
        }
        Alert.alert('No se pudo borrar la tarjeta', 'Probá de nuevo en un momento.');
      } catch (err) {
        if (esSesionCambiada(err)) return;
        if (esResultadoIncierto(err)) Alert.alert('No pudimos confirmar si se borró', 'Probá de nuevo.');
        else Alert.alert('No se pudo borrar la tarjeta', 'Probá de nuevo en un momento.');
      }
    },
    [cargar],
  );

  // El único lugar que cambia de estado una tarjeta: avanzar, «Realizado» y el cierre que vuelve del chat. Sin
  // conexión el pedido LANZA: tiene que avisar igual que cualquier otra falla.
  const mover = useCallback(
    async (id: string, destino: IdSolapa, titulo: string, ayuda = 'Probá de nuevo en un momento.') => {
      try {
        const res = await cambiarEstadoTarjetaMiDia(id, destino);
        if (res.status === 'ok') {
          void cargar();
          return;
        }
        if (res.status === 'no_encontrado') {
          Alert.alert(titulo, 'Esa tarjeta ya no está.');
          void cargar();
          return;
        }
        Alert.alert(titulo, res.status === 'estado_invalido' ? res.motivo : ayuda);
      } catch (err) {
        if (esSesionCambiada(err)) return;
        Alert.alert(esResultadoIncierto(err) ? 'No pudimos confirmar el cambio' : titulo, ayuda);
      }
    },
    [cargar],
  );

  useFocusEffect(
    useCallback(() => {
      vivo.current = true;
      void cargar();
      return () => {
        vivo.current = false;
      };
    }, [cargar]),
  );

  return { estado, tablero, cargar, borrar, mover };
}
