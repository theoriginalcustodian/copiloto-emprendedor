/** «Tu día»: ir al chat no pierde en silencio la nota a medio escribir (E1.91). */
jest.mock('@copiloto/core', () => ({ ...jest.requireActual('@copiloto/core'), leerTablero: jest.fn() }));
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useFocusEffect: (cb: () => void | (() => void)) => require('react').useEffect(cb, []),
}));
jest.mock('react-native-gesture-handler/ReanimatedSwipeable', () => ({
  __esModule: true,
  default: ({ children }: { children: unknown }) => children,
}));

import { fireEvent, render, screen } from '@testing-library/react-native';

import { leerTablero, type TarjetaMiDia } from '@copiloto/core';

import { preguntas, responder, simularSalida } from '../../navegacion/pruebaSinGuardar';
import { ThemeProvider } from '../../theme/ThemeProvider';
import { PantallaTuDia } from './PantallaTuDia';

const tarjeta = (extra: Partial<TarjetaMiDia>) =>
  ({
    id: 't1', texto: 'Factura impaga', criticidad: 'normal', categoria: null, cliente: null, datos: {},
    regla: 'facturas_impagas', verbo: 'Reclamar', presentacion: null, destino: null, ...extra,
  }) as unknown as TarjetaMiDia;

simularSalida();

async function montar(t: TarjetaMiDia) {
  jest.mocked(leerTablero).mockResolvedValue({
    status: 'ok',
    tablero: { solapas: [{ id: 'para_hoy', titulo: 'Para hoy', tarjetas: [t] }] },
  } as never);
  const onAviso = jest.fn();
  await render(<ThemeProvider><PantallaTuDia onAvisoAlChat={onAviso} /></ThemeProvider>);
  await fireEvent.press(await screen.findByTestId('midia-tarjeta-t1'));
  return onAviso;
}
async function escribirNota() {
  await fireEvent.press(screen.getByTestId('midia-alta-abrir'));
  await fireEvent.changeText(screen.getByTestId('midia-alta-texto-input'), 'Llamar');
}

const PILDORA = {
  presentacion: { prosa: null, chip: null, kv: [], accion: { texto: 'Seguir', destino: { tipo: 'presupuesto', id: '1', connectPath: null } } },
} as unknown as Partial<TarjetaMiDia>;

it.each([
  ['el verbo', {}, 'midia-tarjeta-t1-verbo'],
  ['la píldora de la acción', PILDORA, 'midia-tarjeta-t1-accion'],
])('con la nota a medio escribir, %s pregunta y «Descartar» sigue al chat', async (_caso, extra, boton) => {
  const onAviso = await montar(tarjeta(extra));
  await escribirNota();
  await fireEvent.press(screen.getByTestId(boton));
  expect(preguntas()).toHaveLength(1);
  expect(onAviso).not.toHaveBeenCalled();
  await responder('Descartar');
  expect(onAviso).toHaveBeenCalledTimes(1);
});

it('sin nota, va al chat directo', async () => {
  const onAviso = await montar(tarjeta({}));
  await fireEvent.press(screen.getByTestId('midia-tarjeta-t1-verbo'));
  expect(preguntas()).toHaveLength(0);
  expect(onAviso).toHaveBeenCalledTimes(1);
});
