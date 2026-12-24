import { describe, expect, it } from 'vitest';

import type { MeResponse } from './api/types';
import { leerIdentidad, serializarIdentidad } from './identidadGuardada';

const me: MeResponse = {
  cliente_id: 'cli-1',
  email: 'alguien@copiloto.test',
  es_admin: false,
  mp_connected: false,
  composio_connected: [],
  legal_aceptado: true,
  legal_version_aceptada: 'v1',
  onboarding_completado: false,
};

describe('identidad guardada', () => {
  it('(h) ida y vuelta devuelve lo mismo sin onboarding_completado', () => {
    const { onboarding_completado, ...resto } = me;
    expect(onboarding_completado).toBe(false);
    expect(leerIdentidad(serializarIdentidad(me))).toEqual(resto);
    expect(me.onboarding_completado).toBe(false); // no muta la original
  });

  it.each([null, 'x', '{}', '{"cliente_id": 3}', 'null', '[]'])('(h) %s no es una identidad', (crudo) => {
    expect(leerIdentidad(crudo)).toBeNull();
  });
});
