/** `useSinGuardar` + `MarcoGlass` (E1.85): las tres salidas, el foco de la ruta y el gesto. */
let mockEnfocada = true;
jest.mock('expo-router', () => {
  const { useEffect } = require('react');
  return {
    router: { back: jest.fn() },
    useFocusEffect: (cb: () => () => void) =>
      useEffect(() => {
        const limpiar = cb();
        if (!mockEnfocada) limpiar();
      }, [cb]),
  };
});
// El stub global crea un `{ value }` nuevo por render; acá tiene que persistir, como el real.
jest.mock('react-native-reanimated', () => {
  const { useState } = require('react');
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: { View, createAnimatedComponent: (c: unknown) => c },
    createAnimatedComponent: (c: unknown) => c,
    useSharedValue: (inicial: unknown) => useState(() => ({ value: inicial }))[0],
    useAnimatedStyle: () => ({}),
    withTiming: (destino: unknown) => destino,
    withSpring: (destino: unknown, _c: unknown, alTerminar?: (ok: boolean) => void) => {
      alTerminar?.(true);
      return destino;
    },
    runOnJS: (fn: unknown) => fn,
    Easing: { bezier: () => () => 0, out: (fn: unknown) => fn, ease: () => 0 },
  };
});

import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Text } from 'react-native';
import { Gesture } from 'react-native-gesture-handler';

import { atras, enMarco, montarEnMarco, preguntas, registrados, responder, simularSalida } from './pruebaSinGuardar';
import { useSalidaCuidada, useSinGuardar } from './useSinGuardar';

interface Props {
  sucio?: boolean;
  sucioAlSalir?: boolean;
  ocupado?: boolean;
  alCerrar?: () => void;
}

function Formulario({ sucio = false, sucioAlSalir, ocupado = false, alCerrar = () => {} }: Props) {
  useSinGuardar({ sucio, sucioAlSalir, ocupado, alCerrar });
  return <Text>formulario</Text>;
}

let pan: jest.SpyInstance;
simularSalida();
beforeEach(() => {
  mockEnfocada = true;
  pan = jest.spyOn(Gesture, 'Pan');
});
afterEach(() => pan.mockRestore());

async function arrastrar() {
  const gesto = pan.mock.results.at(-1)?.value;
  await act(async () => {
    gesto.handlers.onBegin({});
    gesto.handlers.onUpdate({ translationY: 300 });
    gesto.handlers.onEnd({ translationY: 300, velocityY: 0 });
  });
}

async function montar(props: Props) {
  const alCerrar = jest.fn();
  const salir = jest.fn();
  const vista = await montarEnMarco(<Formulario alCerrar={alCerrar} {...props} />, salir);
  return { vista, alCerrar, salir };
}

const volver = () => fireEvent.press(screen.getByTestId('glass-volver'));

describe('atrás de Android', () => {
  it('limpio: cierra el formulario sin preguntar', async () => {
    const { alCerrar, salir } = await montar({});
    expect(await atras()).toBe(true);
    expect(alCerrar).toHaveBeenCalledTimes(1);
    expect(salir).not.toHaveBeenCalled();
    expect(preguntas()).toHaveLength(0);
  });

  it('aviso cerrado sin elegir («atrás» o toque afuera): vuelve a preguntar', async () => {
    const { alCerrar } = await montar({ sucio: true });
    await atras();
    await act(async () => preguntas()[0]?.[3]?.onDismiss?.());
    await atras();
    expect(preguntas()).toHaveLength(2);
    expect(alCerrar).not.toHaveBeenCalled();
  });

  it('sucio: pregunta; «Descartar» cierra el formulario', async () => {
    const { alCerrar, salir } = await montar({ sucio: true });
    expect(await atras()).toBe(true);
    expect(preguntas()[0]?.slice(0, 2)).toEqual(['¿Salir sin guardar?', 'Se pierde lo que cargaste.']);
    expect(preguntas()[0]?.[3]?.cancelable).toBe(true);
    expect(alCerrar).not.toHaveBeenCalled();
    await responder('Descartar');
    expect(alCerrar).toHaveBeenCalledTimes(1);
    expect(salir).not.toHaveBeenCalled();
  });

  it('guardando: se traga el gesto', async () => {
    const { alCerrar } = await montar({ sucio: true, ocupado: true });
    expect(await atras()).toBe(true);
    expect(alCerrar).not.toHaveBeenCalled();
    expect(preguntas()).toHaveLength(0);
  });

  it('con la ruta sin foco no atiende', async () => {
    mockEnfocada = false;
    await montar({ sucio: true });
    expect(registrados()).toBe(0);
  });

  it('sin formulario no registra nada, y al irse el formulario se retira', async () => {
    const { vista } = await montar({});
    expect(registrados()).toBe(1);
    await vista.rerender(enMarco(<Text>lista</Text>));
    expect(registrados()).toBe(0);
  });

  it('sin marco no registra nada ni pregunta', async () => {
    const alCerrar = jest.fn();
    await render(<Formulario sucio alCerrar={alCerrar} />);
    expect(registrados()).toBe(0);
    expect(await atras()).toBe(false);
    expect(preguntas()).toHaveLength(0);
  });
});

describe.each([
  ['«‹ Volver»', volver],
  ['arrastre', arrastrar],
])('%s', (_nombre, salirPor) => {
  it.each([
    ['limpio', {}],
    ['guardando', { sucio: true, ocupado: true }],
  ])('%s: sale sin preguntar', async (_caso, props) => {
    const { salir } = await montar(props);
    await salirPor();
    expect(salir).toHaveBeenCalledTimes(1);
    expect(preguntas()).toHaveLength(0);
  });

  it('sucio: pregunta, y «Descartar» sale de la función', async () => {
    const { salir, alCerrar } = await montar({ sucio: true });
    await salirPor();
    expect(preguntas()).toHaveLength(1);
    expect(salir).not.toHaveBeenCalled();
    await responder('Descartar');
    expect(salir).toHaveBeenCalledTimes(1);
    expect(alCerrar).not.toHaveBeenCalled();
  });
});

it('doble toque: una sola pregunta; «Seguir cargando» conserva y se puede volver a preguntar', async () => {
  const { salir, alCerrar } = await montar({ sucio: true });
  await volver();
  await volver();
  await atras();
  expect(preguntas()).toHaveLength(1);
  await responder('Seguir cargando');
  expect(salir).not.toHaveBeenCalled();
  expect(alCerrar).not.toHaveBeenCalled();
  expect(screen.getByText('formulario')).toBeTruthy();
  await volver();
  expect(preguntas()).toHaveLength(2);
});

it('el gesto no se rearma al ensuciarse, y el mismo gesto ya pregunta', async () => {
  const salir = jest.fn();
  const vista = await montarEnMarco(<Formulario />, salir);
  const armados = pan.mock.calls.length;
  await vista.rerender(enMarco(<Formulario sucio />, salir));
  // Otro render del marco, ya sucio.
  await vista.rerender(enMarco(<Formulario sucio />, salir));
  expect(pan.mock.calls.length).toBe(armados);
  await arrastrar();
  expect(preguntas()).toHaveLength(1);
});

describe('sucioAlSalir (con `sucio` falso)', () => {
  it.each([
    ['«‹ Volver»', volver],
    ['arrastre', arrastrar],
  ])('%s pregunta', async (_nombre, salirPor) => {
    const { salir } = await montar({ sucioAlSalir: true });
    await salirPor();
    expect(preguntas()).toHaveLength(1);
    expect(salir).not.toHaveBeenCalled();
    await responder('Descartar');
    expect(salir).toHaveBeenCalledTimes(1);
  });

  it('`useSalidaCuidada` pregunta; guardando, no', async () => {
    const accion = jest.fn();
    function Boton() {
      const salir = useSalidaCuidada();
      return <Text onPress={() => salir(accion)}>ir</Text>;
    }
    const arbol = (ocupado: boolean) =>
      enMarco(
        <>
          <Formulario sucioAlSalir ocupado={ocupado} />
          <Boton />
        </>,
      );
    const vista = await render(arbol(false));
    await fireEvent.press(screen.getByText('ir'));
    expect(preguntas()).toHaveLength(1);
    expect(accion).not.toHaveBeenCalled();
    await responder('Seguir cargando');
    await vista.rerender(arbol(true));
    await fireEvent.press(screen.getByText('ir'));
    expect(preguntas()).toHaveLength(1);
    expect(accion).toHaveBeenCalledTimes(1);
  });

  it('«atrás» no pregunta: cierra el formulario', async () => {
    const { alCerrar } = await montar({ sucioAlSalir: true });
    expect(await atras()).toBe(true);
    expect(preguntas()).toHaveLength(0);
    expect(alCerrar).toHaveBeenCalledTimes(1);
  });
});
