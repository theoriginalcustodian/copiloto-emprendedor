import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@copiloto/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@copiloto/core')>()),
  completarMercadoPago: vi.fn(),
}));

import { completarMercadoPago } from '@copiloto/core';

import { consumirVueltaMercadoPago, terminarVueltaMercadoPago } from './vueltaMercadoPago';

describe('vuelta de MercadoPago en la web (E1.7c)', () => {
  const aviso = vi.fn();

  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    vi.mocked(completarMercadoPago).mockReset();
    aviso.mockReset();
    vi.stubGlobal('alert', aviso);
  });

  it('lee `#mp_vuelta` decodificado y lo saca de la dirección', () => {
    window.history.replaceState(null, '', '/?a=1#mp_vuelta=abc%3D%2B');
    expect(consumirVueltaMercadoPago()).toBe('abc=+');
    expect(window.location.hash).toBe('');
    expect(window.location.search).toBe('?a=1');
    expect(consumirVueltaMercadoPago()).toBeNull();
  });

  it('no toca un fragmento ajeno', () => {
    window.history.replaceState(null, '', '/#access_token=t');
    expect(consumirVueltaMercadoPago()).toBeNull();
    expect(window.location.hash).toBe('#access_token=t');
  });

  it.each([
    ['otra_cuenta', 'Ese enlace se pidió desde otra cuenta'],
    ['vencido', 'El enlace venció. Tocá Conectar otra vez'],
    ['no_respondio', 'MercadoPago no contestó. Probá de nuevo'],
  ] as const)('(d) %s muestra su texto', async (status, texto) => {
    vi.mocked(completarMercadoPago).mockResolvedValue({ status });
    await terminarVueltaMercadoPago('v');
    expect(aviso).toHaveBeenCalledExactlyOnceWith(texto);
  });

  it('(d) si salió bien no avisa', async () => {
    vi.mocked(completarMercadoPago).mockResolvedValue({ status: 'ok' });
    await terminarVueltaMercadoPago('v');
    expect(aviso).not.toHaveBeenCalled();
  });
});
