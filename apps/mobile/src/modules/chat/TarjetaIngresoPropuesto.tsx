import { useState } from 'react';

import { formatearImporte, type ChatMessage, type IngresoPropuesto } from '@copiloto/core';

import { FormularioIngreso } from '../ingresos/FormularioIngreso';
import { inicialesDeIngreso } from '../voz/inicialesDePropuesta';
import { TarjetaPropuestaShell, TarjetaPropuestaTerminal } from './TarjetaPropuestaShell';

/**
 * `TarjetaIngresoPropuesto` — lo que el copiloto entendió de un ingreso dictado, editable antes de
 * guardar. 3ª card del patrón (hito 8, §2 del contrato de modos: "anotar ingreso" pasa de directo a
 * card editable en modo confirmación) — la que disparó la extracción de `TarjetaPropuestaShell`.
 *
 * 🔴 **`FormularioIngreso` sigue manejando su post-guardado INTERNAMENTE mientras el ingreso puede
 * completarse** (el aviso de `falta`, con Completar sobre el MISMO ingreso) — por eso `onGuardado`
 * NO transiciona la card por sí solo, a diferencia de Gasto/Cliente. Pero cuando el emprendedor
 * dice explícitamente "Así está bien" (declina completar los opcionales), mostrar el formulario para
 * siempre —o peor, tratarlo como 'descartado'— le mentiría: el ingreso YA está guardado. `onListo`
 * lleva la card a su Tile de éxito recién en ese punto, igual que la card web equivalente (bug real
 * medido en vivo contra prod, 2026-08-12: antes reusaba `onCancelar` y mostraba "No lo anotamos"
 * sobre un ingreso que sí tenía POST 201).
 *
 * 🔴 **Guard cross-remount (GUARDM parte 2), mismo mecanismo que `TarjetaGastoPropuesto`.** La
 * resolución se persiste en `onGuardado`, apenas el ingreso entró, igual que la card web (E1.97): si se
 * espera a `onListo` y la app se cierra antes, al reabrir la card ofrece anotar un ingreso que ya está, y
 * «Cancelar» dice «No lo anotamos». En la sesión viva la card NO cambia de estado ahí: el formulario
 * sigue mostrando su confirmación y deja completar lo que faltó.
 */

type Estado = 'editando' | 'guardado' | 'descartado' | 'en_duda';

export interface TarjetaIngresoPropuestoProps {
  propuesta: IngresoPropuesto;
  /** GUARDM parte 2 — `mensaje.ingresoResuelto`. Ausente = sigue en `'editando'`. */
  resuelto?: ChatMessage['ingresoResuelto'];
  /** Persiste la resolución en el mensaje (atada a `mensaje.id` por `ListaMensajes.tsx`). Opcional:
   * los tests que no verifican persistencia lo omiten sin romper nada. */
  onResolver?: (patch: NonNullable<ChatMessage['ingresoResuelto']>) => void;
  /** IDEMINGCLI — `mensaje.id`. Se reenvía a `FormularioIngreso`, que deriva de él la `idemKey`. */
  mensajeId?: string;
  /** Guardado sin confirmar, guardado en el mensaje. */
  altaSinConfirmar?: boolean;
  onAltaSinConfirmar?: (sinConfirmar: boolean) => void;
  idClave?: string;
  testID?: string;
}

export function TarjetaIngresoPropuesto({
  propuesta,
  resuelto,
  onResolver,
  mensajeId,
  altaSinConfirmar,
  onAltaSinConfirmar,
  idClave,
  testID = 'ingreso-propuesto',
}: TarjetaIngresoPropuestoProps) {
  const [estado, setEstado] = useState<Estado>(resuelto?.estado ?? 'editando');
  // Se actualiza en `onGuardado` (sesión viva) para que el Tile de éxito, si `onListo` lo dispara
  // después, muestre el monto real y no un `null` de haberse leído sólo una vez al montar. Sembrado
  // desde `resuelto` para que un remount YA guardado también tenga el monto a mano.
  const [monto, setMonto] = useState<string | null>(resuelto?.estado === 'guardado' ? resuelto.monto : null);

  if (estado === 'guardado') {
    return (
      <TarjetaPropuestaTerminal
        testID={`${testID}-guardado`}
        tono="exito"
        texto={`Ingreso anotado${monto != null ? `: ${formatearImporte(monto)}` : ''}`}
      />
    );
  }

  if (estado === 'en_duda') {
    return (
      <TarjetaPropuestaTerminal testID={`${testID}-en-duda`} tono="tenue" texto="No sabemos si se guardó: mirá en Ingresos." />
    );
  }

  if (estado === 'descartado') {
    return <TarjetaPropuestaTerminal testID={`${testID}-descartado`} tono="tenue" texto="No lo anotamos." />;
  }

  return (
    <TarjetaPropuestaShell
      testID={testID}
      // Martin 14/11: resumen, igual que la de gasto. Sin la cita: lo dictado ya está en la burbuja de arriba.
      // El aviso cambia cuando el ingreso ya entró y sólo queda completar lo que faltó: decir «todavía no se
      // guardó nada» ahí contradiría al «Anotado» de abajo.
      titulo="Nuevo ingreso"
      aviso={monto != null ? 'Ya está anotado.' : 'Todavía no se guardó nada.'}
    >
      <FormularioIngreso
        origen="voz"
        resumido
        mensajeId={mensajeId}
        altaSinConfirmar={altaSinConfirmar}
        onAltaSinConfirmar={onAltaSinConfirmar}
        onEnDuda={() => {
          setEstado('en_duda');
          onResolver?.({ estado: 'en_duda' });
        }}
        idClave={idClave}
        iniciales={inicialesDeIngreso(propuesta)}
        onGuardado={(ingreso) => {
          /* Sigue montado: FormularioIngreso muestra su propia confirmación (con "falta"/"completo")
             mientras se puede completar. El estado visible lo cambia `onListo`; lo que se persiste, acá. */
          setMonto(ingreso.monto);
          onResolver?.({ estado: 'guardado', monto: ingreso.monto ?? '' });
        }}
        onListo={() => {
          setEstado('guardado');
        }}
        onCancelar={() => {
          setEstado('descartado');
          onResolver?.({ estado: 'descartado' });
        }}
        testID={`${testID}-formulario`}
      />
    </TarjetaPropuestaShell>
  );
}
