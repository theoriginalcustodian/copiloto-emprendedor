/**
 * «Atrás» de Android en la pantalla principal: cierra lo que está encima de Mi día y, en reposo, deja salir.
 *
 * Los paneles se simulan: el mock de Reanimated no corre animaciones ni reacciones. Cada simulación escribe
 * el progreso que publica el panel real (ver `PanelDeslizable.test` para esa mitad) y avisa por los callbacks
 * de estado asentado. El gesto del sistema se verifica con `e2e/flujos/atras.yaml`.
 */
const mockFoco = { enfocada: true, oyentes: new Set<(v: boolean) => void>() };
jest.mock('expo-router', () => {
  const { useEffect, useState } = require('react');
  return {
    router: { push: jest.fn() },
    useFocusEffect: (cb: () => void) => {
      const [enfocada, setEnfocada] = useState(mockFoco.enfocada);
      useEffect(() => {
        mockFoco.oyentes.add(setEnfocada);
        return () => {
          mockFoco.oyentes.delete(setEnfocada);
        };
      }, []);
      useEffect(() => (enfocada ? cb() : undefined), [enfocada, cb]);
    },
  };
});

jest.mock('../modules/auth/useSession', () => ({
  useSession: () => ({ me: { cliente_id: 'cli-principal-test', email: 'usuario@copiloto.test' } }),
}));

const mockChat: { props?: any } = {};
jest.mock('./PanelDeslizable', () => {
  const { View } = require('react-native');
  return {
    ...jest.requireActual('./PanelDeslizable'),
    PanelDeslizable: (props: any) => {
      mockChat.props = props;
      return (
        <View>
          {props.fondo}
          {props.children}
        </View>
      );
    },
  };
});

const mockFunciones: { props?: any } = {};
jest.mock('./PanelFunciones', () => {
  const { View } = require('react-native');
  return {
    ...jest.requireActual('./PanelFunciones'),
    PanelFunciones: (props: any) => {
      mockFunciones.props = props;
      return <View>{props.children}</View>;
    },
  };
});

import { useRef } from 'react';
import { BackHandler } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';

import { registrarCaptura, reiniciarCapturasParaTest } from '../navegacion/capturaEnCurso';
import { ThemeProvider } from '../theme/ThemeProvider';
import { PantallaPrincipal } from './PantallaPrincipal';
import { pedirTutorial, tomarTutorialPendiente } from './tutorialPendiente';

let manejadores: (() => boolean)[] = [];

beforeEach(() => {
  manejadores = [];
  mockFoco.enfocada = true;
  // El stub global devuelve un objeto NUEVO por render; el hook real es estable.
  const Reanimated = require('react-native-reanimated');
  jest.spyOn(Reanimated, 'useSharedValue').mockImplementation((inicial: unknown) => useRef({ value: inicial }).current);
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_evento, handler) => {
    const h = handler as () => boolean;
    manejadores.push(h);
    return {
      remove: () => {
        manejadores = manejadores.filter((x) => x !== h);
      },
    };
  });
});

afterEach(async () => {
  jest.restoreAllMocks();
  await act(async () => reiniciarCapturasParaTest());
  tomarTutorialPendiente();
});

async function envolver() {
  return render(
    <ThemeProvider>
      <PantallaPrincipal />
    </ThemeProvider>,
  );
}

/** Un «atrás»: el último registrado gana, como en Android. `false` = sale de la app. */
async function atras(): Promise<boolean> {
  let consumido = false;
  await act(async () => {
    consumido = [...manejadores].reverse().some((h) => h());
  });
  return consumido;
}

async function funciones(progreso: number) {
  await act(async () => {
    mockFunciones.props.progreso.value = progreso;
    mockFunciones.props.onAbiertoChange?.(progreso === 1);
  });
}

async function chat(progreso: number) {
  await act(async () => {
    if (mockChat.props.progreso) mockChat.props.progreso.value = progreso;
    mockChat.props.onPanelAbajoChange?.(progreso === 0);
  });
}

const senales = () => ({ bajar: mockChat.props.senalBajar, cerrar: mockFunciones.props.senalCerrar });

describe('PantallaPrincipal — «atrás» de Android', () => {
  it('Mi día en reposo recién abierta: no lo maneja, Android sale', async () => {
    await envolver();
    expect(manejadores).toHaveLength(1);
    expect(await atras()).toBe(false);
  });

  it('🔴 recién abierta, con «Tus funciones» abierto: cierra el panel en vez de salir', async () => {
    await envolver();
    await funciones(1);
    expect(await atras()).toBe(true);
    expect(senales()).toEqual({ bajar: 0, cerrar: 1 });
  });

  it('«Tus funciones» abriéndose también se cierra', async () => {
    await envolver();
    await funciones(0.1);
    expect(await atras()).toBe(true);
    expect(senales().cerrar).toBe(1);
  });

  it.each([
    ['arriba', 1],
    ['subiendo', 0.1],
  ])('con el chat %s lo baja a Mi día', async (_nombre, progreso) => {
    await envolver();
    await chat(progreso);
    expect(await atras()).toBe(true);
    expect(senales()).toEqual({ bajar: 1, cerrar: 0 });
  });

  it('con el chat arriba y «Tus funciones» abierto debajo: primero baja el chat, que es lo que está encima', async () => {
    await envolver();
    await funciones(1);
    await chat(1);
    expect(await atras()).toBe(true);
    expect(senales()).toEqual({ bajar: 1, cerrar: 0 });
  });

  it('🔴 después de subir y bajar el chat, Mi día en reposo vuelve a salir', async () => {
    await envolver();
    await chat(1);
    await chat(0);
    expect(await atras()).toBe(false);
  });

  it('doble «atrás»: el primero cierra el panel y el segundo, ya en reposo, sale', async () => {
    await envolver();
    await funciones(1);
    expect(await atras()).toBe(true);
    await funciones(0);
    expect(await atras()).toBe(false);
  });

  it('doble «atrás» antes de que termine de bajar el chat: no sale a mitad de camino', async () => {
    await envolver();
    await chat(1);
    expect(await atras()).toBe(true);
    await chat(0.5);
    expect(await atras()).toBe(true);
    expect(senales().bajar).toBe(2);
  });

  it('🔴 con un audio sin resolver se consume y no mueve nada, ni siquiera en reposo', async () => {
    await envolver();
    await act(async () => {
      registrarCaptura();
    });
    expect(await atras()).toBe(true);
    await chat(1);
    await funciones(1);
    expect(await atras()).toBe(true);
    expect(senales()).toEqual({ bajar: 0, cerrar: 0 });
  });

  it('🔴 con otra ruta a la vista no actúa, y vuelve a actuar al recuperar el foco', async () => {
    await envolver();
    await funciones(1);
    await act(async () => mockFoco.oyentes.forEach((o) => o(false)));
    expect(manejadores).toHaveLength(0);
    expect(await atras()).toBe(false);
    await act(async () => mockFoco.oyentes.forEach((o) => o(true)));
    expect(await atras()).toBe(true);
  });

  it('🔴 con el tutorial a la vista vuelve un paso, y en el primero lo cierra', async () => {
    pedirTutorial();
    await envolver();
    const titulo = () => screen.getByTestId('tutorial-titulo');
    await fireEvent.press(screen.getByTestId('tutorial-siguiente'));
    expect(titulo()).toHaveTextContent('Acá me hablás');
    expect(await atras()).toBe(true);
    expect(titulo()).toHaveTextContent('Esto es Mi día');
    expect(await atras()).toBe(true);
    expect(screen.queryByTestId('tutorial')).toBeNull();
    expect(await atras()).toBe(false);
  });
});
