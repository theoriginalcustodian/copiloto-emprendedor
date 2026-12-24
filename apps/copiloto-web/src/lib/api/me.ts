import { TIMEOUT_HTTP_MS } from '@copiloto/core';

import { apiClient } from './client';
import type { AceptarLegalRequest, AceptarLegalResponse, MeResponse } from './types';

/** GET /me — Bearer requerido. Con tope: un `/me` colgado nunca terminaría y no habría reintento. */
export function me(): Promise<MeResponse> {
  return apiClient.get<MeResponse>('/me', { timeoutMs: TIMEOUT_HTTP_MS });
}

/** POST /me/legal/aceptar (BL-O6 parte B) — Bearer requerido. */
export function aceptarLegal(version: string): Promise<AceptarLegalResponse> {
  const body: AceptarLegalRequest = { version };
  return apiClient.post<AceptarLegalResponse>('/me/legal/aceptar', body);
}
