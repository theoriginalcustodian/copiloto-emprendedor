import { router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
// 🔴 `RefreshControl` de RNGH, no el de `react-native`: el scroll de RNGH espera a ESE handler
// (`waitFor`). Con el de RN, `onRefresh` se disparaba a mitad del arrastre (DEVICE15 H4).
import { RefreshControl } from 'react-native-gesture-handler';

import {
  ApiError,
  ETIQUETA_VOLVER_A_LA_LISTA,
  TEXTO_FACTURA_VENCIDA,
  TEXTO_FACTURA_YA_NO_ESTA,
  cancelarFactura,
  confirmacionTomada,
  confirmarConTokenFresco,
  crearTurno,
  crearFactura,
  estadoAfip,
  TEXTO_FACTURACION_CONDICION_NO_SOPORTADA,
  TEXTO_FACTURACION_MOTIVO_DESCONOCIDO,
  type MotivoNoPuedeFacturar,
  esperarEcoDelSignal,
  mismoReceptor,
  mismosDatos,
  guardarItem,
  esperarEstadoEstable,
  estadoFactura as consultarEstadoFactura,
  quitarItemYLeer,
  setCliente,
  setDatosVenta,
  obtenerComprobante,
  type Comprobante,
  esRechazoDeArca,
  facturaSalio,
  tituloDeFacturaNoEmitida,
  type ConfirmarResultado,
  type DatosVentaInput,
  type EstadoFacturaResp,
  type ItemFactura,
  type NuevoItem,
  type ReceptorInput,
  esSesionCambiada,
  MOTIVO_EN_DUDA,
  AVISO_ERA_LA_MISMA,
  seSupoQueNoSalio,
} from '@copiloto/core';

import { almacenClave } from '../../adapters/almacen';
import { hayCapturaEnCurso, useHayCapturaEnCurso } from '../../navegacion/capturaEnCurso';
import { empujarUnaVez, reabrirNavegacion } from '../../navegacion/empujarUnaVez';
import { BuscadorActividad } from '../actividad/BuscadorActividad';
import { BotonAcceso, IconoLapiz } from '../../theme/BotonAcceso';
import { useTema } from '../../theme/ThemeProvider';
import { AvisoReintentar } from '../../theme/AvisoReintentar';
// `ScrollFormulario` (y no un `ScrollView`) porque los cuatro pasos son formularios: revela el campo
// que recibe el foco en vez de dejarlo tapado por el teclado. Ver su docstring y el de `MarcoGlass`.
import { FilaBotones, ScrollFormulario } from '../../theme/glass/campos';
import { MarcoGlass } from '../../theme/glass/MarcoGlass';
import { AvisoDictado, DockFuncion } from '../voz';
import { useDictadoFactura } from './useDictadoFactura';
import { generarId } from '../../util/id';
import { guardarCuitCacheado, leerCuitCacheado } from '../afip/cuitCache';
import { derivarPasoVisible, type PasoVisible } from './maquinaEstado';
import { PasoCliente } from './PasoCliente';
import { PasoDatosVenta } from './PasoDatosVenta';
import { PasoItems } from './PasoItems';
import { PasoResumen } from './PasoResumen';
import { DetalleComprobante } from './DetalleComprobante';
import type { SalidaPaso } from './salidaDelPaso';
import { ResumenFacturado, type ResumenFacturadoHandle } from './ResumenFacturado';
import { SeccionMeDeben, type SeccionMeDebenHandle } from './SeccionMeDeben';
import { SeccionMisComprobantes, type SeccionMisComprobantesHandle } from './SeccionMisComprobantes';
import { SeccionPendientes, type SeccionPendientesHandle } from './SeccionPendientes';
import { TarjetaComprobante } from './TarjetaComprobante';

const INTERVALO_POLL_EMISION_MS = 1500;
/** Sin saber si la confirmación entró, cada cuánto se vuelve a mirar. */
const INTERVALO_EN_DUDA_MS = 5000;

export const CLAVE_IDEM_STORAGE_KEY = 'copiloto-facturacion-idem-key';
const CLAVE_IDEM_TTL_MS = 10 * 60 * 1000;

/**
 * Ciclo de vida de `idem_key` para "Nueva factura" (contrato
 * `planificacion-a-todos_FACTID-mitad-frontend-idem-key-en-nueva-factura`, 2026-09-29, §2 -- mismo
 * mecanismo que `apps/copiloto-web/.../PantallaFacturacion.tsx`, portado con `AsyncStorage` vía
 * `almacenClave` (adapter ya usado en esta misma pantalla para `cuitCache`) en vez de reenvolver
 * `AsyncStorage`. La clave vive SÓLO mientras el POST a `crearFactura` está en vuelo -- se genera con
 * el primer intento, se reusa en reintentos (red, `reintentoBorrador`, remonte) y se borra apenas
 * llega el `facturaId`. TTL de 10 min para que un corte de conexión no deje una clave huérfana que
 * adopte un borrador viejo para siempre -- mismo bug de fondo que `podarResolucionesCard` (BL-V32).
 * `almacenClave` ya es best-effort (degrada en silencio si el storage falla).
 */
async function leerClaveIdemGuardada(): Promise<string | null> {
  const raw = await almacenClave.leer(CLAVE_IDEM_STORAGE_KEY);
  if (!raw) return null;
  try {
    const { clave, ts } = JSON.parse(raw) as { clave?: string; ts?: number };
    if (!clave || typeof ts !== 'number' || Date.now() - ts > CLAVE_IDEM_TTL_MS) return null;
    return clave;
  } catch {
    return null;
  }
}

async function guardarClaveIdem(clave: string): Promise<void> {
  await almacenClave.guardar(CLAVE_IDEM_STORAGE_KEY, JSON.stringify({ clave, ts: Date.now() }));
}

async function borrarClaveIdem(): Promise<void> {
  await almacenClave.borrar(CLAVE_IDEM_STORAGE_KEY);
}

const AVISO_DICTADO_SIN_ABRIR = 'Seguís con esta factura. La que dictaste no se abrió: terminá ésta y dictala de nuevo.';
const PASOS_TERMINADOS: ReadonlySet<PasoVisible> = new Set<PasoVisible>(['comprobante', 'rechazada', 'cancelada', 'configurar_rechazo']);

type PasoEditable = Extract<PasoVisible, 'datos_venta' | 'items' | 'cliente'>;

/** Lo que un pedido dejó para mostrar. */
interface Anotacion {
  estado?: EstadoFacturaResp;
  datosVenta?: DatosVentaInput;
  cliente?: ReceptorInput;
  cargado?: boolean;
  /** El paso que se editaba quedó guardado: se vuelve al resumen. */
  alResumen?: boolean;
}

type EstadoGate =
  | { tipo: 'resolviendo_cuit' }
  | { tipo: 'sin_cuit' }
  /** `cuit: null` = no había caché local; se le pregunta al backend, que lo resuelve con `primer_cuit()`. */
  | { tipo: 'verificando'; cuit: string | null }
  | { tipo: 'no_disponible' }
  | { tipo: 'error'; cuit: string | null }
  /** `motivo` null = falta configurar (CTA «Configurar»); con valor = SM-E1: no es por configurar. */
  | { tipo: 'bloqueado'; cuit: string; motivo: MotivoNoPuedeFacturar | null }
  | { tipo: 'listo'; cuit: string };

/**
 * `PantallaFacturacion` — F6: emisión + comprobante + "Mis comprobantes", en UN solo `MarcoGlass`.
 *
 * 🔴 **Por qué un solo glass y no una ruta por paso.** El plan de UI (§6) y el prompt de esta sesión lo
 * marcan como el motivo raíz de un bug ya pagado: *"apilar 5 modales para un formulario es justo lo que
 * rompió la app hoy"* (`empujarUnaVez`, commit `8bec58b`). Todo el flujo -- gate, los 4 pasos, el
 * comprobante y "Mis comprobantes" -- vive en sub-componentes de ESTA carpeta, montados uno a la vez
 * dentro del mismo `ScrollView`.
 *
 * 🔴 **El paso visible se DERIVA, nunca se cuenta.** `derivarPasoVisible` (`maquinaEstado.ts`) traduce
 * `EstadoFacturaResp.estado` a la pantalla correspondiente; esta pantalla NO mantiene un `useState` de
 * "paso actual" paralelo -- si lo hiciera, se desincronizaría apenas el usuario borrara un ítem estando
 * en el resumen (el backend recalcula `estado` a partir de los datos, así que la próxima lectura ya
 * retrocede sola). La ÚNICA excepción es `pasoEdicion`: un toggle LOCAL que sólo importa mientras el
 * backend ya está en `esperando_confirmacion` (todos los datos son válidos) y el usuario pidió "Editar y
 * confirmar" -- no compite con la verdad del backend, la complementa (qué SUB-vista mostrar del MISMO
 * paso backend), y se limpia solo apenas el backend deja de estar en resumen (ver el `useEffect` de
 * `pasoBackend` más abajo).
 *
 * 🔴 **El gate es `puedeFacturar`, ANTES de crear un borrador.** Medido contra el backend vivo con un
 * tenant sin certificado (`coordinacion/2026-07-21_hallazgo_frontend-estado-rechazada-sin-certificado.md`):
 * el borrador nace TERMINAL -- `{estado:'rechazada', terminado:true, motivo:'sin_certificado_afip'}` en
 * el primer poll, sin ventana de convergencia. Por eso el gate se resuelve ANTES de llamar `crearFactura`
 * -- un usuario nuevo nunca ve la palabra "rechazada" por no haber configurado nada todavía. El caso
 * queda igual como red de seguridad en `maquinaEstado.ts` (`configurar_rechazo`), por si esta pantalla
 * llegara a crear un borrador con un gate ya vencido (p.ej. el certificado se revocó mientras la app
 * estaba abierta).
 *
 * 🔴 **El CUIT es una caché local, no un dato garantizado.** Ver `cuitCache.ts` -- a la fecha de esta
 * implementación no hay forma de descubrirlo desde el backend (el pedido está hecho, sin confirmar
 * shippeado) ni `packages/core` (NO-TOCAR de esta sesión) lo expone aunque el backend ya lo mande. Sin
 * CUIT cacheado NO se corta: se le pregunta igual al backend (efecto 2). Y OJO: `puedeFacturar:false`
 * dejó de tener UNA sola causa en SM-E1 (`b705a403`): sin configurar (`motivoNoPuedeFacturar` null →
 * CTA «Configurar») o condición IVA no soportada (Responsable Inscripto → aviso SIN CTA, porque
 * pedirle configurar lo que ya configuró es un lazo). Colapsarlos en un solo copy es el defecto.
 *
 * 🔴 **El wizard queda DETRÁS de "Nueva factura" (H-A4-5, auditoría 2026-09-22) -- acá también.** El
 * fix llegó a web (`apps/copiloto-web/.../PantallaFacturacion.tsx`) y no cruzó a esta pantalla: hasta
 * este commit, tocar el tile "Facturación" del escritorio creaba un borrador por el solo hecho de
 * montar (confirmado por el propio test `sin el parámetro sigue creando su propio borrador`, que
 * documentaba el bug como "el camino de siempre"). Mismo mockup fuente que web
 * (`Prototipo frontend/odobi-ui/mockups/05-facturacion/DECISIONES.md`: *"la app de Facturación en Apps
 * queda como historial/listado, no como flujo de creación"*), mismo fix: `vista` decide si se muestra
 * el listado («Te deben» + «Mis comprobantes» + el pill "Nueva factura") o el wizard; sólo entra a
 * `'wizard'` una acción explícita (el pill, o los botones "Nueva factura" de los estados terminales,
 * que reusan el mismo handler). Con `facturaIdInicial` (adoptar un borrador de un presupuesto) arranca
 * directo en `'wizard'`: ESA sí es una acción explícita, ocurrida en la pantalla de origen.
 */
export interface PantallaFacturacionProps {
  /**
   * Id de FILA de un comprobante que llegó desde la lista de actividad — abre su detalle al montar.
   *
   * 🔴 **No confundir con `facturaIdInicial`**, que es el id del **workflow de emisión** (`presu-12`).
   * Son dos espacios de ids y los dos son legítimos: aquél sirve MIENTRAS se emite, éste DESPUÉS.
   */
  comprobanteIdInicial?: number;
  /**
   * Un borrador de factura YA creado, del que esta pantalla tiene que hacerse cargo en vez de crear
   * uno nuevo.
   *
   * 🔴 **Es lo que hace que "Facturar" desde un presupuesto NO necesite una pantalla nueva.**
   * `POST /presupuestos/{id}/facturar` arma el borrador con el receptor y los ítems del presupuesto y
   * devuelve su id; el contrato es explícito en que **no emite** y en que hay que depositar al usuario
   * en el gate de confirmación que ya existe — este. Emitir es un acto fiscal y ese gate es el único
   * lugar donde se firma: duplicarlo sería tener dos implementaciones de la única cosa que no puede
   * tener dos.
   *
   * Sin esto, el efecto de más abajo crearía un borrador VACÍO y el usuario perdería los ítems que ya
   * había cargado en el presupuesto — silenciosamente, porque un borrador vacío se ve igual que el
   * arranque normal de la pantalla.
   */
  facturaIdInicial?: string;
}

export function PantallaFacturacion({ facturaIdInicial, comprobanteIdInicial }: PantallaFacturacionProps = {}) {

  /**
   * 🔴 **Esta pantalla también es LANZADORA, y sin esto su único CTA no hace nada.**
   *
   * `empujarUnaVez` mantiene la invariante "un solo glass a la vez" con una puerta que se cierra al
   * lanzar y que sólo reabre la pantalla lanzadora al recuperar el foco. El escritorio cerró la puerta
   * cuando lanzó `/facturacion`; si Facturación no la reabre, su botón "Configurar facturación" es un
   * no-op silencioso: el toque llega, `empujarUnaVez` ve la puerta cerrada y vuelve sin navegar.
   *
   * **Verificado en device el 2026-07-21**, y el control fue lo que lo aisló: "Volver" (que usa
   * `router.back`, no la puerta) SÍ respondía en la misma pantalla, así que los toques llegaban bien y
   * lo roto no era el botón sino la puerta. Sin ese control, el sospechoso obvio habría sido el
   * `Pressable` o el layout.
   *
   * La regla general, que vale para cualquier pantalla futura: **si una pantalla lanza otra, tiene que
   * reabrir la puerta al ganar foco** — no alcanza con que lo haga el escritorio. Es exactamente lo
   * que hace `app/ajustes.tsx`, que también es destino y lanzadora a la vez.
   */
  useFocusEffect(
    useCallback(() => {
      reabrirNavegacion('/facturacion');
    }, []),
  );
  const tema = useTema();
  const [gate, setGate] = useState<EstadoGate>({ tipo: 'resolviendo_cuit' });
  // H-A4-5: arranca en 'listado' salvo que llegue un borrador de afuera (`facturaIdInicial`), que ya ES
  // la acción explícita que justifica entrar directo al wizard. Ver el docstring del módulo.
  const [vista, setVista] = useState<'listado' | 'wizard'>(facturaIdInicial != null ? 'wizard' : 'listado');
  /** La fila cuyo detalle se está mirando. Vive ACÁ y no en la sección — ver el porqué en el render. */
  const [detalleComprobante, setDetalleComprobante] = useState<Comprobante | null>(null);
  // Arranca en `true`: mientras la lista carga no se muestra un buscador que quizá no tenga dónde buscar.
  const [sinComprobantes, setSinComprobantes] = useState(true);
  const refComprobantes = useRef<SeccionMisComprobantesHandle>(null);
  const refMeDeben = useRef<SeccionMeDebenHandle>(null);
  const refPendientes = useRef<SeccionPendientesHandle>(null);
  /** La factura que el servidor dice que ya no existe (404 al abrirla). */
  const [yaNoEsta, setYaNoEsta] = useState<string | null>(null);
  const refResumen = useRef<ResumenFacturadoHandle>(null);
  /** Abrir un comprobante deja sin efecto al que «Te deben» todavía estaba pidiendo. */
  const abrirDetalle = useCallback((c: Comprobante) => {
    refMeDeben.current?.olvidarApertura();
    setDetalleComprobante(c);
  }, []);
  /** Una anulación cambia lo que se debe y lo facturado en el mes. */
  const alAnular = useCallback(() => {
    void refMeDeben.current?.recargar();
    void refResumen.current?.recargar();
  }, []);
  /** `idem_key` en vuelo -- ver docstring de `leerClaveIdemGuardada` más arriba. */
  const claveIdem = useRef<string | null>(null);
  const [refrescandoLista, setRefrescandoLista] = useState(false);
  // Sembrado con el borrador que llega de afuera, si lo hay: el efecto de creación (más abajo) sale
  // temprano cuando `facturaId !== null`, así que esto es todo lo que hace falta para adoptarlo — el
  // polling de estado se encarga de traer sus datos, igual que con un borrador propio.
  const [facturaId, setFacturaId] = useState<string | null>(facturaIdInicial ?? null);
  // Borrador que llega de AFUERA (presupuesto) o del dictado (SM-P19): dispara la carga de su estado (efecto 2.bis).
  const [idAdoptado, setIdAdoptado] = useState<string | null>(facturaIdInicial ?? null);
  const [creandoBorrador, setCreandoBorrador] = useState(false);
  const [errorBorrador, setErrorBorrador] = useState(false);
  const [reintentoBorrador, setReintentoBorrador] = useState(0);
  /** Sube para volver a leer el borrador adoptado. */
  const [relectura, setRelectura] = useState(0);
  const [estadoFacturaActual, setEstadoFacturaActual] = useState<EstadoFacturaResp | null>(null);
  // Eco LOCAL de lo que el usuario tipeó en los pasos 1 y 3 -- `FacturaWorkflow.estado()` no lo
  // devuelve (ver el docstring de `PasoResumen` para las 9 claves reales). Sólo alimenta el resumen;
  // nunca decide qué paso mostrar.
  const [datosVentaLocal, setDatosVentaLocal] = useState<DatosVentaInput | null>(null);
  const [clienteLocal, setClienteLocal] = useState<ReceptorInput | null>(null);
  const [pasoEdicion, setPasoEdicion] = useState<PasoEditable | null>(null);
  /** Ya se cargó algo en esta visita al asistente: «atrás» pregunta. */
  const [cargado, setCargado] = useState(false);
  const gateALaVista = useRef(gate);
  gateALaVista.current = gate;

  // Al volver (p. ej. de configurar ARCA) se vuelve a preguntar, salvo si ya estaba listo o en curso.
  useFocusEffect(
    useCallback(() => {
      const g = gateALaVista.current;
      if (g.tipo === 'listo' || g.tipo === 'verificando' || g.tipo === 'resolviendo_cuit') return;
      setGate({ tipo: 'verificando', cuit: 'cuit' in g ? g.cuit : null });
    }, []),
  );

  const vivo = useRef(true);
  // La factura de la que no se sabe si la confirmación entró; vale sólo mientras sea la que se muestra.
  // `antes` es lo que devolvió la confirmación: contra eso, y no contra lo último leído, se sabe si no salió.
  const [duda, setDuda] = useState<{ facturaId: string; antes: EstadoFacturaResp } | null>(null);
  const enDuda = facturaId !== null && duda?.facturaId === facturaId;
  // Uno por factura: la confirmación de una anterior no frena las lecturas de la que se muestra.
  const turno = useMemo(crearTurno, [facturaId]);
  /** La factura que se canceló contestando «No, era la misma». */
  const [eraLaMisma, setEraLaMisma] = useState<string | null>(null);
  const facturaALaVista = useRef(facturaId);
  facturaALaVista.current = facturaId;
  useEffect(() => () => {
    vivo.current = false;
  }, []);

  // 1. Resolver el CUIT cacheado, una vez al montar.
  useEffect(() => {
    let cancelado = false;
    leerCuitCacheado().then((cuit) => {
      if (cancelado || !vivo.current) return;
      // Sin caché NO se corta: se le pregunta igual al backend, que desde el 2026-07-21 resuelve el
      // CUIT con `primer_cuit()` cuando la llamada va sin parámetro. Cortar acá era el defecto que el
      // pedido §2 vino a arreglar — quien cambia de teléfono no tiene caché y vería "configurá tu
      // facturación" sobre un perfil que existe.
      setGate({ tipo: 'verificando', cuit });
    });
    return () => {
      cancelado = true;
    };
  }, []);

  // 2. Con CUIT resuelto, chequear el gate `puedeFacturar` contra `/afip/estado`.
  useEffect(() => {
    if (gate.tipo !== 'verificando') return;
    let cancelado = false;
    const { cuit } = gate;
    estadoAfip(cuit ?? undefined)
      .then((res) => {
        if (cancelado || !vivo.current) return;
        if (res.status === 'no_disponible') {
          setGate({ tipo: 'no_disponible' });
          return;
        }
        // 🔴 SM-N44 — la caché se CORRIGE con el CUIT del propio tenant. Si el pedido fue por un CUIT que no
        // es suyo, el backend lo echa con `conectado:false` y manda el vinculado: se reemplaza la caché y se
        // vuelve a verificar con ése. Sin esto el valor rechazado se re-escribía y la próxima lectura volvía
        // a preguntar por él, para siempre (un caché alimentado por su propia entrada rechazada no converge).
        if (res.cuitVinculado && res.cuitVinculado !== cuit) {
          void guardarCuitCacheado(res.cuitVinculado);
          setGate({ tipo: 'verificando', cuit: res.cuitVinculado });
          return;
        }
        // El CUIT que manda el backend GANA sobre el cacheado (la caché es sólo primera pintura).
        const cuitReal = res.cuit ?? cuit;
        if (!cuitReal) {
          // Ni caché ni backend: el tenant todavía no vinculó nada. Es el estado inicial legítimo.
          setGate({ tipo: 'sin_cuit' });
          return;
        }
        // SM-N44: una respuesta que dice «no» (`conectado:false`) no es fuente de verdad para la caché.
        if (res.conectado) void guardarCuitCacheado(cuitReal);
        setGate(
          res.puedeFacturar
            ? { tipo: 'listo', cuit: cuitReal }
            : { tipo: 'bloqueado', cuit: cuitReal, motivo: res.motivoNoPuedeFacturar ?? null },
        );
      })
      .catch(() => {
        if (!cancelado && vivo.current) setGate({ tipo: 'error', cuit });
      });
    return () => {
      cancelado = true;
    };
  }, [gate]);

  /**
   * 2.bis Adoptar un borrador que llega de AFUERA (Facturar desde un presupuesto).
   *
   * 🔴 **Sin esto, la pantalla adopta el id y nunca carga sus datos.** El efecto 3 (crear) es el que
   * hace la primera lectura del estado —vía `esperarEstadoEstable`—, y sembrar `facturaId` lo saltea
   * a propósito para no crear un borrador de más. El polling del efecto 5 tampoco cubre el hueco:
   * arranca **sólo mientras se está emitiendo** (`emitiendo`/`emitida`), que es justo lo que un
   * borrador recién adoptado no es. Resultado: `estadoFacturaActual` se quedaba en `null` para
   * siempre y el usuario llegaba desde el presupuesto a una pantalla muerta.
   *
   * Lo cazó un test escrito para el camino del device antes de recorrerlo — no había síntoma en
   * ninguna otra suite, porque ninguna montaba esta pantalla con un borrador ajeno.
   *
   * `esperarEstadoEstable` y no `estadoFactura` a secas: el borrador se acaba de armar con signals
   * asíncronos (receptor + ítems), así que la primera lectura puede llegar antes de que estén
   * aplicados. Es la misma función y el mismo motivo que usa el camino de creación.
   */
  /**
   * Abrir un comprobante que llegó desde la lista de actividad. Se busca por id: quien navega acá
   * sólo trae un número, y "Mis comprobantes" puede no tenerlo cargado todavía.
   */
  useEffect(() => {
    if (comprobanteIdInicial == null) return;
    let cancelado = false;
    void obtenerComprobante(comprobanteIdInicial).then((res) => {
      if (cancelado || !vivo.current) return;
      // Con una factura a medio armar no se abre encima: su «atrás» taparía la pregunta de salida.
      if (res.status === 'ok' && puedeEmpezar.current) setDetalleComprobante(res.comprobante);
    });
    return () => { cancelado = true; };
  }, [comprobanteIdInicial]);

  useEffect(() => {
    if (idAdoptado == null) return;
    let cancelado = false;
    setCreandoBorrador(true);
    setErrorBorrador(false);
    (async () => {
      const { estado } = await esperarEstadoEstable(idAdoptado);
      if (cancelado || !vivo.current) return;
      setEstadoFacturaActual(estado);
      if (estado.receptor) setClienteLocal(estado.receptor);
      if (estado.datosVenta) setDatosVentaLocal(estado.datosVenta);
      setCreandoBorrador(false);
    })().catch((error: unknown) => {
      if (!cancelado && vivo.current) {
        if (error instanceof ApiError && error.status === 404) setYaNoEsta(idAdoptado);
        else setErrorBorrador(true);
        setCreandoBorrador(false);
      }
    });
    return () => {
      cancelado = true;
    };
  }, [idAdoptado, relectura]);

  // 3. Gate pasado, vista wizard y sin factura activa -> crear el borrador y esperar a que el estado
  // se estabilice. `vista !== 'wizard'` es el guard de H-A4-5: sin él, este efecto crea un borrador
  // por el solo hecho de abrir la pantalla -- exactamente el bug que reportó la auditoría.
  useEffect(() => {
    if (vista !== 'wizard' || gate.tipo !== 'listo' || facturaId !== null) return;
    let cancelado = false;
    setCreandoBorrador(true);
    setErrorBorrador(false);
    const { cuit } = gate;
    // FACTID §2: se reusa la clave de un intento en vuelo (ref, mismo montaje) o de un intento que no
    // terminó antes del remonte (storage, dentro del TTL); si no hay ninguna, es la primera vez que
    // este borrador se intenta y se genera una nueva.
    (async () => {
      const clave = claveIdem.current ?? (await leerClaveIdemGuardada()) ?? generarId();
      if (cancelado || !vivo.current) return;
      claveIdem.current = clave;
      await guardarClaveIdem(clave);
      const res = await crearFactura(cuit, clave);
      if (cancelado || !vivo.current) return;
      if (res.status === 'no_disponible') {
        setErrorBorrador(true);
        setCreandoBorrador(false);
        return;
      }
      // La clave se borra después de la primera lectura del borrador, no al emitir -- desde acá la
      // próxima "Nueva factura" tiene que generar una clave distinta.
      const { estado } = await esperarEstadoEstable(res.facturaId);
      if (cancelado || !vivo.current) return;
      claveIdem.current = null;
      await borrarClaveIdem();
      setFacturaId(res.facturaId);
      setEstadoFacturaActual(estado);
      if (estado.receptor) setClienteLocal(estado.receptor);
      if (estado.datosVenta) setDatosVentaLocal(estado.datosVenta);
      setCreandoBorrador(false);
    })().catch(() => {
      if (!cancelado && vivo.current) {
        setErrorBorrador(true);
        setCreandoBorrador(false);
      }
    });
    return () => {
      cancelado = true;
    };
  }, [vista, gate, facturaId, reintentoBorrador]);

  /** Si lo que falló fue leer una factura que ya existe, se vuelve a leer; si fue crearla, a crearla. */
  const reintentarBorrador = () => {
    setReintentoBorrador((t) => t + 1);
    if (idAdoptado !== null && idAdoptado === facturaId) setRelectura((t) => t + 1);
  };

  const pasoBackend = estadoFacturaActual ? derivarPasoVisible(estadoFacturaActual) : null;
  /** No hay una factura a medio armar que otra pueda reemplazar: sólo ahí se ofrece empezar una. */
  const sinFacturaEnCurso =
    vista === 'listado' || (errorBorrador && facturaId === null) || (pasoBackend != null && PASOS_TERMINADOS.has(pasoBackend));
  const [errorMic, setErrorMic] = useState<string | null>(null);
  const puedeEmpezar = useRef(sinFacturaEnCurso);
  puedeEmpezar.current = sinFacturaEnCurso;

  // 4. `pasoEdicion` sólo tiene sentido mientras el backend está en `resumen` -- apenas deja de estarlo
  // (p.ej. el usuario editó datos y ahora falta algo), se limpia solo. Ver el docstring del módulo.
  useEffect(() => {
    if (pasoBackend !== 'resumen') setPasoEdicion(null);
  }, [pasoBackend]);

  /**
   * 5. Repoleo mientras AFIP trabaja.
   *
   * 🔴 **No corta en `emitida`: sigue hasta `terminado`.** El PDF se genera DESPUÉS del CAE, así que
   * entre uno y otro hay una ventana de segundos en la que la factura ya tiene CAE y todavía no tiene
   * comprobante imprimible. Cortar en `emitida` cae justo ahí.
   *
   * Medido en device el 2026-07-21 con la factura N° 7 (CAE 86290619845862): la app mostró *"el PDF no
   * está disponible"* y el control contra `GET /afip/comprobantes`, un minuto después, devolvió
   * `pdf_url` presente. O sea el PDF existía y la pantalla decía que no — mentira por leer temprano,
   * no por un fallo del backend.
   *
   * `emitida` y `entregada` son estados distintos justamente por esto: `entregada` es el que ya tiene
   * el PDF. `terminado` cubre además `rechazada`/`cancelada`, así que sirve de corte único sin
   * enumerar estados — si mañana el backend agrega uno terminal, este loop no queda girando.
   */
  useEffect(() => {
    if (!facturaId) return;
    // `entregada` también: llega con el PDF y antes de `terminado` (falta archivar la copia).
    const emitiendo = estadoFacturaActual !== null && confirmacionTomada(estadoFacturaActual);
    // Con «no se emitió» a la vista también se mira: puede salir desde otro lado, y el aviso pasaría a ser falso.
    const antes = duda?.facturaId === facturaId ? duda.antes : estadoFacturaActual?.avisoNoSalio ? estadoFacturaActual : null;
    const mirando =
      antes !== null &&
      estadoFacturaActual !== null &&
      !confirmacionTomada(estadoFacturaActual) &&
      estadoFacturaActual.estado !== 'cancelada';
    if (!mirando && (!emitiendo || estadoFacturaActual?.terminado === true)) return;
    let detenido = false;
    const intervalo = setInterval(() => {
      const vale = turno.leer();
      if (!vale) return;
      consultarEstadoFactura(facturaId)
        .then((nuevo) => {
          if (detenido || !vivo.current || !vale()) return;
          // En duda la persona puede estar editando: una lectura atrasada no le pisa lo que ve.
          // Una `repetida` que no se había visto no es atrasada: la frenó, y se sabe que no salió.
          if (mirando && !seSupoQueNoSalio(nuevo, antes) && !confirmacionTomada(nuevo) && nuevo.estado !== 'cancelada') return;
          setEstadoFacturaActual(nuevo);
        })
        .catch(() => {
          // Un fallo de red puntual no aborta el polling -- el próximo tick reintenta.
        });
    }, mirando ? INTERVALO_EN_DUDA_MS : INTERVALO_POLL_EMISION_MS);
    return () => {
      detenido = true;
      clearInterval(intervalo);
    };
  }, [facturaId, turno, duda, estadoFacturaActual?.estado, estadoFacturaActual?.terminado, estadoFacturaActual?.repetida?.id, estadoFacturaActual?.intentosSinSalir]);

  // Se supo que no salió: por el sondeo, por la confirmación o por la relectura de una edición.
  useEffect(() => {
    if (duda && estadoFacturaActual && seSupoQueNoSalio(estadoFacturaActual, duda.antes)) setDuda(null);
  }, [duda, estadoFacturaActual]);

  /**
   * 6. La factura recién emitida entra en "Mis comprobantes".
   *
   * 🔴 **La lista NO se enteraba de nada.** Se cargaba una sola vez al montar y no volvía a
   * preguntar: emitir la factura de arriba dejaba la lista de abajo mostrando el mundo anterior, en
   * la misma pantalla y a centímetros de distancia. Reportado por el operador el 2026-07-21 ("no
   * tengo ninguna factura 18, solo veo hasta la 15"), y el control por HTTP confirmó que el backend
   * sí las tenía: las 24 filas estaban, la 18 primera.
   *
   * Se relee dos veces: cuando la factura sale, para que esté aunque la persona toque «Nueva factura»
   * antes del final, y al terminar, que es cuando la fila ya tiene su PDF. `terminado` cubre además
   * `rechazada`/`cancelada`: releer ahí no agrega un comprobante y tampoco molesta.
   */
  const salio = facturaSalio(estadoFacturaActual);
  const termino = estadoFacturaActual?.terminado === true;
  useEffect(() => {
    if (!salio && !termino) return;
    void refComprobantes.current?.recargar();
    // «Facturado este mes» cambia con el comprobante recién emitido (o anulado): misma razón.
    void refResumen.current?.recargar();
  }, [facturaId, salio, termino]);

  // La factura recién emitida se debe. Una sola vez: cobrarla después ya tiene su propio aviso.
  useEffect(() => {
    if (salio) void refMeDeben.current?.recargar();
  }, [facturaId, salio]);

  /**
   * El tirón-para-actualizar. Es el ÚNICO camino que cubre lo que cambió **fuera** de esta app —otro
   * dispositivo, la web, el agente por chat, un script— porque ahí no hay ninguna acción local que
   * pudiera disparar un refresco. Ningún "recargar después de X" sirve cuando la app nunca hizo X.
   */
  const refrescarLista = useCallback(async () => {
    setRefrescandoLista(true);
    try {
      // Las dos secciones, no sólo el listado: el tirón es el ÚNICO camino que cubre lo que cambió
      // AFUERA de esta app, y un cobro registrado desde el chat o desde otro dispositivo cambia
      // justamente «Te deben». Refrescar una sola dejaría media pantalla vieja al lado de la fresca.
      await Promise.all([
        refComprobantes.current?.recargar(),
        refMeDeben.current?.recargar(),
        refResumen.current?.recargar(),
        refPendientes.current?.recargar(),
      ]);
    } finally {
      if (vivo.current) setRefrescandoLista(false);
    }
  }, []);

  /**
   * Único que anota lo que contestó un pedido sobre una factura, y sólo si sigue a la vista: la respuesta
   * de una anterior no toca la nueva.
   */
  const anotar = useCallback((id: string, nuevo: Anotacion) => {
    if (!vivo.current || facturaALaVista.current !== id) return;
    if (nuevo.cargado) setCargado(true);
    if (nuevo.datosVenta) setDatosVentaLocal(nuevo.datosVenta);
    if (nuevo.cliente) setClienteLocal(nuevo.cliente);
    if (nuevo.estado) setEstadoFacturaActual(nuevo.estado);
    if (nuevo.alResumen) setPasoEdicion(null);
  }, []);

  /** Relectura simple, sin esperar nada. Para refrescos que NO siguen a un signal. */
  const actualizarEstado = useCallback(async () => {
    if (!facturaId) throw new Error('no hay una factura activa');
    const nuevo = await consultarEstadoFactura(facturaId);
    anotar(facturaId, { estado: nuevo });
    return nuevo;
  }, [facturaId, anotar]);

  /**
   * 🔴 **Relectura DESPUÉS DE UN SIGNAL — no alcanza con leer una vez.** Los `POST` de esta pantalla
   * no ejecutan nada: mandan un signal a Temporal y devuelven 200 al instante. Leer el estado
   * inmediatamente es una carrera contra el workflow, y perderla deja la pantalla congelada sobre un
   * backend que sí avanzó: el usuario toca "Continuar", no pasa nada, y no hay error que mirar.
   *
   * Cazado en device (2026-07-21): `POST /datos-venta` → 200, el backend en `datos_venta_ok`
   * verificado por HTTP, y la pantalla seguía en el paso 1. **Intermitente**, que es lo peor: cuando
   * el signal se procesa rápido parece andar. `esperarEcoDelSignal` repolea hasta que el estado
   * cambie, con corte honesto.
   */
  const actualizarEstadoTrasSignal = useCallback(async (previo: EstadoFacturaResp | null) => {
    if (!facturaId) return;
    const eco = await esperarEcoDelSignal(facturaId, previo);
    anotar(facturaId, { estado: eco.estado });
    return eco;
  }, [facturaId, anotar]);

  /** Tras guardar un paso: visto el cambio (o no había ninguno) y sin nada pendiente, se vuelve al Resumen. */
  const verPasoGuardado = useCallback(
    async (previo: EstadoFacturaResp | null, sinCambios: boolean) => {
      const eco = await actualizarEstadoTrasSignal(previo);
      const visto = sinCambios || eco?.cambio !== false;
      // Un `motivo` nuevo es que el servidor no tomó el dato: el paso queda abierto y lo dice.
      const rechazado = eco?.estado.motivo != null && eco.estado.motivo !== previo?.motivo;
      if (facturaId && visto && !rechazado && eco?.estado.estado === 'esperando_confirmacion') anotar(facturaId, { alResumen: true });
      return visto;
    },
    [facturaId, anotar, actualizarEstadoTrasSignal],
  );

  const guardarDatosVenta = useCallback(
    async (datos: DatosVentaInput) => {
      if (!facturaId) return;
      const previo = estadoFacturaActual;
      await setDatosVenta(facturaId, datos);
      anotar(facturaId, { cargado: true, datosVenta: datos });
      return verPasoGuardado(previo, mismosDatos(datos, previo?.datosVenta));
    },
    [facturaId, anotar, verPasoGuardado, estadoFacturaActual],
  );

  const agregarItemYActualizar = useCallback(
    async (item: NuevoItem) => {
      if (!facturaId || !estadoFacturaActual) throw new Error('no hay una factura activa');
      const leido = await guardarItem(facturaId, item, estadoFacturaActual);
      anotar(facturaId, { cargado: true, estado: leido ?? undefined });
      return leido;
    },
    [facturaId, anotar, estadoFacturaActual],
  );

  const quitarItemYActualizar = useCallback(
    async (item: ItemFactura, indice: number) => {
      if (!facturaId || !estadoFacturaActual) throw new Error('no hay una factura activa');
      const leido = await quitarItemYLeer(facturaId, item, indice, estadoFacturaActual);
      anotar(facturaId, { cargado: true, estado: leido ?? undefined });
      return leido;
    },
    [facturaId, anotar, estadoFacturaActual],
  );

  const guardarClienteYActualizar = useCallback(
    async (receptor: ReceptorInput) => {
      if (!facturaId) return;
      const previo = estadoFacturaActual;
      await setCliente(facturaId, receptor);
      anotar(facturaId, { cargado: true, cliente: receptor });
      return verPasoGuardado(previo, mismoReceptor(receptor, previo?.receptor));
    },
    [facturaId, anotar, verPasoGuardado, estadoFacturaActual],
  );

  const confirmarYEmitir = useCallback(async (): Promise<ConfirmarResultado> => {
    if (!facturaId || !estadoFacturaActual) return { emitida: false, motivo: 'no hay una factura activa' };
    let resultado: ConfirmarResultado;
    try {
      resultado = await turno.confirmar(() => confirmarConTokenFresco(facturaId, estadoFacturaActual));
    } catch (error) {
      if (esSesionCambiada(error)) throw error;
      return { emitida: false, motivo: enDuda ? MOTIVO_EN_DUDA : 'No pudimos emitirla. Probá de nuevo.' };
    }
    // Se puede salir con «‹ Volver» y empezar otra mientras se confirma: si ya se muestra otra, no se toca nada.
    if (!vivo.current || facturaALaVista.current !== facturaId) return resultado;
    if (resultado.estado) {
      if (resultado.enDuda) setDuda({ facturaId, antes: resultado.estado });
      else if (resultado.emitida) setDuda(null);
      setEstadoFacturaActual(resultado.estado);
    }
    return resultado;
  }, [facturaId, estadoFacturaActual, enDuda]);

  const cancelarYActualizar = useCallback(async () => {
    if (!facturaId) return;
    const eraRepetida = estadoFacturaActual?.repetida != null;
    try {
      await cancelarFactura(facturaId);
      if (eraRepetida) setEraLaMisma(facturaId);
      await actualizarEstado();
    } catch (error) {
      if (esSesionCambiada(error)) throw error;
      // Lo que manda es cómo quedó: un 409 puede ser que ya se emitió.
      const nuevo = await actualizarEstado().catch(() => null);
      // Sin relectura no se sabe cómo quedó: un error que no es `ApiError` se dice como «sin confirmar».
      if (!nuevo) throw new Error('cancelacion_sin_confirmar');
      if (nuevo.estado !== 'cancelada' && !confirmacionTomada(nuevo)) throw error;
      if (eraRepetida && nuevo.estado === 'cancelada') setEraLaMisma(facturaId); // entró y se perdió la respuesta
    }
  }, [facturaId, actualizarEstado, estadoFacturaActual]);

  /**
   * Entra al wizard y arranca un borrador nuevo. Es el ÚNICO camino de entrada (H-A4-5): lo usa tanto
   * el pill "Nueva factura" del listado (arrancar desde cero) como los botones "Nueva factura" de los
   * estados terminales (comprobante/rechazada/cancelada) -- misma acción, dos lugares.
   */
  const reiniciarAsistente = useCallback(() => {
    // Ni la factura que «Te deben» estaba pidiendo se abre encima de la nueva.
    refMeDeben.current?.olvidarApertura();
    // Ya desde acá, sin esperar al render: lo que conteste la anterior no se anota.
    facturaALaVista.current = null;
    setFacturaId(null);
    // Corta la lectura del borrador adoptado: si llega tarde no pisa al nuevo.
    setIdAdoptado(null);
    setCreandoBorrador(false);
    setYaNoEsta(null);
    setCargado(false);
    setEstadoFacturaActual(null);
    setDatosVentaLocal(null);
    setClienteLocal(null);
    setPasoEdicion(null);
    // Si lo que falló fue crear el borrador, nada de lo de arriba vuelve a disparar el efecto 3.
    if (errorBorrador) setReintentoBorrador((t) => t + 1);
    setErrorBorrador(false);
    setErrorMic(null);
  }, [errorBorrador]);
  const nuevaFactura = useCallback(() => {
    // Una grabación sin resolver bloquea todo lo demás: el campo que la muestra se oculta al empezar.
    if (hayCapturaEnCurso()) return;
    reiniciarAsistente();
    setVista('wizard');
  }, [reiniciarAsistente]);
  const volverAlListado = useCallback(() => {
    reiniciarAsistente();
    setVista('listado');
  }, [reiniciarAsistente]);

  /** Abre una factura de «Pendientes», en el paso en que esté. No emite. */
  const abrirPendiente = useCallback(
    (id: string) => {
      if (hayCapturaEnCurso()) return;
      reiniciarAsistente();
      setFacturaId(id);
      setIdAdoptado(id);
      // Puede ser la que ya estaba adoptada (se la terminó y se toca su fila vieja): se la lee igual.
      setRelectura((t) => t + 1);
      setVista('wizard');
    },
    [reiniciarAsistente],
  );

  // SM-P19 (orden 2026-11-06) — la card de factura se PRELLENA DENTRO de la función, sin pasar por el chat (mismo camino
  // que Gastos/Ingresos/Presupuestos/Clientes: `dictado:factura`). El backend PROPONE un borrador (nunca emite) y devuelve
  // su `facturaId`; adoptarlo abre el wizard sobre ESE borrador, igual que `facturaIdInicial`. Emitir sigue detrás de la
  // confirmación del wizard (`FacturaWorkflow.confirmar`, token atado al contenido): dictar nunca la dispara.
  const dictado = useDictadoFactura();
  const hayCaptura = useHayCapturaEnCurso();
  // El aviso de un dictado anterior no acompaña a la factura que se está armando.
  const avisoMic = errorMic ?? (sinFacturaEnCurso ? dictado.aviso : null);
  const alDictarFactura = useCallback(
    async (texto: string) => {
      if (!puedeEmpezar.current) {
        setErrorMic(AVISO_DICTADO_SIN_ABRIR);
        return;
      }
      setErrorMic(null);
      refMeDeben.current?.olvidarApertura();
      const propuesta = await dictado.dictar(texto);
      // Con o sin propuesta: si volvió con una pregunta, también queda para después y se dice.
      if (!puedeEmpezar.current) {
        setErrorMic(AVISO_DICTADO_SIN_ABRIR);
        return;
      }
      if (propuesta !== null) {
        // La fila pudo tocarse mientras el dictado se resolvía.
        refMeDeben.current?.olvidarApertura();
        setEstadoFacturaActual(null);
        setDatosVentaLocal(null);
        setClienteLocal(null);
        setPasoEdicion(null);
        setErrorBorrador(false);
        setCargado(true);
        setFacturaId(propuesta.facturaId);
        setIdAdoptado(propuesta.facturaId);
        setVista('wizard');
      }
      // Sin card: o hay una PREGUNTA pendiente (dictado incompleto; el hilo queda abierto en el hook y la próxima frase
      // la contesta desde el cursor) o un aviso del degradado. Ninguna va al chat: es la conversación de la función.
    },
    // `dictado.dictar` es estable (useCallback del hook).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dictado.dictar],
  );

  // Un borrador en preparación es otro contenido: al llegar sus datos, el paso se ve desde el principio.
  const contenidoVisible = vista === 'listado' ? 'listado' : ((pasoBackend === 'resumen' ? pasoEdicion : null) ?? pasoBackend ?? 'preparando');

  const cuitConocido = gate.tipo === 'listo' || gate.tipo === 'bloqueado' ? gate.cuit : null;

  return (
    <MarcoGlass titulo="Facturación" icono="facturacion" sinIcono testID="pantalla-facturacion">
      <ScrollFormulario
        style={styles.scroll}
        testID="facturacion-lista"
        contenidoVisible={contenidoVisible}
        contentContainerStyle={[styles.contenido, { padding: tema.espacio.md, gap: 24, paddingBottom: 120 }]}
        refreshControl={
          <RefreshControl
            testID="facturacion-refresco"
            refreshing={refrescandoLista}
            onRefresh={refrescarLista}
            tintColor={tema.color.acento}
            colors={[tema.color.acento]}
          />
        }
      >
        {gate.tipo === 'resolviendo_cuit' || gate.tipo === 'verificando' ? (
          <ActivityIndicator testID="facturacion-cargando" color={tema.color.acento} />
        ) : gate.tipo === 'bloqueado' && gate.motivo != null ? (
          <BloqueNoPuedeFacturar motivo={gate.motivo} />
        ) : gate.tipo === 'sin_cuit' || gate.tipo === 'bloqueado' ? (
          <BloqueConfigurar />
        ) : gate.tipo === 'no_disponible' ? (
          <Text testID="facturacion-no-disponible" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.base }}>
            La facturación todavía no está disponible.
          </Text>
        ) : gate.tipo === 'error' ? (
          <AvisoReintentar
            testID="facturacion-error-estado"
            texto="No pudimos verificar tu estado de facturación."
            onReintentar={() => setGate({ tipo: 'verificando', cuit: gate.cuit })}
          />
        ) : facturaId !== null && yaNoEsta === facturaId ? (
          <View testID="facturacion-ya-no-esta" style={{ gap: tema.espacio.md }}>
            <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>{TEXTO_FACTURA_YA_NO_ESTA}</Text>
            <FilaBotones
              botones={[{ etiqueta: ETIQUETA_VOLVER_A_LA_LISTA, onPress: volverAlListado, testID: 'facturacion-volver-lista' }]}
            />
          </View>
        ) : errorBorrador ? (
          <View testID="facturacion-error-borrador" style={{ gap: tema.espacio.sm }}>
            <Text style={{ color: tema.color.peligro, fontSize: tema.tipo.base }}>
              {facturaId !== null && idAdoptado === facturaId ? 'No pudimos abrir esta factura.' : 'No pudimos iniciar una factura nueva.'}
            </Text>
            <FilaBotones
              testID="facturacion-error-borrador-botones"
              botones={[
                {
                  etiqueta: 'Reintentar',
                  onPress: reintentarBorrador,
                  testID: 'facturacion-error-borrador-reintentar',
                },
              ]}
            />
          </View>
        ) : vista === 'listado' ? (
          // H-A4-5: aterrizaje en el listado -- nada que pintar acá, «Te deben» + «Mis comprobantes»
          // (con el pill "Nueva factura" que entra al wizard) van más abajo, fuera de este bloque.
          null
        ) : creandoBorrador || !facturaId || !estadoFacturaActual || pasoBackend == null ? (
          <ActivityIndicator testID="facturacion-cargando" color={tema.color.acento} />
        ) : (
          <>
          {/* Venció un dato y no hay resumen: el porqué va arriba del paso que falta. */}
          {!!estadoFacturaActual.avisoNoSalio && !enDuda && ['datos_venta', 'items', 'cliente'].includes(pasoBackend) && (
            <View
              testID="facturacion-no-salio"
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
              style={{
                backgroundColor: tema.color.superficieAlta,
                borderColor: tema.color.borde,
                borderWidth: 1,
                borderRadius: tema.radio.sm,
                padding: tema.espacio.sm,
              }}
            >
              <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>{estadoFacturaActual.avisoNoSalio}</Text>
            </View>
          )}
          <PasoActivo
            pasoBackend={pasoBackend}
            pasoEdicion={pasoEdicion}
            estado={estadoFacturaActual}
            datosVentaLocal={datosVentaLocal}
            clienteLocal={clienteLocal}
            onGuardarDatosVenta={guardarDatosVenta}
            onAgregarItem={agregarItemYActualizar}
            onQuitarItem={quitarItemYActualizar}
            onActualizarItems={actualizarEstado}
            onGuardarCliente={guardarClienteYActualizar}
            onConfirmar={confirmarYEmitir}
            onCancelar={cancelarYActualizar}
            enDuda={enDuda}
            eraLaMisma={facturaId !== null && eraLaMisma === facturaId}
            onEditar={setPasoEdicion}
            onVolverResumen={() => setPasoEdicion(null)}
            onNuevaFactura={nuevaFactura}
            // Con el detalle abierto, «atrás» es del detalle: un solo registro por marco.
            salida={
              detalleComprobante == null
                ? {
                    cargado,
                    enDuda,
                    vence: estadoFacturaActual.vence,
                    // La que trajo un presupuesto o el chat vuelve a donde se estaba.
                    alSalir: facturaId === facturaIdInicial ? () => router.back() : volverAlListado,
                  }
                : undefined
            }
            onCobroRegistrado={() => {
              void refMeDeben.current?.recargar();
              void refComprobantes.current?.recargar();
            }}
          />
          </>
        )}

        {cuitConocido && (
          <>
            {/* `factura` (mapeo 2026-10-12): el resumen del mes abre la pantalla, como en el prototipo.
                La cifra viene del backend (`portada.mes.facturado`) — ver `ResumenFacturado.tsx`. */}
            <ResumenFacturado ref={refResumen} />
            {/* Sólo sin una factura a medio armar, como el alta de Gastos o Presupuestos: empezar otra la
                reemplazaría. Para eso se sale con «atrás», que pregunta. Tampoco está con la cuenta bloqueada: no
                haría nada. Mismo testID que web (`scripts/ci/testid-paridad-excepciones.json`). */}
            {/* Mismo criterio que Gastos (Martin 14/11, ver `BotonAcceso`): la vía manual va callada, en tarjeta
                blanca; la terracota queda para el micrófono del dock. */}
            {gate.tipo === 'listo' && sinFacturaEnCurso && (
              <View testID="facturacion-nueva-factura-fila">
                <BotonAcceso
                  testID="facturacion-nueva-factura-pill"
                  onPress={nuevaFactura}
                  icono={<IconoLapiz color={tema.color.acentoTinta} />}
                  etiqueta="Nueva factura"
                />
              </View>
            )}
            {gate.tipo === 'listo' && (
              <SeccionPendientes ref={refPendientes} visible={sinFacturaEnCurso} onAbrir={abrirPendiente} />
            )}
            {/* Las listas tampoco están con una factura a medio armar: el detalle que abren tapa la pregunta de salida. */}
            {(sinFacturaEnCurso || gate.tipo !== 'listo') && (
              <>
                {/* Martin 15/11: «Nueva factura» subió y queda pegada a la cifra, como las vías de alta de Gastos. */}
                {/* «Te deben» ANTES del listado completo: es la pregunta que se hace primero al abrir
                    Facturación. Sección de esta misma pantalla y no destino aparte — lo que se debe SON
                    las facturas emitidas, y separarlas obligaría a preguntarse en cuál de los dos
                    lugares está una factura concreta. */}
                <SeccionMeDeben ref={refMeDeben} onVerDetalle={abrirDetalle} />
                {/* 🔴 Decisión C: el buscador envuelve SÓLO «Mis comprobantes» —no «Te deben» (otra
                    pregunta) ni el wizard—. Sin query, la sección rica (con anular, PDF, CAE) se muestra
                    intacta; con query pega a `/actividad?funcion=facturacion&q=` (cruza factura +
                    nota_credito) y muestra el card uniforme. Ubicación mía por default; si planificación
                    prefiere otra, es un solo movimiento. */}
                <BuscadorActividad
                  funcion="facturacion"
                  testIDBase="facturacion-busqueda"
                  placeholder="Buscar un comprobante"
                  sinEtiqueta
                  ocultarCampo={sinComprobantes}
                >
                  <SeccionMisComprobantes
                    ref={refComprobantes}
                    cuit={cuitConocido}
                    onVerDetalle={abrirDetalle}
                    onAnulacion={alAnular}
                    onVacio={setSinComprobantes}
                  />
                </BuscadorActividad>
              </>
            )}
          </>
        )}
      </ScrollFormulario>

      {/* SM-J1 + SM-P14: el dock al pie, fuera del scroll. Lo escrito o dictado se MANDA al chat y recién después se
          vuelve a él (orden del operador): la card HITL del chat es el único gate de una emisión; mandar no emite. */}
      {sinFacturaEnCurso && dictado.pregunta != null && (
        <Text testID="facturacion-dictado-pregunta" accessibilityLiveRegion="polite" style={{ color: tema.color.texto, fontSize: tema.tipo.chico, paddingHorizontal: 18, paddingBottom: 4 }}>
          {dictado.pregunta}
        </Text>
      )}
      {avisoMic != null && (
        <Text testID="facturacion-mic-error" style={{ color: tema.color.peligro, fontSize: tema.tipo.chico, paddingHorizontal: 18 }}>
          {avisoMic}
        </Text>
      )}
      <AvisoDictado testID="facturacion-dictado" ocupado={dictado.ocupado} aviso={null} />
      <DockFuncion
        contexto="factura"
        placeholder="Una factura, o hablá…"
        onTexto={(t) => void alDictarFactura(t)}
        onError={setErrorMic}
        disabled={dictado.ocupado}
        // Con una grabación abierta no se oculta: sus controles son la única forma de cerrarla.
        oculto={!sinFacturaEnCurso && !hayCaptura}
      />

      {/* 🔴 FUERA del `ScrollFormulario`, a propósito. Un overlay absoluto montado DENTRO del scroll
          se posiciona contra el contenido —miles de píxeles con 20 comprobantes— y aparece centrado
          lejos de la vista: existe, responde, y no se ve. Pasó exactamente eso en device
          (2026-07-21) y el `onPress` llegaba. Acá el padre es el marco, que mide la pantalla. */}
      {detalleComprobante != null && (
        <DetalleComprobante
          comprobante={detalleComprobante}
          onCerrar={() => setDetalleComprobante(null)}
          onCobroCambiado={() => {
            void refMeDeben.current?.recargar();
            void refComprobantes.current?.recargar();
          }}
        />
      )}
    </MarcoGlass>
  );
}

/** SM-E1 — `puedeFacturar:false` con un motivo que NO es «falta configurar»: se explica y NO se ofrece
 *  configurar (sería pedirle rehacer lo ya configurado). */
function BloqueNoPuedeFacturar({ motivo }: { motivo: MotivoNoPuedeFacturar }) {
  const tema = useTema();
  return (
    <Text testID="facturacion-no-puede-facturar" style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
      {motivo === 'condicion_iva_no_soportada'
        ? TEXTO_FACTURACION_CONDICION_NO_SOPORTADA
        : TEXTO_FACTURACION_MOTIVO_DESCONOCIDO}
    </Text>
  );
}

/** El CTA de «todavía no configuraste tu facturación»: sin CUIT (`sin_cuit`), `puedeFacturar:false` SIN
 *  motivo, y el rechazo-red-de-seguridad de `maquinaEstado.ts` (certificado revocado). Un
 *  `puedeFacturar:false` CON motivo NO pasa por acá: ver `BloqueNoPuedeFacturar`. */
function BloqueConfigurar({ testID = 'facturacion-cta-configurar' }: { testID?: string }) {
  const tema = useTema();
  return (
    <View testID={testID} style={{ gap: tema.espacio.sm }}>
      <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
        Todavía no configuraste tu facturación ARCA. Vinculá tu cuenta para emitir comprobantes.
      </Text>
      <FilaBotones
        testID={`${testID}-botones`}
        botones={[
          {
            etiqueta: 'Configurar facturación',
            onPress: () => empujarUnaVez('/ajustes-afip', '/facturacion'),
            variante: 'primario',
            testID: `${testID}-boton`,
          },
        ]}
      />
    </View>
  );
}

interface PasoActivoProps {
  pasoBackend: PasoVisible;
  pasoEdicion: PasoEditable | null;
  estado: EstadoFacturaResp;
  datosVentaLocal: DatosVentaInput | null;
  clienteLocal: ReceptorInput | null;
  onGuardarDatosVenta: (datos: DatosVentaInput) => Promise<boolean | void>;
  onAgregarItem: (item: NuevoItem) => Promise<EstadoFacturaResp | null>;
  onQuitarItem: (item: ItemFactura, indice: number) => Promise<EstadoFacturaResp | null>;
  onActualizarItems: () => Promise<EstadoFacturaResp>;
  onGuardarCliente: (receptor: ReceptorInput) => Promise<boolean | void>;
  onConfirmar: () => Promise<ConfirmarResultado>;
  onCancelar: () => Promise<void>;
  eraLaMisma: boolean;
  enDuda: boolean;
  onEditar: (paso: PasoEditable) => void;
  onVolverResumen: () => void;
  onNuevaFactura: () => void;
  /** Se registró/deshizo un cobro desde la card de éxito (`TarjetaComprobante`). Refresca «Te deben»
   *  y «Mis comprobantes». */
  onCobroRegistrado: () => void;
  salida?: SalidaPaso;
}

/** El `switch` del paso VISIBLE (backend, salvo que `pasoEdicion` lo override estando en resumen -- ver
 *  el docstring de `PantallaFacturacion`). Aislado en su propio componente para que el `switch` no viva
 *  mezclado con los ~10 `useState`/`useEffect` de arriba. */
function PasoActivo({
  pasoBackend,
  pasoEdicion,
  estado,
  datosVentaLocal,
  clienteLocal,
  onGuardarDatosVenta,
  onAgregarItem,
  onQuitarItem,
  onActualizarItems,
  onGuardarCliente,
  onConfirmar,
  onCancelar,
  eraLaMisma,
  enDuda,
  onEditar,
  onVolverResumen,
  onNuevaFactura,
  onCobroRegistrado,
  salida,
}: PasoActivoProps) {
  const tema = useTema();
  const enEdicionDesdeResumen = pasoBackend === 'resumen' && pasoEdicion != null;
  const pasoMostrado = enEdicionDesdeResumen ? pasoEdicion : pasoBackend;

  switch (pasoMostrado) {
    case 'datos_venta':
      return (
        <PasoDatosVenta
          estado={estado}
          onGuardar={onGuardarDatosVenta}
          modoEdicion={enEdicionDesdeResumen}
          onVolverResumen={onVolverResumen}
          salida={salida}
        />
      );
    case 'items':
      return (
        <PasoItems
          estado={estado}
          onAgregar={onAgregarItem}
          onQuitar={onQuitarItem}
          onActualizar={onActualizarItems}
          permiteEditar
          modoEdicion={enEdicionDesdeResumen}
          onVolverResumen={onVolverResumen}
          salida={salida}
        />
      );
    case 'cliente':
      return (
        <PasoCliente
          estado={estado}
          onGuardar={onGuardarCliente}
          modoEdicion={enEdicionDesdeResumen}
          onVolverResumen={onVolverResumen}
          salida={salida}
        />
      );
    case 'resumen':
      return (
        <PasoResumen
          estado={estado}
          enDuda={enDuda}
          ambiente={estado.ambiente ?? null}
          datosVenta={estado.datosVenta ?? datosVentaLocal}
          cliente={estado.receptor ?? clienteLocal}
          onConfirmar={onConfirmar}
          onCancelar={onCancelar}
          onEditar={onEditar}
          salida={salida}
        />
      );
    case 'emitiendo':
      return <ActivityIndicator testID="facturacion-paso-emitiendo" color={tema.color.acento} />;
    case 'comprobante':
      return (
        <TarjetaComprobante
          estado={estado}
          onNuevaFactura={onNuevaFactura}
          onCobroRegistrado={onCobroRegistrado}
        />
      );
    case 'configurar_rechazo':
      return <BloqueConfigurar />;
    case 'rechazada':
      return (
        <View testID="facturacion-rechazada" style={{ gap: tema.espacio.md }}>
          <Text
            style={{
              color: esRechazoDeArca(estado.motivoCodigo) ? tema.color.peligro : tema.color.texto,
              fontFamily: tema.fuente.uiSemibold,
              fontSize: tema.tipo.grande,
            }}
          >
            {tituloDeFacturaNoEmitida(estado.motivoCodigo)}
          </Text>
          {estado.motivo?.trim() ? (
            <Text testID="facturacion-rechazada-motivo" style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
              {estado.motivo}
            </Text>
          ) : null}
          <FilaBotones
            testID="facturacion-rechazada-botones"
            botones={[{ etiqueta: 'Nueva factura', onPress: onNuevaFactura, testID: 'facturacion-rechazada-nueva' }]}
          />
        </View>
      );
    case 'cancelada':
      return (
        <View testID="facturacion-cancelada" style={{ gap: tema.espacio.md }}>
          {estado.motivoCodigo === 'dictado_vencido' ? (
            <Text testID="facturacion-vencida" style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
              {TEXTO_FACTURA_VENCIDA}
            </Text>
          ) : (
            <Text style={{ color: tema.color.texto, fontFamily: tema.fuente.uiSemibold, fontSize: tema.tipo.grande }}>
              Factura cancelada
            </Text>
          )}
          {eraLaMisma && (
            <Text testID="facturacion-cancelada-era-la-misma" style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
              {AVISO_ERA_LA_MISMA}
            </Text>
          )}
          <FilaBotones
            testID="facturacion-cancelada-botones"
            botones={[{ etiqueta: 'Nueva factura', onPress: onNuevaFactura, testID: 'facturacion-cancelada-nueva' }]}
          />
        </View>
      );
    default:
      // Unión abierta (`EstadoFactura`) -- un estado nuevo del backend no crashea, se admite sin mentir.
      return (
        <Text testID="facturacion-paso-desconocido" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.base }}>
          Estado no reconocido: {estado.estado}
        </Text>
      );
  }
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  contenido: { flexGrow: 1 },
});
