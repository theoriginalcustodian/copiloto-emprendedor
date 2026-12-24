import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert, Linking } from 'react-native';

/** Partial mock: sólo la red. Los textos y las reglas de deuda, contacto e importes son los reales. */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, obtenerCliente: jest.fn(), archivarCliente: jest.fn() };
});

import { ApiError, archivarCliente, enlaceMail, obtenerCliente, type Cliente, type FichaCliente as Ficha, configurarApi } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { FichaCliente } from './FichaCliente';

const mockObtener = obtenerCliente as jest.MockedFunction<typeof obtenerCliente>;
const mockArchivar = archivarCliente as jest.MockedFunction<typeof archivarCliente>;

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

async function montar(delListado: Cliente, onCambio = jest.fn()) {
  await render(
    <ThemeProvider>
      <FichaCliente cliente={delListado} onCerrar={() => {}} onCambio={onCambio} />
    </ThemeProvider>,
  );
  return onCambio;
}

async function abrir(f: Ficha = ficha()) {
  mockObtener.mockResolvedValue({ status: 'ok', ficha: f });
  const onCambio = await montar(f.cliente);
  await screen.findByTestId('ficha-historial');
  return onCambio;
}

async function tocar(testID: string) {
  await fireEvent.press(screen.getByTestId(testID));
}

describe('FichaCliente — deuda, historial, archivo y contacto', () => {
  beforeEach(() => jest.clearAllMocks());

  it('(g) sin documento pide el documento y nunca muestra un cero', async () => {
    await abrir(ficha({ deuda: null }));

    expect(screen.getByTestId('ficha-cliente-deuda')).toHaveTextContent(
      'Cargale el CUIT o el DNI para saber cuánto te debe.',
    );
    expect(screen.queryByText(/\$\s*0/)).toBeNull();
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

    expect(screen.getByTestId('ficha-facturas-1')).not.toHaveTextContent(/-\$/);
    expect(screen.getByTestId('ficha-facturas-2')).toHaveTextContent(/-\$\s*40/);
    expect(screen.getByTestId('ficha-cobros-9')).toHaveTextContent(/Cobro/);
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
    const boton = screen.getByTestId('ficha-cliente-archivar');

    // Los dos toques dentro del mismo `act`: sin render entre medio, sólo el `ref` puede cortar el segundo.
    await act(async () => {
      await fireEvent.press(boton);
      await fireEvent.press(boton);
    });
    await act(async () => contestar({ status: 'ok', cliente: cliente({ archivadoEn: '2026-12-24' }) }));

    expect(mockArchivar).toHaveBeenCalledTimes(1);
    expect(mockArchivar).toHaveBeenCalledWith(4, true);
    expect(screen.getByTestId('ficha-cliente-archivado')).toHaveTextContent(
      'Este cliente está archivado. No aparece en tu lista.',
    );
    expect(screen.getByTestId('ficha-cliente-recuperar')).toHaveTextContent('Recuperar cliente');
    expect(screen.queryByTestId('ficha-cliente-archivar')).toBeNull();
    expect(screen.getByTestId('ficha-cliente-deuda')).toHaveTextContent(/Te debe/);
    expect(onCambio).toHaveBeenCalledTimes(1);
  });

  it('(k) red caída al archivar: dice que no se pudo confirmar y el segundo intento sale', async () => {
    mockArchivar
      .mockRejectedValueOnce(new TypeError('Network request failed'))
      .mockResolvedValueOnce({ status: 'ok', cliente: cliente({ archivadoEn: '2026-12-24' }) });
    const onCambio = await abrir();

    await tocar('ficha-cliente-archivar');

    expect(screen.getByTestId('ficha-cliente-archivar-error')).toHaveTextContent(
      'No pudimos confirmar el cambio. Probá de nuevo.',
    );
    expect(onCambio).not.toHaveBeenCalled();

    await tocar('ficha-cliente-archivar');

    expect(screen.getByTestId('ficha-cliente-recuperar')).toBeTruthy();
    expect(screen.queryByTestId('ficha-cliente-archivar-error')).toBeNull();
    expect(mockArchivar).toHaveBeenCalledTimes(2);
  });

  it('servidor que todavía no archiva: lo dice', async () => {
    mockArchivar.mockResolvedValue({ status: 'no_disponible' });
    await abrir();

    await tocar('ficha-cliente-archivar');

    expect(screen.getByTestId('ficha-cliente-archivar-error')).toHaveTextContent(
      'Todavía no se puede archivar clientes en tu copiloto.',
    );
  });

  it('archivar un cliente que ya no está: «no encontrado» y avisa', async () => {
    mockArchivar.mockResolvedValue({ status: 'no_encontrado' });
    const onCambio = await abrir();

    await tocar('ficha-cliente-archivar');

    expect(screen.getByTestId('ficha-cliente-no-encontrado')).toBeTruthy();
    expect(onCambio).toHaveBeenCalledTimes(1);
  });

  it('(l) cliente de otra cuenta: sin deuda, contacto ni archivar', async () => {
    mockObtener.mockResolvedValue({ status: 'no_encontrado' });
    await montar(cliente({ telefono: '11 5555-0000' }));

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

    expect(screen.getByTestId('ficha-historial-vacio')).toBeTruthy();
    expect(screen.queryByTestId('ficha-cliente-deuda')).toBeNull();
    expect(screen.queryByTestId('ficha-cliente-archivar')).toBeNull();
    expect(screen.queryByTestId('ficha-cliente-recuperar')).toBeNull();
  });

  it('(n) sin teléfono y con mail: sólo «Mandar mail», y abre su enlace', async () => {
    const abrirUrl = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    await abrir(ficha({ cliente: cliente({ telefono: 'sin teléfono', email: 'a?b@c.com' }) }));

    expect(screen.queryByTestId('ficha-cliente-llamar')).toBeNull();
    await tocar('ficha-cliente-mail');
    expect(abrirUrl).toHaveBeenCalledWith(enlaceMail('a?b@c.com'));
    abrirUrl.mockRestore();
  });

  it('el contacto se ve con los datos de la lista aunque la ficha falle', async () => {
    mockObtener.mockRejectedValue(new Error('500'));
    await montar(cliente({ telefono: '+54 9 11 5555-0000' }));

    await waitFor(() => expect(screen.getByTestId('ficha-cliente-error')).toBeTruthy());
    expect(screen.getByTestId('ficha-cliente-llamar')).toBeTruthy();
  });
});

describe('FichaCliente — «Cargar más» del historial (E1.21b)', () => {
  const op = (id: number, fecha: string) => ({ id, fecha, total: '100.00', detalle: `m${id}` });
  const pedidos: string[] = [];
  let rotas: string[] = [];

  beforeEach(() => {
    jest.clearAllMocks();
    pedidos.length = 0;
    rotas = [];
    configurarApi({
      tokens: { leerToken: async () => 't', guardarToken: async () => {}, leerRefresh: async () => null, guardarRefresh: async () => {}, limpiar: async () => {} },
      http: {
        async enviar(p) {
          pedidos.push(p.path);
          const seccion = p.path.includes('seccion=facturas') ? 'facturas' : 'cobros';
          if (rotas.includes(seccion)) return { ok: false, status: 500, json: async () => ({ detail: 'x' }) };
          const items = seccion === 'facturas' ? [op(20, '2026-01-10')] : [op(30, '2026-02-10')];
          return { ok: true, status: 200, json: async () => ({ seccion, items, cursor: null }) };
        },
      },
    });
  });

  const conCursores = () =>
    ficha({
      deuda: '500.00',
      facturas: [op(2, '2026-03-01')],
      cobros: [op(3, '2026-01-01')],
      cursores: { facturas: 'f1', cobros: 'c1' },
      // El servidor manda las dos cosas: el aviso tiene que irse igual cuando ya no quedan cursores.
      hayMas: { presupuestos: false, facturas: true, cobros: true },
    });
  const renglones = () =>
    screen.queryAllByTestId(/^ficha-(facturas|cobros)-\d+$/).map((n) => String(n.props.testID).split('-').pop());
  const tocarMas = async () => {
    await act(async () => {
      fireEvent.press(screen.getByTestId('ficha-historial-cargar-mas'));
    });
  };

  it('(k) un toque trae las dos, intercaladas por fecha; aviso y botón se van; la deuda no cambia', async () => {
    await abrir(conCursores());
    expect(screen.getByTestId('ficha-historial-hay-mas')).toBeTruthy();
    const deuda = String(screen.getByTestId('ficha-cliente-deuda').props.children);
    expect(deuda).toContain('500');

    await tocarMas();

    expect(renglones()).toEqual(['2', '30', '20', '3']);
    expect(screen.queryByTestId('ficha-historial-hay-mas')).toBeNull();
    expect(screen.queryByTestId('ficha-historial-cargar-mas')).toBeNull();
    expect(String(screen.getByTestId('ficha-cliente-deuda').props.children)).toBe(deuda);
  });

  it('(l)(n) si una sección falla no entra nada; el segundo toque trae todo sin repetir', async () => {
    rotas = ['cobros'];
    await abrir(conCursores());

    await tocarMas();
    expect(renglones()).toEqual(['2', '3']);
    expect(screen.getByTestId('ficha-historial-cargar-mas-error')).toBeTruthy();

    rotas = [];
    await tocarMas();
    expect(renglones()).toEqual(['2', '30', '20', '3']);
  });

  it('(m) un servidor de antes: aviso sin botón', async () => {
    await abrir(ficha({ hayMas: { presupuestos: false, facturas: true, cobros: false } }));

    expect(screen.getByTestId('ficha-historial-hay-mas')).toBeTruthy();
    expect(screen.queryByTestId('ficha-historial-cargar-mas')).toBeNull();
  });
});

describe('E1.33b · ficha: reintentar y contacto', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['no_disponible', () => mockObtener.mockResolvedValueOnce({ status: 'no_disponible' }), 'ficha-cliente-no-disponible'],
    ['un 500', () => mockObtener.mockRejectedValueOnce(new ApiError(500, 'x')), 'ficha-cliente-error'],
  ])('(a) %s: se ve el aviso y reintentar trae la ficha', async (_caso, fallar, testID) => {
    fallar();
    mockObtener.mockResolvedValue({ status: 'ok', ficha: ficha() });
    await montar(cliente());

    expect(await screen.findByTestId(testID)).toHaveTextContent('No pudimos cargar la ficha.');
    await tocar(`${testID}-reintentar`);

    expect(await screen.findByTestId('ficha-historial')).toBeTruthy();
    expect(screen.queryByTestId(testID)).toBeNull();
    expect(mockObtener).toHaveBeenCalledTimes(2);
  });

  const contacto = cliente({ telefono: '11 5555-4444', email: 'ana@example.com' });

  it.each([
    ['ficha-cliente-llamar', 'No se pudo abrir el teléfono', '11 5555-4444'],
    ['ficha-cliente-mail', 'No se pudo abrir el correo', 'ana@example.com'],
  ])('(i) %s sin app: se avisa con el dato', async (testID, titulo, dato) => {
    const alerta = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('sin app'));
    await abrir(ficha({ cliente: contacto }));

    await tocar(testID);

    await waitFor(() => expect(alerta).toHaveBeenCalledWith(titulo, expect.stringContaining(dato)));
  });

  it('(j) si abre, no hay aviso', async () => {
    const alerta = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const abrirUrl = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    await abrir(ficha({ cliente: contacto }));

    await tocar('ficha-cliente-llamar');
    await tocar('ficha-cliente-mail');

    expect(abrirUrl).toHaveBeenCalledTimes(2);
    expect(alerta).not.toHaveBeenCalled();
  });
});
