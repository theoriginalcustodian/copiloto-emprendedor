import { describe, expect, it } from 'vitest';

import { formatearFechaDeLista, formatearPeriodoDeMeses, hoyArgentinaISO, 
  decimalParaEditar,
  esDecimal,
  esDecimalPositivo,
  formatearFechaCorta,
  formatearFechaLarga,
  formatearCantidad,
  formatearImporte,
  formatearImporteSinCentavosCero,
  formatearMesDePeriodo,
  normalizarDecimal,
} from './formatoDinero';

describe('formatearImporteSinCentavosCero', () => {
  it('saca sólo los centavos en cero', () => {
    expect(formatearImporteSinCentavosCero('50000.00')).toBe('$50.000');
    expect(formatearImporteSinCentavosCero('100.0')).toBe('$100');
    expect(formatearImporteSinCentavosCero('-1500.00')).toBe('-$1.500');
  });

  it('control negativo: no toca centavos reales, ni un dato raro', () => {
    expect(formatearImporteSinCentavosCero('50000.50')).toBe('$50.000,50');
    expect(formatearImporteSinCentavosCero('1.000')).toBe('$1,000');
    expect(formatearImporteSinCentavosCero('50000')).toBe('$50.000');
    expect(formatearImporteSinCentavosCero('abc,00')).toBe('abc,00');
  });
});

describe('formatearImporte', () => {
  it('agrupa miles y usa coma decimal', () => {
    expect(formatearImporte('45000.00')).toBe('$45.000,00');
    expect(formatearImporte('1234567.89')).toBe('$1.234.567,89');
  });

  it('no agrupa lo que no llega a mil', () => {
    expect(formatearImporte('999.50')).toBe('$999,50');
    expect(formatearImporte('0.00')).toBe('$0,00');
  });

  it('agrupa exactamente en el borde de los mil', () => {
    expect(formatearImporte('1000.00')).toBe('$1.000,00');
    expect(formatearImporte('999999.99')).toBe('$999.999,99');
  });

  /**
   * 🔴 El invariante que justifica que este módulo exista. `Number('0.1') + Number('0.2')` da
   * `0.30000000000000004`; nada de acá opera con los importes, sólo los re-escribe. Este test es la
   * evidencia de que los decimales que entran son EXACTAMENTE los que salen — incluidos los que un
   * `Number` intermedio corrompería.
   */
  it('conserva los decimales tal cual, sin pasar por float', () => {
    expect(formatearImporte('0.10')).toBe('$0,10');
    expect(formatearImporte('0.20')).toBe('$0,20');
    // 17 dígitos: más precisión de la que un `double` puede representar. Con `Number` en el medio,
    // este valor se redondearía y el test sería rojo.
    expect(formatearImporte('12345678901234567.89')).toBe('$12.345.678.901.234.567,89');
  });

  it('tolera un valor sin decimales en vez de inventarle un ,00', () => {
    // Agregar decimales que el backend no mandó sería afirmar una precisión que no se recibió.
    expect(formatearImporte('45000')).toBe('$45.000');
  });

  it('🔴 UN decimal se completa a dos — `1500.0` y `1500.00` son el mismo número', () => {
    // Vino de device: /afip/comprobantes devuelve "100.0" y la lista mostraba `$100,0` al lado de una
    // actividad que mostraba `$1.500,00`. El cero de relleno no afirma precisión que no se recibió:
    // termina de escribir los centavos que el backend ya empezó a escribir.
    expect(formatearImporte('1500.0')).toBe('$1.500,00');
    expect(formatearImporte('100.0')).toBe('$100,00');
    expect(formatearImporte('-8.5')).toBe('-$8,50');
  });

  it('acepta más de dos decimales sin truncar', () => {
    expect(formatearImporte('1.2345')).toBe('$1,2345');
  });

  it('formatea negativos con el signo antes del símbolo', () => {
    expect(formatearImporte('-1500.00')).toBe('-$1.500,00');
  });

  it('permite cambiar el símbolo', () => {
    expect(formatearImporte('45000.00', 'US$')).toBe('US$45.000,00');
  });

  it('devuelve tal cual lo que no es un número, sin enmascararlo con $0,00', () => {
    // Un `$0,00` sobre un backend que mandó basura sería una mentira sobre plata.
    expect(formatearImporte('')).toBe('');
    expect(formatearImporte('N/D')).toBe('N/D');
    expect(formatearImporte('45.000,00')).toBe('45.000,00');
  });
});

describe('formatearFecha', () => {
  it('corta: día y mes', () => {
    expect(formatearFechaCorta('2026-07-21T22:14:03.120Z')).toMatch(/2[12] jul/);
  });

  it('larga: día, mes y año', () => {
    expect(formatearFechaLarga('2026-07-21T22:14:03.120Z')).toMatch(/2[12] jul 2026/);
  });

  it('una fecha ilegible no muestra "Invalid Date"', () => {
    // Mejor no mostrar fecha que mostrar una palabra que el emprendedor no puede interpretar.
    expect(formatearFechaCorta('no-es-fecha')).toBe('');
    expect(formatearFechaLarga('')).toBe('');
  });

  // H-A4-6: `Gasto.fecha`/`Ingreso.fecha`/`Resumen.periodo` llegan del backend SIN hora
  // ("2026-08-12", "2026-08"). Sin el fix de `partesDeFechaOPeriodo`, `new Date(...)` + getters
  // locales retrocedía un día en cualquier huso UTC-negativo (Argentina siempre) — a diferencia del
  // test de arriba (con hora, ambiguo A PROPÓSITO con `/2[12]/`), acá el resultado tiene que ser
  // EXACTO: no hay huso en el que "12 ago" pueda leerse "11 ago".
  it('fecha SIN hora (la que manda el backend en Gasto/Ingreso): día exacto, sin corrimiento de huso', () => {
    expect(formatearFechaCorta('2026-08-12')).toBe('12 ago');
    expect(formatearFechaLarga('2026-08-12')).toBe('12 ago 2026');
  });

  it('período SIN día (Resumen.periodo, "YYYY-MM"): no revienta ni corre de mes', () => {
    expect(formatearFechaCorta('2026-08')).toBe('1 ago');
    expect(formatearFechaLarga('2026-08')).toBe('1 ago 2026');
  });

  it('formatearMesDePeriodo: el nombre del mes del período, sin inventar un día', () => {
    expect(formatearMesDePeriodo('2026-08')).toBe('Agosto');
    // Una fecha con día cae en SU mes, y el último día no corre al siguiente por huso.
    expect(formatearMesDePeriodo('2026-08-31')).toBe('Agosto');
    expect(formatearMesDePeriodo('2026-12')).toBe('Diciembre');
  });

  it('formatearMesDePeriodo: lo que no es fecha ni período da vacío', () => {
    expect(formatearMesDePeriodo('')).toBe('');
    expect(formatearMesDePeriodo('agosto')).toBe('');
    expect(formatearMesDePeriodo('no-es-fecha')).toBe('');
  });
});

describe('normalizarDecimal (E1.45): el punto separa miles y la coma, centavos', () => {
  it.each([
    ['1.500', '1500'],
    ['12.000', '12000'],
    ['1.234.567', '1234567'],
    ['1.500.000', '1500000'],
    ['1.500,50', '1500.50'],
    ['1500,50', '1500.50'],
    ['0,5', '0.5'],
    ['1500.50', '1500.50'],
    ['1.5', '1.5'],
    ['0.125', '0.125'],
    ['1234.567', '1234.567'],
    ['$ 1.500', '1500'],
    ['1 500', '1500'],
    ['', ''],
    ['   ', ''],
    ['0', '0'],
  ])('«%s» → «%s»', (tipeado, esperado) => {
    expect(normalizarDecimal(tipeado)).toBe(esperado);
  });

  it.each(['12.34.5', '1,2,3', '1,500.50', '1234.567,5', '1500,', ',5', '.5', '01.500,5', 'abc'])(
    'no adivina «%s»: vuelve como está y no es un número',
    (tipeado) => {
      expect(normalizarDecimal(tipeado)).toBe(tipeado);
      expect(esDecimal(tipeado)).toBe(false);
      expect(esDecimalPositivo(tipeado)).toBe(false);
    },
  );

  it('el cero es un número pero no es positivo', () => {
    expect(esDecimal('0,00')).toBe(true);
    expect(esDecimalPositivo('0,00')).toBe(false);
    expect(esDecimal('')).toBe(false);
  });

  it.each(['1500.00', '1.500', '0.125', '7', '1234.567'])(
    'un número del servidor («%s») puesto en un campo y guardado sigue siendo el mismo',
    (delServidor) => {
      expect(normalizarDecimal(decimalParaEditar(delServidor))).toBe(delServidor);
    },
  );

  it('decimalParaEditar no toca lo que no es dígitos, punto, dígitos', () => {
    for (const v of ['', '7', 'abc', '1.234.567', '1500,50']) expect(decimalParaEditar(v)).toBe(v);
  });
});

describe('formatearCantidad', () => {
  it.each([
    ['2.00', '2'],
    ['11500.00', '11.500'],
    ['1.50', '1,5'],
    ['0.25', '0,25'],
    ['10', '10'],
    ['100.00', '100'],
    ['1000', '1.000'],
    ['0.00', '0'],
    ['1.2345', '1,2345'],
    ['', ''],
    ['dos', 'dos'],
  ])('%s se lee %s', (valor, esperado) => {
    expect(formatearCantidad(valor)).toBe(esperado);
  });
});

describe('meses, fechas de lista y hoy (E1.128)', () => {
  it.each([
    ['2026-12', 'Diciembre'],
    ['2026-08..2026-12', 'Agosto a diciembre'],
    ['2025-08..2026-07', 'Agosto 2025 a julio 2026'],
    ['2026-07..2026-07', 'Julio'],
    ['', ''],
    ['Julio 2026', ''],
    ['2026-13', ''],
    ['2026-07..x', ''],
    ['2026-01..2026-02..2026-03', ''],
  ])('%s → «%s»', (periodo, texto) => expect(formatearPeriodoDeMeses(periodo)).toBe(texto));

  it('la fecha de lista trae el año sólo si no es el de hoy', () => {
    expect(formatearFechaDeLista('2026-10-26', '2026-12-27')).toBe('26 oct');
    expect(formatearFechaDeLista('2030-10-26', '2026-12-27')).toBe('26 oct 2030');
    expect(formatearFechaDeLista('2025-10-26', '2026-12-27')).toBe('26 oct 2025');
    expect(formatearFechaDeLista('', '2026-12-27')).toBe('');
    expect(formatearFechaDeLista('ayer', '2026-12-27')).toBe('');
  });

  it('hoy es el de Argentina a las 23:30 y a las 00:30', () => {
    expect(hoyArgentinaISO(Date.parse('2026-12-31T23:30:00-03:00'))).toBe('2026-12-31');
    expect(hoyArgentinaISO(Date.parse('2027-01-01T00:30:00-03:00'))).toBe('2027-01-01');
  });
});
