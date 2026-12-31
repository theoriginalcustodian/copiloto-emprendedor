import { useState } from 'react';

import { formatearFechaLarga, formatearImporte, MAX_RENGLONES_TICKET } from '@copiloto/core';

import type { ValoresInicialesGasto } from './FormularioGasto';

/**
 * Port de `apps/mobile/src/modules/gastos/LoLeidoDelTicket.tsx`: lo que se leyó del ticket, de sólo lectura.
 * Muestra lo LEÍDO, no lo que se corrigió en los campos.
 */
export function LoLeidoDelTicket({ leido }: { leido: ValoresInicialesGasto }) {
  const [abierto, setAbierto] = useState(false);
  const renglones = (leido.renglones ?? []).slice(0, MAX_RENGLONES_TICKET);
  const datos = [
    ['Comercio', leido.proveedor ?? ''],
    ['Fecha', leido.fechaLeida === false ? 'no la leímos' : formatearFechaLarga(leido.fecha ?? '')],
    ['Total', leido.montoSugerido != null ? formatearImporte(leido.montoSugerido) : ''],
  ].filter(([, valor]) => valor !== '');

  if (datos.length === 0 && renglones.length === 0) return null;

  return (
    <div className="ticket-leido">
      <button
        type="button"
        className="ticket-leido__ver"
        data-testid="gasto-ticket-ver"
        aria-expanded={abierto}
        onClick={() => setAbierto((a) => !a)}
      >
        {abierto ? 'Ocultar lo que leímos' : 'Ver lo que leímos'}
      </button>
      {abierto && (
        <div className="ticket-leido__detalle" data-testid="gasto-ticket-detalle">
          <dl>
            {datos.map(([rotulo, valor]) => (
              <div key={rotulo}>
                <dt>{rotulo}:</dt> <dd>{valor}</dd>
              </div>
            ))}
          </dl>
          {renglones.length > 0 && (
            <>
              <p className="ticket-leido__rotulo">Renglones del ticket</p>
              <ul>
                {renglones.map((renglon, i) => (
                  <li key={i}>{renglon}</li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}
