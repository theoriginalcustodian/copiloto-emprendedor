import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

jest.mock('expo-router', () => ({
  router: { push: jest.fn(), back: jest.fn() },
  useFocusEffect: jest.fn(),
}));

/** Partial mock: sólo la red. El parseo, el clamp de 14 días y la franja se prueban en core. */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, leerAgenda: jest.fn(), leerVencimientos: jest.fn(), listarCatalogo: jest.fn() };
});

import { router } from 'expo-router';

import { KEY_GOOGLE_CALENDAR, TEXTO_NUEVO_EVENTO, leerAgenda, leerVencimientos, listarCatalogo, type AgendaMiDia } from '@copiloto/core';

import { tomarPendiente } from '../chat/mensajePendiente';
import { ThemeProvider } from '../../theme/ThemeProvider';
import { PantallaAgenda, posicionAhora } from './PantallaAgenda';

const mockLeer = leerAgenda as jest.MockedFunction<typeof leerAgenda>;
const mockListarCatalogo = listarCatalogo as jest.MockedFunction<typeof listarCatalogo>;
const mockVenc = leerVencimientos as jest.MockedFunction<typeof leerVencimientos>;

const AGENDA: AgendaMiDia = {
  conectado: true,
  grupos: [
    { id: 'hoy', titulo: 'Hoy', eventos: [] },
    {
      id: 'manana',
      titulo: 'Mañana',
      eventos: [
        { id: 'ev1', titulo: 'Reunión con Ana', inicioCrudo: '2026-09-22T10:00:00-03:00', finCrudo: '2026-09-22T11:00:00-03:00', diaCompleto: false },
      ],
    },
    { id: 'semana', titulo: 'Esta semana', eventos: [] },
    {
      id: 'sin_hora',
      titulo: 'Sin hora',
      eventos: [{ id: 'ev2', titulo: 'Vence monotributo', inicioCrudo: '2026-09-25', finCrudo: '2026-09-26', diaCompleto: true }],
    },
  ],
};

async function montar() {
  return render(
    <ThemeProvider>
      <PantallaAgenda />
    </ThemeProvider>,
  );
}

describe('PantallaAgenda (BL-J13)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    tomarPendiente();
    mockLeer.mockResolvedValue({ status: 'ok', agenda: AGENDA });
    mockListarCatalogo.mockResolvedValue({ status: 'ok', servicios: [] });
    mockVenc.mockResolvedValue({ status: 'ok', vencimientos: [] });
  });

  describe('SM-P20: ubicación del evento y «Vencen esta semana»', () => {
    it('la ubicación se suma al detalle del evento; sin ubicación no se agrega nada', async () => {
      mockLeer.mockResolvedValue({
        status: 'ok',
        agenda: {
          ...AGENDA,
          grupos: AGENDA.grupos.map((g) =>
            g.id === 'manana'
              ? { ...g, eventos: [{ ...g.eventos[0]!, ubicacion: 'Oficina Centro' }] }
              : g,
          ),
        },
      });
      await montar();
      await waitFor(() => expect(screen.getByTestId('agenda-evento-ev1')).toBeTruthy());
      // La fuente («Google Calendar») ya la dice la línea de estado: el detalle es sólo lo propio del evento.
      expect(screen.getByTestId('agenda-evento-ev1')).toHaveTextContent(/Oficina Centro/);
      expect(screen.getByTestId('agenda-evento-ev1')).not.toHaveTextContent(/Google Calendar/);
      expect(screen.getByTestId('agenda-evento-ev2')).not.toHaveTextContent(/·\s*$/);
    });

    it('lista CAE, certificado ilegible y lo ya vencido, cada uno con su plazo', async () => {
      mockVenc.mockResolvedValue({
        status: 'ok',
        vencimientos: [
          { tipo: 'cae', id: '7', titulo: 'CAE de la factura N° 3', fecha: '2026-11-01', dias: -6, vencido: true },
          { tipo: 'cae', id: '12', titulo: 'CAE de la factura N° 5', fecha: '2026-11-09', dias: 2, vencido: false },
          { tipo: 'certificado', id: '20111111112', titulo: 'No se pudo leer el certificado de ARCA', fecha: null, dias: null, vencido: false },
        ],
      });
      await montar();
      await waitFor(() => expect(screen.getByTestId('agenda-vencimientos')).toBeTruthy());
      expect(screen.getByTestId('agenda-vencimiento-cae-7')).toHaveTextContent(/Venció hace 6 días/);
      expect(screen.getByTestId('agenda-vencimiento-cae-12')).toHaveTextContent(/Vence en 2 días · 9 nov 2026/);
      expect(screen.getByTestId('agenda-vencimiento-certificado-20111111112')).toHaveTextContent(/Sin fecha legible/);
      // Principio de mes: no se corre al mes anterior por el huso.
      expect(screen.getByTestId('agenda-vencimiento-cae-7')).toHaveTextContent(/· 1 nov 2026/);
    });

    it('sin vencimientos la sección no aparece', async () => {
      await montar();
      await waitFor(() => expect(screen.getByTestId('agenda-grupo-hoy')).toBeTruthy());
      expect(screen.queryByTestId('agenda-vencimientos')).toBeNull();
    });

    it('con el endpoint caído la sección no aparece y la Agenda sigue', async () => {
      mockVenc.mockResolvedValue({ status: 'no_disponible' });
      await montar();
      await waitFor(() => expect(screen.getByTestId('agenda-grupo-hoy')).toBeTruthy());
      expect(mockVenc).toHaveBeenCalled();
      expect(screen.queryByTestId('agenda-vencimientos')).toBeNull();
    });
  });

  it('pinta los 4 grupos con el título del backend y el estado vacío de cada uno', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('agenda-grupo-hoy')).toBeTruthy());
    expect(screen.getByTestId('agenda-grupo-hoy')).toHaveTextContent(/Hoy/);
    expect(screen.getByTestId('agenda-grupo-manana')).toHaveTextContent(/Mañana/);
    expect(screen.getByTestId('agenda-grupo-semana')).toHaveTextContent(/Esta semana/);
    expect(screen.getByTestId('agenda-grupo-sin_hora')).toHaveTextContent(/Sin hora/);
    // Martin 15/11: «Hoy» es una lista como los demás; vacío, lo dice.
    expect(screen.getByTestId('agenda-grupo-hoy-vacio')).toHaveTextContent('Nada agendado para hoy.');
    expect(screen.getByTestId('agenda-grupo-semana-vacio')).toBeTruthy();
    expect(screen.queryByTestId('agenda-grupo-manana-vacio')).toBeNull();
  });

  it('cada evento muestra su franja: horaria o «Todo el día»', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('agenda-evento-ev1')).toBeTruthy());
    expect(screen.getByTestId('agenda-evento-ev1')).toHaveTextContent(/Reunión con Ana/);
    // Mañana es lista (prototipo): la columna izquierda lleva la hora de inicio.
    expect(screen.getByTestId('agenda-evento-ev1')).toHaveTextContent(/\d{1,2}:\d{2}/);
    expect(screen.getByTestId('agenda-evento-ev2')).toHaveTextContent(/Todo el día/);
  });

  it('sin conectar: ofrece conectar y NUNCA dice que no hay eventos', async () => {
    mockLeer.mockResolvedValue({ status: 'ok', agenda: { ...AGENDA, conectado: false } });
    await montar();
    await waitFor(() => expect(screen.getByTestId('agenda-no-conectado')).toHaveTextContent(/Conectá Google Calendar/));
    expect(screen.queryByTestId('agenda-grupo-hoy')).toBeNull();
    expect(screen.queryByText(/Nada por acá/)).toBeNull();
  });

  describe('BL-V23 (mobile): desempate "nunca conectada" vs "caída"', () => {
    it('conectado:true → sigue pintando la agenda como hoy (no-regresión)', async () => {
      mockListarCatalogo.mockResolvedValue({
        status: 'ok',
        servicios: [{ key: KEY_GOOGLE_CALENDAR, estado: 'caido' } as never],
      });
      await montar();
      await waitFor(() => expect(screen.getByTestId('agenda-grupo-hoy')).toBeTruthy());
      expect(screen.queryByTestId('agenda-no-conectado')).toBeNull();
      expect(screen.queryByTestId('agenda-calendario-caida')).toBeNull();
    });

    it('catálogo dice `nunca_conectado` (o sin catálogo): CONTROL NEGATIVO — dice "Conectá", no "Reconectar"', async () => {
      mockLeer.mockResolvedValue({ status: 'ok', agenda: { ...AGENDA, conectado: false } });
      mockListarCatalogo.mockResolvedValue({
        status: 'ok',
        servicios: [{ key: KEY_GOOGLE_CALENDAR, estado: 'nunca_conectado' } as never],
      });
      await montar();
      await waitFor(() => expect(screen.getByTestId('agenda-no-conectado')).toHaveTextContent(/Conectá Google Calendar/));
      expect(screen.queryByTestId('agenda-calendario-caida')).toBeNull();
    });

    it('catálogo dice `caido`: ofrece "Reconectar", no "Conectá"', async () => {
      mockLeer.mockResolvedValue({ status: 'ok', agenda: { ...AGENDA, conectado: false } });
      mockListarCatalogo.mockResolvedValue({
        status: 'ok',
        servicios: [{ key: KEY_GOOGLE_CALENDAR, estado: 'caido' } as never],
      });
      await montar();
      await waitFor(() =>
        expect(screen.getByTestId('agenda-calendario-caida')).toHaveTextContent(/Se cayó la conexión con Google Calendar/),
      );
      expect(screen.getByText(/Reconectala/)).toBeTruthy();
      expect(screen.queryByTestId('agenda-no-conectado')).toBeNull();
    });

    it('sin catálogo (fail-soft): degrada a "Conectá", no inventa una caída', async () => {
      mockLeer.mockResolvedValue({ status: 'ok', agenda: { ...AGENDA, conectado: false } });
      mockListarCatalogo.mockResolvedValue({ status: 'no_disponible' });
      await montar();
      await waitFor(() => expect(screen.getByTestId('agenda-no-conectado')).toBeTruthy());
      expect(screen.queryByTestId('agenda-calendario-caida')).toBeNull();
    });
  });

  it('endpoint caído (o 400): avisa y deja reintentar, no rompe', async () => {
    mockLeer.mockResolvedValueOnce({ status: 'no_disponible' });
    await montar();
    await waitFor(() => expect(screen.getByTestId('agenda-no-disponible')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('agenda-reintentar'));
    await waitFor(() => expect(screen.getByTestId('agenda-grupo-hoy')).toBeTruthy());
    expect(mockLeer).toHaveBeenCalledTimes(2);
    // E1.146: si se cayó la red se cayó todo; también se vuelve a pedir lo que no es la agenda.
    expect([mockListarCatalogo, mockVenc].map((m) => m.mock.calls.length)).toEqual([2, 2]);
  });

  it('unos vencimientos viejos que contestan tarde no tapan a los nuevos (E1.149)', async () => {
    let vieja!: (r: Awaited<ReturnType<typeof leerVencimientos>>) => void;
    const vencimientos = [{ tipo: 'cae' as const, id: '7', titulo: 'CAE de la factura N° 3', fecha: '2026-11-01', dias: -6, vencido: true }];
    mockLeer.mockResolvedValueOnce({ status: 'no_disponible' });
    mockVenc.mockReturnValueOnce(new Promise((r) => (vieja = r))).mockResolvedValue({ status: 'ok', vencimientos });
    await montar();
    await waitFor(() => expect(screen.getByTestId('agenda-no-disponible')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('agenda-reintentar'));
    await waitFor(() => expect(screen.getByTestId('agenda-vencimientos')).toBeTruthy());
    await act(async () => vieja({ status: 'no_disponible' }));
    expect(screen.getByTestId('agenda-vencimientos')).toBeTruthy();
  });

  it('una agenda vieja que contesta tarde no tapa a la nueva (E1.149)', async () => {
    let vieja!: (r: Awaited<ReturnType<typeof leerAgenda>>) => void;
    mockLeer.mockResolvedValueOnce({ status: 'no_disponible' }).mockReturnValueOnce(new Promise((r) => (vieja = r)));
    await montar();
    await waitFor(() => expect(screen.getByTestId('agenda-no-disponible')).toBeTruthy());
    const boton = screen.getByTestId('agenda-reintentar');
    // Dos toques antes de que la pantalla se redibuje: el segundo pedido es el que vale.
    await act(async () => {
      boton.props.onClick?.({ nativeEvent: {} });
      boton.props.onClick?.({ nativeEvent: {} });
    });
    expect(mockLeer).toHaveBeenCalledTimes(3);
    await act(async () => vieja({ status: 'no_disponible' }));
    expect(screen.queryByTestId('agenda-no-disponible')).toBeNull();
  });

  it('🔴 «Nuevo evento» deja el pedido para el CHAT PRINCIPAL y cierra el glass (no escribe en Calendar)', async () => {
    await montar();
    await fireEvent.press(screen.getByTestId('agenda-nuevo-evento'));
    expect(router.back).toHaveBeenCalledTimes(1);
    expect(tomarPendiente()).toBe(TEXTO_NUEVO_EVENTO);
  });

  it('SM-N34: «Nuevo evento» es una píldora con ícono «+» junto a «Hoy» y el estado lleva su punto', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('agenda-estado-punto', { includeHiddenElements: true })).toBeTruthy());
    expect(screen.getByText('Nuevo evento')).toBeTruthy();
  });

  it('«Hoy» es una lista: cada evento dice cuánto falta o que ya pasó; Mañana no lleva ese dato', async () => {
    const hace = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();
    mockLeer.mockResolvedValue({
      status: 'ok',
      agenda: {
        conectado: true,
        grupos: [
          {
            id: 'hoy',
            titulo: 'Hoy',
            eventos: [
              { id: 'pasado', titulo: 'Ya pasó', inicioCrudo: hace(-3), finCrudo: null, diaCompleto: false },
              { id: 'futuro', titulo: 'Falta', inicioCrudo: hace(3), finCrudo: null, diaCompleto: false },
            ],
          },
          { id: 'manana', titulo: 'Mañana', eventos: [{ id: 'm1', titulo: 'Mañana', inicioCrudo: hace(26), finCrudo: null, diaCompleto: false }] },
          { id: 'semana', titulo: 'Esta semana', eventos: [] },
          { id: 'sin_hora', titulo: 'Sin hora', eventos: [] },
        ],
      },
    });
    await montar();
    await waitFor(() => expect(screen.getByTestId('agenda-evento-pasado')).toBeTruthy());
    // La línea del ahora (Google Calendar) cruza la lista de hoy una sola vez, entre lo pasado y lo que viene.
    expect(screen.getAllByTestId('agenda-linea-ahora')).toHaveLength(1);
    expect(screen.getByTestId('agenda-grupo-hoy')).toContainElement(screen.getByTestId('agenda-linea-ahora'));
    expect(screen.getByTestId('agenda-grupo-manana')).not.toContainElement(screen.getByTestId('agenda-linea-ahora'));
    expect(screen.getByTestId('agenda-dia-hoy')).toHaveTextContent(String(new Date().getDate()));
    expect(screen.getByTestId('agenda-evento-pasado')).toHaveTextContent(/Ya pasó/);
    expect(screen.getByTestId('agenda-evento-futuro')).toHaveTextContent(/En 3 h|En 2 h 59 min/);
    expect(screen.getByTestId('agenda-evento-m1')).not.toHaveTextContent(/En \d/);
  });

  it('la línea del ahora va antes del primer evento con hora que no pasó; al final si pasaron todos; sin horas, no va', () => {
    const ahora = new Date(2026, 10, 15, 12, 0).getTime();
    const ev = (id: string, h: number | null) => ({
      id,
      titulo: id,
      inicioCrudo: h == null ? '2026-11-15' : new Date(2026, 10, 15, h, 0).toISOString(),
      finCrudo: null,
      diaCompleto: h == null,
    });
    expect(posicionAhora([ev('dia', null), ev('a', 8), ev('b', 15)] as never, ahora)).toBe(2);
    expect(posicionAhora([ev('a', 8), ev('b', 9)] as never, ahora)).toBe(2);
    expect(posicionAhora([ev('b', 15)] as never, ahora)).toBe(0);
    expect(posicionAhora([ev('dia', null)] as never, ahora)).toBeNull();
  });

  it('mapeo `agenda`: subtítulo del prototipo y «Google Calendar conectada» sólo con Calendar conectado', async () => {
    await montar();
    expect(screen.getByTestId('agenda-intro').props.children).toBe('Tus eventos y lo que vence, en la misma línea.');
    await waitFor(() => expect(screen.getByTestId('agenda-estado').props.children).toBe('Google Calendar conectada'));
  });
});
