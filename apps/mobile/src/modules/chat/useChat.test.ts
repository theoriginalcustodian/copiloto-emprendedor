import { act, renderHook, waitFor } from '@testing-library/react-native';
import { StrictMode } from 'react';
import { AppState } from 'react-native';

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

import {
  ApiError,
  apiReal as api,
  avisosDeEnvio,
  conSessionIdActividad,
  desenlaceGate,
  fijarSessionIdActividad,
  mapearGate,
} from '@copiloto/core';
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

  describe('una card que ya no vale no se puede contestar', () => {
    const reply = {
      id: 5,
      text: 'Vas a mandar este mail. ¿Confirmás?',
      choices: [
        { label: 'Confirmar', value: 'confirm:0:0' },
        { label: 'Cancelar', value: 'cancel:0:0' },
      ],
    };
    const ARCHIVO_CARD = { nombre: 'x', mime: 'audio/m4a', datos: { uri: 'file:///x' } };
    const tocar = { kind: 'callback' as const, displayText: 'Confirmar', hitlMessageId: 'assistant-5' };

    async function conCard() {
      jest.mocked(api.getReply).mockResolvedValueOnce({ replies: [reply], next_id: 5 }).mockResolvedValue({ replies: [], next_id: 5 });
      jest.mocked(api.sendChat).mockClear().mockResolvedValue({ wf_id: 'wf', accepted: true });
      const vista = await renderHook(() => useChat('cli-test'));
      await waitFor(() => expect(vista.result.current.estado?.messages).toHaveLength(1));
      return vista;
    }

    it('después de escribir, el toque no sale y lo escrito queda como escrito', async () => {
      const { result, unmount } = await conCard();
      // #523: un «sí» solo ya no sale al servidor; acá va un mensaje que no es una confirmación.
      await act(async () => void (await result.current.send('Confirmar mañana')));
      await act(async () => void (await result.current.send('confirm:0:0', tocar)));
      expect(api.sendChat).toHaveBeenCalledTimes(1);
      expect(result.current.estado?.messages[1]).toMatchObject({ text: 'Confirmar mañana', escrito: true });
      unmount();
    });

    it('con un audio saliendo, el toque no sale ni la marca', async () => {
      const { result, unmount } = await conCard();
      jest.mocked(api.sendAudio).mockReturnValue(new Promise(() => {}));
      await act(async () => {
        void result.current.enviarAudio(ARCHIVO_CARD, 1);
        await result.current.send('confirm:0:0', tocar);
      });
      expect(api.sendChat).not.toHaveBeenCalled();
      expect(result.current.estado?.messages[0].hitlRespondido).toBeUndefined();
      unmount();
    });

    it('si lo escrito seguro no llegó, la tarjeta vuelve a valer y se confirma', async () => {
      const { result, unmount } = await conCard();
      jest.mocked(api.sendChat).mockRejectedValueOnce(new ApiError(422, 'x'));
      await act(async () => void (await result.current.send('sí, pero mañana')));
      expect(result.current.estado?.messages[1]).toMatchObject({ noLlego: true });
      await act(async () => void (await result.current.send('confirm:0:0', tocar)));
      expect(api.sendChat).toHaveBeenCalledTimes(2);
      expect(api.sendChat).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'confirm:0:0' }));
      expect(result.current.estado?.messages[0].hitlRespondido).toMatchObject({ value: 'confirm:0:0' });
      unmount();
    });

    it('dos mensajes seguidos y la tarjeta del primero llega tarde: tocarla no la deja en «Confirmado»', async () => {
      jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
      jest.mocked(api.sendChat).mockClear().mockResolvedValue({ wf_id: 'wf', accepted: true });
      const { result, unmount } = await renderHook(() => useChat('cli-test'));
      await waitFor(() => expect(result.current.estado).not.toBeNull());
      await act(async () => void (await result.current.send('mandale un mail a Ana')));
      jest.mocked(api.getReply).mockResolvedValue({ replies: [reply, { id: 6, text: '¿Qué asunto le pongo?' }], next_id: 6 });
      await act(async () => void (await result.current.send('decile que voy mañana')));
      await waitFor(() => expect(result.current.estado?.messages).toHaveLength(4));
      jest.mocked(api.getReply).mockResolvedValue({ replies: [{ id: 7, text: 'Ese botón ya no sirve.' }], next_id: 7 });
      await act(async () => void (await result.current.send('confirm:0:0', tocar)));
      await waitFor(() => expect(result.current.estado?.messages).toHaveLength(6));
      const tarjeta = result.current.estado!.messages.find((m) => m.id === 'assistant-5')!;
      expect(desenlaceGate(mapearGate(tarjeta)!)).toBe('indeterminado');
      unmount();
    });

    it('después de una foto sí se puede: la foto no pasa por la conversación', async () => {
      const { result, unmount } = await conCard();
      jest.mocked(api.sendFoto).mockResolvedValue({ wf_id: 'foto', accepted: true });
      await act(async () => void (await result.current.enviarFoto(ARCHIVO_CARD)));
      await act(async () => void (await result.current.send('confirm:0:0', tocar)));
      expect(api.sendChat).toHaveBeenCalledTimes(1);
      unmount();
    });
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

describe('useChat — espera cada respuesta que falta, también al volver (E1.51)', () => {
  type Reply = { id: number; text: string; card?: { kind: string }; choices?: unknown[] };
  type Envio = { ok: () => void; falla: (e?: Error) => void };
  const disco = new Map<string, string>();
  let respuestas: Reply[] = [];
  let envios: Envio[] = [];
  /** El envío queda en el aire hasta que el test lo resuelve. */
  let enMano = false;
  const ARCHIVO = { datos: 'file:///cache/x', nombre: 'x', mime: 'application/octet-stream' };

  const servidor = async (_s: string, despues: number) => {
    const replies = respuestas.filter((r) => r.id > despues);
    return { replies, next_id: replies.length ? replies[replies.length - 1].id : despues } as never;
  };
  const llega = (text: string, extra: Partial<Reply> = {}) =>
    respuestas.push({ id: respuestas.length + 1, text, ...extra });
  const pasa = (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
  const consultas = () => jest.mocked(api.getReply).mock.calls.length;
  const olvidarConsultas = () => jest.mocked(api.getReply).mockClear();
  /** Ninguna consulta más en dos minutos. */
  const sinMasConsultas = async () => {
    olvidarConsultas();
    await pasa(120_000);
    expect(consultas()).toBe(0);
  };
  /** La próxima consulta queda en el aire. */
  const consultaEnElAire = () => {
    let volver!: (replies: Reply[]) => void;
    jest.mocked(api.getReply).mockImplementationOnce(
      () =>
        new Promise((r) => {
          volver = (replies) => r({ replies, next_id: replies.length ? replies[replies.length - 1].id : 0 } as never);
        }),
    );
    return (replies: Reply[]) => act(async () => volver(replies));
  };
  const guardados = () =>
    JSON.parse(
      [...disco.entries()].find(([k]) => k.startsWith('copiloto-chat-msgs:') && k.includes('cli-a'))?.[1] ?? '[]',
    ) as { text: string; noEnviado?: true }[];

  async function abrir(opciones?: { wrapper: typeof StrictMode }) {
    const vista = await renderHook((c: string) => useChat(c), { initialProps: 'cli-a', ...opciones });
    await pasa(0);
    return vista;
  }
  type Vista = Awaited<ReturnType<typeof abrir>>;
  const estado = (v: Vista) => v.result.current.estado!;
  const textos = (v: Vista) => estado(v).messages.map((m) => m.text);
  const manda = async (v: Vista, texto: string) => {
    await act(async () => void v.result.current.send(texto));
    await pasa(0);
  };
  const resolver = async (i: number, como: keyof Envio) => {
    await act(async () => envios[i][como]());
    await pasa(0);
  };

  beforeEach(() => {
    jest.useFakeTimers();
    disco.clear();
    respuestas = [];
    envios = [];
    enMano = false;
    jest.mocked(almacenClave.leer).mockImplementation(async (k: string) => disco.get(k) ?? null);
    jest.mocked(almacenClave.guardar).mockImplementation(async (k: string, v: string) => void disco.set(k, v));
    jest.mocked(api.getReply).mockReset().mockImplementation(servidor);
    jest.mocked(api.sendChat).mockReset().mockImplementation(
      () =>
        new Promise((res, rej) => {
          const envio = { ok: () => res({ wf_id: 'wf', accepted: true }), falla: (e = new Error('red')) => rej(e) };
          envios.push(envio);
          if (!enMano) envio.ok();
        }),
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.mocked(almacenClave.leer).mockReset().mockResolvedValue(null);
    jest.mocked(almacenClave.guardar).mockReset().mockResolvedValue(undefined);
  });

  it.each([
    ['(b) antes del minuto', 3_000],
    ['(c) pasado el minuto', 90_000],
  ])('%s: la respuesta aparece sola al volver', async (_n, demora) => {
    const primero = await abrir();
    await manda(primero, 'hola');
    await primero.unmount();
    const v = await abrir();
    expect(estado(v).sendStatus).toBe('waiting');
    await pasa(demora);
    llega('acá está');
    await pasa(15_000);
    expect(textos(v)).toContain('acá está');
    expect(estado(v).sendStatus).toBe('idle');
    await sinMasConsultas();
  });

  const marcasDeAcuse = () =>
    (guardados() as { text: string; sinAcuse?: true }[]).map((m) => [m.text, m.sinAcuse === true]);

  it('(a2) la app se cierra con el mensaje saliendo: al volver sigue sin acuse', async () => {
    enMano = true;
    const primero = await abrir();
    await manda(primero, 'uno');
    await primero.unmount(); // el envío no vuelve nunca, como con la app muerta
    const v = await abrir();
    expect(estado(v).messages).toEqual([expect.objectContaining({ text: 'uno', sinAcuse: true })]);
  });

  it('(a3) aceptado: lo guardado queda sin la marca', async () => {
    const v = await abrir();
    await manda(v, 'uno');
    expect(marcasDeAcuse()).toEqual([['uno', false]]);
    await v.unmount();
  });

  it('(a4) aceptado con el chat reabierto: se quita la marca y lo que guarda después no la repone', async () => {
    enMano = true;
    const primero = await abrir();
    await manda(primero, 'uno');
    await primero.unmount();
    const v = await abrir(); // hidrata «uno» todavía sin acuse
    await resolver(0, 'ok');
    expect(marcasDeAcuse()).toEqual([['uno', false]]);
    await manda(v, 'dos');
    expect(marcasDeAcuse()).toEqual([['uno', false], ['dos', true]]);
    await resolver(1, 'ok');
    expect(marcasDeAcuse()).toEqual([['uno', false], ['dos', false]]);
    await v.unmount();
  });

  it('(a5) falla: queda como no enviado, sin la otra marca', async () => {
    enMano = true;
    const v = await abrir();
    await manda(v, 'uno');
    await resolver(0, 'falla');
    expect(guardados()).toEqual([expect.objectContaining({ text: 'uno', noEnviado: true })]);
    expect(marcasDeAcuse()).toEqual([['uno', false]]);
    await v.unmount();
  });

  it('(a6) proceso nuevo: marca en disco y llega la respuesta', async () => {
    const p = await abrir();
    await p.unmount();
    const s = disco.get([...disco.keys()].find((k) => k.includes('session'))!);
    disco.set(`copiloto-chat-msgs:cli-a:${s}`, JSON.stringify([{ id: 'user-old', role: 'user', text: 'uno', creadoEn: Date.now(), sinAcuse: true }]));
    const v = await abrir();
    llega('anotado');
    await pasa(5000);
    expect(textos(v)).toEqual(['uno', 'anotado']);
    expect(marcasDeAcuse()).toEqual([['uno', false], ['anotado', false]]);
    await v.unmount();
  });
  it('(a7) proceso nuevo: la respuesta ya estaba guardada', async () => {
    const p = await abrir();
    await p.unmount();
    const s = disco.get([...disco.keys()].find((k) => k.includes('session'))!);
    disco.set(`copiloto-chat-msgs:cli-a:${s}`, JSON.stringify([{ id: 'user-old', role: 'user', text: 'uno', creadoEn: Date.now(), sinAcuse: true }, { id: 'assistant-1', role: 'assistant', text: 'anotado' }]));
    const v = await abrir();
    await pasa(5000);
    expect((estado(v).messages[0] as { sinAcuse?: true }).sinAcuse).toBeUndefined();
    await v.unmount();
  });
  it('(a8) el perdido no se da por recibido con la respuesta de otro', async () => {
    const p = await abrir();
    await p.unmount();
    const s = disco.get([...disco.keys()].find((k) => k.includes('session'))!);
    disco.set(`copiloto-chat-msgs:cli-a:${s}`, JSON.stringify([{ id: 'user-old', role: 'user', text: 'uno', creadoEn: Date.now(), sinAcuse: true }]));
    const v = await abrir();
    await manda(v, 'dos');
    llega('de dos');
    await pasa(5000);
    expect(marcasDeAcuse()).toEqual([['uno', true], ['dos', false], ['de dos', false]]);
    llega('guardado', { card: { kind: 'actividad_registrada' } }); await pasa(5000);
    expect(marcasDeAcuse()[0]).toEqual(['uno', true]);
    await v.unmount();
  });
  it('(a9) chat reabierto mientras salía: aceptado, la PANTALLA pierde la marca', async () => {
    enMano = true;
    const p = await abrir();
    await manda(p, 'uno');
    await p.unmount();
    const v = await abrir();
    await resolver(0, 'ok');
    await pasa(30_000);
    expect(marcasDeAcuse()).toEqual([['uno', false]]);
    expect((estado(v).messages[0] as { sinAcuse?: true }).sinAcuse).toBeUndefined();
    await v.unmount();
  });
  it('(a10) una lectura que falla al aceptar no borra el historial', async () => {
    enMano = true;
    const v = await abrir();
    await manda(v, 'uno');
    jest.mocked(almacenClave.leer).mockResolvedValueOnce(null);
    await resolver(0, 'ok');
    expect(guardados().map((m) => m.text)).toEqual(['uno']);
    await v.unmount();
  });
  it('(a11) respuesta a tarjeta en vuelo y algo guarda en el medio: al volver no dice recibido', async () => {
    llega('¿confirmás?', { choices: [{ value: 'confirm:1:1', label: 'Confirmar' }, { value: 'cancel:1:1', label: 'Cancelar' }] });
    const v = await abrir();
    await pasa(3000);
    enMano = true;
    await act(async () => void v.result.current.send('confirm:1:1', { kind: 'callback', displayText: 'Confirmar', hitlMessageId: 'assistant-1' } as never));
    llega('guardado', { card: { kind: 'actividad_registrada' } });
    await act(async () => { v.result.current.descartarConexion('assistant-1'); });
    await pasa(0);
    await v.unmount();
    const b = guardados().find((m) => m.text === 'Confirmar') as { sinAcuse?: true } | undefined;
    expect(b === undefined || b.sinAcuse === true).toBe(true);
  });

  /** La próxima lectura de esa clave falla, como un disco que no contesta. */
  const fallaLeer = (prefijo: string, veces = 1) => {
    let quedan = veces;
    jest.mocked(almacenClave.leer).mockImplementation(async (k: string, o?: { avisarFalla: boolean }) => {
      if (k.startsWith(prefijo) && quedan-- > 0) {
        if (o?.avisarFalla) throw new Error('disco');
        return null;
      }
      return disco.get(k) ?? null;
    });
  };
  const textosGuardados = () => guardados().map((m) => m.text);

  it('(h1) falla el envío y falla la lectura: el historial no se vacía', async () => {
    enMano = true;
    const v = await abrir();
    await manda(v, 'uno');
    fallaLeer('copiloto-chat-msgs:');
    await resolver(0, 'falla');
    expect(textosGuardados()).toEqual(['uno']);
    await v.unmount();
  });

  it('(h2) falla la lectura al abrir: lo nuevo se suma a lo guardado, en orden y sin repetir', async () => {
    const primero = await abrir();
    for (const t of ['uno', 'dos']) {
      llega(`de ${t}`);
      await manda(primero, t);
    }
    await primero.unmount();
    const clave = [...disco.keys()].find((k) => k.startsWith('copiloto-chat-msgs:'))!;
    const antes = guardados().map((m) => (m.text === 'de uno' ? { ...m, hitlRespondido: true } : m));
    disco.set(clave, JSON.stringify(antes));

    fallaLeer('copiloto-chat-msgs:');
    await pasa(60_000);
    const segundo = await abrir();
    llega('de tres');
    await manda(segundo, 'tres');
    await segundo.unmount();
    expect(textosGuardados()).toEqual(['uno', 'de uno', 'dos', 'de dos', 'tres', 'de tres']);
    expect(guardados().slice(0, 4)).toEqual(antes); // la tarjeta ya respondida sigue respondida

    const tercero = await abrir();
    expect(textos(tercero)).toEqual(['uno', 'de uno', 'dos', 'de dos', 'tres', 'de tres']);
    expect((estado(tercero).messages[4] as { sinAcuse?: true }).sinAcuse).toBeUndefined();
    await tercero.unmount();
  });

  it('(h3) mientras no se pueda leer, no se escribe', async () => {
    const primero = await abrir();
    await manda(primero, 'uno');
    await primero.unmount();
    fallaLeer('copiloto-chat-msgs:', Infinity);
    const segundo = await abrir();
    await manda(segundo, 'dos');
    expect(textosGuardados()).toEqual(['uno']);
    await segundo.unmount();
  });

  it('(h4) falla la lectura de la sesión: no se pierde la que había', async () => {
    const primero = await abrir();
    await manda(primero, 'uno');
    const sesion = estado(primero).sessionId;
    await primero.unmount();
    fallaLeer('copiloto-chat-session-id:');
    await (await abrir()).unmount();
    const tercero = await abrir();
    expect(estado(tercero).sessionId).toBe(sesion);
    expect(textos(tercero)).toContain('uno');
    await tercero.unmount();
  });

  it('(h5) sin poder leer, sale una foto; se reabre bien y la foto termina: no pisa lo guardado', async () => {
    const primero = await abrir();
    await manda(primero, 'uno');
    await primero.unmount();

    fallaLeer('copiloto-chat-msgs:');
    const segundo = await abrir();
    let terminar!: () => void;
    jest.mocked(api.sendFoto).mockImplementationOnce(
      () => new Promise((r) => (terminar = () => r({ accepted: true } as never))),
    );
    await act(async () => void segundo.result.current.enviarFoto(ARCHIVO as never));
    await segundo.unmount();

    const tercero = await abrir();
    expect(textos(tercero)).toEqual(['uno']);
    await act(async () => terminar());
    await pasa(0);
    expect(textosGuardados()[0]).toBe('uno');
    await tercero.unmount();
  });

  it('(h6) con el historial en el tope, las respuestas que ya habían salido no vuelven', async () => {
    const primero = await abrir();
    await manda(primero, 'x');
    await primero.unmount();
    const largo = Array.from({ length: 200 }, (_, i) => [
      { id: `user-${i + 1}`, role: 'user', text: `p${i + 1}`, creadoEn: 1 },
      { id: `assistant-${i + 1}`, role: 'assistant', text: `r${i + 1}` },
    ]).flat();
    largo.forEach((m) => void (m.role === 'assistant' && llega(m.text)));
    disco.set([...disco.keys()].find((k) => k.startsWith('copiloto-chat-msgs:'))!, JSON.stringify(largo.slice(-300)));
    const antes = textosGuardados();

    fallaLeer('copiloto-chat-msgs:');
    const segundo = await abrir();
    await manda(segundo, 'nuevo');
    expect(textosGuardados()).toEqual([...antes, 'nuevo'].slice(-300));
    await segundo.unmount();
  });

  it.each([
    ['ok', [undefined, undefined]],
    ['falla', [true, undefined]],
  ] as const)('(h7) no se pudo leer ni al abrir ni al volver el envío (%s): el guardado siguiente deja bien la marca', async (como, marcas) => {
    enMano = true;
    const v0 = await abrir();
    await v0.unmount();
    fallaLeer('copiloto-chat-msgs:');
    const v = await abrir();
    await manda(v, 'dos');
    fallaLeer('copiloto-chat-msgs:');
    await resolver(0, como);
    await act(async () => v.result.current.descartarConexion('ninguna'));
    await pasa(0);
    const dos = guardados().find((m) => m.text === 'dos') as { noEnviado?: true; sinAcuse?: true };
    expect([dos.noEnviado, dos.sinAcuse]).toEqual(marcas);
    await v.unmount();
  });

  it('(d) sin nada pendiente: idle y una sola consulta', async () => {
    const primero = await abrir();
    await manda(primero, 'hola');
    llega('sí');
    await pasa(5_000);
    await primero.unmount();
    olvidarConsultas();
    consultaEnElAire();
    const v = await abrir();
    expect(estado(v).sendStatus).toBe('idle');
    await pasa(120_000);
    expect(consultas()).toBe(1);
  });

  it('(e) un envío que falló no se espera al volver', async () => {
    enMano = true;
    const primero = await abrir();
    await manda(primero, 'hola');
    await resolver(0, 'falla');
    await primero.unmount();
    olvidarConsultas();
    const v = await abrir();
    await pasa(120_000);
    expect(consultas()).toBe(1);
    expect(estado(v).sendStatus).toBe('idle');
  });

  it('(d2) con 300 mensajes, llega la respuesta: no se consulta más y queda guardada', async () => {
    const primero = await abrir();
    await primero.unmount();
    const claveSesion = [...disco.keys()].find((k) => k.includes('session'))!;
    const viejos = Array.from({ length: 299 }, (_, i) => ({ id: `x${i}`, role: 'assistant', text: 't' }));
    disco.set(
      `copiloto-chat-msgs:cli-a:${disco.get(claveSesion)}`,
      JSON.stringify([...viejos, { id: 'user-ult', role: 'user', text: 'última', creadoEn: Date.now() }]),
    );
    const v = await abrir();
    llega('la respuesta');
    await pasa(3_000);
    expect(guardados().at(-1)?.text).toBe('la respuesta');
    await sinMasConsultas();
    expect(estado(v).sendStatus).toBe('idle');
  });

  it('(e2) falla con el chat cerrado y reabierto: se marca sólo el primero y se espera el segundo', async () => {
    enMano = true;
    const primero = await abrir();
    await manda(primero, 'uno');
    await primero.unmount();
    const v = await abrir();
    await manda(v, 'dos');
    await resolver(1, 'ok');
    await resolver(0, 'falla');
    const marcas = () => guardados().map((m) => [m.text, m.noEnviado === true]);
    expect(marcas()).toEqual([['uno', true], ['dos', false]]);
    await pasa(20_000);
    expect(marcas()).toEqual([['uno', true], ['dos', false]]);
    expect(estado(v).sendStatus).toBe('error');
    olvidarConsultas();
    await pasa(10_000);
    expect(consultas()).toBeGreaterThan(0);
    llega('la de dos');
    await pasa(15_000);
    expect(textos(v)).toContain('la de dos');
    await sinMasConsultas();
  });

  it('(e4) falla con el chat reabierto y enseguida se manda otro: llega y no se consulta más', async () => {
    enMano = true;
    const primero = await abrir();
    await manda(primero, 'uno');
    await primero.unmount();
    const v = await abrir();
    await resolver(0, 'falla');
    await manda(v, 'dos');
    await resolver(1, 'ok');
    llega('la de dos');
    await pasa(3_000);
    expect(textos(v)).toContain('la de dos');
    await sinMasConsultas();
    expect(guardados()[0]).toMatchObject({ text: 'uno', noEnviado: true });
  });

  it('(e3) falla con una consulta en camino que vuelve vacía: queda en error y al reabrir consulta una vez', async () => {
    enMano = true;
    const primero = await abrir();
    await manda(primero, 'uno');
    await primero.unmount();
    const volver = consultaEnElAire();
    const v = await abrir();
    await resolver(0, 'falla');
    await volver([]);
    await pasa(20_000);
    expect(estado(v).sendStatus).toBe('error');
    await v.unmount();
    olvidarConsultas();
    await abrir();
    await pasa(120_000);
    expect(consultas()).toBe(1);
  });

  const falla = async (i: number, error: Error) => {
    await act(async () => envios[i].falla(error));
    await pasa(0);
  };
  const avisos = (v: Vista) => [...avisosDeEnvio(estado(v).messages).values()];

  it.each([
    ['TypeError', new TypeError('sin red'), 'no_se_envio'],
    ['401', new ApiError(401, 'x'), 'no_se_envio'],
    ['403', new ApiError(403, 'x'), 'no_se_envio'],
    ['422', new ApiError(422, 'x'), 'no_se_envio'],
    ['429', new ApiError(429, 'x'), 'no_se_envio'],
    ['SyntaxError', new SyntaxError('cuerpo ilegible'), 'no_se_sabe'],
    ['408', new ApiError(408, 'x'), 'no_se_sabe'],
    ['499', new ApiError(499, 'x'), 'no_se_sabe'],
    ['500', new ApiError(500, 'x'), 'no_se_sabe'],
    ['502', new ApiError(502, 'x'), 'no_se_sabe'],
  ])('(av-a) send falla con %s: %s', async (_n, error, aviso) => {
    enMano = true;
    const v = await abrir();
    await manda(v, 'uno');
    await falla(0, error);
    expect(avisos(v)).toEqual([aviso]);
    expect(estado(v).motivoFallo === 'sin_confirmar').toBe(aviso === 'no_se_sabe');
    await v.unmount();
  });

  it.each([
    ['cerrado', new TypeError('sin red'), true],
    ['cerrado', new ApiError(500, 'x'), false],
    ['reabierto', new TypeError('sin red'), true],
    ['reabierto', new ApiError(500, 'x'), false],
  ])('(av-b) falla con el chat %s (%s): conserva la variante tras consultar y guardar', async (cuando, error, noLlego) => {
    enMano = true;
    const primero = await abrir();
    await manda(primero, 'uno');
    await primero.unmount();
    if (cuando === 'cerrado') await falla(0, error);
    const v = await abrir();
    if (cuando === 'reabierto') {
      await falla(0, error);
      await pasa(5000); // la pantalla nueva se entera en su consulta
      expect(estado(v).sendStatus).toBe('error');
      expect(estado(v).motivoFallo).toBe(noLlego ? 'servidor' : 'sin_confirmar');
      expect(avisos(v)).toEqual([noLlego ? 'no_se_envio' : 'no_se_sabe']);
    }
    await manda(v, 'dos'); // guarda la lista de memoria
    await resolver(1, 'ok');
    await pasa(5000); // consulta
    const marca = (lista: unknown[]) => (lista[0] as { noLlego?: true }).noLlego === true;
    expect(estado(v).messages[0]).toMatchObject({ text: 'uno', noEnviado: true });
    expect(marca(estado(v).messages)).toBe(noLlego);
    expect(marca(guardados())).toBe(noLlego);
    await v.unmount();
  });

  it('(av-g) el que falló, tras cerrar, reabrir y mandar otro que sí llega, lo sigue diciendo', async () => {
    enMano = true;
    const primero = await abrir();
    await manda(primero, 'uno');
    await falla(0, new TypeError('sin red'));
    await primero.unmount();
    const v = await abrir();
    await manda(v, 'dos');
    await resolver(1, 'ok');
    llega('la de dos');
    await pasa(5000);
    expect([...avisosDeEnvio(estado(v).messages)]).toEqual([[estado(v).messages[0]!.id, 'no_se_envio']]);
    await v.unmount();
  });

  it('(av-d) en duda y llega su respuesta: el aviso se va y no vuelve', async () => {
    enMano = true;
    const v = await abrir();
    await manda(v, 'uno');
    await falla(0, new ApiError(500, 'x'));
    expect(avisos(v)).toEqual(['no_se_sabe']);
    await manda(v, 'dos'); // retoma la consulta
    llega('la de uno');
    llega('la de dos');
    await resolver(1, 'ok');
    await pasa(5000);
    expect(textos(v)).toContain('la de dos');
    expect(avisos(v)).toEqual([]);
    await pasa(15_000);
    expect(avisos(v)).toEqual([]);
    await v.unmount();
  });

  it('(av-f) falla la respuesta a una tarjeta: el mensaje propio anterior queda sin aviso', async () => {
    enMano = true;
    const v = await abrir();
    await manda(v, 'uno');
    await resolver(0, 'ok');
    llega('¿Confirmás?', {
      choices: [
        { label: 'Confirmar', value: 'confirm:0:0' },
        { label: 'Cancelar', value: 'cancel:0:0' },
      ],
    });
    await pasa(5000);
    const card = estado(v).messages[1]!.id;
    await act(async () => void v.result.current.send('confirm:0:0', { kind: 'callback', hitlMessageId: card }));
    await falla(1, new ApiError(500, 'x'));
    expect(textos(v)).toEqual(['uno', '¿Confirmás?']);
    expect(avisos(v)).toEqual([]);
    expect(estado(v).messages[0]!.noEnviado).toBeUndefined();
    await v.unmount();
  });

  it('(f) abrir esperando y cerrar: ninguna consulta más', async () => {
    const primero = await abrir();
    await manda(primero, 'hola');
    await primero.unmount();
    const v = await abrir();
    await v.unmount();
    await sinMasConsultas();
  });

  it('(f2) la consulta vieja que vuelve con el chat cerrado no pisa lo nuevo', async () => {
    const primero = await abrir();
    await manda(primero, 'uno');
    await primero.unmount();
    const volver = consultaEnElAire();
    const segundo = await abrir();
    await segundo.unmount();
    const v = await abrir();
    await manda(v, 'dos');
    await volver([{ id: 1, text: 'la de uno' }]);
    expect(guardados().map((m) => m.text)).toContain('dos');
  });

  it.each([
    ['normal', undefined],
    ['StrictMode', { wrapper: StrictMode }],
  ])('(g) %s: abrir esperando y mandar otro deja una sola espera', async (_n, opciones) => {
    const primero = await abrir();
    await manda(primero, 'uno');
    await primero.unmount();
    const v = await abrir(opciones);
    await manda(v, 'dos');
    olvidarConsultas();
    await pasa(15_000);
    expect(consultas()).toBe(10);
  });

  it('(p) una card respondida y aceptada se sigue esperando al volver', async () => {
    const primero = await abrir();
    await manda(primero, 'cobrale');
    llega('¿Confirmás?', {
      choices: [
        { label: 'Confirmar', value: 'confirm:1:0' },
        { label: 'Cancelar', value: 'cancel:1:0' },
      ],
    });
    await pasa(3_000);
    await act(async () => {
      await primero.result.current.send('confirm:1:0', { kind: 'callback', hitlMessageId: 'assistant-1' });
    });
    await primero.unmount();
    const v = await abrir();
    expect(estado(v).sendStatus).toBe('waiting');
  });

  it('(q) cambia la cuenta con una consulta en camino: la nueva queda vacía y sin consultas', async () => {
    const primero = await abrir();
    await manda(primero, 'uno');
    await primero.unmount();
    const volver = consultaEnElAire();
    const v = await abrir();
    await v.rerender('cli-b');
    await pasa(0);
    await volver([{ id: 1, text: 'de la cuenta a' }]);
    expect(estado(v).messages).toEqual([]);
    expect(estado(v).sendStatus).toBe('idle');
    await sinMasConsultas();
  });

  it.each([
    ['(r) uno detrás del otro', false],
    ['(r2) solapados', true],
  ])('%s: sigue hasta que llegan las dos', async (_n, solapados) => {
    enMano = solapados;
    const v = await abrir();
    await manda(v, 'uno');
    await manda(v, 'dos');
    if (solapados) {
      await resolver(0, 'ok');
      await resolver(1, 'ok');
    }
    olvidarConsultas();
    await pasa(15_000);
    expect(consultas()).toBe(10);
    llega('primera');
    await pasa(3_000);
    expect(estado(v).sendStatus).toBe('waiting');
    olvidarConsultas();
    await pasa(3_000);
    expect(consultas()).toBeGreaterThan(0);
    llega('segunda');
    await pasa(3_000);
    expect(estado(v).sendStatus).toBe('idle');
    await sinMasConsultas();
  });

  it('(r3) las dos en la misma consulta: idle y se corta', async () => {
    const v = await abrir();
    await manda(v, 'uno');
    await manda(v, 'dos');
    llega('primera');
    llega('segunda');
    await pasa(3_000);
    expect(estado(v).sendStatus).toBe('idle');
    await sinMasConsultas();
  });

  it('(r4) con una de dos recibida, al volver espera la otra', async () => {
    const primero = await abrir();
    await manda(primero, 'uno');
    await manda(primero, 'dos');
    llega('primera');
    await pasa(3_000);
    await primero.unmount();
    const v = await abrir();
    expect(estado(v).sendStatus).toBe('waiting');
    llega('segunda');
    await pasa(3_000);
    expect(textos(v)).toContain('segunda');
    await sinMasConsultas();
  });

  it.each(['texto', 'audio', 'foto', 'audio no entendido'])(
    '(r5) falla el segundo (%s): error, y la primera respuesta llega igual',
    async (tipo) => {
      const v = await abrir();
      await manda(v, 'uno');
      jest.mocked(api.sendAudio).mockReset();
      jest.mocked(api.sendFoto).mockReset().mockRejectedValue(new Error('red'));
      if (tipo === 'audio no entendido') {
        jest.mocked(api.sendAudio).mockResolvedValue({ wf_id: 'a', accepted: true, transcript: '' });
      } else {
        jest.mocked(api.sendAudio).mockRejectedValue(new Error('red'));
      }
      if (tipo === 'texto') {
        enMano = true;
        await manda(v, 'dos');
        await resolver(1, 'falla');
      } else {
        await act(async () => {
          if (tipo === 'foto') await v.result.current.enviarFoto(ARCHIVO);
          else await v.result.current.enviarAudio(ARCHIVO, 3);
        });
      }
      expect(estado(v).sendStatus).toBe('error');
      olvidarConsultas();
      await pasa(3_000);
      expect(consultas()).toBeGreaterThan(0);
      llega('primera');
      await pasa(3_000);
      expect(textos(v)).toContain('primera');
      expect(estado(v).sendStatus).toBe('error');
      await sinMasConsultas();
    },
  );

  it('(r6) un turno `actividad_registrada` no corta la espera', async () => {
    const v = await abrir();
    await manda(v, 'uno');
    llega('Gasto guardado', { card: { kind: 'actividad_registrada' } });
    await pasa(3_000);
    expect(estado(v).sendStatus).toBe('waiting');
    llega('la respuesta');
    await pasa(3_000);
    expect(estado(v).sendStatus).toBe('idle');
  });

  it('(r7) si no llega nunca, a los 30 minutos se corta', async () => {
    const v = await abrir();
    await manda(v, 'uno');
    await pasa(31 * 60_000);
    expect(estado(v).sendStatus).toBe('idle');
    olvidarConsultas();
    await pasa(10 * 60_000);
    expect(consultas()).toBe(0);
  });

  it('(r8) llega la primera mientras se envía el segundo: sigue `sending` y después espera la otra', async () => {
    const v = await abrir();
    const volver = consultaEnElAire();
    await manda(v, 'uno');
    enMano = true;
    await manda(v, 'dos');
    await volver([{ id: 1, text: 'primera' }]);
    respuestas.push({ id: 1, text: 'primera' });
    expect(estado(v).sendStatus).toBe('sending');
    await resolver(1, 'ok');
    expect(estado(v).sendStatus).toBe('waiting');
    llega('segunda');
    await pasa(3_000);
    expect(estado(v).sendStatus).toBe('idle');
  });
});

describe('useChat -- guardado de lo que no salió (F84)', () => {
  it('con el almacén demorado, marcar el que falló no borra el mensaje siguiente', async () => {
    const store = new Map<string, string>();
    let soltar: () => void = () => {};
    let demorar = false;
    jest.mocked(almacenClave.leer).mockImplementation(async (clave) => {
      const valor = store.get(clave) ?? null; // lo que había al pedirlo
      if (demorar && clave.startsWith('copiloto-chat-msgs')) await new Promise<void>((r) => (soltar = r));
      return valor;
    });
    jest.mocked(almacenClave.guardar).mockImplementation(async (clave, valor) => void store.set(clave, valor));
    jest.mocked(api.sendChat).mockReset().mockRejectedValueOnce(new Error('sin red')).mockResolvedValue({ wf_id: 'w', accepted: true });
    jest.mocked(api.getReply).mockReset().mockResolvedValue({ replies: [], next_id: 0 });

    const { result, unmount } = await renderHook(() => useChat('cli-f84'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());

    demorar = true;
    await act(async () => void result.current.send('primero'));
    demorar = false;
    await act(async () => void result.current.send('segundo'));
    await act(async () => soltar());

    const guardado = () =>
      [...store.entries()]
        .filter(([k]) => k.startsWith('copiloto-chat-msgs'))
        .flatMap(([, v]) => JSON.parse(v) as { text: string; noEnviado?: boolean }[])
        .map((m) => [m.text, m.noEnviado === true]);
    await waitFor(() => expect(guardado()).toEqual([['primero', true], ['segundo', false]]));
    unmount();
  });

  it('el chat reabierto mientras se marca el que falló ve también lo mandado después', async () => {
    const store = new Map<string, string>();
    let soltar: () => void = () => {};
    let demorar = false;
    jest.mocked(almacenClave.leer).mockImplementation(async (clave) => {
      const valor = store.get(clave) ?? null;
      if (demorar && clave.startsWith('copiloto-chat-msgs')) await new Promise<void>((r) => (soltar = r));
      return valor;
    });
    jest.mocked(almacenClave.guardar).mockImplementation(async (clave, valor) => void store.set(clave, valor));
    jest.mocked(api.sendChat).mockReset().mockRejectedValueOnce(new Error('sin red')).mockResolvedValue({ wf_id: 'w', accepted: true });
    jest.mocked(api.getReply).mockReset().mockResolvedValue({ replies: [], next_id: 0 });

    const viejo = await renderHook(() => useChat('cli-f84-reabre'));
    await waitFor(() => expect(viejo.result.current.estado).not.toBeNull());
    demorar = true;
    await act(async () => void viejo.result.current.send('primero'));
    demorar = false;
    await act(async () => void viejo.result.current.send('segundo'));
    await act(async () => viejo.unmount());

    const nuevo = await renderHook(() => useChat('cli-f84-reabre'));
    await act(async () => soltar());
    await waitFor(() => expect(nuevo.result.current.estado?.messages.map((m) => m.text)).toEqual(['primero', 'segundo']));
    nuevo.unmount();
  });
});

describe('useChat -- una lista armada antes de saber la falla (F84)', () => {
  it('el chat reabierto que guarda después no le quita la marca al que falló', async () => {
    const store = new Map<string, string>();
    let fallar: (e: Error) => void = () => {};
    jest.mocked(almacenClave.leer).mockImplementation(async (clave) => store.get(clave) ?? null);
    jest.mocked(almacenClave.guardar).mockImplementation(async (clave, valor) => void store.set(clave, valor));
    jest
      .mocked(api.sendChat)
      .mockReset()
      .mockImplementationOnce(() => new Promise((_, reject) => (fallar = reject)))
      .mockResolvedValue({ wf_id: 'w', accepted: true });
    jest.mocked(api.getReply).mockReset().mockResolvedValue({ replies: [], next_id: 0 });

    const viejo = await renderHook(() => useChat('cli-f84-lista-vieja'));
    await waitFor(() => expect(viejo.result.current.estado).not.toBeNull());
    await act(async () => void viejo.result.current.send('primero'));
    await act(async () => viejo.unmount());

    const nuevo = await renderHook(() => useChat('cli-f84-lista-vieja'));
    await waitFor(() => expect(nuevo.result.current.estado?.messages).toHaveLength(1));
    await act(async () => fallar(new Error('sin red'))); // el reabierto sigue con «primero» sin marca
    await act(async () => void nuevo.result.current.send('segundo'));

    const guardado = () =>
      [...store.entries()]
        .filter(([k]) => k.startsWith('copiloto-chat-msgs:cli-f84-lista-vieja'))
        .flatMap(([, v]) => JSON.parse(v) as { text: string; noEnviado?: boolean }[])
        .map((m) => [m.text, m.noEnviado === true]);
    await waitFor(() => expect(guardado()).toEqual([['primero', true], ['segundo', false]]));
    nuevo.unmount();
  });
});

describe('useChat -- una escritura que falla no traba las que siguen', () => {
  it('el mensaje mandado después de la falla del almacén queda guardado', async () => {
    const store = new Map<string, string>();
    let romper = false;
    jest.mocked(almacenClave.leer).mockImplementation(async (clave) => store.get(clave) ?? null);
    jest.mocked(almacenClave.guardar).mockImplementation(async (clave, valor) => {
      if (romper && clave.startsWith('copiloto-chat-msgs')) throw new Error('almacén lleno');
      store.set(clave, valor);
    });
    jest.mocked(api.sendChat).mockReset().mockResolvedValue({ wf_id: 'w', accepted: true });
    jest.mocked(api.getReply).mockReset().mockResolvedValue({ replies: [], next_id: 0 });

    const { result, unmount } = await renderHook(() => useChat('cli-cola-rota'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());
    romper = true;
    await act(async () => void result.current.send('primero'));
    romper = false;
    await act(async () => void result.current.send('segundo'));

    const guardado = () =>
      [...store.entries()]
        .filter(([k]) => k.startsWith('copiloto-chat-msgs:cli-cola-rota'))
        .flatMap(([, v]) => JSON.parse(v) as { text: string }[])
        .map((m) => m.text);
    await waitFor(() => expect(guardado()).toEqual(['primero', 'segundo']));
    unmount();
  });
});

describe('useChat -- la carga de una cuenta que ya no está en pantalla', () => {
  it('con una escritura de A demorada, reabrir A y pasar a B sin desmontar no deja nada de A en B', async () => {
    const store = new Map<string, string>();
    let soltar: () => void = () => {};
    let demorar = false;
    jest.mocked(almacenClave.leer).mockImplementation(async (clave) => store.get(clave) ?? null);
    jest.mocked(almacenClave.guardar).mockImplementation(async (clave, valor) => {
      if (demorar && clave.startsWith('copiloto-chat-msgs:cli-A-demora')) await new Promise<void>((r) => (soltar = r));
      store.set(clave, valor);
    });
    jest.mocked(api.sendChat).mockReset().mockResolvedValue({ wf_id: 'w', accepted: true });
    jest.mocked(api.getReply).mockReset().mockResolvedValue({ replies: [], next_id: 0 });

    const primero = await renderHook(() => useChat('cli-A-demora'));
    await waitFor(() => expect(primero.result.current.estado).not.toBeNull());
    demorar = true;
    await act(async () => void primero.result.current.send('secreto de A'));
    demorar = false;
    await act(async () => primero.unmount());

    const hook = await renderHook(({ cliente }: { cliente: string }) => useChat(cliente), {
      initialProps: { cliente: 'cli-A-demora' },
    });
    await act(async () => hook.rerender({ cliente: 'cli-B-demora' }));
    await waitFor(() => expect(hook.result.current.estado).not.toBeNull());
    await act(async () => soltar());

    expect([...store.keys()].some((k) => k.startsWith('copiloto-chat-msgs:cli-A-demora'))).toBe(true);
    expect(hook.result.current.estado?.messages).toEqual([]);
    await act(async () => hook.unmount());
  });
});

describe('useChat — al volver a primer plano', () => {
  it('con un envío fallido y otra respuesta en espera, consulta enseguida', async () => {
    jest.useFakeTimers();
    let alCambiar: (estado: string) => void = () => {};
    const espia = jest.spyOn(AppState, 'addEventListener').mockImplementation(((_: string, fn: (s: string) => void) => {
      alCambiar = fn;
      return { remove: jest.fn() };
    }) as never);
    jest.mocked(api.getReply).mockReset().mockResolvedValue({ replies: [], next_id: 0 });
    jest.mocked(api.sendChat).mockReset().mockResolvedValueOnce({ wf_id: 'wf', accepted: true }).mockRejectedValueOnce(new Error('red'));

    const { result, unmount } = await renderHook(() => useChat('cli-test'));
    await waitFor(() => expect(result.current.estado).not.toBeNull());
    await act(async () => void (await result.current.send('uno')));
    await act(async () => void (await result.current.send('dos')));
    expect(result.current.estado?.sendStatus).toBe('error');
    jest.mocked(api.getReply).mockClear();

    await act(async () => alCambiar('active')); // sin avanzar el reloj: no es el intervalo

    expect(api.getReply).toHaveBeenCalledTimes(1);
    unmount();
    espia.mockRestore();
    jest.useRealTimers();
  });
});
