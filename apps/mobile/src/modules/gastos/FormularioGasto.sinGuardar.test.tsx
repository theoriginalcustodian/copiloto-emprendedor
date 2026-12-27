/** `FormularioGasto` — qué cuenta como «sin guardar» y a dónde cierra (E1.85). */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, crearGasto: jest.fn() };
});

import { fireEvent, screen } from '@testing-library/react-native';

import { crearGasto } from '@copiloto/core';

import { atras, montarEnMarco, preguntas, responder, simularSalida } from '../../navegacion/pruebaSinGuardar';
import { FormularioGasto, type ValoresInicialesGasto } from './FormularioGasto';

const crearMock = crearGasto as jest.MockedFunction<typeof crearGasto>;
simularSalida();
beforeEach(() => crearMock.mockReset());

async function montar(iniciales?: ValoresInicialesGasto) {
  const onCancelar = jest.fn();
  const onReleer = jest.fn();
  await montarEnMarco(
    <FormularioGasto origen="manual" iniciales={iniciales} onCreado={jest.fn()} onCancelar={onCancelar} onReleer={onReleer} />,
  );
  return { onCancelar, onReleer };
}
const escribir = (texto: string) => fireEvent.changeText(screen.getByTestId('gasto-monto-input'), texto);

it('limpio al montar; sucio al escribir; limpio al volver al valor inicial', async () => {
  const { onCancelar } = await montar();
  await escribir('100');
  await atras();
  expect(preguntas()).toHaveLength(1);
  await responder('Seguir cargando');
  await escribir('');
  await atras();
  expect(preguntas()).toHaveLength(1);
  expect(onCancelar).toHaveBeenCalledTimes(1);
});

it.each([
  ['un monto', { monto: '100' }],
  ['sólo lo leído del ticket', { montoSugerido: '100' }],
])('el dictado o la foto (%s) es sucio de entrada', async (_caso, iniciales) => {
  const { onCancelar } = await montar(iniciales);
  await atras();
  expect(preguntas()).toHaveLength(1);
  expect(onCancelar).not.toHaveBeenCalled();
});

it('guardando: atrás se ignora', async () => {
  crearMock.mockReturnValue(new Promise(() => {}));
  const { onCancelar } = await montar();
  await escribir('100');
  await fireEvent.press(screen.getByTestId('gasto-guardar'));
  expect(await atras()).toBe(true);
  expect(preguntas()).toHaveLength(0);
  expect(onCancelar).not.toHaveBeenCalled();
});

it('con resultado incierto, «Descartar» relee además de cerrar', async () => {
  crearMock.mockRejectedValue(new Error('red'));
  const { onCancelar, onReleer } = await montar();
  await escribir('100');
  await fireEvent.press(screen.getByTestId('gasto-guardar'));
  await atras();
  expect(onReleer).not.toHaveBeenCalled();
  await responder('Descartar');
  expect(onReleer).toHaveBeenCalledTimes(1);
  expect(onCancelar).toHaveBeenCalledTimes(1);
});

it('«Cancelar» sigue descartando sin preguntar', async () => {
  const { onCancelar } = await montar({ monto: '100' });
  await fireEvent.press(screen.getByTestId('gasto-cancelar'));
  expect(onCancelar).toHaveBeenCalledTimes(1);
  expect(preguntas()).toHaveLength(0);
});
