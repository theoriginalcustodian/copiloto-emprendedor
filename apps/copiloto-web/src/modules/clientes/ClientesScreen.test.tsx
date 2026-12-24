import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Partial mock: sólo la red — mismo arnés que `TarjetaClientePropuesto.test.tsx`. */
vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return {
    ...original,
    dictarPorChat: vi.fn(),
    listarClientes: vi.fn(),
    obtenerCliente: vi.fn(),
    crearCliente: vi.fn(),
    archivarCliente: vi.fn(),
  };
});

import { archivarCliente, crearCliente, listarClientes, obtenerCliente, dictarPorChat, tomarPendiente, type Cliente } from '@copiloto/core';

import { ClientesScreen } from './ClientesScreen';

const mockListar = vi.mocked(listarClientes);
const mockObtener = vi.mocked(obtenerCliente);
const mockCrear = vi.mocked(crearCliente);
const mockArchivar = vi.mocked(archivarCliente);

function cliente(over: Partial<Cliente> = {}): Cliente {
  return {
    id: 42,
    nombre: 'Panadería La Esquina',
    docTipo: null,
    docNro: null,
    condicionIva: null,
    domicilio: null,
    email: null,
    telefono: null,
    notas: null,
    origen: 'derivado',
    creadoEn: '2026-08-01T00:00:00Z',
    ...over,
  };
}

describe('ClientesScreen — D14 (clienteIdInicial)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListar.mockResolvedValue({ status: 'ok', clientes: [], total: 0, agregadosEsteMes: 0 });
  });

  it('sin clienteIdInicial: no llama a obtenerCliente ni abre ninguna ficha', async () => {
    render(<ClientesScreen />);

    await waitFor(() => expect(screen.getByTestId('clientes-vacio')).toBeInTheDocument());
    expect(mockObtener).not.toHaveBeenCalled();
    expect(screen.queryByTestId('ficha-cliente')).not.toBeInTheDocument();
  });

  it('con clienteIdInicial: el id llega a la capa de datos (obtenerCliente) y abre la ficha correcta', async () => {
    mockObtener.mockResolvedValue({
      status: 'ok',
      ficha: { cliente: cliente({ id: 42, nombre: 'Panadería La Esquina' }), presupuestos: [], facturas: [] },
    });

    render(<ClientesScreen clienteIdInicial={42} />);

    // `FichaCliente` pide su propia ficha completa al montar (presupuestos/facturas) -- son DOS
    // llamadas legítimas a `obtenerCliente(42)`, no una regresión: `abrirDueno` (acá) resuelve el
    // `Cliente` para poder montar `<FichaCliente>`, que a su vez repite el fetch por su cuenta.
    await waitFor(() => expect(mockObtener).toHaveBeenCalledWith(42));
    expect(mockObtener.mock.calls.every(([id]) => id === 42)).toBe(true);
    expect(await screen.findByTestId('ficha-cliente')).toBeInTheDocument();
    expect(screen.getByTestId('ficha-cliente-nombre')).toHaveTextContent('Panadería La Esquina');
  });

  it('clienteIdInicial de OTRO cliente abre la ficha de ESE id, no una fija', async () => {
    mockObtener.mockResolvedValue({
      status: 'ok',
      ficha: { cliente: cliente({ id: 7, nombre: 'Kiosco Norte' }), presupuestos: [], facturas: [] },
    });

    render(<ClientesScreen clienteIdInicial={7} />);

    await waitFor(() => expect(mockObtener).toHaveBeenCalledWith(7));
    expect(screen.getByTestId('ficha-cliente-nombre')).toHaveTextContent('Kiosco Norte');
  });
});

describe('ClientesScreen — BL-J6 (chip de cartera independiente de la paginación)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('el chip sale del agregado del backend, no de contar la página (cartera paginada)', async () => {
    mockListar.mockResolvedValue({
      status: 'ok',
      clientes: [cliente({ origen: 'manual' })],
      total: 42,
      agregadosEsteMes: 5,
    });

    render(<ClientesScreen />);

    expect(await screen.findByTestId('clientes-resumen-chip')).toHaveTextContent('5 se agregaron solos este mes');
    expect(screen.getByTestId('clientes-resumen-cifra')).toHaveTextContent('42');
  });

  it('sin agregado del backend (null) no hay chip — nunca «0 se agregaron»', async () => {
    mockListar.mockResolvedValue({ status: 'ok', clientes: [cliente()], total: 1, agregadosEsteMes: null });

    render(<ClientesScreen />);

    expect(await screen.findByTestId('clientes-resumen-cifra')).toBeInTheDocument();
    expect(screen.queryByTestId('clientes-resumen-chip')).not.toBeInTheDocument();
  });
});

describe('ClientesScreen — SM-P19 mitad A (dock del pie: el dictado prellena la función, sin chat)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tomarPendiente();
    mockListar.mockResolvedValue({ status: 'ok', clientes: [cliente()], total: 1, agregadosEsteMes: 1 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('escribir en el dock prellena el alta EN la función (dictado) — sin chat, sin onAbrirChat, sin guardar nada', async () => {
    vi.mocked(dictarPorChat).mockResolvedValue({ status: 'ok', resultado: { destino: 'cliente', propuesta: { nombre: 'Panadería La Esquina' } } } as never);
    render(<ClientesScreen />);
    await screen.findByTestId('clientes-nuevo');

    const campo = screen.getByPlaceholderText('Contale un cliente al copiloto…');
    fireEvent.change(campo, { target: { value: 'Panadería La Esquina' } });
    fireEvent.keyDown(campo, { key: 'Enter' });

    expect(await screen.findByTestId('cliente-nombre')).toHaveValue('Panadería La Esquina');
    expect(dictarPorChat).toHaveBeenCalledWith(expect.objectContaining({ destino: 'cliente', texto: 'Panadería La Esquina' }), expect.anything());
    expect(tomarPendiente()).toBeFalsy();
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('el dictado NO depende del chat: sin onAbrirChat (chat sin hidratar) el dock está montado y no aparece CHAT_NO_LISTO', async () => {
    render(<ClientesScreen />);
    await screen.findByTestId('clientes-nuevo');

    expect(screen.getByTestId('dock-funcion')).toBeInTheDocument();
    expect(screen.queryByText(/chat todavía no está listo/i)).not.toBeInTheDocument();
  });

  it('dictado sin card (respuesta sin sentido): avisa en el dock y NO abre un alta vacía', async () => {
    vi.mocked(dictarPorChat).mockResolvedValue({ status: 'sin_propuesta', motivo: 'respuesta_sin_card' } as never);
    render(<ClientesScreen />);
    await screen.findByTestId('clientes-nuevo');

    const campo = screen.getByPlaceholderText('Contale un cliente al copiloto…');
    fireEvent.change(campo, { target: { value: 'mmm' } });
    fireEvent.keyDown(campo, { key: 'Enter' });

    expect(await screen.findByText(/No alcancé a armar/)).toBeInTheDocument();
    expect(screen.queryByTestId('cliente-nombre')).not.toBeInTheDocument();
  });
  it('el campo del dock se puede escribir: no está deshabilitado y tocarlo NO redirige', async () => {
    const onAbrirChat = vi.fn();
    render(<ClientesScreen onAbrirChat={onAbrirChat} />);
    await screen.findByTestId('clientes-nuevo');

    const campo = screen.getByPlaceholderText('Contale un cliente al copiloto…');
    expect(campo).not.toBeDisabled();
    fireEvent.focus(campo);
    fireEvent.click(campo);

    expect(onAbrirChat).not.toHaveBeenCalled();
  });

  it('«Nuevo cliente» sigue abriendo el alta EN BLANCO — el dock no le pisa el flujo manual', async () => {
    render(<ClientesScreen onAbrirChat={vi.fn()} />);
    await screen.findByTestId('clientes-nuevo');

    fireEvent.click(screen.getByTestId('clientes-nuevo'));

    expect(await screen.findByTestId('cliente-nombre')).toHaveValue('');
  });
});
describe('ClientesScreen — vista de archivados', () => {
  type Lista = Awaited<ReturnType<typeof listarClientes>>;

  const lista = (clientes: Cliente[], total = clientes.length): Lista => ({
    status: 'ok',
    clientes,
    total,
    agregadosEsteMes: null,
  });
  const ana = (archivadoEn: string | null = null) => cliente({ id: 4, nombre: 'Ana', archivadoEn });
  const fichaDe = (c: Cliente) => ({ status: 'ok' as const, ficha: { cliente: c, presupuestos: [], facturas: [] } });

  /** Cinco en la cartera (Ana es la que se ve) y uno archivado. */
  function servidor() {
    let recuperado = false;
    mockListar.mockImplementation(async (p = {}) =>
      p.archivados === true
        ? lista(recuperado ? [] : [cliente({ id: 8, nombre: 'Vieja', archivadoEn: '2026-12-01' })])
        : lista([ana()], 5),
    );
    return { recuperar: () => { recuperado = true; } };
  }

  beforeEach(() => vi.clearAllMocks());

  it('en archivados no hay resumen ni alta, y la vista vacía lo dice', async () => {
    mockListar.mockImplementation(async (p = {}) => (p.archivados === true ? lista([]) : lista([ana()])));
    render(<ClientesScreen />);

    fireEvent.click(await screen.findByTestId('clientes-ver-archivados'));

    expect(await screen.findByTestId('clientes-vacio')).toHaveTextContent('No tenés clientes archivados.');
    expect(screen.getByText('Archivados')).toBeInTheDocument();
    expect(screen.queryByTestId('clientes-resumen')).toBeNull();
    expect(screen.queryByTestId('clientes-nuevo')).toBeNull();
    expect(screen.getByTestId('clientes-ver-archivados')).toHaveTextContent('Ver tu cartera');
  });

  it('(o) mirar y buscar en archivados no cambia el tamaño de la cartera', async () => {
    servidor();
    render(<ClientesScreen />);
    fireEvent.click(await screen.findByText('Ver archivados'));
    await screen.findByText('Vieja');
    expect(mockListar).toHaveBeenLastCalledWith({ archivados: true });

    fireEvent.change(screen.getByTestId('clientes-buscar'), { target: { value: 'ana' } });
    await waitFor(() => expect(mockListar).toHaveBeenLastCalledWith({ q: 'ana', archivados: true }));
    fireEvent.click(await screen.findByText('Ver tu cartera'));

    expect(await screen.findByTestId('clientes-resumen-cifra')).toHaveTextContent('5');
    expect(mockListar).toHaveBeenLastCalledWith({ q: 'ana' });
    expect(screen.getByTestId('clientes-buscar')).toHaveValue('ana');
  });

  it('(p) recuperar desde la ficha relee los archivados y ese cliente ya no está', async () => {
    const srv = servidor();
    const vieja = cliente({ id: 8, nombre: 'Vieja', archivadoEn: '2026-12-01' });
    mockObtener.mockResolvedValue(fichaDe(vieja));
    mockArchivar.mockImplementation(async () => {
      srv.recuperar();
      return { status: 'ok', cliente: { ...vieja, archivadoEn: null } };
    });
    render(<ClientesScreen />);
    fireEvent.click(await screen.findByText('Ver archivados'));
    fireEvent.click(await screen.findByText('Vieja'));

    fireEvent.click(await screen.findByTestId('ficha-cliente-recuperar'));

    expect(await screen.findByTestId('clientes-vacio')).toHaveTextContent('No tenés clientes archivados.');
    expect(mockArchivar).toHaveBeenCalledWith(8, false);
  });

  it('(q) una relectura vieja que contesta tarde no pisa la vista nueva', async () => {
    servidor();
    mockObtener.mockResolvedValue(fichaDe(ana()));
    mockArchivar.mockResolvedValue({ status: 'ok', cliente: ana('2026-12-24') });
    render(<ClientesScreen />);
    fireEvent.click(await screen.findByText('Ana'));
    let contestar!: (v: Lista) => void;
    mockListar.mockImplementationOnce(() => new Promise((r) => { contestar = r; }));
    fireEvent.click(await screen.findByTestId('ficha-cliente-archivar'));
    await waitFor(() => expect(mockListar).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByTestId('ficha-cliente-cerrar'));
    fireEvent.click(screen.getByTestId('clientes-ver-archivados'));
    await screen.findByText('Vieja');
    await act(async () => contestar(lista([ana()], 5)));

    expect(screen.getByText('Vieja')).toBeInTheDocument();
    expect(screen.queryByText('Ana')).toBeNull();
  });

  it('(s) si la vista cambió antes de que conteste el archivado, relee la nueva', async () => {
    servidor();
    mockObtener.mockResolvedValue(fichaDe(ana()));
    let contestar!: (v: Awaited<ReturnType<typeof archivarCliente>>) => void;
    mockArchivar.mockImplementation(() => new Promise((r) => { contestar = r; }));
    render(<ClientesScreen />);
    fireEvent.click(await screen.findByText('Ana'));
    fireEvent.click(await screen.findByTestId('ficha-cliente-archivar'));
    fireEvent.click(screen.getByTestId('ficha-cliente-cerrar'));
    fireEvent.click(screen.getByTestId('clientes-ver-archivados'));
    await screen.findByText('Vieja');
    const antes = mockListar.mock.calls.length;

    await act(async () => contestar({ status: 'ok', cliente: ana('2026-12-24') }));

    expect(mockListar).toHaveBeenCalledTimes(antes + 1);
    expect(mockListar).toHaveBeenLastCalledWith({ archivados: true });
    expect(screen.getByText('Vieja')).toBeInTheDocument();
  });

  it('(r) 409 con dueño archivado: lo dice y «Abrir ese cliente» abre su ficha', async () => {
    mockListar.mockResolvedValue(lista([]));
    mockCrear.mockResolvedValue({ status: 'duplicado', duplicado: { por: 'documento', dueno: ana('2026-12-01') } });
    mockObtener.mockResolvedValue(fichaDe(ana('2026-12-01')));
    render(<ClientesScreen />);
    fireEvent.click(await screen.findByTestId('clientes-nuevo'));
    fireEvent.change(screen.getByTestId('cliente-nombre'), { target: { value: 'Ana' } });
    fireEvent.click(screen.getByTestId('cliente-guardar'));

    expect(await screen.findByTestId('clientes-duplicado')).toHaveTextContent(
      'Ese documento ya es de Ana, que está archivado.',
    );
    fireEvent.click(screen.getByTestId('clientes-duplicado-abrir'));

    expect(await screen.findByTestId('ficha-cliente-recuperar')).toBeInTheDocument();
  });

  it('homónimo archivado: el formulario lo dice', async () => {
    mockListar.mockResolvedValue(lista([]));
    mockCrear.mockResolvedValue({ status: 'duplicado', duplicado: { por: 'nombre', dueno: ana('2026-12-01') } });
    render(<ClientesScreen />);
    fireEvent.click(await screen.findByTestId('clientes-nuevo'));
    fireEvent.change(screen.getByTestId('cliente-nombre'), { target: { value: 'Ana' } });
    fireEvent.click(screen.getByTestId('cliente-guardar'));

    expect(await screen.findByTestId('cliente-homonimo-texto')).toHaveTextContent(
      'Ya tenés un cliente que se llama Ana, que está archivado.',
    );
  });
});
