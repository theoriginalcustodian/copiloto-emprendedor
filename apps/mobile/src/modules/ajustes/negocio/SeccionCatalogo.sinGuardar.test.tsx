/** El catálogo: qué se pregunta al salir y dónde aparece el formulario (E1.91). */
jest.mock('@copiloto/core', () => ({
  ...jest.requireActual('@copiloto/core'),
  listarConceptos: jest.fn(),
  crearConcepto: jest.fn(),
  editarConcepto: jest.fn(),
  desactivarConcepto: jest.fn(),
}));

import { act, fireEvent, screen, within } from '@testing-library/react-native';

import { crearConcepto, desactivarConcepto, editarConcepto, listarConceptos } from '@copiloto/core';

import { atras, montarEnMarco, preguntas, registrados, responder, simularSalida } from '../../../navegacion/pruebaSinGuardar';
import { SeccionCatalogo } from './SeccionCatalogo';

const CORTE = { id: 1, nombre: 'Corte de pelo', precioReferencia: '8000.00', activo: true };
const COLOR = { id: 2, nombre: 'Color', precioReferencia: null, activo: true };

simularSalida();
beforeEach(() => {
  jest.mocked(listarConceptos).mockReset().mockResolvedValue({ status: 'ok', conceptos: [CORTE, COLOR] });
});

async function montar() {
  await montarEnMarco(<SeccionCatalogo />);
  await screen.findByTestId('catalogo-fila-1');
}
const nombre = () => screen.getByTestId('catalogo-nombre-input');
const tocar = (id: string) => fireEvent.press(screen.getByTestId(id));

it('vacío no se registra; con algo escrito pregunta y «Descartar» limpia', async () => {
  await montar();
  expect(registrados()).toBe(0);
  await fireEvent.changeText(nombre(), 'Barba');
  await atras();
  expect(preguntas()).toHaveLength(1);
  await responder('Descartar');
  expect(nombre().props.value).toBe('');
  expect(registrados()).toBe(0);
});

it('editando sin cambios: «atrás» cierra la edición; con cambios pregunta', async () => {
  await montar();
  await tocar('catalogo-editar-1');
  await atras();
  expect(preguntas()).toHaveLength(0);
  expect(screen.queryByTestId('catalogo-cancelar')).toBeNull();
  await tocar('catalogo-editar-1');
  await fireEvent.changeText(screen.getByTestId('catalogo-precio-input'), '9000');
  await atras();
  expect(preguntas()).toHaveLength(1);
});

it('al editar, el formulario va en el lugar de la fila; el alta, al final', async () => {
  await montar();
  await tocar('catalogo-editar-1');
  const fila = within(screen.getByTestId('catalogo-fila-1'));
  expect(fila.getByTestId('catalogo-nombre-input')).toBeTruthy();
  expect(fila.queryByTestId('catalogo-editar-1')).toBeNull();
  expect(screen.getAllByTestId('catalogo-nombre-input')).toHaveLength(1);
  await tocar('catalogo-cancelar');
  expect(within(screen.getByTestId('catalogo-fila-1')).queryByTestId('catalogo-nombre-input')).toBeNull();
  expect(nombre()).toBeTruthy();
});

it('el aviso va junto al formulario y se borra al escribir', async () => {
  await montar();
  await tocar('catalogo-editar-1');
  await fireEvent.changeText(nombre(), '');
  await tocar('catalogo-guardar');
  expect(within(screen.getByTestId('catalogo-fila-1')).getByTestId('catalogo-aviso')).toBeTruthy();
  await fireEvent.changeText(nombre(), 'C');
  expect(screen.queryByTestId('catalogo-aviso')).toBeNull();
});

it('a medio editar, tocar otro trabajo pregunta; «Descartar» abre el otro', async () => {
  await montar();
  await tocar('catalogo-editar-1');
  await fireEvent.changeText(nombre(), 'Corte y barba');
  await tocar('catalogo-editar-2');
  expect(preguntas()).toHaveLength(1);
  expect(nombre().props.value).toBe('Corte y barba');
  await responder('Descartar');
  expect(within(screen.getByTestId('catalogo-fila-2')).getByTestId('catalogo-nombre-input').props.value).toBe('Color');
});

it('con un alta a medias, tocar un trabajo pregunta; sin cambios, no', async () => {
  await montar();
  await tocar('catalogo-editar-1');
  await tocar('catalogo-editar-2');
  expect(preguntas()).toHaveLength(0);
  await tocar('catalogo-cancelar');
  await fireEvent.changeText(nombre(), 'Barba');
  await tocar('catalogo-editar-1');
  expect(preguntas()).toHaveLength(1);
});

it('guardando no se puede cambiar de fila', async () => {
  jest.mocked(editarConcepto).mockReturnValue(new Promise(() => {}));
  await montar();
  await tocar('catalogo-editar-1');
  await fireEvent.changeText(nombre(), 'Corte y barba');
  await tocar('catalogo-guardar');
  await tocar('catalogo-editar-2');
  expect(preguntas()).toHaveLength(0);
  expect(nombre().props.value).toBe('Corte y barba');
});

it('si la relectura falla, el formulario que no se ve deja de estar registrado', async () => {
  jest.mocked(desactivarConcepto).mockResolvedValue({ status: 'ok' } as never);
  await montar();
  await fireEvent.changeText(nombre(), 'Barba');
  expect(registrados()).toBe(1);
  jest.mocked(listarConceptos).mockRejectedValue(new Error('sin red'));
  await tocar('catalogo-alternar-2');
  await screen.findByTestId('catalogo-no-disponible');
  expect(registrados()).toBe(0);
});

/** Deja el guardado en el aire y devuelve cómo contestarlo. */
function demorar(mock: jest.Mock) {
  let contestar: () => Promise<void> = async () => {};
  mock.mockReturnValue(new Promise((r) => { contestar = async () => { await act(async () => r({ status: 'ok', concepto: CORTE })); }; }));
  return () => contestar();
}

describe.each([
  ['el alta', crearConcepto, async () => {}, ''],
  ['la edición', editarConcepto, () => tocar('catalogo-editar-1'), ''],
])('lo escrito mientras se guarda %s (E1.130)', (_caso, mock, abrir, limpio) => {
  async function guardando() {
    const contestar = demorar(mock as unknown as jest.Mock);
    await montar();
    await abrir();
    await fireEvent.changeText(nombre(), 'Barba');
    await tocar('catalogo-guardar');
    return contestar;
  }

  it('sin tocar nada, al contestar se limpia', async () => {
    const contestar = await guardando();
    await atras();
    expect(preguntas()).toHaveLength(0);
    await contestar();
    expect(nombre().props.value).toBe(limpio);
  });

  it('escribiendo en el medio pregunta al salir, y al contestar queda', async () => {
    const contestar = await guardando();
    await fireEvent.changeText(nombre(), 'Barba y bigote');
    await atras();
    expect(preguntas()).toHaveLength(1);
    await responder('Seguir cargando');
    await contestar();
    expect(nombre().props.value).toBe('Barba y bigote');
  });
});
