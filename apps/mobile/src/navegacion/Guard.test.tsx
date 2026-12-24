import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as Linking from 'expo-linking';
import { Alert, Text } from 'react-native';

/**
 * `Guard` (K-14 / BL-X8 resto, ANEXO 2026-09-22): único punto de montaje del onboarding conversacional
 * en mobile. Este test cubre SÓLO el cableado (`flag false → onboarding` / `flag true → app`), no el
 * contenido del hilo — eso ya lo cubre `src/modules/onboarding/PantallaOnboarding.test.tsx`. Por eso
 * `PantallaOnboarding` se mockea acá: un stub liviano que expone un botón `onTerminar`.
 *
 * 🔴 Vive en `src/`, no en `app/`: `app/` es el árbol de rutas de expo-router y un `*.test.tsx` ahí
 * adentro entra al bundle como pantalla y tumba la app en device (ver `appSoloRutas.test.ts`, incidente
 * 2026-07-21). El import cruza a `../../app/_layout`, el archivo no.
 */
jest.mock('expo-router', () => ({
  usePathname: () => '/',
  Stack: Object.assign(() => null, { Screen: () => null }),
}));
jest.mock('@expo-google-fonts/inter', () => ({ useFonts: () => [true] }));
jest.mock('../modules/fallas/EnviadorDeFallas', () => ({ EnviadorDeFallas: () => null }));
jest.mock('../modules/actualizacion/AvisoActualizacion', () => ({ AvisoActualizacion: () => null }));
jest.mock('expo-linking', () => ({
  ...jest.requireActual('expo-linking'),
  getInitialURL: jest.fn(),
  addEventListener: jest.fn(),
}));
jest.mock('@copiloto/core', () => ({
  ...jest.requireActual('@copiloto/core'),
  completarMercadoPago: jest.fn(),
}));

const mockUseSession = jest.fn();
jest.mock('../modules/auth', () => {
  const { Text } = require('react-native');
  return {
    useSession: () => mockUseSession(),
    EntradaSesion: () => <Text>entrada-sesion</Text>,
    SessionProvider: ({ children }: { children: React.ReactNode }) => children,
  };
});

jest.mock('../modules/splash/EntradaDiaria', () => {
  const { Text } = require('react-native');
  return { EntradaDiaria: () => <Text testID="entrada-diaria">entrada-diaria</Text> };
});

jest.mock('../modules/onboarding', () => {
  const { Pressable, Text } = require('react-native');
  return {
    PantallaOnboarding: ({ onTerminar }: { onTerminar: () => void }) => (
      <Pressable testID="onboarding-stub-terminar" onPress={onTerminar}>
        <Text>onboarding-stub</Text>
      </Pressable>
    ),
  };
});

import { completarMercadoPago, conSessionIdActividad, dejarPendiente, fijarSessionIdActividad, tomarPendiente } from '@copiloto/core';

import LayoutRaiz, { Guard } from '../../app/_layout';
import { dejarAvisoParaElChat, tomarAvisoParaElChat } from './avisoParaElChat';
import { pedirTutorial, tomarTutorialPendiente } from '../shell/tutorialPendiente';

async function montar() {
  return render(
    <Guard>
      <Text testID="app-children">app-real</Text>
    </Guard>,
  );
}

describe('Guard (app/_layout.tsx) — único punto de montaje del onboarding en mobile', () => {
  beforeEach(() => {
    mockUseSession.mockReset();
  });

  it('verificando: muestra EntradaDiaria, no el onboarding ni la app', async () => {
    mockUseSession.mockReturnValue({ estado: 'verificando', me: null });
    await montar();
    expect(screen.getByTestId('entrada-diaria')).toBeTruthy();
    expect(screen.queryByTestId('onboarding-stub-terminar')).toBeNull();
    expect(screen.queryByTestId('app-children')).toBeNull();
  });

  it('anon: muestra EntradaSesion, no el onboarding ni la app', async () => {
    mockUseSession.mockReturnValue({ estado: 'anon', me: null });
    await montar();
    expect(screen.getByText('entrada-sesion')).toBeTruthy();
    expect(screen.queryByTestId('onboarding-stub-terminar')).toBeNull();
    expect(screen.queryByTestId('app-children')).toBeNull();
  });

  it('autenticado + onboarding_completado=false → onboarding, no la app', async () => {
    mockUseSession.mockReturnValue({ estado: 'autenticado', me: { onboarding_completado: false } });
    await montar();
    expect(screen.getByTestId('onboarding-stub-terminar')).toBeTruthy();
    expect(screen.queryByTestId('app-children')).toBeNull();
  });

  it('autenticado + onboarding_completado=true → la app, no el onboarding', async () => {
    mockUseSession.mockReturnValue({ estado: 'autenticado', me: { onboarding_completado: true } });
    await montar();
    expect(screen.getByTestId('app-children')).toBeTruthy();
    expect(screen.queryByTestId('onboarding-stub-terminar')).toBeNull();
  });

  it('autenticado + sin `me` (undefined) → la app, no el onboarding (no se muestra por ausencia de dato)', async () => {
    mockUseSession.mockReturnValue({ estado: 'autenticado', me: null });
    await montar();
    expect(screen.getByTestId('app-children')).toBeTruthy();
    expect(screen.queryByTestId('onboarding-stub-terminar')).toBeNull();
  });

  it('cerrar el onboarding («Entrar»/«Después») revela la app en el mismo arranque, sin esperar a que el backend refresque `me`', async () => {
    mockUseSession.mockReturnValue({ estado: 'autenticado', me: { onboarding_completado: false } });
    await montar();
    fireEvent.press(screen.getByTestId('onboarding-stub-terminar'));
    await waitFor(() => expect(screen.getByTestId('app-children')).toBeTruthy());
    expect(screen.queryByTestId('onboarding-stub-terminar')).toBeNull();
  });
});

describe('Guard — cada sesión empieza de cero (E1.10f)', () => {
  const SIN_BIENVENIDA = { onboarding_completado: false };
  // Un elemento nuevo cada vez: con el mismo, React no vuelve a dibujar.
  const arbol = () => (
    <Guard>
      <Text testID="app-children">app-real</Text>
    </Guard>
  );
  const sesion = (estado: string) =>
    mockUseSession.mockReturnValue({ estado, me: estado === 'autenticado' ? { ...SIN_BIENVENIDA } : null });

  const ponerMarcas = () => {
    dejarPendiente('hola');
    dejarAvisoParaElChat({} as never);
    pedirTutorial();
    fijarSessionIdActividad('hilo-de-a');
  };
  const leerMarcas = () => ({
    pendiente: tomarPendiente(),
    aviso: tomarAvisoParaElChat(),
    tutorial: tomarTutorialPendiente(),
    hilo: conSessionIdActividad({}),
  });

  beforeEach(() => {
    mockUseSession.mockReset();
    leerMarcas();
    fijarSessionIdActividad(null);
  });

  async function cerrarBienvenida() {
    sesion('autenticado');
    const vista = await render(arbol());
    await fireEvent.press(screen.getByTestId('onboarding-stub-terminar'));
    expect(screen.getByTestId('app-children')).toBeTruthy();
    return vista;
  }

  it.each(['anon', 'no-habilitada'])('(a) termina en «%s» y entra otra cuenta: ve la bienvenida', async (fin) => {
    const vista = await cerrarBienvenida();
    sesion(fin);
    await vista.rerender(arbol());
    sesion('autenticado');
    await vista.rerender(arbol());
    expect(screen.getByTestId('onboarding-stub-terminar')).toBeTruthy();
  });

  it('(b) sin salir, no reaparece y las marcas siguen puestas', async () => {
    const vista = await cerrarBienvenida();
    ponerMarcas();
    sesion('autenticado');
    await vista.rerender(arbol());
    expect(screen.queryByTestId('onboarding-stub-terminar')).toBeNull();
    expect(leerMarcas()).toEqual({ pendiente: 'hola', aviso: {}, tutorial: true, hilo: { session_id: 'hilo-de-a' } });
  });

  it.each(['anon', 'no-habilitada'])('(c) al terminar en «%s» las marcas quedan vacías', async (fin) => {
    const vista = await cerrarBienvenida();
    ponerMarcas();
    sesion(fin);
    await vista.rerender(arbol());
    expect(leerMarcas()).toEqual({ pendiente: null, aviso: null, tutorial: false, hilo: {} });
  });
});

describe('Vuelta de MercadoPago a la app (E1.7c)', () => {
  const enBienvenida = { estado: 'autenticado', me: { onboarding_completado: false } };
  const enlace = (v: string) => `copiloto://apps?mp_vuelta=${v}`;
  let abrir: (url: string) => Promise<void>;
  let aviso: jest.SpyInstance;

  beforeEach(() => {
    mockUseSession.mockReset().mockReturnValue(enBienvenida);
    jest.mocked(completarMercadoPago).mockReset().mockResolvedValue({ status: 'ok' });
    jest.mocked(Linking.getInitialURL).mockReset().mockResolvedValue(null);
    jest.mocked(Linking.addEventListener).mockReset().mockImplementation(((_tipo: string, cb: (e: { url: string }) => void) => {
      abrir = async (url) => {
        await act(async () => cb({ url }));
      };
      return { remove: () => {} };
    }) as never);
    aviso = jest.spyOn(Alert, 'alert').mockReset().mockImplementation(() => {});
  });

  const montarApp = async () => {
    await render(<LayoutRaiz />);
    await act(async () => {});
  };

  it('(c)(g) con la app cerrada, en la bienvenida: llama una sola vez aunque el enlace llegue dos', async () => {
    jest.mocked(Linking.getInitialURL).mockResolvedValue(enlace('cerrada%3D'));
    await montarApp();
    await abrir(enlace('cerrada%3D'));

    expect(screen.getByText('onboarding-stub')).toBeTruthy();
    expect(completarMercadoPago).toHaveBeenCalledTimes(1);
    expect(completarMercadoPago).toHaveBeenCalledWith('cerrada=');
    expect(aviso).not.toHaveBeenCalled();
  });

  it('(c)(g) con la app abierta: llama una sola vez aunque se abra dos veces', async () => {
    await montarApp();
    await abrir(enlace('abierta'));
    await abrir(enlace('abierta'));

    expect(completarMercadoPago).toHaveBeenCalledTimes(1);
    expect(completarMercadoPago).toHaveBeenCalledWith('abierta');
  });

  it('un enlace sin vuelta no llama', async () => {
    await montarApp();
    await abrir('copiloto://apps');
    expect(completarMercadoPago).not.toHaveBeenCalled();
  });

  it('con la sesión todavía verificando espera, y llama al confirmarse', async () => {
    mockUseSession.mockReturnValue({ estado: 'verificando' });
    jest.mocked(Linking.getInitialURL).mockResolvedValue(enlace('espera'));
    await render(<LayoutRaiz />);
    await act(async () => {});
    expect(completarMercadoPago).not.toHaveBeenCalled();

    mockUseSession.mockReturnValue(enBienvenida);
    await screen.rerender(<LayoutRaiz />);
    await act(async () => {});
    expect(completarMercadoPago).toHaveBeenCalledTimes(1);
  });

  it('(b) sin sesión no llama, y al entrar pide conectar de nuevo', async () => {
    mockUseSession.mockReturnValue({ estado: 'anon' });
    await montarApp();
    await abrir(enlace('sin-sesion'));

    mockUseSession.mockReturnValue(enBienvenida);
    await screen.rerender(<LayoutRaiz />);
    await act(async () => {});

    expect(completarMercadoPago).not.toHaveBeenCalled();
    expect(aviso).toHaveBeenCalledTimes(1);
    expect(aviso).toHaveBeenCalledWith('El enlace venció. Tocá Conectar otra vez');
  });

  it.each([
    ['otra_cuenta', 'Ese enlace se pidió desde otra cuenta'],
    ['vencido', 'El enlace venció. Tocá Conectar otra vez'],
    ['no_respondio', 'MercadoPago no contestó. Probá de nuevo'],
  ] as const)('(d) %s muestra su texto', async (status, texto) => {
    jest.mocked(completarMercadoPago).mockResolvedValue({ status });
    await montarApp();
    await abrir(enlace(`resp-${status}`));
    expect(aviso).toHaveBeenCalledWith(texto);
  });
});
