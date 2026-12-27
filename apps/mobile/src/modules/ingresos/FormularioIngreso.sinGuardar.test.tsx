/** `FormularioIngreso` — qué cuenta como «sin guardar» y a dónde cierra (E1.85). */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, registrarIngreso: jest.fn(), completarIngreso: jest.fn() };
});

import { act, fireEvent, screen } from '@testing-library/react-native';

import { completarIngreso, registrarIngreso, type Ingreso } from '@copiloto/core';

import { atras, montarEnMarco, preguntas, responder, simularSalida } from '../../navegacion/pruebaSinGuardar';
import { FormularioIngreso, type ValoresInicialesIngreso } from './FormularioIngreso';

const registrarMock = registrarIngreso as jest.MockedFunction<typeof registrarIngreso>;
const completarMock = completarIngreso as jest.MockedFunction<typeof completarIngreso>;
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

it('ya guardado: completar un dato es sucio; borrarlo o dejar espacios, no', async () => {
  registrarMock.mockResolvedValue({ status: 'ok', ingreso: { id: 1, monto: '100', falta: ['cliente'] } as unknown as Ingreso });
  const { onListo } = await montar();
  await escribir('100');
  await fireEvent.changeText(screen.getByTestId('ingreso-form-medio-input'), 'efectivo');
  await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
  const cliente = screen.getByTestId('ingreso-form-cliente-input');
  await fireEvent.changeText(cliente, '  ');
  await fireEvent.changeText(screen.getByTestId('ingreso-form-medio-input'), 'efectivo ');
  await atras();
  expect(preguntas()).toHaveLength(0);
  await fireEvent.changeText(cliente, 'Ana');
  await atras();
  expect(preguntas()).toHaveLength(1);
  expect(onListo).toHaveBeenCalledTimes(1);
  await responder('Descartar');
  expect(onListo).toHaveBeenCalledTimes(2);
});

it('ya completado no vuelve a preguntar, aunque el servidor devuelva otro nombre', async () => {
  registrarMock.mockResolvedValue({ status: 'ok', ingreso: { id: 1, monto: '100', falta: ['cliente'] } as unknown as Ingreso });
  completarMock.mockResolvedValue({ status: 'ok', ingreso: { id: 1, monto: '100', clienteNombre: 'Ana S.A.', falta: [] } as unknown as Ingreso });
  await montar();
  await escribir('100');
  await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
  await fireEvent.changeText(screen.getByTestId('ingreso-form-cliente-input'), 'Ana');
  await fireEvent.press(screen.getByTestId('ingreso-form-completar'));
  await atras();
  expect(preguntas()).toHaveLength(0);
});

it('«Así está bien» con algo escrito pregunta; sin nada escrito sale directo', async () => {
  registrarMock.mockResolvedValue({ status: 'ok', ingreso: { id: 1, monto: '100', falta: ['cliente'] } as unknown as Ingreso });
  const { onListo } = await montar();
  await escribir('100');
  await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
  await fireEvent.changeText(screen.getByTestId('ingreso-form-cliente-input'), 'Ana');
  await fireEvent.press(screen.getByTestId('ingreso-form-listo'));
  expect(preguntas()).toHaveLength(1);
  expect(onListo).not.toHaveBeenCalled();
  await responder('Seguir cargando');
  await fireEvent.changeText(screen.getByTestId('ingreso-form-cliente-input'), '');
  await fireEvent.press(screen.getByTestId('ingreso-form-listo'));
  expect(preguntas()).toHaveLength(1);
  expect(onListo).toHaveBeenCalledTimes(1);
});

it('completando, «Así está bien» no sale', async () => {
  registrarMock.mockResolvedValue({ status: 'ok', ingreso: { id: 1, monto: '100', falta: ['cliente'] } as unknown as Ingreso });
  completarMock.mockReturnValue(new Promise(() => {}));
  const { onListo } = await montar();
  await escribir('100');
  await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
  await fireEvent.changeText(screen.getByTestId('ingreso-form-cliente-input'), 'Ana');
  await fireEvent.press(screen.getByTestId('ingreso-form-completar'));
  await fireEvent.press(screen.getByTestId('ingreso-form-listo'));
  expect(onListo).not.toHaveBeenCalled();
});

const CAMPOS = ['monto', 'cliente', 'medio', 'concepto'];
const apagados = () => CAMPOS.map((c) => screen.getByTestId(`ingreso-form-${c}-input`).props.editable === false);

/** Deja la respuesta en el aire y devuelve cómo contestar con el ingreso. */
function demorar(mock: typeof registrarMock | typeof completarMock, falta: string[]) {
  let soltar: () => void = () => {};
  mock.mockReturnValue(
    new Promise((r) => {
      soltar = () => r({ status: 'ok', ingreso: { id: 1, monto: '100', falta } as unknown as Ingreso });
    }) as never,
  );
  return () => act(async () => soltar());
}

it('anotando, los cuatro campos están apagados; ya completo siguen así y no pregunta (E1.130)', async () => {
  const contestar = demorar(registrarMock, []);
  const { onListo } = await montar();
  await escribir('100');
  await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
  expect(apagados()).toEqual([true, true, true, true]);
  await contestar();
  expect(apagados()).toEqual([true, true, true, true]);
  await atras();
  expect(preguntas()).toHaveLength(0);
  expect(onListo).toHaveBeenCalledTimes(1);
});

it('completando, los cuatro campos están apagados; con algo que falta vuelven a encenderse (E1.130)', async () => {
  registrarMock.mockResolvedValue({ status: 'ok', ingreso: { id: 1, monto: '100', falta: ['cliente'] } as unknown as Ingreso });
  const contestar = demorar(completarMock, ['concepto']);
  await montar();
  await escribir('100');
  await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
  expect(apagados()).toEqual([false, false, false, false]);
  await fireEvent.changeText(screen.getByTestId('ingreso-form-cliente-input'), 'Ana');
  await fireEvent.press(screen.getByTestId('ingreso-form-completar'));
  expect(apagados()).toEqual([true, true, true, true]);
  await contestar();
  expect(apagados()).toEqual([false, false, false, false]);
});

it('completo en el resumen, donde los campos siguen abiertos: escribir no pregunta (E1.130)', async () => {
  registrarMock.mockResolvedValue({ status: 'ok', ingreso: { id: 1, monto: '100', falta: [] } as unknown as Ingreso });
  await montarEnMarco(<FormularioIngreso resumido iniciales={{ monto: '100', cliente: 'Ana' }} onGuardado={jest.fn()} onCancelar={jest.fn()} />);
  await fireEvent.press(screen.getByTestId('ingreso-form-guardar'));
  await fireEvent.press(screen.getByTestId('ingreso-form-cliente-cambiar'));
  await fireEvent.changeText(screen.getByTestId('ingreso-form-cliente-input'), 'Beto');
  await atras();
  expect(preguntas()).toHaveLength(0);
});
