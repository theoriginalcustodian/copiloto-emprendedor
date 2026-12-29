import { describe, expect, it } from 'vitest';

import { mailtoMandarPresupuesto, textoPresupuesto, type Presupuesto } from './presupuestos';

function presupuesto(over: Partial<Presupuesto> = {}): Presupuesto {
  return {
    id: 7,
    numero: 12,
    concepto: 'Instalación eléctrica',
    receptor: { nombre: 'Juan Pérez', docTipo: 99, docNro: '', contacto: '' },
    items: [
      { orden: 1, descripcion: 'Mano de obra', cantidad: '1', precioUnitario: '30000.00', codigo: '' },
      { orden: 2, descripcion: 'Materiales', cantidad: '2', precioUnitario: '7500.00', codigo: '' },
    ],
    cantidadItems: 2,
    total: '45000.00',
    docLink: null,
    ...over,
  } as Presupuesto;
}

describe('textoPresupuesto', () => {
  it('arma número, concepto, cliente, cada ítem y el total del backend', () => {
    expect(textoPresupuesto(presupuesto())).toBe(
      [
        'Presupuesto N° 12 — Instalación eléctrica',
        'Para: Juan Pérez',
        '',
        '• Mano de obra — 1 × $30.000',
        '• Materiales — 2 × $7.500',
        '',
        'Total: $45.000',
      ].join('\n'),
    );
  });

  it('la cantidad se lee sin ceros de relleno: el cliente no recibe «11500.00 ×»', () => {
    const texto = textoPresupuesto(
      presupuesto({
        items: [
          { orden: 1, descripcion: 'Cable', cantidad: '11500.00', precioUnitario: '10.00', codigo: '' },
          { orden: 2, descripcion: 'Horas', cantidad: '2.00', precioUnitario: '10.00', codigo: '' },
        ],
      }),
    );
    expect(texto).toContain('• Cable — 11.500 × $10');
    expect(texto).toContain('• Horas — 2 × $10');
  });

  it('sin ítems (el listado no los trae) los omite, no los inventa', () => {
    const texto = textoPresupuesto(presupuesto({ items: [] }));
    expect(texto).not.toMatch(/•/);
    expect(texto).toMatch(/Total: \$45\.000/);
  });

  it('mailtoMandarPresupuesto lleva el presupuesto entero, nunca el enlace del documento, y el contacto sólo si es un mail', () => {
    const p = presupuesto({
      docLink: 'https://docs.google.com/d/1',
      receptor: { nombre: 'Juan & Hijos', docTipo: 99, docNro: '', condicionIva: null, domicilio: '', contacto: 'juan@x.com' },
    });
    const url = mailtoMandarPresupuesto(p);
    expect(url.startsWith('mailto:juan%40x.com?subject=')).toBe(true);
    expect(decodeURIComponent(url.split('&body=')[1]!)).toBe(`Hola, te paso el presupuesto:\n\n${textoPresupuesto(p)}`);
    expect(url).not.toContain('docs.google.com');
    expect(mailtoMandarPresupuesto(presupuesto({ receptor: { ...p.receptor, contacto: '11-5555' } })).startsWith('mailto:?')).toBe(true);
  });
});
