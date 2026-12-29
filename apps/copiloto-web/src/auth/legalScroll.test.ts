import { describe, expect, it } from 'vitest';

import loginCss from './login.css?raw';

/**
 * Guard de TEXTO, no de layout: jsdom no mide. El shell recorta (`overflow: hidden`), así que sin
 * esta regla los textos legales abiertos desde Mi cuenta quedan en la primera pantalla.
 */
const sinComentarios = loginCss.replace(/\/\*[\s\S]*?\*\//g, '');

function declaraciones(selector: string): string {
  return [...sinComentarios.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter(([, selectores]) => selectores.split(',').some((s) => s.trim() === selector))
    .map(([, , cuerpo]) => cuerpo)
    .join('\n');
}

describe('textos legales dentro del shell: se pueden bajar hasta el final', () => {
  it.each(['.app-shell__content .login-screen', '.desktop-shell__content .login-screen'])(
    '`%s` declara overflow-y: auto',
    (selector) => {
      expect(declaraciones(selector)).toMatch(/overflow-y:\s*auto/);
    },
  );
});
