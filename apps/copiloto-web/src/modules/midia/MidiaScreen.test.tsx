import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `MidiaScreen` — mismo arnés que `PantallaMiDia.test.tsx` (mobile): `@copiloto/core` mockeado,
 * foco en el WIRING (tap/click → mutación → relectura) y en el panel de calendario nuevo (CAL1 §3),
 * que tiene que convivir con el Kanban sin pisarle el estado.
 */
vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return {
    ...original,
    leerTablero: vi.fn(),
    cambiarEstadoTarjetaMiDia: vi.fn(),
    borrarTarjetaMiDia: vi.fn(),
    crearTarjetaMiDia: vi.fn(),
    leerCalendario: vi.fn(),
    leerPortada: vi.fn(),
    leerAgenda: vi.fn(),
    listarCatalogo: vi.fn(),
  };
});

import {
  ApiError,
  CLAVE_DIAS_CALMA,
  borrarTarjetaMiDia,
  cambiarEstadoTarjetaMiDia,
  crearTarjetaMiDia,
  fechaDeHoyMidia,
  KEY_GOOGLE_CALENDAR,
  leerAgenda,
  leerCalendario,
  leerPortada,
  leerTablero,
  listarCatalogo,
} from '@copiloto/core';

import { MidiaScreen } from './MidiaScreen';
import { ACOMODAR_MS } from '../ingresos/TarjetaIngreso';
import midiaScreenSource from './MidiaScreen.tsx?raw';

const leerMock = vi.mocked(leerTablero);
const cambiarEstadoMock = vi.mocked(cambiarEstadoTarjetaMiDia);
const borrarMock = vi.mocked(borrarTarjetaMiDia);
const crearMock = vi.mocked(crearTarjetaMiDia);
const leerCalendarioMock = vi.mocked(leerCalendario);
const leerPortadaMock = vi.mocked(leerPortada);
const listarCatalogoMock = vi.mocked(listarCatalogo);

const TABLERO = {
  solapas: [
    {
      id: 'para_hoy' as const,
      titulo: 'Para hoy',
      tarjetas: [
        {
          id: 't1',
          texto: 'El trabajo de la panadería te dejó $8.000 en contra.',
          regla: 'trabajo_con_margen_negativo',
          entidadTipo: 'trabajo',
          entidadId: 'trab-1',
          estado: 'pendiente',
          cliente: 'Panadería del barrio',
          categoria: null,
          criticidad: 'pronto',
          verbo: 'Revisar el trabajo',
        },
      ],
    },
    { id: 'haciendo' as const, titulo: 'Haciendo', tarjetas: [] },
    { id: 'hecha' as const, titulo: 'Hechas', tarjetas: [] },
  ],
};

beforeEach(() => {
  leerMock.mockReset().mockResolvedValue({ status: 'ok', tablero: TABLERO });
  cambiarEstadoMock.mockReset().mockResolvedValue({ status: 'ok', tarjeta: TABLERO.solapas[0].tarjetas[0] });
  borrarMock.mockReset().mockResolvedValue({ status: 'ok' });
  crearMock.mockReset().mockResolvedValue({ status: 'ok', tarjeta: TABLERO.solapas[0].tarjetas[0] });
  leerCalendarioMock.mockReset().mockResolvedValue({ status: 'ok', calendario: { conectado: false, eventos: [] } });
  leerPortadaMock.mockReset().mockResolvedValue({ status: 'no_disponible' });
  listarCatalogoMock.mockReset().mockResolvedValue({ status: 'ok', servicios: [] });
  window.localStorage.clear();
});

describe('MidiaScreen — el Kanban (wiring básico)', () => {
  it('arranca en "Para hoy" y pinta su tarjeta', async () => {
    render(<MidiaScreen />);
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-t1')).toBeInTheDocument());
    expect(screen.getByText('El trabajo de la panadería te dejó $8.000 en contra.')).toBeInTheDocument();
  });

  it('BL-W11 fila 4a: el encabezado muestra la fecha de hoy, sin hora', async () => {
    render(<MidiaScreen />);
    await waitFor(() => expect(screen.getByTestId('midia-fecha')).toBeInTheDocument());
    expect(screen.getByTestId('midia-fecha')).toHaveTextContent(fechaDeHoyMidia());
  });
});

describe('MidiaScreen — panel de calendario (CAL1 §3, fuera del Kanban)', () => {
  it('sin conectar: invita a conectar, y el Kanban sigue vivo al lado', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'ok', calendario: { conectado: false, eventos: [] } });
    render(<MidiaScreen />);

    await waitFor(() => expect(screen.getByTestId('midia-calendario-no-conectado')).toBeInTheDocument());
    expect(screen.getByText(/Conectá Google Calendar/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-t1')).toBeInTheDocument());
  });

  it('BL-W11 fila 4b: sin conexión pero el catálogo dice que ESTÁ caída — copy distinta, ofrece reconectar', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'ok', calendario: { conectado: false, eventos: [] } });
    listarCatalogoMock.mockResolvedValue({
      status: 'ok',
      servicios: [{ key: KEY_GOOGLE_CALENDAR, estado: 'caido' } as never],
    });
    render(<MidiaScreen />);

    await waitFor(() => expect(screen.getByTestId('midia-calendario-caida')).toBeInTheDocument());
    expect(screen.getByText(/Se cayó la conexión con Google Calendar/)).toBeInTheDocument();
    expect(screen.getByText(/Reconectala/)).toBeInTheDocument();
    expect(screen.queryByTestId('midia-calendario-no-conectado')).not.toBeInTheDocument();
  });

  it('sin catálogo (fail-soft) degrada al texto de "nunca conectada", no se inventa una caída', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'ok', calendario: { conectado: false, eventos: [] } });
    listarCatalogoMock.mockResolvedValue({ status: 'no_disponible' });
    render(<MidiaScreen />);

    await waitFor(() => expect(screen.getByTestId('midia-calendario-no-conectado')).toBeInTheDocument());
    expect(screen.queryByTestId('midia-calendario-caida')).not.toBeInTheDocument();
  });

  it('conectado sin eventos hoy: lo dice, no una lista vacía silenciosa', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'ok', calendario: { conectado: true, eventos: [] } });
    render(<MidiaScreen />);

    await waitFor(() => expect(screen.getByTestId('midia-calendario-vacio')).toBeInTheDocument());
  });

  it('conectado con eventos: título + hora reconocible; evento de día completo se ve igual sin hora', async () => {
    leerCalendarioMock.mockResolvedValue({
      status: 'ok',
      calendario: {
        conectado: true,
        eventos: [
          { id: 'ev1', titulo: 'Reunión con proveedor', inicioCrudo: { dateTime: '2026-08-12T15:00:00-03:00' } },
          { id: 'ev2', titulo: 'Cumpleaños (todo el día)', inicioCrudo: { date: '2026-08-12' } },
        ],
      },
    });
    render(<MidiaScreen />);

    await waitFor(() => expect(screen.getByTestId('midia-calendario-evento-ev1')).toBeInTheDocument());
    expect(screen.getByText('Reunión con proveedor')).toBeInTheDocument();
    expect(screen.getByText('Cumpleaños (todo el día)')).toBeInTheDocument();
  });

  it('🔴 calendario `no_disponible` no rompe ni tapa el Kanban — se omite en silencio', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'no_disponible' });
    render(<MidiaScreen />);

    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-t1')).toBeInTheDocument());
    expect(screen.queryByTestId('midia-calendario')).not.toBeInTheDocument();
    expect(screen.queryByTestId('midia-calendario-no-conectado')).not.toBeInTheDocument();
  });
});

const PORTADA = {
  caja: { saldo: '125000.00', moneda: 'ARS', fechaCorte: null, variacionPct: null, incompleta: false },
  mes: { ingresos: '300000.00', gastos: null, rentabilidad: null, facturado: null, cobrado: null },
  serieMensual: [],
  mejoresClientes: [],
  porCobrar: { total: null, vencido: null },
};

describe('MidiaScreen — portada del negocio (BL-W8)', () => {
  it('muestra la caja y el trío; un dato ausente es «—», nunca «$0»', async () => {
    leerPortadaMock.mockResolvedValue({ status: 'ok', portada: PORTADA });
    render(<MidiaScreen />);
    await waitFor(() => expect(screen.getByTestId('midia-portada')).toBeInTheDocument());
    expect(screen.getByTestId('midia-portada-caja')).not.toHaveTextContent('—');
    expect(screen.getByTestId('midia-portada-salio')).toHaveTextContent('—');
    expect(screen.getByTestId('midia-portada-por-cobrar')).toHaveTextContent('—');
    expect(screen.getByTestId('midia-portada-salio')).not.toHaveTextContent('$0');
  });

  it('sin portada la pantalla sigue viva (degrada sola)', async () => {
    leerPortadaMock.mockRejectedValue(new Error('red'));
    render(<MidiaScreen />);
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-t1')).toBeInTheDocument());
    expect(screen.queryByTestId('midia-portada')).not.toBeInTheDocument();
  });
});

function tarjetaDe(id: string, over: Record<string, unknown> = {}) {
  return {
    id, texto: `Tarjeta ${id}`, regla: 'x', entidadTipo: null, entidadId: null, estado: 'pendiente',
    cliente: null, categoria: null, criticidad: 'pronto', verbo: null, ...over,
  };
}
function tableroCon(para: ReturnType<typeof tarjetaDe>[]) {
  return {
    solapas: [
      { id: 'para_hoy' as const, titulo: 'Para hoy', tarjetas: para },
      { id: 'haciendo' as const, titulo: 'Haciendo', tarjetas: [] },
      { id: 'hecha' as const, titulo: 'Hechas', tarjetas: [] },
    ],
  };
}

describe('MidiaScreen — chips, contador y banner crítico (BL-W7 + BL-J5)', () => {
  it('los chips filtran por `t.categoria`; categoria null sólo aparece en «Todo»; el vacío por filtro lo dice', async () => {
    leerMock.mockResolvedValue({
      status: 'ok',
      tablero: tableroCon([tarjetaDe('a', { categoria: 'arca' }), tarjetaDe('n', { categoria: null })]),
    });
    render(<MidiaScreen />);
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-a')).toBeInTheDocument());
    expect(screen.getByTestId('midia-contador')).toHaveTextContent('2 para hoy · 0 en curso');

    fireEvent.click(screen.getByTestId('midia-chip-arca'));
    expect(screen.getByTestId('midia-tarjeta-a')).toBeInTheDocument();
    expect(screen.queryByTestId('midia-tarjeta-n')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('midia-chip-cobros'));
    expect(screen.getByTestId('midia-vacio-filtro-titulo')).toHaveTextContent(/Nada en .* por acá/);

    fireEvent.click(screen.getByTestId('midia-chip-todo'));
    expect(screen.getByTestId('midia-tarjeta-n')).toBeInTheDocument();
  });

  it('🔴 backend previo (ninguna tarjeta con categoría): no se dibujan chips que filtrarían a vacío', async () => {
    render(<MidiaScreen />);
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-t1')).toBeInTheDocument());
    expect(screen.queryByTestId('midia-chips')).not.toBeInTheDocument();
  });

  it('banner crítico: con una tarjeta `critico` aparece arriba con su verbo y el contador la cuenta', async () => {
    leerMock.mockResolvedValue({
      status: 'ok',
      tablero: tableroCon([
        tarjetaDe('c', { categoria: 'arca', criticidad: 'critico', verbo: 'Renovarlo', texto: 'Tu certificado vence en 12 días' }),
        tarjetaDe('p'),
      ]),
    });
    render(<MidiaScreen />);

    const banner = await screen.findByTestId('midia-alerta');
    expect(banner).toHaveTextContent('Tu certificado vence en 12 días');
    expect(banner).toHaveTextContent('Renovarlo');
    expect(screen.queryByTestId('midia-alerta-p')).not.toBeInTheDocument();
    expect(screen.getByTestId('midia-contador')).toHaveTextContent('2 para hoy · 0 en curso · 1 crítico');
  });

  it('sin tarjeta crítica no hay banner ni «crítico» en el contador', async () => {
    render(<MidiaScreen />);
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-t1')).toBeInTheDocument());
    expect(screen.queryByTestId('midia-alerta')).not.toBeInTheDocument();
    expect(screen.getByTestId('midia-contador')).not.toHaveTextContent('crítico');
  });

  it('el verbo de la regla se muestra en la tarjeta expandida cuando no es null', async () => {
    render(<MidiaScreen />);
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-t1')).toBeInTheDocument());
    expect(screen.queryByTestId('midia-tarjeta-t1-verbo')).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(/expandir/));

    expect(screen.getByTestId('midia-tarjeta-t1-verbo')).toHaveTextContent('Revisar el trabajo');
  });

  it('🔴 H12: la tarjeta expandida pinta la PROSA (ahí vive el importe) y las kv ya formateadas; sin `presentacion` no hay prosa', async () => {
    leerMock.mockResolvedValue({
      status: 'ok',
      tablero: tableroCon([
        tarjetaDe('f', {
          presentacion: {
            prosa: 'Emitida hace 22 días. Son $120.000 que ya facturaste y todavía no entraron.',
            chip: null,
            kv: [{ k: 'Factura', v: 'A-0034' }, { k: 'Emitida', v: '22 de septiembre' }],
            accion: null,
          },
        }),
        tarjetaDe('s'),
      ]),
    });
    render(<MidiaScreen />);
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-f')).toBeInTheDocument());
    expect(screen.queryByTestId('midia-tarjeta-f-prosa')).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Tarjeta f, expandir'));
    expect(screen.getByTestId('midia-tarjeta-f-prosa')).toHaveTextContent('Son $120.000 que ya facturaste');
    expect(screen.getByTestId('midia-tarjeta-f-detalle')).toHaveTextContent('Factura: A-0034');

    fireEvent.click(screen.getByLabelText('Tarjeta s, expandir'));
    expect(screen.queryByTestId('midia-tarjeta-s-prosa')).not.toBeInTheDocument();
  });

  it('🔴 H12 control de ceguera: la pantalla NO lee `tarjeta.monto`/`tarjeta.fecha` (ninguna regla los escribe)', () => {
    expect(midiaScreenSource).toMatch(/tarjeta\.cliente/); // control positivo: el scan SI ve esta fuente
    expect(midiaScreenSource).not.toMatch(/tarjeta\.(monto|fecha)\b/);
  });
});

describe('MidiaScreen — vacío con Calma (BL-W5)', () => {
  const VACIO = { solapas: TABLERO.solapas.map((s) => ({ ...s, tarjetas: [] })) };

  it('«Para hoy» vacío muestra la taza y la explicación', async () => {
    leerMock.mockResolvedValue({ status: 'ok', tablero: VACIO });
    render(<MidiaScreen />);
    await waitFor(() => expect(screen.getByTestId('midia-vacio-titulo')).toHaveTextContent('Nada urgente por hoy'));
    expect(screen.getByTestId('midia-vacio-taza')).toBeInTheDocument();
    expect(screen.getByTestId('midia-vacio-cuerpo')).toBeInTheDocument();
  });

  it('las otras solapas vacías van sin taza', async () => {
    leerMock.mockResolvedValue({ status: 'ok', tablero: VACIO });
    render(<MidiaScreen />);
    await waitFor(() => expect(screen.getByTestId('midia-vacio')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('midia-solapa-hecha'));
    expect(screen.getByTestId('midia-vacio-titulo')).toHaveTextContent('No hay tarjetas acá todavía.');
    expect(screen.queryByTestId('midia-vacio-taza')).not.toBeInTheDocument();
  });

  it('tras N días distintos la explicación se retira; título y taza quedan', async () => {
    window.localStorage.setItem(CLAVE_DIAS_CALMA, JSON.stringify(['2020-01-01', '2020-01-02', '2020-01-03']));
    leerMock.mockResolvedValue({ status: 'ok', tablero: VACIO });
    render(<MidiaScreen />);
    await waitFor(() => expect(screen.getByTestId('midia-vacio-titulo')).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByTestId('midia-vacio-cuerpo')).not.toBeInTheDocument());
    expect(screen.getByTestId('midia-vacio-taza')).toBeInTheDocument();
  });
});

describe('MidiaScreen — agenda de varios días (BL-J13)', () => {
  it('«Ver agenda» abre la Agenda y «← Mi día» vuelve al Kanban', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'ok', calendario: { conectado: true, eventos: [] } });
    vi.mocked(leerAgenda).mockResolvedValue({ status: 'ok', agenda: { conectado: false, grupos: [] } });
    render(<MidiaScreen onAbrirChat={() => {}} />);

    fireEvent.click(await screen.findByTestId('midia-ver-agenda'));
    expect(await screen.findByTestId('pantalla-agenda')).toBeInTheDocument();
    expect(screen.queryByTestId('pantalla-midia')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('agenda-volver'));
    expect(await screen.findByTestId('pantalla-midia')).toBeInTheDocument();
  });

  it('sin `onAbrirChat` no hay entrada a la agenda (no puede ofrecer «Nuevo evento»)', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'ok', calendario: { conectado: true, eventos: [] } });
    render(<MidiaScreen />);
    await screen.findByTestId('midia-calendario-vacio');
    expect(screen.queryByTestId('midia-ver-agenda')).not.toBeInTheDocument();
  });

  it('AGCAID: con Calendar CAÍDO no hay «Ver agenda» -- no hay agenda que mostrar', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'ok', calendario: { conectado: false, eventos: [] } });
    listarCatalogoMock.mockResolvedValue({
      status: 'ok',
      servicios: [{ key: KEY_GOOGLE_CALENDAR, estado: 'caido' } as never],
    });
    render(<MidiaScreen onAbrirChat={() => {}} />);

    await waitFor(() => expect(screen.getByTestId('midia-calendario-caida')).toBeInTheDocument());
    expect(screen.queryByTestId('midia-ver-agenda')).not.toBeInTheDocument();
  });

  it('AGCAID (control negativo): `nunca_conectado` -- sin catálogo con salud, «Ver agenda» sigue ofreciéndose', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'ok', calendario: { conectado: false, eventos: [] } });
    listarCatalogoMock.mockResolvedValue({ status: 'no_disponible' });
    render(<MidiaScreen onAbrirChat={() => {}} />);

    await waitFor(() => expect(screen.getByTestId('midia-calendario-no-conectado')).toBeInTheDocument());
    expect(screen.getByTestId('midia-ver-agenda')).toBeInTheDocument();
  });
});

/**
 * El alta **a mano** (SM-E3) -- gemelo de `apps/mobile/.../PantallaMiDia.test.tsx`. `POST
 * /mi-dia/tarjetas` y `crearTarjetaMiDia` existian desde siempre y **ninguna pantalla los
 * llamaba**: estos casos son lo que impide que la capacidad vuelva a quedar muerta.
 */
describe('MidiaScreen — anotar una tarjeta a mano (SM-E3)', () => {
  it('con el campo vacío el botón no deja mandar, y los espacios no cuentan como texto', async () => {
    render(<MidiaScreen />);

    await waitFor(() => expect(screen.getByTestId('midia-alta-enviar')).toBeInTheDocument());
    expect(screen.getByTestId('midia-alta-enviar')).toBeDisabled();

    fireEvent.change(screen.getByTestId('midia-alta-texto'), { target: { value: '   ' } });
    expect(screen.getByTestId('midia-alta-enviar')).toBeDisabled();

    fireEvent.change(screen.getByTestId('midia-alta-texto'), { target: { value: 'Llamar al proveedor' } });
    expect(screen.getByTestId('midia-alta-enviar')).not.toBeDisabled();
  });

  it('agrega la tarjeta con el texto sin blancos de borde y vuelve a leer el tablero', async () => {
    render(<MidiaScreen />);
    await waitFor(() => expect(screen.getByTestId('midia-alta-texto')).toBeInTheDocument());
    const lecturasAntes = leerMock.mock.calls.length;

    fireEvent.change(screen.getByTestId('midia-alta-texto'), { target: { value: '  Llamar al proveedor  ' } });
    fireEvent.click(screen.getByTestId('midia-alta-enviar'));

    await waitFor(() => expect(crearMock).toHaveBeenCalledWith('Llamar al proveedor'));
    await waitFor(() => expect(leerMock.mock.calls.length).toBeGreaterThan(lecturasAntes));
    // El campo queda limpio: si no, el siguiente toque crea la misma tarjeta otra vez.
    await waitFor(() => expect(screen.getByTestId('midia-alta-texto')).toHaveValue(''));
  });

  it('🔴 anotar parado en «Haciendo» salta a «Para hoy»: la tarjeta manual nace ahí', async () => {
    render(<MidiaScreen />);
    await waitFor(() => expect(screen.getByTestId('midia-solapa-haciendo')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('midia-solapa-haciendo'));
    expect(screen.getByTestId('midia-solapa-haciendo')).toHaveAttribute('aria-pressed', 'true');

    fireEvent.change(screen.getByTestId('midia-alta-texto'), { target: { value: 'Comprar bolsas' } });
    fireEvent.click(screen.getByTestId('midia-alta-enviar'));

    // Sin esto el emprendedor toca «Agregar» y no ve aparecer nada: la tarjeta existe, pero en otra
    // solapa. Un alta que no se ve es indistinguible de un alta que falló.
    await waitFor(() => expect(screen.getByTestId('midia-solapa-para_hoy')).toHaveAttribute('aria-pressed', 'true'));
  });

  it('🔴 texto vacío para el backend muestra SU motivo, no uno genérico nuestro', async () => {
    crearMock.mockResolvedValue({ status: 'texto_vacio', motivo: 'texto vacío' });
    render(<MidiaScreen />);
    await waitFor(() => expect(screen.getByTestId('midia-alta-texto')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('midia-alta-texto'), { target: { value: 'algo' } });
    fireEvent.click(screen.getByTestId('midia-alta-enviar'));

    await waitFor(() => expect(screen.getByTestId('midia-error')).toHaveTextContent('texto vacío'));
  });

  it('🔴 si el alta falla, lo que escribió NO se pierde', async () => {
    crearMock.mockResolvedValue({ status: 'no_disponible' });
    render(<MidiaScreen />);
    await waitFor(() => expect(screen.getByTestId('midia-alta-texto')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('midia-alta-texto'), { target: { value: 'Llamar al proveedor' } });
    fireEvent.click(screen.getByTestId('midia-alta-enviar'));

    await waitFor(() => expect(screen.getByTestId('midia-error')).toBeInTheDocument());
    // Limpiar el campo ante un fallo le borra el texto al emprendedor y encima le sugiere que anduvo.
    expect(screen.getByTestId('midia-alta-texto')).toHaveValue('Llamar al proveedor');
  });
});

/** Lo que tardan los botones de una pregunta en habilitarse. */
async function acomodar() {
  await act(() => new Promise<void>((listo) => setTimeout(listo, ACOMODAR_MS + 50)));
}

describe('MidiaScreen — borrar pregunta antes (E1.129)', () => {
  const dos = {
    solapas: TABLERO.solapas.map((s) =>
      s.id === 'para_hoy' ? { ...s, tarjetas: [s.tarjetas[0], { ...s.tarjetas[0], id: 't9', texto: 'Otra' }] } : s,
    ),
  };
  const tocar = (id: string) => fireEvent.click(screen.getByTestId(id));
  async function montarDos() {
    leerMock.mockResolvedValue({ status: 'ok', tablero: dos });
    render(<MidiaScreen />);
    await screen.findByTestId('midia-tarjeta-t9');
  }

  it('el primer toque no borra, y «No» tampoco', async () => {
    await montarDos();
    tocar('midia-tarjeta-t1-borrar');
    expect(screen.getByText('¿Borramos esta tarjeta? No se puede deshacer.')).toBeInTheDocument();
    await acomodar();
    tocar('midia-tarjeta-t1-borrar-no');
    expect(screen.queryByTestId('midia-tarjeta-t1-borrar-si')).not.toBeInTheDocument();
    expect(borrarMock).not.toHaveBeenCalled();
  });

  it('una sola pregunta; «Sí» enseguida no hace nada; después borra esa una vez y, si falla, se ve el error', async () => {
    borrarMock.mockResolvedValue({ status: 'no_disponible' } as never);
    await montarDos();
    tocar('midia-tarjeta-t1-borrar');
    tocar('midia-tarjeta-t9-borrar');
    expect(screen.queryByTestId('midia-tarjeta-t1-borrar-si')).not.toBeInTheDocument();
    tocar('midia-tarjeta-t9-borrar-si');
    expect(borrarMock).not.toHaveBeenCalled();
    await acomodar();
    tocar('midia-tarjeta-t9-borrar-si');
    expect(screen.queryByTestId('midia-tarjeta-t9-borrar-si')).not.toBeInTheDocument();
    expect(await screen.findByTestId('midia-error')).toBeInTheDocument();
    expect(borrarMock.mock.calls).toEqual([['t9']]);
    tocar('midia-tarjeta-t9-borrar');
    expect(screen.getByTestId('midia-tarjeta-t9-borrar-si')).toBeInTheDocument();
  });
});

describe('MidiaScreen — cuando el pedido no llega (E1.135)', () => {
  const tocar = (id: string) => fireEvent.click(screen.getByTestId(id));
  async function borrarT1() {
    tocar('midia-tarjeta-t1-borrar');
    await acomodar();
    tocar('midia-tarjeta-t1-borrar-si');
  }
  beforeEach(async () => {
    render(<MidiaScreen />);
    await screen.findByTestId('midia-tarjeta-t1');
  });

  it('borrar sin conexión avisa; al reintentar, el 404 cuenta como borrada y el aviso se va', async () => {
    borrarMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await borrarT1();
    expect(await screen.findByTestId('midia-error')).toHaveTextContent('No pudimos confirmar si se borró. Probá de nuevo.');
    borrarMock.mockResolvedValueOnce({ status: 'no_encontrado' } as never);
    const antes = leerMock.mock.calls.length;
    await borrarT1();
    await waitFor(() => expect(leerMock.mock.calls.length).toBe(antes + 1));
    expect(screen.queryByTestId('midia-error')).not.toBeInTheDocument();
  });

  it('avanzar sin conexión avisa', async () => {
    cambiarEstadoMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    tocar('midia-tarjeta-t1-avanzar');
    expect(await screen.findByTestId('midia-error')).toHaveTextContent('No pudimos confirmar el cambio.');
  });

  const sinRed = () => new TypeError('Failed to fetch');
  const otraCuenta = () => Object.assign(new Error('La sesión cambió'), { name: 'SesionCambiadaError' });
  const aviso = async (texto: string) =>
    expect((await screen.findByTestId('midia-error')).querySelector('p')).toHaveTextContent(texto, { normalizeWhitespace: true });

  it('el aviso viejo se va al reintentar avanzar', async () => {
    cambiarEstadoMock.mockRejectedValueOnce(sinRed());
    tocar('midia-tarjeta-t1-avanzar');
    await screen.findByTestId('midia-error');
    tocar('midia-tarjeta-t1-avanzar');
    await waitFor(() => expect(screen.queryByTestId('midia-error')).not.toBeInTheDocument());
  });

  it('el aviso viejo se va al reintentar borrar', async () => {
    borrarMock.mockRejectedValueOnce(sinRed());
    await borrarT1();
    await screen.findByTestId('midia-error');
    await borrarT1();
    await waitFor(() => expect(screen.queryByTestId('midia-error')).not.toBeInTheDocument());
  });

  it('mover una tarjeta que ya no está lo dice y relee', async () => {
    cambiarEstadoMock.mockResolvedValueOnce({ status: 'no_encontrado' } as never);
    const antes = leerMock.mock.calls.length;
    tocar('midia-tarjeta-t1-avanzar');
    await aviso('Esa tarjeta ya no está.');
    await waitFor(() => expect(leerMock.mock.calls.length).toBe(antes + 1));
  });

  it.each([
    ['408', () => cambiarEstadoMock.mockRejectedValue(new ApiError(408, 'falla')), 'No pudimos confirmar el cambio. Probá de nuevo en un momento.'],
    ['500', () => cambiarEstadoMock.mockRejectedValue(new ApiError(500, 'falla')), 'No pudimos confirmar el cambio. Probá de nuevo en un momento.'],
    ['429', () => cambiarEstadoMock.mockRejectedValue(new ApiError(429, 'falla')), 'No se pudo mover la tarjeta. Probá de nuevo en un momento.'],
    ['503', () => cambiarEstadoMock.mockResolvedValue({ status: 'no_disponible' }), 'No se pudo mover la tarjeta. Probá de nuevo en un momento.'],
    ['400', () => cambiarEstadoMock.mockResolvedValue({ status: 'estado_invalido', motivo: 'Ese estado no va.' }), 'Ese estado no va.'],
  ])('avanzar con %s', async (_caso, preparar, texto) => {
    preparar();
    tocar('midia-tarjeta-t1-avanzar');
    await aviso(texto);
  });

  it.each([
    ['408', () => borrarMock.mockRejectedValue(new ApiError(408, 'falla')), 'No pudimos confirmar si se borró. Probá de nuevo.'],
    ['500', () => borrarMock.mockRejectedValue(new ApiError(500, 'falla')), 'No pudimos confirmar si se borró. Probá de nuevo.'],
    ['429', () => borrarMock.mockRejectedValue(new ApiError(429, 'falla')), 'No se pudo borrar la tarjeta. Probá de nuevo en un momento.'],
    ['503', () => borrarMock.mockResolvedValue({ status: 'no_disponible' }), 'No se pudo borrar la tarjeta. Probá de nuevo en un momento.'],
  ])('borrar con %s', async (_caso, preparar, texto) => {
    preparar();
    await borrarT1();
    await aviso(texto);
  });

  // Separados: borrar limpia el aviso, así que juntos taparía uno que hubiera quedado al mover.
  it('con la cuenta cambiada no avisa nada al mover', async () => {
    cambiarEstadoMock.mockRejectedValue(otraCuenta());
    tocar('midia-tarjeta-t1-avanzar');
    await waitFor(() => expect(cambiarEstadoMock).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId('midia-error')).not.toBeInTheDocument();
  });

  it('con la cuenta cambiada no avisa nada al borrar', async () => {
    borrarMock.mockRejectedValue(otraCuenta());
    await borrarT1();
    await waitFor(() => expect(borrarMock).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId('midia-error')).not.toBeInTheDocument();
  });
});
