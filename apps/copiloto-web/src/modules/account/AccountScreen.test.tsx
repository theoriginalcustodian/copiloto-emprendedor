import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>();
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

import '../../design-system/themes.css';
import { api } from '../../lib/api';
import { getToken, setToken } from '../../auth/session';
import { SessionProvider } from '../../auth/SessionProvider';
import { ThemeProvider, THEMES } from '../../design-system/ThemeProvider';
import { AccountScreen } from './AccountScreen';
import { LEGAL_VERSION } from '@copiloto/core';

/**
 * Integración real (providers reales, solo `lib/api` mockeado — mismo criterio que
 * ConnectionsScreen.test.tsx/useSession.test.ts): ejercita `useTheme`/`useSession` de verdad en
 * vez de mockear los hooks, así el test cubre el cableado real, no una promesa de que existe.
 */
function renderAccountScreen() {
  return render(
    <ThemeProvider>
      <SessionProvider>
        <AccountScreen />
      </SessionProvider>
    </ThemeProvider>,
  );
}

describe('AccountScreen', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.mocked(api.me).mockReset();
  });

  it('muestra "Tu cuenta" cuando todavía no hay /me resuelto (sin token)', () => {
    renderAccountScreen();
    expect(screen.getByTestId('account-screen')).toBeInTheDocument();
    expect(screen.getByText('Tu cuenta')).toBeInTheDocument();
  });

  it('con sesión resuelta pero sin email en el claim, dice explícitamente que no hay email asociado', async () => {
    setToken('tok-valido');
    vi.mocked(api.me).mockResolvedValueOnce({
      cliente_id: 'cliente-123',
      mp_connected: false,
      composio_connected: [],
      es_admin: false,
      legal_aceptado: true, legal_version_aceptada: LEGAL_VERSION,
    });

    renderAccountScreen();

    await waitFor(() =>
      expect(screen.getByText('Tu cuenta no tiene un email asociado.')).toBeInTheDocument(),
    );
  });

  it('con email real en /me, lo muestra tal cual (no un identificador derivado)', async () => {
    setToken('tok-valido');
    vi.mocked(api.me).mockResolvedValueOnce({
      cliente_id: 'cliente-123',
      email: 'emprendedor@ejemplo.com',
      mp_connected: false,
      composio_connected: [],
      es_admin: false,
      legal_aceptado: true, legal_version_aceptada: LEGAL_VERSION,
    });

    renderAccountScreen();

    await waitFor(() =>
      expect(screen.getByText('emprendedor@ejemplo.com')).toBeInTheDocument(),
    );
  });

  it('la card de durabilidad muestra el copy de continuidad', () => {
    renderAccountScreen();
    expect(screen.getByTestId('account-durability-card')).toBeInTheDocument();
    expect(screen.getByText('Tu copiloto sigue activo')).toBeInTheDocument();
  });

  // DEC-8 (web): NO hay sustrato de planes (`admin_web.py:4`: «7c queda fuera de v1, sin sustrato»).
  // La fila «Plan: Profesional» afirmaba un plan contratado que no existe. Control negativo: si la
  // fila vuelve, ESTE test se pone rojo (un test de presencia no lo detecta).
  it('DEC-8: NO muestra la fila «Plan» ni ningún plan contratado', () => {
    renderAccountScreen();
    expect(screen.queryByText('Plan')).toBeNull();
    expect(screen.queryByText('Profesional')).toBeNull();
  });

  // SM-D4 (issue 1019): tres filas prometían una preferencia que NO se guardaba (valor estático,
  // `useState` local sin endpoint, fila sin destino) y mobile nunca las tuvo. Control negativo: si
  // alguna vuelve sin su sustrato, ESTE test se pone rojo — un test de presencia no lo detecta.
  it('SM-D4: NO muestra «Idioma», «Notificaciones» ni «Privacidad del historial» (sin sustrato)', () => {
    renderAccountScreen();
    expect(screen.queryByText('Idioma')).toBeNull();
    expect(screen.queryByText('Español (AR)')).toBeNull();
    expect(screen.queryByText('Notificaciones')).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByText('Privacidad del historial')).toBeNull();
    expect(screen.queryByText('Próximamente')).toBeNull();
    expect(screen.queryByText('¿Olvidaste tu contraseña?')).toBeNull();
  });

  it('muestra la sección «Mis datos» con exportar y borrar la cuenta', () => {
    renderAccountScreen();
    expect(screen.getByText('Mis datos')).toBeInTheDocument();
    expect(screen.getByTestId('misdatos-exportar')).toBeInTheDocument();
    expect(screen.getByTestId('misdatos-borrar')).toBeInTheDocument();
  });

  it('la fila "No molestar" está presente, inerte (sin onClick)', () => {
    renderAccountScreen();
    const fila = screen.getByTestId('account-no-molestar');
    expect(fila).toBeInTheDocument();
    expect(screen.getByText('No molestar')).toBeInTheDocument();
    expect(fila.tagName).not.toBe('BUTTON');
  });

  it('Cerrar sesión pide confirmación antes de cerrar la sesión', async () => {
    setToken('tok-valido');
    vi.mocked(api.me).mockResolvedValueOnce({
      cliente_id: 'cliente-123',
      email: 'emprendedor@ejemplo.com',
      mp_connected: false,
      composio_connected: [],
      es_admin: false,
      legal_aceptado: true, legal_version_aceptada: LEGAL_VERSION,
    });

    renderAccountScreen();
    await waitFor(() => expect(screen.getByText('emprendedor@ejemplo.com')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('account-cerrar-sesion'));

    expect(screen.getByTestId('account-confirmar-salida')).toBeInTheDocument();
    expect(getToken()).not.toBeNull();
  });

  it('"No" en la confirmación cancela sin cerrar sesión', async () => {
    setToken('tok-valido');
    vi.mocked(api.me).mockResolvedValueOnce({
      cliente_id: 'cliente-123',
      mp_connected: false,
      composio_connected: [],
      es_admin: false,
      legal_aceptado: true, legal_version_aceptada: LEGAL_VERSION,
    });

    renderAccountScreen();
    await waitFor(() => screen.getByTestId('account-cerrar-sesion'));
    fireEvent.click(screen.getByTestId('account-cerrar-sesion'));
    fireEvent.click(screen.getByTestId('account-cerrar-sesion-no'));

    expect(screen.queryByTestId('account-confirmar-salida')).not.toBeInTheDocument();
    expect(getToken()).not.toBeNull();
  });

  it('"Sí, cerrar sesión" llama a useSession().logout y limpia el token', async () => {
    setToken('tok-valido');
    vi.mocked(api.me).mockResolvedValueOnce({
      cliente_id: 'cliente-123',
      mp_connected: false,
      composio_connected: [],
      es_admin: false,
      legal_aceptado: true, legal_version_aceptada: LEGAL_VERSION,
    });

    renderAccountScreen();
    await waitFor(() => screen.getByTestId('account-cerrar-sesion'));
    fireEvent.click(screen.getByTestId('account-cerrar-sesion'));
    fireEvent.click(screen.getByTestId('account-cerrar-sesion-si'));

    expect(getToken()).toBeNull();
    await waitFor(() => expect(screen.getByText('Tu cuenta')).toBeInTheDocument());
  });

  it.each(THEMES)('renderiza sin romper bajo el tema "%s"', (theme) => {
    document.documentElement.setAttribute('data-theme', theme);
    renderAccountScreen();
    expect(screen.getByTestId('account-screen')).toBeInTheDocument();
  });
});
