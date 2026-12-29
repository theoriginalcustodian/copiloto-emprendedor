import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState } from 'react-native';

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
 * Cuánto se espera antes de volver a pedir solo un tablero que no cargó (E1.149). Crece para no insistirle
 * a un servidor caído; el último valor se repite.
 */
export const ESPERAS_REINTENTO_MS = [15_000, 30_000, 60_000] as const;

/** Un pedido que lleva más que esto se da por perdido: el corte de `http` no cubre la lectura del cuerpo. */
export const PEDIDO_PERDIDO_MS = 30_000;

/**
 * El tablero del detector, para Mi día y Tu día. Se relee al recuperar el foco, no sólo al montar: una
 * tarjeta puede morir por una acción hecha en otra pantalla. Si algo falla degrada a `no_disponible`, que
 * cada pantalla DICE: nunca simula tarjetas. Mientras está así y la pantalla se ve, vuelve a pedir solo
 * (E1.149), también apenas la app vuelve de segundo plano: la red puede volver sin que cambie el foco. `alRecuperarse` (estable, con `useCallback`) corre
 * sólo cuando ese pedido anduvo.
 */
export function useTableroMiDia(alRecuperarse?: () => void) {
  const [estado, setEstado] = useState<EstadoLista>('cargando');
  const [tablero, setTablero] = useState<TableroMiDia | null>(null);
  const vivo = useRef(true);
  // Sólo escribe el último pedido: uno viejo que contesta tarde no puede tapar al nuevo.
  const pedido = useRef(0);
  /** Cuándo salió el último pedido, si todavía no contestó. */
  const enVueloDesde = useRef<number | null>(null);

  /** `true` si el tablero quedó cargado con ESTE pedido. */
  const cargar = useCallback(async (): Promise<boolean> => {
    const mio = ++pedido.current;
    const vigente = () => vivo.current && mio === pedido.current;
    enVueloDesde.current = Date.now();
    try {
      const res = await leerTablero();
      if (!vigente()) return false;
      if (res.status === 'ok') {
        setTablero(res.tablero);
        setEstado('ok');
        return true;
      }
      setEstado('no_disponible');
    } catch {
      if (vigente()) setEstado('no_disponible');
    } finally {
      if (mio === pedido.current) enVueloDesde.current = null;
    }
    return false;
  }, []);

  useEffect(() => {
    if (estado !== 'no_disponible') return undefined;
    let intento = 0;
    let reloj: ReturnType<typeof setTimeout>;
    const programar = () => {
      const espera = ESPERAS_REINTENTO_MS[Math.min(intento, ESPERAS_REINTENTO_MS.length - 1)];
      reloj = setTimeout(pedir, espera);
    };
    const pedir = () => {
      const desde = enVueloDesde.current;
      const esperando = desde !== null && Date.now() - desde < PEDIDO_PERDIDO_MS;
      // Sin foco, en segundo plano o con otro pedido andando no se pide: se vuelve a mirar en la próxima.
      if (vivo.current && AppState.currentState !== 'background' && !esperando) {
        intento += 1;
        void cargar().then((ok) => {
          if (ok) alRecuperarse?.();
        });
      }
      programar();
    };
    programar();
    const oyente = AppState.addEventListener('change', (siguiente) => {
      if (siguiente !== 'active') return;
      clearTimeout(reloj);
      intento = 0;
      pedir();
    });
    return () => {
      clearTimeout(reloj);
      oyente.remove();
    };
  }, [estado, cargar, alRecuperarse]);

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
