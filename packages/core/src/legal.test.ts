import { describe, expect, it } from 'vitest';

import { PRIVACIDAD_PARRAFOS, TOS_PARRAFOS } from './legal';

function cuerpo(numero: string, parrafos = PRIVACIDAD_PARRAFOS): string {
  const parrafo = parrafos.find((p) => p.titulo.startsWith(`${numero}. `));
  if (!parrafo) throw new Error(`No existe el §${numero}`);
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

describe('proveedores de IA y borrado de la cuenta (E1.57)', () => {
  it('(a) Términos §5 dice qué hace cada proveedor', () => {
    const texto = cuerpo('5', TOS_PARRAFOS);
    expect(texto).toContain(
      'OpenAI (la conversación, la lectura de las fotos que mandás y la memoria del asistente), Groq (puede procesar una parte de la conversación y transcribir tu voz) y OpenRouter (puede transcribir tu voz).',
    );
    expect(texto).not.toContain('OpenRouter (la conversación)');
  });

  it('(b) Privacidad §3 dice qué se comparte y con quién', () => {
    const texto = cuerpo('3');
    expect(texto).toContain(
      'que procesan tus mensajes y los datos de tu negocio y de tus cuentas conectadas que hagan falta para responderte (OpenAI para el chat, las fotos de comprobantes y la memoria del asistente; Groq, que puede procesar una parte del chat y transcribir tu voz; y OpenRouter, que puede transcribir tu voz a través de otros proveedores), y con Google',
    );
    expect(texto).toContain('es infraestructura propia, pero para armarla se usan modelos de OpenAI.');
    expect(texto).not.toContain('OpenRouter para el chat');
    expect(texto).not.toContain('no es un tercero externo');
  });

  it('(c) Términos §13 dice que también se borra desde Mi cuenta', () => {
    expect(cuerpo('13', TOS_PARRAFOS)).toContain(
      'desde el correo con el que te registraste, o desde Mi cuenta. Eliminamos',
    );
  });
});

describe('quién presta el servicio (E1.138)', () => {
  it('Términos §1 dice «[a completar]», una sola vez en los dos textos', () => {
    expect(cuerpo('1', TOS_PARRAFOS)).toContain('Odobi es un servicio de [a completar], con domicilio en Rosario');
    const todo = [...TOS_PARRAFOS, ...PRIVACIDAD_PARRAFOS].map((p) => p.cuerpo).join(' ');
    expect(todo.match(/\[a completar\]/g)).toHaveLength(1);
  });
});
