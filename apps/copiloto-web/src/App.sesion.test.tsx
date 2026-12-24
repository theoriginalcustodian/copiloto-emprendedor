import { fireEvent, render, screen } from '@testing-library/react';
import { StrictMode, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** E1.10f — al terminar la sesión, `App` vuelve a cero lo que era de la cuenta. Mocks como en `App.test.tsx`. */
const mockUseSession = vi.fn();
vi.mock('./auth/useSession', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./auth/useSession')>();
  return { ...actual, useSession: () => mockUseSession() };
});

vi.mock('./shell/ResponsiveShell', () => ({
  ResponsiveShell: ({ initialTab }: { initialTab?: string }) => (
    <div data-testid="responsive-shell-stub" data-initial-tab={initialTab ?? ''} />
  ),
}));

vi.mock('./modules/onboarding', () => ({
  Onboarding: ({ onTerminar }: { onTerminar: () => void }) => (
    <button type="button" data-testid="onboarding-stub" onClick={onTerminar} />
  ),
}));

vi.mock('./modules/splash', () => {
  const Identidad = ({ onFin }: { onFin: () => void }) => {
    useEffect(onFin, [onFin]);
    return null;
  };
  return { Splash: Identidad, EntradaDiaria: Identidad };
});

vi.mock('./lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/api')>();
  return {
    ...actual,
    api: { ...actual.api, login: vi.fn(), signup: vi.fn(), me: vi.fn(), aceptarLegal: vi.fn() },
  };
});

import { App } from './App';
import { api } from './lib/api';

const login = vi.fn().mockResolvedValue({ ok: true });
const sesion = (status: string, completado = true) =>
  mockUseSession.mockReturnValue({
    status,
    me: status === 'authed' ? { cliente_id: 't', onboarding_completado: completado } : undefined,
    login,
    logout: vi.fn(),
  });
// Un elemento nuevo cada vez: con el mismo, React no vuelve a dibujar.
const arbol = () => (
  <StrictMode>
    <App />
  </StrictMode>
);

describe('App — cada sesión empieza de cero (E1.10f)', () => {
  beforeEach(() => window.history.pushState({}, '', '/'));
  afterEach(() => window.history.pushState({}, '', '/'));

  function cerrarBienvenida() {
    sesion('authed', false);
    const vista = render(arbol());
    fireEvent.click(screen.getByTestId('onboarding-stub'));
    expect(screen.getByTestId('responsive-shell-stub')).toBeInTheDocument();
    return vista;
  }

  it.each(['anon', 'no-habilitada'])('(d) termina en «%s» y entra otra cuenta: ve la bienvenida', (fin) => {
    const vista = cerrarBienvenida();
    sesion(fin);
    vista.rerender(arbol());
    sesion('authed', false);
    vista.rerender(arbol());
    expect(screen.getByTestId('onboarding-stub')).toBeInTheDocument();
  });

  it('(e) sin salir, la bienvenida no reaparece', () => {
    const vista = cerrarBienvenida();
    sesion('authed', false);
    vista.rerender(arbol());
    expect(screen.queryByTestId('onboarding-stub')).not.toBeInTheDocument();
    expect(screen.getByTestId('responsive-shell-stub')).toBeInTheDocument();
  });

  it('(f) la cuenta recién creada abre en Conexiones; sale y entra otra: abre en el chat', async () => {
    vi.mocked(api.signup).mockResolvedValueOnce({
      cliente_id: 'c-nuevo',
      auth_user_id: 'u-nuevo',
      email: 'nueva@a.com',
      cuenta_nueva: true,
    });
    vi.mocked(api.aceptarLegal).mockResolvedValueOnce({ aceptado: true, version: 'v-test', en: '2026-09-22T00:00:00Z' });
    sesion('anon');
    window.history.pushState({}, '', '/?signup=1');
    const vista = render(arbol());
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'nueva@a.com' } });
    fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'unaClaveLarga1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Crear cuenta' }));
    await vi.waitFor(() => expect(login).toHaveBeenCalled());

    sesion('authed');
    vista.rerender(arbol());
    expect(screen.getByTestId('responsive-shell-stub')).toHaveAttribute('data-initial-tab', 'connections');

    sesion('anon');
    vista.rerender(arbol());
    sesion('authed');
    vista.rerender(arbol());
    expect(screen.getByTestId('responsive-shell-stub')).toHaveAttribute('data-initial-tab', '');
  });
});
