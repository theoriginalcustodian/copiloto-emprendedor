/**
 * `PantallaMiDia` — la base: cabecera + portada, «Ahora · Ver agenda ›» y «Para hoy · N cosas · Ver tablero ›».
 * Resume y no gestiona (SM-I1): lo de gestionar se prueba en `PantallaTuDia.test.tsx`.
 *
 * **`leerTablero()` mockeado** (endpoint vivo en device, no en jsdom).
 *
 * ⚠️ Todo `fireEvent` va con `await` — ver el docstring de `jest.config.js`.
 */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    leerTablero: jest.fn(),
    cambiarEstadoTarjetaMiDia: jest.fn(),
    borrarTarjetaMiDia: jest.fn(),
    crearTarjetaMiDia: jest.fn(),
    leerCalendario: jest.fn(),
    listarCatalogo: jest.fn(),
    leerPortada: jest.fn(),
  };
});

jest.mock('expo-router', () => {
  const actual = jest.requireActual('expo-router');
  return { ...actual, useFocusEffect: (cb: () => void | (() => void)) => require('react').useEffect(cb, []) };
});

jest.mock('react-native-gesture-handler/ReanimatedSwipeable', () => {
  const { forwardRef, useImperativeHandle } = require('react');
  const { View } = require('react-native');
  const PassthroughSwipeable = forwardRef((props: any, ref: any) => {
    useImperativeHandle(ref, () => ({ close: () => {}, openLeft: () => {}, openRight: () => {}, reset: () => {} }));
    return (
      <View>
        {props.children}
        {props.renderRightActions?.({ value: 1 }, { value: 0 }, {})}
      </View>
    );
  });
  return { __esModule: true, default: PassthroughSwipeable };
});

import type { ComponentProps } from 'react';
import { act, fireEvent, render, screen, within, waitFor } from '@testing-library/react-native';

import { Alert, AppState } from 'react-native';

import {
  borrarTarjetaMiDia,
  cambiarEstadoTarjetaMiDia,
  crearTarjetaMiDia,
  fechaDeHoyMidia,
  KEY_GOOGLE_CALENDAR,
  leerCalendario,
  leerPortada,
  leerTablero,
  listarCatalogo,
  type Portada,
} from '@copiloto/core';

import { cuandoEs, horaCorta, PantallaMiDia } from './PantallaMiDia';
import { ESPERAS_REINTENTO_MS, PEDIDO_PERDIDO_MS } from './useTableroMiDia';
import { ThemeProvider } from '../../theme/ThemeProvider';
import { ACOMODAR_MS } from '../../theme/glass/campos/ScrollFormulario';

const leerMock = leerTablero as jest.MockedFunction<typeof leerTablero>;
const cambiarEstadoMock = cambiarEstadoTarjetaMiDia as jest.MockedFunction<typeof cambiarEstadoTarjetaMiDia>;
const borrarMock = borrarTarjetaMiDia as jest.MockedFunction<typeof borrarTarjetaMiDia>;
const crearMock = crearTarjetaMiDia as jest.MockedFunction<typeof crearTarjetaMiDia>;
const leerCalendarioMock = leerCalendario as jest.MockedFunction<typeof leerCalendario>;
const leerPortadaMock = leerPortada as jest.MockedFunction<typeof leerPortada>;
const listarCatalogoMock = listarCatalogo as jest.MockedFunction<typeof listarCatalogo>;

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
    {
      id: 'hecha' as const,
      titulo: 'Hechas',
      tarjetas: [
        {
          id: 't2',
          texto: 'Ya facturaste el presupuesto de Kiosco.',
          regla: null,
          entidadTipo: null,
          entidadId: null,
          estado: 'hecha',
          cliente: null,
          categoria: null,
          criticidad: 'sin_plazo',
          verbo: 'Borrar',
        },
      ],
    },
  ],
};

async function montar(props: ComponentProps<typeof PantallaMiDia> = {}) {
  return render(
    <ThemeProvider>
      <PantallaMiDia {...props} />
    </ThemeProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  leerMock.mockResolvedValue({ status: 'ok', tablero: TABLERO });
  cambiarEstadoMock.mockResolvedValue({ status: 'ok', tarjeta: TABLERO.solapas[0].tarjetas[0] });
  borrarMock.mockResolvedValue({ status: 'ok' });
  crearMock.mockResolvedValue({ status: 'ok', tarjeta: TABLERO.solapas[0].tarjetas[0] });
  leerCalendarioMock.mockResolvedValue({ status: 'ok', calendario: { conectado: false, eventos: [] } });
  listarCatalogoMock.mockResolvedValue({ status: 'ok', servicios: [] });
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








// PROTO4DEPS §C — `presentacion`: chip, filas clave/valor y acción derivados por el backend. Fail-soft:
// sin ella (producción hoy) la tarjeta se pinta como siempre. El caso VACÍO va primero.

// hitl (a) — el puente tarjeta → chat (C-D5 Opción A, texto sembrado). El caso SIN puente va primero:
// el verbo inerte de siempre es lo que ve quien monta la pantalla sin handler (la ruta `/midia` glass).

// hitl (a.5) — el ciclo cierra donde empezó (`index.html:2779-2781`). La fuente de verdad es el SERVIDOR: el
// mock de abajo lo modela (un PATCH cambia lo que la siguiente lectura devuelve), así que «no vuelve a
// ofrecerse» no depende de ningún flag local de la pantalla.

// caida — «Se cayó · hora» (`index.html:3658`) lo emite el BACKEND en `presentacion.kv`; la app NO lo arma.
// KVCAIDASALE (2026-10-14): armarlo acá desde `datos.desde` era la tabla regla→campo que DETALLEKV §2 prohíbe y,
// post-deploy, un camino inalcanzable y verde. Este bloque es lo que lo pone ROJO si alguien lo reintroduce.

/**
 * El alta **a mano** (SM-E3) -- gemelo de
 * `apps/copiloto-web/src/modules/midia/MidiaScreen.test.tsx`. `POST /mi-dia/tarjetas` y
 * `crearTarjetaMiDia` existian desde siempre y **ninguna pantalla los llamaba**: estos casos son lo
 * que impide que la capacidad vuelva a quedar muerta.
 */

describe('PantallaMiDia — panel de calendario (CAL1 §3, fuera del Kanban)', () => {
  it('sin conectar: invita a conectar, no rompe el resto de la pantalla', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'ok', calendario: { conectado: false, eventos: [] } });

    await montar();

    await waitFor(() => expect(screen.getByTestId('midia-calendario-no-conectado')).toBeTruthy());
    expect(screen.getByText(/Conectá Google Calendar/)).toBeTruthy();
    // El Kanban sigue vivo al lado — el calendario no le pisa el estado.
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-t1')).toBeTruthy());
  });

  it('conectado sin eventos hoy: lo dice, no lista vacía silenciosa', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'ok', calendario: { conectado: true, eventos: [] } });

    await montar();

    await waitFor(() => expect(screen.getByTestId('midia-calendario-vacio')).toBeTruthy());
  });

  it('conectado con eventos: pinta título + hora reconocible; un evento sin hora reconocible igual se ve', async () => {
    leerCalendarioMock.mockResolvedValue({
      status: 'ok',
      calendario: {
        conectado: true,
        eventos: [
          { id: 'ev1', titulo: 'Reunión con proveedor', inicioCrudo: { dateTime: new Date(Date.now() + 40 * 60_000).toISOString() } },
          { id: 'ev2', titulo: 'Cumpleaños (todo el día)', inicioCrudo: { date: '2026-08-12' } },
        ],
      },
    });

    await montar();

    await waitFor(() => expect(screen.getByTestId('midia-calendario-evento-ev1')).toBeTruthy());
    expect(screen.getByText('Reunión con proveedor')).toBeTruthy();
    expect(screen.getByText('Cumpleaños (todo el día)')).toBeTruthy();
  });

it('dos columnas: la hora entera en un renglón y en 24 h; al lado el título con dos renglones y debajo cuándo es', async () => {
    expect(horaCorta({ dateTime: new Date(2026, 10, 15, 8, 30).toISOString() })).toBe('08:30');
    expect(horaCorta({ date: '2026-11-15' })).toBeNull();
    const en40 = new Date(Date.now() + 40 * 60_000 + 5_000);
    leerCalendarioMock.mockResolvedValue({
      status: 'ok',
      calendario: {
        conectado: true,
        eventos: [
          { id: 'ev1', titulo: 'Visita', inicioCrudo: { dateTime: en40.toISOString() } },
          { id: 'ev2', titulo: 'Feriado', inicioCrudo: { date: '2026-11-15' } },
        ],
      },
    });
    await montar();
    await waitFor(() => expect(screen.getByTestId('midia-calendario-hora-ev1')).toBeTruthy());
    expect(screen.getByTestId('midia-calendario-hora-ev1').props.numberOfLines).toBe(1);
    expect(screen.getByText('Visita').props.numberOfLines).toBe(2);
    expect(screen.getByTestId('midia-calendario-cuando-ev1')).toHaveTextContent('En 40 min');
    expect(screen.getByTestId('midia-calendario-hora-ev2')).toHaveTextContent('Hoy');
    expect(screen.getByTestId('midia-calendario-cuando-ev2')).toHaveTextContent('Todo el día');
  });

  it('la segunda línea dice cuánto falta, si está en curso o si ya pasó', () => {
    const ahora = new Date(2026, 10, 15, 11, 0).getTime();
    const min = 60_000;
    expect(cuandoEs(ahora + 5 * min, ahora)).toBe('En 5 min');
    expect(cuandoEs(ahora + 240 * min, ahora)).toBe('En 4 h');
    expect(cuandoEs(ahora + 80 * min, ahora)).toBe('En 1 h 20 min');
    expect(cuandoEs(ahora, ahora)).toBe('Ahora');
    expect(cuandoEs(ahora - 20 * min, ahora)).toBe('Empezó hace 20 min');
    expect(cuandoEs(ahora - 90 * min, ahora)).toBe('Ya pasó');
  });

  it('🔴 calendario `no_disponible` no rompe ni tapa el Kanban — se omite en silencio', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'no_disponible' });

    await montar();

    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-t1')).toBeTruthy());
    expect(screen.queryByTestId('midia-calendario')).toBeNull();
    expect(screen.queryByTestId('midia-calendario-no-conectado')).toBeNull();
  });

  it('BL-W11 fila 4b: sin conexión pero el catálogo dice que ESTÁ caída — copy distinta, ofrece reconectar', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'ok', calendario: { conectado: false, eventos: [] } });
    listarCatalogoMock.mockResolvedValue({
      status: 'ok',
      servicios: [{ key: KEY_GOOGLE_CALENDAR, estado: 'caido' } as never],
    });

    await montar();

    await waitFor(() => expect(screen.getByTestId('midia-calendario-caida')).toBeTruthy());
    expect(screen.getByText(/Se cayó la conexión con Google Calendar/)).toBeTruthy();
    expect(screen.getByText(/Reconectala/)).toBeTruthy();
    expect(screen.queryByTestId('midia-calendario-no-conectado')).toBeNull();
  });

  it('sin catálogo (fail-soft) degrada al texto de "nunca conectada", no se inventa una caída', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'ok', calendario: { conectado: false, eventos: [] } });
    listarCatalogoMock.mockResolvedValue({ status: 'no_disponible' });

    await montar();

    await waitFor(() => expect(screen.getByTestId('midia-calendario-no-conectado')).toBeTruthy());
    expect(screen.queryByTestId('midia-calendario-caida')).toBeNull();
  });
});

describe('PantallaMiDia — fecha de hoy en la portada (BL-W11 fila 4a)', () => {
  it('la portada (home) muestra la fecha de hoy, sin hora, junto al wordmark', async () => {
    render(
      <ThemeProvider>
        <PantallaMiDia />
      </ThemeProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('midia-fecha')).toBeTruthy());
    expect(screen.getByText(fechaDeHoyMidia())).toBeTruthy();
  });
});

describe('PantallaMiDia — entrada a la agenda (BL-J13)', () => {
  it('con `onAgenda` y el calendario listo, «Ver agenda» la abre', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'ok', calendario: { conectado: true, eventos: [] } });
    const onAgenda = jest.fn();

    render(
      <ThemeProvider>
        <PantallaMiDia onAgenda={onAgenda} />
      </ThemeProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('midia-ver-agenda')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('midia-ver-agenda'));
    expect(onAgenda).toHaveBeenCalledTimes(1);
  });

  it('sin `onAgenda` no hay entrada (la ruta glass /midia no la ofrece)', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'ok', calendario: { conectado: true, eventos: [] } });

    await montar();

    await waitFor(() => expect(screen.getByTestId('midia-calendario-vacio')).toBeTruthy());
    expect(screen.queryByTestId('midia-ver-agenda')).toBeNull();
  });

  it('AGCAID: con Calendar CAÍDO no hay «Ver agenda» -- no hay agenda que mostrar', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'ok', calendario: { conectado: false, eventos: [] } });
    listarCatalogoMock.mockResolvedValue({
      status: 'ok',
      servicios: [{ key: KEY_GOOGLE_CALENDAR, estado: 'caido' } as never],
    });

    render(
      <ThemeProvider>
        <PantallaMiDia onAgenda={jest.fn()} />
      </ThemeProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('midia-calendario-caida')).toBeTruthy());
    expect(screen.queryByTestId('midia-ver-agenda')).toBeNull();
  });

  it('AGCAID (control negativo): `nunca_conectado` -- sin catálogo con salud, «Ver agenda» sigue ofreciéndose', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'ok', calendario: { conectado: false, eventos: [] } });
    listarCatalogoMock.mockResolvedValue({ status: 'no_disponible' });

    render(
      <ThemeProvider>
        <PantallaMiDia onAgenda={jest.fn()} />
      </ThemeProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('midia-calendario-no-conectado')).toBeTruthy());
    expect(screen.getByTestId('midia-ver-agenda')).toBeTruthy();
  });
});

describe('PantallaMiDia — hitl (a.5): volver del chat con resultado cierra la tarjeta de origen', () => {
  function servidorConUnaTarjeta() {
    const estado: Record<string, string> = { p: 'pendiente' };
    leerMock.mockImplementation(async () => {
      const t = tarjetaDe('p', { texto: 'Hace 12 días que le mandaste el presupuesto a Lucía.', verbo: 'Mandarle un recordatorio' });
      return {
        status: 'ok' as const,
        tablero: {
          solapas: [
            { id: 'para_hoy' as const, titulo: 'Para hoy', tarjetas: estado.p === 'hecha' ? [] : [t] },
            { id: 'haciendo' as const, titulo: 'Haciendo', tarjetas: [] },
            { id: 'hecha' as const, titulo: 'Hechas', tarjetas: estado.p === 'hecha' ? [t] : [] },
          ],
        },
      };
    });
    cambiarEstadoMock.mockImplementation(async (id, nuevo) => {
      estado[id] = nuevo;
      return { status: 'ok' as const, tarjeta: tarjetaDe(id) as never };
    });
  }

  it('con `cierreDeAviso` marca la tarjeta `hecha` en el servidor, recarga y NO vuelve a ofrecerse en «Para hoy»', async () => {
    servidorConUnaTarjeta();
    const { rerender } = await montar();
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-p')).toBeTruthy());

    await rerender(
      <ThemeProvider>
        <PantallaMiDia cierreDeAviso={{ tarjetaId: 'p', n: 1 }} />
      </ThemeProvider>,
    );

    await waitFor(() => expect(cambiarEstadoMock).toHaveBeenCalledWith('p', 'hecha'));
    await waitFor(() => expect(screen.queryByTestId('midia-tarjeta-p')).toBeNull());
  });

  it('un re-render con el MISMO cierre no manda un segundo PATCH; uno nuevo (`n` mayor) sí', async () => {
    servidorConUnaTarjeta();
    const { rerender } = await montar({ cierreDeAviso: { tarjetaId: 'p', n: 1 } });
    await waitFor(() => expect(cambiarEstadoMock).toHaveBeenCalledTimes(1));

    await rerender(
      <ThemeProvider>
        <PantallaMiDia cierreDeAviso={{ tarjetaId: 'p', n: 1 }} />
      </ThemeProvider>,
    );
    expect(cambiarEstadoMock).toHaveBeenCalledTimes(1);

    await rerender(
      <ThemeProvider>
        <PantallaMiDia cierreDeAviso={{ tarjetaId: 'p', n: 2 }} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(cambiarEstadoMock).toHaveBeenCalledTimes(2));
  });

  it('🔴 sin `cierreDeAviso` no se toca ninguna tarjeta (volver del chat con el chip no resuelve nada)', async () => {
    servidorConUnaTarjeta();
    await montar();
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-p')).toBeTruthy());
    expect(cambiarEstadoMock).not.toHaveBeenCalled();
  });
});

describe('PantallaMiDia — SM-I1: resume, no gestiona', () => {
  const CRITICA = tarjetaDe('caida', {
    texto: 'Se cortó la conexión con Mercado Pago.',
    criticidad: 'critico',
    presentacion: {
      chip: null,
      kv: [],
      prosa: null,
      accion: { texto: 'Reconectar', destino: { tipo: 'conexion', id: 'mercadopago' } },
    },
  } as never);
  const conParaHoy = (tarjetas: readonly unknown[]) => ({
    status: 'ok' as const,
    tablero: {
      solapas: [
        { id: 'para_hoy' as const, titulo: 'Para hoy', tarjetas: tarjetas as never },
        { id: 'haciendo' as const, titulo: 'Haciendo', tarjetas: [] },
        { id: 'hecha' as const, titulo: 'Hechas', tarjetas: [tarjetaDe('vieja', { texto: 'Una que ya terminó.' })] as never },
      ],
    },
  });

  it('la cabecera lleva el wordmark y la fecha aunque la portada no haya cargado', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('midia-cabecera')).toBeTruthy());
    expect(within(screen.getByTestId('midia-cabecera')).getByTestId('midia-wordmark')).toBeTruthy();
    expect(within(screen.getByTestId('midia-cabecera')).getByTestId('midia-fecha')).toBeTruthy();
  });

  it('«Ahora» muestra la hora con «Ver agenda ›» al lado', async () => {
    await montar({ onAgenda: jest.fn() });
    await waitFor(() => expect(screen.getByTestId('midia-hora')).toBeTruthy());
    expect(screen.getByTestId('midia-hora').props.children).toMatch(/^\d{2}:\d{2}$/);
    expect(screen.getByText('Ahora')).toBeTruthy();
  });

  it('🔴 la hora de «Ahora» no queda vieja con la pantalla abierta', async () => {
    jest.useFakeTimers({ now: new Date(2026, 10, 2, 16, 12, 0) });
    try {
      await montar({ onAgenda: jest.fn() });
      await waitFor(() => expect(screen.getByTestId('midia-hora').props.children).toBe('16:12'));
      await act(async () => {
        jest.advanceTimersByTime(60_000);
      });
      expect(screen.getByTestId('midia-hora').props.children).toBe('16:13');
    } finally {
      jest.useRealTimers();
    }
  });

  it('un calendario `no_disponible` se lleva también el rótulo «Ahora»', async () => {
    leerCalendarioMock.mockResolvedValue({ status: 'no_disponible' });
    await montar();
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-t1')).toBeTruthy());
    expect(screen.queryByText('Ahora')).toBeNull();
  });

  it('«Para hoy» cuenta en singular, y «Ver tablero ›» abre Tu día', async () => {
    const onVerTablero = jest.fn();
    await montar({ onVerTablero });
    await waitFor(() => expect(screen.getByTestId('midia-para-hoy-cuenta').props.children).toBe('1 cosa'));
    await fireEvent.press(screen.getByTestId('midia-ver-tablero'));
    expect(onVerTablero).toHaveBeenCalledTimes(1);
  });

  it('«Para hoy» cuenta en plural', async () => {
    leerMock.mockResolvedValue(conParaHoy([tarjetaDe('a'), tarjetaDe('b')]));
    await montar();
    await waitFor(() => expect(screen.getByTestId('midia-para-hoy-cuenta').props.children).toBe('2 cosas'));
  });

  it('🔴 el rótulo «Para hoy · Ver tablero» sigue con el día vacío: es la puerta para anotar', async () => {
    leerMock.mockResolvedValue(conParaHoy([]));
    await montar({ onVerTablero: jest.fn() });
    await waitFor(() => expect(screen.getByTestId('midia-vacio')).toBeTruthy());
    expect(screen.getByTestId('midia-ver-tablero')).toBeTruthy();
    expect(screen.queryByTestId('midia-para-hoy-cuenta')).toBeNull();
  });

  it('🔴 el rótulo también sigue con el tablero caído', async () => {
    leerMock.mockResolvedValue({ status: 'no_disponible' });
    await montar({ onVerTablero: jest.fn() });
    await waitFor(() => expect(screen.getByTestId('midia-no-disponible')).toBeTruthy());
    expect(screen.getByTestId('midia-ver-tablero')).toBeTruthy();
  });

  it('sólo lista «Para hoy»: lo hecho vive en el tablero', async () => {
    leerMock.mockResolvedValue(conParaHoy([tarjetaDe('a')]));
    await montar();
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-a')).toBeTruthy());
    expect(screen.queryByTestId('midia-tarjeta-vieja')).toBeNull();
  });

  it('🔴 la primera arranca abierta y cerrarla se respeta', async () => {
    leerMock.mockResolvedValue(conParaHoy([{ ...CRITICA }, tarjetaDe('b')]));
    await montar({ onDestino: jest.fn() });
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-caida-accion')).toBeTruthy());
    expect(screen.queryByTestId('midia-tarjeta-b-verbo')).toBeNull();

    await fireEvent.press(screen.getByTestId('midia-tarjeta-caida'));
    expect(screen.queryByTestId('midia-tarjeta-caida-accion')).toBeNull();
    // Lo que abre el emprendedor reemplaza a la primera.
    await fireEvent.press(screen.getByTestId('midia-tarjeta-caida'));
    expect(screen.getByTestId('midia-tarjeta-caida-accion')).toBeTruthy();
  });

  it('🔴 lo crítico se actúa desde su tarjeta: sin banner, la acción lleva a su destino', async () => {
    const onDestino = jest.fn();
    leerMock.mockResolvedValue(conParaHoy([CRITICA]));
    await montar({ onDestino });
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-caida-accion')).toBeTruthy());
    expect(screen.queryByTestId('midia-alerta')).toBeNull();

    await fireEvent.press(screen.getByTestId('midia-tarjeta-caida-accion'));
    expect(onDestino).toHaveBeenCalledWith({ tipo: 'conexion', servicio: 'mercadopago' });
  });

  it('🔴 la tarjeta anotada NO se borra desde Mi día (orden del operador 2026-11-06): borrar vive en el tablero', async () => {
    leerMock.mockResolvedValue(conParaHoy([tarjetaDe('anotada', { texto: 'Pasar por el banco', regla: null, verbo: 'Borrar', categoria: 'tuyas', criticidad: 'sin_plazo' } as never)]));
    await montar();
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-anotada')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('midia-tarjeta-anotada'));
    expect(screen.queryByTestId('midia-tarjeta-anotada-verbo')).toBeNull();
    expect(screen.queryByText('Borrar')).toBeNull();
    expect(borrarTarjetaMiDia).not.toHaveBeenCalled();
  });

  it('🔴 lo de gestionar NO está acá: ni solapas, ni chips, ni alta, ni swipe', async () => {
    leerMock.mockResolvedValue(conParaHoy([tarjetaDe('a', { categoria: 'presupuestos' } as never)]));
    await montar();
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-a')).toBeTruthy());
    expect(screen.queryByTestId('midia-solapas')).toBeNull();
    expect(screen.queryByTestId('midia-chips')).toBeNull();
    expect(screen.queryByTestId('midia-alta')).toBeNull();
    expect(screen.queryByTestId('midia-tarjeta-a-borrar')).toBeNull();
    expect(screen.queryByTestId('midia-tarjeta-a-avanzar')).toBeNull();
  });
});
describe('PantallaMiDia — SM-N38: la reserva del dock va DENTRO del scroll', () => {
  it('pie es descendiente de midia-scroll (la lista sigue bajo el campo, como en el chat), no un hermano debajo', async () => {
    const { Text } = require('react-native');
    await montar({ pie: <Text testID="midia-pie-prueba">reserva</Text> });
    const scroll = screen.getByTestId('midia-scroll');
    // Mecanismo: si volviera a ser hermano del scroll, el viewport terminaría en el borde de la reserva y la
    // lista se cortaría con canto duro sobre una franja vacía (lo que el operador lee como «fondo»).
    expect(within(scroll).getByTestId('midia-pie-prueba')).toBeTruthy();
  });
});
describe('PantallaMiDia — la tarjeta anotada a mano se resuelve acá (Martin 15/11)', () => {
  async function abrirManual() {
    leerMock.mockResolvedValue({
      status: 'ok',
      tablero: tableroCon([tarjetaDe('m', { regla: null, texto: 'Comprar cinta aisladora' }), tarjetaDe('d')]),
    });
    await montar();
    // La primera de «Para hoy» ya nace desplegada: no hace falta tocarla.
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-m-manual')).toBeTruthy());
  }

  it('desplegada ofrece Realizado y Borrar; una del detector no', async () => {
    await abrirManual();
    expect(screen.getByTestId('midia-tarjeta-m-realizado')).toBeTruthy();
    expect(screen.getByTestId('midia-tarjeta-m-borrar-manual')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('midia-tarjeta-d'));
    expect(screen.queryByTestId('midia-tarjeta-d-realizado')).toBeNull();
  });

  it('«Realizado» la pasa a hecha en el servidor y vuelve a leer el tablero', async () => {
    await abrirManual();
    const lecturas = leerMock.mock.calls.length;
    await fireEvent.press(screen.getByTestId('midia-tarjeta-m-realizado'));
    await waitFor(() => expect(cambiarEstadoMock).toHaveBeenCalledWith('m', 'hecha'));
    await waitFor(() => expect(leerMock.mock.calls.length).toBeGreaterThan(lecturas));
  });

  it('«Borrar» pregunta antes, y «Sí» la borra en el servidor', async () => {
    await abrirManual();
    await fireEvent.press(screen.getByTestId('midia-tarjeta-m-borrar-manual'));
    await fireEvent.press(screen.getByTestId('midia-tarjeta-m-borrar-si'));
    expect(borrarMock).not.toHaveBeenCalled();
    await act(() => new Promise<void>((listo) => setTimeout(listo, ACOMODAR_MS + 50)));
    await fireEvent.press(screen.getByTestId('midia-tarjeta-m-borrar-si'));
    await waitFor(() => expect(borrarMock.mock.calls).toEqual([['m']]));
  });

  it('dos anotadas: preguntar por una cierra la otra', async () => {
    leerMock.mockResolvedValue({
      status: 'ok',
      tablero: tableroCon([tarjetaDe('m', { regla: null }), tarjetaDe('n', { regla: null })]),
    });
    await montar();
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-m-manual')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('midia-tarjeta-m-borrar-manual'));
    await fireEvent.press(screen.getByTestId('midia-tarjeta-n'));
    await fireEvent.press(screen.getByTestId('midia-tarjeta-n-borrar-manual'));
    expect(screen.queryByTestId('midia-tarjeta-m-borrar-si')).toBeNull();
    expect(screen.getByTestId('midia-tarjeta-n-borrar-si')).toBeTruthy();
    expect(borrarMock).not.toHaveBeenCalled();
  });

  it('no ofrece «Editar»: el formulario no guardaba', async () => {
    await abrirManual();
    expect(screen.queryByTestId('midia-tarjeta-m-editar')).toBeNull();
    expect(screen.queryByTestId('midia-tarjeta-m-edicion')).toBeNull();
    expect(screen.queryByText('Editar')).toBeNull();
  });
});

describe('PantallaMiDia — no pudo cargar (E1.33a)', () => {
  const PORTADA: Portada = {
    caja: { saldo: '286000.00', moneda: 'ARS', fechaCorte: null, variacionPct: null, incompleta: false },
    mes: { ingresos: '300000.00', gastos: '14000.00', rentabilidad: null, facturado: null, cobrado: null },
    serieMensual: [],
    mejoresClientes: [],
    porCobrar: { total: null, vencido: null },
  };
  afterEach(() => {
    leerPortadaMock.mockReset();
    leerCalendarioMock.mockReset();
  });

  it('ofrece probar de nuevo, y si la segunda lectura anda muestra las tarjetas', async () => {
    jest.clearAllMocks();
    leerMock.mockResolvedValueOnce({ status: 'no_disponible' }).mockResolvedValue({ status: 'ok', tablero: TABLERO });
    leerCalendarioMock.mockResolvedValue({ status: 'no_disponible' });
    listarCatalogoMock.mockResolvedValue({ status: 'no_disponible' });
    await render(
      <ThemeProvider>
        <PantallaMiDia />
      </ThemeProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('midia-no-disponible')).toHaveTextContent('No pudimos cargar tu día.'));
    expect(screen.queryByText(/todavía no está disponible/)).toBeNull();
    await fireEvent.press(screen.getByTestId('midia-no-disponible-reintentar'));

    await waitFor(() => expect(screen.getByText('El trabajo de la panadería te dejó $8.000 en contra.')).toBeTruthy());
    expect(screen.queryByTestId('midia-no-disponible')).toBeNull();
    expect(leerMock).toHaveBeenCalledTimes(2);
  });

  it('vuelve todo, no sólo la lista: En caja, la agenda y las conexiones (E1.146)', async () => {
    jest.clearAllMocks();
    leerMock.mockResolvedValueOnce({ status: 'no_disponible' }).mockResolvedValue({ status: 'ok', tablero: TABLERO });
    leerPortadaMock.mockResolvedValueOnce({ status: 'no_disponible' }).mockResolvedValue({ status: 'ok', portada: PORTADA });
    leerCalendarioMock.mockResolvedValue({ status: 'no_disponible' });
    listarCatalogoMock.mockResolvedValue({ status: 'no_disponible' });
    await montar();
    await waitFor(() => expect(screen.getByTestId('midia-no-disponible-reintentar')).toBeTruthy());
    expect(screen.queryByTestId('midia-portada')).toBeNull();
    await fireEvent.press(screen.getByTestId('midia-no-disponible-reintentar'));
    await waitFor(() => expect(screen.getByTestId('midia-portada')).toBeTruthy());
    expect([leerMock, leerPortadaMock, leerCalendarioMock, listarCatalogoMock].map((m) => m.mock.calls.length)).toEqual([2, 2, 2, 2]);
  });

  it('una lectura que no contesta no deja el botón en «Probando…» (E1.146)', async () => {
    jest.clearAllMocks();
    leerMock.mockResolvedValue({ status: 'no_disponible' });
    leerCalendarioMock.mockReturnValue(new Promise(() => {}));
    listarCatalogoMock.mockResolvedValue({ status: 'no_disponible' });
    await montar();
    await waitFor(() => expect(screen.getByTestId('midia-no-disponible-reintentar')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('midia-no-disponible-reintentar'));
    await waitFor(() => expect(leerMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText('Probar de nuevo')).toBeTruthy());
  });
});

describe('PantallaMiDia — cuando el pedido no llega (E1.135)', () => {
  let alerta: jest.SpyInstance;
  beforeEach(() => {
    alerta = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    cambiarEstadoMock.mockRejectedValue(new TypeError('Network request failed'));
    leerMock.mockResolvedValue({ status: 'ok', tablero: tableroCon([tarjetaDe('m', { regla: null })]) });
  });
  afterEach(() => alerta.mockRestore());

  it('«Realizado» sin conexión avisa', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('midia-tarjeta-m-realizado')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('midia-tarjeta-m-realizado'));
    await waitFor(() =>
      expect(alerta.mock.calls).toEqual([['No pudimos confirmar el cambio', 'Probá de nuevo en un momento.']]),
    );
  });

  it('el cierre que vuelve del chat, sin conexión, avisa y manda a reintentar desde el tablero', async () => {
    await montar({ cierreDeAviso: { tarjetaId: 'm', n: 1 } });
    await waitFor(() =>
      expect(alerta.mock.calls).toEqual([['No pudimos confirmar el cambio', 'Probá de nuevo desde el tablero.']]),
    );
  });

  it('el cierre desde el chat con la cuenta cambiada no avisa nada', async () => {
    cambiarEstadoMock.mockRejectedValue(Object.assign(new Error('x'), { name: 'SesionCambiadaError' }));
    await montar({ cierreDeAviso: { tarjetaId: 'm', n: 1 } });
    await waitFor(() => expect(cambiarEstadoMock).toHaveBeenCalled());
    await act(async () => {});
    expect(alerta).not.toHaveBeenCalled();
  });
});

describe('PantallaMiDia — se recupera sola al volver internet (E1.149)', () => {
  const [PRIMERA, SEGUNDA, TERCERA] = ESPERAS_REINTENTO_MS;
  const avanzar = (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
  const llamadas = () => [leerMock, leerPortadaMock, leerCalendarioMock, listarCatalogoMock].map((m) => m.mock.calls.length);
  const PORTADA: Portada = {
    caja: { saldo: '286000.00', moneda: 'ARS', fechaCorte: null, variacionPct: null, incompleta: false },
    mes: { ingresos: '300000.00', gastos: '14000.00', rentabilidad: null, facturado: null, cobrado: null },
    serieMensual: [],
    mejoresClientes: [],
    porCobrar: { total: null, vencido: null },
  };
  const estadoApp = Object.getOwnPropertyDescriptor(AppState, 'currentState');
  const oyentes = new Set<(e: 'active' | 'background') => void>();
  const avisar = (e: 'active' | 'background') => oyentes.forEach((fn) => fn(e));

  beforeEach(() => {
    oyentes.clear();
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_tipo, fn) => {
      oyentes.add(fn);
      return { remove: () => void oyentes.delete(fn) } as ReturnType<typeof AppState.addEventListener>;
    });
    [leerMock, leerPortadaMock, leerCalendarioMock, listarCatalogoMock].forEach((m) => m.mockReset());
    leerPortadaMock.mockResolvedValue({ status: 'no_disponible' });
    leerCalendarioMock.mockResolvedValue({ status: 'no_disponible' });
    listarCatalogoMock.mockResolvedValue({ status: 'no_disponible' });
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
    if (estadoApp) Object.defineProperty(AppState, 'currentState', estadoApp);
  });

  it('sin tocar nada vuelve el tablero y, una sola vez, todo lo demás', async () => {
    leerMock.mockRejectedValueOnce(new TypeError('Network request failed')).mockResolvedValue({ status: 'ok', tablero: TABLERO });
    leerPortadaMock.mockReset();
    leerPortadaMock.mockRejectedValueOnce(new TypeError('Network request failed')).mockResolvedValue({ status: 'ok', portada: PORTADA });
    await montar();
    await avanzar(0);
    expect(screen.getByTestId('midia-no-disponible')).toBeTruthy();
    await avanzar(PRIMERA - 1);
    expect(llamadas()).toEqual([1, 1, 1, 1]);
    await avanzar(1);
    expect(screen.queryByTestId('midia-no-disponible')).toBeNull();
    expect(screen.getByTestId('midia-portada')).toBeTruthy();
    expect(llamadas()).toEqual([2, 2, 2, 2]);
    await avanzar(10 * TERCERA);
    expect(llamadas()).toEqual([2, 2, 2, 2]);
  });

  it('mientras no vuelve pide sólo el tablero, cada vez más espaciado, y el aviso sigue a la vista', async () => {
    leerMock.mockRejectedValue(new TypeError('Network request failed'));
    await montar();
    await avanzar(0);
    await avanzar(PRIMERA);
    expect(leerMock).toHaveBeenCalledTimes(2);
    await avanzar(SEGUNDA - 1);
    expect(leerMock).toHaveBeenCalledTimes(2);
    await avanzar(1);
    expect(leerMock).toHaveBeenCalledTimes(3);
    await avanzar(TERCERA);
    await avanzar(TERCERA);
    expect(llamadas()).toEqual([5, 1, 1, 1]);
    expect(screen.getByText('Probar de nuevo')).toBeTruthy();
  });

  it('en segundo plano no pide nada; al volver pide enseguida y empieza de nuevo las esperas', async () => {
    leerMock.mockResolvedValue({ status: 'no_disponible' });
    await montar();
    await avanzar(0);
    Object.defineProperty(AppState, 'currentState', { value: 'background', configurable: true });
    await act(async () => avisar('background'));
    await avanzar(5 * TERCERA);
    expect(leerMock).toHaveBeenCalledTimes(1);
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
    await act(async () => avisar('active'));
    expect(leerMock).toHaveBeenCalledTimes(2);
    await avanzar(SEGUNDA);
    expect(leerMock).toHaveBeenCalledTimes(3);
    await act(async () => avisar('active'));
    expect(leerMock).toHaveBeenCalledTimes(4);
    await avanzar(SEGUNDA);
    expect(leerMock).toHaveBeenCalledTimes(5);
  });

  it('con un pedido andando no suma otro; uno colgado no lo frena para siempre; al salir se corta', async () => {
    leerMock.mockResolvedValueOnce({ status: 'no_disponible' }).mockReturnValue(new Promise(() => {}));
    const vista = await montar();
    await avanzar(0);
    await avanzar(PRIMERA);
    expect(leerMock).toHaveBeenCalledTimes(2);
    await avanzar(PEDIDO_PERDIDO_MS - 1);
    await act(async () => avisar('active'));
    expect(leerMock).toHaveBeenCalledTimes(2);
    await avanzar(1);
    await act(async () => avisar('active'));
    expect(leerMock).toHaveBeenCalledTimes(3);
    await vista.unmount();
    await avanzar(5 * TERCERA);
    expect([jest.getTimerCount(), oyentes.size]).toEqual([0, 0]);
  });

  it('una lectura vieja del tablero que contesta tarde no tapa a la nueva', async () => {
    let vieja!: (r: Awaited<ReturnType<typeof leerTablero>>) => void;
    leerMock.mockReturnValueOnce(new Promise((r) => (vieja = r))).mockResolvedValue({ status: 'ok', tablero: tableroCon([tarjetaDe('nueva')]) });
    // El cierre que vuelve del chat mueve la tarjeta y relee: es la segunda lectura.
    await montar({ cierreDeAviso: { tarjetaId: 'vieja', n: 1 } });
    await avanzar(0);
    expect(screen.getByTestId('midia-tarjeta-nueva')).toBeTruthy();
    await act(async () => vieja({ status: 'ok', tablero: tableroCon([tarjetaDe('vieja')]) }));
    expect(screen.getByTestId('midia-tarjeta-nueva')).toBeTruthy();
    expect(screen.queryByTestId('midia-tarjeta-vieja')).toBeNull();
  });

  it('una lectura vieja del calendario que contesta tarde no tapa a la nueva', async () => {
    let vieja!: (r: Awaited<ReturnType<typeof leerCalendario>>) => void;
    leerMock.mockResolvedValueOnce({ status: 'no_disponible' }).mockResolvedValue({ status: 'ok', tablero: TABLERO });
    leerCalendarioMock.mockReset();
    leerCalendarioMock
      .mockReturnValueOnce(new Promise((r) => (vieja = r)))
      .mockResolvedValue({ status: 'ok', calendario: { conectado: true, eventos: [] } });
    await montar();
    await avanzar(0);
    await avanzar(PRIMERA);
    expect(screen.getByTestId('midia-calendario-vacio')).toBeTruthy();
    await act(async () => vieja({ status: 'no_disponible' }));
    expect(screen.getByTestId('midia-calendario-vacio')).toBeTruthy();
  });
});
