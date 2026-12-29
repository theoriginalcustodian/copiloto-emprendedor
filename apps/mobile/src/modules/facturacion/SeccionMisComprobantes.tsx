import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import {
  formatearFechaCorta,
  formatearImporte,
  anularComprobante,
  confirmarAnulacion,
  estadoAnulacion,
  listarComprobantes,
  type Comprobante,
  ApiError,
  TEXTO_ANULACION_NO_DISPONIBLE,
  TEXTO_CONSULTA_ANULACION_FALLO,
  textoDeFalloAlConfirmar,
  textoDeFalloDeAnulacion,
  vistaDeAnulacion,
  type EstadoAnulacion,
} from '@copiloto/core';

import { AvisoReintentar } from '../../theme/AvisoReintentar';
import { useTema } from '../../theme/ThemeProvider';
import { CargarMas } from '../paginas/CargarMas';
import { usePaginas } from '../paginas/usePaginas';
import { DIBUJO_FACTURA } from './dibujoFactura';
import { nombreEstadoComprobante, tituloComprobante } from './etiquetasComprobante';
import { FilaBotones } from '../../theme/glass/campos';
import { pressableStyle } from '../../theme/glass/presion';
import { elevacion } from '../../theme/BloqueCifra';
import { conAlfa } from '../../theme/glass/conAlfa';
import { VacioFuncion } from '../../theme/VacioFuncion';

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
 * Id de la anulación de un comprobante, derivado en la UI. Es la MISMA fórmula que el backend usa para
 * nombrar el workflow (`apps/copiloto/web.py`, `make_iniciar_anulacion`): dos «anular» sobre la misma
 * factura caen en la MISMA anulación. Derivarlo evita guardar en el dispositivo una verdad que el
 * backend ya contesta (`GET /afip/anulaciones/{id}`).
 */
function anulacionIdDe(cuit: string, c: Comprobante): string {
  return `${cuit}-${c.tipoCbte}-${c.puntoVenta}-${c.nro}`;
}

/**
 * "Mis comprobantes" -- segunda sección de la MISMA pantalla de Facturación (decisión del plan §0: "no
 * pantalla aparte"). Lista + anulación con su propia máquina de estados, independiente de la del
 * wizard de emisión (`maquinaEstado.ts`): es un recurso distinto (`AnulacionWorkflow`, no
 * `FacturaWorkflow`), así que vive en su propio componente en vez de sumar ramas a
 * `PantallaFacturacion`.
 *
 * 🔴 **La confirmación de anular NOMBRA lo que realmente pasa** -- pedido explícito del plan §6: "anular
 * emite una nota de crédito, no borra". Decir sólo "¿anular?" dejaría creer que el comprobante
 * desaparece, y un comprobante fiscal emitido NUNCA desaparece -- se neutraliza con otro.
 */
export interface SeccionMisComprobantesProps {
  cuit: string;
  /**
   * 🔴 **El detalle lo renderiza la PANTALLA, no esta sección, y no es un capricho de diseño.**
   * Esta sección vive dentro del área scrolleable, así que un overlay `position:absolute` montado
   * acá se posiciona contra el CONTENIDO del scroll —que con 20 comprobantes mide varios miles de
   * píxeles— y queda centrado lejísimos de lo que el usuario está viendo. Se monta, existe, responde:
   * simplemente está fuera de cuadro. Verificado en device (2026-07-21): el `onPress` llegaba
   * —lo probé con un log— y en pantalla no pasaba nada.
   */
  onVerDetalle: (comprobante: Comprobante) => void;
  /** Una factura quedó anulada, o se cerró el panel: lo que se debe y lo facturado pueden haber cambiado, y esas
   *  cifras las dibuja la PANTALLA. Si se cierra antes de que el servidor termine, nadie avisa después. */
  onAnulacion?: () => void;
  /** Avisa si la lista cargó vacía, para que la pantalla saque el buscador (Martin 14/11). */
  onVacio?: (vacio: boolean) => void;
  testID?: string;
}

/**
 * Lo que la PANTALLA puede pedirle a esta sección. Existe una sola operación y es la que faltaba:
 * volver a preguntar.
 */
export interface SeccionMisComprobantesHandle {
  /** Relee la lista contra el backend. Resuelve cuando la respuesta llegó (o falló). */
  recargar: () => Promise<void>;
}

export const SeccionMisComprobantes = forwardRef<SeccionMisComprobantesHandle, SeccionMisComprobantesProps>(
function SeccionMisComprobantes({ cuit, onVerDetalle, onAnulacion, onVacio, testID = 'facturacion-mis-comprobantes' }, ref) {
  const tema = useTema();
  const [estadoLista, setEstadoLista] = useState<EstadoLista>('cargando');
  const [comprobantes, setComprobantes] = useState<Comprobante[]>([]);
  // La relectura falló con una lista en pantalla: la lista se queda y se avisa que puede estar vieja.
  const [falloRecarga, setFalloRecarga] = useState(false);
  const hayLista = useRef(false);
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
  useEffect(() => () => { vivo.current = false; }, []);
  // Número del panel abierto: sube al abrir y al cerrar. Toda respuesta que vuelve con otro número es de un
  // panel que ya no está en pantalla y no toca ningún estado.
  const pedidoRef = useRef(0);
  // El comprobante del panel abierto, para leerlo desde una carga que arrancó antes de abrirlo.
  const objetivoRef = useRef<Comprobante | null>(null);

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
    return listarComprobantes(cuit)
      .then((res) => {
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
          return;
        }
        hayLista.current = res.comprobantes.length > 0;
        setFalloRecarga(false);
        setComprobantes(res.comprobantes);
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
  // el que `anulacionId` no cambia pero el poll sí tiene que retomar. Limpieza garantizada en el
  // unmount y en cada cambio de dependencias (regla dura del prompt).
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

  const vacio = estadoLista === 'ok' && comprobantes.length === 0;
  useEffect(() => {
    if (estadoLista === 'ok') onVacio?.(vacio);
  }, [estadoLista, vacio, onVacio]);

  return (
    <View testID={testID} style={[styles.contenedor, { gap: tema.espacio.md }]}>
      {/* Sin comprobantes el rótulo no encabeza nada: se va con la lista y queda el dibujo. */}
      {!vacio && (
        <Text accessibilityRole="header" style={{ color: tema.color.texto, fontFamily: tema.fuente.display, fontSize: tema.tipo.grande, paddingHorizontal: 4 }}>
          Mis comprobantes
        </Text>
      )}

      {estadoLista === 'cargando' && <ActivityIndicator testID={`${testID}-cargando`} color={tema.color.acento} />}

      {(estadoLista === 'error' || estadoLista === 'no_disponible') && (
        <AvisoReintentar
          testID={`${testID}-${estadoLista === 'error' ? 'error' : 'no-disponible'}`}
          texto="No pudimos cargar tus comprobantes."
          onReintentar={() => cargar()}
        />
      )}

      {estadoLista === 'ok' && falloRecarga && (
        <AvisoReintentar
          testID={`${testID}-recarga-fallo`}
          texto="No pudimos actualizar tus comprobantes."
          onReintentar={() => cargar(true)}
        />
      )}

      {vacio && (
        <VacioFuncion
          testID={`${testID}-vacio`}
          dibujo={DIBUJO_FACTURA}
          titulo="Todavía no hay facturas"
          cuerpo="Decime abajo a quién y por cuánto, o armala a mano."
        />
      )}

      {/* Rediseño (Martin 15/11): una sola tarjeta blanca con una fila por comprobante, sin íconos. El cliente
          es el título —es lo que se busca al barrer la lista—; debajo el comprobante y su fecha, y el CAE; a la
          derecha el total. «Anular» dejó de ser un botón rojo en cada fila: es un enlace bajo el detalle. */}
      {estadoLista === 'ok' && comprobantes.length > 0 && (
        <View style={[styles.tarjeta, elevacion(tema.color.sombra), { backgroundColor: tema.color.superficie }]}>
        {comprobantes.map((c, n) => {
          const clave = claveDe(c);
          const esteEsElObjetivo = panel != null && claveDe(panel.comprobante) === clave;
          const conCliente = c.receptorNombre != null && c.receptorNombre !== '';
          const fecha = c.fechaEmision != null ? formatearFechaCorta(c.fechaEmision) : null;
          return (
            <View
              key={clave}
              style={[styles.bloqueFila, n > 0 && { borderTopWidth: 1, borderTopColor: conAlfa(tema.color.texto, 0.12) }]}
            >
              <View testID={`${testID}-fila-${clave}`} style={styles.filaComprobante}>
                  {/* Los textos son el área tocable; «Anular» queda FUERA de ella. Envolver
                      la fila entera haría que un toque para anular abriera también el detalle —
                      dos acciones distintas disputándose el mismo dedo. `Pressable` de RNGH y no de
                      `react-native`: la lista vive dentro del scroll de gestos ("las dos mitades"). */}
                <View style={styles.filaTextos}>
                  <Pressable
                    testID={`${testID}-detalle-${clave}`}
                    onPress={() => onVerDetalle(c)}
                    accessibilityRole="button"
                    accessibilityLabel={`Ver el detalle del comprobante N° ${c.nro}`}
                    style={pressableStyle(styles.textos)}
                  >
                    {/* Quién es el cliente es lo primero que alguien busca al barrer su lista de facturas.
                        Los comprobantes viejos no lo tienen: ahí el título es el comprobante. */}
                    <Text
                      testID={conCliente ? `${testID}-receptor-${clave}` : undefined}
                      numberOfLines={2}
                      style={{ color: tema.color.texto, fontFamily: tema.fuente.uiSemibold, fontSize: tema.tipo.base, lineHeight: 21 }}
                    >
                      {conCliente ? c.receptorNombre : tituloComprobante(c)}
                    </Text>
                    {(conCliente || fecha != null) && (
                      <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, lineHeight: 18 }}>
                        {[conCliente ? tituloComprobante(c) : null, fecha].filter((x): x is string => x != null).join(' · ')}
                      </Text>
                    )}
                    <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, lineHeight: 18 }}>
                      CAE {c.cae} · {nombreEstadoComprobante(c.estado)}
                    </Text>
                  </Pressable>
                  {esAnulable(c) && !esteEsElObjetivo && (
                    <Pressable
                      testID={`${testID}-anular-${clave}`}
                      accessibilityRole="button"
                      accessibilityLabel="Anular"
                      onPress={() => pedirAnulacion(c)}
                      hitSlop={10}
                      style={pressableStyle(styles.anular)}
                    >
                      <Text style={{ color: tema.color.peligro, fontFamily: tema.fuente.uiSemibold, fontSize: tema.tipo.chico }}>Anular</Text>
                    </Pressable>
                  )}
                </View>
                <Text
                  testID={`${testID}-total-${clave}`}
                  style={{ color: tema.color.texto, fontFamily: tema.fuente.display, fontSize: tema.tipo.base, lineHeight: 21 }}
                >
                  {formatearImporte(c.total)}
                </Text>
              </View>

              {esteEsElObjetivo && (
                <View
                  testID={`${testID}-anulacion-${clave}`}
                  style={[styles.panelAnulacion, { backgroundColor: conAlfa(tema.color.texto, 0.04), borderRadius: tema.radio.md, padding: tema.espacio.md, gap: tema.espacio.sm }]}
                >
                  {(consultaPrevia === 'consultando' || (anulacionId != null && vista == null)) && (
                    <>
                      <ActivityIndicator testID={`${testID}-anulacion-${clave}-cargando`} color={tema.color.acento} />
                      <FilaBotones
                        testID={`${testID}-anulacion-${clave}-salir-botones`}
                        botones={[{ etiqueta: 'Cerrar', onPress: cerrarYRefrescar, testID: `${testID}-anulacion-${clave}-salir` }]}
                      />
                    </>
                  )}

                  {consultaPrevia === 'fallo' && (
                    <>
                      <Text
                        testID={`${testID}-anulacion-${clave}-error`}
                        accessibilityRole="alert"
                        style={{ color: tema.color.peligro, fontSize: tema.tipo.base }}
                      >
                        {TEXTO_CONSULTA_ANULACION_FALLO}
                      </Text>
                      <FilaBotones
                        testID={`${testID}-anulacion-${clave}-botones`}
                        botones={[
                          { etiqueta: 'Probar de nuevo', onPress: reconsultar, testID: `${testID}-anulacion-${clave}-reconsultar` },
                          { etiqueta: 'No', onPress: cancelarPedido, testID: `${testID}-anulacion-${clave}-no` },
                        ]}
                      />
                    </>
                  )}

                  {consultaPrevia == null && anulacionId == null && (
                    <>
                      <Text testID={`${testID}-anulacion-${clave}-aviso`} style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
                        Anular emite una nota de crédito: otro comprobante fiscal que neutraliza esta
                        factura. No se borra.
                      </Text>
                      <FilaBotones
                        testID={`${testID}-anulacion-${clave}-botones`}
                        botones={[
                          {
                            etiqueta: enviandoAnulacion ? 'Enviando…' : 'Sí, anular',
                            onPress: () => void confirmarPedido(),
                            variante: 'peligro',
                            deshabilitado: enviandoAnulacion,
                            testID: `${testID}-anulacion-${clave}-si`,
                          },
                          { etiqueta: 'No', onPress: cancelarPedido, testID: `${testID}-anulacion-${clave}-no` },
                        ]}
                      />
                    </>
                  )}

                  {vista?.tipo === 'espera' && (
                    <>
                      <ActivityIndicator color={tema.color.acento} />
                      <Text testID={`${testID}-anulacion-${clave}-espera`} style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
                        {vista.texto}
                      </Text>
                      <FilaBotones
                        testID={`${testID}-anulacion-${clave}-salir-botones`}
                        botones={[{ etiqueta: 'Cerrar', onPress: cerrarYRefrescar, testID: `${testID}-anulacion-${clave}-salir` }]}
                      />
                    </>
                  )}

                  {vista?.tipo === 'confirmar' && (
                    <>
                      <Text testID={`${testID}-anulacion-${clave}-confirmar-aviso`} style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
                        Todavía no se emitió nada. Al confirmar se emite la nota de crédito, y no se puede deshacer.
                      </Text>
                      <FilaBotones
                        testID={`${testID}-anulacion-${clave}-confirmar-botones`}
                        botones={[
                          {
                            etiqueta: enviandoAnulacion ? 'Confirmando…' : 'Confirmar anulación',
                            onPress: () => void confirmarNotaCredito(),
                            variante: 'primario',
                            deshabilitado: enviandoAnulacion,
                            testID: `${testID}-anulacion-${clave}-confirmar`,
                          },
                          { etiqueta: 'Ahora no', onPress: cerrarYRefrescar, testID: `${testID}-anulacion-${clave}-salir` },
                        ]}
                      />
                    </>
                  )}

                  {errorAnulacion != null && (
                    <Text
                      testID={`${testID}-anulacion-${clave}-error`}
                      accessibilityRole="alert"
                      style={{ color: tema.color.peligro, fontSize: tema.tipo.base }}
                    >
                      {errorAnulacion}
                    </Text>
                  )}

                  {vista != null && vista.tipo !== 'espera' && vista.tipo !== 'confirmar' && (
                    <>
                      <Text
                        testID={`${testID}-anulacion-${clave}-resultado`}
                        style={{ color: vista.tipo === 'anulada' ? tema.color.exito : tema.color.peligro, fontSize: tema.tipo.base }}
                      >
                        {vista.texto}
                      </Text>
                      <FilaBotones
                        testID={`${testID}-anulacion-${clave}-cerrar-botones`}
                        botones={[
                          ...(vista.tipo === 'reintentable'
                            ? [{
                                etiqueta: enviandoAnulacion ? 'Enviando…' : 'Probar de nuevo',
                                onPress: () => void confirmarPedido(),
                                deshabilitado: enviandoAnulacion,
                                testID: `${testID}-anulacion-${clave}-reintentar`,
                              }]
                            : []),
                          { etiqueta: 'Listo', onPress: cerrarYRefrescar, testID: `${testID}-anulacion-${clave}-cerrar` },
                        ]}
                      />
                    </>
                  )}
                </View>
              )}
            </View>
          );
        })}
        </View>
      )}

      {estadoLista === 'ok' && (
        <CargarMas
          hayMas={hayMas}
          cargando={cargando}
          error={error}
          onCargarMas={() => void cargarMas()}
          testID="comprobantes-cargar-mas"
        />
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  contenedor: {},
  tarjeta: { borderRadius: 22, paddingHorizontal: 20 },
  bloqueFila: { paddingVertical: 16, gap: 12 },
  filaComprobante: { flexDirection: 'row', alignItems: 'flex-start', gap: 14 },
  filaTextos: { flex: 1, gap: 6 },
  textos: { gap: 2 },
  anular: { alignSelf: 'flex-start' },
  panelAnulacion: {},
});
