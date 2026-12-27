import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

import {
  ApiError,
  LIMITE_CAMPO_CORTO,
  guardarPerfilNegocio,
  leerEjemploDeTono,
  leerPerfilNegocio,
  type FormalidadCopiloto,
  type LargoRespuesta,
  type PerfilNegocio,
} from '@copiloto/core';

import { SinGuardar, useSalidaCuidada } from '../../../navegacion/useSinGuardar';
import { CampoSelect, CampoTexto, FilaBotones, ScrollFormulario, type OpcionSelect } from '../../../theme/glass/campos';
import { MarcoGlass } from '../../../theme/glass/MarcoGlass';
import { AvisoReintentar } from '../../../theme/AvisoReintentar';
import { useTema } from '../../../theme/ThemeProvider';

// Mapeo `hablar` (index.html:2413-2434): Cercano primero —es el default— y cada opción dice qué
// cambia, con el copy del prototipo. `CampoSelect` ya pinta `descripcion`.
export const OPCIONES_FORMALIDAD: OpcionSelect[] = [
  { valor: 'cercano', etiqueta: 'Cercano', descripcion: 'Te habla de vos, corto y directo.' },
  { valor: 'formal', etiqueta: 'Formal', descripcion: 'Más medido, sin modismos.' },
];

export const OPCIONES_LARGO: OpcionSelect[] = [
  { valor: 'breve', etiqueta: 'Breve', descripcion: 'Te contesta lo justo.' },
  { valor: 'detallado', etiqueta: 'Detallado', descripcion: 'Te explica el porqué de cada número.' },
];

type EstadoCarga = 'cargando' | 'ok' | 'error' | 'no_disponible';

export interface PantallaTonoProps {
  /** Vuelve a «Mi negocio». */
  onVolver: () => void;
  /** Avisa el perfil ya guardado, para que la fila-resumen de Mi negocio no quede desactualizada. */
  onGuardado?: (perfil: PerfilNegocio) => void;
}

/**
 * «Cómo hablarle» (K-15 / BL-X7, DEC-6; espejo de web `PantallaTono`) — la pantalla ÚNICA del tono del
 * copiloto: Formalidad, Largo y Nombre, con un ejemplo de respuesta que se re-consulta cada vez que
 * cambia Formalidad o Largo, ANTES de guardar.
 *
 * El ejemplo lo deriva el BACKEND de la misma tabla que arma el prompt real (`leerEjemploDeTono`): acá
 * no hay copia del copy. Sin ejemplo (endpoint no desplegado o caído) se OMITE, no se inventa. Guardar
 * sigue siendo `guardarPerfilNegocio` parcial — sólo viajan las tres claves de tono.
 */
export function PantallaTono({ onVolver, onGuardado }: PantallaTonoProps) {
  const tema = useTema();
  const [estadoCarga, setEstadoCarga] = useState<EstadoCarga>('cargando');
  const [formalidad, setFormalidad] = useState<FormalidadCopiloto>('cercano');
  const [largo, setLargo] = useState<LargoRespuesta>('breve');
  const [nombre, setNombre] = useState('');
  const [ejemplo, setEjemplo] = useState<string | null>(null);
  const [enviando, setEnviando] = useState(false);
  const [guardado, setGuardado] = useState(false);
  const [errorGuardado, setErrorGuardado] = useState<string | null>(null);
  /** Lo último cargado o guardado. */
  const [base, setBase] = useState<{ formalidad: FormalidadCopiloto; largo: LargoRespuesta; nombre: string }>({
    formalidad: 'cercano',
    largo: 'breve',
    nombre: '',
  });

  const vivo = useRef(true);

  const cargar = useCallback(async () => {
    setEstadoCarga('cargando');
    try {
      const res = await leerPerfilNegocio();
      if (!vivo.current) return;
      if (res.status === 'no_disponible') return setEstadoCarga('no_disponible');
      if (res.perfil) {
        setFormalidad(res.perfil.formalidad);
        setLargo(res.perfil.largoRespuesta);
        setNombre(res.perfil.nombreCopiloto);
        setBase({ formalidad: res.perfil.formalidad, largo: res.perfil.largoRespuesta, nombre: res.perfil.nombreCopiloto });
      }
      setEstadoCarga('ok');
    } catch {
      if (vivo.current) setEstadoCarga('error');
    }
  }, []);

  useEffect(() => {
    vivo.current = true;
    void cargar();
    return () => {
      vivo.current = false;
    };
  }, [cargar]);

  // El ejemplo sigue a la selección; `vivo` descarta la respuesta de una combinación que ya no es la
  // vigente.
  useEffect(() => {
    if (estadoCarga !== 'ok') return;
    let vivo = true;
    void leerEjemploDeTono(formalidad, largo).then((e) => {
      if (vivo) setEjemplo(e);
    });
    return () => {
      vivo = false;
    };
  }, [estadoCarga, formalidad, largo]);

  async function guardar() {
    setEnviando(true);
    setGuardado(false);
    setErrorGuardado(null);
    try {
      const res = await guardarPerfilNegocio({ formalidad, largoRespuesta: largo, nombreCopiloto: nombre });
      if (res.status === 'no_disponible') return setErrorGuardado('No pudimos guardar los cambios. Probá de nuevo.');
      if (res.status === 'modo_no_disponible') return setErrorGuardado(res.mensaje);
      setGuardado(true);
      setBase({ formalidad, largo, nombre });
      onGuardado?.(res.perfil);
    } catch (e) {
      setErrorGuardado(e instanceof ApiError ? (e.detail ?? e.message) : 'No pudimos guardar los cambios. Probá de nuevo.');
    } finally {
      setEnviando(false);
    }
  }

  return (
    <MarcoGlass titulo="Cómo hablarle" icono="miNegocio" sinIcono testID="pantalla-tono" onVolver={onVolver}>
      <SinGuardar
        sucio={formalidad !== base.formalidad || largo !== base.largo || nombre !== base.nombre}
        ocupado={enviando}
        alCerrar={onVolver}
      />
      {estadoCarga === 'cargando' && (
        <View style={styles.centro}>
          <ActivityIndicator testID="tono-cargando" color={tema.color.acento} />
        </View>
      )}
      {estadoCarga === 'error' && (
        <View style={styles.centro}>
          <AvisoReintentar testID="tono-error" texto="No pudimos cargar tu perfil." onReintentar={cargar} />
        </View>
      )}
      {estadoCarga === 'no_disponible' && (
        <View style={styles.centro}>
          <AvisoReintentar testID="tono-no-disponible" texto="No pudimos cargar tu perfil." onReintentar={cargar} />
        </View>
      )}

      {estadoCarga === 'ok' && (
        <ScrollFormulario contentContainerStyle={{ padding: tema.espacio.md, gap: tema.espacio.lg }}>
          <Text testID="tono-intro" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.base }}>
            Cómo te contesta Odobi. Se guarda aparte del perfil de tu negocio.
          </Text>
          <CampoSelect
            testID="tono-formalidad"
            etiqueta="Tono"
            variante="filas"
            opciones={OPCIONES_FORMALIDAD}
            valor={formalidad}
            onChange={(v) => {
              setFormalidad(v as FormalidadCopiloto);
              setGuardado(false);
            }}
          />
          <CampoSelect
            testID="tono-largo"
            etiqueta="Largo de las respuestas"
            variante="filas"
            opciones={OPCIONES_LARGO}
            valor={largo}
            onChange={(v) => {
              setLargo(v as LargoRespuesta);
              setGuardado(false);
            }}
          />

          {ejemplo != null && (
            <View
              testID="tono-ejemplo-caja"
              // Mismo aire que cualquier tarjeta de la app (16) y la misma separación entre bloques que el resto de
              // la pantalla: antes tenía 8 de relleno y quedaba pegada al campo de arriba y al rótulo de abajo.
              style={{ backgroundColor: tema.color.superficie, borderRadius: tema.radio.md, padding: tema.espacio.md, gap: tema.espacio.xs }}
            >
              <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>Así te respondería</Text>
              <Text testID="tono-ejemplo" style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
                {ejemplo}
              </Text>
            </View>
          )}

          <CampoTexto
            testID="tono-nombre"
            etiqueta="Cómo lo llamás"
            valor={nombre}
            onChange={(v) => {
              setNombre(v);
              setGuardado(false);
            }}
            placeholder="ej.: Copi"
            maxLength={LIMITE_CAMPO_CORTO}
          />

          <BotonesDeTono enviando={enviando} onGuardar={() => void guardar()} onVolver={onVolver} />

          <Text testID="tono-nota" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
            Esto se guarda aparte del perfil de tu negocio: cambiar el tono no te hace reescribir nada más.
          </Text>

          {guardado && (
            <Text testID="tono-guardado" style={{ color: tema.color.exito, fontSize: tema.tipo.base }}>
              Listo, lo guardamos.
            </Text>
          )}
          {errorGuardado != null && (
            <Text testID="tono-error-guardado" style={{ color: tema.color.peligro, fontSize: tema.tipo.base }}>
              {errorGuardado}
            </Text>
          )}
        </ScrollFormulario>
      )}
    </MarcoGlass>
  );
}

/** Hijo del marco: recién acá se puede preguntar antes de volver. */
function BotonesDeTono({ enviando, onGuardar, onVolver }: { enviando: boolean; onGuardar: () => void; onVolver: () => void }) {
  const salir = useSalidaCuidada();
  return (
    <FilaBotones
      testID="tono-botones"
      botones={[
        {
          etiqueta: enviando ? 'Guardando…' : 'Guardar',
          onPress: onGuardar,
          variante: 'primario',
          deshabilitado: enviando,
          testID: 'tono-guardar',
        },
        { etiqueta: 'Volver a Mi negocio', onPress: () => salir(onVolver), testID: 'tono-volver' },
      ]}
    />
  );
}

const styles = StyleSheet.create({
  centro: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 16 },
});
