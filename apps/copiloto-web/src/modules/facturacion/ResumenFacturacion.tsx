import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';

import { formatearImporte, leerPortada } from '@copiloto/core';

import { Surface } from '../../design-system';

export interface ResumenFacturacionHandle {
  /** Relee la portada. Nunca rechaza. */
  recargar: () => Promise<void>;
}

export interface ResumenFacturacionProps {
  testID?: string;
}

/**
 * «Bloque negro» de Facturación: lo facturado en el mes. La cifra es `portada.mes.facturado`, la misma
 * que ven la app e Inteligencia: «facturado» se define una sola vez, en el servidor (con CAE, las notas
 * de crédito restan). Sin dato se muestra «—», nunca un cero que no llegó.
 */
export const ResumenFacturacion = forwardRef<ResumenFacturacionHandle, ResumenFacturacionProps>(
  function ResumenFacturacion({ testID = 'facturacion-resumen' }, ref) {
    const [facturado, setFacturado] = useState<string | null>(null);
    const [fallo, setFallo] = useState(false);
    const ultimoPedido = useRef(0);
    /** Ya hubo una respuesta buena: desde ahí, una relectura que falla no borra nada. */
    const huboRespuesta = useRef(false);

    const cargar = useCallback(async () => {
      const pedido = ++ultimoPedido.current;
      let res: Awaited<ReturnType<typeof leerPortada>> | null;
      try {
        res = await leerPortada();
      } catch {
        res = null;
      }
      // Una respuesta vieja no pisa a una nueva.
      if (pedido !== ultimoPedido.current) return;
      if (res?.status === 'ok') {
        huboRespuesta.current = true;
        setFacturado(res.portada.mes.facturado);
        setFallo(false);
      } else if (!huboRespuesta.current) {
        setFallo(true);
      }
    }, []);

    useImperativeHandle(ref, () => ({ recargar: cargar }), [cargar]);

    useEffect(() => {
      void cargar();
    }, [cargar]);

    return (
      <Surface variant="bloque" className="facturacion-resumen" data-testid={testID}>
        <p className="facturacion-resumen__periodo" data-testid={`${testID}-periodo`}>
          Facturado este mes
        </p>
        <p className="facturacion-resumen__total" data-testid={`${testID}-total`}>
          {facturado != null ? formatearImporte(facturado) : '—'}
        </p>
        {fallo && (
          <p className="facturacion-resumen__aviso" data-testid={`${testID}-error`}>
            No pudimos calcular lo facturado este mes.
          </p>
        )}
      </Surface>
    );
  },
);
