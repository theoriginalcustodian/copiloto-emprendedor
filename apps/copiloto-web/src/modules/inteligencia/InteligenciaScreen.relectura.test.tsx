/**
 * E1.131 — «Al día» quiere decir que todo lo que se ve se volvió a leer. Acá los gráficos y el acumulado son los
 * de verdad: sólo se simula `@copiloto/core` (`InteligenciaScreen.test.tsx` los reemplaza por falsos).
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  leerPortada: vi.fn(),
  leerGraficoEntroVsSalio: vi.fn(),
  leerGraficoCategorias: vi.fn(),
  leerGraficoMargenTrabajo: vi.fn(),
  obtenerResumenContabilidad: vi.fn(),
}));

vi.mock('@copiloto/core', async (orig) => ({
  ...(await orig<typeof import('@copiloto/core')>()),
  ...mocks,
}));

import { InteligenciaScreen } from './InteligenciaScreen';

const PORTADA = {
  caja: { saldo: '184000.00', moneda: 'ARS', fechaCorte: null, variacionPct: null },
  mes: { ingresos: '95000.00', gastos: '31000.00', rentabilidad: '64000.00', facturado: '120000.00', cobrado: '90000.00' },
  serieMensual: [],
  mejoresClientes: [],
  porCobrar: { total: '0', vencido: '0' },
};
const otra = (saldo: string) => ({ status: 'ok', portada: { ...PORTADA, caja: { ...PORTADA.caja, saldo } } });

const entroVsSalio = (mes: string) => ({ status: 'ok', modo: 'serie', tipo: 'barras_enfrentadas', periodo: '2026-07', serie: [{ mes, entro: '95000.00', salio: '31000.00' }] });
const categorias = (total: string) => ({ status: 'ok', modo: 'serie', tipo: 'torta', periodo: '2026-07', serie: [{ categoria: 'servicios', total }] });
const margen = (etiqueta: string) => ({
  status: 'ok',
  modo: 'lista',
  tipo: 'barras',
  sinIngreso: [],
  trabajos: [{ eslabon: 'comprobante', ref: 1, etiqueta, cobrado: '30000.00', gastado: '10000.00', margen: '20000.00', gastosImputados: 2 }],
});
const acumulado = (doceMeses: string) => ({ status: 'ok', resumen: { facturado: { periodo: '1000', doceMeses, tope: null } } });

const PARTES = {
  'entró contra salió': { mock: mocks.leerGraficoEntroVsSalio, antes: entroVsSalio('2026-06'), despues: entroVsSalio('2026-07'), viejo: '2026-06', nuevo: '2026-07' },
  categorías: { mock: mocks.leerGraficoCategorias, antes: categorias('18000.00'), despues: categorias('27000.00'), viejo: '$18.000', nuevo: '$27.000' },
  margen: { mock: mocks.leerGraficoMargenTrabajo, antes: margen('Trabajo viejo'), despues: margen('Trabajo nuevo'), viejo: 'Trabajo viejo', nuevo: 'Trabajo nuevo' },
  acumulado: { mock: mocks.obtenerResumenContabilidad, antes: acumulado('9500000.00'), despues: acumulado('9900000.00'), viejo: '$9.500.000,00', nuevo: '$9.900.000,00' },
};

const id = (t: string) => screen.queryByTestId(t);
const se_ve = (texto: string) => (document.body.textContent ?? '').replace(/\u00a0/g, ' ').includes(texto);
const estado = () => screen.getByTestId('inteligencia-refresco-estado').textContent;
const boton = () => screen.getByTestId('inteligencia-actualizar') as HTMLButtonElement;
const click = (t = 'inteligencia-actualizar') => act(async () => void fireEvent.click(screen.getByTestId(t)));
const listo = async () => {
  const vista = render(<InteligenciaScreen onAbrirChat={() => {}} />);
  await screen.findByTestId('inteligencia-caja');
  await act(async () => {});
  return vista;
};
function diferida() {
  let bien!: (v: unknown) => void;
  let mal!: (e: unknown) => void;
  const promesa = new Promise((a, b) => {
    bien = a;
    mal = b;
  });
  return { promesa, bien, mal };
}

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.leerPortada.mockResolvedValue({ status: 'ok', portada: PORTADA });
  for (const p of [mocks.leerGraficoEntroVsSalio, mocks.leerGraficoCategorias, mocks.leerGraficoMargenTrabajo, mocks.obtenerResumenContabilidad]) {
    p.mockResolvedValue({ status: 'no_disponible' });
  }
});

describe.each(Object.entries(PARTES))('parte «%s»', (_nombre, p) => {
  it.each(['rechaza', 'no_disponible'])('falla al actualizar (%s): queda lo anterior, avisa y nunca «Al día»; el reintento lo arregla', async (como) => {
    p.mock.mockResolvedValue(p.antes);
    await listo();
    expect(se_ve(p.viejo)).toBe(true);

    if (como === 'rechaza') p.mock.mockRejectedValueOnce(new Error('sin red'));
    else p.mock.mockResolvedValueOnce({ status: 'no_disponible' });
    mocks.leerPortada.mockResolvedValueOnce(otra('200000.00'));
    await click();
    expect(se_ve('$200.000,00')).toBe(true);
    expect(se_ve(p.viejo)).toBe(true);
    expect(id('inteligencia-sin-actualizar')).not.toBeNull();
    expect(estado()).toBe('');
    expect(boton().disabled).toBe(false);

    p.mock.mockResolvedValue(p.despues);
    await click('inteligencia-sin-actualizar-reintentar');
    expect(se_ve(p.nuevo)).toBe(true);
    expect(se_ve(p.viejo)).toBe(false);
    expect(id('inteligencia-sin-actualizar')).toBeNull();
    expect(estado()).toContain('Al día');
  });

  it.each(['falla', 'sale bien'])('tarda y después %s: «Al día» no aparece antes', async (como) => {
    p.mock.mockResolvedValue(p.antes);
    await listo();
    const lenta = diferida();
    p.mock.mockReturnValueOnce(lenta.promesa);
    vi.useFakeTimers();
    try {
      await click();
      await act(async () => void vi.advanceTimersByTime(5000));
      expect(estado()).not.toContain('Al día');
      expect(boton().disabled).toBe(true);
      await act(async () => (como === 'falla' ? lenta.mal(new Error('sin red')) : lenta.bien(p.despues)));
      expect(boton().disabled).toBe(false);
      expect(estado()?.includes('Al día')).toBe(como === 'sale bien');
      expect(id('inteligencia-sin-actualizar') !== null).toBe(como === 'falla');
    } finally {
      vi.useRealTimers();
    }
  });

  it('la primera lectura contesta después de actualizar: no pisa el dato nuevo', async () => {
    const primera = diferida();
    p.mock.mockReturnValueOnce(primera.promesa).mockResolvedValue(p.despues);
    await listo();
    await click();
    expect(se_ve(p.nuevo)).toBe(true);
    await act(async () => primera.bien(p.antes));
    expect(se_ve(p.nuevo)).toBe(true);
    expect(se_ve(p.viejo)).toBe(false);
  });

  it.each(['rechaza', 'no_disponible'])('nunca se leyó y vuelve a fallar (%s): no avisa', async (como) => {
    if (como === 'rechaza') p.mock.mockRejectedValue(new Error('sin red'));
    await listo();
    await click();
    expect(id('inteligencia-sin-actualizar')).toBeNull();
    expect(estado()).toContain('Al día');
  });
});

it('cada actualización buena vuelve a leer una vez cada parte', async () => {
  await listo();
  const partes = Object.values(PARTES).map((p) => p.mock);
  const antes = partes.map((m) => m.mock.calls.length);
  await click();
  expect(partes.map((m) => m.mock.calls.length)).toEqual(antes.map((n) => n + 1));
});

it.each(['falla', 'sale bien'])('salir en el medio (la parte %s después) no da error', async (como) => {
  mocks.leerGraficoCategorias.mockResolvedValue(categorias('18000.00'));
  const error = vi.spyOn(console, 'error');
  const vista = await listo();
  const lenta = diferida();
  mocks.leerGraficoCategorias.mockReturnValueOnce(lenta.promesa);
  await click();
  vista.unmount();
  await act(async () => (como === 'falla' ? lenta.mal(new Error('sin red')) : lenta.bien(categorias('27000.00'))));
  expect(error).not.toHaveBeenCalled();
  error.mockRestore();
});

it('sin red y sin datos ofrece «Probar de nuevo», y con red se ven los números', async () => {
  mocks.leerPortada.mockResolvedValue({ status: 'no_disponible' });
  render(<InteligenciaScreen onAbrirChat={() => {}} />);
  await screen.findByTestId('inteligencia-no-disponible');
  expect(se_ve('No pudimos cargar el resumen de tu negocio.')).toBe(true);
  await click('inteligencia-no-disponible-reintentar');
  expect(id('inteligencia-no-disponible')).not.toBeNull();
  mocks.leerPortada.mockResolvedValue({ status: 'ok', portada: PORTADA });
  await click('inteligencia-no-disponible-reintentar');
  expect(se_ve('$184.000,00')).toBe(true);
  expect(id('inteligencia-no-disponible')).toBeNull();
});
