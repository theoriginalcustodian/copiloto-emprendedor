import { describe, expect, it } from 'vitest';

import { avisoFechaGasto, fechaParaConfirmar, datosGastoPropuesto, leerGastoPropuesto } from './gastoPropuesto';

/** La forma EXACTA que manda el motor (`avance_backend..._gastos-hito-4`, verificada por su E2E). */
function card(over: Record<string, unknown> = {}) {
  return {
    kind: 'gasto_propuesto',
    data: {
      monto: '15000.00',
      fecha: '2026-07-21',
      categoria: 'mercaderia',
      proveedor: 'Distribuidora Sur',
      medio_pago: null,
      descripcion: 'pagué 15 mil de mercadería',
      origen: 'voz',
      ...over,
    },
  };
}

describe('leerGastoPropuesto', () => {
  it('traduce la card a los valores del formulario', () => {
    const p = leerGastoPropuesto(card());

    expect(p).not.toBeNull();
    expect(p?.monto).toBe('15000.00');
    expect(typeof p?.monto).toBe('string');
    expect(p?.fecha).toBe('2026-07-21');
    expect(p?.categoria).toBe('mercaderia');
    expect(p?.proveedor).toBe('Distribuidora Sur');
    expect(p?.medioPago).toBeNull();
    expect(p?.origen).toBe('voz');
  });

  it('ignora cualquier card que no sea `gasto_propuesto`', () => {
    expect(leerGastoPropuesto({ kind: 'confirm', service: '', label: '' })).toBeNull();
    expect(leerGastoPropuesto(undefined)).toBeNull();
  });

  it('sin monto NO devuelve propuesta — no se pinta un formulario vacío', () => {
    // El monto es el único obligatorio y el único que el copiloto repregunta. Pintar la card sin él
    // sería pedirle al emprendedor que tipee justo lo que acaba de dictar.
    expect(leerGastoPropuesto(card({ monto: null }))).toBeNull();
    expect(leerGastoPropuesto(card({ monto: '' }))).toBeNull();
  });

  it('una categoría inventada por el LLM cae en "otros" en vez de fallar en el POST', () => {
    // Sin esto el emprendedor ve FALLAR algo que el copiloto le ofreció: parece que la app está rota
    // cuando el que se equivocó fue el que escribió dos listas de categorías.
    expect(leerGastoPropuesto(card({ categoria: 'stock' }))?.categoria).toBe('otros');
  });

  it('una card sin `data` no rompe', () => {
    expect(leerGastoPropuesto({ kind: 'gasto_propuesto' })).toBeNull();
    expect(leerGastoPropuesto({ kind: 'gasto_propuesto', data: 'no soy un objeto' })).toBeNull();
  });

  it('los strings vacíos del LLM se leen como ausentes, no como dato', () => {
    const p = leerGastoPropuesto(card({ proveedor: '   ', descripcion: '' }));

    expect(p?.proveedor).toBeNull();
    expect(p?.descripcion).toBeNull();
  });

  it('sin fecha devuelve "" para que el formulario OMITA la clave y el backend ponga su default', () => {
    // Calcular "hoy" en el teléfono reintroduce el bug de zona horaria: el que sabe qué día es hoy
    // para este negocio es el backend (Argentina), no el dispositivo.
    expect(leerGastoPropuesto(card({ fecha: null }))?.fecha).toBe('');
  });

  describe('origen: "foto" — Gastos Fase 2, addendum de la foto', () => {
    it('🔴 monto vacío SÍ devuelve propuesta cuando origen es "foto" — es el diseño, no un dato roto', () => {
      const p = leerGastoPropuesto(card({ origen: 'foto', monto: '', monto_sugerido: '1076.21' }));
      expect(p).not.toBeNull();
      expect(p?.monto).toBe('');
      expect(p?.origen).toBe('foto');
    });

    it('monto ausente (null) también funciona para "foto" — mismo criterio que vacío', () => {
      expect(leerGastoPropuesto(card({ origen: 'foto', monto: null }))?.monto).toBe('');
    });

    it('lee `monto_sugerido` de la card — antes se perdía, sólo vivía en `GET /gastos`', () => {
      const p = leerGastoPropuesto(card({ origen: 'foto', monto: '', monto_sugerido: '1076.21' }));
      expect(p?.montoSugerido).toBe('1076.21');
    });

    it('sin `monto_sugerido` (el modelo no pudo leer nada) queda `null`, no `undefined` ni `""`', () => {
      const p = leerGastoPropuesto(card({ origen: 'foto', monto: '' }));
      expect(p?.montoSugerido).toBeNull();
    });

    it('`monto_sugerido` en una card de VOZ se ignora silenciosamente — no es el contrato de voz', () => {
      // No debería venir nunca, pero si el LLM lo agrega por las dudas, no tiene que romper nada.
      const p = leerGastoPropuesto(card({ origen: 'voz', monto_sugerido: '999' }));
      expect(p?.montoSugerido).toBeNull();
    });

    it('CONTROL — sigue sin pintar si es "foto" con monto vacío Y sin ningún otro dato usable', () => {
      // No es un test nuevo de comportamiento: confirma que "foto" no relaja la validación de `data`
      // en sí (objeto ausente/roto), sólo la del campo `monto`.
      expect(leerGastoPropuesto({ kind: 'gasto_propuesto', data: 'no soy un objeto' })).toBeNull();
    });
  });
});

describe('datosGastoPropuesto — BL-J7 3er ítem del DoD, `POST /gastos/leer-foto` sin card de chat', () => {
  // Misma forma exacta que manda `/gastos/leer-foto` (contrato §2: "SIN cambios de forma" respecto
  // de `data` en `gasto_propuesto`) — pero acá llega DIRECTO, sin envolver en `{kind, data}`.
  function dataFoto(over: Record<string, unknown> = {}) {
    return {
      monto: '',
      monto_sugerido: '1076.21',
      fecha: '2026-09-22',
      categoria: 'mercaderia',
      proveedor: null,
      medio_pago: null,
      descripcion: null,
      origen: 'foto',
      ...over,
    };
  }

  it('parsea el `gasto` crudo de `leerFotoGasto` exactamente igual que una card de chat', () => {
    const p = datosGastoPropuesto(dataFoto());

    expect(p).not.toBeNull();
    expect(p?.monto).toBe('');
    expect(p?.montoSugerido).toBe('1076.21');
    expect(p?.origen).toBe('foto');
    expect(p?.categoria).toBe('mercaderia');
  });

  it('mismo parseo que `leerGastoPropuesto(card)` — no hay dos lógicas divergentes', () => {
    const cruda = dataFoto({ proveedor: 'Kiosco Once' });
    const viaCard = leerGastoPropuesto({ kind: 'gasto_propuesto', data: cruda });
    const directo = datosGastoPropuesto(cruda);

    expect(directo).toEqual(viaCard);
  });

  it('null/no-objeto no rompe', () => {
    expect(datosGastoPropuesto(null)).toBeNull();
    expect(datosGastoPropuesto('no soy un objeto')).toBeNull();
    expect(datosGastoPropuesto(undefined)).toBeNull();
  });
});

describe('gasto_propuesto — lo leído del ticket y los avisos (E1.158)', () => {
  const foto = (over: Record<string, unknown>) => datosGastoPropuesto({ monto: '', origen: 'foto', ...over })!;

  it('lee `renglones` y `monto_visto`', () => {
    const p = foto({ renglones: ['TOTAL 10', 3, null, {}, ''], monto_visto: false });
    expect(p.renglones).toEqual(['TOTAL 10']);
    expect(p.montoVisto).toBe(false);
  });

  it.each([{}, { renglones: [] }, { renglones: 'x', monto_visto: 'si' }, { renglones: null, monto_visto: null }])(
    'sin los campos (%j) queda como el servidor de antes',
    (over) => {
      expect(foto(over)).not.toHaveProperty('renglones');
      expect(foto(over)).not.toHaveProperty('montoVisto');
    },
  );

  it.each([true, false])('lee `fecha_leida` (%s)', (v) => {
    expect(foto({ fecha: '2026-12-30', fecha_leida: v }).fechaLeida).toBe(v);
  });

  it.each([undefined, null, 'no', 0])('`fecha_leida` %s: no se sabe, no se afirma', (v) => {
    expect(foto({ fecha_leida: v })).not.toHaveProperty('fechaLeida');
  });

  it('corta en 60 renglones', () => {
    expect(foto({ renglones: Array.from({ length: 80 }, () => 'x') }).renglones).toHaveLength(60);
  });

  it('en una propuesta de voz se ignoran', () => {
    const p = datosGastoPropuesto({ monto: '1', origen: 'voz', renglones: ['x'], monto_visto: true })!;
    expect(p).not.toHaveProperty('renglones');
  });

  it.each([
    ['2026-09-30', '2026-12-30', 'Va a contar en septiembre de 2026.'],
    ['2026-12-01', '2027-01-02', 'Va a contar en diciembre de 2026.'],
    ['2026-12-01', '2026-12-30', null],
    ['2026-12-30', '2026-12-30', null],
    ['2026-12-31', '2026-12-30', 'Esa fecha todavía no llegó.'],
    ['2027-01-01', '2026-12-30', 'Esa fecha todavía no llegó: no va a contar en este mes.'],
    ['', '2026-12-30', null],
  ])('fecha %s con hoy %s', (fecha, hoy, aviso) => {
    expect(avisoFechaGasto(fecha, hoy)).toBe(aviso);
  });
});

describe('fechaParaConfirmar (E1.170)', () => {
  it.each([
    ['2026-12-31', '2026-12-31'],
    ['2026-07-04', '2026-12-31'],
    ['2028-02-29', '2028-08-27'],
    ['', '2026-12-31'],
  ])('%s con hoy %s no pregunta', (fecha, hoy) => {
    expect(fechaParaConfirmar(fecha, hoy)).toBeNull();
  });

  it.each([
    ['2026-07-03', '2026-12-31', 'La fecha es 3 de julio de 2026. ¿Está bien?'],
    ['2025-09-22', '2026-12-31', 'La fecha es 22 de septiembre de 2025. ¿Está bien?'],
    ['2027-01-01', '2026-12-31', 'La fecha es 1 de enero de 2027. ¿Está bien?'],
    ['2028-02-29', '2028-08-28', 'La fecha es 29 de febrero de 2028. ¿Está bien?'],
  ])('%s con hoy %s pregunta', (fecha, hoy, pregunta) => {
    expect(fechaParaConfirmar(fecha, hoy)).toBe(pregunta);
  });
});
