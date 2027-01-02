import { useSinGuardar } from '../../navegacion/useSinGuardar';

/** Lo que la pantalla le presta a un paso del armado para atender «atrás». */
export interface SalidaPaso {
  /** Ya se cargó algo en esta visita (un paso guardado o un dictado). */
  cargado: boolean;
  /** No se sabe si la confirmación entró: no se agrega ninguna salida, salvo la vuelta al resumen. */
  enDuda: boolean;
  /** Hasta cuándo el servidor guarda esta factura; `null` = no lo dice o no vence. */
  vence?: string | null;
  /** A dónde lleva «atrás»: el listado, o el presupuesto o el chat que trajo la factura. */
  alSalir: () => void;
}

/** `alResumen` sólo al editar desde el resumen: ahí «atrás» vuelve a él y cuenta sólo lo del paso. */
export function useSalidaDelPaso(
  salida: SalidaPaso | undefined,
  { cambios, ocupado, alResumen }: { cambios: boolean; ocupado: boolean; alResumen?: () => void },
) {
  useSinGuardar({
    sucio: cambios || (alResumen == null && salida?.cargado === true),
    // Editando sin cambios, «atrás» vuelve al resumen sin preguntar, pero dejar la pantalla sí.
    sucioAlSalir: salida?.cargado,
    quedaHasta: !cambios && salida?.vence ? salida.vence : undefined,
    ocupado,
    alCerrar: alResumen ?? salida?.alSalir ?? (() => {}),
    activo: salida != null && (alResumen != null || !salida.enDuda),
  });
}
