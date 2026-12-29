import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { obtenerPresupuesto, facturarPresupuesto, cambiarEstadoPresupuesto } = vi.hoisted(() => ({
  obtenerPresupuesto: vi.fn(),
  facturarPresupuesto: vi.fn(),
  cambiarEstadoPresupuesto: vi.fn(),
}));

vi.mock('@copiloto/core', async (orig) => ({
  ...(await orig<typeof import('@copiloto/core')>()),
  obtenerPresupuesto,
  facturarPresupuesto,
  cambiarEstadoPresupuesto,
}));

import { textoPresupuesto, type Presupuesto } from '@copiloto/core';

import { ACOMODAR_MS } from '../ingresos/TarjetaIngreso';
import { DetallePresupuesto } from './DetallePresupuesto';

function presupuesto(over: Partial<Presupuesto> = {}): Presupuesto {
  return {
    id: 3,
    numero: 12,
    concepto: 'Pintura del local',
    fecha: '2026-07-20',
    total: '50000.00',
    items: [],
    receptor: { nombre: 'Panadería', docTipo: null, docNro: '', condicionIva: null, domicilio: '', contacto: 'p@x.com' },
    docLink: 'https://docs.google.com/d/1',
    facturado: false,
    facturaId: null,
    reemplazaA: null,
    reemplazadoPor: null,
    estado: 'pendiente',
    estadoActualizadoEn: null,
    sinRespuesta: false,
    ...over,
  } as Presupuesto;
}

function montar(sugerencia?: { docLink: string } | null) {
  return render(
    <DetallePresupuesto
      presupuesto={presupuesto()}
      onCerrar={() => {}}
      onFacturar={() => {}}
      onCorregir={() => {}}
      sugerenciaMandarPorMail={sugerencia}
    />,
  );
}

// K-07: «Mandalo por mail» se ofrece sólo si el backend lo sugirió al guardar (hay Doc).
describe('DetallePresupuesto — «Mandalo por mail» (K-07)', () => {
  beforeEach(() => {
    obtenerPresupuesto.mockReset();
    obtenerPresupuesto.mockResolvedValue({ status: 'no_disponible' });
  });

  it('con la sugerencia: aparece el botón junto a «Ver en Google Docs»', async () => {
    montar({ docLink: 'https://docs.google.com/d/1' });
    await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-ver-doc')).toBeTruthy());
    expect(screen.getByTestId('detalle-presupuesto-mandar-por-mail')).toBeTruthy();
  });

  /** jsdom no navega: se cambia `location` para leer a dónde mandó el botón. */
  async function mandar(cantidadItems: number, copiar = vi.fn().mockResolvedValue(undefined)) {
    const destino = { href: '' };
    vi.stubGlobal('location', destino);
    vi.stubGlobal('navigator', { ...window.navigator, clipboard: { writeText: copiar } });
    const p = presupuesto({
      items: Array.from({ length: cantidadItems }, (_, i) => ({ orden: i + 1, descripcion: 'Cable', cantidad: '2.00', precioUnitario: '10.00', codigo: '' })),
    });
    try {
      render(<DetallePresupuesto presupuesto={p} onCerrar={() => {}} onFacturar={() => {}} onCorregir={() => {}} sugerenciaMandarPorMail={{ docLink: p.docLink! }} />);
      fireEvent.click(await screen.findByTestId('detalle-presupuesto-mandar-por-mail'));
      await act(async () => {});
    } finally {
      vi.unstubAllGlobals();
    }
    return { destino, copiar, p };
  }

  it('abre el correo con el presupuesto escrito, sin el enlace del documento', async () => {
    const { destino, copiar } = await mandar(1);
    const url = decodeURIComponent(destino.href);
    expect(url).toContain('mailto:p@x.com');
    expect(url).toContain('• Cable — 2 × $10');
    expect(url).not.toContain('docs.google.com');
    expect(copiar).not.toHaveBeenCalled();
  });

  it('largo: lo copia entero y lo dice, en vez de un clic que el navegador puede descartar', async () => {
    const { destino, copiar, p } = await mandar(60);
    expect(destino.href).toBe('');
    expect(copiar).toHaveBeenCalledWith(textoPresupuesto(p));
    expect(screen.getByRole('status')).toHaveTextContent('lo copiamos');
  });

  it('largo y sin permiso para copiar: no dice que lo copió', async () => {
    await mandar(60, vi.fn().mockRejectedValue(new Error('no')));
    expect(screen.getByRole('status')).toHaveTextContent('no pudimos copiarlo');
  });

  it('sin los ítems a la vista no se manda', async () => {
    montar({ docLink: 'https://docs.google.com/d/1' });
    expect(await screen.findByTestId('detalle-presupuesto-mandar-por-mail')).toBeDisabled();
  });

  it('sin la sugerencia: no aparece nada nuevo (compatibilidad visual)', async () => {
    montar();
    await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-ver-doc')).toBeTruthy());
    expect(screen.queryByTestId('detalle-presupuesto-mandar-por-mail')).toBeNull();
  });
});

describe('DetallePresupuesto — lo que se lee', () => {
  beforeEach(() => {
    obtenerPresupuesto.mockReset();
    obtenerPresupuesto.mockResolvedValue({ status: 'no_disponible' });
  });

  function montarCon(over: Partial<Presupuesto>) {
    render(<DetallePresupuesto presupuesto={presupuesto(over)} onCerrar={() => {}} onFacturar={() => {}} onCorregir={() => {}} />);
  }

  it('la cantidad de cada ítem se lee sin ceros de relleno', async () => {
    montarCon({ items: [{ orden: 1, descripcion: 'Horas', cantidad: '2.00', precioUnitario: '100.00', codigo: '' }] });
    const item = await screen.findByTestId('detalle-presupuesto-item-1');
    expect(item).toHaveTextContent('2 ×');
    expect(item).not.toHaveTextContent('2.00');
  });

  it('el aviso de reemplazo no muestra el número interno de la base', async () => {
    montarCon({ reemplazaA: 15, reemplazadoPor: 16 });
    expect((await screen.findByTestId('detalle-presupuesto-reemplaza-a')).textContent).toBe(
      'Reemplaza a un presupuesto anterior.',
    );
    expect(screen.getByTestId('detalle-presupuesto-reemplazado-por').textContent).toBe(
      'Este presupuesto fue reemplazado por otro más nuevo. Ya no es el vigente.',
    );
  });
});

const ITEMS = [{ orden: 1, descripcion: 'Cable', cantidad: '2.00', precioUnitario: '10.00', codigo: '' }];
const boton = (nombre: string) => screen.queryByTestId(`detalle-presupuesto-${nombre}`);

describe('DetallePresupuesto — lo que se ofrece según lo que ya pasó', () => {
  const vista = (p: Presupuesto, cambiado = vi.fn()) => (
    <DetallePresupuesto presupuesto={p} onCerrar={() => {}} onFacturar={() => {}} onCorregir={() => {}} onEstadoCambiado={cambiado} />
  );
  /** El servidor contesta el detalle: sin esta lectura «No me lo tomaron» no se ofrece. */
  const leido = (over: Partial<Presupuesto> = {}) => {
    const p = presupuesto(over);
    obtenerPresupuesto.mockResolvedValue({ status: 'ok', presupuesto: p });
    return p;
  };
  /** Abre la pregunta y espera a que sus botones respondan. */
  const abrirPregunta = async () => {
    fireEvent.click(await screen.findByTestId('detalle-presupuesto-desestimar'));
    await waitFor(() => expect(boton('desestimar-no')).toBeEnabled());
  };

  beforeEach(() => {
    vi.resetAllMocks();
    facturarPresupuesto.mockResolvedValue({ status: 'no_disponible' });
    cambiarEstadoPresupuesto.mockResolvedValue({ status: 'ok', presupuesto: presupuesto({ estado: 'desestimado' }) });
  });

  it('en uno facturado no se ofrece «No me lo tomaron»', async () => {
    render(vista(leido({ facturado: true, estado: 'aprobado' })));
    await waitFor(() => expect(boton('corregir')).toBeEnabled());
    expect(boton('desestimar')).toBeNull();
  });

  it('con un borrador sin emitir sí se ofrece', async () => {
    render(vista(leido({ facturaId: 'f-1' })));
    expect(await screen.findByTestId('detalle-presupuesto-desestimar')).toBeInTheDocument();
    expect(boton('continuar-factura')).not.toBeNull();
  });

  it('con la lectura en vuelo no está', () => {
    obtenerPresupuesto.mockReturnValue(new Promise(() => {}));
    render(vista(presupuesto({ items: ITEMS })));
    expect(boton('desestimar')).toBeNull();
  });

  it('pregunta antes: el doble clic no manda nada, y «No» la cierra', async () => {
    render(vista(leido()));
    const b = await screen.findByTestId('detalle-presupuesto-desestimar');
    fireEvent.click(b);
    expect(boton('desestimar-pregunta')).toHaveTextContent('¿Marcamos que no te lo tomaron? No se puede volver atrás.');
    // El segundo clic de un doble clic cae sobre «Sí, marcar», que todavía no responde.
    expect(boton('desestimar-si')).toBeDisabled();
    fireEvent.click(boton('desestimar-si')!);
    await waitFor(() => expect(boton('desestimar-no')).toBeEnabled());
    fireEvent.click(boton('desestimar-no')!);
    expect(boton('desestimar-pregunta')).toBeNull();
    expect(cambiarEstadoPresupuesto).not.toHaveBeenCalled();
  });

  it('«Sí, marcar» manda un solo pedido aunque se toque dos veces, y apaga facturar', async () => {
    cambiarEstadoPresupuesto.mockReturnValue(new Promise(() => {}));
    render(vista(leido()));
    await abrirPregunta();
    const si = boton('desestimar-si')!;
    fireEvent.click(si);
    fireEvent.click(si);
    expect(cambiarEstadoPresupuesto).toHaveBeenCalledTimes(1);
    expect(boton('facturar')).toBeDisabled();
    expect(boton('desestimar-no')).toBeDisabled();
  });

  it('mientras se factura no se puede marcar', async () => {
    facturarPresupuesto.mockReturnValue(new Promise(() => {}));
    render(vista(leido()));
    await abrirPregunta();
    fireEvent.click(boton('facturar')!);
    expect(boton('desestimar-si')).toBeDisabled();
  });

  it('si llega que ya se facturó, la pregunta se cierra', async () => {
    facturarPresupuesto.mockResolvedValue({ status: 'ya_facturado', facturaId: 'f-1' });
    render(vista(leido()));
    await abrirPregunta();
    fireEvent.click(boton('facturar')!);
    await screen.findByTestId('detalle-presupuesto-ya-facturado');
    expect(boton('desestimar-pregunta')).toBeNull();
    expect(boton('desestimar')).toBeNull();
  });

  it('si falla, la pregunta queda abierta con el motivo del servidor, una sola vez', async () => {
    cambiarEstadoPresupuesto.mockResolvedValue({ status: 'transicion_invalida', motivo: 'no se puede volver a pendiente' });
    render(vista(leido()));
    await abrirPregunta();
    fireEvent.click(boton('desestimar-si')!);
    expect(await screen.findByTestId('detalle-presupuesto-motivo-estado')).toHaveTextContent('no se puede volver a pendiente');
    expect(screen.getAllByText('no se puede volver a pendiente')).toHaveLength(1);
    expect(boton('desestimar-si')).toBeEnabled();
  });

  it('una lectura que llega después de marcar no pisa el estado', async () => {
    let contestar!: (r: unknown) => void;
    const { rerender } = render(vista(leido()));
    await screen.findByTestId('detalle-presupuesto-desestimar');
    obtenerPresupuesto.mockReturnValue(new Promise((ok) => { contestar = ok; }));
    rerender(vista(presupuesto({ id: 4 })));
    await abrirPregunta();
    fireEvent.click(boton('desestimar-si')!);
    await waitFor(() => expect(boton('estado')).toHaveTextContent('No te lo tomaron'));
    await act(async () => contestar({ status: 'ok', presupuesto: presupuesto({ id: 4 }) }));
    expect(boton('estado')).toHaveTextContent('No te lo tomaron');
  });

  it('desestimado: ni facturar ni continuar, y dice qué hacer', async () => {
    render(vista(leido({ estado: 'desestimado', facturaId: 'f-1' })));
    await screen.findByTestId('detalle-presupuesto-hacer-nuevo');
    expect(boton('facturar')).toBeNull();
    expect(boton('continuar-factura')).toBeNull();
  });

  it('desestimado y facturado: no invita a hacer otro', async () => {
    render(vista(leido({ estado: 'desestimado', facturado: true })));
    await waitFor(() => expect(boton('corregir')).toBeEnabled());
    expect(boton('hacer-nuevo')).toBeNull();
  });

  it('cargando sin ítems no se corrige; facturar sigue', () => {
    obtenerPresupuesto.mockReturnValue(new Promise(() => {}));
    render(vista(presupuesto()));
    expect(boton('corregir')).toBeDisabled();
    expect(boton('facturar')).toBeEnabled();
    expect(boton('items-error')).toBeNull();
  });

  it('caído lo dice, y «Probar de nuevo» lo completa', async () => {
    obtenerPresupuesto.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(vista(presupuesto()));
    await screen.findByTestId('detalle-presupuesto-items-error');
    expect(boton('corregir')).toBeDisabled();
    obtenerPresupuesto.mockResolvedValue({ status: 'ok', presupuesto: presupuesto({ items: ITEMS }) });
    fireEvent.click(boton('items-error-reintentar')!);
    await screen.findByTestId('detalle-presupuesto-item-1');
    expect(boton('items-error')).toBeNull();
    expect(boton('corregir')).toBeEnabled();
  });

  it('no encontrado: lo dice y no ofrece reintentar', async () => {
    obtenerPresupuesto.mockResolvedValue({ status: 'no_encontrado' });
    render(vista(presupuesto()));
    await screen.findByTestId('detalle-presupuesto-no-encontrado');
    expect(boton('items-error-reintentar')).toBeNull();
    expect(boton('corregir')).toBeDisabled();
  });

  it('leído y sin ítems: no hay aviso', async () => {
    render(vista(leido()));
    await screen.findByTestId('detalle-presupuesto-desestimar');
    expect(boton('items-error')).toBeNull();
    expect(boton('corregir')).toBeEnabled();
  });

  it('recién guardado, con ítems y la relectura caída: se puede corregir', async () => {
    obtenerPresupuesto.mockRejectedValue(new TypeError('Failed to fetch'));
    render(vista(presupuesto({ items: ITEMS })));
    await act(async () => {});
    expect(boton('items-error')).toBeNull();
    expect(boton('corregir')).toBeEnabled();
    expect(boton('desestimar')).toBeNull();
  });
});

describe('E1.114 · el segundo toque sobre «Sí, marcar»', () => {
  it('(d) marca una vez y no abre el formulario, ni durante el pedido ni recién llegado el ok', async () => {
    const p = presupuesto({ items: ITEMS });
    obtenerPresupuesto.mockResolvedValue({ status: 'ok', presupuesto: p });
    cambiarEstadoPresupuesto.mockReset();
    let contestar: () => void = () => {};
    cambiarEstadoPresupuesto.mockImplementation(
      () => new Promise((r) => { contestar = () => r({ status: 'ok', presupuesto: { ...p, estado: 'desestimado' } }); }),
    );
    const onCorregir = vi.fn();
    render(<DetallePresupuesto presupuesto={p} onCerrar={() => {}} onFacturar={() => {}} onCorregir={onCorregir} />);
    fireEvent.click(await screen.findByTestId('detalle-presupuesto-desestimar'));
    await waitFor(() => expect(boton('desestimar-si')).toBeEnabled(), { timeout: 2000 });

    vi.useFakeTimers();
    try {
      fireEvent.click(boton('desestimar-si')!);
      fireEvent.click(boton('corregir')!);
      await act(async () => { contestar(); });
      fireEvent.click(boton('corregir')!);
      await act(async () => { vi.advanceTimersByTime(ACOMODAR_MS - 1); });
      fireEvent.click(boton('corregir')!);
      expect(onCorregir).not.toHaveBeenCalled();
      await act(async () => { vi.advanceTimersByTime(1); });
      fireEvent.click(boton('corregir')!);
      expect(onCorregir).toHaveBeenCalledTimes(1);
      expect(cambiarEstadoPresupuesto).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('DetallePresupuesto — «Continuar la factura» siempre pregunta al servidor (E1.137)', () => {
  async function conFacturaSinEmitir() {
    facturarPresupuesto.mockClear();
    const p = presupuesto({ facturaId: 'presu-1', estado: 'aprobado' });
    obtenerPresupuesto.mockResolvedValue({ status: 'ok', presupuesto: p });
    const onFacturar = vi.fn();
    render(<DetallePresupuesto presupuesto={p} onCerrar={() => {}} onFacturar={onFacturar} onCorregir={() => {}} />);
    fireEvent.click(await screen.findByTestId('detalle-presupuesto-continuar-factura'));
    return onFacturar;
  }

  // El servidor suele reabrir con el mismo id: igual hay que pedírsela, porque la guardada está cerrada.
  it.each(['presu-1', 'presu-1-r7'])('le pide la factura al servidor y abre la que devuelve (%s)', async (facturaId) => {
    facturarPresupuesto.mockResolvedValue({ status: 'ok', facturaId, borradorNuevo: true });
    const onFacturar = await conFacturaSinEmitir();
    await waitFor(() => expect(onFacturar.mock.calls).toEqual([[facturaId]]));
    expect(facturarPresupuesto).toHaveBeenCalledTimes(1);
  });

  it('si en realidad ya se había emitido, lo dice y saca el botón', async () => {
    facturarPresupuesto.mockResolvedValue({ status: 'ya_facturado', facturaId: 'presu-1' });
    const onFacturar = await conFacturaSinEmitir();
    expect(await screen.findByTestId('detalle-presupuesto-ya-facturado')).toBeInTheDocument();
    expect(screen.queryByTestId('detalle-presupuesto-continuar-factura')).not.toBeInTheDocument();
    expect(onFacturar).not.toHaveBeenCalled();
  });

  it('mientras espera no se vuelve a tocar, y sin red se puede reintentar', async () => {
    let fallar: (e: Error) => void = () => {};
    facturarPresupuesto.mockReturnValue(new Promise((_, no) => { fallar = no; }));
    await conFacturaSinEmitir();
    const b = screen.getByTestId('detalle-presupuesto-continuar-factura');
    expect(b).toBeDisabled();
    expect(b).toHaveTextContent('Preparando…');
    fallar(new TypeError('Failed to fetch'));
    await waitFor(() => expect(b).toBeEnabled());
    expect(screen.getByTestId('detalle-presupuesto-error')).toBeInTheDocument();
    expect(b).toHaveTextContent('Continuar la factura');
  });
});
