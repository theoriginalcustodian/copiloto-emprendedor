/** `FormularioCliente` — qué cuenta como «sin guardar» y a dónde cierra (E1.85). */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, crearCliente: jest.fn() };
});

import { fireEvent, render, screen } from '@testing-library/react-native';

import { crearCliente, type Cliente } from '@copiloto/core';

import { atras, montarEnMarco, preguntas, responder, simularSalida } from '../../navegacion/pruebaSinGuardar';
import { ThemeProvider } from '../../theme/ThemeProvider';
import { FormularioCliente, type FormularioClienteProps } from './FormularioCliente';

const crearMock = crearCliente as jest.MockedFunction<typeof crearCliente>;
simularSalida();
beforeEach(() => crearMock.mockReset());

async function montar(props: Partial<FormularioClienteProps> = {}) {
  const onCancelar = jest.fn();
  await montarEnMarco(
    <FormularioCliente onGuardado={jest.fn()} onDuplicado={jest.fn()} onAbrirCliente={jest.fn()} onCancelar={onCancelar} {...props} />,
  );
  return { onCancelar };
}
const escribir = (texto: string) => fireEvent.changeText(screen.getByTestId('formulario-cliente-nombre-input'), texto);

it('sucio al escribir; limpio al volver al valor inicial', async () => {
  const { onCancelar } = await montar();
  await escribir('Ana');
  await atras();
  expect(preguntas()).toHaveLength(1);
  await responder('Seguir cargando');
  await escribir('');
  await atras();
  expect(preguntas()).toHaveLength(1);
  expect(onCancelar).toHaveBeenCalledTimes(1);
});

it('editando abre limpio', async () => {
  const edita = { id: 1, nombre: 'Ana', docTipo: 96, docNro: '30111222' } as unknown as Cliente;
  const { onCancelar } = await montar({ edita });
  await atras();
  expect(preguntas()).toHaveLength(0);
  expect(onCancelar).toHaveBeenCalledTimes(1);
});

it('lo dictado es sucio de entrada', async () => {
  await montar({ iniciales: { nombre: 'Ana' } });
  await atras();
  expect(preguntas()).toHaveLength(1);
});

it('con el homónimo a la vista sigue sucio', async () => {
  crearMock.mockResolvedValue({ status: 'duplicado', duplicado: { por: 'nombre', dueno: null } as never });
  await montar();
  await escribir('Ana');
  await fireEvent.press(screen.getByTestId('formulario-cliente-guardar'));
  expect(screen.getByTestId('formulario-cliente-homonimo')).toBeTruthy();
  await atras();
  expect(preguntas()).toHaveLength(1);
});

it('guardando: atrás se ignora', async () => {
  crearMock.mockReturnValue(new Promise(() => {}));
  const { onCancelar } = await montar();
  await escribir('Ana');
  await fireEvent.press(screen.getByTestId('formulario-cliente-guardar'));
  expect(await atras()).toBe(true);
  expect(preguntas()).toHaveLength(0);
  expect(onCancelar).not.toHaveBeenCalled();
});

it.each([
  ['dentro del marco pregunta antes', true],
  ['fuera del marco (chat) va directo', false],
])('«Abrir ese»: %s', async (_caso, conMarco) => {
  const dueno = { id: 7, nombre: 'Ana' } as unknown as Cliente;
  crearMock.mockResolvedValue({ status: 'duplicado', duplicado: { por: 'nombre', dueno } as never });
  const onAbrirCliente = jest.fn();
  const form = <FormularioCliente onGuardado={jest.fn()} onDuplicado={jest.fn()} onAbrirCliente={onAbrirCliente} onCancelar={jest.fn()} />;
  if (conMarco) await montarEnMarco(form);
  else await render(<ThemeProvider>{form}</ThemeProvider>);
  await escribir('Ana');
  await fireEvent.press(screen.getByTestId('formulario-cliente-guardar'));
  await fireEvent.press(screen.getByTestId('formulario-cliente-homonimo-abrir'));
  expect(preguntas()).toHaveLength(conMarco ? 1 : 0);
  if (conMarco) {
    expect(onAbrirCliente).not.toHaveBeenCalled();
    await responder('Descartar');
  }
  expect(onAbrirCliente).toHaveBeenCalledWith(dueno);
});
