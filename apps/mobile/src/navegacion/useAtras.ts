import { useEffect } from 'react';
import { BackHandler } from 'react-native';

/**
 * «Atrás» de Android para pasos que viven en `useState` (E1.84). Ocupado: se traga el gesto. Con `alVolver`:
 * lo llama. Sin ninguno de los dos no registra nada y decide Android.
 */
export function useAtras(alVolver: (() => void) | undefined, ocupado: boolean) {
  useEffect(() => {
    if (!ocupado && alVolver == null) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!ocupado) alVolver?.();
      return true;
    });
    return () => sub.remove();
  }, [alVolver, ocupado]);
}
