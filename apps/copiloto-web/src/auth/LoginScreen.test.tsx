import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return {
    ...actual,
    api: {
      login: vi.fn(),
      me: vi.fn(),
      catalog: vi.fn(),
      connect: vi.fn(),
      sendChat: vi.fn(),
      getReply: vi.fn(),
    },
  };
});

import '../design-system/themes.css';
import { api, ForbiddenError, UnauthorizedError } from '../lib/api';
import { THEMES } from '../design-system/ThemeProvider';
import { SessionProvider } from './SessionProvider';
import { LoginScreen } from './LoginScreen';
import { LEGAL_VERSION } from '@copiloto/core';

function renderLoginScreen(props: { onCrearCuenta?: () => void } = {}) {
  return render(
    <SessionProvider>
      <LoginScreen {...props} />
    </SessionProvider>,
  );
}

async function fillAndSubmit(email: string, password: string) {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: email } });
  fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Entrar' }));
}

describe('LoginScreen', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.mocked(api.login).mockReset();
    vi.mocked(api.me).mockReset();
  });

  it('renderiza el form in-theme con marca y campos', async () => {
    renderLoginScreen();
    await waitFor(() => expect(screen.getByTestId('login-screen')).toBeInTheDocument());
    expect(screen.getByText('Odobi')).toBeInTheDocument();
    expect(screen.getByLabelText('Email')).toBeInTheDocument();
    expect(screen.getByLabelText('Contraseña')).toBeInTheDocument();
  });

  it('login exitoso no muestra error (useSession pasa a authed)', async () => {
    vi.mocked(api.login).mockResolvedValueOnce({
      access_token: 'tok',
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: 'r',
      user: {},
      weak_password: null,
    });
    vi.mocked(api.me).mockResolvedValueOnce({
      cliente_id: 'c1',
      mp_connected: false,
      composio_connected: [],
      es_admin: false,
      legal_aceptado: true, legal_version_aceptada: LEGAL_VERSION,
    });

    renderLoginScreen();
    await waitFor(() => expect(screen.getByTestId('login-screen')).toBeInTheDocument());

    await fillAndSubmit('a@a.com', 'secreta');

    await waitFor(() => expect(api.login).toHaveBeenCalledWith('a@a.com', 'secreta'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('401 -> muestra error de credenciales', async () => {
    vi.mocked(api.login).mockRejectedValueOnce(new UnauthorizedError('bad creds'));

    renderLoginScreen();
    await waitFor(() => expect(screen.getByTestId('login-screen')).toBeInTheDocument());

    await fillAndSubmit('a@a.com', 'mala');

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Ese mail y esa contraseña no coinciden'),
    );
  });

  it('el error de credenciales también pinta el borde de la contraseña (aria-invalid)', async () => {
    vi.mocked(api.login).mockRejectedValueOnce(new UnauthorizedError('bad creds'));
    renderLoginScreen();
    await waitFor(() => expect(screen.getByTestId('login-screen')).toBeInTheDocument());
    expect(screen.getByLabelText('Contraseña')).not.toHaveAttribute('aria-invalid');
    await fillAndSubmit('a@a.com', 'mala');
    await waitFor(() => expect(screen.getByLabelText('Contraseña')).toHaveAttribute('aria-invalid', 'true'));
  });

  it('403 -> muestra aviso de cuenta no habilitada', async () => {
    vi.mocked(api.login).mockResolvedValueOnce({
      access_token: 'tok',
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: 'r',
      user: {},
      weak_password: null,
    });
    vi.mocked(api.me).mockRejectedValueOnce(new ForbiddenError('sin tenant'));

    renderLoginScreen();
    await waitFor(() => expect(screen.getByTestId('login-screen')).toBeInTheDocument());

    await fillAndSubmit('a@a.com', 'secreta');

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('todavía no está habilitada'),
    );
  });

  it('error de red -> muestra aviso genérico', async () => {
    vi.mocked(api.login).mockRejectedValueOnce(new Error('network down'));

    renderLoginScreen();
    await waitFor(() => expect(screen.getByTestId('login-screen')).toBeInTheDocument());

    await fillAndSubmit('a@a.com', 'secreta');

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('No pudimos conectarnos'));
  });

  it.each(THEMES)('renderiza sin romper bajo el tema "%s"', async (theme) => {
    document.documentElement.setAttribute('data-theme', theme);
    renderLoginScreen();
    await waitFor(() => expect(screen.getByTestId('login-screen')).toBeInTheDocument());
  });
});

describe('LoginScreen — lockup y copy del prototipo (BL-X11 / BL-X12w)', () => {
  it('lockup símbolo + «Odobi», título, bajada y pie; sin tagline ni «Escribinos»', async () => {
    renderLoginScreen();
    await waitFor(() => expect(screen.getByTestId('login-screen')).toBeInTheDocument());
    expect(screen.getByTestId('marca')).toBeInTheDocument();
    expect(screen.getByTestId('login-wordmark')).toHaveTextContent('Odobi');
    expect(screen.getByTestId('login-titulo')).toHaveTextContent('Entrá a tu cuenta');
    expect(screen.getByText('Con el mail y la contraseña que ya usás.')).toBeInTheDocument();
    expect(screen.getByTestId('login-pie')).toHaveTextContent('Tus datos quedan guardados');
    expect(screen.queryByText(/Escribinos/)).not.toBeInTheDocument();
    expect(screen.queryByText(/tu copiloto de ia/i)).not.toBeInTheDocument();
  });
  // SM-C2 — la puerta al alta por email. El formulario de alta existía desde BETA-4b y sólo se
  // alcanzaba tipeando `?signup=1`: cableado que nadie encuentra es capacidad que no existe.
  it('ofrece la puerta al alta cuando hay dónde ir, y la dispara', () => {
    const onCrearCuenta = vi.fn();
    renderLoginScreen({ onCrearCuenta });
    expect(screen.getByTestId('login-ir-a-signup')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Creá una.' }));
    expect(onCrearCuenta).toHaveBeenCalledTimes(1);
  });

  it('control negativo: sin `onCrearCuenta` el pie no dibuja la puerta', () => {
    renderLoginScreen();
    expect(screen.queryByTestId('login-ir-a-signup')).not.toBeInTheDocument();
    // El pie de confianza sigue estando: lo que se omite es la puerta, no el pie.
    expect(screen.getByTestId('login-pie')).toBeInTheDocument();
  });
});

describe('LoginScreen — aviso legal junto a Google', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.stubEnv('VITE_AUTH_URL', 'https://auth.example.test');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['Términos y Condiciones', 'tos'],
    ['Política de Privacidad', 'privacidad'],
  ])(
    'el enlace «%s» abre su texto y al volver el correo sigue escrito',
    (enlace, kind) => {
      renderLoginScreen();
      expect(screen.getByTestId('login-google').parentElement).toHaveTextContent(
        'Al continuar con Google aceptás los Términos y Condiciones y la Política de Privacidad.',
      );
      fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ana@x.com' } });

      fireEvent.click(screen.getByRole('button', { name: enlace }));
      expect(screen.queryByTestId('login-screen')).not.toBeInTheDocument();
      expect(screen.getByTestId(`legal-screen-${kind}`)).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /volver/i }));
      expect(screen.getByLabelText('Email')).toHaveValue('ana@x.com');
    },
  );

  it('control negativo: sin Google no hay aviso', () => {
    vi.stubEnv('VITE_AUTH_URL', '');
    renderLoginScreen();
    expect(screen.queryByText(/Al continuar con Google/)).not.toBeInTheDocument();
  });
});
