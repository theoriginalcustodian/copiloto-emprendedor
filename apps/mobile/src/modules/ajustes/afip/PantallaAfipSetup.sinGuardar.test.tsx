/** Facturación ARCA: qué cuenta como sin guardar y por qué un botón está apagado (E1.91). */
jest.mock('expo-router', () => {
  const { useEffect } = require('react');
  return { router: { back: jest.fn() }, useFocusEffect: (cb: () => void) => useEffect(cb, [cb]) };
});
jest.mock('../../../adapters/almacen', () => ({
  almacenClave: { leer: jest.fn(), guardar: jest.fn().mockResolvedValue(undefined), borrar: jest.fn() },
}));
jest.mock('../../auth', () => ({ useSession: () => ({ me: { es_admin: false } }) }));
jest.mock('@copiloto/core', () => ({
  ...jest.requireActual('@copiloto/core'),
  leerPerfil: jest.fn(),
  guardarPerfil: jest.fn(),
  conectarArca: jest.fn(),
  estadoAfip: jest.fn(),
}));

import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { router } from 'expo-router';

import { conectarArca, estadoAfip, guardarPerfil, leerPerfil } from '@copiloto/core';

import { almacenClave } from '../../../adapters/almacen';
import { atras, preguntas, responder, simularSalida } from '../../../navegacion/pruebaSinGuardar';
import { ThemeProvider } from '../../../theme/ThemeProvider';
import { PantallaAfipSetup } from './PantallaAfipSetup';

const CUIT = '20123456786';
const PERFIL = {
  cuit: CUIT, razonSocial: 'Panadería Ana', domicilioComercial: 'Av. 1', condicionIva: 'monotributo' as const,
  ingresosBrutos: '123', inicioActividades: '2020-01-15', puntoVenta: 3, guardarEnDrive: false,
};
const volverRuta = jest.mocked(router.back);

simularSalida();
beforeEach(() => {
  volverRuta.mockClear();
  jest.mocked(almacenClave.leer).mockReset().mockResolvedValue(CUIT);
  jest.mocked(leerPerfil).mockReset().mockResolvedValue({ status: 'ok', perfil: PERFIL });
  jest.mocked(guardarPerfil).mockReset().mockResolvedValue({ status: 'ok' } as never);
  jest.mocked(conectarArca).mockReset().mockResolvedValue({ status: 'ok' } as never);
  jest.mocked(estadoAfip).mockReset().mockResolvedValue({
    status: 'ok', conectado: false, wsAutorizados: [], perfilCompleto: false, puedeFacturar: false, onboarding: null,
  });
});

const montar = () => render(<ThemeProvider><PantallaAfipSetup /></ThemeProvider>);
const tocar = (id: string) => fireEvent.press(screen.getByTestId(id));
const escribir = (id: string, texto: string) => fireEvent.changeText(screen.getByTestId(id === 'afip-arca-clave' ? `${id}-campo-input` : `${id}-input`), texto);
const razon = () => screen.findByDisplayValue('Panadería Ana');

async function alPaso3() {
  await tocar('afip-arca-paso-1-continuar');
  await tocar('afip-arca-paso-2-confirmar');
}

it('con el perfil precargado no está sucio: «atrás» es de Android', async () => {
  await montar();
  await razon();
  expect(await atras()).toBe(false);
});

it('con un campo del perfil cambiado pregunta, y «Descartar» sale', async () => {
  await montar();
  await razon();
  await escribir('afip-perfil-razon-social', 'Otra');
  expect(await atras()).toBe(true);
  expect(preguntas()).toHaveLength(1);
  await responder('Descartar');
  expect(volverRuta).toHaveBeenCalledTimes(1);
});

it('«‹ Volver» con cambios pregunta antes de salir', async () => {
  await montar();
  await razon();
  await escribir('afip-perfil-razon-social', 'Otra');
  await tocar('glass-volver');
  expect(preguntas()).toHaveLength(1);
  expect(volverRuta).not.toHaveBeenCalled();
});

it('recién guardado no está sucio', async () => {
  await montar();
  await razon();
  await escribir('afip-perfil-razon-social', 'Otra');
  await tocar('afip-perfil-guardar');
  expect(await atras()).toBe(false);
  expect(preguntas()).toHaveLength(0);
});

it('guardando: «atrás» se ignora', async () => {
  jest.mocked(guardarPerfil).mockReturnValue(new Promise(() => {}));
  await montar();
  await razon();
  await escribir('afip-perfil-razon-social', 'Otra');
  await tocar('afip-perfil-guardar');
  expect(await atras()).toBe(true);
  expect(preguntas()).toHaveLength(0);
  expect(volverRuta).not.toHaveBeenCalled();
});

it.each([
  ['usuario', 'afip-arca-usuario', 'ana'],
  ['clave', 'afip-arca-clave', 'secreta'],
])('%s del alta sin enviar: pregunta', async (_caso, campo, texto) => {
  await montar();
  await razon();
  await alPaso3();
  await escribir(campo, texto);
  await atras();
  expect(preguntas()).toHaveLength(1);
});

it('alta enviada, con el backend trabajando: no está sucio', async () => {
  await montar();
  await razon();
  await alPaso3();
  await escribir('afip-arca-usuario', 'ana');
  await escribir('afip-arca-clave', 'secreta');
  await tocar('afip-arca-vincular');
  await screen.findByTestId('afip-arca-progreso');
  expect(await atras()).toBe(false);
  expect(preguntas()).toHaveLength(0);
});

it('CUIT incompleto: dice por qué «Guardar perfil» y «Continuar» están apagados', async () => {
  jest.mocked(almacenClave.leer).mockResolvedValue(null);
  await montar();
  await screen.findByTestId('afip-perfil-cuit-input');
  expect(screen.getByText('Para guardar, escribí los 11 números del CUIT.')).toBeTruthy();
  expect(screen.getByText('Para continuar, escribí los 11 números del CUIT.')).toBeTruthy();
  await escribir('afip-perfil-cuit', CUIT);
  expect(screen.queryByText(/los 11 números del CUIT/)).toBeNull();
});

it('reintento del alta con el mismo usuario, en curso: «atrás» no corta', async () => {
  await montar();
  await razon();
  await alPaso3();
  jest.mocked(estadoAfip).mockResolvedValue({
    status: 'ok', conectado: false, wsAutorizados: [], perfilCompleto: false, puedeFacturar: false,
    onboarding: { paso: 'fallido', terminado: true, causa: 'servicio' },
  } as never);
  await escribir('afip-arca-usuario', 'ana');
  await escribir('afip-arca-clave', 'secreta');
  await tocar('afip-arca-vincular');
  await screen.findByTestId('afip-arca-progreso-fallido');
  await tocar('afip-arca-rehacer');
  jest.mocked(conectarArca).mockReturnValue(new Promise(() => {}));
  await escribir('afip-arca-clave', 'otra');
  await tocar('afip-arca-vincular');
  expect(await atras()).toBe(true);
  expect(preguntas()).toHaveLength(0);
  expect(volverRuta).not.toHaveBeenCalled();
});

describe('una fecha a medio escribir cuenta como sin guardar (E1.130)', () => {
  const fecha = (parte: 'dia' | 'mes' | 'anio', v: string) =>
    fireEvent.changeText(screen.getByTestId(`afip-perfil-inicio-actividades-${parte}`), v);
  beforeEach(() => {
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: { ...PERFIL, inicioActividades: '' } });
  });

  it('con un solo dígito pregunta; borrado, no', async () => {
    await montar();
    await razon();
    await fecha('dia', '3');
    await atras();
    expect(preguntas()).toHaveLength(1);
    await responder('Seguir cargando');
    await fecha('dia', '');
    expect(await atras()).toBe(false);
  });

  it('con una fecha que no existe pregunta', async () => {
    await montar();
    await razon();
    await fecha('dia', '31');
    await fecha('mes', '02');
    await fecha('anio', '2026');
    await atras();
    expect(preguntas()).toHaveLength(1);
  });
});

it('el perfil que llega rearma la fecha y deja de estar sucio (E1.130)', async () => {
  let entregar: () => void = () => {};
  jest.mocked(leerPerfil).mockReturnValue(
    new Promise((r) => {
      entregar = () => r({ status: 'ok', perfil: PERFIL });
    }),
  );
  await montar();
  await fireEvent.changeText(await screen.findByTestId('afip-perfil-inicio-actividades-dia'), '3');
  await act(async () => entregar());
  await razon();
  expect(await atras()).toBe(false);
});
