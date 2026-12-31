import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return {
    ...original,
    crearGasto: vi.fn(),
    registrarIngreso: vi.fn(),
    crearCliente: vi.fn(),
    crearPresupuesto: vi.fn(),
    listarConceptos: vi.fn().mockResolvedValue({ status: 'no_disponible' }),
  };
});

// Para probar la tarjeta que la lista no tiene montada.
vi.mock('./tarjetasMontadas', async (importOriginal) => {
  const original = await importOriginal<typeof import('./tarjetasMontadas')>();
  return { ...original, tarjetaMontada: vi.fn(original.tarjetaMontada) };
});

// Como la de `test/setup.ts`, con filas que se pueden desmontar y el salto a la vista.
const lista = vi.hoisted(() => ({ sinMontar: new Set<unknown>(), saltos: [] as unknown[][] }));
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (o: { count: number; getItemKey: (i: number) => unknown }) => ({
    getVirtualItems: () =>
      Array.from({ length: o.count }, (_, index) => ({ index, key: o.getItemKey(index), start: index * 88, size: 88 })).filter(
        (f) => !lista.sinMontar.has(f.key),
      ),
    getTotalSize: () => o.count * 88,
    scrollToIndex: (...a: unknown[]) => void lista.saltos.push(a),
    measureElement: () => {},
  }),
}));

vi.mock('../../lib/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../lib/api')>();
  return {
    ...original,
    api: {
      ...original.api,
      sendChat: vi.fn(),
      getReply: vi.fn(),
      warm: vi.fn().mockResolvedValue({ warmed: false }),
      catalog: vi.fn().mockResolvedValue({ services: [] }),
    },
  };
});

import {
  ApiError,
  conexionPendienteDelHilo,
  crearCliente,
  crearGasto,
  crearPresupuesto,
  registrarIngreso,
  type ChatMessage,
} from '@copiloto/core';

import { api, type ReplyMessage } from '../../lib/api';
import '../../design-system/themes.css';
import { ThemeProvider } from '../../design-system/ThemeProvider';
import { ACOMODAR_MS } from '../ingresos/TarjetaIngreso';
import { ChatScreen } from './ChatScreen';
import { MessageList } from './MessageList';
import { reiniciarTarjetas, tarjetaMontada } from './tarjetasMontadas';

const SESION = 'sesion-de-prueba';
const CLAVE = `copiloto-chat-msgs:${SESION}`;

const gasto = (id: number, data: Record<string, unknown> = {}): ReplyMessage => ({
  id,
  text: 'Entendí esto.',
  createdAt: Date.now(),
  card: { kind: 'gasto_propuesto', data: { monto: '186000.00', categoria: 'alquiler', origen: 'foto', ...data } },
});
const OTRAS: Record<string, ReplyMessage['card']> = {
  ingreso: { kind: 'ingreso_propuesto', data: { monto: '500.00' } },
  cliente: { kind: 'cliente_propuesto', data: { nombre: 'Ana' } },
  presupuesto: {
    kind: 'presupuesto_propuesto',
    data: {
      concepto: 'Pintura',
      receptor: { nombre: 'Ana' },
      items: [{ descripcion: 'Mano de obra', cantidad: '1', precio_unitario: '1000' }],
    },
  },
};
const tarjeta = (kind: string): ReplyMessage => ({ id: 1, text: 'Entendí esto.', createdAt: Date.now(), card: OTRAS[kind] });
const correo = (id = 1): ReplyMessage => ({
  id,
  text: '¿Confirmás?',
  createdAt: Date.now(),
  choices: [
    { label: 'Confirmar', value: `confirm:${id}:0` },
    { label: 'Cancelar', value: `cancel:${id}:0` },
  ],
  card: { kind: 'confirm', service: 'gmail' },
});
const factura: ReplyMessage = {
  id: 1,
  text: 'Tu factura.',
  createdAt: Date.now(),
  card: {
    kind: 'factura_propuesta',
    data: { factura_id: 'f1', items: [{ descripcion: 'x', cantidad: 1, precio_unitario: '10' }], total: '10' },
  },
};
const GASTO_OK = { status: 'ok', gasto: { id: 9, monto: '186000.00', categoria: 'alquiler' } } as never;

const mensajes = () => JSON.parse(window.localStorage.getItem(CLAVE) ?? '[]') as ChatMessage[];
const ultimo = () => mensajes().at(-1)!;
const campo = () => screen.getByPlaceholderText('Escribí, o hablá…');

function pantalla() {
  return render(
    <ThemeProvider>
      <ChatScreen />
    </ThemeProvider>,
  );
}

async function montar(replies: ReplyMessage[]) {
  const nextId = replies.at(-1)?.id ?? 0;
  vi.mocked(api.getReply)
    .mockResolvedValueOnce({ replies, next_id: nextId })
    .mockResolvedValue({ replies: [], next_id: nextId });
  const vista = pantalla();
  await waitFor(() => expect(mensajes()).toHaveLength(replies.length));
  return vista;
}

/** Sale de la pantalla y vuelve: sólo queda lo guardado. */
async function recargar(vista: ReturnType<typeof pantalla>) {
  vista.unmount();
  cleanup();
  reiniciarTarjetas();
  pantalla();
  await act(async () => {});
}

/** Sale de la pantalla y vuelve dentro de la misma sesión del navegador: lo corregido a mano sigue. */
async function recargarSinPerderBorrador(vista: ReturnType<typeof pantalla>) {
  vista.unmount();
  cleanup();
  pantalla();
  await act(async () => {});
}

const escribir = async (texto: string) => {
  await act(async () => void fireEvent.change(campo(), { target: { value: texto } }));
};
const enviar = async () => {
  await act(async () => void fireEvent.keyDown(campo(), { key: 'Enter' }));
};
const decir = async (texto: string) => {
  await escribir(texto);
  await enviar();
};
const tocar = async (testId: string) => {
  await act(async () => void fireEvent.click(screen.getByTestId(testId)));
};
const poner = async (testId: string, value: string) => {
  await act(async () => void fireEvent.change(screen.getByTestId(testId), { target: { value } }));
};
const pasar = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const viajado = () => vi.mocked(api.sendChat).mock.calls.at(-1)![0].tarjetas!.lista[0]!.data;

beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }));
  window.localStorage.clear();
  window.localStorage.setItem('copiloto-chat-session-id', SESION);
  reiniciarTarjetas();
  lista.sinMontar.clear();
  lista.saltos.length = 0;
  vi.mocked(api.getReply).mockReset();
  vi.mocked(api.sendChat).mockReset().mockResolvedValue({ wf_id: 'wf', accepted: true });
  vi.mocked(crearGasto).mockReset().mockResolvedValue(GASTO_OK);
  vi.mocked(registrarIngreso)
    .mockReset()
    .mockResolvedValue({ status: 'ok', ingreso: { id: 1, monto: '500.00', falta: [] } } as never);
  vi.mocked(crearCliente).mockReset().mockResolvedValue({ status: 'ok', cliente: { id: 1, nombre: 'Ana' } } as never);
  vi.mocked(crearPresupuesto)
    .mockReset()
    .mockResolvedValue({ status: 'ok', presupuesto: { id: 1, numero: 3, total: '1000', receptor: { nombre: 'Ana' } } } as never);
});

describe('contestar una tarjeta es tocar su botón (#523)', () => {
  it('(a) «Listo»: un alta, nada al asistente, la tarjeta queda guardada', async () => {
    await montar([gasto(1)]);
    await decir('Listo');
    expect(crearGasto).toHaveBeenCalledTimes(1);
    expect(api.sendChat).not.toHaveBeenCalled();
    expect(screen.getByTestId('gasto-propuesto-guardado')).toBeInTheDocument();
    expect(mensajes()[0]!.gastoResuelto).toEqual({ estado: 'guardado', monto: '186000.00' });
    expect(ultimo()).toMatchObject({ text: 'Listo', soloLocal: true });
    expect(campo()).toHaveValue('');
  });

  it.each([
    ['ingreso', registrarIngreso],
    ['cliente', crearCliente],
    ['presupuesto', crearPresupuesto],
  ] as const)('(b) «dale» guarda el %s', async (kind, alta) => {
    await montar([tarjeta(kind)]);
    await decir('dale');
    expect(alta).toHaveBeenCalledTimes(1);
    expect(mensajes()[0]).toHaveProperty(`${kind}Resuelto.estado`, 'guardado');
    expect(api.sendChat).not.toHaveBeenCalled();
  });

  it('(b) «sí» confirma un correo por el camino del botón y la tarjeta dice «Confirmar»', async () => {
    await montar([correo()]);
    await decir('sí');
    expect(api.sendChat).toHaveBeenCalledWith(expect.objectContaining({ text: 'confirm:1:0', kind: 'callback' }));
    expect(ultimo().text).toBe('sí');
    expect(mensajes()[0]!.hitlRespondido).toEqual({ value: 'confirm:1:0', label: 'Confirmar' });
  });

  it('(c) lo corregido a mano se guarda, también después de salir y volver', async () => {
    const vista = await montar([gasto(1)]);
    await poner('gasto-monto', '186.000,50');
    await recargarSinPerderBorrador(vista);
    expect(screen.getByTestId('gasto-monto')).toHaveValue('186.000,50');
    await decir('sí');
    expect(crearGasto).toHaveBeenCalledWith(expect.objectContaining({ monto: '186000.50' }));
  });

  it('(e) dos abiertas: pregunta, y cada botón guarda la suya', async () => {
    await montar([gasto(1), gasto(2, { monto: '50.00' })]);
    await decir('listo');
    expect(crearGasto).not.toHaveBeenCalled();
    expect(screen.getByText('¿Cuál guardo?')).toBeInTheDocument();
    expect(screen.getByTestId('chat-nota-opciones')).toBeInTheDocument();
    await pasar(ACOMODAR_MS + 50);
    await tocar('chat-nota-opcion-assistant-2');
    expect(crearGasto).toHaveBeenCalledTimes(1);
    expect(crearGasto).toHaveBeenCalledWith(expect.objectContaining({ monto: '50.00' }));
    expect(screen.queryByTestId('chat-nota-opciones')).not.toBeInTheDocument();
  });

  describe('(f) lo que llega después de empezar no se confirma', () => {
    async function correoEnCamino(empezar: () => Promise<void>) {
      window.localStorage.setItem(CLAVE, JSON.stringify([{ id: 'u1', role: 'user', text: 'mandale', creadoEn: Date.now() }]));
      vi.mocked(api.getReply).mockResolvedValueOnce({ replies: [], next_id: 0 }).mockResolvedValue({ replies: [correo()], next_id: 1 });
      pantalla();
      await act(async () => {});
      await empezar();
      await waitFor(() => expect(mensajes()).toHaveLength(2), { timeout: 4000 });
    }

    it('escribiendo', async () => {
      await correoEnCamino(() => escribir('s'));
      await decir('sí');
      expect(api.sendChat).not.toHaveBeenCalled();
      expect(screen.getByText('¿Confirmo el correo?')).toBeInTheDocument();
    });

    it('grabando', async () => {
      await correoEnCamino(async () => {
        await act(async () => void fireEvent.pointerDown(screen.getByLabelText('Mantené presionado para grabar audio')));
      });
      await decir('sí');
      expect(api.sendChat).not.toHaveBeenCalled();
      expect(screen.getByText('¿Confirmo el correo?')).toBeInTheDocument();
    });
  });

  it('(g) factura: ni un pedido, y la tarjeta sigue activa, también al recargar', async () => {
    const vista = await montar([factura]);
    await decir('sí');
    expect(api.sendChat).not.toHaveBeenCalled();
    expect(screen.getByText('Para emitirla, tocá el botón de la tarjeta.')).toBeInTheDocument();
    expect(mensajes()[0]!.facturaResuelta).toBeUndefined();
    await recargar(vista);
    expect(mensajes()[0]!.facturaResuelta).toBeUndefined();
  });

  it.each([
    ['rechazo', new ApiError(400, 'x', 'falta monto'), /No se guardó: falta monto/],
    ['sin respuesta', new TypeError('sin red'), /No sabemos si se guardó/],
  ])('(i) si guardar falla (%s) se lee bajo el mensaje y la tarjeta sigue', async (_c, error, texto) => {
    vi.mocked(crearGasto).mockRejectedValue(error);
    await montar([gasto(1)]);
    await decir('sí');
    expect(ultimo().nota?.texto).toMatch(texto);
    expect(screen.getByTestId('chat-nota')).toHaveTextContent(texto);
    expect(screen.getByTestId('gasto-guardar')).toBeInTheDocument();
  });

  it('(j) la tarjeta pregunta algo: el segundo «sí» no guarda', async () => {
    await montar([gasto(1, { fecha: '2020-01-01' })]);
    await decir('sí');
    await decir('sí');
    expect(crearGasto).not.toHaveBeenCalled();
    expect(screen.getByTestId('gasto-fecha-pregunta')).toBeInTheDocument();
  });

  it('(k) la corrección usa la clave de la primera y la vieja se achica', async () => {
    await montar([gasto(1), gasto(2, { monto: '80.00', reemplaza: 'assistant-1' })]);
    expect(screen.getByTestId('tarjeta-corregida')).toHaveTextContent('Corregida más abajo.');
    await tocar('gasto-guardar');
    expect(crearGasto).toHaveBeenCalledWith(expect.objectContaining({ monto: '80.00', idemKey: 'gasto:assistant-1' }));
  });

  it('(k) la corrección de algo ya guardado no ofrece guardarlo otra vez', async () => {
    window.localStorage.setItem(
      CLAVE,
      JSON.stringify([
        { id: 'assistant-1', role: 'assistant', text: 'a', card: gasto(1).card, gastoResuelto: { estado: 'guardado', monto: '186000.00' } },
      ]),
    );
    vi.mocked(api.getReply)
      .mockResolvedValueOnce({ replies: [gasto(2, { monto: '80.00', reemplaza: 'assistant-1' })], next_id: 2 })
      .mockResolvedValue({ replies: [], next_id: 2 });
    pantalla();
    await waitFor(() => expect(screen.getByTestId('tarjeta-bloqueada')).toBeInTheDocument());
    expect(screen.getByTestId('tarjeta-bloqueada')).toHaveTextContent('Ya estaba guardado');
    expect(screen.queryByTestId('gasto-guardar')).not.toBeInTheDocument();
  });

  it('(l) lo contestado sin salir no queda esperando respuesta al recargar', async () => {
    const vista = await montar([gasto(1)]);
    await decir('sí');
    await recargar(vista);
    expect(screen.queryByText(/Pensando/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-bubble-recibido')).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-bubble-aviso')).not.toBeInTheDocument();
  });

  it('(m) la tarjeta no está montada: avisa', async () => {
    await montar([gasto(1)]);
    vi.mocked(tarjetaMontada).mockReturnValueOnce(undefined).mockReturnValueOnce(undefined);
    await decir('sí');
    await pasar(500);
    expect(crearGasto).not.toHaveBeenCalled();
    expect(screen.getByText('No se guardó: tocá Guardar en la tarjeta.')).toBeInTheDocument();
  });

  it('(n) gasto parecido: pregunta por su código y «Es otro» guarda', async () => {
    vi.mocked(crearGasto)
      .mockRejectedValueOnce(new ApiError(409, 'x', undefined, { detail: { codigo: 'gasto_duplicado_probable', mensaje: '¿Es otro?' } }))
      .mockResolvedValue(GASTO_OK);
    await montar([gasto(1)]);
    await decir('sí');
    expect(crearGasto).toHaveBeenLastCalledWith(expect.objectContaining({ avisarParecido: true }));
    expect(screen.getByTestId('gasto-parecido-pregunta')).toBeInTheDocument();
    expect(mensajes()[0]!.altaSinConfirmar).toBeUndefined();
    await pasar(ACOMODAR_MS + 50);
    await tocar('gasto-parecido-otro');
    expect(crearGasto).toHaveBeenLastCalledWith(expect.objectContaining({ confirmarDuplicado: true }));
    expect(screen.getByTestId('gasto-propuesto-guardado')).toBeInTheDocument();
  });

  it('(n) «Es el mismo» descarta', async () => {
    vi.mocked(crearGasto).mockRejectedValueOnce(
      new ApiError(409, 'x', undefined, { detail: { codigo: 'gasto_duplicado_probable' } }),
    );
    await montar([gasto(1)]);
    await tocar('gasto-guardar');
    await pasar(ACOMODAR_MS + 50);
    await tocar('gasto-parecido-mismo');
    expect(screen.getByTestId('gasto-propuesto-descartado')).toBeInTheDocument();
    expect(crearGasto).toHaveBeenCalledTimes(1);
  });

  it('(ñ) lo escrito a mano viaja con el formato del servidor', async () => {
    await montar([gasto(1)]);
    await poner('gasto-monto', '186.000,50');
    await decir('es alquiler');
    expect(viajado()).toMatchObject({ monto: '186000.50' });
    expect(ultimo().escrito).toBe(true);
  });

  it('la respuesta de la app se trae a la vista: el campo de texto no la tapa', async () => {
    const traer = vi.fn();
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      traer(this.getAttribute('data-testid'));
    };
    await montar([gasto(1, { monto: '' })]);
    await decir('sí');
    await pasar(500);
    expect(traer).toHaveBeenCalledWith('chat-nota');
  });

  it('(x) volver a montar una fila no mueve la pantalla; una nota nueva sí se trae', async () => {
    const traer = vi.fn();
    HTMLElement.prototype.scrollIntoView = traer;
    const conNota = (texto: string): ChatMessage[] => [
      { id: 'a1', role: 'assistant', text: 'Entendí esto.', card: gasto(1).card as never },
      { id: 'u1', role: 'user', text: 'sí', nota: { texto } },
      { id: 'a2', role: 'assistant', text: 'Otra cosa.' },
    ];
    const ver = (m: ChatMessage[]) => (
      <ThemeProvider>
        <MessageList messages={m} onChoice={() => {}} />
      </ThemeProvider>
    );
    const m = conNota('No se guardó.');
    const vista = render(ver(m));
    await pasar(150);
    for (const id of ['u1', 'a2']) lista.sinMontar.add(id);
    vista.rerender(ver(m));
    expect(screen.queryByTestId('chat-nota')).not.toBeInTheDocument();
    lista.sinMontar.clear();
    vista.rerender(ver(m));
    expect(screen.getByTestId('chat-nota')).toBeInTheDocument();
    expect(screen.getByTestId('chat-sin-guardar')).toBeInTheDocument();
    await pasar(150);
    expect(traer).not.toHaveBeenCalled();
    const otra = conNota('No sabemos si se guardó.');
    vista.rerender(ver(otra));
    await pasar(150);
    expect(traer).toHaveBeenCalledTimes(1);
    lista.sinMontar.add('u1');
    vista.rerender(ver(otra));
    lista.sinMontar.clear();
    vista.rerender(ver(otra));
    await pasar(150);
    expect(traer).toHaveBeenCalledTimes(1);
  });

  it('(y) contestar una tarjeta sin montar lleva la lista hasta ella y la guarda', async () => {
    await montar([gasto(1), { id: 2, text: 'Otra cosa.' }]);
    vi.mocked(tarjetaMontada).mockReturnValueOnce(undefined);
    await decir('sí');
    await pasar(ACOMODAR_MS + 50);
    await tocar('chat-nota-opcion-assistant-1');
    await pasar(500);
    expect(lista.saltos).toContainEqual([0, { align: 'center' }]);
    expect(crearGasto).toHaveBeenCalledTimes(1);
  });

  it('(o) al irse una pregunta, el segundo toque no cae en «Cancelar»', async () => {
    vi.mocked(crearGasto)
      .mockReturnValue(new Promise(() => {}))
      .mockRejectedValueOnce(new ApiError(409, 'x', undefined, { detail: { codigo: 'gasto_duplicado_probable' } }));
    await montar([gasto(1)]);
    await tocar('gasto-guardar');
    await pasar(ACOMODAR_MS + 50);
    await tocar('gasto-parecido-otro');
    await tocar('gasto-cancelar');
    expect(screen.queryByText('Esperá: se está guardando.')).not.toBeInTheDocument();
    expect(mensajes()[0]!.gastoResuelto).toBeUndefined();
  });

  it('(o) una marca vieja guardada aparte pasa al mensaje y la tarjeta se ve guardada', async () => {
    window.localStorage.setItem(CLAVE, JSON.stringify([{ id: 'assistant-1', role: 'assistant', text: 'a', card: gasto(1).card }]));
    window.localStorage.setItem('copiloto-gasto-propuesto-resuelto:assistant-1', JSON.stringify({ estado: 'guardado', monto: '186000.00' }));
    vi.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 1 });
    pantalla();
    await act(async () => {});
    expect(mensajes()[0]!.gastoResuelto).toEqual({ estado: 'guardado', monto: '186000.00' });
    expect(screen.getByTestId('gasto-propuesto-guardado')).toBeInTheDocument();
    await decir('sí');
    expect(crearGasto).not.toHaveBeenCalled();
    expect(api.sendChat).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.sendChat).mock.calls[0]![0].tarjetas).toBeUndefined();
    expect(window.localStorage.getItem('copiloto-gasto-propuesto-resuelto:assistant-1')).not.toBeNull();
  });

  it.each([
    ['ingreso', { estado: 'guardado', monto: '500.00', faltan: [] }, { estado: 'guardado', monto: '500.00' }],
    ['cliente', { estado: 'guardado', nombre: 'Ana' }, { estado: 'guardado', cliente: { nombre: 'Ana' } }],
    ['cliente', { estado: 'ya_existe', duenoNombre: 'Ana', duenoId: 5 }, { estado: 'ya_existe', duplicado: { por: 'documento', dueno: { id: 5, nombre: 'Ana' } } }],
    ['presupuesto', { estado: 'descartado' }, { estado: 'descartado' }],
  ])('(o) marca vieja de %s', async (kind, vieja, nueva) => {
    window.localStorage.setItem(CLAVE, JSON.stringify([{ id: 'assistant-1', role: 'assistant', text: 'a', card: OTRAS[kind] }]));
    window.localStorage.setItem(`copiloto-${kind}-propuesto-resuelto:assistant-1`, JSON.stringify(vieja));
    vi.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 1 });
    pantalla();
    await act(async () => {});
    expect(mensajes()[0]).toHaveProperty(`${kind}Resuelto`, expect.objectContaining(nueva));
  });

  it('(p) con dos tarjetas de confirmar, al recargar sólo la última tiene botones', async () => {
    const vista = await montar([correo(1), correo(2)]);
    await recargar(vista);
    expect(screen.getAllByRole('button', { name: 'Confirmar' })).toHaveLength(1);
    expect(screen.getByText('Respondida en el chat')).toBeInTheDocument();
  });

  it('(r) un «sí» resuelto acá no reemplaza el pedido original ni cierra la hoja de «conectá»', async () => {
    const conecta: ReplyMessage = {
      id: 2,
      text: 'Conectá Gmail.',
      createdAt: Date.now(),
      card: { kind: 'requiere_conexion', service: 'gmail', label: 'Gmail', connect_path: '/composio/connect?service=gmail' } as never,
    };
    window.localStorage.setItem(
      CLAVE,
      JSON.stringify([
        { id: 'assistant-1', role: 'assistant', text: 'a', card: gasto(1).card },
        { id: 'u1', role: 'user', text: 'mandale un mail a Ana', creadoEn: Date.now() },
      ]),
    );
    vi.mocked(api.getReply).mockResolvedValueOnce({ replies: [conecta], next_id: 2 }).mockResolvedValue({ replies: [], next_id: 2 });
    pantalla();
    await waitFor(() => expect(screen.getByTestId('sheet-requiere-conexion')).toBeInTheDocument());
    await decir('sí');
    await pasar(ACOMODAR_MS);
    expect(screen.getByTestId('sheet-requiere-conexion')).toBeInTheDocument();
    expect(ultimo().soloLocal).toBe(true);
    expect(conexionPendienteDelHilo(mensajes(), new Set())?.textoOriginal).toBe('mandale un mail a Ana');
  });

  describe('lo que viaja para corregir es lo que muestra la tarjeta', () => {
    const foto = () => gasto(1, { monto: '', monto_sugerido: '900.00' });

    it('foto sin tocar: viaja el total leído y el origen', async () => {
      await montar([foto()]);
      await decir('es alquiler');
      expect(viajado()).toMatchObject({ monto: '900.00', origen: 'foto' });
    });

    it('si la persona borró el importe, viaja vacío', async () => {
      await montar([foto()]);
      await poner('gasto-monto', '');
      await decir('es alquiler');
      expect(viajado()).toMatchObject({ monto: '' });
    });

    it('la corregida que vuelve sin importe no revive el leído', async () => {
      await montar([foto(), gasto(2, { monto: '', reemplaza: 'assistant-1' })]);
      expect(mensajes()[1]!.card!.data).not.toHaveProperty('monto_sugerido');
    });

    it('la cantidad 1.125 del servidor viaja igual', async () => {
      const items = [{ descripcion: 'Queso', cantidad: '1.125', precio_unitario: '1000.00' }];
      await montar([{ ...tarjeta('presupuesto'), card: { kind: 'presupuesto_propuesto', data: { concepto: 'Queso', receptor: { nombre: 'Ana' }, items } } }]);
      await decir('es para Juan');
      expect((viajado().items as { cantidad: string }[])[0]!.cantidad).toBe('1.125');
    });
  });

  describe('la fecha que no se leyó', () => {
    const vieja = () => gasto(1, { fecha: '2026-12-31', fecha_leida: false });
    it.each([
      ['otra fecha', { fecha: '2026-12-30' }, false],
      ['dictada, el mismo día', { fecha: '2026-12-31', fecha_entendida: true }, false],
      ['otro dato', { fecha: '2026-12-31', categoria: 'otros' }, true],
    ])('%s', async (_c, data, sigue) => {
      await montar([vieja(), gasto(2, { ...data, reemplaza: 'assistant-1' })]);
      expect(screen.queryByText(/No leímos la fecha/) != null).toBe(sigue);
    });
  });

  it('(s) cliente repetido: al cambiar el nombre, el botón vuelve a guardar sin forzar', async () => {
    const repetido = { status: 'duplicado', duplicado: { por: 'nombre', dueno: { id: 5, nombre: 'Ana' } } } as never;
    vi.mocked(crearCliente)
      .mockReset()
      .mockResolvedValueOnce(repetido)
      .mockResolvedValueOnce(repetido)
      .mockResolvedValue({ status: 'ok', cliente: { id: 6, nombre: 'Ana Gómez' } } as never);
    await montar([tarjeta('cliente')]);
    await tocar('cliente-guardar');
    await decir('sí');
    expect(crearCliente).toHaveBeenCalledTimes(2);
    expect(ultimo().nota?.texto).toBe('Ya tenés un cliente que se llama Ana.');
    await poner('cliente-nombre', 'Ana Gómez');
    await tocar('cliente-guardar');
    expect(crearCliente).toHaveBeenCalledTimes(3);
    expect(mensajes()[0]).toHaveProperty('clienteResuelto.estado', 'guardado');
    for (const [, opciones] of vi.mocked(crearCliente).mock.calls) expect(opciones).not.toHaveProperty('forzar');
  });

  const CUATRO = [
    ['gasto', () => gasto(1), crearGasto, 'Gastos'],
    ['ingreso', () => tarjeta('ingreso'), registrarIngreso, 'Ingresos'],
    ['cliente', () => tarjeta('cliente'), crearCliente, 'Clientes'],
    ['presupuesto', () => tarjeta('presupuesto'), crearPresupuesto, 'Presupuestos'],
  ] as const;

  describe.each(CUATRO)('en la tarjeta de %s', (kind, propuesta, alta, funcion) => {
    const guardar = `${kind}-guardar`;
    const cancelar = `${kind}-cancelar`;

    it('(d) «sí» dos veces y el botón en el mismo instante: un solo pedido', async () => {
      vi.mocked(alta).mockReturnValue(new Promise(() => {}) as never);
      await montar([propuesta()]);
      await escribir('sí');
      await act(async () => {
        fireEvent.keyDown(campo(), { key: 'Enter' });
        fireEvent.change(campo(), { target: { value: 'sí' } });
        fireEvent.keyDown(campo(), { key: 'Enter' });
        fireEvent.click(screen.getByTestId(guardar));
      });
      await decir('sí');
      expect(alta).toHaveBeenCalledTimes(1);
    });

    it('(k) la corrección usa la clave de la primera', async () => {
      vi.mocked(alta).mockReturnValue(new Promise(() => {}) as never);
      const vieja = propuesta();
      const nueva = { ...vieja, id: 2, card: { ...vieja.card!, data: { ...(vieja.card!.data as object), reemplaza: 'assistant-1' } } };
      await montar([vieja, nueva]);
      await tocar(guardar);
      expect(JSON.stringify(vi.mocked(alta).mock.calls[0])).toContain(`${kind}:assistant-1`);
    });

    it('(p) mientras se guarda, «Cancelar» y «no» no descartan', async () => {
      vi.mocked(alta).mockReturnValue(new Promise(() => {}) as never);
      await montar([propuesta()]);
      await tocar(guardar);
      await tocar(cancelar);
      await decir('no');
      expect(screen.getByText('Esperá: se está guardando.')).toBeInTheDocument();
      expect(screen.queryByTestId(`${kind}-propuesto-descartado`)).not.toBeInTheDocument();
    });

    it('(p) tras un corte y un rechazo claro, «Cancelar» queda en duda', async () => {
      vi.mocked(alta)
        .mockReset()
        .mockRejectedValueOnce(new TypeError('sin red') as never)
        .mockRejectedValue(new ApiError(400, 'x', 'no') as never);
      await montar([propuesta()]);
      await tocar(guardar);
      await tocar(guardar);
      expect(mensajes()[0]!.altaSinConfirmar).toBe(true);
      await tocar(cancelar);
      expect(screen.getByTestId(`${kind}-propuesto-en-duda`)).toHaveTextContent(`No sabemos si se guardó: mirá en ${funcion}.`);
    });

    it('(p) después de recargar con el pedido en curso, «no» queda en duda', async () => {
      vi.mocked(alta).mockReturnValue(new Promise(() => {}) as never);
      const vista = await montar([propuesta()]);
      await tocar(guardar);
      await recargar(vista);
      await decir('no');
      expect(screen.getByTestId(`${kind}-propuesto-en-duda`)).toBeInTheDocument();
    });

    it('(p) con no_disponible queda en duda', async () => {
      vi.mocked(alta).mockReset().mockResolvedValue({ status: 'no_disponible' } as never);
      await montar([propuesta()]);
      await tocar(guardar);
      await tocar(cancelar);
      expect(screen.getByTestId(`${kind}-propuesto-en-duda`)).toBeInTheDocument();
    });

    it('(p) con un rechazo claro y sin duda previa, «no» descarta', async () => {
      vi.mocked(alta).mockReset().mockRejectedValue(new ApiError(400, 'x', 'no') as never);
      await montar([propuesta()]);
      await tocar(guardar);
      await decir('no');
      expect(screen.getByTestId(`${kind}-propuesto-descartado`)).toBeInTheDocument();
    });
  });

  it('bajo una respuesta posterior se lee lo que sigue sin guardar', async () => {
    await montar([gasto(1), { id: 2, text: 'Anoto lo que quieras.' }]);
    expect(screen.getByTestId('chat-sin-guardar')).toHaveTextContent('Sin guardar: gasto de $186.000');
  });
});
