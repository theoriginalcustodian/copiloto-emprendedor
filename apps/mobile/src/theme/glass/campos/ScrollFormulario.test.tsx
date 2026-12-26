import { act, render } from '@testing-library/react-native';
import { createRef, type PropsWithChildren } from 'react';
import { Keyboard, Text } from 'react-native';

const mockScrollTo = jest.fn();
jest.mock('react-native-gesture-handler', () => {
  const { forwardRef, useImperativeHandle } = require('react');
  const { View: Vista } = require('react-native');
  return {
    ...jest.requireActual('react-native-gesture-handler'),
    ScrollView: forwardRef(({ children }: PropsWithChildren, ref: unknown) => {
      useImperativeHandle(ref, () => ({ scrollTo: mockScrollTo }));
      return <Vista>{children}</Vista>;
    }),
  };
});

const mockArea = jest.requireActual('@react-native/jest-preset/jest/MockNativeMethods').default.measureInWindow as jest.Mock;

import { ScrollFormulario, useRevelarCampo, type NodoMedible } from './ScrollFormulario';

const revelar = createRef<(n: NodoMedible) => void>() as { current: (n: NodoMedible) => void };
function Campo() {
  revelar.current = useRevelarCampo();
  return <Text>campo</Text>;
}
const arbol = (contenidoVisible?: string) => (
  <ScrollFormulario contenidoVisible={contenidoVisible}>
    <Campo />
  </ScrollFormulario>
);

describe('ScrollFormulario — al cambiar de contenido vuelve arriba', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockScrollTo.mockClear();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('🔴 vuelve arriba, sin animación, cuando cambia lo que se muestra', async () => {
    const { rerender } = await render(arbol('resumen'));
    expect(mockScrollTo).not.toHaveBeenCalled();
    await rerender(arbol('comprobante'));
    expect(mockScrollTo.mock.calls).toEqual([[{ y: 0, animated: false }]]);
  });

  it('no se mueve si se vuelve a dibujar lo mismo, ni en una pantalla que no lo declara', async () => {
    const { rerender } = await render(arbol('items'));
    await rerender(arbol('items'));
    expect(mockScrollTo).not.toHaveBeenCalled();
    const otra = await render(arbol());
    await otra.rerender(arbol());
    expect(mockScrollTo).not.toHaveBeenCalled();
  });

  it('un campo se revela; si antes cambió el contenido, ya no mueve la pantalla nueva', async () => {
    const alAbrirTeclado: Array<() => void> = [];
    jest.spyOn(Keyboard, 'addListener').mockImplementation(((evento: string, f: () => void) => {
      if (evento === 'keyboardDidShow') alAbrirTeclado.push(f);
      return { remove: () => undefined };
    }) as never);
    const medir = jest.fn();
    const { rerender } = await render(arbol('items'));
    const espera = () => act(async () => void jest.advanceTimersByTime(200));
    mockArea.mockImplementation((cb) => cb(0, 0, 390, 800));
    await act(async () => revelar.current({ measureInWindow: medir }));
    await espera();
    expect(medir).toHaveBeenCalledTimes(1);
    await act(async () => revelar.current({ measureInWindow: medir }));
    await rerender(arbol('resumen'));
    await espera();
    expect(medir).toHaveBeenCalledTimes(1);
    // El teclado abre recién ahora, por otro campo: tampoco vuelve al de antes.
    await act(async () => alAbrirTeclado.forEach((f) => f()));
    await espera();
    expect(medir).toHaveBeenCalledTimes(1);
  });
});
