import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';

import {
  formatearImporte,
  listarImpagos,
  obtenerComprobante,
  type Comprobante,
  type ComprobanteImpago,
} from '@copiloto/core';

/**
 * `SeccionMeDeben` — **la plata que facturaste y todavía no entró.**
 *
 * Port de `apps/mobile/src/modules/facturacion/SeccionMeDeben.tsx`. Misma lógica de negocio; sólo
 * cambia el sustrato (`div`/`p` en vez de `View`/`Text`).
 *
 * 🔴 **Sección de Facturación, no pantalla aparte.** Misma decisión que «Mis comprobantes»: lo que se
 * debe *son* las facturas emitidas, y separarlo en otro destino obligaría a preguntarse en cuál de los
 * dos lugares está una factura concreta. Se ve arriba del listado completo porque es la pregunta que se
 * hace primero al abrir Facturación.
 *
 * 🔴 **El total lo suma el BACKEND (`totalAdeudado`) y se muestra tal cual.** Sumar acá daría un
 * segundo número para la misma pregunta; el día que difieran —un redondeo, una página que no llegó— el
 * emprendedor ve dos verdades y deja de creerle a las dos. Y es plata: los importes viajan como string
 * decimal y no pasan por `Number` en ningún punto de este archivo.
 *
 * 🔴 **Vacío y "no pudimos consultar" NO son la misma pantalla.** «No te debe nadie» es la frase más
 * tranquilizadora que puede decir esta app, y dicha sobre la ausencia total del dato es una mentira
 * que nadie va a cuestionar. El cliente distingue los dos casos (`no_disponible` vs `[]`) y acá se
 * pintan distinto.
 */

type EstadoLista = 'cargando' | 'ok' | 'no_disponible';

export interface SeccionMeDebenHandle {
  /** Vuelve a preguntar. La usa la pantalla después de un cobro y en el tirón-para-actualizar. */
  recargar: () => Promise<void>;
  /** Invalida la factura que se está pidiendo: la pantalla ya pasó a otra cosa y no debe abrirse encima. */
  olvidarApertura: () => void;
}

export interface SeccionMeDebenProps {
  /** Tocar una fila pide esa factura y, si llega, la entrega. El detalle lo dibuja la PANTALLA. */
  onVerDetalle?: (c: Comprobante) => void;
  testID?: string;
}

/**
 * Cuánto hace que está impaga, **dicho como lo diría alguien**. `dias` puede ser `null` —el backend no
 * lo calculó— y ahí no se escribe nada: «hace 0 días» sobre una factura de marzo es peor que el
 * silencio.
 */
function antiguedad(dias: number | null): string | null {
  if (dias == null) return null;
  if (dias <= 0) return 'de hoy';
  if (dias === 1) return 'de ayer';
  if (dias < 30) return `hace ${dias} días`;
  const meses = Math.floor(dias / 30);
  return meses === 1 ? 'hace más de un mes' : `hace más de ${meses} meses`;
}

export const SeccionMeDeben = forwardRef<SeccionMeDebenHandle, SeccionMeDebenProps>(
  function SeccionMeDeben({ onVerDetalle, testID = 'facturacion-me-deben' }, ref) {
    const [estado, setEstado] = useState<EstadoLista>('cargando');
    const [filas, setFilas] = useState<readonly ComprobanteImpago[]>([]);
    const [total, setTotal] = useState<string | null>(null);
    const ultimoPedido = useRef(0);

    const cargar = useCallback(async () => {
      const pedido = ++ultimoPedido.current;
      let res: Awaited<ReturnType<typeof listarImpagos>> | null;
      try {
        res = await listarImpagos();
      } catch {
        res = null;
      }
      // Una respuesta vieja no pisa a una nueva.
      if (pedido !== ultimoPedido.current) return;
      if (res?.status === 'ok') {
        setFilas(res.comprobantes);
        setTotal(res.totalAdeudado);
        setEstado('ok');
        return;
      }
      // Las filas quedan: son las de la última respuesta buena.
      setEstado('no_disponible');
    }, []);

    // La factura que se está abriendo. `turno` sube con cada pedido y con cada `olvidarApertura`: la
    // respuesta que vuelve con otro turno ya no abre nada.
    const [apertura, setApertura] = useState<{ id: number; fallo: boolean } | null>(null);
    const turno = useRef(0);
    const pidiendo = useRef<number | null>(null);
    const montada = useRef(true);
    useEffect(() => {
      montada.current = true;
      return () => {
        montada.current = false;
      };
    }, []);

    const olvidarApertura = useCallback(() => {
      turno.current += 1;
      pidiendo.current = null;
      setApertura(null);
    }, []);

    async function abrir(id: number) {
      // Dos toques en la misma fila: un solo pedido.
      if (!onVerDetalle || pidiendo.current === id) return;
      const mio = ++turno.current;
      pidiendo.current = id;
      setApertura({ id, fallo: false });
      let res: Awaited<ReturnType<typeof obtenerComprobante>> | null;
      try {
        res = await obtenerComprobante(id);
      } catch {
        res = null;
      }
      if (mio !== turno.current || !montada.current) return;
      pidiendo.current = null;
      if (res?.status === 'ok') {
        setApertura(null);
        onVerDetalle(res.comprobante);
      } else setApertura({ id, fallo: true });
    }

    useImperativeHandle(ref, () => ({ recargar: cargar, olvidarApertura }), [cargar, olvidarApertura]);

    useEffect(() => {
      void cargar();
    }, [cargar]);

    return (
      <section className="facturacion-me-deben" data-testid={testID}>
        <h2 className="facturacion-me-deben__titulo">Te deben</h2>

        {estado === 'cargando' && (
          <div className="facturacion-screen__loading" data-testid={`${testID}-cargando`}>
            <span className="seccion-cobro__spinner" aria-hidden="true" />
          </div>
        )}

        {estado === 'no_disponible' && filas.length === 0 && (
          // No «no te debe nadie»: eso sería afirmar sobre un dato que no tenemos.
          <p className="facturacion-me-deben__aviso" data-testid={`${testID}-no-disponible`}>
            No pudimos consultar las facturas impagas.
          </p>
        )}

        {estado === 'ok' && filas.length === 0 && (
          <p className="facturacion-me-deben__aviso" data-testid={`${testID}-vacia`}>
            No tenés facturas impagas.
          </p>
        )}

        {filas.length > 0 && (
          <>
            {estado === 'no_disponible' && (
              <p className="facturacion-me-deben__aviso" data-testid={`${testID}-desactualizada`} role="alert">
                No pudimos actualizar esta lista. Puede faltar lo último.
              </p>
            )}
            {total != null && (
              <p className="facturacion-me-deben__total" data-testid={`${testID}-total`}>
                {formatearImporte(total)}
              </p>
            )}
            <div className="facturacion-me-deben__lista">
              {filas.map((f) => {
                const bajo = [f.nro != null && f.receptorNombre != null ? `N° ${f.nro}` : null, antiguedad(f.dias)]
                  .filter((x): x is string => x != null)
                  .join(' · ');
                return (
                  <div className="facturacion-me-deben__fila" key={f.id} data-testid={`${testID}-fila-${f.id}`}>
                    <button
                      type="button"
                      className="facturacion-me-deben__abrir"
                      data-testid={`${testID}-abrir-${f.id}`}
                      onClick={() => void abrir(f.id)}
                    >
                      <span className="facturacion-me-deben__fila-textos">
                        <span className="facturacion-me-deben__fila-nombre">
                          {/* Sin nombre de receptor no se inventa «Cliente»: los comprobantes anteriores
                              al 2026-07-21 no lo tienen, y el número identifica igual. */}
                          {f.receptorNombre ?? (f.nro != null ? `N° ${f.nro}` : 'Sin datos del cliente')}
                        </span>
                        {bajo !== '' && <span className="facturacion-me-deben__fila-detalle">{bajo}</span>}
                        {apertura?.id === f.id && !apertura.fallo && (
                          <span className="seccion-cobro__spinner" data-testid={`${testID}-abriendo-${f.id}`} aria-label="Abriendo" role="status" />
                        )}
                        {apertura?.id === f.id && apertura.fallo && (
                          <span className="facturacion-me-deben__aviso" data-testid={`${testID}-error-abrir`} role="alert">
                            No pudimos abrir esa factura. Probá de nuevo.
                          </span>
                        )}
                      </span>
                      {/* El SALDO, no el total: si le pagaron la mitad, lo que le deben es la otra mitad. */}
                      {f.saldo != null && (
                        <span className="facturacion-me-deben__fila-saldo" data-testid={`${testID}-saldo-${f.id}`}>
                          {formatearImporte(f.saldo)}
                        </span>
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </section>
    );
  },
);
