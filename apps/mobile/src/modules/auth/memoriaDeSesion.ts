import { fijarSessionIdActividad, tomarPendiente } from '@copiloto/core';

import { tomarAvisoParaElChat } from '../../navegacion/avisoParaElChat';
import { tomarTutorialPendiente } from '../../shell/tutorialPendiente';

/**
 * Vacía las marcas de una sesión que viven en variables de módulo, o sea que sobreviven a la pantalla.
 * Una marca nueva de ese tipo se suma acá.
 */
export function olvidarMemoriaDeSesion(): void {
  tomarPendiente();
  tomarAvisoParaElChat();
  tomarTutorialPendiente();
  fijarSessionIdActividad(null);
}
