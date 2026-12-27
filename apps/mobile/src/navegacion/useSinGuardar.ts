import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, BackHandler } from 'react-native';
import { useSharedValue } from 'react-native-reanimated';

/** Lo que un formulario le cuenta a su marco para no perder lo cargado al salir (E1.85). */
export interface FormularioAbierto {
  sucio: boolean;
  ocupado: boolean;
  /** El cierre propio del formulario: a dónde va «atrás». */
  alCerrar: () => void;
}

export interface RegistroSinGuardar {
  publicar: (formulario: FormularioAbierto) => void;
  retirar: () => void;
}

/** Lo provee `MarcoGlass`. Sin marco (tarjetas del chat) es `null` y no pasa nada. */
export const ContextoSinGuardar = createContext<RegistroSinGuardar | null>(null);

/** `activo: false` = todavía no hay formulario a la vista (la nota de «Tu día» cerrada). */
export function useSinGuardar({ sucio, ocupado, alCerrar, activo = true }: FormularioAbierto & { activo?: boolean }) {
  const registro = useContext(ContextoSinGuardar);
  useEffect(() => {
    if (registro == null || !activo) return;
    return registro.retirar;
  }, [registro, activo]);
  // En cada render: `alCerrar` suele ser una función nueva y tiene que ser la última.
  useEffect(() => {
    if (activo) registro?.publicar({ sucio, ocupado, alCerrar });
  });
}

/** La mitad del marco: guarda el formulario, atiende «atrás» y hace la pregunta. */
export function useGuardiaDeSalida(enfocada: boolean) {
  const formulario = useRef<FormularioAbierto | null>(null);
  const preguntando = useRef(false);
  const [hayFormulario, setHayFormulario] = useState(false);
  /** Para el worklet del arrastre: compartido, así ensuciarse no rearma el gesto. */
  const preguntaAlArrastrar = useSharedValue(false);

  const registro = useMemo<RegistroSinGuardar>(
    () => ({
      publicar: (f) => {
        formulario.current = f;
        preguntaAlArrastrar.value = f.sucio && !f.ocupado;
        setHayFormulario(true);
      },
      retirar: () => {
        formulario.current = null;
        preguntaAlArrastrar.value = false;
        setHayFormulario(false);
      },
    }),
    [preguntaAlArrastrar],
  );

  const preguntar = useCallback((descartar: () => void) => {
    if (preguntando.current) return;
    preguntando.current = true;
    const soltar = () => {
      preguntando.current = false;
    };
    Alert.alert(
      '¿Salir sin guardar?',
      'Se pierde lo que cargaste.',
      [
        { text: 'Seguir cargando', style: 'cancel', onPress: soltar },
        {
          text: 'Descartar',
          style: 'destructive',
          onPress: () => {
            soltar();
            descartar();
          },
        },
      ],
      { cancelable: true, onDismiss: soltar },
    );
  }, []);

  /** «‹ Volver»: con cambios y sin guardado en curso pregunta; si no, sale directo. */
  const salir = useCallback(
    (cerrar: () => void) => {
      const f = formulario.current;
      if (f?.sucio && !f.ocupado) preguntar(cerrar);
      else cerrar();
    },
    [preguntar],
  );

  // «Atrás» de Android: sólo con la ruta en foco (la de abajo sigue montada) y con un formulario.
  useEffect(() => {
    if (!enfocada || !hayFormulario) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      const f = formulario.current;
      if (f == null) return false;
      if (f.ocupado) return true;
      if (f.sucio) preguntar(() => formulario.current?.alCerrar());
      else f.alCerrar();
      return true;
    });
    return () => sub.remove();
  }, [enfocada, hayFormulario, preguntar]);

  return { registro, preguntaAlArrastrar, preguntar, salir };
}
