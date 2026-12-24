/**
 * `CampoTexto` — el primitivo base de formulario: etiqueta + `EnvolturaCampo` + `TextInput` + error.
 *
 * La etiqueta es mono 10px, mayúsculas, `letterSpacing:1.2`, `color.textoTenue` -- el patrón que la
 * app usa para la meta-información chica sobre un control, no un estilo inventado para facturación.
 *
 * `secureTextEntry`/`autoCorrect`/`textContentType` existen acá (y no en un componente aparte) porque
 * `CampoSecreto` es literalmente "este mismo campo con esas tres props fijas" -- separar el dibujo del
 * vidrio en dos componentes hubiera sido la duplicación que `EnvolturaCampo` existe para evitar.
 */
import type { ReactNode, RefObject } from 'react';
import { useRef } from 'react';
import { StyleSheet, Text, TextInput, View, type KeyboardTypeOptions, type TextInputProps } from 'react-native';

import { useTema } from '../../ThemeProvider';
import { EnvolturaCampo } from './EnvolturaCampo';
import { useRevelarCampo } from './ScrollFormulario';

export interface CampoTextoProps {
  etiqueta: string;
  /** No dibuja el rótulo visible: la `etiqueta` sigue siendo el nombre accesible del campo. Para cuando
   *  la pantalla ya lo nombra con otra cosa (p. ej. la pregunta de «Contanos qué tal»). */
  etiquetaOculta?: boolean;
  valor: string;
  onChange: (texto: string) => void;
  /** Al perder el foco: para validaciones que se evalúan «al terminar de escribir», no a cada tecla. */
  onBlur?: () => void;
  /** Mensaje de error a mostrar. El campo se pinta de `color.peligro` con o sin texto -- alcanza con
   *  que `error` sea una string no vacía. */
  error?: string;
  placeholder?: string;
  multiline?: boolean;
  keyboardType?: KeyboardTypeOptions;
  maxLength?: number;
  /** Fija el valor: no se puede escribir. */
  deshabilitado?: boolean;
  autoCapitalize?: 'none' | 'sentences' | 'words' | 'characters';
  /** Sólo lo fija `CampoSecreto` -- oculta el valor tipiado. */
  secureTextEntry?: boolean;
  autoCorrect?: boolean;
  textContentType?: TextInputProps['textContentType'];
  /** Control pegado al borde derecho, DENTRO del vidrio del campo. Hoy: el ojo de `CampoSecreto`. */
  accesorioDerecha?: ReactNode;
  /**
   * El grupo entero que tiene que quedar a la vista al enfocar este campo, cuando el campo no es lo
   * único que se necesita ver: p. ej. el campo + su botón «Agregar». Sin esto el scroll sólo revela el
   * campo y el botón queda detrás del teclado (medido en device, Mi día 15-10). El ref apunta a una
   * `View` con `collapsable={false}` que envuelve al campo; si no se pasa, se revela el campo solo.
   */
  revelarJunto?: RefObject<View | null>;
  testID?: string;
}

export function CampoTexto({
  etiqueta,
  etiquetaOculta = false,
  valor,
  onChange,
  onBlur,
  error,
  placeholder,
  multiline = false,
  keyboardType = 'default',
  maxLength,
  deshabilitado = false,
  autoCapitalize = 'sentences',
  secureTextEntry,
  autoCorrect,
  textContentType,
  accesorioDerecha,
  revelarJunto,
  testID = 'campo-texto',
}: CampoTextoProps) {
  const tema = useTema();
  const hayError = error != null && error !== '';
  /**
   * El nodo que se le pide revelar al scroll: el contenedor ENTERO (etiqueta + vidrio + error), no
   * sólo el `TextInput`. Revelar únicamente el input dejaría su etiqueta tapada por el teclado, y en
   * un formulario fiscal la etiqueta es la que dice qué se está escribiendo.
   */
  const refContenedor = useRef<View>(null);
  const revelarCampo = useRevelarCampo();

  return (
    // `collapsable={false}`: sin esto Android colapsa esta `View` fuera del árbol nativo y el ref no
    // tiene nada que medir — el revelado se volvería un no-op silencioso. Ver `ScrollFormulario`.
    <View ref={refContenedor} collapsable={false} style={styles.contenedor} testID={testID}>
      {!etiquetaOculta && (
        <Text style={[styles.etiqueta, { color: tema.color.textoTenue, fontFamily: tema.fuente.mono }]}>
          {etiqueta}
        </Text>
      )}
      <EnvolturaCampo error={hayError} testID={`${testID}-vidrio`} style={styles.vidrio}>
        <TextInput
          testID={`${testID}-input`}
          /**
           * 🔴 **La etiqueta visible NO alcanza: es un `<Text>` HERMANO, no el nombre del input.**
           * Para el lector de pantalla y para cualquier herramienta que recorra la jerarquía, este
           * campo se llama «» — y un formulario donde todos los campos se llaman igual (o sea, no se
           * llaman) es indistinguible de uno donde el foco cayó en el campo equivocado.
           *
           * Se declara acá, en el primitivo, y no en cada pantalla: así vale para los ~40 campos de
           * la app de una vez, y un campo nuevo nace nombrado en lugar de depender de que alguien se
           * acuerde. `error` NO se concatena: el estado de error tiene su propio `<Text>` visible, y
           * meterlo en el nombre haría que el campo cambie de nombre cuando falla — justo cuando
           * quien lo busca necesita que se siga llamando igual.
           */
          accessibilityLabel={etiqueta}
          style={[
            styles.input,
            { color: tema.color.texto, fontSize: tema.tipo.base, fontFamily: tema.fuente.ui },
          ]}
          value={valor}
          onChangeText={onChange}
          editable={!deshabilitado}
          onFocus={() => revelarCampo(revelarJunto?.current ?? refContenedor.current)}
          onBlur={onBlur}
          placeholder={placeholder}
          placeholderTextColor={tema.color.textoTenue}
          multiline={multiline}
          keyboardType={keyboardType}
          maxLength={maxLength}
          autoCapitalize={autoCapitalize}
          secureTextEntry={secureTextEntry}
          autoCorrect={autoCorrect}
          textContentType={textContentType}
        />
        {accesorioDerecha}
      </EnvolturaCampo>
      {hayError && (
        <Text
          testID={`${testID}-error`}
          style={[styles.error, { color: tema.color.peligro, fontFamily: tema.fuente.mono }]}
        >
          {error}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  contenedor: { gap: 6 },
  etiqueta: { fontSize: 10, letterSpacing: 1.2, textTransform: 'uppercase' },
  // Fila para que el accesorio (el ojo) se apoye a la derecha DENTRO del vidrio. Sin `accesorioDerecha`
  // el input es el único hijo y ocupa todo, así que la fila no cambia nada en los campos comunes.
  vidrio: { flexDirection: 'row', alignItems: 'center' },
  input: { flex: 1, paddingVertical: 12, paddingHorizontal: 16, backgroundColor: 'transparent' },
  error: { fontSize: 11, letterSpacing: 0.2 },
});
