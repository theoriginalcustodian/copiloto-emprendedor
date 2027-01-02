/**
 * Servidor simulado del contrato E1.118 (factura repetida) para las pruebas de core, app y web.
 * Sólo lo usan los tests: no se exporta en el índice.
 */
import type { HttpPort, PeticionHttp, RespuestaHttp } from './http';

/** `ya`: la lectura posterior a confirmar ya viene frenada. `despues`: primero se ve «emitiendo». */
export type Freno = 'ya' | 'despues';

export const MOTIVO_SERVIDOR = 'Ya emitiste una factura igual hace un rato (N° 45). ¿Es otra venta?';
export const REPETIDA = { id: 123, punto_venta: 1, nro: 45, emitida_at: '2026-12-27T13:05:00+00:00', token: 'tok-2' };

const respuesta = (status: number, body: unknown): RespuestaHttp => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

export function servidorRepetida() {
  const borrador = {
    estado: 'esperando_confirmacion',
    faltantes: [],
    items: [{ clave: 'c-1', descripcion: 'Service de aire', cantidad: '1', precio_unitario: '50000', subtotal: '50000.00' }],
    total: '50000',
    token_confirmacion: 'tok-1' as string | null,
    resultado: null as unknown,
    pdf: null as unknown,
    receptor: { condicion_iva: 5, tipo_doc: 80, nro_doc: '20304050607', nombre: 'Juan Pérez', domicilio: '-' },
    datos_venta: { fecha: '2026-11-02', concepto: 1, condicion_venta: 'contado' },
    motivo: null as string | null,
    motivo_codigo: null as string | null,
    repetida: null as typeof REPETIDA | null | undefined,
    terminado: false,
  };
  const s = {
    estado: borrador,
    freno: 'ya' as Freno | null,
    /** El próximo confirmar llega al servidor y la respuesta se pierde; la relectura también. */
    cortar: false,
    lecturasRotas: 0,
    /** Tokens que llegaron a `/confirmar`. */
    confirmados: [] as string[],
    cancelados: 0,
    emitidas: 0,
    /** Editar el borrador y volver: el servidor borra la pregunta y da un token nuevo. */
    editar() {
      Object.assign(s.estado, { token_confirmacion: 'tok-3', motivo: null, motivo_codigo: null, repetida: null });
    },
    frenar() {
      Object.assign(s.estado, {
        estado: 'esperando_confirmacion',
        token_confirmacion: null,
        motivo: MOTIVO_SERVIDOR,
        motivo_codigo: 'factura_repetida',
        repetida: REPETIDA,
      });
    },
    http: { enviar } as HttpPort,
  };
  let pendienteDeFrenar = false;

  function emitir() {
    s.emitidas += 1;
    Object.assign(s.estado, {
      estado: 'entregada',
      token_confirmacion: null,
      motivo: null,
      motivo_codigo: null,
      repetida: null,
      terminado: true,
      resultado: { ok: true, duplicado: false, cae: '74123456789012', cae_vto: '2027-01-06', nro: 46, tipo_cbte: 11, punto_venta: 1 },
    });
  }

  async function enviar(p: PeticionHttp): Promise<RespuestaHttp> {
    if (p.path === '/afip/estado' || p.path.startsWith('/afip/estado?')) {
      return respuesta(200, { cuit: '20111111112', conectado: true, ws_autorizados: ['wsfe'], perfil_completo: true, puede_facturar: true, ambiente: 'dev', onboarding: null });
    }
    if (p.path === '/afip/facturas/pendientes') return respuesta(200, { facturas: [], sin_leer: 0, hay_mas: false });
    if (p.path.endsWith('/confirmar')) {
      const { token } = p.cuerpoJson as { token: string };
      s.confirmados.push(token);
      if (token !== (s.estado.repetida?.token ?? s.estado.token_confirmacion)) {
        return respuesta(409, { detail: { codigo: 'confirmacion_no_tomada', motivo_codigo: 'token_desactualizado', mensaje: 'Los datos cambiaron.' } });
      }
      if (s.freno !== null && s.estado.repetida == null) {
        if (s.freno === 'ya') s.frenar();
        else {
          Object.assign(s.estado, { estado: 'emitiendo', token_confirmacion: null });
          pendienteDeFrenar = true;
        }
      } else {
        emitir();
      }
      if (s.cortar) {
        s.cortar = false;
        s.lecturasRotas = 1;
        throw new Error('se cortó la red');
      }
      return respuesta(200, { ok: true, aceptado: true });
    }
    if (p.path.endsWith('/cancelar')) {
      s.cancelados += 1;
      Object.assign(s.estado, { estado: 'cancelada', token_confirmacion: null, repetida: null, motivo: null, motivo_codigo: null, terminado: true });
      return respuesta(200, { ok: true });
    }
    if (/^\/afip\/facturas\/[^/]+$/.test(p.path) && p.metodo === 'GET') {
      if (s.lecturasRotas > 0) {
        s.lecturasRotas -= 1;
        throw new Error('se cortó la red');
      }
      const foto = JSON.parse(JSON.stringify(s.estado)) as unknown;
      // La lectura que ve «emitiendo» es una sola: el freno llega justo después.
      if (pendienteDeFrenar) {
        pendienteDeFrenar = false;
        s.frenar();
      }
      return respuesta(200, foto);
    }
    return respuesta(404, {});
  }

  return s;
}

export const tokensDePrueba = {
  leerToken: async () => 'jwt',
  guardarToken: async () => {},
  leerRefresh: async () => null,
  guardarRefresh: async () => {},
  limpiar: async () => {},
};
