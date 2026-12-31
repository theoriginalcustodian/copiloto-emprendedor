/**
 * Lo que el chat necesita de una tarjeta para que contestarla haga lo mismo que su botón: el formulario
 * montado, lo corregido a mano y qué había en pantalla cuando se empezó a escribir o a grabar.
 *
 * Es el mismo registro que `apps/mobile/src/modules/chat/tarjetasMontadas.ts`.
 *
 * Vive en el módulo y no en la fila de la lista: la fila se desmonta al alejarse y al salir de la pantalla.
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';

import { ACOMODAR_MS } from '../ingresos/TarjetaIngreso';

export type Resultado =
  | { estado: 'guardado' }
  /** La tarjeta está preguntando algo: no se guardó. */
  | { estado: 'pregunta'; texto: string }
  | { estado: 'fallo'; motivo: string }
  | { estado: 'en_duda' }
  | { estado: 'en_curso' };

export interface TarjetaMontada {
  guardar: () => Promise<Resultado>;
  descartar: () => void;
}

const montadas = new Map<string, TarjetaMontada>();
const borradores = new Map<string, Record<string, unknown>>();

export const tarjetaMontada = (id: string): TarjetaMontada | undefined => montadas.get(id);
/** Lo corregido a mano, con los nombres de `card.data`. */
export const borradorDe = (id: string): Record<string, unknown> => borradores.get(id) ?? {};

/** El formulario se anota mientras está montado. Sin `id` (alta a mano desde una función) no hace nada. */
export function useTarjetaMontada(id: string | undefined, tarjeta: TarjetaMontada): void {
  const ultima = useRef(tarjeta);
  ultima.current = tarjeta;
  useEffect(() => {
    if (id === undefined) return;
    const propia: TarjetaMontada = {
      guardar: () => ultima.current.guardar(),
      descartar: () => ultima.current.descartar(),
    };
    montadas.set(id, propia);
    return () => {
      if (montadas.get(id) === propia) montadas.delete(id);
    };
  }, [id]);
}

/** `useState` que, en una tarjeta del chat, sobrevive a que se desmonte. */
export function useBorrador<T>(id: string | undefined, campo: string, inicial: T): [T, Dispatch<SetStateAction<T>>] {
  const [valor, setValor] = useState<T>(() => {
    const guardado = id === undefined ? undefined : borradores.get(id)?.[campo];
    return guardado === undefined ? inicial : (guardado as T);
  });
  const vigente = useRef(valor);
  vigente.current = valor;
  const poner = useCallback<Dispatch<SetStateAction<T>>>(
    (nuevo) => {
      const siguiente = typeof nuevo === 'function' ? (nuevo as (v: T) => T)(vigente.current) : nuevo;
      vigente.current = siguiente;
      if (id !== undefined) borradores.set(id, { ...borradores.get(id), [campo]: siguiente });
      setValor(siguiente);
    },
    [id, campo],
  );
  return [valor, poner];
}

let enPantalla: readonly string[] = [];
let vista: readonly string[] | null = null;

/** Las tarjetas abiertas que se están mostrando ahora. */
export function anotarEnPantalla(ids: readonly string[]): void {
  enPantalla = ids;
}

/**
 * Se empezó a escribir o a grabar: lo que llegue después no cuenta como contestado. Se llama en cada tecla y al
 * tocar el micrófono: vale la primera vez.
 */
export function empezarEntrada(): void {
  vista ??= enPantalla;
}

export function vistaAlEmpezar(): readonly string[] | null {
  return vista;
}

export function terminarEntrada(): void {
  vista = null;
}

let preguntaCerradaEn = 0;

/** Al irse una pregunta, lo que queda debajo del dedo no toma el segundo toque. */
export function anotarPreguntaCerrada(): void {
  preguntaCerradaEn = Date.now();
}

export function recienCerradaUnaPregunta(): boolean {
  const paso = Date.now() - preguntaCerradaEn;
  // Negativo: la hora del aparato se atrasó; no puede quedar trabado.
  return paso >= 0 && paso < ACOMODAR_MS;
}

/** Sólo para pruebas. */
export function reiniciarTarjetas(): void {
  montadas.clear();
  borradores.clear();
  enPantalla = [];
  vista = null;
  preguntaCerradaEn = 0;
}

/** Para lo que el formulario guarda con otra forma que la de `card.data`. */
export function anotarBorrador(id: string | undefined, datos: Record<string, unknown>): void {
  if (id !== undefined) borradores.set(id, { ...borradores.get(id), ...datos });
}

/** La lista mide la fila un instante después de pintarla: antes, el desplazamiento se queda corto. */
const ESPERA_A_LA_MEDIDA_MS = 100;

/**
 * Trae a la vista lo que aparece debajo de un mensaje ya pintado, que la lista no sigue sola. El margen
 * para que el campo de texto no lo tape lo pone el CSS (`scroll-margin-bottom`).
 */
export function useALaVista<T extends HTMLElement>(cambio: unknown, aparece?: () => boolean): RefObject<T> {
  const ref = useRef<T>(null);
  const preguntar = useRef(aparece);
  preguntar.current = aparece;
  useEffect(() => {
    if (preguntar.current?.() === false) return;
    const t = setTimeout(() => ref.current?.scrollIntoView?.({ block: 'nearest' }), ESPERA_A_LA_MEDIDA_MS);
    return () => clearTimeout(t);
  }, [cambio]);
  return ref;
}
