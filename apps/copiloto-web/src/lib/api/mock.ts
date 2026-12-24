import type {
  AceptarLegalResponse,
  CatalogResponse,
  ChatRequest,
  ChatResponse,
  ConnectResponse,
  CopilotApi,
  LoginResponse,
  MeResponse,
  OauthEnsureResponse,
  ReplyResponse,
  SendAudioResponse,
  SignupResponse,
  WarmResponse,
} from './types';
import { LEGAL_VERSION } from '@copiloto/core';

/**
 * Implementaciones mock — MISMAS firmas que el transporte real (`CopilotApi`), para dev local sin
 * backend (`VITE_API_MOCK=1`, ver index.ts). `sendChat`/`getReply` simulan la naturaleza asíncrona
 * y durable del agente real: la respuesta no llega en el POST, aparece unos segundos después vía
 * polling — igual que el backend real (Temporal workflow procesando en background).
 */

const MOCK_DELAY_MS = 400;
const MOCK_REPLY_DELAY_MS = 1200;

function delay<T>(value: T, ms = MOCK_DELAY_MS): Promise<T> {
  return new Promise((resolve) => {
    setTimeout(() => resolve(value), ms);
  });
}

interface PendingReply {
  id: number;
  text: string;
}

// Cola de replies simuladas por session_id — vive en memoria del módulo (alcanza para dev local).
const repliesBySession = new Map<string, PendingReply[]>();
let replyIdSeq = 0;

function mockReplyText(userText: string): string {
  return `(mock) Recibí tu mensaje: "${userText}". Esto es una respuesta simulada del agente.`;
}

export const mockApi: CopilotApi = {
  async login(email: string): Promise<LoginResponse> {
    await delay(undefined);
    return {
      access_token: 'mock-access-token',
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: 'mock-refresh-token',
      user: { email },
      weak_password: null,
    };
  },

  async signup(email: string): Promise<SignupResponse> {
    await delay(undefined);
    return { cliente_id: 'mock-cliente-nuevo', auth_user_id: 'mock-auth-user-nuevo', email, cuenta_nueva: true };
  },

  async ensureOauthTenant(): Promise<OauthEnsureResponse> {
    await delay(undefined);
    return { cliente_id: 'mock-cliente-1' };
  },

  async me(): Promise<MeResponse> {
    await delay(undefined);
    return {
      cliente_id: 'mock-cliente-1',
      mp_connected: false,
      composio_connected: ['gmail', 'googlecalendar'],
      // El emprendedor del mock NO es operador: el modo demo muestra la app que ve un usuario real,
      // no la consola interna. Para ver la Consola en desarrollo se cambia acá a mano.
      es_admin: false,
      // El emprendedor del mock YA aceptó la versión vigente: la aceptación se registra en el alta
      // (`auth/SignupScreen.tsx:71` → `POST /me/legal/aceptar`), así que `true` es el estado normal de
      // alguien que ya usa la app. Un doble que dejara el campo sin mandar lo volvería `undefined`, y
      // `undefined` se lee igual que «no aceptó»: el bug aparecería recién contra prod.
      legal_aceptado: true, legal_version_aceptada: LEGAL_VERSION,
    };
  },

  async aceptarLegal(version: string): Promise<AceptarLegalResponse> {
    await delay(undefined, 50);
    return { aceptado: true, version, en: new Date().toISOString() };
  },

  async catalog(): Promise<CatalogResponse> {
    await delay(undefined);
    return {
      services: [
        {
          key: 'gmail',
          display_name: 'Gmail',
          work_label: 'Enviar emails',
          category: 'comunicacion',
          kind: 'composio',
          description: 'Conectá tu Gmail para que el copiloto redacte y envíe emails por vos.',
          capabilities: ['send_email'],
          acciones: ['gmail_send'],
          connected: true,
          connect_path: '/connect/gmail',
        },
        {
          key: 'mercadopago',
          display_name: 'Mercado Pago',
          work_label: 'Cobrar y ver movimientos',
          category: 'pagos',
          kind: 'mercadopago',
          description: 'Conectá tu cuenta de Mercado Pago para cobrar y consultar tu caja.',
          capabilities: ['create_charge', 'list_movements'],
          connected: false,
          connect_path: '/connect/mercadopago',
        },
      ],
    };
  },

  async connect(connectPath: string): Promise<ConnectResponse> {
    await delay(undefined);
    // URL fake pero reconocible (no navega a nada real) — sirve para dev local sin backend;
    // trae el connectPath para que sea obvio en devtools/consola qué servicio se estaba probando.
    return { url: `https://mock-oauth.example.com/authorize?connect_path=${encodeURIComponent(connectPath)}` };
  },

  async disconnect(_disconnectPath: string): Promise<void> {
    await delay(undefined);
  },

  async sendChat(payload: ChatRequest): Promise<ChatResponse> {
    const wfId = `mock-wf-${Date.now()}`;
    const replyId = ++replyIdSeq;
    const queue = repliesBySession.get(payload.session_id) ?? [];
    repliesBySession.set(payload.session_id, queue);

    // Encola la respuesta simulada; llega después vía getReply, nunca en este POST (igual que el
    // agente real, que procesa en background y responde por polling).
    setTimeout(() => {
      queue.push({ id: replyId, text: mockReplyText(payload.text) });
    }, MOCK_REPLY_DELAY_MS);

    await delay(undefined, 80);
    return { wf_id: wfId, accepted: true };
  },

  async sendAudio(sessionId: string): Promise<SendAudioResponse> {
    // Fake transcript — el dev local sin backend no transcribe de verdad, solo simula el shape
    // de respuesta y el mismo pipeline de reply asíncrono que `sendChat` (Task 19, FASE 4).
    const transcript = '(mock) esto es lo que dijiste por audio';
    const wfId = `mock-wf-audio-${Date.now()}`;
    const replyId = ++replyIdSeq;
    const queue = repliesBySession.get(sessionId) ?? [];
    repliesBySession.set(sessionId, queue);

    setTimeout(() => {
      queue.push({ id: replyId, text: mockReplyText(transcript) });
    }, MOCK_REPLY_DELAY_MS);

    await delay(undefined, 80);
    return { wf_id: wfId, accepted: true, transcript };
  },

  async getReply(sessionId: string, afterId: number): Promise<ReplyResponse> {
    const queue = repliesBySession.get(sessionId) ?? [];
    const replies = queue.filter((reply) => reply.id > afterId);
    const nextId = replies.length > 0 ? replies[replies.length - 1]!.id : afterId;
    await delay(undefined, 100);
    return { replies, next_id: nextId };
  },

  async warm(): Promise<WarmResponse> {
    // Dev local sin backend: no hay grafo que precalentar, solo simula el shape "warmed" del real.
    await delay(undefined, 50);
    return { warmed: true };
  },
};
