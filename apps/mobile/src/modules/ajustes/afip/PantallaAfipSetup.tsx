import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { Pressable } from 'react-native-gesture-handler';

import {
  ErrorValidacionFiscal,
  cambiarAmbiente,
  CATEGORIAS_MONOTRIBUTO,
  CONDICIONES_IVA_NO_DISPONIBLES,
  comprobarArca,
  conectarArca,
  estadoAfip,
  TEXTO_CONDICION_IVA_NO_DISPONIBLE,
  guardarAjustesAfip,
  guardarPerfil,
  leerPerfil,
  type AmbienteAfip,
  type CausaFalloOnboarding,
  type CondicionIvaEmisor,
  type EstadoAfip,
} from '@copiloto/core';

import { guardarCuitCacheado, leerCuitCacheado } from '../../afip/cuitCache';
import { SinGuardar } from '../../../navegacion/useSinGuardar';
import {
  CampoFecha,
  CampoNumero,
  CampoSecreto,
  CampoSelect,
  CampoTexto,
  FilaBotones,
  ScrollFormulario,
  type OpcionSelect,
} from '../../../theme/glass/campos';
import { elevacion } from '../../../theme/BloqueCifra';
import { Glifo } from '../../../theme/glass/Glifo';
import { MarcoGlass } from '../../../theme/glass/MarcoGlass';

// Subtítulo del mapa (index.html:2306, §afip). El test lo lee de ahí y lo compara: no copia el literal.
const SUBTITULO_AFIP = 'Tus datos fiscales y el vínculo con ARCA. Sin esto no se puede facturar.';
import { useTema } from '../../../theme/ThemeProvider';
import { AvisoReintentar } from '../../../theme/AvisoReintentar';
import { pressableStyle } from '../../../theme/glass/presion';
import { useSession } from '../../auth';

/**
 * `PantallaAfipSetup` — F5: perfil fiscal + alta ante ARCA + selector de ambiente.
 *
 * Molde: `docs/copiloto-emprendedor/2026-07-21-plan-ui-facturacion-afip.md` §5 (la especificación) y
 * `coordinacion/2026-07-21_respuesta_backend-a-frontend-afip.md` §3 (el modelo de ambiente). Todo lo
 * que esta pantalla sabe del backend sale de `@copiloto/core` (`api/afip.ts`) -- ningún `fetch`, ningún
 * código HTTP, ninguna URL acá (regla del plan §2).
 *
 * **Tres bloques, un solo `ScrollFormulario`** -- que por dentro es el `ScrollView` de
 * `react-native-gesture-handler`, no el de `react-native`: esta pantalla vive DENTRO del
 * `GestureDetector` de `MarcoGlass` (el Pan que cierra el vidrio), y un `ScrollView` nativo compite
 * por el mismo dedo (ver el docstring de `PantallaApps.tsx`, que documenta el bug ya cazado en
 * device: *"el glass de apps no se puede deslizar hacia abajo"*).
 *
 * 🔴 `ScrollFormulario` y no un `ScrollView` pelado **porque el teclado tapaba los campos** y no había
 * cómo llegar a ellos (reportado en device por el operador, 2026-07-21, justo al intentar el alta de
 * ARCA: el campo de clave está cerca del fondo). Revela el campo que recibe el foco; la otra mitad
 * —hacer que el área se achique cuando entra el teclado— vive en `MarcoGlass`.
 *
 * 🔴 **El CUIT es UN solo estado, compartido por los tres bloques.** El perfil fiscal, el alta ARCA y
 * el ambiente son todos atributos del MISMO CUIT -- no hay "un CUIT del perfil" y "otro CUIT de ARCA".
 * Se cachea vía `modules/afip/cuitCache` -- el MISMO módulo que lee `PantallaFacturacion`, a propósito:
 * esta pantalla lo escribe al guardar el perfil o completar el alta, y Facturación lo lee para su
 * primera pintura. Nació duplicado en las dos pantallas (se construyeron en paralelo) y se unificó
 * apenas se detectó: dos copias de la misma clave de almacenamiento divergen solas, y el día que una
 * cambie el string la otra deja de encontrar el dato **sin ningún error**.
 *
 * La caché es sólo una OPTIMIZACIÓN de primera pintura. La fuente de verdad es `estadoAfip()`, que
 * desde el 2026-07-21 devuelve `cuit` resuelto por el backend con `primer_cuit()` -- si la caché y el
 * backend difieren, gana el backend.
 */

/** `paso` que el backend devuelve cuando no pudo consultar el alta (SM-N55, `web.PASO_CONSULTA_NO_DISPONIBLE`). */
const PASO_CONSULTA_NO_DISPONIBLE = 'consulta_no_disponible';

/** Ritmo del polling de `estadoAfip` durante el alta ARCA -- ver §5 del plan ("cada 3 s"). */
const INTERVALO_POLL_MS = 3000;

/** Corte honesto del polling: cubre los 15 minutos del alta y los 21 de la comprobación (E1.177). Pasado
 *  esto, se avisa y se ofrece consultar en vez de girar para siempre. */
const TOPE_ESPERA_MS = 40 * 60 * 1000;

/** SM-N35 — lo que dice el campo cuando se toca Guardar con la fecha de inicio sin cerrar. */
const MENSAJE_FECHA_INCOMPLETA = 'Completá la fecha entera (DD/MM/AAAA).';

const TODAS_LAS_CONDICIONES_IVA: OpcionSelect[] = [
  { valor: 'monotributo', etiqueta: 'Monotributo' },
  { valor: 'responsable_inscripto', etiqueta: 'Responsable inscripto' },
  { valor: 'exento', etiqueta: 'Exento' },
];

/** SM-E1 — el selector NO ofrece lo que el backend rechaza con 422 (`CONDICIONES_IVA_NO_DISPONIBLES`).
 *  Excepción: un perfil ya guardado con esa condición la conserva, para que el select no muestre otra
 *  distinta de la que el estado realmente tiene (y que guardar mande una que el usuario no eligió). */
export function opcionesCondicionIva(actual: string): OpcionSelect[] {
  return TODAS_LAS_CONDICIONES_IVA.filter(
    (o) => !CONDICIONES_IVA_NO_DISPONIBLES.includes(o.valor as CondicionIvaEmisor) || o.valor === actual,
  );
}

/** SM-N35 — `''` = «Sin definir»: el fail-soft es el estado por defecto. */
export const OPCIONES_CATEGORIA_MONOTRIBUTO: OpcionSelect[] = [
  { valor: '', etiqueta: 'Sin definir' },
  // Sólo la letra (Martin 15/11): el rótulo de arriba ya dice «Categoría de monotributo», y once veces
  // «Categoría X» llenaban cuatro renglones de pantalla.
  ...CATEGORIAS_MONOTRIBUTO.map((c) => ({ valor: c, etiqueta: c })),
];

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

/** Unión ABIERTA del lado del core (`PasoOnboarding`) -- un paso desconocido no puede dejar a la UI
 *  sin texto: cae acá en vez de romper o mostrar un string crudo del backend. */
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

/** `20123456786` -> `20-12345678-6`. Sólo cosmético (confirmación del paso 2) -- lo que se manda al
 *  backend son los dígitos crudos, tal cual los tipeó el usuario. */
function formatearCuit(digitos: string): string {
  const d = digitos.replace(/\D/g, '').slice(0, 11);
  if (d.length < 11) return d;
  return `${d.slice(0, 2)}-${d.slice(2, 10)}-${d.slice(10)}`;
}

/**
 * Los dos ambientes, con su copy humano.
 *
 * 🔴 **La clave es el valor del CONTRATO (`dev`/`prod`), no el nombre lindo.** Al construir esta
 * pantalla se detectaron dos defectos reales en `@copiloto/core` que hicieron falta arreglar antes de
 * poder escribir este bloque sin workarounds, y vale dejarlos anotados porque los dos eran silenciosos:
 *
 *   1. `ConectarArcaRequest.ambiente` estaba tipado `'homologacion'|'produccion'`. El backend usa
 *      `'dev'`/`'prod'`, y pydantic ignora las claves que no entiende: la app habría mandado un valor
 *      que el backend descarta **sin error**, dejando el alta en el ambiente equivocado.
 *   2. `estadoAfip` armaba un objeto literal de 5 claves y descartaba `ambiente`/`ambientes_vinculados`
 *      antes de que esta pantalla los viera — o sea el bloque habría quedado degradado para siempre,
 *      incluso con el backend ya arreglado.
 *
 * Ambos corregidos en `packages/core/src/api/afip.ts` con tests de regresión. Por eso acá no hay
 * traductor ni `as`: se lee el contrato directo.
 */
const TEXTO_CAUSA_FALLO: Record<CausaFalloOnboarding, string> = {
  dato: 'Es un dato que cargaste: revisalo y probá de nuevo.',
  servicio: 'No es un dato tuyo: es un problema del servicio. No hace falta que cambies nada.',
  desconocida: 'No pudimos determinar si es un dato o el servicio.',
};

const ETIQUETA_AMBIENTE: Record<AmbienteAfip, string> = {
  dev: 'Homologación',
  prod: 'Producción',
};

/** Chips en vez de un `Switch` nativo: misma razón que `CampoSelect` con el picker — una superficie
 *  del sistema corta el vidrio en seco. Y un sí/no explícito se lee mejor que un interruptor mudo. */
const OPCIONES_DRIVE: OpcionSelect[] = [
  { valor: 'si', etiqueta: 'Sí, guardar' },
  { valor: 'no', etiqueta: 'No' },
];

interface SeccionProps {
  titulo: string;
  testID: string;
  children: React.ReactNode;
}

/** Encabezado de bloque -- mismo tratamiento tipográfico en los tres, y el `testID` estable que pide
 *  el sprint ("testID estable ... en cada bloque"). */
function Seccion({ titulo, testID, children }: SeccionProps) {
  const tema = useTema();
  return (
    <View testID={testID} style={{ gap: 12 }}>
      {/* Rediseño (Martin 15/11): título en display, como en el resto de la app, y SIN número. La numeración
          «1. 2. 3. 4.» prometía cuatro pasos en orden, y sólo los dos primeros lo son: Ambiente y la copia en
          Drive son ajustes que se tocan cuando se quiere. */}
      <Text accessibilityRole="header" style={{ color: tema.color.texto, fontFamily: tema.fuente.display, fontSize: tema.tipo.grande }}>
        {titulo}
      </Text>
      {children}
    </View>
  );
}

interface CamposPerfil {
  razonSocial: string;
  domicilioComercial: string;
  condicionIva: CondicionIvaEmisor;
  ingresosBrutos: string;
  inicioActividades: string;
  puntoVenta: string;
  /** SM-N35 — `''` = sin categoría (no se manda). */
  categoriaMonotributo: string;
}

const CAMPOS_PERFIL_VACIOS: CamposPerfil = {
  razonSocial: '',
  domicilioComercial: '',
  condicionIva: 'monotributo',
  ingresosBrutos: '',
  inicioActividades: '',
  puntoVenta: '1',
  categoriaMonotributo: '',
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
    // SM-N35: sólo aplica a monotributo; vacío o de otra condición → no se manda.
    categoriaMonotributo: campos.condicionIva === 'monotributo' ? campos.categoriaMonotributo || null : null,
  };
}

type EstadoOperacion = 'idle' | 'cargando' | 'enviando' | 'ok' | 'error' | 'no_disponible';

export function PantallaAfipSetup() {
  const tema = useTema();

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
  /** Sube cada vez que el perfil llega del backend: es la `key` que resiembra los campos que sostienen
   *  estado propio (`CampoFecha`). Un contador y no el propio valor -- si fuera el valor, el campo se
   *  remontaría en medio del tipeo cada vez que la fecha queda incompleta y pasa por `''`. */
  const [semillaPerfil, setSemillaPerfil] = useState(0);
  const [fechaAMedias, setFechaAMedias] = useState(false);

  // -- Bloque 4: copia en Drive. El valor vive en el perfil fiscal (`guardar_en_drive`).
  const [guardarEnDrive, setGuardarEnDrive] = useState(false);
  const [guardandoAjuste, setGuardandoAjuste] = useState(false);
  const [errorAjuste, setErrorAjuste] = useState<'sin_perfil' | 'error' | null>(null);

  /** Lo cargado o guardado (o ya enviado a ARCA): contra esto se mira si hay algo sin guardar. */
  const [base, setBase] = useState({ cuit: '', perfil: CAMPOS_PERFIL_VACIOS });

  // E1.177 — `undefined` = todavía no se sabe, o servidor anterior: se ve el campo y se manda como siempre.
  const [puntoVentaServidor, setPuntoVentaServidor] = useState<number | null | undefined>(undefined);
  /** Valor con el que se abrió «Cambiar»; `null` = cerrado. Sólo se manda si la persona lo cambió. */
  const [puntoVentaAlAbrir, setPuntoVentaAlAbrir] = useState<string | null>(null);
  /** El número que se escribe en el paso «crealo en ARCA». */
  const [puntoVentaManual, setPuntoVentaManual] = useState('');

  /** El CUIT que llega de la caché o del servidor (no el que se escribe). */
  function fijarCuit(valor: string) {
    setCuit(valor);
    setBase((prev) => ({ ...prev, cuit: valor }));
  }

  function actualizarCampoPerfil<K extends keyof CamposPerfil>(campo: K, valor: CamposPerfil[K]) {
    setCamposPerfil((prev) => ({ ...prev, [campo]: valor }));
  }

  /** `false` sólo si la lectura lanzó: `estadoPerfil = 'error'` queda para el guardado. */
  async function precargarPerfil(cuitConocido: string): Promise<boolean> {
    setEstadoPerfil('cargando');
    try {
      const res = await leerPerfil(cuitConocido);
      if (res.status === 'no_disponible') {
        setEstadoPerfil('no_disponible');
        return true;
      }
      if (res.perfil) {
        const perfil: CamposPerfil = {
          razonSocial: res.perfil.razonSocial,
          domicilioComercial: res.perfil.domicilioComercial,
          condicionIva: res.perfil.condicionIva,
          ingresosBrutos: res.perfil.ingresosBrutos,
          inicioActividades: res.perfil.inicioActividades,
          puntoVenta: res.perfil.puntoVenta == null ? '' : String(res.perfil.puntoVenta),
          categoriaMonotributo: res.perfil.categoriaMonotributo ?? '',
        };
        setCamposPerfil(perfil);
        setBase((prev) => ({ ...prev, perfil }));
        // 🔴 Remonta `CampoFecha`. Es semi-controlado a propósito (sostiene sus 3 segmentos en estado
        // local y los siembra UNA vez al montar), así que su propio docstring pide una `key` nueva
        // para resembrarlo. Sin esto el campo se monta ANTES de que llegue el perfil y muestra
        // DD/MM/AAAA vacío sobre una fecha que existe: si el usuario guarda, el perfil pierde su
        // inicio de actividades sin que nadie haya tocado ese campo. Visto en device (2026-07-21).
        setSemillaPerfil((n) => n + 1);
        setGuardarEnDrive(res.perfil.guardarEnDrive);
        setCuitBloqueado(true);
        setEstadoPerfil('ok');
      } else {
        // CUIT cacheado pero sin perfil guardado todavía -- no hay nada que precargar, y el CUIT
        // sigue editable (no hay dato real detrás para "bloquear").
        setEstadoPerfil('idle');
      }
      return true;
    } catch {
      setEstadoPerfil('idle');
      return false;
    }
  }

  async function guardarPerfilHandler() {
    // SM-N35: `CampoFecha` emite `''` mientras los tres segmentos no cierran una fecha válida, y el backend
    // (`PerfilBody.inicio_actividades: date`, sin default) la rechaza con un 422 que llega sin `campo` y
    // cae en el error genérico: el formulario se ve completo y "no se pudo guardar". Se corta ACÁ, antes de
    // mandar, y se marca el campo que falta -- el servidor es la red, no el aviso.
    if (camposPerfil.inicioActividades === '') {
      setErroresPerfil({ inicio_actividades: MENSAJE_FECHA_INCOMPLETA });
      setEstadoPerfil('idle');
      return;
    }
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
      setBase((prev) => ({ ...prev, cuit, perfil: camposPerfil }));
      void guardarCuitCacheado(cuit);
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
  // Estado general (`GET /afip/estado`) -- alimenta el resumen "ya conectado" del bloque 2 y el
  // bloque 3 (ambiente). Se refresca al montar (si hay CUIT cacheado), tras guardar el perfil, y en
  // cada tick del polling de la alta (ver más abajo) -- un solo lugar que lo actualiza.
  // -------------------------------------------------------------------------------------------
  const [estadoGeneral, setEstadoGeneral] = useState<EstadoAfip | null>(null);
  const [estadoGeneralNoDisponible, setEstadoGeneralNoDisponible] = useState(false);

  /** El último avance que contestó el servidor: contra esto se ve si un pedido sin respuesta llegó. */
  const ultimoOnboarding = useRef('null');

  /**
   * Resultado DISCRIMINADO (no `EstadoAfip | null`) a propósito: el caller de este helper (el
   * polling de la alta, más abajo) necesita distinguir "no disponible" (dejar de pollear, avisar)
   * de "falló esta consulta puntual, transitorio" (seguir reintentando en el próximo tick) -- un
   * `null` único para ambos casos obligaría a leer el estado `estadoGeneralNoDisponible` DESPUÉS del
   * `await`, y ese `useState` cerrado sobre el closure del efecto puede estar STALE (el efecto no lo
   * lista en deps a propósito, ver más abajo). Devolver la razón en el propio resultado evita la
   * carrera por completo.
   */
  const refrescarEstadoGeneral = useCallback(
    async (cuitValor?: string): Promise<{ estado: EstadoAfip } | { estado: null; noDisponible: boolean }> => {
      try {
        const res = await estadoAfip(cuitValor);
        if (res.status === 'no_disponible') {
          setEstadoGeneralNoDisponible(true);
          return { estado: null, noDisponible: true };
        }
        setEstadoGeneralNoDisponible(false);
        if (res.onboarding?.paso !== PASO_CONSULTA_NO_DISPONIBLE) ultimoOnboarding.current = firmaDelAvance(res.onboarding);
        setPuntoVentaServidor(res.puntoVenta);
        // Sin ningún CUIT (ni pedido ni devuelto) la cuenta no tiene ARCA: la pantalla no afirma nada.
        if (cuitValor || res.cuit) setEstadoGeneral(res);
        return { estado: res };
      } catch {
        // Best-effort: una consulta de estado que falla no puede tumbar el resto de la pantalla --
        // el usuario sigue pudiendo cargar el perfil o reintentar la alta.
        return { estado: null, noDisponible: false };
      }
    },
    [],
  );

  // -------------------------------------------------------------------------------------------
  // Primera carga (al montar y en «Probar de nuevo»). Parte del CUIT cacheado y, si el teléfono no
  // tiene ninguno, se lo pide al servidor, que resuelve el de la cuenta de la sesión.
  // -------------------------------------------------------------------------------------------
  const [buscandoCuenta, setBuscandoCuenta] = useState(true);
  const [cargaFallida, setCargaFallida] = useState(false);
  const vivo = useRef(true);

  /** Devuelve `true` si alguna lectura falló. */
  async function cargarConCuit(cacheado: string): Promise<boolean> {
    fijarCuit(cacheado);
    if (!(await precargarPerfil(cacheado))) return true;
    const r = await refrescarEstadoGeneral(cacheado);
    if (r.estado === null) return !r.noDisponible;
    // 🔴 SM-N44 — mismo defecto que `PantallaFacturacion`: si el CUIT cacheado no es del tenant, el backend
    // manda el vinculado y la caché se CORRIGE (se reemplaza, no sólo se muestra), y se recarga con ése.
    const vinculado = r.estado.cuitVinculado;
    if (!vinculado || vinculado === cacheado) return false;
    void guardarCuitCacheado(vinculado);
    fijarCuit(vinculado);
    if (!(await precargarPerfil(vinculado))) return true;
    const corregido = await refrescarEstadoGeneral(vinculado);
    return corregido.estado === null && !corregido.noDisponible;
  }

  /** Teléfono sin CUIT guardado. Devuelve `true` si alguna lectura falló. */
  async function cargarSinCuit(): Promise<boolean> {
    const r = await refrescarEstadoGeneral();
    if (!vivo.current) return false;
    if (r.estado === null) return !r.noDisponible;
    const deLaCuenta = r.estado.cuit;
    if (!deLaCuenta) return false;
    fijarCuit(deLaCuenta);
    if (!(await precargarPerfil(deLaCuenta))) return true;
    // Se guarda recién con el perfil leído: si fallara, el reintento vuelve a preguntar por la cuenta.
    if (vivo.current && r.estado.conectado) void guardarCuitCacheado(deLaCuenta);
    return false;
  }

  async function cargar(): Promise<void> {
    const cacheado = await leerCuitCacheado();
    // Con CUIT guardado el formulario se ve enseguida; sin él, recién cuando contesta el servidor, para
    // que la respuesta no pise lo que la persona ya haya escrito.
    if (cacheado) setBuscandoCuenta(false);
    const fallo = cacheado ? await cargarConCuit(cacheado) : await cargarSinCuit();
    setBuscandoCuenta(false);
    setCargaFallida(fallo);
  }

  useEffect(() => {
    vivo.current = true;
    void cargar();
    return () => {
      vivo.current = false;
    };
  }, []);

  // -------------------------------------------------------------------------------------------
  // Bloque 2 -- Conectar con ARCA. 3 pasos de INPUT (cuit -> confirmar -> credenciales) + una fase
  // de POLLING post-envío, que son cosas visualmente distintas: los pasos son un formulario que el
  // usuario completa, el polling es el backend trabajando. `pasoArca` sólo gobierna los 3 primeros;
  // `poleando` es la fase 4.
  // -------------------------------------------------------------------------------------------
  const [mostrarFormularioArca, setMostrarFormularioArca] = useState(false);
  const [pasoArca, setPasoArca] = useState<1 | 2 | 3>(1);
  /** Lo que contestó el servidor al arrancar (o seguir) un alta o una comprobación. */
  const [avisoAlta, setAvisoAlta] = useState<string | null>(null);
  /** Frena el segundo toque antes de que `enviandoArca` llegue a pintarse. */
  const enviando = useRef(false);
  const [claveArca, setClaveArca] = useState('');
  const [ambienteObjetivo, setAmbienteObjetivo] = useState<AmbienteAfip | null>(null);
  // SM-K1: Homologación es sólo del admin. `es_admin` sólo decide qué se MUESTRA; el que rechaza es el
  // backend (403 `homologacion_solo_admin`; ambiente omitido para un no-admin → 422 `ambiente_requerido`).
  const esAdmin = useSession().me?.es_admin === true;
  const ambientesVisibles: readonly AmbienteAfip[] = esAdmin ? ['dev', 'prod'] : ['prod'];
  const [enviandoArca, setEnviandoArca] = useState(false);
  const [errorArca, setErrorArca] = useState<string | null>(null);

  // Cambio de ambiente entre credenciales YA vinculadas. Es instantáneo (no es un re-alta): el backend
  // guarda una credencial POR ambiente y las dos conviven para el mismo CUIT.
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
    // 🔴 Limpia el `onboarding` VIEJO -- sin esto, "Rehacer" tras un `fallido` reabre el formulario
    // pero el `onboardingActual.paso === 'fallido'` de la última consulta sigue siendo verdad (nadie
    // volvió a preguntarle al backend todavía), así que la rama de arriba seguiría mostrando el
    // aviso de fallo en vez del paso 1 recién reiniciado. El resto de `estadoGeneral` (conectado,
    // perfil, etc.) se conserva -- sólo el intento anterior se descarta.
    setEstadoGeneral((prev) => (prev ? { ...prev, onboarding: null } : prev));
  }

  /**
   * Cambia el ambiente activo. El 409 `ambiente_no_vinculado` NO se muestra como falla: vuelve como
   * valor desde el core y acá se traduce a la única acción útil — ofrecer el alta para ESE ambiente.
   * Un cartel de error dejaría al usuario sin saber que la salida existe y está a un toque.
   */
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

  /**
   * 🔴 **No hay actualización optimista.** El toggle se pinta con lo que el backend confirmó, no con
   * lo que el usuario tocó: si el CUIT no tiene perfil, el 409 vuelve como valor y el control queda
   * donde estaba. Adelantar el estado visual acá reproduciría exactamente el bug contra el que el
   * backend puso ese 409 — el usuario viendo "Sí, guardar" sobre una base que no guardó nada.
   */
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
   * SM-K3 / E1.177 · salta directo al paso de la clave: el CUIT ya está. La clave fiscal es lo único que hay
   * que volver a escribir, porque nunca se guarda (ver `conectarArca`).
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
    } else if (r.estado === null || r.estado.onboarding?.paso === PASO_CONSULTA_NO_DISPONIBLE) {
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
        const res = await guardarPerfil(pedidoDePerfil(cuit, base.perfil, numero));
        if (res.status === 'no_disponible') {
          setErrorArca(NO_DISPONIBLE_ARCA);
          return;
        }
      } catch (e) {
        await falloDeEnvio(e, 'No pudimos guardar el punto de venta. Probá de nuevo.');
        return;
      }
      setBase((prev) => ({ ...prev, perfil: { ...prev.perfil, puntoVenta: String(numero) } }));
      setCamposPerfil((prev) => ({ ...prev, puntoVenta: String(numero) }));
      setPuntoVentaManual('');
      await pedirComprobacion(ambiente);
    });
  }

  function vincularArcaHandler() {
    return unoPorVez(async () => {
      // 🔴 La clave se copia a una constante local ANTES de tocar el estado -- lo que sale por
      // `conectarArca` es ESTA copia, y el estado del componente queda vacío de inmediato, no recién
      // cuando la request (async) resuelva. Ver el docstring de `conectarArca`/`CampoSecreto`: la
      // clave fiscal nunca puede sobrevivir al submit en ningún estado que un re-render exponga.
      const claveEnviada = claveArca;
      setClaveArca('');
      try {
        const res = await conectarArca({
          cuit,
          usuario: cuit,
          claveFiscal: claveEnviada,
          // No-admin: SIEMPRE explícito. El backend ya no lo resuelve a `dev` por defecto (SM-K1).
          // El mismo que dice la pantalla («Vas a vincular en …»).
          ambiente: ambienteDestino ?? undefined,
        });
        if (res.status === 'no_disponible') {
          setErrorArca(NO_DISPONIBLE_ARCA);
          return;
        }
        void guardarCuitCacheado(cuit);
        setBase((prev) => ({ ...prev, cuit }));
        seguirAlta(res.mensaje);
      } catch (e) {
        await falloDeEnvio(e, 'No pudimos iniciar la vinculación. Probá de nuevo.');
      }
    });
  }

  // Polling de `estadoAfip` mientras dura la alta -- ver §5 del plan: cada 3s, corte honesto a los
  // 10 min, se limpia SIEMPRE al desmontar o al dejar de "poleando" (terminado, error, o el usuario
  // se fue del bloque). `intentoPoll` es la palanca de "Reintentar" tras el corte: cambiarlo reinicia
  // el efecto entero, con un cronómetro nuevo.
  useEffect(() => {
    if (!poleando) return;
    let activo = true;
    // 🔴 Cuenta TICKS de `setInterval`, no `Date.now()` -- bajo fake timers (test del corte a los
    // 10 min) `jest.advanceTimersByTime` avanza el reloj virtual del intervalo con precisión exacta,
    // mientras que depender de `Date.now()` ataría el corte a que Jest también mockee `Date` (un
    // detalle de configuración de timers que no es parte del contrato de este efecto). Contar ticks
    // hace del corte una propiedad DETERMINISTA del propio `setInterval`, sin ese supuesto extra.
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
        // Si NO es "no disponible" (falla transitoria de red), no se corta el polling -- el
        // próximo tick reintenta, mismo criterio que `useChat.poll`.
        return;
      }
      // SM-N55: el backend no pudo consultar el alta (Temporal caído). NO es "está tardando": seguir
      // polleando hasta el corte de 10 min disfrazaba un alta fallida de alta lenta. Se corta ya y la
      // UI lo dice (`consultaNoDisponible`, derivado de este mismo `paso`).
      // Con la cuenta ya vinculada, o sin saber si un pedido llegó, cortar dejaría la pantalla afirmando algo
      // que no sabe: ahí se sigue consultando.
      if (res.estado.onboarding?.paso === PASO_CONSULTA_NO_DISPONIBLE) {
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
          // Éxito: sale del modo "formulario" para que el bloque vuelva a mostrar el resumen
          // "ya conectado" en vez de reaparecer con el paso 3 (usuario/clave vacíos) tal como
          // había quedado antes del envío -- ver la rama `!mostrarFormularioArca && conectado`.
          setMostrarFormularioArca(false);
        }
        // `fallido` NO toca `mostrarFormularioArca`: esa rama se renderiza aparte (ver el `||` del
        // nivel superior) y "Rehacer" es quien decide cuándo volver a mostrar el formulario.
      }
    };

    void consultar(); // primer chequeo inmediato -- no esperar un intervalo completo.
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

  /**
   * 🔴 El HECHO de estar vinculado: sale de que exista la credencial, no de cómo terminó el último
   * alta. Son cosas distintas y confundirlas fue un bug real -- un tenant vinculado por script nunca
   * tuvo un onboarding `habilitado`, así que derivarlo del rastro lo mostraba como desconectado.
   */
  const conectado = estadoGeneral?.conectado === true;

  /** E1.177: el avance sale de lo que contesta el servidor, no de lo que se tocó en esta pantalla. */
  const enCurso =
    onboardingActual != null && !onboardingActual.terminado && onboardingActual.paso !== PASO_CONSULTA_NO_DISPONIBLE;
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

  /** SM-N55: sin vinculación, sólo cuando el polling ya se detuvo -- durante un reintento manda el sondeo. */
  // Si ya factura, sólo mientras se sigue algo: al abrir, manda el resumen.
  const consultaNoDisponible =
    (conectado ? poleando || !puedeFacturar : !poleando) && onboardingActual?.paso === PASO_CONSULTA_NO_DISPONIBLE;

  // -------------------------------------------------------------------------------------------
  // Bloque 3 -- Ambiente. `ambientesVinculados` es OPCIONAL en el contrato: `undefined` significa
  // "el backend todavía no lo manda", no "no hay ninguno vinculado". La diferencia es la que decide
  // si el selector se muestra o si la pantalla admite que no sabe -- ver el render de abajo.
  // -------------------------------------------------------------------------------------------
  const ambientesVinculados = estadoGeneral?.ambientesVinculados;
  // SM-K2: el ambiente al que va a vincular el formulario. Si se pidió «otro ambiente» sin elegir,
  // es el que todavía no está vinculado; si no se puede saber, no se afirma ninguno.
  const ambientePendiente =
    ambientesVinculados != null ? ambientesVisibles.find((e) => !ambientesVinculados.includes(e)) : undefined;
  const delAdmin = ambientesVinculados != null ? (estadoGeneral?.ambiente ?? null) : null;
  const ambienteDestino: AmbienteAfip | null = ambienteObjetivo ?? ambientePendiente ?? (esAdmin ? delAdmin : 'prod');


  const sucio =
    fechaAMedias ||
    cuit !== base.cuit ||
    (Object.keys(CAMPOS_PERFIL_VACIOS) as (keyof CamposPerfil)[]).some((c) => camposPerfil[c] !== base.perfil[c]) ||
    puntoVentaManual !== '' ||
    claveArca !== '';

  const enlaceClaveDeNuevo = (
    <Pressable
      testID="afip-arca-clave-de-nuevo"
      accessibilityRole="link"
      onPress={() => reintentarSinCambiarDatos(onboardingActual?.ambiente)}
      style={pressableStyle([styles.enlace])}
    >
      <Text style={{ color: tema.color.acentoTinta, fontFamily: tema.fuente.uiSemibold, fontSize: tema.tipo.base }}>
        Escribir la clave de nuevo
      </Text>
    </Pressable>
  );

  /** El botón sale de `accion`, que decide el servidor. */
  function accionesDeFalla() {
    if (accion === 'comprobar') {
      return (
        <>
          <FilaBotones
            testID="afip-arca-progreso-botones"
            botones={[
              {
                etiqueta: 'Comprobar de nuevo',
                variante: 'primario',
                testID: 'afip-arca-comprobar',
                deshabilitado: enviandoArca,
                onPress: () => void comprobarHandler(ambienteDelAlta),
              },
            ]}
          />
          {enlaceClaveDeNuevo}
        </>
      );
    }
    if (accion === 'punto_venta') {
      return (
        <>
          {PASOS_PUNTO_DE_VENTA.map((paso) => (
            <Text key={paso} style={{ color: tema.color.texto, fontSize: tema.tipo.base, lineHeight: 22 }}>
              {paso}
            </Text>
          ))}
          <CampoNumero
            testID="afip-arca-punto-venta"
            etiqueta="Punto de venta"
            valor={puntoVentaManual}
            onChange={setPuntoVentaManual}
          />
          <FilaBotones
            testID="afip-arca-progreso-botones"
            botones={[
              {
                etiqueta: 'Comprobar',
                variante: 'primario',
                testID: 'afip-arca-comprobar-punto',
                deshabilitado: enviandoArca || puntoVentaManual.trim() === '',
                onPress: () => void guardarPuntoYComprobar(ambienteDelAlta),
              },
            ]}
          />
        </>
      );
    }
    // `clave`, o servidor anterior: `dato` → corregir (paso 1) · `servicio` → reintentar · sin causa → «Rehacer».
    const directoALaClave = accion === 'clave' || onboardingActual?.causa === 'servicio';
    return (
      <FilaBotones
        testID="afip-arca-progreso-botones"
        botones={[
          {
            etiqueta:
              accion === 'clave'
                ? 'Escribir la clave de nuevo'
                : onboardingActual?.causa === 'servicio'
                  ? 'Reintentar'
                  : onboardingActual?.causa === 'dato'
                    ? 'Corregir mis datos'
                    : 'Rehacer',
            variante: 'primario',
            testID: 'afip-arca-rehacer',
            onPress: () =>
              directoALaClave ? reintentarSinCambiarDatos(onboardingActual?.ambiente) : iniciarAltaPara(ambienteObjetivo),
          },
        ]}
      />
    );
  }

  /** Es un dato guardado: vale también durante una renovación. */
  const lineaFacturas =
    puedeFacturar && puntoVentaServidor != null ? (
      <Text testID="afip-arca-conectado-punto-venta" style={{ color: tema.color.texto }}>
        Facturás con el punto de venta {puntoVentaServidor}.
      </Text>
    ) : null;

  const lineaErrorArca = errorArca ? (
    <Text testID="afip-arca-error" style={{ color: tema.color.peligro, fontSize: tema.tipo.chico }}>
      {errorArca}
    </Text>
  ) : null;

  // -------------------------------------------------------------------------------------------
  // Render.
  // -------------------------------------------------------------------------------------------
  return (
    <MarcoGlass
      titulo="Facturación ARCA"
      icono="perfilFiscal"
      sinIcono
      testID="pantalla-afip-setup"
      // SM-L4 entrada 46: el mapa lleva subtítulo bajo el título (index.html:2306). Fijo, fuera del scroll.
      encabezadoExtra={
        <Text
          style={{
            color: tema.color.textoTenue,
            fontSize: tema.tipo.base,
            lineHeight: 22,
            paddingHorizontal: tema.espacio.md,
            paddingBottom: 12,
          }}
        >
          {SUBTITULO_AFIP}
        </Text>
      }
    >
      {/* Limpio no se registra: «atrás» lo resuelve Android. */}
      <SinGuardar
        // Al reintentar el alta la clave ya salió y nada queda «sucio»: el envío en curso también cuenta.
        activo={sucio || estadoPerfil === 'enviando' || enviandoArca}
        sucio={sucio}
        ocupado={estadoPerfil === 'enviando' || enviandoArca}
        alCerrar={() => router.back()}
      />
      <ScrollFormulario
        style={styles.scroll}
        testID="afip-setup-scroll"
        contentContainerStyle={[styles.contenido, { padding: tema.espacio.md, gap: 36, paddingBottom: tema.espacio.xl }]}
      >
        {cargaFallida ? (
          <AvisoReintentar testID="afip-carga-error" texto="No pudimos cargar tu configuración de ARCA." onReintentar={cargar} />
        ) : buscandoCuenta ? (
          <ActivityIndicator testID="afip-cargando" color={tema.color.acento} />
        ) : (
          <>
            {/* Mapeo `afip` (index.html:2310): «ARCA vinculada · CUIT …» arriba, el estado del vínculo antes
                de los campos. Sale de `conectado` (existe la credencial) y del CUIT compartido — sin
                ninguno de los dos no se afirma nada. ENMIENDAS FUNDADAS (2026-10-13): NO hay link
                «Necesito cambiarlo ›» en el CUIT bloqueado (BL-V27: decisión del operador, cero control que
                sugiera cambiarlo; el test lo fija) · el guardado es UN botón explícito y no un «Guardado»
                por campo · los bloques «2. Alta ARCA» y «3. Ambiente» son funciones reales de la beta que
                el prototipo no modela. */}
            {conectado && cuit !== '' && (
              <View style={[styles.vinculo, elevacion(tema.color.sombra), { backgroundColor: tema.color.superficie }]}>
                <Glifo nombre="plugs-connected" size={22} color={tema.color.texto} decorativo />
                <Text testID="afip-estado-vinculo" style={{ flex: 1, color: tema.color.texto, fontSize: tema.tipo.base, fontFamily: tema.fuente.uiSemibold }}>
                  ARCA vinculada · CUIT {formatearCuit(cuit)}
                </Text>
              </View>
            )}

            {/* ---------------------------- Bloque 1 -- Perfil fiscal ---------------------------- */}
            <Seccion titulo="Tus datos fiscales" testID="afip-bloque-perfil">
              <View style={{ gap: tema.espacio.md }}>
                {cuitBloqueado ? (
                  <View style={{ gap: 4 }}>
                    <Text
                      style={[
                        styles.etiquetaCuit,
                        { color: tema.color.textoTenue, fontFamily: tema.fuente.mono },
                      ]}
                    >
                      CUIT
                    </Text>
                    <View style={styles.filaCuitBloqueado}>
                      <Text
                        testID="afip-perfil-cuit-fijo"
                        style={{ color: tema.color.texto, fontSize: tema.tipo.base, fontFamily: tema.fuente.uiMedium }}
                      >
                        {formatearCuit(cuit)}
                      </Text>
                      {/* Vinculado con ARCA: el CUIT no se cambia desde la app (implicancia fiscal, no
                          preferencia de UI -- decisión del operador, BL-V27). Por eso acá no hay ningún
                          control: sólo el chip de estado, no interactivo, mismo patrón visual que
                          `styles.chipAmbiente` pero sin acción. */}
                      <View
                        testID="afip-perfil-cuit-bloqueado"
                        style={[styles.chipBloqueado, { borderColor: tema.color.borde }]}
                      >
                        <Text
                          style={{
                            color: tema.color.textoTenue,
                            fontSize: tema.tipo.chico,
                            fontFamily: tema.fuente.uiSemibold,
                          }}
                        >
                          Bloqueado
                        </Text>
                      </View>
                    </View>
                  </View>
                ) : (
                  <CampoTexto
                    testID="afip-perfil-cuit"
                    etiqueta="CUIT"
                    valor={cuit}
                    onChange={(t) => setCuit(t.replace(/\D/g, '').slice(0, 11))}
                    keyboardType="number-pad"
                    maxLength={11}
                    error={erroresPerfil.cuit}
                  />
                )}

                <CampoTexto
                  testID="afip-perfil-razon-social"
                  etiqueta="Razón social"
                  valor={camposPerfil.razonSocial}
                  onChange={(v) => actualizarCampoPerfil('razonSocial', v)}
                  error={erroresPerfil.razon_social}
                />
                <CampoTexto
                  testID="afip-perfil-domicilio"
                  etiqueta="Domicilio comercial"
                  valor={camposPerfil.domicilioComercial}
                  onChange={(v) => actualizarCampoPerfil('domicilioComercial', v)}
                  error={erroresPerfil.domicilio_comercial}
                />
                <CampoSelect
                  testID="afip-perfil-condicion-iva"
                  etiqueta="Condición frente al IVA"
                  opciones={opcionesCondicionIva(camposPerfil.condicionIva)}
                  valor={camposPerfil.condicionIva}
                  onChange={(v) => actualizarCampoPerfil('condicionIva', v as CondicionIvaEmisor)}
                  error={erroresPerfil.condicion_iva}
                />
                {/* SM-N35: la categoría es un dato del emprendedor y sólo existe para monotributo. Opcional:
                    «Sin definir» es el estado por defecto y no bloquea guardar. El tope lo deriva el backend (SM-N36). */}
                {camposPerfil.condicionIva === 'monotributo' && (
                  <CampoSelect
                    testID="afip-perfil-categoria-monotributo"
                    etiqueta="Categoría de monotributo"
                    opciones={OPCIONES_CATEGORIA_MONOTRIBUTO}
                    valor={camposPerfil.categoriaMonotributo}
                    onChange={(v) => actualizarCampoPerfil('categoriaMonotributo', v)}
                  />
                )}
                <Text
                  testID="afip-perfil-condicion-iva-aviso"
                  style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}
                >
                  {TEXTO_CONDICION_IVA_NO_DISPONIBLE}
                </Text>
                <CampoNumero
                  testID="afip-perfil-ingresos-brutos"
                  etiqueta="Ingresos brutos"
                  valor={camposPerfil.ingresosBrutos}
                  onChange={(v) => actualizarCampoPerfil('ingresosBrutos', v)}
                  error={erroresPerfil.ingresos_brutos}
                />
                <CampoFecha
                  key={`inicio-actividades-${semillaPerfil}`}
                  testID="afip-perfil-inicio-actividades"
                  etiqueta="Inicio de actividades"
                  valor={camposPerfil.inicioActividades}
                  onChange={(v) => actualizarCampoPerfil('inicioActividades', v)}
                  onParcial={setFechaAMedias}
                  error={erroresPerfil.inicio_actividades}
                />
                {puntoVentaServidor === undefined || puntoVentaAlAbrir !== null ? (
                  <CampoNumero
                    testID="afip-perfil-punto-venta"
                    etiqueta="Punto de venta"
                    valor={camposPerfil.puntoVenta}
                    onChange={(v) => actualizarCampoPerfil('puntoVenta', v)}
                    error={erroresPerfil.punto_venta}
                  />
                ) : puntoVentaServidor === null ? (
                  <Text testID="afip-perfil-punto-venta-automatico" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.base }}>
                    Punto de venta: lo buscamos o lo creamos al vincular
                  </Text>
                ) : (
                  <View style={styles.filaCuitBloqueado}>
                    <Text testID="afip-perfil-punto-venta-actual" style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
                      Punto de venta: {puntoVentaServidor}
                    </Text>
                    <Pressable
                      testID="afip-perfil-punto-venta-cambiar"
                      accessibilityRole="button"
                      onPress={() => {
                        const actual = String(puntoVentaServidor);
                        actualizarCampoPerfil('puntoVenta', actual);
                        setBase((prev) => ({ ...prev, perfil: { ...prev.perfil, puntoVenta: actual } }));
                        setPuntoVentaAlAbrir(actual);
                      }}
                      style={pressableStyle([styles.enlace])}
                    >
                      <Text style={{ color: tema.color.acentoTinta, fontFamily: tema.fuente.uiSemibold, fontSize: tema.tipo.base }}>
                        Cambiar
                      </Text>
                    </Pressable>
                  </View>
                )}

                {estadoPerfil === 'cargando' && (
                  <Text testID="afip-perfil-cargando" style={{ color: tema.color.textoTenue }}>
                    Cargando tu perfil…
                  </Text>
                )}
                {estadoPerfil === 'no_disponible' && (
                  <Text testID="afip-perfil-no-disponible" style={{ color: tema.color.textoTenue }}>
                    La configuración fiscal todavía no está disponible.
                  </Text>
                )}
                {estadoPerfil === 'error' && (
                  <Text testID="afip-perfil-error" style={{ color: tema.color.peligro, fontSize: tema.tipo.chico }}>
                    No pudimos guardar tu perfil. Revisá los datos e intentá de nuevo.
                  </Text>
                )}

                {cuit.length !== 11 && (
                  <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
                    Para guardar, escribí los 11 números del CUIT.
                  </Text>
                )}

                <FilaBotones
                  testID="afip-perfil-botones"
                  botones={[
                    {
                      etiqueta: estadoPerfil === 'enviando' ? 'Guardando…' : 'Guardar perfil',
                      variante: 'primario',
                      deshabilitado: estadoPerfil === 'enviando' || cuit.length !== 11,
                      onPress: () => void guardarPerfilHandler(),
                      testID: 'afip-perfil-guardar',
                    },
                  ]}
                />
              </View>
            </Seccion>

            {/* ---------------------------- Bloque 2 -- Conectar con ARCA ------------------------
                🔴 **El HECHO gana sobre el RASTRO.** `conectado` sale de la credencial que existe en la
                base; `onboarding.paso` es sólo cómo terminó el último intento. Antes el `fallido` se
                evaluaba PRIMERO, así que a un usuario ya vinculado un re-alta fallido le tapaba el
                estado entero y la pantalla se leía como "no estás conectado" -- el operador lo reportó
                con esas palabras (2026-07-21) teniendo el certificado activo desde hacía dos horas.
                Peor todavía: lo empuja a reintentar un alta que no necesita, y cada intento fallido
                gasta uno de los que ARCA tolera antes de bloquear la clave.
                El fallo no se esconde: baja a aviso secundario, que es su jerarquía real. */}
            <Seccion titulo="Conectar con ARCA" testID="afip-bloque-arca">
              <View style={{ gap: tema.espacio.md }}>
                {poleando ||
                pollTardando ||
                sinConfirmar !== null ||
                consultaNoDisponible ||
                mostrarFalla ? (
                  <View style={{ gap: tema.espacio.sm }} testID="afip-arca-progreso">
                    {!consultaNoDisponible && lineaFacturas}
                    {sinConfirmar !== null && !pollTardando ? (
                      <Text testID="afip-arca-progreso-sin-confirmar" style={{ color: tema.color.texto }}>
                        No pudimos confirmar si el pedido llegó. Seguimos consultando: todavía no vuelvas a mandarlo.
                      </Text>
                    ) : consultaNoDisponible ? (
                      <>
                        <Text testID="afip-arca-progreso-no-consulta" style={{ color: tema.color.peligro }}>
                          No pude consultar el estado de tu vinculación con ARCA. Eso no significa que haya
                          fallado: probá de nuevo en unos segundos.
                        </Text>
                        <FilaBotones
                          testID="afip-arca-progreso-botones"
                          botones={[
                            {
                              etiqueta: 'Reintentar',
                              variante: 'primario',
                              testID: 'afip-arca-reintentar',
                              onPress: () => {
                                setPoleando(true);
                                setIntentoPoll((n) => n + 1);
                              },
                            },
                          ]}
                        />
                      </>
                    ) : pollTardando ? (
                      <>
                        <Text testID="afip-arca-progreso-tardando" style={{ color: tema.color.texto }}>
                          Está tardando más de lo normal. El alta ante ARCA puede demorar varios minutos,
                          pero esto ya superó los 40 minutos.
                        </Text>
                        <FilaBotones
                          testID="afip-arca-progreso-botones"
                          botones={[
                            {
                              etiqueta: 'Reintentar',
                              variante: 'primario',
                              testID: 'afip-arca-reintentar',
                              onPress: () => {
                                setPollTardando(false);
                                setPoleando(true);
                                setIntentoPoll((n) => n + 1);
                              },
                            },
                          ]}
                        />
                      </>
                    ) : fallido && !poleando ? (
                      <>
                        {fallaDeOtroAmbiente != null && (
                          <Text testID="afip-arca-progreso-ambiente" style={{ color: tema.color.texto }}>
                            {ETIQUETA_AMBIENTE[fallaDeOtroAmbiente]}
                          </Text>
                        )}
                        <Text testID="afip-arca-progreso-fallido" style={{ color: tema.color.peligro }}>
                          {accion !== null
                            ? (onboardingActual?.motivo ?? COPY_PASO_ONBOARDING.fallido)
                            : `${COPY_PASO_ONBOARDING.fallido}${onboardingActual?.motivo ? ` ${onboardingActual.motivo}` : ''}`}
                        </Text>
                        {/* SM-K3: de quién es el problema, sólo con un servidor que no manda `accion`. */}
                        {accion === null && onboardingActual?.causa != null && (
                          <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
                            {TEXTO_CAUSA_FALLO[onboardingActual.causa]}
                          </Text>
                        )}
                        {accionesDeFalla()}
                      </>
                    ) : (
                      <>
                        {avisoAlta != null && (
                          <Text testID="afip-arca-progreso-aviso" style={{ color: tema.color.texto }}>
                            {avisoAlta}
                          </Text>
                        )}
                        <Text testID="afip-arca-progreso-paso" style={{ color: tema.color.texto }}>
                          {copyPaso(onboardingActual?.paso ?? 'iniciado')}
                        </Text>
                      </>
                    )}
                    {lineaErrorArca}
                  </View>
                ) : !mostrarFormularioArca && conectado ? (
                  <View style={{ gap: tema.espacio.sm }} testID="afip-arca-conectado">
                    <Text style={{ color: tema.color.exito }}>
                      Tu cuenta ya está vinculada con ARCA
                      {estadoGeneral?.ambiente ? ` en ${ETIQUETA_AMBIENTE[estadoGeneral.ambiente]}` : ''}.
                    </Text>
                    {lineaFacturas}
                    {/* El intento que falló se informa, pero como nota al pie: lo que el usuario necesita
                        saber primero es que puede facturar. Sin esta línea el fallo desaparecería sin
                        dejar rastro, y quien acaba de tipear su clave merece saber que no prendió. */}
                    {fallido && (
                      <Text testID="afip-arca-conectado-aviso-fallo" style={{ color: tema.color.textoTenue }}>
                        Tu último intento de vincular no se completó, pero la vinculación que ya tenías
                        sigue funcionando.{accion !== null && onboardingActual?.motivo ? ` ${onboardingActual.motivo}` : ''}
                      </Text>
                    )}
                    {fallido && avisoConBotones && accionesDeFalla()}
                    {lineaErrorArca}
                    <FilaBotones
                      testID="afip-arca-conectado-botones"
                      botones={[
                        {
                          etiqueta: 'Vincular otro ambiente',
                          testID: 'afip-arca-reconectar',
                          onPress: () => iniciarAltaPara(null),
                        },
                      ]}
                    />
                  </View>
                ) : (
                  <>
                    {pasoArca === 1 && (
                      <View testID="afip-arca-paso-1" style={{ gap: tema.espacio.sm }}>
                        {ambienteDestino != null && (
                          <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
                            Vas a vincular en {ETIQUETA_AMBIENTE[ambienteDestino]}.
                          </Text>
                        )}
                        <CampoTexto
                          testID="afip-arca-cuit"
                          etiqueta="CUIT"
                          valor={cuit}
                          onChange={(t) => setCuit(t.replace(/\D/g, '').slice(0, 11))}
                          keyboardType="number-pad"
                          maxLength={11}
                        />
                        {cuit.length !== 11 && (
                          <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
                            Para continuar, escribí los 11 números del CUIT.
                          </Text>
                        )}
                        <FilaBotones
                          testID="afip-arca-paso-1-botones"
                          botones={[
                            {
                              etiqueta: 'Continuar',
                              variante: 'primario',
                              deshabilitado: cuit.length !== 11,
                              testID: 'afip-arca-paso-1-continuar',
                              onPress: () => setPasoArca(2),
                            },
                          ]}
                        />
                      </View>
                    )}

                    {pasoArca === 2 && (
                      <View testID="afip-arca-paso-2" style={{ gap: tema.espacio.sm }}>
                        <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
                          Vas a vincular el CUIT {formatearCuit(cuit)} con ARCA{ambienteDestino != null ? ` en ${ETIQUETA_AMBIENTE[ambienteDestino]}` : ''}.
                        </Text>
                        <FilaBotones
                          testID="afip-arca-paso-2-botones"
                          botones={[
                            {
                              etiqueta: 'Cancelar',
                              testID: 'afip-arca-paso-2-cancelar',
                              onPress: () => setPasoArca(1),
                            },
                            {
                              etiqueta: 'Confirmar',
                              variante: 'primario',
                              testID: 'afip-arca-paso-2-confirmar',
                              onPress: () => setPasoArca(3),
                            },
                          ]}
                        />
                      </View>
                    )}

                    {pasoArca === 3 && (
                      <View testID="afip-arca-paso-3" style={{ gap: tema.espacio.sm }}>
                        <CampoSecreto
                          testID="afip-arca-clave"
                          etiqueta="Clave fiscal"
                          valor={claveArca}
                          onChange={setClaveArca}
                          aviso={AVISO_CLAVE}
                        />
                        {lineaErrorArca}
                        <FilaBotones
                          testID="afip-arca-paso-3-botones"
                          botones={[
                            {
                              etiqueta: 'Atrás',
                              testID: 'afip-arca-paso-3-atras',
                              deshabilitado: enviandoArca,
                              onPress: () => setPasoArca(2),
                            },
                            {
                              etiqueta: enviandoArca ? 'Vinculando…' : 'Vincular',
                              variante: 'primario',
                              testID: 'afip-arca-vincular',
                              deshabilitado: enviandoArca || claveArca === '',
                              onPress: () => void vincularArcaHandler(),
                            },
                          ]}
                        />
                      </View>
                    )}
                  </>
                )}
              </View>
            </Seccion>

            {/* ---------------------------------- Bloque 3 -- Ambiente ---------------------------- */}
            <Seccion titulo="Ambiente" testID="afip-bloque-ambiente">
              <View style={{ gap: tema.espacio.sm }}>
                <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.base, lineHeight: 22 }}>
                  {esAdmin
                    ? 'Homologación — facturas de prueba, sin efecto fiscal. Producción — comprobantes fiscales reales.'
                    : 'Producción — comprobantes fiscales reales.'}
                </Text>

                {ambientesVinculados == null ? (
                  <Text testID="afip-ambiente-no-disponible" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.base, lineHeight: 22 }}>
                    {estadoGeneralNoDisponible
                      ? // Distinto del caso general de abajo: acá `GET /afip/estado` respondió 404/501 --
                        // la app de AFIP no está desplegada, no que el campo todavía no exista.
                        'La configuración de ARCA todavía no está disponible.'
                      : // `ambientes_vinculados` ausente = todavía no sabemos cuáles hay. NO se asume
                        // ninguno: mostrar un selector con ambientes inventados llevaría al usuario a
                        // tocar un switch que después falla.
                        'Todavía no sabemos qué ambientes tenés vinculados. Vinculá tu cuenta con ARCA arriba y volvé acá.'}
                  </Text>
                ) : (
                  <View testID="afip-ambiente-lista" style={styles.chipsAmbiente}>
                    {ambientesVisibles.map((env) => {
                      const vinculado = ambientesVinculados.includes(env);
                      const activo = estadoGeneral?.ambiente === env;
                      // SM-K2: el recuadro ENTERO es lo tocable (antes sólo el texto «Vincular»/«Usar este»)
                      // y se ve igual vinculado o no: lo que cambia es la etiqueta de estado, no la forma.
                      const accion: 'usar' | 'vincular' | null = !vinculado ? 'vincular' : activo ? null : 'usar';
                      const etiquetaEstado = !vinculado
                        ? 'Vincular'
                        : activo
                          ? 'Activo'
                          : cambiandoAmbiente === env
                            ? 'Cambiando…'
                            : 'Usar este';
                      return (
                        <Pressable
                          key={env}
                          testID={accion ? `afip-ambiente-${env}-${accion}` : `afip-ambiente-${env}`}
                          accessibilityRole={accion ? 'button' : undefined}
                          disabled={accion === null || (accion === 'usar' && cambiandoAmbiente !== null)}
                          onPress={() => (accion === 'usar' ? void usarAmbiente(env) : iniciarAltaPara(env))}
                          style={pressableStyle([
                            styles.chipAmbiente,
                            elevacion(tema.color.sombra),
                            { backgroundColor: tema.color.superficie, borderColor: activo ? tema.color.acento : 'transparent' },
                          ])}
                        >
                          <Text style={{ color: tema.color.texto, fontFamily: tema.fuente.uiMedium }}>
                            {ETIQUETA_AMBIENTE[env]}
                          </Text>
                          <Text
                            style={{
                              // Terracota sólo cuando se puede tocar; «Activo» es un estado, va en tinta.
                              color: accion === null ? tema.color.texto : tema.color.acentoTinta,
                              fontFamily: tema.fuente.uiSemibold,
                              fontSize: tema.tipo.chico,
                            }}
                          >
                            {etiquetaEstado}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                )}

                {errorAmbiente != null && (
                  <Text testID="afip-ambiente-error" style={{ color: tema.color.peligro, fontSize: tema.tipo.chico }}>
                    {errorAmbiente}
                  </Text>
                )}
              </View>
            </Seccion>

            {/* ------------------------- Bloque 4 -- Copia en Drive ---------------------------------
                🔴 **El estado se toma de lo que CONFIRMÓ el backend, nunca del toque del usuario.** El
                409 de `POST /afip/ajustes` existe porque un `UPDATE` sobre cero filas "funciona" en SQL:
                si el CUIT no tiene perfil, pintar el toggle prendido dejaría al usuario creyendo que sus
                facturas se archivan mientras la base no guardó nada. Por eso `guardarAjustesAfip`
                devuelve el valor del servidor y ESE es el que se pinta. */}
            <Seccion titulo="Copia en tu Drive" testID="afip-bloque-drive">
              <View style={{ gap: tema.espacio.md }}>
                <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.base, lineHeight: 22 }}>
                  Guardá una copia de cada factura en tu Google Drive. El link de ARCA vence a las 24
                  horas; el de tu Drive no.
                </Text>

                <CampoSelect
                  testID="afip-drive-toggle"
                  etiqueta="Guardar mis facturas en Drive"
                  opciones={OPCIONES_DRIVE}
                  // DRIVETOGGLEMOBILE: sin Drive conectado el toggle queda APAGADO y NO interactivo — misma
                  // regla que la web (`DRIVETOGGLE`): la UI no ofrece una capacidad que el tenant no tiene.
                  // Se pinta «no» aunque el perfil guarde `true`: si no, quedaría un «sí» que no se puede apagar.
                  valor={guardarEnDrive && estadoGeneral?.driveConectado === true ? 'si' : 'no'}
                  disabled={estadoGeneral?.driveConectado !== true}
                  onChange={(v) => void cambiarGuardadoEnDrive(v === 'si')}
                />

                {guardandoAjuste && (
                  <Text testID="afip-drive-guardando" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, lineHeight: 18 }}>
                    Guardando…
                  </Text>
                )}

                {/* El 409 es una INSTRUCCIÓN, no una falla: falta un paso que sólo el usuario puede dar. */}
                {errorAjuste === 'sin_perfil' && (
                  <Text testID="afip-drive-sin-perfil" style={{ color: tema.color.texto, fontSize: tema.tipo.chico, lineHeight: 18 }}>
                    Primero completá tus datos fiscales acá arriba y guardá el perfil. Después vas a poder
                    activar la copia en Drive.
                  </Text>
                )}
                {errorAjuste === 'error' && (
                  <Text testID="afip-drive-error" style={{ color: tema.color.peligro, fontSize: tema.tipo.chico, lineHeight: 18 }}>
                    No pudimos guardar el ajuste. Probá de nuevo.
                  </Text>
                )}

                {/* 🔴 **Dice el HECHO, y sólo con Drive conectado se puede activar** (DRIVETOGGLEMOBILE).
                    `drive_conectado` (`GET /afip/estado`) tiene TRES valores y el `null` no se colapsa a
                    `false`: significa "el backend no pudo averiguarlo" (Composio no respondió). Tratarlo
                    como desconectado le afirmaría algo sobre Drive que no sabemos — un rastro pisando el
                    hecho. Por eso los textos de `false` y de `null` son DISTINTOS.

                    Hasta el 2026-10-13 esto decía «Nunca deshabilita el toggle», y el test lo presionaba
                    sin capacidad: ejercitaba un camino que no debería existir y pasaba. La web ya tenía
                    la regla (`DRIVETOGGLE`): sin `drive_conectado === true` el toggle queda apagado y no
                    interactivo, y NO manda a «Apps» a conectar algo que hoy no puede escribir
                    (`DRIVECERO`). La emisión no se rompe: la factura sale igual y el comprobante avisa
                    con evidencia (`drive.motivo`) si quedó sin copia. */}
                {/* SM-K3: el toggle apagado dice POR QUÉ. Sin esto, con la copia en «no» y sin Drive no había
                    ningún texto (los de abajo exigen `guardarEnDrive`) y sólo la opacidad avisaba. */}
                {!guardarEnDrive && estadoGeneral != null && estadoGeneral.driveConectado !== true && (
                  <Text testID="afip-drive-apagado-motivo" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, lineHeight: 18 }}>
                    {estadoGeneral.driveConectado === false
                      ? 'Apagado: tu Google Drive no está conectado, así que no hay dónde guardar la copia.'
                      : 'Apagado: no pudimos verificar tu Google Drive. Se activa cuando podamos.'}
                  </Text>
                )}
                {guardarEnDrive && estadoGeneral?.driveConectado === true && (
                  <Text testID="afip-drive-conectado" style={{ color: tema.color.texto, fontSize: tema.tipo.chico, lineHeight: 18 }}>
                    Google Drive está conectado. Cada factura nueva va a quedar guardada ahí.
                  </Text>
                )}
                {guardarEnDrive && estadoGeneral?.driveConectado === false && (
                  <Text testID="afip-drive-desconectado" style={{ color: tema.color.texto, fontSize: tema.tipo.chico, lineHeight: 18 }}>
                    La copia en Drive no está disponible por ahora. Las facturas se emiten igual, sin copia.
                  </Text>
                )}
                {guardarEnDrive && estadoGeneral?.driveConectado == null && (
                  <Text testID="afip-drive-requiere-conexion" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, lineHeight: 18 }}>
                    No pudimos verificar tu Google Drive. La factura se emite igual, y si no queda copia
                    te avisamos.
                  </Text>
                )}
              </View>
            </Seccion>
          </>
        )}
      </ScrollFormulario>
    </MarcoGlass>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  contenido: { flexGrow: 1 },
  enlace: { alignSelf: 'flex-start', paddingVertical: 8 },
  etiquetaCuit: { fontSize: 10, letterSpacing: 1.2, textTransform: 'uppercase' },
  filaCuitBloqueado: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  chipsAmbiente: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  vinculo: { flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 22, paddingVertical: 16, paddingHorizontal: 16 },
  chipAmbiente: {
    borderWidth: 2,
    borderRadius: 18,
    paddingVertical: 14,
    paddingHorizontal: 16,
    gap: 4,
    minWidth: 140,
  },
  chipBloqueado: {
    borderWidth: 1,
    borderRadius: 999,
    paddingVertical: 4,
    paddingHorizontal: 10,
  },
});
