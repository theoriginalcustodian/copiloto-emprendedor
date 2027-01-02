import { act, fireEvent, render, screen } from '@testing-library/react-native';

import { configurarApi, type HttpPort, type PeticionHttp, type RespuestaHttp } from '@copiloto/core';

import { tokensDePrueba } from '../../../../../packages/core/src/api/facturaRepetida.fake';
import { atras, preguntas, simularSalida } from '../../navegacion/pruebaSinGuardar';
import { ThemeProvider } from '../../theme/ThemeProvider';
import { PantallaFacturacion } from './PantallaFacturacion';

const mockAlEnfocar = { actual: null as null | (() => void) };
jest.mock('expo-router', () => {
  const { useEffect } = require('react');
  return {
    router: { push: jest.fn(), back: jest.fn(), dismissAll: jest.fn() },
    useFocusEffect: (cb: () => void) => {
      if (String(cb).includes('cargar')) mockAlEnfocar.actual = cb;
      useEffect(cb, [cb]);
    },
  };
});
const mockDictar = jest.fn(async (_t: string): Promise<{ facturaId: string } | null> => null);
jest.mock('./useDictadoFactura', () => ({
  useDictadoFactura: () => ({ ocupado: false, pregunta: null, aviso: null, dictar: (t: string) => mockDictar(t) }),
}));

const BASE = 'facturacion-paso-resumen';
const LISTA = 'facturacion-pendientes';
const VOLVER = 'facturacion-volver-lista';
const AVISO = 'ARCA no está respondiendo y no se emitió nada.';
const VENCE = '2027-01-04T21:30:00+00:00'; // lunes 4/1, 18:30 en Argentina
const PLAZO = 'el lunes 4/1 a las 18:30';

const factura = (nombre: string, extra: Record<string, unknown> = {}) => ({
  estado: 'esperando_confirmacion',
  faltantes: [] as unknown[],
  items: [{ clave: 'c-1', descripcion: `Trabajo de ${nombre}`, cantidad: '1', precio_unitario: '100', subtotal: '100.00' }],
  total: '100.00',
  token_confirmacion: 'tok-1' as string | null,
  resultado: null as unknown,
  pdf: null,
  receptor: { condicion_iva: 5, tipo_doc: 80, nro_doc: '20304050607', nombre, domicilio: '-' },
  datos_venta: { fecha: '2026-11-02', concepto: 1, condicion_venta: 'contado' },
  motivo: null as string | null,
  motivo_codigo: null as string | null,
  aviso_no_salio: null as string | null,
  intentos_sin_salir: 0,
  ambiente: 'prod',
  vence: VENCE as string | null,
  terminado: false,
  ...extra,
});
const fila = (id: string, situacion: string, extra: Record<string, unknown> = {}) => ({
  factura_id: id, situacion, cliente: `Cliente ${id}`, total: '100.00', aviso: null as string | null, vence: VENCE, ...extra,
});

const respuesta = (status: number, body: unknown): RespuestaHttp => ({ ok: status < 300, status, json: async () => body });
const dormir = (ms: number) => new Promise<void>((listo) => setTimeout(listo, ms));

function servidor() {
  const s = {
    lista: [] as ReturnType<typeof fila>[],
    sinLeer: 0,
    hayMas: false,
    /** `null` = contesta bien. */
    listaFalla: null as null | number,
    /** Demora de cada pedido de la lista, en orden. */
    demorasLista: [] as number[],
    /** El servidor sigue trayendo la que ya se emitió. */
    atraso: false,
    facturas: {} as Record<string, ReturnType<typeof factura>>,
    demora: {} as Record<string, number>,
    confirmados: [] as string[],
    creadas: 0,
    leidas: [] as string[],
    puedeFacturar: true,
    http: {} as HttpPort,
  };
  s.http.enviar = async (p: PeticionHttp) => {
    if (p.path.startsWith('/afip/estado')) {
      return respuesta(200, { cuit: '20111111112', conectado: true, ws_autorizados: ['wsfe'], perfil_completo: true, puede_facturar: s.puedeFacturar, ambiente: 'prod', onboarding: null });
    }
    if (p.path === '/afip/facturas/pendientes') {
      if (s.listaFalla !== null) return respuesta(s.listaFalla, {});
      // Lo que había al pedirla: una respuesta lenta llega vieja.
      const foto = [...s.lista];
      const demora = s.demorasLista.shift();
      if (demora) await dormir(demora);
      return respuesta(200, { facturas: foto, sin_leer: s.sinLeer, hay_mas: s.hayMas });
    }
    if (p.path === '/afip/facturas' && p.metodo === 'POST') {
      s.creadas += 1;
      s.facturas.nueva = factura('Nueva', { estado: 'borrador', items: [], receptor: null, datos_venta: null });
      return respuesta(200, { ok: true, factura_id: 'nueva' });
    }
    const m = /^\/afip\/facturas\/([^/]+)(\/.*)?$/.exec(p.path);
    if (!m) return respuesta(404, {});
    const [, id, resto] = m;
    const f = s.facturas[id!];
    if (resto === '/confirmar') {
      s.confirmados.push(id!);
      Object.assign(f!, { estado: 'entregada', terminado: true, token_confirmacion: null, vence: null, resultado: { ok: true, duplicado: false, cae: '74', cae_vto: '2027-01-14', nro: 46, tipo_cbte: 11, punto_venta: 1 } });
      if (!s.atraso) s.lista = s.lista.filter((x) => x.factura_id !== id);
      return respuesta(200, { ok: true, aceptado: true });
    }
    if (resto === '/cliente') {
      const c = p.cuerpoJson as { condicion_iva: number; tipo_doc: number; nro_doc: string; nombre: string };
      Object.assign(f!, { estado: 'esperando_confirmacion', token_confirmacion: 'tok-2', receptor: { ...c, nombre: c.nombre || 'Consumidor Final', nro_doc: c.nro_doc || '0', domicilio: '-' } });
      return respuesta(200, { ok: true });
    }
    if (p.metodo !== 'GET') return respuesta(404, {});
    s.leidas.push(id!);
    await dormir(s.demora[id!] ?? 0);
    return f ? respuesta(200, JSON.parse(JSON.stringify(f))) : respuesta(404, { detail: 'factura no encontrada' });
  };
  return s;
}

simularSalida();

describe('PantallaFacturacion (mobile) — pendientes de emitir (E1.182)', () => {
  let s: ReturnType<typeof servidor>;
  beforeEach(() => {
    jest.useFakeTimers();
    s = servidor();
    configurarApi({ http: s.http, tokens: tokensDePrueba });
  });
  afterEach(() => jest.useRealTimers());

  const pasar = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
  const tocar = async (id: string) => {
    await fireEvent.press(screen.getByTestId(id));
    await pasar(30);
  };
  const montar = async () => {
    const r = await render(<ThemeProvider><PantallaFacturacion /></ThemeProvider>);
    await pasar(100);
    return r;
  };
  const ver = (id: string) => screen.queryByTestId(id);
  const abrir = (id: string) => tocar(`${LISTA}-abrir-${id}`);
  const pendiente = (id: string, situacion = 'no_salio', extra: Record<string, unknown> = {}) => {
    s.lista.push(fila(id, situacion, situacion === 'no_salio' ? { aviso: AVISO } : {}));
    s.facturas[id] = factura(`Cliente ${id}`, situacion === 'no_salio' ? { aviso_no_salio: AVISO, intentos_sin_salir: 1, ...extra } : extra);
  };
  const enFila = (id: string, texto: string | RegExp) => expect(screen.getByTestId(`${LISTA}-fila-${id}`)).toHaveTextContent(texto, { exact: false });

  it('(a) cada situación con su texto y su botón, el orden y los datos que no se saben', async () => {
    s.lista = [
      fila('tarde', 'sin_terminar', { vence: '2027-01-06T12:00:00+00:00' }),
      fila('emite', 'emitiendo', { vence: null }),
      fila('venc', 'vencida', { vence: '2027-01-02T03:00:00+00:00' }),
      fila('raro', 'otra_cosa', { vence: null, cliente: null, total: null }),
      fila('nosalio', 'no_salio', { aviso: AVISO }),
      fila('nosalioAntes', 'no_salio', { aviso: AVISO, vence: '2027-01-02T12:00:00+00:00' }),
    ];
    await montar();
    const orden = screen.getAllByTestId(new RegExp(`^${LISTA}-fila-`)).map((e) => String(e.props.testID).split('-fila-')[1]);
    expect(orden).toEqual(['nosalioAntes', 'nosalio', 'venc', 'tarde', 'emite', 'raro']);
    enFila('nosalio', 'Pendiente de emitir');
    enFila('nosalio', AVISO);
    enFila('nosalio', `Se guarda hasta ${PLAZO}.`);
    enFila('nosalio', 'Reintentar');
    enFila('tarde', 'Sin terminar. Se guarda hasta el miércoles 6/1 a las 9:00.');
    enFila('tarde', 'Seguir');
    enFila('emite', 'Se está emitiendo.');
    enFila('emite', 'Ver');
    enFila('venc', 'Venció sin emitirse el sábado 2/1 a las 0:00. Si todavía no la facturaste, cargala de nuevo.');
    expect(ver(`${LISTA}-abrir-venc`)).toBeNull();
    enFila('raro', 'Sin cliente');
    enFila('raro', 'Sin total');
    expect(screen.getByTestId(`${LISTA}-fila-raro`)).not.toHaveTextContent('$', { exact: false });
    expect(screen.getByTestId(`${LISTA}-fila-raro`)).not.toHaveTextContent('Se guarda', { exact: false });
  });

  it('(b) y (c) «Reintentar» abre esa factura una vez, sin confirmar; el botón del resumen confirma una vez', async () => {
    pendiente('a');
    pendiente('b');
    await montar();
    const boton = screen.getByTestId(`${LISTA}-abrir-b`);
    await fireEvent.press(boton);
    await fireEvent.press(boton);
    await pasar(500);
    expect(screen.getByTestId(`${BASE}-item-0`)).toHaveTextContent('Trabajo de Cliente b', { exact: false });
    expect(screen.getByTestId(`${BASE}-no-salio`)).toHaveTextContent(AVISO, { exact: false });
    expect(ver(`${BASE}-ambiente-prod`)).toBeTruthy();
    expect(ver(LISTA)).toBeNull();
    expect(s.leidas.filter((x) => x === 'b')).toHaveLength(1);
    await pasar(8000);
    expect(s.confirmados).toEqual([]);
    await tocar(`${BASE}-confirmar`);
    await pasar(3000);
    expect(s.confirmados).toEqual(['b']);
    expect(s.creadas).toBe(0);
  });

  it('(d) al volver después de emitirla ya no está; la lista se relee a los 2 segundos', async () => {
    pendiente('a');
    await montar();
    await abrir('a');
    const vieja = [...s.lista];
    await tocar(`${BASE}-confirmar`);
    // El servidor puede atrasarse: la primera lectura después de emitir todavía la trae.
    s.lista = vieja;
    await pasar(500);
    s.lista = [];
    await pasar(2500);
    expect(ver(LISTA)).toBeNull();
  });

  it('(d) al volver a la lista se relee otra vez a los 2 segundos, sin que nadie toque nada', async () => {
    pendiente('a');
    await montar();
    await abrir('a');
    await atras();
    await pasar(500);
    expect(ver(`${LISTA}-fila-a`)).toBeTruthy();
    s.lista = [];
    await pasar(2000);
    expect(ver(LISTA)).toBeNull();
  });

  it('(d) una respuesta vieja de la lista no pisa a una más nueva', async () => {
    s.lista = [fila('vieja', 'sin_terminar')];
    s.demorasLista = [3000];
    await montar();
    s.lista = [fila('nueva', 'sin_terminar')];
    await act(async () => mockAlEnfocar.actual?.());
    await pasar(4000);
    expect(ver(`${LISTA}-fila-nueva`)).toBeTruthy();
    expect(ver(`${LISTA}-fila-vieja`)).toBeNull();
  });

  it.each([
    ['emitida, todavía sin PDF', { estado: 'emitida', terminado: false, token_confirmacion: null, vence: null, resultado: { ok: true, duplicado: false, cae: '74', cae_vto: '2027-01-14', nro: 46, tipo_cbte: 11, punto_venta: 1 } }],
    ['cancelada', { estado: 'cancelada', terminado: true, token_confirmacion: null, vence: null }],
    ['vencida', { estado: 'cancelada', motivo_codigo: 'dictado_vencido', terminado: true, token_confirmacion: null, vence: null }],
    ['rechazada', { estado: 'rechazada', motivo: 'no', terminado: true, token_confirmacion: null, vence: null }],
  ])('(l) %s y a la vista: no figura como pendiente, tampoco si no se puede releer', async (_caso, estado) => {
    pendiente('b', 'sin_terminar');
    s.lista.push(fila('a', 'emitiendo'));
    s.facturas.a = factura('Cliente a', estado);
    await montar();
    s.listaFalla = 503;
    await abrir('a');
    await pasar(3000);
    expect(ver(`${LISTA}-error`)).toBeTruthy();
    expect(ver(`${LISTA}-fila-b`)).toBeTruthy();
    expect(ver(`${LISTA}-fila-a`)).toBeNull();
    // Abrir otra y volver, sin poder releer, no la trae de nuevo.
    await abrir('b');
    await atras();
    await pasar(3000);
    expect(ver(`${LISTA}-fila-b`)).toBeTruthy();
    expect(ver(`${LISTA}-fila-a`)).toBeNull();
  });

  it('(l) recién emitida ahí mismo y sin poder releer: no figura como pendiente, las demás sí', async () => {
    pendiente('a');
    pendiente('b', 'sin_terminar');
    await montar();
    await abrir('a');
    s.listaFalla = 503;
    await tocar(`${BASE}-confirmar`);
    await pasar(3000);
    expect(ver('facturacion-comprobante')).toBeTruthy();
    expect(ver(`${LISTA}-error`)).toBeTruthy();
    expect(ver(`${LISTA}-fila-a`)).toBeNull();
    expect(ver(`${LISTA}-fila-b`)).toBeTruthy();
  });

  it('(o) la que se vio cancelar y se reabrió desde otro lado con el mismo id vuelve a figurar al releer', async () => {
    s.lista = [fila('presu-12', 'sin_terminar')];
    s.facturas['presu-12'] = factura('Cliente a', { estado: 'cancelada', terminado: true, token_confirmacion: null, vence: null });
    await montar();
    s.lista = [];
    await abrir('presu-12');
    await pasar(3000);
    expect(ver(LISTA)).toBeNull();
    s.lista = [fila('presu-12', 'sin_terminar')];
    await act(async () => mockAlEnfocar.actual?.());
    await pasar(100);
    expect(ver(`${LISTA}-fila-presu-12`)).toBeTruthy();
  });

  it('(o) una lectura que contesta justo cuando se la ve terminar no tapa lo que trae la siguiente', async () => {
    s.lista = [fila('a', 'sin_terminar')];
    s.facturas.a = factura('Cliente a', { estado: 'cancelada', motivo_codigo: 'dictado_vencido', terminado: true, token_confirmacion: null, vence: null });
    await montar();
    s.demorasLista = [60];
    s.demora.a = 60;
    await act(async () => mockAlEnfocar.actual?.());
    s.lista = [fila('a', 'vencida')];
    await fireEvent.press(screen.getByTestId(`${LISTA}-abrir-a`));
    await pasar(100);
    s.listaFalla = 503;
    await pasar(3000);
    expect(ver(`${LISTA}-error`)).toBeTruthy();
    expect(ver(`${LISTA}-fila-a`)).toBeTruthy();
  });

  it('(l) la que se vio vencer figura como vencida cuando el servidor ya lo dice', async () => {
    s.lista = [fila('a', 'sin_terminar')];
    s.facturas.a = factura('Cliente a', { estado: 'cancelada', motivo_codigo: 'dictado_vencido', terminado: true, token_confirmacion: null, vence: null });
    await montar();
    s.lista = [fila('a', 'vencida')];
    await abrir('a');
    await pasar(3000);
    expect(ver(`${LISTA}-fila-a`)).toBeTruthy();
    expect(ver(`${LISTA}-abrir-a`)).toBeNull();
  });

  it('(l) ocultar una no toca «sin leer» ni «hay más»', async () => {
    s.sinLeer = 2;
    s.hayMas = true;
    s.lista = [fila('a', 'emitiendo')];
    s.facturas.a = factura('Cliente a', { estado: 'cancelada', terminado: true, token_confirmacion: null, vence: null });
    await montar();
    s.listaFalla = 503;
    await abrir('a');
    await pasar(3000);
    expect(ver(`${LISTA}-fila-a`)).toBeNull();
    expect(ver(`${LISTA}-sin-leer`)).toBeTruthy();
    expect(ver(`${LISTA}-hay-mas`)).toBeTruthy();
  });

  it('(n) el dictado que devuelve la factura que se acaba de terminar la vuelve a leer, sin quedar cargando', async () => {
    s.lista = [fila('a', 'sin_terminar')];
    s.facturas.a = factura('Cliente a', { estado: 'cancelada', terminado: true, token_confirmacion: null, vence: null });
    mockDictar.mockResolvedValue({ facturaId: 'a' });
    await montar();
    await abrir('a');
    await fireEvent.changeText(screen.getByTestId('chat-composer'), 'facturá 100');
    await tocar('chat-enviar');
    await pasar(1000);
    expect(mockDictar).toHaveBeenCalledTimes(1);
    expect(ver('facturacion-cargando')).toBeNull();
    expect(ver('facturacion-cancelada')).toBeTruthy();
  });

  it('(d) se relee al volver a la pantalla y al deslizar', async () => {
    await montar();
    expect(ver(LISTA)).toBeNull();
    s.lista = [fila('a', 'sin_terminar')];
    await act(async () => mockAlEnfocar.actual?.());
    await pasar(30);
    expect(ver(`${LISTA}-fila-a`)).toBeTruthy();
    s.lista = [fila('b', 'sin_terminar')];
    await act(async () => {
      await screen.getByTestId('facturacion-lista').props.refreshControl.props.onRefresh();
    });
    expect(ver(`${LISTA}-fila-b`)).toBeTruthy();
    expect(ver(`${LISTA}-fila-a`)).toBeNull();
  });

  it('(e) si no se pudo leer lo dice, conserva lo mostrado y «Volver a leer» la trae', async () => {
    s.listaFalla = 503;
    await montar();
    expect(screen.getByTestId(`${LISTA}-error`)).toHaveTextContent('No pudimos leer tus facturas pendientes.');
    s.listaFalla = null;
    s.lista = [fila('a', 'sin_terminar')];
    await tocar(`${LISTA}-releer`);
    expect(ver(`${LISTA}-error`)).toBeNull();
    s.listaFalla = 503;
    await act(async () => mockAlEnfocar.actual?.());
    await pasar(30);
    expect(ver(`${LISTA}-error`)).toBeTruthy();
    expect(ver(`${LISTA}-fila-a`)).toBeTruthy();
  });

  it('(e) con un servidor anterior (404) no hay sección', async () => {
    s.listaFalla = 404;
    await montar();
    expect(ver(LISTA)).toBeNull();
  });

  it('(f) lo que no se pudo leer y lo que no entra se dicen', async () => {
    s.sinLeer = 2;
    s.hayMas = true;
    await montar();
    expect(screen.getByTestId(`${LISTA}-sin-leer`)).toHaveTextContent('Hay 2 que no pudimos leer ahora.');
    expect(screen.getByTestId(`${LISTA}-hay-mas`)).toHaveTextContent('Hay más facturas sin terminar que las que se ven acá.');
  });

  it('(g) no está con una factura a medio armar', async () => {
    s.lista = [fila('a', 'sin_terminar')];
    await montar();
    expect(ver(LISTA)).toBeTruthy();
    await tocar('facturacion-nueva-factura-pill');
    await pasar(3000);
    expect(ver(LISTA)).toBeNull();
  });

  it('(g) no está con la cuenta bloqueada', async () => {
    s.lista = [fila('a', 'sin_terminar')];
    s.puedeFacturar = false;
    await montar();
    expect(ver(LISTA)).toBeNull();
  });

  it('(h) abrir otra mientras la primera se lee: queda la última, sin nada de la anterior', async () => {
    pendiente('lenta');
    pendiente('otra', 'sin_terminar', { estado: 'items_ok', receptor: null, datos_venta: null, token_confirmacion: null });
    s.demora.lenta = 5000;
    await montar();
    await abrir('lenta');
    // Cargando no hay paso: «atrás» de Android lo atiende el sistema, así que se vuelve desde la que ya cargó.
    await pasar(6000);
    await atras();
    await pasar(30);
    s.demora.lenta = 5000;
    await abrir('lenta');
    await pasar(6000);
    await atras();
    await pasar(30);
    await abrir('otra');
    await pasar(500);
    expect(ver('facturacion-paso-cliente')).toBeTruthy();
    expect(screen.getByTestId('facturacion-paso-cliente-nombre-input').props.value).toBe('');
    expect(screen.queryByText('Trabajo de Cliente lenta', { exact: false })).toBeNull();
    expect(preguntas()).toHaveLength(0);
  });

  it('(h) desde la factura recién emitida, abrir otra no arrastra nada de la anterior', async () => {
    pendiente('a');
    pendiente('otra', 'sin_terminar', { receptor: null, datos_venta: null });
    await montar();
    await abrir('a');
    await tocar(`${BASE}-confirmar`);
    await pasar(3000);
    await abrir('otra');
    await pasar(500);
    expect(screen.getByTestId(`${BASE}-cliente-no-disponible`)).toBeTruthy();
    expect(screen.getByTestId(`${BASE}-datos-venta-no-disponible`)).toBeTruthy();
    expect(s.confirmados).toEqual(['a']);
  });

  it('(i) una que ya no existe lo dice y se vuelve a la lista; una vencida no se llama cancelada', async () => {
    s.lista = [fila('ida', 'sin_terminar'), fila('venc', 'sin_terminar')];
    s.facturas.venc = factura('Cliente venc', { estado: 'cancelada', motivo_codigo: 'dictado_vencido', terminado: true, token_confirmacion: null, vence: null });
    await montar();
    await abrir('ida');
    await pasar(500);
    expect(screen.getByTestId('facturacion-ya-no-esta')).toHaveTextContent('Esta factura ya no está. Fijate en Mis comprobantes si salió.', { exact: false });
    expect(ver('facturacion-error-borrador')).toBeNull();
    await tocar(VOLVER);
    expect(ver(LISTA)).toBeTruthy();
    await abrir('venc');
    await pasar(500);
    expect(screen.getByTestId('facturacion-vencida')).toHaveTextContent('Esta factura venció sin emitirse.', { exact: false });
    expect(screen.queryByText('Factura cancelada')).toBeNull();
  });

  /** Carga algo en esta visita, para que salir pregunte. */
  const guardarCliente = async (vence: string | null) => {
    pendiente('a', 'sin_terminar', { estado: 'items_ok', token_confirmacion: null, vence });
    await montar();
    await abrir('a');
    await tocar('facturacion-paso-cliente-continuar');
    await pasar(5000);
  };

  it('(j) con todo guardado y plazo, al salir dice que queda en «Pendientes de emitir»', async () => {
    await guardarCliente(VENCE);
    await atras();
    const [titulo, texto, botones] = preguntas().at(-1)!;
    expect([titulo, texto]).toEqual(['¿Salir sin emitirla?', `Queda en «Pendientes de emitir» hasta ${PLAZO}.`]);
    expect(botones!.map((b) => b.text)).toEqual(['Seguir cargando', 'Salir']);
    await act(async () => botones![1]!.onPress!());
    await pasar(30);
    expect(ver(`${LISTA}-fila-a`)).toBeTruthy();
  });

  it('(j) con algo escrito sin guardar pregunta como antes, aunque haya plazo', async () => {
    await guardarCliente(VENCE);
    await tocar(`${BASE}-editar`);
    await tocar(`${BASE}-editar-cliente`);
    await fireEvent.changeText(screen.getByTestId('facturacion-paso-cliente-nombre-input'), 'Beto');
    await atras();
    expect(preguntas().at(-1)!.slice(0, 2)).toEqual(['¿Salir sin guardar?', 'Se pierde lo que cargaste.']);
  });

  it('(j) sin plazo del servidor pregunta como antes', async () => {
    await guardarCliente(null);
    await atras();
    expect(preguntas().at(-1)!.slice(0, 2)).toEqual(['¿Salir sin guardar?', 'Se pierde lo que cargaste.']);
  });
});
