import { useCallback, useEffect, useRef, useState } from 'react';

import {
  ErrorValidacionFiscal,
  cambiarAmbiente,
  CONDICIONES_IVA_NO_DISPONIBLES,
  comprobarArca,
  conectarArca,
  estadoAfip,
  TEXTO_CONDICION_IVA_NO_DISPONIBLE,
  guardarAjustesAfip,
  guardarPerfil,
  leerPerfil,
  type AmbienteAfip,
  type CondicionIvaEmisor,
  type EstadoAfip,
} from '@copiloto/core';

import { useSession } from '../../../auth/useSession';
import { Badge, Button, useFocoAlMontar } from '../../../design-system';
import '../ajustes.css';

/**
 * `PantallaAfipSetup` — port de `apps/mobile/src/modules/ajustes/afip/PantallaAfipSetup.tsx`. Perfil
 * fiscal + alta ante ARCA + selector de ambiente — DISTINTO del wizard de emisión de facturas
 * (`modules/facturacion/`).
 *
 * 🔴 **Sin caché de CUIT**, a diferencia de mobile (`cuitCache.ts`, `AsyncStorage`) — mismo criterio
 * ya aplicado en `PantallaFacturacion` (M-WEB facturación PR1): el backend ya resuelve el CUIT con
 * `primer_cuit()` cuando `estadoAfip()` va sin parámetro. Se pregunta siempre al backend, nunca se
 * cachea localmente.
 *
 * El CUIT es UN solo estado, compartido por los tres bloques (perfil fiscal, alta ARCA, ambiente) —
 * ver docstring de la versión mobile para el porqué completo de cada decisión.
 */
const INTERVALO_POLL_MS = 3000;
/** Corte honesto del polling: cubre los 15 minutos del alta y los 21 de la comprobación (E1.177). Pasado
 *  esto, se avisa y se ofrece consultar en vez de girar para siempre. */
const TOPE_ESPERA_MS = 40 * 60 * 1000;

const TODAS_LAS_CONDICIONES_IVA: ReadonlyArray<{ valor: CondicionIvaEmisor; etiqueta: string }> = [
  { valor: 'monotributo', etiqueta: 'Monotributo' },
  { valor: 'responsable_inscripto', etiqueta: 'Responsable inscripto' },
  { valor: 'exento', etiqueta: 'Exento' },
];

/** SM-E1 — el selector NO ofrece lo que el backend rechaza con 422 (`CONDICIONES_IVA_NO_DISPONIBLES`).
 *  Excepción: un perfil ya guardado con esa condición la conserva, para que el select no muestre otra
 *  distinta de la que el estado realmente tiene (y que guardar mande una que el usuario no eligió). */
export function opcionesCondicionIva(actual: string): ReadonlyArray<{ valor: CondicionIvaEmisor; etiqueta: string }> {
  return TODAS_LAS_CONDICIONES_IVA.filter(
    (o) => !CONDICIONES_IVA_NO_DISPONIBLES.includes(o.valor) || o.valor === actual,
  );
}

/** Lo que distingue un resultado de otro. Con el avance borrado el servidor lo arma de nuevo y completa el resto. */
function firmaDelAvance(o: EstadoAfip['onboarding'] | undefined): string {
  return JSON.stringify(o ? [o.paso, o.motivo, o.accion, o.ambiente] : null);
}

const COPY_PASO_ONBOARDING: Record<string, string> = {
  iniciado: 'Iniciando la vinculación con ARCA…',
  dando_de_alta: 'Dando de alta tu cuenta en el portal de ARCA. Esto puede tardar varios minutos.',
  verificando: 'Estamos esperando que ARCA lo habilite. Podés cerrar: seguimos solos.',
  habilitado: 'Tu cuenta quedó vinculada con ARCA.',
  fallido: 'No pudimos completar la vinculación.',
};

function copyPaso(paso: string): string {
  return COPY_PASO_ONBOARDING[paso] ?? 'Procesando la vinculación con ARCA…';
}

/** E1.177 — lo que tiene que saber antes de escribir la clave. */
const AVISO_CLAVE =
  'Tu clave fiscal no se guarda. Se usa una sola vez para vincular tu cuenta con ARCA y se descarta. ' +
  'Tiene que ser de nivel 3. Vamos a crear en tu cuenta un certificado y, si no tenés uno que sirva, un ' +
  'punto de venta llamado Odobi. No se emite ninguna factura.';

const PASOS_PUNTO_DE_VENTA = [
  '1. Entrá a ARCA con tu clave fiscal.',
  '2. Abrí “Administración de puntos de venta y domicilios”.',
  '3. Agregá uno del sistema de web services que corresponda a tu condición.',
];

const NO_DISPONIBLE_ARCA = 'La vinculación con ARCA todavía no está disponible. Probá más tarde.';

function aNumero(texto: string): number {
  return Math.trunc(Number(texto.replace(',', '.'))) || 0;
}

function formatearCuit(digitos: string): string {
  const d = digitos.replace(/\D/g, '').slice(0, 11);
  if (d.length < 11) return d;
  return `${d.slice(0, 2)}-${d.slice(2, 10)}-${d.slice(10)}`;
}

const ETIQUETA_AMBIENTE: Record<AmbienteAfip, string> = {
  dev: 'Homologación',
  prod: 'Producción',
};

const OPCIONES_DRIVE: ReadonlyArray<{ valor: 'si' | 'no'; etiqueta: string }> = [
  { valor: 'si', etiqueta: 'Sí, guardar' },
  { valor: 'no', etiqueta: 'No' },
];

interface CamposPerfil {
  razonSocial: string;
  domicilioComercial: string;
  condicionIva: CondicionIvaEmisor;
  ingresosBrutos: string;
  inicioActividades: string;
  puntoVenta: string;
}

const CAMPOS_PERFIL_VACIOS: CamposPerfil = {
  razonSocial: '',
  domicilioComercial: '',
  condicionIva: 'monotributo',
  ingresosBrutos: '',
  inicioActividades: '',
  puntoVenta: '1',
};

/** El pedido de guardado. Sin `puntoVenta`, el servidor conserva el que tiene. */
function pedidoDePerfil(cuit: string, campos: CamposPerfil, puntoVenta: number | undefined) {
  return {
    cuit,
    razonSocial: campos.razonSocial,
    domicilioComercial: campos.domicilioComercial,
    condicionIva: campos.condicionIva,
    ingresosBrutos: campos.ingresosBrutos,
    inicioActividades: campos.inicioActividades,
    ...(puntoVenta === undefined ? {} : { puntoVenta }),
  };
}

type EstadoOperacion = 'idle' | 'cargando' | 'enviando' | 'ok' | 'error' | 'no_disponible';

export function PantallaAfipSetup() {
  // Una cuenta común sólo vincula Producción: el servidor rechaza Homologación a quien no es administrador.
  const esAdmin = useSession().me?.es_admin === true;
  const ambientesVisibles: readonly AmbienteAfip[] = esAdmin ? ['dev', 'prod'] : ['prod'];

  // -------------------------------------------------------------------------------------------
  // CUIT compartido (ver docstring del módulo).
  // -------------------------------------------------------------------------------------------
  const [cuit, setCuit] = useState('');
  const [cuitBloqueado, setCuitBloqueado] = useState(false);

  // -------------------------------------------------------------------------------------------
  // Bloque 1 -- Perfil fiscal.
  // -------------------------------------------------------------------------------------------
  const [camposPerfil, setCamposPerfil] = useState<CamposPerfil>(CAMPOS_PERFIL_VACIOS);
  const [erroresPerfil, setErroresPerfil] = useState<Record<string, string>>({});
  const [estadoPerfil, setEstadoPerfil] = useState<EstadoOperacion>('idle');

  const [guardarEnDrive, setGuardarEnDrive] = useState(false);
  const [guardandoAjuste, setGuardandoAjuste] = useState(false);
  const [errorAjuste, setErrorAjuste] = useState<'sin_perfil' | 'error' | null>(null);

  /** El perfil tal como se cargó o se guardó por última vez: es el que reenvía «Comprobar», no los campos
   *  a medio editar. */
  const [perfilGuardado, setPerfilGuardado] = useState<CamposPerfil>(CAMPOS_PERFIL_VACIOS);
  // E1.177 — `undefined` = todavía no se sabe, o servidor anterior: se ve el campo y se manda como siempre.
  const [puntoVentaServidor, setPuntoVentaServidor] = useState<number | null | undefined>(undefined);
  /** Valor con el que se abrió «Cambiar»; `null` = cerrado. Sólo se manda si la persona lo cambió. */
  const [puntoVentaAlAbrir, setPuntoVentaAlAbrir] = useState<string | null>(null);
  /** El número que se escribe en el paso «crealo en ARCA». */
  const [puntoVentaManual, setPuntoVentaManual] = useState('');

  function actualizarCampoPerfil<K extends keyof CamposPerfil>(campo: K, valor: CamposPerfil[K]) {
    setCamposPerfil((prev) => ({ ...prev, [campo]: valor }));
  }

  async function precargarPerfil(cuitConocido: string) {
    setEstadoPerfil('cargando');
    try {
      const res = await leerPerfil(cuitConocido);
      if (res.status === 'no_disponible') {
        setEstadoPerfil('no_disponible');
        return;
      }
      if (res.perfil) {
        const perfil: CamposPerfil = {
          razonSocial: res.perfil.razonSocial,
          domicilioComercial: res.perfil.domicilioComercial,
          condicionIva: res.perfil.condicionIva,
          ingresosBrutos: res.perfil.ingresosBrutos,
          inicioActividades: res.perfil.inicioActividades,
          puntoVenta: res.perfil.puntoVenta == null ? '' : String(res.perfil.puntoVenta),
        };
        setCamposPerfil(perfil);
        setPerfilGuardado(perfil);
        setGuardarEnDrive(res.perfil.guardarEnDrive);
        setCuitBloqueado(true);
        setEstadoPerfil('ok');
      } else {
        // CUIT conocido pero sin perfil guardado todavía -- no hay nada que precargar.
        setEstadoPerfil('idle');
      }
    } catch {
      setEstadoPerfil('error');
    }
  }

  async function guardarPerfilHandler() {
    setErroresPerfil({});
    setEstadoPerfil('enviando');
    const conCampo = puntoVentaServidor === undefined;
    const cambiado = puntoVentaAlAbrir !== null && camposPerfil.puntoVenta !== puntoVentaAlAbrir;
    try {
      const res = await guardarPerfil(
        pedidoDePerfil(cuit, camposPerfil, conCampo || cambiado ? aNumero(camposPerfil.puntoVenta) : undefined),
      );
      if (res.status === 'no_disponible') {
        setEstadoPerfil('no_disponible');
        return;
      }
      setEstadoPerfil('ok');
      setCuitBloqueado(true);
      setPerfilGuardado(camposPerfil);
      setPuntoVentaAlAbrir(null);
      // E1.177: un número nuevo en una cuenta vinculada se comprueba con ARCA.
      if (!conCampo && cambiado && estadoGeneral?.conectado) {
        void comprobarHandler(estadoGeneral.ambiente ?? 'prod');
      } else {
        void refrescarEstadoGeneral(cuit);
      }
    } catch (e) {
      if (e instanceof ErrorValidacionFiscal) {
        const mapa: Record<string, string> = {};
        for (const f of e.faltantes) {
          if (f.campo) mapa[f.campo] = f.mensaje;
        }
        setErroresPerfil(mapa);
      }
      setEstadoPerfil('error');
    }
  }

  // -------------------------------------------------------------------------------------------
  // Estado general (`GET /afip/estado`).
  // -------------------------------------------------------------------------------------------
  const [estadoGeneral, setEstadoGeneral] = useState<EstadoAfip | null>(null);
  // Foco inicial recién cuando terminó la precarga: antes el CUIT editable se reemplaza por el chip
  // Bloqueado y el foco volvería a BODY.
  const [cargaInicial, setCargaInicial] = useState(false);
  const foco = useFocoAlMontar<HTMLDivElement>(cargaInicial);
  const [estadoGeneralNoDisponible, setEstadoGeneralNoDisponible] = useState(false);

  /** El último avance que contestó el servidor: contra esto se ve si un pedido sin respuesta llegó. */
  const ultimoOnboarding = useRef('null');

  const refrescarEstadoGeneral = useCallback(
    async (cuitValor?: string): Promise<{ estado: EstadoAfip } | { estado: null; noDisponible: boolean }> => {
      try {
        const res = await estadoAfip(cuitValor || undefined);
        if (res.status === 'no_disponible') {
          setEstadoGeneralNoDisponible(true);
          return { estado: null, noDisponible: true };
        }
        setEstadoGeneralNoDisponible(false);
        if (res.onboarding?.paso !== 'consulta_no_disponible') ultimoOnboarding.current = firmaDelAvance(res.onboarding);
        setPuntoVentaServidor(res.puntoVenta);
        setEstadoGeneral(res);
        if (res.cuit) setCuit((prev) => (prev === '' ? (res.cuit as string) : prev));
        return { estado: res };
      } catch {
        return { estado: null, noDisponible: false };
      }
    },
    [],
  );

  // -------------------------------------------------------------------------------------------
  // Precarga al montar -- sin caché de CUIT: `estadoAfip()` sin parámetro resuelve el CUIT del
  // backend (`primer_cuit()`), mismo criterio que `PantallaFacturacion`.
  // -------------------------------------------------------------------------------------------
  useEffect(() => {
    void (async () => {
      const res = await refrescarEstadoGeneral();
      if (res.estado?.cuit) await precargarPerfil(res.estado.cuit);
      setCargaInicial(true);
    })();
  }, []);

  // -------------------------------------------------------------------------------------------
  // Bloque 2 -- Conectar con ARCA.
  // -------------------------------------------------------------------------------------------
  const [mostrarFormularioArca, setMostrarFormularioArca] = useState(false);
  const [pasoArca, setPasoArca] = useState<1 | 2 | 3>(1);
  /** Lo que contestó el servidor al arrancar (o seguir) un alta o una comprobación. */
  const [avisoAlta, setAvisoAlta] = useState<string | null>(null);
  /** Frena el segundo toque antes de que `enviandoArca` llegue a pintarse. */
  const enviando = useRef(false);
  const [claveArca, setClaveArca] = useState('');
  const [ambienteObjetivo, setAmbienteObjetivo] = useState<AmbienteAfip | null>(null);
  const [enviandoArca, setEnviandoArca] = useState(false);
  const [errorArca, setErrorArca] = useState<string | null>(null);

  const [cambiandoAmbiente, setCambiandoAmbiente] = useState<AmbienteAfip | null>(null);
  const [errorAmbiente, setErrorAmbiente] = useState<string | null>(null);

  const [poleando, setPoleando] = useState(false);
  const [pollTardando, setPollTardando] = useState(false);
  /** Un pedido quedó sin respuesta y tampoco se pudo consultar: guarda qué decir si resulta que no llegó. */
  const [sinConfirmar, setSinConfirmar] = useState<string | null>(null);
  const antesDelEnvio = useRef('null');
  const [intentoPoll, setIntentoPoll] = useState(0);

  function reiniciarFormularioArca() {
    setPasoArca(1);
    setSinConfirmar(null);
    setAvisoAlta(null);
    setClaveArca('');
    setErrorArca(null);
    setPoleando(false);
    setPollTardando(false);
    setEstadoGeneral((prev) => (prev ? { ...prev, onboarding: null } : prev));
  }

  async function usarAmbiente(env: AmbienteAfip) {
    if (!cuit) return;
    setCambiandoAmbiente(env);
    setErrorAmbiente(null);
    try {
      const r = await cambiarAmbiente(cuit, env);
      if (r.ok) {
        await refrescarEstadoGeneral(cuit);
      } else {
        setErrorAmbiente(r.mensaje);
        iniciarAltaPara(env);
      }
    } catch {
      setErrorAmbiente('No pudimos cambiar el ambiente. Probá de nuevo.');
    } finally {
      setCambiandoAmbiente(null);
    }
  }

  async function cambiarGuardadoEnDrive(nuevo: boolean) {
    if (guardandoAjuste || cuit.length !== 11) return;
    setGuardandoAjuste(true);
    setErrorAjuste(null);
    try {
      const res = await guardarAjustesAfip(cuit, nuevo);
      if (res.ok) {
        setGuardarEnDrive(res.guardarEnDrive);
      } else {
        setErrorAjuste('sin_perfil');
      }
    } catch {
      setErrorAjuste('error');
    } finally {
      setGuardandoAjuste(false);
    }
  }

  function iniciarAltaPara(ambiente: AmbienteAfip | null) {
    setAmbienteObjetivo(ambiente);
    reiniciarFormularioArca();
    setMostrarFormularioArca(true);
  }

  /**
   * E1.177 · salta directo al paso de la clave: el CUIT ya está. La clave fiscal es lo único que hay que
   * volver a escribir, porque nunca se guarda (ver `conectarArca`).
   */
  function reintentarSinCambiarDatos(ambiente?: AmbienteAfip) {
    if (ambiente) setAmbienteObjetivo(ambiente);
    setErrorArca(null);
    setSinConfirmar(null);
    setPoleando(false);
    setPollTardando(false);
    setClaveArca('');
    setEstadoGeneral((prev) => (prev ? { ...prev, onboarding: null } : prev));
    setPasoArca(3);
    setMostrarFormularioArca(true);
  }

  /** Ya hay un alta o una comprobación corriendo en el servidor: se muestra su avance. */
  function seguirAlta(mensaje: string) {
    setSinConfirmar(null);
    setAvisoAlta(mensaje);
    setEstadoGeneral((prev) => (prev ? { ...prev, onboarding: null } : prev));
    setPoleando(true);
    setPollTardando(false);
  }

  /** Sin respuesta no se sabe si salió: se consulta el avance antes de ofrecer la clave otra vez. */
  async function falloDeEnvio(e: unknown, generico: string) {
    if (e instanceof ErrorValidacionFiscal) {
      setErrorArca(e.faltantes[0]?.mensaje ?? generico);
      return;
    }
    const r = await refrescarEstadoGeneral(cuit);
    if (r.estado === null && r.noDisponible) {
      setErrorArca(generico);
    } else if (r.estado === null || r.estado.onboarding?.paso === 'consulta_no_disponible') {
      // No se sabe si llegó: no se ofrece la clave, se sigue consultando.
      setSinConfirmar(generico);
      setPoleando(true);
      setPollTardando(false);
    } else {
      resolverEnvio(r.estado, generico);
    }
  }

  /** Con el avance a la vista: llegó si hay algo en curso o si cambió respecto de antes de mandar. */
  function resolverEnvio(estado: EstadoAfip, generico: string) {
    const onboarding = estado.onboarding ?? null;
    const llego =
      onboarding !== null && (!onboarding.terminado || firmaDelAvance(onboarding) !== antesDelEnvio.current);
    if (!llego) {
      setErrorArca(generico);
    } else if (onboarding.paso === 'habilitado') {
      setMostrarFormularioArca(false);
    }
  }

  /** Un solo pedido a la vez, sea cual sea el botón. */
  async function unoPorVez(pedido: () => Promise<void>) {
    if (enviando.current) return;
    enviando.current = true;
    antesDelEnvio.current = ultimoOnboarding.current;
    setEnviandoArca(true);
    setErrorArca(null);
    try {
      await pedido();
    } finally {
      enviando.current = false;
      setEnviandoArca(false);
    }
  }

  async function pedirComprobacion(ambiente: AmbienteAfip) {
    try {
      const res = await comprobarArca({ cuit, ambiente });
      if (res.status === 'no_disponible') {
        setErrorArca(NO_DISPONIBLE_ARCA);
        return;
      }
      seguirAlta(res.mensaje);
    } catch (e) {
      await falloDeEnvio(e, 'No pudimos comprobar tu cuenta. Probá de nuevo.');
    }
  }

  function comprobarHandler(ambiente: AmbienteAfip) {
    return unoPorVez(() => pedirComprobacion(ambiente));
  }

  /** `accion: punto_venta`: guarda el número sobre el perfil ya guardado y comprueba. */
  function guardarPuntoYComprobar(ambiente: AmbienteAfip) {
    return unoPorVez(async () => {
      const numero = aNumero(puntoVentaManual);
      try {
        const res = await guardarPerfil(pedidoDePerfil(cuit, perfilGuardado, numero));
        if (res.status === 'no_disponible') {
          setErrorArca(NO_DISPONIBLE_ARCA);
          return;
        }
      } catch (e) {
        await falloDeEnvio(e, 'No pudimos guardar el punto de venta. Probá de nuevo.');
        return;
      }
      setPerfilGuardado((prev) => ({ ...prev, puntoVenta: String(numero) }));
      setCamposPerfil((prev) => ({ ...prev, puntoVenta: String(numero) }));
      setPuntoVentaManual('');
      await pedirComprobacion(ambiente);
    });
  }

  function vincularArcaHandler() {
    return unoPorVez(async () => {
      // La clave sale por `conectarArca` desde esta copia; el campo se vacía ya, no cuando resuelve.
      const claveEnviada = claveArca;
      setClaveArca('');
      // Queda fijado lo que se leyó: si el alta falla a medias, «Rehacer» repite este ambiente.
      setAmbienteObjetivo(ambienteDestino);
      try {
        const res = await conectarArca({
          cuit,
          usuario: cuit,
          claveFiscal: claveEnviada,
          ambiente: ambienteDestino ?? undefined,
        });
        if (res.status === 'no_disponible') {
          setErrorArca(NO_DISPONIBLE_ARCA);
          return;
        }
        seguirAlta(res.mensaje);
      } catch (e) {
        await falloDeEnvio(e, 'No pudimos iniciar la vinculación. Probá de nuevo.');
      }
    });
  }

  useEffect(() => {
    if (!poleando) return;
    let activo = true;
    let ticks = 0;
    const TOPE_TICKS = Math.ceil(TOPE_ESPERA_MS / INTERVALO_POLL_MS);

    const consultar = async () => {
      const res = await refrescarEstadoGeneral(cuit);
      if (!activo) return;
      if (res.estado === null) {
        if (res.noDisponible) {
          setErrorArca(NO_DISPONIBLE_ARCA);
          setSinConfirmar(null);
          setPoleando(false);
        }
        return;
      }
      // Con la cuenta ya vinculada, o sin saber si un pedido llegó, cortar dejaría la pantalla afirmando algo
      // que no sabe: ahí se sigue consultando.
      if (res.estado.onboarding?.paso === 'consulta_no_disponible') {
        if (sinConfirmar === null && !res.estado.conectado) setPoleando(false);
        return;
      }
      if (sinConfirmar !== null) {
        setSinConfirmar(null);
        resolverEnvio(res.estado, sinConfirmar);
        if (res.estado.onboarding == null || res.estado.onboarding.terminado) setPoleando(false);
        return;
      }
      if (res.estado.onboarding?.terminado) {
        setPoleando(false);
        setAvisoAlta(null);
        if (res.estado.onboarding.paso === 'habilitado') {
          setMostrarFormularioArca(false);
        }
      }
    };

    void consultar();
    const intervalo = setInterval(() => {
      ticks += 1;
      if (ticks >= TOPE_TICKS) {
        setPollTardando(true);
        setPoleando(false);
        return;
      }
      void consultar();
    }, INTERVALO_POLL_MS);

    return () => {
      activo = false;
      clearInterval(intervalo);
    };
  }, [poleando, cuit, intentoPoll, sinConfirmar, refrescarEstadoGeneral]);

  const onboardingActual = estadoGeneral?.onboarding ?? null;
  const conectado = estadoGeneral?.conectado === true;
  /** E1.177: el avance sale de lo que contesta el servidor, no de lo que se tocó en esta pantalla. */
  const enCurso =
    onboardingActual != null && !onboardingActual.terminado && onboardingActual.paso !== 'consulta_no_disponible';
  useEffect(() => {
    if (!enCurso) return;
    // El pedido llegó tarde: lo que se había dicho que no arrancó, arrancó.
    setErrorArca(null);
    setPoleando(true);
    setPollTardando(false);
  }, [enCurso]);

  const fallido = onboardingActual?.paso === 'fallido';
  const accion = onboardingActual?.accion ?? null;
  const puedeFacturar = estadoGeneral?.puedeFacturar === true;
  /** El hecho gana sobre el último intento; si no puede facturar y hay algo para hacer, se ofrece. */
  const mostrarFalla = fallido && (!conectado || (accion !== null && !puedeFacturar));

  // Si ya factura, sólo mientras se sigue algo: al abrir, manda el resumen.
  const consultaNoDisponible =
    (conectado ? poleando || !puedeFacturar : !poleando) && onboardingActual?.paso === 'consulta_no_disponible';

  // -------------------------------------------------------------------------------------------
  // Bloque 3 -- Ambiente.
  // -------------------------------------------------------------------------------------------
  const ambientesVinculados = estadoGeneral?.ambientesVinculados;
  // El ambiente al que va a vincular el formulario, y el que viaja en el pedido: el elegido; si no hay,
  // el primero sin vincular. Con todo vinculado, el activo.
  const ambientePendiente =
    ambientesVinculados != null ? ambientesVisibles.find((e) => !ambientesVinculados.includes(e)) : undefined;
  const delAdmin = ambientesVinculados != null ? (estadoGeneral?.ambiente ?? null) : null;
  const ambienteDestino: AmbienteAfip | null = ambienteObjetivo ?? ambientePendiente ?? (esAdmin ? delAdmin : 'prod');

  const ambienteDelAlta: AmbienteAfip =
    onboardingActual?.ambiente ?? ambienteObjetivo ?? estadoGeneral?.ambiente ?? 'prod';
  /** Los botones de la falla dejan activo ese ambiente: si no es el actual, se dice cuál es. */
  const fallaDeOtroAmbiente =
    conectado && onboardingActual?.ambiente != null && onboardingActual.ambiente !== estadoGeneral?.ambiente
      ? onboardingActual.ambiente
      : null;
  /** Comprobar cambia el ambiente activo: como aviso al pie sólo se ofrece para el que ya está activo. */
  const avisoConBotones =
    accion !== null && (onboardingActual?.ambiente == null || onboardingActual.ambiente === estadoGeneral?.ambiente);

  /** El botón sale de `accion`, que decide el servidor. */
  function accionesDeFalla() {
    if (accion === 'comprobar') {
      return (
        <div className="afip-setup-bloque__acciones" data-testid="afip-arca-progreso-botones">
          <Button
            data-testid="afip-arca-comprobar"
            disabled={enviandoArca}
            onClick={() => void comprobarHandler(ambienteDelAlta)}
          >
            Comprobar de nuevo
          </Button>
          <Button
            variant="cancel"
            data-testid="afip-arca-clave-de-nuevo"
            onClick={() => reintentarSinCambiarDatos(onboardingActual?.ambiente)}
          >
            Escribir la clave de nuevo
          </Button>
        </div>
      );
    }
    if (accion === 'punto_venta') {
      return (
        <>
          {PASOS_PUNTO_DE_VENTA.map((paso) => (
            <p key={paso} className="afip-setup-bloque__texto">
              {paso}
            </p>
          ))}
          <label className="afip-setup-bloque__campo">
            <span className="afip-setup-bloque__etiqueta">Punto de venta</span>
            <input
              data-testid="afip-arca-punto-venta"
              type="text"
              inputMode="numeric"
              value={puntoVentaManual}
              onChange={(e) => setPuntoVentaManual(e.target.value)}
            />
          </label>
          <div className="afip-setup-bloque__acciones" data-testid="afip-arca-progreso-botones">
            <Button
              data-testid="afip-arca-comprobar-punto"
              disabled={enviandoArca || puntoVentaManual.trim() === ''}
              onClick={() => void guardarPuntoYComprobar(ambienteDelAlta)}
            >
              Comprobar
            </Button>
          </div>
        </>
      );
    }
    // `clave`, o servidor anterior («Rehacer», desde el paso 1).
    return (
      <div className="afip-setup-bloque__acciones" data-testid="afip-arca-progreso-botones">
        <Button
          data-testid="afip-arca-rehacer"
          onClick={() =>
            accion === 'clave'
              ? reintentarSinCambiarDatos(onboardingActual?.ambiente)
              : iniciarAltaPara(ambienteObjetivo)
          }
        >
          {accion === 'clave' ? 'Escribir la clave de nuevo' : 'Rehacer'}
        </Button>
      </div>
    );
  }

  /** Es un dato guardado: vale también durante una renovación. */
  const lineaFacturas =
    puedeFacturar && puntoVentaServidor != null ? (
      <p className="afip-setup-bloque__texto" data-testid="afip-arca-conectado-punto-venta">
        Facturás con el punto de venta {puntoVentaServidor}.
      </p>
    ) : null;

  const lineaErrorArca = errorArca ? (
    <p className="afip-setup-bloque__error" data-testid="afip-arca-error">
      {errorArca}
    </p>
  ) : null;

  // -------------------------------------------------------------------------------------------
  // Render.
  // -------------------------------------------------------------------------------------------
  return (
    <div ref={foco} className="afip-setup-screen" data-testid="pantalla-afip-setup">
      <h1 className="afip-setup-screen__title">Facturación ARCA</h1>

      {/* ---------------------------- Bloque 1 -- Perfil fiscal ---------------------------- */}
      <section className="afip-setup-bloque" data-testid="afip-bloque-perfil">
        <h2 className="afip-setup-bloque__titulo">1. Perfil fiscal</h2>

        {cuitBloqueado ? (
          <div className="afip-setup-cuit-fijo">
            <span className="afip-setup-cuit-fijo__valor" data-testid="afip-perfil-cuit-fijo">
              CUIT {formatearCuit(cuit)}
            </span>
            {/* Vinculado con ARCA: el CUIT no se cambia desde la app (implicancia fiscal, no
                preferencia de UI -- decisión del operador, BL-V27). Por eso acá no hay ningún
                control, sólo el chip de estado.
                `Badge` no reenvía props DOM extra (`data-testid` incluido) a su `<span>` -- envolver
                acá, en vez de tocar el primitivo compartido del design-system (otras sesiones lo
                usan en paralelo). */}
            <span data-testid="afip-perfil-cuit-bloqueado">
              <Badge variant="neutral">Bloqueado</Badge>
            </span>
          </div>
        ) : (
          <label className="afip-setup-bloque__campo">
            <span className="afip-setup-bloque__etiqueta">CUIT</span>
            <input
              data-testid="afip-perfil-cuit"
              type="text"
              inputMode="numeric"
              value={cuit}
              onChange={(e) => setCuit(e.target.value.replace(/\D/g, '').slice(0, 11))}
              maxLength={11}
            />
            {erroresPerfil.cuit && (
              <p className="afip-setup-bloque__error" data-testid="afip-perfil-cuit-error">
                {erroresPerfil.cuit}
              </p>
            )}
          </label>
        )}

        <label className="afip-setup-bloque__campo">
          <span className="afip-setup-bloque__etiqueta">Razón social</span>
          <input
            data-testid="afip-perfil-razon-social"
            type="text"
            value={camposPerfil.razonSocial}
            onChange={(e) => actualizarCampoPerfil('razonSocial', e.target.value)}
          />
          {erroresPerfil.razon_social && <p className="afip-setup-bloque__error">{erroresPerfil.razon_social}</p>}
        </label>

        <label className="afip-setup-bloque__campo">
          <span className="afip-setup-bloque__etiqueta">Domicilio comercial</span>
          <input
            data-testid="afip-perfil-domicilio"
            type="text"
            value={camposPerfil.domicilioComercial}
            onChange={(e) => actualizarCampoPerfil('domicilioComercial', e.target.value)}
          />
          {erroresPerfil.domicilio_comercial && (
            <p className="afip-setup-bloque__error">{erroresPerfil.domicilio_comercial}</p>
          )}
        </label>

        <label className="afip-setup-bloque__campo">
          <span className="afip-setup-bloque__etiqueta">Condición IVA</span>
          <select
            data-testid="afip-perfil-condicion-iva"
            value={camposPerfil.condicionIva}
            onChange={(e) => actualizarCampoPerfil('condicionIva', e.target.value as CondicionIvaEmisor)}
          >
            {opcionesCondicionIva(camposPerfil.condicionIva).map((o) => (
              <option key={o.valor} value={o.valor}>{o.etiqueta}</option>
            ))}
          </select>
          <p className="afip-setup-bloque__ayuda" data-testid="afip-perfil-condicion-iva-aviso">
            {TEXTO_CONDICION_IVA_NO_DISPONIBLE}
          </p>
          {erroresPerfil.condicion_iva && <p className="afip-setup-bloque__error">{erroresPerfil.condicion_iva}</p>}
        </label>

        <label className="afip-setup-bloque__campo">
          <span className="afip-setup-bloque__etiqueta">Ingresos brutos</span>
          <input
            data-testid="afip-perfil-ingresos-brutos"
            type="text"
            inputMode="numeric"
            value={camposPerfil.ingresosBrutos}
            onChange={(e) => actualizarCampoPerfil('ingresosBrutos', e.target.value)}
          />
          {erroresPerfil.ingresos_brutos && <p className="afip-setup-bloque__error">{erroresPerfil.ingresos_brutos}</p>}
        </label>

        <label className="afip-setup-bloque__campo">
          <span className="afip-setup-bloque__etiqueta">Inicio de actividades</span>
          <input
            data-testid="afip-perfil-inicio-actividades"
            type="date"
            value={camposPerfil.inicioActividades}
            onChange={(e) => actualizarCampoPerfil('inicioActividades', e.target.value)}
          />
          {erroresPerfil.inicio_actividades && (
            <p className="afip-setup-bloque__error">{erroresPerfil.inicio_actividades}</p>
          )}
        </label>

        {puntoVentaServidor === undefined || puntoVentaAlAbrir !== null ? (
          <label className="afip-setup-bloque__campo">
            <span className="afip-setup-bloque__etiqueta">Punto de venta</span>
            <input
              data-testid="afip-perfil-punto-venta"
              type="text"
              inputMode="numeric"
              value={camposPerfil.puntoVenta}
              onChange={(e) => actualizarCampoPerfil('puntoVenta', e.target.value)}
            />
            {erroresPerfil.punto_venta && <p className="afip-setup-bloque__error">{erroresPerfil.punto_venta}</p>}
          </label>
        ) : puntoVentaServidor === null ? (
          <p
            className="afip-setup-bloque__texto afip-setup-bloque__texto--tenue"
            data-testid="afip-perfil-punto-venta-automatico"
          >
            Punto de venta: lo buscamos o lo creamos al vincular
          </p>
        ) : (
          <div className="afip-setup-cuit-fijo">
            <span className="afip-setup-bloque__texto" data-testid="afip-perfil-punto-venta-actual">
              Punto de venta: {puntoVentaServidor}
            </span>
            <Button
              variant="cancel"
              data-testid="afip-perfil-punto-venta-cambiar"
              onClick={() => {
                const actual = String(puntoVentaServidor);
                actualizarCampoPerfil('puntoVenta', actual);
                setPuntoVentaAlAbrir(actual);
              }}
            >
              Cambiar
            </Button>
          </div>
        )}

        {estadoPerfil === 'cargando' && (
          <p className="afip-setup-bloque__texto afip-setup-bloque__texto--tenue" data-testid="afip-perfil-cargando">
            Cargando tu perfil…
          </p>
        )}
        {estadoPerfil === 'no_disponible' && (
          <p
            className="afip-setup-bloque__texto afip-setup-bloque__texto--tenue"
            data-testid="afip-perfil-no-disponible"
          >
            La configuración fiscal todavía no está disponible.
          </p>
        )}
        {estadoPerfil === 'error' && (
          <p className="afip-setup-bloque__error" data-testid="afip-perfil-error">
            No pudimos guardar tu perfil. Revisá los datos e intentá de nuevo.
          </p>
        )}

        <div className="afip-setup-bloque__acciones" data-testid="afip-perfil-botones">
          <Button
            onClick={() => void guardarPerfilHandler()}
            disabled={estadoPerfil === 'enviando' || cuit.length !== 11}
            data-testid="afip-perfil-guardar"
          >
            {estadoPerfil === 'enviando' ? 'Guardando…' : 'Guardar perfil'}
          </Button>
        </div>
      </section>

      {/* ---------------------------- Bloque 2 -- Conectar con ARCA ---------------------------- */}
      <section className="afip-setup-bloque" data-testid="afip-bloque-arca">
        <h2 className="afip-setup-bloque__titulo">2. Conectar con ARCA</h2>

        {poleando || pollTardando || sinConfirmar !== null || consultaNoDisponible || mostrarFalla ? (
          <div data-testid="afip-arca-progreso">
            {!consultaNoDisponible && lineaFacturas}
            {sinConfirmar !== null && !pollTardando ? (
              <p className="afip-setup-bloque__texto" data-testid="afip-arca-progreso-sin-confirmar">
                No pudimos confirmar si el pedido llegó. Seguimos consultando: todavía no vuelvas a mandarlo.
              </p>
            ) : consultaNoDisponible ? (
              <>
                <p
                  className="afip-setup-bloque__texto afip-setup-bloque__texto--peligro"
                  data-testid="afip-arca-progreso-no-consulta"
                >
                  No pude consultar el estado de tu vinculación con ARCA. Eso no significa que haya
                  fallado: probá de nuevo en unos segundos.
                </p>
                <div className="afip-setup-bloque__acciones" data-testid="afip-arca-progreso-botones">
                  <Button
                    data-testid="afip-arca-reintentar"
                    onClick={() => {
                      setPoleando(true);
                      setIntentoPoll((n) => n + 1);
                    }}
                  >
                    Reintentar
                  </Button>
                </div>
              </>
            ) : pollTardando ? (
              <>
                <p className="afip-setup-bloque__texto" data-testid="afip-arca-progreso-tardando">
                  Está tardando más de lo normal. El alta ante ARCA puede demorar varios minutos,
                  pero esto ya superó los 40 minutos.
                </p>
                <div className="afip-setup-bloque__acciones" data-testid="afip-arca-progreso-botones">
                  <Button
                    data-testid="afip-arca-reintentar"
                    onClick={() => {
                      setPollTardando(false);
                      setPoleando(true);
                      setIntentoPoll((n) => n + 1);
                    }}
                  >
                    Reintentar
                  </Button>
                </div>
              </>
            ) : fallido && !poleando ? (
              <>
                {fallaDeOtroAmbiente != null && (
                  <p className="afip-setup-bloque__texto" data-testid="afip-arca-progreso-ambiente">
                    {ETIQUETA_AMBIENTE[fallaDeOtroAmbiente]}
                  </p>
                )}
                <p
                  className="afip-setup-bloque__texto afip-setup-bloque__texto--peligro"
                  data-testid="afip-arca-progreso-fallido"
                >
                  {accion !== null
                    ? (onboardingActual?.motivo ?? COPY_PASO_ONBOARDING.fallido)
                    : `${COPY_PASO_ONBOARDING.fallido}${onboardingActual?.motivo ? ` ${onboardingActual.motivo}` : ''}`}
                </p>
                {accionesDeFalla()}
              </>
            ) : (
              <>
                {avisoAlta != null && (
                  <p className="afip-setup-bloque__texto" data-testid="afip-arca-progreso-aviso">
                    {avisoAlta}
                  </p>
                )}
                <p className="afip-setup-bloque__texto" data-testid="afip-arca-progreso-paso">
                  {copyPaso(onboardingActual?.paso ?? 'iniciado')}
                </p>
              </>
            )}
            {lineaErrorArca}
          </div>
        ) : !mostrarFormularioArca && conectado ? (
          <div data-testid="afip-arca-conectado">
            <p className="afip-setup-bloque__texto afip-setup-bloque__texto--exito">
              Tu cuenta ya está vinculada con ARCA
              {estadoGeneral?.ambiente ? ` en ${ETIQUETA_AMBIENTE[estadoGeneral.ambiente]}` : ''}.
            </p>
            {lineaFacturas}
            {fallido && (
              <p
                className="afip-setup-bloque__texto afip-setup-bloque__texto--tenue"
                data-testid="afip-arca-conectado-aviso-fallo"
              >
                Tu último intento de vincular no se completó, pero la vinculación que ya tenías
                sigue funcionando.{accion !== null && onboardingActual?.motivo ? ` ${onboardingActual.motivo}` : ''}
              </p>
            )}
            {fallido && avisoConBotones && accionesDeFalla()}
            {lineaErrorArca}
            <div className="afip-setup-bloque__acciones" data-testid="afip-arca-conectado-botones">
              <Button variant="cancel" data-testid="afip-arca-reconectar" onClick={() => iniciarAltaPara(null)}>
                Vincular otro ambiente
              </Button>
            </div>
          </div>
        ) : (
          <>
            {pasoArca === 1 && (
              <div data-testid="afip-arca-paso-1">
                {ambienteDestino != null && (
                  <p className="afip-setup-bloque__texto">Vas a vincular en {ETIQUETA_AMBIENTE[ambienteDestino]}.</p>
                )}
                <label className="afip-setup-bloque__campo">
                  <span className="afip-setup-bloque__etiqueta">CUIT</span>
                  <input
                    data-testid="afip-arca-cuit"
                    type="text"
                    inputMode="numeric"
                    value={cuit}
                    onChange={(e) => setCuit(e.target.value.replace(/\D/g, '').slice(0, 11))}
                    maxLength={11}
                  />
                </label>
                <div className="afip-setup-bloque__acciones" data-testid="afip-arca-paso-1-botones">
                  <Button
                    data-testid="afip-arca-paso-1-continuar"
                    disabled={cuit.length !== 11}
                    onClick={() => setPasoArca(2)}
                  >
                    Continuar
                  </Button>
                </div>
              </div>
            )}

            {pasoArca === 2 && (
              <div data-testid="afip-arca-paso-2">
                <p className="afip-setup-bloque__texto">
                  Vas a vincular el CUIT {formatearCuit(cuit)} con ARCA
                  {ambienteDestino != null ? ` en ${ETIQUETA_AMBIENTE[ambienteDestino]}` : ''}.
                </p>
                <div className="afip-setup-bloque__acciones" data-testid="afip-arca-paso-2-botones">
                  <Button variant="cancel" data-testid="afip-arca-paso-2-cancelar" onClick={() => setPasoArca(1)}>
                    Cancelar
                  </Button>
                  <Button data-testid="afip-arca-paso-2-confirmar" onClick={() => setPasoArca(3)}>
                    Confirmar
                  </Button>
                </div>
              </div>
            )}

            {pasoArca === 3 && (
              <div data-testid="afip-arca-paso-3">
                <label className="afip-setup-bloque__campo">
                  <span className="afip-setup-bloque__etiqueta">Clave fiscal</span>
                  <input
                    data-testid="afip-arca-clave"
                    type="password"
                    value={claveArca}
                    onChange={(e) => setClaveArca(e.target.value)}
                  />
                  <p className="afip-setup-bloque__texto afip-setup-bloque__texto--tenue">{AVISO_CLAVE}</p>
                </label>
                {lineaErrorArca}
                <div className="afip-setup-bloque__acciones" data-testid="afip-arca-paso-3-botones">
                  <Button
                    variant="cancel"
                    data-testid="afip-arca-paso-3-atras"
                    disabled={enviandoArca}
                    onClick={() => setPasoArca(2)}
                  >
                    Atrás
                  </Button>
                  <Button
                    data-testid="afip-arca-vincular"
                    disabled={enviandoArca || claveArca === ''}
                    onClick={() => void vincularArcaHandler()}
                  >
                    {enviandoArca ? 'Vinculando…' : 'Vincular'}
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </section>

      {/* ---------------------------------- Bloque 3 -- Ambiente ---------------------------- */}
      <section className="afip-setup-bloque" data-testid="afip-bloque-ambiente">
        <h2 className="afip-setup-bloque__titulo">3. Ambiente</h2>
        <p className="afip-setup-bloque__texto afip-setup-bloque__texto--tenue">
          {esAdmin
            ? 'Homologación — facturas de prueba, sin efecto fiscal. Producción — comprobantes fiscales reales.'
            : 'Producción — comprobantes fiscales reales.'}
        </p>

        {ambientesVinculados == null ? (
          <p
            className="afip-setup-bloque__texto afip-setup-bloque__texto--tenue"
            data-testid="afip-ambiente-no-disponible"
          >
            {estadoGeneralNoDisponible
              ? 'La configuración de ARCA todavía no está disponible.'
              : 'Todavía no sabemos qué ambientes tenés vinculados. Vinculá tu cuenta con ARCA arriba y volvé acá.'}
          </p>
        ) : (
          <div className="afip-setup-ambiente-lista" data-testid="afip-ambiente-lista">
            {ambientesVisibles.map((env) => {
              const vinculado = ambientesVinculados.includes(env);
              const activo = estadoGeneral?.ambiente === env;
              return (
                <div
                  key={env}
                  data-testid={`afip-ambiente-${env}`}
                  className={
                    'afip-setup-ambiente-chip' + (activo ? ' afip-setup-ambiente-chip--activo' : '')
                  }
                >
                  <span className="afip-setup-ambiente-chip__nombre">{ETIQUETA_AMBIENTE[env]}</span>
                  {vinculado ? (
                    activo ? (
                      <span className="afip-setup-ambiente-chip__estado">Activo</span>
                    ) : (
                      <button
                        type="button"
                        className="afip-setup-ambiente-chip__accion"
                        data-testid={`afip-ambiente-${env}-usar`}
                        disabled={cambiandoAmbiente !== null}
                        onClick={() => void usarAmbiente(env)}
                      >
                        {cambiandoAmbiente === env ? 'Cambiando…' : 'Usar este'}
                      </button>
                    )
                  ) : (
                    <button
                      type="button"
                      className="afip-setup-ambiente-chip__accion"
                      data-testid={`afip-ambiente-${env}-vincular`}
                      onClick={() => iniciarAltaPara(env)}
                    >
                      Vincular
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {errorAmbiente != null && (
          <p className="afip-setup-bloque__error" data-testid="afip-ambiente-error">
            {errorAmbiente}
          </p>
        )}
      </section>

      {/* ------------------------- Bloque 4 -- Copia en Drive ---------------------------------- */}
      <section className="afip-setup-bloque" data-testid="afip-bloque-drive">
        <h2 className="afip-setup-bloque__titulo">4. Copia en tu Drive</h2>
        <p className="afip-setup-bloque__texto afip-setup-bloque__texto--tenue">
          Guardá una copia de cada factura en tu Google Drive. El link de ARCA vence a las 24 horas;
          el de tu Drive no.
        </p>

        <label className="afip-setup-bloque__campo">
          <span className="afip-setup-bloque__etiqueta">Guardar mis facturas en Drive</span>
          <select
            data-testid="afip-drive-toggle"
            // DRIVETOGGLE: sin Drive conectado (DRIVECERO) el toggle queda apagado y no interactivo.
            // Se muestra «no» aunque el perfil guarde `true`: si no, quedaría un «sí» que no se puede apagar.
            value={guardarEnDrive && estadoGeneral?.driveConectado === true ? 'si' : 'no'}
            disabled={estadoGeneral?.driveConectado !== true}
            onChange={(e) => void cambiarGuardadoEnDrive(e.target.value === 'si')}
          >
            {OPCIONES_DRIVE.map((o) => (
              <option key={o.valor} value={o.valor}>{o.etiqueta}</option>
            ))}
          </select>
        </label>

        {guardandoAjuste && (
          <p
            className="afip-setup-bloque__texto afip-setup-bloque__texto--tenue"
            data-testid="afip-drive-guardando"
          >
            Guardando…
          </p>
        )}

        {errorAjuste === 'sin_perfil' && (
          <p className="afip-setup-bloque__texto" data-testid="afip-drive-sin-perfil">
            Primero completá tus datos fiscales acá arriba y guardá el perfil. Después vas a poder
            activar la copia en Drive.
          </p>
        )}
        {errorAjuste === 'error' && (
          <p className="afip-setup-bloque__error" data-testid="afip-drive-error">
            No pudimos guardar el ajuste. Probá de nuevo.
          </p>
        )}

        {guardarEnDrive && estadoGeneral?.driveConectado === true && (
          <p
            className="afip-setup-bloque__texto afip-setup-bloque__texto--exito"
            data-testid="afip-drive-conectado"
          >
            Google Drive está conectado. Cada factura nueva va a quedar guardada ahí.
          </p>
        )}
        {guardarEnDrive && estadoGeneral?.driveConectado === false && (
          <p className="afip-setup-bloque__texto" data-testid="afip-drive-desconectado">
            La copia en Drive no está disponible por ahora. Las facturas se emiten igual, sin copia.
          </p>
        )}
        {guardarEnDrive && estadoGeneral?.driveConectado == null && (
          <p
            className="afip-setup-bloque__texto afip-setup-bloque__texto--tenue"
            data-testid="afip-drive-requiere-conexion"
          >
            No pudimos verificar tu Google Drive. La factura se emite igual, y si no queda copia te
            avisamos.
          </p>
        )}
      </section>
    </div>
  );
}
