/**
 * E1.100: «sin red» no es «la función no existe». Cada lector que da `no_disponible` ante un 200 con el
 * HTML del SPA tiene que dejar subir la falta de red.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { listarActividad } from './actividad';
import { crearCliente, editarCliente, listarClientes, obtenerCliente } from './clientes';
import { listarCobros, listarImpagos } from './cobros';
import { crearConcepto, editarConcepto, listarConceptos } from './conceptos';
import { configurarApi } from './config';
import { obtenerResumenContabilidad } from './contabilidad';
import { esRespuestaIlegible } from './errors';
import { listarGastos, obtenerGasto, obtenerResumenGastos } from './gastos';
import type { HttpPort, RespuestaHttp } from './http';
import { completarIngreso, listarIngresos, obtenerResumenIngresos, registrarIngreso } from './ingresos';
import { leerGraficoCategorias, leerGraficoEntroVsSalio, leerGraficoFacturacion, leerGraficoMargenTrabajo } from './inteligencia';
import { leerPerfilNegocio } from './perfilNegocio';
import { listarPresupuestos, obtenerPresupuesto } from './presupuestos';
import { listarMisTickets, obtenerMiTicket } from './soporteTicket';

let enviar: HttpPort['enviar'];

beforeEach(() => {
  configurarApi({
    http: { enviar: (p) => enviar(p) },
    tokens: {
      async leerToken() { return 'tok'; },
      async guardarToken() {},
      async leerRefresh() { return null; },
      async guardarRefresh() {},
      async limpiar() {},
    },
  });
});

const con = (json: RespuestaHttp['json']): HttpPort['enviar'] => async () => ({ ok: true, status: 200, json });

const LECTORES: Array<[string, () => Promise<unknown>]> = [
  ['listarActividad', () => listarActividad()],
  ['listarClientes', () => listarClientes()],
  ['crearCliente', () => crearCliente({ nombre: 'Ana' })],
  ['editarCliente', () => editarCliente(1, { nombre: 'Ana' })],
  ['obtenerCliente', () => obtenerCliente(1)],
  ['listarCobros', () => listarCobros(1)],
  ['listarImpagos', () => listarImpagos()],
  ['listarConceptos', () => listarConceptos()],
  ['crearConcepto', () => crearConcepto({ nombre: 'Corte' })],
  ['editarConcepto', () => editarConcepto(1, { activo: true })],
  ['obtenerResumenContabilidad', () => obtenerResumenContabilidad()],
  ['listarGastos', () => listarGastos()],
  ['obtenerGasto', () => obtenerGasto(1)],
  ['obtenerResumenGastos', () => obtenerResumenGastos()],
  ['listarIngresos', () => listarIngresos()],
  ['registrarIngreso', () => registrarIngreso({ monto: '1.00' })],
  ['completarIngreso', () => completarIngreso(1, { concepto: 'x' })],
  ['obtenerResumenIngresos', () => obtenerResumenIngresos()],
  ['leerGraficoFacturacion', () => leerGraficoFacturacion()],
  ['leerGraficoEntroVsSalio', () => leerGraficoEntroVsSalio()],
  ['leerGraficoCategorias', () => leerGraficoCategorias()],
  ['leerGraficoMargenTrabajo', () => leerGraficoMargenTrabajo()],
  ['leerPerfilNegocio', () => leerPerfilNegocio()],
  ['listarPresupuestos', () => listarPresupuestos()],
  ['obtenerPresupuesto', () => obtenerPresupuesto(1)],
  ['obtenerMiTicket', () => obtenerMiTicket(1)],
  ['listarMisTickets', () => listarMisTickets()],
];

describe.each(LECTORES)('%s', (_nombre, leer) => {
  it('sin red (fetch rechaza) la falla sube', async () => {
    const caida = new TypeError('Network request failed');
    enviar = async () => { throw caida; };
    await expect(leer()).rejects.toBe(caida);
  });

  it('corte mientras baja el cuerpo: la falla sube', async () => {
    const corte = new TypeError('Failed to fetch');
    enviar = con(async () => { throw corte; });
    await expect(leer()).rejects.toBe(corte);
  });

  it('200 con el HTML del SPA es `no_disponible`', async () => {
    enviar = con(async () => JSON.parse('<!doctype html>') as unknown);
    await expect(leer()).resolves.toEqual({ status: 'no_disponible' });
  });
});

// El borrado no está en la tabla: con un 200 que no confirma, no se sabe si se borró y se lanza.
// Lo prueba `ingresos.test.ts` («se lanza y es incierto»).

describe('esRespuestaIlegible', () => {
  it('sólo el SyntaxError de leer el JSON, aunque venga de otro realm', () => {
    expect(esRespuestaIlegible(new SyntaxError('x'))).toBe(true);
    expect(esRespuestaIlegible({ name: 'SyntaxError' })).toBe(true);
    for (const otro of [new TypeError('x'), new Error('x'), { name: 'AbortError' }, null, undefined, 'SyntaxError']) {
      expect(esRespuestaIlegible(otro)).toBe(false);
    }
  });
});
