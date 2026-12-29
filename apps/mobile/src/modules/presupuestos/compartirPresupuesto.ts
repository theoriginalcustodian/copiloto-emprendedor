import { Alert, Share } from 'react-native';

import { textoPresupuesto, type Presupuesto } from '@copiloto/core';

/**
 * Abre la hoja de compartir del teléfono (WhatsApp, mail, copiar…) con el presupuesto como texto, haya o no
 * documento de Google: ver `textoPresupuesto`. Odobi no manda por WhatsApp ni necesita el teléfono del
 * cliente: el contacto lo resuelve el celular — mismo criterio que «Compartilo por WhatsApp» del link de cobro.
 */
export async function compartirPresupuesto(p: Presupuesto): Promise<boolean> {
  try {
    await Share.share({ message: textoPresupuesto(p) });
    return true;
  } catch {
    Alert.alert('No se pudo compartir el presupuesto', 'Probá de nuevo en un momento.');
    return false;
  }
}
