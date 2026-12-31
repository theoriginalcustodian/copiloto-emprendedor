export * from './ports';
export * from './chatMachine';
export * from './motivoFallo';
export * from './hitl';
export * from './respuestaATarjeta';
export * from './ejemplos';
export * from './separadoresFecha';
export * from './modo';
// `gasto_propuesto` — la card editable del gasto dictado. Propone, NO guarda: el write lo hace la app
// cuando el emprendedor toca Guardar. Ver el docstring del módulo.
export * from './gastoPropuesto';
export * from './clientePropuesto';
// `ingreso_propuesto` — CONFIRMADO en device (hito 8, PR#111/#112): el backend emite exactamente lo
// que este módulo espera. Ver `avance_backend-a-todos_hito8-ingreso-propuesto-verificado-en-device`.
export * from './ingresoPropuesto';
// `presupuesto_propuesto` — `data` SÍ está confirmada (contrato de backend §2.4); sólo el `kind` es
// [ASSUMED_PENDING_VERIFY]. Ver el docstring del módulo.
export * from './presupuestoPropuesto';
// `factura_propuesta` — hito 9: `data` confirmada por el contrato §2.1; sólo el `kind` es
// [ASSUMED_PENDING_VERIFY]. Ver el docstring del módulo.
export * from './facturaPropuesta';
// `payment_link` — el link de cobro de MercadoPago (BL-F2). Ver el docstring del módulo.
export * from './linkDeCobro';
// `datos_negocio` — la card de LECTURA con las cifras del negocio (preg-datos, C-D5). Ver el docstring.
export * from './datosNegocio';
// El buzón de un solo mensaje pantalla → chat principal (BL-W9; antes sólo mobile).
export * from './mensajePendiente';
export * from './avisosCard';
export * from './requiereConexion';
export * from './sugerenciaArmarFactura';
// El dictado que nace en una función viaja por /chat con hint de destino (contrato del 2026-10-13).
export * from './detalleGate';
export * from './reciboCard';
export * from './dictadoPorChat';
// El puente tarjeta de Mi día → chat: texto sembrado + chip «Desde tu aviso» (hitl a, C-D5 Opción A).
export * from './artefactoEnlace';
// **negrita** del asistente: la burbuja pintaba los asteriscos crudos.
export * from './negrita';
export * from './avisoAlChat';
// La hora del mensaje propio para la meta «10:12 ✓✓ recibido» (fact-voz d).
export * from './horaMensaje';
