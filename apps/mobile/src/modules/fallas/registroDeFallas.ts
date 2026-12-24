/**
 * Registro de las fallas de la app (E1.13c): se anotan en el teléfono y se mandan a `POST /app/fallas`
 * cuando se puede. Informar una falla nunca causa otra: nada de acá lanza ni rechaza.
 *
 * El MENSAJE del error no sale nunca del teléfono ni se guarda: puede traer nombres, montos o CUIT.
 * Sólo viajan la clase del error y las líneas de la pila que tienen forma de posición en el código.
 */
import { ApiError, apiClient } from '@copiloto/core';
import Constants from 'expo-constants';
import { Platform } from 'react-native';

import { almacenClave } from '../../adapters/almacen';

export type Origen = 'render' | 'global';

/** Contrato con el servidor (E1.13b): no se cambia de un solo lado. */
export type Falla = {
  plataforma: 'android' | 'ios';
  version: string;
  ruta: string;
  tipo: string;
  origen: Origen;
  pila: string[];
};

export type Manejador = (error: unknown, fatal?: boolean) => void;

export const CLAVE_FALLAS = 'odobi-fallas-pendientes';
export const TOPE_FALLAS = 5;
export const ESPERA_GUARDADO_MS = 1000;

const LINEAS_DE_PILA = 5;
const LARGO_DE_LINEA = 200;
const FORMA_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const FORMA_RUTA = /^\/[a-z0-9-]{0,60}$/;
const FORMA_TIPO = /^[A-Za-z_$][A-Za-z0-9_$]{0,59}$/;
const FORMA_LINEA = /^\s*at .{1,150}:\d+:\d+\)?$/;

let rutaActual = '/';

export function fijarRutaActual(ruta: string): void {
  rutaActual = FORMA_RUTA.test(ruta) ? ruta : '/';
}

const esLinea = (linea: unknown): linea is string =>
  typeof linea === 'string' && linea.length <= LARGO_DE_LINEA && FORMA_LINEA.test(linea);

/**
 * La pila sin su encabezado, que repite el mensaje (y un mensaje de varias líneas puede imitar una
 * posición). Si el mensaje no se encuentra entero en la pila, no se puede separar: no va ninguna línea.
 */
function lineasDePila(error: Error): string[] {
  const pila = typeof error.stack === 'string' ? error.stack : '';
  const mensaje = String(error.message ?? '');
  const inicio = mensaje ? pila.indexOf(mensaje) : 0;
  if (inicio < 0) return [];
  return pila
    .slice(inicio + mensaje.length)
    .split('\n')
    .map((linea) => linea.trim())
    .filter(esLinea)
    .slice(0, LINEAS_DE_PILA);
}

export function armarFalla(error: unknown, origen: Origen): Falla {
  const version = Constants.expoConfig?.version ?? '';
  const falla: Falla = {
    plataforma: Platform.OS === 'ios' ? 'ios' : 'android',
    version: FORMA_VERSION.test(version) ? version : '0.0.0',
    ruta: rutaActual,
    tipo: 'ErrorDesconocido',
    origen,
    pila: [],
  };
  try {
    // Sólo de un `Error`: el `name` de cualquier otro objeto puede ser el de una persona.
    if (error instanceof Error) {
      if (FORMA_TIPO.test(error.name)) falla.tipo = error.name;
      falla.pila = lineasDePila(error);
    }
  } catch {
    // un error que no se deja leer se informa sin clase ni pila
  }
  return falla;
}

/** Una entrada de la cola con la forma del contrato, sin campos de más; `null` si no la tiene. */
function leerFalla(valor: unknown): Falla | null {
  if (typeof valor !== 'object' || valor === null) return null;
  const { plataforma, version, ruta, tipo, origen, pila } = valor as Record<string, unknown>;
  if (plataforma !== 'android' && plataforma !== 'ios') return null;
  if (origen !== 'render' && origen !== 'global') return null;
  if (typeof version !== 'string' || !FORMA_VERSION.test(version)) return null;
  if (typeof ruta !== 'string' || !FORMA_RUTA.test(ruta)) return null;
  if (typeof tipo !== 'string' || !FORMA_TIPO.test(tipo)) return null;
  if (!Array.isArray(pila) || pila.length > LINEAS_DE_PILA || !pila.every(esLinea)) return null;
  return { plataforma, version, ruta, tipo, origen, pila };
}

async function leerCola(): Promise<Falla[]> {
  try {
    const guardada: unknown = JSON.parse((await almacenClave.leer(CLAVE_FALLAS)) ?? '[]');
    if (!Array.isArray(guardada)) return [];
    return guardada.map(leerFalla).filter((f): f is Falla => f !== null).slice(0, TOPE_FALLAS);
  } catch {
    return [];
  }
}

// Las lecturas y escrituras de la cola van de a una: dos a la vez se pisarían.
let turno: Promise<unknown> = Promise.resolve();

function enTurno<T>(tarea: () => Promise<T>): Promise<T> {
  const resultado = turno.then(tarea);
  turno = resultado.catch(() => undefined);
  return resultado;
}

const huella = (falla: Falla): string => JSON.stringify(falla);

export function registrarFalla(error: unknown, origen: Origen): Promise<void> {
  if (Platform.OS === 'web') return Promise.resolve();
  try {
    const falla = armarFalla(error, origen); // ya: la ruta es la del momento de la falla
    return enTurno(async () => {
      const cola = await leerCola();
      if (cola.length >= TOPE_FALLAS || cola.some((otra) => huella(otra) === huella(falla))) return;
      await almacenClave.guardar(CLAVE_FALLAS, JSON.stringify([...cola, falla]));
    }).catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

/** `true` si el servidor ya resolvió esta falla y no hay que volver a mandarla. */
async function entregar(falla: Falla): Promise<boolean> {
  try {
    const respuesta = await apiClient.post<{ recibida?: boolean } | undefined>('/app/fallas', falla);
    return respuesta?.recibida === true;
  } catch (error) {
    return error instanceof ApiError && error.status === 422; // forma inválida: no va a mejorar
  }
}

async function vaciarCola(): Promise<void> {
  // Cada falla se intenta una vez por envío, aunque el almacenamiento no deje sacarla.
  const entregadas = new Set<string>();
  for (;;) {
    const siguiente = (await enTurno(leerCola)).find((f) => !entregadas.has(huella(f)));
    if (!siguiente || !(await entregar(siguiente))) return;
    entregadas.add(huella(siguiente));
    await enTurno(async () => {
      const resto = (await leerCola()).filter((f) => huella(f) !== huella(siguiente));
      await almacenClave.guardar(CLAVE_FALLAS, JSON.stringify(resto));
    });
  }
}

let envio: Promise<void> | null = null;

export function enviarPendientes(): Promise<void> {
  envio ??= vaciarCola()
    .catch(() => undefined)
    .finally(() => {
      envio = null;
    });
  return envio;
}

const instaladas = new WeakSet<object>();

export function instalarCapturaGlobal(eu: {
  getGlobalHandler(): Manejador;
  setGlobalHandler(manejador: Manejador): void;
}): void {
  if (instaladas.has(eu)) return;
  instaladas.add(eu);
  const anterior = eu.getGlobalHandler();
  eu.setGlobalHandler((error, fatal) => {
    let tope: ReturnType<typeof setTimeout> | undefined;
    const espera = new Promise<void>((seguir) => {
      tope = setTimeout(seguir, ESPERA_GUARDADO_MS);
    });
    // El manejador anterior es el que cierra o avisa: se llama siempre, con o sin la falla guardada.
    void Promise.race([registrarFalla(error, 'global'), espera]).finally(() => {
      clearTimeout(tope);
      anterior(error, fatal);
    });
  });
}
