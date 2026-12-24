import { act, renderHook, waitFor } from '@testing-library/react-native';

// Jest (jest-expo) -- describe/it/expect/jest son globales, no se importan de vitest.

/** Almacén en memoria para aislar estos tests de `AsyncStorage` real. */
jest.mock('../../adapters/almacen', () => ({
  almacenClave: {
    leer: jest.fn().mockResolvedValue(null),
    guardar: jest.fn().mockResolvedValue(undefined),
    borrar: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    apiReal: {
      ...actual.apiReal,
      sendChat: jest.fn(),
      sendAudio: jest.fn(),
      sendFoto: jest.fn(),
      getReply: jest.fn(),
    },
  };
});

/** `deleteAsync` -- el borrado de `enviarAudio` es best-effort, así que los tests lo espían para
 *  verificar que se INTENTA, no para que el resultado del envío dependa de él. */
jest.mock('expo-file-system/legacy', () => ({
  deleteAsync: jest.fn().mockResolvedValue(undefined),
}));

import { apiReal as api, conSessionIdActividad, fijarSessionIdActividad } from '@copiloto/core';
import { deleteAsync } from 'expo-file-system/legacy';

import { almacenClave } from '../../adapters/almacen';
import { useChat } from './useChat';

describe('useChat (hook de efectos, fork mobile de DocuMed sin voz/cliente activo)', () => {
  beforeEach(() => {
    jest.mocked(api.sendChat).mockReset();
    jest.mocked(api.sendAudio).mockReset();
    jest.mocked(api.getReply).mockReset();
    jest.mocked(deleteAsync).mockClear();
  });

  it('hidrata y termina con un EstadoChat de historial vacío tras el 1er poll', async () => {
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });

    // `renderHook`/`render` de esta versión de @testing-library/react-native son `async`.
    const { result, unmount } = await renderHook(() => useChat('cli-test'));

    await waitFor(() => expect(result.current.estado).not.toBeNull());
    expect(result.current.estado?.messages).toEqual([]);
    unmount();
  });

  it('send agrega el mensaje del usuario de forma OPTIMISTA (antes de que la red responda)', async () => {
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
    // La red nunca resuelve durante este test -- si el mensaje sólo apareciera DESPUÉS del POST, esta
    // promesa colgada lo dejaría afuera para siempre.
    jest.mocked(api.sendChat).mockReturnValue(new Promise(() => {}));

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      void result.current.send('hola copiloto');
    });

    await waitFor(() =>
      expect(result.current.estado?.messages).toEqual([
        expect.objectContaining({ role: 'user', text: 'hola copiloto' }),
      ]),
    );
    expect(result.current.estado?.sendStatus).toBe('sending');
    unmount();
  });

  it('no manda cliente_id/alcance/modo -- ningún selector de cliente activo existe todavía en el shell', async () => {
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
    jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-1', accepted: true });

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.send('hola copiloto');
    });

    expect(api.sendChat).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'hola copiloto', kind: 'text', payload: null }),
    );
    const llamada = jest.mocked(api.sendChat).mock.calls.at(-1)?.[0];
    expect(llamada).not.toHaveProperty('cliente_id');
    expect(llamada).not.toHaveProperty('alcance');
    expect(llamada).not.toHaveProperty('modo');
    unmount();
  });

  it('el confirm/cancel de un gate (kind:"callback") viaja con el payload tal cual', async () => {
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
    jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-1', accepted: true });

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.send('confirm', { kind: 'callback', payload: { foo: 'bar' } });
    });

    expect(api.sendChat).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'callback', payload: { foo: 'bar' } }),
    );
    unmount();
  });

  // BL-D4 — control negativo: el token que viaja al backend (`cancel:2:0`) NUNCA es lo que la
  // burbuja del usuario pinta. Sin `displayText` (el estado previo al fix, donde la burbuja usaba
  // `trimmed` directo), este test falla mostrando el token crudo en `estado.messages[0].text`.
  it('BL-D4: con displayText, la burbuja pinta el label -- NUNCA el token técnico enviado al backend', async () => {
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
    jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-1', accepted: true });

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.send('cancel:2:0', { kind: 'callback', displayText: 'Cancelar' });
    });

    const burbuja = result.current.estado?.messages[0];
    expect(burbuja).toMatchObject({ role: 'user', text: 'Cancelar' });
    expect(burbuja?.text).not.toContain('cancel:');
    expect(api.sendChat).toHaveBeenCalledWith(expect.objectContaining({ text: 'cancel:2:0' }));
    unmount();
  });

  // H-A4-9 — el confirm/cancel de un gate con `opts.hitlMessageId` marca ESA card `hitlRespondido`,
  // atómico con la burbuja nueva (mismo reducer, ver `chatMachine.test.ts` en `@copiloto/core`).
  // SM-H7 — la marca se escribe antes del POST para frenar el doble toque. Si el POST falla, marca y
  // burbuja se van juntas: con la burbuja sola, `sanitizarHitlRespondido` la volvería a marcar al recargar.
  describe('SM-H7: una respuesta que no salió no queda como respondida', () => {
    const gate = {
      replies: [
        {
          id: 5,
          text: '¿Confirmás?',
          choices: [
            { label: 'Confirmar', value: 'confirm:0:0' },
            { label: 'Cancelar', value: 'cancel:0:0' },
          ],
        },
      ],
      next_id: 5,
    };
    const persistido = () =>
      JSON.stringify(jest.mocked(almacenClave.guardar).mock.calls.map(([, valor]) => valor));

    it('el POST falla: se revierten marca y burbuja, y nada de eso se persiste', async () => {
      jest.mocked(api.getReply).mockResolvedValueOnce(gate).mockResolvedValue({ replies: [], next_id: 5 });
      jest.mocked(api.sendChat).mockRejectedValueOnce(new Error('sin red'));
      const { result, unmount } = await renderHook(() => useChat('cli-test'));
      await waitFor(() => expect(result.current.estado?.messages).toHaveLength(1));
      const id = result.current.estado!.messages[0]!.id;
      jest.mocked(almacenClave.guardar).mockClear();

      await act(async () => {
        await result.current.send('confirm:0:0', { kind: 'callback', displayText: 'Confirmar', hitlMessageId: id });
      });

      expect(result.current.estado?.messages).toHaveLength(1);
      expect(result.current.estado?.messages[0]?.hitlRespondido).toBeUndefined();
      expect(result.current.estado?.sendStatus).toBe('error');
      expect(persistido()).not.toContain('hitlRespondido');
      unmount();
    });

    it('el POST se acepta: la marca se persiste (control positivo)', async () => {
      jest.mocked(api.getReply).mockResolvedValueOnce(gate).mockResolvedValue({ replies: [], next_id: 5 });
      jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-hitl', accepted: true });
      const { result, unmount } = await renderHook(() => useChat('cli-test'));
      await waitFor(() => expect(result.current.estado?.messages).toHaveLength(1));
      const id = result.current.estado!.messages[0]!.id;
      jest.mocked(almacenClave.guardar).mockClear();

      await act(async () => {
        await result.current.send('confirm:0:0', { kind: 'callback', displayText: 'Confirmar', hitlMessageId: id });
      });

      await waitFor(() => expect(persistido()).toContain('hitlRespondido'));
      unmount();
    });
  });

  it('H-A4-9: el confirm/cancel de un gate con hitlMessageId marca ESA card hitlRespondido', async () => {
    jest.mocked(api.getReply)
      // Un poll real trae el reply con la card HITL (confirmar/cancelar) -- así llega en producción.
      .mockResolvedValueOnce({
        replies: [
          {
            id: 5,
            text: 'Vas a publicar en Instagram. ¿Confirmás?',
            choices: [
              { label: 'Publicar', value: 'confirm:0:0' },
              { label: 'Cancelar', value: 'cancel:0:0' },
            ],
          },
        ],
        next_id: 5,
      })
      .mockResolvedValue({ replies: [], next_id: 5 });
    jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-hitl', accepted: true });

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado?.messages).toHaveLength(1));

    const gateMsg = result.current.estado?.messages[0];
    expect(gateMsg?.hitlRespondido).toBeUndefined(); // todavía activa

    await act(async () => {
      await result.current.send('cancel:0:0', {
        kind: 'callback',
        displayText: 'Cancelar',
        hitlMessageId: gateMsg!.id,
      });
    });

    expect(result.current.estado?.messages[0]).toMatchObject({
      id: gateMsg!.id,
      hitlRespondido: { value: 'cancel:0:0', label: 'Cancelar' },
    });
    expect(result.current.estado?.messages[1]).toMatchObject({ role: 'user', text: 'Cancelar' });
    unmount();
  });

  // SM-D5 (#1007) — el DoD: la card responde UNA vez y un segundo toque no reenvía. Los dos `send` salen
  // del mismo frame (no hay re-render entre ellos), que es el caso en que la card todavía no se repintó.
  it('SM-D5: dos toques seguidos sobre la MISMA card mandan UNA sola respuesta', async () => {
    jest.mocked(api.getReply)
      .mockResolvedValueOnce({
        replies: [
          {
            id: 5,
            text: 'Vas a mandar este mail. ¿Confirmás?',
            choices: [
              { label: 'Sí, mandalo', value: 'confirm:0:0' },
              { label: 'Cancelar', value: 'cancel:0:0' },
            ],
          },
        ],
        next_id: 5,
      })
      .mockResolvedValue({ replies: [], next_id: 5 });
    jest.mocked(api.sendChat).mockClear().mockResolvedValue({ wf_id: 'wf-hitl', accepted: true });

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado?.messages).toHaveLength(1));
    const gateId = result.current.estado!.messages[0].id;

    await act(async () => {
      const opts = { kind: 'callback' as const, displayText: 'Sí, mandalo', hitlMessageId: gateId };
      await Promise.all([
        result.current.send('confirm:0:0', opts),
        result.current.send('confirm:0:0', opts),
      ]);
    });

    expect(api.sendChat).toHaveBeenCalledTimes(1);
    // Control de ceguera: la primera respuesta SÍ salió y quedó marcada (si no, "1 llamada" sería trivial).
    expect(result.current.estado?.messages[0].hitlRespondido).toMatchObject({ value: 'confirm:0:0' });
    expect(result.current.estado?.messages.filter((m) => m.role === 'user')).toHaveLength(1);
    unmount();
  });

  it('no se puede enviar vacío o sólo espacios', async () => {
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.send('   ');
    });

    expect(api.sendChat).not.toHaveBeenCalled();
    expect(result.current.estado?.messages).toEqual([]);
    unmount();
  });

  it('el polling no duplica un reply ya visto (cursor stale / carrera de red)', async () => {
    jest.mocked(api.getReply).mockResolvedValueOnce({
      replies: [{ id: 5, text: 'primera respuesta' }],
      next_id: 5,
    });
    jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-x', accepted: true });

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado?.messages).toHaveLength(1));

    // El envío dispara un 2do poll inmediato -- lo mockeamos para que devuelva EL MISMO reply id=5
    // (simula un after_id viejo o una carrera de polling): el reducer debe descartarlo por dedupe.
    jest.mocked(api.getReply).mockResolvedValueOnce({
      replies: [{ id: 5, text: 'primera respuesta' }],
      next_id: 5,
    });

    await act(async () => {
      await result.current.send('otro mensaje');
    });

    await waitFor(() => expect(api.getReply).toHaveBeenCalledTimes(2));
    // 1 mensaje de usuario + 1 de asistente -- el duplicado NO se agrega de nuevo.
    expect(result.current.estado?.messages).toHaveLength(2);
    unmount();
  });

  it('un fallo de red en el POST deja sendStatus en error, sin perder el mensaje optimista', async () => {
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
    jest.mocked(api.sendChat).mockRejectedValueOnce(new Error('network down'));

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.send('se va a perder la respuesta');
    });

    expect(result.current.estado?.sendStatus).toBe('error');
    expect(result.current.estado?.motivoFallo).toBe('red');
    expect(result.current.estado?.messages).toHaveLength(1);
    unmount();
  });

  it('un 401 al enviar queda como sesión vencida, no como fallo genérico', async () => {
    const { UnauthorizedError } = jest.requireActual('@copiloto/core');
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
    jest.mocked(api.sendChat).mockRejectedValueOnce(new UnauthorizedError('token vencido'));

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.send('hola');
    });

    expect(result.current.estado?.sendStatus).toBe('error');
    expect(result.current.estado?.motivoFallo).toBe('sesion_vencida');
    unmount();
  });
});

/**
 * 🔴 Regresión adversarial (hallazgo en device, 2026-07-23): un segundo login en el MISMO device
 * (otro tenant) hidrataba el historial del tenant ANTERIOR — `CLAVE_SESSION` era una clave global sin
 * scope. Este bloque usa un `AlmacenClave` con estado REAL (no mocks estáticos) para probar el caso
 * hostil: tenant A escribe, tenant B lee -- tiene que ver vacío, no la carta ajena.
 */
describe('useChat -- aislamiento por clienteId (no cross-tenant leak)', () => {
  let store: Map<string, string>;

  beforeEach(() => {
    store = new Map();
    jest.mocked(almacenClave.leer).mockImplementation(async (clave) => store.get(clave) ?? null);
    jest.mocked(almacenClave.guardar).mockImplementation(async (clave, valor) => {
      store.set(clave, valor);
    });
    jest.mocked(api.sendChat).mockReset();
    jest.mocked(api.getReply).mockReset();
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
    jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-leak-test', accepted: true });
  });

  afterEach(() => {
    // Restaurar el mock estático global para no filtrar estado a otros describe de este archivo.
    jest.mocked(almacenClave.leer).mockResolvedValue(null);
    jest.mocked(almacenClave.guardar).mockResolvedValue(undefined);
  });

  it('🔴 CONTROL — el MISMO clienteId sí recupera su propio historial (la persistencia funciona)', async () => {
    const primero = await renderHook(() => useChat('tenant-a'));
    await waitFor(() => expect(primero.result.current.estado).not.toBeNull());
    await act(async () => {
      await primero.result.current.send('nota de tenant A');
    });
    await waitFor(() => expect(primero.result.current.estado?.messages).toHaveLength(1));
    await primero.unmount();

    const segundo = await renderHook(() => useChat('tenant-a'));
    await waitFor(() => expect(segundo.result.current.estado?.messages).toHaveLength(1));
    expect(segundo.result.current.estado?.messages[0]).toEqual(
      expect.objectContaining({ text: 'nota de tenant A' }),
    );
    await segundo.unmount();
  });

  it('🔴 tenant B NO ve lo que tenant A escribió en el mismo device', async () => {
    const deA = await renderHook(() => useChat('tenant-a'));
    await waitFor(() => expect(deA.result.current.estado).not.toBeNull());
    await act(async () => {
      await deA.result.current.send('dato sensible de tenant A');
    });
    await waitFor(() => expect(deA.result.current.estado?.messages).toHaveLength(1));
    const sessionIdDeA = deA.result.current.estado?.sessionId;
    await deA.unmount();

    const deB = await renderHook(() => useChat('tenant-b'));
    await waitFor(() => expect(deB.result.current.estado).not.toBeNull());

    expect(deB.result.current.estado?.messages).toEqual([]);
    expect(deB.result.current.estado?.sessionId).not.toBe(sessionIdDeA);
    await deB.unmount();
  });

  it('🔴 `clienteId` vacío (sesión sin resolver) nunca persiste en una clave compartida', async () => {
    const { result, unmount } = await renderHook(() => useChat(''));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.send('no debería guardarse en ningún lado');
    });
    await waitFor(() => expect(result.current.estado?.messages).toHaveLength(1));

    // Nada se escribió en el almacén -- ni bajo una clave de sesión ni de mensajes.
    expect(store.size).toBe(0);
    await unmount();
  });
});

/**
 * H-A4-9 — una card HITL ya respondida no puede seguir siendo clickeable, NI SIQUIERA tras un
 * reload de la app: el estado "ya respondida" tiene que vivir en `AsyncStorage` (dentro del
 * mensaje), no en un estado efímero que se pierde al remontar. Usa el mismo `AlmacenClave` con
 * estado REAL que el bloque de aislamiento por tenant (arriba) para poder sembrar el historial
 * ANTES del primer render, como lo dejaría una sesión previa de verdad.
 */
describe('useChat -- HITL ya respondida sobrevive a un reload (H-A4-9)', () => {
  let store: Map<string, string>;
  const CLIENTE_ID = 'cli-hitl-reload';
  // Mismo formato que `claveMensajes` (privado, `useChat.ts`): `${PREFIJO_MENSAJES}:${clienteId}:${sessionId}`.
  const CLAVE_MENSAJES_PREFIJO = 'copiloto-chat-msgs';
  const CLAVE_SESSION_PREFIJO = 'copiloto-chat-session-id';

  beforeEach(() => {
    store = new Map();
    jest.mocked(almacenClave.leer).mockImplementation(async (clave) => store.get(clave) ?? null);
    jest.mocked(almacenClave.guardar).mockImplementation(async (clave, valor) => {
      store.set(clave, valor);
    });
    jest.mocked(api.sendChat).mockReset();
    jest.mocked(api.getReply).mockReset();
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 5 });
  });

  afterEach(() => {
    jest.mocked(almacenClave.leer).mockResolvedValue(null);
    jest.mocked(almacenClave.guardar).mockResolvedValue(undefined);
  });

  function sembrarHistorial(sessionId: string, mensajes: unknown[]) {
    store.set(`${CLAVE_SESSION_PREFIJO}:${CLIENTE_ID}`, sessionId);
    store.set(`${CLAVE_MENSAJES_PREFIJO}:${CLIENTE_ID}:${sessionId}`, JSON.stringify(mensajes));
  }

  it('rehidrata un HITL YA marcado hitlRespondido tal cual -- sigue deshabilitado', async () => {
    sembrarHistorial('sess-1', [
      {
        id: 'assistant-5',
        role: 'assistant',
        text: 'Vas a publicar en Instagram. ¿Confirmás?',
        choices: [
          { label: 'Publicar', value: 'confirm:0:0' },
          { label: 'Cancelar', value: 'cancel:0:0' },
        ],
        hitlRespondido: { value: 'cancel:0:0', label: 'Cancelar' },
      },
      { id: 'user-9', role: 'user', text: 'Cancelar' },
    ]);

    const { result, unmount } = await renderHook(() => useChat(CLIENTE_ID));
    await waitFor(() => expect(result.current.estado?.messages).toHaveLength(2));

    expect(result.current.estado?.messages[0]).toMatchObject({
      hitlRespondido: { value: 'cancel:0:0', label: 'Cancelar' },
    });
    unmount();
  });

  it('sanitiza un HITL viejo con el token LEGACY (pre-#624, "cancel:0:0") al rehidratar', async () => {
    sembrarHistorial('sess-2', [
      {
        id: 'assistant-5',
        role: 'assistant',
        text: 'Vas a publicar en Instagram. ¿Confirmás?',
        choices: [
          { label: 'Publicar', value: 'confirm:0:0' },
          { label: 'Cancelar', value: 'cancel:0:0' },
        ],
      },
      { id: 'user-9', role: 'user', text: 'cancel:0:0' }, // token crudo LEGACY, no un label
    ]);

    const { result, unmount } = await renderHook(() => useChat(CLIENTE_ID));
    await waitFor(() => expect(result.current.estado?.messages).toHaveLength(2));

    expect(result.current.estado?.messages[0]).toMatchObject({
      hitlRespondido: { value: 'cancel:0:0', label: 'Cancelar' },
    });
    unmount();
  });

  it('un HITL sin respuesta después (sigue activo) NO se marca hitlRespondido', async () => {
    sembrarHistorial('sess-3', [
      {
        id: 'assistant-5',
        role: 'assistant',
        text: 'Vas a publicar en Instagram. ¿Confirmás?',
        choices: [
          { label: 'Publicar', value: 'confirm:0:0' },
          { label: 'Cancelar', value: 'cancel:0:0' },
        ],
      },
    ]);

    const { result, unmount } = await renderHook(() => useChat(CLIENTE_ID));
    await waitFor(() => expect(result.current.estado?.messages).toHaveLength(1));

    expect(result.current.estado?.messages[0]?.hitlRespondido).toBeUndefined();
    unmount();
  });
});

/**
 * K-11 / BL-J8 Parte 1 (mobile) — mismo criterio que el bloque HITL de arriba: `descartarConexion`
 * tiene que persistir la marca `conexionDescartada` en `AsyncStorage` (dentro del mensaje), para que
 * un remonte real (`unmount` + `renderHook` nuevo sobre el MISMO `AlmacenClave`) la rehidrate ya
 * marcada -- no un `useState` efímero que un remonte real perdería.
 */
describe('useChat -- descartarConexion persiste conexionDescartada y sobrevive a un reload', () => {
  let store: Map<string, string>;
  const CLIENTE_ID = 'cli-conexion-reload';

  beforeEach(() => {
    store = new Map();
    jest.mocked(almacenClave.leer).mockImplementation(async (clave) => store.get(clave) ?? null);
    jest.mocked(almacenClave.guardar).mockImplementation(async (clave, valor) => {
      store.set(clave, valor);
    });
    jest.mocked(api.sendChat).mockReset();
    jest.mocked(api.getReply).mockReset();
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 5 });
  });

  afterEach(() => {
    jest.mocked(almacenClave.leer).mockResolvedValue(null);
    jest.mocked(almacenClave.guardar).mockResolvedValue(undefined);
  });

  function sembrarHistorial(sessionId: string, mensajes: unknown[]) {
    store.set(`copiloto-chat-session-id:${CLIENTE_ID}`, sessionId);
    store.set(`copiloto-chat-msgs:${CLIENTE_ID}:${sessionId}`, JSON.stringify(mensajes));
  }

  const CARD_CONEXION = { kind: 'requiere_conexion', service: 'gmail', label: 'Gmail', connect_path: '/x' };

  it('marca conexionDescartada y persiste -- un remonte nuevo la rehidrata ya marcada', async () => {
    sembrarHistorial('sess-1', [
      { id: 'u1', role: 'user', text: 'mandale un mail a Juan' },
      { id: 'a1', role: 'assistant', text: 'Conectá Gmail primero.', card: CARD_CONEXION },
    ]);

    const primero = await renderHook(() => useChat(CLIENTE_ID));
    await waitFor(() => expect(primero.result.current.estado?.messages).toHaveLength(2));

    await act(async () => {
      primero.result.current.descartarConexion('a1');
    });
    expect(primero.result.current.estado?.messages[1]).toMatchObject({
      id: 'a1',
      conexionDescartada: true,
    });
    await primero.unmount();

    // CONTROL: un remonte real (nuevo hook, mismo AlmacenClave) -- si la marca viviera en un
    // `useState` en vez de en el mensaje persistido, este segundo montaje la vería sin marcar.
    const segundo = await renderHook(() => useChat(CLIENTE_ID));
    await waitFor(() => expect(segundo.result.current.estado?.messages).toHaveLength(2));
    expect(segundo.result.current.estado?.messages[1]).toMatchObject({
      id: 'a1',
      conexionDescartada: true,
    });
    await segundo.unmount();
  });

  it('sin descarte previo, el mensaje rehidrata SIN conexionDescartada', async () => {
    sembrarHistorial('sess-2', [
      { id: 'u1', role: 'user', text: 'mandale un mail a Juan' },
      { id: 'a1', role: 'assistant', text: 'Conectá Gmail primero.', card: CARD_CONEXION },
    ]);

    const { result, unmount } = await renderHook(() => useChat(CLIENTE_ID));
    await waitFor(() => expect(result.current.estado?.messages).toHaveLength(2));

    expect(result.current.estado?.messages[1]?.conexionDescartada).toBeUndefined();
    unmount();
  });
});

/**
 * GUARDM parte 2 — `marcarCardResuelta` es el mismo mecanismo que `descartarConexion` (evento
 * `tarjeta_resuelta` de `reducirChat`, persistencia vía `AlmacenClave`), genérico entre las 5 cards
 * de propuesta. Mismo criterio de control: un remonte real (no un re-render) tiene que rehidratar la
 * marca ya puesta.
 */
describe('useChat -- marcarCardResuelta persiste el campo terminal y sobrevive a un reload', () => {
  let store: Map<string, string>;
  const CLIENTE_ID = 'cli-tarjeta-reload';

  beforeEach(() => {
    store = new Map();
    jest.mocked(almacenClave.leer).mockImplementation(async (clave) => store.get(clave) ?? null);
    jest.mocked(almacenClave.guardar).mockImplementation(async (clave, valor) => {
      store.set(clave, valor);
    });
    jest.mocked(api.sendChat).mockReset();
    jest.mocked(api.getReply).mockReset();
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 5 });
  });

  afterEach(() => {
    jest.mocked(almacenClave.leer).mockResolvedValue(null);
    jest.mocked(almacenClave.guardar).mockResolvedValue(undefined);
  });

  function sembrarHistorial(sessionId: string, mensajes: unknown[]) {
    store.set(`copiloto-chat-session-id:${CLIENTE_ID}`, sessionId);
    store.set(`copiloto-chat-msgs:${CLIENTE_ID}:${sessionId}`, JSON.stringify(mensajes));
  }

  const CARD_GASTO = { kind: 'gasto_propuesto', data: { monto: '50000.00' } };

  it('marca gastoResuelto y persiste -- un remonte nuevo la rehidrata ya marcada', async () => {
    sembrarHistorial('sess-1', [
      { id: 'u1', role: 'user', text: 'anotá un gasto de 50000' },
      { id: 'a1', role: 'assistant', text: 'Entendí este gasto.', card: CARD_GASTO },
    ]);

    const primero = await renderHook(() => useChat(CLIENTE_ID));
    await waitFor(() => expect(primero.result.current.estado?.messages).toHaveLength(2));

    await act(async () => {
      primero.result.current.marcarCardResuelta('a1', { gastoResuelto: { estado: 'guardado', monto: '50000.00' } });
    });
    expect(primero.result.current.estado?.messages[1]).toMatchObject({
      id: 'a1',
      gastoResuelto: { estado: 'guardado', monto: '50000.00' },
    });
    await primero.unmount();

    // CONTROL: un remonte real (nuevo hook, mismo AlmacenClave) -- si la marca viviera en un
    // `useState` de la card en vez de en el mensaje persistido, este segundo montaje la vería sin
    // marcar y la card volvería a mostrarse editable (el bug original de esta tanda).
    const segundo = await renderHook(() => useChat(CLIENTE_ID));
    await waitFor(() => expect(segundo.result.current.estado?.messages).toHaveLength(2));
    expect(segundo.result.current.estado?.messages[1]).toMatchObject({
      id: 'a1',
      gastoResuelto: { estado: 'guardado', monto: '50000.00' },
    });
    await segundo.unmount();
  });

  it('sin resolución previa, el mensaje rehidrata SIN gastoResuelto', async () => {
    sembrarHistorial('sess-2', [
      { id: 'u1', role: 'user', text: 'anotá un gasto de 50000' },
      { id: 'a1', role: 'assistant', text: 'Entendí este gasto.', card: CARD_GASTO },
    ]);

    const { result, unmount } = await renderHook(() => useChat(CLIENTE_ID));
    await waitFor(() => expect(result.current.estado?.messages).toHaveLength(2));

    expect(result.current.estado?.messages[1]?.gastoResuelto).toBeUndefined();
    unmount();
  });
});

const ARCHIVO_VOZ = { nombre: 'voz.m4a', mime: 'audio/mp4', datos: 'file:///cache/voz.m4a' };
const ARCHIVO_FOTO = { nombre: 'ticket.jpg', mime: 'image/jpeg', datos: 'file:///cache/ticket.jpg' };

describe('useChat -- enviarAudio (F6, voz-comando corta)', () => {
  beforeEach(() => {
    jest.mocked(api.sendChat).mockReset();
    jest.mocked(api.sendAudio).mockReset();
    jest.mocked(api.getReply).mockReset();
    jest.mocked(deleteAsync).mockClear();
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
  });

  it('transcript OK: agrega el mensaje del usuario (no optimista, recién con el texto real) y arranca el polling', async () => {
    jest.mocked(api.sendAudio).mockResolvedValue({ wf_id: 'wf-a1', accepted: true, transcript: 'anotá esto' });

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.enviarAudio(ARCHIVO_VOZ, 4);
    });

    expect(result.current.estado?.messages).toEqual([
      expect.objectContaining({ role: 'user', text: 'anotá esto', porVoz: { duracionSeg: 4 } }),
    ]);
    expect(result.current.estado?.sendStatus).toBe('waiting');
    // `cliente_id` viaja SIEMPRE, vacío -- ver el docstring del módulo.
    expect(api.sendAudio).toHaveBeenCalledWith(expect.any(String), ARCHIVO_VOZ, '');
    unmount();
  });

  it('CERO retención: borra el archivo local tras un envío exitoso', async () => {
    jest.mocked(api.sendAudio).mockResolvedValue({ wf_id: 'wf-a2', accepted: true, transcript: 'listo' });

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.enviarAudio(ARCHIVO_VOZ, 4);
    });

    expect(deleteAsync).toHaveBeenCalledWith('file:///cache/voz.m4a', { idempotent: true });
    unmount();
  });

  it('CERO retención: borra el archivo local incluso si el upload falla -- el borrado no depende del éxito', async () => {
    jest.mocked(api.sendAudio).mockRejectedValue(new Error('network down'));

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.enviarAudio(ARCHIVO_VOZ, 4);
    });

    expect(deleteAsync).toHaveBeenCalledWith('file:///cache/voz.m4a', { idempotent: true });
    expect(result.current.estado?.sendStatus).toBe('error');
    expect(result.current.estado?.motivoFallo).toBe('red');
    unmount();
  });

  it('transcript vacío (STT no entendió): el envío SALIÓ BIEN, motivo audio_no_entendido, sin mensaje fantasma', async () => {
    jest.mocked(api.sendAudio).mockResolvedValue({ wf_id: 'wf-a3', accepted: true, transcript: '   ' });

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.enviarAudio(ARCHIVO_VOZ, 4);
    });

    expect(result.current.estado?.sendStatus).toBe('error');
    expect(result.current.estado?.motivoFallo).toBe('audio_no_entendido');
    expect(result.current.estado?.messages).toEqual([]);
    unmount();
  });

  it('un 413 del servidor mapea a audio_muy_grande, no a un error genérico', async () => {
    const { ApiError } = jest.requireActual('@copiloto/core');
    jest.mocked(api.sendAudio).mockRejectedValue(new ApiError(413, 'payload too large'));

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.enviarAudio(ARCHIVO_VOZ, 4);
    });

    expect(result.current.estado?.motivoFallo).toBe('audio_muy_grande');
    unmount();
  });
});

describe('useChat -- enviarFoto (Gastos Fase 2, OCR de ticket)', () => {
  beforeEach(() => {
    jest.mocked(api.sendChat).mockReset();
    jest.mocked(api.sendFoto).mockReset();
    jest.mocked(api.getReply).mockReset();
    jest.mocked(deleteAsync).mockClear();
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
  });

  it('upload OK: agrega el mensaje optimista fijo (nunca hay transcript de una foto) y arranca el polling', async () => {
    jest.mocked(api.sendFoto).mockResolvedValue({ wf_id: 'wf-f1', accepted: true });

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.enviarFoto(ARCHIVO_FOTO);
    });

    expect(result.current.estado?.messages).toEqual([
      expect.objectContaining({ role: 'user', text: '📷 Foto del ticket enviada' }),
    ]);
    expect(result.current.estado?.sendStatus).toBe('waiting');
    // `cliente_id` viaja SIEMPRE, vacío -- mismo criterio que `enviarAudio`, ver el docstring del módulo.
    expect(api.sendFoto).toHaveBeenCalledWith(expect.any(String), ARCHIVO_FOTO, '');
    unmount();
  });

  it('CERO retención: borra el archivo local tras un envío exitoso', async () => {
    jest.mocked(api.sendFoto).mockResolvedValue({ wf_id: 'wf-f2', accepted: true });

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.enviarFoto(ARCHIVO_FOTO);
    });

    expect(deleteAsync).toHaveBeenCalledWith('file:///cache/ticket.jpg', { idempotent: true });
    unmount();
  });

  it('CERO retención: borra el archivo local incluso si el upload falla -- el borrado no depende del éxito', async () => {
    jest.mocked(api.sendFoto).mockRejectedValue(new Error('network down'));

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.enviarFoto(ARCHIVO_FOTO);
    });

    expect(deleteAsync).toHaveBeenCalledWith('file:///cache/ticket.jpg', { idempotent: true });
    expect(result.current.estado?.sendStatus).toBe('error');
    expect(result.current.estado?.motivoFallo).toBe('red');
    unmount();
  });

  it('🔴 un 422 mapea a foto_no_legible, NO a audio_no_entendido -- el origen importa', async () => {
    const { ApiError } = jest.requireActual('@copiloto/core');
    jest.mocked(api.sendFoto).mockRejectedValue(new ApiError(422, 'sin ticket reconocible'));

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.enviarFoto(ARCHIVO_FOTO);
    });

    expect(result.current.estado?.motivoFallo).toBe('foto_no_legible');
    expect(result.current.estado?.messages).toEqual([]);
    unmount();
  });

  it('🔴 un 413 mapea a foto_muy_grande, NO a audio_muy_grande -- el origen importa', async () => {
    const { ApiError } = jest.requireActual('@copiloto/core');
    jest.mocked(api.sendFoto).mockRejectedValue(new ApiError(413, 'imagen muy pesada'));

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.enviarFoto(ARCHIVO_FOTO);
    });

    expect(result.current.estado?.motivoFallo).toBe('foto_muy_grande');
    unmount();
  });
});

/**
 * 🔴 La regresión más cara del origen DocuMed: tras 60s el cliente dejaba de preguntar **para
 * siempre**. Una respuesta que llegaba al segundo 61 quedaba en el servidor y la pantalla no se
 * enteraba jamás. El backend de este producto es igual de durable (Temporal) -- misma invariante.
 */
describe('useChat -- el polling NO abandona tras el timeout', () => {
  beforeEach(() => {
    jest.mocked(api.sendChat).mockReset();
    jest.mocked(api.getReply).mockReset();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('🔴 sigue pidiendo /reply DESPUÉS de los 60s, y levanta la respuesta tardía', async () => {
    jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'w1', accepted: true });
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    await act(async () => {
      await result.current.send('hola');
    });

    // Cruzamos el timeout: la máquina marca 'timeout' pero el polling TIENE que seguir vivo.
    await act(async () => {
      jest.advanceTimersByTime(61_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.estado?.sendStatus).toBe('timeout');

    const llamadasAlVencer = jest.mocked(api.getReply).mock.calls.length;

    // La respuesta llega tarde -- exactamente el caso que antes se perdía.
    jest.mocked(api.getReply).mockResolvedValue({
      replies: [{ id: 1, text: 'respuesta tardía' }],
      next_id: 1,
    });

    await act(async () => {
      jest.advanceTimersByTime(30_000);
    });

    expect(jest.mocked(api.getReply).mock.calls.length).toBeGreaterThan(llamadasAlVencer);
    await waitFor(() =>
      expect(result.current.estado?.messages.some((m) => m.text === 'respuesta tardía')).toBe(true),
    );

    unmount();
  });
});

describe('useChat — la conversación activa la publica sólo el chat montado (E1.10f)', () => {
  /** Monta, deja que `enviar` dispare envíos cuya respuesta HTTP queda en manos del test. */
  async function montarChat() {
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
    const vista = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(vista.result.current.estado).not.toBeNull());
    return vista;
  }

  async function pasan120Segundos() {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(120_000);
    });
  }

  const RESPUESTA = { wf_id: 'wf-1', accepted: true, transcript: 'anotá esto' };
  const ARCHIVO = { datos: 'file:///cache/x', nombre: 'x', mime: 'application/octet-stream' };

  afterEach(() => jest.useRealTimers());

  it.each([
    ['texto', api.sendChat, (c: ReturnType<typeof useChat>) => c.send('hola copiloto')],
    ['audio', api.sendAudio, (c: ReturnType<typeof useChat>) => c.enviarAudio(ARCHIVO, 4)],
    ['foto', api.sendFoto, (c: ReturnType<typeof useChat>) => c.enviarFoto(ARCHIVO)],
  ])('(g) %s: termina con el chat desmontado, no publica su conversación ni sigue consultando', async (_tipo, red, enviar) => {
    let contestar!: (v: never) => void;
    jest.mocked(red as jest.Mock).mockReturnValue(new Promise((r) => (contestar = r)));
    const { result, unmount } = await montarChat();
    expect(conSessionIdActividad({})).not.toEqual({});
    jest.useFakeTimers();
    await act(async () => {
      void enviar(result.current);
    });
    await unmount();
    fijarSessionIdActividad(null); // lo que hace el fin de la sesión
    jest.mocked(api.getReply).mockClear();

    await act(async () => contestar(RESPUESTA as never));
    await pasan120Segundos();

    expect(conSessionIdActividad({})).toEqual({});
    expect(api.getReply).not.toHaveBeenCalled();
  });

  it('(h) con dos envíos solapados, al desmontar no queda ninguna consulta andando', async () => {
    const contestar: ((v: never) => void)[] = [];
    jest.mocked(api.sendChat).mockImplementation(() => new Promise((r) => contestar.push(r as never)));
    const { result, unmount } = await montarChat();
    jest.useFakeTimers();
    await act(async () => {
      void result.current.send('uno');
      void result.current.send('dos');
    });
    expect(contestar).toHaveLength(2);
    await act(async () => contestar.forEach((c) => c(RESPUESTA as never)));
    await unmount();
    jest.mocked(api.getReply).mockClear();

    await pasan120Segundos();

    expect(api.getReply).not.toHaveBeenCalled();
  });

  it('(i) al volver a abrir el chat, la respuesta pendiente aparece', async () => {
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
    jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-1', accepted: true });
    const primero = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(primero.result.current.estado).not.toBeNull());
    await act(async () => {
      await primero.result.current.send('hola copiloto');
    });
    await primero.unmount();

    jest.mocked(api.getReply).mockResolvedValue({ replies: [{ id: 1, kind: 'reply', text: 'acá está' }], next_id: 1 } as never);
    const segundo = await renderHook(() => useChat('cli-test'));

    await waitFor(() =>
      expect(segundo.result.current.estado?.messages).toContainEqual(expect.objectContaining({ text: 'acá está' })),
    );
    await segundo.unmount();
  });
});
