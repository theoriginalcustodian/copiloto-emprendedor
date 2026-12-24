/**
 * Estado de «Cargar más» sobre una API con cursor opaco (E1.21a). Sin React: cada plataforma lo envuelve
 * en su `usePaginas`. La primera página la pide la pantalla; acá vive todo lo que sigue.
 */
import { ApiError } from './errors';

export type Pagina<T, C = string> = { status: 'ok'; filas: T[]; cursor?: C } | { status: 'no_disponible' };

export interface EstadoPaginas {
  hayMas: boolean;
  cargando: boolean;
  error: boolean;
}

export interface CargadorDePaginas<C = string> {
  /** Al empezar una carga desde el principio. Devuelve si esa carga sigue siendo la última. */
  cortar(): () => boolean;
  /** Cuando la primera página llegó y se guardó. */
  empezar(cursor: C | undefined): void;
  cargarMas(): Promise<void>;
}

export function crearCargadorDePaginas<T, C = string>(o: {
  pedir: (cursor: C) => Promise<Pagina<T, C>>;
  alSumar: (filas: T[]) => void;
  alCambiar: (estado: EstadoPaginas) => void;
  alCursorRoto: () => void;
}): CargadorDePaginas<C> {
  let cursor: C | undefined;
  let cargando = false;
  let error = false;
  // Sube con cada carga desde el principio: una respuesta de una vuelta anterior se descarta.
  let vuelta = 0;
  let carga = 0;

  const avisar = () => o.alCambiar({ hayMas: cursor !== undefined, cargando, error });

  const descartarEnVuelo = () => {
    vuelta += 1;
    cargando = false;
  };

  return {
    cortar() {
      descartarEnVuelo();
      avisar();
      const mia = ++carga;
      return () => mia === carga;
    },
    empezar(nuevo) {
      descartarEnVuelo();
      cursor = nuevo;
      error = false;
      avisar();
    },
    async cargarMas() {
      if (cursor === undefined || cargando) return;
      const mia = vuelta;
      cargando = true;
      error = false;
      avisar();
      try {
        const pagina = await o.pedir(cursor);
        if (mia !== vuelta) return;
        cargando = false;
        if (pagina.status === 'ok') {
          cursor = pagina.cursor;
          o.alSumar(pagina.filas);
        } else {
          error = true;
        }
        avisar();
      } catch (err) {
        if (mia !== vuelta) return;
        cargando = false;
        const cursorRoto = err instanceof ApiError && err.status === 400;
        error = !cursorRoto;
        avisar();
        if (cursorRoto) o.alCursorRoto();
      }
    },
  };
}
