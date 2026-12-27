import { beforeEach, describe, expect, it } from 'vitest';

import { configurarApi } from './config';
import { ApiError } from './errors';
import type { HttpPort, PeticionHttp, RespuestaHttp } from './http';
import type { AlmacenTokens } from './tokens';
import {
  cambiarEstadoPresupuesto,
  crearPresupuesto,
  mailtoMandarPresupuesto,
  facturarPresupuesto,
  LIMITE_LISTADO_PRESUPUESTOS,
  listadoLlegoAlTope,
  listadoTruncado,
  listarPresupuestos,
  obtenerPresupuesto,
  presupuestoVigente,
  sePuedeReemplazar,
  type Presupuesto,
} from './presupuestos';

/** Molde: `catalogo.test.ts` — `HttpPort` FAKE, sin `fetch` real. */
function respuesta(status: number, body: unknown): RespuestaHttp {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

/**
 * El catch-all del SPA: `200` con HTML. `res.json()` **explota** — no devuelve un objeto raro.
 * Reproducirlo con un `json()` que rechaza es lo que hace fiel a este fake: si lo simulara
 * devolviendo `{}`, estaría probando una rama que en producción no ocurre.
 */
function respuestaHtmlDelSpa(): RespuestaHttp {
  return {
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError('Unexpected token < in JSON at position 0');
    },
  };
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

/** El shape del contrato + addendum: `id` ENTERO, `reemplazado_por` presente, 2 decimales siempre. */
function presupuestoCrudo(over: Record<string, unknown> = {}) {
  return {
    id: 12,
    numero: 8,
    fecha: '2026-07-21T22:14:03.120Z',
    concepto: 'Instalación eléctrica',
    receptor: {
      nombre: 'Juan Pérez',
      doc_tipo: 96,
      doc_nro: '20123456',
      condicion_iva: 5,
      domicilio: 'Av. Siempreviva 742',
      contacto: 'juan@mail.com',
    },
    items: [
      { orden: 0, descripcion: 'Mano de obra', cantidad: '1', precio_unitario: '30000.00', codigo: '' },
      { orden: 1, descripcion: 'Materiales', cantidad: '1', precio_unitario: '15000.00', codigo: '' },
    ],
    cantidad_items: 2,
    total: '45000.00',
    moneda: 'ARS',
    doc_link: 'https://docs.google.com/document/d/1HsL/edit',
    doc_id: '1HsL',
    sheet_fila: 'Presupuestos!A7',
    reemplaza_a: 11,
    reemplazado_por: null,
    factura_id: null,
    facturado: false,
    ...over,
  };
}

describe('presupuestos.ts', () => {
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

  describe('listarPresupuestos', () => {
    it('🔴 expone `total` (los del TENANT) para distinguir «hay 1» de «hay 1 de 3»', async () => {
      responder = () => respuesta(200, { presupuestos: [presupuestoCrudo()], total: 3 });

      const res = await listarPresupuestos();

      expect(res.status).toBe('ok');
      if (res.status !== 'ok') return;
      expect(res.presupuestos).toHaveLength(1);
      expect(res.total).toBe(3);
    });

    it('sin `total` en el wire (backend anterior) lo OMITE: no inventa un 0 ni un length', async () => {
      responder = () => respuesta(200, { presupuestos: [presupuestoCrudo()] });
      const res = await listarPresupuestos();
      expect(res.status).toBe('ok');
      if (res.status !== 'ok') return;
      expect('total' in res).toBe(false);
    });

    it('un `total` que no es un entero >= 0 se descarta (string, negativo, decimal)', async () => {
      for (const malo of ['3', -1, 2.5, null]) {
        responder = () => respuesta(200, { presupuestos: [], total: malo });
        const res = await listarPresupuestos();
        expect(res.status).toBe('ok');
        if (res.status !== 'ok') return;
        expect('total' in res).toBe(false);
      }
    });

    it('normaliza a camelCase conservando el id ENTERO y los montos como string', async () => {
      responder = () => respuesta(200, { presupuestos: [presupuestoCrudo()] });

      const res = await listarPresupuestos();

      expect(res.status).toBe('ok');
      if (res.status !== 'ok') return;
      const p = res.presupuestos[0]!;
      expect(p.id).toBe(12);
      expect(typeof p.id).toBe('number');
      // 🔴 El total NO se convierte a número en ningún punto del camino.
      expect(p.total).toBe('45000.00');
      expect(typeof p.total).toBe('string');
      expect(p.reemplazaA).toBe(11);
      expect(p.reemplazadoPor).toBeNull();
      expect(p.receptor.nombre).toBe('Juan Pérez');
      expect(p.docLink).toBe('https://docs.google.com/document/d/1HsL/edit');
    });

    it('no manda parámetros cuando no se piden', async () => {
      responder = () => respuesta(200, { presupuestos: [] });
      await listarPresupuestos();
      expect(peticiones[0]!.path).toBe('/presupuestos');
    });

    it('pide el historial sólo cuando se piden los reemplazados', async () => {
      responder = () => respuesta(200, { presupuestos: [] });
      await listarPresupuestos({ limit: 20, incluirReemplazados: true });
      expect(peticiones[0]!.path).toBe('/presupuestos?limit=20&incluir_reemplazados=true');
    });

    it('omite incluir_reemplazados cuando es false — el default del backend es "sólo vigentes"', async () => {
      responder = () => respuesta(200, { presupuestos: [] });
      await listarPresupuestos({ incluirReemplazados: false });
      expect(peticiones[0]!.path).toBe('/presupuestos');
    });

    it('una lista vacía es ok, NO un error ni un "no disponible"', async () => {
      responder = () => respuesta(200, { presupuestos: [] });
      const res = await listarPresupuestos();
      expect(res.status).toBe('ok');
      if (res.status === 'ok') expect(res.presupuestos).toEqual([]);
    });

    it('en el listado usa cantidad_items y NO el largo de items, que viene vacío a propósito', async () => {
      responder = () =>
        respuesta(200, { presupuestos: [presupuestoCrudo({ items: [], cantidad_items: 3 })] });

      const res = await listarPresupuestos();

      expect(res.status).toBe('ok');
      // Sin esto toda card diría "0 ítems": el listado omite `items` por tamaño de respuesta.
      if (res.status === 'ok') expect(res.presupuestos[0]!.cantidadItems).toBe(3);
    });

    it('🔴 un 200 con el HTML del SPA es "no desplegado", no una excepción de parseo', async () => {
      // El control que importa: el status dice 200 y todo estaría "bien". La forma dice otra cosa.
      responder = () => respuestaHtmlDelSpa();
      const res = await listarPresupuestos();
      expect(res.status).toBe('no_disponible');
    });

    it('🔴 un 200 con JSON de otra forma (sin la clave del contrato) también es "no desplegado"', async () => {
      responder = () => respuesta(200, { otra_cosa: [] });
      const res = await listarPresupuestos();
      expect(res.status).toBe('no_disponible');
    });

    it('un 405 (catch-all, ruta no desplegada) es "no disponible"', async () => {
      responder = () => respuesta(405, { detail: 'Method Not Allowed' });
      const res = await listarPresupuestos();
      expect(res.status).toBe('no_disponible');
    });

    it('un 500 se propaga — no se disfraza de "todavía no disponible"', async () => {
      responder = () => respuesta(500, { detail: 'boom' });
      await expect(listarPresupuestos()).rejects.toBeInstanceOf(ApiError);
    });
  });

  describe('obtenerPresupuesto', () => {
    it('trae los items en el detalle', async () => {
      responder = () => respuesta(200, { presupuesto: presupuestoCrudo() });

      const res = await obtenerPresupuesto(12);

      expect(res.status).toBe('ok');
      if (res.status !== 'ok') return;
      expect(res.presupuesto.items).toHaveLength(2);
      expect(res.presupuesto.items[0]!.precioUnitario).toBe('30000.00');
      expect(peticiones[0]!.path).toBe('/presupuestos/12');
    });

    it('🔴 el 404 es SEMÁNTICO ("no existe para este tenant"), no "no desplegado"', async () => {
      // Distinguirlos importa: decir "todavía no está disponible" sobre un endpoint vivo que
      // contesta bien manda a esperar un despliegue que ya ocurrió.
      responder = () => respuesta(404, { detail: 'presupuesto no encontrado' });
      const res = await obtenerPresupuesto(999999999);
      expect(res.status).toBe('no_encontrado');
    });

    it('un id de otro tenant es indistinguible de uno inexistente — y así debe quedar', async () => {
      responder = () => respuesta(404, { detail: 'presupuesto no encontrado' });
      const res = await obtenerPresupuesto(13);
      expect(res.status).toBe('no_encontrado');
    });
  });

  describe('crearPresupuesto', () => {
    it('serializa a snake_case y NO manda el total — lo calcula el backend', async () => {
      responder = () => respuesta(201, { presupuesto: presupuestoCrudo() });

      await crearPresupuesto({
        concepto: 'Instalación eléctrica',
        receptor: { nombre: 'Juan Pérez', docTipo: 96, docNro: '20123456' },
        items: [{ descripcion: 'Mano de obra', cantidad: '1', precioUnitario: '30000' }],
      });

      const body = peticiones[0]!.cuerpoJson as Record<string, unknown>;
      expect(body.concepto).toBe('Instalación eléctrica');
      expect(body).not.toHaveProperty('total');
      expect(body.receptor).toEqual({ nombre: 'Juan Pérez', doc_tipo: 96, doc_nro: '20123456' });
      expect(body.items).toEqual([{ descripcion: 'Mano de obra', cantidad: '1', precio_unitario: '30000' }]);
    });

    it('manda reemplaza_a cuando el presupuesto corrige a otro — editar es crear de nuevo', async () => {
      responder = () => respuesta(201, { presupuesto: presupuestoCrudo() });

      await crearPresupuesto({
        concepto: 'Instalación eléctrica (corregido)',
        receptor: { nombre: 'Juan Pérez' },
        items: [{ descripcion: 'Mano de obra', cantidad: '1', precioUnitario: '32000' }],
        reemplazaA: 11,
      });

      expect((peticiones[0]!.cuerpoJson as Record<string, unknown>).reemplaza_a).toBe(11);
    });

    it('K-01: manda idem_key cuando se la da, y no la manda si no (cliente viejo = comportamiento de antes)', async () => {
      responder = () => respuesta(201, { presupuesto: presupuestoCrudo() });
      const base = { concepto: 'X', receptor: { nombre: 'Y' }, items: [{ descripcion: 'Z', cantidad: '1', precioUnitario: '1' }] };

      await crearPresupuesto({ ...base, idemKey: 'c3f1e2a0-0000-4000-8000-000000000001' });
      await crearPresupuesto(base);

      expect((peticiones[0]!.cuerpoJson as Record<string, unknown>).idem_key).toBe('c3f1e2a0-0000-4000-8000-000000000001');
      expect(peticiones[1]!.cuerpoJson as Record<string, unknown>).not.toHaveProperty('idem_key');
    });

    it('K-07: expone `sugerencias.mandarPorMail` cuando el backend trae el Doc', async () => {
      const base = { concepto: 'X', receptor: { nombre: 'Y' }, items: [{ descripcion: 'Z', cantidad: '1', precioUnitario: '1' }] };
      responder = () =>
        respuesta(201, { presupuesto: presupuestoCrudo(), sugerencias: { mandar_por_mail: { doc_link: 'https://docs.google.com/d/1' } } });

      const res = await crearPresupuesto(base);

      expect(res.status === 'ok' && res.sugerencias).toEqual({ mandarPorMail: { docLink: 'https://docs.google.com/d/1' } });
    });

    it('K-07: sin `sugerencias` (backend viejo o sin Doc) es null — cliente viejo = comportamiento de antes', async () => {
      const base = { concepto: 'X', receptor: { nombre: 'Y' }, items: [{ descripcion: 'Z', cantidad: '1', precioUnitario: '1' }] };
      responder = () => respuesta(201, { presupuesto: presupuestoCrudo() });
      const sin = await crearPresupuesto(base);
      responder = () => respuesta(201, { presupuesto: presupuestoCrudo(), sugerencias: null });
      const nula = await crearPresupuesto(base);
      responder = () => respuesta(201, { presupuesto: presupuestoCrudo(), sugerencias: { mandar_por_mail: { doc_link: '' } } });
      const vacia = await crearPresupuesto(base);

      expect(sin.status === 'ok' && sin.sugerencias).toBeNull();
      expect(nula.status === 'ok' && nula.sugerencias).toBeNull();
      expect(vacia.status === 'ok' && vacia.sugerencias).toBeNull();
    });

    it('K-07: mailtoMandarPresupuesto lleva el Doc en el cuerpo y el contacto sólo si es un mail', () => {
      const conMail = mailtoMandarPresupuesto({ numero: 17, contacto: 'juan@x.com' }, 'https://docs.google.com/d/1');
      expect(conMail.startsWith('mailto:juan%40x.com?')).toBe(true);
      expect(decodeURIComponent(conMail)).toContain('https://docs.google.com/d/1');
      expect(decodeURIComponent(conMail)).toContain('Presupuesto N° 17');
      expect(mailtoMandarPresupuesto({ numero: 17, contacto: '11-5555' }, 'https://d/1').startsWith('mailto:?')).toBe(true);
    });

    it('K-01: expone `repetido` cuando el backend devolvió el presupuesto ya creado', async () => {
      const base = { concepto: 'X', receptor: { nombre: 'Y' }, items: [{ descripcion: 'Z', cantidad: '1', precioUnitario: '1' }] };

      responder = () => respuesta(200, { presupuesto: presupuestoCrudo(), repetido: true });
      const rep = await crearPresupuesto({ ...base, idemKey: 'k' });
      responder = () => respuesta(201, { presupuesto: presupuestoCrudo() });
      const nuevo = await crearPresupuesto(base);

      expect(rep.status === 'ok' && rep.repetido).toBe(true);
      expect(nuevo.status === 'ok' && nuevo.repetido).toBe(false);
    });

    it('🔴 doc_link null NO es un error: el presupuesto se creó igual, sin Doc', async () => {
      responder = () => respuesta(201, { presupuesto: presupuestoCrudo({ doc_link: null, doc_id: null }) });

      const res = await crearPresupuesto({
        concepto: 'X',
        receptor: { nombre: 'Y' },
        items: [{ descripcion: 'Z', cantidad: '1', precioUnitario: '1' }],
      });

      expect(res.status).toBe('ok');
      if (res.status === 'ok') expect(res.presupuesto.docLink).toBeNull();
    });

    it('un 400 de validación se propaga con su detail', async () => {
      responder = () => respuesta(400, { detail: 'items no puede estar vacío' });
      await expect(
        crearPresupuesto({ concepto: 'X', receptor: { nombre: 'Y' }, items: [] }),
      ).rejects.toMatchObject({ status: 400, detail: 'items no puede estar vacío' });
    });
  });

  describe('facturarPresupuesto', () => {
    it('devuelve el factura_id del BORRADOR — no emite', async () => {
      responder = () => respuesta(200, { factura_id: 'presu-12', borrador_nuevo: true });

      const res = await facturarPresupuesto(12);

      expect(res).toEqual({ status: 'ok', facturaId: 'presu-12', borradorNuevo: true });
      expect(peticiones[0]!.path).toBe('/presupuestos/12/facturar');
      expect(peticiones[0]!.metodo).toBe('POST');
    });

    it('🔴 el segundo toque devuelve EL MISMO id con borradorNuevo:false — facturar es idempotente', async () => {
      // Antes de que el backend lo arreglara (2026-07-21), cada toque devolvía un id NUEVO y se
      // podían emitir dos facturas del mismo trabajo. Ahora el id es determinístico.
      responder = () => respuesta(200, { factura_id: 'presu-12', borrador_nuevo: false });

      expect(await facturarPresupuesto(12)).toEqual({
        status: 'ok',
        facturaId: 'presu-12',
        borradorNuevo: false,
      });
    });

    it('🔴 el factura_id NO se valida por su forma — cambió de hex-32 a `presu-{id}` sin avisar antes', async () => {
      // El backend cambió la forma del id el 2026-07-21 al hacerlo determinístico. Cualquier
      // validación de forma acá habría roto en device y no en los tests. Se trata como string opaco.
      responder = () => respuesta(200, { factura_id: 'presu-9999', borrador_nuevo: true });
      const res = await facturarPresupuesto(9999);
      expect(res.status === 'ok' && res.facturaId).toBe('presu-9999');
    });

    it('un deploy sin borrador_nuevo deja null, no inventa "es nuevo"', async () => {
      responder = () => respuesta(200, { factura_id: 'presu-12' });
      expect(await facturarPresupuesto(12)).toEqual({
        status: 'ok',
        facturaId: 'presu-12',
        borradorNuevo: null,
      });
    });

    it('🔴 distingue los dos 409 por la PRESENCIA de factura_id, no por el texto del detail', async () => {
      responder = () =>
        respuesta(409, { detail: 'el presupuesto ya fue facturado', factura_id: 'afip-factura-vieja' });

      const res = await facturarPresupuesto(12);

      expect(res).toEqual({ status: 'ya_facturado', facturaId: 'afip-factura-vieja' });
    });

    it('🔴 el mismo 409 SIN factura_id es "falta el perfil fiscal" — otra pantalla, otra acción', async () => {
      responder = () => respuesta(409, { detail: 'falta el perfil fiscal (CUIT)' });

      const res = await facturarPresupuesto(12);

      expect(res).toEqual({ status: 'falta_perfil_fiscal' });
    });

    it('🔴 la forma REAL del 409: `factura_id` viene bajo `detail`, no en la raíz', async () => {
      // El control que faltaba. Los tres tests de arriba montan el body PLANO —la forma que yo
      // supuse— y por eso pasaban con un lector que sólo miraba la raíz. Pero
      // `HTTPException(409, detail={...})` de FastAPI serializa `{"detail": {...}}`
      // (`presupuestos_web.py:264`, leído el 2026-07-22): contra el backend real el discriminador
      // devolvía `undefined` SIEMPRE, y "este presupuesto ya se facturó" se mostraba como
      // *«falta tu perfil fiscal»* — mandando al emprendedor a cargar un CUIT que ya tenía.
      responder = () =>
        respuesta(409, { detail: { mensaje: 'el presupuesto ya fue facturado', factura_id: 'afip-factura-vieja' } });

      expect(await facturarPresupuesto(12)).toEqual({
        status: 'ya_facturado',
        facturaId: 'afip-factura-vieja',
      });
    });

    it('y el de falta-de-CUIT, que SÍ viene con detail string, sigue cayendo donde corresponde', async () => {
      // El control negativo del test de arriba: si el lector empezara a ver `factura_id` en cualquier
      // lado, este pasaría a "ya facturado" y nadie se enteraría.
      responder = () => respuesta(409, { detail: 'falta el perfil fiscal (CUIT)' });
      expect(await facturarPresupuesto(12)).toEqual({ status: 'falta_perfil_fiscal' });
    });

    it('🔴 el TERCER 409: el presupuesto está desestimado, y NO es «falta tu CUIT»', async () => {
      // `presupuestos_web.py:319` — facturar implica aprobar, y `desestimado → aprobado` no existe.
      // Viene con `estado` y sin `factura_id`, así que sin esta rama caía en `falta_perfil_fiscal`:
      // al emprendedor que intenta facturar algo que dio por perdido se le decía «cargá tu CUIT».
      responder = () =>
        respuesta(409, {
          detail: { mensaje: 'el presupuesto está desestimado: no se puede facturar sin revisarlo', estado: 'desestimado' },
        });

      expect(await facturarPresupuesto(12)).toEqual({
        status: 'estado_incompatible',
        estado: 'desestimado',
        motivo: 'el presupuesto está desestimado: no se puede facturar sin revisarlo',
      });
    });

    it('🔴 con `codigo`, cada caso se reconoce por lo que TRAE — no por lo que le falta', async () => {
      // La forma nueva (2026-07-22): todo 409 del backend viaja con `codigo`. Es lo que retira la
      // rama que se reconocía por descarte, la que convertía cualquier caso nuevo en «falta tu CUIT».
      responder = () =>
        respuesta(409, { detail: { codigo: 'presupuesto_ya_facturado', mensaje: 'ya fue facturado', factura_id: 'f-1' } });
      expect(await facturarPresupuesto(12)).toEqual({ status: 'ya_facturado', facturaId: 'f-1' });

      responder = () => respuesta(409, { detail: { codigo: 'falta_cuit', mensaje: 'falta el perfil fiscal (CUIT)' } });
      expect(await facturarPresupuesto(12)).toEqual({ status: 'falta_perfil_fiscal' });

      responder = () =>
        respuesta(409, { detail: { codigo: 'presupuesto_no_facturable', mensaje: 'está desestimado', estado: 'desestimado' } });
      expect(await facturarPresupuesto(12)).toEqual({
        status: 'estado_incompatible',
        estado: 'desestimado',
        motivo: 'está desestimado',
      });
    });

    it('🔴 un código DESCONOCIDO ya no se disfraza de «falta tu CUIT»… salvo que tampoco haya estructura', async () => {
      // El caso que motiva todo esto. Con código nuevo y sin estructura conocida, hoy sigue cayendo en
      // `falta_perfil_fiscal` — el fallback por descarte que se conserva para deploys viejos. Queda
      // FIJADO acá para que se vea: el día que el fallback se pueda retirar, este test cambia a
      // propósito y no por accidente.
      responder = () => respuesta(409, { detail: { codigo: 'algo_que_no_existe_todavia', mensaje: 'otra cosa' } });

      expect(await facturarPresupuesto(12)).toEqual({ status: 'falta_perfil_fiscal' });
    });

    it('sigue discriminando aunque el backend reescriba el copy del detail', async () => {
      // El control de que la discriminación es ESTRUCTURAL: mismo texto en los dos 409, y aun así
      // cada uno cae donde corresponde. Con un `detail.includes('facturado')` este test sería rojo.
      responder = () => respuesta(409, { detail: 'conflicto', factura_id: 'afip-factura-x' });
      expect(await facturarPresupuesto(12)).toEqual({ status: 'ya_facturado', facturaId: 'afip-factura-x' });

      responder = () => respuesta(409, { detail: 'conflicto' });
      expect(await facturarPresupuesto(12)).toEqual({ status: 'falta_perfil_fiscal' });
    });

    it('el 404 es el presupuesto que no existe para este tenant', async () => {
      responder = () => respuesta(404, { detail: 'presupuesto no encontrado' });
      expect(await facturarPresupuesto(999)).toEqual({ status: 'no_encontrado' });
    });

    it('un 405 es la ruta no desplegada', async () => {
      responder = () => respuesta(405, { detail: 'Method Not Allowed' });
      expect(await facturarPresupuesto(12)).toEqual({ status: 'no_disponible' });
    });
  });

  describe('estado del presupuesto — hito 3', () => {
    it('🔴 un `estado` AUSENTE queda en `null`, no en «pendiente»', async () => {
      // El backend todavía no manda el campo. Caer a 'pendiente' afirmaría que nadie respondió
      // todavía sobre presupuestos de los que NO SABEMOS nada — y ése es el número que después se
      // divide para la tasa de conversión. El contrato separa ganado / perdido / no sé.
      responder = () => respuesta(200, { presupuestos: [presupuestoCrudo()], total: 1 });

      const res = await listarPresupuestos();

      if (res.status !== 'ok') throw new Error('esperaba ok');
      expect(res.presupuestos[0]).toMatchObject({ estado: null, sinRespuesta: null, estadoActualizadoEn: null });
    });

    it('🔴 `sin_respuesta: false` explícito se conserva — no se colapsa con "no vino"', async () => {
      responder = () => respuesta(200, {
        presupuestos: [presupuestoCrudo({ estado: 'pendiente', sin_respuesta: false })],
        total: 1,
      });

      const res = await listarPresupuestos();

      if (res.status !== 'ok') throw new Error('esperaba ok');
      expect(res.presupuestos[0]).toMatchObject({ estado: 'pendiente', sinRespuesta: false });
    });

    it('🔴 un estado que NO es uno de los tres cae en `null`', async () => {
      // Si el backend agrega un cuarto valor, pintarlo como pendiente diría "todavía no te
      // contestaron" sobre algo que quizá ya se resolvió.
      responder = () => respuesta(200, { presupuestos: [presupuestoCrudo({ estado: 'en_negociacion' })], total: 1 });

      const res = await listarPresupuestos();

      if (res.status !== 'ok') throw new Error('esperaba ok');
      expect(res.presupuestos[0]?.estado).toBeNull();
    });

    it('manda el estado y devuelve el presupuesto actualizado', async () => {
      let cuerpo: unknown = null;
      responder = (p) => {
        cuerpo = p.cuerpoJson;
        return respuesta(200, { presupuesto: presupuestoCrudo({ estado: 'desestimado', estado_actualizado_en: '2026-07-22T12:00:00Z' }) });
      };

      const res = await cambiarEstadoPresupuesto(12, 'desestimado');

      expect(cuerpo).toEqual({ estado: 'desestimado' });
      if (res.status !== 'ok') throw new Error('esperaba ok');
      expect(res.presupuesto.estado).toBe('desestimado');
      expect(res.presupuesto.estadoActualizadoEn).toBe('2026-07-22T12:00:00Z');
    });

    it('acepta la respuesta PELADA además de la envuelta', async () => {
      // Este sistema tiene las dos convenciones vivas y acertar de memoria ya falló una vez, sin
      // ruido: el GET daba 200, el id llegaba, y la pantalla no mostraba nada.
      responder = () => respuesta(200, presupuestoCrudo({ estado: 'aprobado' }));

      const res = await cambiarEstadoPresupuesto(12, 'aprobado');

      if (res.status !== 'ok') throw new Error('esperaba ok');
      expect(res.presupuesto.estado).toBe('aprobado');
    });

    it('🔴 el 409 de transición prohibida devuelve el motivo del backend, no un texto nuestro', async () => {
      // `desestimado → aprobado` no vale: el contrato pide emitir uno nuevo. Y volver a `pendiente`
      // borraría el hecho de que alguien ya respondió. El backend sabe cuál de las dos fue.
      responder = () => respuesta(409, { detail: 'Un presupuesto desestimado no se revive: emití uno nuevo.' });

      const res = await cambiarEstadoPresupuesto(12, 'aprobado');

      expect(res).toEqual({
        status: 'transicion_invalida',
        motivo: 'Un presupuesto desestimado no se revive: emití uno nuevo.',
      });
    });

    it('405 → `no_disponible`: el endpoint todavía no está desplegado', async () => {
      responder = () => respuesta(405, { detail: 'Method Not Allowed' });
      expect(await cambiarEstadoPresupuesto(12, 'desestimado')).toEqual({ status: 'no_disponible' });
    });

    it('404 → `no_encontrado` (no existe, o es de otro emprendedor)', async () => {
      responder = () => respuesta(404, { detail: 'not found' });
      expect(await cambiarEstadoPresupuesto(12, 'desestimado')).toEqual({ status: 'no_encontrado' });
    });

    it('🔴 el HTML del catch-all del SPA no se toma por un presupuesto', async () => {
      // El control del propio parser: un 200 con HTML sobre una ruta inexistente daría "ok" con un
      // objeto vacío si no se verificara que hay un `id`.
      responder = () => respuesta(200, { detail: 'algo que no es un presupuesto' });
      expect(await cambiarEstadoPresupuesto(12, 'desestimado')).toEqual({ status: 'no_disponible' });
    });
  });
});

describe('listadoTruncado — «hay N» vs «hay N de M» (SM-D2 punto 3)', () => {
  it('con total es un HECHO: faltan filas sii cantidad < total, sin importar el tope', () => {
    expect(listadoTruncado(50, 51)).toBe(true);
    expect(listadoTruncado(50, 50)).toBe(false);
    expect(listadoTruncado(0, 0)).toBe(false);
    // Una página llena que además es TODO el tenant NO está truncada (la heurística diría que sí).
    expect(listadoTruncado(200, 200)).toBe(false);
    expect(listadoTruncado(200, 201)).toBe(true);
  });

  it('sin total cae a la heurística del tope (página llena = puede haber más)', () => {
    expect(listadoTruncado(199, undefined)).toBe(false);
    expect(listadoTruncado(200, undefined)).toBe(true);
    expect(listadoTruncado(50, undefined, 50)).toBe(true);
  });
});

describe('listadoLlegoAlTope — un agregado sobre una página truncada se declara parcial (SM-D2 punto 3)', () => {
  it('el tope es el máximo del backend, no el default de 50', () => {
    expect(LIMITE_LISTADO_PRESUPUESTOS).toBe(200);
  });

  it('por debajo del tope la página es completa; en el tope (o más) puede haber más', () => {
    expect(listadoLlegoAlTope(0)).toBe(false);
    expect(listadoLlegoAlTope(199)).toBe(false);
    expect(listadoLlegoAlTope(200)).toBe(true);
    expect(listadoLlegoAlTope(50, 50)).toBe(true);
  });
});

describe('listarPresupuestos por páginas (E1.21a)', () => {
  let pedidos: PeticionHttp[];
  let cuerpo: Record<string, unknown>;

  beforeEach(() => {
    pedidos = [];
    cuerpo = { presupuestos: [] };
    configurarApi({
      http: { async enviar(p) { pedidos.push(p); return respuesta(200, cuerpo); } },
      tokens: crearTokensFake(),
    });
  });

  it('(h) manda el cursor codificado y devuelve el que viene', async () => {
    cuerpo = { presupuestos: [], cursor: 'sigue' };
    const res = await listarPresupuestos({ cursor: 'a b+c' });
    expect(pedidos[0]!.path).toBe('/presupuestos?cursor=a+b%2Bc');
    expect(res).toMatchObject({ status: 'ok', cursor: 'sigue' });
  });

  it.each([['null', { cursor: null }], ['vacío', { cursor: '' }], ['ausente', {}]])(
    '(h) con cursor %s el resultado no lo trae, y sin parámetros el pedido es el de siempre',
    async (_que, extra) => {
      cuerpo = { presupuestos: [], ...extra };
      const res = await listarPresupuestos();
      expect(res).not.toHaveProperty('cursor');
      expect(pedidos[0]!.path).toBe('/presupuestos');
    },
  );
});

describe('cuándo se puede reemplazar (E1.111)', () => {
  const devuelto = {
    id: 4, concepto: 'Pintura',
    receptor: { nombre: 'Ana', docTipo: 99, docNro: '', contacto: '', condicionIva: 5, domicilio: 'x' },
    items: [{ orden: 0, descripcion: 'Pared', cantidad: '1.23', precioUnitario: '100.00', codigo: '' }],
    estado: 'pendiente', facturado: false, facturaId: null, reemplazadoPor: null,
  } as unknown as Presupuesto;
  it('sólo se reemplaza uno pendiente, sin factura y sin reemplazo', () => {
    expect(sePuedeReemplazar(devuelto)).toBe(true);
    for (const cambio of [{ estado: 'aprobado' }, { estado: null }, { facturado: true }, { facturaId: 'f1' }, { reemplazadoPor: 9 }]) {
      expect(sePuedeReemplazar({ ...devuelto, ...cambio } as Presupuesto)).toBe(false);
    }
  });
});

describe('presupuestoVigente (E1.111)', () => {
  let responder: (p: PeticionHttp) => RespuestaHttp;
  beforeEach(() => {
    const http: HttpPort = { async enviar(p) { return responder(p); } };
    configurarApi({ http, tokens: crearTokensFake() });
  });
  const fila = (id: number, reemplazadoPor: number | null) =>
    ({ presupuesto: { id, numero: id, reemplazado_por: reemplazadoPor } });

  it('sigue los reemplazos hasta el vigente', async () => {
    responder = (p) => respuesta(200, p.path.endsWith('/4') ? fila(4, 5) : fila(5, null));
    expect((await presupuestoVigente(4))?.id).toBe(5);
  });

  it('no afirma nada si no se puede leer', async () => {
    responder = (p) => (p.path.endsWith('/4') ? respuesta(200, fila(4, 5)) : respuesta(500, {}));
    expect(await presupuestoVigente(4)).toBeUndefined();
  });
});
