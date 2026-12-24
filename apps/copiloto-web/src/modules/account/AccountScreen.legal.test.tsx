import { act, render, screen, waitFor, within, fireEvent } from '@testing-library/react';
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
      aceptarLegal: vi.fn(),
    },
  };
});

import '../../design-system/themes.css';
import { api, ApiError } from '../../lib/api';
import { setToken } from '../../auth/session';
import { SessionProvider } from '../../auth/SessionProvider';
import { ThemeProvider } from '../../design-system/ThemeProvider';
import { AccountScreen } from './AccountScreen';
import { LEGAL_VERSION } from '@copiloto/core';

/** Mismo criterio que `AccountScreen.test.tsx`: providers reales, sólo `lib/api` mockeado. */
function renderCuenta() {
  return render(
    <ThemeProvider>
      <SessionProvider>
        <AccountScreen />
      </SessionProvider>
    </ThemeProvider>,
  );
}

const BASE_ME = { cliente_id: 'cliente-123', mp_connected: false, composio_connected: [], es_admin: false };

describe('AccountScreen — versión legal aceptada (LEGALVERMICUENTA)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.mocked(api.me).mockReset();
    setToken('tok-valido');
  });

  it('antes de que llegue /me dice que está cargando, sin afirmar nada', () => {
    window.localStorage.clear();
    renderCuenta();
    expect(screen.getByTestId('account-legal-estado')).toHaveTextContent('Cargando tu versión aceptada…');
  });

  it('estado 1: aceptó la vigente → muestra su número', async () => {
    vi.mocked(api.me).mockResolvedValueOnce({
      ...BASE_ME,
      legal_aceptado: true,
      legal_version_aceptada: LEGAL_VERSION,
    });
    renderCuenta();
    await waitFor(() =>
      expect(screen.getByTestId('account-legal-estado')).toHaveTextContent(
        `Aceptaste la versión vigente (${LEGAL_VERSION}).`,
      ),
    );
  });

  it('estado 2: aceptó una versión VIEJA → muestra CUÁL y que ya no es la vigente', async () => {
    vi.mocked(api.me).mockResolvedValueOnce({
      ...BASE_ME,
      legal_aceptado: false,
      legal_version_aceptada: '2026-06-01',
    });
    renderCuenta();
    await waitFor(() =>
      expect(screen.getByTestId('account-legal-estado')).toHaveTextContent(
        'Aceptaste la versión 2026-06-01, que ya no es la vigente.',
      ),
    );
  });

  it('estado 3: nunca aceptó (null) → lo dice, y NO muestra una versión', async () => {
    vi.mocked(api.me).mockResolvedValueOnce({
      ...BASE_ME,
      legal_aceptado: false,
      legal_version_aceptada: null,
    });
    renderCuenta();
    await waitFor(() =>
      expect(screen.getByTestId('account-legal-estado')).toHaveTextContent(
        'Todavía no aceptaste ninguna versión.',
      ),
    );
    expect(screen.getByTestId('account-legal-estado')).not.toHaveTextContent('Aceptaste');
  });

  it('🐤 canario: campo AUSENTE (backend viejo) NO se confunde con «nunca aceptó»', async () => {
    // Sin `legal_version_aceptada` en la respuesta: el degradado prudente sería decir «nunca aceptó».
    vi.mocked(api.me).mockResolvedValueOnce({ ...BASE_ME, legal_aceptado: true } as never);
    renderCuenta();
    await waitFor(() =>
      expect(screen.getByTestId('account-legal-estado')).toHaveTextContent(
        'No pudimos verificar qué versión aceptaste.',
      ),
    );
    expect(screen.getByTestId('account-legal-estado')).not.toHaveTextContent('Todavía no aceptaste');
  });

  it('los textos legales se abren desde la fila y «Volver» regresa a Mi cuenta', async () => {
    vi.mocked(api.me).mockResolvedValueOnce({
      ...BASE_ME,
      legal_aceptado: true,
      legal_version_aceptada: LEGAL_VERSION,
    });
    renderCuenta();
    fireEvent.click(screen.getByTestId('account-legal-tos'));
    const legal = await screen.findByTestId('legal-screen-tos');
    expect(screen.queryByTestId('account-screen')).toBeNull();

    fireEvent.click(within(legal).getByRole('button'));
    expect(await screen.findByTestId('account-screen')).toBeInTheDocument();
  });

  it('la política de privacidad abre su propio texto, no el de términos', async () => {
    vi.mocked(api.me).mockResolvedValueOnce({
      ...BASE_ME,
      legal_aceptado: true,
      legal_version_aceptada: LEGAL_VERSION,
    });
    renderCuenta();
    fireEvent.click(screen.getByTestId('account-legal-privacidad'));
    expect(await screen.findByTestId('legal-screen-privacidad')).toBeInTheDocument();
    expect(screen.queryByTestId('legal-screen-tos')).toBeNull();
  });
});

describe('AccountScreen — aceptar la versión vigente (E1.35a)', () => {
  const NOMBRE = `Aceptar la versión vigente (${LEGAL_VERSION})`;
  const boton = () => screen.queryByRole('button', { name: NOMBRE });
  const fila = () => screen.getByTestId('account-legal-estado');
  const VIGENTE = `Aceptaste la versión vigente (${LEGAL_VERSION}).`;
  // Lo aceptado se recuerda por cuenta: cada test usa la suya.
  let n = 0;
  let cuenta = '';

  beforeEach(() => {
    window.localStorage.clear();
    vi.mocked(api.me).mockReset();
    vi.mocked(api.aceptarLegal).mockReset().mockResolvedValue({ version: LEGAL_VERSION } as never);
    setToken('tok-valido');
    cuenta = `cuenta-${++n}`;
  });

  const conMe = (extra: object, cliente_id = cuenta) =>
    vi.mocked(api.me).mockResolvedValue({ ...BASE_ME, cliente_id, ...extra } as never);
  const NUNCA = { legal_aceptado: false, legal_version_aceptada: null };
  const esperarBoton = () => screen.findByRole('button', { name: NOMBRE });

  it.each([
    ['(a) nunca aceptó', NUNCA],
    ['(b) aceptó una vieja', { legal_aceptado: false, legal_version_aceptada: '2026-06-01' }],
  ])('%s → botón; al tocarlo queda la vigente y se va', async (_caso, extra) => {
    conMe(extra);
    renderCuenta();
    fireEvent.click(await esperarBoton());

    await waitFor(() => expect(fila()).toHaveTextContent(VIGENTE));
    expect(api.aceptarLegal).toHaveBeenCalledTimes(1);
    expect(api.aceptarLegal).toHaveBeenCalledWith(LEGAL_VERSION);
    expect(boton()).toBeNull();
  });

  it.each([
    ['aceptó la vigente', { legal_aceptado: true, legal_version_aceptada: LEGAL_VERSION }],
    ['campo ausente', { legal_aceptado: true }],
  ])('(c) %s → sin botón', async (_caso, extra) => {
    conMe(extra);
    renderCuenta();
    await waitFor(() => expect(fila()).not.toHaveTextContent('Cargando'));
    expect(boton()).toBeNull();
  });

  it('(c) sin que llegue /me → sin botón', () => {
    vi.mocked(api.me).mockReturnValue(new Promise(() => {}));
    renderCuenta();
    expect(boton()).toBeNull();
  });

  it('(d) dos toques en el mismo instante → un pedido', async () => {
    conMe(NUNCA);
    vi.mocked(api.aceptarLegal).mockReturnValue(new Promise(() => {}));
    renderCuenta();
    const b = await esperarBoton();
    act(() => {
      b.click();
      b.click();
    });
    expect(api.aceptarLegal).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Registrando…' })).toBeDisabled();
  });

  it('(e) 409 → pide recargar y el botón sigue', async () => {
    conMe(NUNCA);
    vi.mocked(api.aceptarLegal).mockRejectedValue(new ApiError(409, 'versión vieja'));
    renderCuenta();
    fireEvent.click(await esperarBoton());

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Los términos cambiaron mientras los leías. Recargá la página para ver la versión nueva.',
    );
    expect(boton()).toBeInTheDocument();
  });

  it.each([
    ['red', new TypeError('Failed to fetch')],
    ['500', new ApiError(500, 'boom')],
  ])('(f) %s → aviso; el segundo toque registra y lo saca', async (_caso, error) => {
    conMe(NUNCA);
    vi.mocked(api.aceptarLegal).mockRejectedValueOnce(error);
    renderCuenta();
    fireEvent.click(await esperarBoton());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'No pudimos registrar tu aceptación. Probá de nuevo en un rato.',
    );

    fireEvent.click(await esperarBoton());
    await waitFor(() => expect(fila()).toHaveTextContent(VIGENTE));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('(g) y (p): sigue aceptada al volver y al montar de nuevo; otra cuenta no la hereda', async () => {
    conMe(NUNCA);
    const primera = renderCuenta();
    fireEvent.click(await esperarBoton());
    await waitFor(() => expect(fila()).toHaveTextContent(VIGENTE));

    fireEvent.click(screen.getByTestId('account-legal-tos'));
    fireEvent.click(within(await screen.findByTestId('legal-screen-tos')).getByRole('button'));
    await waitFor(() => expect(fila()).toHaveTextContent(VIGENTE));

    primera.unmount();
    const segunda = renderCuenta();
    await waitFor(() => expect(fila()).toHaveTextContent(VIGENTE));
    expect(boton()).toBeNull();

    segunda.unmount();
    conMe(NUNCA, `${cuenta}-otra`);
    renderCuenta();
    expect(await esperarBoton()).toBeInTheDocument();
    expect(fila()).toHaveTextContent('Todavía no aceptaste ninguna versión.');
  });

  it('(aa) el botón y el aviso van fuera de la tarjeta legal, después de ella', async () => {
    conMe(NUNCA);
    vi.mocked(api.aceptarLegal).mockRejectedValue(new ApiError(500, 'boom'));
    renderCuenta();
    fireEvent.click(await esperarBoton());
    const aviso = await screen.findByRole('alert');

    const tarjeta = fila().parentElement as HTMLElement;
    for (const elemento of [await esperarBoton(), aviso]) {
      expect(tarjeta).not.toContainElement(elemento);
      expect(tarjeta.compareDocumentPosition(elemento) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });
});
