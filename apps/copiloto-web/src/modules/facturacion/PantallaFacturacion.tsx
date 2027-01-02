import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  ApiError,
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
  ETIQUETA_SEGUIR_ACA,
  ETIQUETA_VOLVER_A_LA_LISTA,
  TEXTO_FACTURA_VENCIDA,
  TEXTO_FACTURA_YA_NO_ESTA,
  TEXTO_VOLVER_CON_PASO_ABIERTO,
} from '@copiloto/core';

import { Button, Skeleton } from '../../design-system';
import { generarId } from '../../util/id';
import { DockEntrada } from '../chat/DockEntrada';
import { TarjetaFacturaPropuesta } from '../chat/TarjetaFacturaPropuesta';
import { DetalleComprobante } from './DetalleComprobante';
import { derivarPasoVisible, type PasoVisible } from './maquinaEstado';
import { PasoCliente } from './PasoCliente';
import { PasoDatosVenta } from './PasoDatosVenta';
import { PasoItems } from './PasoItems';
import { PasoResumen } from './PasoResumen';
import { ResumenFacturacion, type ResumenFacturacionHandle } from './ResumenFacturacion';
import { SeccionMeDeben, type SeccionMeDebenHandle } from './SeccionMeDeben';
import { SeccionMisComprobantes, type SeccionMisComprobantesHandle } from './SeccionMisComprobantes';
import { SeccionPendientes } from './SeccionPendientes';
import { TarjetaComprobante } from './TarjetaComprobante';
import { useDictadoFuncion } from '../voz/useDictadoFuncion';
import './facturacion.css';

const INTERVALO_POLL_EMISION_MS = 1500;
/** Sin saber si la confirmación entró, cada cuánto se vuelve a mirar. */
const INTERVALO_EN_DUDA_MS = 5000;

const CLAVE_IDEM_STORAGE_KEY = 'copiloto-facturacion-idem-key';
const CLAVE_IDEM_TTL_MS = 10 * 60 * 1000;

/**
 * Ciclo de vida de `idem_key` para "Nueva factura" (contrato
 * `planificacion-a-todos_FACTID-mitad-frontend-idem-key-en-nueva-factura`, 2026-09-29, §2): la clave
 * vive SÓLO mientras el POST a `crearFactura` está en vuelo -- se genera con el primer intento, se
 * reusa en reintentos (red, `reintentoBorrador`, remonte, segunda pestaña dentro de la ventana) y se
 * borra apenas llega el `facturaId`. `localStorage` (no `sessionStorage`: el caso "dos pestañas" exige
 * compartir storage) con TTL de 10 min para que un corte de conexión no deje una clave huérfana que
 * adopte un borrador viejo para siempre -- mismo bug de fondo que `podarResolucionesCard` (BL-V32).
 * Best-effort, igual que `resolucionCardPropuesta.ts`: si `localStorage` falla, se degrada a generar
 * una clave nueva por intento, que es el comportamiento de ANTES de este mecanismo.
 */
function leerClaveIdemGuardada(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(CLAVE_IDEM_STORAGE_KEY);
    if (!raw) return null;
    const { clave, ts } = JSON.parse(raw) as { clave?: string; ts?: number };
    if (!clave || typeof ts !== 'number' || Date.now() - ts > CLAVE_IDEM_TTL_MS) return null;
    return clave;
  } catch {
    return null;
  }
}

function guardarClaveIdem(clave: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(CLAVE_IDEM_STORAGE_KEY, JSON.stringify({ clave, ts: Date.now() }));
  } catch {
    // best-effort -- ver docstring de arriba.
  }
}

function borrarClaveIdem(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(CLAVE_IDEM_STORAGE_KEY);
  } catch {
    // best-effort -- ver docstring de arriba.
  }
}

const MESES = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
] as const;

/** "Agosto" -- período que acompaña al nombre de la función en el stack (CLAUDE.md §5). Sin campo
 *  `período` propio en la API de facturación: se formatea el mes calendario actual, igual criterio
 *  que `ResumenFacturacion` para la cifra del bloque. */
function nombreMesActual(): string {
  const mes = MESES[new Date().getMonth()] ?? '';
  return mes.charAt(0).toUpperCase() + mes.slice(1);
}

type PasoEditable = Extract<PasoVisible, 'datos_venta' | 'items' | 'cliente'>;

const PASOS_TERMINADOS: ReadonlySet<PasoVisible> = new Set<PasoVisible>(['comprobante', 'rechazada', 'cancelada', 'configurar_rechazo']);
const PASOS_DE_CARGA: ReadonlySet<PasoVisible> = new Set<PasoVisible>(['datos_venta', 'items', 'cliente']);

/** Lo que un pedido dejó para mostrar. */
interface Anotacion {
  estado?: EstadoFacturaResp;
  datosVenta?: DatosVentaInput;
  cliente?: ReceptorInput;
  /** El paso que se editaba quedó guardado: se vuelve al resumen. */
  alResumen?: boolean;
}

type EstadoGate =
  | { tipo: 'verificando' }
  | { tipo: 'sin_cuit' }
  | { tipo: 'no_disponible' }
  | { tipo: 'error' }
  /** `motivo` null = falta configurar (CTA «Configurar»); con valor = SM-E1: no es por configurar. */
  | { tipo: 'bloqueado'; cuit: string; motivo: MotivoNoPuedeFacturar | null }
  | { tipo: 'listo'; cuit: string };

/**
 * `PantallaFacturacion` — port de `apps/mobile/src/modules/facturacion/PantallaFacturacion.tsx` a
 * `copiloto-web`. **PR1: el wizard de creación** (gate + los 4 pasos). **PR2: comprobante emitido +
 * cobro** (`TarjetaComprobante` + `SeccionCobro`). **PR3: "Mis comprobantes" + anulación**
 * (`SeccionMisComprobantes`) + `DetalleComprobante` como overlay. **PR4 (este): "Te deben"**
 * (`SeccionMeDeben`) montada como sección fija arriba del listado, y `DetalleComprobante` cableado como
 * overlay que abre `PantallaFacturacion` al tocar una fila de `SeccionMisComprobantes` — mismo patrón
 * que mobile: dos secciones fijas + el wizard/gate, no tabs separados.
 *
 * 🔴 **Sin el shell.** El wiring del tab de Facturación en el shell de `copiloto-web` (dónde vive esta
 * pantalla dentro de la navegación general) es explícitamente NO-alcance de este PR — lo hace la sesión
 * frontend por separado.
 *
 * 🔴 **El paso visible se DERIVA, nunca se cuenta.** `derivarPasoVisible` (`maquinaEstado.ts`) traduce
 * `EstadoFacturaResp.estado` a la pantalla correspondiente; esta pantalla NO mantiene un `useState` de
 * "paso actual" paralelo -- si lo hiciera, se desincronizaría apenas el usuario borrara un ítem estando
 * en el resumen (el backend recalcula `estado` a partir de los datos, así que la próxima lectura ya
 * retrocede sola). La ÚNICA excepción es `pasoEdicion`: un toggle LOCAL que sólo importa mientras el
 * backend ya está en `esperando_confirmacion` y el usuario pidió "Editar y confirmar" -- se limpia solo
 * apenas el backend deja de estar en resumen (ver el `useEffect` de `pasoBackend` más abajo).
 *
 * 🔴 **El gate es `puedeFacturar`, ANTES de crear un borrador.** Un tenant sin certificado hace que el
 * borrador nazca TERMINAL -- `{estado:'rechazada', terminado:true, motivo:'sin_certificado_afip'}` en el
 * primer poll, sin ventana de convergencia. Por eso el gate se resuelve ANTES de llamar `crearFactura` --
 * un usuario nuevo nunca ve la palabra "rechazada" por no haber configurado nada todavía. El caso queda
 * igual como red de seguridad en `maquinaEstado.ts` (`configurar_rechazo`).
 *
 * 🔴 **Sin caché de CUIT.** A diferencia de mobile (que cachea el CUIT en `AsyncStorage` como
 * optimización de primera pintura), esta pantalla le pregunta siempre al backend vía `estadoAfip()` sin
 * parámetro -- el backend ya resuelve el CUIT con `primer_cuit()` cuando la llamada va sin argumento
 * (confirmado contra `afip.ts::EstadoAfip.cuit`). No hay `cuitCache.ts` que portar en PR1.
 *
 * 🔴 **El wizard queda DETRÁS de "Nueva factura" (H-A4-5, auditoría 2026-09-22).** El mockup fuente
 * (`Prototipo frontend/odobi-ui/mockups/05-facturacion/DECISIONES.md`) es explícito: *"la app de
 * Facturación en Apps queda como historial/listado, no como flujo de creación"* -- crear una factura
 * es un acto del chat, no de esta pantalla. Antes de este fix, el efecto 3 (más abajo) creaba un
 * borrador SOLO por abrir la pantalla, así que el aterrizaje era el wizard, no el listado. `vista`
 * decide si se muestra el listado (resumen + «Te deben» + «Mis comprobantes») o el wizard; sólo entra
 * a `'wizard'` una acción explícita del usuario (el pill "Nueva factura", que reusa `nuevaFactura` --
 * mismo handler para "arrancar desde el listado" y "hacer otra factura tras terminar una", porque las
 * dos son literalmente la misma acción). Con `facturaIdInicial` (adoptar un borrador de un presupuesto)
 * arranca directo en `'wizard'`: ESA sí es una acción explícita, ocurrida en la pantalla de origen.
 */
export interface PantallaFacturacionProps {
  /**
   * Un borrador de factura YA creado, del que esta pantalla tiene que hacerse cargo en vez de crear
   * uno nuevo (p. ej. "Facturar" desde un presupuesto, PR fuera de alcance de PR1 pero el prop se porta
   * igual porque el efecto de creación ya lo respeta).
   */
  facturaIdInicial?: string;
  /** El CTA de `BloqueConfigurar` ("Configurar facturación") navega al tab Ajustes -- el wiring
   *  final del shell (mismo criterio que el resto de M-WEB: quien monta decide el destino, no el
   *  módulo). `undefined` = el botón queda deshabilitado (mismo estado que antes del wiring). */
  onConfigurar?: () => void;
}

export function PantallaFacturacion({ facturaIdInicial, onConfigurar }: PantallaFacturacionProps = {}) {
  const [gate, setGate] = useState<EstadoGate>({ tipo: 'verificando' });
  // H-A4-5: arranca en 'listado' salvo que llegue un borrador de afuera (`facturaIdInicial`), que ya ES
  // la acción explícita que justifica entrar directo al wizard. Ver el docstring del módulo.
  const [vista, setVista] = useState<'listado' | 'wizard'>(facturaIdInicial != null ? 'wizard' : 'listado');
  const [facturaId, setFacturaId] = useState<string | null>(facturaIdInicial ?? null);
  /** El borrador de afuera del que hay que hacerse cargo: el de `facturaIdInicial` o, desde SM-P13, el que
   *  el usuario dictó y eligió «Completar a mano». Mismo camino de adopción para los dos. Un objeto, para poder volver a adoptar el mismo id. */
  const [borradorAdoptar, setBorradorAdoptar] = useState(facturaIdInicial != null ? { id: facturaIdInicial } : null);
  const dictado = useDictadoFuncion('factura');
  // La card se monta al FINAL de la pantalla, detrás del dock sticky: en navegador real (SM-P13) quedaba
  // fuera de pantalla sin ninguna señal. Al aparecer una propuesta nueva se la trae a la vista.
  const refTarjetaDictado = useRef<HTMLDivElement>(null);
  const refPantalla = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (dictado.propuesta == null) return;
    refTarjetaDictado.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [dictado.propuesta]);
  useEffect(() => {
    if (facturaIdInicial != null) setBorradorAdoptar((b) => (b?.id === facturaIdInicial ? b : { id: facturaIdInicial }));
  }, [facturaIdInicial]);
  const [creandoBorrador, setCreandoBorrador] = useState(false);
  const [errorBorrador, setErrorBorrador] = useState(false);
  const [reintentoBorrador, setReintentoBorrador] = useState(0);
  const [estadoFacturaActual, setEstadoFacturaActual] = useState<EstadoFacturaResp | null>(null);
  // Eco LOCAL de lo que el usuario tipeó en los pasos 1 y 3 -- `FacturaWorkflow.estado()` no lo
  // devuelve. Sólo alimenta el resumen; nunca decide qué paso mostrar.
  const [datosVentaLocal, setDatosVentaLocal] = useState<DatosVentaInput | null>(null);
  const [clienteLocal, setClienteLocal] = useState<ReceptorInput | null>(null);
  const [pasoEdicion, setPasoEdicion] = useState<PasoEditable | null>(null);
  /** La fila cuyo detalle se está mirando -- vive acá porque el overlay se monta a nivel pantalla,
   *  no dentro de `SeccionMisComprobantes` (mismo motivo que mobile: un solo lugar decide qué overlay
   *  hay montado, y refrescar «Te deben» tras un cobro necesita llegar hasta acá de cualquier forma). */
  const [detalleComprobante, setDetalleComprobante] = useState<Comprobante | null>(null);
  const refComprobantes = useRef<SeccionMisComprobantesHandle>(null);
  const refResumen = useRef<ResumenFacturacionHandle>(null);
  const refMeDeben = useRef<SeccionMeDebenHandle>(null);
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

  /** La factura que el servidor dice que ya no existe (404 al abrirla). */
  const [yaNoEsta, setYaNoEsta] = useState<string | null>(null);
  /** La factura cuya confirmación está esperando esta pantalla: mientras tanto no se ofrece irse. */
  const [confirmando, setConfirmando] = useState<string | null>(null);
  const [preguntaVolver, setPreguntaVolver] = useState(false);

  const vivo = useRef(true);
  // La factura de la que no se sabe si la confirmación entró; vale sólo mientras sea la que se muestra.
  // `antes` es lo que devolvió la confirmación: contra eso, y no contra lo último leído, se sabe si no salió.
  const [duda, setDuda] = useState<{ facturaId: string; antes: EstadoFacturaResp } | null>(null);
  const enDuda = facturaId !== null && duda?.facturaId === facturaId;
  // Uno por factura: la confirmación de una anterior no frena las lecturas de la que se muestra.
  const turno = useMemo(crearTurno, [facturaId]);
  /** La factura que se canceló contestando «No, era la misma». */
  const [eraLaMisma, setEraLaMisma] = useState<string | null>(null);
  /** Frenada por repetida y su borrador ya no existe (404): no hay qué contestar, sólo salir. */
  const [borradorPerdido, setBorradorPerdido] = useState<string | null>(null);
  const facturaALaVista = useRef(facturaId);
  facturaALaVista.current = facturaId;
  useEffect(() => {
    vivo.current = true;
    return () => {
      vivo.current = false;
    };
  }, []);

  // 1. Chequear el gate `puedeFacturar` contra `/afip/estado`, sin caché de CUIT.
  useEffect(() => {
    if (gate.tipo !== 'verificando') return;
    let cancelado = false;
    estadoAfip()
      .then((res) => {
        if (cancelado || !vivo.current) return;
        if (res.status === 'no_disponible') {
          setGate({ tipo: 'no_disponible' });
          return;
        }
        const cuit = res.cuit ?? null;
        if (!cuit) {
          // Ni backend: el tenant todavía no vinculó nada. Es el estado inicial legítimo.
          setGate({ tipo: 'sin_cuit' });
          return;
        }
        setGate(
          res.puedeFacturar
            ? { tipo: 'listo', cuit }
            : { tipo: 'bloqueado', cuit, motivo: res.motivoNoPuedeFacturar ?? null },
        );
      })
      .catch(() => {
        if (!cancelado && vivo.current) setGate({ tipo: 'error' });
      });
    return () => {
      cancelado = true;
    };
  }, [gate]);

  // 2. Adoptar un borrador que llega de AFUERA (p. ej. facturar desde un presupuesto, fuera de PR1).
  useEffect(() => {
    if (borradorAdoptar == null) return;
    let cancelado = false;
    setCreandoBorrador(true);
    setErrorBorrador(false);
    (async () => {
      const { estado } = await esperarEstadoEstable(borradorAdoptar.id);
      if (cancelado || !vivo.current) return;
      setEstadoFacturaActual(estado);
      if (estado.receptor) setClienteLocal(estado.receptor);
      if (estado.datosVenta) setDatosVentaLocal(estado.datosVenta);
      setCreandoBorrador(false);
    })().catch((error: unknown) => {
      if (!cancelado && vivo.current) {
        if (error instanceof ApiError && error.status === 404) setYaNoEsta(borradorAdoptar.id);
        else setErrorBorrador(true);
        setCreandoBorrador(false);
      }
    });
    return () => {
      cancelado = true;
    };
  }, [borradorAdoptar]);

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
    // terminó antes del remonte/segunda pestaña (storage, dentro del TTL); si no hay ninguna, es la
    // primera vez que este borrador se intenta y se genera una nueva.
    const clave = claveIdem.current ?? leerClaveIdemGuardada() ?? generarId();
    claveIdem.current = clave;
    guardarClaveIdem(clave);
    (async () => {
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
      borrarClaveIdem();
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
    setBorradorAdoptar((b) => (b !== null && b.id === facturaId ? { ...b } : b));
  };

  const pasoBackend = estadoFacturaActual ? derivarPasoVisible(estadoFacturaActual) : null;

  // 4. `pasoEdicion` sólo tiene sentido mientras el backend está en `resumen` -- apenas deja de estarlo,
  // se limpia solo. Ver el docstring del módulo.
  useEffect(() => {
    if (pasoBackend !== 'resumen') setPasoEdicion(null);
  }, [pasoBackend]);

  /**
   * 5. Repoleo mientras AFIP trabaja.
   *
   * 🔴 **No corta en `emitida`: sigue hasta `terminado`.** El PDF se genera DESPUÉS del CAE, así que
   * entre uno y otro hay una ventana de segundos en la que la factura ya tiene CAE y todavía no tiene
   * comprobante imprimible. `terminado` cubre además `rechazada`/`cancelada`, así que sirve de corte
   * único sin enumerar estados.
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
   * 6. La factura recién emitida entra en "Mis comprobantes" y en «Facturado este mes».
   *
   * Se relee dos veces: cuando la factura sale, para que esté aunque la persona toque «Nueva factura»
   * antes del final, y al terminar, que es cuando la fila ya tiene su PDF. `terminado` cubre además
   * `rechazada`/`cancelada`: releer ahí no agrega un comprobante y tampoco molesta.
   */
  const salio = facturaSalio(estadoFacturaActual);
  const termino = estadoFacturaActual?.terminado === true;
  const terminada = salio || termino ? facturaId : null;
  useEffect(() => {
    if (!salio && !termino) return;
    void refComprobantes.current?.recargar();
    void refResumen.current?.recargar();
  }, [facturaId, salio, termino]);

  // La factura recién emitida se debe. Una sola vez: cobrarla después ya tiene su propio aviso.
  useEffect(() => {
    if (salio) void refMeDeben.current?.recargar();
  }, [facturaId, salio]);

  /**
   * Único que anota lo que contestó un pedido sobre una factura, y sólo si sigue a la vista: la respuesta
   * de una anterior no toca la nueva.
   */
  const anotar = useCallback((id: string, nuevo: Anotacion) => {
    if (!vivo.current || facturaALaVista.current !== id) return;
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
   * 🔴 **Relectura DESPUÉS DE UN SIGNAL — no alcanza con leer una vez.** Los `POST` de esta pantalla no
   * ejecutan nada: mandan un signal a Temporal y devuelven 200 al instante. Leer el estado inmediatamente
   * es una carrera contra el workflow, y perderla deja la pantalla congelada sobre un backend que sí
   * avanzó. `esperarEcoDelSignal` repolea hasta que el estado cambie, con corte honesto.
   */
  const actualizarEstadoTrasSignal = useCallback(
    async (previo: EstadoFacturaResp | null) => {
      if (!facturaId) return;
      const eco = await esperarEcoDelSignal(facturaId, previo);
      anotar(facturaId, { estado: eco.estado });
      return eco;
    },
    [facturaId, anotar],
  );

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
      anotar(facturaId, { datosVenta: datos });
      return verPasoGuardado(previo, mismosDatos(datos, previo?.datosVenta));
    },
    [facturaId, anotar, verPasoGuardado, estadoFacturaActual],
  );

  const agregarItemYActualizar = useCallback(
    async (item: NuevoItem) => {
      if (!facturaId || !estadoFacturaActual) throw new Error('no hay una factura activa');
      const leido = await guardarItem(facturaId, item, estadoFacturaActual);
      anotar(facturaId, { estado: leido ?? undefined });
      return leido;
    },
    [facturaId, anotar, estadoFacturaActual],
  );

  const quitarItemYActualizar = useCallback(
    async (item: ItemFactura, indice: number) => {
      if (!facturaId || !estadoFacturaActual) throw new Error('no hay una factura activa');
      const leido = await quitarItemYLeer(facturaId, item, indice, estadoFacturaActual);
      anotar(facturaId, { estado: leido ?? undefined });
      return leido;
    },
    [facturaId, anotar, estadoFacturaActual],
  );

  const guardarClienteYActualizar = useCallback(
    async (receptor: ReceptorInput) => {
      if (!facturaId) return;
      const previo = estadoFacturaActual;
      await setCliente(facturaId, receptor);
      anotar(facturaId, { cliente: receptor });
      return verPasoGuardado(previo, mismoReceptor(receptor, previo?.receptor));
    },
    [facturaId, anotar, verPasoGuardado, estadoFacturaActual],
  );

  const confirmarYEmitir = useCallback(async (): Promise<ConfirmarResultado> => {
    if (!facturaId || !estadoFacturaActual) return { emitida: false, motivo: 'no hay una factura activa' };
    let resultado: ConfirmarResultado;
    setConfirmando(facturaId);
    try {
      resultado = await turno.confirmar(() => confirmarConTokenFresco(facturaId, estadoFacturaActual));
    } catch (error) {
      if (esSesionCambiada(error)) throw error;
      if (estadoFacturaActual.repetida != null && error instanceof ApiError && error.status === 404) setBorradorPerdido(facturaId);
      return { emitida: false, motivo: enDuda ? MOTIVO_EN_DUDA : 'No pudimos emitirla. Probá de nuevo.' };
    } finally {
      // En el mismo lote que la duda de abajo: no hay un instante sin ninguna de las dos.
      setConfirmando((c) => (c === facturaId ? null : c));
    }
    // «Nueva factura» está a la vista mientras se confirma: si ya se muestra otra, no se toca nada.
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
      if (!nuevo && eraRepetida && error instanceof ApiError && error.status === 404) {
        setBorradorPerdido(facturaId);
        return;
      }
      // Sin relectura no se sabe cómo quedó: un error que no es `ApiError` se dice como «sin confirmar».
      if (!nuevo) throw new Error('cancelacion_sin_confirmar');
      if (nuevo.estado !== 'cancelada' && !confirmacionTomada(nuevo)) throw error;
      if (eraRepetida && nuevo.estado === 'cancelada') setEraLaMisma(facturaId); // entró y se perdió la respuesta
    }
  }, [facturaId, actualizarEstado, estadoFacturaActual]);

  /** Suelta la factura a la vista: nada de ella queda para la que venga. */
  const reiniciar = useCallback(() => {
    // Ni la factura que «Te deben» estaba pidiendo se abre encima de la nueva.
    refMeDeben.current?.olvidarApertura();
    // Ya desde acá, sin esperar al render: lo que conteste la anterior no se anota.
    facturaALaVista.current = null;
    setFacturaId(null);
    // Corta la lectura del borrador adoptado: si llega tarde no pisa al nuevo.
    setBorradorAdoptar(null);
    setCreandoBorrador(false);
    setEstadoFacturaActual(null);
    setDatosVentaLocal(null);
    setClienteLocal(null);
    setPasoEdicion(null);
    setYaNoEsta(null);
    setPreguntaVolver(false);
    // Si lo que falló fue crear el borrador, nada de lo de arriba vuelve a disparar el efecto 3.
    if (errorBorrador) setReintentoBorrador((t) => t + 1);
    setErrorBorrador(false);
  }, [errorBorrador]);

  /**
   * Entra al wizard y arranca un borrador nuevo. Lo usa tanto el pill "Nueva factura" del listado como los
   * botones "Nueva factura" de los estados terminales -- misma acción, dos lugares (H-A4-5).
   */
  const nuevaFactura = useCallback(() => {
    reiniciar();
    setVista('wizard');
  }, [reiniciar]);

  /** Abre una factura que ya existe (de «Pendientes» o «Completar a mano»), en el paso en que esté. No emite. */
  const abrirFactura = useCallback(
    (id: string) => {
      reiniciar();
      setFacturaId(id);
      setBorradorAdoptar({ id });
      setVista('wizard');
      // La factura se arma arriba y se la abre desde más abajo: sin esto queda fuera de la vista.
      if (refPantalla.current) refPantalla.current.scrollTop = 0;
    },
    [reiniciar],
  );

  const volverAlListado = useCallback(() => {
    reiniciar();
    setVista('listado');
  }, [reiniciar]);

  /** «Completar a mano» de la propuesta dictada: se sigue sobre el MISMO borrador, en el wizard. */
  const completarAMano = useCallback(
    (id: string) => {
      dictado.limpiar();
      abrirFactura(id);
    },
    [dictado, abrirFactura],
  );

  const noEsta = facturaId !== null && yaNoEsta === facturaId;
  const pasoMostrado = pasoBackend === 'resumen' && pasoEdicion != null ? pasoEdicion : pasoBackend;
  /** No hay una factura a medio armar en pantalla. */
  const sinFacturaEnCurso = vista === 'listado' || (pasoBackend != null && PASOS_TERMINADOS.has(pasoBackend));
  // Con la confirmación propia en vuelo, o sin saber si entró, no se ofrece irse.
  const puedeVolver = vista === 'wizard' && !noEsta && !enDuda && !(facturaId !== null && confirmando === facturaId);
  const cargandoUnPaso = !creandoBorrador && !errorBorrador && pasoMostrado != null && PASOS_DE_CARGA.has(pasoMostrado);
  useEffect(() => setPreguntaVolver(false), [pasoMostrado]);

  const cuitConocido = gate.tipo === 'listo' || gate.tipo === 'bloqueado' ? gate.cuit : null;

  return (
    <div className="facturacion-screen dock-host" data-testid="pantalla-facturacion" ref={refPantalla}>
      {/* Anatomía de función (Tarea 3, CLAUDE.md §5): stack con nombre + período, calcado de
          `.fn-stack .atras` del mockup fuente. El nombre migra del `<h1>` de sección a esta card
          blanca -- mismo tratamiento que `GastosScreen`. Web no lleva "Volver ‹": Rail/TabBar
          propios, contrato explícito de no tocar el modelo de capas. Siempre visible, sin importar
          el estado del gate/wizard de abajo -- es chrome de la función, no del paso actual. */}
      <header className="facturacion-screen__stack">
        <span className="facturacion-screen__nombre">Facturación</span>
        <span className="facturacion-screen__periodo">{nombreMesActual()}</span>
      </header>

      {puedeVolver &&
        (preguntaVolver && cargandoUnPaso ? (
          <div className="facturacion-volver__pregunta" data-testid="facturacion-volver-pregunta" role="alert">
            <p>{TEXTO_VOLVER_CON_PASO_ABIERTO}</p>
            <Button variant="ghost" onClick={() => setPreguntaVolver(false)} data-testid="facturacion-volver-seguir">
              {ETIQUETA_SEGUIR_ACA}
            </Button>
            <Button variant="cancel" onClick={volverAlListado} data-testid="facturacion-volver-confirmar">
              {ETIQUETA_VOLVER_A_LA_LISTA}
            </Button>
          </div>
        ) : (
          <div className="facturacion-volver">
            <Button
              variant="ghost"
              onClick={() => (cargandoUnPaso ? setPreguntaVolver(true) : volverAlListado())}
              data-testid="facturacion-volver-lista"
            >
              {ETIQUETA_VOLVER_A_LA_LISTA}
            </Button>
          </div>
        ))}

      {gate.tipo === 'verificando' ? (
        <div className="facturacion-screen__loading" data-testid="facturacion-cargando">
          <Skeleton height={64} radius={16} />
          <Skeleton height={64} radius={16} />
        </div>
      ) : gate.tipo === 'bloqueado' && gate.motivo != null ? (
        <BloqueNoPuedeFacturar motivo={gate.motivo} />
      ) : gate.tipo === 'sin_cuit' || gate.tipo === 'bloqueado' ? (
        <BloqueConfigurar onConfigurar={onConfigurar} />
      ) : gate.tipo === 'no_disponible' ? (
        <p className="facturacion-screen__empty" data-testid="facturacion-no-disponible">
          La facturación todavía no está disponible.
        </p>
      ) : gate.tipo === 'error' ? (
        <p className="facturacion-screen__empty" data-testid="facturacion-error-estado">
          No pudimos verificar tu estado de facturación. Probá de nuevo.
        </p>
      ) : noEsta ? (
        <div className="facturacion-screen__placeholder" data-testid="facturacion-ya-no-esta">
          <p>{TEXTO_FACTURA_YA_NO_ESTA}</p>
          <Button onClick={volverAlListado} data-testid="facturacion-volver-lista">
            {ETIQUETA_VOLVER_A_LA_LISTA}
          </Button>
        </div>
      ) : errorBorrador ? (
        <div className="facturacion-screen__error-borrador" data-testid="facturacion-error-borrador">
          <p>{facturaId !== null && borradorAdoptar?.id === facturaId ? 'No pudimos abrir esta factura.' : 'No pudimos iniciar una factura nueva.'}</p>
          <Button onClick={reintentarBorrador} data-testid="facturacion-error-borrador-reintentar">
            Reintentar
          </Button>
        </div>
      ) : vista === 'listado' ? (
        // H-A4-5: aterrizaje en el listado -- nada que pintar acá, «Te deben» + «Mis comprobantes»
        // (con el pill "Nueva factura" que entra al wizard) van más abajo, fuera de este bloque.
        null
      ) : facturaId !== null && borradorPerdido === facturaId ? (
        <div className="facturacion-screen__placeholder" data-testid="facturacion-borrador-perdido">
          <p>Este borrador ya no existe. Antes de cargar la factura de nuevo, fijate en Mis comprobantes si salió.</p>
          <Button onClick={nuevaFactura} data-testid="facturacion-borrador-perdido-nueva">
            Nueva factura
          </Button>
        </div>
      ) : creandoBorrador || !facturaId || !estadoFacturaActual || pasoBackend == null ? (
        <div className="facturacion-screen__loading" data-testid="facturacion-cargando">
          <Skeleton height={64} radius={16} />
          <Skeleton height={64} radius={16} />
        </div>
      ) : (
        <>
        {/* Venció un dato y no hay resumen: el porqué va arriba del paso que falta. */}
        {estadoFacturaActual.avisoNoSalio && !enDuda && ['datos_venta', 'items', 'cliente'].includes(pasoBackend) && (
          <div className="paso-resumen__aviso-ambiente paso-resumen__aviso-ambiente--desconocido" data-testid="facturacion-no-salio" role="alert">
            <p>{estadoFacturaActual.avisoNoSalio}</p>
          </div>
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
          onCobroRegistrado={() => {
            void refMeDeben.current?.recargar();
            void refComprobantes.current?.recargar();
          }}
          onConfigurar={onConfigurar}
        />
        </>
      )}

      {/* «Te deben» + «Mis comprobantes»: dos secciones FIJAS de la pantalla, junto con el wizard/gate
          de arriba -- mismo patrón que mobile, no tabs separados. «Te deben» ANTES del listado completo
          porque es la pregunta que se hace primero al abrir Facturación. Se ocultan sin CUIT conocido:
          preguntarle al backend por comprobantes de un tenant que ni siquiera pasó el gate no tiene
          sentido y generaría llamadas condenadas a `no_disponible`. */}
      {cuitConocido && (
        <>
          <ResumenFacturacion ref={refResumen} />

          {gate.tipo === 'listo' && <SeccionPendientes visible={sinFacturaEnCurso} enLista={vista === 'listado'} terminada={terminada} onAbrir={abrirFactura} />}

          <SeccionMeDeben ref={refMeDeben} onVerDetalle={abrirDetalle} />

          {/* Rótulo de sección + alta (CLAUDE.md §5): pill blanco con el verbo textual del repo,
              NUNCA un FAB -- compite con el mic. Reusa `nuevaFactura`, la MISMA función que ya
              resetea el wizard para arrancar otra factura desde los estados terminales
              (comprobante/rechazada/cancelada) -- tocarla acá no inventa un camino nuevo, sólo le
              agrega una segunda entrada. Va inmediatamente ANTES de `SeccionMisComprobantes`, que
              es la lista que rotula -- ese componente ya NO lleva su propio `<h2>`, para no duplicar el
              encabezado. */}
          <div className="facturacion-screen__fila-lbl">
            <span className="facturacion-screen__lista-lbl">Mis comprobantes</span>
            {/* Sólo si se puede facturar: con la cuenta bloqueada el botón no haría nada. */}
            {gate.tipo === 'listo' && (
              <button
                type="button"
                className="facturacion-screen__pill-nueva"
                onClick={nuevaFactura}
                data-testid="facturacion-nueva-factura-pill"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M12 5v14M5 12h14" />
                </svg>
                Nueva factura
              </button>
            )}
          </div>

          <SeccionMisComprobantes ref={refComprobantes} cuit={cuitConocido} onVerDetalle={abrirDetalle} onAnulacion={alAnular} />
        </>
      )}

      {/* Overlay: se abre al tocar una fila de `SeccionMisComprobantes`. Estado LOCAL acá, no en la
          sección -- mismo motivo que mobile: un solo lugar decide qué overlay hay montado, y refrescar
          «Te deben» tras un cobro/anulación necesita llegar hasta acá de cualquier forma. */}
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

      {/* SM-P13 — lo dictado NO va al chat: se prellena acá, como en Gastos/Ingresos/Presupuestos/Clientes
          (decisión del operador 2026-11-04). `TarjetaFacturaPropuesta` es la misma del chat: de sólo lectura,
          propone y no emite; «Emitir» es un gate explícito y «Completar a mano» sigue sobre el borrador. */}
      {dictado.propuesta != null && (
        <div ref={refTarjetaDictado}>
          <TarjetaFacturaPropuesta
            propuesta={dictado.propuesta}
            mensajeId="dictado"
            onCompletarAMano={completarAMano}
          />
        </div>
      )}

      {/* SM-P7 — mismo dock que el resto de las funciones, SIEMPRE montado (sin condiciones de gate ni de
          vista). La pregunta del copiloto (dictado incompleto) se muestra en el dock: contestarla es
          seguir el mismo hilo. */}
      <DockEntrada
        testId="dock-funcion"
        placeholder="Pedile una factura al copiloto…"
        ocupado={dictado.ocupado}
        aviso={
          dictado.pregunta != null
            ? { texto: dictado.pregunta, alerta: false }
            : dictado.aviso != null
              ? { texto: dictado.aviso, alerta: true }
              : null
        }
        onEnviar={(texto) => void dictado.dictar(texto)}
      />

    </div>
  );
}

/** SM-E1 — `puedeFacturar:false` con un motivo que NO es «falta configurar»: se explica y NO se ofrece
 *  configurar (sería pedirle rehacer lo ya configurado). */
function BloqueNoPuedeFacturar({ motivo }: { motivo: MotivoNoPuedeFacturar }) {
  return (
    <p className="facturacion-screen__empty" data-testid="facturacion-no-puede-facturar">
      {motivo === 'condicion_iva_no_soportada'
        ? TEXTO_FACTURACION_CONDICION_NO_SOPORTADA
        : TEXTO_FACTURACION_MOTIVO_DESCONOCIDO}
    </p>
  );
}

/** El CTA de «todavía no configuraste tu facturación»: sin CUIT (`sin_cuit`), `puedeFacturar:false` SIN
 *  motivo, y el rechazo-red-de-seguridad de `maquinaEstado.ts` (certificado revocado). Un
 *  `puedeFacturar:false` CON motivo NO pasa por acá: ver `BloqueNoPuedeFacturar`.
 *
 *  El botón de mobile navega a `/ajustes-afip` vía `empujarUnaVez`. En web navega al tab Ajustes
 *  (`onConfigurar`, wireado por el shell) -- el menú de Ajustes tiene el tile "Facturación AFIP",
 *  un toque más que un deep-link directo pero sin inventar navegación anidada nueva. Sin
 *  `onConfigurar` (no debería pasar tras el wiring del shell, pero es un prop opcional) el botón
 *  queda deshabilitado en vez de fallar en silencio. */
function BloqueConfigurar({
  testID = 'facturacion-cta-configurar',
  onConfigurar,
}: {
  testID?: string;
  onConfigurar?: () => void;
}) {
  return (
    <div className="facturacion-screen__cta-configurar" data-testid={testID}>
      <p>Todavía no configuraste tu facturación ARCA. Vinculá tu cuenta para emitir comprobantes.</p>
      <Button disabled={onConfigurar == null} onClick={onConfigurar} data-testid={`${testID}-boton`}>
        Configurar facturación
      </Button>
    </div>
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
  /** Ver docstring de `BloqueConfigurar` -- llega hasta acá para el caso `configurar_rechazo`. */
  onConfigurar?: () => void;
}

/** El `switch` del paso VISIBLE (backend, salvo que `pasoEdicion` lo override estando en resumen -- ver
 *  el docstring de `PantallaFacturacion`). Aislado en su propio componente para que el `switch` no viva
 *  mezclado con los `useState`/`useEffect` de arriba.
 *
 *  `comprobante` renderiza `TarjetaComprobante` (con `SeccionCobro` embebida). `rechazada` y
 *  `cancelada` siguen con un placeholder simple. */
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
  onConfigurar,
}: PasoActivoProps) {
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
        />
      );
    case 'items':
      return (
        <PasoItems
          estado={estado}
          onAgregar={onAgregarItem}
          onQuitar={onQuitarItem}
          onActualizar={onActualizarItems}
          modoEdicion={enEdicionDesdeResumen}
          onVolverResumen={onVolverResumen}
        />
      );
    case 'cliente':
      return (
        <PasoCliente
          estado={estado}
          onGuardar={onGuardarCliente}
          modoEdicion={enEdicionDesdeResumen}
          onVolverResumen={onVolverResumen}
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
        />
      );
    case 'emitiendo':
      return (
        <div className="facturacion-screen__loading" data-testid="facturacion-paso-emitiendo">
          <Skeleton height={64} radius={16} />
        </div>
      );
    case 'comprobante':
      return (
        <TarjetaComprobante estado={estado} onNuevaFactura={onNuevaFactura} onCobroRegistrado={onCobroRegistrado} />
      );
    case 'configurar_rechazo':
      return <BloqueConfigurar onConfigurar={onConfigurar} />;
    case 'rechazada':
      return (
        <div className="facturacion-screen__placeholder" data-testid="facturacion-rechazada">
          <h2
            className={`facturacion-screen__placeholder-titulo${
              esRechazoDeArca(estado.motivoCodigo) ? ' facturacion-screen__placeholder-titulo--peligro' : ''
            }`}
          >
            {tituloDeFacturaNoEmitida(estado.motivoCodigo)}
          </h2>
          {estado.motivo?.trim() ? <p data-testid="facturacion-rechazada-motivo">{estado.motivo}</p> : null}
          <Button onClick={onNuevaFactura} data-testid="facturacion-rechazada-nueva">
            Nueva factura
          </Button>
        </div>
      );
    case 'cancelada':
      return (
        <div className="facturacion-screen__placeholder" data-testid="facturacion-cancelada">
          {estado.motivoCodigo === 'dictado_vencido' ? (
            <p data-testid="facturacion-vencida">{TEXTO_FACTURA_VENCIDA}</p>
          ) : (
            <h2 className="facturacion-screen__placeholder-titulo">Factura cancelada</h2>
          )}
          {eraLaMisma && <p data-testid="facturacion-cancelada-era-la-misma">{AVISO_ERA_LA_MISMA}</p>}
          <Button onClick={onNuevaFactura} data-testid="facturacion-cancelada-nueva">
            Nueva factura
          </Button>
        </div>
      );
    default:
      // Unión abierta (`EstadoFactura`) -- un estado nuevo del backend no crashea, se admite sin mentir.
      return (
        <p className="facturacion-screen__empty" data-testid="facturacion-paso-desconocido">
          Estado no reconocido: {estado.estado}
        </p>
      );
  }
}
