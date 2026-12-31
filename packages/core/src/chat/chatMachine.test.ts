import { describe, expect, it } from 'vitest';

import {
  avisosDeEnvio,
  construirEnvioClinico,
  estadoTrasConsulta,
  LIMITE_ESPERA_MS,
  quedaRespuestaPendiente,
  hidratarEstado,
  MAX_MENSAJES_HISTORIAL,
  reducirChat,
  type ChatMessage,
  type EstadoChat,
  type EventoChat,
} from './chatMachine';
import type { ChatContenido } from '../api/types';
import { desenlaceGate, mapearGate, sanitizarHitlRespondido } from './hitl';

/**
 * Estos tests prueban el reducer AISLADO de red/timers/storage: cada evento es la traducción pura de
 * "algo pasó" (el usuario tipeó, la red respondió, el timeout venció) al estado siguiente. Ninguno
 * llama `fetch` ni toca `localStorage`/`AsyncStorage` — esa orquestación queda para el hook de
 * efectos de cada app.
 */

const SESSION = 'sess-1';

function estadoBase(): EstadoChat {
  return hidratarEstado(SESSION);
}

function correr(estado: EstadoChat, ...eventos: EventoChat[]): EstadoChat {
  return eventos.reduce(reducirChat, estado);
}

describe('mensaje de usuario optimista', () => {
  it('se agrega a `messages` de inmediato, antes de que la red responda', () => {
    const mensaje: ChatMessage = { id: 'user-1', role: 'user', text: 'hola' };
    const estado = correr(
      estadoBase(),
      { tipo: 'mensaje_usuario_agregado', mensaje },
      { tipo: 'envio_iniciado' },
    );

    expect(estado.messages).toEqual([mensaje]);
    expect(estado.sendStatus).toBe('sending');
  });

  it('un fallo de red pasa a error SIN perder el mensaje ya agregado', () => {
    const mensaje: ChatMessage = { id: 'user-1', role: 'user', text: 'hola' };
    const estado = correr(
      estadoBase(),
      { tipo: 'mensaje_usuario_agregado', mensaje },
      { tipo: 'envio_iniciado' },
      { tipo: 'envio_fallo' },
    );

    expect(estado.sendStatus).toBe('error');
    expect(estado.messages).toEqual([mensaje]);
  });

  it('sendAudio: el mensaje se agrega DESPUÉS de conocer el transcript, el status ya venía en sending', () => {
    // A diferencia de `send`, `sendAudio` no puede mostrar el mensaje de forma optimista (no se sabe
    // qué dijo hasta que el STT responde) — el caller manda `envio_iniciado` ANTES de la red y
    // `mensaje_usuario_agregado` recién con el transcript ya resuelto.
    const transcript: ChatMessage = { id: 'user-2', role: 'user', text: 'nota dictada' };
    const estado = correr(
      estadoBase(),
      { tipo: 'envio_iniciado' },
      { tipo: 'mensaje_usuario_agregado', mensaje: transcript },
      { tipo: 'envio_ok' },
    );

    expect(estado.messages).toEqual([transcript]);
    expect(estado.sendStatus).toBe('waiting');
  });
});

describe('una respuesta con `card` dispara el gate correcto', () => {
  it('un reply confirmar/cancelar se clasifica y mapea a un Gate con los `value` correctos', () => {
    const estado = correr(estadoBase(), {
      tipo: 'respuestas_recibidas',
      nextId: 5,
      replies: [
        {
          id: 5,
          text: '# Nota\n\nCliente refiere seguimiento pendiente.',
          choices: [
            { label: 'Confirmar', value: 'confirm:0:0' },
            { label: 'Cancelar', value: 'cancel:0:0' },
          ],
          card: { kind: 'confirm', service: '', label: '' },
        },
      ],
    });

    expect(estado.messages).toHaveLength(1);
    const [mensaje] = estado.messages;
    const gate = mapearGate(mensaje!);

    expect(gate).not.toBeNull();
    expect(gate?.markdown).toBe('# Nota\n\nCliente refiere seguimiento pendiente.');
    expect(gate?.confirmLabel).toBe('Confirmar');
    expect(gate?.cancelLabel).toBe('Cancelar');
    expect(gate?.confirmValue).toBe('confirm:0:0');
    expect(gate?.cancelValue).toBe('cancel:0:0');
    expect(estado.sendStatus).toBe('idle');
  });

  it('un reply sin choices no dispara ningún gate', () => {
    const estado = correr(estadoBase(), {
      tipo: 'respuestas_recibidas',
      nextId: 1,
      replies: [{ id: 1, text: 'Listo, quedó guardado.' }],
    });

    const [mensaje] = estado.messages;
    expect(mapearGate(mensaje!)).toBeNull();
  });

  it('choices de desambiguación (no confirmar/cancelar) tampoco son un gate', () => {
    const estado = correr(estadoBase(), {
      tipo: 'respuestas_recibidas',
      nextId: 2,
      replies: [
        {
          id: 2,
          text: '¿Cuál cliente?',
          choices: [
            { label: 'Juan Pérez', value: 'juan_perez' },
            { label: 'Juan Gómez', value: 'juan_gomez' },
          ],
        },
      ],
    });

    const [mensaje] = estado.messages;
    expect(mapearGate(mensaje!)).toBeNull();
  });
});

// H-A4-9 — una card HITL ya respondida no puede seguir siendo clickeable, NI SIQUIERA tras un
// reload: el estado "ya respondida" tiene que vivir en el MENSAJE persistido (`hitlRespondido`),
// no en un estado efímero de React/hook que se pierde al remontar.
describe('HITL ya respondida (H-A4-9)', () => {
  it('`mensaje_usuario_agregado` con `hitlRespondido` marca ESE mensaje, atómico con la burbuja nueva', () => {
    const gateMsg: ChatMessage = {
      id: 'assistant-5',
      role: 'assistant',
      text: '¿Confirmás?',
      choices: [
        { label: 'Confirmar', value: 'confirm:0:0' },
        { label: 'Cancelar', value: 'cancel:0:0' },
      ],
    };
    const respuesta: ChatMessage = { id: 'user-9', role: 'user', text: 'Cancelar' };

    const estado = correr(
      { ...estadoBase(), messages: [gateMsg] },
      {
        tipo: 'mensaje_usuario_agregado',
        mensaje: respuesta,
        hitlRespondido: { mensajeId: 'assistant-5', value: 'cancel:0:0', label: 'Cancelar' },
      },
    );

    expect(estado.messages).toHaveLength(2);
    expect(estado.messages[0]).toMatchObject({
      id: 'assistant-5',
      hitlRespondido: { value: 'cancel:0:0', label: 'Cancelar' },
    });
    expect(estado.messages[1]).toEqual(respuesta);
    // `mapearGate` refleja `hitlRespondido` en `respondido` — la vista lo usa para deshabilitar.
    expect(mapearGate(estado.messages[0]!)?.respondido).toEqual({ value: 'cancel:0:0', label: 'Cancelar' });
  });

  it('`mensaje_usuario_agregado` SIN `hitlRespondido` (texto libre) no marca ningún mensaje previo', () => {
    const gateMsg: ChatMessage = {
      id: 'assistant-5',
      role: 'assistant',
      text: '¿Confirmás?',
      choices: [
        { label: 'Confirmar', value: 'confirm:0:0' },
        { label: 'Cancelar', value: 'cancel:0:0' },
      ],
    };
    const libre: ChatMessage = { id: 'user-9', role: 'user', text: 'otra cosa' };

    const estado = correr({ ...estadoBase(), messages: [gateMsg] }, { tipo: 'mensaje_usuario_agregado', mensaje: libre });

    expect(estado.messages[0]!.hitlRespondido).toBeUndefined();
    expect(mapearGate(estado.messages[0]!)?.respondido).toBeUndefined();
  });

  it('sanitizarHitlRespondido migra el token LEGACY (pre-#624, "cancel:0:0") al rehidratar', () => {
    const historial: ChatMessage[] = [
      {
        id: 'assistant-5',
        role: 'assistant',
        text: '¿Confirmás?',
        choices: [
          { label: 'Confirmar', value: 'confirm:0:0' },
          { label: 'Cancelar', value: 'cancel:0:0' },
        ],
      },
      { id: 'user-9', role: 'user', text: 'cancel:0:0' }, // token crudo LEGACY, no un label
    ];

    const migrado = sanitizarHitlRespondido(historial);

    expect(migrado[0]!.hitlRespondido).toEqual({ value: 'cancel:0:0', label: 'Cancelar' });
    expect(migrado[1]).toEqual(historial[1]); // el mensaje de usuario no cambia
  });

  it('sanitizarHitlRespondido migra el formato NUEVO (post-#624, label "Confirmar") al rehidratar', () => {
    const historial: ChatMessage[] = [
      {
        id: 'assistant-5',
        role: 'assistant',
        text: '¿Confirmás?',
        choices: [
          { label: 'Confirmar', value: 'confirm:0:0' },
          { label: 'Cancelar', value: 'cancel:0:0' },
        ],
      },
      { id: 'user-9', role: 'user', text: 'Confirmar' }, // label BL-D4, sin `hitlRespondido` todavía
    ];

    const migrado = sanitizarHitlRespondido(historial);

    // SM-H7 — este test afirmaba `value: 'Confirmar'`: el SÍNTOMA del defecto. `value` es el del choice,
    // que es contra lo que compara la vista; el texto de la burbuja sólo sirve para reconocerlo.
    expect(migrado[0]!.hitlRespondido).toEqual({ value: 'confirm:0:0', label: 'Confirmar' });
  });

  describe('SM-H7: `value` siempre es el del choice elegido, o queda claro que no se sabe', () => {
    const card: ChatMessage = {
      id: 'assistant-5',
      role: 'assistant',
      text: '¿Confirmás?',
      choices: [
        { label: 'Confirmar', value: 'confirm:0:0' },
        { label: 'Cancelar', value: 'cancel:0:0' },
      ],
    };

    it('el label de Cancelar resuelve al value de cancelar', () => {
      const [m] = sanitizarHitlRespondido([card, { id: 'u', role: 'user', text: 'Cancelar' }]);
      expect(m!.hitlRespondido).toEqual({ value: 'cancel:0:0', label: 'Cancelar' });
      expect(desenlaceGate(mapearGate(m!)!)).toBe('cancelado');
    });

    it('una marca persistida con el texto se corrige, y la corrección es idempotente', () => {
      const una = sanitizarHitlRespondido([
        { ...card, hitlRespondido: { value: 'Cancelar', label: 'Cancelar' } },
        { id: 'u', role: 'user', text: 'Cancelar' },
      ]);
      expect(una[0]!.hitlRespondido).toEqual({ value: 'cancel:0:0', label: 'Cancelar' });
      expect(sanitizarHitlRespondido(una)).toEqual(una);
    });

    it('texto libre: desenlace indeterminado, nunca «confirmado»', () => {
      const [m] = sanitizarHitlRespondido([card, { id: 'u', role: 'user', text: 'no, mejor dejalo' }]);
      expect(m!.hitlRespondido).toEqual({ value: 'no, mejor dejalo', label: 'no, mejor dejalo' });
      expect(desenlaceGate(mapearGate(m!)!)).toBe('indeterminado');
    });

    it('contestó escribiendo y ya vino otra card: la vieja se cierra, la nueva sigue', () => {
      const nueva = { ...card, id: 'assistant-6' };
      const [vieja, , actual] = sanitizarHitlRespondido([card, { id: 'u', role: 'user', text: 'sí, dale' }, nueva]);
      expect(desenlaceGate(mapearGate(vieja!)!)).toBe('indeterminado');
      expect(desenlaceGate(mapearGate(actual!)!)).toBeNull();
    });

    it.each([{ escrito: true as const }, { porVoz: { duracionSeg: 1 } }])('escribir o decir «Confirmar» no es tocarlo, tampoco al recargar', (como) => {
      const una = sanitizarHitlRespondido([card, { id: 'u', role: 'user', text: 'Confirmar', ...como }]);
      expect(una[0]!.hitlRespondido).toEqual({ value: '', label: '' });
      expect(desenlaceGate(mapearGate(una[0]!)!)).toBe('indeterminado');
      expect(desenlaceGate(mapearGate(sanitizarHitlRespondido(una)[0]!)!)).toBe('indeterminado');
    });

    it('dos cards seguidas: la primera se cierra, y confirmar la segunda no la hace decir «Confirmado»', () => {
      const nueva = { ...card, id: 'assistant-6', hitlRespondido: { value: 'confirm:0:0', label: 'Confirmar' } };
      const [vieja] = sanitizarHitlRespondido([card, nueva, { id: 'u', role: 'user', text: 'Confirmar' }]);
      expect(desenlaceGate(mapearGate(vieja!)!)).toBe('indeterminado');
    });

    it('un aviso en el medio no la deja abierta', () => {
      const aviso: ChatMessage = { id: 'assistant-7', role: 'assistant', text: 'Anotaste un gasto', card: { kind: 'actividad_registrada' } };
      const [m] = sanitizarHitlRespondido([card, aviso, { id: 'u', role: 'user', text: 'sí, dale' }]);
      expect(desenlaceGate(mapearGate(m!)!)).toBe('indeterminado');
    });

    it('un mensaje que no llegó, o una foto, no la cierran', () => {
      const noLlego: ChatMessage = { id: 'u', role: 'user', text: 'sí', noEnviado: true, noLlego: true };
      const foto: ChatMessage = { id: 'f', role: 'user', text: 'Foto', esFoto: true };
      expect(sanitizarHitlRespondido([card, noLlego, foto])[0]).toBe(card);
    });

    describe('«Confirmado» sale del aviso del servidor, no del toque', () => {
      const con = (id: string, value?: string): ChatMessage => ({ ...card, id, ...(value ? { hitlRespondido: { value, label: 'x' } } : {}) });
      const dice = (texto: string, status?: string): ChatMessage => ({ id: `r-${texto}`, role: 'assistant', text: texto, ...(status ? { card: { confirmed_tool: { status } } } : {}) });
      const persona = (texto: string, escrito?: true): ChatMessage => ({ id: `u-${texto}`, role: 'user', text: texto, ...(escrito && { escrito }) });
      const desenlaces = (...mensajes: ChatMessage[]) =>
        sanitizarHitlRespondido(sanitizarHitlRespondido(mensajes)).map(mapearGate).filter((g) => g !== null).map(desenlaceGate);
      const TOCO = 'confirm:0:0';

      it('dos mensajes seguidos: la tarjeta del primero llegó tarde y tocarla no la da por hecha', () => {
        const antes = [persona('mandale un mail', true), persona('decile que voy', true), con('a', TOCO)];
        expect(desenlaces(...antes, persona('Confirmar'))).toEqual(['indeterminado']);
        expect(desenlaces(...antes, dice('¿Qué asunto?'), persona('Confirmar'), dice('Ese botón ya no sirve'))).toEqual(['indeterminado']);
      });

      it('la segunda respuesta es otra tarjeta: sigue abierta, y sólo ella queda confirmada', () => {
        const antes = [persona('uno', true), persona('dos', true), con('a', TOCO), persona('Confirmar')];
        expect(desenlaces(...antes, con('b'))).toEqual(['indeterminado', null]);
        expect(desenlaces(con('a'), con('b'))).toEqual(['indeterminado', null]);
        expect(desenlaces(...antes, con('b', TOCO), persona('Confirmar'), dice('Listo', 'ok'))).toEqual(['indeterminado', 'confirmado']);
      });

      it('sin aviso o con falla no se afirma nada; con el aviso, sí', () => {
        expect(desenlaces(con('a', TOCO), persona('Confirmar'), dice('Se trabó', 'error'))).toEqual(['indeterminado']);
        expect(desenlaces(con('a', TOCO), persona('Confirmar'), dice('Listo', 'ok'))).toEqual(['confirmado']);
      });

      it('el toque se dio por perdido y el servidor lo hizo: la tarjeta lo dice y no ofrece repetirlo', () => {
        expect(desenlaces(con('a'), dice('Listo', 'ok'))).toEqual(['confirmado']);
      });
    });

    it('sin marca no hay desenlace', () => {
      expect(desenlaceGate(mapearGate(card)!)).toBeNull();
    });
  });

  it('sin respuesta después, sigue activa — sanitizarHitlRespondido NO la marca', () => {
    const historial: ChatMessage[] = [
      {
        id: 'assistant-5',
        role: 'assistant',
        text: '¿Confirmás?',
        choices: [
          { label: 'Confirmar', value: 'confirm:0:0' },
          { label: 'Cancelar', value: 'cancel:0:0' },
        ],
      },
    ];

    expect(sanitizarHitlRespondido(historial)[0]!.hitlRespondido).toBeUndefined();
  });

  it('sanitizarHitlRespondido es idempotente — no re-marca un mensaje ya migrado', () => {
    const historial: ChatMessage[] = [
      {
        id: 'assistant-5',
        role: 'assistant',
        text: '¿Confirmás?',
        choices: [
          { label: 'Confirmar', value: 'confirm:0:0' },
          { label: 'Cancelar', value: 'cancel:0:0' },
        ],
        hitlRespondido: { value: 'confirm:0:0', label: 'Confirmar' },
      },
      { id: 'user-9', role: 'user', text: 'algo distinto que no debería pisar nada' },
    ];

    expect(sanitizarHitlRespondido(historial)[0]!.hitlRespondido).toEqual({
      value: 'confirm:0:0',
      label: 'Confirmar',
    });
  });
});

// K-11 / BL-J8 Parte 1 (mobile) — el sheet «Conectá X» descartado con «Ahora no» tiene que
// sobrevivir a un reload: la marca vive en el MENSAJE persistido, igual que `hitlRespondido`.
describe('conexion_descartada (K-11 / BL-J8 Parte 1)', () => {
  it('marca `conexionDescartada` en el mensaje indicado, sin tocar los demás', () => {
    const otraCard: ChatMessage = { id: 'assistant-3', role: 'assistant', text: 'otra cosa' };
    const conCard: ChatMessage = {
      id: 'assistant-5',
      role: 'assistant',
      text: 'Para eso necesito que conectes Gmail primero.',
      card: { kind: 'requiere_conexion', service: 'gmail', label: 'Gmail' },
    };

    const estado = reducirChat(
      { ...estadoBase(), messages: [otraCard, conCard] },
      { tipo: 'conexion_descartada', mensajeId: 'assistant-5' },
    );

    expect(estado.messages[0]).toEqual(otraCard); // sin marca -- no era el mensaje descartado
    expect(estado.messages[1]).toMatchObject({ id: 'assistant-5', conexionDescartada: true });
  });

  it('un `mensajeId` que no existe en `messages` es un no-op (no lanza, no muta nada)', () => {
    const mensaje: ChatMessage = { id: 'assistant-5', role: 'assistant', text: 'x' };
    const estado = reducirChat(
      { ...estadoBase(), messages: [mensaje] },
      { tipo: 'conexion_descartada', mensajeId: 'no-existe' },
    );
    expect(estado.messages).toEqual([mensaje]);
  });
});

describe('tarjeta_resuelta (GUARDM parte 2) — guard cross-remount genérico de las 5 cards de propuesta', () => {
  it('marca SÓLO el campo del patch, en el mensaje indicado, sin tocar los demás', () => {
    const otraCard: ChatMessage = { id: 'assistant-3', role: 'assistant', text: 'otra cosa' };
    const conCard: ChatMessage = {
      id: 'assistant-5',
      role: 'assistant',
      text: 'Entendí este gasto.',
      card: { kind: 'gasto_propuesto', data: { monto: '50000.00' } },
    };

    const estado = reducirChat(
      { ...estadoBase(), messages: [otraCard, conCard] },
      {
        tipo: 'tarjeta_resuelta',
        mensajeId: 'assistant-5',
        patch: { gastoResuelto: { estado: 'guardado', monto: '50000.00' } },
      },
    );

    expect(estado.messages[0]).toEqual(otraCard); // sin marca -- no era el mensaje resuelto
    expect(estado.messages[1]).toMatchObject({
      id: 'assistant-5',
      gastoResuelto: { estado: 'guardado', monto: '50000.00' },
    });
  });

  it('es genérico entre las 5 cards -- cada campo del patch cae en su propia clave', () => {
    const base: ChatMessage = { id: 'assistant-1', role: 'assistant', text: 'x' };

    const conGasto = reducirChat(
      { ...estadoBase(), messages: [base] },
      { tipo: 'tarjeta_resuelta', mensajeId: 'assistant-1', patch: { gastoResuelto: { estado: 'descartado' } } },
    );
    expect(conGasto.messages[0]).toMatchObject({ gastoResuelto: { estado: 'descartado' } });

    const conFactura = reducirChat(
      { ...estadoBase(), messages: [base] },
      { tipo: 'tarjeta_resuelta', mensajeId: 'assistant-1', patch: { facturaResuelta: true } },
    );
    expect(conFactura.messages[0]).toMatchObject({ facturaResuelta: true });

    const conPresupuesto = reducirChat(
      { ...estadoBase(), messages: [base] },
      {
        tipo: 'tarjeta_resuelta',
        mensajeId: 'assistant-1',
        patch: { presupuestoResuelto: { estado: 'guardado', numero: 7 } },
      },
    );
    expect(conPresupuesto.messages[0]).toMatchObject({ presupuestoResuelto: { estado: 'guardado', numero: 7 } });
  });

  it('un `mensajeId` que no existe en `messages` es un no-op (no lanza, no muta nada)', () => {
    const mensaje: ChatMessage = { id: 'assistant-5', role: 'assistant', text: 'x' };
    const estado = reducirChat(
      { ...estadoBase(), messages: [mensaje] },
      { tipo: 'tarjeta_resuelta', mensajeId: 'no-existe', patch: { gastoResuelto: { estado: 'descartado' } } },
    );
    expect(estado.messages).toEqual([mensaje]);
  });
});

describe('dedup — un `after_id` viejo no duplica mensajes', () => {
  it('un reply ya visto no se vuelve a agregar, aunque el servidor lo repita', () => {
    const conHistorial = correr(estadoBase(), {
      tipo: 'respuestas_recibidas',
      nextId: 3,
      replies: [{ id: 3, text: 'primera respuesta' }],
    });
    expect(conHistorial.messages).toHaveLength(1);

    // El servidor repite el id=3 (ej. una carrera de polling) junto con uno nuevo real.
    const trasRepeticion = reducirChat(conHistorial, {
      tipo: 'respuestas_recibidas',
      nextId: 4,
      replies: [
        { id: 3, text: 'primera respuesta' },
        { id: 4, text: 'segunda respuesta' },
      ],
    });

    expect(trasRepeticion.messages).toHaveLength(2);
    expect(trasRepeticion.messages.map((m) => m.text)).toEqual(['primera respuesta', 'segunda respuesta']);
  });

  it('un poll vacío avanza el cursor pero no toca `messages` ni `sendStatus`', () => {
    const esperando: EstadoChat = { ...estadoBase(), sendStatus: 'waiting' };
    const estado = reducirChat(esperando, { tipo: 'respuestas_recibidas', nextId: 10, replies: [] });

    expect(estado.messages).toEqual([]);
    expect(estado.nextId).toBe(10);
    expect(estado.sendStatus).toBe('waiting');
  });
});

describe('rehidratación — una sesión existente no pierde los mensajes previos', () => {
  it('`hidratarEstado` siembra `messages` y calcula el cursor desde el historial persistido', () => {
    const persistidos: ChatMessage[] = [
      { id: 'user-1', role: 'user', text: 'hola' },
      { id: 'assistant-7', role: 'assistant', text: 'hola, ¿en qué te ayudo?' },
    ];

    const estado = hidratarEstado(SESSION, persistidos);

    expect(estado.messages).toEqual(persistidos);
    expect(estado.nextId).toBe(7); // el mayor id de assistant visto, NO 0
    expect(estado.sendStatus).toBe('idle');
  });

  it('sin historial, el cursor arranca en 0', () => {
    expect(hidratarEstado(SESSION).nextId).toBe(0);
    expect(hidratarEstado(SESSION).messages).toEqual([]);
  });

  it('el primer poll tras rehidratar (durabilidad real) no duplica el mensaje que ya estaba en pantalla', () => {
    const persistidos: ChatMessage[] = [{ id: 'assistant-7', role: 'assistant', text: 'ya visto' }];
    const rehidratado = hidratarEstado(SESSION, persistidos);

    // El servidor devuelve de nuevo el id=7 (llegó mientras el chat estaba desmontado) + uno nuevo.
    const estado = reducirChat(rehidratado, {
      tipo: 'respuestas_recibidas',
      nextId: 8,
      replies: [
        { id: 7, text: 'ya visto' },
        { id: 8, text: 'nuevo tras reabrir' },
      ],
    });

    expect(estado.messages).toHaveLength(2);
    expect(estado.messages.map((m) => m.text)).toEqual(['ya visto', 'nuevo tras reabrir']);
  });
});

describe('timeout', () => {
  it('sólo degrada `waiting` -> `timeout`, nunca pisa un estado más reciente', () => {
    const esperando: EstadoChat = { ...estadoBase(), sendStatus: 'waiting' };
    expect(reducirChat(esperando, { tipo: 'tiempo_agotado' }).sendStatus).toBe('timeout');

    const yaIdle: EstadoChat = { ...estadoBase(), sendStatus: 'idle' };
    expect(reducirChat(yaIdle, { tipo: 'tiempo_agotado' }).sendStatus).toBe('idle');

    const enviandoDeNuevo: EstadoChat = { ...estadoBase(), sendStatus: 'sending' };
    expect(reducirChat(enviandoDeNuevo, { tipo: 'tiempo_agotado' }).sendStatus).toBe('sending');
  });
});

describe('nueva sesión', () => {
  it('resetea mensajes, cursor y dedupe, y adopta el session_id nuevo', () => {
    const conHistorial = correr(estadoBase(), {
      tipo: 'respuestas_recibidas',
      nextId: 3,
      replies: [{ id: 3, text: 'algo' }],
    });

    const estado = reducirChat(conHistorial, { tipo: 'nueva_sesion', sessionId: 'sess-2' });

    expect(estado.sessionId).toBe('sess-2');
    expect(estado.messages).toEqual([]);
    expect(estado.nextId).toBe(0);
    expect(estado.seenIds).toEqual([]);
    expect(estado.sendStatus).toBe('idle');
  });
});

describe('cota de historial (C6) — messages y seenIds no crecen sin techo', () => {
  it('`messages` queda acotado a MAX_MENSAJES_HISTORIAL tras recibir más respuestas que la cota', () => {
    let estado = estadoBase();
    const total = MAX_MENSAJES_HISTORIAL + 50;
    for (let id = 1; id <= total; id += 1) {
      estado = reducirChat(estado, {
        tipo: 'respuestas_recibidas',
        nextId: id,
        replies: [{ id, text: `reply ${id}` }],
      });
    }

    expect(estado.messages).toHaveLength(MAX_MENSAJES_HISTORIAL);
    expect(estado.seenIds).toHaveLength(MAX_MENSAJES_HISTORIAL);
    // Se conservan los MÁS RECIENTES, no los primeros — un usuario que vuelve ve la cola de la
    // conversación, no un historial congelado en el arranque.
    expect(estado.messages[0]!.text).toBe(`reply ${total - MAX_MENSAJES_HISTORIAL + 1}`);
    expect(estado.messages.at(-1)!.text).toBe(`reply ${total}`);
    expect(estado.nextId).toBe(total);
  });

  it('`messages` también queda acotado por `mensaje_usuario_agregado` (sin pasar por respuestas_recibidas)', () => {
    let estado = estadoBase();
    const total = MAX_MENSAJES_HISTORIAL + 20;
    for (let i = 1; i <= total; i += 1) {
      estado = reducirChat(estado, {
        tipo: 'mensaje_usuario_agregado',
        mensaje: { id: `user-${i}`, role: 'user', text: `msg ${i}` },
      });
    }

    expect(estado.messages).toHaveLength(MAX_MENSAJES_HISTORIAL);
    expect(estado.messages.at(-1)!.id).toBe(`user-${total}`);
  });

  it('podar `seenIds` no reintroduce un duplicado: un reply YA PODADO fuera de la ventana, si el servidor lo reenvía, no se re-agrega mientras siga dentro de la ventana de `seenIds`', () => {
    // Llena exactamente hasta la cota — el primer reply (id=1) todavía está en `seenIds` (última
    // posición no podada) pero podría no estarlo en `messages` si la ventana ya lo desplazó. El punto
    // del test es la dedup, no la visibilidad: mientras `seenIds` lo recuerde, no se duplica.
    let estado = estadoBase();
    for (let id = 1; id <= MAX_MENSAJES_HISTORIAL; id += 1) {
      estado = reducirChat(estado, {
        tipo: 'respuestas_recibidas',
        nextId: id,
        replies: [{ id, text: `reply ${id}` }],
      });
    }
    const largoAntes = estado.messages.length;

    // El servidor reenvía id=1 (carrera de polling) junto con uno genuinamente nuevo.
    const trasRepeticion = reducirChat(estado, {
      tipo: 'respuestas_recibidas',
      nextId: MAX_MENSAJES_HISTORIAL + 1,
      replies: [
        { id: 1, text: 'reply 1' },
        { id: MAX_MENSAJES_HISTORIAL + 1, text: `reply ${MAX_MENSAJES_HISTORIAL + 1}` },
      ],
    });

    // Se acotó (largoAntes ya estaba en la cota) y sólo el reply genuinamente nuevo entró — el
    // repetido fue descartado por `seenIds`, no reintroducido.
    expect(trasRepeticion.messages).toHaveLength(largoAntes);
    expect(trasRepeticion.messages.filter((m) => m.text === 'reply 1')).toHaveLength(0);
    expect(trasRepeticion.messages.at(-1)!.text).toBe(`reply ${MAX_MENSAJES_HISTORIAL + 1}`);
  });

  it('`hidratarEstado` también acota un historial persistido que ya excedía la cota (ej. de antes de este fix)', () => {
    const total = MAX_MENSAJES_HISTORIAL + 30;
    const persistidos: ChatMessage[] = Array.from({ length: total }, (_, i) => ({
      id: `assistant-${i + 1}`,
      role: 'assistant' as const,
      text: `histórico ${i + 1}`,
    }));

    const estado = hidratarEstado(SESSION, persistidos);

    expect(estado.messages).toHaveLength(MAX_MENSAJES_HISTORIAL);
    // El cursor se calcula sobre el historial COMPLETO, no sobre la ventana podada — si no, el
    // próximo poll pediría de nuevo respuestas que el usuario ya tenía.
    expect(estado.nextId).toBe(total);
    expect(estado.messages.at(-1)!.text).toBe(`histórico ${total}`);
  });
});

/**
 * El contrato real del front-door tiene `contenido` y `payload` como campos HERMANOS de primer
 * nivel — el handler lee `msg.contenido` y lo mueve a `context.contenido`, que es lo único que el
 * executor lee. Un `contenido` metido DENTRO de `payload` llega al backend como `None`: el executor
 * no encuentra la entrada firmada y le vuelve a abrir el panel de grabación al usuario, en loop. Por
 * eso estos tests miran los DOS carriles por separado y no un objeto mergeado.
 */
describe('construirEnvioClinico', () => {
  it('sin payload ni contenido, los dos carriles van en null (turno conversacional normal)', () => {
    expect(construirEnvioClinico()).toEqual({ payload: null, contenido: null });
    expect(construirEnvioClinico({})).toEqual({ payload: null, contenido: null });
  });

  it('el contenido firmado del GATE 1 viaja en su PROPIO carril, nunca adentro de payload', () => {
    const contenido: ChatContenido = { tipo: 'dictado', texto: 'texto dictado' };

    const envio = construirEnvioClinico({ contenido });

    expect(envio.contenido).toEqual(contenido);
    expect(envio.payload).toBeNull();
  });

  it('el payload del GATE 2 (markdown editado) viaja en el suyo, sin arrastrar el contenido', () => {
    const envio = construirEnvioClinico({
      payload: { markdown: '# editado' },
      contenido: { tipo: 'dictado', texto: 'texto dictado' },
    });

    expect(envio.payload).toEqual({ markdown: '# editado' });
    // El invariante que el contrato viejo rompía: `contenido` NO se cuela en el payload.
    expect(envio.payload).not.toHaveProperty('contenido');
    expect(envio.contenido).toEqual({ tipo: 'dictado', texto: 'texto dictado' });
  });
});

describe('E1.51 — qué respuestas faltan', () => {
  const AHORA = 10_000_000;
  const pregunta = (extra: Partial<ChatMessage> = {}): ChatMessage => ({
    id: 'u1', role: 'user', text: 'hola', creadoEn: AHORA - 60_000, ...extra,
  });
  const respuesta = (extra: Partial<ChatMessage> = {}): ChatMessage => ({
    id: 'assistant-1', role: 'assistant', text: 'sí', ...extra,
  });

  it('(a) cuenta preguntas sin contestar', () => {
    const falta = (m: ChatMessage[]) => quedaRespuestaPendiente(m, AHORA);
    expect(falta([])).toBe(false);
    expect(falta([pregunta(), respuesta()])).toBe(false);
    expect(falta([pregunta({ noEnviado: true })])).toBe(false);
    expect(falta([pregunta({ creadoEn: undefined })])).toBe(false);
    expect(falta([pregunta({ creadoEn: AHORA - LIMITE_ESPERA_MS })])).toBe(false);
    expect(falta([pregunta()])).toBe(true);
    expect(falta([pregunta(), pregunta(), respuesta()])).toBe(true);
    expect(falta([pregunta(), pregunta(), respuesta(), respuesta()])).toBe(false);
    expect(falta([respuesta(), pregunta()])).toBe(true);
    expect(falta([pregunta(), respuesta({ card: { kind: 'actividad_registrada' } })])).toBe(true);
  });

  it('(a2) `envio_fallo` con `mensajeId` marca sólo ése; sin él, ninguno', () => {
    const estado = hidratarEstado(SESSION, [pregunta(), pregunta({ id: 'u2' })]);
    expect(reducirChat(estado, { tipo: 'envio_fallo', mensajeId: 'u2' }).messages.map((m) => m.noEnviado)).toEqual([
      undefined,
      true,
    ]);
    expect(reducirChat(estado, { tipo: 'envio_fallo' }).messages.some((m) => m.noEnviado)).toBe(false);
  });

  it('(a3) `estadoTrasConsulta`', () => {
    expect(estadoTrasConsulta('waiting', false)).toBe('idle');
    expect(estadoTrasConsulta('timeout', false)).toBe('idle');
    expect(estadoTrasConsulta('sending', false)).toBe('sending');
    expect(estadoTrasConsulta('error', false)).toBe('error');
    for (const e of ['idle', 'sending', 'waiting', 'timeout', 'error'] as const) {
      expect(estadoTrasConsulta(e, true)).toBe(e);
    }
  });

  it('(a4) dos preguntas y una respuesta: sin `ahora` termina; con `ahora` sigue esperando', () => {
    const estado = correr(hidratarEstado(SESSION, [pregunta(), pregunta({ id: 'u2' })]), { tipo: 'envio_ok' });
    const evento = { tipo: 'respuestas_recibidas', replies: [{ id: 1, text: 'una' }], nextId: 1 } as const;
    expect(reducirChat(estado, { ...evento, replies: [...evento.replies] }).sendStatus).toBe('idle');
    expect(reducirChat(estado, { ...evento, replies: [...evento.replies], ahora: AHORA }).sendStatus).toBe('waiting');
  });
});

describe('avisosDeEnvio', () => {
  type M = Parameters<typeof avisosDeEnvio>[0][number];
  const seguro: M = { id: 'u1', role: 'user', noEnviado: true, noLlego: true };
  const duda: M = { id: 'u1', role: 'user', noEnviado: true };
  const otro: M = { id: 'u2', role: 'user' };
  const respuesta = (id: string): M => ({ id, role: 'assistant' });
  const de = (...m: M[]) => [...avisosDeEnvio(m)];

  it('vacío y sin fallos: nada', () => {
    expect(de()).toEqual([]);
    expect(de(otro, respuesta('a1'))).toEqual([]);
  });

  it('el que no llegó lo sigue diciendo aunque haya otro aceptado y contestado', () => {
    expect(de(seguro, otro, respuesta('a1'))).toEqual([['u1', 'no_se_envio']]);
  });

  it('en duda: con su respuesta se calla; con la de otro, queda', () => {
    expect(de(duda)).toEqual([['u1', 'no_se_sabe']]);
    expect(de(duda, respuesta('a1'))).toEqual([]);
    expect(de(duda, otro, respuesta('a1'))).toEqual([['u1', 'no_se_sabe']]);
    expect(de(duda, otro, respuesta('a1'), respuesta('a2'))).toEqual([]);
  });

  it('uno que seguro no llegó no se cuenta como pendiente: la respuesta es del que está en duda', () => {
    expect(de(seguro, { ...duda, id: 'u2' }, respuesta('a1'))).toEqual([['u1', 'no_se_envio']]);
  });

  it('la tarjeta de actividad registrada no cuenta como respuesta', () => {
    const actividad: M = { id: 'a1', role: 'assistant', card: { kind: 'actividad_registrada' } as M['card'] };
    expect(de(duda, actividad)).toEqual([['u1', 'no_se_sabe']]);
  });
});
