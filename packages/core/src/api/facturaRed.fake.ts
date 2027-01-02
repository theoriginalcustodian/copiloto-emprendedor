/**
 * Servidor y red simulados para las pruebas de pantalla de «la factura no salió» (E1.173): el token cambia
 * como en el workflow (contenido + repetida + intentos) y cada pedido se puede perder, demorar o entregar tarde.
 * Sólo lo usan los tests: no se exporta en el índice.
 */
import type { HttpPort, PeticionHttp, RespuestaHttp } from './http';

export const AVISO_RED = 'No pudimos comunicarnos con ARCA y no se emitió nada. Puede tardar horas en volver: probá más tarde.';
const MOTIVO = 'Ya emitiste una factura igual hace un rato (N° 45). ¿Es otra venta?';

export type Plan = { ida?: number; vuelta?: number; pierdeIda?: boolean; pierdeVuelta?: boolean; cuerpoColgado?: boolean };
type Final = { tipo: 'sale' | 'corte' | 'repetida' | 'otraRepetida'; d: number };
export type Pedido = 'get' | 'confirmar' | 'cancelar' | 'editar';

const dormir = (ms: number) => new Promise<void>((listo) => setTimeout(listo, ms));
const cortado = () => Object.assign(new Error('abort'), { name: 'AbortError' });
const respuesta = (status: number, body: unknown): RespuestaHttp => ({ ok: status < 300, status, json: async () => body });
const repetidaNro = (id: number) => ({ id, punto_venta: 1, nro: 45, emitida_at: '2026-12-27T13:05:00+00:00' });

export function crearMundo() {
  const w = {
    estado: 'esperando_confirmacion', n: 0, aviso: null as string | null, repetida: null as ReturnType<typeof repetidaNro> | null,
    version: 1, emitidas: 0, aceptados: 0, posts: [] as string[], vivos: [] as string[], motivo: null as string | null,
    concepto: 1, editaToken: true, enCurso: false, cuenta: { get: 0, confirmar: 0, cancelar: 0, editar: 0 },
    red: ((_t: Pedido, _i: number): Plan => ({})) as (t: Pedido, i: number) => Plan,
    final: ((_i: number): Final => ({ tipo: 'sale', d: 50 })) as (i: number) => Final,
    token: (): string => `v${w.version}${w.repetida ? `-r${w.repetida.id}` : ''}-i${w.n}`,
    salio: (): boolean => w.estado === 'entregada',
    /** ¿Hay un «confirmar» mandado que todavía puede emitir, o ya emitiendo? */
    vivo: (): boolean => w.estado === 'emitiendo' || w.salio() || w.vivos.some((t) => w.estado === 'esperando_confirmacion' && t === w.token()),
    /** La confirmación llega al workflow. Devuelve el motivo si no la toma. */
    tomar(token: string): string | null {
      if (w.estado === 'emitiendo' || w.salio()) return null;
      if (w.estado !== 'esperando_confirmacion' || token !== w.token()) return 'token_desactualizado';
      w.estado = 'emitiendo';
      w.aviso = null;
      w.motivo = null;
      w.aceptados += 1;
      const final = w.final(w.aceptados);
      const aceptada = w.repetida;
      setTimeout(() => {
        if (final.tipo === 'sale') {
          w.emitidas += 1;
          w.estado = 'entregada';
          w.repetida = null;
          return;
        }
        w.estado = 'esperando_confirmacion';
        if (final.tipo === 'otraRepetida' || (final.tipo === 'repetida' && !aceptada)) {
          w.repetida = repetidaNro(final.tipo === 'otraRepetida' ? 456 : 123);
          w.motivo = MOTIVO;
          return;
        }
        w.n += 1;
        w.aviso = AVISO_RED;
        if (w.repetida) w.motivo = MOTIVO;
      }, final.d);
      return null;
    },
    foto() {
      const espera = w.estado === 'esperando_confirmacion';
      return {
        estado: w.estado,
        faltantes: [],
        items: [{ clave: 'c-1', descripcion: 'Service de aire', cantidad: '1', precio_unitario: '50000', subtotal: '50000.00' }],
        total: '50000',
        token_confirmacion: espera && !w.repetida ? w.token() : null,
        resultado: w.salio() ? { ok: true, duplicado: false, cae: '74123456789012', cae_vto: '2027-01-06', nro: 46, tipo_cbte: 11, punto_venta: 1 } : null,
        pdf: null,
        receptor: { condicion_iva: 5, tipo_doc: 80, nro_doc: '20304050607', nombre: 'Juan Pérez', domicilio: '-' },
        datos_venta: { fecha: '2026-11-02', concepto: w.concepto, condicion_venta: 'contado' },
        motivo: w.motivo,
        motivo_codigo: w.motivo ? 'factura_repetida' : null,
        repetida: w.repetida && espera ? { ...w.repetida, token: w.token() } : null,
        terminado: w.salio() || w.estado === 'cancelada',
        intentos_sin_salir: w.n,
        aviso_no_salio: w.aviso,
      };
    },
    http: {
      async enviar(p: PeticionHttp): Promise<RespuestaHttp> {
        if (p.path.startsWith('/afip/estado')) {
          return respuesta(200, { cuit: '20111111112', conectado: true, ws_autorizados: ['wsfe'], perfil_completo: true, puede_facturar: true, ambiente: 'dev', onboarding: null });
        }
        if (!p.path.startsWith('/afip/facturas/')) return respuesta(404, {});
        if (p.path === '/afip/facturas/pendientes') return respuesta(200, { facturas: [], sin_leer: 0, hay_mas: false });
        const tipo: Pedido = p.path.endsWith('/confirmar') ? 'confirmar' : p.path.endsWith('/cancelar') ? 'cancelar' : p.metodo === 'GET' ? 'get' : 'editar';
        w.cuenta[tipo] += 1;
        const plan = w.red(tipo, w.cuenta[tipo]);
        const cuerpo = (p.cuerpoJson ?? {}) as { token?: string; concepto?: number };
        const token = cuerpo.token ?? '';
        if (tipo === 'confirmar') {
          w.posts.push(token);
          w.vivos.push(token);
        }
        const pedido = (async () => {
          await dormir(plan.ida ?? 10);
          if (plan.pierdeIda) {
            if (tipo === 'confirmar') w.vivos.splice(w.vivos.indexOf(token), 1);
            throw new Error('no llegó');
          }
          let res: RespuestaHttp;
          if (tipo === 'confirmar') {
            const mal = w.enCurso && w.estado === 'emitiendo' ? 'en_curso' : w.tomar(token);
            w.vivos.splice(w.vivos.indexOf(token), 1);
            res = mal
              ? respuesta(409, { detail: { codigo: 'confirmacion_no_tomada', motivo_codigo: mal, mensaje: 'Los datos cambiaron.' } })
              : respuesta(200, { ok: true, aceptado: true });
          } else if (tipo === 'get') {
            res = respuesta(200, w.foto());
          } else {
            if (w.estado !== 'emitiendo' && !w.salio()) {
              if (tipo === 'cancelar') w.estado = 'cancelada';
              else {
                if (w.editaToken) w.version += 1;
                w.concepto = cuerpo.concepto ?? w.concepto;
                w.estado = 'esperando_confirmacion';
              }
              w.repetida = null;
              w.motivo = null;
            }
            res = respuesta(200, { ok: true });
          }
          await dormir(plan.vuelta ?? 10);
          if (plan.pierdeVuelta) throw new Error('se perdió la respuesta');
          return plan.cuerpoColgado ? { ...res, json: async () => { await dormir(20000); throw cortado(); } } : res;
        })();
        pedido.catch(() => undefined);
        // El cliente corta a los 20 s, como el adaptador; el pedido sigue su camino.
        return Promise.race([pedido, dormir(20000).then((): never => { throw cortado(); })]);
      },
    } as HttpPort,
  };
  return w;
}

export type Mundo = ReturnType<typeof crearMundo>;

/** Lo que cada prueba de pantalla sabe hacer con la suya. */
export interface Pantalla {
  usar(w: Mundo): void;
  montar(): Promise<void>;
  desmontar(): Promise<void>;
  pasar(ms: number): Promise<void>;
  tocar(): Promise<void>;
  editar?: () => Promise<void>;
  /** Sólo los asistentes: empezar otra factura, y escribir en el paso de cliente y leer lo escrito. */
  otraFactura?: () => Promise<void>;
  escribirCliente?: (texto: string) => Promise<void>;
  clienteEscrito?: () => string;
  /** ¿Se está preguntando por la factura repetida? */
  preguntando?: () => boolean;
  enDuda(): boolean;
  ve(): { aviso: boolean; emitiendo: boolean; emitida: boolean; boton: boolean };
}

type Armar = (nombre: string, prueba: () => Promise<void>) => void;
type Esperar = (valor: unknown) => { toBe(v: unknown): void; toEqual(v: unknown): void };

export function casosDeRed(p: Pantalla, it: Armar, expect: Esperar) {
  const largo = async (ms: number) => {
    for (let i = 0; i < ms; i += 1000) await p.pasar(1000);
  };
  /** El final tiene que decir la verdad: emitida si salió; si no, se puede volver a tocar. */
  const bien = (w: Mundo) => {
    const v = p.ve();
    expect(w.emitidas <= 1).toBe(true);
    if (w.salio()) expect([v.emitida, v.aviso, p.enDuda()]).toEqual([true, false, false]);
    else expect([v.emitida, v.emitiendo, v.boton, p.enDuda(), v.aviso]).toEqual([false, false, true, false, w.n > 0]);
  };
  const empezar = async (red: Record<string, Plan>, finales: Final[]) => {
    const w = crearMundo();
    w.final = (i) => finales[i - 1] ?? { tipo: 'sale', d: 50 };
    p.usar(w);
    await p.montar();
    const yaLeidas = w.cuenta.get;
    w.red = (t, i) => red[`${t}${t === 'get' ? i - yaLeidas : i}`] ?? {};
    return w;
  };
  const caso = (nombre: string, prueba: () => Promise<void>) =>
    it(nombre, async () => {
      try {
        await prueba();
      } finally {
        await p.desmontar();
      }
    });
  /** La primera lectura posterior a la confirmación número `n`, perdida. */
  const perderRelectura = (w: Mundo, n: number) => {
    const red = w.red;
    let perdida = false;
    w.red = (t, i) => {
      if (t === 'get' && w.aceptados === n && !perdida) {
        perdida = true;
        return { pierdeIda: true };
      }
      return red(t, i);
    };
  };

  for (const tipo of ['sale', 'corte'] as const) {
    caso(`(m) confirmar llega a los 30 s, un toque, ${tipo}`, async () => {
      const w = await empezar({ confirmar1: { ida: 30000 } }, [{ tipo, d: 3000 }]);
      await p.tocar();
      await largo(24000);
      expect(p.enDuda()).toBe(true);
      await largo(40000);
      bien(w);
    });
    caso(`(m) llega tarde y hay un segundo toque en duda, ${tipo}`, async () => {
      const w = await empezar({ confirmar1: { ida: 30000 } }, [{ tipo, d: 9000 }]);
      await p.tocar();
      await largo(25000);
      await p.tocar();
      await largo(60000);
      bien(w);
    });
    caso(`(m) un reintento que llega tarde no dice «no se emitió» mientras puede salir, ${tipo}`, async () => {
      const w = await empezar({ confirmar2: { ida: 30000 } }, [{ tipo: 'corte', d: 300 }, { tipo, d: 3000 }]);
      await p.tocar();
      await largo(8000);
      expect(p.ve().aviso).toBe(true);
      await p.tocar();
      for (let i = 0; i < 33; i += 1) {
        await p.pasar(1000);
        if (w.vivo()) expect(p.ve().aviso).toBe(false);
      }
      await largo(30000);
      bien(w);
    });
    caso(`(n) en duda, el primero se cortó y el segundo sale con la relectura perdida, ${tipo}`, async () => {
      const w = await empezar({ confirmar1: { ida: 1000, pierdeVuelta: true }, confirmar2: { ida: 9000 } }, [{ tipo: 'corte', d: 100 }, { tipo, d: 200 }]);
      perderRelectura(w, 1);
      perderRelectura(w, 2);
      await p.tocar();
      await p.pasar(1500);
      await p.tocar();
      await largo(60000);
      if (w.posts.length < 2 && p.ve().boton) {
        await p.tocar();
        await largo(30000);
      }
      bien(w);
    });
  }

  caso('(ñ) la relectura queda colgada en el cuerpo y la factura sale', async () => {
    const w = await empezar({}, [{ tipo: 'sale', d: 500 }]);
    let colgada = false;
    w.red = (t) => {
      if (t === 'get' && w.aceptados === 1 && !colgada) {
        colgada = true;
        return { cuerpoColgado: true };
      }
      return {};
    };
    await p.tocar();
    await largo(120000);
    bien(w);
  });

  caso('(p) se sale con un reintento en vuelo y se vuelve a entrar', async () => {
    const w = await empezar({ confirmar2: { ida: 30000 } }, [{ tipo: 'corte', d: 300 }, { tipo: 'sale', d: 300 }]);
    await p.tocar();
    await largo(8000);
    await p.tocar();
    await p.pasar(3000);
    await p.desmontar();
    await p.montar();
    await largo(60000);
    bien(w);
  });

  caso('(p) con el aviso a la vista se confirma desde otro lado', async () => {
    const w = await empezar({}, [{ tipo: 'corte', d: 300 }]);
    await p.tocar();
    await largo(8000);
    w.tomar(w.token());
    await largo(30000);
    bien(w);
  });

  caso('(q) en duda con la repetida aceptada llega la pregunta nueva: la duda se va', async () => {
    const w = await empezar({ confirmar2: { pierdeVuelta: true } }, [{ tipo: 'repetida', d: 700 }, { tipo: 'otraRepetida', d: 7000 }]);
    await p.tocar();
    await largo(9000);
    perderRelectura(w, 2);
    await p.tocar();
    await p.pasar(1500);
    expect(p.enDuda()).toBe(true);
    await largo(20000);
    expect(w.repetida?.id).toBe(456);
    bien(w);
  });

  caso('(r) una lectura «emitiendo» del intento anterior llega después de mandar el segundo', async () => {
    const w = await empezar({ confirmar1: { pierdeVuelta: true }, confirmar2: { ida: 19000 } }, [{ tipo: 'corte', d: 5500 }]);
    perderRelectura(w, 1);
    await p.tocar();
    await p.pasar(500);
    // La primera lectura del sondeo sale antes del corte y tarda en llegar.
    const red = w.red;
    let demorada = false;
    w.red = (t, i) => {
      if (t === 'get' && !demorada) {
        demorada = true;
        return { vuelta: 15000 };
      }
      return red(t, i);
    };
    await largo(6000);
    // Con el segundo envío en vuelo no llega otra lectura: la vieja es la única que podría anotarse.
    const conDemora = w.red;
    w.red = (t, i) => (t === 'get' && w.posts.length === 2 && w.vivos.length > 0 ? { pierdeIda: true } : conDemora(t, i));
    await p.tocar();
    // La tarjeta de la app, si lo que lee cambió, avisa y espera otro toque.
    if (w.posts.length < 2) await p.tocar();
    for (let i = 0; i < 16; i += 1) {
      await p.pasar(1000);
      if (w.posts.length === 2 && w.vivos.length > 0) expect(p.ve().emitiendo).toBe(false);
    }
    expect(w.posts.length).toBe(2);
    await largo(60000);
    bien(w);
  });

  caso('(r) repetida aceptada, la relectura se pierde y la emisión tarda: no vuelve a preguntar', async () => {
    const w = await empezar({}, [{ tipo: 'repetida', d: 700 }, { tipo: 'sale', d: 7000 }]);
    await p.tocar();
    await largo(9000);
    perderRelectura(w, 2);
    await p.tocar();
    await p.pasar(1000);
    expect(p.ve().boton).toBe(false);
    await largo(20000);
    bien(w);
  });

  caso('(s) la confirmación falla antes de mandar: se vuelve a mirar', async () => {
    const w = await empezar({}, [{ tipo: 'corte', d: 300 }]);
    await p.tocar();
    await largo(8000);
    let perdida = false;
    w.red = (t) => {
      if (t === 'get' && !perdida) {
        perdida = true;
        return { pierdeIda: true };
      }
      return {};
    };
    await p.tocar();
    await largo(2000);
    expect(w.posts.length).toBe(1);
    w.tomar(w.token());
    await largo(30000);
    bien(w);
  });

  caso('(t) 409 con la relectura perdida y la factura emitida por otro pedido', async () => {
    const w = await empezar({ confirmar1: { ida: 2000 } }, [{ tipo: 'sale', d: 15000 }]);
    w.enCurso = true;
    await p.tocar();
    await p.pasar(500);
    w.tomar(w.token());
    perderRelectura(w, 1);
    await largo(5000);
    expect([p.ve().emitida, p.ve().aviso]).toEqual([false, false]);
    await largo(40000);
    bien(w);
  });

  if (p.editar) {
    const editar = p.editar;
    caso('(o) en duda, el corte se ve al editar: la duda termina', async () => {
      const w = await empezar({ confirmar1: { ida: 20, pierdeVuelta: true } }, [{ tipo: 'corte', d: 300 }]);
      perderRelectura(w, 1);
      await p.tocar();
      await p.pasar(1200);
      await editar();
      await largo(30000);
      expect(w.cuenta.editar).toBe(1);
      bien(w);
    });
  }

  if (p.editar && p.escribirCliente) {
    const editar = p.editar;
    caso('(q) en duda, ir a editar y volver: se sigue diciendo que no se sabe', async () => {
      const w = await empezar({ confirmar1: { pierdeIda: true } }, []);
      await p.tocar();
      await p.pasar(1200);
      expect(p.enDuda()).toBe(true);
      await editar();
      await p.pasar(2000);
      expect([p.enDuda(), p.ve().aviso]).toEqual([true, false]);
      expect(w.salio()).toBe(false);
    });
    caso('(r) la lectura de una edición llega después de que se tomó: no dice que no salió', async () => {
      const w = await empezar({ confirmar2: { ida: 24000 } }, [{ tipo: 'corte', d: 300 }, { tipo: 'sale', d: 20000 }]);
      await p.tocar();
      await largo(8000);
      await p.tocar();
      await largo(22000);
      w.editaToken = false;
      w.red = (t) => (t === 'get' && w.estado === 'esperando_confirmacion' ? { vuelta: 12000 } : {});
      await editar();
      await largo(70000);
      bien(w);
    });
  }

  if (p.editar && p.preguntando) {
    const editar = p.editar;
    const preguntando = p.preguntando;
    caso('(w) repetida tras el reintento, y una edición cruzada con un sondeo lento: la pregunta no vuelve', async () => {
      const w = await empezar({}, [{ tipo: 'corte', d: 100 }, { tipo: 'repetida', d: 1 }]);
      await p.tocar();
      await largo(6000);
      await p.tocar();
      await largo(5000);
      expect(preguntando()).toBe(true);
      await largo(12000);
      let demorada = false;
      w.red = (t) => {
        if (t === 'get' && !demorada) {
          demorada = true;
          return { vuelta: 3000 };
        }
        return {};
      };
      for (let i = 0; i < 20 && !demorada; i += 1) await p.pasar(500);
      await editar();
      await largo(20000);
      expect(preguntando()).toBe(false);
    });
  }

  if (p.otraFactura) {
    const otraFactura = p.otraFactura;
    caso('(u) se pasa a otra factura mientras se confirma la anterior: la nueva se lee', async () => {
      const w = await empezar({ confirmar1: { ida: 30000 } }, []);
      const nueva = crearMundo();
      nueva.n = 1;
      nueva.aviso = AVISO_RED;
      const deLaPrimera = w.http.enviar;
      w.http.enviar = (pedido) => {
        if (pedido.metodo === 'POST' && pedido.path === '/afip/facturas') return Promise.resolve(respuesta(200, { ok: true, factura_id: 'f-2' }));
        return pedido.path.startsWith('/afip/facturas/f-2') ? nueva.http.enviar(pedido) : deLaPrimera(pedido);
      };
      await p.tocar();
      await otraFactura();
      await largo(3000);
      expect(p.ve().aviso).toBe(true);
      nueva.tomar(nueva.token());
      await largo(8000);
      expect([p.ve().aviso, p.ve().emitida]).toEqual([false, true]);
    });
  }

  if (p.escribirCliente) {
    const escribirCliente = p.escribirCliente;
    caso('(v) con el aviso a la vista y editando, una lectura igual no pisa lo escrito', async () => {
      const w = await empezar({}, [{ tipo: 'corte', d: 300 }]);
      await p.tocar();
      await largo(8000);
      expect(p.ve().aviso).toBe(true);
      await escribirCliente('Ana Gómez');
      const leidas = w.cuenta.get;
      await largo(15000);
      expect(w.cuenta.get > leidas).toBe(true);
      expect(p.clienteEscrito?.()).toBe('Ana Gómez');
    });
  }
}
