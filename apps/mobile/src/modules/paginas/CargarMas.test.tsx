import { act, fireEvent, render, renderHook, screen } from '@testing-library/react-native';

import type { Pagina } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { CargarMas } from './CargarMas';
import { usePaginas } from './usePaginas';

const onCargarMas = jest.fn();
const montar = (props: { hayMas: boolean; cargando?: boolean; error?: boolean }) =>
  render(
    <ThemeProvider>
      <CargarMas testID="x-cargar-mas" cargando={false} error={false} onCargarMas={onCargarMas} {...props} />
    </ThemeProvider>,
  );

describe('CargarMas', () => {
  beforeEach(() => onCargarMas.mockReset());

  it('(i) sin más páginas no dibuja nada', async () => {
    await montar({ hayMas: false, error: true });
    expect(screen.queryByTestId('x-cargar-mas')).toBeNull();
    expect(screen.queryByTestId('x-cargar-mas-error')).toBeNull();
  });

  it('(i) cargando: deshabilitado y dice «Cargando…»', async () => {
    await montar({ hayMas: true, cargando: true });
    expect(screen.getByTestId('x-cargar-mas')).toHaveTextContent('Cargando…');
    await act(async () => { fireEvent.press(screen.getByTestId('x-cargar-mas')); });
    expect(onCargarMas).not.toHaveBeenCalled();
  });

  it('(i) con error: lo dice y el botón sigue activo', async () => {
    await montar({ hayMas: true, error: true });
    expect(screen.getByTestId('x-cargar-mas-error')).toHaveTextContent('No pudimos traer más. Probá de nuevo.');
    expect(screen.getByTestId('x-cargar-mas')).toHaveTextContent('Cargar más');
    await act(async () => { fireEvent.press(screen.getByTestId('x-cargar-mas')); });
    expect(onCargarMas).toHaveBeenCalledTimes(1);
  });
});

describe('usePaginas', () => {
  type Props = { pedir: (c: string) => Promise<Pagina<number>>; alSumar: (f: number[]) => void };
  const montarHook = (inicial: Props) =>
    renderHook((p: Props) => usePaginas<number>({ ...p, alCursorRoto: jest.fn() }), { initialProps: inicial });

  it('(i2) las funciones no cambian entre renders y se usa el último `pedir`', async () => {
    const viejo = jest.fn(async (): Promise<Pagina<number>> => ({ status: 'ok', filas: [1] }));
    const nuevo = jest.fn(async (): Promise<Pagina<number>> => ({ status: 'ok', filas: [2] }));
    const alSumar = jest.fn();
    const hook = await montarHook({ pedir: viejo, alSumar });
    const { cortar, empezar, cargarMas } = hook.result.current;
    await hook.rerender({ pedir: nuevo, alSumar });
    expect(hook.result.current.cortar).toBe(cortar);
    expect(hook.result.current.empezar).toBe(empezar);
    expect(hook.result.current.cargarMas).toBe(cargarMas);
    await act(async () => { empezar('c1'); });
    await act(async () => { await cargarMas(); });
    expect(viejo).not.toHaveBeenCalled();
    expect(alSumar).toHaveBeenCalledWith([2]);
  });

  it('(i2) al desmontar con una página en vuelo no se suma nada', async () => {
    let resolver!: (p: Pagina<number>) => void;
    const alSumar = jest.fn();
    const hook = await montarHook({ pedir: () => new Promise((ok) => { resolver = ok; }), alSumar });
    await act(async () => { hook.result.current.empezar('c1'); });
    let pedido!: Promise<void>;
    await act(async () => { pedido = hook.result.current.cargarMas(); });
    await hook.unmount();
    resolver({ status: 'ok', filas: [1] });
    await pedido;
    expect(alSumar).not.toHaveBeenCalled();
  });
});
