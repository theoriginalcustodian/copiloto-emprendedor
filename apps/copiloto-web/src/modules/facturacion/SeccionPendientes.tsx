import { useCallback, useEffect, useRef, useState } from 'react';

import {
  ETIQUETA_REINTENTAR,
  ETIQUETA_VOLVER_A_LEER,
  facturasPendientes,
  filasDePendientes,
  formatearImporte,
  TEXTO_HAY_MAS_PENDIENTES,
  TEXTO_PENDIENTES_SIN_LECTURA,
  textoDeSinLeer,
  TITULO_PENDIENTES,
  type FacturasPendientes,
} from '@copiloto/core';

import { Button } from '../../design-system';

/** La lista del servidor puede atrasarse un instante: tras dejar una factura se lee otra vez. */
const ESPERA_RELECTURA_MS = 2000;

/**
 * «Pendientes de emitir»: las facturas cargadas que no salieron. La lista se le pide al servidor cada vez;
 * desde acá no se emite nada, sólo se abre la factura.
 *
 * Queda montada aunque no se vea (`visible`), para no perder lo ya mostrado si la próxima lectura falla.
 */
export function SeccionPendientes({ visible, onAbrir }: { visible: boolean; onAbrir: (facturaId: string) => void }) {
  const [datos, setDatos] = useState<FacturasPendientes | null>(null);
  const [fallo, setFallo] = useState(false);
  const ultimoPedido = useRef(0);

  const cargar = useCallback(async () => {
    const pedido = ++ultimoPedido.current;
    try {
      const res = await facturasPendientes();
      // Una respuesta vieja no pisa a una nueva.
      if (pedido !== ultimoPedido.current) return;
      setDatos(res.status === 'ok' ? res : null);
      setFallo(false);
    } catch {
      if (pedido === ultimoPedido.current) setFallo(true);
    }
  }, []);

  const estuvoOculta = useRef(!visible);
  useEffect(() => {
    if (!visible) {
      estuvoOculta.current = true;
      return;
    }
    void cargar();
    const otra = estuvoOculta.current ? setTimeout(() => void cargar(), ESPERA_RELECTURA_MS) : null;
    const alVolver = () => {
      if (document.visibilityState === 'visible') void cargar();
    };
    document.addEventListener('visibilitychange', alVolver);
    return () => {
      if (otra !== null) clearTimeout(otra);
      document.removeEventListener('visibilitychange', alVolver);
    };
  }, [visible, cargar]);

  const filas = filasDePendientes(datos?.facturas ?? []);
  const sinLeer = datos?.sinLeer ?? 0;
  const hayMas = datos?.hayMas === true;
  if (!visible || (!fallo && filas.length === 0 && sinLeer === 0 && !hayMas)) return null;

  return (
    <section className="facturacion-pendientes" data-testid="facturacion-pendientes">
      <h2 className="facturacion-me-deben__titulo">{TITULO_PENDIENTES}</h2>

      {fallo && (
        <div className="facturacion-pendientes__fallo" role="alert">
          <p className="facturacion-me-deben__aviso" data-testid="facturacion-pendientes-error">
            {TEXTO_PENDIENTES_SIN_LECTURA}
          </p>
          <Button variant="ghost" onClick={() => void cargar()} data-testid="facturacion-pendientes-releer">
            {ETIQUETA_VOLVER_A_LEER}
          </Button>
        </div>
      )}

      {filas.map((f) => (
        <div className="facturacion-pendientes__fila" key={f.facturaId} data-testid={`facturacion-pendientes-fila-${f.facturaId}`}>
          <div className="facturacion-pendientes__cabeza">
            <span className="facturacion-pendientes__cliente">{f.cliente}</span>
            <span className="facturacion-pendientes__total">{f.total == null ? 'Sin total' : formatearImporte(f.total)}</span>
          </div>
          {f.renglones.map((r) => (
            <p className="facturacion-pendientes__renglon" key={r}>
              {r}
            </p>
          ))}
          {f.boton != null && (
            <Button variant={f.boton === ETIQUETA_REINTENTAR ? 'primary' : 'ghost'} onClick={() => onAbrir(f.facturaId)} data-testid={`facturacion-pendientes-abrir-${f.facturaId}`}>
              {f.boton}
            </Button>
          )}
        </div>
      ))}

      {sinLeer > 0 && (
        <p className="facturacion-me-deben__aviso" data-testid="facturacion-pendientes-sin-leer">
          {textoDeSinLeer(sinLeer)}
        </p>
      )}
      {hayMas && (
        <p className="facturacion-me-deben__aviso" data-testid="facturacion-pendientes-hay-mas">
          {TEXTO_HAY_MAS_PENDIENTES}
        </p>
      )}
    </section>
  );
}
