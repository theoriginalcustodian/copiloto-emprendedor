/**
 * Persistencia del token de sesión (Task 6). Puro, sin React — `useSession` es el único
 * consumidor "con estado"; `lib/api/client.ts` lo usa directo para inyectar el Bearer.
 */
import { CLAVE_IDENTIDAD, leerIdentidad, serializarIdentidad, type MeResponse } from '@copiloto/core';

const STORAGE_KEY = 'copiloto-token';
const REFRESH_STORAGE_KEY = 'copiloto-refresh';

export function getToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    // localStorage puede tirar (modo privado / cuota) — tratar como "sin sesión", nunca romper.
    return null;
  }
}

export function setToken(token: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, token);
  } catch {
    // Persistencia best-effort.
  }
}

export function getRefreshToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(REFRESH_STORAGE_KEY);
  } catch {
    // localStorage puede tirar (modo privado / cuota) — tratar como "sin sesión", nunca romper.
    return null;
  }
}

export function setRefreshToken(token: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(REFRESH_STORAGE_KEY, token);
  } catch {
    // Persistencia best-effort.
  }
}

export function clearToken(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(STORAGE_KEY);
    window.localStorage.removeItem(REFRESH_STORAGE_KEY);
    window.localStorage.removeItem(CLAVE_IDENTIDAD);
  } catch {
    // Persistencia best-effort.
  }
}

/** Última identidad confirmada por `/me`, para abrir sin red (ver `identidadGuardada` en el core). */
export function getIdentidad(): MeResponse | null {
  if (typeof window === 'undefined') return null;
  try {
    return leerIdentidad(window.localStorage.getItem(CLAVE_IDENTIDAD));
  } catch {
    return null;
  }
}

export function setIdentidad(me: MeResponse): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(CLAVE_IDENTIDAD, serializarIdentidad(me));
  } catch {
    // Persistencia best-effort.
  }
}

export function clearIdentidad(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(CLAVE_IDENTIDAD);
  } catch {
    // Persistencia best-effort.
  }
}
