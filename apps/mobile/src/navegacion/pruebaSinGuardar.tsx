/** Andamiaje de prueba: monta un formulario en `MarcoGlass` y simula «atrás» y la respuesta a la pregunta. */
import { act, render } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import { Alert, BackHandler } from 'react-native';

import { MarcoGlass } from '../theme/glass/MarcoGlass';
import { ThemeProvider } from '../theme/ThemeProvider';

let manejadores: Parameters<typeof BackHandler.addEventListener>[1][] = [];

export function simularSalida() {
  beforeEach(() => {
    manejadores = [];
    jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_evento, fn) => {
      manejadores.push(fn);
      return { remove: () => { manejadores = manejadores.filter((m) => m !== fn); } };
    });
    jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.mocked(BackHandler.addEventListener).mockRestore();
    jest.mocked(Alert.alert).mockRestore();
  });
}

export const registrados = () => manejadores.length;
export const preguntas = () => jest.mocked(Alert.alert).mock.calls;

/** `false` = nadie lo tomó: sale Android. */
export async function atras() {
  let tomado = false;
  await act(async () => {
    tomado = manejadores.at(-1)?.({} as never) === true;
  });
  return tomado;
}

export async function responder(texto: 'Seguir cargando' | 'Descartar') {
  const botones = preguntas().at(-1)?.[2] ?? [];
  await act(async () => {
    botones.find((b) => b.text === texto)?.onPress?.();
  });
}

export function enMarco(hijo: ReactElement, onVolver: () => void = () => {}) {
  return (
    <ThemeProvider>
      <MarcoGlass titulo="Prueba" icono="ingresos" onVolver={onVolver}>
        {hijo}
      </MarcoGlass>
    </ThemeProvider>
  );
}

export const montarEnMarco = (hijo: ReactElement, onVolver?: () => void) => render(enMarco(hijo, onVolver));
