import { describe, expect, it } from 'vitest';

import { PRIVACIDAD_PARRAFOS } from './legal';

function cuerpo(numero: string): string {
  const parrafo = PRIVACIDAD_PARRAFOS.find((p) => p.titulo.startsWith(`${numero}. `));
  if (!parrafo) throw new Error(`Privacidad no tiene §${numero}`);
  return parrafo.cuerpo;
}

/**
 * E1.12 — la política afirma sólo lo que el código hace con la clave fiscal: depósito de un solo uso
 * (`apps/copiloto/afip_credential_store.py`) y AfipSDK como tercero (`apps/copiloto/afip_gateway.py`).
 * Los 15 minutos son `TTL_HANDOFF_SEGUNDOS`.
 */
describe('Política de Privacidad — clave fiscal', () => {
  it('§5 dice que no se guarda, cuánto vive y quién la recibe', () => {
    const texto = cuerpo('5');
    expect(texto).toContain('no se guarda');
    expect(texto).toContain('15 minutos');
    expect(texto).toContain('AfipSDK');
    expect(texto).not.toContain('clave fiscal de ARCA se guardan');
  });

  it('§3 nombra a AfipSDK entre los terceros', () => {
    expect(cuerpo('3')).toContain('AfipSDK');
  });
});
