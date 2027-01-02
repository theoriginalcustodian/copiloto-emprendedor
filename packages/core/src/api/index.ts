/**
 * Barrel de la capa API compartida — lógica de transporte sin plataforma. Cada plataforma (web,
 * React Native) inyecta su `HttpPort`/`AlmacenTokens` vía `configurarApi` (ver `config.ts`) y decide
 * ella misma real-vs-mock (`apiReal`/`mockApi`) — el core NO decide eso acá.
 *
 * 🔴 **`sendConsultaAudio`/`sendNotaAudio`/`uploadDocumento`/`reconciliarAudio` NO se portaron.**
 * Vivían en `clinical.ts` en el proyecto de origen (endpoints clínicos: consulta diarizada, dictado
 * de nota clínica, ingesta documental, autorización de purga de audio) — el manifest de puertos
 * móviles los clasificó `descartar`. `CopilotApi` (`types.ts`) ya NO declara esos tres métodos.
 */
import { sendAudio } from './audio';
import { login, loginWithGoogleIdToken } from './auth';
import { sendChat } from './chat';
import { sendFoto } from './foto';
import { me } from './me';
import { mockApi } from './mock';
import { ensureOauthTenant } from './oauth';
import { getReply } from './reply';
import type { CopilotApi } from './types';
import { warm } from './warm';

export const apiReal: CopilotApi = {
  login,
  loginWithGoogleIdToken,
  ensureOauthTenant,
  me,
  sendChat,
  sendAudio,
  sendFoto,
  getReply,
  warm,
};

export { mockApi };

// Aviso de sesión muerta (CTA5): la app se suscribe y lleva al login con un mensaje en castellano,
// en vez de mostrar el `detail` crudo del backend en la pantalla donde el usuario estaba.
//
// `notificarSesionExpirada` se exporta —aunque «lo llama sólo el core»— por un motivo medido, no por
// comodidad: `copiloto-web` NO usa este cliente HTTP, usa una COPIA propia
// (`apps/copiloto-web/src/lib/api/client.ts`). Esa duplicación es la que hizo que el fix de CTA7
// necesitara tres PR en vez de uno. Mientras exista, el gemelo tiene que poder avisar sobre el MISMO
// registro de suscriptores — si no, la web tendría su propio `Set` y el aviso del core no le llegaría
// nunca. Un solo registro es lo que evita que las dos plataformas diverjan.
export {
  alExpirarSesion,
  notificarSesionExpirada,
  marcarSesionViva,
  MENSAJE_SESION_EXPIRADA,
} from './sesion';

// Inyección de plataforma (HttpPort/AlmacenTokens) — ver `config.ts`.
export { configurarApi, config } from './config';
export type { ConfigApi } from './config';

// Puertos — los tipos que cada plataforma implementa.
export type { ArchivoSubida, HttpPort, PeticionHttp, RespuestaHttp } from './http';
export { TIMEOUT_HTTP_MS } from './http';
export type { AlmacenTokens } from './tokens';

// Errores.
// ⚠️ `DuplicadoProbableError`, `GeneroInvalidoError` y `MotivoDuplicado` se exportaban acá y se
// BORRARON el 2026-07-22: eran de la app clínica y describían un `409` de `POST /clientes` con otro
// significado que el de este producto. Ver el epitafio en `errors.ts`.
export { ApiError, ForbiddenError, UnauthorizedError, codigoDeConflicto, mensajeDeConflicto, esDiferido, esResultadoIncierto, esSesionCambiada } from './errors';
export * from './anulacionFallo';
export * from './facturaFallo';
export * from './paginas';
// Todo `409` del backend trae `codigo` desde el 2026-07-22 (`errores_web.CODIGOS`). Es lo que permite
// reconocer cada caso por algo que TRAE, en vez de por lo que le falta — ver el docstring allá.
export type { CodigoConflicto } from './errors';

// Contratos de request/response.
export * from './types';

// `/catalog` + `/composio/connect` — las integraciones y su vinculación. El catálogo lo decide el
// BACKEND (policy real de toolkits), no una lista en el cliente: ver el docstring de `catalogo.ts`.
export { cambiarContrasena, cambiarEmail, MINIMO_CONTRASENA, registrarCuenta } from './auth';
export type { ResultadoAlta, ResultadoCambioCredencial } from './auth';
export {
  completarOnboarding,
  debeMostrarOnboarding,
  faltantesDelPerfilMinimo,
  perfilMinimoCompleto,
  CAMPOS_PERFIL_MINIMO,
  CAMPO_PERFIL_MINIMO_BACKEND,
  permisosCompletos,
  PEDIDO_DETALLE_POR_COBRAR,
  permisosDelHilo,
  primerInsight,
  textoDelInsight,
  type PermisoDelHilo,
  type CampoPerfilMinimo,
  type ResultadoCompletarOnboarding,
  type PermisoOnboarding,
  type PrimerInsight,
} from './onboarding';
export {
  completarMercadoPago,
  desconectarServicio,
  estadoDeServicio,
  hayConexionCaida,
  KEY_GOOGLE_CALENDAR,
  listarCatalogo,
  pedirLinkDeVinculacion,
  textoDeVueltaMercadoPago,
  verbosDeAcciones,
} from './catalogo';
export type { EstadoConexion, EstadoVueltaMercadoPago, ServicioCatalogo } from './catalogo';

// `/perfil-negocio` — qué vende el emprendedor y cómo quiere que le hable el copiloto. `perfil: null`
// NO es un error: es el estado normal del primer día. Ver el docstring de `perfilNegocio.ts`.
export {
  avisoDeQueVende,
  errorDeEmail,
  errorDeTelefono,
  guardarPerfilNegocio,
  leerEjemploDeTono,
  leerPerfilNegocio,
  LIMITE_CAMPO_CORTO,
  LIMITE_QUE_VENDE,
} from './perfilNegocio';
export type {
  AQuienVende,
  FormalidadCopiloto,
  GuardarPerfilNegocioRequest,
  LargoRespuesta,
  ModoCeremonia,
  PerfilNegocio,
  ResultadoGuardarPerfil,
  ResultadoPerfilNegocio,
} from './perfilNegocio';

// `/presupuestos` — alta, listado, detalle y el atajo a facturar. Los montos viajan como STRING
// (plata: el float pierde precisión) y el `total` lo calcula el backend. Ver `presupuestos.ts`.
export {
  cambiarEstadoPresupuesto,
  crearPresupuesto,
  facturarPresupuesto,
  LIMITE_LISTADO_PRESUPUESTOS,
  listadoLlegoAlTope,
  listadoTruncado,
  listarPresupuestos,
  mailtoMandarFactura,
  mailtoMandarPresupuesto,
  obtenerPresupuesto,
  asuntoPresupuesto,
  textoPresupuesto,
} from './presupuestos';
export type {
  CrearPresupuestoRequest,
  EstadoPresupuesto,
  ItemPresupuesto,
  ListarPresupuestosParams,
  NuevoItemPresupuesto,
  Presupuesto,
  ReceptorPresupuesto,
  ResultadoFacturar,
  SugerenciasPresupuesto,
} from './presupuestos';

// `/gastos` — lo que sale: alta, listado, detalle y el resumen del mes. Mismo criterio de plata que
// presupuestos (STRING, nunca `Number`) y **la fecha la pone el backend en hora de Argentina**: ver
// el docstring de `gastos.ts` por qué omitir `fecha` importa.
export {
  borrarGasto,
  cambiosDeGasto,
  CATEGORIAS_GASTO,
  corregirGasto,
  crearGasto,
  preguntaGastoParecido,
  destinoDeImputacion,
  rotuloDeImputacion,
  esCategoriaValida,
  ETIQUETA_CATEGORIA,
  ETIQUETA_ORIGEN_GASTO,
  imputarGasto,
  listarGastos,
  obtenerGasto,
  obtenerResumenGastos,
} from './gastos';
export type {
  CambiosGasto,
  CategoriaGasto,
  CategoriaResumen,
  CrearGastoRequest,
  Gasto,
  ImputacionGasto,
  ListarGastosParams,
  OrigenGasto,
  ResumenGastos,
} from './gastos';

// `trabajos` — el TRABAJO (`presupuesto → comprobante → cobro`) como sujeto del cliente. No hay
// `GET /trabajos`: `listarTrabajosImputables` compone las dos fuentes que existen, y su docstring
// dice qué NO puede ofrecer. Lo usa la imputación del gasto en los dos fronts.
export { aceptarLegal } from './me';
export type { AceptarLegalResultado } from './me';
export { etiquetaDeDestino, listarTrabajosImputables, mismoTrabajo } from './trabajos';
export type { DestinoTrabajo, TrabajoImputable } from './trabajos';

// `/contabilidad/resumen` — caja y facturación, dos preguntas separadas (§2 del contrato). El endpoint
// existe y está verificado vivo (SM-N39, 2026-11-03): ver el docstring de `contabilidad.ts` — el único marcador vigente ahí es el `tope` (null hasta cargar la escala, SM-N36).
export { obtenerResumenContabilidad } from './contabilidad';
export type {
  CajaMesAnterior,
  CategoriaResumenContabilidad,
  ClienteRanking,
  ResumenCaja,
  ResumenContabilidad,
  ResumenFacturado,
  ResumenGastosContabilidad,
  ProyeccionTope,
  TopeMonotributo,
} from './contabilidad';

// `/clientes` — la cartera, DERIVADA de lo ya emitido. ⚠️ Archivo NUEVO: el anterior (cliente HTTP
// de la app clínica, apuntando a un backend que nunca existió acá) se borró en `8761d54`.
// `crearCliente`/`editarCliente` (hito 7) ya están MEDIDOS contra el vivo: el hito 3 se desplegó el
// 2026-07-22 (sonda propia: `POST /clientes` → 401 con token ausente, y una ruta inexistente → 405).
// La respuesta viene PELADA y el 409 trae la FICHA ENTERA del dueño bajo `cliente` — no un id, que
// era lo que yo había supuesto leyendo §3.4. Ver el detalle en `clientes.ts`.
export {
  listarClientes,
  obtenerCliente,
  crearCliente,
  editarCliente,
  cambiosDeCliente,
  estadoFacturacionCliente,
  facturacionDeCliente,
  subtituloDeCliente,
  textoComprobantes,
  textoMontoCliente,
  deudaDeCliente,
  textoDeuda,
  archivarCliente,
  importeDeOperacion,
  enlaceTelefono,
  enlaceMail,
  sufijoArchivado,
  cargarMasHistorial,
} from './clientes';
export type {
  Cliente,
  CursoresHistorial,
  DatosCliente,
  DeudaCliente,
  DuplicadoCliente,
  FacturacionCliente,
  FichaCliente,
  ListarClientesParams,
  MotivoDuplicadoCliente,
  OpcionesGuardarCliente,
  OperacionCliente,
  OrigenCliente,
  PaginaHistorial,
  ResultadoGuardarCliente,
  SeccionHistorial,
} from './clientes';

// `/actividad` — lo que el emprendedor HIZO, cruzando las tablas de negocio (facturas, presupuestos,
// gastos, clientes). ⚠️ Reescrito el 2026-07-22: el anterior modelaba "entradas firmadas" del proyecto
// clínico. `signo`/`titulo`/`detalle` los arma el backend — la app no compone texto de negocio ni
// deduce el color del tipo. El cursor es un token OPACO: se manda tal cual vía `URLSearchParams`.
export { listarActividad } from './actividad';
export type { ActividadItem, ActividadResult, ListarActividadParams, SignoActividad } from './actividad';

// Transporte de bajo nivel — necesario para que el adaptador de plataforma pueda montar su propio
// wrapper de tests de integración (para que sus tests sigan mockeando `fetch` directo, no el puerto).
export { apiClient, postMultipart } from './client';

// `/afip/*` — facturación AFIP/ARCA (F5 perfil fiscal + alta ARCA, F6 emisión/comprobantes). Mismo
// criterio que `/actividad`: superficie aparte, sin equivalente en `CopilotApi`/`mockApi`. Ver el
// docstring de `afip.ts` para por qué `no_disponible` sólo cubre las rutas SIN segmento dinámico.
export {
  agregarItem,
  anularComprobante,
  cambiarAmbiente,
  CATEGORIAS_MONOTRIBUTO,
  CONDICIONES_IVA_NO_DISPONIBLES,
  leerMotivoNoPuedeFacturar,
  TEXTO_CONDICION_IVA_NO_DISPONIBLE,
  TEXTO_FACTURACION_CONDICION_NO_SOPORTADA,
  TEXTO_FACTURACION_MOTIVO_DESCONOCIDO,
  cancelarFactura,
  conectarArca,
  comprobarArca,
  confirmacionTomada,
  confirmarAnulacion,
  confirmarConTokenFresco,
  crearTurno,
  MOTIVO_CANCELADA,
  MOTIVO_CAMBIO,
  MOTIVO_EN_DUDA,
  MOTIVO_REPETIDA,
  ETIQUETA_EMITIR_OTRA,
  ETIQUETA_ERA_LA_MISMA,
  AVISO_ERA_LA_MISMA,
  repetidaSinVer,
  noSalioDesde,
  seSupoQueNoSalio,
  ETIQUETA_REINTENTAR,
  ETIQUETA_REINTENTAR_REAL,
  MOTIVO_OTRO_AMBIENTE,
  textoDeAmbiente,
  textoDeRepetida,
  confirmarFactura,
  crearFactura,
  estadoAfip,
  estadoAnulacion,
  estadoFactura,
  ErrorValidacionFiscal,
  esperarEcoDelSignal,
  guardarItem,
  itemEnLaLista,
  firmaDeEstado,
  esperarEstadoEstable,
  guardarAjustesAfip,
  guardarPerfil,
  leerPerfil,
  listarComprobantes,
  obtenerComprobante,
  quitarItem,
  quitarItemPorClave,
  quitarItemYLeer,
  setCliente,
  setDatosVenta,
  SinCertificadoError,
  facturasPendientes,
  filasDePendientes,
  sinLasTerminadas,
  textoDePlazo,
  textoDeSalirSinEmitir,
  textoDeSinLeer,
  TITULO_PENDIENTES,
  TITULO_SALIR_SIN_EMITIR,
  TEXTO_PENDIENTES_SIN_LECTURA,
  ETIQUETA_VOLVER_A_LEER,
  TEXTO_HAY_MAS_PENDIENTES,
  ETIQUETA_VOLVER_A_LA_LISTA,
  ETIQUETA_SEGUIR_ACA,
  TEXTO_VOLVER_CON_PASO_ABIERTO,
  TEXTO_FACTURA_YA_NO_ESTA,
  TEXTO_FACTURA_VENCIDA,
} from './afip';
export type {
  AccionOnboarding,
  AmbienteAfip,
  AnularComprobanteRequest,
  ArchivoDrive,
  Comprobante,
  ConDisponibilidad,
  ConectarArcaRequest,
  ConectarArcaResponse,
  CondicionIvaEmisor,
  MotivoNoPuedeFacturar,
  ConfirmarResultado,
  FacturaRepetida,
  FacturaPendiente,
  FacturasPendientes,
  FilaPendiente,
  SituacionPendiente,
  DatosVentaInput,
  EcoDelSignalResultado,
  EsperarEstadoEstableOpts,
  EsperarEstadoEstableResultado,
  EstadoAfip,
  EstadoAnulacion,
  EstadoComprobante,
  EstadoFactura,
  EstadoFacturaResp,
  Faltante,
  GuardarPerfilRequest,
  ItemFactura,
  CausaFalloOnboarding,
  MotivoCodigo,
  NuevoItem,
  OnboardingProgreso,
  PasoAnulacion,
  PasoOnboarding,
  PerfilFiscal,
  ReceptorInput,
  ResultadoEmision,
} from './afip';
export { avisosDelFormulario, avisosDelPaso, mismoReceptor, mismosDatos, textoDeFalloAlGuardar, textoDeLoQueFalta } from './afip';

/**
 * Cobros de comprobantes (hito 3 del sprint de Inteligencia de Negocio) — lo que permite responder
 * *«¿quién me debe?»*. Forma declarada por backend ANTES de implementar; al exportarse, los endpoints
 * todavía no estaban vivos y el cliente degrada a `no_disponible`.
 */
export { registrarCobro, borrarCobro, listarCobros, listarImpagos } from './cobros';
/**
 * `/ingresos` — TODO lo que entró (facturas cobradas, MercadoPago, y lo dictado), distinguible por
 * `origen`. ⚠️ Se llamaba `POST /cobros` y **no hay alias**. Lo único obligatorio es el monto: la app
 * no puede exigir más. El 409 de duplicado es una PREGUNTA con su candidato, no un error.
 */
export {
  borrarIngreso,
  completarIngreso,
  listarIngresos,
  obtenerResumenIngresos,
  registrarIngreso,
} from './ingresos';
export type {
  FaltanteIngreso,
  Ingreso,
  OrigenIngreso,
  RegistrarIngresoRequest,
  ResultadoIngreso,
  ResumenIngresos,
} from './ingresos';
/**
 * `/mi-dia/*` — el tablero del detector proactivo (hito 7): 3 solapas (para_hoy/haciendo/hecha, forma
 * CONFIRMADA por backend PR#96) pobladas por las reglas determinísticas del contrato, más las 3
 * mutaciones manuales (crear/cambiar estado/borrar). **[CONNECT]** — endpoint todavía no vivo (PR#96
 * con CI corriendo); degrada a `no_disponible`. Ver el docstring.
 */
export {
  IDS_SOLAPA,
  borrarTarjetaMiDia,
  cambiarEstadoTarjetaMiDia,
  crearTarjetaMiDia,
  horaDeEvento,
  instanteDeEvento,
  leerCalendario,
  leerTablero,
} from './miDia';
export type {
  CalendarioMiDia,
  DestinoTarjeta,
  EventoCalendario,
  IdSolapa,
  PresentacionTarjeta,
  SolapaMiDia,
  TableroMiDia,
  TarjetaMiDia,
  TipoDestino,
} from './miDia';
/** SM-P19 B: el chat principal publica su `session_id`; los 6 guardados lo mandan para que el turno aparezca. */
export { alGuardarActividad, conSessionIdActividad, fijarSessionIdActividad } from './actividadAlHilo';
/**
 * `GET /mi-dia/calendario?desde&hasta` (BL-J13, K-13) — agenda de varios días: 4 grupos fijos, rango
 * armado por el cliente (<= 14 días). «Nuevo evento» va por el chat (`dejarPendiente`), sin endpoint.
 */
export {
  DIAS_AGENDA_DEFAULT,
  DIAS_MAX_AGENDA,
  ORDEN_GRUPOS_AGENDA,
  TEXTO_NUEVO_EVENTO,
  franjaDeEvento,
  leerAgenda,
  leerVencimientos,
  plazoVencimiento,
  posicionLineaAhora,
  rangoAgenda,
} from './agenda';
export type {
  AgendaMiDia,
  EventoAgenda,
  GrupoAgenda,
  IdGrupoAgenda,
  RangoAgenda,
  TipoVencimiento,
  Vencimiento,
} from './agenda';
/**
 * `/inteligencia/portada` — el resumen del negocio (caja, mes, serie, mejores clientes, por cobrar).
 * **[CONNECT]** — construido contra el contrato §3.1, el endpoint todavía NO está publicado; degrada a
 * `no_disponible` hasta el connect. Plata como string, `ausente ≠ cero`. Ver el docstring.
 */
export {
  leerPortada,
  leerGraficoFacturacion,
  leerGraficoEntroVsSalio,
  leerGraficoCategorias,
  leerGraficoMargenTrabajo,
  imputacionDeTrabajos,
  margenPonderado,
  type MargenPonderado,
} from './inteligencia';
export type {
  CajaPortada,
  MejorCliente,
  MesPortada,
  Portada,
  PorCobrarPortada,
  PuntoSerie,
  PuntoFacturacion,
  FilaFacturacionMes,
  ResultadoGraficoFacturacion,
  PuntoEntroVsSalio,
  OrigenEntroVsSalio,
  FilaEntro,
  FilaSalio,
  ResultadoGraficoEntroVsSalio,
  PuntoCategoria,
  FilaCategoria,
  ResultadoGraficoCategorias,
  EslabonTrabajo,
  TrabajoConMargen,
  TrabajoSinIngreso,
  DetalleMargenTrabajo,
  ResultadoGraficoMargenTrabajo,
  ImputacionDeTrabajos,
} from './inteligencia';
/**
 * `/capacidades` — lo que el copiloto sabe hacer HOY, para la pantalla de «cómo hablarle». Es una
 * **proyección** de las tools vivas: una capacidad se publica sólo si su tool existe, así que la poda
 * y el alta de tools actualizan la guía solas. **Sin lista de respaldo** — ver el docstring.
 */
export { agruparCapacidadesPorRotulo, leerCapacidades } from './capacidades';
export type { CapacidadAgrupada, CapacidadCopiloto, FechasQueEntiende, GuiaCapacidades } from './capacidades';
/**
 * `/conceptos` — el catálogo de lo que el emprendedor VENDE. ⚠️ No confundir con `catalogo.ts`, que
 * es el catálogo de *integraciones* de Composio: dos cosas distintas con el mismo nombre en
 * castellano. **Borrar es desactivar** (`desactivarConcepto`), y reactivar es
 * `editarConcepto(id, {activo:true})`. Ruta verificada desplegada por HTTP el 2026-07-22.
 */
export {
  cambiosDeConcepto,
  crearConcepto,
  desactivarConcepto,
  editarConcepto,
  listarConceptos,
} from './conceptos';
export type { Concepto, DatosConcepto, ResultadoGuardarConcepto } from './conceptos';
export type {
  Cobro,
  ComprobanteImpago,
  EstadoCobro,
  EstadoDeCobro,
  RegistrarCobroRequest,
  ResultadoCobro,
} from './cobros';

/** `/feedback` — BETA-1a, feedback in-app (voz + texto). Ver el docstring de `feedback.ts`. */
export { enviarFeedback, enviarFeedbackAudio, listarFeedbackPropio } from './feedback';
export type { FeedbackPropio } from './feedback';

/** `/soporte/chat` — SOP5, ruta dedicada del agente de soporte. Ver el docstring de `soporte.ts`
 * sobre por qué NO se une a `CopilotApi`/`apiReal`: es una acción de otro dominio, no del chat de
 * negocio, mismo criterio que separó `enviarFeedback` de esa interfaz. */
export { sendSoporteAudio, sendSoporteChat } from './soporte';
export type { FuncionSoporte, SoporteAudioResponse, SoporteChatRequest, SoporteChatResponse } from './soporte';

/** `GET /soporte/tickets/{id}` — S6-11, el hilo de un ticket propio del lado del usuario. Ver el
 * docstring de `soporteTicket.ts`. (SM-N39, 2026-11-03: ese módulo ya no lleva marcador; `GET /soporte/tickets` existe en `web.py:1059`.) */
export { adjuntarFotoATicket, listarMisTickets, obtenerMiTicket } from './soporteTicket';
export type {
  AdjuntarResult,
  AdjuntoGuardado,
  EstadoTicketPropio,
  MensajeTicketPropio,
  MiTicketResult,
  MisTicketsOk,
  MisTicketsResult,
  TicketPropio,
} from './soporteTicket';

/** `POST /transcribir` — BL-J7/K-10, transcribe SIN despachar al agente. Ver el docstring de
 * `transcribir.ts` para la diferencia con `sendAudio` (`/chat/audio`, sí dispara un workflow). */
export { avisoErrorTranscripcion, transcribir } from './transcribir';
export type { ContextoTranscripcion, TranscribirResponse } from './transcribir';

/** `POST /gastos/leer-foto` — BL-J7 3er ítem del DoD, foto del ticket SIN chat. Ver el docstring de
 * `leerFotoGasto.ts` para la diferencia con `/chat/foto` (ese sí abre sesión y escribe al hilo). */
export { avisoErrorLecturaFoto, leerFotoGasto } from './leerFotoGasto';
export type { LeerFotoGastoResponse } from './leerFotoGasto';

/** `/cuenta/*` — exportar los datos propios y borrar la cuenta (SEC-D8, E1.9). */
export {
  borrarCuenta,
  CONFIRMACION_BORRAR_CUENTA,
  exportarCuenta,
  motivoFalloBorrado,
  NOMBRE_ARCHIVO_DATOS,
  TEXTOS_MIS_DATOS,
} from './cuenta';
export type { DatosDeCuenta, MotivoFalloBorrado } from './cuenta';
