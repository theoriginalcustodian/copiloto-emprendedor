import { esMenor, pedidoDeActualizacion } from './versionMinima';

const ENLACE = 'https://ejemplo.test/odobi.apk';
const android = (extra: Record<string, unknown> = {}) => ({
  android: { version_minima: '0.2.0', enlace: ENLACE, obligatoria: false, ...extra },
});

describe('esMenor', () => {
  it.each([
    ['0.1.0', '0.2.0', true],
    ['0.2.0', '0.2.0', false],
    ['0.10.0', '0.9.0', false],
    ['0.9.0', '0.10.0', true],
    ['1.0.0', '0.9.9', false],
    ['1.0', '1.0.1', null],
    ['1.0.0', 'nueva', null],
    ['1.0.0', '1.0.12345', null],
  ])('%s contra %s → %s', (instalada, minima, esperado) => {
    expect(esMenor(instalada, minima)).toBe(esperado);
  });
});

describe('pedidoDeActualizacion', () => {
  it('versión vieja: devuelve el enlace y si es obligatoria', () => {
    expect(pedidoDeActualizacion(android(), '0.1.0')).toEqual({ enlace: ENLACE, obligatoria: false });
    expect(pedidoDeActualizacion(android({ obligatoria: true }), '0.1.0')).toEqual({ enlace: ENLACE, obligatoria: true });
  });

  it('un campo desconocido no cambia nada', () => {
    expect(pedidoDeActualizacion({ ...android({ peso_mb: 40 }), ios: {} }, '0.1.0')).toEqual({
      enlace: ENLACE,
      obligatoria: false,
    });
  });

  it.each([['true'], [1], [undefined]])('obligatoria %p no es true: vale falso', (obligatoria) => {
    expect(pedidoDeActualizacion(android({ obligatoria }), '0.1.0')?.obligatoria).toBe(false);
  });

  it.each([
    ['sin versión mínima pedida', { android: null }],
    ['objeto vacío', {}],
    ['nulo', null],
    ['texto', '<html></html>'],
    ['sin enlace', android({ enlace: undefined })],
    ['enlace http', android({ enlace: 'http://ejemplo.test/odobi.apk' })],
    ['versión ilegible', android({ version_minima: '0.2' })],
  ])('%s → null', (_caso, respuesta) => {
    expect(pedidoDeActualizacion(respuesta, '0.1.0')).toBeNull();
  });

  it('versión vigente o sin versión instalada → null', () => {
    expect(pedidoDeActualizacion(android(), '0.2.0')).toBeNull();
    expect(pedidoDeActualizacion(android(), undefined)).toBeNull();
  });
});
