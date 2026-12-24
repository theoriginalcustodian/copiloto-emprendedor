/**
 * `/cuenta/*` — los derechos del usuario sobre sus datos (SEC-D8): exportarlos y borrar la cuenta.
 *
 * La identidad sale siempre de la sesión: ningún pedido lleva `cliente_id`. El borrado es asíncrono en
 * el servidor (202) y después de arrancado la cuenta responde 403 a todo.
 */
import { apiClient } from './client';
import { ApiError, ForbiddenError } from './errors';

export const CONFIRMACION_BORRAR_CUENTA = 'BORRAR MI CUENTA';
export const NOMBRE_ARCHIVO_DATOS = 'odobi-mis-datos.json';

export interface DatosDeCuenta {
  cliente_id: string;
  tablas: Record<string, unknown[]>;
  excluidas: string[];
}

export function exportarCuenta(): Promise<DatosDeCuenta> {
  return apiClient.get<DatosDeCuenta>('/cuenta/exportar');
}

export function borrarCuenta(confirmar: string): Promise<{ estado: string }> {
  return apiClient.del<{ estado: string }>('/cuenta', { body: { confirmar } });
}

/**
 * Qué se le puede afirmar a la persona cuando el borrado no dio 202. Sólo un 503 o un 422 prueban que
 * no arrancó; con un corte de red, un timeout o cualquier otra cosa no se sabe si el pedido llegó.
 */
export type MotivoFalloBorrado = 'inactiva' | 'sin_servicio' | 'sin_confirmar';

export function motivoFalloBorrado(error: unknown): MotivoFalloBorrado {
  if (error instanceof ForbiddenError) return 'inactiva';
  if (error instanceof ApiError && (error.status === 503 || error.status === 422)) return 'sin_servicio';
  return 'sin_confirmar';
}

export const TEXTOS_MIS_DATOS = {
  rotulo: 'Mis datos',
  exportar: 'Descargar mis datos',
  exportando: 'Preparando…',
  borrar: 'Borrar mi cuenta',
  panelQueSeBorra:
    'Se borra lo que cargaste: clientes, presupuestos, gastos, ingresos y conversaciones. También se desconectan tus apps. No se puede deshacer.',
  panelQueQueda:
    'Las facturas que ya emitiste siguen existiendo en ARCA. Conservamos el registro de esos comprobantes y los registros internos de uso.',
  campo: `Escribí ${CONFIRMACION_BORRAR_CUENTA} para confirmar`,
  confirmar: 'Borrar definitivamente',
  borrando: 'Borrando…',
  cancelar: 'Cancelar',
  borrada: 'Recibimos el pedido. Tu cuenta se está borrando.',
  salir: 'Salir',
  errorExportar: 'No pudimos preparar tus datos. Probá de nuevo en un rato.',
  sinModulo: 'Actualizá la app para poder descargar tus datos.',
  sinServicio: 'No pudimos iniciar el borrado. Tu cuenta sigue como estaba.',
  sinConfirmar: 'No pudimos confirmar si el pedido llegó. Volvé a intentarlo.',
  inactiva: 'Tu cuenta ya no está activa. Si recién pediste borrarla, el borrado está en curso.',
} as const;
