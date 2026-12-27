/** `FormularioPresupuesto` — qué cuenta como «sin guardar» y a dónde cierra (E1.85). */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, listarConceptos: jest.fn(), crearPresupuesto: jest.fn() };
});

import { fireEvent, screen } from '@testing-library/react-native';

import { crearPresupuesto, listarConceptos, type Presupuesto } from '@copiloto/core';

import { atras, montarEnMarco, preguntas, responder, simularSalida } from '../../navegacion/pruebaSinGuardar';
import { FormularioPresupuesto, type FormularioPresupuestoProps } from './FormularioPresupuesto';

const crearMock = crearPresupuesto as jest.MockedFunction<typeof crearPresupuesto>;
simularSalida();
beforeEach(() => {
  crearMock.mockReset();
  jest.mocked(listarConceptos).mockResolvedValue({ status: 'ok', conceptos: [] });
});

async function montar(props: Partial<FormularioPresupuestoProps> = {}) {
  const onCancelar = jest.fn();
  await montarEnMarco(<FormularioPresupuesto onCreado={jest.fn()} onCancelar={onCancelar} {...props} />);
  return { onCancelar };
}
const escribir = (campo: string, texto: string) =>
  fireEvent.changeText(screen.getByTestId(`formulario-presupuesto-${campo}-input`), texto);

it.each(['concepto', 'nombre', 'item-0-precio'])('sucio al escribir %s; limpio al volver al valor inicial', async (campo) => {
  const { onCancelar } = await montar();
  await escribir(campo, '1');
  await atras();
  expect(preguntas()).toHaveLength(1);
  await responder('Seguir cargando');
  await escribir(campo, '');
  await atras();
  expect(preguntas()).toHaveLength(1);
  expect(onCancelar).toHaveBeenCalledTimes(1);
});

it('corrigiendo, abre limpio', async () => {
  const corrige = {
    id: 1,
    numero: 1,
    concepto: 'Pintura',
    receptor: { nombre: 'Ana', docTipo: 99, docNro: null, contacto: null },
    items: [{ descripcion: 'Mano de obra', cantidad: '1.00', precioUnitario: '1500.50' }],
  } as unknown as Presupuesto;
  const { onCancelar } = await montar({ corrige });
  await atras();
  expect(preguntas()).toHaveLength(0);
  expect(onCancelar).toHaveBeenCalledTimes(1);
});

it('lo dictado es sucio de entrada', async () => {
  await montar({ iniciales: { concepto: 'Pintura' } });
  await atras();
  expect(preguntas()).toHaveLength(1);
});

it('guardando: atrás se ignora', async () => {
  crearMock.mockReturnValue(new Promise(() => {}));
  const { onCancelar } = await montar({
    iniciales: { concepto: 'Pintura', receptor: { nombre: 'Ana' }, items: [{ descripcion: 'x', cantidad: '1', precioUnitario: '10' }] },
  });
  await fireEvent.press(screen.getByTestId('formulario-presupuesto-guardar'));
  expect(crearMock).toHaveBeenCalled();
  expect(await atras()).toBe(true);
  expect(preguntas()).toHaveLength(0);
  expect(onCancelar).not.toHaveBeenCalled();
});
