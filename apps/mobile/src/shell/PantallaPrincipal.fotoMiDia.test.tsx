// Jest (jest-expo) — describe/it/expect/jest son globales, no se importan de vitest.

/**
 * E1.158 — la COSTURA de la cámara de Mi día: se saca acá y se manda por `ChatView`. Un solo `render` en este
 * archivo, a propósito (ver `PantallaPrincipal.dockMiDia.test.tsx`).
 */
const mockElegir = jest.fn();
jest.mock('../modules/chat/useCapturaFoto', () => ({ useCapturaFoto: () => ({ elegir: mockElegir }) }));
jest.mock('expo-file-system/legacy', () => ({ deleteAsync: jest.fn().mockResolvedValue(undefined) }));

jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    apiReal: { ...actual.apiReal, sendChat: jest.fn(), sendAudio: jest.fn(), sendFoto: jest.fn(), getReply: jest.fn() },
    leerPerfilNegocio: jest.fn().mockResolvedValue({ status: 'no_disponible' }),
    leerTablero: jest.fn(),
    cambiarEstadoTarjetaMiDia: jest.fn(),
    leerCalendario: jest.fn(),
    listarCatalogo: jest.fn(),
  };
});

jest.mock('../adapters/almacen', () => ({
  almacenClave: {
    leer: jest.fn().mockResolvedValue(null),
    guardar: jest.fn().mockResolvedValue(undefined),
    borrar: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('expo-router', () => {
  const { useEffect } = require('react');
  return {
    router: { push: jest.fn() },
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
  };
});

jest.mock('../modules/auth/useSession', () => ({
  useSession: () => ({ me: { cliente_id: 'cli-foto-test', email: 'usuario@copiloto.test' } }),
}));

jest.mock('react-native-gesture-handler/ReanimatedSwipeable', () => {
  const { forwardRef } = require('react');
  const { View } = require('react-native');
  return { __esModule: true, default: forwardRef((props: any, _ref: any) => <View>{props.children}</View>) };
});

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { apiReal as api, leerCalendario, leerTablero, listarCatalogo } from '@copiloto/core';

import { ThemeProvider } from '../theme/ThemeProvider';
import { PantallaPrincipal } from './PantallaPrincipal';

describe('PantallaPrincipal — E1.158: la cámara de Mi día entra al chat', () => {
  it('el dock de Mi día tiene cámara; cancelar no manda nada y la foto se manda una vez', async () => {
    jest.mocked(leerTablero).mockResolvedValue({ status: 'ok', tablero: { solapas: [] } } as any);
    jest.mocked(leerCalendario).mockResolvedValue({ status: 'ok', calendario: { conectado: false, eventos: [] } });
    jest.mocked(listarCatalogo).mockResolvedValue({ status: 'ok', servicios: [] });
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
    jest.mocked(api.sendFoto).mockResolvedValue({ accepted: true } as never);

    await render(
      <ThemeProvider>
        <PantallaPrincipal />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getAllByTestId('chat-foto')).toHaveLength(2));
    // El segundo es el de Mi día (`panel-pie-abajo`), como con `chat-composer`.
    const camara = () => screen.getAllByTestId('chat-foto')[1]!;

    mockElegir.mockResolvedValueOnce(null);
    await act(async () => { fireEvent.press(camara()); });
    expect(api.sendFoto).not.toHaveBeenCalled();

    mockElegir.mockResolvedValueOnce({ nombre: 'ticket.jpg', mime: 'image/jpeg', datos: 'file:///cache/t.jpg' });
    await act(async () => { fireEvent.press(camara()); });
    await waitFor(() => expect(api.sendFoto).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(api.sendFoto).toHaveBeenCalledTimes(1);
  });
});
