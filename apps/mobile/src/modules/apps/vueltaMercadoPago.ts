import {
  completarMercadoPago,
  pedirLinkDeVinculacion,
  textoDeVueltaMercadoPago,
  type EstadoVueltaMercadoPago,
} from '@copiloto/core';
import * as Linking from 'expo-linking';
import { useEffect, useRef, useState } from 'react';
import { Alert } from 'react-native';

/**
 * El regreso de MercadoPago a la app (`copiloto://apps?mp_vuelta=…`). Se atiende por encima de las
 * pantallas (ver `app/_layout.tsx`), porque en la bienvenida la ruta `apps` no está montada. Los
 * datos quedan sólo en memoria.
 */

/** La misma vuelta llega por el arranque y por el evento, o se abre dos veces: se usa una sola. */
const atendidas = new Set<string>();
const oyentes = new Set<() => void>();

/** Avisa cuando se intentó terminar una conexión, para que la pantalla relea el catálogo. */
export function alTerminarVueltaMercadoPago(oyente: () => void): () => void {
  oyentes.add(oyente);
  return () => {
    oyentes.delete(oyente);
  };
}

/** El link de vinculación pedido desde la app: MercadoPago tiene que saber que vuelve acá. */
export function pedirLinkDesdeLaApp(connectPath: string) {
  return connectPath === '/mp/connect'
    ? pedirLinkDeVinculacion(connectPath, { origen: 'app' })
    : pedirLinkDeVinculacion(connectPath);
}

function leerVuelta(url: string | null): string | null {
  const crudo = url?.match(/[?&]mp_vuelta=([^&#]+)/)?.[1];
  if (!crudo) return null;
  try {
    return decodeURIComponent(crudo);
  } catch {
    return null;
  }
}

function avisar(status: EstadoVueltaMercadoPago) {
  const texto = textoDeVueltaMercadoPago(status);
  if (texto !== null) Alert.alert(texto);
}

export function useVueltaMercadoPago(estado: 'verificando' | 'autenticado' | 'anon' | 'no-habilitada') {
  const [pendiente, setPendiente] = useState<string | null>(null);
  const sinSesion = useRef(false);

  useEffect(() => {
    let viva = true;
    const recibir = (url: string | null) => {
      const vuelta = leerVuelta(url);
      if (vuelta === null || atendidas.has(vuelta)) return;
      atendidas.add(vuelta);
      setPendiente(vuelta);
    };
    void Linking.getInitialURL().then((url) => {
      if (viva) recibir(url);
    });
    const sub = Linking.addEventListener('url', ({ url }) => recibir(url));
    return () => {
      viva = false;
      sub.remove();
    };
  }, []);

  useEffect(() => {
    if (estado === 'verificando') return;
    if (estado !== 'autenticado') {
      // Sin sesión no se llama ni se guarda: después de entrar se pide conectar de nuevo.
      if (pendiente !== null) {
        sinSesion.current = true;
        setPendiente(null);
      }
      return;
    }
    if (sinSesion.current) {
      sinSesion.current = false;
      avisar('vencido');
    }
    if (pendiente === null) return;
    setPendiente(null);
    void completarMercadoPago(pendiente).then(({ status }) => {
      avisar(status);
      oyentes.forEach((oyente) => oyente());
    });
  }, [estado, pendiente]);
}
