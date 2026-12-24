import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Partial mock: sólo la red. Los textos y las reglas de deuda, contacto e importes son los reales. */
vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return { ...original, obtenerCliente: vi.fn(), archivarCliente: vi.fn() };
});

import {
  archivarCliente,
  configurarApi,
  enlaceMail,
  obtenerCliente,
  type Cliente,
  type FichaCliente as Ficha,
} from '@copiloto/core';

import { FichaCliente } from './FichaCliente';

const mockObtener = vi.mocked(obtenerCliente);
const mockArchivar = vi.mocked(archivarCliente);

function cliente(over: Partial<Cliente> = {}): Cliente {
  return {
    id: 4,
    nombre: 'Ana',
    docTipo: null,
    docNro: null,
    condicionIva: null,
    domicilio: null,
    email: null,
    telefono: null,
    notas: null,
    origen: 'manual',
    creadoEn: '2026-08-01T00:00:00Z',
    archivadoEn: null,
    ...over,
  };
}

function ficha(over: Partial<Ficha> = {}): Ficha {
  return {
    cliente: cliente(),
    presupuestos: [],
    facturas: [],
    cobros: [],
    deuda: '0.00',
    hayMas: { presupuestos: false, facturas: false, cobros: false },
    ...over,
  };
}

async function abrir(f: Ficha = ficha(), delListado: Cliente = f.cliente, onCambio = vi.fn()) {
  mockObtener.mockResolvedValue({ status: 'ok', ficha: f });
  render(<FichaCliente cliente={delListado} onCerrar={() => {}} onCambio={onCambio} />);
  await screen.findByTestId('ficha-presupuestos');
  return onCambio;
}

describe('FichaCliente — deuda, historial, archivo y contacto', () => {
  beforeEach(() => vi.clearAllMocks());

  it('(g) sin documento pide el documento y nunca muestra un cero', async () => {
    await abrir(ficha({ deuda: null }));

    expect(screen.getByTestId('ficha-cliente-deuda')).toHaveTextContent(
      'Cargale el CUIT o el DNI para saber cuánto te debe.',
    );
    expect(screen.getByTestId('ficha-cliente')).not.toHaveTextContent(/\$\s*0/);
  });

  it('(h) cobros, facturas y nota de crédito a la vista, la nota en negativo', async () => {
    await abrir(
      ficha({
        facturas: [
          { id: 1, fecha: '2026-09-01', total: '100.00', detalle: 'Factura C 1', tipo: 'factura' },
          { id: 2, fecha: '2026-09-02', total: '40.00', detalle: 'NC C 1', tipo: 'nota_credito' },
        ],
        cobros: [{ id: 9, fecha: '2026-09-03', total: '60.00', detalle: 'Cobro' }],
      }),
    );

    expect(screen.getByTestId('ficha-facturas-1').textContent).not.toContain('-$');
    expect(screen.getByTestId('ficha-facturas-2').textContent).toMatch(/-\$\s*40/);
    expect(screen.getByTestId('ficha-cobros-9')).toHaveTextContent('Cobro');
  });

  it('(i) avisa el corte si alguna sección tiene más', async () => {
    await abrir(ficha({ hayMas: { presupuestos: false, facturas: false, cobros: true } }));

    expect(screen.getByTestId('ficha-historial-hay-mas')).toHaveTextContent(
      'Hay movimientos más viejos que todavía no se ven acá.',
    );
  });

  it('(i) sin nada más no hay aviso', async () => {
    await abrir();

    expect(screen.queryByTestId('ficha-historial-hay-mas')).toBeNull();
  });

  it('(j) dos toques en archivar son una sola llamada; después ofrece recuperar y avisa', async () => {
    let contestar!: (v: Awaited<ReturnType<typeof archivarCliente>>) => void;
    mockArchivar.mockImplementation(() => new Promise((r) => { contestar = r; }));
    const onCambio = await abrir(ficha({ deuda: '1250.50' }));

    fireEvent.click(screen.getByTestId('ficha-cliente-archivar'));
    fireEvent.click(screen.getByTestId('ficha-cliente-archivar'));
    await act(async () => contestar({ status: 'ok', cliente: cliente({ archivadoEn: '2026-12-24' }) }));

    expect(mockArchivar).toHaveBeenCalledTimes(1);
    expect(mockArchivar).toHaveBeenCalledWith(4, true);
    expect(screen.getByTestId('ficha-cliente-archivado')).toHaveTextContent(
      'Este cliente está archivado. No aparece en tu lista.',
    );
    expect(screen.getByTestId('ficha-cliente-recuperar')).toHaveTextContent('Recuperar cliente');
    expect(screen.queryByTestId('ficha-cliente-archivar')).toBeNull();
    expect(screen.getByTestId('ficha-cliente-deuda')).toHaveTextContent('Te debe');
    expect(onCambio).toHaveBeenCalledTimes(1);
  });

  it('(k) red caída al archivar: dice que no se pudo confirmar y el segundo intento sale', async () => {
    mockArchivar
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ status: 'ok', cliente: cliente({ archivadoEn: '2026-12-24' }) });
    const onCambio = await abrir();

    fireEvent.click(screen.getByTestId('ficha-cliente-archivar'));

    expect(await screen.findByTestId('ficha-cliente-archivar-error')).toHaveTextContent(
      'No pudimos confirmar el cambio. Probá de nuevo.',
    );
    expect(onCambio).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('ficha-cliente-archivar'));

    expect(await screen.findByTestId('ficha-cliente-recuperar')).toBeInTheDocument();
    expect(screen.queryByTestId('ficha-cliente-archivar-error')).toBeNull();
    expect(mockArchivar).toHaveBeenCalledTimes(2);
  });

  it('servidor que todavía no archiva: lo dice', async () => {
    mockArchivar.mockResolvedValue({ status: 'no_disponible' });
    await abrir();

    fireEvent.click(screen.getByTestId('ficha-cliente-archivar'));

    expect(await screen.findByTestId('ficha-cliente-archivar-error')).toHaveTextContent(
      'Todavía no se puede archivar clientes en tu copiloto.',
    );
  });

  it('archivar un cliente que ya no está: «no encontrado» y avisa', async () => {
    mockArchivar.mockResolvedValue({ status: 'no_encontrado' });
    const onCambio = await abrir();

    fireEvent.click(screen.getByTestId('ficha-cliente-archivar'));

    expect(await screen.findByTestId('ficha-cliente-no-encontrado')).toBeInTheDocument();
    expect(onCambio).toHaveBeenCalledTimes(1);
  });

  it('(l) cliente de otra cuenta: sin deuda, contacto ni archivar', async () => {
    mockObtener.mockResolvedValue({ status: 'no_encontrado' });
    render(<FichaCliente cliente={cliente({ telefono: '11 5555-0000' })} onCerrar={() => {}} />);

    expect(await screen.findByTestId('ficha-cliente-no-encontrado')).toHaveTextContent('No encontramos ese cliente.');
    expect(screen.queryByTestId('ficha-cliente-deuda')).toBeNull();
    expect(screen.queryByTestId('ficha-cliente-contacto')).toBeNull();
    expect(screen.queryByTestId('ficha-cliente-archivar')).toBeNull();
    expect(screen.queryByTestId('ficha-cliente-recuperar')).toBeNull();
  });

  it('(m) servidor de antes: ni deuda, ni cobros, ni archivar, y la ficha se ve', async () => {
    const viejo = cliente();
    delete viejo.archivadoEn;
    await abrir({ cliente: viejo, presupuestos: [], facturas: [] });

    expect(screen.getByTestId('ficha-facturas')).toBeInTheDocument();
    expect(screen.queryByTestId('ficha-cliente-deuda')).toBeNull();
    expect(screen.queryByTestId('ficha-cobros')).toBeNull();
    expect(screen.queryByTestId('ficha-cliente-archivar')).toBeNull();
    expect(screen.queryByTestId('ficha-cliente-recuperar')).toBeNull();
  });

  it('(n) sin teléfono y con mail: sólo «Mandar mail», con su enlace', async () => {
    await abrir(ficha({ cliente: cliente({ telefono: 'sin teléfono', email: 'a?b@c.com' }) }));

    expect(screen.queryByTestId('ficha-cliente-llamar')).toBeNull();
    const mail = screen.getByRole('link', { name: 'Escribirle un mail a Ana' });
    expect(mail).toHaveAttribute('data-testid', 'ficha-cliente-mail');
    expect(mail).toHaveAttribute('href', enlaceMail('a?b@c.com'));
  });

  it('el contacto se ve con los datos de la lista aunque la ficha falle', async () => {
    mockObtener.mockRejectedValue(new Error('500'));
    render(<FichaCliente cliente={cliente({ telefono: '+54 9 11 5555-0000' })} onCerrar={() => {}} />);

    await waitFor(() => expect(screen.getByTestId('ficha-cliente-error')).toBeInTheDocument());
    expect(screen.getByRole('link', { name: 'Llamar a Ana' })).toHaveAttribute('href', 'tel:+5491155550000');
  });
});

describe('FichaCliente — «Cargar más» del historial (E1.21b)', () => {
  let pedidos: string[];
  let contestar: (seccion: string) => { status: number; body: unknown };

  const renglon = (id: number) => ({ id, fecha: '2026-01-01', total: '10.00', detalle: `Viejo ${id}` });
  const bien = (seccion: string) => ({
    status: 200,
    body: { seccion, items: [renglon(seccion === 'facturas' ? 11 : 12)], cursor: null },
  });
  const conCursores = () =>
    ficha({
      deuda: '1250.50',
      facturas: [{ id: 1, fecha: '2026-09-01', total: '100.00', detalle: 'Factura C 1' }],
      hayMas: { presupuestos: false, facturas: true, cobros: true },
      cursores: { facturas: 'f1', cobros: 'c1' },
    });
  const tocar = async () => {
    await act(async () => { fireEvent.click(screen.getByTestId('ficha-historial-cargar-mas')); });
  };
  const ids = (seccion: string) =>
    Array.from(screen.getByTestId(seccion).querySelectorAll('[data-testid]'))
      .map((e) => e.getAttribute('data-testid'))
      .filter((t) => /-\d+$/.test(t!));

  beforeEach(() => {
    vi.clearAllMocks();
    pedidos = [];
    contestar = bien;
    configurarApi({
      http: {
        async enviar(p) {
          pedidos.push(p.path);
          const r = contestar(new URL(p.path, 'http://x').searchParams.get('seccion')!);
          return { ok: r.status < 300, status: r.status, json: async () => r.body };
        },
      },
      tokens: {
        leerToken: async () => null,
        guardarToken: async () => {},
        leerRefresh: async () => null,
        guardarRefresh: async () => {},
        limpiar: async () => {},
      },
    });
  });

  it('(k) un toque trae las dos secciones; el aviso y el botón se van, y la deuda no cambia', async () => {
    await abrir(conCursores());
    const deuda = screen.getByTestId('ficha-cliente-deuda').textContent;
    expect(screen.getByTestId('ficha-historial-hay-mas')).toBeInTheDocument();

    await tocar();

    expect(pedidos).toEqual([
      '/clientes/4/historial?seccion=facturas&cursor=f1',
      '/clientes/4/historial?seccion=cobros&cursor=c1',
    ]);
    expect(ids('ficha-facturas')).toEqual(['ficha-facturas-1', 'ficha-facturas-11']);
    expect(ids('ficha-cobros')).toEqual(['ficha-cobros-12']);
    expect(screen.queryByTestId('ficha-historial-hay-mas')).toBeNull();
    expect(screen.queryByTestId('ficha-historial-cargar-mas')).toBeNull();
    expect(screen.getByTestId('ficha-cliente-deuda').textContent).toBe(deuda);
  });

  it('(k) mientras queda algo siguen el aviso y el botón, y el toque siguiente pide sólo eso', async () => {
    contestar = (s) => ({
      status: 200,
      body: { items: [renglon(s === 'facturas' ? 11 : 12)], cursor: s === 'facturas' ? 'f2' : null },
    });
    await abrir(conCursores());
    await tocar();
    expect(screen.getByTestId('ficha-historial-hay-mas')).toBeInTheDocument();
    pedidos = [];

    await tocar();

    expect(pedidos).toEqual(['/clientes/4/historial?seccion=facturas&cursor=f2']);
  });

  it('(l) si falla una sección no aparece nada, sale el error, y el segundo toque trae todo sin repetir', async () => {
    contestar = (s) => (s === 'cobros' ? { status: 500, body: {} } : bien(s));
    await abrir(conCursores());

    await tocar();

    expect(ids('ficha-facturas')).toEqual(['ficha-facturas-1']);
    expect(ids('ficha-cobros')).toEqual([]);
    expect(screen.getByTestId('ficha-historial-cargar-mas-error')).toBeInTheDocument();

    contestar = bien;
    await tocar();

    expect(ids('ficha-facturas')).toEqual(['ficha-facturas-1', 'ficha-facturas-11']);
    expect(ids('ficha-cobros')).toEqual(['ficha-cobros-12']);
    expect(screen.queryByTestId('ficha-historial-cargar-mas-error')).toBeNull();
  });

  it('(m) servidor de antes (hay más y no hay cursores): el aviso, sin botón', async () => {
    await abrir(ficha({ hayMas: { presupuestos: false, facturas: true, cobros: false } }));

    expect(screen.getByTestId('ficha-historial-hay-mas')).toBeInTheDocument();
    expect(screen.queryByTestId('ficha-historial-cargar-mas')).toBeNull();
  });

  it('(n) otra cuenta: el historial contesta 404, sale el error y no se agrega nada', async () => {
    contestar = () => ({ status: 404, body: { detail: 'cliente no encontrado' } });
    await abrir(conCursores());

    await tocar();

    expect(screen.getByTestId('ficha-historial-cargar-mas-error')).toBeInTheDocument();
    expect(ids('ficha-facturas')).toEqual(['ficha-facturas-1']);
    expect(ids('ficha-cobros')).toEqual([]);
  });

  it('con el cursor roto relee la ficha sin volver a «cargando»; si la relectura falla, queda como estaba', async () => {
    contestar = () => ({ status: 400, body: { detail: 'cursor inválido' } });
    await abrir(conCursores());
    mockObtener.mockRejectedValueOnce(new Error('500'));

    await tocar();

    expect(mockObtener).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('ficha-cliente-cargando')).toBeNull();
    expect(screen.queryByTestId('ficha-cliente-error')).toBeNull();
    expect(ids('ficha-facturas')).toEqual(['ficha-facturas-1']);
  });
});
