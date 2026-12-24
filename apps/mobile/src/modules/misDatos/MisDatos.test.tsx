import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useFocusEffect: (cb: () => void | (() => void)) => {
    const { useEffect } = require('react');
    useEffect(cb, [cb]);
  },
}));

const mockLogout = jest.fn();
jest.mock('../auth', () => ({ useSession: () => ({ logout: mockLogout }) }));

const mockBorrarCuenta = jest.fn();
const mockExportar = jest.fn();
jest.mock('@copiloto/core', () => ({
  ...jest.requireActual('@copiloto/core'),
  borrarCuenta: (c: string) => mockBorrarCuenta(c),
  exportarCuenta: () => mockExportar(),
}));

const mockCompartir = jest.fn();
const mockBorrarArchivo = jest.fn();
jest.mock('./compartirDatos', () => ({
  compartirDatos: (d: unknown) => mockCompartir(d),
  borrarArchivoDeDatos: () => mockBorrarArchivo(),
}));

import { ApiError, ForbiddenError, TEXTOS_MIS_DATOS as T } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { MisDatos } from './MisDatos';

const montar = () =>
  render(
    <ThemeProvider>
      <MisDatos />
    </ThemeProvider>,
  );

async function sembrar() {
  await AsyncStorage.setItem('copiloto-token', 'tok');
  await AsyncStorage.setItem('copiloto-chat-historial', '[{"texto":"hola"}]');
}

async function abrirYEscribir(texto: string) {
  await fireEvent.press(screen.getByTestId('misdatos-borrar'));
  await fireEvent.changeText(screen.getByTestId('misdatos-confirmacion-input'), texto);
}

const confirmar = () => fireEvent.press(screen.getByTestId('misdatos-borrar-si'));

beforeEach(async () => {
  jest.clearAllMocks();
  mockBorrarCuenta.mockResolvedValue({ estado: 'en_curso' });
  await AsyncStorage.clear();
});

it('abrir el panel no llama al servidor', async () => {
  await montar();
  await fireEvent.press(screen.getByTestId('misdatos-borrar'));
  expect(screen.getByTestId('misdatos-panel')).toBeTruthy();
  expect(mockBorrarCuenta).not.toHaveBeenCalled();
});

it.each([[''], ['BORRAR MI'], ['borrar mi cuenta'], ['BORRAR MI CUENTA ']])(
  'con %p el botón final está deshabilitado',
  async (texto) => {
    await montar();
    await abrirYEscribir(texto);
    expect(screen.getByTestId('misdatos-borrar-si').props.accessibilityState.disabled).toBe(true);
    await confirmar();
    expect(mockBorrarCuenta).not.toHaveBeenCalled();
  },
);

it('con el texto exacto llama una sola vez aunque se toque dos veces', async () => {
  mockBorrarCuenta.mockReturnValue(new Promise(() => {}));
  await montar();
  await abrirYEscribir('BORRAR MI CUENTA');
  await confirmar();
  await confirmar();
  expect(mockBorrarCuenta).toHaveBeenCalledTimes(1);
  expect(mockBorrarCuenta).toHaveBeenCalledWith('BORRAR MI CUENTA');
});

it('con 202 avisa, no deja nada local y «Salir» cierra una vez', async () => {
  await sembrar();
  await montar();
  await abrirYEscribir('BORRAR MI CUENTA');
  await confirmar();
  await waitFor(() => expect(screen.getByTestId('misdatos-borrada')).toHaveTextContent(T.borrada, { exact: false }));
  expect(await AsyncStorage.getAllKeys()).not.toEqual(expect.arrayContaining(['copiloto-token']));
  expect(await AsyncStorage.getItem('copiloto-chat-historial')).toBeNull();
  expect(mockBorrarArchivo).toHaveBeenCalled();
  expect(mockLogout).not.toHaveBeenCalled();
  await sembrar(); // algo escribió entre el 202 y la salida
  await fireEvent.press(screen.getByTestId('misdatos-salir'));
  await fireEvent.press(screen.getByTestId('misdatos-salir'));
  await waitFor(() => expect(mockLogout).toHaveBeenCalledTimes(1));
  expect(await AsyncStorage.getItem('copiloto-token')).toBeNull();
  await screen.unmount();
  expect(mockLogout).toHaveBeenCalledTimes(1);
});

it('irse sin tocar «Salir» cierra igual, una vez', async () => {
  await montar();
  await abrirYEscribir('BORRAR MI CUENTA');
  await confirmar();
  await waitFor(() => expect(screen.getByTestId('misdatos-borrada')).toBeTruthy());
  await screen.unmount();
  await waitFor(() => expect(mockLogout).toHaveBeenCalledTimes(1));
});

it('si el 202 llega con la persona ya afuera, limpia y cierra', async () => {
  let responder!: (v: unknown) => void;
  mockBorrarCuenta.mockReturnValue(new Promise((r) => { responder = r; }));
  await sembrar();
  await montar();
  await abrirYEscribir('BORRAR MI CUENTA');
  await confirmar();
  await screen.unmount();
  expect(mockLogout).not.toHaveBeenCalled();
  responder({ estado: 'en_curso' });
  await waitFor(() => expect(mockLogout).toHaveBeenCalledTimes(1));
  expect(await AsyncStorage.getItem('copiloto-token')).toBeNull();
});

it.each([
  ['sin_confirmar', new TypeError('Network request failed'), T.sinConfirmar],
  ['sin_servicio', new ApiError(503, 'x'), T.sinServicio],
])('%s: muestra su texto, no limpia y deja reintentar', async (_n, fallo, texto) => {
  mockBorrarCuenta.mockRejectedValue(fallo);
  await sembrar();
  await montar();
  await abrirYEscribir('BORRAR MI CUENTA');
  await confirmar();
  await waitFor(() => expect(screen.getByTestId('misdatos-error')).toHaveTextContent(texto));
  expect(await AsyncStorage.getItem('copiloto-token')).toBe('tok');
  await confirmar();
  expect(mockBorrarCuenta).toHaveBeenCalledTimes(2);
  await screen.unmount();
  expect(mockLogout).not.toHaveBeenCalled();
});

it('cuenta inactiva (403): lo dice y «Salir» limpia y cierra', async () => {
  mockBorrarCuenta.mockRejectedValueOnce(new ForbiddenError());
  await sembrar();
  await montar();
  await abrirYEscribir('BORRAR MI CUENTA');
  await confirmar();
  await waitFor(() => expect(screen.getByTestId('misdatos-error')).toHaveTextContent(T.inactiva, { exact: false }));
  await fireEvent.press(screen.getByTestId('misdatos-salir'));
  await waitFor(() => expect(mockLogout).toHaveBeenCalledTimes(1));
  expect(await AsyncStorage.getItem('copiloto-token')).toBeNull();
});

it('cancelar vuelve al inicio con el campo vacío', async () => {
  await montar();
  await abrirYEscribir('BORRAR');
  await fireEvent.press(screen.getByTestId('misdatos-borrar-no'));
  expect(screen.queryByTestId('misdatos-panel')).toBeNull();
  await fireEvent.press(screen.getByTestId('misdatos-borrar'));
  expect(screen.getByTestId('misdatos-confirmacion-input').props.value).toBe('');
});

it('exportar comparte los datos; sin módulo y con error lo dice', async () => {
  const datos = { cliente_id: 'c-1', tablas: {}, excluidas: [] };
  mockExportar.mockResolvedValue(datos);
  mockCompartir.mockResolvedValueOnce('compartido').mockResolvedValueOnce('sin_modulo');
  await montar();
  await fireEvent.press(screen.getByTestId('misdatos-exportar'));
  await waitFor(() => expect(mockCompartir).toHaveBeenCalledWith(datos));
  expect(screen.queryByTestId('misdatos-error')).toBeNull();
  await fireEvent.press(screen.getByTestId('misdatos-exportar'));
  await waitFor(() => expect(screen.getByTestId('misdatos-error')).toHaveTextContent(T.sinModulo));
  mockExportar.mockRejectedValueOnce(new ApiError(408, 'x'));
  await fireEvent.press(screen.getByTestId('misdatos-exportar'));
  await waitFor(() => expect(screen.getByTestId('misdatos-error')).toHaveTextContent(T.errorExportar));
});

it('dos toques en «borrar» en el mismo instante, sin esperar entre ellos, llaman UNA vez', async () => {
  mockBorrarCuenta.mockReturnValue(new Promise(() => {}));
  await montar();
  await abrirYEscribir('BORRAR MI CUENTA');
  const boton = screen.getByTestId('misdatos-borrar-si');
  await act(async () => {
    fireEvent.press(boton);
    fireEvent.press(boton);
  });
  expect(mockBorrarCuenta).toHaveBeenCalledTimes(1);
});
