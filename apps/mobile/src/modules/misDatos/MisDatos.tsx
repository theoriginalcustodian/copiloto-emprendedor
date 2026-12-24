import {
  borrarCuenta,
  CONFIRMACION_BORRAR_CUENTA,
  exportarCuenta,
  motivoFalloBorrado,
  TEXTOS_MIS_DATOS as T,
} from '@copiloto/core';
import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { Text, View } from 'react-native';

import { borrarTodoLoLocal } from '../../adapters/almacen';
import { CampoTexto, FilaBotones } from '../../theme/glass/campos';
import { useTema } from '../../theme/ThemeProvider';
import { useSession } from '../auth';
import { borrarArchivoDeDatos, compartirDatos } from './compartirDatos';

async function limpiarAparato() {
  await borrarTodoLoLocal();
  await borrarArchivoDeDatos();
}

/** «Mis datos» de Mi cuenta (E1.9): exportar los datos y borrar la cuenta. Espejo de web. */
export function MisDatos() {
  const tema = useTema();
  const { logout } = useSession();
  const [exportando, setExportando] = useState(false);
  const [errorExportar, setErrorExportar] = useState<string | null>(null);
  const [panel, setPanel] = useState(false);
  const [texto, setTexto] = useState('');
  const [borrando, setBorrando] = useState(false);
  const [errorBorrar, setErrorBorrar] = useState<string | null>(null);
  const [final, setFinal] = useState<'borrada' | 'inactiva' | null>(null);
  // Refs y no estado: el segundo toque llega antes del re-render.
  const exportandoRef = useRef(false);
  const borrandoRef = useRef(false);
  const borradaRef = useRef(false);
  const saliendoRef = useRef(false);
  const fueraRef = useRef(false);

  const salir = useCallback(async () => {
    if (saliendoRef.current) return;
    saliendoRef.current = true;
    // Se limpia otra vez: algo pudo escribir entre el 202 y la salida (el historial del chat).
    await limpiarAparato();
    logout();
  }, [logout]);

  // Irse sin tocar «Salir» cierra igual: la cuenta ya no existe para este aparato.
  useFocusEffect(
    useCallback(() => {
      fueraRef.current = false;
      return () => {
        fueraRef.current = true;
        if (borradaRef.current) void salir();
      };
    }, [salir]),
  );

  async function exportar() {
    if (exportandoRef.current) return;
    exportandoRef.current = true;
    setExportando(true);
    setErrorExportar(null);
    try {
      const resultado = await compartirDatos(await exportarCuenta());
      if (resultado === 'sin_modulo') setErrorExportar(T.sinModulo);
    } catch {
      setErrorExportar(T.errorExportar);
    } finally {
      exportandoRef.current = false;
      setExportando(false);
    }
  }

  async function borrar() {
    if (texto !== CONFIRMACION_BORRAR_CUENTA || borrandoRef.current) return;
    borrandoRef.current = true;
    setBorrando(true);
    setErrorBorrar(null);
    try {
      await borrarCuenta(texto);
      borradaRef.current = true;
      await limpiarAparato();
      setFinal('borrada');
      // El 202 llegó con la persona ya en otra pantalla: nadie va a tocar «Salir».
      if (fueraRef.current) void salir();
    } catch (err) {
      const motivo = motivoFalloBorrado(err);
      if (motivo === 'inactiva') setFinal('inactiva');
      else setErrorBorrar(motivo === 'sin_servicio' ? T.sinServicio : T.sinConfirmar);
    } finally {
      borrandoRef.current = false;
      setBorrando(false);
    }
  }

  function cancelar() {
    setPanel(false);
    setTexto('');
    setErrorBorrar(null);
  }

  const parrafo = { color: tema.color.texto, fontSize: tema.tipo.base };
  const error = { color: tema.color.peligro, fontSize: tema.tipo.chico };
  const tarjeta = {
    backgroundColor: tema.color.superficie,
    borderRadius: 22,
    padding: tema.espacio.md,
    gap: tema.espacio.sm,
  };

  const botonSalir = (
    <FilaBotones botones={[{ etiqueta: T.salir, onPress: () => void salir(), testID: 'misdatos-salir' }]} />
  );

  return (
    <View style={{ gap: tema.espacio.sm }}>
      <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>{T.rotulo}</Text>
      {final === 'borrada' ? (
        <View testID="misdatos-borrada" style={tarjeta}>
          <Text style={parrafo}>{T.borrada}</Text>
          {botonSalir}
        </View>
      ) : final === 'inactiva' ? (
        <View testID="misdatos-error" style={tarjeta}>
          <Text style={parrafo}>{T.inactiva}</Text>
          {botonSalir}
        </View>
      ) : (
        <>
          <FilaBotones
            botones={[
              {
                etiqueta: exportando ? T.exportando : T.exportar,
                onPress: () => void exportar(),
                deshabilitado: exportando,
                testID: 'misdatos-exportar',
              },
            ]}
          />
          {errorExportar !== null && (
            <Text testID="misdatos-error" style={error}>
              {errorExportar}
            </Text>
          )}
          {!panel ? (
            <FilaBotones
              botones={[
                { etiqueta: T.borrar, onPress: () => setPanel(true), variante: 'peligro', testID: 'misdatos-borrar' },
              ]}
            />
          ) : (
            <View testID="misdatos-panel" style={tarjeta}>
              <Text style={parrafo}>{T.panelQueSeBorra}</Text>
              <Text style={parrafo}>{T.panelQueQueda}</Text>
              <CampoTexto
                etiqueta={T.campo}
                valor={texto}
                onChange={setTexto}
                autoCapitalize="characters"
                autoCorrect={false}
                testID="misdatos-confirmacion"
              />
              {errorBorrar !== null && (
                <Text testID="misdatos-error" style={error}>
                  {errorBorrar}
                </Text>
              )}
              <FilaBotones
                botones={[
                  {
                    etiqueta: borrando ? T.borrando : T.confirmar,
                    onPress: () => void borrar(),
                    variante: 'peligro',
                    deshabilitado: borrando || texto !== CONFIRMACION_BORRAR_CUENTA,
                    testID: 'misdatos-borrar-si',
                  },
                  { etiqueta: T.cancelar, onPress: cancelar, deshabilitado: borrando, testID: 'misdatos-borrar-no' },
                ]}
              />
            </View>
          )}
        </>
      )}
    </View>
  );
}
