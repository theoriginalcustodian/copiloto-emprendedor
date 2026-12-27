/**
 * `CampoNumero` — `CampoTexto` con teclado numérico, para importes de facturación.
 *
 * 🔴 **El valor es STRING de punta a punta. Prohibido `parseFloat`/`Number()` acá adentro.** Estos
 * campos cargan importes (precio unitario, ingresos brutos) que el backend de AFIP recibe y devuelve
 * como string -- son centavos, no un `Number` de JS. Convertir de ida pierde precisión de punto
 * flotante (`0.1 + 0.2 !== 0.3`) y de vuelta obliga a reformatear con reglas de miles/decimales que ya
 * resuelve el backend fiscal. La única disciplina de este componente es FILTRAR lo que no es numérico
 * mientras se tipea -- nunca aritmetizar. Dos calculadoras de importes (la app y AFIP) es exactamente
 * el bug que el plan de facturación (`docs/copiloto-emprendedor/2026-07-21-diseno...`) evita del lado
 * de los totales; este campo lo evita del lado del input.
 */
import { CampoTexto, type CampoTextoProps } from './CampoTexto';

export type CampoNumeroProps = Omit<
  CampoTextoProps,
  'keyboardType' | 'multiline' | 'autoCapitalize' | 'secureTextEntry' | 'autoCorrect' | 'textContentType'
> & {
  /** Deja el signo menos (y las rayas que se le parecen) para que quien guarda lo rechace con un aviso. */
  conSigno?: boolean;
};

/**
 * Deja dígitos, puntos y comas, todos: descartar el segundo separador convertiría un `1,234,567` pegado
 * en `1,234`. Qué número es lo decide `normalizarDecimal` al guardar. Nunca produce ni consume `number`.
 *
 * Con `conSigno` quedan además el guion y las rayas: borrarlos convertiría «-50» en «50» sin avisar.
 */
function filtrarNumerico(texto: string, conSigno: boolean): string {
  return texto.replace(conSigno ? /[^0-9.,\-\u2010-\u2015\u2212\uFE63\uFF0D]/g : /[^0-9.,]/g, '');
}

export function CampoNumero({ onChange, testID = 'campo-numero', conSigno = false, ...resto }: CampoNumeroProps) {
  return (
    <CampoTexto
      {...resto}
      testID={testID}
      keyboardType="decimal-pad"
      onChange={(texto) => onChange(filtrarNumerico(texto, conSigno))}
    />
  );
}
