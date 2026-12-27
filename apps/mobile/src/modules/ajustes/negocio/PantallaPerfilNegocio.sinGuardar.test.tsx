/** «Mi negocio» y sus vistas: qué se pregunta al salir y a dónde se vuelve (E1.91). */
jest.mock('expo-router', () => {
  const { useEffect } = require('react');
  return { router: { back: jest.fn() }, useFocusEffect: (cb: () => void) => useEffect(cb, [cb]) };
});
// Valores compartidos persistentes y estilo calculado: así se ve dónde quedó el vidrio.
jest.mock('react-native-reanimated', () => {
  const { useState } = require('react');
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: { View, createAnimatedComponent: (c: unknown) => c },
    createAnimatedComponent: (c: unknown) => c,
    useSharedValue: (inicial: unknown) => useState(() => ({ value: inicial }))[0],
    useAnimatedStyle: (fn: () => unknown) => fn(),
    withTiming: (destino: unknown) => destino,
    withSpring: (destino: unknown, _c: unknown, alTerminar?: (ok: boolean) => void) => {
      alTerminar?.(true);
      return destino;
    },
    runOnJS: (fn: unknown) => fn,
    Easing: { bezier: () => () => 0, out: (fn: unknown) => fn, ease: () => 0 },
  };
});
jest.mock('@copiloto/core', () => ({
  ...jest.requireActual('@copiloto/core'),
  leerPerfilNegocio: jest.fn(),
  guardarPerfilNegocio: jest.fn(),
  leerEjemploDeTono: jest.fn().mockResolvedValue(null),
  listarConceptos: jest.fn().mockResolvedValue({
    status: 'ok', conceptos: [{ id: 1, nombre: 'Corte de pelo', precioReferencia: '8000.00', activo: true }],
  }),
  editarConcepto: jest.fn(),
}));

import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { router } from 'expo-router';
import { StyleSheet } from 'react-native';
import { Gesture } from 'react-native-gesture-handler';

import { editarConcepto, guardarPerfilNegocio, leerPerfilNegocio } from '@copiloto/core';

import { atras, preguntas, responder, simularSalida } from '../../../navegacion/pruebaSinGuardar';
import { ThemeProvider } from '../../../theme/ThemeProvider';
import { PantallaPerfilNegocio } from './PantallaPerfilNegocio';

const PERFIL = {
  queVende: 'Electricidad', aQuien: 'ambos' as const, nombreComercial: '', horarioAtencion: '', telefono: '', email: '',
  formalidad: 'cercano' as const, largoRespuesta: 'breve' as const, nombreCopiloto: 'Copi',
  modoCeremonia: 'confirmacion' as const, actualizadoEn: '2026-07-21T22:14:03.120Z',
};
const leer = jest.mocked(leerPerfilNegocio);
const volverRuta = jest.mocked(router.back);

let pan: jest.SpyInstance;
simularSalida();
beforeEach(() => {
  volverRuta.mockClear();
  leer.mockReset().mockResolvedValue({ status: 'ok', perfil: PERFIL });
  jest.mocked(guardarPerfilNegocio).mockReset();
  pan = jest.spyOn(Gesture, 'Pan');
});
afterEach(() => pan.mockRestore());

const montar = () => render(<ThemeProvider><PantallaPerfilNegocio /></ThemeProvider>);
const tocar = async (id: string) => fireEvent.press(await screen.findByTestId(id));
const escribir = (texto: string) =>
  fireEvent.changeText(screen.getByTestId('perfil-negocio-que-vende-input'), texto);

async function arrastrar() {
  const gesto = pan.mock.results.at(-1)?.value;
  await act(async () => {
    gesto.handlers.onBegin({});
    gesto.handlers.onUpdate({ translationY: 300 });
    gesto.handlers.onEnd({ translationY: 300, velocityY: 0 });
  });
}

/** Cuánto bajó el vidrio: el primer ancestro del marco con `transform`. */
function bajada(marco: string): number {
  let nodo = screen.getByTestId(marco).parent;
  while (nodo != null) {
    const t = StyleSheet.flatten(nodo.props.style)?.transform as { translateY?: number }[] | undefined;
    if (t != null) return t[0]?.translateY ?? 0;
    nodo = nodo.parent;
  }
  throw new Error('sin panel');
}

it('editando con cambios: «atrás» pregunta y «Descartar» vuelve a la ficha como Cancelar', async () => {
  await montar();
  await tocar('perfil-negocio-editar');
  await escribir('Plomería');
  expect(await atras()).toBe(true);
  expect(preguntas()).toHaveLength(1);
  await responder('Descartar');
  expect(screen.getByTestId('perfil-negocio-ficha-que-vende')).toHaveTextContent('Electricidad');
});

it.each([
  ['«‹ Volver»', () => tocar('glass-volver')],
  ['arrastre', arrastrar],
])('editando con cambios: %s pregunta y «Descartar» sale', async (_nombre, salir) => {
  await montar();
  await tocar('perfil-negocio-editar');
  await escribir('Plomería');
  await salir();
  expect(preguntas()).toHaveLength(1);
  expect(volverRuta).not.toHaveBeenCalled();
  await responder('Descartar');
  expect(volverRuta).toHaveBeenCalledTimes(1);
});

it('editando sin cambios: «atrás» vuelve a la ficha sin preguntar', async () => {
  await montar();
  await tocar('perfil-negocio-editar');
  expect(await atras()).toBe(true);
  expect(preguntas()).toHaveLength(0);
  expect(screen.getByTestId('perfil-negocio-ficha')).toBeTruthy();
});

it('sin nada guardado: limpio «atrás» es de Android; con cambios, «Descartar» sale', async () => {
  leer.mockResolvedValue({ status: 'ok', perfil: null });
  await montar();
  await screen.findByTestId('perfil-negocio-que-vende-input');
  expect(await atras()).toBe(false);
  await escribir('Plomería');
  expect(await atras()).toBe(true);
  await responder('Descartar');
  expect(volverRuta).toHaveBeenCalledTimes(1);
});

it('recién guardado no queda sucio', async () => {
  jest.mocked(guardarPerfilNegocio).mockResolvedValue({ status: 'ok', perfil: { ...PERFIL, queVende: 'Plomería' } });
  await montar();
  await tocar('perfil-negocio-editar');
  await escribir('Plomería');
  await tocar('perfil-negocio-guardar-negocio');
  await screen.findByTestId('perfil-negocio-guardado');
  expect(await atras()).toBe(false);
  expect(preguntas()).toHaveLength(0);
});

describe.each([
  ['«Cómo hablarle»', 'perfil-negocio-tono-fila', 'pantalla-tono'],
  ['«Antes de guardar»', 'perfil-negocio-modo-fila', 'pantalla-modo'],
])('%s vuelve a Mi negocio', (_vista, fila, marco) => {
  it.each([
    ['«atrás»', async () => void (await atras())],
    ['«‹ Volver»', () => tocar('glass-volver')],
    ['arrastre', arrastrar],
  ])('con %s, y el vidrio queda arriba', async (_nombre, salir) => {
    await montar();
    await tocar(fila);
    await screen.findByTestId(marco);
    await salir();
    expect(screen.getByTestId('pantalla-perfil-negocio')).toBeTruthy();
    expect(bajada('pantalla-perfil-negocio')).toBe(0);
    expect(volverRuta).not.toHaveBeenCalled();
  });
});

it('«Volver a Mi negocio» de «Cómo hablarle» con cambios pregunta; «Descartar» vuelve', async () => {
  await montar();
  await tocar('perfil-negocio-tono-fila');
  await fireEvent.changeText(await screen.findByTestId('tono-nombre-input'), 'Rulo');
  await tocar('tono-volver');
  expect(preguntas()).toHaveLength(1);
  expect(screen.getByTestId('pantalla-tono')).toBeTruthy();
  await responder('Descartar');
  expect(screen.getByTestId('pantalla-perfil-negocio')).toBeTruthy();
});

it('con «Antes de guardar» en curso, «Editar» no abre; al contestar, sí (E1.130)', async () => {
  leer.mockResolvedValue({ status: 'ok', perfil: { ...PERFIL, modoCeremonia: 'automatico' } });
  let contestar: (v: Awaited<ReturnType<typeof guardarPerfilNegocio>>) => void = () => {};
  jest.mocked(guardarPerfilNegocio).mockReturnValue(new Promise((r) => { contestar = r; }));
  await montar();
  await tocar('perfil-negocio-modo-fila');
  await tocar('perfil-negocio-volver-confirmacion');
  await tocar('perfil-negocio-modo-volver');
  await tocar('perfil-negocio-editar');
  expect(screen.queryByTestId('perfil-negocio-que-vende-input')).toBeNull();
  await act(async () => contestar({ status: 'ok', perfil: PERFIL }));
  await tocar('perfil-negocio-editar');
  expect(screen.getByTestId('perfil-negocio-que-vende-input')).toBeTruthy();
});

const nombreTrabajo = () => screen.getByTestId('perfil-negocio-catalogo-nombre-input');
const aMedias = {
  'un alta': async () => fireEvent.changeText(await screen.findByTestId('perfil-negocio-catalogo-nombre-input'), 'Barba'),
  'una edición': async () => {
    await tocar('perfil-negocio-catalogo-editar-1');
    await fireEvent.changeText(nombreTrabajo(), 'Barba');
  },
};

describe.each([
  ['«Editar»', 'perfil-negocio-editar', 'perfil-negocio-que-vende-input'],
  ['«Antes de guardar»', 'perfil-negocio-modo-fila', 'pantalla-modo'],
  ['«Cómo te habla»', 'perfil-negocio-tono-fila', 'pantalla-tono'],
])('%s con el catálogo (E1.130)', (_nombre, toque, destino) => {
  it.each(Object.entries(aMedias))('con %s a medias pregunta', async (_caso, escribirTrabajo) => {
    await montar();
    await screen.findByTestId('perfil-negocio-catalogo-fila-1');
    await escribirTrabajo();
    await tocar(toque);
    expect(preguntas()).toHaveLength(1);
    await responder('Seguir cargando');
    expect(nombreTrabajo().props.value).toBe('Barba');
    await tocar(toque);
    await responder('Descartar');
    expect(screen.getByTestId(destino)).toBeTruthy();
  });

  it('sin nada escrito no pregunta', async () => {
    await montar();
    await screen.findByTestId('perfil-negocio-catalogo-fila-1');
    await tocar(toque);
    expect(preguntas()).toHaveLength(0);
    expect(screen.getByTestId(destino)).toBeTruthy();
  });
});

it('escribiendo mientras se guarda un trabajo, «Editar» pregunta (E1.130)', async () => {
  jest.mocked(editarConcepto).mockReturnValue(new Promise(() => {}));
  await montar();
  await tocar('perfil-negocio-catalogo-editar-1');
  await fireEvent.changeText(nombreTrabajo(), 'Barba');
  await tocar('perfil-negocio-catalogo-guardar');
  await fireEvent.changeText(nombreTrabajo(), 'Barba y bigote');
  await tocar('perfil-negocio-editar');
  expect(preguntas()).toHaveLength(1);
});

it.each([
  ['el tono', 'perfil-negocio-tono-fila', 'tono-guardar', 'tono-volver', { nombreCopiloto: 'Rulo' }, 'Rulo'],
])('la respuesta tardía de %s no pisa lo que se escribe en «Mi negocio»', async (_caso, fila, guardar, volver, cambio, visto) => {
  leer.mockResolvedValue({ status: 'ok', perfil: { ...PERFIL, modoCeremonia: 'automatico' } });
  let contestar: (v: Awaited<ReturnType<typeof guardarPerfilNegocio>>) => void = () => {};
  jest.mocked(guardarPerfilNegocio).mockReturnValue(new Promise((r) => { contestar = r; }));
  await montar();
  await tocar(fila);
  if (guardar === 'tono-guardar') await fireEvent.changeText(await screen.findByTestId('tono-nombre-input'), 'Rulo');
  await tocar(guardar);
  await tocar(volver);
  await tocar('perfil-negocio-editar');
  await escribir('Plomería');
  await act(async () => contestar({ status: 'ok', perfil: { ...PERFIL, ...cambio } }));
  expect(screen.getByTestId('perfil-negocio-que-vende-input').props.value).toBe('Plomería');
  await tocar('perfil-negocio-cancelar');
  expect(screen.getByText(new RegExp(visto))).toBeTruthy();
});
