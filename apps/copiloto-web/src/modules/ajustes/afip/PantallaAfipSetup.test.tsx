import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Cuenta común por defecto; los tests de administrador y de `me` ausente la cambian. */
const sesion = vi.hoisted(() => ({ me: undefined as { es_admin: boolean } | undefined }));
vi.mock('../../../auth/useSession', () => ({ useSession: () => ({ me: sesion.me }) }));

import { configurarApi, type AlmacenTokens, type HttpPort, type RespuestaHttp } from '@copiloto/core';

import { opcionesCondicionIva, PantallaAfipSetup } from './PantallaAfipSetup';

/**
 * BL-C6 (K-02), mitad web. Se ejercita el camino REAL: `HttpPort` fake -> `guardarPerfil` de core (que
 * mapea el `409 cuit_no_vinculado` a `ErrorValidacionFiscal`) -> componente. Si el mapeo del 409 se
 * revierte, este test se pone rojo; mockear `guardarPerfil` lo taparía.
 */

const CUIT = '20111222339';
const MENSAJE = 'Ese CUIT no está vinculado a tu clave fiscal.';

function respuesta(status: number, body: unknown): RespuestaHttp {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

beforeEach(() => {
  sesion.me = { es_admin: false };
});

const tokens: AlmacenTokens = {
  async leerToken() {
    return 'tok-123';
  },
  async guardarToken() {},
  async leerRefresh() {
    return null;
  },
  async guardarRefresh() {},
  async limpiar() {},
};

describe('PantallaAfipSetup — 409 cuit_no_vinculado (K-02, BL-C6)', () => {
  beforeEach(() => {
    const http: HttpPort = {
      async enviar(p) {
        if (p.metodo === 'POST' && p.path === '/afip/perfil') {
          return respuesta(409, { detail: { codigo: 'cuit_no_vinculado', mensaje: MENSAJE } });
        }
        return respuesta(404, {}); // estado/perfil no disponibles: el formulario arranca vacío y editable.
      },
    };
    configurarApi({ http, tokens });
  });

  it('pinta el mensaje del backend sobre el campo CUIT y deja el formulario editable', async () => {
    render(<PantallaAfipSetup />);

    fireEvent.change(await screen.findByTestId('afip-perfil-cuit'), { target: { value: CUIT } });
    fireEvent.click(screen.getByTestId('afip-perfil-guardar'));

    expect(await screen.findByTestId('afip-perfil-cuit-error')).toHaveTextContent(MENSAJE);
    // No se re-bloquea: el usuario puede corregir el CUIT y reintentar.
    expect(screen.getByTestId('afip-perfil-cuit')).toBeInTheDocument();
    expect(screen.queryByTestId('afip-perfil-cuit-fijo')).toBeNull();
  });
});

/**
 * BL-V27, mitad web. Una vez que `guardarPerfil` confirma (200), el CUIT queda bloqueado -- y desde
 * el 2026-09-22 el bloqueo NO tiene control para deshacerlo: es una decisión con implicancia fiscal,
 * no una preferencia de UI. El chip "Bloqueado" reemplaza al botón "Cambiar" que existía antes.
 */
describe('PantallaAfipSetup — CUIT vinculado queda bloqueado sin salida (BL-V27)', () => {
  const CUIT_OK = '20111222339';
  const CUIT_OK_FORMATEADO = '20-11122233-9';

  beforeEach(() => {
    const http: HttpPort = {
      async enviar(p) {
        if (p.metodo === 'POST' && p.path === '/afip/perfil') {
          return respuesta(200, { ok: true });
        }
        return respuesta(404, {}); // estado/perfil no disponibles fuera de este caso puntual.
      },
    };
    configurarApi({ http, tokens });
  });

  it('tras guardar el perfil, muestra el chip "Bloqueado" y ningún control para cambiar el CUIT', async () => {
    render(<PantallaAfipSetup />);

    fireEvent.change(await screen.findByTestId('afip-perfil-cuit'), { target: { value: CUIT_OK } });
    fireEvent.click(screen.getByTestId('afip-perfil-guardar'));

    expect(await screen.findByTestId('afip-perfil-cuit-fijo')).toHaveTextContent(CUIT_OK_FORMATEADO);
    expect(screen.getByTestId('afip-perfil-cuit-bloqueado')).toHaveTextContent('Bloqueado');
    expect(screen.queryByTestId('afip-perfil-cuit-cambiar')).toBeNull();
    expect(screen.queryByTestId('afip-perfil-cuit')).toBeNull();
  });
});

/**
 * DRIVECERO (#812, confirmado por planificación 2026-10-06): un tenant nuevo no puede conectar Drive,
 * así que las ramas del bloque 4 no pueden mandarlo a «conectar en Apps». Control NEGATIVO: si alguien
 * reintroduce el texto viejo, la aserción de ausencia se pone roja.
 */
describe('PantallaAfipSetup — copia en Drive sin salida hacia Apps (DRIVECERO)', () => {
  const TEXTO_VIEJO = /Conectalo en Apps|conectado en Apps/;

  function montarConEstado(driveConectado: 'true' | 'false' | 'ausente') {
    const http: HttpPort = {
      async enviar(p) {
        if (p.metodo === 'GET' && p.path.startsWith('/afip/estado')) {
          const drive =
            driveConectado === 'ausente' ? {} : { drive_conectado: driveConectado === 'true' };
          return respuesta(200, { cuit: CUIT, conectado: false, ...drive });
        }
        if (p.metodo === 'POST' && p.path === '/afip/ajustes') {
          return respuesta(200, { ok: true, guardar_en_drive: true });
        }
        return respuesta(404, {});
      },
    };
    configurarApi({ http, tokens });
  }

  // DRIVETOGGLE: sin Drive conectado el toggle no es interactivo. Antes de esta regla el usuario
  // podía activar una copia que la beta no puede escribir.
  it('drive desconectado: el toggle queda apagado y no interactivo, sin mandar a conectar en Apps', async () => {
    montarConEstado('false');
    render(<PantallaAfipSetup />);

    const toggle = await screen.findByTestId('afip-drive-toggle');
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveValue('no');
    expect(screen.queryByText(TEXTO_VIEJO)).toBeNull();
  });

  it('drive sin verificar (null): el toggle tampoco se puede activar', async () => {
    montarConEstado('ausente');
    render(<PantallaAfipSetup />);

    expect(await screen.findByTestId('afip-drive-toggle')).toBeDisabled();
    expect(screen.queryByText(TEXTO_VIEJO)).toBeNull();
  });

  // Control positivo: con Drive conectado el mismo toggle SÍ se habilita. Sin este caso, un toggle
  // deshabilitado en todos los estados pasaría el test anterior.
  it('drive conectado: el toggle queda habilitado (control positivo)', async () => {
    montarConEstado('true');
    render(<PantallaAfipSetup />);

    expect(await screen.findByTestId('afip-drive-toggle')).toBeEnabled();
  });
});

/**
 * DRIVETEXTOCOBERTURA (deuda de DRIVETOGGLE): caso MIXTO. La preferencia está guardada en `true`
 * (`GET /afip/perfil` → `guardar_en_drive: true`) y el tenant NO tiene capacidad de Drive. El toggle ya
 * queda disabled por otra razón, así que el único que le avisa al usuario es el texto. El control positivo
 * (con capacidad, el texto AUSENTE) hace falta: un texto que se renderiza siempre pasaría igual.
 * No verificado contra el bundle servido: queda escrito como límite, no como evidencia de prod.
 */
describe('PantallaAfipSetup — preferencia guardada sin capacidad de Drive avisa (DRIVETEXTOCOBERTURA)', () => {
  const TEXTO_NO_DISPONIBLE = /La copia en Drive no está disponible por ahora/;

  function montarMixto(driveConectado: boolean) {
    const http: HttpPort = {
      async enviar(p) {
        if (p.metodo === 'GET' && p.path.startsWith('/afip/estado')) {
          return respuesta(200, { cuit: CUIT, conectado: false, drive_conectado: driveConectado });
        }
        if (p.metodo === 'GET' && p.path.startsWith('/afip/perfil')) {
          return respuesta(200, {
            perfil: {
              cuit: CUIT,
              razon_social: 'Razón social de prueba',
              domicilio_comercial: 'Calle 1',
              condicion_iva: 'monotributo',
              ingresos_brutos: '123',
              inicio_actividades: '2020-01-01',
              punto_venta: 1,
              guardar_en_drive: true,
            },
          });
        }
        return respuesta(404, {});
      },
    };
    configurarApi({ http, tokens });
  }

  it('preferencia en true + drive SIN capacidad: el texto «no disponible» aparece', async () => {
    montarMixto(false);
    render(<PantallaAfipSetup />);

    expect(await screen.findByTestId('afip-drive-desconectado')).toHaveTextContent(TEXTO_NO_DISPONIBLE);
  });

  // Control positivo: con capacidad, la misma preferencia en true NO muestra el aviso de «no disponible».
  it('control positivo: preferencia en true + drive CON capacidad: el texto «no disponible» NO aparece', async () => {
    montarMixto(true);
    render(<PantallaAfipSetup />);

    expect(await screen.findByTestId('afip-drive-conectado')).toBeInTheDocument();
    expect(screen.queryByText(TEXTO_NO_DISPONIBLE)).toBeNull();
  });
});

describe('PantallaAfipSetup — SM-E1: el selector no ofrece lo que el backend rechaza con 422', () => {
  beforeEach(() => {
    const http: HttpPort = { async enviar() { return respuesta(404, {}); } };
    configurarApi({ http, tokens });
  });

  it('no ofrece «Responsable inscripto» y dice por qué; sí ofrece Monotributo y Exento (control)', async () => {
    render(<PantallaAfipSetup />);

    const select = await screen.findByTestId('afip-perfil-condicion-iva');
    const valores = Array.from(select.querySelectorAll('option')).map((o) => o.getAttribute('value'));
    expect(valores).toEqual(['monotributo', 'exento']);
    expect(screen.getByTestId('afip-perfil-condicion-iva-aviso')).toHaveTextContent(/Responsable inscripto todavía no está disponible/);
  });

  it('opcionesCondicionIva: un perfil ya guardado como RI la conserva (el select no miente sobre el estado)', () => {
    expect(opcionesCondicionIva('monotributo').map((o) => o.valor)).toEqual(['monotributo', 'exento']);
    expect(opcionesCondicionIva('responsable_inscripto').map((o) => o.valor)).toEqual([
      'monotributo',
      'responsable_inscripto',
      'exento',
    ]);
  });
});

/**
 * SM-N44 (contrato de NO-DIVERGENCIA con mobile). Mobile lee un CUIT cacheado al montar y, si el backend le
 * dice `cuitVinculado` distinto, lo reemplaza. Web no tiene caché: al montar pregunta `/afip/estado` SIN
 * `cuit`, y el único CUIT explícito es el que el usuario ESCRIBE para vincular (un segundo CUIT del mismo
 * tenant). «Corregir» ese a `cuitVinculado` le pisaría el que está dando de alta.
 */
describe('PantallaAfipSetup (web) — SM-N44: al montar no manda CUIT (sin caché que corregir)', () => {
  it('el primer GET /afip/estado va sin `cuit` aunque la respuesta traiga cuit_vinculado', async () => {
    const pedidos: string[] = [];
    const http: HttpPort = {
      async enviar(p) {
        if (p.metodo === 'GET' && p.path.startsWith('/afip/estado')) {
          pedidos.push(p.path);
          return respuesta(200, {
            cuit: CUIT,
            conectado: true,
            ws_autorizados: [],
            ambiente: 'prod',
            ambientes_vinculados: ['prod'],
            perfil_completo: false,
            puede_facturar: false,
            drive_conectado: true,
            cuit_vinculado: '27999999995',
          });
        }
        return respuesta(404, {});
      },
    };
    configurarApi({ http, tokens });
    render(<PantallaAfipSetup />);

    await waitFor(() => expect(pedidos.length).toBeGreaterThan(0));
    expect(pedidos[0]).not.toContain('cuit=');
  });
});

/**
 * Foco-en-BODY (contrato 2026-11-06). El CUIT editable se reemplaza por el chip «Bloqueado» al terminar la
 * precarga: enfocar antes dejaría el foco en BODY. Control de timing: con la red colgada no hay foco.
 */
describe('PantallaAfipSetup — foco inicial recién cuando terminó la precarga', () => {
  it('con la carga pendiente el foco no está en ningún campo; al terminar va al primer campo editable', async () => {
    let liberar!: () => void;
    const compuerta = new Promise<void>((r) => { liberar = r; });
    const http: HttpPort = {
      async enviar() {
        await compuerta;
        return respuesta(404, {});
      },
    };
    configurarApi({ http, tokens });
    render(<PantallaAfipSetup />);
    expect(document.activeElement).toBe(document.body);
    liberar();
    const cuit = await screen.findByTestId('afip-perfil-cuit');
    await waitFor(() => expect(document.activeElement).toBe(cuit));
  });
});

/**
 * E1.50 — qué ambiente lee la persona y cuál viaja en `POST /afip/conectar`. Por el camino real: `HttpPort`
 * simulado y `conectarArca` de verdad. CUIT de prueba.
 */
describe('PantallaAfipSetup — el ambiente del alta (E1.50)', () => {
  const CUIT_PRUEBA = '20111111112';
  type Vinculados = ('dev' | 'prod')[];

  interface Servidor {
    /** `null` = `GET /afip/estado` en 404. */
    vinculados: Vinculados | null;
    onboarding?: { paso: string; terminado: boolean };
    /** Lo que el estado pasa a decir después de un `POST /afip/conectar`. */
    despuesDelAlta?: Partial<Servidor>;
    conectado?: boolean;
  }

  function montar(inicial: Servidor) {
    let servidor = inicial;
    const pedidos: Record<string, unknown>[] = [];
    const http: HttpPort = {
      async enviar(p) {
        if (p.metodo === 'GET' && p.path.startsWith('/afip/estado')) {
          if (servidor.vinculados == null) return respuesta(404, {});
          return respuesta(200, {
            cuit: null,
            conectado: servidor.conectado ?? servidor.vinculados.length > 0,
            ambiente: servidor.vinculados[0] ?? null,
            ambientes_vinculados: servidor.vinculados,
            ...(servidor.onboarding ? { onboarding: servidor.onboarding } : {}),
          });
        }
        if (p.metodo === 'POST' && p.path === '/afip/conectar') {
          pedidos.push(p.cuerpoJson as Record<string, unknown>);
          servidor = { ...servidor, ...servidor.despuesDelAlta };
          return respuesta(200, { ok: true });
        }
        return respuesta(404, {});
      },
    };
    configurarApi({ http, tokens });
    render(<PantallaAfipSetup />);
    return pedidos;
  }

  const FALLIDO = { paso: 'fallido', terminado: true };
  const paso = (n: 1 | 2) => screen.getByTestId(`afip-arca-paso-${n}`);
  const lista = () => screen.findByTestId('afip-ambiente-lista');
  const escribir = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
  const tocar = (id: string) => fireEvent.click(screen.getByTestId(id));

  /** Completa los tres pasos y devuelve lo que se leyó en el 1 y en el 2. */
  async function completar() {
    await screen.findByTestId('afip-arca-paso-1');
    const leido1 = paso(1).textContent ?? '';
    escribir('afip-arca-cuit', CUIT_PRUEBA);
    tocar('afip-arca-paso-1-continuar');
    const leido2 = paso(2).textContent ?? '';
    tocar('afip-arca-paso-2-confirmar');
    escribir('afip-arca-usuario', 'usuario-inventado');
    escribir('afip-arca-clave', 'clave-inventada');
    tocar('afip-arca-vincular');
    return { leido1, leido2 };
  }

  it('(a) cuenta común sin nada vinculado: lee Producción dos veces y manda prod', async () => {
    const pedidos = montar({ vinculados: [] });
    await lista();
    const { leido1, leido2 } = await completar();
    expect(leido1).toContain('Vas a vincular en Producción.');
    expect(leido2).toContain('con ARCA en Producción.');
    await waitFor(() => expect(pedidos).toHaveLength(1));
    expect(pedidos[0]?.ambiente).toBe('prod');
  });

  it('(b) cuenta común: «Rehacer» tras un alta fallida vuelve a mandar prod', async () => {
    const pedidos = montar({ vinculados: [], despuesDelAlta: { onboarding: FALLIDO } });
    await lista();
    await completar();
    fireEvent.click(await screen.findByTestId('afip-arca-rehacer'));
    await completar();
    await waitFor(() => expect(pedidos).toHaveLength(2));
    expect(pedidos[1]?.ambiente).toBe('prod');
  });

  it('(b) y lo mismo si la pantalla abre con el alta ya fallida', async () => {
    const pedidos = montar({ vinculados: [], onboarding: FALLIDO });
    fireEvent.click(await screen.findByTestId('afip-arca-rehacer'));
    await completar();
    await waitFor(() => expect(pedidos).toHaveLength(1));
    expect(pedidos[0]?.ambiente).toBe('prod');
  });

  it('(c) cuenta común con Producción vinculada: «Vincular otro ambiente» manda prod', async () => {
    const pedidos = montar({ vinculados: ['prod'] });
    fireEvent.click(await screen.findByTestId('afip-arca-reconectar'));
    await completar();
    await waitFor(() => expect(pedidos).toHaveLength(1));
    expect(pedidos[0]?.ambiente).toBe('prod');
  });

  it('(c) con el estado en 404 también manda prod', async () => {
    const pedidos = montar({ vinculados: null });
    await screen.findByText('La configuración de ARCA todavía no está disponible.');
    await completar();
    await waitFor(() => expect(pedidos).toHaveLength(1));
    expect(pedidos[0]?.ambiente).toBe('prod');
  });

  it('(d) cuenta común: no ve Homologación en ningún lado', async () => {
    montar({ vinculados: [] });
    await lista();
    expect(screen.queryByTestId('afip-ambiente-dev')).toBeNull();
    expect(screen.getByTestId('afip-ambiente-prod')).toBeInTheDocument();
    expect(screen.queryByText(/Homologación/)).toBeNull();
  });

  it('(e) sin `me` se comporta como una cuenta común', async () => {
    sesion.me = undefined;
    const pedidos = montar({ vinculados: [] });
    await lista();
    expect(screen.queryByTestId('afip-ambiente-dev')).toBeNull();
    const { leido1 } = await completar();
    expect(leido1).toContain('Producción');
    await waitFor(() => expect(pedidos).toHaveLength(1));
    expect(pedidos[0]?.ambiente).toBe('prod');
  });

  describe('administrador', () => {
    beforeEach(() => {
      sesion.me = { es_admin: true };
    });

    it('(f) sin nada vinculado: ve los dos, lee Homologación y manda dev', async () => {
      const pedidos = montar({ vinculados: [] });
      await lista();
      expect(screen.getByTestId('afip-ambiente-dev')).toBeInTheDocument();
      expect(screen.getByTestId('afip-ambiente-prod')).toBeInTheDocument();
      const { leido1 } = await completar();
      expect(leido1).toContain('Vas a vincular en Homologación.');
      await waitFor(() => expect(pedidos).toHaveLength(1));
      expect(pedidos[0]?.ambiente).toBe('dev');
    });

    it('(g) con Homologación vinculada: «Vincular otro ambiente» lee Producción y manda prod', async () => {
      const pedidos = montar({ vinculados: ['dev'] });
      fireEvent.click(await screen.findByTestId('afip-arca-reconectar'));
      const { leido1, leido2 } = await completar();
      expect(leido1).toContain('Producción');
      expect(leido2).toContain('en Producción.');
      await waitFor(() => expect(pedidos).toHaveLength(1));
      expect(pedidos[0]?.ambiente).toBe('prod');
    });

    it('(h) con los dos vinculados: no se afirma ambiente y el pedido no lo lleva', async () => {
      const pedidos = montar({ vinculados: ['dev', 'prod'] });
      fireEvent.click(await screen.findByTestId('afip-arca-reconectar'));
      const { leido1, leido2 } = await completar();
      expect(leido1).not.toContain('Vas a vincular');
      expect(leido2).toContain('con ARCA.');
      await waitFor(() => expect(pedidos).toHaveLength(1));
      expect(pedidos[0]).not.toHaveProperty('ambiente');
    });

    it('(i) «Vincular» de Producción en el bloque 3: lee Producción y manda prod', async () => {
      const pedidos = montar({ vinculados: [] });
      await lista();
      tocar('afip-ambiente-prod-vincular');
      const { leido1 } = await completar();
      expect(leido1).toContain('Producción');
      await waitFor(() => expect(pedidos).toHaveLength(1));
      expect(pedidos[0]?.ambiente).toBe('prod');
    });

    it('(j) si el alta de Homologación falla con el certificado guardado, «Rehacer» sigue en Homologación', async () => {
      const pedidos = montar({ vinculados: [], despuesDelAlta: { vinculados: ['dev'], conectado: false, onboarding: FALLIDO } });
      await lista();
      await completar();
      fireEvent.click(await screen.findByTestId('afip-arca-rehacer'));
      const { leido1 } = await completar();
      expect(leido1).toContain('Homologación');
      await waitFor(() => expect(pedidos).toHaveLength(2));
      expect(pedidos[1]?.ambiente).toBe('dev');
    });
  });
});
