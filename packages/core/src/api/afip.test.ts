import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  anularComprobante,
  avisosDelFormulario,
  avisosDelPaso,
  mismoReceptor,
  mismosDatos,
  textoDeFalloAlGuardar,
  textoDeLoQueFalta,
  type EstadoFacturaResp,
  cancelarFactura,
  conectarArca,
  comprobarArca,
  confirmarConTokenFresco,
  noSalioDesde,
  confirmarFactura,
  cambiarAmbiente,
  crearFactura,
  ErrorValidacionFiscal,
  esperarEcoDelSignal,
  esperarEstadoEstable,
  estadoAfip,
  estadoAnulacion,
  estadoFactura,
  guardarAjustesAfip,
  guardarItem,
  itemEnLaLista,
  quitarItemYLeer,
  guardarPerfil,
  leerPerfil,
  listarComprobantes,
  MOTIVO_CANCELADA,
  MOTIVO_CAMBIO,
  MOTIVO_EN_DUDA,
  obtenerComprobante,
  SinCertificadoError,
  crearTurno,
  MOTIVO_OTRO_AMBIENTE,
  firmaDeEstado,
  facturasPendientes,
  filasDePendientes,
  textoDePlazo,
} from './afip';
import { configurarApi } from './config';
import { servidorRepetida, tokensDePrueba } from './facturaRepetida.fake';
import { ApiError, SesionCambiadaError } from './errors';
import type { HttpPort, PeticionHttp, RespuestaHttp } from './http';
import type { AlmacenTokens } from './tokens';

/**
 * Molde: `actividad.test.ts`/`clientes.test.ts` — `HttpPort` FAKE, sin `fetch` real (el paquete
 * compila sin `lib.dom`). `secuencia(...)` cubre los tests que necesitan respuestas DISTINTAS en
 * llamadas sucesivas al mismo path (`esperarEstadoEstable`, `confirmarConTokenFresco`).
 */

function respuesta(status: number, body: unknown): RespuestaHttp {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function secuencia(...respuestas: RespuestaHttp[]): () => RespuestaHttp {
  let i = 0;
  return () => respuestas[Math.min(i++, respuestas.length - 1)]!;
}

function crearTokensFake(token: string | null = 'tok-123'): AlmacenTokens {
  return {
    async leerToken() {
      return token;
    },
    async guardarToken() {},
    async leerRefresh() {
      return null;
    },
    async guardarRefresh() {},
    async limpiar() {},
  };
}

/** Estado crudo mínimo válido de `GET /afip/facturas/{id}` — los tests pisan sólo lo que les importa. */
function estadoFacturaCruda(overrides: Record<string, unknown> = {}) {
  return {
    estado: 'borrador',
    faltantes: [],
    items: [],
    total: '0.00',
    token_confirmacion: null,
    resultado: null,
    pdf: null,
    motivo: null,
    terminado: false,
    ...overrides,
  };
}

describe('afip.ts', () => {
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

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('leerPerfil — GET /afip/perfil', () => {
    it('normaliza el shape crudo a camelCase', async () => {
      responder = () =>
        respuesta(200, {
          perfil: {
            cuit: '20111222339',
            razon_social: 'Ana Pérez',
            domicilio_comercial: 'Calle Falsa 123',
            condicion_iva: 'monotributo',
            ingresos_brutos: 'CM',
            inicio_actividades: '2020-01-01',
            punto_venta: 1,
          },
        });

      const result = await leerPerfil('20111222339');

      expect(result).toEqual({
        status: 'ok',
        perfil: {
          cuit: '20111222339',
          razonSocial: 'Ana Pérez',
          domicilioComercial: 'Calle Falsa 123',
          condicionIva: 'monotributo',
          ingresosBrutos: 'CM',
          inicioActividades: '2020-01-01',
          puntoVenta: 1,
          // Sin la clave en la respuesta el ajuste queda APAGADO: subir los datos fiscales de
          // alguien a una cuenta de Drive no puede pasar por un default.
          guardarEnDrive: false,
          // SM-N35: sin la clave → null (sin categoría), nunca una inventada.
          categoriaMonotributo: null,
        },
      });
    });

    it('trae guardar_en_drive cuando el backend lo manda', async () => {
      responder = () =>
        respuesta(200, {
          perfil: {
            cuit: '20111222339', razon_social: 'Ana Pérez', domicilio_comercial: 'Calle Falsa 123',
            condicion_iva: 'monotributo', ingresos_brutos: 'CM', inicio_actividades: '2020-01-01',
            punto_venta: 1, guardar_en_drive: true,
          },
        });

      const result = await leerPerfil('20111222339');

      expect(result.status === 'ok' && result.perfil?.guardarEnDrive).toBe(true);
    });

    it('perfil: null (200 real, no error) -> status ok con perfil null', async () => {
      responder = () => respuesta(200, { perfil: null });

      const result = await leerPerfil('20111222339');

      expect(result).toEqual({ status: 'ok', perfil: null });
    });

    it('404 (app de AFIP sin montar) -> no_disponible', async () => {
      responder = () => respuesta(404, { detail: 'not found' });

      expect(await leerPerfil('20111222339')).toEqual({ status: 'no_disponible' });
    });

    it('501 -> no_disponible, mismo criterio que 404', async () => {
      responder = () => respuesta(501, { detail: 'not implemented' });

      expect(await leerPerfil('20111222339')).toEqual({ status: 'no_disponible' });
    });

    it('otro status (403) SÍ se relanza', async () => {
      responder = () => respuesta(403, { detail: 'forbidden' });

      const err = (await leerPerfil('x').catch((e: unknown) => e)) as ApiError;
      expect(err).toBeInstanceOf(ApiError);
      expect(err.status).toBe(403);
    });
  });

  describe('guardarPerfil — POST /afip/perfil', () => {
    it('200 -> {status: ok, ok: true}', async () => {
      responder = () => respuesta(200, { ok: true });

      const result = await guardarPerfil({
        cuit: '20111222339',
        razonSocial: 'Ana Pérez',
        domicilioComercial: 'Calle Falsa 123',
        condicionIva: 'monotributo',
        ingresosBrutos: 'CM',
        inicioActividades: '2020-01-01',
        puntoVenta: 1,
      });

      expect(result).toEqual({ status: 'ok', ok: true });
      expect(peticiones[0]).toMatchObject({ metodo: 'POST', path: '/afip/perfil' });
      const cuerpo = peticiones[0]!.cuerpoJson as Record<string, unknown>;
      expect(cuerpo).toEqual({
        cuit: '20111222339',
        razon_social: 'Ana Pérez',
        domicilio_comercial: 'Calle Falsa 123',
        condicion_iva: 'monotributo',
        ingresos_brutos: 'CM',
        inicio_actividades: '2020-01-01',
        punto_venta: 1,
      });
    });

    it('422 con detail ARRAY (validar_perfil) -> ErrorValidacionFiscal con Faltante[]', async () => {
      responder = () =>
        respuesta(422, {
          detail: [
            { codigo: 'cuit_invalido', campo: 'cuit', mensaje: 'El CUIT no es válido.' },
            { codigo: 'razon_social_vacio', campo: 'razon_social', mensaje: 'Falta completar razón social.' },
          ],
        });

      const err = (await guardarPerfil({
        cuit: 'x',
        razonSocial: '',
        domicilioComercial: '',
        condicionIva: 'monotributo',
        ingresosBrutos: '',
        inicioActividades: '2020-01-01',
        puntoVenta: 1,
      }).catch((e: unknown) => e)) as ErrorValidacionFiscal;

      expect(err).toBeInstanceOf(ErrorValidacionFiscal);
      expect(err.status).toBe(422);
      expect(err.faltantes).toEqual([
        { codigo: 'cuit_invalido', campo: 'cuit', mensaje: 'El CUIT no es válido.' },
        { codigo: 'razon_social_vacio', campo: 'razon_social', mensaje: 'Falta completar razón social.' },
      ]);
    });

    it('422 con detail STRING ("condicion_iva inválida: X") -> ErrorValidacionFiscal con un Faltante de campo vacío', async () => {
      responder = () => respuesta(422, { detail: 'condicion_iva inválida: marciano' });

      const err = (await guardarPerfil({
        cuit: '20111222339',
        razonSocial: 'Ana',
        domicilioComercial: 'x',
        // @ts-expect-error -- valor deliberadamente inválido para forzar el 422 string del backend.
        condicionIva: 'marciano',
        ingresosBrutos: 'CM',
        inicioActividades: '2020-01-01',
        puntoVenta: 1,
      }).catch((e: unknown) => e)) as ErrorValidacionFiscal;

      expect(err).toBeInstanceOf(ErrorValidacionFiscal);
      expect(err.faltantes).toEqual([{ codigo: '', campo: '', mensaje: 'condicion_iva inválida: marciano' }]);
    });

    it('409 cuit_no_vinculado (K-02) -> ErrorValidacionFiscal con Faltante de campo cuit y el mensaje del backend', async () => {
      responder = () =>
        respuesta(409, {
          detail: { codigo: 'cuit_no_vinculado', mensaje: 'Ese CUIT no está vinculado a tu clave fiscal.' },
        });

      const err = (await guardarPerfil({
        cuit: '20111222339',
        razonSocial: 'Ana',
        domicilioComercial: 'x',
        condicionIva: 'monotributo',
        ingresosBrutos: 'CM',
        inicioActividades: '2020-01-01',
        puntoVenta: 1,
      }).catch((e: unknown) => e)) as ErrorValidacionFiscal;

      expect(err).toBeInstanceOf(ErrorValidacionFiscal);
      expect(err.faltantes).toEqual([
        { codigo: 'cuit_no_vinculado', campo: 'cuit', mensaje: 'Ese CUIT no está vinculado a tu clave fiscal.' },
      ]);
    });

    it('409 con OTRO código no se traga: sigue siendo error genérico (no ErrorValidacionFiscal)', async () => {
      responder = () => respuesta(409, { detail: { codigo: 'otra_cosa', mensaje: 'x' } });

      const err = await guardarPerfil({
        cuit: '20111222339',
        razonSocial: 'Ana',
        domicilioComercial: 'x',
        condicionIva: 'monotributo',
        ingresosBrutos: 'CM',
        inicioActividades: '2020-01-01',
        puntoVenta: 1,
      }).catch((e: unknown) => e);

      expect(err).not.toBeInstanceOf(ErrorValidacionFiscal);
    });

    it('404/501 -> no_disponible, no lanza', async () => {
      responder = () => respuesta(404, { detail: 'not found' });
      expect(await guardarPerfil({
        cuit: '1', razonSocial: '', domicilioComercial: '', condicionIva: 'monotributo',
        ingresosBrutos: '', inicioActividades: '2020-01-01', puntoVenta: 1,
      })).toEqual({ status: 'no_disponible' });
    });
  });

  describe('conectarArca — POST /afip/conectar', () => {
    it('200 -> {status: ok, ok, workflowId, mensaje} SIN la clave fiscal en el resultado', async () => {
      responder = () =>
        respuesta(200, {
          ok: true,
          workflow_id: 'afip-onboarding-c1-20111222339',
          mensaje: 'Estamos vinculando tu cuenta con ARCA.',
        });

      const result = await conectarArca({
        cuit: '20111222339',
        usuario: '20111222339',
        claveFiscal: 'secreto-super-sensible',
      });

      expect(result).toEqual({
        status: 'ok',
        ok: true,
        workflowId: 'afip-onboarding-c1-20111222339',
        mensaje: 'Estamos vinculando tu cuenta con ARCA.',
      });
      // La clave NO puede aparecer en ningún valor del objeto devuelto.
      expect(JSON.stringify(result)).not.toContain('secreto-super-sensible');

      // La request SÍ la manda (es el único lugar donde debe viajar).
      const cuerpo = peticiones[0]!.cuerpoJson as Record<string, unknown>;
      expect(cuerpo.clave_fiscal).toBe('secreto-super-sensible');
    });

    it('manda ambiente sólo si el caller lo manda (el backend hoy lo ignora, ver docstring del tipo)', async () => {
      responder = () => respuesta(200, { ok: true, workflow_id: 'wf1', mensaje: 'ok' });

      await conectarArca({ cuit: '1', usuario: '1', claveFiscal: 'x' });
      expect('ambiente' in (peticiones[0]!.cuerpoJson as Record<string, unknown>)).toBe(false);

      peticiones.length = 0;
      await conectarArca({ cuit: '1', usuario: '1', claveFiscal: 'x', ambiente: 'dev' });
      expect((peticiones[0]!.cuerpoJson as Record<string, unknown>).ambiente).toBe('dev');
    });

    it('422 "CUIT inválido" (string) -> ErrorValidacionFiscal con un Faltante de campo vacío', async () => {
      responder = () => respuesta(422, { detail: 'CUIT inválido' });

      const err = (await conectarArca({ cuit: 'x', usuario: 'x', claveFiscal: 'x' }).catch(
        (e: unknown) => e,
      )) as ErrorValidacionFiscal;

      expect(err).toBeInstanceOf(ErrorValidacionFiscal);
      expect(err.faltantes).toEqual([{ codigo: '', campo: '', mensaje: 'CUIT inválido' }]);
    });

    it('404/501 -> no_disponible', async () => {
      responder = () => respuesta(501, { detail: 'not implemented' });
      expect(await conectarArca({ cuit: '1', usuario: '1', claveFiscal: 'x' })).toEqual({ status: 'no_disponible' });
    });
  });

  describe('estadoAfip — GET /afip/estado', () => {
    it('normaliza conectado/perfil/onboarding a camelCase', async () => {
      responder = () =>
        respuesta(200, {
          conectado: true,
          ws_autorizados: ['wsfe'],
          perfil_completo: true,
          puede_facturar: true,
          onboarding: { paso: 'habilitado', motivo: null, ws_autorizados: ['wsfe'], terminado: true, ok: true },
        });

      const result = await estadoAfip('20111222339');

      expect(result).toEqual({
        status: 'ok',
        conectado: true,
        wsAutorizados: ['wsfe'],
        perfilCompleto: true,
        puedeFacturar: true,
        onboarding: { paso: 'habilitado', motivo: null, causa: null, accion: null, puntoVenta: null, wsAutorizados: ['wsfe'], terminado: true, ok: true },
      });
    });

    it('onboarding: null pasa tal cual', async () => {
      responder = () =>
        respuesta(200, {
          conectado: false, ws_autorizados: [], perfil_completo: false, puede_facturar: false, onboarding: null,
        });

      const result = await estadoAfip('1');
      expect(result).toMatchObject({ status: 'ok', onboarding: null });
    });

    it('404 -> no_disponible', async () => {
      responder = () => respuesta(404, { detail: 'not found' });
      expect(await estadoAfip('1')).toEqual({ status: 'no_disponible' });
    });

    /**
     * 🔴 **La regresión que este test impide, encontrada al construir la pantalla de Ajustes.**
     *
     * `estadoAfip` armaba un objeto literal con 5 claves fijas, así que `cuit`, `ambiente` y
     * `ambientes_vinculados` —los tres que el backend está por sumar (pedidos §2 y §3)— se
     * DESCARTABAN en silencio. El daño no se ve el día que se escribe: se ve el día que el backend
     * los sube, la pantalla de Ajustes sigue en modo degradado, y el síntoma ("el selector de
     * ambiente no anda") no apunta a este archivo por ningún lado.
     *
     * Es la clase de defecto que un test de "normaliza a camelCase" nunca caza: pasa verde porque lo
     * que afirma —que las 5 claves conocidas se traducen— sigue siendo cierto.
     */
    it('SM-K3: propaga la causa del fallo del alta y descarta valores fuera del contrato', async () => {
      const base = { conectado: false, ws_autorizados: [], perfil_completo: true, puede_facturar: false };
      for (const [entrada, esperado] of [['dato', 'dato'], ['servicio', 'servicio'], ['desconocida', 'desconocida'], ['otra', null], [null, null]] as const) {
        responder = () =>
          respuesta(200, { ...base, onboarding: { paso: 'fallido', motivo: 'x', causa: entrada, ws_autorizados: [], terminado: true, ok: false } });
        const r = await estadoAfip();
        expect(r.status === 'ok' && r.onboarding?.causa).toBe(esperado);
      }
    });

    it('propaga cuit/ambiente/ambientes_vinculados cuando el backend los manda', async () => {
      responder = () =>
        respuesta(200, {
          cuit: '20111222339',
          ambiente: 'dev',
          ambientes_vinculados: ['dev', 'prod'],
          conectado: true,
          ws_autorizados: ['wsfe'],
          perfil_completo: true,
          puede_facturar: true,
          onboarding: null,
        });

      const result = await estadoAfip();

      expect(result).toMatchObject({
        status: 'ok',
        cuit: '20111222339',
        ambiente: 'dev',
        ambientesVinculados: ['dev', 'prod'],
      });
    });

    /**
     * El caso de HOY: el backend todavía no manda esos tres campos. Tienen que quedar `undefined`,
     * NO con un default inventado — `undefined` significa "no sé" y la pantalla está obligada a
     * decirlo. Un default `'dev'` acá haría que la UI afirme un ambiente que nadie verificó, que es
     * exactamente el error caro de este flujo (emitir en producción creyendo que se está probando).
     */
    it('sin esos campos quedan undefined, sin inventar un default', async () => {
      responder = () =>
        respuesta(200, {
          conectado: false, ws_autorizados: [], perfil_completo: false, puede_facturar: false, onboarding: null,
        });

      const result = await estadoAfip('1');

      expect(result).toMatchObject({ status: 'ok' });
      const ok = result as Extract<typeof result, { status: 'ok' }>;
      expect(ok.ambiente).toBeUndefined();
      expect(ok.ambientesVinculados).toBeUndefined();
      expect(ok.cuit).toBeUndefined();
    });

    /**
     * 🔴 **`drive_conectado` tiene TRES valores y el `null` no es `false`.**
     *
     * `true` = vinculado y ACTIVE · `false` = sin conexión **o EXPIRED** · `null` = el backend no
     * pudo averiguarlo (Composio no respondió). Colapsar `null` a `false` le diría *"conectá tu
     * Drive"* a alguien que lo tiene conectado hace meses, cada vez que se cae un servicio ajeno —
     * la misma forma del bug del alta fallida, un rastro pisando el hecho.
     *
     * El test recorre los tres en la MISMA tabla a propósito: un booleano que devuelve siempre lo
     * mismo pasa cualquier prueba de humo, y sólo un caso que los distinga puede fallar si el
     * mapeo colapsa dos de ellos.
     */
    it.each([
      ['true', true, true],
      ['false (incluye EXPIRED)', false, false],
      ['null (no se pudo averiguar)', null, null],
      ['ausente (backend viejo)', undefined, undefined],
    ])('drive_conectado %s se propaga sin colapsarse', async (_caso, crudo, esperado) => {
      responder = () =>
        respuesta(200, {
          conectado: true, ws_autorizados: ['wsfe'], perfil_completo: true, puede_facturar: true,
          onboarding: null, drive_conectado: crudo,
        });

      const result = await estadoAfip('1');

      const ok = result as Extract<typeof result, { status: 'ok' }>;
      expect(ok.driveConectado).toBe(esperado);
    });

    /**
     * SM-E1 — `puede_facturar:false` dejó de tener UNA causa (backend `b705a403`). El motivo viaja
     * aparte y la app NO puede colapsarlo: un código desconocido es `'desconocido'` (no «sin
     * configurar», que pediría configurar de nuevo algo ya configurado), y ausente/`null` es «sin motivo».
     */
    it.each([
      ['condicion_iva_no_soportada', 'condicion_iva_no_soportada'],
      ['un código nuevo del backend', 'desconocido'],
      [null, null],
      [undefined, undefined],
      ['', null],
    ])('motivo_no_puede_facturar %s -> %s', async (crudo, esperado) => {
      responder = () =>
        respuesta(200, {
          conectado: true, ws_autorizados: ['wsfe'], perfil_completo: true, puede_facturar: false,
          onboarding: null, motivo_no_puede_facturar: crudo === 'un código nuevo del backend' ? 'otro_motivo_2027' : crudo,
        });

      const result = await estadoAfip('1');

      const ok = result as Extract<typeof result, { status: 'ok' }>;
      expect(ok.puedeFacturar).toBe(false);
      expect(ok.motivoNoPuedeFacturar).toBe(esperado);
    });
  });

  describe('crearFactura — POST /afip/facturas', () => {
    it('200 -> {status: ok, ok: true, facturaId}', async () => {
      responder = () => respuesta(200, { ok: true, factura_id: 'f-1' });
      expect(await crearFactura('1')).toEqual({ status: 'ok', ok: true, facturaId: 'f-1' });
    });

    it('503 ("facturación no disponible") -> no_disponible', async () => {
      responder = () => respuesta(503, { detail: 'facturación no disponible' });
      expect(await crearFactura('1')).toEqual({ status: 'no_disponible' });
    });

    it('404 -> no_disponible también', async () => {
      responder = () => respuesta(404, { detail: 'not found' });
      expect(await crearFactura('1')).toEqual({ status: 'no_disponible' });
    });

    /**
     * FACTID (`contrato_planificacion-a-todos_FACTID-mitad-frontend...`, 2026-09-29): `idem_key`
     * OPCIONAL, retrocompatible. Los dos casos, no uno solo — el segundo es el que protege que sin
     * `idemKey` el body siga exactamente como hoy (mismo criterio que el test de `ambiente` en
     * `conectarArca`, arriba).
     */
    it('sin idemKey, el body NO lleva idem_key (retrocompatible)', async () => {
      responder = () => respuesta(200, { ok: true, factura_id: 'f-1' });
      await crearFactura('1');
      expect('idem_key' in (peticiones[0]!.cuerpoJson as Record<string, unknown>)).toBe(false);
    });

    it('con idemKey, el body la lleva tal cual', async () => {
      responder = () => respuesta(200, { ok: true, factura_id: 'f-1' });
      await crearFactura('1', 'clave-abc');
      expect((peticiones[0]!.cuerpoJson as Record<string, unknown>).idem_key).toBe('clave-abc');
    });
  });

  describe('estadoFactura — GET /afip/facturas/{id} (id dinámico: NO usa no_disponible)', () => {
    it('normaliza items/resultado/pdf a camelCase', async () => {
      responder = () =>
        respuesta(
          200,
          estadoFacturaCruda({
            estado: 'entregada',
            items: [{ descripcion: 'Consultoría', cantidad: '2', precio_unitario: '100.00', subtotal: '200.00' }],
            total: '200.00',
            resultado: { ok: true, duplicado: false, cae: '75304012345678', cae_vto: '2026-08-01', nro: 5, tipo_cbte: 11, punto_venta: 1 },
            pdf: { url: 'https://x/1.pdf', nombre: '1.pdf', expira_at: '2026-07-22T00:00:00Z' },
            terminado: true,
          }),
        );

      const result = await estadoFactura('f-1');

      expect(result).toEqual({
        estado: 'entregada',
        faltantes: [],
        items: [{ clave: null, descripcion: 'Consultoría', cantidad: '2', precioUnitario: '100.00', subtotal: '200.00' }],
        total: '200.00',
        tokenConfirmacion: null,
        resultado: { ok: true, duplicado: false, cae: '75304012345678', caeVto: '2026-08-01', nro: 5, tipoCbte: 11, puntoVenta: 1, id: null, alertaDobleEmision: false },
        pdf: { url: 'https://x/1.pdf', nombre: '1.pdf', expiraAt: '2026-07-22T00:00:00Z' },
        drive: null,
        receptor: null,
        datosVenta: null,
        motivo: null,
        motivoCodigo: null,
        repetida: null,
        ambiente: null,
        terminado: true,
      });
    });

    it('🔴 [CONNECT] si el resultado crudo trae `id`, el normalizado lo conserva; si no, queda null', async () => {
      // El día que backend agregue el id de fila a `resultado`, la card de éxito lo recibe sin tocar
      // nada más. Hasta entonces, ausente → null (y la card no ofrece cobrar).
      responder = () =>
        respuesta(200, estadoFacturaCruda({
          estado: 'entregada', terminado: true,
          resultado: { ok: true, duplicado: false, cae: 'z', cae_vto: '2026-08-01', nro: 9, tipo_cbte: 11, punto_venta: 6, id: 15 },
        }));
      const conId = await estadoFactura('f-1');
      expect(conId.resultado?.id).toBe(15);

      responder = () =>
        respuesta(200, estadoFacturaCruda({
          estado: 'entregada', terminado: true,
          resultado: { ok: true, duplicado: false, cae: 'z', cae_vto: '2026-08-01', nro: 9, tipo_cbte: 11, punto_venta: 6 },
        }));
      const sinId = await estadoFactura('f-1');
      expect(sinId.resultado?.id).toBeNull();
    });

    it('normaliza el archivado en Drive, guardado y fallado', async () => {
      responder = () =>
        respuesta(200, estadoFacturaCruda({
          estado: 'entregada', terminado: true,
          drive: { guardado: true, file_id: '1tnAN', link: 'https://drive/uc?id=1tnAN', compartido: true },
        }));

      const ok = await estadoFactura('f-1');
      expect(ok.drive).toEqual({
        guardado: true, fileId: '1tnAN', link: 'https://drive/uc?id=1tnAN', compartido: true, motivo: null,
      });

      // El caso que importa para el copy: el ajuste estaba PRENDIDO y el archivado falló igual.
      // `guardado: false` es el hecho — de acá cuelga el aviso de las 24 h, no del ajuste.
      responder = () =>
        respuesta(200, estadoFacturaCruda({
          estado: 'entregada', terminado: true,
          drive: { guardado: false, motivo: 'error_drive: ConnectionRequired' },
        }));

      const fallo = await estadoFactura('f-1');
      expect(fallo.drive).toEqual({
        guardado: false, fileId: null, link: null, compartido: false, motivo: 'error_drive: ConnectionRequired',
      });
    });

    it('resultado sin cae_vto (rama "adoptado de AFIP") -> caeVto: null, no explota', async () => {
      responder = () =>
        respuesta(
          200,
          estadoFacturaCruda({
            resultado: { ok: true, duplicado: true, cae: 'x', nro: 1, tipo_cbte: 11, punto_venta: 1 },
          }),
        );

      const result = await estadoFactura('f-1');
      expect(result.resultado?.caeVto).toBeNull();
    });

    it('404 ("factura no encontrada", id dinámico) -> ApiError, NO no_disponible', async () => {
      responder = () => respuesta(404, { detail: 'factura no encontrada' });

      const err = (await estadoFactura('ajena').catch((e: unknown) => e)) as ApiError;
      expect(err).toBeInstanceOf(ApiError);
      expect(err.status).toBe(404);
    });
  });

  describe('confirmarFactura / cancelarFactura — signals', () => {
    it('confirmarFactura manda el token en el body', async () => {
      responder = () => respuesta(200, { ok: true });
      await confirmarFactura('f-1', 'tok-abc');
      expect(peticiones[0]).toMatchObject({ metodo: 'POST', path: '/afip/facturas/f-1/confirmar' });
      expect(peticiones[0]!.cuerpoJson).toEqual({ token: 'tok-abc' });
    });

    it('cancelarFactura no manda body', async () => {
      responder = () => respuesta(200, { ok: true });
      await cancelarFactura('f-1');
      expect(peticiones[0]).toMatchObject({ metodo: 'POST', path: '/afip/facturas/f-1/cancelar' });
    });
  });

  describe('obtenerComprobante — GET /afip/comprobantes/{id}', () => {
    // 🔴 NO existía ningún test de esta función, y por eso el bug llegó al device: yo exigía
    // `{comprobante: …}` y el handler hace `return fila` — PELADO. El `GET` daba 200, el id viajaba
    // bien, y la app no abría nada; en el teléfono se leyó como "falta resaltar la fila", que es una
    // explicación razonable y falsa. Nada gritaba.
    const fila = {
      cuit: '1', tipo_cbte: 13, punto_venta: 6, nro: 6, cae: 'x', cae_vto: '2026-08-01',
      fecha_emision: '2026-07-21', total: '100.00', estado: 'emitida', pdf_url: null, cbte_asoc_nro: 5,
    };

    it('🔴 acepta el comprobante PELADO — es la forma medida del handler', async () => {
      responder = () => respuesta(200, fila);

      const res = await obtenerComprobante(27);

      expect(res.status).toBe('ok');
      if (res.status !== 'ok') return;
      expect(res.comprobante.tipoCbte).toBe(13);
      expect(res.comprobante.nro).toBe(6);
    });

    it('y también el envuelto — mientras el sistema no tenga UNA regla, tolerar sale más barato', async () => {
      responder = () => respuesta(200, { comprobante: fila });

      const res = await obtenerComprobante(27);

      expect(res.status === 'ok' && res.comprobante.puntoVenta).toBe(6);
    });

    it('un 200 con el HTML del SPA no fabrica un comprobante vacío', async () => {
      // El control de que la tolerancia no se volvió "acepta cualquier cosa": sin `tipo_cbte` no hay
      // comprobante, y abrir un detalle en blanco seria peor que no abrir nada.
      responder = () => respuesta(200, { detail: 'otra cosa' });

      await expect(obtenerComprobante(27)).resolves.toEqual({ status: 'no_disponible' });
    });

    it('404 es no_encontrado — semántico, incluye el id de otro tenant', async () => {
      responder = () => respuesta(404, { detail: 'comprobante no encontrado' });

      await expect(obtenerComprobante(27)).resolves.toEqual({ status: 'no_encontrado' });
    });
  });

  describe('listarComprobantes — GET /afip/comprobantes', () => {
    it('E1.21b (a): sin cursor el pedido es el de hoy; con cursor va codificado y vuelve el que sigue', async () => {
      const pedidos: string[] = [];
      let cursor: string | null = null;
      responder = (req) => {
        pedidos.push(req.path);
        return respuesta(200, { comprobantes: [], cursor });
      };

      const sin = await listarComprobantes('20111111112');
      cursor = 'sigue';
      const con = await listarComprobantes('20111111112', 50, 'a b+c');

      expect(pedidos).toEqual([
        '/afip/comprobantes?cuit=20111111112&limite=50',
        '/afip/comprobantes?cuit=20111111112&limite=50&cursor=a+b%2Bc',
      ]);
      expect(sin).not.toHaveProperty('cursor');
      expect(con).toMatchObject({ cursor: 'sigue' });
    });

    it('normaliza cada fila a camelCase', async () => {
      responder = () =>
        respuesta(200, {
          comprobantes: [
            {
              cuit: '1', tipo_cbte: 11, punto_venta: 1, nro: 5, cae: 'x', cae_vto: '2026-08-01',
              fecha_emision: '2026-07-21', total: '200.00', estado: 'emitida', pdf_url: 'https://x', cbte_asoc_nro: null,
            },
          ],
        });

      const result = await listarComprobantes('1');

      expect(result).toEqual({
        status: 'ok',
        comprobantes: [
          {
            cuit: '1', tipoCbte: 11, puntoVenta: 1, nro: 5, cae: 'x', caeVto: '2026-08-01',
            fechaEmision: '2026-07-21', total: '200.00', estado: 'emitida', pdfUrl: 'https://x', cbteAsocNro: null,
            driveFileId: null, driveLink: null, receptorNombre: null, docTipo: null, docNro: null,
          },
        ],
      });
    });

    // 🔴 Regresión del bug que este módulo ya tuvo una vez: `estadoAfip` armaba un objeto literal y
    // DESCARTABA `ambiente`/`ambientes_vinculados`, así que la pantalla habría quedado degradada
    // para siempre incluso con el backend ya arreglado. Un campo que el normalizador se olvida no
    // da error en ningún lado — sólo desaparece.
    it('no descarta los campos de Drive ni los del receptor', async () => {
      responder = () =>
        respuesta(200, {
          comprobantes: [
            {
              cuit: '1', tipo_cbte: 11, punto_venta: 1, nro: 15, cae: 'x', cae_vto: '2026-08-01',
              fecha_emision: '2026-07-21', total: '200.00', estado: 'emitida', pdf_url: 'https://x',
              cbte_asoc_nro: null,
              drive_file_id: '1tnAN', drive_link: 'https://drive/uc?id=1tnAN&export=download',
              receptor_nombre: 'Juan Pérez SRL', doc_tipo: 80, doc_nro: '20111111112',
            },
          ],
        });

      const result = await listarComprobantes('1');
      const fila = result.status === 'ok' ? result.comprobantes[0]! : null;

      expect(fila).toMatchObject({
        driveFileId: '1tnAN',
        driveLink: 'https://drive/uc?id=1tnAN&export=download',
        receptorNombre: 'Juan Pérez SRL',
        docTipo: 80,
        docNro: '20111111112',
      });
    });

    it('manda cuit/limite como querystring, default limite=50', async () => {
      responder = () => respuesta(200, { comprobantes: [] });
      await listarComprobantes('20111222339');
      expect(peticiones[0]!.path).toBe('/afip/comprobantes?cuit=20111222339&limite=50');
    });

    it('404 -> no_disponible', async () => {
      responder = () => respuesta(404, { detail: 'not found' });
      expect(await listarComprobantes('1')).toEqual({ status: 'no_disponible' });
    });
  });

  describe('anularComprobante / estadoAnulacion', () => {
    it('anularComprobante 200 -> {status: ok, ok: true, anulacionId}', async () => {
      responder = () => respuesta(200, { ok: true, anulacion_id: 'a-1' });
      const result = await anularComprobante({ cuit: '1', tipoCbte: 11, puntoVenta: 1, nro: 5 });
      expect(result).toEqual({ status: 'ok', ok: true, anulacionId: 'a-1' });
      expect(peticiones[0]!.cuerpoJson).toEqual({ cuit: '1', tipo_cbte: 11, punto_venta: 1, nro: 5 });
    });

    it('anularComprobante 503 ("anulación no disponible") -> no_disponible', async () => {
      responder = () => respuesta(503, { detail: 'anulación no disponible' });
      expect(await anularComprobante({ cuit: '1', tipoCbte: 11, puntoVenta: 1, nro: 5 })).toEqual({ status: 'no_disponible' });
    });

    it('estadoAnulacion normaliza original + resultado', async () => {
      responder = () =>
        respuesta(200, {
          paso: 'anulada',
          original: {
            cuit: '1', tipo_cbte: 11, punto_venta: 1, nro: 5, cae: 'x', cae_vto: '2026-08-01',
            fecha_emision: '2026-07-21', total: '200.00', estado: 'anulada', pdf_url: null, cbte_asoc_nro: 6,
          },
          errores: [],
          resultado: { ok: true, duplicado: false, cae: 'y', cae_vto: '2026-08-01', nro: 6, tipo_cbte: 13, punto_venta: 1 },
          motivo: null,
          terminado: true,
        });

      const result = await estadoAnulacion('a-1');

      expect(result.paso).toBe('anulada');
      expect(result.original?.cbteAsocNro).toBe(6);
      expect(result.resultado).toEqual({ ok: true, duplicado: false, cae: 'y', caeVto: '2026-08-01', nro: 6, tipoCbte: 13, puntoVenta: 1, id: null, alertaDobleEmision: false });
    });

    it('estadoAnulacion 404 ("anulación no encontrada", id dinámico) -> ApiError', async () => {
      responder = () => respuesta(404, { detail: 'anulación no encontrada' });
      const err = (await estadoAnulacion('ajena').catch((e: unknown) => e)) as ApiError;
      expect(err).toBeInstanceOf(ApiError);
      expect(err.status).toBe(404);
    });
  });

  describe('esperarEstadoEstable', () => {
    it('converge cuando perfil_ausente desaparece en el 2º intento', async () => {
      vi.useFakeTimers();
      responder = secuencia(
        respuesta(200, estadoFacturaCruda({ faltantes: [{ codigo: 'perfil_ausente', campo: 'perfil', mensaje: 'x' }] })),
        respuesta(200, estadoFacturaCruda({ estado: 'borrador' })),
      );

      const promesa = esperarEstadoEstable('f-1');
      await vi.advanceTimersByTimeAsync(50);
      const resultado = await promesa;

      expect(resultado.convergio).toBe(true);
      expect(resultado.estado.faltantes).toEqual([]);
      // 1 fetch inicial + 1 refetch tras el backoff de 50ms.
      expect(peticiones).toHaveLength(2);
    });

    it('CORTA con convergio:false si perfil_ausente nunca desaparece (topeMs bajo para no tardar de verdad)', async () => {
      vi.useFakeTimers();
      responder = () =>
        respuesta(200, estadoFacturaCruda({ faltantes: [{ codigo: 'perfil_ausente', campo: 'perfil', mensaje: 'x' }] }));

      const promesa = esperarEstadoEstable('f-1', { topeMs: 300 });
      await vi.advanceTimersByTimeAsync(1000);
      const resultado = await promesa;

      expect(resultado.convergio).toBe(false);
      expect(resultado.estado.faltantes[0]?.codigo).toBe('perfil_ausente');
    });
  });

  /**
   * 🔴 El bug que motivó esto, cazado en device el 2026-07-21: los `POST` de la factura mandan un
   * SIGNAL a Temporal y devuelven 200 al instante. Leer el estado justo después es una carrera; al
   * perderla, la pantalla se queda mostrando el paso anterior sobre un backend que ya avanzó. Sin
   * error visible, y **intermitente** — cuando el signal se procesa rápido, parece funcionar.
   */
  describe('esperarEcoDelSignal', () => {
    it('repolea hasta que el estado cambia, no se queda con la primera lectura', async () => {
      vi.useFakeTimers();
      const previo = await (async () => {
        responder = () => respuesta(200, estadoFacturaCruda({ estado: 'borrador' }));
        return estadoFactura('f-1');
      })();
      peticiones.length = 0;

      // El backend todavía no procesó el signal en la 1ª lectura; en la 2ª sí.
      responder = secuencia(
        respuesta(200, estadoFacturaCruda({ estado: 'borrador' })),
        respuesta(200, estadoFacturaCruda({ estado: 'datos_venta_ok' })),
      );

      const promesa = esperarEcoDelSignal('f-1', previo);
      await vi.advanceTimersByTimeAsync(50);
      const resultado = await promesa;

      expect(resultado.cambio).toBe(true);
      expect(resultado.estado.estado).toBe('datos_venta_ok');
      expect(peticiones).toHaveLength(2);
    });

    it('detecta un cambio que NO mueve el estado (segundo ítem: items_ok -> items_ok)', async () => {
      vi.useFakeTimers();
      responder = () =>
        respuesta(200, estadoFacturaCruda({
          estado: 'items_ok',
          items: [{ descripcion: 'a', cantidad: '1', precio_unitario: '10.00', subtotal: '10.00' }],
          total: '10.00',
        }));
      const previo = await estadoFactura('f-1');
      peticiones.length = 0;

      responder = () =>
        respuesta(200, estadoFacturaCruda({
          estado: 'items_ok',
          items: [
            { descripcion: 'a', cantidad: '1', precio_unitario: '10.00', subtotal: '10.00' },
            { descripcion: 'b', cantidad: '1', precio_unitario: '5.00', subtotal: '5.00' },
          ],
          total: '15.00',
        }));

      const resultado = await esperarEcoDelSignal('f-1', previo);

      // Mismo `estado`, pero la lista cambió: mirar sólo `estado` habría esperado el tope entero.
      expect(resultado.cambio).toBe(true);
      expect(peticiones).toHaveLength(1);
    });

    it('CORTA honesto con cambio:false si nada cambia — un signal puede no cambiar nada', async () => {
      vi.useFakeTimers();
      responder = () => respuesta(200, estadoFacturaCruda({ estado: 'borrador' }));
      const previo = await estadoFactura('f-1');

      const promesa = esperarEcoDelSignal('f-1', previo, { topeMs: 300 });
      await vi.advanceTimersByTimeAsync(1000);
      const resultado = await promesa;

      expect(resultado.cambio).toBe(false);
      expect(resultado.estado.estado).toBe('borrador');
    });

    it('sin estado previo la primera lectura ES el resultado, sin esperar', async () => {
      responder = () => respuesta(200, estadoFacturaCruda({ estado: 'borrador' }));

      const resultado = await esperarEcoDelSignal('f-1', null);

      expect(resultado.cambio).toBe(true);
      expect(peticiones).toHaveLength(1);
    });
  });

  const VISTA = { items: [], total: '0.00', receptor: null, datosVenta: null, ambiente: null };

  describe('confirmarConTokenFresco — sólo lo que se mostró (E1.59)', () => {
    const CABLE = { clave: 'c-1', descripcion: 'Cable', cantidad: '1', precio_unitario: '100', subtotal: '100.00' };
    const RECEPTOR = { condicion_iva: 5, tipo_doc: 96, nro_doc: '30111222', nombre: 'X', domicilio: '' };
    const actual = (over: Record<string, unknown> = {}) =>
      estadoFacturaCruda({ estado: 'esperando_confirmacion', token_confirmacion: 'tok', items: [CABLE], total: '100.00',
                           receptor: RECEPTOR, ...over });
    /** Lo que quedó a la vista: la lectura anterior. */
    const mostrada = async () => {
      responder = () => respuesta(200, actual());
      return estadoFactura('f-1');
    };
    const enviadas = () => peticiones.filter((p) => p.metodo === 'POST');

    it.each([
      ['un ítem que llegó tarde', { items: [CABLE, { ...CABLE, clave: 'c-2' }], total: '200.00' }],
      ['otra descripción por el mismo total', { items: [{ ...CABLE, descripcion: 'Caño' }] }],
      ['otra cantidad por el mismo total', { items: [{ ...CABLE, cantidad: '2', precio_unitario: '50' }] }],
      ['otro total', { total: '121.00' }],
      ['otro cliente', { receptor: { ...RECEPTOR, nombre: 'Y' } }],
    ])('%s: no confirma y devuelve la de ahora', async (_, over) => {
      const vista = await mostrada();
      responder = () => respuesta(200, actual(over));
      const res = await confirmarConTokenFresco('f-1', vista);
      expect(res).toMatchObject({ emitida: false, cambio: true, motivo: MOTIVO_CAMBIO });
      expect(enviadas()).toHaveLength(0);

      const segunda = await confirmarConTokenFresco('f-1', res.estado!); // ya la vio: ahora sí
      expect(segunda.cambio).toBeUndefined();
      expect(enviadas()).toHaveLength(1);
    });

    describe('si ARCA no atiende, vuelve a esperar (E1.173)', () => {
      const AVISO = 'No pudimos comunicarnos con ARCA. Lo que cargaste sigue acá.';
      const noSalio = (intentos: number) =>
        actual({ token_confirmacion: `tok-${intentos}`, aviso_no_salio: AVISO, intentos_sin_salir: intentos });

      it('leída después de confirmar: no salió y lo dice; la siguiente manda el token nuevo', async () => {
        const vista = await mostrada();
        let lecturas = 0;
        responder = (p) => respuesta(200, p.metodo === 'POST' ? { aceptado: true } : ++lecturas === 1 ? actual() : noSalio(1));
        const res = await confirmarConTokenFresco('f-1', vista);
        expect(res).toMatchObject({ emitida: false, motivo: AVISO });
        expect(res.enDuda).toBeUndefined();
        expect(res.estado!.avisoNoSalio).toBe(AVISO);
        await confirmarConTokenFresco('f-1', res.estado!);
        expect(JSON.stringify(enviadas().at(-1))).toContain('tok-1');
      });

      it('se perdió la respuesta de confirmar: tampoco queda en duda', async () => {
        const vista = await mostrada();
        let lecturas = 0;
        responder = (p) => (p.metodo === 'POST' ? respuesta(503, {}) : respuesta(200, ++lecturas === 1 ? actual() : noSalio(1)));
        const res = await confirmarConTokenFresco('f-1', vista);
        expect(res).toMatchObject({ emitida: false, motivo: AVISO });
        expect(res.enDuda).toBeUndefined();
      });

      it('una lectura atrasada, con los mismos intentos, no dice que no salió', async () => {
        responder = () => respuesta(200, noSalio(1));
        const vista = await estadoFactura('f-1');
        responder = (p) => respuesta(200, p.metodo === 'POST' ? { aceptado: true } : noSalio(1));
        expect((await confirmarConTokenFresco('f-1', vista)).emitida).toBe(true);
      });

      it('si además venció una fecha y volvió a pedir un dato, igual se sabe que no salió', async () => {
        const vista = await mostrada();
        let lecturas = 0;
        responder = (p) =>
          respuesta(200, p.metodo === 'POST' ? { aceptado: true } : ++lecturas === 1 ? actual() : { ...noSalio(1), estado: 'borrador', token_confirmacion: null });
        expect(await confirmarConTokenFresco('f-1', vista)).toMatchObject({ emitida: false, motivo: AVISO });
      });

      it('un servidor anterior no manda el campo: todo como antes', async () => {
        const vista = await mostrada();
        expect(vista.intentosSinSalir).toBeUndefined();
        expect(noSalioDesde(vista, null)).toBe(false);
      });
    });

    it('sólo otra fecha de servicio: no confirma', async () => {
      const venta = { fecha: '2026-11-05', concepto: 2, condicion_venta: 'contado', fecha_servicio_desde: '2026-11-01' };
      responder = () => respuesta(200, actual({ datos_venta: venta }));
      const vista = await estadoFactura('f-1');
      responder = () => respuesta(200, actual({ datos_venta: { ...venta, fecha_servicio_desde: '2026-10-01' } }));
      const res = await confirmarConTokenFresco('f-1', vista);
      expect(res).toMatchObject({ emitida: false, cambio: true, motivo: MOTIVO_CAMBIO });
      expect(enviadas()).toHaveLength(0);
    });

    it.each([
      ['igual', { razonSocial: 'X', cuit: '30.111.222' }, {}, true],
      ['otro documento', { razonSocial: 'X', cuit: '20111111112' }, {}, false],
      ['otro nombre, sin documento', { razonSocial: 'Juan', cuit: null }, { receptor: { ...RECEPTOR, tipo_doc: 99, nro_doc: '0', nombre: 'Pedro' } }, false],
      ['sin identificar', null, { receptor: { ...RECEPTOR, tipo_doc: 99, nro_doc: '0' } }, true],
    ])('la propuesta del chat, %s', async (_, cliente, over, sale) => {
      responder = () => respuesta(200, actual(over));
      const items = [{ descripcion: 'Cable', cantidad: '1', precioUnitario: '100.0' }];
      await confirmarConTokenFresco('f-1', { items, total: '100', cliente, ambiente: null });
      expect(enviadas()).toHaveLength(sale ? 1 : 0);
    });
  });

  describe('confirmarConTokenFresco', () => {
    it('emite OK cuando el estado avanza más allá de esperando_confirmacion', async () => {
      responder = secuencia(
        respuesta(200, estadoFacturaCruda({ estado: 'esperando_confirmacion', token_confirmacion: 'tok-fresco' })),
        respuesta(200, { ok: true }),
        respuesta(200, estadoFacturaCruda({ estado: 'emitiendo', token_confirmacion: null })),
      );

      const result = await confirmarConTokenFresco('f-1', VISTA);

      expect(result.emitida).toBe(true);
      expect(result.estado?.estado).toBe('emitiendo');
      // GET estado -> POST confirmar (con el token FRESCO) -> GET estado.
      expect(peticiones).toHaveLength(3);
      expect(peticiones[1]!.cuerpoJson).toEqual({ token: 'tok-fresco' });
    });

    it('detecta el no-op (sigue esperando_confirmacion) y devuelve el motivo, sin declarar éxito', async () => {
      responder = secuencia(
        respuesta(200, estadoFacturaCruda({ estado: 'esperando_confirmacion', token_confirmacion: 'tok-viejo' })),
        respuesta(200, { ok: true }),
        respuesta(
          200,
          estadoFacturaCruda({
            estado: 'esperando_confirmacion',
            token_confirmacion: 'tok-nuevo',
            motivo: 'la confirmación no corresponde a los datos actuales; revisá el resumen',
          }),
        ),
      );

      const result = await confirmarConTokenFresco('f-1', VISTA);

      expect(result.emitida).toBe(false);
      expect(result.motivo).toBe('la confirmación no corresponde a los datos actuales; revisá el resumen');
    });

    it('el 409 del backend ES el motivo: no hay que deducirlo releyendo el estado', async () => {
      // Desde 2026-07-28 `confirmar` va por Workflow Update y el rechazo llega como 409 con
      // `{motivo, motivo_codigo}`. Antes el backend contestaba 200 `{"ok":true}` y la única forma de
      // enterarse era el test de arriba (releer y ver que seguía en `esperando_confirmacion`).
      responder = secuencia(
        respuesta(200, estadoFacturaCruda({ estado: 'esperando_confirmacion', token_confirmacion: 'tok-viejo' })),
        respuesta(409, {
          detail: {
            codigo: 'confirmacion_no_tomada',
            mensaje: 'revisá el resumen',
            motivo_codigo: 'token_desactualizado',
          },
        }),
        respuesta(200, estadoFacturaCruda({ estado: 'esperando_confirmacion', token_confirmacion: 'tok-nuevo' })),
      );

      const result = await confirmarConTokenFresco('f-1', VISTA);

      expect(result.emitida).toBe(false);
      expect(result.motivo).toBe('revisá el resumen');
      // El estado releído se devuelve igual: la UI repinta el resumen que el usuario tiene que mirar.
      expect(result.estado?.tokenConfirmacion).toBe('tok-nuevo');
    });

    it('un 409 de OTRO código se repropaga — no todo conflicto es "revisá el resumen"', async () => {
      // Control diferencial de la discriminación por `codigo`: si esto se tragara, un
      // `sin_certificado_afip` (que la UI resuelve mandando a vincular ARCA) se mostraría como un
      // problema del resumen y el usuario tocaría "revisar" para siempre.
      responder = secuencia(
        respuesta(200, estadoFacturaCruda({ estado: 'esperando_confirmacion', token_confirmacion: 'tok' })),
        respuesta(409, { detail: { codigo: 'sin_certificado_afip', mensaje: 'vinculá tu cuenta' } }),
      );

      await expect(confirmarConTokenFresco('f-1', VISTA)).rejects.toBeInstanceOf(ApiError);
    });

    it('un 503 al confirmar no dice si entró: queda en duda', async () => {
      // Contrato E1.55: con un 503 no se sabe; antes este caso lanzaba.
      const esperando = respuesta(200, estadoFacturaCruda({ estado: 'esperando_confirmacion', token_confirmacion: 'tok' }));
      responder = secuencia(esperando, respuesta(503, { detail: 'no se pudo confirmar la factura' }), esperando);

      const result = await confirmarConTokenFresco('f-1', VISTA);

      expect(result).toMatchObject({ emitida: false, enDuda: true, motivo: MOTIVO_EN_DUDA });
    });

    it('token_confirmacion null -> NO llama al backend (ni confirmar ni un 2º estado)', async () => {
      responder = () => respuesta(200, estadoFacturaCruda({ estado: 'borrador', token_confirmacion: null }));

      const result = await confirmarConTokenFresco('f-1', VISTA);

      // `result.estado` es el shape YA NORMALIZADO (camelCase) que devuelve `estadoFactura`, no el
      // crudo que manda el fake `HttpPort` — por eso no se compara contra `estadoFacturaCruda(...)`.
      expect(result).toEqual({
        emitida: false,
        motivo: 'la factura no está lista para emitir',
        estado: {
          estado: 'borrador',
          faltantes: [],
          items: [],
          total: '0.00',
          tokenConfirmacion: null,
          resultado: null,
          pdf: null,
          drive: null,
          receptor: null,
          datosVenta: null,
          motivo: null,
          motivoCodigo: null,
          repetida: null,
          ambiente: null,
          terminado: false,
        },
      });
      expect(peticiones).toHaveLength(1); // sólo el estadoFactura() inicial, nada más.
    });
  });

  describe('confirmarConTokenFresco — qué se sabe cuando algo falla (E1.55)', () => {
    type Paso = RespuestaHttp | Error;
    /** Cada pedido consume un paso; un `Error` es un corte. */
    const pasos = (...lista: Paso[]) => {
      let i = 0;
      return () => {
        const paso = lista[Math.min(i++, lista.length - 1)]!;
        if (paso instanceof Error) throw paso;
        return paso;
      };
    };
    const lee = (estado: string, extra: Record<string, unknown> = {}) =>
      respuesta(200, estadoFacturaCruda({ estado, ...extra }));
    const lista = () => lee('esperando_confirmacion', { token_confirmacion: 'tok' });
    const corte = () => new TypeError('Failed to fetch');
    const aceptada = () => respuesta(200, { ok: true, aceptado: true });
    const conflicto = () =>
      respuesta(409, { detail: { codigo: 'confirmacion_no_tomada', mensaje: 'revisá el resumen' } });
    const confirmaciones = () => peticiones.filter((p) => p.path.endsWith('/confirmar'));

    it('(a) falla la primera lectura: lanza y no confirma', async () => {
      responder = pasos(corte());
      await expect(confirmarConTokenFresco('f-1', VISTA)).rejects.toBeDefined();
      expect(confirmaciones()).toHaveLength(0);
    });

    it('(b) confirma y falla la lectura: emitida, sin estado', async () => {
      responder = pasos(lista(), aceptada(), corte());
      expect(await confirmarConTokenFresco('f-1', VISTA)).toEqual({ emitida: true, estado: expect.objectContaining({ estado: 'emitiendo', tokenConfirmacion: null }) });
    });

    it('(c) la confirmación se corta y la lectura dice `emitiendo`: emitida', async () => {
      responder = pasos(lista(), corte(), lee('emitiendo'));
      expect(await confirmarConTokenFresco('f-1', VISTA)).toMatchObject({ emitida: true, estado: { estado: 'emitiendo' } });
    });

    it.each([
      ['sigue esperando', () => lista()],
      ['la lectura también se corta', () => corte()],
    ])('(c2) se corta y %s: en duda', async (_caso, despues) => {
      responder = pasos(lista(), corte(), despues());
      expect(await confirmarConTokenFresco('f-1', VISTA)).toMatchObject({
        emitida: false,
        enDuda: true,
        motivo: MOTIVO_EN_DUDA,
      });
    });

    it.each([
      ['el motivo del servidor', 'la canceló otra persona', 'la canceló otra persona'],
      ['el texto propio', null, MOTIVO_CANCELADA],
    ])('(c3) se corta y está cancelada: %s', async (_caso, motivo, esperado) => {
      responder = pasos(lista(), corte(), lee('cancelada', { motivo }));
      const result = await confirmarConTokenFresco('f-1', VISTA);
      expect(result).toMatchObject({ emitida: false, motivo: esperado });
      expect(result.enDuda).toBeUndefined();
    });

    it.each(['emitiendo', 'entregada', 'rechazada'])('(d) ya está `%s`: no confirma otra vez', async (estado) => {
      responder = pasos(lee(estado));
      expect(await confirmarConTokenFresco('f-1', VISTA)).toMatchObject({ emitida: true, estado: { estado } });
      expect(confirmaciones()).toHaveLength(0);
    });

    it('(e) `aceptado` y la lectura atrasada: se le cree al `aceptado`', async () => {
      responder = pasos(lista(), aceptada(), lista());
      expect(await confirmarConTokenFresco('f-1', VISTA)).toEqual({ emitida: true, estado: expect.objectContaining({ estado: 'emitiendo', tokenConfirmacion: null }) });
    });

    it('(e) sin `aceptado`: como antes', async () => {
      responder = pasos(lista(), respuesta(200, { ok: true }), lista());
      expect(await confirmarConTokenFresco('f-1', VISTA)).toMatchObject({ emitida: false });
    });

    it('(f) 409 y falla la lectura que sigue: su motivo, y queda en duda contra lo que se mandó', async () => {
      responder = pasos(lista(), conflicto(), corte());
      const result = await confirmarConTokenFresco('f-1', VISTA);
      expect(result).toEqual({ emitida: false, enDuda: true, motivo: 'revisá el resumen', estado: expect.objectContaining({ estado: 'esperando_confirmacion' }) });
    });

    it('(f) 404 al confirmar: lanza', async () => {
      responder = pasos(lista(), respuesta(404, { detail: 'no existe' }), lista());
      await expect(confirmarConTokenFresco('f-1', VISTA)).rejects.toBeInstanceOf(ApiError);
    });

    it('(f3) 409 y la lectura dice `entregada`: emitida', async () => {
      responder = pasos(lista(), conflicto(), lee('entregada'));
      expect(await confirmarConTokenFresco('f-1', VISTA)).toMatchObject({ emitida: true });
    });

    it.each<[string, () => Paso[]]>([
      ['la primera lectura', () => [new SesionCambiadaError()]],
      ['la confirmación', () => [lista(), new SesionCambiadaError(), lee('emitiendo')]],
      ['la segunda lectura', () => [lista(), aceptada(), new SesionCambiadaError()]],
      ['la lectura que sigue a un corte', () => [lista(), corte(), new SesionCambiadaError()]],
    ])('(f2) cambio de sesión en %s: sale', async (_caso, armar) => {
      responder = pasos(...armar());
      await expect(confirmarConTokenFresco('f-1', VISTA)).rejects.toMatchObject({ name: 'SesionCambiadaError' });
    });
  });

  describe('guardarAjustesAfip — POST /afip/ajustes', () => {
    it('200 -> ok con el valor que confirmó el backend, no el que mandó la UI', async () => {
      responder = () => respuesta(200, { ok: true, guardar_en_drive: true });

      const result = await guardarAjustesAfip('20111222339', true);

      expect(result).toEqual({ ok: true, guardarEnDrive: true });
      expect(peticiones[0]!.cuerpoJson).toEqual({ cuit: '20111222339', guardar_en_drive: true });
    });

    /**
     * 🔴 El 409 vuelve como VALOR. Es "ese CUIT no tiene perfil fiscal", no una falla: un `UPDATE`
     * sobre cero filas "funciona" en SQL, así que sin este camino el toggle quedaría prendido en
     * pantalla y la base sin nada guardado — el usuario creería tener sus facturas archivándose.
     */
    it('409 -> sinPerfil como valor, sin lanzar', async () => {
      responder = () =>
        respuesta(409, { detail: 'todavía no cargaste tus datos fiscales para ese CUIT' });

      const result = await guardarAjustesAfip('20111222339', true);

      expect(result).toEqual({
        ok: false,
        sinPerfil: true,
        mensaje: 'todavía no cargaste tus datos fiscales para ese CUIT',
      });
    });

    it('un error que NO es 409 sigue subiendo', async () => {
      responder = () => respuesta(500, { detail: 'boom' });
      await expect(guardarAjustesAfip('1', true)).rejects.toBeInstanceOf(ApiError);
    });
  });
  /**
   * Contrato desplegado por backend el 2026-07-21, a pedido de esta capa. Los tres casos de abajo son
   * los que cambian el COMPORTAMIENTO de la UI, no sólo su tipado.
   */
  describe('contrato nuevo — 409 sin certificado, cambio de ambiente y motivo_codigo', () => {
    it('crearFactura sin certificado lanza SinCertificadoError, no un ApiError genérico', async () => {
      responder = () =>
        respuesta(409, { detail: 'Todavía no vinculaste tu cuenta de ARCA.' });

      await expect(crearFactura('20111222339')).rejects.toBeInstanceOf(SinCertificadoError);
    });

    /**
     * 🔴 El 409 NO puede colapsar a `no_disponible`. Son estados opuestos: `no_disponible` significa
     * "el backend no tiene esta capacidad" (la app muestra "todavía no está disponible"), y el 409
     * significa "vos no configuraste tu cuenta" (la app tiene que ofrecer el camino a Ajustes).
     * Mezclarlos dejaría al usuario esperando algo que sólo él puede destrabar.
     */
    it('el 409 NO se confunde con no_disponible', async () => {
      responder = () => respuesta(409, { detail: 'x' });
      const err = await crearFactura('1').catch((e) => e);
      expect(err).toBeInstanceOf(SinCertificadoError);
      expect(err).not.toEqual({ status: 'no_disponible' });
    });

    it('cambiarAmbiente OK devuelve {ok:true}', async () => {
      responder = () => respuesta(200, { ok: true });
      expect(await cambiarAmbiente('20111222339', 'prod')).toEqual({ ok: true });
    });

    /**
     * El 409 `ambiente_no_vinculado` NO es una falla que mostrar como error: es el caso donde la UI
     * ofrece el alta para ESE ambiente. Por eso vuelve como valor y no como excepción — una excepción
     * empujaría al caller a un `catch` genérico y de ahí a un cartel rojo, que es justo lo contrario
     * de lo que el usuario necesita ver.
     */
    it('cambiarAmbiente a uno no vinculado vuelve como VALOR, no como excepción', async () => {
      responder = () =>
        respuesta(409, { detail: 'Todavía no vinculaste producción.' });

      const r = await cambiarAmbiente('20111222339', 'prod');

      expect(r).toEqual({
        ok: false,
        ambienteNoVinculado: 'prod',
        mensaje: 'Todavía no vinculaste producción.',
      });
    });

    it('motivo_codigo se propaga como motivoCodigo (es el que se usa para ramificar)', async () => {
      responder = () =>
        respuesta(200, {
          estado: 'emitida',
          faltantes: [],
          items: [],
          total: '1000.00',
          token_confirmacion: null,
          resultado: null,
          pdf: null,
          motivo: 'tu factura se emitió (CAE 123); el PDF no está disponible en este momento',
          motivo_codigo: 'emitida_sin_pdf',
          terminado: false,
        });

      const r = await estadoFactura('f-1');

      expect(r.motivoCodigo).toBe('emitida_sin_pdf');
      expect(r.motivo).toContain('CAE 123');
    });
  });
});

describe('esperas de la factura: se cortan si cambia la sesión', () => {
  let peticiones: PeticionHttp[];
  let marca: string;
  let token: string;
  let estados: Array<Record<string, unknown>>;

  const SIN_PERFIL = { faltantes: [{ codigo: 'perfil_ausente', campo: 'perfil', mensaje: 'x' }] };

  beforeEach(() => {
    peticiones = [];
    marca = 'a';
    token = 'tok-1';
    estados = [SIN_PERFIL];
    configurarApi({
      http: {
        async enviar(p) {
          peticiones.push(p);
          return respuesta(200, estadoFacturaCruda(estados[Math.min(peticiones.length, estados.length) - 1]));
        },
      },
      tokens: { ...crearTokensFake(), leerToken: async () => token, marca: () => marca },
    });
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function cambiarEnLaPausa(promesa: Promise<unknown>) {
    const rechazo = expect(promesa).rejects.toBeInstanceOf(SesionCambiadaError);
    await vi.advanceTimersByTimeAsync(0);
    expect(peticiones).toHaveLength(1);
    marca = 'b';
    await vi.advanceTimersByTimeAsync(5000);
    await rechazo;
    expect(peticiones).toHaveLength(1);
  }

  it('esperarEstadoEstable lanza y no vuelve a consultar', async () => {
    await cambiarEnLaPausa(esperarEstadoEstable('f-1'));
  });

  it('esperarEcoDelSignal lanza y no vuelve a consultar', async () => {
    const previo = await estadoFactura('f-1');
    peticiones.length = 0;
    await cambiarEnLaPausa(esperarEcoDelSignal('f-1', previo));
  });

  it('si sólo rota el token, las dos siguen', async () => {
    estados = [SIN_PERFIL, {}];
    const estable = esperarEstadoEstable('f-1');
    await vi.advanceTimersByTimeAsync(0);
    token = 'tok-2';
    await vi.advanceTimersByTimeAsync(5000);
    await expect(estable).resolves.toMatchObject({ convergio: true });

    peticiones.length = 0;
    estados = [{}, { estado: 'datos_venta_ok' }];
    const previo = { ...(await estable).estado };
    const eco = esperarEcoDelSignal('f-1', previo);
    await vi.advanceTimersByTimeAsync(0);
    token = 'tok-3';
    await vi.advanceTimersByTimeAsync(5000);
    await expect(eco).resolves.toMatchObject({ cambio: true });
    expect(peticiones).toHaveLength(2);
  });
});

describe('ítems de factura — repetir no duplica, y no se afirma lo que no se vio (E1.47b)', () => {
  let peticiones: PeticionHttp[];
  let responder: (p: PeticionHttp) => RespuestaHttp;
  let marca: string;

  beforeEach(() => {
    vi.useFakeTimers();
    peticiones = [];
    marca = 'a';
    const http: HttpPort = {
      async enviar(p) {
        peticiones.push(p);
        return responder(p);
      },
    };
    configurarApi({ http, tokens: { ...crearTokensFake(), marca: () => marca } });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const ITEM = { clave: 'c-1', descripcion: 'Cable', cantidad: '1', precioUnitario: '2500' };
  const crudo = (over: Record<string, unknown> = {}) => ({
    clave: 'c-1', descripcion: 'Cable', cantidad: '1', precio_unitario: '2500', subtotal: '2500.00', ...over,
  });
  const lista = (items: unknown[], estado = 'items_ok') => respuesta(200, estadoFacturaCruda({ estado, items }));
  const leer = async (r: RespuestaHttp) => {
    responder = () => r;
    const e = await estadoFactura('f-1');
    peticiones.length = 0;
    return e;
  };
  /** El primer pedido contesta `alMandar`; las lecturas, en orden. */
  const red = (lecturas: (() => RespuestaHttp)[], alMandar: () => RespuestaHttp = () => respuesta(200, { ok: true })) => {
    let i = 0;
    responder = (p) =>
      p.metodo === 'GET' ? lecturas[Math.min(i++, lecturas.length - 1)]!() : alMandar();
  };
  const corte = (): never => {
    throw new TypeError('Network request failed');
  };
  const lecturas = () => peticiones.filter((p) => p.metodo === 'GET').length;
  const terminar = async <T,>(promesa: Promise<T>) => {
    const final = promesa.then((v) => ({ v }), (e: unknown) => ({ e }));
    await vi.advanceTimersByTimeAsync(5000);
    return final;
  };

  it('(a) entra y falla la lectura → `null`, sin lanzar', async () => {
    const previo = await leer(lista([]));
    red([corte]);
    expect(await terminar(guardarItem('f-1', ITEM, previo))).toEqual({ v: null });
  });

  it('(a2) falla el pedido → lanza y no lee', async () => {
    const previo = await leer(lista([]));
    red([() => lista([])], () => respuesta(400, { detail: 'no' }));
    expect(await terminar(guardarItem('f-1', ITEM, previo))).toHaveProperty('e');
    expect(lecturas()).toBe(0);
  });

  it('(a3) con la clave y el precio viejo sigue esperando', async () => {
    const previo = await leer(lista([crudo({ precio_unitario: '1000' })]));
    red([() => lista([crudo({ precio_unitario: '1000' })]), () => lista([crudo()])]);
    const r = (await terminar(guardarItem('f-1', ITEM, previo))) as { v: { items: { precioUnitario: string }[] } };
    expect(r.v.items[0]!.precioUnitario).toBe('2500');
    expect(lecturas()).toBe(2);
  });

  it('(a3b) el mismo número escrito de otra forma es el mismo ítem', async () => {
    const previo = await leer(lista([]));
    red([() => lista([crudo({ precio_unitario: '1E-7' })])]);
    const item = { ...ITEM, precioUnitario: '0.0000001' };
    expect((await terminar(guardarItem('f-1', item, previo))) as { v: unknown }).not.toEqual({ v: null });
    expect(lecturas()).toBe(1);
  });

  it('(a4) sin clave quita por posición; con clave usa la ruta por clave', async () => {
    const previo = await leer(lista([crudo({ clave: null }), crudo({ clave: null })]));
    red([() => lista([crudo({ clave: null })])]);
    expect(await terminar(quitarItemYLeer('f-1', previo.items[1]!, 1, previo))).toHaveProperty('v.items');
    expect(peticiones[0]!.metodo).toBe('DELETE');
    expect(peticiones[0]!.path).toMatch(/\/afip\/facturas\/f-1\/items\/1$/);

    const conClave = await leer(lista([crudo()]));
    red([() => lista([])]);
    expect(await terminar(quitarItemYLeer('f-1', conClave.items[0]!, 0, conClave))).toHaveProperty('v.items');
    expect(peticiones[0]!.path).toMatch(/\/afip\/facturas\/f-1\/items\/clave\/c-1$/);
  });

  it('(a5) no aparece nunca → `null`', async () => {
    const previo = await leer(lista([]));
    red([() => lista([])]);
    expect(await terminar(guardarItem('f-1', ITEM, previo))).toEqual({ v: null });
  });

  it.each(['emitiendo', 'cancelada'])('(a6) la factura está %s → ese estado, con una lectura', async (estado) => {
    const previo = await leer(lista([]));
    red([() => lista([], estado)]);
    expect(await terminar(guardarItem('f-1', ITEM, previo))).toHaveProperty('v.estado', estado);
    expect(lecturas()).toBe(1);
  });

  it('(a7) servidor sin claves → espera a que cambie', async () => {
    const previo = await leer(lista([]));
    red([() => lista([]), () => lista([crudo({ clave: null })])]);
    expect(await terminar(guardarItem('f-1', ITEM, previo))).toHaveProperty('v.items.0.descripcion', 'Cable');
    expect(lecturas()).toBe(2);
  });

  it('(a8) la sesión cambia durante la lectura → sale', async () => {
    const previo = await leer(lista([]));
    red([
      () => {
        marca = 'b';
        return lista([]);
      },
    ]);
    const r = (await terminar(guardarItem('f-1', ITEM, previo))) as { e?: Error };
    expect(r.e?.name).toBe('SesionCambiadaError');
  });

  it('(a9) el pedido lleva la clave y no manda un código vacío', async () => {
    const previo = await leer(lista([]));
    red([() => lista([crudo()])]);
    await terminar(guardarItem('f-1', ITEM, previo));
    expect(JSON.stringify(peticiones[0])).toContain('c-1');
    expect(JSON.stringify(peticiones[0])).not.toContain('codigo');
  });

  it('itemEnLaLista compara clave, descripción e importes', async () => {
    const estado = await leer(lista([crudo()]));
    expect(itemEnLaLista(estado, ITEM)).toBe(true);
    expect(itemEnLaLista(estado, { ...ITEM, clave: 'c-2' })).toBe(false);
    expect(itemEnLaLista(estado, { ...ITEM, descripcion: 'Otra' })).toBe(false);
    expect(itemEnLaLista(estado, { ...ITEM, cantidad: '2' })).toBe(false);
  });
});

describe('avisosDelPaso: por qué no avanza', () => {
  const f = (codigo: string, campo: string, mensaje = codigo) => ({ codigo, campo, mensaje });
  const con = (over: Partial<EstadoFacturaResp>) =>
    ({ estado: 'items_ok', faltantes: [], motivo: null, motivoCodigo: null, ...over }) as EstadoFacturaResp;

  it('lo que todavía no se cargó no es un aviso', () => {
    const e = con({ faltantes: [f('datos_venta_ausentes', 'datos_venta'), f('sin_items', 'items'), f('receptor_ausente', 'receptor')] });
    for (const paso of ['datos_venta', 'items', 'cliente'] as const) expect(avisosDelPaso(e, paso)).toEqual([]);
  });

  it('cada faltante va a su paso, sin repetir, y el ítem dice cuál es', () => {
    const e = con({
      faltantes: [
        f('fecha_fuera_de_rango', 'fecha', 'a'),
        f('fecha_servicio_faltante', 'fecha_servicio_desde', 's'),
        f('fecha_servicio_faltante', 'fecha_vto_pago', 's'),
        f('condicion_venta_vacia', 'condicion_venta', 'b'),
        f('item_precio_invalido', 'items[1].precio_unitario', 'p'),
        f('supera_tope_sin_identificar', 'receptor.nro_doc', 't'),
        f('condicion_iva_sospechosa', 'receptor.condicion_iva', 'i'),
        f('condicion_iva_no_soportada', 'condicion_iva', 'perfil'),
      ],
    });
    expect(avisosDelPaso(e, 'datos_venta')).toEqual(['a', 's', 'b']);
    expect(avisosDelPaso(e, 'items')).toEqual(['Ítem 2: p']);
    expect(avisosDelPaso(e, 'cliente')).toEqual(['t', 'i']);
  });

  it('perfil incompleto: sólo en `cliente_ok` y sin nada del cliente', () => {
    const faltantes = [f('cuit_invalido', 'cuit', 'El CUIT no es válido')];
    expect(avisosDelPaso(con({ estado: 'cliente_ok', faltantes }), 'cliente')).toEqual([
      'El CUIT no es válido',
      'Después de completarlo, empezá la factura de nuevo.',
    ]);
    expect(avisosDelPaso(con({ estado: 'items_ok', faltantes }), 'cliente')).toEqual([]);
  });

  it('los avisos van antes que `motivo`; `motivo` sólo si es del paso', () => {
    const viejo = { motivo: 'viejo', motivoCodigo: 'cliente_invalido' };
    expect(avisosDelPaso(con({ ...viejo, faltantes: [f('x', 'receptor.nro_doc', 'nuevo')] }), 'cliente')).toEqual(['nuevo']);
    expect(avisosDelPaso(con(viejo), 'cliente')).toEqual(['viejo']);
    expect(avisosDelPaso(con(viejo), 'datos_venta')).toEqual([]);
    expect(avisosDelPaso(con(viejo), 'items')).toEqual([]);
  });

  it('formulario: mandando no muestra nada; la falla gana; sin eco y sin avisos lo dice', () => {
    const e = con({ faltantes: [f('x', 'receptor.nro_doc', 'aviso')] });
    const envio = { enviando: false, fallo: null, sinEco: true };
    expect(avisosDelFormulario(e, 'cliente', { ...envio, enviando: true })).toEqual([]);
    expect(avisosDelFormulario(e, 'cliente', { ...envio, fallo: 'sin red' })).toEqual(['sin red']);
    expect(avisosDelFormulario(e, 'cliente', envio)).toEqual(['aviso']);
    expect(avisosDelFormulario(con({}), 'cliente', envio)).toEqual(['Todavía no vemos el cambio. Probá de nuevo.']);
  });

  it('dice todo lo que falta, y nada si no falta nada', () => {
    expect(textoDeLoQueFalta([['fecha', false], ['condición de venta', true]])).toBe('Falta completar: fecha.');
    expect(textoDeLoQueFalta([['fecha', false], ['x', true], ['condición de venta', false], ['vencimiento', false]])).toBe(
      'Falta completar: fecha, condición de venta y vencimiento.',
    );
    expect(textoDeLoQueFalta([['fecha', true]])).toBeNull();
  });

  it('texto de la falla al guardar', () => {
    expect(textoDeFalloAlGuardar(new TypeError('sin red'))).toBe('No pudimos confirmar si se guardó. Probá de nuevo.');
    expect(textoDeFalloAlGuardar(new ApiError(404, 'x', 'No existe esa factura.'))).toBe('No existe esa factura.');
    expect(textoDeFalloAlGuardar(new ApiError(400, 'x'))).toBe('No pudimos guardar los datos. Probá de nuevo.');
    expect(textoDeFalloAlGuardar(Object.assign(new Error(), { name: 'SesionCambiadaError' }))).toBeNull();
  });

  it('mismosDatos: `null` del servidor y `\'\'` valen lo mismo', () => {
    expect(mismosDatos({ fecha: '2026-11-05', fechaVtoPago: null }, { fecha: '2026-11-05' })).toBe(true);
    expect(mismosDatos({ fecha: '2026-11-06' }, { fecha: '2026-11-05' })).toBe(false);
    expect(mismosDatos({ fecha: '2026-11-05' }, null)).toBe(false);
  });

  it('mismoReceptor: lo que el servidor rellena es lo mismo que mandarlo vacío', () => {
    const vacio = { condicionIva: 5, tipoDoc: 99, nroDoc: '', nombre: '', domicilio: '' };
    const guardado = { condicionIva: 5, tipoDoc: 99, nroDoc: '0', nombre: 'Consumidor Final', domicilio: '-' };
    expect(mismoReceptor(vacio, guardado)).toBe(true);
    expect(mismoReceptor({ ...vacio, nombre: 'Ana' }, guardado)).toBe(false);
    expect(mismoReceptor(vacio, null)).toBe(false);
  });
});

describe('crearTurno — quién puede anotar lo leído (E1.173)', () => {
  it('no lee mientras se confirma, y vuelve a leer después', async () => {
    const turno = crearTurno();
    let soltar!: () => void;
    const confirmando = turno.confirmar(() => new Promise<void>((listo) => (soltar = listo)));
    expect(turno.leer()).toBeNull();
    // Un segundo `confirmar` que no hace nada no da por terminado el primero.
    await turno.confirmar(async () => undefined);
    expect(turno.leer()).toBeNull();
    soltar();
    await confirmando;
    expect(turno.leer()).not.toBeNull();
  });

  it('descarta lo que se pidió antes de confirmar', async () => {
    const turno = crearTurno();
    const vieja = turno.leer()!;
    await turno.confirmar(async () => undefined);
    expect(vieja()).toBe(false);
    expect(turno.leer()!()).toBe(true);
  });

  it('descarta lo que llega fuera de orden', () => {
    const turno = crearTurno();
    const primera = turno.leer()!;
    const segunda = turno.leer()!;
    expect(segunda()).toBe(true);
    expect(primera()).toBe(false);
  });

  it('se suelta aunque la confirmación falle', async () => {
    const turno = crearTurno();
    await expect(turno.confirmar(() => Promise.reject(new Error('sin red')))).rejects.toThrow('sin red');
    expect(turno.leer()).not.toBeNull();
  });
});

// E1.177 · las formas del acuerdo del alta, con y sin los campos nuevos.
describe('afip.ts — alta en ARCA con punto de venta y comprobación (E1.177)', () => {
  let peticiones: PeticionHttp[];
  let responder: () => RespuestaHttp;

  beforeEach(() => {
    peticiones = [];
    responder = () => respuesta(200, {});
    configurarApi({
      http: {
        async enviar(p) {
          peticiones.push(p);
          return responder();
        },
      },
      tokens: crearTokensFake(),
    });
  });

  const onboarding = { paso: 'fallido', motivo: 'm', ws_autorizados: [], terminado: true, ok: false };
  const estado = { conectado: true, ws_autorizados: [], perfil_completo: true, puede_facturar: false };

  async function leerEstado(cuerpo: Record<string, unknown>) {
    responder = () => respuesta(200, { ...estado, ...cuerpo });
    const r = await estadoAfip('20111111112');
    if (r.status !== 'ok') throw new Error('no disponible');
    return r;
  }

  it('lee accion, punto de venta y ambiente del avance', async () => {
    const r = await leerEstado({
      punto_venta: 3,
      onboarding: { ...onboarding, accion: 'comprobar', punto_venta: 3, ambiente: 'prod' },
    });
    expect(r.puntoVenta).toBe(3);
    expect(r.onboarding).toMatchObject({ accion: 'comprobar', puntoVenta: 3, ambiente: 'prod' });
  });

  it('servidor anterior: sin la clave `punto_venta` queda `undefined`, y `accion` queda `null`', async () => {
    const r = await leerEstado({ onboarding });
    expect(r.puntoVenta).toBeUndefined();
    expect(r.onboarding?.accion).toBeNull();
  });

  it('servidor nuevo sin número: `null`, que no es lo mismo que ausente; una acción desconocida es `null`', async () => {
    const r = await leerEstado({ punto_venta: null, onboarding: { ...onboarding, accion: 'otra' } });
    expect(r.puntoVenta).toBeNull();
    expect(r.onboarding?.accion).toBeNull();
  });

  it('perfil con `punto_venta: null`', async () => {
    responder = () => respuesta(200, { perfil: { cuit: '20111111112', punto_venta: null } });
    const r = await leerPerfil('20111111112');
    expect(r.status === 'ok' && r.perfil?.puntoVenta).toBeNull();
  });

  it('guardarPerfil sin punto de venta no manda la clave', async () => {
    await guardarPerfil({
      cuit: '20111111112', razonSocial: 'r', domicilioComercial: 'd', condicionIva: 'monotributo',
      ingresosBrutos: '1', inicioActividades: '2020-01-01',
    });
    expect('punto_venta' in (peticiones[0]!.cuerpoJson as Record<string, unknown>)).toBe(false);
  });

  it('comprobarArca manda sólo CUIT y ambiente', async () => {
    responder = () => respuesta(200, { ok: true, workflow_id: 'w', mensaje: 'comprobando' });
    expect(await comprobarArca({ cuit: '20111111112', ambiente: 'prod' })).toEqual({
      status: 'ok', ok: true, workflowId: 'w', mensaje: 'comprobando',
    });
    expect(peticiones[0]!.path).toBe('/afip/comprobar');
    expect(peticiones[0]!.cuerpoJson).toEqual({ cuit: '20111111112', ambiente: 'prod' });
  });

  it.each([
    ['sin_certificado_afip', 'Todavía no vinculaste tu cuenta de ARCA.'],
    ['sin_punto_de_venta', 'Falta el número de punto de venta.'],
  ])('409 %s de comprobar llega con el mensaje del servidor', async (codigo, mensaje) => {
    responder = () => respuesta(409, { detail: { codigo, mensaje } });
    const err = (await comprobarArca({ cuit: '20111111112', ambiente: 'prod' }).catch((e: unknown) => e)) as ErrorValidacionFiscal;
    expect(err).toBeInstanceOf(ErrorValidacionFiscal);
    expect(err.faltantes).toEqual([{ codigo, campo: '', mensaje }]);
  });

  it('409 sin_perfil_fiscal de conectar llega con el mensaje del servidor', async () => {
    responder = () => respuesta(409, { detail: { codigo: 'sin_perfil_fiscal', mensaje: 'Primero guardá tus datos fiscales.' } });
    const err = (await conectarArca({ cuit: '20111111112', usuario: '20111111112', claveFiscal: 'x' }).catch(
      (e: unknown) => e,
    )) as ErrorValidacionFiscal;
    expect(err.faltantes[0]?.mensaje).toBe('Primero guardá tus datos fiscales.');
  });
});

describe('el ambiente que se mostró (E1.181)', () => {
  function montar(ambiente: unknown) {
    const s = servidorRepetida();
    s.freno = null;
    Object.assign(s.estado, { ambiente });
    configurarApi({ http: s.http, tokens: tokensDePrueba });
    return s;
  }

  it.each([['dev', 'dev'], ['prod', 'prod'], ['test', null], ['', null], [undefined, null], [null, null]])(
    'normaliza %j a %j',
    async (crudo, esperado) => {
      montar(crudo);
      expect((await estadoFactura('f-1')).ambiente).toBe(esperado);
    },
  );

  it('cambia la firma del estado', async () => {
    const s = montar('dev');
    const antes = await estadoFactura('f-1');
    Object.assign(s.estado, { ambiente: 'prod' });
    expect(firmaDeEstado(await estadoFactura('f-1'))).not.toBe(firmaDeEstado(antes));
  });

  it.each([['dev', 'prod'], ['prod', 'dev'], [null, 'prod'], ['dev', null]])(
    'mostraba %s y es %s: no hay ningún pedido de confirmar',
    async (mostrado, actual) => {
      const s = montar(mostrado);
      const vista = await estadoFactura('f-1');
      Object.assign(s.estado, { ambiente: actual });
      const res = await confirmarConTokenFresco('f-1', vista);
      expect(res).toMatchObject({ emitida: false, otroAmbiente: true, motivo: MOTIVO_OTRO_AMBIENTE });
      expect(res.estado?.ambiente ?? null).toBe(actual);
      expect(s.confirmados).toEqual([]);
    },
  );

  it.each(['dev', 'prod', undefined])('la pantalla no dijo ningún ambiente (%s en el servidor): no manda nada', async (actual) => {
    const s = montar(actual);
    const { ambiente: _sinDecir, ...vista } = await estadoFactura('f-1');
    expect(await confirmarConTokenFresco('f-1', vista)).toMatchObject({ emitida: false, otroAmbiente: true });
    expect(s.confirmados).toEqual([]);
  });

  it('ya tomada desde otro lado: dice emitida aunque el ambiente difiera', async () => {
    const s = montar('dev');
    const vista = await estadoFactura('f-1');
    Object.assign(s.estado, { ambiente: 'prod', estado: 'emitiendo', token_confirmacion: null });
    const res = await confirmarConTokenFresco('f-1', vista);
    expect(res.emitida).toBe(true);
    expect(res.otroAmbiente).toBeUndefined();
    expect(s.confirmados).toEqual([]);
  });
});

describe('pendientes de emitir (E1.182)', () => {
  const contestar = (status: number, body: unknown) => {
    const http: HttpPort = { enviar: async () => ({ ok: status < 300, status, json: async () => body }) };
    configurarApi({ http, tokens: tokensDePrueba });
  };

  it('(k) normaliza lo que falta y no inventa un total', async () => {
    contestar(200, { facturas: [{ factura_id: 'a', situacion: 'otra', cliente: null, total: null }] });
    await expect(facturasPendientes()).resolves.toEqual({
      status: 'ok',
      sinLeer: 0,
      hayMas: false,
      facturas: [{ facturaId: 'a', situacion: 'otra', cliente: null, total: null, aviso: null, vence: null }],
    });
  });

  it('(k) 404 es «no está»; 503 es un error, no una lista vacía', async () => {
    contestar(404, {});
    await expect(facturasPendientes()).resolves.toEqual({ status: 'no_disponible' });
    contestar(503, {});
    await expect(facturasPendientes()).rejects.toBeInstanceOf(ApiError);
  });

  it('(k) el plazo se dice con el día y la hora de Argentina, también de noche', () => {
    // Martes 5/1 en UTC: en Argentina todavía es lunes 4.
    expect(textoDePlazo('2027-01-05T01:30:00+00:00')).toBe('el lunes 4/1 a las 22:30');
    expect(textoDePlazo('2027-01-04T03:05:00Z')).toBe('el lunes 4/1 a las 0:05');
    expect(textoDePlazo('mañana')).toBe('');
  });

  it('(k) una fecha que no se entiende no dice plazo', () => {
    const [fila] = filasDePendientes([
      { facturaId: 'a', situacion: 'sin_terminar', cliente: null, total: '0.00', aviso: null, vence: 'x' },
    ]);
    expect(fila).toMatchObject({ renglones: ['Sin terminar.'], total: '0.00', boton: 'Seguir' });
  });
});
