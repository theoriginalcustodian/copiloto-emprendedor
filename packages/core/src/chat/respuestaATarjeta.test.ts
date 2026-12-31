import { describe, expect, it } from 'vitest';

import { quedaRespuestaPendiente, avisosDeEnvio, hidratarEstado, reducirChat, type ChatMessage } from './chatMachine';
import {
  bloqueoDeCorreccion,
  clasificarRespuesta,
  CONFIRMACION_POR_TARJETA,
  decidirRespuesta,
  idOriginal,
  tarjetasAbiertas,
  tarjetasParaEnviar,
} from './respuestaATarjeta';

const AHORA = Date.UTC(2026, 11, 31, 15);

const gasto = (n: number, extra: Partial<ChatMessage> = {}, data: Record<string, unknown> = {}): ChatMessage => ({
  id: `assistant-${n}`,
  role: 'assistant',
  text: 'Entendí esto.',
  creadoEn: AHORA - 1000,
  card: { kind: 'gasto_propuesto', data: { monto: '186000', ...data } },
  ...extra,
});
const deConfirmar = (n: number, service: string): ChatMessage => ({
  id: `assistant-${n}`,
  role: 'assistant',
  text: '¿Confirmás?',
  creadoEn: AHORA - 1000,
  choices: [
    { label: 'Confirmar', value: 'confirm:0:0' },
    { label: 'Cancelar', value: 'cancel:0:0' },
  ],
  card: { kind: 'confirm', service },
});
const factura = (n: number): ChatMessage => ({
  id: `assistant-${n}`,
  role: 'assistant',
  text: 'Tu factura.',
  creadoEn: AHORA - 1000,
  card: { kind: 'factura_propuesta', data: {} },
});
const respuesta = (n: number, text: string): ChatMessage => ({ id: `assistant-${n}`, role: 'assistant', text, creadoEn: AHORA });

const decidir = (texto: string, mensajes: ChatMessage[], vista?: string[] | null) =>
  decidirRespuesta({
    texto,
    mensajes,
    vistaAlEmpezar: vista === undefined ? mensajes.map((m) => m.id) : vista,
    ahora: AHORA,
  });

describe('clasificarRespuesta', () => {
  it.each(['Sí.', 'LISTO', 'dale, gracias', 'ok por favor', 'Dale 👍'.replace(' 👍', '')])('«%s» es un sí', (t) => {
    expect(clasificarRespuesta(t, 'amplia')).toBe('si');
    expect(clasificarRespuesta(t, 'corta')).toBe('si');
  });

  it.each(['sí pero eran 80', 'no, guardalo', 'listo el pollo', 'sí?', 'gracias', '', 'sí 80'])('«%s» no es ni sí ni no', (t) => {
    expect(clasificarRespuesta(t, 'amplia')).toBe('otra');
  });

  it.each(['no', 'No, gracias', 'cancelar', 'descartalo'])('«%s» es un no', (t) => {
    expect(clasificarRespuesta(t, 'corta')).toBe('no');
  });

  it.each(['perfecto', 'bueno', 'guardalo'])('«%s» guarda, pero no manda nada hacia otra persona', (t) => {
    expect(clasificarRespuesta(t, 'amplia')).toBe('si');
    expect(clasificarRespuesta(t, 'corta')).toBe('otra');
  });
});

describe('la tabla', () => {
  it('toda tarjeta que se guarda está en ella', () => {
    for (const kind of ['gasto_propuesto', 'ingreso_propuesto', 'cliente_propuesto', 'presupuesto_propuesto']) {
      expect(CONFIRMACION_POR_TARJETA[kind]?.si).toBe('guardar');
    }
  });

  it('factura y enlace de cobro, sólo con el botón', () => {
    expect(decidir('sí', [factura(1)])).toEqual({
      accion: 'solo_boton',
      id: 'assistant-1',
      aviso: 'Para emitirla, tocá el botón de la tarjeta.',
    });
    expect(decidir('sí', [deConfirmar(1, 'mercadopago')])).toMatchObject({ accion: 'solo_boton' });
  });

  it('el «no» de la factura va al servidor y el del enlace de cobro cancela', () => {
    expect(decidir('no', [factura(1)])).toEqual({ accion: 'servidor' });
    expect(decidir('no', [deConfirmar(1, 'mercadopago')])).toEqual({ accion: 'disparar', que: 'no', id: 'assistant-1' });
  });

  it('«perfecto» guarda un gasto y no manda un correo', () => {
    expect(decidir('perfecto', [gasto(1)])).toEqual({ accion: 'disparar', que: 'si', id: 'assistant-1' });
    expect(decidir('perfecto', [deConfirmar(1, 'gmail')])).toEqual({ accion: 'servidor' });
    expect(decidir('dale', [deConfirmar(1, 'gmail')])).toMatchObject({ accion: 'disparar' });
  });
});

describe('cuándo dispara y cuándo pregunta', () => {
  it('sin tarjeta abierta va al servidor', () => {
    expect(decidir('sí', [gasto(1, { gastoResuelto: { estado: 'descartado' } })])).toEqual({ accion: 'servidor' });
    expect(decidir('sí', [gasto(1, { gastoResuelto: { estado: 'en_duda' } })])).toEqual({ accion: 'servidor' });
  });

  it('el asistente preguntó otra cosa después: contesta esa pregunta', () => {
    expect(decidir('sí', [gasto(1), respuesta(2, '¿Te anoto el proveedor?')])).toEqual({ accion: 'servidor' });
  });

  it('dos abiertas: pregunta cuál', () => {
    expect(decidir('listo', [gasto(1), gasto(2, {}, { monto: '50' })])).toEqual({
      accion: 'preguntar',
      que: 'si',
      pregunta: '¿Cuál guardo?',
      opciones: [
        { id: 'assistant-1', etiqueta: 'gasto de $186.000' },
        { id: 'assistant-2', etiqueta: 'gasto de $50' },
      ],
    });
  });

  it.each([
    ['llegó mientras se escribía', [gasto(1)], [] as string[]],
    ['no hubo entrada', [gasto(1)], null],
    ['tiene más de 24 horas', [gasto(1, { creadoEn: AHORA - 25 * 3_600_000 })], undefined],
    ['el asistente dijo otra cosa', [gasto(1), respuesta(2, 'Anoto lo que quieras.')], undefined],
    [
      'hay una respuesta en camino',
      [gasto(1), { id: 'user-1', role: 'user' as const, text: 'y otra cosa', creadoEn: AHORA }],
      undefined,
    ],
  ])('%s: pregunta', (_caso, mensajes, vista) => {
    const d = decidir('sí', mensajes, vista);
    // La respuesta en camino además deja la tarjeta como último dicho del asistente.
    expect(d).toMatchObject({ accion: 'preguntar', pregunta: '¿Guardo el gasto de $186.000?' });
  });

  it('el aviso de un guardado no cuenta como lo último que dijo', () => {
    const aviso = { ...respuesta(2, 'Anoté un ingreso.'), card: { kind: 'actividad_registrada' } };
    expect(decidir('sí', [gasto(1), aviso])).toMatchObject({ accion: 'disparar' });
  });
});

describe('lo resuelto en la app (soloLocal)', () => {
  const local: ChatMessage = { id: 'user-9', role: 'user', text: 'sí', creadoEn: AHORA, soloLocal: true };

  it('no espera respuesta, no muestra acuse y no descarta tarjetas, tampoco al recargar', () => {
    const mensajes = [deConfirmar(1, 'gmail'), local];
    expect(quedaRespuestaPendiente(mensajes, AHORA)).toBe(false);
    expect(avisosDeEnvio([{ ...local, noEnviado: true, noLlego: true }, respuesta(2, 'x')]).size).toBe(1);
    const recargado = hidratarEstado('s', mensajes).messages;
    expect(tarjetasAbiertas(recargado).map((t) => t.id)).toEqual(['assistant-1']);
  });
});

describe('tarjetasParaEnviar', () => {
  it('manda las 3 más nuevas, cuántas hay, y los números canónicos sin renglones', () => {
    const mensajes = [1, 2, 3].map((n) => gasto(n));
    mensajes.push(gasto(4, {}, { monto: '186.000,50', renglones: ['pan'] }));
    const enviadas = tarjetasParaEnviar(tarjetasAbiertas(mensajes), () => ({}))!;
    expect(enviadas.total).toBe(4);
    expect(enviadas.lista.map((t) => t.id)).toEqual(['assistant-2', 'assistant-3', 'assistant-4']);
    expect(enviadas.lista[2]!.data).toEqual({ monto: '186000.50' });
  });

  it('cantidad y precio de un renglón, también; las de confirmar no viajan', () => {
    const presupuesto: ChatMessage = {
      ...gasto(1),
      card: { kind: 'presupuesto_propuesto', data: { items: [{ descripcion: 'x', cantidad: '1', precio_unitario: '1000' }] } },
    };
    // Con coma y punto de miles escribe la persona; lo que manda el servidor usa punto decimal.
    const aMano = () => ({ items: [{ descripcion: 'x', cantidad: '1,5', precio_unitario: '1.200' }] });
    expect(tarjetasParaEnviar(tarjetasAbiertas([presupuesto]), aMano)!.lista[0]!.data.items).toEqual([
      { descripcion: 'x', cantidad: '1.5', precio_unitario: '1200' },
    ]);
    expect(tarjetasParaEnviar(tarjetasAbiertas([deConfirmar(2, 'gmail')]), () => ({}))).toBeUndefined();
  });
});

describe('corrección (reemplaza)', () => {
  const base = () =>
    reducirChat(hidratarEstado('s', [gasto(1, {}, { renglones: ['pan'] })]), {
      tipo: 'respuestas_recibidas',
      replies: [{ id: 2, text: 'Corregido.', card: { kind: 'gasto_propuesto', data: { monto: '80', reemplaza: 'assistant-1' } } }],
      nextId: 2,
    }).messages;

  it('la nueva hereda renglones y clave; la vieja queda corregida', () => {
    const mensajes = base();
    expect(mensajes[0]!.reemplazadaPor).toBe('assistant-2');
    expect(mensajes[1]!.card?.data).toMatchObject({ monto: '80', renglones: ['pan'] });
    expect(idOriginal(mensajes, 'assistant-2')).toBe('assistant-1');
    expect(tarjetasAbiertas(mensajes).map((t) => t.id)).toEqual(['assistant-2']);
  });

  it.each([
    ['guardada', { gastoResuelto: { estado: 'guardado', monto: '186000.00' } }, /Ya estaba guardado con \$186\.000.*Gastos/],
    ['guardándose', { altaSinConfirmar: true }, /No sabemos si se guardó: mirá en Gastos/],
    ['en duda', { gastoResuelto: { estado: 'en_duda' } }, /No sabemos si se guardó/],
  ] as const)('con la vieja %s no ofrece guardar', (_caso, extra, texto) => {
    const mensajes = base().map((m) => (m.id === 'assistant-1' ? { ...m, ...extra } : m));
    expect(bloqueoDeCorreccion(mensajes, 'assistant-2')).toMatch(texto);
    expect(tarjetasAbiertas(mensajes)).toEqual([]);
  });
});

describe('lo que viaja es lo que muestra la tarjeta', () => {
  const abierta = (tipo: string, data: Record<string, unknown>) => ({ id: 'assistant-1', tipo, data }) as never;
  const viaja = (tipo: string, data: Record<string, unknown>, aMano: Record<string, unknown> = {}) =>
    tarjetasParaEnviar([abierta(tipo, data)], () => aMano)!.lista[0]!.data;

  it('la foto viaja con el total leído y su origen; borrado a mano, vacío', () => {
    const foto = { monto: '', monto_sugerido: '900.00', origen: 'foto' };
    expect(viaja('gasto_propuesto', foto)).toEqual({ monto: '900.00', origen: 'foto' });
    expect(viaja('gasto_propuesto', foto, { monto: '' })).toEqual({ monto: '', origen: 'foto' });
  });

  it('un número del servidor con tres decimales no se vuelve mil veces mayor', () => {
    const data = { concepto: 'Pintura', items: [{ descripcion: 'x', cantidad: '1.125', precio_unitario: '1000' }] };
    expect(viaja('presupuesto_propuesto', data).items).toEqual([{ descripcion: 'x', cantidad: '1.125', precio_unitario: '1000' }]);
  });

  it('lo escrito a mano se normaliza como se escribe', () => {
    expect(viaja('ingreso_propuesto', { monto: '1.500' }).monto).toBe('1.500');
    expect(viaja('ingreso_propuesto', { monto: '500.00' }, { monto: '1.500' }).monto).toBe('1500');
  });
});

describe('la corregida y la fecha que no se leyó', () => {
  const corregida = (data: Record<string, unknown>) =>
    reducirChat(hidratarEstado('s', [gasto(1, {}, { fecha: '2026-12-31', fecha_leida: false })]), {
      tipo: 'respuestas_recibidas',
      replies: [{ id: 2, text: 'Corregido.', card: { kind: 'gasto_propuesto', data: { monto: '80', reemplaza: 'assistant-1', ...data } } }],
      nextId: 2,
    }).messages.at(-1)!.card!.data as Record<string, unknown>;

  it('con otra fecha ya no dice que no se leyó; con la misma, sigue', () => {
    expect(corregida({ fecha: '2026-12-30' }).fecha_leida).toBeUndefined();
    expect(corregida({ fecha: '2026-12-31' }).fecha_leida).toBe(false);
  });
});
