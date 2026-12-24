import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import {
  aceptarLegal,
  alExpirarSesion,
  ApiError,
  apiReal as api,
  ESPERA_ARRANQUE_MS,
  ForbiddenError,
  LEGAL_VERSION,
  marcarSesionViva,
  MENSAJE_SESION_EXPIRADA,
  MENSAJE_SIN_CONEXION,
  registrarCuenta,
  REINTENTO_SESION_MS,
  UnauthorizedError,
  type MeResponse,
} from '@copiloto/core';

import { almacenIdentidad, almacenTokens } from '../../adapters/almacen';
import { iniciarLoginGoogle } from './oauth';
import {
  SessionContext,
  type LoginResult,
  type SessionStatus,
  type UseSessionResult,
} from './useSession';

/**
 * `failed` = 401, sesión cerrada · `red` = no se pudo confirmar, nada cambió · `vieja` = mientras
 * esperaba se salió o se entró de nuevo, y la respuesta no se aplica.
 */
type ValidateOutcome = 'ok' | 'forbidden' | 'failed' | 'red' | 'vieja';

/** ¿Sigue siendo la sesión para la que se empezó esto? */
type Vigente = () => boolean;

/** Cuánto espera el ingreso al registro de la aceptación antes de seguir sin él. */
export const ESPERA_MAXIMA_ACEPTACION_MS = 4000;

/**
 * Deja registrada la versión de los textos que aceptó una cuenta recién creada. Informa, no bloquea:
 * reintenta una vez si falló la red y nunca rechaza. Si no quedó, «Mi cuenta» la sigue ofreciendo.
 */
async function registrarAceptacion(vigente: Vigente): Promise<void> {
  for (let intento = 0; intento < 2; intento += 1) {
    // Antes de cada intento: la aceptación sólo se registra en la sesión que la dio.
    if (!vigente()) return;
    try {
      await aceptarLegal(LEGAL_VERSION);
      return;
    } catch (err) {
      // 408 es el corte por tiempo del cliente HTTP; el resto de `ApiError` son respuestas del servidor.
      if (err instanceof ApiError && err.status !== 408) return;
    }
  }
}

/** Espera el registro (para que `/me` ya lo refleje), pero un pedido colgado no retiene el ingreso. */
async function registrarAceptacionSinFrenar(vigente: Vigente): Promise<void> {
  let reloj: ReturnType<typeof setTimeout> | undefined;
  const limite = new Promise<void>((resolver) => {
    reloj = setTimeout(resolver, ESPERA_MAXIMA_ACEPTACION_MS);
  });
  await Promise.race([registrarAceptacion(vigente), limite]);
  clearTimeout(reloj);
}

/**
 * Estado de sesión COMPARTIDO — port de `_staging/documed/apps/mobile/src/modules/auth/SessionProvider.tsx`
 * (misma lógica, mismo probe `GET /me`; el contrato `POST /auth/login` / `GET /me` ya está verificado
 * contra el backend vivo de `copilotoemprendedor.duckdns.org`, ver `packages/core/src/api/auth.ts` +
 * `me.ts`). El refresh-on-401 (incl. la rotación de refresh token de GoTrue en CADA uso) ya lo resuelve
 * `apiClient` de forma transparente (`packages/core/src/api/client.ts`) — este provider no lo reimplementa.
 *
 * Única adaptación real vs. la fuente: el token no se puede leer sincrónicamente (`AsyncStorage` es
 * async en RN), así que se resuelve `almacenTokens.leerToken()` explícitamente ANTES de decidir si hace
 * falta llamar a `/me` — el estado arranca en 'verificando' y quien monte el guard de la app (el
 * `_layout.tsx` del parent) no debe renderizar contenido protegido mientras esa resolución está en curso.
 */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [estado, setEstado] = useState<SessionStatus>('verificando');
  const [meData, setMeData] = useState<MeResponse | null>(null);
  const [avisoSesion, setAvisoSesion] = useState<string | undefined>(undefined);
  const [cierreVoluntario, setCierreVoluntario] = useState<{ email: string | null } | undefined>(undefined);
  // BL-X10 (fila 2): `true` sólo cuando el arranque no encuentra NI token NI refresh — nunca hubo
  // sesión en este dispositivo. Gemelo exacto de web (`auth/SessionProvider.tsx`).
  const [primeraVez, setPrimeraVez] = useState(false);

  // Sube al entrar, al salir, al vencer la sesión y al desmontar. Una respuesta pedida en una
  // generación anterior se ignora, también para guardar la identidad.
  const generacionRef = useRef(0);
  const plazoRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reintentoRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const cancelarEsperas = useCallback(() => {
    clearTimeout(plazoRef.current);
    clearTimeout(reintentoRef.current);
  }, []);

  const nuevaGeneracion = useCallback((): number => {
    cancelarEsperas();
    generacionRef.current += 1;
    return generacionRef.current;
  }, [cancelarEsperas]);

  const quitarAvisoSinConexion = useCallback(() => {
    setAvisoSesion((aviso) => (aviso === MENSAJE_SIN_CONEXION ? undefined : aviso));
  }, []);

  // Valida el token actual contra el probe `GET /me` (mismo gate `require_tenant`: 401 token
  // inválido / 403 sin tenant) y, de paso, trae la identidad del tenant.
  const validarSesion = useCallback(async (): Promise<ValidateOutcome> => {
    const generacion = generacionRef.current;
    try {
      const identidad = await api.me();
      if (generacion !== generacionRef.current) return 'vieja';
      cancelarEsperas();
      // Sin `await`: la escritura sale ya, así que un borrado posterior queda detrás.
      void almacenIdentidad.guardar(identidad);
      quitarAvisoSinConexion();
      setMeData(identidad);
      // Volvió a entrar: ni el cierre voluntario ni el primer-arranque describen ya nada (si luego se
      // cae la sesión sola, no es «volver» ni «primera vez»). Va en el MISMO batch que `autenticado`
      // y NO en un effect sobre `[estado]`: ese effect queda pendiente tras el commit y, si el logout
      // cae en esa ventana, React lo vacía DESPUÉS del `setCierreVoluntario({ email })` del logout y lo
      // pisa con `undefined` (medido con reproductor determinista: `cierreVoluntario.ventana.test.tsx`;
      // gemelo del fix web #1152). `primeraVez` no tiene escritor posterior al montaje, pero comparte
      // sitio para no dejar dos mecanismos de limpieza.
      setCierreVoluntario(undefined);
      setPrimeraVez(false);
      setEstado('autenticado');
      // Sesión viva confirmada ⇒ rearmar el aviso, o la SEGUNDA muerte saldría muda (CTA5). Va acá y
      // no en `login` porque los tres caminos de entrada —email, Google, y el probe del arranque—
      // pasan por esta función: uno solo en el punto común, en vez de tres que se pueden desincronizar.
      marcarSesionViva();
      return 'ok';
    } catch (err) {
      if (generacion !== generacionRef.current) return 'vieja';
      // Un corte de red o un 5xx no dice nada de la sesión: no se toca ni el estado ni lo guardado.
      if (!(err instanceof ForbiddenError) && !(err instanceof UnauthorizedError)) return 'red';
      cancelarEsperas();
      quitarAvisoSinConexion();
      setMeData(null);
      if (err instanceof ForbiddenError) {
        void almacenIdentidad.borrar();
        setEstado('no-habilitada');
        return 'forbidden';
      }
      const borrado = almacenTokens.limpiar();
      setEstado('anon');
      await borrado;
      return 'failed';
    }
  }, [cancelarEsperas, quitarAvisoSinConexion]);

  // CTA5 — el aviso de sesión muerta, idéntico al del provider web y sobre el MISMO registro del
  // core. Acá es donde el defecto se vio: el operador tocó «Enviar» en Feedback con la sesión ya
  // caducada y leyó `missing or malformed Authorization header` sin ningún camino de vuelta al login.
  useEffect(
    () =>
      alExpirarSesion(() => {
        nuevaGeneracion();
        setMeData(null);
        setEstado('anon');
        setAvisoSesion(MENSAJE_SESION_EXPIRADA);
      }),
    [nuevaGeneracion],
  );

  useEffect(() => {
    const generacion = generacionRef.current;
    const vigente = () => generacion === generacionRef.current;
    void (async () => {
      // "Sin access token" NO es "sin sesión" (CTA7): con refresh guardado la sesión está viva y
      // sólo falta renovar — y de eso ya se encarga el `apiClient` al hacer el probe. Declarar
      // 'anon' acá cortaba el camino ANTES de que nadie pudiera intentarlo.
      const token = await almacenTokens.leerToken();
      const refresh = token ? null : await almacenTokens.leerRefresh();
      if (!vigente()) return;
      if (!token && !refresh) {
        setPrimeraVez(true); // BL-X10: nunca hubo sesión acá -> reveal de primer ingreso, no el login
        setEstado('anon');
        return;
      }
      // Se lee ANTES de pedir `/me`: leerla al vencer el plazo podría pisar una respuesta ya llegada.
      const guardada = await almacenIdentidad.leer();
      if (!vigente()) return;

      let abierta = false;
      const abrirSinConfirmar = () => {
        if (abierta || !vigente()) return;
        abierta = true;
        if (guardada) {
          setMeData(guardada);
          setEstado('autenticado');
        } else {
          setAvisoSesion(MENSAJE_SIN_CONEXION);
          setEstado('anon');
        }
      };
      // Un intento por vez; el siguiente se programa recién cuando el anterior terminó.
      const intentar = async () => {
        const resultado = await validarSesion();
        if (resultado !== 'red' || !vigente()) return;
        clearTimeout(plazoRef.current);
        abrirSinConfirmar();
        reintentoRef.current = setTimeout(() => void intentar(), REINTENTO_SESION_MS);
      };
      plazoRef.current = setTimeout(abrirSinConfirmar, ESPERA_ARRANQUE_MS);
      await intentar();
    })();
    return () => {
      nuevaGeneracion();
    };
  }, [validarSesion, nuevaGeneracion]);

  /**
   * Guarda los tokens de una cuenta que acaba de entrar, sin nada de la anterior (ni su identidad en
   * pantalla ni en disco). Se llama sólo con la credencial ya aceptada: un intento que falla deja la
   * sesión previa y sus reintentos como estaban.
   */
  const abrirCuenta = useCallback(
    async (access: string, refresh: string | null | undefined): Promise<Vigente> => {
      const generacion = nuevaGeneracion();
      setMeData(null);
      setEstado((actual) => (actual === 'autenticado' ? 'anon' : actual));
      // Sin `await` entre medio: las escrituras salen juntas, así que un logout posterior queda detrás.
      await Promise.all([
        almacenTokens.limpiar(),
        almacenTokens.guardarToken(access),
        refresh ? almacenTokens.guardarRefresh(refresh) : undefined,
      ]);
      return () => generacion === generacionRef.current;
    },
    [nuevaGeneracion],
  );

  // `alAbrirSesion` corre con los tokens ya guardados y ANTES del probe de `/me`: es donde el alta deja
  // registrada la aceptación, para que la identidad que se carga ya la traiga.
  const ingresar = useCallback(
    async (
      email: string,
      password: string,
      alAbrirSesion?: (vigente: Vigente) => Promise<void>,
    ): Promise<LoginResult> => {
      // El aviso habla de la sesión anterior; el intento nuevo tiene su propio resultado que mostrar.
      setAvisoSesion(undefined);
      let response: Awaited<ReturnType<typeof api.login>>;
      try {
        response = await api.login(email, password);
      } catch (err) {
        if (err instanceof UnauthorizedError) return { ok: false, error: 'credenciales' };
        return { ok: false, error: 'red' };
      }
      const vigente = await abrirCuenta(response.access_token, response.refresh_token);
      await alAbrirSesion?.(vigente);
      if (!vigente()) return { ok: false, error: 'red' };

      const outcome = await validarSesion();
      if (outcome === 'ok') return { ok: true };
      if (outcome === 'forbidden') return { ok: false, error: 'no-habilitada' };
      if (outcome === 'red') setEstado('anon');
      return { ok: false, error: 'red' };
    },
    [abrirCuenta, validarSesion],
  );

  const login = useCallback((email: string, password: string) => ingresar(email, password), [ingresar]);

  // Correo del alta que el servidor respondió como cuenta nueva y todavía no terminó de entrar: lo dice una
  // sola vez, así que si el ingreso se corta, el reintento tiene que seguir sabiéndolo. Sólo en memoria.
  const mailRecienCreado = useRef<string | null>(null);

  // Alta con mail y contraseña (Martin 12/11). El backend crea user + tenant pero no devuelve tokens:
  // se entra con el mismo camino de siempre, así el post-login (probe de `/me`, onboarding) es uno solo.
  // Si el mail ya existía, el alta es idempotente y lo que decide es la contraseña: un `credenciales`
  // acá significa «ese mail ya tiene cuenta con otra contraseña». La aceptación se registra sólo si la
  // cuenta es nueva según el servidor (E1.27b): entrar a una que ya existía no acepta nada.
  const registrar = useCallback(
    async (email: string, password: string): Promise<LoginResult & { mensaje?: string }> => {
      setAvisoSesion(undefined);
      const alta = await registrarCuenta(email, password);
      if (!alta.ok && alta.motivo === 'red') return { ok: false, error: 'red' };
      // Alta rechazada: lo más común es que el mail YA tenga cuenta (reinstaló la app y cayó en «Creá tu
      // cuenta»). Se prueba entrar con lo que escribió: si es su contraseña, entra a su cuenta de siempre;
      // si no, `credenciales` sin mensaje = «ese mail ya tiene cuenta» en la pantalla.
      if (alta.ok && alta.cuentaNueva) mailRecienCreado.current = email;
      const esNueva = mailRecienCreado.current === email;
      const resultado = await ingresar(email, password, esNueva ? registrarAceptacionSinFrenar : undefined);
      if (esNueva && resultado.ok) mailRecienCreado.current = null;
      return resultado;
    },
    [ingresar],
  );

  const loginConGoogle = useCallback(async (): Promise<LoginResult> => {
    setAvisoSesion(undefined);
    const resultado = await iniciarLoginGoogle();
    if (!resultado.ok) {
      // 'sin-configurar' (build sin EXPO_PUBLIC_API_BASE) es un error de red real de cara al usuario;
      // 'sin-tokens' -- GoTrue volvió sin token, contrato incumplido -- se trata igual.
      const error = resultado.reason === 'cancelado' ? 'cancelado' : 'red';
      return { ok: false, error };
    }
    const vigente = await abrirCuenta(resultado.tokens.access_token, resultado.tokens.refresh_token);

    const primerIntento = await validarSesion();
    if (primerIntento === 'ok') return { ok: true };
    if (primerIntento === 'red') setEstado('anon');
    if (primerIntento !== 'forbidden') return { ok: false, error: 'red' };

    // 403 en el FIRST-LOGIN de un proveedor OAuth: el user ya existe en GoTrue (alta self-service)
    // pero todavía no tiene fila de tenant -- a diferencia del login por email/password (donde el
    // tenant se crea en el signup admin-mediado), acá hace falta este paso explícito. Idempotente en
    // el backend (`provision_oauth_tenant`), así que llamarlo siempre que el probe da 403 es seguro:
    // en logins subsiguientes del MISMO user simplemente no hace nada nuevo. Si esto falla, es un
    // 403 genuino (cuenta no habilitada por otra vía) -- degradar al aviso normal.
    try {
      await api.ensureOauthTenant();
    } catch {
      return { ok: false, error: 'no-habilitada' };
    }
    if (!vigente()) return { ok: false, error: 'red' };
    // El 403 de arriba es lo que dice que la cuenta acaba de nacer: sólo acá se registra.
    await registrarAceptacionSinFrenar(vigente);
    if (!vigente()) return { ok: false, error: 'red' };
    const segundoIntento = await validarSesion();
    if (segundoIntento === 'ok') return { ok: true };
    if (segundoIntento === 'red') setEstado('anon');
    if (segundoIntento === 'red' || segundoIntento === 'vieja') return { ok: false, error: 'red' };
    return { ok: false, error: 'no-habilitada' };
  }, [abrirCuenta, validarSesion]);

  const emailRef = useRef<string | null>(null);
  emailRef.current = meData?.email ?? null;

  const logout = useCallback(() => {
    nuevaGeneracion();
    void almacenTokens.limpiar();
    setCierreVoluntario({ email: emailRef.current });
    setMeData(null);
    setEstado('anon');
    // Salir a propósito no es que se te haya caído la sesión.
    setAvisoSesion(undefined);
  }, [nuevaGeneracion]);

  const value: UseSessionResult = {
    estado,
    me: meData,
    avisoSesion,
    cierreVoluntario: estado === 'anon' ? cierreVoluntario : undefined,
    primeraVez: estado === 'anon' ? primeraVez : false,
    login,
    loginConGoogle,
    registrar,
    logout,
  };
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}
