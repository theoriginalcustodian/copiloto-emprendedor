import { useRef, useState, type FormEvent } from 'react';

import { LEGAL_VERSION } from '@copiloto/core';

import { Button, PresenceOrb, Surface } from '../design-system';
import './login.css';
import { api, ApiError } from '../lib/api';
import { LegalScreen, type LegalKind } from './LegalScreen';
import { useSession } from './useSession';

/**
 * BETA-4b (M6 onboarding mínimo, `contrato_planificacion-a-todos_SPRINT-beta-el-mapa.md`): alta
 * self-service — mismo look del login (`login.css` reusado, cero CSS nuevo). `POST /auth/signup`
 * (admin-mediado hoy, spec §5.1) crea user+tenant pero NO devuelve tokens (`SignupResponse`) — este
 * componente encadena `useSession().login(email, password)` con las MISMAS credenciales para
 * loguear, reusando toda la máquina de estado de sesión existente (token, `/me`, 'authed'/
 * 'no-habilitada') en vez de reimplementarla acá.
 *
 * Alcanzable desde el login y desde el reveal de primer arranque (SM-C2, 2026-10-15), y también
 * por `?signup=1` para un link que se comparte.
 *
 * ⚠️ Acá decía «Reachable hoy SOLO por ruta directa […] este formulario NO manda invite-token, así
 * que contra el backend real toda alta por email termina rechazada». **El formulario sigue sin
 * mandar invite-token y eso ya es correcto:** `f3b60672` (PR 1206, 2026-10-14) retiró ese gate de
 * `POST /auth/signup` («Sin gate: alta self-service», `web.py:1399`). No hay campo que agregar —
 * lo que faltaba era la puerta, no el token.
 */

type FormState =
  | 'idle'
  | 'enviando'
  | 'error-red'
  | 'error-login-tras-signup'
  | 'error-legal-desactualizada'
  | 'error-legal';

export interface SignupScreenProps {
  /** Vuelve a `LoginScreen` — no hay router, el toggle vive en el padre (`App.tsx`). */
  onVolverALogin: () => void;
  /** Se dispara tras un signup+login exitosos, ANTES de que `useSession` pase a 'authed' —
   * `App.tsx` lo usa para marcar "recién firmado" y aterrizar en Conexiones, no en Chat. */
  onSignupExitoso: () => void;
}

export function SignupScreen({ onVolverALogin, onSignupExitoso }: SignupScreenProps) {
  const { login } = useSession();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [formState, setFormState] = useState<FormState>('idle');
  // BETA-2.a: swap de pantalla completa (mismo patrón que Login<->Signup en `App.tsx`) — sin
  // router, "abrir" ToS/Privacidad es reemplazar el form por `LegalScreen` y volver reconstruye el
  // mismo estado (email/password NO se pierden, siguen en el `useState` de este componente).
  const [legalAbierto, setLegalAbierto] = useState<LegalKind | null>(null);
  // 409 de `/me/legal/aceptar`: `errores_web.conflicto()` manda la versión vigente en
  // `extra.vigente` (ver `pedido_..._BL-O6-parte-A-el-409-cambio-de-shape...md`) — sin esto el
  // aviso sólo podía decir "recargá", no CUÁL versión hay que aceptar.
  const [vigenteNueva, setVigenteNueva] = useState<string | null>(null);
  // Correo del alta que el servidor respondió como cuenta nueva. Lo dice una sola vez: si el ingreso se
  // corta, el reintento tiene que seguir sabiéndolo. Sólo en memoria.
  const mailRecienCreado = useRef<string | null>(null);

  const disabled = formState === 'enviando';

  if (legalAbierto) {
    return <LegalScreen kind={legalAbierto} onVolver={() => setLegalAbierto(null)} />;
  }

  /**
   * BL-O6 parte B: registra la aceptación **después** de loguear (necesita Bearer — `require_tenant`
   * en el server). El alta NO se completa si esto falla — un alta sin aceptación registrada es
   * justamente lo que este contrato existe para evitar (`contrato_..._BL-O6-parte-B...md` §2).
   */
  async function aceptarLegalOFallar(): Promise<boolean> {
    try {
      await api.aceptarLegal(LEGAL_VERSION);
      return true;
    } catch (err) {
      // 409 = el bundle que sirvió este form quedó viejo (la versión vigente en el server cambió
      // entre el render y el submit) — no es un error de red, es "recargá la página".
      const es409 = err instanceof ApiError && err.status === 409;
      if (es409) {
        const vigente = err.extra?.vigente;
        setVigenteNueva(typeof vigente === 'string' ? vigente : null);
      }
      setFormState(es409 ? 'error-legal-desactualizada' : 'error-legal');
      return false;
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormState('enviando');
    try {
      const alta = await api.signup(email, password);
      if (alta?.cuenta_nueva === true) mailRecienCreado.current = email;
    } catch {
      // 422 con email no-hallable (caso raro, ver onboarding.py) u otro error de red/servidor —
      // ambos son indistinguibles de "no pudimos crear tu cuenta" para el usuario.
      setFormState('error-red');
      return;
    }

    const esNueva = mailRecienCreado.current === email;
    const result = await login(email, password);
    if (!result.ok) {
      // El signup fue idempotente (email ya existía) pero la password no matchea la cuenta
      // ORIGINAL — `admin_create_user` no verifica password en el camino de "ya existe", así que
      // esto NO es un error de red: es "esa cuenta ya es de otra persona/sesión anterior".
      // Salvo que la cuenta la acabe de crear este formulario: ahí falló la conexión y se reintenta.
      setFormState(esNueva ? 'error-red' : 'error-login-tras-signup');
      return;
    }

    // Cuenta que ya existía: es un ingreso común, no acepta nada ni se trata como recién firmada.
    if (!esNueva) return;
    if (!(await aceptarLegalOFallar())) return;
    onSignupExitoso();
  }

  /** Ya hay sesión (login ya salió bien) — reintentar sólo pide el POST de aceptación de nuevo,
   *  no todo el signup (reenviar el form chocaría con "el email ya existe"). */
  async function reintentarAceptarLegal() {
    setFormState('enviando');
    if (!(await aceptarLegalOFallar())) return;
    onSignupExitoso();
  }

  return (
    <div className="app-frame login-screen" data-testid="signup-screen">
      <div className="login-screen__inner">
        <div className="login-screen__brand">
          <div className="login-screen__brand-row">
            <PresenceOrb size={26} />
            <span className="login-screen__brand-title">Odobi</span>
          </div>
          <p className="login-screen__tagline">creá tu cuenta</p>
        </div>

        <Surface variant="card" blur className="login-screen__card">
          <form onSubmit={handleSubmit} noValidate>
            <div className="login-screen__field">
              <label htmlFor="signup-email" className="login-screen__label">
                Email
              </label>
              <input
                id="signup-email"
                name="email"
                type="email"
                autoComplete="email"
                required
                disabled={disabled}
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                className="login-screen__input"
              />
            </div>

            <div className="login-screen__field">
              <label htmlFor="signup-password" className="login-screen__label">
                Contraseña
              </label>
              <input
                id="signup-password"
                name="password"
                type="password"
                autoComplete="new-password"
                required
                minLength={8}
                disabled={disabled}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className="login-screen__input"
              />
            </div>

            <Button type="submit" disabled={disabled} className="login-screen__submit">
              {formState === 'enviando' ? 'Creando cuenta…' : 'Crear cuenta'}
            </Button>
          </form>

          <p className="login-screen__link-row" style={{ marginTop: 12 }}>
            Al crear tu cuenta aceptás los{' '}
            <button
              type="button"
              className="login-screen__link-hint"
              onClick={() => setLegalAbierto('tos')}
            >
              Términos y Condiciones
            </button>{' '}
            y la{' '}
            <button
              type="button"
              className="login-screen__link-hint"
              onClick={() => setLegalAbierto('privacidad')}
            >
              Política de Privacidad
            </button>
            .
          </p>

          {formState === 'error-login-tras-signup' && (
            <p role="alert" className="login-screen__alert login-screen__alert--warning">
              Ya existe una cuenta con ese email. Si es tuya, iniciá sesión con tu contraseña.
            </p>
          )}
          {formState === 'error-red' && (
            <p role="alert" className="login-screen__alert login-screen__alert--danger">
              No pudimos crear tu cuenta. Probá de nuevo en un toque.
            </p>
          )}
          {formState === 'error-legal-desactualizada' && (
            <p role="alert" className="login-screen__alert login-screen__alert--warning">
              Se actualizó el texto legal mientras completabas el formulario
              {vigenteNueva ? ` (versión vigente: ${vigenteNueva})` : ''}. Recargá la página para
              verla y volvé a intentar.
            </p>
          )}
          {formState === 'error-legal' && (
            <>
              <p role="alert" className="login-screen__alert login-screen__alert--danger">
                Tu cuenta se creó, pero no pudimos registrar la aceptación. Probá de nuevo.
              </p>
              <Button
                type="button"
                onClick={reintentarAceptarLegal}
                className="login-screen__submit"
                style={{ marginTop: 8 }}
              >
                Reintentar
              </Button>
            </>
          )}
        </Surface>

        <div className="login-screen__links">
          <p className="login-screen__link-row">
            ¿Ya tenés cuenta?{' '}
            <button type="button" className="login-screen__link-hint" onClick={onVolverALogin}>
              Iniciá sesión.
            </button>
          </p>
        </div>
      </div>
    </div>
  );
}
