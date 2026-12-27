/** «Cómo hablarle»: qué cuenta como sin guardar (E1.91). */
jest.mock('@copiloto/core', () => ({
  ...jest.requireActual('@copiloto/core'),
  leerPerfilNegocio: jest.fn(),
  guardarPerfilNegocio: jest.fn(),
  leerEjemploDeTono: jest.fn().mockResolvedValue(null),
}));

import { fireEvent, render, screen } from '@testing-library/react-native';

import { guardarPerfilNegocio, leerPerfilNegocio } from '@copiloto/core';

import { atras, preguntas, responder, simularSalida } from '../../../navegacion/pruebaSinGuardar';
import { ThemeProvider } from '../../../theme/ThemeProvider';
import { PantallaTono } from './PantallaTono';

const PERFIL = {
  queVende: '', aQuien: 'ambos' as const, nombreComercial: '', horarioAtencion: '', telefono: '', email: '',
  formalidad: 'formal' as const, largoRespuesta: 'detallado' as const, nombreCopiloto: 'Copi',
  modoCeremonia: 'confirmacion' as const, actualizadoEn: '2026-07-21T22:14:03.120Z',
};

simularSalida();
beforeEach(() => {
  jest.mocked(leerPerfilNegocio).mockReset().mockResolvedValue({ status: 'ok', perfil: PERFIL });
  jest.mocked(guardarPerfilNegocio).mockReset().mockResolvedValue({ status: 'ok', perfil: PERFIL });
});

async function montar() {
  const onVolver = jest.fn();
  await render(<ThemeProvider><PantallaTono onVolver={onVolver} /></ThemeProvider>);
  await screen.findByTestId('tono-nombre-input');
  return onVolver;
}
const escribir = (texto: string) => fireEvent.changeText(screen.getByTestId('tono-nombre-input'), texto);

it('recién cargado: «atrás» vuelve sin preguntar', async () => {
  const onVolver = await montar();
  await atras();
  expect(preguntas()).toHaveLength(0);
  expect(onVolver).toHaveBeenCalledTimes(1);
});

it('con cambios: pregunta, y «Descartar» vuelve', async () => {
  const onVolver = await montar();
  await escribir('Rulo');
  await atras();
  expect(preguntas()).toHaveLength(1);
  expect(onVolver).not.toHaveBeenCalled();
  await responder('Descartar');
  expect(onVolver).toHaveBeenCalledTimes(1);
});

it('recién guardado no pregunta', async () => {
  const onVolver = await montar();
  await escribir('Rulo');
  await fireEvent.press(screen.getByTestId('tono-guardar'));
  await screen.findByTestId('tono-guardado');
  await atras();
  expect(preguntas()).toHaveLength(0);
  expect(onVolver).toHaveBeenCalledTimes(1);
});
