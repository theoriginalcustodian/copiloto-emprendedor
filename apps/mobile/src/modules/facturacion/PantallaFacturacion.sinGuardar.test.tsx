/** Facturación: «atrás» no tira el borrador sin avisar, lo viejo no pisa lo nuevo y el gate se relee. */
const mockAlEnfocar: Array<() => void> = [];
jest.mock('expo-router', () => {
  const { useEffect } = require('react');
  return {
    router: { push: jest.fn(), back: jest.fn(), dismissAll: jest.fn() },
    useFocusEffect: (cb: () => void) => {
      if (!mockAlEnfocar.includes(cb)) mockAlEnfocar.push(cb);
      useEffect(cb, [cb]);
    },
  };
});

jest.mock('../../adapters/almacen', () => ({
  almacenClave: {
    leer: jest.fn().mockResolvedValue(null),
    guardar: jest.fn().mockResolvedValue(undefined),
    borrar: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('@copiloto/core', () => ({
  ...jest.requireActual('@copiloto/core'),
  estadoAfip: jest.fn(),
  crearFactura: jest.fn(),
  esperarEstadoEstable: jest.fn(),
  estadoFactura: jest.fn(),
  esperarEcoDelSignal: jest.fn(),
  setDatosVenta: jest.fn(),
  guardarItem: jest.fn(),
  quitarItemYLeer: jest.fn(),
  setCliente: jest.fn(),
  confirmarConTokenFresco: jest.fn(),
  cancelarFactura: jest.fn(),
  listarComprobantes: jest.fn(),
  obtenerComprobante: jest.fn(),
  listarImpagos: jest.fn().mockResolvedValue({ status: 'no_disponible' }),
  leerPortada: jest.fn().mockResolvedValue({ status: 'no_disponible' }),
}));

const mockDictar = jest.fn();
let mockPregunta: string | null = null;
jest.mock('./useDictadoFactura', () => ({
  useDictadoFactura: () => ({ ocupado: false, pregunta: mockPregunta, aviso: null, dictar: mockDictar }),
}));

import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { router } from 'expo-router';

import {
  cancelarFactura,
  confirmarConTokenFresco,
  crearFactura,
  esperarEcoDelSignal,
  esperarEstadoEstable,
  estadoAfip,
  estadoFactura,
  guardarItem,
  listarComprobantes,
  obtenerComprobante,
  quitarItemYLeer,
  setCliente,
  setDatosVenta,
  type EstadoFacturaResp,
} from '@copiloto/core';
import { Alert } from 'react-native';

import { registrarCaptura } from '../../navegacion/capturaEnCurso';
import { atras, preguntas, responder, simularSalida } from '../../navegacion/pruebaSinGuardar';
import { ThemeProvider } from '../../theme/ThemeProvider';
import { PantallaFacturacion } from './PantallaFacturacion';

/** Como el de verdad: con `emitida` o `enDuda` siempre vuelve el estado contra el que comparar. */
const seMando = (r: Awaited<ReturnType<typeof confirmarConTokenFresco>>): typeof confirmarConTokenFresco => async (_id, vista) => ({
  ...r,
  estado: r.estado ?? ({ ...vista, ...(r.emitida ? { estado: 'emitiendo', tokenConfirmacion: null } : {}) } as never),
});


const ITEM = { clave: 'c-1', descripcion: 'Mano de obra', cantidad: '1', precioUnitario: '100.00', subtotal: '100.00' };
const estado = (over: Partial<EstadoFacturaResp> = {}): EstadoFacturaResp => ({
  estado: 'borrador', faltantes: [], items: [], total: '0.00', tokenConfirmacion: null, resultado: null, pdf: null,
  drive: null, receptor: null, datosVenta: null, motivo: null, motivoCodigo: null, terminado: false, ...over,
});
const resumen = (nombre = 'Ana') =>
  estado({
    estado: 'esperando_confirmacion', items: [ITEM], total: '100.00', tokenConfirmacion: 'tok',
    datosVenta: { fecha: '2026-12-01', concepto: 1, condicionVenta: 'Contado' },
    receptor: { condicionIva: 5, tipoDoc: 99, nroDoc: '', nombre, domicilio: '' },
  });
const afip = (puedeFacturar = true) => ({
  status: 'ok' as const, cuit: '20111111112', conectado: true, wsAutorizados: ['wsfe'], perfilCompleto: true,
  puedeFacturar, onboarding: null,
});

simularSalida();
beforeEach(() => {
  mockAlEnfocar.length = 0;
  jest.mocked(router.back).mockClear();
  jest.mocked(estadoAfip).mockReset().mockResolvedValue(afip());
  jest.mocked(crearFactura).mockReset().mockResolvedValue({ status: 'ok', ok: true, facturaId: 'factura-1' });
  jest.mocked(esperarEstadoEstable).mockReset().mockResolvedValue({ estado: estado(), convergio: true });
  jest.mocked(esperarEcoDelSignal).mockReset();
  jest.mocked(setDatosVenta).mockReset().mockResolvedValue({ ok: true });
  jest.mocked(setCliente).mockReset().mockResolvedValue({ ok: true });
  jest.mocked(guardarItem).mockReset();
  jest.mocked(quitarItemYLeer).mockReset();
  jest.mocked(cancelarFactura).mockReset();
  jest.mocked(estadoFactura).mockReset().mockRejectedValue(new Error('red'));
  jest.mocked(confirmarConTokenFresco).mockReset();
  jest.mocked(listarComprobantes).mockReset().mockResolvedValue({ status: 'no_disponible' });
  mockDictar.mockReset();
  mockPregunta = null;
  jest.mocked(obtenerComprobante).mockReset();
});

const ver = (id: string) => screen.queryByTestId(id);
const tocar = async (id: string) => {
  await fireEvent.press(screen.getByTestId(id));
};
const escribir = (id: string, texto: string) => fireEvent.changeText(screen.getByTestId(`${id}-input`), texto);
const enElListado = () => {
  expect(screen.getByTestId('facturacion-nueva-factura-pill')).toBeTruthy();
  for (const p of ['datos-venta', 'items', 'cliente', 'resumen']) expect(ver(`facturacion-paso-${p}`)).toBeNull();
};
const montar = async (facturaIdInicial?: string) => {
  await render(<ThemeProvider><PantallaFacturacion facturaIdInicial={facturaIdInicial} /></ThemeProvider>);
};
const armar = async (inicial = estado()) => {
  jest.mocked(esperarEstadoEstable).mockResolvedValue({ estado: inicial, convergio: true });
  await montar();
  await tocar('facturacion-nueva-factura-pill');
};
const adoptar = async (inicial: EstadoFacturaResp) => {
  jest.mocked(esperarEstadoEstable).mockResolvedValue({ estado: inicial, convergio: true });
  await montar('presu-12');
};
const editar = async (paso: 'datos-venta' | 'items' | 'cliente') => {
  await adoptar(resumen());
  await tocar('facturacion-paso-resumen-editar');
  await tocar(`facturacion-paso-resumen-editar-${paso}`);
};
const CAMPO_ITEMS = 'facturacion-paso-items-descripcion';
const CAMPO_CLIENTE = 'facturacion-paso-cliente-nombre';

it('armado limpio y sin nada cargado: «atrás» deja el listado sin preguntar ni salir', async () => {
  await armar();
  expect(await atras()).toBe(true);
  expect(preguntas()).toHaveLength(0);
  expect(router.back).not.toHaveBeenCalled();
  enElListado();
});

it.each([
  ['datos de venta', estado(), 'facturacion-paso-datos-venta-fecha', '-dia'],
  ['ítems', estado({ estado: 'datos_venta_ok' }), CAMPO_ITEMS, '-input'],
  ['cliente', estado({ estado: 'items_ok', items: [ITEM] }), CAMPO_CLIENTE, '-input'],
])('%s con algo escrito: pregunta; «Descartar» deja el listado', async (_paso, inicial, campo, sufijo) => {
  await armar(inicial);
  await fireEvent.changeText(screen.getByTestId(`${campo}${sufijo}`), '09');
  if (sufijo === '-dia') {
    await fireEvent.changeText(screen.getByTestId(`${campo}-mes`), '12');
    await fireEvent.changeText(screen.getByTestId(`${campo}-anio`), '2026');
  }
  await atras();
  expect(preguntas()).toHaveLength(1);
  await responder('Seguir cargando');
  expect(screen.getByTestId(`${campo}${sufijo}`)).toBeTruthy();
  expect(ver('facturacion-nueva-factura-pill')).toBeNull();
  await atras();
  await responder('Descartar');
  enElListado();
  expect(router.back).not.toHaveBeenCalled();
});

it('con un paso ya guardado, el siguiente limpio también pregunta; y «Nueva factura» arranca limpio', async () => {
  await armar(estado({ estado: 'datos_venta_ok' }));
  jest.mocked(guardarItem).mockResolvedValue(estado({ estado: 'items_ok', items: [ITEM] }));
  await escribir(CAMPO_ITEMS, 'Mano de obra');
  await escribir('facturacion-paso-items-cantidad', '1');
  await escribir('facturacion-paso-items-precio-unitario', '100');
  await tocar('facturacion-paso-items-agregar');
  expect(ver('facturacion-paso-cliente')).toBeTruthy();
  await atras();
  expect(preguntas()).toHaveLength(1);
  await responder('Descartar');
  enElListado();

  jest.mocked(esperarEstadoEstable).mockResolvedValue({ estado: estado(), convergio: true });
  await tocar('facturacion-nueva-factura-pill');
  expect(crearFactura).toHaveBeenCalledTimes(2);
  await atras();
  expect(preguntas()).toHaveLength(1);
  enElListado();
});

it('dictado: pregunta aunque no se haya tocado nada', async () => {
  mockDictar.mockResolvedValue({ facturaId: 'fac-dictada' });
  await montar();
  jest.mocked(esperarEstadoEstable).mockResolvedValue({ estado: resumen(), convergio: true });
  await fireEvent.changeText(screen.getByTestId('chat-composer'), 'facturale a Ana');
  await tocar('chat-enviar');
  expect(ver('facturacion-paso-resumen')).toBeTruthy();
  await atras();
  expect(preguntas()).toHaveLength(1);
});

it('presupuesto sin tocar: «atrás» vuelve a donde se estaba, sin preguntar', async () => {
  await adoptar(resumen());
  await atras();
  expect(preguntas()).toHaveLength(0);
  expect(router.back).toHaveBeenCalledTimes(1);
});

it('la que trajo un presupuesto y se tocó: «Descartar» vuelve a donde se estaba', async () => {
  await adoptar(estado({ estado: 'items_ok', items: [ITEM] }));
  await escribir(CAMPO_CLIENTE, 'Beto');
  await atras();
  await responder('Descartar');
  expect(router.back).toHaveBeenCalledTimes(1);
});

it('después de «Nueva factura», la de afuera ya no cuenta: «atrás» deja el listado', async () => {
  await adoptar(estado({ estado: 'cancelada', terminado: true }));
  jest.mocked(esperarEstadoEstable).mockResolvedValue({ estado: estado(), convergio: true });
  await tocar('facturacion-nueva-factura-pill');
  await atras();
  expect(router.back).not.toHaveBeenCalled();
  enElListado();
});

it.each(['datos-venta', 'items', 'cliente'] as const)('editando %s limpio: «atrás» vuelve al resumen', async (paso) => {
  await editar(paso);
  await atras();
  expect(preguntas()).toHaveLength(0);
  expect(ver('facturacion-paso-resumen')).toBeTruthy();
});

it.each([
  ['items', CAMPO_ITEMS],
  ['cliente', CAMPO_CLIENTE],
] as const)('editando %s con cambios: pregunta y «Descartar» vuelve al resumen', async (paso, campo) => {
  await editar(paso);
  await escribir(campo, 'Otra cosa');
  await atras();
  expect(preguntas()).toHaveLength(1);
  await responder('Descartar');
  expect(ver('facturacion-paso-resumen')).toBeTruthy();
});

it('«Editar» un ítem sin cambiarlo no cuenta como cambio', async () => {
  await editar('items');
  await tocar('facturacion-paso-items-editar-0');
  await atras();
  expect(preguntas()).toHaveLength(0);
  expect(ver('facturacion-paso-resumen')).toBeTruthy();
});

it('ítem en duda: «Descartar» no vuelve al resumen sin haberlo podido leer', async () => {
  await editar('items');
  jest.mocked(guardarItem).mockRejectedValue(new Error('red'));
  await escribir(CAMPO_ITEMS, 'Flete');
  await escribir('facturacion-paso-items-cantidad', '1');
  await escribir('facturacion-paso-items-precio-unitario', '10');
  await tocar('facturacion-paso-items-agregar');
  await atras();
  await responder('Descartar');
  expect(ver('facturacion-paso-items')).toBeTruthy();
});

it('cliente guardado que el servidor no tomó: sigue contando como cambio', async () => {
  await editar('cliente');
  jest.mocked(esperarEcoDelSignal).mockResolvedValue({ estado: { ...resumen(), motivo: 'CUIT inválido' }, cambio: true });
  await escribir(CAMPO_CLIENTE, 'Beto');
  await tocar('facturacion-paso-cliente-continuar');
  await atras();
  expect(preguntas()).toHaveLength(1);
});

it('guardando: «atrás» se ignora', async () => {
  await editar('cliente');
  jest.mocked(setCliente).mockReturnValue(new Promise(() => {}));
  await tocar('facturacion-paso-cliente-continuar');
  expect(await atras()).toBe(true);
  expect(preguntas()).toHaveLength(0);
  expect(ver('facturacion-paso-cliente')).toBeTruthy();
});

it('confirmando: «atrás» se ignora; emitiendo ya no lo toma nadie', async () => {
  await adoptar(resumen());
  let contestar!: (r: Awaited<ReturnType<typeof confirmarConTokenFresco>>) => void;
  jest.mocked(confirmarConTokenFresco).mockReturnValue(new Promise((r) => (contestar = r)));
  await tocar('facturacion-paso-resumen-confirmar');
  expect(await atras()).toBe(true);
  expect(ver('facturacion-paso-resumen')).toBeTruthy();
  await act(async () => contestar({ emitida: true, estado: { ...resumen(), estado: 'emitiendo', tokenConfirmacion: null } as never }));
  expect(ver('facturacion-paso-emitiendo')).toBeTruthy();
  expect(await atras()).toBe(false);
});

it('«‹ Volver» con algo escrito pregunta antes de salir', async () => {
  await armar(estado({ estado: 'datos_venta_ok' }));
  await escribir(CAMPO_ITEMS, 'Flete');
  await tocar('glass-volver');
  expect(preguntas()).toHaveLength(1);
  expect(router.back).not.toHaveBeenCalled();
  await responder('Descartar');
  expect(router.back).toHaveBeenCalledTimes(1);
});

it('con el detalle de un comprobante abierto, «atrás» cierra el detalle y no toca el asistente', async () => {
  jest.mocked(listarComprobantes).mockResolvedValue({
    status: 'ok',
    comprobantes: [{
      cuit: '20111111112', tipoCbte: 11, puntoVenta: 6, nro: 8, cae: '8', caeVto: '2026-08-01',
      fechaEmision: '2026-07-21T00:00:00Z', total: '1000.00', estado: 'emitida', pdfUrl: null, cbteAsocNro: null,
      driveFileId: null, driveLink: null, receptorNombre: null, docTipo: null, docNro: null,
    }],
  });
  await armar(estado({ estado: 'rechazada', terminado: true }));
  await tocar('facturacion-mis-comprobantes-detalle-11-6-8');
  await atras();
  expect(preguntas()).toHaveLength(0);
  expect(ver('facturacion-rechazada')).toBeTruthy();
});

it('mientras se lee el borrador adoptado no se ofrece otra factura', async () => {
  let llegar!: (v: { estado: EstadoFacturaResp; convergio: boolean }) => void;
  jest.mocked(esperarEstadoEstable).mockReturnValueOnce(new Promise((r) => (llegar = r)));
  await montar('presu-12');
  expect(ver('facturacion-nueva-factura-pill')).toBeNull();
  expect(screen.getByTestId('dock-funcion', { includeHiddenElements: true })).not.toBeVisible();
  await act(async () => llegar({ estado: resumen(), convergio: true }));
  expect(ver('facturacion-paso-resumen')).toBeTruthy();
});

it('al volver a la pantalla sin poder facturar, se vuelve a preguntar', async () => {
  jest.mocked(estadoAfip).mockResolvedValue(afip(false));
  await montar();
  expect(ver('facturacion-cta-configurar')).toBeTruthy();
  jest.mocked(estadoAfip).mockResolvedValue(afip());
  await act(async () => mockAlEnfocar.forEach((cb) => cb()));
  expect(ver('facturacion-nueva-factura-pill')).toBeTruthy();
});

it('al volver ya pudiendo facturar no se pide nada ni se toca el borrador', async () => {
  await armar();
  await act(async () => mockAlEnfocar.forEach((cb) => cb()));
  expect(estadoAfip).toHaveBeenCalledTimes(1);
  expect(ver('facturacion-paso-datos-venta')).toBeTruthy();
});

it.each(['datos-venta', 'items', 'cliente'] as const)(
  'editando %s sin cambios y con cosas cargadas: «‹ Volver» pregunta y «atrás» vuelve al resumen',
  async (paso) => {
    jest.mocked(esperarEcoDelSignal).mockResolvedValue({ estado: resumen(), cambio: true });
    jest.mocked(esperarEstadoEstable).mockResolvedValue({ estado: resumen(), convergio: true });
    mockDictar.mockResolvedValue({ facturaId: 'fac-dictada' });
    await montar();
    await fireEvent.changeText(screen.getByTestId('chat-composer'), 'facturale a Ana');
    await tocar('chat-enviar');
    await tocar('facturacion-paso-resumen-editar');
    await tocar(`facturacion-paso-resumen-editar-${paso}`);
    await tocar('glass-volver');
    expect(preguntas()).toHaveLength(1);
    expect(router.back).not.toHaveBeenCalled();
    await responder('Seguir cargando');
    await atras();
    expect(preguntas()).toHaveLength(1);
    expect(ver('facturacion-paso-resumen')).toBeTruthy();
  },
);

it('datos de venta editado con cambios: pregunta y «Descartar» vuelve al resumen', async () => {
  await editar('datos-venta');
  await fireEvent.changeText(screen.getByTestId('facturacion-paso-datos-venta-fecha-dia'), '09');
  await atras();
  expect(preguntas()).toHaveLength(1);
  await responder('Descartar');
  expect(ver('facturacion-paso-resumen')).toBeTruthy();
});

it('emisión en duda: los pasos no atienden «atrás»; editando, sólo vuelve al resumen', async () => {
  jest.mocked(confirmarConTokenFresco).mockImplementation(seMando({ emitida: false, enDuda: true, motivo: 'en duda' }));
  await armar(resumen());
  await tocar('facturacion-paso-resumen-confirmar');
  expect(await atras()).toBe(false);
  await tocar('facturacion-paso-resumen-editar');
  await tocar('facturacion-paso-resumen-editar-cliente');
  expect(await atras()).toBe(true);
  expect(ver('facturacion-paso-resumen')).toBeTruthy();
  expect(await atras()).toBe(false);
});

/** La respuesta de la anterior llega con la nueva ya en pantalla. */
/** Con un pedido en vuelo no hay desde dónde reemplazar la factura: ni alta, ni dictado, ni «atrás». */
const sinComoReemplazarla = async () => {
  const creadas = jest.mocked(crearFactura).mock.calls.length;
  expect(ver('facturacion-nueva-factura-pill')).toBeNull();
  expect(screen.getByTestId('dock-funcion', { includeHiddenElements: true })).not.toBeVisible();
  await atras();
  expect(preguntas()).toHaveLength(0);
  expect(ver('facturacion-nueva-factura-pill')).toBeNull();
  expect(jest.mocked(crearFactura).mock.calls).toHaveLength(creadas);
};
const pendiente = <T,>() => {
  let contestar!: (v: T) => void;
  const promesa = new Promise<T>((r) => (contestar = r));
  return { promesa, contestar: (v: T) => act(async () => contestar(v)) };
};

it.each([
  ['cliente', estado({ estado: 'items_ok', items: [ITEM], receptor: resumen().receptor }), setCliente],
  ['datos de venta', estado({ datosVenta: resumen().datosVenta }), setDatosVenta],
] as const)('mientras se guarda %s: no se ofrece otra factura', async (paso, inicial, guardar) => {
  const pedido = pendiente<{ ok: true }>();
  jest.mocked(guardar).mockReturnValue(pedido.promesa);
  jest.mocked(esperarEcoDelSignal).mockResolvedValue({ estado: resumen(), cambio: true });
  await armar(inicial);
  if (paso === 'datos de venta') await fireEvent.changeText(screen.getByTestId('facturacion-paso-datos-venta-fecha-dia'), '01');
  await tocar(`facturacion-paso-${paso === 'cliente' ? 'cliente' : 'datos-venta'}-continuar`);
  expect(guardar).toHaveBeenCalled();
  await sinComoReemplazarla();
  await pedido.contestar({ ok: true });
  expect(ver('facturacion-paso-resumen')).toBeTruthy();
});

it('mientras se agrega un ítem: no se ofrece otra factura', async () => {
  const pedido = pendiente<EstadoFacturaResp>();
  jest.mocked(guardarItem).mockReturnValue(pedido.promesa);
  await armar(estado({ estado: 'datos_venta_ok' }));
  await escribir(CAMPO_ITEMS, 'Flete');
  await escribir('facturacion-paso-items-cantidad', '1');
  await escribir('facturacion-paso-items-precio-unitario', '10');
  await tocar('facturacion-paso-items-agregar');
  await sinComoReemplazarla();
  await pedido.contestar(estado({ estado: 'items_ok', items: [ITEM] }));
  expect(ver('facturacion-nueva-factura-pill')).toBeNull();
});

it('mientras se quita un ítem: no se ofrece otra factura', async () => {
  const pedido = pendiente<EstadoFacturaResp>();
  jest.mocked(quitarItemYLeer).mockReturnValue(pedido.promesa);
  await armar(resumen());
  await tocar('facturacion-paso-resumen-editar');
  await tocar('facturacion-paso-resumen-editar-items');
  await tocar('facturacion-paso-items-eliminar-0');
  await sinComoReemplazarla();
  await pedido.contestar(resumen());
  expect(ver('facturacion-nueva-factura-pill')).toBeNull();
});

it('mientras se relee tras un ítem en duda: no se ofrece otra factura', async () => {
  const lectura = pendiente<EstadoFacturaResp>();
  jest.mocked(guardarItem).mockRejectedValue(new Error('red'));
  jest.mocked(estadoFactura).mockReturnValue(lectura.promesa);
  await armar(estado({ estado: 'datos_venta_ok' }));
  await escribir(CAMPO_ITEMS, 'Flete');
  await escribir('facturacion-paso-items-cantidad', '1');
  await escribir('facturacion-paso-items-precio-unitario', '10');
  await tocar('facturacion-paso-items-agregar');
  await tocar('facturacion-paso-items-actualizar');
  await sinComoReemplazarla();
  await lectura.contestar(estado({ estado: 'items_ok', items: [ITEM] }));
  expect(ver('facturacion-nueva-factura-pill')).toBeNull();
});

it('mientras se cancela: no se ofrece otra factura', async () => {
  const pedido = pendiente<{ ok: true }>();
  jest.mocked(cancelarFactura).mockReturnValue(pedido.promesa as never);
  jest.mocked(estadoFactura).mockResolvedValue(estado({ estado: 'cancelada', terminado: true }));
  await armar(resumen());
  await tocar('facturacion-paso-resumen-cancelar');
  await sinComoReemplazarla();
  await pedido.contestar({ ok: true });
  expect(estadoFactura).toHaveBeenCalled();
  expect(ver('facturacion-cancelada')).toBeTruthy();
});

describe('E1.161: empezar otra factura no borra la que se está armando', () => {
  it('el botón: con algo escrito, tocarlo no puede cambiar el borrador sin preguntar', async () => {
    await armar(estado({ estado: 'datos_venta_ok' }));
    await escribir(CAMPO_ITEMS, 'Mano de obra');
    const n = jest.mocked(crearFactura).mock.calls.length;
    if (ver('facturacion-nueva-factura-pill')) await tocar('facturacion-nueva-factura-pill');
    expect(jest.mocked(crearFactura).mock.calls.length > n && preguntas().length === 0).toBe(false);
    expect(screen.getByTestId(`${CAMPO_ITEMS}-input`).props.value).toBe('Mano de obra');
  });
  it('el dictado: con el asistente abierto no se puede dictar encima', async () => {
    await armar(estado({ estado: 'datos_venta_ok' }));
    expect(screen.getByTestId('dock-funcion', { includeHiddenElements: true })).not.toBeVisible();
  });

  it('dictado en vuelo: no reemplaza la factura que se abrió mientras tanto, y se dice', async () => {
    let soltar: (v: unknown) => void = () => {};
    mockDictar.mockReturnValue(new Promise((ok) => { soltar = ok; }));
    await armar(estado({ estado: 'cancelada', terminado: true }));
    await fireEvent.changeText(screen.getByTestId('chat-composer'), 'facturale a Ana');
    await tocar('chat-enviar');
    jest.mocked(esperarEstadoEstable).mockResolvedValue({ estado: estado({ estado: 'datos_venta_ok' }), convergio: true });
    await tocar('facturacion-cancelada-nueva');
    await escribir(CAMPO_ITEMS, 'Mano de obra');
    await act(async () => { soltar({ facturaId: 'fac-dictada' }); });
    expect(screen.getByTestId(`${CAMPO_ITEMS}-input`).props.value).toBe('Mano de obra');
    expect(ver('facturacion-mic-error')).toBeTruthy();
  });
  it('terminada la factura, se puede empezar otra y dictar', async () => {
    await armar(estado({ estado: 'rechazada', terminado: true }));
    expect(screen.getByTestId('dock-funcion')).toBeVisible();
    expect(ver('facturacion-nueva-factura-pill')).toBeTruthy();
  });

  it('dictado en vuelo que vuelve con una pregunta: también se dice', async () => {
    let soltar: (v: unknown) => void = () => {};
    mockDictar.mockReturnValue(new Promise((ok) => { soltar = ok; }));
    await armar(estado({ estado: 'cancelada', terminado: true }));
    await fireEvent.changeText(screen.getByTestId('chat-composer'), 'facturale a Ana');
    await tocar('chat-enviar');
    jest.mocked(esperarEstadoEstable).mockResolvedValue({ estado: estado({ estado: 'datos_venta_ok' }), convergio: true });
    await tocar('facturacion-cancelada-nueva');
    await act(async () => { soltar(null); });
    expect(ver('facturacion-mic-error')).toBeTruthy();
  });
  it('lo escrito a medias en el dictado sigue ahí al terminar', async () => {
    await montar();
    await fireEvent.changeText(screen.getByTestId('chat-composer'), 'facturale a');
    jest.mocked(esperarEstadoEstable).mockResolvedValue({ estado: estado({ estado: 'rechazada', terminado: true }), convergio: true });
    await tocar('facturacion-nueva-factura-pill');
    expect(screen.getByTestId('chat-composer').props.value).toBe('facturale a');
  });
  it('con una grabación sin resolver no empieza otra factura', async () => {
    await montar();
    const soltar = registrarCaptura();
    await tocar('facturacion-nueva-factura-pill');
    expect(crearFactura).not.toHaveBeenCalled();
    soltar();
    await tocar('facturacion-nueva-factura-pill');
    expect(crearFactura).toHaveBeenCalledTimes(1);
  });
  it('con una factura a medio armar no están las listas que abren un comprobante', async () => {
    await montar();
    expect(ver('facturacion-busqueda-input') ?? ver('facturacion-mis-comprobantes') ?? ver('facturacion-comprobantes')).not.toBeUndefined();
    jest.mocked(esperarEstadoEstable).mockResolvedValue({ estado: estado({ estado: 'datos_venta_ok' }), convergio: true });
    await tocar('facturacion-nueva-factura-pill');
    expect(screen.queryByTestId(/comprobantes|me-deben|busqueda/)).toBeNull();
  });

  it('con una grabación abierta el campo no se oculta, y mandarla no arma otra factura', async () => {
    let fallar: (e: unknown) => void = () => {};
    jest.mocked(crearFactura).mockReturnValueOnce(new Promise((_, no) => { fallar = no; }));
    await montar();
    await tocar('facturacion-nueva-factura-pill');
    await act(async () => { fallar(new Error('red')); });
    let soltar: () => void = () => {};
    await act(async () => { soltar = registrarCaptura(); });
    jest.mocked(esperarEstadoEstable).mockResolvedValue({ estado: estado({ estado: 'datos_venta_ok' }), convergio: true });
    await tocar('facturacion-error-borrador-reintentar');
    expect(ver(`${CAMPO_ITEMS}-input`)).toBeTruthy();
    expect(screen.getByTestId('dock-funcion')).toBeVisible();
    await fireEvent.changeText(screen.getByTestId('chat-composer'), 'facturale a Ana');
    await tocar('chat-enviar');
    expect(mockDictar).not.toHaveBeenCalled();
    expect(ver('facturacion-mic-error')).toBeTruthy();
    await act(async () => soltar());
    expect(screen.getByTestId('dock-funcion', { includeHiddenElements: true })).not.toBeVisible();
  });

  /** Botón de alta, campo para dictar y listas: los tres salen del mismo criterio. */
  const seOfrece = (si: boolean) => {
    const campo = screen.getByTestId('dock-funcion', { includeHiddenElements: true });
    if (si) {
      expect(ver('facturacion-nueva-factura-pill')).toBeTruthy();
      expect(campo).toBeVisible();
      expect(screen.queryAllByTestId(/comprobantes|me-deben|busqueda/).length).toBeGreaterThan(0);
    } else {
      expect(ver('facturacion-nueva-factura-pill')).toBeNull();
      expect(campo).not.toBeVisible();
      expect(screen.queryAllByTestId(/comprobantes|me-deben|busqueda/)).toHaveLength(0);
    }
  };

  it.each([
    ['datos de venta', estado(), false],
    ['ítems', estado({ estado: 'datos_venta_ok' }), false],
    ['cliente', estado({ estado: 'items_ok', items: [ITEM] }), false],
    ['resumen', resumen(), false],
    ['emitiendo', estado({ estado: 'emitiendo' }), false],
    ['un estado desconocido', estado({ estado: 'algo_nuevo' }), false],
    ['comprobante', estado({ estado: 'emitida', terminado: true }), true],
    ['rechazada', estado({ estado: 'rechazada', terminado: true }), true],
    ['rechazada por falta de certificado', estado({ estado: 'rechazada', motivoCodigo: 'sin_certificado_afip', terminado: true }), true],
    ['cancelada', estado({ estado: 'cancelada', terminado: true }), true],
  ] as const)('en %s', async (_paso, inicial, ofrece) => {
    await armar(inicial);
    seOfrece(ofrece);
  });

  it('en el listado se ofrece todo, y mientras se prepara el borrador, nada', async () => {
    jest.mocked(crearFactura).mockReturnValue(new Promise(() => {}));
    await montar();
    seOfrece(true);
    await tocar('facturacion-nueva-factura-pill');
    seOfrece(false);
  });

  it('con la emisión en duda no se ofrece nada', async () => {
    jest.mocked(confirmarConTokenFresco).mockImplementation(seMando({ emitida: false, enDuda: true, motivo: 'no sabemos' }));
    await armar(resumen());
    await tocar('facturacion-paso-resumen-confirmar');
    expect(ver('facturacion-paso-resumen')).toBeTruthy();
    seOfrece(false);
  });

  it('si falló crear el borrador se ofrece todo', async () => {
    jest.mocked(crearFactura).mockResolvedValue({ status: 'no_disponible' });
    await montar();
    await tocar('facturacion-nueva-factura-pill');
    expect(ver('facturacion-error-borrador')).toBeTruthy();
    seOfrece(true);
  });

  it('si falló abrir una factura dictada no se ofrece: esa factura sigue', async () => {
    mockDictar.mockResolvedValue({ facturaId: 'fac-dictada' });
    jest.mocked(esperarEstadoEstable).mockRejectedValue(new Error('red'));
    await montar();
    await fireEvent.changeText(screen.getByTestId('chat-composer'), 'facturale a Ana');
    await tocar('chat-enviar');
    expect(ver('facturacion-error-borrador')).toBeTruthy();
    seOfrece(false);
  });

  it('el aviso del dictado que no se abrió se borra al volver al listado', async () => {
    let soltar: (v: unknown) => void = () => {};
    mockDictar.mockReturnValue(new Promise((ok) => { soltar = ok; }));
    await montar();
    await fireEvent.changeText(screen.getByTestId('chat-composer'), 'facturale a Ana');
    await tocar('chat-enviar');
    jest.mocked(esperarEstadoEstable).mockResolvedValue({ estado: estado(), convergio: true });
    await tocar('facturacion-nueva-factura-pill');
    await act(async () => soltar({ facturaId: 'fac-dictada' }));
    expect(screen.getByTestId('facturacion-mic-error')).toHaveTextContent(
      'Seguís con esta factura. La que dictaste no se abrió: terminá ésta y dictala de nuevo.',
    );
    await atras();
    expect(ver('facturacion-mic-error')).toBeNull();
  });

  it('la pregunta del dictado no acompaña a la factura y vuelve a verse en el listado', async () => {
    mockPregunta = '¿A quién le facturo?';
    await montar();
    expect(ver('facturacion-dictado-pregunta')).toBeTruthy();
    await tocar('facturacion-nueva-factura-pill');
    expect(ver('facturacion-dictado-pregunta')).toBeNull();
    await atras();
    expect(ver('facturacion-dictado-pregunta')).toBeTruthy();
  });

  it('un comprobante pedido por la ruta que llega tarde no se abre encima de la factura', async () => {
    let llegar: (v: unknown) => void = () => {};
    jest.mocked(obtenerComprobante).mockReturnValue(new Promise((ok) => { llegar = ok; }) as never);
    await render(<ThemeProvider><PantallaFacturacion comprobanteIdInicial={99} /></ThemeProvider>);
    await tocar('facturacion-nueva-factura-pill');
    await act(async () => llegar({ status: 'ok', comprobante: {
      cuit: '20111111112', tipoCbte: 11, puntoVenta: 6, nro: 18, cae: '8', caeVto: '2026-08-01',
      fechaEmision: '2026-07-21T00:00:00Z', total: '1000.00', estado: 'emitida', pdfUrl: null, cbteAsocNro: null,
      driveFileId: null, driveLink: null, receptorNombre: null, docTipo: null, docNro: null,
    } }));
    expect(ver('detalle-comprobante-numero')).toBeNull();
    expect(ver('facturacion-paso-datos-venta')).toBeTruthy();
  });
});
