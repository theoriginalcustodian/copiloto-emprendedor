import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

jest.mock('../../adapters/almacen', () => ({
  almacenClave: {
    leer: jest.fn().mockResolvedValue(null),
    guardar: jest.fn().mockResolvedValue(undefined),
    borrar: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('expo-file-system/legacy', () => ({ deleteAsync: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    crearGasto: jest.fn(),
    registrarIngreso: jest.fn(),
    crearCliente: jest.fn(),
    crearPresupuesto: jest.fn(),
    listarConceptos: jest.fn().mockResolvedValue({ status: 'no_disponible' }),
    transcribir: jest.fn(),
    apiReal: { ...actual.apiReal, sendChat: jest.fn(), sendAudio: jest.fn(), sendFoto: jest.fn(), getReply: jest.fn() },
  };
});

import {
  ApiError,
  apiReal as api,
  crearCliente,
  crearGasto,
  crearPresupuesto,
  registrarIngreso,
  transcribir,
  type ReplyMessage,
} from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { ACOMODAR_MS } from '../../theme/glass/campos/ScrollFormulario';
import { ListaMensajes } from './ListaMensajes';
import { empezarEntrada, reiniciarTarjetas } from './tarjetasMontadas';
import { useChat, type UseChatResult } from './useChat';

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
const correo: ReplyMessage = {
  id: 1,
  text: '¿Confirmás?',
  createdAt: Date.now(),
  choices: [
    { label: 'Confirmar', value: 'confirm:0:0' },
    { label: 'Cancelar', value: 'cancel:0:0' },
  ],
  card: { kind: 'confirm', service: 'gmail' },
};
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

let chat: UseChatResult;
function Arnes() {
  chat = useChat('cli-test');
  return (
    <ListaMensajes
      messages={chat.estado?.messages ?? []}
      onChoice={() => {}}
      onResolverTarjeta={chat.marcarCardResuelta}
      onResponder={chat.responderPregunta}
    />
  );
}

async function montar(replies: ReplyMessage[]) {
  jest
    .mocked(api.getReply)
    .mockResolvedValueOnce({ replies, next_id: replies.at(-1)!.id })
    .mockResolvedValue({ replies: [], next_id: replies.at(-1)!.id });
  const vista = await render(
    <ThemeProvider>
      <Arnes />
    </ThemeProvider>,
  );
  await waitFor(() => expect(chat.estado?.messages).toHaveLength(replies.length));
  return vista;
}

/** Escribir y mandar: la entrada empieza con lo que hay en pantalla. */
async function decir(texto: string) {
  await act(async () => {
    empezarEntrada();
    void chat.send(texto);
  });
}
const tocar = async (testID: string) => {
  await act(async () => {
    fireEvent.press(screen.getByTestId(testID));
  });
};
const pasar = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const ultimo = () => chat.estado!.messages.at(-1)!;

beforeEach(() => {
  reiniciarTarjetas();
  jest.clearAllMocks();
  jest.mocked(api.getReply).mockReset();
  jest.mocked(api.sendChat).mockReset().mockResolvedValue({ wf_id: 'wf', accepted: true });
  jest.mocked(crearGasto).mockReset().mockResolvedValue(GASTO_OK);
});

describe('contestar una tarjeta es tocar su botón (#523)', () => {
  it('(a) «Listo»: un alta, nada al asistente, la tarjeta queda guardada', async () => {
    await montar([gasto(1)]);
    await decir('Listo');
    expect(crearGasto).toHaveBeenCalledTimes(1);
    expect(api.sendChat).not.toHaveBeenCalled();
    expect(screen.getByTestId('gasto-propuesto-guardado')).toBeTruthy();
    expect(ultimo()).toMatchObject({ text: 'Listo', soloLocal: true });
  });

  it('(b) lo mismo en ingreso, cliente y presupuesto', async () => {
    jest.mocked(registrarIngreso).mockResolvedValue({ status: 'ok', ingreso: { id: 1, monto: '500.00', falta: [] } } as never);
    jest.mocked(crearCliente).mockResolvedValue({ status: 'ok', cliente: { id: 1, nombre: 'Ana' } } as never);
    jest.mocked(crearPresupuesto).mockResolvedValue({ status: 'ok', presupuesto: { id: 1, numero: 3, total: '1000', receptor: { nombre: 'Ana' } } } as never);
    for (const [kind, alta] of [
      ['ingreso', registrarIngreso],
      ['cliente', crearCliente],
      ['presupuesto', crearPresupuesto],
    ] as const) {
      reiniciarTarjetas();
      const vista = await montar([tarjeta(kind)]);
      await decir('dale');
      expect(alta).toHaveBeenCalledTimes(1);
      expect(chat.estado!.messages[0]).toHaveProperty(`${kind}Resuelto.estado`, 'guardado');
      await vista.unmount();
    }
    expect(api.sendChat).not.toHaveBeenCalled();
  });

  it('(b) «sí» confirma un correo por el camino del botón', async () => {
    await montar([correo]);
    await decir('sí');
    expect(api.sendChat).toHaveBeenCalledWith(expect.objectContaining({ text: 'confirm:0:0', kind: 'callback' }));
    expect(ultimo().text).toBe('sí');
    expect(chat.estado!.messages[0]!.hitlRespondido).toMatchObject({ value: 'confirm:0:0' });
  });

  it('(c) lo corregido a mano se guarda, también después de desmontar la lista', async () => {
    const vista = await montar([gasto(1)]);
    await tocar('gasto-monto-cambiar');
    await act(async () => fireEvent.changeText(screen.getByTestId('gasto-monto-input'), '186.000,50'));
    const mensajes = chat.estado!.messages;
    await vista.rerender(
      <ThemeProvider>
        <ListaMensajes messages={[]} onChoice={() => {}} />
      </ThemeProvider>,
    );
    await vista.rerender(
      <ThemeProvider>
        <ListaMensajes messages={mensajes} onChoice={() => {}} />
      </ThemeProvider>,
    );
    await tocar('gasto-guardar');
    expect(crearGasto).toHaveBeenCalledWith(expect.objectContaining({ monto: '186000.50' }));
  });

  it('(d) «sí» dos veces y el botón en el mismo instante: un solo pedido', async () => {
    jest.mocked(crearGasto).mockReturnValue(new Promise(() => {}));
    await montar([gasto(1)]);
    await act(async () => {
      empezarEntrada();
      void chat.send('sí');
      empezarEntrada();
      void chat.send('sí');
      fireEvent.press(screen.getByTestId('gasto-guardar'));
    });
    expect(crearGasto).toHaveBeenCalledTimes(1);
  });

  it('(e) dos abiertas: pregunta, y cada botón guarda la suya', async () => {
    await montar([gasto(1), gasto(2, { monto: '50.00' })]);
    await decir('listo');
    expect(crearGasto).not.toHaveBeenCalled();
    expect(screen.getByText('¿Cuál guardo?')).toBeTruthy();
    await pasar(ACOMODAR_MS + 50);
    await tocar('chat-nota-opcion-assistant-2');
    expect(crearGasto).toHaveBeenCalledTimes(1);
    expect(crearGasto).toHaveBeenCalledWith(expect.objectContaining({ monto: '50.00' }));
    expect(screen.queryByTestId('chat-nota-opciones')).toBeNull();
  });

  it('(f) el correo llega mientras se escribe: no se confirma', async () => {
    jest.mocked(api.getReply).mockResolvedValueOnce({ replies: [], next_id: 0 });
    await render(
      <ThemeProvider>
        <Arnes />
      </ThemeProvider>,
    );
    await waitFor(() => expect(chat.estado).not.toBeNull());
    empezarEntrada();
    jest.mocked(api.getReply).mockResolvedValue({ replies: [correo], next_id: 1 });
    await act(async () => void (await chat.send('mandale un mail a Ana')));
    await waitFor(() => expect(chat.estado!.messages).toHaveLength(2));
    jest.mocked(api.sendChat).mockClear();
    await act(async () => void chat.send('sí'));
    expect(api.sendChat).not.toHaveBeenCalled();
    expect(screen.getByText('¿Confirmo el correo?')).toBeTruthy();
  });

  it('(g) factura: ni un pedido, y la tarjeta sigue activa', async () => {
    await montar([factura]);
    await decir('sí');
    expect(api.sendChat).not.toHaveBeenCalled();
    expect(screen.getByText('Para emitirla, tocá el botón de la tarjeta.')).toBeTruthy();
    expect(chat.estado!.messages[0]!.facturaResuelta).toBeUndefined();
  });

  it('(h) por voz: transcribe primero y «sí» guarda', async () => {
    jest.mocked(transcribir).mockResolvedValue({ transcript: 'sí' });
    await montar([gasto(1)]);
    empezarEntrada();
    await act(async () => void (await chat.enviarAudio({ nombre: 'a', mime: 'audio/m4a', datos: 'file:///a' }, 2)));
    expect(api.sendAudio).not.toHaveBeenCalled();
    expect(api.sendChat).not.toHaveBeenCalled();
    expect(crearGasto).toHaveBeenCalledTimes(1);
    expect(chat.estado!.messages.find((m) => m.role === 'user')).toMatchObject({ porVoz: { duracionSeg: 2 } });
  });

  it('(h) por voz, otra cosa va a /chat con su marca y las tarjetas sin guardar', async () => {
    jest.mocked(transcribir).mockResolvedValue({ transcript: 'eran 80' });
    await montar([gasto(1, { monto: '186.000,50' })]);
    await act(async () => void (await chat.enviarAudio({ nombre: 'a', mime: 'audio/m4a', datos: 'file:///a' }, 2)));
    expect(api.sendChat).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'eran 80',
        kind: 'text',
        tarjetas: { total: 1, lista: [expect.objectContaining({ data: expect.objectContaining({ monto: '186000.50' }) })] },
      }),
    );
    expect(ultimo().porVoz).toBeDefined();
  });

  it.each([
    ['rechazo', new ApiError(400, 'x', 'falta monto'), /No se guardó: falta monto/],
    ['sin respuesta', new TypeError('sin red'), /No sabemos si se guardó/],
  ])('(i) si guardar falla (%s) se lee bajo el mensaje y la tarjeta sigue', async (_c, error, texto) => {
    jest.mocked(crearGasto).mockRejectedValue(error);
    await montar([gasto(1)]);
    await decir('sí');
    expect(ultimo().nota?.texto).toMatch(texto);
    expect(screen.getByTestId('gasto-guardar')).toBeTruthy();
  });

  it('(j) la tarjeta pregunta algo: el segundo «sí» no guarda', async () => {
    await montar([gasto(1, { fecha: '2020-01-01' })]);
    await decir('sí');
    await decir('sí');
    expect(crearGasto).not.toHaveBeenCalled();
    expect(screen.getByTestId('gasto-fecha-pregunta')).toBeTruthy();
  });

  it('(k) la corrección usa la clave de la primera y la vieja se achica', async () => {
    await montar([gasto(1), gasto(2, { monto: '80.00', reemplaza: 'assistant-1' })]);
    expect(screen.getByTestId('tarjeta-corregida')).toBeTruthy();
    await tocar('gasto-guardar');
    expect(crearGasto).toHaveBeenCalledWith(expect.objectContaining({ monto: '80.00', idemKey: 'gasto:assistant-1' }));
  });

  it('(n) gasto parecido: pregunta por su código y «Es otro» guarda', async () => {
    jest
      .mocked(crearGasto)
      .mockRejectedValueOnce(new ApiError(409, 'x', undefined, { detail: { codigo: 'gasto_duplicado_probable', mensaje: '¿Es otro?' } }))
      .mockResolvedValue(GASTO_OK);
    await montar([gasto(1)]);
    await decir('sí');
    expect(screen.getByTestId('gasto-parecido-pregunta')).toBeTruthy();
    expect(chat.estado!.messages[0]!.altaSinConfirmar).toBeUndefined();
    await pasar(ACOMODAR_MS + 50);
    await tocar('gasto-parecido-otro');
    expect(crearGasto).toHaveBeenLastCalledWith(expect.objectContaining({ confirmarDuplicado: true }));
    expect(screen.getByTestId('gasto-propuesto-guardado')).toBeTruthy();
  });

  it('(o) al irse una pregunta, el segundo toque no cae en «Cancelar»', async () => {
    jest
      .mocked(crearGasto)
      .mockReturnValue(new Promise(() => {}))
      .mockRejectedValueOnce(new ApiError(409, 'x', undefined, { detail: { codigo: 'gasto_duplicado_probable' } }));
    await montar([gasto(1), gasto(2)]);
    await decir('no');
    await pasar(ACOMODAR_MS + 50);
    await tocar('chat-nota-opcion-assistant-1');
    await act(async () => fireEvent.press(screen.getByTestId('gasto-cancelar')));
    expect(chat.estado!.messages[1]!.gastoResuelto).toBeUndefined();
  });

  describe('(p) «no» y «Cancelar» nunca dicen que no se anotó algo que quizá se guardó', () => {
    it.each(['no', 'boton'])('mientras se guarda (%s)', async (como) => {
      jest.mocked(crearGasto).mockReturnValue(new Promise(() => {}));
      await montar([gasto(1)]);
      await tocar('gasto-guardar');
      await (como === 'no' ? decir('no') : tocar('gasto-cancelar'));
      expect(screen.getByText('Esperá: se está guardando.')).toBeTruthy();
      expect(screen.queryByTestId('gasto-propuesto-descartado')).toBeNull();
    });

    it('después de cortarse la red, y aunque luego llegue un rechazo claro', async () => {
      jest.mocked(crearGasto).mockRejectedValueOnce(new TypeError('sin red')).mockRejectedValue(new ApiError(400, 'x', 'no'));
      await montar([gasto(1)]);
      await tocar('gasto-guardar');
      await tocar('gasto-guardar');
      expect(chat.estado!.messages[0]!.altaSinConfirmar).toBe(true);
      await tocar('gasto-cancelar');
      expect(screen.getByTestId('gasto-propuesto-en-duda')).toHaveTextContent('No sabemos si se guardó: mirá en Gastos.');
    });

    it('después de recargar con el pedido en curso', async () => {
      jest.mocked(crearGasto).mockReturnValue(new Promise(() => {}));
      const vista = await montar([gasto(1)]);
      await tocar('gasto-guardar');
      const mensajes = chat.estado!.messages;
      await vista.unmount();
      reiniciarTarjetas();
      const onResolver = jest.fn();
      await render(
        <ThemeProvider>
          <ListaMensajes messages={mensajes} onChoice={() => {}} onResolverTarjeta={onResolver} />
        </ThemeProvider>,
      );
      await tocar('gasto-cancelar');
      expect(onResolver).toHaveBeenCalledWith('assistant-1', { gastoResuelto: { estado: 'en_duda' } });
    });

    it('con no_disponible', async () => {
      jest.mocked(crearGasto).mockResolvedValue({ status: 'no_disponible' });
      await montar([gasto(1)]);
      await tocar('gasto-guardar');
      await tocar('gasto-cancelar');
      expect(screen.getByTestId('gasto-propuesto-en-duda')).toBeTruthy();
    });

    it('con un rechazo claro y sin duda previa, sí descarta', async () => {
      jest.mocked(crearGasto).mockRejectedValue(new ApiError(400, 'x', 'no'));
      await montar([gasto(1)]);
      await tocar('gasto-guardar');
      await decir('no');
      expect(screen.getByTestId('gasto-propuesto-descartado')).toBeTruthy();
    });

    it.each([
      ['ingreso', registrarIngreso, 'Ingresos'],
      ['cliente', crearCliente, 'Clientes'],
      ['presupuesto', crearPresupuesto, 'Presupuestos'],
    ] as const)('%s: tras un corte, «no» queda en duda', async (kind, alta, funcion) => {
      jest.mocked(alta).mockRejectedValue(new TypeError('sin red'));
      await montar([tarjeta(kind)]);
      await decir('sí');
      await decir('no');
      expect(screen.getByTestId(`${kind}-propuesto-en-duda`)).toHaveTextContent(`No sabemos si se guardó: mirá en ${funcion}.`);
    });
  });

  it('bajo una respuesta posterior se lee lo que sigue sin guardar', async () => {
    await montar([gasto(1), { id: 2, text: 'Anoto lo que quieras.' }]);
    expect(screen.getByTestId('chat-sin-guardar')).toHaveTextContent('Sin guardar: gasto de $186.000');
  });
});
