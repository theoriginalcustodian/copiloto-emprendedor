/** `FormularioIngreso` — qué cuenta como «sin guardar» y a dónde cierra (E1.85). */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, registrarIngreso: jest.fn() };
});

import { fireEvent, screen } from '@testing-library/react-native';

import { registrarIngreso, type Ingreso } from '@copiloto/core';

import { atras, montarEnMarco, preguntas, simularSalida } from '../../navegacion/pruebaSinGuardar';
import { FormularioIngreso, type ValoresInicialesIngreso } from './FormularioIngreso';

const registrarMock = registrarIngreso as jest.MockedFunction<typeof registrarIngreso>;
simularSalida();
beforeEach(() => registrarMock.mockReset());

async function montar(iniciales?: ValoresInicialesIngreso, conListo = true) {
  const onCancelar = jest.fn();
  const onListo = jest.fn();
  await montarEnMarco(
    <FormularioIngreso iniciales={iniciales} onGuardado={jest.fn()} onCancelar={onCancelar} onListo={conListo ? onListo : undefined} />,
  );
  return { onCancelar, onListo };
}
const escribir = (texto: string) => fireEvent.changeText(screen.getByTestId('ingreso-form-monto-input'), texto);

it('sucio al escribir; limpio al volver al valor inicial', async () => {
  const { onCancelar } = await montar();
  await escribir('100');
  await atras();
  expect(preguntas()).toHaveLength(1);
  await escribir('');
  await atras();
  expect(preguntas()).toHaveLength(1);
  expect(onCancelar).toHaveBeenCalledTimes(1);
});

it('lo dictado es sucio de entrada', async () => {
  await montar({ concepto: 'pintura' });
  await atras();
  expect(preguntas()).toHaveLength(1);
});

it('guardando: atrás se ignora', async () => {
  registrarMock.mockReturnValue(new Promise(() => {}));
  const { onCancelar } = await montar();
  await escribir('100');
  await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
  expect(await atras()).toBe(true);
  expect(preguntas()).toHaveLength(0);
  expect(onCancelar).not.toHaveBeenCalled();
});

it.each([
  ['con onListo', true],
  ['sin onListo', false],
])('ya guardado (%s): no pregunta y atrás cierra con onListo ?? onCancelar', async (_caso, conListo) => {
  registrarMock.mockResolvedValue({ status: 'ok', ingreso: { id: 1, monto: '100', falta: ['cliente'] } as unknown as Ingreso });
  const { onCancelar, onListo } = await montar(undefined, conListo);
  await escribir('100');
  await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
  await atras();
  expect(preguntas()).toHaveLength(0);
  expect(onListo).toHaveBeenCalledTimes(conListo ? 1 : 0);
  expect(onCancelar).toHaveBeenCalledTimes(conListo ? 0 : 1);
});
