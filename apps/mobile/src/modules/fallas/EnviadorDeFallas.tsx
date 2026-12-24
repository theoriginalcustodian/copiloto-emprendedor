import { useEffect } from 'react';

import { useSession } from '../auth/useSession';
import { enviarPendientes } from './registroDeFallas';

/** Manda las fallas guardadas cuando hay sesión. No dibuja nada. */
export function EnviadorDeFallas(): null {
  const { estado } = useSession();
  useEffect(() => {
    if (estado === 'autenticado') void enviarPendientes();
  }, [estado]);
  return null;
}
