import { useState } from 'react';

import { formatearImporte, type ChatMessage, type GastoPropuesto } from '@copiloto/core';

import { FormularioGasto } from '../gastos/FormularioGasto';
import { inicialesDeGasto } from '../voz/inicialesDePropuesta';
import { TarjetaPropuestaShell, TarjetaPropuestaTerminal } from './TarjetaPropuestaShell';

/**
 * `TarjetaGastoPropuesto` — lo que el copiloto entendió de un gasto dictado, **editable antes de
 * guardar**.
 *
 * 🔴 **Es un formulario completo, no un "¿confirmás? sí/no"**, y es el corazón de §5 del contrato.
 * Un sí/no re-ejecuta los mismos argumentos: si Whisper transcribió *«cincuenta mil»* donde el
 * emprendedor dijo *«quince mil»*, sólo se puede **aceptar el error** o **repetir el dictado entero**.
 * Repetir un dictado es más tedioso que haber tipeado, y ahí es donde se abandona la función.
 *
 * 🔴 **Reusa `FormularioGasto` tal cual**, con los valores pre-cargados. No es ahorro de código: dos
 * componentes distintos divergirían, el de voz se quedaría sin algún campo que el manual sí tiene, y
 * el emprendedor no podría corregir justo ese.
 *
 * 🔴 **Nada se guardó todavía cuando esto aparece.** El texto lo dice explícito porque el modelo, sin
 * instrucción, cierra con *«listo, ya lo anoté»* — el emprendedor lo lee, no toca Guardar, y el gasto
 * se pierde creyendo los dos que estaba hecho. El backend ya se lo prohíbe al LLM; este cartel es la
 * segunda mitad, del lado que el usuario mira.
 *
 * 🔴 **Guard cross-remount (GUARDM parte 2) — antes esta card era `useState` puro, sin persistencia.**
 * Un remount del mensaje (scroll de la lista, recarga del hilo, reabrir la app) devolvía una card YA
 * resuelta a `'editando'`, y tocar Guardar ahí creaba un gasto duplicado. `resuelto` (derivado de
 * `mensaje.gastoResuelto` por `ListaMensajes.tsx`) siembra el estado inicial sincrónicamente — sin
 * `useEffect` async, a diferencia del guard viejo de Presupuesto (patrón A, `AsyncStorage`): el valor
 * ya está disponible en la prop, porque vive DENTRO del mensaje persistido (patrón B, mismo mecanismo
 * que `hitlRespondido`/`conexionDescartada`). `onResolver` persiste la transición vía
 * `useChat().marcarCardResuelta`.
 */

type Estado = 'editando' | 'guardado' | 'descartado' | 'en_duda';

export interface TarjetaGastoPropuestoProps {
  propuesta: GastoPropuesto;
  /** GUARDM parte 2 — `mensaje.gastoResuelto`. Ausente = sigue en `'editando'`. */
  resuelto?: ChatMessage['gastoResuelto'];
  /** Persiste la resolución en el mensaje (atada a `mensaje.id` por `ListaMensajes.tsx`). Opcional:
   * los tests que no verifican persistencia lo omiten sin romper nada. */
  onResolver?: (patch: NonNullable<ChatMessage['gastoResuelto']>) => void;
  /**
   * El `id` del mensaje, sólo para la `idemKey` de `FormularioGasto` (IDEM-gasto/BL-V33) — el guard
   * cross-remount de ESTA card no lo necesita (vive en `resuelto`/`onResolver`, patrón B, arriba).
   * Opcional por lo mismo que en `TarjetaPresupuestoPropuesto`: los tests que no ejercitan
   * idempotencia lo omiten sin romper nada.
   */
  mensajeId?: string;
  /** Guardado sin confirmar, guardado en el mensaje. */
  altaSinConfirmar?: boolean;
  onAltaSinConfirmar?: (sinConfirmar: boolean) => void;
  idClave?: string;
  testID?: string;
}

export function TarjetaGastoPropuesto({
  propuesta,
  resuelto,
  onResolver,
  mensajeId,
  altaSinConfirmar,
  onAltaSinConfirmar,
  idClave,
  testID = 'gasto-propuesto',
}: TarjetaGastoPropuestoProps) {
  const [estado, setEstado] = useState<Estado>(resuelto?.estado ?? 'editando');
  const [guardado, setGuardado] = useState<string | null>(resuelto?.estado === 'guardado' ? resuelto.monto : null);

  if (estado === 'guardado') {
    return (
      <TarjetaPropuestaTerminal
        testID={`${testID}-guardado`}
        tono="exito"
        texto={`Gasto anotado${guardado != null ? `: ${formatearImporte(guardado)}` : ''}`}
      />
    );
  }

  if (estado === 'en_duda') {
    return (
      <TarjetaPropuestaTerminal testID={`${testID}-en-duda`} tono="tenue" texto="No sabemos si se guardó: mirá en Gastos." />
    );
  }

  if (estado === 'descartado') {
    return <TarjetaPropuestaTerminal testID={`${testID}-descartado`} tono="tenue" texto="No lo anotamos." />;
  }

  return (
    <TarjetaPropuestaShell
      testID={testID}
      // Martin 14/11: la card es un RESUMEN (ver `FormularioGasto.resumido`). El título nombra el registro y el
      // aviso es el contrato de siempre, textual: nada se guardó todavía.
      // Sin la cita de lo dictado: el mensaje del emprendedor está en la burbuja de arriba y, además, se repetía
      // una tercera vez en «Detalle».
      titulo="Nuevo gasto"
      aviso="Todavía no se guardó nada."
    >
      <FormularioGasto
        origen={propuesta.origen}
        // Mapeo compartido con el dictado desde la función (`voz/inicialesDePropuesta`): una sola
        // definición de cómo una propuesta se vuelve valores iniciales.
        iniciales={inicialesDeGasto(propuesta)}
        onCreado={(g) => {
          setGuardado(g.monto);
          setEstado('guardado');
          onResolver?.({ estado: 'guardado', monto: g.monto });
        }}
        onCancelar={() => {
          setEstado('descartado');
          onResolver?.({ estado: 'descartado' });
        }}
        mensajeId={mensajeId}
        altaSinConfirmar={altaSinConfirmar}
        onAltaSinConfirmar={onAltaSinConfirmar}
        onEnDuda={() => {
          setEstado('en_duda');
          onResolver?.({ estado: 'en_duda' });
        }}
        idClave={idClave}
        resumido
        testID={`${testID}-formulario`}
      />
    </TarjetaPropuestaShell>
  );
}
