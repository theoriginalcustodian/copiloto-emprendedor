import { beforeEach, describe, expect, it } from 'vitest';

import { configurarApi } from './config';
import type { HttpPort, PeticionHttp, RespuestaHttp } from './http';
import {
  borrarIngreso,
  completarIngreso,
  listarIngresos,
  obtenerResumenIngresos,
  registrarIngreso,
  diferenciasDeIngreso,
  releerIngreso,
} from './ingresos';
import type { AlmacenTokens } from './tokens';
import { esResultadoIncierto } from './errors';

/**
 * `/ingresos` — todo lo que entró. Forma **leída del código del backend** (`cobro_store.py::_fila` y
 * `listar_ingresos`, `afip_web.py:334-403`) el 2026-07-22, no deducida del avance: las dos respuestas
 * NO traen los mismos campos y esa asimetría es justo lo que un cliente descuidado colapsa en un
 * default.
 */
function respuesta(status: number, body: unknown): RespuestaHttp {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function crearTokensFake(): AlmacenTokens {
  return {
    async leerToken() { return 'tok-123'; },
    async guardarToken() {},
    async leerRefresh() { return null; },
    async guardarRefresh() {},
    async limpiar() {},
  };
}

let peticiones: PeticionHttp[];
let responder: (p: PeticionHttp) => RespuestaHttp;

beforeEach(() => {
  peticiones = [];
  responder = () => respuesta(200, {});
  const http: HttpPort = {
    async enviar(p) {
      peticiones.push(p);
      return responder(p);
    },
  };
  configurarApi({ http, tokens: crearTokensFake() });
});

describe('listarIngresos', () => {
  it('trae el total que suma el backend, sin recalcularlo', async () => {
    responder = () =>
      respuesta(200, {
        ingresos: [
          { id: 1, monto: '85000.00', medio: 'efectivo', fecha: '2026-07-22', origen: 'manual', borrable: true },
          { id: 2, monto: '10000.00', medio: '', fecha: '2026-07-21', origen: 'factura', comprobante_nro: 901, borrable: false },
        ],
        total: '95000.00',
      });

    const res = await listarIngresos();

    expect(res.status).toBe('ok');
    if (res.status === 'ok') {
      expect(res.total).toBe('95000.00');
      expect(res.ingresos.map((i) => i.origen)).toEqual(['manual', 'factura']);
    }
  });

  it('🔴 el listado NO trae `falta`, y eso queda en null — nunca en []', async () => {
    // `[]` diría "no falta nada", que es una afirmación. El listado sencillamente no lo manda.
    responder = () => respuesta(200, { ingresos: [{ id: 1, monto: '85000', origen: 'manual', borrable: true }], total: '85000' });

    const res = await listarIngresos();

    if (res.status === 'ok') expect(res.ingresos[0]!.falta).toBeNull();
    else throw new Error('esperaba ok');
  });

  it('🔴 `medio` vacío del wire es null, no una cadena en blanco', async () => {
    // El backend manda `""` para "no lo dijo"; en la UI eso se lee como un renglón vacío, o sea como
    // un bug de pintado en vez de un dato que falta.
    responder = () => respuesta(200, { ingresos: [{ id: 1, monto: '1', medio: '', concepto: '', origen: 'manual' }], total: '1' });

    const res = await listarIngresos();

    if (res.status === 'ok') {
      expect(res.ingresos[0]!.medio).toBeNull();
      expect(res.ingresos[0]!.concepto).toBeNull();
    } else throw new Error('esperaba ok');
  });

  it('🔴 un origen desconocido cae en `manual` — el que se muestra con MENOS autoridad', async () => {
    // Al revés le daría a algo tipeado el peso de algo que el sistema vio, que es la mezcla que
    // `origen` existe para impedir.
    responder = () => respuesta(200, { ingresos: [{ id: 1, monto: '1', origen: 'inventado' }], total: '1' });

    const res = await listarIngresos();

    if (res.status === 'ok') expect(res.ingresos[0]!.origen).toBe('manual');
    else throw new Error('esperaba ok');
  });

  it('🔴 un 200 con el HTML del SPA no es una caja vacía', async () => {
    responder = () => respuesta(200, '<!doctype html>');
    expect((await listarIngresos()).status).toBe('no_disponible');
  });
});

describe('registrarIngreso', () => {
  it('🔴 con SÓLO el monto alcanza — nada más viaja', async () => {
    // Un formulario que exige medio y cliente para anotar que te pagaron es lo que hace que el
    // emprendedor deje de anotar, y la caja vuelve a mentir.
    responder = () => respuesta(201, { ingreso: { id: 9, monto: '85000.00', origen: 'manual', falta: ['cliente', 'medio', 'concepto'] } });

    const res = await registrarIngreso({ monto: '85000' });

    expect(peticiones[0]!.cuerpoJson).toEqual({ monto: '85000' });
    if (res.status === 'ok') expect(res.ingreso.falta).toEqual(['cliente', 'medio', 'concepto']);
    else throw new Error('esperaba ok');
  });

  it('🔴 el alta NO trae `borrable`, y eso queda en null — no en false', async () => {
    // `false` diría "no se puede borrar", que sobre un dictado es falso. `null` dice "no sé", y la UI
    // no ofrece la acción destructiva hasta releer.
    responder = () => respuesta(201, { ingreso: { id: 9, monto: '85000.00', origen: 'manual', falta: [] } });

    const res = await registrarIngreso({ monto: '85000' });

    if (res.status === 'ok') expect(res.ingreso.borrable).toBeNull();
    else throw new Error('esperaba ok');
  });

  it('🔴 el 409 es una PREGUNTA con su candidato, no un error', async () => {
    responder = () =>
      respuesta(409, {
        detail: {
          mensaje: 'hay un ingreso parecido de estos días — ¿es otro cobro o el mismo?',
          candidato: { id: 4, monto: '85000.00', origen: 'manual', fecha: '2026-07-21' },
          reintentar_con: { confirmar_duplicado: true },
        },
      });

    const res = await registrarIngreso({ monto: '85000' });

    expect(res.status).toBe('posible_duplicado');
    if (res.status === 'posible_duplicado') {
      expect(res.candidato?.id).toBe(4);
      expect(res.mensaje).toContain('parecido');
    }
  });

  it('reintentar con el flag lo guarda igual — avisa, no prohíbe', async () => {
    responder = () => respuesta(201, { ingreso: { id: 10, monto: '85000.00', origen: 'manual', falta: [] } });

    await registrarIngreso({ monto: '85000', confirmarDuplicado: true });

    expect(peticiones[0]!.cuerpoJson).toEqual({ monto: '85000', confirmar_duplicado: true });
  });

  it('`confirmarDuplicado: false` NO viaja — sería ruido en cada alta', async () => {
    responder = () => respuesta(201, { ingreso: { id: 10, monto: '1', origen: 'manual' } });

    await registrarIngreso({ monto: '1', confirmarDuplicado: false });

    expect(peticiones[0]!.cuerpoJson).toEqual({ monto: '1' });
  });

  it('el 400 devuelve el motivo del backend, no un genérico', async () => {
    responder = () => respuesta(400, { detail: 'el monto tiene que ser mayor que cero' });

    const res = await registrarIngreso({ monto: '0' });

    expect(res).toEqual({ status: 'rechazado', motivo: 'el monto tiene que ser mayor que cero' });
  });

  it('🔴 `origen:"voz"` viaja explícito — sin él, el guardado de la card queda indistinguible de uno tipeado (hito 8)', async () => {
    responder = () => respuesta(201, { ingreso: { id: 11, monto: '85000.00', origen: 'voz', falta: [] } });

    const res = await registrarIngreso({ monto: '85000', origen: 'voz' });

    expect(peticiones[0]!.cuerpoJson).toEqual({ monto: '85000', origen: 'voz' });
    if (res.status === 'ok') expect(res.ingreso.origen).toBe('voz');
    else throw new Error('esperaba ok');
  });

  it('el alta manual sigue sin mandar `origen` — cero cambio para `PantallaIngresos`', async () => {
    responder = () => respuesta(201, { ingreso: { id: 12, monto: '1', origen: 'manual', falta: [] } });

    await registrarIngreso({ monto: '1' });

    expect(peticiones[0]!.cuerpoJson).toEqual({ monto: '1' });
  });

  /**
   * El transporte de `idemKey` existia desde el principio (`ingresos.ts:205`) y **nadie verificaba
   * que viajara**: este archivo tenia 274 lineas y 0 menciones, contra 6 en `clientes.test.ts` y 4 en
   * `gastos.test.ts`. Un wire sin test no falla cuando se rompe -- se renombra el campo, el alta
   * sigue devolviendo 201, y la idempotencia deja de existir sin que nada se ponga rojo.
   */
  it('🔴 `idemKey` viaja como `idem_key` — y solo cuando vino, mismo criterio que `confirmarDuplicado`', async () => {
    responder = () => respuesta(201, { ingreso: { id: 13, monto: '85000.00', origen: 'voz', falta: [] } });

    await registrarIngreso({ monto: '85000', origen: 'voz', idemKey: 'ingreso:assistant-7' });
    expect(peticiones[0]!.cuerpoJson).toEqual({
      monto: '85000',
      origen: 'voz',
      idem_key: 'ingreso:assistant-7',
    });

    await registrarIngreso({ monto: '85000', origen: 'voz' });
    expect(peticiones[1]!.cuerpoJson).toEqual({ monto: '85000', origen: 'voz' });
  });

  it('`idemKey` y `confirmarDuplicado` conviven — es el MISMO gesto, confirmado tras el 409', async () => {
    responder = () => respuesta(201, { ingreso: { id: 14, monto: '85000.00', origen: 'voz', falta: [] } });

    await registrarIngreso({ monto: '85000', idemKey: 'ingreso:assistant-7', confirmarDuplicado: true });

    expect(peticiones[0]!.cuerpoJson).toEqual({
      monto: '85000',
      idem_key: 'ingreso:assistant-7',
      confirmar_duplicado: true,
    });
  });
});

describe('completarIngreso', () => {
  it('usa PATCH sobre el MISMO ingreso y manda sólo lo que vino', async () => {
    // Si contestar el aviso creara otro registro, el aviso duplicaría la caja — el daño que la
    // función viene a evitar.
    responder = () => respuesta(200, { ingreso: { id: 9, monto: '85000.00', origen: 'manual', medio: 'efectivo', falta: ['concepto'] } });

    await completarIngreso(9, { medio: 'efectivo' });

    expect(peticiones[0]!.metodo).toBe('PATCH');
    expect(peticiones[0]!.path).toBe('/ingresos/9');
    expect(peticiones[0]!.cuerpoJson).toEqual({ medio: 'efectivo' });
  });

  it('el 404 es semántico', async () => {
    responder = () => respuesta(404, { detail: 'ingreso no encontrado' });
    expect((await completarIngreso(99, { medio: 'x' })).status).toBe('no_encontrado');
  });
});

describe('borrarIngreso', () => {
  it('llama al DELETE', async () => {
    responder = () => respuesta(200, { borrado: 9 });

    expect(await borrarIngreso(9)).toEqual({ status: 'ok' });
    expect(peticiones[0]!.metodo).toBe('DELETE');
  });

  it('el 404 cubre «no existe» y «no es borrable» — el backend usa el mismo código', async () => {
    responder = () => respuesta(404, { detail: 'ingreso no encontrado o no es borrable' });
    expect((await borrarIngreso(1)).status).toBe('no_encontrado');
  });

  it('503: la ruta no está', async () => {
    responder = () => respuesta(503, {});
    expect(await borrarIngreso(9)).toEqual({ status: 'no_disponible' });
  });

  it.each<[string, () => RespuestaHttp]>([
    ['una red caída', () => { throw new TypeError('Network request failed'); }],
    ['un 500', () => respuesta(500, {})],
    ['un 200 sin `borrado`', () => respuesta(200, {})],
    ['un 200 con otro id', () => respuesta(200, { borrado: 8 })],
  ])('🔴 %s se lanza y es incierto', async (_nombre, contestar) => {
    responder = contestar;
    const err = await borrarIngreso(9).then(
      () => { throw new Error('tenía que lanzar'); },
      (e: unknown) => e,
    );
    expect((err as Error).message).not.toBe('tenía que lanzar');
    expect(esResultadoIncierto(err)).toBe(true);
  });
});

describe('obtenerResumenIngresos', () => {
  it('normaliza el resumen y mantiene los montos como string', async () => {
    responder = () =>
      respuesta(200, { periodo: '2026-07', total: '100000.00', mes_anterior: '85000.00' });

    const res = await obtenerResumenIngresos('2026-07');

    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(res.resumen).toEqual({
      periodo: '2026-07',
      total: '100000.00',
      mesAnterior: '85000.00',
    });
    // string, no number: la plata no pasa por `float` ni de ida ni de vuelta.
    expect(typeof res.resumen.total).toBe('string');
    expect(peticiones.at(-1)?.path).toContain('/ingresos/resumen?periodo=2026-07');
  });

  it('un mes sin cobros es 200 con total "0.00" — un DATO, no una ausencia', async () => {
    responder = () => respuesta(200, { periodo: '2026-07', total: '0.00', mes_anterior: null });

    const res = await obtenerResumenIngresos();

    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(res.resumen.total).toBe('0.00');
    // `null` y `'0.00'` son cosas distintas: «no hay registros del mes pasado» vs «entró cero».
    expect(res.resumen.mesAnterior).toBeNull();
  });

  it('sin período no manda query string — el backend resuelve el mes corriente', async () => {
    responder = () => respuesta(200, { periodo: '2026-09', total: '0.00', mes_anterior: null });
    await obtenerResumenIngresos();
    expect(peticiones.at(-1)?.path).toMatch(/\/ingresos\/resumen$/);
  });

  it('una respuesta que NO es de este endpoint se reporta no_disponible, no se pinta', async () => {
    // El caso real: si `/ingresos/resumen` no estuviera declarada ANTES de `/ingresos/{id}`, el
    // routing devuelve un 422 de `int_parsing` sobre un parámetro que nunca mandamos. Ese cuerpo no
    // tiene `periodo`, y colapsarlo en un default pintaría una cifra inventada bajo «Cobraste este
    // mes» — que es exactamente el error que este endpoint viene a arreglar.
    responder = () => respuesta(200, { detail: [{ type: 'int_parsing', loc: ['path', 'id'] }] });

    expect((await obtenerResumenIngresos()).status).toBe('no_disponible');
  });
});

describe('listarIngresos por páginas (E1.21a)', () => {
  let pedidos: PeticionHttp[];
  let cuerpo: Record<string, unknown>;

  beforeEach(() => {
    pedidos = [];
    cuerpo = { ingresos: [] };
    configurarApi({
      http: { async enviar(p) { pedidos.push(p); return respuesta(200, cuerpo); } },
      tokens: crearTokensFake(),
    });
  });

  it('(h) manda el cursor codificado y devuelve el que viene', async () => {
    cuerpo = { ingresos: [], cursor: 'sigue' };
    const res = await listarIngresos({ cursor: 'a b+c' });
    expect(pedidos[0]!.path).toBe('/ingresos?cursor=a+b%2Bc');
    expect(res).toMatchObject({ status: 'ok', cursor: 'sigue' });
  });

  it.each([['null', { cursor: null }], ['vacío', { cursor: '' }], ['ausente', {}]])(
    '(h) con cursor %s el resultado no lo trae, y sin parámetros el pedido es el de siempre',
    async (_que, extra) => {
      cuerpo = { ingresos: [], ...extra };
      const res = await listarIngresos();
      expect(res).not.toHaveProperty('cursor');
      expect(pedidos[0]!.path).toBe('/ingresos');
    },
  );
});

describe('corregir el monto tras un corte (E1.111)', () => {
  const FILA = {
    id: 7, monto: '1000.00', medio: 'efectivo', cliente_nombre: 'Ana', concepto: '',
    fecha: '2026-12-27', origen: 'manual',
  };
  async function devuelto() {
    responder = () => respuesta(200, { ingreso: FILA });
    const res = await registrarIngreso({ monto: '1000' });
    if (res.status !== 'ok') throw new Error(res.status);
    return res.ingreso;
  }
  const escrito = { monto: '1000', medio: 'efectivo', clienteNombre: 'Ana', concepto: '' };

  it('completarIngreso manda el monto, y lo vaciado como cadena vacía', async () => {
    responder = () => respuesta(200, { ingreso: FILA });
    await completarIngreso(7, { monto: '1500', medio: '' });
    expect(peticiones[0]?.metodo).toBe('PATCH');
    expect(peticiones[0]?.cuerpoJson).toEqual({ monto: '1500', medio: '' });
  });

  it('lo mismo escrito de otra forma no difiere', async () => {
    expect(diferenciasDeIngreso(await devuelto(), { ...escrito, monto: '1.000,00' })).toEqual({});
  });

  it('dice el monto nuevo y el campo vaciado', async () => {
    expect(diferenciasDeIngreso(await devuelto(), { ...escrito, monto: '1.500,50', medio: ' ' }))
      .toEqual({ monto: '1500.50', medio: '' });
  });

  it('un campo en duda va aunque coincida', async () => {
    expect(diferenciasDeIngreso(await devuelto(), escrito, new Set(['monto'] as const))).toEqual({ monto: '1000' });
  });
});

describe('releerIngreso (E1.111)', () => {
  it('pide la fila por su número', async () => {
    responder = () => respuesta(200, { ingreso: { id: 7, monto: '1500.00' } });
    expect((await releerIngreso(7))?.monto).toBe('1500.00');
    expect(JSON.stringify(peticiones.at(-1))).toContain('/ingresos/7"');
  });

  it.each([404, 500])('con %i no afirma nada', async (status) => {
    responder = () => respuesta(status, {});
    expect(await releerIngreso(7)).toBeUndefined();
  });

  it('sin red, con otro número o sin fila, tampoco', async () => {
    responder = () => respuesta(200, { ingreso: { id: 8, monto: '1500.00' } });
    expect(await releerIngreso(7)).toBeUndefined();
    responder = () => respuesta(200, { ingresos: [{ id: 7 }] });
    expect(await releerIngreso(7)).toBeUndefined();
    responder = () => {
      throw new TypeError('Network request failed');
    };
    expect(await releerIngreso(7)).toBeUndefined();
  });
});

describe('diferenciasDeIngreso de una tarjeta redibujada (E1.130)', () => {
  const fila = { monto: '1500.00', medio: 'transferencia', clienteNombre: null, concepto: 'pintura' } as never;
  const dictado = { monto: '1000', medio: 'efectivo', clienteNombre: '', concepto: '' };

  it('sin nada tocado no corrige; tocado, sólo eso', () => {
    const nada = { campos: new Set<never>(), conTexto: new Set<never>() };
    expect(diferenciasDeIngreso(fila, dictado, new Set(), nada)).toEqual({});
    expect(diferenciasDeIngreso(fila, dictado, new Set(), { campos: new Set(['medio']), conTexto: new Set() })).toEqual({ medio: 'efectivo' });
  });

  it('vacía un dato sólo si se había mandado escrito desde acá', () => {
    const campos = new Set(['concepto'] as const);
    expect(diferenciasDeIngreso(fila, dictado, new Set(), { campos, conTexto: new Set() })).toEqual({});
    expect(diferenciasDeIngreso(fila, dictado, new Set(), { campos, conTexto: campos })).toEqual({ concepto: '' });
  });
});
