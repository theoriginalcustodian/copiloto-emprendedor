import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

    it('(h) con los dos vinculados: dice el ambiente activo y es el que manda', async () => {
      const pedidos = montar({ vinculados: ['dev', 'prod'] });
      fireEvent.click(await screen.findByTestId('afip-arca-reconectar'));
      const { leido1, leido2 } = await completar();
      expect(leido1).toContain('Vas a vincular en Homologación');
      expect(leido2).toContain('con ARCA en Homologación.');
      await waitFor(() => expect(pedidos).toHaveLength(1));
      expect(pedidos[0]?.ambiente).toBe('dev');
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

/**
 * E1.177 — el alta sólo pide la clave, el avance sale del servidor y el botón, de `accion`. Por el camino
 * real: `HttpPort` simulado y el cliente de core de verdad.
 */
describe('E1.177 — alta en ARCA (web)', () => {
  const CUIT_E = '20111111112';
  const HABILITADO = { paso: 'habilitado', terminado: true, ok: true };
  const EN_ALTA = { paso: 'dando_de_alta', terminado: false };
  const fallo = (over: Record<string, unknown> = {}) => ({
    paso: 'fallido',
    terminado: true,
    motivo: 'Motivo del servidor.',
    ambiente: 'prod',
    ...over,
  });

  const PERFIL = {
    cuit: CUIT_E,
    razon_social: 'Panadería Ana',
    domicilio_comercial: 'Calle 1',
    condicion_iva: 'monotributo',
    ingresos_brutos: '123',
    inicio_actividades: '2020-01-01',
    punto_venta: 3 as number | null,
  };

  type Pedido = Parameters<HttpPort['enviar']>[0];
  let estado: Record<string, unknown>;
  let conectar: () => Promise<RespuestaHttp>;
  let comprobar: () => Promise<RespuestaHttp>;
  let pedidos: Pedido[];

  const enviados = (path: string) => pedidos.filter((p) => p.metodo === 'POST' && p.path === path);
  const cuerpo = (path: string) => enviados(path)[0]?.cuerpoJson as Record<string, unknown>;
  const consultas = () => pedidos.filter((p) => p.path.startsWith('/afip/estado')).length;
  const id = (t: string) => screen.getByTestId(t);
  const tocar = (t: string) => fireEvent.click(id(t));
  const escribir = (t: string, value: string) => fireEvent.change(id(t), { target: { value } });
  const avanzar = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };

  beforeEach(() => {
    pedidos = [];
    conectar = async () => respuesta(200, { ok: true, workflow_id: 'w1', mensaje: 'Vinculando.' });
    comprobar = async () => respuesta(200, { ok: true, workflow_id: 'w2', mensaje: 'Comprobando.' });
    return () => vi.useRealTimers();
  });

  /** Abre la pantalla con el perfil guardado y lo que el servidor conteste en `estado`. */
  async function abrir(over: Record<string, unknown> = {}, perfil: Partial<typeof PERFIL> = {}) {
    estado = {
      cuit: CUIT_E,
      conectado: false,
      puede_facturar: false,
      punto_venta: 3,
      ambiente: 'prod',
      ambientes_vinculados: [],
      ...over,
    };
    configurarApi({
      tokens,
      http: {
        async enviar(p) {
          pedidos.push(p);
          if (p.path.startsWith('/afip/estado')) return respuesta(200, estado);
          if (p.metodo === 'GET' && p.path.startsWith('/afip/perfil')) {
            return respuesta(200, { perfil: { ...PERFIL, ...perfil } });
          }
          if (p.path === '/afip/perfil') return respuesta(200, { ok: true });
          if (p.path === '/afip/conectar') return conectar();
          if (p.path === '/afip/comprobar') return comprobar();
          return respuesta(404, {});
        },
      },
    });
    render(<PantallaAfipSetup />);
    await screen.findByDisplayValue('Panadería Ana');
  }

  async function avanzarAPaso3() {
    tocar('afip-arca-paso-1-continuar');
    tocar('afip-arca-paso-2-confirmar');
  }

  async function enviarClave(clave = 'clave123') {
    await avanzarAPaso3();
    escribir('afip-arca-clave', clave);
    await act(async () => {
      tocar('afip-arca-vincular');
    });
  }

  it('(a) abrir con un alta en curso muestra el avance, no el formulario, y termina sola', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await abrir({ onboarding: { paso: 'verificando', terminado: false } });
    // `abrir` espera el perfil, no el estado: se espera el avance antes de mirarlo.
    expect(await screen.findByTestId('afip-arca-progreso-paso')).toHaveTextContent(
      'Estamos esperando que ARCA lo habilite. Podés cerrar: seguimos solos.',
    );
    expect(screen.queryByTestId('afip-arca-paso-1')).toBeNull();
    estado = { ...estado, conectado: true, puede_facturar: true, onboarding: HABILITADO };
    await avanzar(3000);
    expect(id('afip-arca-conectado-punto-venta')).toHaveTextContent('Facturás con el punto de venta 3.');
    expect(screen.queryByTestId('afip-arca-progreso')).toBeNull();
  });

  it('(b) abrir con un alta terminada no sondea', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await abrir({ conectado: true, puede_facturar: true, onboarding: HABILITADO });
    const antes = consultas();
    await avanzar(12_000);
    expect(consultas()).toBe(antes);
  });

  it('(c) `clave`: el motivo y un botón que va directo a la clave, en el ambiente del alta', async () => {
    sesion.me = { es_admin: true };
    await abrir({ onboarding: fallo({ accion: 'clave' }) });
    expect(id('afip-arca-progreso-fallido')).toHaveTextContent('Motivo del servidor.');
    expect(id('afip-arca-rehacer')).toHaveTextContent('Escribir la clave de nuevo');
    tocar('afip-arca-rehacer');
    expect(id('afip-arca-paso-3')).toBeInTheDocument();
    escribir('afip-arca-clave', 'x');
    await act(async () => {
      tocar('afip-arca-vincular');
    });
    expect(cuerpo('/afip/conectar').ambiente).toBe('prod');
  });

  it('(c) `comprobar`: no pide la clave ni la manda; al lado, escribirla de nuevo', async () => {
    await abrir({ conectado: true, onboarding: fallo({ accion: 'comprobar' }) });
    expect(screen.queryByTestId('afip-arca-clave')).toBeNull();
    expect(id('afip-arca-clave-de-nuevo')).toHaveTextContent('Escribir la clave de nuevo');
    await act(async () => {
      tocar('afip-arca-comprobar');
    });
    expect(cuerpo('/afip/comprobar')).toEqual({ cuit: CUIT_E, ambiente: 'prod' });
    expect(enviados('/afip/conectar')).toHaveLength(0);
  });

  it('(c) `comprobar`: «Escribir la clave de nuevo» lleva al paso de la clave', async () => {
    await abrir({ onboarding: fallo({ accion: 'comprobar' }) });
    tocar('afip-arca-clave-de-nuevo');
    expect(id('afip-arca-paso-3')).toBeInTheDocument();
  });

  it('(c) `punto_venta`: los pasos, el número, y «Comprobar» guarda el perfil guardado y comprueba', async () => {
    await abrir(
      { conectado: true, punto_venta: null, onboarding: fallo({ accion: 'punto_venta' }) },
      { punto_venta: null },
    );
    expect(screen.getByText('2. Abrí “Administración de puntos de venta y domicilios”.')).toBeInTheDocument();
    escribir('afip-perfil-razon-social', 'A medio editar');
    escribir('afip-arca-punto-venta', '7');
    await act(async () => {
      tocar('afip-arca-comprobar-punto');
    });
    expect(cuerpo('/afip/perfil')).toMatchObject({ cuit: CUIT_E, razon_social: 'Panadería Ana', punto_venta: 7 });
    expect(cuerpo('/afip/comprobar')).toEqual({ cuit: CUIT_E, ambiente: 'prod' });
    expect(id('afip-arca-progreso')).toBeInTheDocument();
  });

  it('(d) sin `accion` (servidor anterior): lo de hoy', async () => {
    await abrir({ onboarding: fallo() });
    expect(id('afip-arca-rehacer')).toHaveTextContent('Rehacer');
    expect(id('afip-arca-progreso-fallido')).toHaveTextContent(
      'No pudimos completar la vinculación. Motivo del servidor.',
    );
    expect(screen.queryByTestId('afip-arca-comprobar')).toBeNull();
    expect(screen.queryByTestId('afip-arca-clave-de-nuevo')).toBeNull();
    tocar('afip-arca-rehacer');
    expect(id('afip-arca-paso-1')).toBeInTheDocument();
  });

  it('(e) si puede facturar, lo dice primero y la falla va como aviso', async () => {
    await abrir({ conectado: true, puede_facturar: true, onboarding: fallo({ accion: 'clave' }) });
    const punto = id('afip-arca-conectado-punto-venta');
    const aviso = id('afip-arca-conectado-aviso-fallo');
    expect(aviso).toHaveTextContent('Motivo del servidor.');
    expect(punto.compareDocumentPosition(aviso) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByTestId('afip-arca-progreso')).toBeNull();
  });

  it.each(['comprobar', 'clave', null] as const)(
    '(e) con `conectado` y sin poder facturar (%s) no dice que factura',
    async (accion) => {
      await abrir({ conectado: true, puede_facturar: false, onboarding: fallo({ accion }) });
      expect(screen.queryByText(/Facturás con el punto de venta/)).toBeNull();
      if (accion) expect(screen.queryByTestId('afip-arca-conectado')).toBeNull();
    },
  );

  it('(f) guardar sin tocar el punto de venta no lo manda, tampoco si el alta lo cambió', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await abrir({ onboarding: EN_ALTA });
    estado = { ...estado, conectado: true, puede_facturar: true, punto_venta: 5, onboarding: HABILITADO };
    await avanzar(3000);
    expect(id('afip-perfil-punto-venta-actual')).toHaveTextContent('Punto de venta: 5');
    await act(async () => {
      tocar('afip-perfil-guardar');
    });
    expect(enviados('/afip/perfil')).toHaveLength(1);
    expect(cuerpo('/afip/perfil')).not.toHaveProperty('punto_venta');
    expect(enviados('/afip/comprobar')).toHaveLength(0);
  });

  it('(f) al editarlo sí viaja, y se comprueba', async () => {
    await abrir({ conectado: true, puede_facturar: true });
    tocar('afip-perfil-punto-venta-cambiar');
    escribir('afip-perfil-punto-venta', '8');
    await act(async () => {
      tocar('afip-perfil-guardar');
    });
    expect(cuerpo('/afip/perfil').punto_venta).toBe(8);
    await waitFor(() => expect(cuerpo('/afip/comprobar')).toEqual({ cuit: CUIT_E, ambiente: 'prod' }));
  });

  it('sin número todavía: lo dice y no muestra el campo', async () => {
    await abrir({ punto_venta: null }, { punto_venta: null });
    expect(id('afip-perfil-punto-venta-automatico')).toHaveTextContent(
      'Punto de venta: lo buscamos o lo creamos al vincular',
    );
    expect(screen.queryByTestId('afip-perfil-punto-venta')).toBeNull();
    await act(async () => {
      tocar('afip-perfil-guardar');
    });
    expect(cuerpo('/afip/perfil')).not.toHaveProperty('punto_venta');
  });

  it('(g) (j) manda el CUIT como usuario y la clave no queda, ni después de un error', async () => {
    conectar = async () => {
      throw new Error('red');
    };
    await abrir();
    await enviarClave('secreta');
    expect(cuerpo('/afip/conectar')).toMatchObject({ usuario: CUIT_E, clave_fiscal: 'secreta' });
    expect(id('afip-arca-clave')).toHaveValue('');
    expect(id('afip-arca-error')).toBeInTheDocument();
    expect(screen.queryByTestId('afip-arca-usuario')).toBeNull();
    expect(screen.getByText(/Tiene que ser de nivel 3\./)).toHaveTextContent('No se emite ninguna factura.');
  });

  it('(j) la clave tampoco queda después de enviar bien', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await abrir();
    await enviarClave('secreta');
    estado = { ...estado, onboarding: fallo({ accion: 'clave' }) };
    await avanzar(3000);
    tocar('afip-arca-rehacer');
    expect(id('afip-arca-clave')).toHaveValue('');
  });

  it('sin respuesta al enviar: consulta el avance antes de ofrecer la clave otra vez', async () => {
    conectar = async () => {
      estado = { ...estado, onboarding: EN_ALTA };
      throw new Error('red');
    };
    await abrir();
    await enviarClave();
    expect(await screen.findByTestId('afip-arca-progreso-paso')).toBeInTheDocument();
    expect(screen.queryByTestId('afip-arca-clave')).toBeNull();
  });

  it('(h) 409 sin_perfil_fiscal: muestra el mensaje del servidor', async () => {
    conectar = async () =>
      respuesta(409, { detail: { codigo: 'sin_perfil_fiscal', mensaje: 'Primero guardá tus datos fiscales.' } });
    await abrir();
    await enviarClave();
    expect(id('afip-arca-error')).toHaveTextContent('Primero guardá tus datos fiscales.');
  });

  it('(i) doble toque: un solo pedido', async () => {
    comprobar = () => new Promise<RespuestaHttp>(() => {});
    await abrir({ conectado: true, onboarding: fallo({ accion: 'comprobar' }) });
    // Los dos toques en el mismo `act`: el botón todavía no llegó a pintarse apagado.
    const boton = id('afip-arca-comprobar');
    await act(async () => {
      fireEvent.click(boton);
      fireEvent.click(boton);
    });
    expect(enviados('/afip/comprobar')).toHaveLength(1);
  });

  it('(k) pasado el tope de 40 min sigue ofreciendo consultar', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await abrir({ onboarding: EN_ALTA });
    // Sin el avance a la vista el sondeo todavía no arrancó y el reloj adelantado no lo cuenta.
    await screen.findByTestId('afip-arca-progreso-paso');
    await avanzar(39 * 60 * 1000);
    expect(screen.queryByTestId('afip-arca-progreso-tardando')).toBeNull();
    await avanzar(60 * 1000);
    expect(id('afip-arca-progreso-tardando')).toHaveTextContent('40 minutos');
    const antes = consultas();
    await act(async () => {
      tocar('afip-arca-reintentar');
    });
    expect(consultas()).toBeGreaterThan(antes);
  });

  it('(l) servidor anterior (sin `punto_venta` en estado): campo visible y el número viaja', async () => {
    await abrir({ punto_venta: undefined });
    expect(id('afip-perfil-punto-venta')).toHaveValue('3');
    await act(async () => {
      tocar('afip-perfil-guardar');
    });
    expect(cuerpo('/afip/perfil').punto_venta).toBe(3);
  });

  it('(m) si conectar contesta que siguió una comprobación en curso, se ve su mensaje y el avance', async () => {
    const mensaje = 'Ya estamos comprobando tu cuenta con ARCA. Esperá a que termine.';
    conectar = async () => respuesta(200, { ok: true, workflow_id: 'w1', mensaje });
    await abrir();
    await enviarClave();
    expect(id('afip-arca-progreso-aviso')).toHaveTextContent(mensaje);
    expect(id('afip-arca-progreso-paso')).toBeInTheDocument();
  });

  describe('cortes de red y ambiente del alta', () => {
    const ERROR_ENVIO = /No pudimos iniciar la vinculación/;
    const EN_CURSO = { paso: 'dando_de_alta', terminado: false };
    const corte = async (): Promise<RespuestaHttp> => {
      throw new TypeError('red');
    };
    /** `abrir` + una forma de dejar sin respuesta las consultas del avance. */
    let sinRed = false;
    async function abrirCortable(over: Record<string, unknown> = {}) {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      sinRed = false;
      await abrir(over);
      configurarApi({
        tokens,
        http: {
          async enviar(p) {
            pedidos.push(p);
            if (sinRed) throw new TypeError('red');
            if (p.path.startsWith('/afip/estado')) return respuesta(200, estado);
            if (p.path === '/afip/conectar') return conectar();
            if (p.path === '/afip/perfil') return respuesta(200, { ok: true });
            return respuesta(404, {});
          },
        },
      });
    }

    it('(n) envío sin respuesta que sí llegó: ni durante el avance ni al terminar dice que no arrancó', async () => {
      await abrirCortable();
      conectar = async () => {
        estado = { ...estado, onboarding: EN_CURSO };
        return corte();
      };
      await enviarClave();
      await avanzar(0);
      expect(id('afip-arca-progreso-paso')).toBeInTheDocument();
      expect(screen.queryByText(ERROR_ENVIO)).toBeNull();
      estado = { ...estado, conectado: true, puede_facturar: true, onboarding: HABILITADO };
      await avanzar(3000);
      expect(id('afip-arca-conectado')).toBeInTheDocument();
      expect(screen.queryByText(ERROR_ENVIO)).toBeNull();
    });

    it('(o) sin poder consultar tampoco, no ofrece la clave; al volver la red muestra el avance', async () => {
      await abrirCortable();
      conectar = async () => {
        estado = { ...estado, onboarding: EN_CURSO };
        sinRed = true;
        return corte();
      };
      await enviarClave();
      await avanzar(0);
      expect(id('afip-arca-progreso-sin-confirmar')).toBeInTheDocument();
      expect(screen.queryByTestId('afip-arca-clave')).toBeNull();
      sinRed = false;
      await avanzar(3000);
      expect(id('afip-arca-progreso-paso')).toBeInTheDocument();
      expect(screen.queryByText(ERROR_ENVIO)).toBeNull();
    });

    it('(p) si al volver la red resulta que no llegó, lo dice y ofrece la clave', async () => {
      await abrirCortable();
      conectar = async () => {
        sinRed = true;
        return corte();
      };
      await enviarClave();
      sinRed = false;
      await avanzar(3000);
      expect(id('afip-arca-error')).toHaveTextContent(ERROR_ENVIO);
      expect(id('afip-arca-clave')).toBeInTheDocument();
    });

    it('(u) envío sin respuesta que llegó y ya terminó: muestra que factura, sin error', async () => {
      await abrirCortable();
      conectar = async () => {
        estado = { ...estado, conectado: true, puede_facturar: true, onboarding: HABILITADO };
        return corte();
      };
      await enviarClave();
      await avanzar(0);
      expect(id('afip-arca-conectado')).toBeInTheDocument();
      expect(screen.queryByText(ERROR_ENVIO)).toBeNull();
    });

    it('(q) comprobando una cuenta vinculada, una consulta fallida no corta ni afirma que factura', async () => {
      await abrirCortable({ conectado: true, onboarding: { paso: 'verificando', terminado: false } });
      estado = { ...estado, puede_facturar: true, onboarding: { paso: 'consulta_no_disponible', terminado: false } };
      await avanzar(3000);
      expect(screen.queryByText(/Facturás con el punto de venta/)).toBeNull();
      expect(id('afip-arca-progreso-no-consulta')).toBeInTheDocument();
      estado = { ...estado, puede_facturar: false, onboarding: fallo({ accion: 'comprobar' }) };
      await avanzar(3000);
      expect(id('afip-arca-comprobar')).toBeInTheDocument();
    });

    it('con una falla de otro ambiente, dice de cuál antes de comprobar', async () => {
      await abrir({ conectado: true, onboarding: fallo({ accion: 'comprobar', ambiente: 'dev' }) });
      expect(id('afip-arca-progreso-ambiente')).toHaveTextContent('Homologación');
    });

    it('ya factura y se está comprobando: dice las dos cosas', async () => {
      await abrir({ conectado: true, puede_facturar: true, onboarding: { paso: 'verificando', terminado: false } });
      expect(id('afip-arca-progreso-paso')).toBeInTheDocument();
      expect(screen.getByText(/Facturás con el punto de venta/)).toBeInTheDocument();
    });

    it('`clave` con punto de venta cargado y sin poder facturar: nunca dice «Facturás»', async () => {
      await abrir({ conectado: true, punto_venta: 1, onboarding: fallo({ accion: 'clave' }) });
      expect(id('afip-arca-rehacer')).toBeInTheDocument();
      expect(screen.queryByText(/Facturás con el punto de venta/)).toBeNull();
    });

    it('el avance armado con lo guardado muestra motivo, pasos, campo y botón, sin sondear', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      await abrir({ conectado: true, punto_venta: null, onboarding: fallo({ accion: 'punto_venta' }) }, { punto_venta: null });
      expect(id('afip-arca-progreso-fallido')).toHaveTextContent('Motivo del servidor.');
      expect(id('afip-arca-punto-venta')).toBeInTheDocument();
      expect(id('afip-arca-comprobar-punto')).toBeInTheDocument();
      const llamadas = consultas();
      await avanzar(30_000);
      expect(consultas()).toBe(llamadas);
    });

    it('sin confirmar y sin poder consultar al abrir: aviso y «Reintentar»', async () => {
      await abrir({ conectado: true, onboarding: { paso: 'consulta_no_disponible', terminado: false } });
      expect(id('afip-arca-progreso-no-consulta')).toBeInTheDocument();
      expect(id('afip-arca-reintentar')).toBeInTheDocument();
    });

    it('ya factura y sin avance: como siempre, aunque la consulta del avance haya fallado', async () => {
      await abrir({ conectado: true, puede_facturar: true, onboarding: { paso: 'consulta_no_disponible', terminado: false } });
      expect(id('afip-arca-conectado-punto-venta')).toBeInTheDocument();
      expect(screen.queryByTestId('afip-arca-progreso')).toBeNull();
    });

    it('el pedido nunca llegó y el servidor arma de nuevo el mismo avance: lo dice', async () => {
      await abrir({ conectado: true, onboarding: fallo({ accion: 'comprobar' }) });
      comprobar = async () => {
        estado = { ...estado, onboarding: fallo({ accion: 'comprobar', punto_venta: 3 }) };
        throw new TypeError('red');
      };
      await act(async () => {
        tocar('afip-arca-comprobar');
      });
      expect(id('afip-arca-error')).toHaveTextContent('No pudimos comprobar tu cuenta');
    });

    const falloDeRenovacion = () => ({
      ...estado,
      conectado: true,
      puede_facturar: true,
      onboarding: fallo({ accion: 'clave', motivo: 'Dejamos el que ya tenías.' }),
    });

    it('ya factura, renueva y el alta falla: el motivo se ve sin reabrir', async () => {
      await abrirCortable({ conectado: true, puede_facturar: true, ambientes_vinculados: ['prod'] });
      tocar('afip-arca-reconectar');
      conectar = async () => {
        estado = { ...estado, onboarding: EN_CURSO };
        return respuesta(200, { ok: true, workflow_id: 'w', mensaje: 'Vinculando.' });
      };
      await enviarClave();
      estado = falloDeRenovacion();
      await avanzar(3000);
      expect(id('afip-arca-conectado-aviso-fallo')).toHaveTextContent('Dejamos el que ya tenías.');
    });

    it('lo mismo con corte y sin red hasta que terminó: el motivo se ve al volver', async () => {
      await abrirCortable({ conectado: true, puede_facturar: true, ambientes_vinculados: ['prod'] });
      tocar('afip-arca-reconectar');
      conectar = async () => {
        sinRed = true;
        return corte();
      };
      await enviarClave();
      estado = falloDeRenovacion();
      sinRed = false;
      await avanzar(3000);
      expect(id('afip-arca-conectado-aviso-fallo')).toHaveTextContent('Dejamos el que ya tenías.');
    });

    it('si el pedido llegó tarde, después de decir que no arrancó, el error se borra', async () => {
      await abrirCortable();
      conectar = corte;
      await enviarClave();
      await avanzar(0);
      expect(id('afip-arca-error')).toHaveTextContent(ERROR_ENVIO);
      estado = { ...estado, onboarding: EN_CURSO };
      await act(async () => {
        tocar('afip-perfil-guardar');
      });
      await avanzar(0);
      expect(id('afip-arca-progreso-paso')).toBeInTheDocument();
      expect(screen.queryByText(ERROR_ENVIO)).toBeNull();
    });

    it('(r) comprueba en el ambiente del alta, no en el activo', async () => {
      await abrir({ ambiente: 'prod', onboarding: fallo({ accion: 'comprobar', ambiente: 'dev' }) });
      await act(async () => {
        tocar('afip-arca-comprobar');
      });
      expect(cuerpo('/afip/comprobar').ambiente).toBe('dev');
    });

    it('(s) una falla de otro ambiente no ofrece comprobar sobre el que factura', async () => {
      await abrir({ conectado: true, puede_facturar: true, onboarding: fallo({ accion: 'comprobar', ambiente: 'dev' }) });
      expect(id('afip-arca-conectado-aviso-fallo')).toBeInTheDocument();
      expect(screen.queryByTestId('afip-arca-comprobar')).toBeNull();
    });
  });
});
