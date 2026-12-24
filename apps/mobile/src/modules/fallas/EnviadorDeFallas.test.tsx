import { render } from '@testing-library/react-native';

import { LimiteDeError } from '../../shell/LimiteDeError';
import { Guard } from '../../../app/_layout';
import { EnviadorDeFallas } from './EnviadorDeFallas';
import { armarFalla, enviarPendientes, type Falla } from './registroDeFallas';

jest.mock('expo-router', () => ({ usePathname: () => '/gastos' }));

const mockUseSession = jest.fn();
jest.mock('../auth/useSession', () => ({ useSession: () => mockUseSession() }));
jest.mock('../auth', () => ({
  useSession: () => mockUseSession(),
  EntradaSesion: () => null,
  SessionProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('../splash/EntradaDiaria', () => ({ EntradaDiaria: () => null }));
jest.mock('../onboarding', () => ({ PantallaOnboarding: () => null }));

jest.mock('./registroDeFallas', () => ({
  ...jest.requireActual('./registroDeFallas'),
  enviarPendientes: jest.fn().mockResolvedValue(undefined),
}));

beforeEach(() => {
  jest.mocked(enviarPendientes).mockClear();
});

it('(h) no manda al verificar ni sin sesión, y manda una vez al pasar a autenticado', async () => {
  mockUseSession.mockReturnValue({ estado: 'verificando' });
  const vista = await render(<EnviadorDeFallas />);
  mockUseSession.mockReturnValue({ estado: 'anon' });
  await vista.rerender(<EnviadorDeFallas />);
  expect(enviarPendientes).not.toHaveBeenCalled();

  mockUseSession.mockReturnValue({ estado: 'autenticado' });
  await vista.rerender(<EnviadorDeFallas />);
  await vista.rerender(<EnviadorDeFallas />);
  expect(enviarPendientes).toHaveBeenCalledTimes(1);
});

it('(k) una pantalla que falla al dibujarse se informa con su ruta, y el aviso se ve', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  mockUseSession.mockReturnValue({ estado: 'autenticado', me: null });
  const fallas: Falla[] = [];
  function Rota(): never {
    throw new TypeError('x');
  }
  const vista = await render(
    <LimiteDeError alFallar={(e) => fallas.push(armarFalla(e, 'render'))}>
      <Guard>
        <Rota />
      </Guard>
    </LimiteDeError>,
  );
  expect(fallas[0]).toMatchObject({ tipo: 'TypeError', ruta: '/gastos' });
  expect(vista.getByText('Algo se rompió de este lado')).toBeTruthy();
  jest.restoreAllMocks();
});
