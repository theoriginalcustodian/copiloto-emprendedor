import { useEffect, useRef, useState } from 'react';

import {
  ApiError,
  AVISO_ERA_LA_MISMA,
  AVISO_FACTURA_ANULACION,
  cancelarFactura,
  confirmacionTomada,
  confirmarConTokenFresco,
  crearTurno,
  esSesionCambiada,
  estadoFactura,
  ETIQUETA_EMITIR_OTRA,
  ETIQUETA_ERA_LA_MISMA,
  ETIQUETA_REINTENTAR,
  textoDeAmbiente,
  type AmbienteAfip,
  etiquetaCondicionIva,
  FACTURA_EMITIENDO,
  facturaSalio,
  MOTIVO_CANCELADA,
  MOTIVO_EN_DUDA,
  noSalioDesde,
  repetidaSinVer,
  textoDeRepetida,
  tituloDeFacturaNoEmitida,
  type EstadoFacturaResp,
  type FacturaPropuesta,
} from '@copiloto/core';

import { Button, Recibo, Surface } from '../../design-system';
import './chat.css';

/**
 * `TarjetaFacturaPropuesta` — lo que el copiloto entendió de una factura dictada (hito 9), de sólo
 * LECTURA + acción. Puerto de `apps/mobile/src/modules/chat/TarjetaFacturaPropuesta.tsx` (contrato
 * `contrato_planificacion-a-todos_hito9-facturar-por-voz-los-mismos-signals-que-la-pantalla` §2.2 +
 * §5), 5ª y última de las cards `*_propuesto` que le faltaban a la web (fila D12 del registro de
 * deuda).
 *
 * 🔴 **No es una card editable como gasto/ingreso/presupuesto — es un gate + un handoff**, igual que
 * mobile: emitir es un acto fiscal irreversible, así que acá no hay formulario para completar a mano
 * — completar A MANO significa navegar a `PantallaFacturacion`, que ya hace eso con sus 4 pasos
 * durables sobre el MISMO borrador (`facturaId`). Reimplementar esos pasos dentro del chat sería la
 * segunda copia del único lugar donde se firma una emisión.
 *
 * 🔴 **`completa` se deriva de `faltantes.length === 0`**, nunca viaja como bandera aparte — misma
 * doctrina que `derivarPasoVisible` de `PantallaFacturacion`: el backend recalcula, el front deriva.
 *
 * 🔴 **`Emitir` confía en `confirmarConTokenFresco`** (platform-agnóstico, sin cambios desde
 * `packages/core`), que releva el token FRESCO y VERIFICA releyendo el estado — esta card no
 * reimplementa esa verificación, sólo confía en `ConfirmarResultado.emitida`.
 *
 * 🔴 **`Completar a mano` NO navega con `router.push` (eso es mobile) — llama `onCompletarAMano`**,
 * que el caller cablea al mecanismo YA EXISTENTE `facturaIdDesdePresupuesto`/`changeTab('facturacion')`
 * de ambos shells (creado originalmente para el handoff presupuesto→factura, D12 lo reusa tal cual:
 * cero estado nuevo, así que no dispara el gatillo de deuda de D16 sobre un 3er `*IdAbierto`). Sin el
 * prop (caller no lo pasa) el botón no se muestra — mismo criterio que el resto de los callbacks
 * opcionales de este módulo (`onAbrirCliente` en `TarjetaClientePropuesto`).
 *
 * Al abrirse consulta UNA vez cómo está la factura, igual que la tarjeta de la app: el mensaje guarda lo
 * que se propuso, no lo que pasó después. Si esa consulta falla queda como estaba: emitir no repite.
 */
type Estado = 'mostrando' | 'emitida' | 'cancelada' | 'no_disponible';

/** Sondeo del PDF tras emitir (BL-C2): el CAE llega antes que el PDF, así que se relee el estado hasta
 *  `terminado` — el flag EXPLÍCITO del workflow (`EstadoFacturaResp.terminado`), no una lista de
 *  estados. Mismo criterio que mobile (`facturacion/comprobante.tsx`). Tope: ~60 s. */
const SONDEO_MS = 1500;
const SONDEO_MAX_INTENTOS = 40;
/** Sin saber si la confirmación entró, cada cuánto se vuelve a mirar. */
const SONDEO_EN_DUDA_MS = 5000;

/** «0001-00000042» — punto de venta y número con el relleno habitual del comprobante. */
function numeroComprobante(puntoVenta: number, nro: number): string {
  return `${String(puntoVenta).padStart(4, '0')}-${String(nro).padStart(8, '0')}`;
}

/** Drive primero (no vence); el link de AfipSDK muere a las 24 h. */
function linkPdf(estado: EstadoFacturaResp | null): string | null {
  if (estado == null) return null;
  if (estado.drive?.guardado === true && estado.drive.link != null) return estado.drive.link;
  return estado.pdf?.url ?? null;
}

export interface TarjetaFacturaPropuestaProps {
  propuesta: FacturaPropuesta;
  /** El `id` del `ChatMessage` que trae esta card — sólo para `data-testid` estable, no hay guard
   *  cross-reload que la necesite (ver docstring del archivo). */
  mensajeId: string;
  /** Navega a `PantallaFacturacion` sobre `propuesta.facturaId` — el caller decide CÓMO (shell
   *  mobile-web vs desktop). Sin este prop, `Completar a mano` no se ofrece. */
  onCompletarAMano?: (facturaId: string) => void;
}

export function TarjetaFacturaPropuesta({ propuesta, mensajeId, onCompletarAMano }: TarjetaFacturaPropuestaProps) {
  const [estado, setEstado] = useState<Estado>('mostrando');
  const [enviando, setEnviando] = useState(false);
  const [motivo, setMotivo] = useState<string | null>(null);
  /** El estado releído de la factura ya emitida (CAE, número, vencimiento, PDF). */
  const [comprobante, setComprobante] = useState<EstadoFacturaResp | null>(null);
  const [sondeoAgotado, setSondeoAgotado] = useState(false);
  /** No se sabe si la confirmación entró: se sigue mirando hasta saberlo. */
  const [enDuda, setEnDuda] = useState(false);
  /** La factura ya no es la de esta tarjeta, que no se actualiza: se revisa en Facturación. */
  const [cambio, setCambio] = useState(false);
  /** Por qué se canceló, sólo si venció: cualquier otro motivo que haya quedado es de la carga. */
  const [vencio, setVencio] = useState<string | null>(null);
  /** El borrador que no salió (repetida o corte), tal como se le mostró: su `repetida` es la que ya vio. */
  const [frenada, setFrenada] = useState<EstadoFacturaResp | null>(null);
  const [cancelando, setCancelando] = useState(false);
  const [eraLaMisma, setEraLaMisma] = useState(false);
  /** El ambiente que dice la tarjeta. `undefined`: todavía no dijo nada, y no se puede emitir. `null`: dijo que no se sabe. */
  const [ambiente, setAmbiente] = useState<AmbienteAfip | null | undefined>(undefined);
  const vista = { ...propuesta, ambiente, ...(frenada == null ? {} : { repetida: frenada.repetida }) };

  /** La lectura con la que se confirmó, o la primera: contra ella se sabe si un intento no salió. */
  const recuerdo = useRef<EstadoFacturaResp | null>(null);
  const [turno] = useState(crearTurno);

  /** El servidor no emitió: la tarjeta vuelve a preguntar. */
  function preguntar(leida: EstadoFacturaResp) {
    recuerdo.current = leida;
    setAmbiente(leida.ambiente ?? null);
    setFrenada(leida);
    setEnDuda(false);
    setMotivo(null);
    setComprobante(null);
    setSondeoAgotado(false);
    setEstado('mostrando');
  }

  useEffect(() => {
    let cancelado = false;
    const vale = turno.leer();
    if (!vale) return;
    void estadoFactura(propuesta.facturaId)
      .then((leida) => {
        if (cancelado || !vale()) return;
        recuerdo.current ??= leida;
        setAmbiente(leida.ambiente ?? null);
        if (confirmacionTomada(leida)) {
          setComprobante((previo) => previo ?? leida);
          setEstado('emitida');
        } else if (leida.estado === 'cancelada') {
          setVencio(leida.motivoCodigo === 'dictado_vencido' ? leida.motivo : null);
          setEstado('cancelada');
        } else if (textoDeRepetida(leida) != null || noSalioDesde(leida, null)) {
          setFrenada(leida);
        }
      })
      .catch((error: unknown) => {
        // 404: terminó hace rato y ya no se puede consultar. Cualquier otra falla deja la tarjeta como estaba.
        if (cancelado || !(error instanceof ApiError) || error.status !== 404) return;
        setEstado((previo) => (previo === 'mostrando' ? 'no_disponible' : previo));
      })
      .finally(() => {
        // Falló: se dice que no se sabe. Si ya había uno a la vista, queda.
        if (!cancelado) setAmbiente((previo) => (previo === undefined ? null : previo));
      });
    return () => {
      cancelado = true;
    };
  }, [propuesta.facturaId]);

  useEffect(() => {
    // Con «no salió» a la vista también: se la puede confirmar desde otro lado, y el aviso pasaría a ser falso.
    if (!enDuda && (estado !== 'mostrando' || !frenada?.avisoNoSalio)) return;
    let cancelado = false;
    const timer = setInterval(() => {
      const vale = turno.leer();
      if (!vale) return;
      void estadoFactura(propuesta.facturaId)
        .then((nuevo) => {
          if (cancelado || !vale()) return;
          if (repetidaSinVer(nuevo, vista) || noSalioDesde(nuevo, recuerdo.current)) {
            preguntar(nuevo);
          } else if (confirmacionTomada(nuevo)) {
            setEnDuda(false);
            setMotivo(null);
            setComprobante(nuevo);
            setEstado('emitida');
          } else if (nuevo.estado === 'cancelada') {
            setEnDuda(false);
            setMotivo(nuevo.motivo?.trim() ? nuevo.motivo : MOTIVO_CANCELADA);
          }
        })
        .catch(() => undefined);
    }, SONDEO_EN_DUDA_MS);
    return () => {
      cancelado = true;
      clearInterval(timer);
    };
  }, [enDuda, estado, frenada, propuesta.facturaId]);

  useEffect(() => {
    if (estado !== 'emitida' || comprobante?.terminado) return;
    let cancelado = false;
    let intentos = 0;
    const timer = setInterval(() => {
      const vale = turno.leer();
      if (!vale) return;
      intentos += 1;
      void estadoFactura(propuesta.facturaId)
        .then((nuevo) => {
          if (cancelado || !vale()) return;
          // Si ya se la vio «emitiendo», un freno posterior no es una lectura atrasada: el servidor la paró,
          // aunque sea por la misma factura que se preguntó antes de editarla.
          if (
            repetidaSinVer(nuevo, vista) ||
            noSalioDesde(nuevo, comprobante ?? recuerdo.current) ||
            (comprobante?.estado === 'emitiendo' && textoDeRepetida(nuevo) != null)
          ) {
            preguntar(nuevo);
            return;
          }
          setComprobante(nuevo);
          if (nuevo.terminado) clearInterval(timer);
        })
        .catch(() => undefined); // un tropiezo de red no tira el CAE ya mostrado: se reintenta
      if (intentos >= SONDEO_MAX_INTENTOS) {
        clearInterval(timer);
        if (!cancelado) setSondeoAgotado(true);
      }
    }, SONDEO_MS);
    return () => {
      cancelado = true;
      clearInterval(timer);
    };
  }, [estado, comprobante, propuesta.facturaId]);

  // Tras un corte puede haber vencido un dato: mandan los faltantes de esa lectura.
  const lista = (frenada?.faltantes ?? propuesta.faltantes).length === 0;

  if (estado === 'no_disponible') {
    return (
      <Recibo
        testId="factura-propuesta-no-disponible"
        titulo="Esta factura ya no se consulta desde el chat."
        nota={{ texto: 'Si salió, está en Facturación. Fijate ahí antes de hacerla de nuevo.' }}
      />
    );
  }

  if (estado === 'cancelada') {
    return (
      <Recibo
        testId="factura-propuesta-cancelada"
        titulo="Factura cancelada."
        nota={{ texto: eraLaMisma ? AVISO_ERA_LA_MISMA : (vencio ?? 'No se mandó nada a ARCA.') }}
      />
    );
  }

  if (estado === 'emitida') {
    // `emitida:true` llega apenas el workflow toma la confirmación: ARCA todavía puede rechazarla.
    if (comprobante?.estado === 'rechazada') {
      return (
        <Recibo
          testId="factura-propuesta-rechazada"
          titulo={`${tituloDeFacturaNoEmitida(comprobante.motivoCodigo)}.`}
          nota={comprobante.motivo?.trim() ? { texto: comprobante.motivo } : undefined}
        />
      );
    }
    // Ya no se va a consultar más y nunca se vio que saliera: no se puede afirmar nada.
    if (!facturaSalio(comprobante) && (sondeoAgotado || comprobante?.terminado === true)) {
      return (
        <Recibo
          testId="factura-propuesta-sin-confirmar"
          titulo={`${tituloDeFacturaNoEmitida('emision_sin_confirmar')}.`}
          nota={{ texto: 'No pudimos consultar cómo terminó. Fijate en Facturación antes de hacerla de nuevo.' }}
        />
      );
    }
    if (!facturaSalio(comprobante)) {
      return (
        <Recibo
          testId="factura-propuesta-emitiendo"
          titulo={FACTURA_EMITIENDO.titulo}
          nota={{ texto: FACTURA_EMITIENDO.nota }}
        />
      );
    }
    const resultado = comprobante?.resultado ?? null;
    const link = linkPdf(comprobante);
    const preparando = link == null && comprobante?.terminado !== true && !sondeoAgotado;
    return (
      <Recibo
        testId="factura-propuesta-emitida"
        tono="exito"
        titulo="Factura emitida."
        lineas={
          resultado != null
            ? [
                { etiqueta: 'N°', valor: numeroComprobante(resultado.puntoVenta, resultado.nro), testId: 'factura-emitida-numero' },
                { etiqueta: 'CAE', valor: resultado.cae, testId: 'factura-emitida-cae' },
                ...(resultado.caeVto != null
                  ? [{ etiqueta: 'Vence', valor: resultado.caeVto, testId: 'factura-emitida-vto' }]
                  : []),
              ]
            : undefined
        }
        accion={link != null ? { etiqueta: 'Ver PDF', href: link, testId: 'factura-emitida-pdf' } : undefined}
        nota={
          link != null
            ? undefined
            : preparando
              ? { texto: 'Preparando el PDF…', testId: 'factura-emitida-preparando' }
              : {
                  texto: 'La factura se emitió y el CAE es válido. El PDF no está disponible por ahora.',
                  testId: 'factura-emitida-sin-pdf',
                }
        }
      />
    );
  }

  async function emitir() {
    if (enviando || cancelando) return;
    setEnviando(true);
    setMotivo(null);
    if (frenada != null) recuerdo.current = frenada;
    try {
      const res = await turno.confirmar(() => confirmarConTokenFresco(propuesta.facturaId, vista));
      if (res.estado && (res.emitida || res.enDuda)) recuerdo.current = res.estado;
      if (res.enDuda) setEnDuda(true);
      // No salió. Se sabe por el motivo y no por el `id`: tras editar puede ser la misma factura de antes.
      if (res.estado && !res.emitida && res.motivo != null && (res.motivo === textoDeRepetida(res.estado) || res.motivo === res.estado.avisoNoSalio)) {
        preguntar(res.estado);
      } else if (res.emitida) {
        setEnDuda(false);
        setComprobante(res.estado ?? null);
        setEstado('emitida');
      } else if (res.otroAmbiente && res.estado) {
        preguntar(res.estado);
        if (!res.estado.avisoNoSalio) setMotivo(res.motivo ?? null);
      } else if (res.cambio) {
        setCambio(true);
        setMotivo('Esta factura cambió después de este mensaje. Revisala en Facturación antes de emitirla.');
      } else {
        setMotivo(res.motivo ?? 'No pudimos emitirla. Revisá el resumen antes de reintentar.');
      }
    } catch (error) {
      if (esSesionCambiada(error)) return;
      if (frenada != null && error instanceof ApiError && error.status === 404) {
        setEstado('no_disponible'); // el borrador ya no existe: no hay pregunta que contestar
        return;
      }
      setMotivo(enDuda ? MOTIVO_EN_DUDA : 'No pudimos emitirla. Probá de nuevo.');
    } finally {
      setEnviando(false);
    }
  }

  /** «No, era la misma»: se cancela el borrador. */
  async function eraLaMismaFactura() {
    if (enviando || cancelando) return;
    setCancelando(true);
    setMotivo(null);
    let noExiste = false;
    const releer = () =>
      estadoFactura(propuesta.facturaId).catch((error: unknown) => {
        noExiste = error instanceof ApiError && error.status === 404;
        return null;
      });
    try {
      let fallo = false;
      await cancelarFactura(propuesta.facturaId).catch((error: unknown) => {
        if (esSesionCambiada(error)) throw error;
        fallo = true;
      });
      const leida = await releer();
      if (fallo && noExiste) {
        setEstado('no_disponible');
      } else if (leida && confirmacionTomada(leida)) {
        setComprobante(leida);
        setEstado('emitida');
      } else if (!fallo || leida?.estado === 'cancelada') {
        setEnDuda(false);
        setEraLaMisma(true);
        setEstado('cancelada');
      } else {
        setMotivo('No pudimos cancelarla. Probá de nuevo.');
      }
    } catch (error) {
      if (!esSesionCambiada(error)) throw error;
    } finally {
      setCancelando(false);
    }
  }

  const pregunta = textoDeRepetida(frenada);
  const nombreCliente =
    propuesta.cliente != null
      ? [propuesta.cliente.razonSocial, propuesta.cliente.cuit].filter((v) => (v ?? '').trim() !== '').join(' · ')
      : '';
  // Gemelo de la card mobile: la condición de IVA y la marca «del registro» salen de lo que manda el backend
  // (D7). La marca es lo único que avisa que el CUIT/condición no los tipeó quien va a emitir.
  const condicionIva = etiquetaCondicionIva(propuesta.cliente?.condicionIva ?? null);
  const delRegistro = propuesta.cliente?.delRegistro === true;

  return (
    <div className="chat-row chat-row--assistant" data-testid="factura-propuesta">
      <Surface variant="card" blur className="propuesta-card">
        <p className="propuesta-card__aviso">
          {lista
            ? 'Esto entendí. Revisalo y tocá Emitir la factura — todavía no la mandé.'
            : 'Esto entendí, pero falta completar algo antes de emitirla.'}
        </p>

        {nombreCliente !== '' && (
          <div className="propuesta-card__factura-row" data-testid={`factura-propuesta-cliente-${mensajeId}`}>
            <span className="propuesta-card__factura-label">Cliente</span>
            <div className="propuesta-card__factura-cliente">
              <span className="propuesta-card__factura-valor">{nombreCliente}</span>
              {condicionIva != null && (
                <span
                  className="propuesta-card__factura-label"
                  data-testid={`factura-propuesta-cliente-condicion-${mensajeId}`}
                >
                  {condicionIva}
                </span>
              )}
              {delRegistro && (
                <span
                  className="propuesta-card__factura-label"
                  data-testid={`factura-propuesta-cliente-registro-${mensajeId}`}
                >
                  De tu registro de clientes
                </span>
              )}
            </div>
          </div>
        )}

        {propuesta.items.map((item, indice) => (
          <div key={`${item.descripcion}-${indice}`} className="propuesta-card__factura-row">
            <span className="propuesta-card__factura-valor">{item.descripcion}</span>
            <span className="propuesta-card__factura-label">
              {item.cantidad} × {item.precioUnitario}
            </span>
          </div>
        ))}

        <p className="propuesta-card__factura-total" data-testid="factura-propuesta-total">
          Total: {propuesta.total}
        </p>

        {(lista || pregunta != null) && ambiente !== undefined && (
          <p className="propuesta-card__aviso" data-testid={`factura-propuesta-ambiente-${ambiente ?? 'desconocido'}`}>
            {textoDeAmbiente(ambiente)}
          </p>
        )}

        {frenada?.avisoNoSalio && !enviando && !enDuda && (
          <p className="propuesta-card__aviso" data-testid="factura-propuesta-no-salio" role="alert">
            {frenada.avisoNoSalio}
          </p>
        )}

        {pregunta != null && (
          <p className="propuesta-card__aviso" data-testid="factura-propuesta-repetida" role="alert">
            {pregunta}
          </p>
        )}

        {motivo != null && (
          <p className="propuesta-card__aviso propuesta-card__aviso--error" data-testid="factura-propuesta-error">
            {motivo}
          </p>
        )}

        {lista && (
          <p className="propuesta-card__aviso" data-testid="factura-propuesta-aviso-anulacion">
            {AVISO_FACTURA_ANULACION}
          </p>
        )}

        {(lista || pregunta != null) && !cambio ? (
          <>
            <Button
              variant="primary"
              onClick={() => void emitir()}
              disabled={ambiente === undefined || enviando || cancelando}
              data-testid="factura-propuesta-emitir"
            >
              {enviando ? 'Emitiendo…' : pregunta != null ? ETIQUETA_EMITIR_OTRA : frenada?.avisoNoSalio ? ETIQUETA_REINTENTAR : 'Emitir la factura'}
            </Button>
            {pregunta != null && (
              <Button
                variant="cancel"
                onClick={() => void eraLaMismaFactura()}
                disabled={enviando || cancelando}
                data-testid="factura-propuesta-cancelar"
              >
                {ETIQUETA_ERA_LA_MISMA}
              </Button>
            )}
          </>
        ) : (
          onCompletarAMano != null && (
            <Button
              variant="primary"
              onClick={() => onCompletarAMano(propuesta.facturaId)}
              data-testid="factura-propuesta-completar"
            >
              {cambio ? 'Revisar la factura' : 'Completar a mano'}
            </Button>
          )
        )}
      </Surface>
    </div>
  );
}
