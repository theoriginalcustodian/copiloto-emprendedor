import { useEffect, useRef, useState } from 'react';

import { formatearFechaCorta, formatearImporte, type Ingreso } from '@copiloto/core';

import { Badge, Button, Surface } from '../../design-system';

export interface TarjetaIngresoProps {
  ingreso: Ingreso;
  /** Pide borrar: abre la pregunta, no borra. */
  onBorrar?: (ingreso: Ingreso) => void;
  confirmando?: boolean;
  borrando?: boolean;
  errorBorrar?: string | null;
  onConfirmar?: (ingreso: Ingreso) => void;
  onCancelar?: () => void;
}

/** Los botones de la pregunta se habilitan cuando terminó de acomodarse: un doble clic no borra. */
export const ACOMODAR_MS = 600;

function ConfirmacionBorrado({ ingreso, borrando, error, onSi, onNo }: {
  ingreso: Ingreso;
  borrando: boolean;
  error: string | null;
  onSi: () => void;
  onNo: () => void;
}) {
  const caja = useRef<HTMLDivElement>(null);
  const [quieta, setQuieta] = useState(false);
  useEffect(() => {
    caja.current?.scrollIntoView?.({ block: 'nearest' });
    const t = setTimeout(() => setQuieta(true), ACOMODAR_MS);
    return () => clearTimeout(t);
  }, []);
  return (
    <div ref={caja} className="tarjeta-ingreso__confirmar" data-testid={`ingreso-${ingreso.id}-borrar-confirmar`}>
      <p className="tarjeta-ingreso__pregunta">
        ¿Borramos este ingreso{ingreso.monto != null ? ` de ${formatearImporte(ingreso.monto)}` : ''}? No se puede deshacer.
      </p>
      {error != null && (
        <p className="ingresos-screen__error" data-testid={`ingreso-${ingreso.id}-borrar-error`} role="alert">
          {error}
        </p>
      )}
      <div className="tarjeta-ingreso__confirmar-acciones">
        <Button variant="danger" onClick={onSi} disabled={!quieta || borrando} data-testid={`ingreso-${ingreso.id}-borrar-si`}>
          Sí, borrar
        </Button>
        <Button variant="cancel" onClick={onNo} disabled={!quieta || borrando} data-testid={`ingreso-${ingreso.id}-borrar-no`}>
          No
        </Button>
      </div>
    </div>
  );
}

/**
 * Fila de la lista de Ingresos, repintada a la gramática "lista" de Tarea 3 (CLAUDE.md §5, calcada
 * de `.fact` en el mockup fuente — `Prototipo frontend/odobi-ui/prototipo/index.html`, `#ingresos`):
 * título = identidad del cobro (cliente o concepto), subtítulo = origen/tipo · fecha, monto a la
 * derecha — mismo molde que `TarjetaGasto` (el monto ya vivía a la derecha ahí; acá antes vivía como
 * título, así que el swap es real, no cosmético).
 *
 * ⚠️ **PR#474 (decisión de producto YA TOMADA, no se reabre acá):** el chip de `origen` por fila
 * (antes `Badge` con "de una factura"/"por MercadoPago"/etc en TODAS las filas) desaparece.
 * Sobrevive un único chip, y sólo cuando falta un dato: **"Falta de quién"** — cuando ni
 * `clienteNombre` ni `concepto` identifican el cobro (mockup: fila "Cobro sin detalle"). El resto
 * de las filas NO llevan chip, aunque tampoco tengan cliente propio — un concepto ("Seña reforma"
 * en el mockup) identifica el cobro tanto como un nombre de cliente.
 */
export function TarjetaIngreso({
  ingreso,
  onBorrar,
  confirmando = false,
  borrando = false,
  errorBorrar = null,
  onConfirmar,
  onCancelar,
}: TarjetaIngresoProps) {
  const titulo = ingreso.clienteNombre ?? ingreso.concepto ?? 'Cobro sin detalle';
  const sinIdentificar = ingreso.clienteNombre == null && ingreso.concepto == null;

  // H-A4-6: `ingreso.fecha` llega "YYYY-MM-DD" (sin hora) del backend — ISO crudo si se pinta tal
  // cual. Se formatea ANTES de entrar al array: `formatearFechaCorta` espera `string`, no `null`.
  const fechaFormateada = ingreso.fecha != null ? formatearFechaCorta(ingreso.fecha) : null;

  const subtitulo =
    ingreso.origen === 'factura' && ingreso.comprobanteNro != null
      ? [`Factura ${ingreso.comprobanteNro}`, fechaFormateada].filter((x): x is string => x != null && x !== '').join(' · ')
      : [ingreso.medio, fechaFormateada].filter((x): x is string => x != null && x !== '').join(' · ');

  return (
    <Surface variant="tile" className="tarjeta-ingreso" data-testid={`ingreso-${ingreso.id}`}>
      <div className="tarjeta-ingreso__izquierda">
        <p className="tarjeta-ingreso__titulo" data-testid={`ingreso-${ingreso.id}-titulo`}>
          {titulo}
        </p>
        {subtitulo !== '' && (
          <p className="tarjeta-ingreso__sub" data-testid={`ingreso-${ingreso.id}-sub`}>
            {subtitulo}
          </p>
        )}
        {sinIdentificar && (
          <Badge variant="warning" className="tarjeta-ingreso__falta" data-testid={`ingreso-${ingreso.id}-falta`}>
            Falta de quién
          </Badge>
        )}
      </div>

      <div className="tarjeta-ingreso__derecha">
        {/* Nunca "$0" cuando falta el monto — el em-dash dice "no sé", "$0" diría "cobraste cero". */}
        <span className="tarjeta-ingreso__monto" data-testid={`ingreso-${ingreso.id}-monto`}>
          {ingreso.monto != null ? formatearImporte(ingreso.monto) : '—'}
        </span>
        {ingreso.borrable === true && onBorrar != null && (
          <Button
            variant="ghost"
            onClick={() => onBorrar(ingreso)}
            disabled={borrando || confirmando}
            // Con la pregunta abierta se esconde sin soltar su lugar.
            className={confirmando ? 'tarjeta-ingreso__borrar--oculto' : undefined}
            data-testid={`ingreso-${ingreso.id}-borrar`}
          >
            Borrar
          </Button>
        )}
      </div>

      {confirmando && ingreso.borrable === true && (
        <ConfirmacionBorrado
          ingreso={ingreso}
          borrando={borrando}
          error={errorBorrar}
          onSi={() => onConfirmar?.(ingreso)}
          onNo={() => onCancelar?.()}
        />
      )}
    </Surface>
  );
}
