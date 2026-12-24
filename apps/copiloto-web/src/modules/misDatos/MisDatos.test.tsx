import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockLogout = vi.fn();
vi.mock('../../auth/useSession', () => ({ useSession: () => ({ logout: mockLogout }) }));

const mockBorrarCuenta = vi.fn();
const mockExportar = vi.fn();
vi.mock('@copiloto/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@copiloto/core')>()),
  borrarCuenta: (c: string) => mockBorrarCuenta(c),
  exportarCuenta: () => mockExportar(),
}));

import { ApiError, ForbiddenError, TEXTOS_MIS_DATOS as T } from '@copiloto/core';

import { MisDatos } from './MisDatos';

function sembrar() {
  window.localStorage.setItem('copiloto-token', 'tok');
  window.localStorage.setItem('copiloto-chat-historial', '[{"texto":"hola"}]');
  window.sessionStorage.setItem('algo', '1');
}

const escribir = (v: string) => fireEvent.change(screen.getByTestId('misdatos-confirmacion'), { target: { value: v } });

function abrirYEscribir(texto: string) {
  fireEvent.click(screen.getByTestId('misdatos-borrar'));
  escribir(texto);
}

const confirmar = () => fireEvent.click(screen.getByTestId('misdatos-borrar-si'));

beforeEach(() => {
  mockLogout.mockReset();
  mockExportar.mockReset();
  mockBorrarCuenta.mockReset();
  mockBorrarCuenta.mockResolvedValue({ estado: 'en_curso' });
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('MisDatos: borrar la cuenta', () => {
  it('abrir el panel no llama al servidor', () => {
    render(<MisDatos />);
    fireEvent.click(screen.getByTestId('misdatos-borrar'));
    expect(screen.getByTestId('misdatos-panel')).toHaveTextContent(T.panelQueSeBorra);
    expect(mockBorrarCuenta).not.toHaveBeenCalled();
  });

  it.each([[''], ['BORRAR MI'], ['borrar mi cuenta'], ['BORRAR MI CUENTA ']])(
    'con "%s" el botón final está deshabilitado',
    (texto) => {
      render(<MisDatos />);
      abrirYEscribir(texto);
      expect(screen.getByTestId('misdatos-borrar-si')).toBeDisabled();
      confirmar();
      expect(mockBorrarCuenta).not.toHaveBeenCalled();
    },
  );

  it('con el texto exacto llama una sola vez aunque se toque dos veces', () => {
    mockBorrarCuenta.mockReturnValue(new Promise(() => {}));
    render(<MisDatos />);
    abrirYEscribir('BORRAR MI CUENTA');
    const boton = screen.getByTestId('misdatos-borrar-si');
    // Los dos clicks dentro del mismo act: sin re-render en el medio, sólo el ref frena el segundo.
    act(() => {
      boton.click();
      boton.click();
    });
    expect(mockBorrarCuenta).toHaveBeenCalledTimes(1);
    expect(mockBorrarCuenta).toHaveBeenCalledWith('BORRAR MI CUENTA');
  });

  it('con 202 avisa, no deja nada local y «Salir» cierra una vez', async () => {
    sembrar();
    const vista = render(
      <StrictMode>
        <MisDatos />
      </StrictMode>,
    );
    abrirYEscribir('BORRAR MI CUENTA');
    confirmar();
    expect(await screen.findByTestId('misdatos-borrada')).toHaveTextContent(T.borrada);
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    expect(mockLogout).not.toHaveBeenCalled();
    sembrar(); // algo escribió entre el 202 y la salida
    fireEvent.click(screen.getByTestId('misdatos-salir'));
    fireEvent.click(screen.getByTestId('misdatos-salir'));
    expect(mockLogout).toHaveBeenCalledTimes(1);
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    vista.unmount();
    expect(mockLogout).toHaveBeenCalledTimes(1);
  });

  it('(m) si entra otra cuenta en otra pestaña, no toca lo suyo', async () => {
    const vista = render(<MisDatos />);
    abrirYEscribir('BORRAR MI CUENTA');
    confirmar();
    await screen.findByTestId('misdatos-borrada');
    window.localStorage.setItem('copiloto-sesion', 'de otra pestaña');
    window.localStorage.setItem('copiloto-token', 'tok-B');
    vista.unmount();
    expect(mockLogout).not.toHaveBeenCalled();
    expect(window.localStorage.getItem('copiloto-token')).toBe('tok-B');
  });

  it('irse sin tocar «Salir» limpia y cierra igual, una vez', async () => {
    const vista = render(<MisDatos />);
    abrirYEscribir('BORRAR MI CUENTA');
    confirmar();
    await screen.findByTestId('misdatos-borrada');
    sembrar();
    vista.unmount();
    expect(mockLogout).toHaveBeenCalledTimes(1);
    expect(window.localStorage.length).toBe(0);
  });

  it('si el 202 llega con la persona ya afuera, limpia y cierra', async () => {
    let responder!: (v: unknown) => void;
    mockBorrarCuenta.mockReturnValue(new Promise((r) => { responder = r; }));
    sembrar();
    const vista = render(<MisDatos />);
    abrirYEscribir('BORRAR MI CUENTA');
    confirmar();
    vista.unmount();
    expect(mockLogout).not.toHaveBeenCalled();
    responder({ estado: 'en_curso' });
    await waitFor(() => expect(mockLogout).toHaveBeenCalledTimes(1));
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
  });

  it.each([
    ['sin_confirmar', new TypeError('Failed to fetch'), T.sinConfirmar],
    ['sin_servicio', new ApiError(503, 'x'), T.sinServicio],
  ])('%s: muestra su texto, no limpia y deja reintentar', async (_n, fallo, texto) => {
    mockBorrarCuenta.mockRejectedValueOnce(fallo);
    mockBorrarCuenta.mockReturnValue(new Promise(() => {}));
    sembrar();
    const vista = render(<MisDatos />);
    abrirYEscribir('BORRAR MI CUENTA');
    confirmar();
    expect(await screen.findByTestId('misdatos-error')).toHaveTextContent(texto);
    expect(window.localStorage.getItem('copiloto-token')).toBe('tok');
    expect(window.sessionStorage.getItem('algo')).toBe('1');
    await waitFor(() => expect(screen.getByTestId('misdatos-borrar-si')).toBeEnabled());
    confirmar();
    expect(mockBorrarCuenta).toHaveBeenCalledTimes(2);
    vista.unmount();
    expect(mockLogout).not.toHaveBeenCalled();
  });

  it('cuenta inactiva (403): lo dice y «Salir» limpia y cierra', async () => {
    mockBorrarCuenta.mockRejectedValueOnce(new ForbiddenError());
    sembrar();
    render(<MisDatos />);
    abrirYEscribir('BORRAR MI CUENTA');
    confirmar();
    expect(await screen.findByTestId('misdatos-error')).toHaveTextContent(T.inactiva);
    expect(window.localStorage.getItem('copiloto-token')).toBe('tok');
    fireEvent.click(screen.getByTestId('misdatos-salir'));
    expect(mockLogout).toHaveBeenCalledTimes(1);
    expect(window.localStorage.length).toBe(0);
  });

  it('cancelar vuelve al inicio con el campo vacío', () => {
    render(<MisDatos />);
    abrirYEscribir('BORRAR');
    fireEvent.click(screen.getByTestId('misdatos-borrar-no'));
    expect(screen.queryByTestId('misdatos-panel')).toBeNull();
    fireEvent.click(screen.getByTestId('misdatos-borrar'));
    expect(screen.getByTestId('misdatos-confirmacion')).toHaveValue('');
  });
});

describe('MisDatos: exportar', () => {
  const { createObjectURL, revokeObjectURL } = URL;
  const crear = vi.fn((_blob: Blob) => 'blob:datos');
  const revocar = vi.fn();
  let descargas: { href: string; nombre: string }[];

  beforeEach(() => {
    crear.mockClear();
    revocar.mockClear();
    descargas = [];
    // jsdom no implementa las URLs de objeto.
    Object.assign(URL, { createObjectURL: crear, revokeObjectURL: revocar });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(revocar).not.toHaveBeenCalled();
      descargas.push({ href: this.href, nombre: this.download });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
  });

  const leer = (blob: Blob) =>
    new Promise<string>((resolve) => {
      const lector = new FileReader();
      lector.onload = () => resolve(lector.result as string);
      lector.readAsText(blob);
    });

  it('baja el archivo con la respuesta completa y revoca la URL', async () => {
    const datos = { cliente_id: 'c-1', tablas: { gastos: [{ monto: 1 }] }, excluidas: ['uso'] };
    mockExportar.mockResolvedValue(datos);
    render(<MisDatos />);
    fireEvent.click(screen.getByTestId('misdatos-exportar'));
    await waitFor(() => expect(revocar).toHaveBeenCalledWith('blob:datos'));
    expect(descargas).toEqual([{ href: 'blob:datos', nombre: 'odobi-mis-datos.json' }]);
    const blob = crear.mock.calls[0][0];
    expect(blob.type).toBe('application/json');
    expect(JSON.parse(await leer(blob))).toEqual(datos);
    expect(screen.queryByTestId('misdatos-error')).toBeNull();
  });

  it('doble toque: un solo pedido', () => {
    mockExportar.mockReturnValue(new Promise(() => {}));
    render(<MisDatos />);
    const boton = screen.getByTestId('misdatos-exportar');
    act(() => {
      boton.click();
      boton.click();
    });
    expect(mockExportar).toHaveBeenCalledTimes(1);
  });

  it('con error lo dice y no baja nada', async () => {
    mockExportar.mockRejectedValue(new ApiError(408, 'x'));
    render(<MisDatos />);
    fireEvent.click(screen.getByTestId('misdatos-exportar'));
    expect(await screen.findByTestId('misdatos-error')).toHaveTextContent(T.errorExportar);
    expect(descargas).toEqual([]);
  });
});
