import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';

import {
  anularComprobante,
  confirmarAnulacion,
  estadoAnulacion,
  formatearFechaCorta,
  formatearImporte,
  listarComprobantes,
  listarImpagos,
  type Comprobante,
  ApiError,
  TEXTO_ANULACION_NO_DISPONIBLE,
  TEXTO_CONSULTA_ANULACION_FALLO,
  textoDeFalloAlConfirmar,
  textoDeFalloDeAnulacion,
  vistaDeAnulacion,
  type EstadoAnulacion,
} from '@copiloto/core';

import { Button, Skeleton, Surface } from '../../design-system';
import { CargarMas } from '../paginas/CargarMas';
import { usePaginas } from '../paginas/usePaginas';
import { tituloComprobante } from './etiquetasComprobante';

const INTERVALO_POLL_ANULACION_MS = 1500;

type EstadoLista = 'cargando' | 'ok' | 'error' | 'no_disponible';

/** Un comprobante `estado==='emitida'` puede anularse; los demás (`anulada`/`nota_credito`) no vuelven
 *  a ofrecer la acción -- ya son el resultado de una anulación o la anulan a otro. */
function esAnulable(c: Comprobante): boolean {
  return c.estado === 'emitida';
}

function claveDe(c: Comprobante): string {
  return `${c.tipoCbte}-${c.puntoVenta}-${c.nro}`;
}

/**
 * Id de la anulacion de un comprobante, derivado en la UI. Es la MISMA formula con la que el backend
 * nombra el workflow (`apps/copiloto/web.py:447`): dos «anular» sobre la misma factura caen en la MISMA
 * anulacion (`USE_EXISTING`, `:452`). Derivarlo evita guardar en el navegador una verdad que el backend
 * ya contesta en `GET /afip/anulaciones/{id}`.
 */
function anulacionIdDe(cuit: string, c: Comprobante): string {
  return `${cuit}-${c.tipoCbte}-${c.puntoVenta}-${c.nro}`;
}

/**
 * "Impaga · N días" (CLAUDE.md §5, mockup `.estado.pend`) -- SÓLO si el comprobante reclama algo.
 * `null` si el backend no trajo `dias` para esta fila: "0 días" fabricado sería peor que omitirlo
 * (mismo criterio que `antiguedad()` en `SeccionMeDeben`).
 */
function chipImpaga(dias: number | null): string {
  if (dias == null) return 'Impaga';
  return `Impaga · ${dias} ${dias === 1 ? 'día' : 'días'}`;
}

/** Ícono de fila (mockup: `.fact .tile`, un genérico de comprobante -- no hay ícono por categoría
 *  como en Gastos). Path de Phosphor "file-text", calcado del mockup fuente. */
function IconoComprobante() {
  return (
    <svg width="18" height="18" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
      <path d="M213.66,82.34l-56-56A8,8,0,0,0,152,24H56A16,16,0,0,0,40,40V216a16,16,0,0,0,16,16H200a16,16,0,0,0,16-16V88A8,8,0,0,0,213.66,82.34ZM160,51.31,188.69,80H160ZM200,216H56V40h88V88a8,8,0,0,0,8,8h48V216Zm-32-80a8,8,0,0,1-8,8H96a8,8,0,0,1,0-16h64A8,8,0,0,1,168,136Zm0,32a8,8,0,0,1-8,8H96a8,8,0,0,1,0-16h64A8,8,0,0,1,168,168Z" />
    </svg>
  );
}

/**
 * "Mis comprobantes" — port de `apps/mobile/src/modules/facturacion/SeccionMisComprobantes.tsx`.
 * Lista + anulación con su propia máquina de estados, independiente de la del wizard de emisión
 * (`maquinaEstado.ts`): es un recurso distinto (`AnulacionWorkflow`, no `FacturaWorkflow`), así que
 * vive en su propio componente.
 *
 * 🔴 **La confirmación de anular NOMBRA lo que realmente pasa** — anular emite una nota de crédito, no
 * borra. Decir sólo "¿anular?" dejaría creer que el comprobante desaparece, y un comprobante fiscal
 * emitido NUNCA desaparece — se neutraliza con otro.
 */
export interface SeccionMisComprobantesProps {
  cuit: string;
  onVerDetalle: (comprobante: Comprobante) => void;
  /** Una factura quedó anulada, o se cerró el panel: lo que se debe y lo facturado pueden haber cambiado, y esas
   *  cifras las dibuja la PANTALLA. Si se cierra antes de que el servidor termine, nadie avisa después. */
  onAnulacion?: () => void;
  testID?: string;
}

/** Lo que la PANTALLA puede pedirle a esta sección. */
export interface SeccionMisComprobantesHandle {
  /** Relee la lista contra el backend. Resuelve cuando la respuesta llegó (o falló). */
  recargar: () => Promise<void>;
}

export const SeccionMisComprobantes = forwardRef<SeccionMisComprobantesHandle, SeccionMisComprobantesProps>(
function SeccionMisComprobantes({ cuit, onVerDetalle, onAnulacion, testID = 'facturacion-mis-comprobantes' }, ref) {
  const [estadoLista, setEstadoLista] = useState<EstadoLista>('cargando');
  const [comprobantes, setComprobantes] = useState<Comprobante[]>([]);
  // La relectura falló con una lista en pantalla: la lista se queda y se avisa que puede estar vieja.
  const [falloRecarga, setFalloRecarga] = useState(false);
  const hayLista = useRef(false);
  // `id` -> días de antigüedad de la deuda (CLAUDE.md §5, chip "Impaga · N días"). Viene de
  // `listarImpagos()`, un endpoint DISTINTO de `listarComprobantes` (ver docstring de
  // `cobros.ts::ComprobanteImpago`) -- se cruza acá por `id` de fila, no se inventa un campo nuevo.
  // Un id ausente del mapa significa "no está impago" (cobrada, o el endpoint no está disponible).
  const [diasImpagoPorId, setDiasImpagoPorId] = useState<Map<number, number | null>>(new Map());
  // La factura del panel abierto y el número de ese panel van juntos: un botón lee las dos cosas del mismo
  // dibujo, así que no puede mezclar la factura de un panel con el número de otro.
  const [panel, setPanel] = useState<{ comprobante: Comprobante; pedido: number } | null>(null);
  const [anulacionId, setAnulacionId] = useState<string | null>(null);
  const [estadoAnulacionActual, setEstadoAnulacionActual] = useState<EstadoAnulacion | null>(null);
  const [enviandoAnulacion, setEnviandoAnulacion] = useState(false);
  // La consulta previa («¿ya hay una anulación de esta factura?»). `null` = ya contestó.
  const [consultaPrevia, setConsultaPrevia] = useState<'consultando' | 'fallo' | null>(null);
  // SM-D7: por qué falló anular / confirmar la nota de crédito (`null` = sin fallo que mostrar).
  const [errorAnulacion, setErrorAnulacion] = useState<string | null>(null);
  // Sube en cada intento de polling que hay que REARRANCAR sin que `anulacionId` haya cambiado (el
  // caso de `confirmarNotaCredito`: la anulación sigue siendo la misma, pero el poll ya se había
  // detenido al llegar a `esperando_confirmacion` y necesita retomar hasta el próximo terminal).
  const [pollTick, setPollTick] = useState(0);
  const vivo = useRef(true);
  // Número del panel abierto: sube al abrir y al cerrar. Toda respuesta que vuelve con otro número es de un
  // panel que ya no está en pantalla y no toca ningún estado.
  const pedidoRef = useRef(0);
  // El comprobante del panel abierto, para leerlo desde una carga que arrancó antes de abrirlo.
  const objetivoRef = useRef<Comprobante | null>(null);
  useEffect(() => {
    vivo.current = true;
    return () => { vivo.current = false; };
  }, []);

  const { cortar, empezar, cargarMas, hayMas, cargando, error } = usePaginas<Comprobante>({
    pedir: async (cursor) => {
      const res = await listarComprobantes(cuit, 50, cursor);
      return res.status === 'ok' ? { status: 'ok', filas: res.comprobantes, cursor: res.cursor } : res;
    },
    alSumar: (filas) => setComprobantes((prev) => [...prev, ...filas]),
    alCursorRoto: () => void cargar(true),
  });

  /**
   * `silencioso` = no pasar por `cargando`. Una RE-carga (el tirón, o el refresco de después de
   * emitir) ocurre sobre una lista que el usuario está mirando: mandarla al spinner la haría
   * desaparecer y volver, un parpadeo que sugiere que algo se perdió. La carga inicial sí lo pasa,
   * porque ahí no hay nada que preservar.
   */
  const cargar = useCallback((silencioso = false): Promise<void> => {
    if (!silencioso) {
      hayLista.current = false;
      setFalloRecarga(false);
      setEstadoLista('cargando');
    }
    const vigente = cortar();
    // `listarImpagos()` en paralelo, NO en cascada -- son dos preguntas independientes al backend
    // y una no debería esperar a la otra. Si falla o `no_disponible`, el mapa queda vacío: la lista
    // simplemente no muestra chips de "Impaga", nunca inventa uno.
    return Promise.all([listarComprobantes(cuit), listarImpagos().catch(() => ({ status: 'no_disponible' as const }))])
      .then(([res, resImpagos]) => {
        if (!vivo.current || !vigente()) return;
        if (res.status === 'no_disponible' && hayLista.current) {
          setFalloRecarga(true);
          return;
        }
        // Un panel cuya fila no está en la primera página se cierra: si no, seguiría consultando sin verse.
        const objetivo = objetivoRef.current;
        const filas = res.status === 'ok' ? res.comprobantes : [];
        if (objetivo != null && !filas.some((c) => claveDe(c) === claveDe(objetivo))) cancelarPedido();
        if (res.status === 'no_disponible') {
          setEstadoLista('no_disponible');
          setComprobantes([]);
          setDiasImpagoPorId(new Map());
          return;
        }
        hayLista.current = res.comprobantes.length > 0;
        setFalloRecarga(false);
        setComprobantes(res.comprobantes);
        setDiasImpagoPorId(
          new Map(
            resImpagos.status === 'ok' ? resImpagos.comprobantes.map((f) => [f.id, f.dias] as const) : [],
          ),
        );
        empezar(res.cursor);
        setEstadoLista('ok');
      })
      .catch(() => {
        if (!vivo.current || !vigente()) return;
        if (hayLista.current) setFalloRecarga(true);
        else setEstadoLista('error');
      });
  }, [cuit, cortar, empezar]);

  useEffect(() => {
    void cargar();
  }, [cargar]);

  useImperativeHandle(ref, () => ({ recargar: () => cargar(true) }), [cargar]);

  // Poll de la anulación en curso -- se detiene solo cuando la respuesta FRESCA (no un valor de estado
  // capturado por el closure, que quedaría stale dentro del `setInterval`) llega terminal o a
  // `esperando_confirmacion` (necesita el HITL de `confirmarAnulacion`). `pollTick` fuerza un rearranque
  // cuando `confirmarNotaCredito` avanza la MISMA anulación más allá de `esperando_confirmacion`, caso en
  // el que `anulacionId` no cambia pero el poll sí tiene que retomar.
  useEffect(() => {
    if (!anulacionId) return;
    let detenido = false;
    let intervalo: ReturnType<typeof setInterval> | null = null;
    const consultar = () => {
      estadoAnulacion(anulacionId)
        .then((res) => {
          if (detenido || !vivo.current) return;
          setEstadoAnulacionActual(res);
          const { tipo } = vistaDeAnulacion(res);
          if (tipo !== 'confirmar') setErrorAnulacion(null);
          if (tipo !== 'espera') {
            // `detenido` además del intervalo: un pedido anterior que contesta tarde no puede volver el
            // panel a «espera» sin nadie consultando.
            detenido = true;
            if (intervalo) clearInterval(intervalo);
          }
        })
        .catch(() => {
          // Un fallo de red puntual no aborta el polling -- el próximo tick reintenta.
        });
    };
    consultar();
    intervalo = setInterval(consultar, INTERVALO_POLL_ANULACION_MS);
    return () => {
      detenido = true;
      if (intervalo) clearInterval(intervalo);
    };
  }, [anulacionId, pollTick]);

  /** Cambia de panel: invalida las respuestas en vuelo y deja el flujo en cero. */
  function reiniciarPanel(c: Comprobante | null) {
    pedidoRef.current += 1;
    objetivoRef.current = c;
    setPanel(c ? { comprobante: c, pedido: pedidoRef.current } : null);
    setEnviandoAnulacion(false);
    setErrorAnulacion(null);
    setAnulacionId(null);
    setEstadoAnulacionActual(null);
    setConsultaPrevia(c ? 'consultando' : null);
  }

  /**
   * Antes de ofrecer «Sí, anular» pregunta si este comprobante ya tiene una anulación: la app pudo
   * recargarse entre «Sí, anular» y «Confirmar». Sólo el 404 quiere decir «no hay»; otro fallo no lo
   * sabe y no ofrece anular.
   */
  async function consultarPrevia(c: Comprobante, pedido: number) {
    const id = anulacionIdDe(cuit, c);
    let previa: EstadoAnulacion;
    try {
      previa = await estadoAnulacion(id);
    } catch (err) {
      if (!vivo.current || pedidoRef.current !== pedido) return;
      setConsultaPrevia(err instanceof ApiError && err.status === 404 ? null : 'fallo');
      return;
    }
    if (!vivo.current || pedidoRef.current !== pedido) return;
    setConsultaPrevia(null);
    // Si no se emitió nada y se puede volver a pedir, se ofrece «Sí, anular». Con `iniciado` el servidor
    // engancha la misma anulación si sigue viva y arranca otra si murió.
    if (vistaDeAnulacion(previa).tipo === 'reintentable' || (previa.paso === 'iniciado' && !previa.terminado)) return;
    setAnulacionId(id);
    setEstadoAnulacionActual(previa);
  }

  function pedirAnulacion(c: Comprobante) {
    reiniciarPanel(c);
    void consultarPrevia(c, pedidoRef.current);
  }

  /**
   * El panel cuyo botón se tocó, o `null` si ya no es el vigente: con dos toques seguidos, el segundo llega
   * antes del redibujado, desde un panel que el primero ya cerró. Ahí no se pide nada.
   */
  function panelVigente() {
    return panel != null && panel.pedido === pedidoRef.current ? panel : null;
  }

  function reconsultar() {
    const vigente = panelVigente();
    if (!vigente) return;
    setConsultaPrevia('consultando');
    void consultarPrevia(vigente.comprobante, vigente.pedido);
  }

  function cancelarPedido() {
    reiniciarPanel(null);
  }

  // SM-D7 (#1009): antes `try/finally` SIN `catch` y sin `else` — un 4xx/5xx, un `no_disponible` o un 409
  // de confirmar se perdían: el botón volvía a «Sí, anular» como si nada y la persona creía que anuló una
  // factura fiscal que seguía vigente. Ahora cada vía de fallo deja un texto visible y el flujo en el paso
  // donde estaba (puede reintentar); nada queda a medias.
  //
  // Sirve para «Sí, anular» y para «Probar de nuevo».
  async function confirmarPedido() {
    const vigente = panelVigente();
    if (!vigente) return;
    const { comprobante, pedido } = vigente;
    setEnviandoAnulacion(true);
    setErrorAnulacion(null);
    try {
      const res = await anularComprobante({
        cuit,
        tipoCbte: comprobante.tipoCbte,
        puntoVenta: comprobante.puntoVenta,
        nro: comprobante.nro,
      });
      if (!vivo.current || pedidoRef.current !== pedido) return;
      if (res.status === 'ok') {
        // El id de un reintento es el mismo: sin borrar el estado viejo y subir `pollTick`, la consulta no arranca.
        setAnulacionId(res.anulacionId);
        setEstadoAnulacionActual(null);
        setPollTick((t) => t + 1);
      } else setErrorAnulacion(TEXTO_ANULACION_NO_DISPONIBLE);
    } catch (err) {
      if (vivo.current && pedidoRef.current === pedido) setErrorAnulacion(textoDeFalloDeAnulacion(err));
    } finally {
      if (vivo.current && pedidoRef.current === pedido) setEnviandoAnulacion(false);
    }
  }

  async function confirmarNotaCredito() {
    const vigente = panelVigente();
    if (!vigente || !anulacionId) return;
    const { pedido } = vigente;
    setEnviandoAnulacion(true);
    setErrorAnulacion(null);
    try {
      await confirmarAnulacion(anulacionId);
      if (vivo.current && pedidoRef.current === pedido) setPollTick((t) => t + 1);
    } catch (err) {
      if (vivo.current && pedidoRef.current === pedido) {
        setErrorAnulacion(textoDeFalloAlConfirmar(err));
        // Si la confirmación había entrado, la consulta lo muestra sola.
        setPollTick((t) => t + 1);
      }
    } finally {
      if (vivo.current && pedidoRef.current === pedido) setEnviandoAnulacion(false);
    }
  }

  /** «Listo», «Cerrar» y «Ahora no»: cierra y relee la lista. No cancela nada en el servidor. */
  function cerrarYRefrescar() {
    reiniciarPanel(null);
    void cargar(true);
    onAnulacion?.();
  }

  const vista =
    anulacionId != null && estadoAnulacionActual != null ? vistaDeAnulacion(estadoAnulacionActual) : null;

  // Apenas se anula, sin esperar a «Listo»: «Te deben» está a la vista y seguiría sumando la factura.
  const anulada = vista?.tipo === 'anulada';
  useEffect(() => {
    if (anulada) onAnulacion?.();
  }, [anulada, onAnulacion]);

  return (
    // Sin `<h2>` propio (Tarea 3, CLAUDE.md §5): el rótulo "Mis comprobantes" + pill "Nueva factura"
    // que antes vivía sólo en el mockup ahora lo renderiza `PantallaFacturacion`, inmediatamente
    // arriba de esta sección -- duplicar el encabezado acá repetiría la misma etiqueta dos veces.
    <section className="mis-comprobantes" data-testid={testID}>
      {estadoLista === 'cargando' && (
        <div className="facturacion-screen__loading" data-testid={`${testID}-cargando`}>
          <Skeleton height={56} radius={12} />
          <Skeleton height={56} radius={12} />
        </div>
      )}

      {(estadoLista === 'error' || estadoLista === 'no_disponible') && (
        <div
          className="mis-comprobantes__aviso"
          data-testid={`${testID}-${estadoLista === 'error' ? 'error' : 'no-disponible'}`}
        >
          <p>No pudimos cargar tus comprobantes.</p>
          <Button variant="cancel" onClick={() => void cargar()}>
            Reintentar
          </Button>
        </div>
      )}

      {estadoLista === 'ok' && falloRecarga && (
        <div className="mis-comprobantes__aviso" data-testid={`${testID}-recarga-fallo`}>
          <p>No pudimos actualizar tus comprobantes.</p>
          <Button variant="cancel" onClick={() => void cargar(true)}>
            Reintentar
          </Button>
        </div>
      )}

      {estadoLista === 'ok' && comprobantes.length === 0 && (
        <p className="mis-comprobantes__aviso" data-testid={`${testID}-vacio`}>
          Todavía no emitiste ningún comprobante.
        </p>
      )}

      {estadoLista === 'ok' &&
        comprobantes.map((c) => {
          const clave = claveDe(c);
          const esteEsElObjetivo = panel != null && claveDe(panel.comprobante) === clave;
          // `id` es lo que cruza con `listarImpagos()` (ver el docstring de `diasImpagoPorId`);
          // sin `id` (activities de Temporal, ver `Comprobante.id`) no hay forma de saber si está
          // impago -- se trata como "no impago" en vez de arriesgar un chip inventado.
          const impaga = c.id != null && diasImpagoPorId.has(c.id);
          const titulo = c.receptorNombre != null && c.receptorNombre !== '' ? c.receptorNombre : tituloComprobante(c);
          const fecha = c.fechaEmision != null ? formatearFechaCorta(c.fechaEmision) : '';
          const subtitulo = [tituloComprobante(c), fecha].filter((s) => s !== '').join(' · ');
          return (
            <div className="mis-comprobantes__grupo" key={clave}>
              {/* Anatomía de la lista (CLAUDE.md §5, mockup `.fact`): tile-ícono + título (cliente)
                  + subtítulo (tipo+número · fecha) + monto a la derecha + chip de estado SÓLO si
                  reclama algo -- "lo que reclama en negro, lo terminado en arena": una "Cobrada" no
                  lleva chip (nada gasta más atención que la que ya tiene el ojo del pendiente). */}
              <Surface variant="tile" className="mis-comprobantes__fila" data-testid={`${testID}-fila-${clave}`}>
                <button
                  type="button"
                  className="mis-comprobantes__fila-textos"
                  data-testid={`${testID}-detalle-${clave}`}
                  onClick={() => onVerDetalle(c)}
                  aria-label={`Ver el detalle del comprobante N° ${c.nro}`}
                >
                  <span className="mis-comprobantes__fila-tile" aria-hidden="true">
                    <IconoComprobante />
                  </span>
                  <span className="mis-comprobantes__fila-cuerpo">
                    <p className="mis-comprobantes__fila-titulo">{titulo}</p>
                    <p className="mis-comprobantes__fila-detalle" data-testid={`${testID}-sub-${clave}`}>
                      {subtitulo}
                    </p>
                  </span>
                </button>
                <div className="mis-comprobantes__fila-der">
                  {/* Nunca "$0" cuando falta el dato: `formatearImporte` devuelve el string crudo si
                      no matchea el patrón numérico, nunca inventa un importe. */}
                  <span className="mis-comprobantes__fila-monto" data-testid={`${testID}-monto-${clave}`}>
                    {formatearImporte(c.total)}
                  </span>
                  {impaga && (
                    <span className="mis-comprobantes__fila-estado mis-comprobantes__fila-estado--pend" data-testid={`${testID}-estado-${clave}`}>
                      {chipImpaga(c.id != null ? (diasImpagoPorId.get(c.id) ?? null) : null)}
                    </span>
                  )}
                </div>
                {esAnulable(c) && !esteEsElObjetivo && (
                  <Button
                    variant="danger"
                    onClick={() => void pedirAnulacion(c)}
                    data-testid={`${testID}-anular-${clave}`}
                  >
                    Anular
                  </Button>
                )}
              </Surface>

              {esteEsElObjetivo && (
                <div className="mis-comprobantes__panel-anulacion" data-testid={`${testID}-anulacion-${clave}`}>
                  {(consultaPrevia === 'consultando' || (anulacionId != null && vista == null)) && (
                    <>
                      <div className="facturacion-screen__loading" data-testid={`${testID}-anulacion-${clave}-cargando`}>
                        <Skeleton height={40} radius={12} />
                      </div>
                      <div className="mis-comprobantes__acciones">
                        <Button variant="cancel" onClick={cerrarYRefrescar} data-testid={`${testID}-anulacion-${clave}-salir`}>
                          Cerrar
                        </Button>
                      </div>
                    </>
                  )}

                  {consultaPrevia === 'fallo' && (
                    <>
                      <p
                        className="mis-comprobantes__aviso--error"
                        role="alert"
                        data-testid={`${testID}-anulacion-${clave}-error`}
                      >
                        {TEXTO_CONSULTA_ANULACION_FALLO}
                      </p>
                      <div className="mis-comprobantes__acciones">
                        <Button onClick={reconsultar} data-testid={`${testID}-anulacion-${clave}-reconsultar`}>
                          Probar de nuevo
                        </Button>
                        <Button variant="cancel" onClick={cancelarPedido} data-testid={`${testID}-anulacion-${clave}-no`}>
                          No
                        </Button>
                      </div>
                    </>
                  )}

                  {consultaPrevia == null && anulacionId == null && (
                    <>
                      <p data-testid={`${testID}-anulacion-${clave}-aviso`}>
                        Anular emite una nota de crédito: otro comprobante fiscal que neutraliza esta
                        factura. No se borra.
                      </p>
                      <div className="mis-comprobantes__acciones">
                        <Button
                          variant="danger"
                          onClick={() => void confirmarPedido()}
                          disabled={enviandoAnulacion}
                          data-testid={`${testID}-anulacion-${clave}-si`}
                        >
                          {enviandoAnulacion ? 'Enviando…' : 'Sí, anular'}
                        </Button>
                        <Button variant="cancel" onClick={cancelarPedido} data-testid={`${testID}-anulacion-${clave}-no`}>
                          No
                        </Button>
                      </div>
                    </>
                  )}

                  {vista?.tipo === 'espera' && (
                    <>
                      <Skeleton height={40} radius={12} />
                      <p data-testid={`${testID}-anulacion-${clave}-espera`}>{vista.texto}</p>
                      <div className="mis-comprobantes__acciones">
                        <Button variant="cancel" onClick={cerrarYRefrescar} data-testid={`${testID}-anulacion-${clave}-salir`}>
                          Cerrar
                        </Button>
                      </div>
                    </>
                  )}

                  {vista?.tipo === 'confirmar' && (
                    <>
                      <p data-testid={`${testID}-anulacion-${clave}-confirmar-aviso`}>
                        Todavía no se emitió nada. Al confirmar se emite la nota de crédito, y no se puede deshacer.
                      </p>
                      <div className="mis-comprobantes__acciones">
                        <Button
                          onClick={() => void confirmarNotaCredito()}
                          disabled={enviandoAnulacion}
                          data-testid={`${testID}-anulacion-${clave}-confirmar`}
                        >
                          {enviandoAnulacion ? 'Confirmando…' : 'Confirmar anulación'}
                        </Button>
                        <Button variant="cancel" onClick={cerrarYRefrescar} data-testid={`${testID}-anulacion-${clave}-salir`}>
                          Ahora no
                        </Button>
                      </div>
                    </>
                  )}

                  {errorAnulacion != null && (
                    <p
                      className="mis-comprobantes__aviso--error"
                      role="alert"
                      data-testid={`${testID}-anulacion-${clave}-error`}
                    >
                      {errorAnulacion}
                    </p>
                  )}

                  {vista != null && vista.tipo !== 'espera' && vista.tipo !== 'confirmar' && (
                    <>
                      <p
                        className={vista.tipo === 'anulada' ? 'mis-comprobantes__aviso--exito' : 'mis-comprobantes__aviso--error'}
                        data-testid={`${testID}-anulacion-${clave}-resultado`}
                      >
                        {vista.texto}
                      </p>
                      <div className="mis-comprobantes__acciones">
                        {vista.tipo === 'reintentable' && (
                          <Button
                            onClick={() => void confirmarPedido()}
                            disabled={enviandoAnulacion}
                            data-testid={`${testID}-anulacion-${clave}-reintentar`}
                          >
                            {enviandoAnulacion ? 'Enviando…' : 'Probar de nuevo'}
                          </Button>
                        )}
                        <Button variant="cancel" onClick={cerrarYRefrescar} data-testid={`${testID}-anulacion-${clave}-cerrar`}>
                          Listo
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })}

      {estadoLista === 'ok' && (
        <CargarMas
          hayMas={hayMas}
          cargando={cargando}
          error={error}
          onCargarMas={() => void cargarMas()}
          data-testid="comprobantes-cargar-mas"
        />
      )}
    </section>
  );
});
