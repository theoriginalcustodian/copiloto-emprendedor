import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, BackHandler } from 'react-native';
import { useSharedValue } from 'react-native-reanimated';

import { textoDeSalirSinEmitir, TITULO_SALIR_SIN_EMITIR } from '@copiloto/core';

/** Lo que un formulario le cuenta a su marco para no perder lo cargado al salir (E1.85). */
export interface FormularioAbierto {
  sucio: boolean;
  ocupado: boolean;
  /** Se pierde al dejar la pantalla («‹ Volver», arrastre, `useSalidaCuidada`) pero no con «atrás». */
  sucioAlSalir?: boolean;
  /** Lo cargado queda guardado en el servidor hasta esta fecha y no hay nada sin guardar acá: salir no lo pierde. */
  quedaHasta?: string;
  /** El cierre propio del formulario: a dónde va «atrás». */
  alCerrar: () => void;
}

export interface RegistroSinGuardar {
  publicar: (formulario: FormularioAbierto) => void;
  retirar: () => void;
  /** Sale por `accion`; con cambios sin guardar, pregunta antes. */
  salir: (accion: () => void) => void;
}

/** Lo provee `MarcoGlass`. Sin marco (tarjetas del chat) es `null` y no pasa nada. */
export const ContextoSinGuardar = createContext<RegistroSinGuardar | null>(null);

/** `activo: false` = todavía no hay formulario a la vista (la nota de «Tu día» cerrada). */
export function useSinGuardar({ sucio, sucioAlSalir, quedaHasta, ocupado, alCerrar, activo = true }: FormularioAbierto & { activo?: boolean }) {
  const registro = useContext(ContextoSinGuardar);
  useEffect(() => {
    if (registro == null || !activo) return;
    return registro.retirar;
  }, [registro, activo]);
  // En cada render: `alCerrar` suele ser una función nueva y tiene que ser la última.
  useEffect(() => {
    if (activo) registro?.publicar({ sucio, sucioAlSalir, quedaHasta, ocupado, alCerrar });
  });
}

/** Para quien renderiza el `MarcoGlass`: ahí el contexto es `null`, así que se registra desde un hijo. */
export function SinGuardar(props: Parameters<typeof useSinGuardar>[0]) {
  useSinGuardar(props);
  return null;
}

/** Salida que no es «atrás» ni «‹ Volver» (ir al chat, abrir otra ficha). Sin marco, va directo. */
export function useSalidaCuidada(): RegistroSinGuardar['salir'] {
  const registro = useContext(ContextoSinGuardar);
  return useCallback((accion) => (registro == null ? accion() : registro.salir(accion)), [registro]);
}

const preguntaAlSalir = (f: FormularioAbierto) => (f.sucio || f.sucioAlSalir === true) && !f.ocupado;

/** La mitad del marco: guarda el formulario, atiende «atrás» y hace la pregunta. */
export function useGuardiaDeSalida(enfocada: boolean) {
  const formulario = useRef<FormularioAbierto | null>(null);
  const preguntando = useRef(false);
  const [hayFormulario, setHayFormulario] = useState(false);
  /** Para el worklet del arrastre: compartido, así ensuciarse no rearma el gesto. */
  const preguntaAlArrastrar = useSharedValue(false);

  const preguntar = useCallback((descartar: () => void) => {
    const quedaHasta = formulario.current?.quedaHasta;
    const queda = quedaHasta ? textoDeSalirSinEmitir(quedaHasta) : '';
    if (preguntando.current) return;
    preguntando.current = true;
    const soltar = () => {
      preguntando.current = false;
    };
    Alert.alert(
      queda ? TITULO_SALIR_SIN_EMITIR : '¿Salir sin guardar?',
      queda || 'Se pierde lo que cargaste.',
      [
        { text: 'Seguir cargando', style: 'cancel', onPress: soltar },
        {
          text: queda ? 'Salir' : 'Descartar',
          style: queda ? 'default' : 'destructive',
          onPress: () => {
            soltar();
            descartar();
          },
        },
      ],
      { cancelable: true, onDismiss: soltar },
    );
  }, []);

  /** «‹ Volver» y `useSalidaCuidada`: con cambios y sin guardado en curso pregunta; si no, sale directo. */
  const salir = useCallback(
    (cerrar: () => void) => {
      const f = formulario.current;
      if (f != null && preguntaAlSalir(f)) preguntar(cerrar);
      else cerrar();
    },
    [preguntar],
  );

  const registro = useMemo<RegistroSinGuardar>(
    () => ({
      publicar: (f) => {
        formulario.current = f;
        preguntaAlArrastrar.value = preguntaAlSalir(f);
        setHayFormulario(true);
      },
      retirar: () => {
        formulario.current = null;
        preguntaAlArrastrar.value = false;
        setHayFormulario(false);
      },
      salir,
    }),
    [preguntaAlArrastrar, salir],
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
