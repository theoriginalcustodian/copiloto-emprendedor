import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configurarApi, type HttpPort, type PeticionHttp, type RespuestaHttp } from '@copiloto/core';

import { tokensDePrueba } from '../../../../../packages/core/src/api/facturaRepetida.fake';
import { api } from '../../lib/api';
import { PantallaFacturacion } from './PantallaFacturacion';

/** El dictado viaja por la capa de red de la web, no por el core. */
vi.mock('../../lib/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../lib/api')>();
  return { ...original, api: { ...original.api, sendChat: vi.fn(), getReply: vi.fn() } };
});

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
    demoraConfirmar: 0,
    cortarConfirmar: false,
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
      await dormir(s.demoraConfirmar);
      if (s.cortarConfirmar) throw new Error('se cortó la red');
      Object.assign(f!, { estado: 'entregada', terminado: true, token_confirmacion: null, vence: null, resultado: { ok: true, duplicado: false, cae: '74', cae_vto: '2027-01-14', nro: 46, tipo_cbte: 11, punto_venta: 1 } });
      if (!s.atraso) s.lista = s.lista.filter((x) => x.factura_id !== id);
      return respuesta(200, { ok: true, aceptado: true });
    }
    if (p.metodo !== 'GET') return respuesta(404, {});
    s.leidas.push(id!);
    await dormir(s.demora[id!] ?? 0);
    return f ? respuesta(200, JSON.parse(JSON.stringify(f))) : respuesta(404, { detail: 'factura no encontrada' });
  };
  return s;
}

describe('PantallaFacturacion (web) — pendientes de emitir (E1.182)', () => {
  let s: ReturnType<typeof servidor>;
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.localStorage.clear();
    s = servidor();
    configurarApi({ http: s.http, tokens: tokensDePrueba });
  });
  afterEach(() => vi.useRealTimers());

  const pasar = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const tocar = async (id: string) => {
    fireEvent.click(screen.getByTestId(id));
    await pasar(30);
  };
  const montar = async () => {
    const r = render(<PantallaFacturacion />);
    await screen.findByTestId('facturacion-nueva-factura-pill');
    await pasar(30);
    return r;
  };
  const ver = (id: string) => screen.queryByTestId(id);
  const filaDe = (id: string) => screen.getByTestId(`${LISTA}-fila-${id}`);
  const abrir = (id: string) => tocar(`${LISTA}-abrir-${id}`);
  const pendiente = (id: string, situacion = 'no_salio', extra: Record<string, unknown> = {}) => {
    s.lista.push(fila(id, situacion, situacion === 'no_salio' ? { aviso: AVISO } : {}));
    s.facturas[id] = factura(`Cliente ${id}`, situacion === 'no_salio' ? { aviso_no_salio: AVISO, intentos_sin_salir: 1, ...extra } : extra);
  };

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
    const orden = screen.getAllByTestId(new RegExp(`^${LISTA}-fila-`)).map((e) => e.getAttribute('data-testid')!.split('-fila-')[1]);
    expect(orden).toEqual(['nosalioAntes', 'nosalio', 'venc', 'tarde', 'emite', 'raro']);
    const boton = (id: string) => ver(`${LISTA}-abrir-${id}`)?.textContent ?? null;
    expect(filaDe('nosalio')).toHaveTextContent('Pendiente de emitir');
    expect(filaDe('nosalio')).toHaveTextContent(AVISO);
    expect(filaDe('nosalio')).toHaveTextContent(`Se guarda hasta ${PLAZO}.`);
    expect(boton('nosalio')).toBe('Reintentar');
    expect(filaDe('tarde')).toHaveTextContent('Sin terminar. Se guarda hasta el miércoles 6/1 a las 9:00.');
    expect(boton('tarde')).toBe('Seguir');
    expect(filaDe('emite')).toHaveTextContent('Se está emitiendo.');
    expect(boton('emite')).toBe('Ver');
    expect(filaDe('venc')).toHaveTextContent('Venció sin emitirse el sábado 2/1 a las 0:00. Si todavía no la facturaste, cargala de nuevo.');
    expect(boton('venc')).toBeNull();
    expect(filaDe('raro')).toHaveTextContent('Sin cliente');
    expect(filaDe('raro')).toHaveTextContent('Sin total');
    expect(filaDe('raro')).not.toHaveTextContent('$');
    expect(filaDe('raro')).toHaveTextContent(/Sin terminar\.(?!.*Se guarda)/);
    expect(boton('raro')).toBe('Seguir');
  });

  it('(b) «Reintentar» abre esa factura en el resumen y no confirma; el botón del resumen confirma una vez', async () => {
    pendiente('a');
    pendiente('b');
    await montar();
    // La factura se arma arriba de la pantalla: al abrirla desde la lista hay que llevar la vista ahí.
    let altura = 900;
    Object.defineProperty(screen.getByTestId('pantalla-facturacion'), 'scrollTop', {
      get: () => altura,
      set: (v: number) => (altura = v),
    });
    await abrir('b');
    expect(altura).toBe(0);
    expect(screen.getByTestId(`${BASE}-item-0`)).toHaveTextContent('Trabajo de Cliente b');
    expect(screen.getByTestId(`${BASE}-no-salio`)).toHaveTextContent(AVISO);
    expect(ver(`${BASE}-ambiente-prod`)).not.toBeNull();
    expect(ver(LISTA)).toBeNull();
    await pasar(8000);
    expect(s.confirmados).toEqual([]);
    await tocar(`${BASE}-confirmar`);
    await pasar(3000);
    expect(s.confirmados).toEqual(['b']);
    expect(s.creadas).toBe(0);
  });

  it('(c) doble toque en la fila: se abre una vez y no se crea ninguna factura', async () => {
    pendiente('a');
    await montar();
    const boton = screen.getByTestId(`${LISTA}-abrir-a`);
    fireEvent.click(boton);
    fireEvent.click(boton);
    await pasar(500);
    expect(screen.getByTestId(BASE)).toBeInTheDocument();
    expect(s.leidas.filter((x) => x === 'a')).toHaveLength(1);
    expect(s.creadas).toBe(0);
  });

  it('(d) al volver después de emitirla ya no está; la lista se relee a los 2 segundos', async () => {
    pendiente('a');
    await montar();
    await abrir('a');
    // El servidor puede atrasarse: la primera lectura después de emitir todavía la trae.
    const vieja = [...s.lista];
    await tocar(`${BASE}-confirmar`);
    s.lista = vieja;
    await pasar(500);
    await tocar(VOLVER);
    s.lista = [];
    await pasar(2500);
    expect(ver(LISTA)).toBeNull();
  });

  it('(d) «Volver a la lista» pregunta en los tres pasos de carga y vuelve directo desde el resumen', async () => {
    pendiente('datos', 'sin_terminar', { estado: 'borrador', token_confirmacion: null });
    pendiente('items', 'sin_terminar', { estado: 'datos_venta_ok', token_confirmacion: null });
    pendiente('cli', 'sin_terminar', { estado: 'items_ok', token_confirmacion: null });
    pendiente('res', 'sin_terminar');
    await montar();
    for (const [id, paso] of [['datos', 'datos-venta'], ['items', 'items'], ['cli', 'cliente']] as const) {
      await abrir(id);
      expect(ver(`facturacion-paso-${paso}`)).not.toBeNull();
      await tocar(VOLVER);
      expect(screen.getByTestId('facturacion-volver-pregunta')).toHaveTextContent('Si escribiste algo en este paso y no lo guardaste, se pierde.');
      await tocar('facturacion-volver-seguir');
      expect(ver(`facturacion-paso-${paso}`)).not.toBeNull();
      await tocar(VOLVER);
      await tocar('facturacion-volver-confirmar');
      expect(ver(LISTA)).not.toBeNull();
      expect(ver(`facturacion-paso-${paso}`)).toBeNull();
    }
    await abrir('res');
    await tocar(VOLVER);
    expect(ver('facturacion-volver-pregunta')).toBeNull();
    expect(ver(LISTA)).not.toBeNull();
    expect(s.confirmados).toEqual([]);
  });

  it('(d) «Volver a la lista» está en una que se abrió emitiéndose', async () => {
    pendiente('a', 'emitiendo', { estado: 'emitiendo', token_confirmacion: null });
    await montar();
    await abrir('a');
    expect(ver('facturacion-paso-emitiendo')).not.toBeNull();
    await tocar(VOLVER);
    expect(ver(LISTA)).not.toBeNull();
  });

  it('(d) no está mientras se manda la propia confirmación ni sin saber si entró', async () => {
    pendiente('a');
    s.demoraConfirmar = 3000;
    s.cortarConfirmar = true;
    await montar();
    await abrir('a');
    expect(ver(VOLVER)).not.toBeNull();
    await tocar(`${BASE}-confirmar`);
    expect(ver(VOLVER)).toBeNull();
    await pasar(20000);
    expect(screen.getByTestId(`${BASE}-aviso-no-op`)).toHaveTextContent('No sabemos');
    expect(ver(VOLVER)).toBeNull();
  });

  it('(d) al volver a la lista se relee otra vez a los 2 segundos, sin que nadie toque nada', async () => {
    pendiente('a');
    await montar();
    await abrir('a');
    await tocar(VOLVER);
    await pasar(500);
    expect(ver(`${LISTA}-fila-a`)).not.toBeNull();
    s.lista = [];
    await pasar(2000);
    expect(ver(LISTA)).toBeNull();
  });

  it('(d) una respuesta vieja de la lista no pisa a una más nueva', async () => {
    s.lista = [fila('vieja', 'sin_terminar')];
    s.demorasLista = [3000];
    await montar();
    s.lista = [fila('nueva', 'sin_terminar')];
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    await pasar(4000);
    expect(ver(`${LISTA}-fila-nueva`)).not.toBeNull();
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
    expect(ver(`${LISTA}-error`)).not.toBeNull();
    expect(ver(`${LISTA}-fila-b`)).not.toBeNull();
    expect(ver(`${LISTA}-fila-a`)).toBeNull();
    // Abrir otra y volver, sin poder releer, no la trae de nuevo.
    await abrir('b');
    await tocar(VOLVER);
    await pasar(3000);
    expect(ver(`${LISTA}-fila-b`)).not.toBeNull();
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
    expect(ver('facturacion-comprobante')).not.toBeNull();
    expect(ver(`${LISTA}-error`)).not.toBeNull();
    expect(ver(`${LISTA}-fila-a`)).toBeNull();
    expect(ver(`${LISTA}-fila-b`)).not.toBeNull();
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
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await pasar(100);
    expect(ver(`${LISTA}-fila-presu-12`)).not.toBeNull();
  });

  it('(o) una lectura que contesta justo cuando se la ve terminar no tapa lo que trae la siguiente', async () => {
    s.lista = [fila('a', 'sin_terminar')];
    s.facturas.a = factura('Cliente a', { estado: 'cancelada', motivo_codigo: 'dictado_vencido', terminado: true, token_confirmacion: null, vence: null });
    await montar();
    s.demorasLista = [60];
    s.demora.a = 60;
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    s.lista = [fila('a', 'vencida')];
    fireEvent.click(screen.getByTestId(`${LISTA}-abrir-a`));
    await pasar(100);
    s.listaFalla = 503;
    await pasar(3000);
    expect(ver(`${LISTA}-error`)).not.toBeNull();
    expect(ver(`${LISTA}-fila-a`)).not.toBeNull();
  });

  it('(l) la que se vio vencer figura como vencida cuando el servidor ya lo dice', async () => {
    s.lista = [fila('a', 'sin_terminar')];
    s.facturas.a = factura('Cliente a', { estado: 'cancelada', motivo_codigo: 'dictado_vencido', terminado: true, token_confirmacion: null, vence: null });
    await montar();
    s.lista = [fila('a', 'vencida')];
    await abrir('a');
    await pasar(3000);
    expect(ver(`${LISTA}-fila-a`)).not.toBeNull();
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
    expect(ver(`${LISTA}-sin-leer`)).not.toBeNull();
    expect(ver(`${LISTA}-hay-mas`)).not.toBeNull();
  });

  it('(m) «Volver a la lista» desde una terminada relee al momento y a los 2 segundos', async () => {
    s.lista = [fila('a', 'sin_terminar')];
    s.facturas.a = factura('Cliente a', { estado: 'cancelada', terminado: true, token_confirmacion: null, vence: null });
    await montar();
    await abrir('a');
    await pasar(5000);
    s.lista = [fila('b', 'sin_terminar')];
    await tocar(VOLVER);
    expect(ver(`${LISTA}-fila-b`)).not.toBeNull();
    s.lista = [fila('c', 'sin_terminar')];
    await pasar(2000);
    expect(ver(`${LISTA}-fila-c`)).not.toBeNull();
  });

  it('(m) lo mismo si Facturación se abrió con esa factura', async () => {
    s.facturas.a = factura('Cliente a', { estado: 'cancelada', terminado: true, token_confirmacion: null, vence: null });
    render(<PantallaFacturacion facturaIdInicial="a" />);
    await pasar(5000);
    await tocar(VOLVER);
    s.lista = [fila('c', 'sin_terminar')];
    await pasar(2000);
    expect(ver(`${LISTA}-fila-c`)).not.toBeNull();
  });

  it('(e) si no se pudo leer lo dice, conserva lo mostrado y «Volver a leer» la trae; con 404 no hay sección', async () => {
    s.listaFalla = 503;
    const { unmount } = await montar();
    expect(screen.getByTestId(`${LISTA}-error`)).toHaveTextContent('No pudimos leer tus facturas pendientes.');
    s.listaFalla = null;
    s.lista = [fila('a', 'sin_terminar')];
    await tocar(`${LISTA}-releer`);
    expect(ver(`${LISTA}-error`)).toBeNull();
    expect(filaDe('a')).toBeInTheDocument();
    s.listaFalla = 503;
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await pasar(100);
    expect(ver(`${LISTA}-error`)).not.toBeNull();
    expect(filaDe('a')).toBeInTheDocument();
    unmount();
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

  it('(g) no está con una factura a medio armar ni con la cuenta bloqueada', async () => {
    s.lista = [fila('a', 'sin_terminar')];
    const { unmount } = await montar();
    expect(ver(LISTA)).not.toBeNull();
    await tocar('facturacion-nueva-factura-pill');
    await pasar(3000);
    expect(ver(LISTA)).toBeNull();
    unmount();
    s.puedeFacturar = false;
    render(<PantallaFacturacion />);
    await pasar(500);
    expect(ver(LISTA)).toBeNull();
  });

  it('(h) abrir otra mientras la primera se lee: queda la última, sin nada de la anterior', async () => {
    pendiente('lenta');
    pendiente('otra', 'sin_terminar', { estado: 'items_ok', receptor: null, datos_venta: null, token_confirmacion: null });
    s.demora.lenta = 5000;
    await montar();
    await abrir('lenta');
    await tocar(VOLVER);
    await abrir('otra');
    await pasar(8000);
    expect(screen.getByTestId('facturacion-paso-cliente')).toBeInTheDocument();
    expect(screen.getByTestId('facturacion-paso-cliente-nombre')).toHaveValue('');
    expect(screen.queryByText(/Trabajo de Cliente lenta/)).toBeNull();
  });

  it('(h) entrando por «Completar a mano» tampoco queda nada de la que se estaba mirando', async () => {
    pendiente('a');
    s.facturas['fac-7'] = factura('Dictada', { estado: 'items_ok', receptor: null, datos_venta: null, token_confirmacion: null });
    vi.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-1', accepted: true, session_id: 'dictado:factura:sid-1' });
    const card = { kind: 'factura_propuesta', data: { factura_id: 'fac-7', faltantes: ['receptor'], items: [], cliente: null, total: 150000, tipo_comprobante: 'FACTURA_C' } };
    vi.mocked(api.getReply).mockResolvedValue({ next_id: 3, replies: [{ id: 3, text: '', card: card as never }] });
    await montar();
    await abrir('a');
    await tocar(VOLVER);
    const campo = screen.getByPlaceholderText('Pedile una factura al copiloto…');
    fireEvent.change(campo, { target: { value: 'facturá 150 mil' } });
    fireEvent.keyDown(campo, { key: 'Enter' });
    await pasar(3000);
    await tocar('factura-propuesta-completar');
    await pasar(500);
    expect(screen.getByTestId('facturacion-paso-cliente-nombre')).toHaveValue('');
    expect(screen.queryByText(/Trabajo de Cliente a/)).toBeNull();
    expect(s.creadas).toBe(0);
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
    expect(screen.getByTestId(`${BASE}-cliente-no-disponible`)).toBeInTheDocument();
    expect(screen.getByTestId(`${BASE}-datos-venta-no-disponible`)).toBeInTheDocument();
    expect(s.confirmados).toEqual(['a']);
  });

  it('(i) una que ya no existe lo dice y se vuelve a la lista; una vencida no se llama cancelada', async () => {
    s.lista = [fila('ida', 'sin_terminar'), fila('venc', 'sin_terminar')];
    s.facturas.venc = factura('Cliente venc', { estado: 'cancelada', motivo_codigo: 'dictado_vencido', terminado: true, token_confirmacion: null, vence: null });
    await montar();
    await abrir('ida');
    await pasar(500);
    expect(screen.getByTestId('facturacion-ya-no-esta')).toHaveTextContent('Esta factura ya no está. Fijate en Mis comprobantes si salió.');
    expect(ver('facturacion-error-borrador')).toBeNull();
    await tocar(VOLVER);
    expect(ver(LISTA)).not.toBeNull();
    await abrir('venc');
    await pasar(500);
    expect(screen.getByTestId('facturacion-vencida')).toHaveTextContent('Esta factura venció sin emitirse.');
    expect(screen.queryByText('Factura cancelada')).toBeNull();
  });
});
