import {
  alExpirarSesion,
  ESPERA_ARRANQUE_MS,
  marcarSesionViva,
  MENSAJE_SESION_EXPIRADA,
  MENSAJE_SIN_CONEXION,
  REINTENTO_SESION_MS,
} from '@copiloto/core';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { api, ForbiddenError, UnauthorizedError, type MeResponse } from '../lib/api';
import {
  avisarVueltaMercadoPago,
  consumirVueltaMercadoPago,
  recordarVueltaSinSesion,
  terminarVueltaMercadoPago,
  tomarVueltaSinSesion,
} from '../modules/connections/vueltaMercadoPago';
import { consumeOauthCallback, type OauthTokens } from './oauth';
import { registrarAceptacionSinFrenar } from './registrarAceptacion';
import {
  adoptarCuenta,
  anunciarSesion,
  CLAVE_AVISO_SESION,
  clearIdentidad,
  clearToken,
  getIdentidad,
  getRefreshToken,
  getToken,
  sesionCambioAfuera,
  setIdentidad,
  setRefreshToken,
  setToken,
  verSesionDeAfuera,
} from './session';
import {
  SessionContext,
  type LoginResult,
  type OrigenSesion,
  type SessionStatus,
  type UseSessionResult,
} from './useSession';

/**
 * `failed` = 401, sesión cerrada · `red` = no se pudo confirmar, nada cambió · `vieja` = mientras
 * esperaba se salió o se entró de nuevo, y la respuesta no se aplica.
 */
type MeOutcome = 'ok' | 'forbidden' | 'failed' | 'red' | 'vieja';

/** ¿Sigue siendo la sesión para la que se empezó esto? */
type Vigente = () => boolean;

/** Alta del tenant en el primer ingreso con Google. Una cuenta existente no crea ni registra nada. */
async function provisionarCuentaNueva(vigente: Vigente): Promise<void> {
  try {
    await api.me();
    return; // cuenta existente
  } catch (err) {
    if (!(err instanceof ForbiddenError)) return; // el estado lo decide `fetchMe`
  }
  if (!vigente()) return;
  try {
    await api.ensureOauthTenant();
  } catch {
    return; // sin tenant no hay a quién registrarle la aceptación
  }
  if (!vigente()) return;
  await registrarAceptacionSinFrenar(vigente);
  // Hasta acá la cuenta daba 403: otra pestaña que haya preguntado antes tiene que volver a preguntar.
  if (vigente()) anunciarSesion();
}

/**
 * Estado de sesión COMPARTIDO (Task 6/7). Envuelve la app UNA sola vez -> `App`, `LoginSkeleton`,
 * `ChatSkeleton` y ambos shells (mobile/desktop) consumen la MISMA sesión vía `useSession()`.
 *
 * Por qué un provider y no un `useSession()` por componente: cada llamada a `useSession()` con
 * estado propio era un estado INDEPENDIENTE -> el login que corría en la instancia de
 * `LoginSkeleton` guardaba el token y pasaba SU status a 'authed', pero la instancia de `App`
 * (el router) nunca se enteraba -> seguía 'anon', re-renderizaba el login, y el botón quedaba
 * trabado en "Entrando…". El fix de raíz es una fuente ÚNICA de verdad: el estado vive acá y todos
 * lo leen del mismo contexto. La lógica es reusable por ambos shells (vive en el provider, no en
 * un componente de layout).
 */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SessionStatus>('checking');
  const [me, setMe] = useState<MeResponse | undefined>(undefined);
  const [avisoSesion, setAvisoSesion] = useState<string | undefined>(undefined);
  // BL-X10: 'restaurada' por default (arranque con token guardado, el camino más frecuente); el
  // efecto de montaje y `login()` lo corrigen a 'recien-autenticada' cuando corresponde, ANTES de
  // llamar a `fetchMe` — así `AppRouter` ya lo lee bien apenas `status` pasa a 'checking'/'authed'.
  const [origenSesion, setOrigenSesion] = useState<OrigenSesion>('restaurada');
  // BL-X12w: gemelo de `cierreVoluntario` en mobile (`modules/auth/SessionProvider.tsx`).
  const [cierreVoluntario, setCierreVoluntario] = useState<{ email: string | null } | undefined>(undefined);
  // BL-X10 (fila 2): `true` sólo cuando el arranque no encuentra NI token NI refresh — nunca hubo
  // sesión en este dispositivo. Gemelo de mobile (`modules/auth/SessionProvider.tsx`).
  const [primeraVez, setPrimeraVez] = useState(false);
  // Espejo en ref de `primeraVez`/`cierreVoluntario`: `login()` los necesita AL MOMENTO del click,
  // no como dependencia de `useCallback` (cambiarían su identidad en cada logout/arranque).
  const primeraVezRef = useRef(false);
  primeraVezRef.current = primeraVez;
  const cierreVoluntarioRef = useRef<{ email: string | null } | undefined>(undefined);
  cierreVoluntarioRef.current = cierreVoluntario;

  // Sube al entrar, al salir, al vencer la sesión y al desmontar. Una respuesta pedida en una
  // generación anterior se ignora, también para guardar la identidad.
  const generacionRef = useRef(0);
  const plazoRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reintentoRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // El fragment del callback se consume una sola vez: si el efecto de montaje se repite (StrictMode),
  // la segunda pasada retoma el mismo regreso de Google en vez de tratarlo como un arranque común.
  const regresoOauthRef = useRef<OauthTokens | null>(null);
  // Lo mismo para el regreso de MercadoPago: se termina una sola vez y el arranque lo espera.
  const vueltaMpRef = useRef<Promise<void> | null>(null);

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

  // Valida el token actual contra /me y deja el estado consistente. Se reusa en el chequeo de
  // montaje y después de un login exitoso.
  const fetchMe = useCallback(async (): Promise<MeOutcome> => {
    const generacion = generacionRef.current;
    try {
      const meResponse = await api.me();
      if (generacion !== generacionRef.current) return 'vieja';
      cancelarEsperas();
      // Volvió de MercadoPago sin sesión: no se guardó nada, hay que conectar de nuevo. Se toma antes de
      // `adoptarCuenta`, que borra lo que no sea de esta cuenta.
      const vueltaSinSesion = tomarVueltaSinSesion();
      adoptarCuenta(meResponse.cliente_id); // antes de `setMe`: el chat lee lo guardado al montarse
      setIdentidad(meResponse);
      quitarAvisoSinConexion();
      setMe(meResponse);
      // Volvió a entrar: ni el cierre voluntario ni el primer-arranque describen ya nada (si luego se
      // cae la sesión sola, no es «volver» ni «primera vez»). Va en el MISMO batch que `authed` y NO
      // en un effect sobre `[status]`: ese effect queda pendiente tras el commit y, si el logout cae en
      // esa ventana, React lo vacía DESPUÉS del `setCierreVoluntario({ email })` del logout y lo pisa
      // con `undefined` (medido con reproductor determinista, ver `SessionProvider.test.tsx`).
      setCierreVoluntario(undefined);
      setPrimeraVez(false);
      setStatus('authed');
      // Sesión viva confirmada ⇒ rearmar el aviso, o la SEGUNDA muerte saldría muda (CTA5). Va acá y
      // no en `login` porque los tres caminos de entrada —email, el callback OAuth y el probe del
      // arranque— pasan por esta función: un solo punto, en vez de tres que se desincronizan.
      marcarSesionViva();
      if (vueltaSinSesion && !meResponse.mp_connected) avisarVueltaMercadoPago('vencido');
      return 'ok';
    } catch (err) {
      if (generacion !== generacionRef.current) return 'vieja';
      // Un corte de red o un 5xx no dice nada de la sesión: no se toca ni el estado ni lo guardado.
      if (!(err instanceof ForbiddenError) && !(err instanceof UnauthorizedError)) return 'red';
      cancelarEsperas();
      quitarAvisoSinConexion();
      setMe(undefined);
      if (err instanceof ForbiddenError) {
        tomarVueltaSinSesion(); // el aviso no queda para la cuenta que entre después
        clearIdentidad();
        setStatus('no-habilitada');
        return 'forbidden';
      }
      clearToken();
      setStatus('anon');
      return 'failed';
    }
  }, [cancelarEsperas, quitarAvisoSinConexion]);

  // CTA5 — la sesión murió sola: el core ya limpió los tokens, y sin esto nadie se enteraba. La app
  // quedaba SIN sesión pero MOSTRÁNDOSE logueada, y el usuario seguía tocando botones que fallaban
  // todos igual, leyendo el `detail` crudo del backend («missing or malformed Authorization header»).
  // Acá se cierra el circuito: al login, con un motivo en castellano.
  //
  // Se suscribe una sola vez (deps `[]`) y devuelve la desuscripción como cleanup — el provider
  // envuelve la app entera, así que su ciclo de vida ES el de la sesión.
  useEffect(
    () =>
      alExpirarSesion(() => {
        nuevaGeneracion();
        setMe(undefined);
        setStatus('anon');
        setAvisoSesion(MENSAJE_SESION_EXPIRADA);
      }),
    [nuevaGeneracion],
  );

  /**
   * Guarda los tokens de una cuenta que acaba de entrar, sin nada de la anterior (ni su identidad en
   * pantalla ni en disco). Se llama sólo con la credencial ya aceptada: un intento que falla deja la
   * sesión previa y sus reintentos como estaban.
   */
  const abrirCuenta = useCallback(
    (access: string, refresh: string | null | undefined): Vigente => {
      const generacion = nuevaGeneracion();
      setMe(undefined);
      setStatus((actual) => (actual === 'authed' ? 'anon' : actual));
      clearToken();
      setToken(access);
      if (refresh) setRefreshToken(refresh);
      anunciarSesion(); // recién con los tokens guardados
      return () => generacion === generacionRef.current;
    },
    [nuevaGeneracion],
  );

  /**
   * Confirma la sesión guardada: sin tokens, `anon`; con tokens, `/me`. "Sin access token" NO es "sin
   * sesión" (CTA7): con refresh guardado sólo falta renovar, y de eso se encarga el cliente HTTP.
   */
  const confirmarGuardada = useCallback(() => {
    if (!getToken() && !getRefreshToken()) {
      setStatus('anon');
      return;
    }
    const generacion = generacionRef.current;
    const vigente = () => generacion === generacionRef.current;
    // Se lee ANTES de pedir `/me`: leerla al vencer el plazo podría pisar una respuesta ya llegada.
    const guardada = getIdentidad();
    let abierta = false;
    const abrirSinConfirmar = () => {
      if (abierta || !vigente()) return;
      abierta = true;
      if (guardada) {
        adoptarCuenta(guardada.cliente_id);
        setMe(guardada);
        setStatus('authed');
      } else {
        setAvisoSesion(MENSAJE_SIN_CONEXION);
        setStatus('anon');
      }
    };
    // Un intento por vez; el siguiente se programa recién cuando el anterior terminó.
    const intentar = async () => {
      const resultado = await fetchMe();
      if (resultado !== 'red' || !vigente()) return;
      clearTimeout(plazoRef.current);
      abrirSinConfirmar();
      reintentoRef.current = setTimeout(() => void intentar(), REINTENTO_SESION_MS);
    };
    plazoRef.current = setTimeout(abrirSinConfirmar, ESPERA_ARRANQUE_MS);
    void intentar();
  }, [fetchMe]);

  useEffect(() => {
    // 1) ¿Volvemos de un callback OAuth (Google)? GoTrue deja los tokens en el fragment de la URL.
    regresoOauthRef.current ??= consumeOauthCallback();
    const oauth = regresoOauthRef.current;
    if (oauth) {
      setOrigenSesion('recien-autenticada'); // BL-X10: callback OAuth = ingreso recién ocurrido
      const vigente = abrirCuenta(oauth.access_token, oauth.refresh_token);
      void (async () => {
        // First-login OAuth: el 403 de `/me` marca la cuenta nueva. El status sigue 'checking'
        // hasta `fetchMe`, que decide (authed / no-habilitada) aunque algo de esto falle.
        await provisionarCuentaNueva(vigente);
        if (!vigente()) return;
        if ((await fetchMe()) === 'red') setStatus('anon');
      })();
      return () => {
        nuevaGeneracion();
      };
    }

    // 2) Sesión normal: validar la guardada.
    const haySesion = Boolean(getToken() || getRefreshToken());
    if (!haySesion) {
      setPrimeraVez(true); // BL-X10: nunca hubo sesión acá -> reveal de primer ingreso, no el formulario
    }
    const vuelta = consumirVueltaMercadoPago();
    if (vuelta !== null) {
      if (haySesion) {
        tomarVueltaSinSesion(); // esta vuelta reemplaza a una anterior sin sesión
        vueltaMpRef.current = terminarVueltaMercadoPago(vuelta);
      } else {
        recordarVueltaSinSesion();
      }
    }
    if (vueltaMpRef.current) {
      // La app se abre después, así cada pantalla lee el catálogo con la conexión ya resuelta.
      const generacion = generacionRef.current;
      void vueltaMpRef.current.then(() => {
        if (generacion === generacionRef.current) confirmarGuardada();
      });
    } else {
      confirmarGuardada();
    }
    return () => {
      nuevaGeneracion();
    };
  }, [abrirCuenta, confirmarGuardada, fetchMe, nuevaGeneracion]);

  /** Otra pestaña entró o salió: se olvida lo de acá y se confirma lo que quedó guardado. */
  const ponerseAlDia = useCallback(() => {
    verSesionDeAfuera(); // antes de leer los tokens: un cambio posterior tiene que volver a avisar
    nuevaGeneracion();
    setMe(undefined);
    setAvisoSesion(undefined);
    setCierreVoluntario(undefined);
    setPrimeraVez(false);
    setOrigenSesion('restaurada');
    setStatus('checking'); // desmonta lo de adentro: se monta limpio
    confirmarGuardada();
  }, [confirmarGuardada, nuevaGeneracion]);

  useEffect(() => {
    const alGuardar = (e: StorageEvent) => {
      // Clave `null`: se vació todo.
      if (e.key === null || (e.key === CLAVE_AVISO_SESION && sesionCambioAfuera())) ponerseAlDia();
    };
    // Una pestaña dormida puede no recibir `storage`.
    const alVolver = () => {
      if (sesionCambioAfuera()) ponerseAlDia();
    };
    const alVerse = () => {
      if (document.visibilityState === 'visible') alVolver();
    };
    window.addEventListener('storage', alGuardar);
    window.addEventListener('pageshow', alVolver);
    document.addEventListener('visibilitychange', alVerse);
    return () => {
      window.removeEventListener('storage', alGuardar);
      window.removeEventListener('pageshow', alVolver);
      document.removeEventListener('visibilitychange', alVerse);
    };
  }, [ponerseAlDia]);

  const login = useCallback(
    async (
      email: string,
      password: string,
      alAbrirSesion?: (vigente: Vigente) => Promise<void>,
    ): Promise<LoginResult> => {
      // El aviso describe la sesión ANTERIOR: dejarlo puesto mientras se reintenta haría convivir
      // «tu sesión expiró» con el error del intento nuevo, y el usuario no sabría cuál leer.
      setAvisoSesion(undefined);
      // BL-X10 (fila 2): «después del login no se repite» — si se llega acá desde el reveal (primer
      // ingreso o volver), la identidad YA se mostró ahí; repetir el splash largo acá sería la
      // segunda vez. Sólo la sesión caída sola (CTA5, sin reveal previo) preserva el splash largo
      // post-login de siempre.
      if (!primeraVezRef.current && cierreVoluntarioRef.current == null) {
        setOrigenSesion('recien-autenticada');
      }
      let response: Awaited<ReturnType<typeof api.login>>;
      try {
        response = await api.login(email, password);
      } catch (err) {
        if (err instanceof UnauthorizedError) return { ok: false, error: 'credenciales' };
        return { ok: false, error: 'red' };
      }
      const vigente = abrirCuenta(response.access_token, response.refresh_token);
      if (alAbrirSesion) {
        // Antes de `/me`, para que la app ya abra con lo que se haya hecho acá. No bloquea el ingreso.
        await alAbrirSesion(vigente).catch(() => undefined);
        // Mientras esperaba se entró con otra cuenta o se salió: este ingreso ya no corre.
        if (!vigente()) return { ok: false, error: 'red' };
      }

      const outcome = await fetchMe(); // rearma el aviso al confirmar sesión viva (ver `fetchMe`)
      if (outcome === 'ok') return { ok: true };
      if (outcome === 'forbidden') return { ok: false, error: 'no-habilitada' };
      if (outcome === 'red') setStatus('anon');
      return { ok: false, error: 'red' };
    },
    [abrirCuenta, fetchMe],
  );

  const emailRef = useRef<string | null>(null);
  emailRef.current = me?.email ?? null;

  const logout = useCallback(() => {
    nuevaGeneracion();
    clearToken();
    setCierreVoluntario({ email: emailRef.current });
    setMe(undefined);
    setStatus('anon');
    // Salir a propósito no es que se te haya caído la sesión: el aviso no corresponde.
    setAvisoSesion(undefined);
  }, [nuevaGeneracion]);

  const value: UseSessionResult = {
    status,
    me,
    avisoSesion,
    origenSesion,
    cierreVoluntario: status === 'anon' ? cierreVoluntario : undefined,
    primeraVez: status === 'anon' ? primeraVez : false,
    login,
    logout,
  };
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}
