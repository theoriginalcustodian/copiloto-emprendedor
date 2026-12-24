/**
 * Persistencia del token de sesión (Task 6). Puro, sin React — `useSession` es el único
 * consumidor "con estado"; `lib/api/client.ts` lo usa directo para inyectar el Bearer.
 */
import {
  CLAVE_DIAS_CALMA,
  CLAVE_IDENTIDAD,
  leerIdentidad,
  serializarIdentidad,
  tomarPendiente,
  type MeResponse,
} from '@copiloto/core';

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

const SESION_STORAGE_KEY = 'copiloto-sesion';
let cambios = 0;

/**
 * Identifica la sesión guardada: cambia con cada `clearToken()` (entrar, salir, vencer) y no al rotar
 * los tokens. Va en `localStorage` porque las pestañas comparten la sesión; el contador cubre el caso
 * de que el almacenamiento falle.
 */
export function marcaDeSesion(): string {
  let guardada: string | null = null;
  try {
    guardada = window.localStorage.getItem(SESION_STORAGE_KEY);
  } catch {
    // sin almacenamiento: alcanza con el contador
  }
  return `${cambios}|${guardada ?? ''}`;
}

/**
 * Aviso a las otras pestañas de que la sesión cambió. Se escribe al FINAL de cada cambio: el
 * navegador entrega los eventos en orden, así que cuando llega ya se ve todo lo anterior.
 */
export const CLAVE_AVISO_SESION = 'copiloto-sesion-aviso';

function leerAviso(): string | null {
  try {
    return window.localStorage.getItem(CLAVE_AVISO_SESION);
  } catch {
    return null;
  }
}

/** Lo último que esta pestaña escribió o vio. */
let avisoVisto = leerAviso();

export function anunciarSesion(): void {
  const valor = `${Date.now()}-${Math.random()}`;
  try {
    window.localStorage.setItem(CLAVE_AVISO_SESION, valor);
    avisoVisto = valor; // sólo si quedó escrito
  } catch {
    // Sin almacenamiento no hay a quién avisar.
  }
}

/** ¿Otra pestaña cambió la sesión? Sin aviso guardado, no: la cuenta borrada vacía todo. */
export function sesionCambioAfuera(): boolean {
  const guardado = leerAviso();
  return guardado !== null && guardado !== avisoVisto;
}

export function verSesionDeAfuera(): void {
  avisoVisto = leerAviso();
}

export function clearToken(): void {
  cambios += 1;
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SESION_STORAGE_KEY, `${Date.now()}-${Math.random()}`);
  } catch {
    // sin lugar para escribir: el borrado de abajo se hace igual
  }
  try {
    window.localStorage.removeItem(STORAGE_KEY);
    window.localStorage.removeItem(REFRESH_STORAGE_KEY);
    window.localStorage.removeItem(CLAVE_IDENTIDAD);
  } catch {
    // Persistencia best-effort.
  }
  anunciarSesion();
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

const CLAVE_CUENTA = 'copiloto-cuenta-local';
// Lo que no es de una cuenta, o ya la lleva en su nombre. Todo lo demás que sea nuestro se borra al
// entrar otra, así una clave nueva queda cubierta sola.
const SE_QUEDAN = [
  STORAGE_KEY,
  REFRESH_STORAGE_KEY,
  SESION_STORAGE_KEY,
  CLAVE_AVISO_SESION,
  CLAVE_IDENTIDAD,
  CLAVE_DIAS_CALMA,
  CLAVE_CUENTA,
  'copiloto-theme',
];
const PREFIJO_SOPORTE = 'copiloto-soporte-';
let cuentaEnMemoria: string | null = null;

function esDeLaCuentaAnterior(clave: string): boolean {
  const nuestra = clave.startsWith('copiloto') || clave.startsWith('odobi');
  return nuestra && !SE_QUEDAN.includes(clave) && !clave.startsWith(PREFIJO_SOPORTE);
}

/** El almacén llega como función: bloqueado, nombrarlo ya lanza. */
function empezarDeCero(almacen: () => Storage, clienteId: string): void {
  try {
    const a = almacen();
    if (a.getItem(CLAVE_CUENTA) === clienteId) return;
    Object.keys(a)
      .filter(esDeLaCuentaAnterior)
      .forEach((clave) => a.removeItem(clave));
    a.setItem(CLAVE_CUENTA, clienteId); // al final: si el borrado falló, se reintenta
  } catch {
    // Sin almacenamiento no hay nada guardado que mostrar.
  }
}

/**
 * La web anota qué cuenta entró; si entra otra, o no hay ninguna anotada, empieza limpia. Cada
 * almacenamiento lleva su anotación porque `localStorage` es de todas las pestañas y lo demás no.
 */
export function adoptarCuenta(clienteId: string): void {
  if (!clienteId || typeof window === 'undefined') return;
  empezarDeCero(() => window.localStorage, clienteId);
  empezarDeCero(() => window.sessionStorage, clienteId);
  if (cuentaEnMemoria !== clienteId) {
    cuentaEnMemoria = clienteId;
    tomarPendiente();
  }
}
