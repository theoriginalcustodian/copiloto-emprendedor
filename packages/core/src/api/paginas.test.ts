import { describe, expect, it, vi } from 'vitest';

import { ApiError } from './errors';
import { crearCargadorDePaginas, type EstadoPaginas, type Pagina } from './paginas';

const ok = (filas: number[], cursor?: string): Pagina<number> => ({ status: 'ok', filas, ...(cursor ? { cursor } : {}) });

function armar(pedir: (c: string) => Promise<Pagina<number>>) {
  const filas: number[] = [];
  let estado: EstadoPaginas = { hayMas: false, cargando: false, error: false };
  const espia = vi.fn(pedir);
  const alCursorRoto = vi.fn();
  const cargador = crearCargadorDePaginas<number>({
    pedir: espia,
    alSumar: (n) => filas.push(...n),
    alCambiar: (e) => { estado = e; },
    alCursorRoto,
  });
  return { cargador, pedir: espia, filas, alCursorRoto, estado: () => estado };
}

/** Un pedido que se contesta cuando el test quiere. */
function diferido() {
  let resolver!: (p: Pagina<number>) => void;
  let rechazar!: (e: unknown) => void;
  const promesa = new Promise<Pagina<number>>((a, b) => { resolver = a; rechazar = b; });
  return { promesa, resolver, rechazar };
}

describe('crearCargadorDePaginas', () => {
  it('(a) pide cada cursor, suma en orden y al final no hay más', async () => {
    const t = armar(async (c) => (c === 'c1' ? ok([1], 'c2') : ok([2])));
    t.cargador.empezar('c1');
    expect(t.estado().hayMas).toBe(true);
    await t.cargador.cargarMas();
    await t.cargador.cargarMas();
    expect(t.pedir.mock.calls).toEqual([['c1'], ['c2']]);
    expect(t.filas).toEqual([1, 2]);
    expect(t.estado()).toEqual({ hayMas: false, cargando: false, error: false });
    await t.cargador.cargarMas();
    expect(t.pedir).toHaveBeenCalledTimes(2);
  });

  it('(b) dos toques seguidos piden una sola página', async () => {
    const t = armar(async () => ok([1]));
    t.cargador.empezar('c1');
    await Promise.all([t.cargador.cargarMas(), t.cargador.cargarMas()]);
    expect(t.pedir).toHaveBeenCalledTimes(1);
    expect(t.filas).toEqual([1]);
  });

  it.each([
    ['la red falla', () => Promise.reject(new Error('sin red'))],
    ['un 500', () => Promise.reject(new ApiError(500, 'x'))],
    ['no_disponible', () => Promise.resolve({ status: 'no_disponible' } as const)],
  ])('(c) %s: queda el error y el reintento pide el mismo cursor', async (_que, falla) => {
    const t = armar(async () => ok([1]));
    t.pedir.mockImplementationOnce(falla);
    t.cargador.empezar('c1');
    await t.cargador.cargarMas();
    expect(t.estado()).toEqual({ hayMas: true, cargando: false, error: true });
    await t.cargador.cargarMas();
    expect(t.pedir.mock.calls).toEqual([['c1'], ['c1']]);
    expect(t.estado()).toEqual({ hayMas: false, cargando: false, error: false });
    expect(t.filas).toEqual([1]);
  });

  it('(d) cortar() suelta el candado y descarta la página en vuelo, con el cursor intacto', async () => {
    const vuelo = diferido();
    const t = armar(async () => ok([9], 'c9'));
    t.pedir.mockImplementationOnce(() => vuelo.promesa);
    t.cargador.empezar('c1');
    const viejo = t.cargador.cargarMas();
    expect(t.estado().cargando).toBe(true);
    t.cargador.cortar();
    expect(t.estado().cargando).toBe(false);
    vuelo.resolver(ok([1], 'viejo'));
    await viejo;
    expect(t.filas).toEqual([]);
    await t.cargador.cargarMas();
    expect(t.pedir.mock.calls[1]).toEqual(['c1']);
  });

  it('(d) un error que llega tarde tampoco cuenta', async () => {
    const vuelo = diferido();
    const t = armar(() => vuelo.promesa);
    t.cargador.empezar('c1');
    const viejo = t.cargador.cargarMas();
    t.cargador.cortar();
    vuelo.rechazar(new ApiError(400, 'x'));
    await viejo;
    expect(t.estado().error).toBe(false);
    expect(t.alCursorRoto).not.toHaveBeenCalled();
  });

  it('(d2) empezar() descarta lo pedido entre cortar() y la primera página', async () => {
    const vuelo = diferido();
    const t = armar(async () => ok([2]));
    t.pedir.mockImplementationOnce(() => vuelo.promesa);
    t.cargador.empezar('viejo');
    t.cargador.cortar();
    const pedido = t.cargador.cargarMas();
    t.cargador.empezar('nuevo');
    vuelo.resolver(ok([1]));
    await pedido;
    expect(t.filas).toEqual([]);
    await t.cargador.cargarMas();
    expect(t.pedir.mock.calls[1]).toEqual(['nuevo']);
  });

  it('(e) sólo la última carga desde el principio es vigente', () => {
    const t = armar(async () => ok([]));
    const primera = t.cargador.cortar();
    const segunda = t.cargador.cortar();
    expect(primera()).toBe(false);
    expect(segunda()).toBe(true);
  });

  it('(f) un 400 avisa cursor roto y no muestra error', async () => {
    const t = armar(() => Promise.reject(new ApiError(400, 'cursor inválido')));
    t.cargador.empezar('c1');
    await t.cargador.cargarMas();
    expect(t.alCursorRoto).toHaveBeenCalledTimes(1);
    expect(t.estado()).toMatchObject({ cargando: false, error: false });
  });

  it('(g) una última página vacía deja las filas como estaban', async () => {
    const t = armar(async () => ok([]));
    t.cargador.empezar('c1');
    await t.cargador.cargarMas();
    expect(t.filas).toEqual([]);
    expect(t.estado().hayMas).toBe(false);
  });
});
