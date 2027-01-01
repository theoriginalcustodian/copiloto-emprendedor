import { useState } from 'react';

import { formatearImporte, type ChatMessage, type GastoPropuesto } from '@copiloto/core';

import { Recibo, Surface } from '../../design-system';
import { FormularioGasto } from '../gastos/FormularioGasto';
import { inicialesDeGasto } from '../voz/inicialesDePropuesta';
import {
  claveResolucionCard,
  guardarResolucionCard,
  leerResolucionCardCruda,
  PREFIJO_RESOLUCION_GASTO,
} from './resolucionCardPropuesta';
import './chat.css';

/**
 * `TarjetaGastoPropuesto` — lo que el copiloto entendió de un gasto dictado (o leído de una foto de
 * ticket), editable antes de guardar. Puerto 1:1 de `apps/mobile/src/modules/chat/TarjetaGastoPropuesto.tsx`
 * (contrato `cards-propuesto-web`, 2026-08-12 — 1ª de las 3 cards nuevas, la de mayor uso real: dos
 * rutas de entrada, voz y foto).
 *
 * Reusa `FormularioGasto` entero vía `iniciales` (mismo motivo que documenta mobile: dos componentes
 * distintos divergirían, y el de voz/foto se quedaría sin algún campo que el manual sí tiene).
 *
 * Guard cross-reload: mismo mecanismo que `TarjetaPresupuestoPropuesto` (ver `resolucionCardPropuesta.ts`),
 * prefijo propio para no compartir namespace con otra card.
 */
type Estado = 'editando' | 'guardado' | 'descartado' | 'en_duda';

type Resolucion = { estado: 'guardado'; monto: string | null } | { estado: 'descartado' };

const RESOLUCION_STORAGE_PREFIX = PREFIJO_RESOLUCION_GASTO;

function leerResolucion(mensajeId: string): Resolucion | null {
  const parsed = leerResolucionCardCruda(claveResolucionCard(RESOLUCION_STORAGE_PREFIX, mensajeId));
  if (typeof parsed !== 'object' || parsed === null || !('estado' in parsed)) return null;
  const p = parsed as Record<string, unknown>;
  if (p.estado === 'guardado') return { estado: 'guardado', monto: typeof p.monto === 'string' ? p.monto : null };
  if (p.estado === 'descartado') return { estado: 'descartado' };
  return null;
}

function guardarResolucion(mensajeId: string, resolucion: Resolucion): void {
  guardarResolucionCard(claveResolucionCard(RESOLUCION_STORAGE_PREFIX, mensajeId), resolucion);
}

export interface TarjetaGastoPropuestoProps {
  propuesta: GastoPropuesto;
  /** El `id` del `ChatMessage` que trae esta card — clave del guard cross-reload. */
  mensajeId: string;
  /** `mensaje.gastoResuelto`. Ausente = sigue abierta. */
  resuelto?: ChatMessage['gastoResuelto'];
  /** Guarda la resolución en el mensaje. */
  onResolver?: (resuelto: NonNullable<ChatMessage['gastoResuelto']>) => void;
  altaSinConfirmar?: boolean;
  onAltaSinConfirmar?: (sinConfirmar: boolean) => void;
  idClave?: string;
}

export function TarjetaGastoPropuesto({
  propuesta,
  mensajeId,
  resuelto,
  onResolver,
  altaSinConfirmar,
  onAltaSinConfirmar,
  idClave,
}: TarjetaGastoPropuestoProps) {
  const [local, setEstado] = useState<Estado>(() => leerResolucion(mensajeId)?.estado ?? 'editando');
  const [montoLocal, setMonto] = useState<string | null>(() => {
    const previa = leerResolucion(mensajeId);
    return previa?.estado === 'guardado' ? previa.monto : null;
  });
  // Manda lo que dice el mensaje.
  const estado = resuelto?.estado ?? local;
  const monto = (resuelto?.estado === 'guardado' && resuelto.monto) || montoLocal;

  if (estado === 'en_duda') {
    return <Recibo testId="gasto-propuesto-en-duda" titulo="No sabemos si se guardó: mirá en Gastos." />;
  }

  if (estado === 'guardado') {
    return (
      <Recibo
        testId="gasto-propuesto-guardado"
        tono="exito"
        titulo={`Gasto anotado${monto != null ? `: ${formatearImporte(monto)}` : ''}`}
      />
    );
  }

  if (estado === 'descartado') {
    return (
      <Recibo testId="gasto-propuesto-descartado" titulo="No lo anotamos." />
    );
  }

  const dicho = propuesta.descripcion?.trim();

  return (
    <div className="chat-row chat-row--assistant" data-testid="gasto-propuesto">
      <Surface variant="card" blur className="propuesta-card">
        <p className="propuesta-card__aviso">Esto entendí. Revisalo y tocá Guardar el gasto — todavía no lo anoté.</p>
        {dicho != null && dicho !== '' && <p className="propuesta-card__dicho">«{dicho}»</p>}
        <FormularioGasto
          origen={propuesta.origen}
          mensajeId={mensajeId}
          altaSinConfirmar={altaSinConfirmar}
          onAltaSinConfirmar={onAltaSinConfirmar}
          idClave={idClave}
          iniciales={inicialesDeGasto(propuesta)}
          onCreado={(g) => {
            guardarResolucion(mensajeId, { estado: 'guardado', monto: g.monto });
            setMonto(g.monto);
            setEstado('guardado');
            onResolver?.({ estado: 'guardado', monto: g.monto });
          }}
          onCancelar={() => {
            guardarResolucion(mensajeId, { estado: 'descartado' });
            setEstado('descartado');
            onResolver?.({ estado: 'descartado' });
          }}
          onEnDuda={() => {
            setEstado('en_duda');
            onResolver?.({ estado: 'en_duda' });
          }}
        />
      </Surface>
    </div>
  );
}
