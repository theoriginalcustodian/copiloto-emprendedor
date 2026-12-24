import { useEffect, useRef, useState } from 'react';

import { crearCargadorDePaginas, type CargadorDePaginas, type EstadoPaginas, type Pagina } from '@copiloto/core';

/**
 * El cargador de páginas de `core` envuelto en React (E1.21a). Un solo cargador por montaje, que llama
 * siempre a la última versión de las tres funciones. Las funciones devueltas son estables, el objeto no:
 * quien lo use lo desarma y nunca pone el objeto entero en unas dependencias.
 */
export function usePaginas<T, C = string>(o: {
  pedir: (cursor: C) => Promise<Pagina<T, C>>;
  alSumar: (filas: T[]) => void;
  alCursorRoto: () => void;
}): EstadoPaginas & CargadorDePaginas<C> {
  const ultimas = useRef(o);
  ultimas.current = o;
  const [estado, setEstado] = useState<EstadoPaginas>({ hayMas: false, cargando: false, error: false });
  const [cargador] = useState(() =>
    crearCargadorDePaginas<T, C>({
      pedir: (cursor) => ultimas.current.pedir(cursor),
      alSumar: (filas) => ultimas.current.alSumar(filas),
      alCambiar: setEstado,
      alCursorRoto: () => ultimas.current.alCursorRoto(),
    }),
  );
  useEffect(() => () => { cargador.cortar(); }, [cargador]);
  return { ...estado, ...cargador };
}
