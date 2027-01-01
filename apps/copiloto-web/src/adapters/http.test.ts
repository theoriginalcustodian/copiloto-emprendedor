import { afterEach, describe, expect, it, vi } from 'vitest';

import { httpWeb } from './http';

describe('httpWeb — el corte de 20 s cubre también el cuerpo (E1.173)', () => {
  const pedir = () => httpWeb.enviar({ metodo: 'GET', path: '/afip/facturas/f-1', headers: {}, timeoutMs: 20000 });
  afterEach(() => vi.useRealTimers());

  it('(ñ) si el cuerpo queda colgado, corta a los 20 s', async () => {
    vi.useFakeTimers();
    globalThis.fetch = vi.fn((_url: unknown, init?: { signal?: AbortSignal | null }) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => new Promise((_listo, falla) => init?.signal?.addEventListener('abort', () => falla(new Error('abort')))),
      }),
    ) as unknown as typeof fetch;
    let fin = 'esperando';
    void pedir().then(() => (fin = 'ok'), () => (fin = 'cortado'));
    await vi.advanceTimersByTimeAsync(19999);
    expect(fin).toBe('esperando');
    await vi.advanceTimersByTimeAsync(2);
    expect(fin).toBe('cortado');
  });

  it('(ñ) un cuerpo que no es JSON falla recién cuando alguien lo pide', async () => {
    globalThis.fetch = vi.fn().mockImplementation(async () => ({ ok: false, status: 502, json: () => Promise.reject(new SyntaxError('no es JSON')) })) as unknown as typeof fetch;
    const res = await pedir();
    expect(res.status).toBe(502);
    await expect(res.json()).rejects.toThrow('no es JSON');
  });
});
