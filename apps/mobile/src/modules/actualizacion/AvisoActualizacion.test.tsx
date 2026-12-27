/**
 * Aviso de versión vieja (E1.22b), con el `apiClient` real y el transporte simulado: lo que se prueba
 * es el pedido que sale y lo que se dibuja con cada respuesta.
 *
 * En jest `Platform.OS` es `ios` y no hay `expoConfig`: se ponen Android y una versión a mano. Los
 * casos que esperan «no se dibuja nada» comprueban antes que la consulta salió.
 */
import { configurarApi, type PeticionHttp, type RespuestaHttp } from '@copiloto/core';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AppState, Linking, Platform, StyleSheet } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';

jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: { version: '0.1.0' } } }));
jest.mock('expo-router', () => {
  const Stack = ({ children }: { children?: React.ReactNode }) => children ?? null;
  Stack.Screen = () => null;
  return { Stack, usePathname: () => '/' };
});
jest.mock('../auth', () => {
  const { Text } = require('react-native');
  return {
    useSession: () => ({ estado: 'anon', me: null }),
    EntradaSesion: () => <Text>entrada-sesion</Text>,
    SessionProvider: ({ children }: { children: React.ReactNode }) => children,
  };
});
jest.mock('@expo-google-fonts/inter', () => ({
  useFonts: () => [true],
  Inter_400Regular: 0,
  Inter_500Medium: 0,
}));

import LayoutRaiz from '../../../app/_layout';
import { MargenBarraSistema } from '../../theme/MargenBarraSistema';
import { ThemeProvider } from '../../theme/ThemeProvider';
import { AvisoActualizacion } from './AvisoActualizacion';

const ENLACE = 'https://ejemplo.test/odobi.apk';
const MINUTO = 60_000;

const json = (cuerpo: unknown, status = 200): RespuestaHttp => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => cuerpo,
});
const pide = (obligatoria: boolean, minima = '0.2.0') =>
  json({ android: { version_minima: minima, enlace: ENLACE, obligatoria } });

const enviar = jest.fn<Promise<RespuestaHttp>, [PeticionHttp]>();
let cambiarEstado: ((estado: string) => void)[] = [];
let ahora = 0;
const plataforma = Platform.OS;

function conectarApi(token: string | null = null) {
  configurarApi({
    http: { enviar },
    tokens: {
      leerToken: async () => token,
      guardarToken: async () => {},
      leerRefresh: async () => null,
      guardarRefresh: async () => {},
      limpiar: async () => {},
    },
  });
}

beforeEach(() => {
  Platform.OS = 'android';
  ahora = 1_000_000;
  cambiarEstado = [];
  enviar.mockReset();
  conectarApi();
  jest.spyOn(Date, 'now').mockImplementation(() => ahora);
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((_evento: string, cb: (e: string) => void) => {
    cambiarEstado.push(cb);
    return { remove: () => {} };
  }) as typeof AppState.addEventListener);
});

afterEach(() => {
  Platform.OS = plataforma;
  jest.restoreAllMocks();
});

/** Deja resolver la consulta en curso. */
const asentar = () => act(async () => void (await new Promise((listo) => setImmediate(listo))));

async function montar() {
  await render(
    <ThemeProvider>
      <AvisoActualizacion />
    </ThemeProvider>,
  );
  await asentar();
}

async function volverAlFrente(minutos: number) {
  ahora += minutos * MINUTO;
  await act(async () => cambiarEstado.forEach((cb) => cb('active')));
  await asentar();
}

const aviso = () => screen.queryByTestId('actualizacion-aviso');
const atras = () => fireEvent(screen.getByTestId('actualizacion-aviso'), 'requestClose');

describe('AvisoActualizacion', () => {
  it('versión vieja: título, texto y dos botones; «Actualizar» abre el enlace y no lo cierra', async () => {
    const abrir = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    enviar.mockResolvedValue(pide(false));
    await montar();

    expect(screen.getByText('Hay una versión nueva de Odobi')).toBeTruthy();
    expect(screen.getByText('Te recomendamos actualizarla.')).toBeTruthy();
    expect(screen.getByText('Ahora no')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('actualizacion-si'));
    expect(abrir).toHaveBeenCalledWith(ENLACE);
    expect(aviso()).toBeTruthy();
  });

  it('versión vigente: consulta y no dibuja nada', async () => {
    enviar.mockResolvedValue(pide(true, '0.1.0'));
    await montar();
    expect(enviar).toHaveBeenCalledTimes(1);
    expect(enviar.mock.calls[0]![0].path).toBe('/app/version');
    expect(aviso()).toBeNull();
  });

  it.each([
    ['sin red', () => Promise.reject(new TypeError('Network request failed'))],
    ['404', async () => json({ detail: 'Not Found' }, 404)],
    ['429', async () => json({ detail: 'Too Many Requests' }, 429)],
    ['500', async () => json(undefined, 500)],
    [
      '200 con HTML',
      async (): Promise<RespuestaHttp> => ({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError('Unexpected token <')),
      }),
    ],
  ])('%s: consulta, no dibuja nada y no muestra errores', async (_caso, respuesta) => {
    enviar.mockImplementation(respuesta);
    await montar();
    expect(enviar).toHaveBeenCalledTimes(1);
    expect(screen.toJSON()).toBeNull();
  });

  it('obligatoria: sin «Ahora no» y el botón atrás no la cierra', async () => {
    enviar.mockResolvedValue(pide(true));
    await montar();
    expect(screen.getByText('Actualizá la app para seguir usándola.')).toBeTruthy();
    expect(screen.queryByTestId('actualizacion-no')).toBeNull();
    await atras();
    expect(aviso()).toBeTruthy();
  });

  it.each([
    ['«Ahora no»', () => fireEvent.press(screen.getByTestId('actualizacion-no'))],
    ['el botón atrás', atras],
  ])('%s cierra el aviso y no vuelve, ni consultando de nuevo', async (_como, cerrar) => {
    enviar.mockResolvedValue(pide(false));
    await montar();
    await cerrar();
    expect(aviso()).toBeNull();
    await volverAlFrente(10);
    expect(aviso()).toBeNull();
    await volverAlFrente(61);
    expect(enviar).toHaveBeenCalledTimes(2);
    expect(aviso()).toBeNull();
  });

  it('haber tocado «Ahora no» no tapa un aviso obligatorio que llega después', async () => {
    enviar.mockResolvedValueOnce(pide(false)).mockResolvedValue(pide(true));
    await montar();
    await fireEvent.press(screen.getByTestId('actualizacion-no'));
    await volverAlFrente(61);
    expect(aviso()).toBeTruthy();
  });

  it('si la consulta siguiente falla, el aviso se va aunque fuera obligatorio', async () => {
    enviar.mockResolvedValueOnce(pide(true)).mockRejectedValue(new TypeError('Network request failed'));
    await montar();
    expect(aviso()).toBeTruthy();
    await volverAlFrente(61);
    expect(enviar).toHaveBeenCalledTimes(2);
    expect(aviso()).toBeNull();
  });

  it('volver al frente a los 10 minutos no consulta; a los 61, sí', async () => {
    enviar.mockResolvedValue(json({ android: null }));
    await montar();
    await volverAlFrente(10);
    expect(enviar).toHaveBeenCalledTimes(1);
    await volverAlFrente(51);
    expect(enviar).toHaveBeenCalledTimes(2);
  });

  it.each([48, 24, 0])('E1.119: es otra ventana y reserva él mismo los %i de la barra', async (margen) => {
    enviar.mockResolvedValue(pide(true));
    await render(
      <SafeAreaInsetsContext.Provider value={{ top: 24, left: 0, right: 0, bottom: margen }}>
        <ThemeProvider>
          <MargenBarraSistema>
            <AvisoActualizacion />
          </MargenBarraSistema>
        </ThemeProvider>
      </SafeAreaInsetsContext.Provider>,
    );
    await asentar();
    const rellenos: number[] = [];
    let nodo = screen.getByText('Hay una versión nueva de Odobi').parent;
    while (nodo != null) {
      const r = (StyleSheet.flatten(nodo.props.style) as { paddingBottom?: number } | undefined)?.paddingBottom;
      if (r != null && typeof nodo.type === 'string') rellenos.push(r);
      nodo = nodo.parent;
    }
    // En jest el `Modal` dibuja adentro del árbol: el primero es el suyo y el segundo el de la raíz.
    expect(rellenos).toEqual([margen, margen]);
  });

  it('en iPhone no consulta', async () => {
    Platform.OS = 'ios';
    enviar.mockResolvedValue(pide(true));
    await montar();
    await volverAlFrente(61);
    expect(enviar).not.toHaveBeenCalled();
    expect(aviso()).toBeNull();
  });

  it('con un token guardado, el pedido sale sin encabezado de autorización', async () => {
    conectarApi('token-de-prueba');
    enviar.mockResolvedValue(json({ android: null }));
    await montar();
    expect(enviar).toHaveBeenCalledTimes(1);
    expect(enviar.mock.calls[0]![0].headers).not.toHaveProperty('Authorization');
  });

  it('el layout raíz lo monta sin sesión, junto a la pantalla de entrada', async () => {
    enviar.mockResolvedValue(pide(false));
    await render(<LayoutRaiz />);
    // El layout registra la plataforma real al importarse; `beforeEach` ya puso la de prueba encima.
    await waitFor(() => expect(aviso()).toBeTruthy());
    expect(screen.getByText('entrada-sesion')).toBeTruthy();
  });
});
