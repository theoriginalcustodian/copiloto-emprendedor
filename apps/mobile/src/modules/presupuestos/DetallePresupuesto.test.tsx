/**
 * `DetallePresupuesto` — el desenlace del presupuesto: **ganado, perdido, o no sé**.
 *
 * Lo que se fija acá es que las **tres categorías no se mezclen**. Contar los no-marcados como
 * rechazos miente sobre la tasa de conversión, y una vez que el número miente el emprendedor deja de
 * mirar la pantalla para siempre.
 */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    obtenerPresupuesto: jest.fn(),
    facturarPresupuesto: jest.fn(),
    cambiarEstadoPresupuesto: jest.fn(),
  };
});

import { Linking } from 'react-native';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { cambiarEstadoPresupuesto, facturarPresupuesto, obtenerPresupuesto, type Presupuesto } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { DetallePresupuesto } from './DetallePresupuesto';

const obtenerMock = obtenerPresupuesto as jest.MockedFunction<typeof obtenerPresupuesto>;
const facturarMock = facturarPresupuesto as jest.MockedFunction<typeof facturarPresupuesto>;
const cambiarMock = cambiarEstadoPresupuesto as jest.MockedFunction<typeof cambiarEstadoPresupuesto>;

function presupuesto(over: Partial<Presupuesto> = {}): Presupuesto {
  return {
    id: 3,
    numero: 12,
    concepto: 'Pintura del local',
    fecha: '2026-07-20',
    total: '50000.00',
    items: [],
    receptor: { nombre: 'Panadería', docTipo: null, docNro: '', condicionIva: null, domicilio: '', contacto: '' },
    docLink: null,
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

async function montar(p: Presupuesto, onEstadoCambiado = jest.fn(), sugerenciaMandarPorMail?: { docLink: string } | null) {
  return render(
    <ThemeProvider>
      <DetallePresupuesto
        presupuesto={p}
        onCerrar={() => {}}
        onFacturar={() => {}}
        onCorregir={() => {}}
        onEstadoCambiado={onEstadoCambiado}
        sugerenciaMandarPorMail={sugerenciaMandarPorMail}
      />
    </ThemeProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  obtenerMock.mockResolvedValue({ status: 'no_disponible' });
  facturarMock.mockResolvedValue({ status: 'no_disponible' });
  cambiarMock.mockResolvedValue({ status: 'ok', presupuesto: presupuesto({ estado: 'desestimado' }) });
});

/** El servidor contesta el detalle: sin esta lectura «No me lo tomaron» no se ofrece. */
function leido(p: Presupuesto) {
  obtenerMock.mockResolvedValue({ status: 'ok', presupuesto: p });
  return p;
}

/** Abre la pregunta y confirma, después de la espera que habilita sus botones. */
async function confirmarDesestimado() {
  await fireEvent.press(await screen.findByTestId('detalle-presupuesto-desestimar'));
  await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-desestimar-si')).toBeEnabled());
  await fireEvent.press(screen.getByTestId('detalle-presupuesto-desestimar-si'));
}

describe('DetallePresupuesto — el estado', () => {
  it('el estado se ve SIEMPRE, incluso sin que nadie lo haya tocado', async () => {
    await montar(presupuesto({ estado: 'pendiente' }));

    await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-estado')).toBeTruthy());
    expect(screen.getByTestId('detalle-presupuesto-estado').props.children).toBe('Todavía sin respuesta');
  });

  it('🔴 «sin respuesta» es un MATIZ de pendiente, no una cuarta categoría', async () => {
    // Si se pintara como estado propio, la suma de las categorías dejaría de dar el total.
    await montar(presupuesto({ estado: 'pendiente', sinRespuesta: true }));

    await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-sin-respuesta')).toBeTruthy());
    // Y el estado SIGUE diciendo pendiente.
    expect(screen.getByTestId('detalle-presupuesto-estado').props.children).toBe('Todavía sin respuesta');
  });

  it('🔴 `estado` en null NO se pinta como pendiente', async () => {
    // "El backend no lo mandó" y "nadie contestó todavía" son cosas distintas, y sólo una es un hecho
    // sobre el negocio del emprendedor.
    await montar(presupuesto({ estado: null }));

    await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-estado-desconocido')).toBeTruthy());
    expect(screen.queryByTestId('detalle-presupuesto-estado')).toBeNull();
  });

  it('«No me lo tomaron» manda desestimado y avisa a la lista de atrás', async () => {
    const aviso = jest.fn();
    await montar(leido(presupuesto({ estado: 'pendiente' })), aviso);

    await confirmarDesestimado();

    await waitFor(() => expect(cambiarMock).toHaveBeenCalledWith(3, 'desestimado'));
    // Sin el aviso, cerrar el detalle dejaría el listado con el estado anterior — idéntico a que la
    // acción no hubiera surtido efecto, y el emprendedor la repite.
    await waitFor(() => expect(aviso).toHaveBeenCalled());
  });

  it('🔴 sobre uno ya desestimado no se ofrece volver a marcarlo', async () => {
    // El backend no acepta volver atrás: un botón que sólo puede fallar es peor que ninguno.
    await montar(presupuesto({ estado: 'desestimado' }));

    await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-estado')).toBeTruthy());
    expect(screen.queryByTestId('detalle-presupuesto-desestimar')).toBeNull();
  });

  it('🔴 no existe botón de «me lo aprobaron» — aprobado sale de Facturar', async () => {
    // Un estado que hay que acordarse de marcar envejece hasta que miente.
    await montar(presupuesto({ estado: 'pendiente' }));

    await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-estado')).toBeTruthy());
    expect(screen.queryByText(/me lo aprobaron|aprobar/i)).toBeNull();
  });

  it('la transición prohibida muestra la explicación del backend, no un genérico', async () => {
    cambiarMock.mockResolvedValue({ status: 'transicion_invalida', motivo: 'volver a pendiente borra información' });
    await montar(leido(presupuesto({ estado: 'aprobado' })));

    await confirmarDesestimado();

    await waitFor(() =>
      expect(screen.getByTestId('detalle-presupuesto-motivo-estado').props.children).toBe(
        'volver a pendiente borra información',
      ),
    );
  });

  it('🔴 facturar un desestimado NO dice «falta tu CUIT» ni deja el botón colgado', async () => {
    // El tercer 409. Antes caía en `falta_perfil_fiscal` (mandando a Ajustes por nada) y, sin la rama,
    // el botón se quedaba en «Preparando…» para siempre.
    facturarMock.mockResolvedValue({
      status: 'estado_incompatible',
      estado: 'desestimado',
      motivo: 'el presupuesto está desestimado: no se puede facturar sin revisarlo',
    });
    // Para la pantalla está pendiente; el servidor ya lo tiene desestimado y contesta 409.
    await montar(presupuesto({ estado: 'pendiente' }));
    await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-facturar')).toBeTruthy());

    fireEvent.press(screen.getByTestId('detalle-presupuesto-facturar'));

    await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-estado-incompatible')).toBeTruthy());
    expect(screen.queryByTestId('detalle-presupuesto-falta-perfil')).toBeNull();
  });
});

describe('DetallePresupuesto — «Mandalo por mail» (K-07)', () => {
  it('con la sugerencia y Doc: muestra el chip y abre el correo con el presupuesto escrito, sin el enlace del Doc', async () => {
    const abrir = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    await montar(
      presupuesto({ items: [{ orden: 1, descripcion: 'Cable', cantidad: '2.00', precioUnitario: '10.00', codigo: '' }], docLink: 'https://docs.google.com/d/1', receptor: { nombre: 'P', docTipo: null, docNro: '', condicionIva: null, domicilio: '', contacto: 'p@x.com' } }),
      jest.fn(),
      { docLink: 'https://docs.google.com/d/1' },
    );

    await fireEvent.press(screen.getByTestId('detalle-presupuesto-mandar-por-mail'));

    expect(abrir).toHaveBeenCalledTimes(1);
    const url = decodeURIComponent(abrir.mock.calls[0][0]);
    expect(url).toContain('mailto:p@x.com');
    expect(url).toContain('• Cable — 2 × $10');
    expect(url).not.toContain('docs.google.com');
    abrir.mockRestore();
  });

  it('sin sugerencia (presupuesto viejo / sin Doc) no aparece nada nuevo', async () => {
    await montar(presupuesto({ docLink: 'https://docs.google.com/d/1' }));
    expect(screen.queryByTestId('detalle-presupuesto-mandar-por-mail')).toBeNull();
    expect(screen.getByTestId('detalle-presupuesto-ver-doc')).toBeTruthy();
  });
});

describe('DetallePresupuesto — lo que se lee', () => {
  const items = [{ orden: 1, descripcion: 'Cable', cantidad: '11500.00', precioUnitario: '10.00', codigo: '' }];

  it('la cantidad se lee sin ceros de relleno, en el detalle y en la vista previa', async () => {
    await montar(presupuesto({ items }));
    expect(screen.getByTestId('detalle-presupuesto-item-1')).toHaveTextContent('11.500 ×', { exact: false });
    expect(screen.getByTestId('detalle-presupuesto-hoja')).toHaveTextContent('11.500', { exact: false });
    expect(screen.queryByText(/11500\.00/)).toBeNull();
  });

  it('el aviso de reemplazo no muestra el número interno de la base', async () => {
    await montar(presupuesto({ reemplazaA: 15 }));
    expect(screen.getByTestId('detalle-presupuesto-reemplaza-a')).toHaveTextContent('Reemplaza a un presupuesto anterior.');
  });
});

const ITEMS = [{ orden: 1, descripcion: 'Cable', cantidad: '2.00', precioUnitario: '10.00', codigo: '' }];
const boton = (nombre: string) => screen.queryByTestId(`detalle-presupuesto-${nombre}`);
const pendienteParaSiempre = () => obtenerMock.mockReturnValue(new Promise(() => {}));

describe('DetallePresupuesto — «No me lo tomaron» no contradice lo que ya pasó', () => {
  it('en uno facturado no se ofrece', async () => {
    await montar(leido(presupuesto({ facturado: true, estado: 'aprobado' })));
    await screen.findByTestId('detalle-presupuesto-facturado');
    expect(boton('desestimar')).toBeNull();
  });

  it('con un borrador sin emitir sí se ofrece', async () => {
    await montar(leido(presupuesto({ facturaId: 'f-1' })));
    await screen.findByTestId('detalle-presupuesto-desestimar');
    expect(boton('continuar-factura')).not.toBeNull();
  });

  it('con la lectura en vuelo no está', async () => {
    pendienteParaSiempre();
    await montar(presupuesto({ items: ITEMS }));
    expect(boton('desestimar')).toBeNull();
  });

  it('pregunta antes, y los botones no responden enseguida: un doble toque no manda nada', async () => {
    await montar(leido(presupuesto()));
    await fireEvent.press(await screen.findByTestId('detalle-presupuesto-desestimar'));

    expect(screen.getByTestId('detalle-presupuesto-desestimar-pregunta')).toHaveTextContent('No se puede volver atrás.', { exact: false });
    expect(boton('desestimar')).toBeNull();
    expect(boton('desestimar-si')).toBeDisabled();
    expect(boton('desestimar-no')).toBeDisabled();
    await fireEvent.press(boton('desestimar-si')!);
    expect(cambiarMock).not.toHaveBeenCalled();
  });

  it('«No» cierra la pregunta sin mandar nada', async () => {
    await montar(leido(presupuesto()));
    await fireEvent.press(await screen.findByTestId('detalle-presupuesto-desestimar'));
    await waitFor(() => expect(boton('desestimar-no')).toBeEnabled());
    await fireEvent.press(boton('desestimar-no')!);
    expect(boton('desestimar-pregunta')).toBeNull();
    expect(boton('desestimar')).not.toBeNull();
    expect(cambiarMock).not.toHaveBeenCalled();
  });

  it('confirmar dos veces manda un solo pedido y mientras marca no se puede facturar', async () => {
    cambiarMock.mockReturnValue(new Promise(() => {}));
    await montar(leido(presupuesto()));
    await confirmarDesestimado();
    await fireEvent.press(boton('desestimar-si')!);

    expect(cambiarMock).toHaveBeenCalledTimes(1);
    expect(boton('facturar')).toBeDisabled();
    expect(boton('desestimar-no')).toBeDisabled();
  });

  it('mientras se factura no se puede marcar', async () => {
    facturarMock.mockReturnValue(new Promise(() => {}));
    await montar(leido(presupuesto()));
    await fireEvent.press(await screen.findByTestId('detalle-presupuesto-desestimar'));
    await waitFor(() => expect(boton('desestimar-si')).toBeEnabled());
    await fireEvent.press(boton('facturar')!);
    expect(boton('desestimar-si')).toBeDisabled();
  });

  it('si llega que ya se facturó, la pregunta se cierra', async () => {
    facturarMock.mockResolvedValue({ status: 'ya_facturado', facturaId: 'f-1' });
    await montar(leido(presupuesto()));
    await fireEvent.press(await screen.findByTestId('detalle-presupuesto-desestimar'));
    await fireEvent.press(boton('facturar')!);
    await screen.findByTestId('detalle-presupuesto-ya-facturado');
    expect(boton('desestimar-pregunta')).toBeNull();
    expect(boton('desestimar')).toBeNull();
  });

  it('si falla, la pregunta queda abierta con el error, una sola vez', async () => {
    cambiarMock.mockRejectedValue(new TypeError('Network request failed'));
    await montar(leido(presupuesto()));
    await confirmarDesestimado();
    await screen.findByTestId('detalle-presupuesto-motivo-estado');
    expect(screen.getAllByText('No pudimos marcar el presupuesto. Probá de nuevo.')).toHaveLength(1);
    expect(boton('desestimar-si')).toBeEnabled();
  });

  it('una lectura que llega después de marcar no pisa el estado', async () => {
    let contestar!: (r: Awaited<ReturnType<typeof obtenerPresupuesto>>) => void;
    const uno = leido(presupuesto());
    const vista = (p: Presupuesto) => (
      <ThemeProvider>
        <DetallePresupuesto presupuesto={p} onCerrar={() => {}} onFacturar={() => {}} onCorregir={() => {}} />
      </ThemeProvider>
    );
    const { rerender } = await render(vista(uno));
    await screen.findByTestId('detalle-presupuesto-desestimar');
    obtenerMock.mockReturnValue(new Promise((ok) => { contestar = ok; }));
    await rerender(vista(presupuesto({ id: 4 })));

    await confirmarDesestimado();
    await waitFor(() => expect(screen.getByTestId('detalle-presupuesto-estado').props.children).toBe('No te lo tomaron'));
    await act(async () => contestar({ status: 'ok', presupuesto: presupuesto({ id: 4 }) }));

    expect(screen.getByTestId('detalle-presupuesto-estado').props.children).toBe('No te lo tomaron');
  });
});

describe('DetallePresupuesto — desestimado', () => {
  it('no ofrece facturar ni continuar la factura, y dice qué hacer', async () => {
    await montar(leido(presupuesto({ estado: 'desestimado', facturaId: 'f-1' })));
    await screen.findByTestId('detalle-presupuesto-hacer-nuevo');
    expect(boton('facturar')).toBeNull();
    expect(boton('continuar-factura')).toBeNull();
  });

  it('si además está facturado, no invita a hacer otro', async () => {
    await montar(leido(presupuesto({ estado: 'desestimado', facturado: true })));
    await screen.findByTestId('detalle-presupuesto-facturado');
    expect(boton('hacer-nuevo')).toBeNull();
  });
});

describe('DetallePresupuesto — sin el detalle no se manda ni se corrige', () => {
  it('cargando: sin ítems no se manda ni se corrige; facturar sigue', async () => {
    pendienteParaSiempre();
    await montar(presupuesto());
    expect(boton('corregir')).toBeDisabled();
    expect(boton('compartir')).toBeDisabled();
    expect(boton('facturar')).toBeEnabled();
    expect(boton('items-error')).toBeNull();
  });

  it('caído: lo dice, no dibuja la vista previa, y «Probar de nuevo» lo completa', async () => {
    obtenerMock.mockRejectedValueOnce(new TypeError('Network request failed'));
    await montar(presupuesto());
    await screen.findByTestId('detalle-presupuesto-items-error');
    expect(boton('corregir')).toBeDisabled();
    expect(boton('compartir')).toBeDisabled();
    expect(boton('hoja')).toBeNull();

    obtenerMock.mockResolvedValue({ status: 'ok', presupuesto: presupuesto({ items: ITEMS }) });
    await fireEvent.press(boton('items-error-reintentar')!);

    await screen.findByTestId('detalle-presupuesto-item-1');
    expect(boton('items-error')).toBeNull();
    expect(boton('corregir')).toBeEnabled();
    expect(boton('compartir')).toBeEnabled();
    expect(boton('hoja')).not.toBeNull();
  });

  it('caído con documento de Google: tampoco se manda, porque faltan los ítems', async () => {
    await montar(presupuesto({ docLink: 'https://docs.google.com/d/1' }), jest.fn(), { docLink: 'https://docs.google.com/d/1' });
    await screen.findByTestId('detalle-presupuesto-items-error');
    expect(boton('compartir')).toBeDisabled();
    expect(boton('mandar-por-mail')).toBeDisabled();
    expect(boton('corregir')).toBeDisabled();
  });

  it('no encontrado: lo dice y no ofrece reintentar', async () => {
    obtenerMock.mockResolvedValue({ status: 'no_encontrado' });
    await montar(presupuesto());
    await screen.findByTestId('detalle-presupuesto-no-encontrado');
    expect(boton('items-error-reintentar')).toBeNull();
    expect(boton('compartir')).toBeDisabled();
  });

  it('leído y sin ítems: no hay aviso ni nada apagado', async () => {
    await montar(leido(presupuesto()));
    await screen.findByTestId('detalle-presupuesto-desestimar');
    expect(boton('items-error')).toBeNull();
    expect(boton('corregir')).toBeEnabled();
    expect(boton('compartir')).toBeEnabled();
  });

  it('recién guardado, con ítems y la relectura caída: se puede mandar y corregir', async () => {
    obtenerMock.mockRejectedValue(new TypeError('Network request failed'));
    await montar(presupuesto({ items: ITEMS }));
    await waitFor(() => expect(obtenerMock).toHaveBeenCalled());
    expect(boton('items-error')).toBeNull();
    expect(boton('corregir')).toBeEnabled();
    expect(boton('compartir')).toBeEnabled();
    expect(boton('desestimar')).toBeNull();
  });
});

describe('DetallePresupuesto — «Continuar la factura» siempre pregunta al servidor (E1.137)', () => {
  async function conFacturaSinEmitir(onFacturar = jest.fn()) {
    const p = leido(presupuesto({ facturaId: 'presu-1', estado: 'aprobado' }));
    await render(
      <ThemeProvider>
        <DetallePresupuesto presupuesto={p} onCerrar={() => {}} onFacturar={onFacturar} onCorregir={() => {}} />
      </ThemeProvider>,
    );
    await fireEvent.press(await screen.findByTestId('detalle-presupuesto-continuar-factura'));
    return onFacturar;
  }

  // El servidor suele reabrir con el mismo id: igual hay que pedírsela, porque la guardada está cerrada.
  it.each(['presu-1', 'presu-1-r7'])('le pide la factura al servidor y abre la que devuelve (%s)', async (facturaId) => {
    facturarMock.mockResolvedValue({ status: 'ok', facturaId, borradorNuevo: true });
    const onFacturar = await conFacturaSinEmitir();
    await waitFor(() => expect(onFacturar.mock.calls).toEqual([[facturaId]]));
    expect(facturarMock.mock.calls).toEqual([[presupuesto().id]]);
  });

  it('si en realidad ya se había emitido, lo dice y saca el botón', async () => {
    facturarMock.mockResolvedValue({ status: 'ya_facturado', facturaId: 'presu-1' });
    const onFacturar = await conFacturaSinEmitir();
    expect(await screen.findByText(/ya se facturó/)).toBeTruthy();
    expect(boton('continuar-factura')).toBeNull();
    expect(onFacturar).not.toHaveBeenCalled();
  });

  it('mientras espera no se vuelve a tocar, y sin red se puede reintentar', async () => {
    let fallar: (e: Error) => void = () => {};
    facturarMock.mockReturnValue(new Promise((_, no) => { fallar = no; }));
    const onFacturar = await conFacturaSinEmitir();
    expect(screen.getByText('Preparando…')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('detalle-presupuesto-continuar-factura'));
    expect(facturarMock).toHaveBeenCalledTimes(1);
    await act(async () => fallar(new TypeError('Network request failed')));
    expect(await screen.findByText('Continuar la factura')).toBeTruthy();
    expect(onFacturar).not.toHaveBeenCalled();
    expect(screen.getByTestId('detalle-presupuesto-error')).toBeTruthy();
  });
});
