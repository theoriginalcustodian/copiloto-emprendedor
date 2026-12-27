import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return { ...original, listarImpagos: vi.fn(), obtenerComprobante: vi.fn() };
});

import { listarImpagos, obtenerComprobante } from '@copiloto/core';

import { SeccionMeDeben, type SeccionMeDebenHandle } from './SeccionMeDeben';

const listarMock = vi.mocked(listarImpagos);

function fila(over: Record<string, unknown> = {}) {
  return {
    id: 86,
    nro: 901,
    receptorNombre: 'Panadería',
    fechaEmision: '2026-07-22',
    total: '10000.00',
    cobrado: '0.00',
    saldo: '10000.00',
    estadoCobro: 'impaga',
    dias: 0,
    ...over,
  } as never;
}

beforeEach(() => vi.resetAllMocks());

type Resp = Awaited<ReturnType<typeof listarImpagos>>;
const ID = 'facturacion-me-deben';

function lista(id: number): Resp {
  return { status: 'ok', comprobantes: [fila({ id })], totalAdeudado: '10000.00' };
}

function diferida() {
  let resolver!: (r: Resp) => void;
  let rechazar!: (e: Error) => void;
  const promesa = new Promise<Resp>((si, no) => {
    resolver = si;
    rechazar = no;
  });
  return { promesa, resolver, rechazar };
}

describe('SeccionMeDeben — relecturas (E1.113)', () => {
  it.each(['contesta', 'falla'])('la primera lectura %s después de la segunda: queda la segunda', async (modo) => {
    const primera = diferida();
    listarMock.mockReturnValueOnce(primera.promesa).mockResolvedValueOnce(lista(2));
    const ref = createRef<SeccionMeDebenHandle>();
    render(<SeccionMeDeben ref={ref} />);
    await act(async () => {
      await ref.current!.recargar();
    });
    await act(async () => {
      if (modo === 'contesta') primera.resolver(lista(1));
      else primera.rechazar(new Error('red'));
    });
    expect(screen.queryByTestId(`${ID}-fila-2`)).not.toBeNull();
    expect(screen.queryByTestId(`${ID}-fila-1`)).toBeNull();
    expect(screen.queryByTestId(`${ID}-desactualizada`)).toBeNull();
  });

  it.each(['no_disponible', 'excepcion'])('con lista y relectura fallida (%s): filas, total y aviso', async (modo) => {
    listarMock.mockResolvedValueOnce(lista(2));
    if (modo === 'excepcion') listarMock.mockRejectedValueOnce(new Error('red'));
    else listarMock.mockResolvedValueOnce({ status: 'no_disponible' });
    const ref = createRef<SeccionMeDebenHandle>();
    render(<SeccionMeDeben ref={ref} />);
    await waitFor(() => expect(screen.queryByTestId(`${ID}-fila-2`)).not.toBeNull());
    await act(async () => {
      await ref.current!.recargar();
    });
    expect(screen.queryByTestId(`${ID}-fila-2`)).not.toBeNull();
    expect(screen.queryByTestId(`${ID}-total`)).not.toBeNull();
    expect(screen.queryByTestId(`${ID}-desactualizada`)).not.toBeNull();
    expect(screen.queryByTestId(`${ID}-no-disponible`)).toBeNull();
  });

  it('lista vacía buena y relectura fallida: nunca dice que no hay impagas', async () => {
    listarMock.mockResolvedValueOnce({ status: 'ok', comprobantes: [], totalAdeudado: '0.00' });
    listarMock.mockResolvedValueOnce({ status: 'no_disponible' });
    const ref = createRef<SeccionMeDebenHandle>();
    render(<SeccionMeDeben ref={ref} />);
    await waitFor(() => expect(screen.queryByTestId(`${ID}-vacia`)).not.toBeNull());
    await act(async () => {
      await ref.current!.recargar();
    });
    expect(screen.queryByTestId(`${ID}-no-disponible`)).not.toBeNull();
    expect(screen.queryByTestId(`${ID}-vacia`)).toBeNull();
  });
});

type Abierta = Awaited<ReturnType<typeof obtenerComprobante>>;

describe('SeccionMeDeben — abrir la factura desde la fila (E1.127)', () => {
  const abrirMock = vi.mocked(obtenerComprobante);
  const factura = (id: number): Abierta => ({ status: 'ok', comprobante: { id, nro: id } as never });
  const tocar = (id: number) => act(async () => void fireEvent.click(screen.getByTestId(`${ID}-abrir-${id}`)));

  async function montarDos() {
    listarMock.mockResolvedValue({ status: 'ok', comprobantes: [fila({ id: 1 }), fila({ id: 2 })], totalAdeudado: '20000.00' });
    const onVer = vi.fn();
    const ref = createRef<SeccionMeDebenHandle>();
    const vista = render(<SeccionMeDeben ref={ref} onVerDetalle={onVer} />);
    await waitFor(() => expect(screen.queryByTestId(`${ID}-abrir-2`)).not.toBeNull());
    return { onVer, ref, vista };
  }

  function pendiente() {
    let resolver!: (r: Abierta) => void;
    const promesa = new Promise<Abierta>((si) => {
      resolver = si;
    });
    return { promesa, resolver };
  }

  it('entrega la factura tocada y no otra', async () => {
    abrirMock.mockImplementation(async (id) => factura(id));
    const { onVer } = await montarDos();
    await tocar(2);
    expect(abrirMock.mock.calls).toEqual([[2]]);
    expect(onVer.mock.calls).toEqual([[expect.objectContaining({ id: 2 })]]);
  });

  it('mientras llega lo muestra la fila tocada, y las demás siguen', async () => {
    abrirMock.mockReturnValue(new Promise(() => {}));
    await montarDos();
    await tocar(1);
    expect(screen.queryByTestId(`${ID}-abriendo-1`)).not.toBeNull();
    expect(screen.queryByTestId(`${ID}-abriendo-2`)).toBeNull();
    await tocar(2);
    expect(abrirMock).toHaveBeenCalledTimes(2);
  });

  it('dos filas seguidas: gana la última, aunque la primera conteste después', async () => {
    const una = pendiente();
    const otra = pendiente();
    abrirMock.mockReturnValueOnce(una.promesa).mockReturnValueOnce(otra.promesa);
    const { onVer } = await montarDos();
    await tocar(1);
    await tocar(2);
    await act(async () => otra.resolver(factura(2)));
    await act(async () => una.resolver(factura(1)));
    expect(onVer.mock.calls).toEqual([[expect.objectContaining({ id: 2 })]]);
  });

  it('dos toques en la misma fila: un solo pedido', async () => {
    abrirMock.mockReturnValue(new Promise(() => {}));
    await montarDos();
    await tocar(1);
    await tocar(1);
    expect(abrirMock).toHaveBeenCalledTimes(1);
  });

  it.each(['sin red', 'no_encontrado', 'no_disponible'])('%s: avisa, la lista sigue y se puede volver a probar', async (modo) => {
    if (modo === 'sin red') abrirMock.mockRejectedValueOnce(new Error('red'));
    else abrirMock.mockResolvedValueOnce({ status: modo } as Abierta);
    abrirMock.mockImplementation(async (id) => factura(id));
    const { onVer } = await montarDos();
    await tocar(1);
    expect(screen.queryByText('No pudimos abrir esa factura. Probá de nuevo.')).not.toBeNull();
    expect(screen.queryByTestId(`${ID}-abriendo-1`)).toBeNull();
    expect(screen.queryByTestId(`${ID}-fila-2`)).not.toBeNull();
    expect(onVer).not.toHaveBeenCalled();
    await tocar(1);
    expect(onVer).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId(`${ID}-error-abrir`)).toBeNull();
  });

  it('«olvidarApertura»: lo que llega después no abre nada, y la fila se puede volver a tocar', async () => {
    const una = pendiente();
    abrirMock.mockReturnValueOnce(una.promesa).mockImplementation(async (id) => factura(id));
    const { onVer, ref } = await montarDos();
    await tocar(1);
    await act(async () => ref.current!.olvidarApertura());
    expect(screen.queryByTestId(`${ID}-abriendo-1`)).toBeNull();
    await act(async () => una.resolver(factura(1)));
    expect(onVer).not.toHaveBeenCalled();
    await tocar(1);
    expect(onVer).toHaveBeenCalledTimes(1);
  });

  it('si la pantalla ya no está, no entrega nada', async () => {
    const una = pendiente();
    abrirMock.mockReturnValueOnce(una.promesa);
    const { onVer, vista } = await montarDos();
    await tocar(1);
    vista.unmount();
    await act(async () => una.resolver(factura(1)));
    expect(onVer).not.toHaveBeenCalled();
  });
});
