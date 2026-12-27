/**
 * `CampoFecha` — tres `TextInput` cortos (DD/MM/AAAA) dentro de una sola `EnvolturaCampo`, sin
 * date-picker nativo. Misma razón que `CampoSelect`: un picker nativo abre superficie del sistema y
 * corta el vidrio en seco.
 *
 * Emite ISO `YYYY-MM-DD` sólo cuando los tres segmentos están completos Y la fecha es válida (días por
 * mes + bisiesto); en cualquier otro caso emite `''` -- nunca una fecha a medio construir ni una
 * inventada. El avance de foco (día → mes → año) es automático al completar cada segmento de 2 dígitos.
 *
 * 🔴 **Estado semi-controlado, a propósito.** El componente sostiene sus 3 segmentos en estado local
 * (necesario: no hay forma de mostrar "07" en un `TextInput` mientras el padre todavía sostiene `''`
 * porque la fecha no cerró) y lo siembra UNA vez desde `valor` al montar. Si el padre necesita resetear
 * el campo (p.ej. limpiar el formulario), tiene que remontarlo con una `key` distinta -- mismo patrón
 * que un `<input type="date">` no controlado. Sincronizar en cada cambio de `valor` habría requerido
 * pisar el tipeo a medio completar del usuario cada vez que el padre recibe el `''` intermedio, que es
 * exactamente el loop que este diseño evita.
 */
import { useEffect, useRef, useState } from 'react';
import {
  type NativeSyntheticEvent,
  StyleSheet,
  Text,
  TextInput,
  type TextInputKeyPressEventData,
  useWindowDimensions,
  View,
} from 'react-native';

import { useTema } from '../../ThemeProvider';
import { useRevelarCampo } from './ScrollFormulario';
import { EnvolturaCampo } from './EnvolturaCampo';

export interface CampoFechaProps {
  etiqueta: string;
  /** ISO `YYYY-MM-DD`, o `''` si no hay fecha (o está incompleta/es inválida). */
  valor: string;
  onChange: (iso: string) => void;
  /** Avisa si hay algo escrito que todavía no es una fecha (`onChange` sólo entrega `''`). */
  onParcial?: (aMedias: boolean) => void;
  error?: string;
  testID?: string;
}

function esBisiesto(anio: number): boolean {
  return (anio % 4 === 0 && anio % 100 !== 0) || anio % 400 === 0;
}

function diasEnMes(mes: number, anio: number): number {
  const dias = [31, esBisiesto(anio) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return dias[mes - 1];
}

/** `''` si los 3 segmentos no están completos o la fecha no existe en el calendario (p.ej. 31/02). */
function fechaValidaIso(dia: string, mes: string, anio: string): string {
  if (dia.length !== 2 || mes.length !== 2 || anio.length !== 4) return '';
  const d = Number(dia);
  const m = Number(mes);
  const a = Number(anio);
  if (a === 0) return '';
  if (m < 1 || m > 12) return '';
  if (d < 1 || d > diasEnMes(m, a)) return '';
  return `${anio}-${mes}-${dia}`;
}

/** Por qué tres segmentos con el año completo no dan fecha. */
function problemaDe(dia: string, mes: string, anio: string): string {
  if (anio.length !== 4 || dia === '' || mes === '') return '';
  if (dia.length < 2 || mes.length < 2) return 'Poné el día y el mes con dos cifras';
  return fechaValidaIso(dia, mes, anio) === '' ? 'Esa fecha no existe' : '';
}

function partesDeIso(iso: string): { dia: string; mes: string; anio: string } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return { dia: '', mes: '', anio: '' };
  return { anio: m[1], mes: m[2], dia: m[3] };
}

/** Sólo dígitos, sin importar qué se haya pegado/tipeado -- un separador tipeado a mano no rompe el
 *  avance automático de foco porque nunca llega a contar para el `maxLength`. */
function soloDigitos(texto: string, maximo: number): string {
  return texto.replace(/[^0-9]/g, '').slice(0, maximo);
}

export function CampoFecha({ etiqueta, valor, onChange, onParcial, error, testID = 'campo-fecha' }: CampoFechaProps) {
  const tema = useTema();
  const iniciales = partesDeIso(valor);
  const [dia, setDia] = useState(iniciales.dia);
  const [mes, setMes] = useState(iniciales.mes);
  const [anio, setAnio] = useState(iniciales.anio);
  const revelar = useRevelarCampo();
  const refCaja = useRef<View>(null);
  const refDia = useRef<TextInput>(null);
  const refMes = useRef<TextInput>(null);
  const refAnio = useRef<TextInput>(null);
  const aviso = error || problemaDe(dia, mes, anio);
  const hayError = aviso !== '';
  // Se apaga al desmontarse: el campo que se arma de nuevo (otra `key`) ya no tiene lo escrito.
  const aMedias = dia + mes + anio !== '' && fechaValidaIso(dia, mes, anio) === '';
  const avisarParcial = useRef(onParcial);
  avisarParcial.current = onParcial;
  useEffect(() => {
    avisarParcial.current?.(aMedias);
    return () => avisarParcial.current?.(false);
  }, [aMedias]);
  // La caja crece con la letra del sistema; con números fijos el texto se corta.
  const { fontScale } = useWindowDimensions();

  // Como `CampoTexto`: el campo tocado pide su lugar; si no, el teclado vuelve a lo último revelado.
  const alFocar = () => revelar(refCaja.current);

  function actualizar(nuevoDia: string, nuevoMes: string, nuevoAnio: string) {
    setDia(nuevoDia);
    setMes(nuevoMes);
    setAnio(nuevoAnio);
    onChange(fechaValidaIso(nuevoDia, nuevoMes, nuevoAnio));
  }

  /** ⌫ en un segmento VACÍO devuelve el foco al anterior (SM-N40): el avance automático sólo empuja hacia
   *  adelante, y sin esto quien se equivocó en el día tiene que tocar el segmento a mano. Con el segmento
   *  NO vacío no hace nada: el ⌫ borra adentro, y saltar antes de tiempo sería el defecto espejo. */
  function atrasSiVacio(valorSegmento: string, anterior: React.RefObject<TextInput | null>) {
    return (e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
      if (e.nativeEvent.key === 'Backspace' && valorSegmento === '') anterior.current?.focus();
    };
  }

  return (
    <View ref={refCaja} collapsable={false} style={styles.contenedor} testID={testID}>
      <Text style={[styles.etiqueta, { color: tema.color.textoTenue, fontFamily: tema.fuente.mono }]}>
        {etiqueta}
      </Text>
      <EnvolturaCampo error={hayError} style={styles.envoltura} testID={`${testID}-vidrio`}>
        <TextInput
          ref={refDia}
          testID={`${testID}-dia`}
          onFocus={alFocar}
          style={[styles.segmento, { width: 32 * fontScale, color: tema.color.texto, fontFamily: tema.fuente.ui, fontSize: tema.tipo.base }]}
          value={dia}
          placeholder="DD"
          placeholderTextColor={tema.color.textoTenue}
          keyboardType="number-pad"
          maxLength={2}
          onChangeText={(t) => {
            const limpio = soloDigitos(t, 2);
            actualizar(limpio, mes, anio);
            if (limpio.length === 2) refMes.current?.focus();
          }}
        />
        <Text style={[styles.separador, { color: tema.color.textoTenue }]}>/</Text>
        <TextInput
          ref={refMes}
          testID={`${testID}-mes`}
          onFocus={alFocar}
          style={[styles.segmento, { width: 32 * fontScale, color: tema.color.texto, fontFamily: tema.fuente.ui, fontSize: tema.tipo.base }]}
          value={mes}
          placeholder="MM"
          placeholderTextColor={tema.color.textoTenue}
          keyboardType="number-pad"
          maxLength={2}
          onChangeText={(t) => {
            const limpio = soloDigitos(t, 2);
            actualizar(dia, limpio, anio);
            if (limpio.length === 2) refAnio.current?.focus();
          }}
          onKeyPress={atrasSiVacio(mes, refDia)}
        />
        <Text style={[styles.separador, { color: tema.color.textoTenue }]}>/</Text>
        <TextInput
          ref={refAnio}
          testID={`${testID}-anio`}
          onFocus={alFocar}
          style={[styles.segmentoAnio, { width: 52 * fontScale, color: tema.color.texto, fontFamily: tema.fuente.ui, fontSize: tema.tipo.base }]}
          value={anio}
          placeholder="AAAA"
          placeholderTextColor={tema.color.textoTenue}
          keyboardType="number-pad"
          maxLength={4}
          onChangeText={(t) => actualizar(dia, mes, soloDigitos(t, 4))}
          onKeyPress={atrasSiVacio(anio, refMes)}
        />
      </EnvolturaCampo>
      {hayError && (
        <Text
          testID={`${testID}-error`}
          style={[styles.error, { color: tema.color.peligro, fontFamily: tema.fuente.mono }]}
        >
          {aviso}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  contenedor: { gap: 6 },
  etiqueta: { fontSize: 10, letterSpacing: 1.2, textTransform: 'uppercase' },
  envoltura: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, gap: 4 },
  // `paddingHorizontal: 0`: Android le suma al `TextInput` un relleno propio que come ancho.
  segmento: { flexShrink: 1, textAlign: 'center', paddingVertical: 12, paddingHorizontal: 0 },
  segmentoAnio: { flexShrink: 1, textAlign: 'center', paddingVertical: 12, paddingHorizontal: 0 },
  separador: { fontSize: 16 },
  error: { fontSize: 11, letterSpacing: 0.2 },
});
