import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return {
    ...actual,
    api: {
      login: vi.fn(),
      signup: vi.fn(),
      me: vi.fn(),
      aceptarLegal: vi.fn(),
      catalog: vi.fn(),
      connect: vi.fn(),
      sendChat: vi.fn(),
      getReply: vi.fn(),
    },
  };
});

import '../design-system/themes.css';
import { LEGAL_VERSION } from '@copiloto/core';

import { api, ApiError } from '../lib/api';
import { THEMES } from '../design-system/ThemeProvider';
import { SessionProvider } from './SessionProvider';
import { SignupScreen } from './SignupScreen';

function renderSignupScreen(overrides?: {
  onVolverALogin?: () => void;
  onSignupExitoso?: () => void;
}) {
  const onVolverALogin = overrides?.onVolverALogin ?? vi.fn();
  const onSignupExitoso = overrides?.onSignupExitoso ?? vi.fn();
  const utils = render(
    <SessionProvider>
      <SignupScreen onVolverALogin={onVolverALogin} onSignupExitoso={onSignupExitoso} />
    </SessionProvider>,
  );
  return { ...utils, onVolverALogin, onSignupExitoso };
}

async function fillAndSubmit(email: string, password: string) {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: email } });
  fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Crear cuenta' }));
}

describe('SignupScreen', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.mocked(api.signup).mockReset();
    vi.mocked(api.login).mockReset();
    vi.mocked(api.me).mockReset();
    vi.mocked(api.aceptarLegal).mockReset();
  });

  it('renderiza el form con marca y campos', async () => {
    renderSignupScreen();
    await waitFor(() => expect(screen.getByTestId('signup-screen')).toBeInTheDocument());
    expect(screen.getByText('Odobi')).toBeInTheDocument();
    expect(screen.getByLabelText('Email')).toBeInTheDocument();
    expect(screen.getByLabelText('Contraseña')).toBeInTheDocument();
  });

  it('signup + login exitosos -> llama onSignupExitoso, sin error visible', async () => {
    vi.mocked(api.signup).mockResolvedValueOnce({
      cliente_id: 'c-nuevo',
      auth_user_id: 'u-nuevo',
      email: 'nueva@a.com',
      cuenta_nueva: true,
    });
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
      cliente_id: 'c-nuevo',
      mp_connected: false,
      composio_connected: [],
      es_admin: false,
      legal_aceptado: true, legal_version_aceptada: LEGAL_VERSION,
    });
    vi.mocked(api.aceptarLegal).mockResolvedValueOnce({
      aceptado: true,
      version: LEGAL_VERSION,
      en: '2026-09-22T00:00:00Z',
    });

    const { onSignupExitoso } = renderSignupScreen();
    await waitFor(() => expect(screen.getByTestId('signup-screen')).toBeInTheDocument());

    await fillAndSubmit('nueva@a.com', 'unaClaveLarga1');

    await waitFor(() => expect(api.signup).toHaveBeenCalledWith('nueva@a.com', 'unaClaveLarga1'));
    await waitFor(() => expect(api.login).toHaveBeenCalledWith('nueva@a.com', 'unaClaveLarga1'));
    // BL-O6 parte B: la aceptación se registra ANTES de dar el alta por terminada.
    await waitFor(() => expect(api.aceptarLegal).toHaveBeenCalledWith(LEGAL_VERSION));
    await waitFor(() => expect(onSignupExitoso).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('BL-O6 parte B: la versión rotó entre el render y el submit (409) -> aviso de recargar, no completa el alta', async () => {
    vi.mocked(api.signup).mockResolvedValueOnce({
      cliente_id: 'c-nuevo',
      auth_user_id: 'u-nuevo',
      email: 'nueva@a.com',
      cuenta_nueva: true,
    });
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
      cliente_id: 'c-nuevo',
      mp_connected: false,
      composio_connected: [],
      es_admin: false,
      legal_aceptado: true, legal_version_aceptada: LEGAL_VERSION,
    });
    vi.mocked(api.aceptarLegal).mockRejectedValueOnce(new ApiError(409, 'version_desactualizada'));

    const { onSignupExitoso } = renderSignupScreen();
    await waitFor(() => expect(screen.getByTestId('signup-screen')).toBeInTheDocument());

    await fillAndSubmit('nueva@a.com', 'unaClaveLarga1');

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Se actualizó el texto legal'));
    expect(onSignupExitoso).not.toHaveBeenCalled();
  });

  it('BL-O6 parte B: el 409 real de `errores_web.conflicto()` trae `extra.vigente` -> se muestra en el aviso', async () => {
    // Shape real del server (no el del contrato original, que pedía `detail` string plano —
    // ver `pedido_..._BL-O6-parte-A-el-409-cambio-de-shape-leer-detail-codigo.md`): `client.ts`
    // ya resuelve `detail` al `mensaje` legible y separa el resto en `.extra`.
    vi.mocked(api.signup).mockResolvedValueOnce({
      cliente_id: 'c-nuevo',
      auth_user_id: 'u-nuevo',
      email: 'nueva@a.com',
      cuenta_nueva: true,
    });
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
      cliente_id: 'c-nuevo',
      mp_connected: false,
      composio_connected: [],
      es_admin: false,
      legal_aceptado: true, legal_version_aceptada: LEGAL_VERSION,
    });
    vi.mocked(api.aceptarLegal).mockRejectedValueOnce(
      new ApiError(
        409,
        'Aceptaste una versión del documento legal que ya no es la vigente.',
        'Aceptaste una versión del documento legal que ya no es la vigente.',
        { codigo: 'version_desactualizada', vigente: '2026-09-22' },
      ),
    );

    const { onSignupExitoso } = renderSignupScreen();
    await waitFor(() => expect(screen.getByTestId('signup-screen')).toBeInTheDocument());

    await fillAndSubmit('nueva@a.com', 'unaClaveLarga1');

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('2026-09-22'));
    expect(onSignupExitoso).not.toHaveBeenCalled();
  });

  it('BL-O6 parte B: falla el POST de aceptación (no-409) -> no completa el alta, "Reintentar" reintenta sólo eso', async () => {
    vi.mocked(api.signup).mockResolvedValueOnce({
      cliente_id: 'c-nuevo',
      auth_user_id: 'u-nuevo',
      email: 'nueva@a.com',
      cuenta_nueva: true,
    });
    vi.mocked(api.login).mockResolvedValueOnce({
      access_token: 'tok',
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: 'r',
      user: {},
      weak_password: null,
    });
    vi.mocked(api.me).mockResolvedValue({
      cliente_id: 'c-nuevo',
      mp_connected: false,
      composio_connected: [],
      es_admin: false,
      legal_aceptado: true, legal_version_aceptada: LEGAL_VERSION,
    });
    vi.mocked(api.aceptarLegal).mockRejectedValueOnce(new Error('network down'));

    const { onSignupExitoso } = renderSignupScreen();
    await waitFor(() => expect(screen.getByTestId('signup-screen')).toBeInTheDocument());

    await fillAndSubmit('nueva@a.com', 'unaClaveLarga1');

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('no pudimos registrar la aceptación'));
    expect(onSignupExitoso).not.toHaveBeenCalled();

    // Reintentar NO reenvía signup/login (chocaría con "el email ya existe") — sólo el POST de aceptación.
    vi.mocked(api.aceptarLegal).mockResolvedValueOnce({
      aceptado: true,
      version: LEGAL_VERSION,
      en: '2026-09-22T00:00:00Z',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));

    await waitFor(() => expect(onSignupExitoso).toHaveBeenCalledTimes(1));
    expect(api.signup).toHaveBeenCalledTimes(1);
  });

  it('signup OK pero login falla (email ya existía con otra password) -> aviso específico', async () => {
    vi.mocked(api.signup).mockResolvedValueOnce({
      cliente_id: 'c-viejo',
      auth_user_id: 'u-viejo',
      email: 'ya@existe.com',
      cuenta_nueva: false,
    });
    vi.mocked(api.login).mockRejectedValueOnce(new Error('401'));

    const { onSignupExitoso } = renderSignupScreen();
    await waitFor(() => expect(screen.getByTestId('signup-screen')).toBeInTheDocument());

    await fillAndSubmit('ya@existe.com', 'claveEquivocada1');

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Ya existe una cuenta con ese email'),
    );
    expect(onSignupExitoso).not.toHaveBeenCalled();
  });

  const sesion = {
    access_token: 'tok',
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    refresh_token: 'r',
    user: {},
    weak_password: null,
  };
  const yo = {
    cliente_id: 'c-viejo',
    mp_connected: false,
    composio_connected: [],
    es_admin: false,
    legal_aceptado: false,
    legal_version_aceptada: null,
  };
  const alta = (cuenta_nueva?: boolean) => ({
    cliente_id: 'c-viejo',
    auth_user_id: 'u-viejo',
    email: 'ya@existe.com',
    ...(cuenta_nueva === undefined ? {} : { cuenta_nueva }),
  });

  it.each([
    ['cuenta_nueva: false', false],
    ['sin el campo', undefined],
  ])('E1.27b (h) cuenta existente con su clave (%s): entra sin registrar ni avisar', async (_caso, campo) => {
    vi.mocked(api.signup).mockResolvedValueOnce(alta(campo));
    vi.mocked(api.login).mockResolvedValueOnce(sesion);
    vi.mocked(api.me).mockResolvedValue(yo);

    const { onSignupExitoso } = renderSignupScreen();
    await waitFor(() => expect(screen.getByTestId('signup-screen')).toBeInTheDocument());
    await fillAndSubmit('ya@existe.com', 'unaClaveLarga1');

    await waitFor(() => expect(api.me).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(api.aceptarLegal).not.toHaveBeenCalled();
    expect(onSignupExitoso).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('E1.27b (l) el ingreso se corta tras crear la cuenta: el reintento la registra una vez', async () => {
    vi.mocked(api.signup).mockResolvedValueOnce(alta(true)).mockResolvedValueOnce(alta(false));
    vi.mocked(api.login).mockRejectedValueOnce(new Error('network down')).mockResolvedValueOnce(sesion);
    vi.mocked(api.me).mockResolvedValue(yo);
    vi.mocked(api.aceptarLegal).mockResolvedValue({ aceptado: true, version: LEGAL_VERSION, en: '' });

    const { onSignupExitoso } = renderSignupScreen();
    await waitFor(() => expect(screen.getByTestId('signup-screen')).toBeInTheDocument());
    await fillAndSubmit('ya@existe.com', 'unaClaveLarga1');

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('No pudimos crear tu cuenta'));
    expect(screen.queryByText(/Ya existe una cuenta/)).not.toBeInTheDocument();
    expect(api.aceptarLegal).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Crear cuenta' }));

    await waitFor(() => expect(onSignupExitoso).toHaveBeenCalledTimes(1));
    expect(api.aceptarLegal).toHaveBeenCalledTimes(1);
  });

  it('signup falla (red/servidor) -> aviso genérico, no llama a login', async () => {
    vi.mocked(api.signup).mockRejectedValueOnce(new Error('network down'));

    renderSignupScreen();
    await waitFor(() => expect(screen.getByTestId('signup-screen')).toBeInTheDocument());

    await fillAndSubmit('nueva@a.com', 'unaClaveLarga1');

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('No pudimos crear tu cuenta'),
    );
    expect(api.login).not.toHaveBeenCalled();
  });

  it('"Iniciá sesión" llama onVolverALogin', async () => {
    const { onVolverALogin } = renderSignupScreen();
    await waitFor(() => expect(screen.getByTestId('signup-screen')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Iniciá sesión.' }));
    expect(onVolverALogin).toHaveBeenCalledTimes(1);
  });

  it('BETA-2.a: "Términos y Condiciones" abre LegalScreen(tos) y "Volver" restaura el form', async () => {
    renderSignupScreen();
    await waitFor(() => expect(screen.getByTestId('signup-screen')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'nueva@a.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Términos y Condiciones' }));

    expect(screen.getByTestId('legal-screen-tos')).toBeInTheDocument();
    expect(screen.queryByTestId('signup-screen')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Volver' }));

    // El form vuelve con lo que ya se había tipeado -- mismo componente, mismo useState.
    expect(screen.getByTestId('signup-screen')).toBeInTheDocument();
    expect(screen.getByLabelText('Email')).toHaveValue('nueva@a.com');
  });

  it('BETA-2.a: "Política de Privacidad" abre LegalScreen(privacidad)', async () => {
    renderSignupScreen();
    await waitFor(() => expect(screen.getByTestId('signup-screen')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Política de Privacidad' }));
    expect(screen.getByTestId('legal-screen-privacidad')).toBeInTheDocument();
  });

  it.each(THEMES)('renderiza sin romper bajo el tema "%s"', async (theme) => {
    document.documentElement.setAttribute('data-theme', theme);
    renderSignupScreen();
    await waitFor(() => expect(screen.getByTestId('signup-screen')).toBeInTheDocument());
  });
});
