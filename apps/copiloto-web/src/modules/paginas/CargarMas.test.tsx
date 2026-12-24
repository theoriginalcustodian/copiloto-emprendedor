import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { Pagina } from '@copiloto/core';

import { CargarMas } from './CargarMas';
import { usePaginas } from './usePaginas';

describe('CargarMas', () => {
  const dibujar = (props: Partial<React.ComponentProps<typeof CargarMas>> = {}) => {
    const onCargarMas = vi.fn();
    render(<CargarMas hayMas cargando={false} error={false} onCargarMas={onCargarMas} data-testid="x" {...props} />);
    return onCargarMas;
  };

  it('sin más páginas no dibuja nada, ni siquiera el error', () => {
    dibujar({ hayMas: false, error: true });
    expect(screen.queryByTestId('x')).toBeNull();
    expect(screen.queryByTestId('x-error')).toBeNull();
  });

  it('con más páginas ofrece «Cargar más» y avisa al tocarlo', () => {
    const onCargarMas = dibujar();
    expect(screen.getByTestId('x')).toHaveTextContent('Cargar más');
    fireEvent.click(screen.getByTestId('x'));
    expect(onCargarMas).toHaveBeenCalledTimes(1);
  });

  it('cargando: deshabilitado y lo dice', () => {
    dibujar({ cargando: true });
    expect(screen.getByTestId('x')).toBeDisabled();
    expect(screen.getByTestId('x')).toHaveTextContent('Cargando…');
  });

  it('con error: el texto, y el botón activo para reintentar', () => {
    dibujar({ error: true });
    expect(screen.getByRole('alert')).toHaveTextContent('No pudimos traer más. Probá de nuevo.');
    expect(screen.getByTestId('x-error')).toBeInTheDocument();
    expect(screen.getByTestId('x')).toBeEnabled();
  });
});

describe('usePaginas', () => {
  type Opciones = Parameters<typeof usePaginas<number>>[0];
  const pagina = (filas: number[]): Pagina<number> => ({ status: 'ok', filas });
  const opciones = (o: Partial<Opciones> = {}): Opciones => ({
    pedir: async () => pagina([]),
    alSumar: () => {},
    alCursorRoto: () => {},
    ...o,
  });

  it('las funciones no cambian entre renders y se usa el último `pedir`', async () => {
    const viejo = vi.fn(async () => pagina([1]));
    const nuevo = vi.fn(async () => pagina([2]));
    const alSumar = vi.fn();
    const { result, rerender } = renderHook((o: Opciones) => usePaginas<number>(o), {
      initialProps: opciones({ pedir: viejo, alSumar }),
    });
    const { cortar, empezar, cargarMas } = result.current;
    rerender(opciones({ pedir: nuevo, alSumar }));
    expect(result.current.cortar).toBe(cortar);
    expect(result.current.empezar).toBe(empezar);
    expect(result.current.cargarMas).toBe(cargarMas);

    act(() => empezar('c1'));
    expect(result.current.hayMas).toBe(true);
    await act(async () => { await cargarMas(); });
    expect(viejo).not.toHaveBeenCalled();
    expect(nuevo).toHaveBeenCalledWith('c1');
    expect(alSumar).toHaveBeenCalledWith([2]);
    expect(result.current.hayMas).toBe(false);
  });

  it('al desmontar con una página en vuelo no se suma nada', async () => {
    let contestar: (p: Pagina<number>) => void = () => {};
    const alSumar = vi.fn();
    const pedir = () => new Promise<Pagina<number>>((r) => { contestar = r; });
    const { result, unmount } = renderHook(() => usePaginas<number>(opciones({ pedir, alSumar })));
    let vuelo: Promise<void> = Promise.resolve();
    act(() => {
      result.current.empezar('c1');
      vuelo = result.current.cargarMas();
    });
    unmount();
    await act(async () => { contestar(pagina([9])); await vuelo; });
    expect(alSumar).not.toHaveBeenCalled();
  });
});
