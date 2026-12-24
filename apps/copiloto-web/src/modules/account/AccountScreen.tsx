import { useRef, useState } from 'react';

import { descripcionLegal, LEGAL_VERSION, ofrecerAceptarLegal } from '@copiloto/core';

import { api, ApiError, type FuncionSoporte } from '../../lib/api';
import { Button, PresenceOrb, Surface } from '../../design-system';
import { useSession } from '../../auth/useSession';
import { LegalScreen, type LegalKind } from '../../auth/LegalScreen';
import { CambiarCredenciales } from './CambiarCredenciales';
import { MisDatos } from '../misDatos/MisDatos';
import './account.css';

/** Lo aceptado desde que se cargó la página, por cuenta: Mi cuenta se desmonta al cambiar de pestaña
 *  y `/me` no se vuelve a pedir. Al recargar la página manda `/me`. */
const aceptadasEnEstaCarga = new Map<string, string>();

/** `email` sale de `/me` (`apps/copiloto/web.py:625-636`) — mismo claim ya validado por
 * `require_tenant`, no una segunda fuente. `null`/ausente = login sin claim de email (teléfono,
 * anónimo, o `require_claims` apagado): se dice, no se inventa un placeholder que parezca real
 * (M-WEB módulo 13, confirmado contra el código del backend, no asumido). */
function accountLabel(me: { cliente_id?: string; email?: string | null } | undefined): string {
  if (me?.email) return me.email;
  if (!me?.cliente_id) return 'Tu cuenta';
  return 'Tu cuenta no tiene un email asociado.';
}

function initial(clienteId: string | undefined): string {
  return (clienteId?.trim()?.[0] ?? '?').toUpperCase();
}

/** Chevron de fila (verbatim
 * diseño `Copiloto App.dc.html:425` etc. — `path d="M9 6l6 6-6 6"`). Color por defecto `--label`,
 * override a `--danger-fg` en la fila de "Cerrar sesión" (diseño línea 444). */
function ChevronIcon({ color = 'var(--label)' }: { color?: string }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M9 6l6 6-6 6" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * Módulo Cuenta (Task 21, EXTRACT §2.9/§3.4) — perfil + card de durabilidad + preferencias +
 * logout. Reemplaza el placeholder de Task 9.
 *
 * Header a 2 bloques (diseño `Copiloto App.dc.html:409-418` / `Copiloto Web.dc.html:330-337`,
 * mobile y desktop coinciden en estructura): H1 "Cuenta" solo arriba, fila identidad
 * (avatar+nombre+email) debajo — NO una sola fila horizontal con el H1 al lado del avatar.
 *
 * 🔴 **Fusión con `PantallaCuenta` de mobile (M-WEB módulo 13, 2026-08-04, decisión de
 * planificación).** Mobile tenía una sola pantalla de cuenta; acá también, por "espejo total" —
 * no dos superficies separadas. Lo que sumó esta fusión: email REAL (antes derivado de
 * `cliente_id`), la fila "No molestar" (inerte, misma razón que mobile: es un ajuste GLOBAL del
 * sistema operativo, requiere restaurador ante crash, se implementa en otra tarea) y la
 * confirmación antes de cerrar sesión. La card de durabilidad se queda — es unión, no reemplazo.
 *
 * 🔴 **SM-D4 (2026-10-14, issue 1019): retiradas las filas «Idioma», «Notificaciones» (toggle) y
 * «Privacidad del historial».** Ninguna tenía sustrato — «Idioma» era un valor estático con
 * chevron, «Notificaciones» un `useState` local que no escribía nada, «Privacidad del historial»
 * una fila sin destino — y mobile (`PantallaCuenta`) nunca las tuvo. Una fila que promete una
 * preferencia que no se guarda es peor que su ausencia. Si el backend suma la preferencia real,
 * vuelve la fila CON su endpoint, no antes.
 *
 * 🔴 **El selector de tema SALIÓ de acá (2026-08-06, pedido directo del operador).** Vivía en una
 * sección propia ("Elegí el tema") duplicando el selector del Rail de escritorio -- ahí quedaba
 * oculto por CSS (`desktop.css`), así que en escritorio "Apariencia" (que navegaba a este mismo
 * componente) no mostraba ningún control de apariencia. Movido a
 * `modules/ajustes/PantallaApariencia.tsx`, con sub-vista propia.
 */
export interface AccountScreenProps {
  /** SOP5 — navega al chat de soporte, que vive como `TabKey` fuera de `TABS` (mismo mecanismo que
   * `AjustesScreen.onNavegarTab`: unión angosta, no el `TabKey` completo del shell, para no atar
   * este módulo al registro entero). `funcion` fija cuál de las DOS conversaciones se abre — el
   * shell la recuerda en su propio estado, ver `AppShell.tsx`/`DesktopShell.tsx`. Opcional para no
   * romper usos/tests que aún no lo pasan. */
  onNavegarTab?: (tab: 'soporte', funcion: FuncionSoporte) => void;
}

export function AccountScreen({ onNavegarTab }: AccountScreenProps = {}) {
  const { me, logout } = useSession();
  const [confirmandoSalida, setConfirmandoSalida] = useState(false);
  const [legalAbierto, setLegalAbierto] = useState<LegalKind | null>(null);
  const [aceptando, setAceptando] = useState(false);
  const [errorAceptar, setErrorAceptar] = useState<string | null>(null);
  // Corta el segundo toque del mismo instante, antes de que el botón llegue a deshabilitarse.
  const pedidoEnCurso = useRef(false);

  const aceptada = me ? aceptadasEnEstaCarga.get(me.cliente_id) : undefined;
  const meLegal =
    me && aceptada !== undefined
      ? {
          ...me,
          legal_aceptado: true,
          legal_version_aceptada: aceptada,
        }
      : me;

  async function aceptar() {
    if (!me || pedidoEnCurso.current) return;
    pedidoEnCurso.current = true;
    setAceptando(true);
    setErrorAceptar(null);
    try {
      const r = await api.aceptarLegal(LEGAL_VERSION);
      aceptadasEnEstaCarga.set(me.cliente_id, r.version);
    } catch (err) {
      // 409 = el texto que se leyó quedó viejo (el servidor cambió de versión): no es un error de red.
      setErrorAceptar(
        err instanceof ApiError && err.status === 409
          ? 'Los términos cambiaron mientras los leías. Recargá la página para ver la versión nueva.'
          : 'No pudimos registrar tu aceptación. Probá de nuevo en un rato.',
      );
    } finally {
      pedidoEnCurso.current = false;
      setAceptando(false);
    }
  }

  if (legalAbierto) {
    return <LegalScreen kind={legalAbierto} onVolver={() => setLegalAbierto(null)} />;
  }

  return (
    <div className="account-screen" data-testid="account-screen">
      <header className="account-screen__header">
        <h1 className="account-screen__title">Cuenta</h1>
        <div className="account-screen__identity">
          <span className="account-screen__avatar" aria-hidden="true">
            {initial(me?.cliente_id)}
          </span>
          <p className="account-screen__name" data-testid="account-email">
            {accountLabel(me)}
          </p>
        </div>
      </header>

      <div className="account-screen__list">
        {/* DEC-8: sin fila «Plan» — no hay sustrato de planes en beta (ver AccountScreen.test). */}
        {/* "No molestar" muta un ajuste GLOBAL del sistema operativo -- necesita un restaurador
            ante crash (si el copiloto lo prende y la app se cae antes de apagarlo, el teléfono
            queda en silencio sin que nadie lo haya decidido). Eso es MAYOR y se resuelve en otra
            tarea; sin `onClick` a propósito, mismo criterio que mobile (`PantallaCuenta.tsx`). */}
        <div className="account-screen__row" data-testid="account-no-molestar">
          <div className="account-screen__row-texts">
            <span className="account-screen__row-label">No molestar</span>
            <span className="account-screen__row-desc">
              Para silenciarme tengo que tocar una configuración de tu teléfono. Todavía no lo hago
              solo.
            </span>
          </div>
        </div>
      </div>

      {/* BL-O6 (LEGALVERMICUENTA): la versión que aceptó el tenant, los textos y, si falta aceptar la
          vigente, el botón para hacerlo. Es una oferta: no bloquea nada. */}
      <div className="account-screen__list">
        <div className="account-screen__row" data-testid="account-legal-estado">
          <div className="account-screen__row-texts">
            <span className="account-screen__row-label">Términos y privacidad</span>
            <span className="account-screen__row-desc">{descripcionLegal(meLegal)}</span>
          </div>
        </div>
        <button
          type="button"
          className="account-screen__row"
          data-testid="account-legal-tos"
          onClick={() => setLegalAbierto('tos')}
        >
          <span className="account-screen__row-label">Términos y condiciones</span>
          <ChevronIcon />
        </button>
        <button
          type="button"
          className="account-screen__row"
          data-testid="account-legal-privacidad"
          onClick={() => setLegalAbierto('privacidad')}
        >
          <span className="account-screen__row-label">Política de privacidad</span>
          <ChevronIcon />
        </button>
      </div>

      {/* Fuera de la tarjeta, como en la app: adentro el aviso quedaba recortado. */}
      {ofrecerAceptarLegal(meLegal) && (
        <Button onClick={() => void aceptar()} disabled={aceptando}>
          {aceptando ? 'Registrando…' : `Aceptar la versión vigente (${LEGAL_VERSION})`}
        </Button>
      )}
      {errorAceptar !== null && (
        <p role="alert" style={{ color: 'var(--danger-fg)', fontSize: 12, margin: 0 }}>
          {errorAceptar}
        </p>
      )}

      <CambiarCredenciales cuentaGoogle={me?.cuenta_google === true} />

      <div className="account-screen__list">
        {/* SOP5 — `<button>`, no `<div>`: el rail ya aprendió esa lección (PR 299, "bloque de
            usuario MUERTO"). `onNavegarTab` es opcional para no romper contextos sin shell (tests,
            o un futuro consumidor que no navegue tabs); sin él la fila queda visible pero inerte,
            nunca oculta — visibilidad y funcionamiento son cosas distintas. DOS filas, no una: cada
            conversación pertenece a una `funcion` fija (ver `useChatSoporte`), así que la elección
            pasa ACÁ, antes de abrir el chat, no con un selector adentro — mismo criterio que mobile
            (`PantallaCuenta.tsx`, 2026-08-10). */}
        <button
          type="button"
          className="account-screen__row"
          data-testid="account-soporte-tecnico"
          onClick={() => onNavegarTab?.('soporte', 'soporte_tecnico')}
        >
          <span className="account-screen__row-label">Soporte técnico</span>
          <ChevronIcon />
        </button>
        <button
          type="button"
          className="account-screen__row"
          data-testid="account-como-uso-la-app"
          onClick={() => onNavegarTab?.('soporte', 'como_uso_la_app')}
        >
          <span className="account-screen__row-label">Cómo uso la app</span>
          <ChevronIcon />
        </button>
      </div>

      <MisDatos />

      {/* `BL-J11` — Cerrar sesión en su propio grupo, no como fila más del tile de arriba (igual
          criterio que mobile `PantallaCuenta.tsx` `FilaBotones`: separado por estructura, no sólo
          por color). Mismo `account-screen__list` para no inventar un tile nuevo. */}
      <div className="account-screen__list" data-testid="account-screen-salir-grupo">
        {!confirmandoSalida ? (
          <button
            type="button"
            className="account-screen__row"
            data-testid="account-cerrar-sesion"
            onClick={() => setConfirmandoSalida(true)}
          >
            <span className="account-screen__row-label account-screen__row-label--danger">
              Cerrar sesión
            </span>
            <ChevronIcon color="var(--danger-fg)" />
          </button>
        ) : (
          <div className="account-screen__confirmar-salida" data-testid="account-confirmar-salida">
            <p>
              Vas a tener que volver a entrar con tu usuario y contraseña. Tus datos y tus facturas
              no se borran.
            </p>
            <div className="account-screen__confirmar-salida-botones">
              <Button
                variant="danger"
                onClick={logout}
                data-testid="account-cerrar-sesion-si"
              >
                Sí, cerrar sesión
              </Button>
              <Button
                variant="ghost"
                onClick={() => setConfirmandoSalida(false)}
                data-testid="account-cerrar-sesion-no"
              >
                No
              </Button>
            </div>
          </div>
        )}
      </div>

      <Surface
        variant="bubble"
        blur
        className="account-screen__durability"
        data-testid="account-durability-card"
      >
        <PresenceOrb size={14} />
        <div className="account-screen__durability-text">
          <p className="account-screen__durability-title">Tu copiloto sigue activo</p>
          <p className="account-screen__durability-copy">
            Aunque cierres la app, nada se pierde. Retomá donde quedaron.
          </p>
        </div>
      </Surface>
    </div>
  );
}
