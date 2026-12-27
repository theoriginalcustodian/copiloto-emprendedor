import { diaArgentina } from '../chat/separadoresFecha';

/**
 * Formateo de importes **desde string, sin pasar nunca por `number`**.
 *
 * 🔴 **La regla que este módulo existe para hacer cumplible.** El backend manda la plata como string
 * decimal (`"45000.00"`) a propósito: el `float` de JavaScript pierde precisión (`0.1 + 0.2 !== 0.3`)
 * y un redondeo de un centavo en un presupuesto que después se factura es un problema fiscal. Pero
 * un string crudo en pantalla se lee mal (`45000.00` no es `$45.000,00`), y la salida cómoda —
 * `Number(total).toLocaleString()`— reintroduce exactamente el float que el contrato evitó.
 *
 * Sin una función como esta, cada pantalla resuelve el formateo sola y **alguna va a usar `Number`**:
 * no por descuido, sino porque es lo primero que uno escribe. Acá se hace con manipulación de
 * strings, y el tipo de la entrada (`string`) hace incómodo el atajo.
 *
 * ⚠️ **Esto NO es aritmética.** No suma, no multiplica, no redondea: sólo re-escribe para mostrar.
 * Si alguna vez hace falta operar con estos importes, va una librería decimal — nunca `+` sobre
 * `Number()`.
 */

/** Separador de miles y decimal del formato argentino: `1.234.567,89`. */
const SEPARADOR_MILES = '.';
const SEPARADOR_DECIMAL = ',';

/**
 * Lo que el emprendedor TIPEA → lo que el backend PARSEA. `"1.500,50"` → `"1500.50"`.
 *
 * El punto separa miles y la coma, centavos, como se escribe en Argentina:
 * - una sola coma con dígitos a los dos lados: centavos. A la izquierda, dígitos solos o grupos de miles.
 * - sin coma y con puntos cada tres dígitos (`1.500`, `1.234.567`): miles.
 * - sin coma y con un único punto que no cumple lo anterior (`1500.50`, `0.125`): decimal.
 * - cualquier otra cosa (`12.34.5`, `1,500.50`) vuelve como está y `esDecimal` la rechaza: no se adivina.
 *
 * Sólo para texto TIPEADO y una sola vez (`1,500` → `1.500`, que aplicado de nuevo sería `1500`). Un número
 * del servidor no pasa por acá sin `decimalParaEditar`. El string entra string y sale string: nunca `Number`.
 */
export function normalizarDecimal(texto: string): string {
  const limpio = texto.replace(/\s/g, '').replace(/^\$/, '');
  const conComa = /^(\d+|[1-9]\d{0,2}(?:\.\d{3})+),(\d+)$/.exec(limpio);
  if (conComa != null) return `${(conComa[1] as string).replace(/\./g, '')}.${conComa[2]}`;
  if (/^[1-9]\d{0,2}(?:\.\d{3})+$/.test(limpio)) return limpio.replace(/\./g, '');
  return limpio;
}

/** `true` si el texto TIPEADO (sin normalizar) es un número, cero incluido. */
export function esDecimal(texto: string): boolean {
  return /^\d+(\.\d+)?$/.test(normalizarDecimal(texto));
}

/** `true` si el texto TIPEADO (sin normalizar) es un decimal positivo que el backend va a aceptar. */
export function esDecimalPositivo(texto: string): boolean {
  // `"0"`, `"0.00"` y `"0,0"` son numéricos pero el backend los rechaza con 400 (medido). Compararlo
  // como string evita el `Number()` que este módulo entero existe para no hacer.
  return esDecimal(texto) && /[1-9]/.test(texto);
}

/**
 * Un número del SERVIDOR → lo que se pone en un campo editable: `"1500.50"` → `"1500,50"`. Con coma,
 * `normalizarDecimal` devuelve el mismo número; sin ella leería `"1.500"` como mil quinientos.
 */
export function decimalParaEditar(valor: string): string {
  return /^\d+\.\d+$/.test(valor) ? valor.replace('.', ',') : valor;
}

/** Agrupa de a tres desde la derecha: `1234567` → `1.234.567`. */
function agruparMiles(entera: string): string {
  let salida = '';
  for (let i = 0; i < entera.length; i += 1) {
    // Cuántos dígitos faltan para el final: cada vez que es múltiplo de 3 (y no es el primero), corta.
    const restantes = entera.length - i;
    if (i > 0 && restantes % 3 === 0) salida += SEPARADOR_MILES;
    salida += entera[i];
  }
  return salida;
}

/**
 * `"45000.00"` → `"$45.000,00"`.
 *
 * Tolera que **no vengan** decimales (`"45000"` → `"$45.000"`) en vez de inventarlos: agregar un
 * `,00` que el backend no mandó sería afirmar una precisión que no se recibió. Eso **no cambió**.
 *
 * 🔴 **Pero si vino UN decimal, se completa a dos** (`"1500.0"` → `"$1.500,00"`), y no contradice lo
 * anterior: `1500.0` y `1500.00` son **exactamente el mismo número**, así que el cero de relleno no
 * afirma nada — sólo termina de escribir los centavos que el backend ya empezó a escribir. La regla
 * es "no inventar precisión", no "reproducir el tipeo del backend".
 *
 * Vino de device (2026-07-22): `/afip/comprobantes` devuelve `"100.0"` y la lista mostraba **`$100,0`**
 * al lado de una actividad que mostraba `$1.500,00`. Dos vistas del mismo dato con distinta pinta es
 * lo que hace dudar de cuál está bien — y acá ninguna estaba mal, sólo desparejas.
 *
 * Más de dos decimales se dejan **intactos** (`"1.2345"` → `"$1,2345"`): ahí sí hay información que
 * redondear destruiría, y prefiero que se vea raro a que se vea prolijo y distinto del dato.
 *
 * Un valor no numérico se devuelve **tal cual**, sin símbolo: es preferible mostrar el dato crudo que
 * enmascarar con `$0,00` un backend que mandó algo inesperado.
 */
export function formatearImporte(valor: string, simbolo = '$'): string {
  const limpio = valor.trim();
  if (!/^-?\d+(\.\d+)?$/.test(limpio)) return valor;

  const negativo = limpio.startsWith('-');
  const sinSigno = negativo ? limpio.slice(1) : limpio;
  // `?? ''` para el compilador: el regex de arriba ya garantiza al menos un dígito antes del punto,
  // pero el índice de un `split` es `string | undefined` bajo `noUncheckedIndexedAccess` y ese `!`
  // sería una afirmación no verificable desde acá.
  const partes = sinSigno.split('.');
  const entera = partes[0] ?? '';
  const decimales = partes[1];

  // Un solo decimal se completa a dos; cero o más de dos quedan como vinieron. Ver el docstring.
  const centavos = decimales !== undefined && decimales.length === 1 ? `${decimales}0` : decimales;

  const cuerpo = centavos === undefined
    ? agruparMiles(entera)
    : `${agruparMiles(entera)}${SEPARADOR_DECIMAL}${centavos}`;

  return `${negativo ? '-' : ''}${simbolo}${cuerpo}`;
}

/**
 * `"50000.00"` → `"$50.000"`. Para los recibos del chat, que se leen de un vistazo: centavos en cero
 * no afirman nada. Con centavos reales (`"50000.50"` → `"$50.000,50"`) no se toca una cifra: acá
 * tampoco se redondea.
 */
export function formatearImporteSinCentavosCero(valor: string, simbolo = '$'): string {
  const formateado = formatearImporte(valor, simbolo);
  return /^-?\d+\.0{1,2}$/.test(valor.trim()) ? formateado.slice(0, -3) : formateado;
}

/**
 * La cantidad de un ítem para LEER: `"11500.00"` → `"11.500"`, `"1.50"` → `"1,5"`. Sin ceros de relleno
 * ni redondeo. Lo que no es un número se devuelve tal cual.
 */
export function formatearCantidad(valor: string): string {
  const formateada = formatearImporte(valor, '');
  return formateada === valor || !formateada.includes(SEPARADOR_DECIMAL) ? formateada : formateada.replace(/,?0+$/, '');
}

/**
 * `"2026-07-21T22:14:03.120Z"` → `"21 jul"`. Para las cards, donde el año casi siempre sobra.
 *
 * Una fecha ilegible se devuelve `''` en vez de `Invalid Date`: la card simplemente no muestra fecha,
 * que es mejor que mostrar una palabra que el emprendedor no puede interpretar ni corregir.
 */
const MESES_CORTOS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

/**
 * `"2026-08-12"` (o `"2026-08"`, un período sin día) → `{ anio: 2026, mes: 7, dia: 12 }`, leído
 * DIRECTO del string, sin pasar por `Date`.
 *
 * 🔴 **El bug que esto evita, medido, no supuesto:** `new Date("2026-08-12")` parsea como
 * medianoche **UTC**. Leerlo con los getters LOCALES (`getDate`/`getMonth`) —que es lo que hacían
 * `formatearFechaCorta`/`Larga` antes de esto— retrocede un día ENTERO en cualquier huso con offset
 * negativo: en Argentina (UTC-3, el mercado de esta app), `new Date("2026-08-12").getDate()` da
 * **11**, no 12. El backend manda `Gasto.fecha`/`Ingreso.fecha`/`Resumen.periodo` así, SIN hora
 * (`packages/core/src/api/gastos.ts:98`, `ingresos.ts:45` — fixtures `'2026-07-21'`), así que el
 * bug no era hipotético: pegaba en cada tarjeta de Gastos e Ingresos. Con hora incluida (`...Z`) el
 * string SÍ representa un instante real, y ahí local es lo correcto — ese camino no cambia.
 */
function partesDeFechaOPeriodo(iso: string): { anio: number; mes: number; dia: number } | null {
  const soloFecha = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(iso);
  if (soloFecha !== null) {
    return { anio: Number(soloFecha[1]), mes: Number(soloFecha[2]) - 1, dia: Number(soloFecha[3] ?? '1') };
  }
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return { anio: d.getFullYear(), mes: d.getMonth(), dia: d.getDate() };
}

export function formatearFechaCorta(iso: string): string {
  if (iso === '') return '';
  const p = partesDeFechaOPeriodo(iso);
  if (p === null) return '';
  return `${p.dia} ${MESES_CORTOS[p.mes]}`;
}

/** `"2026-07-21T22:14:03.120Z"` → `"21 jul 2026"`. Para el detalle, donde el año sí importa. */
export function formatearFechaLarga(iso: string): string {
  if (iso === '') return '';
  const p = partesDeFechaOPeriodo(iso);
  if (p === null) return '';
  return `${p.dia} ${MESES_CORTOS[p.mes]} ${p.anio}`;
}

const MESES_LARGOS = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];

/**
 * `"2026-08"` (el `periodo` de `Resumen*`, sin día) → `"Agosto"`. Para el período junto al título de
 * una función (`prototipo/index.html:2248`, `.atras .per`), donde un `"1 ago"` —lo que daría
 * `formatearFechaCorta` sobre un período sin día— inventa un día que nadie eligió. Vacío si no es una
 * fecha o un período: el que lo pinta decide no mostrar nada, no mostrar basura.
 */
export function formatearMesDePeriodo(iso: string): string {
  if (iso === '') return '';
  const p = partesDeFechaOPeriodo(iso);
  if (p === null) return '';
  return MESES_LARGOS[p.mes] ?? '';
}

/**
 * `"2026-12"` → `"Diciembre"`; `"2026-08..2026-12"` → `"Agosto a diciembre"`; con dos años distintos,
 * `"Agosto 2025 a julio 2026"`. Es el `periodo` de los gráficos y de los resúmenes: meses, nunca días.
 * Vacío si algún extremo no se puede leer.
 */
export function formatearPeriodoDeMeses(periodo: string): string {
  const extremos = periodo.split('..').map((parte) => {
    const m = /^(\d{4})-(0[1-9]|1[0-2])(?:-\d{2})?$/.exec(parte);
    return m === null ? null : { anio: m[1] as string, mes: MESES_LARGOS[Number(m[2]) - 1] as string };
  });
  const [desde, hasta = desde] = extremos;
  if (extremos.length > 2 || desde == null || hasta == null) return '';
  if (desde.anio !== hasta.anio) return `${desde.mes} ${desde.anio} a ${hasta.mes.toLowerCase()} ${hasta.anio}`;
  return desde.mes === hasta.mes ? desde.mes : `${desde.mes} a ${hasta.mes.toLowerCase()}`;
}

/** Como `formatearFechaCorta`, con el año si no es el de `hoy` (`YYYY-MM-DD`): `"26 oct 2030"`. */
export function formatearFechaDeLista(iso: string, hoy: string): string {
  const corta = formatearFechaCorta(iso);
  const p = corta === '' ? null : partesDeFechaOPeriodo(iso);
  if (p === null) return '';
  return String(p.anio) === hoy.slice(0, 4) ? corta : `${corta} ${p.anio}`;
}

/** El día de hoy en Argentina, `YYYY-MM-DD`, sin depender de la hora del teléfono. */
export function hoyArgentinaISO(ahoraMs: number): string {
  return new Date(diaArgentina(ahoraMs) * 86_400_000).toISOString().slice(0, 10);
}
