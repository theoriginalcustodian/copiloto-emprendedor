import { act, renderHook } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>();
  return {
    ...actual,
    api: {
      login: vi.fn(),
      me: vi.fn(),
      catalog: vi.fn(),
      sendChat: vi.fn(),
      sendAudio: vi.fn(),
      getReply: vi.fn(),
      warm: vi.fn(),
    },
  };
});

import { avisosDeEnvio, MAX_MENSAJES_HISTORIAL } from '@copiloto/core';
import { api, ApiError } from '../../lib/api';
import { useChat } from './useChat';

const POLL_INTERVAL_MS = 1500;
const WARM_THROTTLE_MS = 5 * 60_000;

describe('useChat', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    vi.mocked(api.sendChat).mockReset();
    vi.mocked(api.sendAudio).mockReset();
    vi.mocked(api.getReply).mockReset();
    vi.mocked(api.warm).mockReset();
    vi.mocked(api.warm).mockResolvedValue({ warmed: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('send agrega el msg del usuario ya mismo y la respuesta del assistant llega por polling', async () => {
    vi.mocked(api.sendChat).mockResolvedValueOnce({ wf_id: 'wf-1', accepted: true });
    vi.mocked(api.getReply)
      // poll de rehidratación al montar (Task 19/review): sesión nueva, sin historial -> after_id=0.
      .mockResolvedValueOnce({ replies: [], next_id: 0 })
      // 1er poll (inmediato, disparado por send): todavía nada — el agente durable sigue procesando.
      .mockResolvedValueOnce({ replies: [], next_id: 0 })
      // 2do poll (disparado por el intervalo): llega la respuesta.
      .mockResolvedValueOnce({ replies: [{ id: 1, text: 'Hola, en qué te ayudo?' }], next_id: 1 });

    const { result } = renderHook(() => useChat());

    // Deja resolver el poll de rehidratación disparado al montar antes de enviar (aísla el flujo).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(api.getReply).toHaveBeenCalledTimes(1);
    expect(api.getReply).toHaveBeenNthCalledWith(1, expect.any(String), 0);
    expect(result.current.messages).toHaveLength(0);

    await act(async () => {
      await result.current.send('Hola');
    });

    // El mensaje del usuario aparece de inmediato, sin esperar al agente.
    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0]).toMatchObject({ role: 'user', text: 'Hola' });
    expect(result.current.sendStatus).toBe('waiting');

    // Deja resolver el 1er poll inmediato (sin timers de por medio).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.messages).toHaveLength(1); // todavía sin respuesta
    expect(api.getReply).toHaveBeenCalledTimes(2);

    // Avanza el intervalo de polling -> dispara el 3er getReply, que sí trae la respuesta.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    });

    expect(api.getReply).toHaveBeenCalledTimes(3);
    expect(result.current.messages).toHaveLength(2);
    expect(result.current.messages[1]).toMatchObject({ role: 'assistant', text: 'Hola, en qué te ayudo?' });
    expect(result.current.sendStatus).toBe('idle');

    // El polling se detuvo (llegó la respuesta) — avanzar más no debería generar más llamadas.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);
    });
    expect(api.getReply).toHaveBeenCalledTimes(3);
  });

  // BL-D4 — control negativo: un HITL/desambiguación manda al backend el token técnico
  // (`cancel:2:0`) pero la burbuja del usuario tiene que pintar el LABEL que vio y tocó
  // ('Cancelar'), nunca el token. Si `send()` no soporta `displayText` (el estado previo al fix,
  // donde la burbuja usaba directamente `trimmed`), este test falla mostrando el token crudo.
  it('BL-D4: con displayText, la burbuja pinta el label — NUNCA el token técnico enviado al backend', async () => {
    vi.mocked(api.sendChat).mockResolvedValueOnce({ wf_id: 'wf-hitl-1', accepted: true });
    vi.mocked(api.getReply)
      .mockResolvedValueOnce({ replies: [], next_id: 0 }) // poll de rehidratación al montar
      .mockResolvedValueOnce({ replies: [], next_id: 0 }); // 1er poll tras el callback

    const { result } = renderHook(() => useChat());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    await act(async () => {
      await result.current.send('cancel:2:0', { kind: 'callback', displayText: 'Cancelar' });
    });

    // La burbuja optimista muestra el label...
    expect(result.current.messages[0]).toMatchObject({ role: 'user', text: 'Cancelar' });
    expect(result.current.messages[0].text).not.toContain('cancel:');
    // ...pero el backend igual recibe el token técnico que espera el protocolo HITL.
    expect(api.sendChat).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'cancel:2:0', kind: 'callback' }),
    );
  });

  it('ignora texto vacío/solo-espacios sin llamar a la API', async () => {
    const { result } = renderHook(() => useChat());

    await act(async () => {
      await result.current.send('   ');
    });

    expect(result.current.messages).toHaveLength(0);
    expect(api.sendChat).not.toHaveBeenCalled();
  });

  it('si sendChat falla, marca sendStatus=error y no arranca el polling (más allá del poll de rehidratación al montar)', async () => {
    vi.mocked(api.getReply).mockResolvedValueOnce({ replies: [], next_id: 0 }); // poll de rehidratación al montar
    vi.mocked(api.sendChat).mockRejectedValueOnce(new Error('network down'));

    const { result } = renderHook(() => useChat());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0); // deja resolver el poll de montaje antes de enviar
    });
    expect(api.getReply).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.send('Hola');
    });

    expect(result.current.sendStatus).toBe('error');
    expect(api.getReply).toHaveBeenCalledTimes(1); // el fallo de sendChat no agrega llamadas nuevas
  });

  describe('sendAudio (Task 19)', () => {
    it('sube el blob, agrega el transcript como msg de usuario (recién con la respuesta) y pollea /reply', async () => {
      vi.mocked(api.sendAudio).mockResolvedValueOnce({
        wf_id: 'wf-audio-1',
        accepted: true,
        transcript: 'Mandale un mail a Juan',
      });
      vi.mocked(api.getReply)
        .mockResolvedValueOnce({ replies: [], next_id: 0 }) // poll de rehidratación al montar
        .mockResolvedValueOnce({ replies: [], next_id: 0 }) // 1er poll (inmediato, disparado por sendAudio)
        .mockResolvedValueOnce({ replies: [{ id: 1, text: 'Dale, se lo mando.' }], next_id: 1 }); // por el intervalo

      const { result } = renderHook(() => useChat());
      const blob = new Blob(['fake-audio-bytes'], { type: 'audio/webm' });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0); // deja resolver el poll de montaje
      });
      expect(api.getReply).toHaveBeenCalledTimes(1);

      await act(async () => {
        await result.current.sendAudio(blob, 6);
      });

      expect(api.sendAudio).toHaveBeenCalledWith(expect.any(String), blob);
      expect(result.current.messages).toHaveLength(1);
      expect(result.current.messages[0]).toMatchObject({
        role: 'user',
        text: 'Mandale un mail a Juan',
        porVoz: { duracionSeg: 6 },
      });
      expect(result.current.sendStatus).toBe('waiting');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(api.getReply).toHaveBeenCalledTimes(2);
      expect(result.current.messages).toHaveLength(1); // todavía sin respuesta del agente

      await act(async () => {
        await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      });
      expect(api.getReply).toHaveBeenCalledTimes(3);
      expect(result.current.messages).toHaveLength(2);
      expect(result.current.messages[1]).toMatchObject({ role: 'assistant', text: 'Dale, se lo mando.' });
      expect(result.current.sendStatus).toBe('idle');
    });

    it('si sendAudio falla (ej. STT/red), marca sendStatus=error y no arranca el polling ni agrega mensaje', async () => {
      vi.mocked(api.getReply).mockResolvedValueOnce({ replies: [], next_id: 0 }); // poll de rehidratación al montar
      vi.mocked(api.sendAudio).mockRejectedValueOnce(new Error('network down'));

      const { result } = renderHook(() => useChat());
      const blob = new Blob(['x'], { type: 'audio/webm' });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0); // deja resolver el poll de montaje
      });
      expect(api.getReply).toHaveBeenCalledTimes(1);

      await act(async () => {
        await result.current.sendAudio(blob, 3);
      });

      expect(result.current.sendStatus).toBe('error');
      expect(result.current.messages).toHaveLength(0);
      expect(api.getReply).toHaveBeenCalledTimes(1); // el fallo de sendAudio no agrega llamadas nuevas
    });
  });

  describe('rehidratación + poll-on-mount (durabilidad — fix de review adversarial)', () => {
    const SESSION_ID = 'sess-rehidratacion-test';
    const MESSAGES_KEY = `copiloto-chat-msgs:${SESSION_ID}`;

    beforeEach(() => {
      window.localStorage.setItem('copiloto-chat-session-id', SESSION_ID);
    });

    it('al montar, rehidrata los messages persistidos en localStorage', async () => {
      const persisted = [
        { id: 'user-1', role: 'user', text: 'Mandale un mail a Juan' },
        { id: 'assistant-3', role: 'assistant', text: 'Dale, ya lo hice.' },
      ];
      window.localStorage.setItem(MESSAGES_KEY, JSON.stringify(persisted));
      vi.mocked(api.getReply).mockResolvedValueOnce({ replies: [], next_id: 3 });

      const { result } = renderHook(() => useChat());

      // Rehidratado YA en el primer render — no hace falta esperar ningún poll para verlo.
      expect(result.current.messages).toEqual(persisted);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    });

    it('al montar, dispara un poll con after_id = mayor id de assistant ya visto, y agrega replies que llegaron mientras estaba desmontado', async () => {
      const persisted = [
        { id: 'user-1', role: 'user', text: 'Mandale un mail a Juan' },
        { id: 'assistant-3', role: 'assistant', text: 'Dale, ya lo hice.' },
      ];
      window.localStorage.setItem(MESSAGES_KEY, JSON.stringify(persisted));
      vi.mocked(api.getReply).mockResolvedValueOnce({
        replies: [{ id: 4, text: 'Además, le mandé el recordatorio (esto llegó mientras no mirabas).' }],
        next_id: 4,
      });

      const { result } = renderHook(() => useChat());

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(api.getReply).toHaveBeenCalledWith(SESSION_ID, 3); // after_id derivado del rehidratado, NO 0
      expect(result.current.messages).toHaveLength(3);
      expect(result.current.messages[2]).toMatchObject({
        role: 'assistant',
        text: 'Además, le mandé el recordatorio (esto llegó mientras no mirabas).',
      });
    });

    it('sin messages persistidos, el poll de montaje usa after_id=0', async () => {
      vi.mocked(api.getReply).mockResolvedValueOnce({ replies: [], next_id: 0 });

      renderHook(() => useChat());

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(api.getReply).toHaveBeenCalledWith(SESSION_ID, 0);
    });

    it('persiste messages en localStorage tras un send', async () => {
      vi.mocked(api.getReply).mockResolvedValueOnce({ replies: [], next_id: 0 }); // poll de montaje
      vi.mocked(api.sendChat).mockResolvedValueOnce({ wf_id: 'wf-2', accepted: true });

      const { result } = renderHook(() => useChat());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      await act(async () => {
        await result.current.send('Hola de nuevo');
      });

      const stored: unknown = JSON.parse(window.localStorage.getItem(MESSAGES_KEY) ?? '[]');
      expect(stored).toHaveLength(1);
      expect(stored).toMatchObject([{ role: 'user', text: 'Hola de nuevo' }]);
    });
  });

  // H-A4-9 — una card HITL ya respondida no debe seguir siendo clickeable, NI SIQUIERA tras un
  // reload: el estado de "ya respondida" tiene que vivir en el MENSAJE persistido, no en un estado
  // efímero de React que se pierde al remontar.
  describe('HITL ya respondida sobrevive a un reload (H-A4-9)', () => {
    const SESSION_ID = 'sess-hitl-respondida-test';
    const MESSAGES_KEY = `copiloto-chat-msgs:${SESSION_ID}`;

    beforeEach(() => {
      window.localStorage.setItem('copiloto-chat-session-id', SESSION_ID);
      vi.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
    });

    it('rehidrata un HITL YA marcado hitlRespondido tal cual — sigue deshabilitado', async () => {
      const persisted = [
        {
          id: 'assistant-1',
          role: 'assistant',
          text: 'Cobro a **Juan** por $1.000.',
          choices: [
            { label: 'Sí, cobrar', value: 'confirm_1' },
            { label: 'Cancelar', value: 'cancel_1' },
          ],
          card: { service: 'mercadopago', label: 'Mercado Pago' },
          hitlRespondido: { value: 'cancel_1', label: 'Cancelar' },
        },
        { id: 'user-1', role: 'user', text: 'Cancelar' },
      ];
      window.localStorage.setItem(MESSAGES_KEY, JSON.stringify(persisted));

      const { result } = renderHook(() => useChat());

      // Control negativo implícito: si el código viejo no soportara `hitlRespondido`, este campo se
      // perdería al pasar por `acotarMensajes`/`JSON.parse` — no es el caso, viaja tal cual.
      expect(result.current.messages[0]).toMatchObject({
        hitlRespondido: { value: 'cancel_1', label: 'Cancelar' },
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    });

    it('sanitiza un HITL viejo con el token LEGACY (pre-#624, "cancel:2:0") al rehidratar', async () => {
      // Formato de ANTES de BL-D4/#624: la burbuja de respuesta pintaba el `value` técnico crudo
      // (`cancel:<turn>:<step>`), no el label — y `hitlRespondido` ni existía todavía.
      const persisted = [
        {
          id: 'assistant-1',
          role: 'assistant',
          text: 'Voy a publicar el posteo. ¿Confirmás?',
          choices: [
            { label: 'Sí, publicar', value: 'confirm:2:0' },
            { label: 'Cancelar', value: 'cancel:2:0' },
          ],
          card: { service: 'instagram', label: 'Instagram' },
        },
        { id: 'user-1', role: 'user', text: 'cancel:2:0' }, // token crudo LEGACY, no un label
      ];
      window.localStorage.setItem(MESSAGES_KEY, JSON.stringify(persisted));

      const { result } = renderHook(() => useChat());

      expect(result.current.messages[0]).toMatchObject({
        hitlRespondido: { value: 'cancel:2:0', label: 'Cancelar' },
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    });

    it('un HITL sin respuesta después (sigue activo) NO se marca hitlRespondido', async () => {
      const persisted = [
        {
          id: 'assistant-1',
          role: 'assistant',
          text: 'Voy a publicar el posteo. ¿Confirmás?',
          choices: [
            { label: 'Sí, publicar', value: 'confirm:2:0' },
            { label: 'Cancelar', value: 'cancel:2:0' },
          ],
          card: { service: 'instagram', label: 'Instagram' },
        },
      ];
      window.localStorage.setItem(MESSAGES_KEY, JSON.stringify(persisted));

      const { result } = renderHook(() => useChat());

      expect(result.current.messages[0].hitlRespondido).toBeUndefined();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    });

    it('send con hitlMessageId marca ESA card hitlRespondido, atómico con la burbuja nueva, y persiste', async () => {
      vi.mocked(api.sendChat).mockResolvedValueOnce({ wf_id: 'wf-hitl-2', accepted: true });
      const persisted = [
        {
          id: 'assistant-1',
          role: 'assistant',
          text: 'Voy a publicar el posteo. ¿Confirmás?',
          choices: [
            { label: 'Sí, publicar', value: 'confirm:2:0' },
            { label: 'Cancelar', value: 'cancel:2:0' },
          ],
          card: { service: 'instagram', label: 'Instagram' },
        },
      ];
      window.localStorage.setItem(MESSAGES_KEY, JSON.stringify(persisted));

      const { result } = renderHook(() => useChat());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.messages[0].hitlRespondido).toBeUndefined(); // todavía activa

      await act(async () => {
        await result.current.send('cancel:2:0', {
          kind: 'callback',
          displayText: 'Cancelar',
          hitlMessageId: 'assistant-1',
        });
      });

      expect(result.current.messages[0]).toMatchObject({
        id: 'assistant-1',
        hitlRespondido: { value: 'cancel:2:0', label: 'Cancelar' },
      });

      const stored: unknown = JSON.parse(window.localStorage.getItem(MESSAGES_KEY) ?? '[]');
      expect(stored).toMatchObject([
        { id: 'assistant-1', hitlRespondido: { value: 'cancel:2:0', label: 'Cancelar' } },
        { role: 'user', text: 'Cancelar' },
      ]);
    });
  });

  // HOJA — «Ahora no» (sheet «conectá X») tiene que sobrevivir a un reload igual que `hitlRespondido`
  // arriba: la marca vive en el MENSAJE persistido, no en el `useState<Set>` que tenía
  // `useConexionRequerida.ts` antes del fix (memoria, se perdía al recargar y la hoja reaparecía
  // tapando el composer — BIS2 paso (c)).
  describe('«Ahora no» sobrevive a un reload (HOJA)', () => {
    const SESSION_ID = 'sess-hoja-ahora-no-test';
    const MESSAGES_KEY = `copiloto-chat-msgs:${SESSION_ID}`;

    beforeEach(() => {
      window.localStorage.setItem('copiloto-chat-session-id', SESSION_ID);
      vi.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
    });

    it('marcarConexionDescartada marca el mensaje y lo persiste en localStorage', async () => {
      const persisted = [
        { id: 'user-1', role: 'user', text: 'mandale un mail a Juan' },
        {
          id: 'assistant-1',
          role: 'assistant',
          text: 'Para eso necesito que conectes Gmail primero.',
          card: { kind: 'requiere_conexion', service: 'gmail', label: 'Gmail', connect_path: '/x' },
        },
      ];
      window.localStorage.setItem(MESSAGES_KEY, JSON.stringify(persisted));

      const { result } = renderHook(() => useChat());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.messages[1].conexionDescartada).toBeUndefined(); // todavía vigente

      act(() => result.current.marcarConexionDescartada('assistant-1'));

      expect(result.current.messages[1]).toMatchObject({ id: 'assistant-1', conexionDescartada: true });
      const stored: unknown = JSON.parse(window.localStorage.getItem(MESSAGES_KEY) ?? '[]');
      expect(stored).toMatchObject([{ id: 'user-1' }, { id: 'assistant-1', conexionDescartada: true }]);
    });

    it('rehidrata un mensaje YA marcado conexionDescartada tal cual', async () => {
      const persisted = [
        {
          id: 'assistant-1',
          role: 'assistant',
          text: 'Para eso necesito que conectes Gmail primero.',
          card: { kind: 'requiere_conexion', service: 'gmail', label: 'Gmail', connect_path: '/x' },
          conexionDescartada: true,
        },
      ];
      window.localStorage.setItem(MESSAGES_KEY, JSON.stringify(persisted));

      const { result } = renderHook(() => useChat());

      expect(result.current.messages[0]).toMatchObject({ conexionDescartada: true });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    });
  });

  // PODA (BL-V32) — el guard A (`resolucionCardPropuesta.ts`) nunca borraba: `startNewSession`
  // borraba los MENSAJES de la sesión previa pero dejaba huérfana la marca de resolución de cada
  // card `*_propuesto` de esos mensajes (medido en prod: ~20 claves acumuladas en un tenant de
  // prueba). Control negativo obligatorio (pedido del peer antes de cerrar): sin el `podarResolucionesCard`
  // dentro de `startNewSession`, este test tiene que dar ROJO — lo verifiqué comentando esa línea
  // antes de escribir el fix.
  describe('poda de marcas huérfanas del guard A al arrancar sesión nueva (PODA / BL-V32)', () => {
    const SESSION_ID = 'sess-poda-test';
    const MESSAGES_KEY = `copiloto-chat-msgs:${SESSION_ID}`;

    beforeEach(() => {
      window.localStorage.setItem('copiloto-chat-session-id', SESSION_ID);
      vi.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
    });

    it('startNewSession borra las marcas de resolución (guard A) de los mensajes de la sesión descartada', async () => {
      const persisted = [
        { id: 'user-1', role: 'user', text: 'gasté 5000 en nafta' },
        { id: 'assistant-1', role: 'assistant', text: 'Anoté el gasto.', card: { kind: 'gasto_propuesto' } },
      ];
      window.localStorage.setItem(MESSAGES_KEY, JSON.stringify(persisted));
      // Simula lo que `TarjetaGastoPropuesto` ya habría guardado (guard A, prefijo real).
      window.localStorage.setItem(
        'copiloto-gasto-propuesto-resuelto:assistant-1',
        JSON.stringify({ estado: 'guardado', monto: '5000' }),
      );

      const { result } = renderHook(() => useChat());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.messages).toHaveLength(2);

      act(() => result.current.startNewSession());

      expect(window.localStorage.getItem('copiloto-gasto-propuesto-resuelto:assistant-1')).toBeNull();
    });

    it('control negativo — una marca de OTRO mensaje (no de la sesión descartada) sobrevive', async () => {
      const persisted = [{ id: 'assistant-1', role: 'assistant', text: 'x', card: { kind: 'gasto_propuesto' } }];
      window.localStorage.setItem(MESSAGES_KEY, JSON.stringify(persisted));
      window.localStorage.setItem(
        'copiloto-gasto-propuesto-resuelto:assistant-999',
        JSON.stringify({ estado: 'guardado', monto: '1' }),
      );

      const { result } = renderHook(() => useChat());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      act(() => result.current.startNewSession());

      // Si la poda fuera un `clear()` general en vez de por `id` de mensaje, esto también
      // desaparecería — el control demuestra que borra lo que corresponde, no todo.
      expect(window.localStorage.getItem('copiloto-gasto-propuesto-resuelto:assistant-999')).not.toBeNull();
    });
  });

  describe('cota de historial (C6) — messages no crece sin techo', () => {
    const SESSION_ID = 'sess-cota-test';
    const MESSAGES_KEY = `copiloto-chat-msgs:${SESSION_ID}`;

    beforeEach(() => {
      window.localStorage.setItem('copiloto-chat-session-id', SESSION_ID);
    });

    it('un historial persistido más largo que la cota se rehidrata YA acotado', async () => {
      const total = MAX_MENSAJES_HISTORIAL + 40;
      const persisted = Array.from({ length: total }, (_, i) => ({
        id: `assistant-${i + 1}`,
        role: 'assistant',
        text: `histórico ${i + 1}`,
      }));
      window.localStorage.setItem(MESSAGES_KEY, JSON.stringify(persisted));
      vi.mocked(api.getReply).mockResolvedValueOnce({ replies: [], next_id: total });

      const { result } = renderHook(() => useChat());

      expect(result.current.messages).toHaveLength(MAX_MENSAJES_HISTORIAL);
      expect(result.current.messages.at(-1)).toMatchObject({ text: `histórico ${total}` });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      // El cursor del poll de montaje usa el mayor id del historial COMPLETO, no de la ventana
      // podada — si no, re-pediría (y re-descartaría) respuestas que ya se tenían.
      expect(api.getReply).toHaveBeenCalledWith(SESSION_ID, total);
    });

    it('`send` repetido más allá de la cota mantiene `messages` acotado a MAX_MENSAJES_HISTORIAL', async () => {
      vi.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
      vi.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-cota', accepted: true });

      const { result } = renderHook(() => useChat());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const total = MAX_MENSAJES_HISTORIAL + 25;
      for (let i = 1; i <= total; i += 1) {
        // secuencial a propósito: cada send espera su
        // propio poll inmediato antes del siguiente, igual que lo haría un usuario tipeando.
        await act(async () => {
          await result.current.send(`mensaje ${i}`);
        });
      }

      expect(result.current.messages).toHaveLength(MAX_MENSAJES_HISTORIAL);
      expect(result.current.messages.at(-1)).toMatchObject({ text: `mensaje ${total}` });
      const stored: unknown = JSON.parse(window.localStorage.getItem(MESSAGES_KEY) ?? '[]');
      expect(Array.isArray(stored) ? stored.length : -1).toBe(MAX_MENSAJES_HISTORIAL);
    });
  });

  describe('warm de memoria (perceived latency)', () => {
    // Session id único por test → el throttle a nivel de módulo (lastWarmAtBySession) no filtra entre
    // tests: cada uno arranca sin entrada previa y el 1er warm siempre dispara.
    let warmSeq = 0;
    function freshSession(): string {
      const sid = `warm-sess-${++warmSeq}`;
      window.localStorage.setItem('copiloto-chat-session-id', sid);
      return sid;
    }

    beforeEach(() => {
      vi.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 }); // poll-on-mount inocuo
    });

    it('al montar (entrar al chat / abrir la app) precalienta la memoria una vez', async () => {
      freshSession();
      renderHook(() => useChat());

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(api.warm).toHaveBeenCalledTimes(1);
    });

    it('re-warmea al volver la pestaña a visible una vez pasado el throttle', async () => {
      freshSession();
      renderHook(() => useChat());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(api.warm).toHaveBeenCalledTimes(1); // warm del montaje

      // Pasa el throttle y la pestaña vuelve a visible (jsdom: visibilityState='visible' por default).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(WARM_THROTTLE_MS + 1);
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(api.warm).toHaveBeenCalledTimes(2);
    });

    it('no re-warmea en un remonte inmediato (throttle absorbe cruzar el breakpoint mobile/desktop)', async () => {
      freshSession();
      const { unmount } = renderHook(() => useChat());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(api.warm).toHaveBeenCalledTimes(1);

      // Remonte inmediato con la MISMA sesión, sin avanzar el reloj → throttle bloquea el 2do warm.
      unmount();
      renderHook(() => useChat());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(api.warm).toHaveBeenCalledTimes(1);
    });

    it('un fallo del warm no rompe el chat (best-effort, fire-and-forget)', async () => {
      freshSession();
      vi.mocked(api.warm).mockRejectedValueOnce(new Error('graphity down'));

      const { result } = renderHook(() => useChat());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      // El warm falló pero el hook sigue operativo: el estado inicial es sano y se puede seguir.
      expect(api.warm).toHaveBeenCalledTimes(1);
      expect(result.current.sendStatus).toBe('idle');
      expect(result.current.messages).toHaveLength(0);
    });
  });
});

describe('useChat — espera cada respuesta que falta, también al volver (E1.51)', () => {
  type Reply = { id: number; text: string; card?: { kind: string }; choices?: { label: string; value: string }[] };
  type Envio = { ok: () => void; falla: (e?: unknown) => void };
  let respuestas: Reply[] = [];
  let envios: Envio[] = [];
  /** El envío queda en el aire hasta que el test lo resuelve. */
  let enMano = false;

  const servidor = async (_s: string, despues: number) => {
    const replies = respuestas.filter((r) => r.id > despues);
    return { replies, next_id: replies.length ? replies[replies.length - 1].id : despues };
  };
  const llega = (text: string, extra: Partial<Reply> = {}) =>
    respuestas.push({ id: respuestas.length + 1, text, ...extra });
  const pasa = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const consultas = () => vi.mocked(api.getReply).mock.calls.length;
  const olvidarConsultas = () => vi.mocked(api.getReply).mockClear();
  const sinMasConsultas = async () => {
    olvidarConsultas();
    await pasa(120_000);
    expect(consultas()).toBe(0);
  };
  const guardados = () =>
    JSON.parse(
      window.localStorage.getItem(`copiloto-chat-msgs:${window.localStorage.getItem('copiloto-chat-session-id')}`) ?? '[]',
    ) as { text: string; noEnviado?: true }[];

  async function abrir(opciones?: { wrapper: typeof StrictMode }) {
    const vista = renderHook(() => useChat(), opciones);
    await pasa(0);
    return vista;
  }
  type Vista = Awaited<ReturnType<typeof abrir>>;
  const textos = (v: Vista) => v.result.current.messages.map((m) => m.text);
  const manda = async (v: Vista, texto: string, opts?: { kind?: 'callback'; hitlMessageId?: string }) => {
    await act(async () => void v.result.current.send(texto, opts));
    await pasa(0);
  };
  const resolver = async (i: number, como: keyof Envio) => {
    await act(async () => envios[i][como]());
    await pasa(0);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    respuestas = [];
    envios = [];
    enMano = false;
    vi.mocked(api.warm).mockReset().mockResolvedValue({ warmed: true });
    vi.mocked(api.getReply).mockReset().mockImplementation(servidor as never);
    vi.mocked(api.sendAudio).mockReset();
    vi.mocked(api.sendChat).mockReset().mockImplementation(
      () =>
        new Promise((res, rej) => {
          const envio = { ok: () => res({ wf_id: 'wf', accepted: true }), falla: (e: unknown = new Error('red')) => rej(e) };
          envios.push(envio);
          if (!enMano) envio.ok();
        }),
    );
  });

  it('(w1) se cierra la pestaña con el mensaje saliendo: queda sin acuse', async () => {
    enMano = true;
    const p = await abrir();
    await manda(p, 'uno');
    expect(guardados()).toEqual([expect.objectContaining({ text: 'uno', sinAcuse: true })]);
    p.unmount();
    const v = await abrir();
    expect(v.result.current.messages).toEqual([expect.objectContaining({ text: 'uno', sinAcuse: true })]);
    v.unmount();
  });
  it('(w2) aceptado, con el mismo chat y con uno reabierto: se va la marca', async () => {
    const a = await abrir();
    await manda(a, 'cero');
    expect((guardados()[0] as { sinAcuse?: true }).sinAcuse).toBeUndefined();
    enMano = true;
    await manda(a, 'uno');
    a.unmount();
    const v = await abrir();
    await resolver(1, 'ok');
    await pasa(3000);
    expect(guardados().map((m) => (m as { sinAcuse?: true }).sinAcuse)).toEqual([undefined, undefined]);
    expect(v.result.current.messages.map((m) => (m as { sinAcuse?: true }).sinAcuse)).toEqual([undefined, undefined]);
    v.unmount();
  });
  it('(w5) aceptado con el chat cerrado y sin reabrir: lo guardado pierde la marca', async () => {
    enMano = true;
    const primero = await abrir();
    await manda(primero, 'uno');
    primero.unmount();
    await resolver(0, 'ok');
    expect((guardados()[0] as { sinAcuse?: true }).sinAcuse).toBeUndefined();
  });

  it('(w3) falla: no enviado y sin la otra marca', async () => {
    enMano = true;
    const v = await abrir();
    await manda(v, 'uno');
    await resolver(0, 'falla');
    expect(guardados()).toEqual([expect.objectContaining({ noEnviado: true })]);
    v.unmount();
  });
  it('(w4) marca vieja y llega la respuesta: se va', async () => {
    window.localStorage.setItem('copiloto-chat-session-id', 's1');
    window.localStorage.setItem('copiloto-chat-msgs:s1', JSON.stringify([{ id: 'user-v', role: 'user', text: 'uno', creadoEn: Date.now(), sinAcuse: true }]));
    const v = await abrir();
    llega('anotado');
    await pasa(3000);
    expect(guardados().map((m) => (m as { sinAcuse?: true }).sinAcuse)).toEqual([undefined, undefined]);
    v.unmount();
  });
  it('(w5) marca vieja con la respuesta ya guardada: se va al abrir', async () => {
    window.localStorage.setItem('copiloto-chat-session-id', 's1');
    window.localStorage.setItem('copiloto-chat-msgs:s1', JSON.stringify([
      { id: 'user-v', role: 'user', text: 'uno', creadoEn: Date.now(), sinAcuse: true },
      { id: 'assistant-1', role: 'assistant', text: 'anotado' },
    ]));
    const v = await abrir();
    expect((v.result.current.messages[0] as { sinAcuse?: true }).sinAcuse).toBeUndefined();
    v.unmount();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['(h) antes del minuto', 3_000],
    ['(i) pasado el minuto', 90_000],
  ])('%s: la respuesta aparece sola al volver', async (_n, demora) => {
    const primero = await abrir();
    await manda(primero, 'hola');
    primero.unmount();
    const v = await abrir();
    expect(v.result.current.sendStatus).toBe('waiting');
    await pasa(demora);
    llega('acá está');
    await pasa(15_000);
    expect(textos(v)).toContain('acá está');
    expect(v.result.current.sendStatus).toBe('idle');
    await sinMasConsultas();
  });

  it('(j) sin nada pendiente: idle y una sola consulta', async () => {
    const primero = await abrir();
    await manda(primero, 'hola');
    llega('sí');
    await pasa(3_000);
    primero.unmount();
    olvidarConsultas();
    vi.mocked(api.getReply).mockImplementationOnce(() => new Promise(() => {})); // la primera queda en camino
    const v = await abrir();
    expect(v.result.current.sendStatus).toBe('idle');
    await pasa(120_000);
    expect(consultas()).toBe(1);
  });

  it.each(['texto', 'respuesta a una card'])('(k) un envío que falló (%s) no se espera al volver', async (tipo) => {
    const primero = await abrir();
    if (tipo === 'respuesta a una card') {
      await manda(primero, 'cobrale');
      llega('¿Confirmás?', {
        choices: [
          { label: 'Confirmar', value: 'confirm:1:0' },
          { label: 'Cancelar', value: 'cancel:1:0' },
        ],
      });
      await pasa(3_000);
    }
    enMano = true;
    await manda(primero, 'x', tipo === 'texto' ? undefined : { kind: 'callback', hitlMessageId: 'assistant-1' });
    await resolver(envios.length - 1, 'falla');
    primero.unmount();
    olvidarConsultas();
    const v = await abrir();
    await pasa(120_000);
    expect(consultas()).toBe(1);
    expect(v.result.current.sendStatus).toBe('idle');
  });

  it('(l) falla con el chat cerrado y reabierto: se marca sólo el primero y se espera el segundo', async () => {
    enMano = true;
    const primero = await abrir();
    await manda(primero, 'uno');
    primero.unmount();
    const v = await abrir();
    await manda(v, 'dos');
    await resolver(1, 'ok');
    await resolver(0, 'falla');
    const marcas = () => guardados().map((m) => [m.text, m.noEnviado === true]);
    expect(marcas()).toEqual([['uno', true], ['dos', false]]);
    await pasa(20_000);
    expect(marcas()).toEqual([['uno', true], ['dos', false]]);
    expect(v.result.current.sendStatus).toBe('error');
    olvidarConsultas();
    await pasa(10_000);
    expect(consultas()).toBeGreaterThan(0);
    llega('la de dos');
    await pasa(15_000);
    expect(textos(v)).toContain('la de dos');
    await sinMasConsultas();
  });

  it('(l2) falla con el chat reabierto: queda en error y al reabrir consulta una vez', async () => {
    enMano = true;
    const primero = await abrir();
    await manda(primero, 'uno');
    primero.unmount();
    const v = await abrir();
    await resolver(0, 'falla');
    await pasa(20_000);
    expect(v.result.current.sendStatus).toBe('error');
    await sinMasConsultas();
    v.unmount();
    await abrir();
    await pasa(120_000);
    expect(consultas()).toBe(1);
  });

  it('(l3) falla con el chat reabierto y enseguida se manda otro: llega y no se consulta más', async () => {
    enMano = true;
    const primero = await abrir();
    await manda(primero, 'uno');
    primero.unmount();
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

  const avisos = (v: Vista) => [...avisosDeEnvio(v.result.current.messages).values()];
  const marcasNoLlego = () => guardados().map((m) => (m as { noLlego?: true }).noLlego);
  const fallaCon = async (i: number, e: unknown) => {
    await act(async () => envios[i].falla(e));
    await pasa(0);
  };

  it.each([
    ['TypeError', new TypeError('red'), 'no_se_envio'],
    ['401', new ApiError(401, 'x'), 'no_se_envio'],
    ['403', new ApiError(403, 'x'), 'no_se_envio'],
    ['422', new ApiError(422, 'x'), 'no_se_envio'],
    ['429', new ApiError(429, 'x'), 'no_se_envio'],
    ['SyntaxError', new SyntaxError('cuerpo'), 'no_se_sabe'],
    ['408', new ApiError(408, 'x'), 'no_se_sabe'],
    ['499', new ApiError(499, 'x'), 'no_se_sabe'],
    ['500', new ApiError(500, 'x'), 'no_se_sabe'],
    ['502', new ApiError(502, 'x'), 'no_se_sabe'],
  ])('aviso: send que falla con %s', async (_n, error, aviso) => {
    enMano = true;
    const v = await abrir();
    await manda(v, 'uno');
    await fallaCon(0, error);
    expect(avisos(v)).toEqual([aviso]);
    expect(marcasNoLlego()).toEqual([aviso === 'no_se_envio' ? true : undefined]);
    v.unmount();
  });

  it.each(['antes', 'después'])('aviso: falla con el chat cerrado (%s de reabrir) y conserva la variante', async (cuando) => {
    enMano = true;
    const primero = await abrir();
    await manda(primero, 'uno');
    primero.unmount();
    if (cuando === 'antes') await fallaCon(0, new ApiError(422, 'x'));
    const v = await abrir();
    if (cuando === 'después') await fallaCon(0, new ApiError(422, 'x'));
    await manda(v, 'dos'); // hay poll y guardado
    await resolver(1, 'ok');
    await pasa(3_000);
    expect(avisos(v)).toEqual(['no_se_envio']);
    expect(marcasNoLlego()).toEqual([true, undefined]);
    v.unmount();
  });

  it('aviso: en duda y llega su respuesta, se va y no vuelve', async () => {
    enMano = true;
    const primero = await abrir();
    await manda(primero, 'uno');
    await fallaCon(0, new ApiError(502, 'x'));
    expect(avisos(primero)).toEqual(['no_se_sabe']);
    primero.unmount();
    llega('anotado');
    const v = await abrir();
    await pasa(3_000);
    expect(textos(v)).toContain('anotado');
    expect(avisos(v)).toEqual([]);
    await manda(v, 'dos');
    await resolver(1, 'ok');
    await pasa(3_000);
    expect(avisos(v)).toEqual([]);
    v.unmount();
  });

  it('aviso: en duda, otro aceptado y una sola respuesta: queda', async () => {
    enMano = true;
    const v = await abrir();
    await manda(v, 'uno');
    await fallaCon(0, new ApiError(502, 'x'));
    await manda(v, 'dos');
    await resolver(1, 'ok');
    llega('una sola');
    await pasa(3_000);
    expect(textos(v)).toContain('una sola');
    expect(avisos(v)).toEqual(['no_se_sabe']);
    v.unmount();
  });

  it('(m) abrir esperando y cerrar: ninguna consulta más', async () => {
    const primero = await abrir();
    await manda(primero, 'hola');
    primero.unmount();
    const v = await abrir();
    v.unmount();
    await sinMasConsultas();
  });

  it.each([
    ['normal', undefined],
    ['StrictMode', { wrapper: StrictMode }],
  ])('(n) %s: abrir esperando y mandar otro deja una sola espera', async (_n, opciones) => {
    const primero = await abrir();
    await manda(primero, 'uno');
    primero.unmount();
    const v = await abrir(opciones);
    expect(v.result.current.sendStatus).toBe('waiting');
    await manda(v, 'dos');
    olvidarConsultas();
    await pasa(15_000);
    expect(consultas()).toBe(10);
  });

  it('(n2) dos envíos solapados que terminan y se cierra: ninguna consulta más', async () => {
    enMano = true;
    const v = await abrir();
    await manda(v, 'uno');
    await manda(v, 'dos');
    await resolver(0, 'ok');
    await resolver(1, 'ok');
    v.unmount();
    await sinMasConsultas();
  });

  it('(o) un envío que termina con el chat cerrado no deja consultas andando', async () => {
    enMano = true;
    const v = await abrir();
    await manda(v, 'uno');
    v.unmount();
    olvidarConsultas();
    await resolver(0, 'ok');
    await pasa(120_000);
    expect(consultas()).toBe(0);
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
    expect(v.result.current.sendStatus).toBe('waiting');
    olvidarConsultas();
    await pasa(3_000);
    expect(consultas()).toBeGreaterThan(0);
    llega('segunda');
    await pasa(3_000);
    expect(v.result.current.sendStatus).toBe('idle');
    await sinMasConsultas();
  });

  it('(r3) las dos en la misma consulta: idle y se corta', async () => {
    const v = await abrir();
    await manda(v, 'uno');
    await manda(v, 'dos');
    llega('primera');
    llega('segunda');
    await pasa(3_000);
    expect(v.result.current.sendStatus).toBe('idle');
    await sinMasConsultas();
  });

  it('(r4) con una de dos recibida, al volver espera la otra', async () => {
    const primero = await abrir();
    await manda(primero, 'uno');
    await manda(primero, 'dos');
    llega('primera');
    await pasa(3_000);
    primero.unmount();
    const v = await abrir();
    expect(v.result.current.sendStatus).toBe('waiting');
    llega('segunda');
    await pasa(3_000);
    expect(textos(v)).toContain('segunda');
    await sinMasConsultas();
  });

  it.each(['texto', 'audio'])('(r5) falla el segundo (%s): error, y la primera respuesta llega igual', async (tipo) => {
    const v = await abrir();
    await manda(v, 'uno');
    if (tipo === 'texto') {
      enMano = true;
      await manda(v, 'dos');
      await resolver(1, 'falla');
    } else {
      vi.mocked(api.sendAudio).mockRejectedValue(new Error('red'));
      await act(async () => void (await v.result.current.sendAudio(new Blob(), 3)));
    }
    expect(v.result.current.sendStatus).toBe('error');
    olvidarConsultas();
    await pasa(3_000);
    expect(consultas()).toBeGreaterThan(0);
    llega('primera');
    await pasa(3_000);
    expect(textos(v)).toContain('primera');
    expect(v.result.current.sendStatus).toBe('error');
    await sinMasConsultas();
  });

  it('(r6) un turno `actividad_registrada` no corta la espera', async () => {
    const v = await abrir();
    await manda(v, 'uno');
    llega('Gasto guardado', { card: { kind: 'actividad_registrada' } });
    await pasa(3_000);
    expect(v.result.current.sendStatus).toBe('waiting');
    llega('la respuesta');
    await pasa(3_000);
    expect(v.result.current.sendStatus).toBe('idle');
  });

  it('(r7) si no llega nunca, a los 30 minutos se corta', async () => {
    const v = await abrir();
    await manda(v, 'uno');
    await pasa(31 * 60_000);
    expect(v.result.current.sendStatus).toBe('idle');
    olvidarConsultas();
    await pasa(10 * 60_000);
    expect(consultas()).toBe(0);
  });

  it('(r8) llega la primera mientras se envía el segundo: sigue `sending` y después espera la otra', async () => {
    const v = await abrir();
    let volver!: (r: unknown) => void;
    vi.mocked(api.getReply).mockImplementationOnce(() => new Promise((r) => (volver = r as never)));
    await manda(v, 'uno');
    enMano = true;
    await manda(v, 'dos');
    llega('primera');
    await act(async () => volver({ replies: [...respuestas], next_id: 1 }));
    expect(v.result.current.sendStatus).toBe('sending');
    await resolver(1, 'ok');
    expect(v.result.current.sendStatus).toBe('waiting');
    llega('segunda');
    await pasa(3_000);
    expect(v.result.current.sendStatus).toBe('idle');
  });

  /** La consulta de respuestas queda en el aire hasta que el test la contesta. */
  const consultaEnElAire = () => {
    let contestar!: (r: unknown) => void;
    vi.mocked(api.getReply).mockImplementationOnce(() => new Promise((ok) => (contestar = ok)) as never);
    return (r: unknown) => act(async () => contestar(r));
  };

  it('(s1) la respuesta pedida en una conversación no aparece en la siguiente', async () => {
    const contestar = consultaEnElAire();
    const v = await abrir();
    await act(async () => v.result.current.startNewSession());

    await contestar({ replies: [{ id: 1, text: 'de la anterior' }], next_id: 1 });
    await pasa(0);

    expect(textos(v)).toEqual([]);
    expect(guardados()).toEqual([]);
  });

  it('(s2) con la pantalla cerrada, la respuesta que llega se descarta sin leerla', async () => {
    const contestar = consultaEnElAire();
    const v = await abrir();
    v.unmount();
    // Sin pantalla no hay nada visible que mirar: se comprueba que la respuesta no se usa.
    const leer = vi.fn(() => [{ id: 1, text: 'tarde' }]);

    await contestar({
      get replies() {
        return leer();
      },
      next_id: 1,
    });

    expect(leer).not.toHaveBeenCalled();
    expect(guardados()).toEqual([]);
  });
});
