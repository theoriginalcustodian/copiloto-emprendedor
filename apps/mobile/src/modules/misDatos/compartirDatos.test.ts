const mockEscribir = jest.fn();
const mockBorrar = jest.fn();
const mockCompartir = jest.fn();
let mockSinModulo = false;

jest.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/',
  writeAsStringAsync: (...a: unknown[]) => mockEscribir(...a),
  deleteAsync: (...a: unknown[]) => mockBorrar(...a),
}));
jest.mock('expo-sharing', () => {
  if (mockSinModulo) throw new Error("Cannot find native module 'ExpoSharing'");
  return { shareAsync: (...a: unknown[]) => mockCompartir(...a) };
});

import { borrarArchivoDeDatos, compartirDatos } from './compartirDatos';

const DATOS = { cliente_id: 'c-1', tablas: { gastos: [{ id: 1 }] }, excluidas: [] };

beforeEach(() => {
  jest.resetModules();
  jest.clearAllMocks();
  mockSinModulo = false;
});

it('escribe el archivo en la caché y abre la hoja de compartir como JSON', async () => {
  await expect(compartirDatos(DATOS)).resolves.toBe('compartido');
  const [ruta, contenido] = mockEscribir.mock.calls[0];
  expect(ruta).toBe('file:///cache/odobi-mis-datos.json');
  expect(JSON.parse(contenido)).toEqual(DATOS);
  expect(mockCompartir).toHaveBeenCalledWith(ruta, { mimeType: 'application/json' });
});

it('sin expo-sharing en el APK no se cae ni escribe nada', async () => {
  mockSinModulo = true;
  await expect(compartirDatos(DATOS)).resolves.toBe('sin_modulo');
  expect(mockEscribir).not.toHaveBeenCalled();
});

it('borrar el archivo es idempotente y nunca rechaza', async () => {
  mockBorrar.mockRejectedValueOnce(new Error('x'));
  await expect(borrarArchivoDeDatos()).resolves.toBeUndefined();
  expect(mockBorrar).toHaveBeenCalledWith('file:///cache/odobi-mis-datos.json', { idempotent: true });
});
