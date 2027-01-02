import { conSessionIdActividad } from './actividadAlHilo';
import { apiClient, enviarAutenticado, mapearError as mapearErrorGenerico, safeJson, vigilarSesion } from './client';
import {
  ApiError,
  codigoDeConflicto,
  esResultadoIncierto,
  esSesionCambiada,
  mensajeDeConflicto,
} from './errors';

/**
 * `/afip/*` — cliente de los 13 endpoints de facturación AFIP/ARCA (capa CLIENTE, `afip_web.py`,
 * verificado línea por línea el 2026-07-21). Molde: `actividad.ts` (mismo criterio `no_disponible`
 * para 404/501) — con una diferencia deliberada, documentada abajo.
 *
 * 🔴 **Por qué `no_disponible` NO se aplica a los 13 endpoints por igual.** `actividad.ts` puede
 * tratar CUALQUIER 404 como "la ruta no existe todavía" porque `/actividad` no tiene segmento
 * dinámico en el path — un 404 ahí SÓLO puede significar eso. Acá no es tan simple: rutas como
 * `GET /afip/facturas/{factura_id}` SÍ tienen un id dinámico, y el backend define un 404 propio y
 * legítimo para "esta factura no existe" (`afip_web.py::estado_factura`) — indistinguible por status
 * code de "la app de AFIP todavía no está montada". Colapsar los dos casos en `no_disponible`
 * escondería un id mal armado (bug real del caller) detrás de un mensaje que dice "probá más tarde".
 * Por eso el wrapper `ConDisponibilidad` se aplica SÓLO a las rutas SIN segmento dinámico (perfil,
 * conectar, estado, crear factura, listar/anular comprobantes) — ahí un 404/501 sólo puede leerse como
 * "la app de AFIP no está desplegada", que es exactamente el estado real hoy (spike del plan de UI:
 * `/afip/estado` devuelve la SPA, ruta inexistente). Las rutas con id dinámico dejan que el `ApiError`
 * suba tal cual, mismo criterio que `obtenerCliente`/`actualizarCliente` en `clientes.ts`.
 *
 * `crearFactura`/`anularComprobante` además tratan el 503 (`afip_web.py` lo lanza explícito cuando la
 * fábrica correspondiente no fue inyectada — "facturación no disponible"/"anulación no disponible")
 * como `no_disponible`: es el mismo estado ("esta capacidad no está armada en este deploy") expresado
 * con otro status code, no un error transitorio del servidor.
 *
 * 🔴 **La clave fiscal.** `conectarArca` es la ÚNICA función que la toca. Viaja en el `cuerpoJson` del
 * POST y en NINGÚN otro lugar: no hay variable de módulo que la retenga, ningún objeto que esta capa
 * devuelva la incluye, y no se loguea (ni siquiera en un `throw` — los errores de `conectarArca` nunca
 * interpolan el body de la request). El backend la trata igual (`ClaveFiscal.__repr__` la enmascara,
 * `AfipSecretHandoff` la cifra con TTL de 15 min y la consume una sola vez) — ver `afip_credential_store.py`.
 *
 * **Importes.** Siempre `string` (centavos; `float` los rompe — `afip_rules.a_decimal` rechaza `float`
 * crudo del lado del backend por la misma razón). Ninguna función de acá hace aritmética con `cantidad`
 * ni `precio_unitario`: el total lo calcula el backend, nunca esta capa.
 *
 * **Uniones de estado abiertas.** `EstadoFactura`, `PasoOnboarding`, `PasoAnulacion`, `EstadoComprobante`
 * se tipan `Conocido | (string & {})` — mismo criterio que `ReplyCard.kind` en `types.ts`: un estado
 * nuevo del backend no debe romper el bundle del front. `CondicionIvaEmisor` es la excepción a
 * propósito: NO es una máquina de estados, es un catálogo fijo (`CondicionEmisor` en `afip_rules.py`,
 * 3 valores) que el backend valida con 422 ante cualquier otro texto — cerrarlo acá refleja esa validación.
 */

// ---------------------------------------------------------------------------
// Catálogos y estados.
// ---------------------------------------------------------------------------

/** Catálogo FIJO del emisor (`CondicionEmisor` en `afip_rules.py`) — el backend rechaza con 422
 * cualquier otro valor, así que la unión se tipa CERRADA (a diferencia de las de estado, ver arriba). */
export type CondicionIvaEmisor = 'monotributo' | 'responsable_inscripto' | 'exento';

/** SM-E1 — condiciones que el backend NO sabe emitir todavía (`CONDICIONES_EMISOR_SOPORTADAS` en
 * `afip_rules.py`): `POST /afip/perfil` con una de éstas da 422 `condicion_iva_no_soportada`. Los
 * selectores de condición no las ofrecen. Mantenerlo igual al catálogo backend; si el backend suma la
 * emisión A/B, esta lista se vacía. */
export const CONDICIONES_IVA_NO_DISPONIBLES: readonly CondicionIvaEmisor[] = ['responsable_inscripto'];

/** SM-E1 — por qué `GET /afip/estado` dice `puede_facturar:false` CUANDO NO ES por falta de configurar.
 * Una sola causa conocida hoy. `'desconocido'` es lo que se lee de un código nuevo del backend: no se
 * inventa un significado, y la pantalla NO lo trata como «sin configurar» (le pediría configurar de
 * nuevo algo que ya está configurado). `null` = sin motivo explícito = la causa de siempre: falta
 * configurar. */
export type MotivoNoPuedeFacturar = 'condicion_iva_no_soportada' | 'desconocido';

/** Lee `motivo_no_puede_facturar` del backend. Pura. Ausente → `undefined` (backend anterior al campo:
 * «no sé», igual que `ambiente`); `null`/vacío → `null` (sin motivo explícito). */
export function leerMotivoNoPuedeFacturar(raw: unknown): MotivoNoPuedeFacturar | null | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw === '') return null;
  return raw === 'condicion_iva_no_soportada' ? raw : 'desconocido';
}

/** Copy compartido web + mobile del bloque «no puede facturar y NO es por configurar». */
export const TEXTO_FACTURACION_CONDICION_NO_SOPORTADA =
  'Tu cuenta ARCA ya está configurada, pero la emisión de facturas para Responsables Inscriptos (A y B) todavía no está disponible en la app. No tenés que configurar nada.';
export const TEXTO_FACTURACION_MOTIVO_DESCONOCIDO =
  'Por ahora no podemos emitir facturas con esta cuenta. No hace falta que la configures de nuevo.';
export const TEXTO_CONDICION_IVA_NO_DISPONIBLE =
  'Responsable inscripto todavía no está disponible: la emisión de facturas A y B no está implementada.';

type EstadoFacturaConocido =
  | 'borrador'
  | 'datos_venta_ok'
  | 'items_ok'
  | 'cliente_ok'
  | 'esperando_confirmacion'
  | 'emitiendo'
  | 'emitida'
  | 'entregada'
  | 'rechazada'
  | 'cancelada';
/** Máquina de estados de `FacturaWorkflow.estado()` (`afip_rules.EstadoFactura`). Unión ABIERTA. */
export type EstadoFactura = EstadoFacturaConocido | (string & {});

/** `consulta_no_disponible` (SM-N55): el backend NO pudo preguntarle a Temporal -- distinto de "no hay alta". */
type PasoOnboardingConocido =
  | 'iniciado'
  | 'dando_de_alta'
  | 'verificando'
  | 'habilitado'
  | 'fallido'
  | 'consulta_no_disponible';
/** Pasos de `AfipOnboardingWorkflow.progreso()`. Unión ABIERTA. */
export type PasoOnboarding = PasoOnboardingConocido | (string & {});

type PasoAnulacionConocido =
  | 'iniciado'
  | 'esperando_confirmacion'
  | 'emitiendo_nota_credito'
  | 'anulada'
  | 'fallida'
  | 'cancelada';
/** Pasos de `AnulacionWorkflow.estado()`. Unión ABIERTA. */
export type PasoAnulacion = PasoAnulacionConocido | (string & {});

/** `estado` de un `Comprobante` (`AfipComprobanteStore`, las 3 constantes `ESTADO_*`). Unión ABIERTA. */
export type EstadoComprobante = 'emitida' | 'anulada' | 'nota_credito' | (string & {});

// ---------------------------------------------------------------------------
// Shapes compartidos.
// ---------------------------------------------------------------------------

/** Un error estructurado del backend (`ErrorValidacion` en `afip_rules.py`) — `codigo` es lo que la UI
 * usa para resaltar el campo; `mensaje` es para el humano. Mismos nombres en snake y camel: sin normalizar. */
export interface Faltante {
  codigo: string;
  campo: string;
  mensaje: string;
}

/** Un ítem YA cargado en el borrador (`FacturaWorkflow._item_dict`) — trae `subtotal`, que lo calcula
 * el backend. Distinto de `NuevoItem` (lo que el caller manda para AGREGAR un ítem). */
export interface ItemFactura {
  /** Identifica al ítem para corregirlo o quitarlo sin depender de su posición. `null` si el servidor no la manda. */
  clave: string | null;
  descripcion: string;
  cantidad: string;
  precioUnitario: string;
  subtotal: string;
}

/** Resultado de la emisión (`_emitir_sync` en `afip_factura_activities.py`) — el backend tiene 3 ramas
 * (duplicado por idem_key / adoptado de AFIP / emisión nueva) que no comparten exactamente las mismas
 * claves; acá se normaliza el subconjunto común a las 3. `caeVto` puede faltar según la rama. */
export interface ResultadoEmision {
  ok: boolean;
  duplicado: boolean;
  cae: string;
  caeVto: string | null;
  nro: number;
  tipoCbte: number;
  puntoVenta: number;
  /**
   * 🔴 **[CONNECT] Id de FILA del comprobante recién emitido — el que `SeccionCobro` necesita para
   * ofrecer «¿ya la cobraste?» en la card de éxito.** Es el mismo `id` que expone `GET
   * /afip/comprobantes` (`Comprobante.id`) y el que referencia `copiloto_ingresos.comprobante_id`
   * (contrato de Contabilidad §2.1) — backend lo confirmó en su respuesta al `hallazgo_frontend`.
   *
   * `null` hasta que el backend lo agregue al payload de `resultado` (hoy éste trae `cae`/`nro` pero
   * no el id de fila). **`ausente ≠ 0`, y sin id la card de éxito NO dibuja la sección de cobro** —
   * un botón que apunta a `/undefined/cobros` sería un 404 sobre algo que no se intentó. Se conecta
   * solo: el día que `resultado.id` llegue con número, el toque aparece sin tocar la card.
   */
  id: number | null;
  /**
   * 🔴 **La carrera de `idem_key` no se PREVIENE, se DETECTA** (`test_afip_idem_key_carrera.py:75-90`).
   * Cuando la perdedora de la carrera reintenta sin `idem_key`, el backend registra su comprobante
   * (ya emitido en AFIP) y devuelve esto en `true`: hay DOS CAE reales para la misma factura y el
   * emprendedor tiene uno de más para anular. `false`/ausente es el caso normal (99,99% de las veces).
   */
  alertaDobleEmision: boolean;
}

/** `GET /afip/facturas/{id}` — el shape completo que `FacturaWorkflow.estado()` devuelve, normalizado. */
/**
 * Los códigos ESTABLES de `motivo`, para ramificar. Los agregó el backend el 2026-07-21 a pedido de
 * esta capa, porque `motivo` mezclaba dos vocabularios: siete frases en español listas para mostrar y
 * un código de máquina (`sin_certificado_afip`). Mezclado, cada motivo nuevo del backend era una
 * ramificación nueva que sólo se descubría en producción.
 *
 * 🔴 **`motivoCodigo` es para RAMIFICAR, `motivo` es para MOSTRAR.** No al revés: comparar contra la
 * frase la ata al copy del backend, y el copy cambia.
 *
 * Los dos que más importan en la UI:
 *   - `token_desactualizado` — la confirmación no correspondía a los datos actuales. NO es un error:
 *     hay que volver a mostrar el resumen.
 *   - `emitida_sin_pdf` — **hay CAE válido y el comprobante quedó registrado en AFIP.** Se muestra
 *     como ÉXITO con advertencia. Confirmado por backend, que lo vivió en producción: si la UI dice
 *     "falló", el usuario factura de nuevo y duplica un comprobante fiscal real.
 *   - `rechazo_afip` — este SÍ es un rechazo fiscal de verdad.
 */
export type MotivoCodigo =
  | 'datos_venta_invalidos'
  | 'item_invalido'
  | 'cliente_invalido'
  | 'faltan_datos'
  | 'token_desactualizado'
  | 'sin_certificado_afip'
  | 'rechazo_afip'
  | 'emision_sin_confirmar'
  | 'emision_no_iniciada'
  | 'comprobante_por_revisar'
  | 'factura_recuperada'
  | 'emitida_sin_pdf'
  | 'factura_repetida'
  | (string & {});

/** La factura igual ya emitida por la que el servidor frenó antes de pedir el CAE (E1.118). */
export interface FacturaRepetida {
  id: number;
  puntoVenta: number;
  nro: number;
  emitidaAt: string;
  /** El «sí, es otra venta». Va sólo acá: con la pregunta puesta `tokenConfirmacion` es `null`. */
  token: string;
}

export const MOTIVO_REPETIDA = 'Ya emitiste una factura igual hace poco. ¿Es otra venta?';
export const ETIQUETA_EMITIR_OTRA = 'Emitir otra igual';
/** El botón de emitir cuando el último intento no salió (`avisoNoSalio`). */
export const ETIQUETA_REINTENTAR = 'Reintentar';
export const ETIQUETA_REINTENTAR_REAL = 'Reintentar factura real';
export const ETIQUETA_ERA_LA_MISMA = 'No, era la misma';
export const AVISO_ERA_LA_MISMA = 'No se emitió otra factura.';

/**
 * Resultado del archivado en el Drive del emprendedor.
 *
 * 🔴 **`guardado` es el HECHO, no la intención.** Con el ajuste prendido y el archivado fallado
 * (Drive sin conectar, por ejemplo) esto viene `guardado: false` y la factura sale igual. Colgar el
 * aviso de las 24 h del ajuste en vez de este campo le haría creer al usuario que su factura está a
 * salvo cuando no lo está — peor que no avisar nunca. Misma forma que el bug de `estado === 'emitida'`.
 */
export interface ArchivoDrive {
  guardado: boolean;
  fileId?: string | null;
  /** `webContentLink`: descarga directa. No vence, a diferencia de `pdf.url`. */
  link?: string | null;
  compartido?: boolean;
  /** Por qué no se guardó: `desactivado` · `error_drive: …` · `sin_pdf_para_archivar`. */
  motivo?: string | null;
}

export interface EstadoFacturaResp {
  estado: EstadoFactura;
  faltantes: Faltante[];
  items: ItemFactura[];
  total: string;
  tokenConfirmacion: string | null;
  resultado: ResultadoEmision | null;
  pdf: { url: string; nombre: string; expiraAt: string | null } | null;
  /** `null` mientras el workflow todavía no llegó a la etapa de archivado. */
  drive: ArchivoDrive | null;
  /** `null` mientras el borrador no tiene cliente cargado (ni por signal ni desde el presupuesto). */
  receptor: ReceptorInput | null;
  /** `null` mientras el borrador no tiene datos de venta cargados (ni por signal ni desde el presupuesto). */
  datosVenta: DatosVentaInput | null;
  /** La frase redactada, para MOSTRAR. */
  motivo: string | null;
  /** El código estable, para RAMIFICAR. Ver `MotivoCodigo`. */
  motivoCodigo: MotivoCodigo | null;
  /** Con valor, el servidor NO emitió y pregunta si es otra venta. `null`/ausente en cualquier otro caso. */
  repetida?: FacturaRepetida | null;
  /** Cuántas veces se confirmó y no se pudo ni pedir el número: no salió y volvió a esperar. Ausente = 0. */
  intentosSinSalir?: number;
  /** Por qué no salió la última vez, mientras espera que se confirme de nuevo. */
  avisoNoSalio?: string | null;
  /** Hasta cuándo se guarda sin emitirse. `null`/ausente: no vence, o el servidor no lo dice. Fuera de la firma. */
  vence?: string | null;
  /** El ambiente en que sale si se confirma este estado. `null`: el servidor no lo sabe, y la pantalla lo dice. */
  ambiente?: AmbienteAfip | null;
  /**
   * 🔴 **Flag EXPLÍCITO del workflow ("no voy a escribir nada más"), no una lista de estados.**
   * Cortar el polling por `estado` falla en los dos bordes y el backend ya los pagó: la factura se
   * marca `entregada` ANTES de archivarse en Drive (cortar ahí deja `drive` en `null` para siempre
   * sobre una factura que segundos después sí tenía copia), y una factura sin PDF queda en `emitida`,
   * que no figuraba entre los terminales — el cliente poleaba eternamente un workflow ya cerrado.
   * Cortar SIEMPRE por acá: garantiza que `pdf` y `drive` ya están.
   */
  terminado: boolean;
}

/** Perfil fiscal del EMISOR (`AfipPerfilStore.get`), normalizado. */
export interface PerfilFiscal {
  cuit: string;
  razonSocial: string;
  domicilioComercial: string;
  condicionIva: CondicionIvaEmisor;
  ingresosBrutos: string;
  /** ISO `YYYY-MM-DD`. */
  inicioActividades: string;
  /** `null` = todavía sin definir: lo busca o lo crea el alta (E1.176). */
  puntoVenta: number | null;
  /** Archivar cada factura en el Drive del emprendedor. **Default `false`** — ver `normalizarPerfil`. */
  guardarEnDrive: boolean;
  /**
   * SM-N35 — categoría de monotributo (`A`…`K`). Dato DEL EMPRENDEDOR; el tope lo deriva el backend con la escala
   * vigente de ARCA (SM-N36). `null`/ausente = no la cargó (o backend viejo): ESTADO VÁLIDO, nunca un error.
   * Backend la persiste y la devuelve en GET desde `4a5bb923` (SM-N36, `afip_web.py` + `afip_credential_store.py`).
   */
  categoriaMonotributo?: string | null;
}

/** Las categorías vigentes del monotributo (A…K). Es la forma del dato, NO la escala (topes): esa la define ARCA. */
export const CATEGORIAS_MONOTRIBUTO = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K'] as const;

/** Pura. Sólo `A`…`K`; cualquier otra cosa es «sin categoría» (nunca se inventa una). */
export function leerCategoriaMonotributo(v: unknown): string | null {
  return typeof v === 'string' && (CATEGORIAS_MONOTRIBUTO as readonly string[]).includes(v) ? v : null;
}

/** Pura. Sólo los tres valores del contrato; cualquier otra cosa es «sin causa» (nunca se inventa una). */
function leerCausaFallo(v: unknown): CausaFalloOnboarding | null {
  return v === 'dato' || v === 'servicio' || v === 'desconocida' ? v : null;
}

/** Progreso del alta ante ARCA (`AfipOnboardingWorkflow.progreso()`), normalizado. */
/** SM-K3 · de quién es el problema cuando el alta falló. `dato` = algo que el emprendedor cargó mal
 *  (corrige y reintenta); `servicio` = ARCA o nosotros (no hay nada que corregir de su lado);
 *  `desconocida` = no se pudo clasificar (NO se degrada a `servicio` «ante la duda»). */
export type CausaFalloOnboarding = 'dato' | 'servicio' | 'desconocida';

/** E1.177 · qué le toca hacer a la persona cuando el alta falló. Lo decide el servidor; la pantalla no
 *  interpreta el motivo. Ausente/`null` = servidor anterior, o no hay nada que hacer. */
export type AccionOnboarding = 'clave' | 'comprobar' | 'punto_venta';

function leerAccion(v: unknown): AccionOnboarding | null {
  return v === 'clave' || v === 'comprobar' || v === 'punto_venta' ? v : null;
}

export interface OnboardingProgreso {
  accion?: AccionOnboarding | null;
  /** Punto de venta con el que quedó (o se está comprobando) el alta. */
  puntoVenta?: number | null;
  /** Ambiente del alta: «comprobar» se pide para ése y no para otro. */
  ambiente?: AmbienteAfip;
  paso: PasoOnboarding;
  motivo: string | null;
  /** Ausente/`null` = backend anterior al campo o alta sin fallo: no se afirma ninguna causa. */
  causa?: CausaFalloOnboarding | null;
  wsAutorizados: string[];
  terminado: boolean;
  ok: boolean;
}

/** `GET /afip/estado` — lo que Ajustes pinta: si ya puede facturar y en qué paso del alta está. */
/**
 * Los dos ambientes de AFIP. **`'dev'`/`'prod'` y no `'homologacion'`/`'produccion'`**: son los
 * valores literales que usa el backend (`AfipCredentialStore.save(ambiente="dev")`, y el
 * `POST /afip/conectar {ambiente}` que confirmó la sesión de backend el 2026-07-21). Tiparlos con los
 * nombres "lindos" fue un error real de la primera versión de este archivo: el lado de LECTURA nunca
 * habría matcheado y el de ESCRITURA habría mandado un valor que el backend no reconoce — un defecto
 * silencioso, porque pydantic ignora las claves que no entiende. El copy humano ("Homologación",
 * "Producción") es cosa de la UI; acá viaja el valor del contrato.
 */
export type AmbienteAfip = 'dev' | 'prod';

export interface EstadoAfip {
  /**
   * E1.177 · `null` = sin definir. 🔴 `undefined` NO es lo mismo: es un servidor anterior, que no manda la
   * clave y guarda 1 si no recibe número, así que la pantalla tiene que mostrar el campo y mandarlo.
   */
  puntoVenta?: number | null;
  /**
   * El CUIT del emprendedor, resuelto por el backend con `primer_cuit()` cuando la llamada va sin
   * parámetro (desplegado el 2026-07-21).
   *
   * 🔴 **`null` es un valor legítimo, no un error**: es el estado inicial de un tenant que todavía no
   * vinculó nada, y el backend lo devuelve con 200. La app cachea el CUIT localmente como
   * OPTIMIZACIÓN, pero la fuente de verdad es esta — si viviera sólo en el cliente, cambiar de
   * teléfono mostraría "cargá tus datos fiscales" sobre un perfil que existe.
   */
  cuit?: string | null;
  /**
   * SM-N44 — el CUIT del PROPIO tenant cuando el pedido fue por un CUIT que no es suyo (el backend
   * lo echa en `cuit` con `conectado:false`). `null`/ausente = el pedido era del tenant, o no tiene
   * ninguno vinculado. Existe para que el cliente CORRIJA su caché: una respuesta que dice «no» no
   * puede ser la fuente de lo que se vuelve a preguntar.
   */
  cuitVinculado?: string | null;
  conectado: boolean;
  wsAutorizados: string[];
  perfilCompleto: boolean;
  puedeFacturar: boolean;
  /**
   * SM-E1 — el motivo cuando `puedeFacturar` es `false` y NO es por falta de configuración. `null` =
   * sin motivo explícito (hoy: tenant que no configuró). Opcional por la misma razón que `ambiente`:
   * un backend anterior a `b705a403` no lo manda y eso es «sin motivo», no un error.
   */
  motivoNoPuedeFacturar?: MotivoNoPuedeFacturar | null;
  onboarding: OnboardingProgreso | null;
  /** ⚠️ Opcional hasta que el backend lo mande (pedido §3). El ambiente de la credencial vigente. */
  ambiente?: AmbienteAfip;
  /**
   * ⚠️ Opcional hasta que el backend lo mande (pedido §3). Los ambientes que YA tienen credencial.
   *
   * 🔴 Es el dato que decide la UI del selector, y por eso no se puede inventar: un ambiente en esta
   * lista es un toggle instantáneo; uno que no está exige el alta (con clave fiscal) para ESE
   * ambiente. `undefined` significa "no sé", y la pantalla tiene que decirlo — asumir que está
   * vinculado llevaría al usuario a tocar un switch que después falla.
   */
  ambientesVinculados?: AmbienteAfip[];
  /**
   * ¿El toolkit de Drive está vinculado y utilizable para este tenant? (desplegado 2026-07-21).
   *
   * 🔴 **Son TRES estados y el `null` NO se colapsa a `false`.** `true` = vinculado y ACTIVE.
   * `false` = no hay conexión **o está EXPIRED** (existe pero no sirve para subir, así que prometer
   * archivado sería mentir). `null` = **el backend no pudo averiguarlo** porque Composio no
   * respondió.
   *
   * Tratar `null` como "desconectado" reproduce exactamente el bug del alta fallida: una caída
   * ajena le diría *"conectá tu Drive"* a alguien que lo tiene conectado hace meses — el rastro de
   * un intento pisando el hecho. Con `null` la pantalla no afirma nada sobre Drive.
   *
   * `undefined` = backend viejo que todavía no manda el campo; se trata igual que `null`.
   */
  driveConectado?: boolean | null;
}

/** Una fila de "Mis comprobantes" (`AfipComprobanteStore._fila`), normalizada. */
export interface Comprobante {
  /**
   * Id de FILA de `afip_comprobantes`. Es lo que permite **direccionar** un comprobante desde afuera
   * —la lista de actividad, un link— sin pasar el objeto entero.
   *
   * 🔴 **No confundirlo con el `factura_id` del workflow** (`presu-12`, un uuid): son dos espacios de
   * ids y **los dos son legítimos**. El del workflow sirve MIENTRAS se emite
   * (`/afip/facturas/{factura_id}`); éste sirve DESPUÉS (`/afip/comprobantes/{id}`). No hay que
   * unificarlos: hay que saber cuál usar cuándo.
   *
   * Opcional porque las consultas que alimentan activities de Temporal **no** lo traen a propósito —
   * el shape de ese payload es parte del historial de ejecución del workflow y no se toca por
   * comodidad. Las dos que consume la app sí (verificado en `afip_comprobante_store.py:117,140`).
   */
  id?: number;
  cuit: string;
  tipoCbte: number;
  puntoVenta: number;
  nro: number;
  cae: string;
  caeVto: string | null;
  fechaEmision: string | null;
  total: string;
  /**
   * ⚠️ **No es el mismo vocabulario que el estado del workflow.** Esto sale de la base
   * (`emitida`/`anulada`/`nota_credito`); `entregada` es un estado del `FacturaWorkflow` y NUNCA
   * aparece acá. Comparar una card del listado contra `'entregada'` no matchea jamás.
   */
  estado: EstadoComprobante;
  /** Link de AfipSDK. **Vence a las 24 h** y no se re-hostea. */
  pdfUrl: string | null;
  cbteAsocNro: number | null;
  /** Copia permanente en el Drive del emprendedor. `driveLink` es el `webContentLink` (DESCARGA el
   *  archivo); el `webViewLink` de Drive abre el visor y deja al usuario en una página en vez de con
   *  su PDF — el backend manda el correcto, no sustituirlo por el que muestra la UI de Drive. */
  driveFileId: string | null;
  driveLink: string | null;
  /** A quién se le facturó. `null` en comprobantes anteriores al 2026-07-21 — el dato no existía. */
  receptorNombre: string | null;
  docTipo: number | null;
  docNro: string | null;
}

/** `GET /afip/anulaciones/{id}` — `AnulacionWorkflow.estado()`, normalizado. */
export interface EstadoAnulacion {
  paso: PasoAnulacion;
  original: Comprobante | null;
  errores: Faltante[];
  resultado: ResultadoEmision | null;
  motivo: string | null;
  terminado: boolean;
  /**
   * ¿La factura original quedó marcada como anulada en el libro propio? **No es lo mismo que "se
   * anuló"**: la anulación la define el CAE de la nota de crédito ante AFIP. Puede venir `false` con
   * `paso: 'anulada'` — la NC existe y es válida, pero el listado va a seguir mostrando la factura
   * como vigente hasta que se reconcilie. Cuando pase, mostrar el `motivo`, no un error.
   */
  marcada: boolean;
}

/**
 * Resultado uniforme para las rutas SIN segmento dinámico (ver docstring del módulo): `no_disponible`
 * cubre 404/501 (la app de AFIP no está montada) y, en `crearFactura`/`anularComprobante`, también el
 * 503 explícito del backend cuando esa capacidad puntual no fue inyectada.
 */
export type ConDisponibilidad<T> = ({ status: 'ok' } & T) | { status: 'no_disponible' };

// ---------------------------------------------------------------------------
// Requests (camelCase — se convierten a snake_case en cada función).
// ---------------------------------------------------------------------------

export interface GuardarPerfilRequest {
  cuit: string;
  razonSocial: string;
  domicilioComercial: string;
  condicionIva: CondicionIvaEmisor;
  ingresosBrutos: string;
  /** ISO `YYYY-MM-DD`. */
  inicioActividades: string;
  /** Ausente = no se manda: el servidor conserva el guardado. */
  puntoVenta?: number;
  /** SM-N35 — `null`/ausente NO se manda: no mandar categoría sigue siendo válido (fail-soft). */
  categoriaMonotributo?: string | null;
}

export interface ConectarArcaRequest {
  cuit: string;
  usuario: string;
  /** 🔴 Sólo vive en el `cuerpoJson` de este POST. Ver el docstring del módulo. */
  claveFiscal: string;
  /**
   * Resuelto (SM-N39, medido contra `fd17a89e` el 2026-11-03): `ConectarBody` en `afip_web.py:121` declara
   * `ambiente: Literal["dev","prod"] | None = None`, así que el backend lo acepta. Antes (2026-07-21) lo ignoraba
   * y el alta quedaba en `dev`; el selector de Ajustes ya no es de solo-lectura (`PantallaAfipSetup.tsx`).
   */
  ambiente?: AmbienteAfip;
}

export interface ConectarArcaResponse {
  ok: boolean;
  workflowId: string;
  mensaje: string;
}

export interface AnularComprobanteRequest {
  cuit: string;
  tipoCbte: number;
  puntoVenta: number;
  nro: number;
}

/** Payload de `cargar_datos_venta` (signal). `concepto`: 1 productos · 2 servicios · 3 ambos — con 2/3
 * el backend exige las 3 fechas de servicio (R6 de `afip_rules.py`); acá no se validan de antemano,
 * eso es responsabilidad del backend (fuente única de las reglas fiscales). */
export interface DatosVentaInput {
  /** ISO `YYYY-MM-DD`. */
  fecha: string;
  concepto: 1 | 2 | 3;
  condicionVenta: string;
  fechaServicioDesde?: string | null;
  fechaServicioHasta?: string | null;
  fechaVtoPago?: string | null;
}

/** Payload de `agregar_item` (signal). Sin `subtotal`: lo calcula el backend. */
export interface NuevoItem {
  /** La misma en cada reintento de un alta: el servidor no la duplica. Con la de un ítem cargado, lo corrige. */
  clave: string;
  descripcion: string;
  cantidad: string;
  precioUnitario: string;
  codigo?: string;
}

/** Payload de `cargar_cliente` (signal). `condicionIva`/`tipoDoc` son los códigos numéricos de AFIP
 * (`CondicionIVA`/`TipoDoc` en `afip_rules.py`) — esta capa no reexpone ese catálogo; el backend valida
 * y, si el valor no matchea el enum, deja `motivo` en el estado (no lanza 4xx acá, ver `cargar_cliente`). */
export interface ReceptorInput {
  condicionIva: number;
  tipoDoc: number;
  nroDoc: string;
  nombre: string;
  domicilio: string;
}

// ---------------------------------------------------------------------------
// Excepción tipada del 422 de `POST /afip/perfil` y `POST /afip/conectar`.
// ---------------------------------------------------------------------------

/**
 * 422 de `POST /afip/perfil` (`condicion_iva` inválida, o la lista de `ErrorValidacion` de
 * `validar_perfil`) y `POST /afip/conectar` (CUIT inválido / falta la clave fiscal). El backend manda
 * el `detail` en DOS formas distintas según el caso — ver `faltantesDeDetail` — y esta clase las
 * normaliza SIEMPRE a `Faltante[]`, para que el caller no tenga que ramificar por tipo de `detail`.
 */
export class ErrorValidacionFiscal extends ApiError {
  readonly faltantes: Faltante[];

  constructor(faltantes: Faltante[]) {
    super(422, faltantes[0]?.mensaje ?? 'datos fiscales inválidos');
    this.name = 'ErrorValidacionFiscal';
    this.faltantes = faltantes;
  }
}

/** Extrae el `detail` CRUDO (cualquier tipo) de un body de error — a diferencia de `stringDetail` de
 * `client.ts`, que sólo devuelve algo cuando `detail` es un string. Acá necesitamos el array también. */
function detailCrudo(body: unknown): unknown {
  if (body && typeof body === 'object' && 'detail' in body) {
    return (body as { detail?: unknown }).detail;
  }
  return undefined;
}

/**
 * Normaliza el `detail` de un 422 fiscal a `Faltante[]`, sea cual sea su forma real:
 * - `[{codigo, campo, mensaje}, ...]` (`validar_perfil`, HTTPException(422, detail=[...])).
 * - Un STRING suelto (`"condicion_iva inválida: X"` / `"CUIT inválido"` / `"falta la clave fiscal"`) →
 *   se envuelve en un `Faltante` con `campo: ''` (no hay campo específico que resaltar) y `codigo: ''`
 *   (el backend no manda un código estable para estos dos casos, a diferencia de `validar_perfil`).
 * `null` si `detail` no es ninguna de las dos formas (no debería pasar contra el backend real, pero un
 * 422 con `detail` ausente/objeto no se inventa un `Faltante` fantasma).
 */
function faltantesDeDetail(detail: unknown): Faltante[] | null {
  if (Array.isArray(detail)) {
    return detail.map((d) => {
      const o = d && typeof d === 'object' ? (d as Record<string, unknown>) : {};
      return {
        codigo: typeof o.codigo === 'string' ? o.codigo : '',
        campo: typeof o.campo === 'string' ? o.campo : '',
        mensaje: typeof o.mensaje === 'string' ? o.mensaje : '',
      };
    });
  }
  if (typeof detail === 'string' && detail.trim()) {
    return [{ codigo: '', campo: '', mensaje: detail }];
  }
  return null;
}

/** Un 404/501 (siempre) o 503 (sólo si `incluirServicioNoDisponible`) es "esta capacidad no está
 * disponible en este deploy" — ver el docstring del módulo para por qué sólo aplica a rutas sin id. */
function esNoDisponible(err: unknown, incluirServicioNoDisponible = false): boolean {
  if (!(err instanceof ApiError)) return false;
  if (err.status === 404 || err.status === 501) return true;
  return incluirServicioNoDisponible && err.status === 503;
}

// `guardarPerfil` y `conectarArca` usan `enviarAutenticado` y no `apiClient`: necesitan leer el `detail`
// en forma de ARRAY del 422 fiscal, y `mapearError` sólo conserva el que es un STRING.
const CABECERAS_JSON = { 'Content-Type': 'application/json' };

// ---------------------------------------------------------------------------
// Perfil fiscal.
// ---------------------------------------------------------------------------

function normalizarPerfil(raw: {
  cuit: string;
  razon_social: string;
  domicilio_comercial: string;
  condicion_iva: string;
  ingresos_brutos: string;
  inicio_actividades: string;
  punto_venta: number | null;
  guardar_en_drive?: boolean;
  categoria_monotributo?: unknown;
}): PerfilFiscal {
  return {
    cuit: raw.cuit,
    razonSocial: raw.razon_social,
    domicilioComercial: raw.domicilio_comercial,
    condicionIva: raw.condicion_iva as CondicionIvaEmisor,
    ingresosBrutos: raw.ingresos_brutos,
    inicioActividades: raw.inicio_actividades,
    puntoVenta: raw.punto_venta,
    // `?? false` y no `?? true`: subir los datos fiscales de alguien a una cuenta de Drive no puede
    // pasar por defecto. Si el backend no manda la clave, el ajuste está APAGADO.
    guardarEnDrive: raw.guardar_en_drive ?? false,
    categoriaMonotributo: leerCategoriaMonotributo(raw.categoria_monotributo),
  };
}

/** `GET /afip/perfil?cuit=` — Bearer requerido. `perfil: null` si el tenant todavía no cargó nada para
 * ese CUIT (200 real, no un error: `AfipPerfilStore.get` devuelve `None` sin 404). */
export async function leerPerfil(cuit: string): Promise<ConDisponibilidad<{ perfil: PerfilFiscal | null }>> {
  try {
    const raw = await apiClient.get<{
      perfil: Parameters<typeof normalizarPerfil>[0] | null;
    }>(`/afip/perfil?cuit=${encodeURIComponent(cuit)}`);
    return { status: 'ok', perfil: raw.perfil ? normalizarPerfil(raw.perfil) : null };
  } catch (err) {
    if (esNoDisponible(err)) return { status: 'no_disponible' };
    throw err;
  }
}

/**
 * `POST /afip/perfil` — Bearer requerido. Valida con las MISMAS reglas que la emisión (`validar_perfil`
 * del lado del backend) — si se validara sólo al facturar, el usuario vería un tilde verde en Ajustes y
 * recién descubriría el problema en su primera factura. 422 → `ErrorValidacionFiscal` con `Faltante[]`
 * (lista estructurada, o `condicion_iva inválida: X` como string suelto — ver `faltantesDeDetail`).
 */
export async function guardarPerfil(perfil: GuardarPerfilRequest): Promise<ConDisponibilidad<{ ok: true }>> {
  const cuerpo = {
    cuit: perfil.cuit,
    razon_social: perfil.razonSocial,
    domicilio_comercial: perfil.domicilioComercial,
    condicion_iva: perfil.condicionIva,
    ingresos_brutos: perfil.ingresosBrutos,
    inicio_actividades: perfil.inicioActividades,
    ...(perfil.puntoVenta != null ? { punto_venta: perfil.puntoVenta } : {}),
    // SM-N35: sólo si hay categoría válida. Omitirla es el estado por defecto y no rompe a nadie.
    ...(leerCategoriaMonotributo(perfil.categoriaMonotributo) != null
      ? { categoria_monotributo: perfil.categoriaMonotributo }
      : {}),
  };
  const res = await enviarAutenticado({ metodo: 'POST', path: '/afip/perfil', headers: CABECERAS_JSON, cuerpoJson: cuerpo });
  if (res.ok) return { status: 'ok', ok: true };

  if (res.status === 404 || res.status === 501) return { status: 'no_disponible' };

  const body = await safeJson(res);
  if (res.status === 422) {
    const faltantes = faltantesDeDetail(detailCrudo(body));
    if (faltantes) throw new ErrorValidacionFiscal(faltantes);
  }
  // K-02 / BL-C6 — «Cambiar» el CUIT: el backend rechaza uno que no esté vinculado a la clave fiscal
  // del tenant con `409 cuit_no_vinculado`. Se normaliza a `ErrorValidacionFiscal` con `campo: 'cuit'`
  // para que web y mobile muestren el `mensaje` del backend inline sobre el campo CUIT por el MISMO
  // camino que ya usan los 422 (`erroresPerfil.cuit`), sin ramificar por plataforma.
  if (res.status === 409 && codigoDeConflicto(body) === 'cuit_no_vinculado') {
    throw new ErrorValidacionFiscal([
      {
        codigo: 'cuit_no_vinculado',
        campo: 'cuit',
        mensaje: mensajeDeConflicto(body) ?? 'Ese CUIT todavía no está vinculado a tu cuenta de ARCA.',
      },
    ]);
  }
  return mapearErrorGenerico(res.status, body);
}

// ---------------------------------------------------------------------------
// Alta ante ARCA.
// ---------------------------------------------------------------------------

/**
 * `POST /afip/conectar` — Bearer requerido. 🔴 Ver el docstring del módulo para el tratamiento de
 * `claveFiscal`. 422 → `ErrorValidacionFiscal` (CUIT inválido / falta la clave fiscal, siempre string
 * suelto de este lado — `afip_web.py::conectar` nunca manda la forma array acá).
 */
export async function conectarArca(
  params: ConectarArcaRequest,
): Promise<ConDisponibilidad<ConectarArcaResponse>> {
  // 🔴 `claveFiscal` vive ÚNICAMENTE en este objeto, que se manda tal cual como cuerpoJson y se
  // descarta acto seguido. No se asigna a ninguna variable de módulo, no entra en el valor de retorno
  // (ver el `return` de abajo — no la incluye), y no se interpola en ningún mensaje de error.
  const cuerpo: Record<string, unknown> = { cuit: params.cuit, usuario: params.usuario, clave_fiscal: params.claveFiscal };
  if (params.ambiente) cuerpo.ambiente = params.ambiente; // ver la nota de divergencia en el tipo

  const res = await enviarAutenticado({ metodo: 'POST', path: '/afip/conectar', headers: CABECERAS_JSON, cuerpoJson: cuerpo });
  if (res.ok) {
    const raw = (await res.json()) as { ok: boolean; workflow_id: string; mensaje: string };
    return { status: 'ok', ok: raw.ok, workflowId: raw.workflow_id, mensaje: raw.mensaje };
  }

  if (res.status === 404 || res.status === 501) return { status: 'no_disponible' };

  const body = await safeJson(res);
  if (res.status === 422) {
    const faltantes = faltantesDeDetail(detailCrudo(body));
    if (faltantes) throw new ErrorValidacionFiscal(faltantes);
  }
  lanzarSiConflictoConMensaje(res.status, body);
  return mapearErrorGenerico(res.status, body);
}

/** Un 409 con `mensaje` (`sin_perfil_fiscal`, `sin_certificado_afip`, `sin_punto_de_venta`) dice qué
 *  falta: se muestra tal cual en vez del genérico. */
function lanzarSiConflictoConMensaje(status: number, body: unknown): void {
  const mensaje = status === 409 ? mensajeDeConflicto(body) : null;
  if (mensaje) throw new ErrorValidacionFiscal([{ codigo: codigoDeConflicto(body) ?? '', campo: '', mensaje }]);
}

/** `POST /afip/comprobar` — vuelve a preguntarle a ARCA con lo ya guardado, sin pedir la clave. */
export async function comprobarArca(params: {
  cuit: string;
  ambiente: AmbienteAfip;
}): Promise<ConDisponibilidad<ConectarArcaResponse>> {
  const res = await enviarAutenticado({
    metodo: 'POST',
    path: '/afip/comprobar',
    headers: CABECERAS_JSON,
    cuerpoJson: { cuit: params.cuit, ambiente: params.ambiente },
  });
  if (res.ok) {
    const raw = (await res.json()) as { ok: boolean; workflow_id: string; mensaje: string };
    return { status: 'ok', ok: raw.ok, workflowId: raw.workflow_id, mensaje: raw.mensaje };
  }
  if (res.status === 404 || res.status === 501) return { status: 'no_disponible' };
  const body = await safeJson(res);
  lanzarSiConflictoConMensaje(res.status, body);
  return mapearErrorGenerico(res.status, body);
}

/** `GET /afip/estado?cuit=` — Bearer requerido. Lo que Ajustes pinta. ⚠️ `cuit` se tipa opcional acá
 * (pedido §2 del plan de UI: descubrir el CUIT sin que el caller lo mande). Resuelto (SM-N39, medido contra
 * `fd17a89e` el 2026-11-03): `afip_web.py:655` es `estado(cuit: str | None = None, …)`, así que mandar sin `cuit`
 * ya no da 422 (antes lo exigía como `cuit: str`). */
export async function estadoAfip(cuit?: string): Promise<ConDisponibilidad<EstadoAfip>> {
  const query = cuit ? `?cuit=${encodeURIComponent(cuit)}` : '';
  try {
    const raw = await apiClient.get<{
      conectado: boolean;
      ws_autorizados: string[];
      perfil_completo: boolean;
      puede_facturar: boolean;
      motivo_no_puede_facturar?: string | null;
      onboarding: {
        paso: string;
        motivo: string | null;
        causa?: string | null;
        accion?: string | null;
        punto_venta?: number | null;
        ambiente?: string | null;
        ws_autorizados: string[];
        terminado: boolean;
        ok: boolean;
      } | null;
      punto_venta?: number | null;
      // ⚠️ Los tres de abajo todavía NO los manda el backend (pedidos §2 y §3, verificado contra el
      // servicio vivo el 2026-07-21). Se leen igual, opcionales: cuando los suba, esta función los
      // propaga sola y la pantalla de Ajustes sale del modo degradado sin tocar una línea de UI.
      // Sin esto, `estadoAfip` armaba un objeto literal con 5 claves fijas y los DESCARTABA en
      // silencio — el selector de ambiente habría quedado degradado para siempre, incluso con el
      // backend ya arreglado, y el síntoma ("no anda") no habría apuntado nunca acá.
      cuit?: string;
      cuit_vinculado?: string | null;
      ambiente?: AmbienteAfip;
      ambientes_vinculados?: AmbienteAfip[];
      /** Ver `EstadoAfip.driveConectado`: `null` significa "no se pudo averiguar", NO "desconectado". */
      drive_conectado?: boolean | null;
    }>(`/afip/estado${query}`);
    return {
      status: 'ok',
      cuit: raw.cuit,
      cuitVinculado: raw.cuit_vinculado,
      conectado: raw.conectado,
      wsAutorizados: raw.ws_autorizados,
      perfilCompleto: raw.perfil_completo,
      puedeFacturar: raw.puede_facturar,
      motivoNoPuedeFacturar: leerMotivoNoPuedeFacturar(raw.motivo_no_puede_facturar),
      ambiente: raw.ambiente,
      ambientesVinculados: raw.ambientes_vinculados,
      driveConectado: raw.drive_conectado,
      puntoVenta: raw.punto_venta,
      onboarding: raw.onboarding
        ? {
            paso: raw.onboarding.paso as PasoOnboarding,
            motivo: raw.onboarding.motivo,
            causa: leerCausaFallo(raw.onboarding.causa),
            accion: leerAccion(raw.onboarding.accion),
            puntoVenta: raw.onboarding.punto_venta ?? null,
            ambiente:
              raw.onboarding.ambiente === 'dev' || raw.onboarding.ambiente === 'prod' ? raw.onboarding.ambiente : undefined,
            wsAutorizados: raw.onboarding.ws_autorizados,
            terminado: raw.onboarding.terminado,
            ok: raw.onboarding.ok,
          }
        : null,
    };
  } catch (err) {
    if (esNoDisponible(err)) return { status: 'no_disponible' };
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Facturación — la máquina de estados de UNA factura.
// ---------------------------------------------------------------------------

/** Shape crudo de `resultado` (`_emitir_sync` en `afip_factura_activities.py`) — compartido por
 * `EstadoFacturaResp.resultado` y `EstadoAnulacion.resultado` (la NC pasa por la misma activity
 * `emitir_comprobante`). `cae_vto` es opcional porque una de las 3 ramas del backend no lo manda. */
interface ResultadoEmisionRaw {
  ok: boolean;
  duplicado: boolean;
  cae: string;
  cae_vto?: string | null;
  nro: number;
  tipo_cbte: number;
  punto_venta: number;
  /** Opcional: el payload del workflow todavía no lo trae. Ver `ResultadoEmision.id`. */
  id?: number | null;
  /** Ver `ResultadoEmision.alertaDobleEmision`. */
  alerta_doble_emision?: boolean;
}

function normalizarResultadoEmision(raw: ResultadoEmisionRaw): ResultadoEmision {
  return {
    ok: raw.ok,
    duplicado: raw.duplicado,
    cae: raw.cae,
    caeVto: raw.cae_vto ?? null,
    nro: raw.nro,
    tipoCbte: raw.tipo_cbte,
    puntoVenta: raw.punto_venta,
    // `ausente ≠ 0`: sin id la card de éxito no ofrece cobrar. Ver `ResultadoEmision.id`.
    id: typeof raw.id === 'number' ? raw.id : null,
    alertaDobleEmision: raw.alerta_doble_emision === true,
  };
}

interface EstadoFacturaRaw {
  estado: string;
  faltantes: Faltante[];
  items: { descripcion: string; cantidad: string; precio_unitario: string; subtotal: string; clave?: string | null }[];
  total: string;
  token_confirmacion: string | null;
  resultado: ResultadoEmisionRaw | null;
  pdf: { url: string; nombre: string; expira_at: string | null } | null;
  drive?: {
    guardado: boolean;
    file_id?: string | null;
    link?: string | null;
    compartido?: boolean;
    motivo?: string | null;
  } | null;
  receptor?: {
    condicion_iva: number;
    tipo_doc: number;
    nro_doc: string;
    nombre: string;
    domicilio: string;
  } | null;
  datos_venta?: {
    fecha: string;
    concepto: 1 | 2 | 3;
    condicion_venta: string;
    fecha_servicio_desde?: string | null;
    fecha_servicio_hasta?: string | null;
    fecha_vto_pago?: string | null;
  } | null;
  motivo: string | null;
  motivo_codigo?: string | null;
  repetida?: { id: number; punto_venta: number; nro: number; emitida_at: string; token: string } | null;
  intentos_sin_salir?: number;
  aviso_no_salio?: string | null;
  ambiente?: string | null;
  vence?: string | null;
  terminado: boolean;
}

function normalizarEstadoFactura(raw: EstadoFacturaRaw): EstadoFacturaResp {
  return {
    estado: raw.estado,
    faltantes: raw.faltantes,
    items: raw.items.map((i) => ({
      clave: i.clave ?? null,
      descripcion: i.descripcion,
      cantidad: i.cantidad,
      precioUnitario: i.precio_unitario,
      subtotal: i.subtotal,
    })),
    total: raw.total,
    tokenConfirmacion: raw.token_confirmacion,
    resultado: raw.resultado ? normalizarResultadoEmision(raw.resultado) : null,
    pdf: raw.pdf ? { url: raw.pdf.url, nombre: raw.pdf.nombre, expiraAt: raw.pdf.expira_at } : null,
    // Se copia campo por campo y NO con un spread: si el backend agrega una clave, entra por acá
    // deliberadamente. Al revés —armar el objeto y olvidarse de una clave— ya costó un bug mudo
    // (`ambiente` y `ambientes_vinculados` descartados en `estadoAfip`, ver el docstring del módulo).
    drive: raw.drive
      ? {
          guardado: raw.drive.guardado,
          fileId: raw.drive.file_id ?? null,
          link: raw.drive.link ?? null,
          compartido: raw.drive.compartido ?? false,
          motivo: raw.drive.motivo ?? null,
        }
      : null,
    receptor: raw.receptor
      ? {
          condicionIva: raw.receptor.condicion_iva,
          tipoDoc: raw.receptor.tipo_doc,
          nroDoc: raw.receptor.nro_doc,
          nombre: raw.receptor.nombre,
          domicilio: raw.receptor.domicilio,
        }
      : null,
    datosVenta: raw.datos_venta
      ? {
          fecha: raw.datos_venta.fecha,
          concepto: raw.datos_venta.concepto,
          condicionVenta: raw.datos_venta.condicion_venta,
          fechaServicioDesde: raw.datos_venta.fecha_servicio_desde ?? null,
          fechaServicioHasta: raw.datos_venta.fecha_servicio_hasta ?? null,
          fechaVtoPago: raw.datos_venta.fecha_vto_pago ?? null,
        }
      : null,
    motivo: raw.motivo,
    motivoCodigo: raw.motivo_codigo ?? null,
    repetida: raw.repetida
      ? { id: raw.repetida.id, puntoVenta: raw.repetida.punto_venta, nro: raw.repetida.nro, emitidaAt: raw.repetida.emitida_at, token: raw.repetida.token }
      : null,
    intentosSinSalir: raw.intentos_sin_salir,
    avisoNoSalio: raw.aviso_no_salio,
    ambiente: raw.ambiente === 'prod' || raw.ambiente === 'dev' ? raw.ambiente : null,
    vence: raw.vence,
    terminado: raw.terminado,
  };
}

/** `POST /afip/facturas` — Bearer requerido. Abre un borrador durable; 503 (`iniciar_factura` no
 * inyectado) → `no_disponible`, mismo criterio que `anularComprobante`.
 *
 * `idemKey` OPCIONAL (contrato `planificacion-a-todos_FACTID-mitad-frontend...`, 2026-09-29): sin ella
 * el comportamiento es idéntico al de antes (retrocompatible por diseño). Se manda sólo si el caller la
 * pasa — mismo patrón condicional que `ambiente` en `conectarArca`, no una constante ni un default acá:
 * el ciclo de vida de la clave (generar/reusar/borrar) es responsabilidad de la pantalla, no de esta capa. */
export async function crearFactura(
  cuit: string,
  idemKey?: string,
): Promise<ConDisponibilidad<{ ok: true; facturaId: string }>> {
  try {
    const cuerpo: Record<string, unknown> = { cuit };
    if (idemKey) cuerpo.idem_key = idemKey;
    const raw = await apiClient.post<{ ok: boolean; factura_id: string }>('/afip/facturas', cuerpo);
    return { status: 'ok', ok: true, facturaId: raw.factura_id };
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) throw new SinCertificadoError(err.detail);
    if (esNoDisponible(err, true)) return { status: 'no_disponible' };
    throw err;
  }
}

/**
 * `POST /afip/facturas` devolvió 409: el tenant no tiene certificado de ARCA vinculado.
 *
 * 🔴 **La UI NUNCA debe mostrar esto como un rechazo fiscal.** Antes del 2026-07-21 este caso abría un
 * workflow que nacía muerto (`{estado:"rechazada", terminado:true, motivo:"sin_certificado_afip"}` en el
 * primer poll — medido contra el backend vivo), y un usuario nuevo leía **"rechazada"**, que en este
 * dominio significa *"AFIP te rechazó la factura"* y no *"todavía no configuraste nada"*. A pedido de
 * esta capa el backend lo convirtió en un 409 antes de abrir nada.
 *
 * El camino correcto sigue siendo NO llegar hasta acá: la pantalla chequea `puedeFacturar` de
 * `estadoAfip` antes de crear el borrador. Este error es la red de atrás, no el mecanismo.
 */
export class SinCertificadoError extends ApiError {
  constructor(detail?: string) {
    super(409, detail ?? 'Todavía no vinculaste tu cuenta de ARCA.', detail);
    this.name = 'SinCertificadoError';
  }
}

/**
 * `POST /afip/ambiente` — cambia el ambiente ACTIVO entre credenciales **ya vinculadas**.
 *
 * No es un re-alta: homologación y producción son WSAA distintos, así que el backend guarda una
 * credencial POR ambiente y las dos conviven para el mismo CUIT. Cambiar entre las que ya existen es
 * instantáneo.
 *
 * 🔴 El 409 `ambiente_no_vinculado` **no es un error a mostrar como falla**: es el caso donde la UI
 * tiene que ofrecer el alta para ESE ambiente (una vez por ambiente, no una vez por cambio).
 */
export async function cambiarAmbiente(
  cuit: string,
  ambiente: AmbienteAfip,
): Promise<{ ok: true } | { ok: false; ambienteNoVinculado: AmbienteAfip; mensaje: string }> {
  try {
    await apiClient.post<{ ok: boolean }>('/afip/ambiente', { cuit, ambiente });
    return { ok: true };
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      return {
        ok: false,
        ambienteNoVinculado: ambiente,
        mensaje: err.detail ?? `Todavía no vinculaste tu cuenta de ARCA en ${ambiente === 'prod' ? 'producción' : 'homologación'}.`,
      };
    }
    throw err;
  }
}

/**
 * `POST /afip/ajustes` — prende/apaga el archivado de las facturas en el Drive del emprendedor.
 *
 * 🔴 **El 409 vuelve como VALOR, no como excepción**, y significa algo muy concreto: *ese CUIT
 * todavía no tiene perfil fiscal*. Existe porque sin él el bug sería mudo — un `UPDATE` sobre cero
 * filas "funciona" en SQL, así que el toggle quedaría prendido en pantalla y la base sin nada
 * guardado. La UI tiene que traducirlo a "primero completá tus datos fiscales", nunca a un error
 * genérico: es una instrucción, no una falla.
 *
 * Mismo criterio que `cambiarAmbiente`: un caso esperado del producto no se modela como excepción.
 */
export async function guardarAjustesAfip(
  cuit: string,
  guardarEnDrive: boolean,
): Promise<{ ok: true; guardarEnDrive: boolean } | { ok: false; sinPerfil: true; mensaje: string }> {
  try {
    const raw = await apiClient.post<{ ok: boolean; guardar_en_drive: boolean }>('/afip/ajustes', {
      cuit,
      guardar_en_drive: guardarEnDrive,
    });
    return { ok: true, guardarEnDrive: raw.guardar_en_drive };
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      return {
        ok: false,
        sinPerfil: true,
        mensaje: err.detail ?? 'Todavía no cargaste tus datos fiscales para ese CUIT.',
      };
    }
    throw err;
  }
}

/** `GET /afip/facturas/{id}` — Bearer requerido. Tiene id dinámico: un 404 acá es "factura no
 * encontrada" (`afip_web.py::estado_factura`), un caso REAL que no se colapsa en `no_disponible` — ver
 * el docstring del módulo. Sube como `ApiError` tal cual. */
export async function estadoFactura(facturaId: string): Promise<EstadoFacturaResp> {
  const raw = await apiClient.get<EstadoFacturaRaw>(`/afip/facturas/${encodeURIComponent(facturaId)}`);
  return normalizarEstadoFactura(raw);
}

/** `POST /afip/facturas/{id}/datos-venta` — manda el signal `cargar_datos_venta`. El backend no lanza
 * 4xx si algo es inválido: deja `motivo` en el siguiente `estadoFactura()` — releer después de mandar. */
export async function setDatosVenta(facturaId: string, datos: DatosVentaInput): Promise<{ ok: true }> {
  const cuerpo = {
    fecha: datos.fecha,
    concepto: datos.concepto,
    condicion_venta: datos.condicionVenta,
    fecha_servicio_desde: datos.fechaServicioDesde ?? undefined,
    fecha_servicio_hasta: datos.fechaServicioHasta ?? undefined,
    fecha_vto_pago: datos.fechaVtoPago ?? undefined,
  };
  return apiClient.post<{ ok: true }>(`/afip/facturas/${encodeURIComponent(facturaId)}/datos-venta`, cuerpo);
}

/** `POST /afip/facturas/{id}/items` — signal `agregar_item`. Sin `subtotal`: lo calcula el backend. */
export async function agregarItem(facturaId: string, item: NuevoItem): Promise<{ ok: true }> {
  const cuerpo = {
    descripcion: item.descripcion,
    cantidad: item.cantidad,
    precio_unitario: item.precioUnitario,
    clave: item.clave,
    // Sin `codigo` cuando no vino: mandarlo vacío borraría el que el ítem ya tenía al corregirlo.
    ...(item.codigo ? { codigo: item.codigo } : {}),
  };
  return apiClient.post<{ ok: true }>(`/afip/facturas/${encodeURIComponent(facturaId)}/items`, cuerpo);
}

/** `DELETE /afip/facturas/{id}/items/{indice}` — signal `quitar_item`. Sin body: el índice viaja en el
 * path (único uso de `apiClient.del` en el core hoy, junto con éste). */
export async function quitarItem(facturaId: string, indice: number): Promise<{ ok: true }> {
  return apiClient.del<{ ok: true }>(`/afip/facturas/${encodeURIComponent(facturaId)}/items/${indice}`);
}

/** `DELETE /afip/facturas/{id}/items/clave/{clave}` — signal `quitar_item_por_clave`: repetirlo no quita otro. */
export async function quitarItemPorClave(facturaId: string, clave: string): Promise<{ ok: true }> {
  return apiClient.del<{ ok: true }>(
    `/afip/facturas/${encodeURIComponent(facturaId)}/items/clave/${encodeURIComponent(clave)}`,
  );
}

/** `POST /afip/facturas/{id}/cliente` — signal `cargar_cliente`. */
export async function setCliente(facturaId: string, receptor: ReceptorInput): Promise<{ ok: true }> {
  const cuerpo = {
    condicion_iva: receptor.condicionIva,
    tipo_doc: receptor.tipoDoc,
    nro_doc: receptor.nroDoc,
    nombre: receptor.nombre,
    domicilio: receptor.domicilio,
  };
  return apiClient.post<{ ok: true }>(`/afip/facturas/${encodeURIComponent(facturaId)}/cliente`, cuerpo);
}

/**
 * `POST /afip/facturas/{id}/confirmar` — gate HITL. Preferir `confirmarConTokenFresco` desde la UI:
 * éste es el primitivo de bajo nivel que no releva el token.
 *
 * ⚠️ **Desde 2026-07-28 esto puede fallar con 409, y ese 409 es la respuesta útil.** Antes iba por
 * signal (fire-and-forget) y contestaba `200 {"ok": true}` aunque el token estuviera vencido y no se
 * emitiera nada — el único modo de enterarse era releer el estado. Ahora va por Workflow Update: si
 * la confirmación no se tomó, el backend contesta **409** con `{motivo, motivo_codigo}` en `detail`.
 */
export async function confirmarFactura(
  facturaId: string,
  token: string,
): Promise<{ ok: true; aceptado?: boolean }> {
  return apiClient.post<{ ok: true; aceptado?: boolean }>(
    `/afip/facturas/${encodeURIComponent(facturaId)}/confirmar`, conSessionIdActividad({ token }));
}

/**
 * Extrae el motivo de un 409 `confirmacion_no_tomada`, o `null` si el error es otra cosa — y "otra
 * cosa" hay que repropagarla, no traducirla a "revisá el resumen".
 *
 * Discrimina por `codigo`, no por forma: es la misma máquina que ya usan `presupuestos.ts` y
 * `perfilNegocio.ts` (`errores_web.CODIGOS` del lado del backend valida el código al construir el
 * error). Mantiene el fallback por status para el caso que documenta `codigoDeConflicto`: un deploy
 * viejo del backend que todavía no mande el código.
 */
function motivoDeRechazo(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const codigo = codigoDeConflicto(error.body);
  if (codigo !== null && codigo !== 'confirmacion_no_tomada') return null;   // otro conflicto: no es lo nuestro
  return mensajeDeConflicto(error.body) ?? 'los datos cambiaron, revisá el resumen antes de confirmar';
}

/** `POST /afip/facturas/{id}/cancelar` — signal `cancelar`. Sin vuelta atrás: el workflow termina en
 * `cancelada`, un estado TERMINAL (`ESTADOS_TERMINALES` en `afip_rules.py`). */
export async function cancelarFactura(facturaId: string): Promise<{ ok: true }> {
  return apiClient.post<{ ok: true }>(`/afip/facturas/${encodeURIComponent(facturaId)}/cancelar`);
}

// ---------------------------------------------------------------------------
// «Pendientes de emitir»: las facturas cargadas que no salieron.
// ---------------------------------------------------------------------------

/** Unión ABIERTA: un valor desconocido se trata como `sin_terminar`, sin inventar qué pasó. */
export type SituacionPendiente = 'no_salio' | 'sin_terminar' | 'emitiendo' | 'vencida' | (string & {});

export interface FacturaPendiente {
  facturaId: string;
  situacion: SituacionPendiente;
  /** `null` = no se sabe. */
  cliente: string | null;
  total: string | null;
  aviso: string | null;
  vence: string | null;
}

export interface FacturasPendientes {
  facturas: FacturaPendiente[];
  /** Cuántas no se pudieron consultar. */
  sinLeer: number;
  /** Hay más de las que se leyeron. */
  hayMas: boolean;
}

interface FacturaPendienteRaw {
  factura_id: string;
  situacion: string;
  cliente?: string | null;
  total?: string | null;
  aviso?: string | null;
  vence?: string | null;
}

/** `GET /afip/facturas/pendientes`. 404 = servidor anterior (`no_disponible`); 503 = no se pudo leer, sube. */
export async function facturasPendientes(): Promise<ConDisponibilidad<FacturasPendientes>> {
  try {
    const raw = await apiClient.get<{ facturas: FacturaPendienteRaw[]; sin_leer?: number; hay_mas?: boolean }>(
      '/afip/facturas/pendientes',
    );
    return {
      status: 'ok',
      facturas: raw.facturas.map((f) => ({
        facturaId: f.factura_id,
        situacion: f.situacion,
        cliente: f.cliente || null,
        total: f.total || null,
        aviso: f.aviso || null,
        vence: f.vence || null,
      })),
      sinLeer: raw.sin_leer ?? 0,
      hayMas: raw.hay_mas === true,
    };
  } catch (err) {
    if (esNoDisponible(err)) return { status: 'no_disponible' };
    throw err;
  }
}

const DIAS_SEMANA = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'] as const;

/** «el lunes 4/1 a las 18:30», hora de Argentina (UTC-3, sin horario de verano). `''` si no es una fecha.
 *  Sin `Intl`: Hermes no garantiza la base de husos (ver `chat/separadoresFecha.ts`). */
export function textoDePlazo(vence: string): string {
  const ms = Date.parse(vence);
  if (Number.isNaN(ms)) return '';
  const f = new Date(ms - 3 * 60 * 60 * 1000);
  const minutos = String(f.getUTCMinutes()).padStart(2, '0');
  return `el ${DIAS_SEMANA[f.getUTCDay()]} ${f.getUTCDate()}/${f.getUTCMonth() + 1} a las ${f.getUTCHours()}:${minutos}`;
}

export const TITULO_PENDIENTES = 'Pendientes de emitir';
export const TEXTO_PENDIENTES_SIN_LECTURA = 'No pudimos leer tus facturas pendientes.';
export const ETIQUETA_VOLVER_A_LEER = 'Volver a leer';
export const TEXTO_HAY_MAS_PENDIENTES = 'Hay más facturas sin terminar que las que se ven acá.';
export const textoDeSinLeer = (cuantas: number): string => `Hay ${cuantas} que no pudimos leer ahora.`;
export const ETIQUETA_VOLVER_A_LA_LISTA = 'Volver a la lista';
export const ETIQUETA_SEGUIR_ACA = 'Seguir acá';
export const TEXTO_VOLVER_CON_PASO_ABIERTO =
  'Si escribiste algo en este paso y no lo guardaste, se pierde. Lo ya guardado queda en «Pendientes de emitir».';
export const TEXTO_FACTURA_YA_NO_ESTA = 'Esta factura ya no está. Fijate en Mis comprobantes si salió.';
export const TEXTO_FACTURA_VENCIDA = 'Esta factura venció sin emitirse. Si todavía no la facturaste, cargala de nuevo.';
export const TITULO_SALIR_SIN_EMITIR = '¿Salir sin emitirla?';

/** La pregunta al salir de una factura guardada en el servidor. `''` si la fecha no se entiende. */
export function textoDeSalirSinEmitir(vence: string): string {
  const plazo = textoDePlazo(vence);
  return plazo && `Queda en «${TITULO_PENDIENTES}» hasta ${plazo}.`;
}

export interface FilaPendiente {
  facturaId: string;
  cliente: string;
  total: string | null;
  /** Qué pasa, en renglones. */
  renglones: string[];
  /** `null` = no hay nada que abrir. */
  boton: string | null;
}

/** Sin las que esta pantalla vio salir o terminar después de pedir la lista (`terminadas`: id y último pedido de entonces;
 *  `aLaVista`: la que recién terminó). Un pedido posterior manda: el mismo id puede reabrirse desde un presupuesto. */
export function sinLasTerminadas(
  lista: { pedido: number; facturas: readonly FacturaPendiente[] },
  terminadas: Readonly<Record<string, number>>,
  aLaVista: string | null,
): FacturaPendiente[] {
  return lista.facturas.filter((f) => lista.pedido > (terminadas[f.facturaId] ?? (f.facturaId === aLaVista ? Infinity : -1)));
}

/** Orden y textos de la sección, iguales en web y app. `total` va crudo: lo formatea cada pantalla. */
export function filasDePendientes(facturas: readonly FacturaPendiente[]): FilaPendiente[] {
  const vence = (f: FacturaPendiente) => (f.vence ? Date.parse(f.vence) : NaN) || Number.MAX_SAFE_INTEGER;
  const grupo = (f: FacturaPendiente) => (f.situacion === 'no_salio' ? 0 : 1);
  return [...facturas]
    .sort((a, b) => grupo(a) - grupo(b) || vence(a) - vence(b))
    .map((f) => {
      const plazo = f.vence ? textoDePlazo(f.vence) : '';
      const guarda = plazo ? `Se guarda hasta ${plazo}.` : null;
      const base = { facturaId: f.facturaId, cliente: f.cliente ?? 'Sin cliente', total: f.total };
      const renglones = (...r: (string | null)[]) => r.filter((x): x is string => !!x);
      switch (f.situacion) {
        case 'no_salio':
          return { ...base, renglones: renglones('Pendiente de emitir', f.aviso, guarda), boton: ETIQUETA_REINTENTAR };
        case 'emitiendo':
          return { ...base, renglones: ['Se está emitiendo.'], boton: 'Ver' };
        case 'vencida':
          return {
            ...base,
            renglones: [
              `Venció sin emitirse${plazo ? ` ${plazo}` : ''}. Si todavía no la facturaste, cargala de nuevo.`,
            ],
            boton: null,
          };
        default:
          return { ...base, renglones: [guarda ? `Sin terminar. ${guarda}` : 'Sin terminar.'], boton: 'Seguir' };
      }
    });
}

// ---------------------------------------------------------------------------
// Comprobantes ("Mis facturas") + anulación.
// ---------------------------------------------------------------------------

interface ComprobanteRaw {
  /** Ausente en las consultas que alimentan Temporal — ver `Comprobante.id`. */
  id?: number;
  cuit: string;
  tipo_cbte: number;
  punto_venta: number;
  nro: number;
  cae: string;
  cae_vto: string | null;
  fecha_emision: string | null;
  total: string;
  estado: string;
  pdf_url: string | null;
  cbte_asoc_nro: number | null;
  /** Copia permanente en el Drive del emprendedor. `null` si no se archivó (ajuste apagado, Drive sin
   *  conectar, o la factura no tuvo PDF que guardar). */
  drive_file_id: string | null;
  drive_link: string | null;
  /** A quién se le facturó. `null` en los comprobantes anteriores al 2026-07-21: el dato no existía
   *  entonces, no es un error — la UI tiene que tolerar el vacío sin romper. */
  receptor_nombre: string | null;
  doc_tipo: number | null;
  doc_nro: string | null;
}

function normalizarComprobante(raw: ComprobanteRaw): Comprobante {
  return {
    id: raw.id,
    cuit: raw.cuit,
    tipoCbte: raw.tipo_cbte,
    puntoVenta: raw.punto_venta,
    nro: raw.nro,
    cae: raw.cae,
    caeVto: raw.cae_vto,
    fechaEmision: raw.fecha_emision,
    total: raw.total,
    estado: raw.estado,
    pdfUrl: raw.pdf_url,
    cbteAsocNro: raw.cbte_asoc_nro,
    driveFileId: raw.drive_file_id ?? null,
    driveLink: raw.drive_link ?? null,
    receptorNombre: raw.receptor_nombre ?? null,
    docTipo: raw.doc_tipo ?? null,
    docNro: raw.doc_nro ?? null,
  };
}

/** `GET /afip/comprobantes?cuit=&limite=` — Bearer requerido. ⚠️ `pdfUrl` expira a las 24 h de
 * emitida y NO se re-hostea (decisión del operador) — la UI tiene que avisarlo, no reintentar en
 * silencio. Si el backend no tiene `comprobante_store_factory` inyectado devuelve `{comprobantes:[]}`
 * con 200 (no un error) — eso NO es `no_disponible`, es "todavía no facturaste nada" indistinguible a
 * propósito del lado del backend; `no_disponible` acá sólo cubre la ruta sin montar. */
export async function listarComprobantes(
  cuit: string,
  limite = 50,
  cursor?: string,
): Promise<ConDisponibilidad<{ comprobantes: Comprobante[]; cursor?: string }>> {
  const query = new URLSearchParams({ cuit, limite: String(limite) });
  if (cursor !== undefined) query.set('cursor', cursor);
  try {
    const raw = await apiClient.get<{ comprobantes: ComprobanteRaw[]; cursor?: unknown }>(
      `/afip/comprobantes?${query.toString()}`,
    );
    return {
      status: 'ok',
      comprobantes: raw.comprobantes.map(normalizarComprobante),
      ...(typeof raw.cursor === 'string' && raw.cursor !== '' ? { cursor: raw.cursor } : {}),
    };
  } catch (err) {
    if (esNoDisponible(err)) return { status: 'no_disponible' };
    throw err;
  }
}

/**
 * `GET /afip/comprobantes/{id}` — un comprobante por su id de FILA.
 *
 * Es la puerta que permite abrir una factura desde la lista de actividad: hasta el 2026-07-22 el
 * detalle sólo se abría pasando el objeto entero, así que **nada externo podía direccionar una
 * factura**. `no_encontrado` cubre el 404 semántico — no existe, **o es de otro tenant** (el backend
 * no confirma recursos ajenos y tiene test adversarial).
 */
/**
 * El comprobante de un detalle, venga **pelado** o envuelto.
 *
 * ✅ **MEDIDO el 2026-07-22 leyendo el handler** (`afip_web.py:275`, `return fila`): viene **PELADO**.
 * Yo exigía `{comprobante: …}` y por eso el detalle **no abría nunca**.
 *
 * 🔴 **Y lo que importa del bug es cómo se veía.** El `GET` daba `200`, el id viajaba bien, y la app
 * simplemente no mostraba nada — así que en el device se leyó como *«falta resaltar la fila»*: una
 * explicación razonable, que encaja con lo observado, y falsa. Es el mismo patrón que el `409` de
 * clientes: **un supuesto de forma que falla pareciendo una función a medio hacer**. Nada grita.
 *
 * Por eso acepta las dos formas: la regla del sistema —*un `GET` de ficha devuelve secciones*— vale
 * para `/clientes/{id}`, y acá el mismo verbo devuelve el recurso pelado. Mientras no haya una sola
 * regla, tolerar es más barato que acertar.
 */
function comprobanteDeLaRespuesta(raw: unknown): ComprobanteRaw | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const envuelto = (raw as { comprobante?: unknown }).comprobante;
  const candidato = (typeof envuelto === 'object' && envuelto !== null ? envuelto : raw) as ComprobanteRaw;
  // El control de que esto es un comprobante y no otra cosa (el HTML del SPA, un `{detail}`): sin
  // `tipo_cbte` no hay nada que pintar.
  return candidato.tipo_cbte != null ? candidato : null;
}

export async function obtenerComprobante(
  id: number,
): Promise<ConDisponibilidad<{ comprobante: Comprobante }> | { status: 'no_encontrado' }> {
  try {
    const raw = await apiClient.get<unknown>(`/afip/comprobantes/${id}`);
    const fila = comprobanteDeLaRespuesta(raw);
    if (fila == null) return { status: 'no_disponible' };
    return { status: 'ok', comprobante: normalizarComprobante(fila) };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return { status: 'no_encontrado' };
    if (esNoDisponible(err)) return { status: 'no_disponible' };
    throw err;
  }
}

/** `POST /afip/comprobantes/anular` — Bearer requerido. Arranca la nota de crédito que neutraliza la
 * factura (NO es un borrado — ver `AnulacionWorkflow`). 503 → `no_disponible`, mismo criterio que
 * `crearFactura`. */
export async function anularComprobante(
  params: AnularComprobanteRequest,
): Promise<ConDisponibilidad<{ ok: true; anulacionId: string }>> {
  const cuerpo = { cuit: params.cuit, tipo_cbte: params.tipoCbte, punto_venta: params.puntoVenta, nro: params.nro };
  try {
    const raw = await apiClient.post<{ ok: boolean; anulacion_id: string }>('/afip/comprobantes/anular', cuerpo);
    return { status: 'ok', ok: true, anulacionId: raw.anulacion_id };
  } catch (err) {
    if (esNoDisponible(err, true)) return { status: 'no_disponible' };
    throw err;
  }
}

/** `GET /afip/anulaciones/{id}` — Bearer requerido. Id dinámico: un 404 es "anulación no encontrada"
 * real (`afip_web.py::estado_anulacion`), sube como `ApiError` — mismo criterio que `estadoFactura`. */
export async function estadoAnulacion(anulacionId: string): Promise<EstadoAnulacion> {
  const raw = await apiClient.get<{
    paso: string;
    original: ComprobanteRaw | null;
    errores: Faltante[];
    resultado: ResultadoEmisionRaw | null;
    motivo: string | null;
    terminado: boolean;
    marcada?: boolean;
  }>(`/afip/anulaciones/${encodeURIComponent(anulacionId)}`);
  return {
    paso: raw.paso,
    original: raw.original ? normalizarComprobante(raw.original) : null,
    errores: raw.errores,
    resultado: raw.resultado ? normalizarResultadoEmision(raw.resultado) : null,
    motivo: raw.motivo,
    // `?? true` porque el campo es nuevo: una anulación anterior al cambio no lo trae, y en esas el
    // marcado sí había ocurrido (si fallaba, el workflow moría antes de contestar). Default `false`
    // pintaría de advertencia todas las anulaciones viejas.
    marcada: raw.marcada ?? true,
    // Sin `motivoCodigo`: el backend documentó `motivo_codigo` para `FacturaWorkflow.estado()`, NO
    // para la anulación (`2026-07-21_respuesta2_backend-a-frontend-afip.md` §4). Agregarlo acá "por
    // simetría" sería inventar un campo del contrato y dejar a la UI ramificando sobre `null`
    // permanente, que es peor que no tenerlo: parece que funciona.
    terminado: raw.terminado,
  };
}

/** `POST /afip/anulaciones/{id}/confirmar` — mismo gate HITL que facturar (`AnulacionWorkflow`:
 * "anular es tan irreversible como facturar") y el mismo contrato: **409 con `{motivo, motivo_codigo}`
 * si la confirmación no se tomó** (por ejemplo, si la validación ya dejó la anulación en `fallida`). */
export async function confirmarAnulacion(anulacionId: string): Promise<{ ok: true }> {
  return apiClient.post<{ ok: true }>(`/afip/anulaciones/${encodeURIComponent(anulacionId)}/confirmar`);
}

// ---------------------------------------------------------------------------
// Helpers que resuelven trampas del contrato — viven ACÁ, no en la UI (ver el plan de UI §3).
// ---------------------------------------------------------------------------

const BACKOFF_MS = [50, 100, 200, 400, 800];

function dormir(ms: number): Promise<void> {
  // `setTimeout(resolve, ms)` a secas no tipa contra la firma ambiental de `globals.d.ts`
  // (`(...args: unknown[]) => void`) — mismo ajuste que `api/mock.ts`.
  return new Promise((resolve) => setTimeout(() => resolve(), ms));
}

function tienePerfilAusente(estado: EstadoFacturaResp): boolean {
  return estado.faltantes.some((f) => f.codigo === 'perfil_ausente');
}

export interface EsperarEstadoEstableOpts {
  /** Tope total del backoff, en ms. Default 3000. */
  topeMs?: number;
  /** Sólo `esperarEcoDelSignal`: esperar a que se cumpla esto, en vez de a que el estado cambie. */
  hasta?: (estado: EstadoFacturaResp) => boolean;
}

export interface EsperarEstadoEstableResultado {
  estado: EstadoFacturaResp;
  /** `false` = se agotó el tope sin que `perfil_ausente` desapareciera — el caller muestra el error
   * REAL en vez de girar para siempre. Nunca se lanza una excepción por esto. */
  convergio: boolean;
}

/**
 * Repolea `estadoFactura` con backoff (50/100/200/400/800 ms, repite el último tramo si el tope no se
 * agotó) hasta que `faltantes` deje de traer `perfil_ausente` — el primer estado tras `crearFactura`
 * puede traerlo mientras el workflow todavía está cargando el contexto (`afip_web.py::estado_factura`,
 * "típicamente <1s"). Vive en el core porque es una propiedad del CONTRATO, no de una pantalla: la
 * próxima pantalla que cree facturas hereda el arreglo sin repetirlo.
 *
 * **Corte honesto:** si a los `topeMs` (default 3000) sigue con `perfil_ausente`, devuelve el último
 * estado leído con `convergio:false`. Nunca gira para siempre, nunca lanza por esto — un `estadoFactura`
 * que sí falla (red, 404 real) SÍ se propaga, porque esa es una falla distinta de "no convergió".
 */
export async function esperarEstadoEstable(
  facturaId: string,
  opts: EsperarEstadoEstableOpts = {},
): Promise<EsperarEstadoEstableResultado> {
  const { topeMs = 3000 } = opts;
  let transcurrido = 0;
  let intento = 0;
  const vigilar = vigilarSesion(); // la sesión de toda la espera es la del comienzo
  let estado = await estadoFactura(facturaId);

  while (tienePerfilAusente(estado) && transcurrido < topeMs) {
    const espera = BACKOFF_MS[Math.min(intento, BACKOFF_MS.length - 1)]!;
    await dormir(espera);
    vigilar();
    transcurrido += espera;
    intento += 1;
    estado = await estadoFactura(facturaId);
  }

  return { estado, convergio: !tienePerfilAusente(estado) };
}

/**
 * Firma de lo que un signal puede cambiar: el estado de la máquina, los ítems y el total. Se compara
 * esto y no sólo `estado` porque hay signals que NO mueven el estado — agregar un segundo ítem deja
 * `items_ok` igual pero cambia la lista. Sin mirar los ítems, esos casos esperarían el tope entero.
 *
 * SM-H1 — cubre todo lo editable. Con sólo `items.length` y `total`, cambiar un nombre o una descripción
 * no movía la firma: el eco agotaba su tope, y `FacturaWorkflow._token()` tampoco ve esos datos.
 */
export function firmaDeEstado(e: EstadoFacturaResp): string {
  return JSON.stringify([
    e.estado,
    e.items,
    e.total,
    e.faltantes.length,
    e.tokenConfirmacion,
    e.receptor,
    e.datosVenta,
    e.motivo,
    e.ambiente ?? null,
  ]);
}

export interface EcoDelSignalResultado {
  estado: EstadoFacturaResp;
  /** `false` = se agotó el tope sin que nada cambiara. El caller decide qué hacer; nunca se lanza. */
  cambio: boolean;
}

/**
 * Espera el ECO de un signal: repolea hasta que el estado deje de ser el que era antes de mandarlo.
 *
 * 🔴 **Por qué hace falta, y por qué no alcanza con leer una vez.** `POST /afip/facturas/{id}/…` no
 * ejecuta nada: manda un **signal** a Temporal y devuelve 200 al instante. El workflow lo procesa
 * después — típicamente en decenas de ms, a veces más. Leer el estado inmediatamente después del POST
 * es una carrera: si se pierde, se lee el estado ANTERIOR y, sin reintento, **la pantalla se queda
 * congelada sobre un backend que sí avanzó.**
 *
 * Cazado en device el 2026-07-21: el usuario cargaba los datos de venta, tocaba "Continuar", el
 * backend pasaba a `datos_venta_ok` (verificado por HTTP) y la pantalla seguía mostrando el paso 1.
 * Sin error, sin spinner: sólo un botón que parecía no hacer nada. Peor todavía, es INTERMITENTE —
 * cuando el signal se procesa rápido, funciona, y el bug parece no existir.
 *
 * Es la misma forma que `esperarEstadoEstable` (que espera otra cosa: que aparezca el perfil) y la
 * misma que el bug del PDF que llega después del CAE: **un dato que se completa en dos tiempos, leído
 * por alguien que asume uno solo.**
 *
 * **Corte honesto:** si a los `topeMs` (default 3000) nada cambió, devuelve el último estado leído
 * con `cambio:false`. Un signal puede legítimamente no cambiar nada, así que esto no es un error —
 * pero el caller se entera en vez de creer que sí pasó algo.
 */
export async function esperarEcoDelSignal(
  facturaId: string,
  estadoPrevio: EstadoFacturaResp | null,
  opts: EsperarEstadoEstableOpts = {},
): Promise<EcoDelSignalResultado> {
  const { topeMs = 3000, hasta } = opts;
  const firmaPrevia = estadoPrevio ? firmaDeEstado(estadoPrevio) : null;
  // Sin estado previo no hay con qué comparar: la primera lectura ES el resultado.
  const listo = hasta ?? ((e: EstadoFacturaResp) => firmaPrevia === null || firmaDeEstado(e) !== firmaPrevia);
  let transcurrido = 0;
  let intento = 0;
  const vigilar = vigilarSesion(); // la sesión de toda la espera es la del comienzo
  let estado = await estadoFactura(facturaId);

  while (!listo(estado) && transcurrido < topeMs) {
    const espera = BACKOFF_MS[Math.min(intento, BACKOFF_MS.length - 1)]!;
    await dormir(espera);
    vigilar();
    transcurrido += espera;
    intento += 1;
    estado = await estadoFactura(facturaId);
  }

  return { estado, cambio: listo(estado) };
}

export type PasoConAvisos = 'datos_venta' | 'items' | 'cliente';

/** Faltantes de quien todavía no cargó nada: no son un aviso. */
const AUN_SIN_CARGAR = ['datos_venta_ausentes', 'sin_items', 'receptor_ausente'];

function pasoDelCampo(campo: string): PasoConAvisos | 'perfil' {
  if (campo.startsWith('items')) return 'items';
  if (campo.startsWith('receptor')) return 'cliente';
  return campo.startsWith('fecha') || campo === 'condicion_venta' ? 'datos_venta' : 'perfil';
}

/**
 * Por qué no avanza un paso. Los `faltantes` van antes que `motivo`: el servidor no limpia `motivo` al
 * corregir, así que sólo vale si no hay avisos y su código es del paso.
 */
export function avisosDelPaso(estado: EstadoFacturaResp, paso: PasoConAvisos): string[] {
  const hay = estado.faltantes.filter((f) => !AUN_SIN_CARGAR.includes(f.codigo));
  let avisos = hay
    .filter((f) => pasoDelCampo(f.campo) === paso)
    .map((f) => {
      const item = /^items\[(\d+)\]/.exec(f.campo);
      return item ? `Ítem ${Number(item[1]) + 1}: ${f.mensaje}` : f.mensaje;
    });
  if (avisos.length === 0 && paso === 'cliente' && estado.estado === 'cliente_ok') {
    // El borrador lee el perfil una sola vez: completarlo no destraba éste.
    avisos = hay.filter((f) => pasoDelCampo(f.campo) === 'perfil').map((f) => f.mensaje);
    if (avisos.length > 0) avisos.push('Después de completarlo, empezá la factura de nuevo.');
  }
  const delPaso = { datos_venta: 'datos_venta_invalidos', items: null, cliente: 'cliente_invalido' }[paso];
  if (avisos.length === 0 && estado.motivo && estado.motivoCodigo === delPaso) return [estado.motivo];
  return [...new Set(avisos)];
}

/** Lo que muestra el formulario de un paso. `sinEco`: se mandó y no se vio ningún cambio. */
export function avisosDelFormulario(
  estado: EstadoFacturaResp,
  paso: PasoConAvisos,
  envio: { enviando: boolean; fallo: string | null; sinEco: boolean },
): string[] {
  if (envio.enviando) return [];
  if (envio.fallo !== null) return [envio.fallo];
  const avisos = avisosDelPaso(estado, paso);
  return avisos.length === 0 && envio.sinEco ? ['Todavía no vemos el cambio. Probá de nuevo.'] : avisos;
}

/**
 * Lo que falta para que el botón de un paso se encienda, o `null` si no falta nada. El botón se apaga con ESTO
 * mismo: si fueran dos cuentas, un día quedaría apagado sin decir por qué.
 */
export function textoDeLoQueFalta(campos: readonly (readonly [nombre: string, cargado: boolean])[]): string | null {
  const faltan = campos.filter(([, cargado]) => !cargado).map(([nombre]) => nombre);
  if (faltan.length === 0) return null;
  const ultimo = faltan.pop();
  return `Falta completar: ${faltan.length > 0 ? `${faltan.join(', ')} y ${ultimo}` : ultimo}.`;
}

/** `null` = cambió la sesión: no se dice nada. */
export function textoDeFalloAlGuardar(err: unknown): string | null {
  if (esSesionCambiada(err)) return null;
  if (esResultadoIncierto(err)) return 'No pudimos confirmar si se guardó. Probá de nuevo.';
  return (err instanceof ApiError && err.detail) || 'No pudimos guardar los datos. Probá de nuevo.';
}

/** ¿Lo mandado es lo que el borrador ya tenía? `null`, ausente y `''` valen lo mismo. */
export function mismosDatos(mandado: object, cargado: object | null | undefined): boolean {
  if (!cargado) return false;
  const previo = cargado as Record<string, unknown>;
  return Object.entries(mandado).every(([clave, valor]) => (valor ?? '') === (previo[clave] ?? ''));
}

/** El servidor guarda así lo que llega vacío (`receptor_desde_payload`): se compara con el mismo relleno. */
export function mismoReceptor(mandado: ReceptorInput, cargado: ReceptorInput | null | undefined): boolean {
  const relleno = (r: ReceptorInput): ReceptorInput => ({
    ...r,
    nroDoc: r.nroDoc || '0',
    nombre: r.nombre || 'Consumidor Final',
    domicilio: r.domicilio || '-',
  });
  return mismosDatos(relleno(mandado), cargado && relleno(cargado));
}

/** ¿Está este ítem, con estos valores? Los números se comparan por valor: el servidor puede reescribirlos. */
export function itemEnLaLista(estado: EstadoFacturaResp, item: NuevoItem): boolean {
  return estado.items.some(
    (i) =>
      i.clave === item.clave &&
      i.descripcion === item.descripcion &&
      Number(i.cantidad) === Number(item.cantidad) &&
      Number(i.precioUnitario) === Number(item.precioUnitario),
  );
}

/** La factura ya no admite cambios: el servidor descarta los que le lleguen. */
function facturaCerrada(estado: EstadoFacturaResp): boolean {
  return confirmacionTomada(estado) || estado.estado === 'cancelada';
}

/**
 * Espera a ver un cambio de ítems ya aceptado. `null`: entró, pero no se vio — nunca se afirma que se
 * guardó, porque el servidor contesta `ok` también cuando descarta la señal.
 */
async function verCambioDeItems(
  facturaId: string,
  previo: EstadoFacturaResp,
  seVe: (estado: EstadoFacturaResp) => boolean,
): Promise<EstadoFacturaResp | null> {
  try {
    const { estado, cambio } = await esperarEcoDelSignal(facturaId, previo, {
      hasta: (e) => seVe(e) || facturaCerrada(e),
    });
    return cambio ? estado : null;
  } catch (error) {
    if (esSesionCambiada(error)) throw error;
    return null;
  }
}

/** Agrega un ítem, o corrige el que tenga su `clave`. Lanza si el pedido falla; `null` si no se pudo ver. */
export async function guardarItem(
  facturaId: string,
  item: NuevoItem,
  previo: EstadoFacturaResp,
): Promise<EstadoFacturaResp | null> {
  await agregarItem(facturaId, item);
  const antes = firmaDeEstado(previo);
  return verCambioDeItems(
    facturaId,
    previo,
    // Un servidor anterior no devuelve claves: alcanza con que algo haya cambiado.
    (e) => itemEnLaLista(e, item) || (e.items.some((i) => i.clave === null) && firmaDeEstado(e) !== antes),
  );
}

/** Quita un ítem por su clave (por posición si no la tiene). Mismo contrato que `guardarItem`. */
export async function quitarItemYLeer(
  facturaId: string,
  item: ItemFactura,
  indice: number,
  previo: EstadoFacturaResp,
): Promise<EstadoFacturaResp | null> {
  const { clave } = item;
  if (clave === null) {
    await quitarItem(facturaId, indice);
    return verCambioDeItems(facturaId, previo, (e) => e.items.length < previo.items.length);
  }
  await quitarItemPorClave(facturaId, clave);
  return verCambioDeItems(facturaId, previo, (e) => !e.items.some((i) => i.clave === clave));
}

export interface ConfirmarResultado {
  emitida: boolean;
  /** No se sabe si la confirmación entró. Va siempre con `emitida: false` y con `motivo`. */
  enDuda?: true;
  /** No se mandó nada: la factura ya no es la que se mostraba. `estado` trae la de ahora. */
  cambio?: true;
  /** No se mandó nada: la pantalla no mostraba el ambiente en que iba a salir. `estado` lo trae. */
  otroAmbiente?: true;
  /** Presente cuando `emitida:false` — por qué no se pudo. */
  motivo?: string;
  /** El estado releído después del intento (o antes, si nunca se llegó a confirmar). */
  estado?: EstadoFacturaResp;
}

export const MOTIVO_CANCELADA = 'La factura se canceló y no se emitió.';
export const MOTIVO_EN_DUDA =
  'No sabemos si la factura salió. No la cargues de nuevo: seguimos mirando. ' +
  'Si volvés a tocar Emitir acá, no sale dos veces.';

/**
 * No queda nada por confirmar, haya salido o no. `rechazada` incluye la que nace así por falta de
 * certificado: tampoco se puede confirmar, y las pantallas ya muestran su motivo.
 */
export function confirmacionTomada(estado: EstadoFacturaResp): boolean {
  return ['emitiendo', 'emitida', 'entregada', 'rechazada'].includes(estado.estado);
}

/** Lectura posterior a confirmar: que falle no dice nada; que haya cambiado la sesión, sí. */
async function releerTrasConfirmar(facturaId: string): Promise<EstadoFacturaResp | undefined> {
  try {
    return await estadoFactura(facturaId);
  } catch (error) {
    if (esSesionCambiada(error)) throw error;
    return undefined;
  }
}

export const MOTIVO_OTRO_AMBIENTE = 'No se emitió nada. Mirá si es una factura real o de prueba y volvé a tocar.';

/** Qué pasa si se confirma. Uno solo para las cuatro pantallas. */
export function textoDeAmbiente(ambiente: AmbienteAfip | null | undefined): string {
  if (ambiente === 'prod') {
    return 'Producción: esto emite un comprobante fiscal REAL a tu nombre. Anularlo requiere una nota de crédito.';
  }
  return ambiente === 'dev'
    ? 'Homologación: es una factura de prueba, sin efecto fiscal.'
    : 'No pudimos confirmar si tu cuenta está en Homologación (prueba, sin efecto fiscal) o Producción (comprobante fiscal real). Revisá Ajustes antes de confirmar.';
}

export const MOTIVO_CAMBIO = 'Esta factura cambió. Revisala antes de emitirla.';

/** Lo que la persona tenía a la vista al tocar Emitir: el estado leído, o la propuesta del chat. */
export interface FacturaALaVista {
  items: readonly { descripcion: string; cantidad: string; precioUnitario: string }[];
  total: string;
  /** Sólo el estado leído los trae enteros; de la propuesta del chat se comparan nombre y documento. */
  receptor?: ReceptorInput | null;
  datosVenta?: EstadoFacturaResp['datosVenta'];
  cliente?: { razonSocial: string | null; cuit: string | null } | null;
  /** La factura repetida que ya se le mostró; con ella a la vista, tocar es «emitir otra igual». */
  repetida?: FacturaRepetida | null;
  /** El ambiente que decía la pantalla; `null` si decía que no se sabe. Sin el dato no se confirma: no dijo nada. */
  ambiente?: AmbienteAfip | null;
}

/** ¿El servidor frenó por una repetida que la persona todavía no vio? Se compara por `id`. */
export function repetidaSinVer(estado: EstadoFacturaResp, vista: FacturaALaVista): boolean {
  return (
    estado.estado === 'esperando_confirmacion' && estado.repetida != null && estado.repetida.id !== vista.repetida?.id
  );
}

/** La pregunta a mostrar mientras el borrador está frenado por repetida; `null` si no lo está. */
export function textoDeRepetida(estado: EstadoFacturaResp | null | undefined): string | null {
  if (estado?.estado !== 'esperando_confirmacion' || estado.repetida == null) return null;
  // Sólo con su código: otro `motivo` (un rechazo anterior) no es la pregunta.
  return estado.motivoCodigo === 'factura_repetida' && estado.motivo?.trim() ? estado.motivo : MOTIVO_REPETIDA;
}

/** ¿Un intento posterior a `antes` no salió? Distingue «volvió a esperar» de una lectura atrasada. */
export function noSalioDesde(estado: EstadoFacturaResp, antes: Pick<EstadoFacturaResp, 'intentosSinSalir'> | null): boolean {
  // Sin mirar en qué paso quedó: si entretanto venció una fecha, vuelve a pedir un dato y no a esperar.
  return (
    !confirmacionTomada(estado) && estado.estado !== 'cancelada' && (estado.intentosSinSalir ?? 0) > (antes?.intentosSinSalir ?? 0)
  );
}

/**
 * Quién puede anotar lo que lee del servidor. Una lectura sólo vale si se pidió después de la última que se
 * anotó, y mientras se confirma no lee nadie: la confirmación ya relee, y su respuesta es lo más nuevo.
 */
export function crearTurno() {
  let pedidas = 0;
  let anotada = 0;
  let confirmando = 0; // cuenta, y no sí o no: un segundo toque que no hace nada no puede dar por terminado el primero
  return {
    /** `null` si ahora no toca leer; si no, al llegar la respuesta dice si todavía vale. */
    leer(): (() => boolean) | null {
      if (confirmando > 0) return null;
      const mia = ++pedidas;
      return () => {
        if (mia <= anotada) return false;
        anotada = mia;
        return true;
      };
    },
    async confirmar<T>(mandar: () => Promise<T>): Promise<T> {
      anotada = pedidas;
      confirmando += 1;
      try {
        return await mandar();
      } finally {
        confirmando -= 1;
      }
    },
  };
}

/** ¿Se sabe que lo mandado con `antes` no salió? Volvió a esperar, o lo frenó una repetida que no se había visto. */
export function seSupoQueNoSalio(leida: EstadoFacturaResp, antes: EstadoFacturaResp | null): boolean {
  return noSalioDesde(leida, antes) || (antes != null && repetidaSinVer(leida, antes));
}

/** Confirmada y sin lectura posterior: lo que se mandó, ya tomado. */
function tomada(previo: EstadoFacturaResp): EstadoFacturaResp {
  return { ...previo, estado: 'emitiendo', tokenConfirmacion: null, repetida: null, avisoNoSalio: null };
}

function noSalio(estado: EstadoFacturaResp): ConfirmarResultado {
  return { emitida: false, motivo: estado.avisoNoSalio ?? undefined, estado };
}

function frenada(estado: EstadoFacturaResp): ConfirmarResultado {
  return { emitida: false, cambio: true, motivo: textoDeRepetida(estado)!, estado };
}

/** `0` es «sin identificar»: la propuesta del chat lo manda sin documento. */
const soloDigitos = (doc: string | null | undefined) => (doc ?? '').replace(/\D/g, '').replace(/^0+/, '');

/** ¿Se va a emitir lo mismo que se mostró? Los números se comparan por valor. */
function esLaMostrada(vista: FacturaALaVista, actual: EstadoFacturaResp): boolean {
  const mismosItems =
    vista.items.length === actual.items.length &&
    vista.items.every((v, i) => {
      const a = actual.items[i]!;
      return (
        v.descripcion.trim() === a.descripcion.trim() &&
        Number(v.cantidad) === Number(a.cantidad) &&
        Number(v.precioUnitario) === Number(a.precioUnitario)
      );
    });
  if (!mismosItems || Number(vista.total) !== Number(actual.total)) return false;
  if (vista.datosVenta === undefined) {
    const nombre = vista.cliente?.razonSocial?.trim();
    if (nombre && nombre !== actual.receptor?.nombre.trim()) return false;
    return soloDigitos(vista.cliente?.cuit) === soloDigitos(actual.receptor?.nroDoc);
  }
  return JSON.stringify([vista.receptor, vista.datosVenta]) === JSON.stringify([actual.receptor, actual.datosVenta]);
}

/**
 * Confirma con el `tokenConfirmacion` FRESCO (lo relee del estado, nunca uno que la UI tenía guardado)
 * y VERIFICA el resultado releyendo de nuevo.
 *
 * Cada falla dice lo que se sabe: si falla la primera lectura, lanza (no se mandó nada); después de
 * confirmar nunca se afirma que no salió sin haberlo leído (`enDuda`). Repetir la confirmación de la
 * misma factura no emite otra.
 *
 * Sólo se confirma lo que se mostró: si lo leído no es `vista` (un ítem que llegó tarde, un cambio desde
 * otro lado), no se manda nada y vuelve con `cambio` y el estado nuevo. El token solo no alcanza: es el
 * de lo recién leído y no mira las descripciones.
 *
 * Con la factura frenada por repetida el único token es `repetida.token`, que significa «sí, es otra
 * venta»: se manda sólo si `vista` tenía a la vista esa misma `repetida`.
 */
export async function confirmarConTokenFresco(facturaId: string, vista: FacturaALaVista): Promise<ConfirmarResultado> {
  const previo = await estadoFactura(facturaId);
  if (confirmacionTomada(previo)) return { emitida: true, estado: previo };
  if (repetidaSinVer(previo, vista)) return frenada(previo);
  const token = previo.repetida ? previo.repetida.token : previo.tokenConfirmacion;
  if (!token) return { emitida: false, motivo: 'la factura no está lista para emitir', estado: previo };
  if (vista.ambiente !== (previo.ambiente ?? null)) {
    return { emitida: false, otroAmbiente: true, motivo: MOTIVO_OTRO_AMBIENTE, estado: previo };
  }
  if (!esLaMostrada(vista, previo)) return { emitida: false, cambio: true, motivo: MOTIVO_CAMBIO, estado: previo };

  // Después se compara contra lo que se MANDÓ: si se editó y el servidor la vuelve a frenar con la
  // misma factura, es una pregunta nueva aunque `vista` la recordara.
  const mandada = { ...vista, repetida: previo.repetida };
  let aceptado: boolean | undefined;
  try {
    ({ aceptado } = await confirmarFactura(facturaId, token));
  } catch (error) {
    if (esSesionCambiada(error)) throw error;
    // 409: el backend dice por qué no la tomó. Corte, 408 o 5xx: no se sabe. El resto es un fallo real.
    const motivo = motivoDeRechazo(error);
    if (motivo === null && !esResultadoIncierto(error)) throw error;
    const estado = await releerTrasConfirmar(facturaId);
    if (estado && confirmacionTomada(estado)) return { emitida: true, estado }; // entró, acá o en otro lado
    if (estado && repetidaSinVer(estado, mandada)) return frenada(estado); // entró y el servidor la frenó
    if (estado && noSalioDesde(estado, previo)) return noSalio(estado);
    // Rechazada y sin poder mirar: la pudo haber tomado otro pedido. Se dice el motivo y se sigue mirando.
    if (motivo !== null) return { emitida: false, ...(estado ? {} : { enDuda: true as const }), motivo, estado: estado ?? previo };
    if (estado?.estado === 'cancelada') {
      return { emitida: false, motivo: estado.motivo?.trim() ? estado.motivo : MOTIVO_CANCELADA, estado };
    }
    return { emitida: false, enDuda: true, motivo: MOTIVO_EN_DUDA, estado: estado ?? previo };
  }

  const posterior = await releerTrasConfirmar(facturaId);
  if (!posterior) return { emitida: true, estado: tomada(previo) };

  if (repetidaSinVer(posterior, mandada)) return frenada(posterior);
  if (noSalioDesde(posterior, previo)) return noSalio(posterior);

  if (posterior.estado === 'esperando_confirmacion') {
    if (aceptado === true) return { emitida: true, estado: tomada(previo) }; // la lectura llegó atrasada
    // No-op silencioso del backend: el token ya no correspondía a los datos actuales.
    return {
      emitida: false,
      motivo: posterior.motivo ?? 'los datos cambiaron, revisá el resumen antes de confirmar',
      estado: posterior,
    };
  }

  return { emitida: true, estado: posterior };
}
