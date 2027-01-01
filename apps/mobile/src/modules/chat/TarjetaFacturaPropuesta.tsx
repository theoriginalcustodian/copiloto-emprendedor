import { useEffect, useRef, useState } from 'react';
import { Text, View } from 'react-native';

import {
  ApiError,
  AVISO_ERA_LA_MISMA,
  AVISO_FACTURA_ANULACION,
  cancelarFactura,
  confirmacionTomada,
  confirmarConTokenFresco,
  crearTurno,
  esperarEcoDelSignal,
  esSesionCambiada,
  estadoFactura as consultarEstadoFactura,
  ETIQUETA_EMITIR_OTRA,
  ETIQUETA_ERA_LA_MISMA,
  ETIQUETA_REINTENTAR,
  etiquetaCondicionIva,
  FACTURA_CONSULTANDO,
  FACTURA_EMITIENDO,
  facturaSalio,
  firmaDeEstado,
  formatearCantidad,
  formatearImporteSinCentavosCero,
  guardarItem,
  MOTIVO_CAMBIO,
  MOTIVO_EN_DUDA,
  MOTIVO_OTRO_AMBIENTE,
  seSupoQueNoSalio,
  quitarItemYLeer,
  setCliente,
  setDatosVenta,
  textoDeAmbiente,
  textoDeRepetida,
  tituloDeFacturaNoEmitida,
  type ChatMessage,
  type DatosVentaInput,
  type EstadoFacturaResp,
  type FacturaPropuesta,
  type ReceptorInput,
} from '@copiloto/core';

import {
  OPCIONES_CONDICION_IVA_RECEPTOR,
  TIPO_DOC_CONSUMIDOR_FINAL,
} from '../facturacion/catalogos';
import { AccionesComprobante, DatosComprobante } from '../facturacion/comprobante';
import { nombreTipoComprobante } from '../facturacion/etiquetasComprobante';
import { derivarPasoVisible } from '../facturacion/maquinaEstado';
import { PasoCliente } from '../facturacion/PasoCliente';
import { PasoDatosVenta } from '../facturacion/PasoDatosVenta';
import { PasoItems } from '../facturacion/PasoItems';
import { FilaBotones } from '../../theme/glass/campos';
import {
  BotonLleno,
  BotonTexto,
  CifraResumen,
  DetalleFila,
  FilaResumen,
  FranjaAcciones,
  FranjaDatos,
  FranjaPrincipal,
  ResumenTarjeta,
  useLineaResumen,
} from '../../theme/ResumenTarjeta';
import { useTema } from '../../theme/ThemeProvider';
import { Recibo } from './Recibo';
import { TarjetaPropuestaShell } from './TarjetaPropuestaShell';

/**
 * `TarjetaFacturaPropuesta` — lo que el copiloto entendió de una factura dictada (hito 9), con
 * **Editar · Cancelar · Emitir la factura** (SM-H1, decisión D7, ADR-007).
 *
 * 🔴 **Se edita dentro de la card, y con los mismos pasos de `PantallaFacturacion`.** Hasta el 2026-11-02
 * esto era gate + handoff: «Completar a mano» sacaba del hilo. Lo que aquel docstring cuidaba sigue en
 * pie: no hay una segunda implementación de la carga ni de la firma. `PasoDatosVenta`, `PasoItems` y
 * `PasoCliente` son los mismos, las señales son las mismas y emitir sigue teniendo una sola puerta.
 *
 * 🔴 **Lo que se muestra sale del workflow, no del mensaje.** El artifact es la foto del momento en que
 * el agente armó la propuesta, y el borrador puede cambiar después: desde esta card, por chat o por voz.
 * La card lo relee al montar y cada `INTERVALO_RELECTURA_MS`, y sólo usa el artifact hasta tener la
 * primera lectura o si esa lectura falla. Por eso una factura cancelada por chat se apaga sola.
 *
 * 🔴 **Emitir compara antes de emitir.** Si el borrador no coincide con la última lectura, repinta y pide
 * revisar: lo que está en pantalla es lo que se emite. `FacturaWorkflow._token()` no alcanza para esto,
 * porque no ve descripciones ni nombres.
 *
 * 🔴 **`completa` se deriva de `faltantes.length === 0`, nunca viaja como bandera aparte** — misma
 * doctrina que `derivarPasoVisible` de `PantallaFacturacion`: el backend recalcula, el front deriva.
 *
 * 🔴 **`Emitir` confía en `confirmarConTokenFresco`**, que ya releva el token FRESCO y VERIFICA el
 * resultado releyendo el estado (disciplina de eco, §3.1 del contrato) — esta card no reimplementa
 * esa verificación, sólo confía en su `ConfirmarResultado.emitida`. Nunca dice "Factura emitida" si
 * ese booleano no vino en `true`.
 *
 * 🔴 **Emitida, la card muestra el COMPROBANTE, no un cartelito.** `ConfirmarResultado.estado` ya
 * trae el CAE, el número y el PDF; hasta el 2026-09-18 esta card los descartaba y decía sólo
 * *"Factura emitida."*, dejando al emprendedor sin el único dato que le sirve cuando el link vence.
 * `DatosComprobante`/`AccionesComprobante` son las MISMAS piezas de la pantalla de Facturación
 * (`../facturacion/comprobante`) — no una segunda presentación que puede divergir.
 *
 * 🔴 **Después de emitir se SIGUE poleando hasta `terminado`, y no es opcional.** El CAE existe unos
 * segundos antes que el PDF: el estado que devuelve `confirmarConTokenFresco` es el de justo después
 * del CAE, así que mostrar `AccionesComprobante` con eso pinta *"el PDF no está disponible"* sobre una
 * factura cuyo PDF aparece dos segundos más tarde. Es el bug medido en device con la factura N° 7
 * (CAE 86290619845862) y la razón por la que `PantallaFacturacion` corta por `terminado` y no por
 * `estado === 'emitida'`. Mientras no está terminado, la card lo DICE.
 *
 */

type Estado = 'mostrando' | 'emitida';
type PasoEditable = 'datos_venta' | 'items' | 'cliente';

/** Igual que el de `PantallaFacturacion`: la ventana entre el CAE y el PDF se mide en segundos. */
const INTERVALO_POLL_EMISION_MS = 1500;
/** Cada cuánto se entera la card de lo que pasó por chat o por voz. Se apaga en cuanto hay un estado final. */
const INTERVALO_RELECTURA_MS = 5000;
const PASOS_EDITABLES: readonly string[] = ['datos_venta', 'items', 'cliente'];

export interface TarjetaFacturaPropuestaProps {
  propuesta: FacturaPropuesta;
  /** GUARDM parte 2 — `mensaje.facturaResuelta`: ya se emitió. Cancelada no se persiste acá: lo dice el
   * workflow en cada lectura. */
  resuelto?: ChatMessage['facturaResuelta'];
  /** Persiste `facturaResuelta: true` en el mensaje (atada a `mensaje.id` por `ListaMensajes.tsx`).
   * Opcional: los tests que no verifican persistencia lo omiten sin romper nada. */
  onResolver?: () => void;
  testID?: string;
}

export function TarjetaFacturaPropuesta({
  propuesta,
  resuelto,
  onResolver,
  testID = 'factura-propuesta',
}: TarjetaFacturaPropuestaProps) {
  const tema = useTema();
  const linea = useLineaResumen();
  const facturaId = propuesta.facturaId;
  // GUARDM parte 2 — guard cross-remount: siembra sincrónicamente desde `resuelto` (patrón B), mismo
  // mecanismo que las otras 3 cards de propuesta. Sin esto, un remount tras emitir volvía a mostrar
  // el formulario de Emitir sobre una factura que YA se mandó.
  const [estado, setEstado] = useState<Estado>(resuelto ? 'emitida' : 'mostrando');
  const [ocupado, setOcupado] = useState(false);
  // `ocupado` también lo prenden Editar y Cancelar: el rótulo «Emitiendo…» no puede salir de ahí.
  const [enviando, setEnviando] = useState(false);
  const [motivo, setMotivo] = useState<string | null>(null);
  const [lectura, setLectura] = useState<EstadoFacturaResp | null>(null);
  // Hasta la primera lectura los botones no se pueden tocar: una card cancelada no muestra un Emitir activo.
  const [leyo, setLeyo] = useState(false);
  const [noDisponible, setNoDisponible] = useState(false);
  const [edicion, setEdicion] = useState<'menu' | PasoEditable | null>(null);
  /** La `repetida` con la que se dijo «Emitir otra igual»: una lectura atrasada que la traiga no vuelve a preguntar. */
  const [aceptada, setAceptada] = useState<number | null>(null);
  const [eraLaMisma, setEraLaMisma] = useState(false);
  const vivo = useRef(true);
  // Alguna confirmación de esta factura quedó sin respuesta: un fallo posterior no puede decir que no salió.
  const huboDuda = useRef(false);
  const resolvio = useRef(resuelto === true);
  const [turno] = useState(crearTurno);
  /** La lectura con la que se confirmó, o la primera: contra ella se sabe si un intento no salió. */
  const recuerdo = useRef<EstadoFacturaResp | null>(null);

  useEffect(() => {
    vivo.current = true;
    return () => {
      vivo.current = false;
    };
  }, []);

  function marcarEmitida() {
    setEstado('emitida');
    if (!resolvio.current) {
      resolvio.current = true;
      onResolver?.();
    }
  }

  function aplicar(nueva: EstadoFacturaResp) {
    if (!vivo.current) return;
    setLectura(nueva);
    // No salió y volvió a esperar (o a pedir un dato): se pregunta otra vez.
    if (seSupoQueNoSalio(nueva, recuerdo.current)) {
      recuerdo.current = nueva;
      huboDuda.current = false;
      setEstado('mostrando');
      setAceptada(null);
      setMotivo(null);
    } else {
      recuerdo.current ??= nueva;
    }
    // Confirmada acá o en otro lado: ya no se puede cambiar, el paso abierto se cierra.
    if (confirmacionTomada(nueva)) setEdicion(null);
    if (facturaSalio(nueva)) marcarEmitida();
  }

  /** Un fallo de red no cambia nada: la próxima lectura reintenta. Un 404 es que ya no existe. */
  async function releer(): Promise<EstadoFacturaResp | null> {
    const vale = turno.leer();
    if (!vale) return null;
    try {
      const nueva = await consultarEstadoFactura(facturaId);
      if (vale()) aplicar(nueva);
      return nueva;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404 && vivo.current) setNoDisponible(true);
      return null;
    }
  }

  // Al montar, también para poblar el comprobante al rehidratar ya emitida (CAE y PDF no viajan en el
  // mensaje). `propuesta.facturaId` no cambia entre renders de la MISMA card.
  useEffect(() => {
    void releer()
      .then((leida) => {
        // Marcada como resuelta antes de que el servidor la frenara, y editada después: se puede emitir.
        if (vivo.current && leida?.estado === 'esperando_confirmacion' && leida.tokenConfirmacion) setEstado('mostrando');
      })
      .finally(() => {
        if (vivo.current) setLeyo(true);
      });
  }, []);

  const pregunta = textoDeRepetida(lectura);
  // Frenada después de confirmar (o marcada como resuelta antes del freno): no salió, se pregunta.
  const frenada = pregunta != null && lectura?.repetida?.id !== aceptada;
  useEffect(() => {
    if (pregunta != null) setMotivo(null);
  }, [lectura?.repetida?.id]);
  // La frenó: la confirmación anterior ya no vale, aunque después se edite y la pregunta se vaya.
  useEffect(() => {
    if (frenada) setEstado('mostrando');
  }, [frenada]);

  // Confirmada desde acá, o por voz (lo dice el workflow). No quiere decir que haya salido.
  const confirmada = !frenada && (estado === 'emitida' || lectura?.estado === 'emitiendo');
  const terminada = lectura?.terminado === true;
  const rapida = confirmada && lectura != null;
  // Sigue leyendo hasta `terminado` — ver el docstring: el PDF llega después del CAE. Un fallo de red
  // puntual no aborta el loop; el próximo tick reintenta, también si todavía no hubo ninguna lectura.
  useEffect(() => {
    if (noDisponible || terminada) return;
    const intervalo = setInterval(
      () => void releer(),
      rapida ? INTERVALO_POLL_EMISION_MS : INTERVALO_RELECTURA_MS,
    );
    return () => clearInterval(intervalo);
  }, [noDisponible, terminada, rapida]);

  // Antes que «emitida»: `confirmarConTokenFresco` da `emitida:true` apenas el workflow toma la
  // confirmación, y ARCA todavía puede rechazarla.
  if (lectura?.estado === 'rechazada') {
    return (
      <Recibo
        testID={`${testID}-rechazada`}
        tono="tenue"
        titulo={`${tituloDeFacturaNoEmitida(lectura.motivoCodigo)}.`}
        nota={lectura.motivo?.trim() ? { texto: lectura.motivo } : undefined}
      />
    );
  }

  if (lectura?.estado === 'cancelada') {
    return (
      <Recibo
        testID={`${testID}-cancelada`}
        tono="tenue"
        titulo="Factura cancelada."
        nota={{ texto: eraLaMisma ? AVISO_ERA_LA_MISMA : 'No se mandó nada a ARCA.' }}
      />
    );
  }

  if (lectura != null && facturaSalio(lectura)) {
    return (
      <Recibo
        testID={`${testID}-emitida`}
        tono="exito"
        titulo={`${lectura.resultado != null ? nombreTipoComprobante(lectura.resultado.tipoCbte) : 'Factura'} emitida.`}
        nota={
          !lectura.terminado
            ? {
                texto: 'Estamos preparando el PDF. En unos segundos lo vas a poder abrir o compartir desde acá.',
                testID: `${testID}-preparando-pdf`,
              }
            : undefined
        }
      >
        <DatosComprobante estado={lectura} testID={`${testID}-emitida`} />
        {lectura.terminado && (
          <AccionesComprobante estado={lectura} testID={`${testID}-emitida`} />
        )}
      </Recibo>
    );
  }

  if (noDisponible && confirmada) {
    return (
      <Recibo
        testID={`${testID}-no-disponible`}
        tono="tenue"
        titulo="Esta factura ya no se consulta desde el chat."
        nota={{ texto: 'Si salió, está en Facturación. Fijate ahí antes de hacerla de nuevo.' }}
      />
    );
  }

  if (confirmada) {
    const aviso = lectura == null ? FACTURA_CONSULTANDO : FACTURA_EMITIENDO;
    return (
      <Recibo testID={`${testID}-emitiendo`} tono="tenue" titulo={aviso.titulo} nota={{ texto: aviso.nota }} />
    );
  }

  if (noDisponible) {
    return <Recibo testID={`${testID}-no-disponible`} tono="tenue" titulo="Esta factura ya no está disponible." />;
  }

  const emitir = () => turno.confirmar(emitirLoQueSeVe);

  async function emitirLoQueSeVe() {
    if (ocupado) return;
    setOcupado(true);
    setEnviando(true);
    setMotivo(null);
    try {
      const fresca = await consultarEstadoFactura(facturaId);
      const cambio = lectura == null || firmaDeEstado(fresca) !== firmaDeEstado(lectura);
      // Sin lectura previa la tarjeta decía «no pudimos confirmar»: eso es lo mostrado.
      const otroAmbiente = (lectura?.ambiente ?? null) !== (fresca.ambiente ?? null);
      aplicar(fresca);
      if (cambio) {
        // Si lo que cambió es que la frenó por repetida, la pregunta ya lo dice.
        const recienFrenada = textoDeRepetida(fresca) != null && fresca.repetida?.id !== lectura?.repetida?.id;
        if (!recienFrenada) {
          if (!otroAmbiente) setMotivo(MOTIVO_CAMBIO);
          // El aviso del servidor ya dice que no salió: no se repite.
          else if (!fresca.avisoNoSalio) setMotivo(MOTIVO_OTRO_AMBIENTE);
        }
        return;
      }
      recuerdo.current = fresca;
      const res = await confirmarConTokenFresco(facturaId, fresca);
      if (res.estado && (res.emitida || res.enDuda)) recuerdo.current = res.estado;
      if (res.enDuda) huboDuda.current = true;
      if (res.estado) aplicar(res.estado);
      if (res.emitida) {
        setAceptada(fresca.repetida?.id ?? null);
        marcarEmitida();
      } else if (
        res.motivo == null ||
        (res.motivo !== textoDeRepetida(res.estado) &&
          res.motivo !== res.estado?.avisoNoSalio &&
          !(res.otroAmbiente && res.estado?.avisoNoSalio))
      ) {
        setMotivo(res.motivo ?? 'No pudimos emitirla. Revisá el resumen antes de reintentar.');
      }
    } catch (error) {
      if (esSesionCambiada(error)) return;
      setMotivo(huboDuda.current ? MOTIVO_EN_DUDA : 'No pudimos emitirla. Probá de nuevo.');
    } finally {
      if (vivo.current) {
        setOcupado(false);
        setEnviando(false);
      }
    }
  }

  async function cancelar() {
    if (ocupado) return;
    setOcupado(true);
    setMotivo(null);
    const eraRepetida = pregunta != null;
    try {
      await cancelarFactura(facturaId);
      if (eraRepetida) setEraLaMisma(true);
      await releer();
    } catch {
      // 409: ya se emitió. Lo que mande es lo que diga el workflow, no el error.
      const nueva = await releer();
      if (eraRepetida && nueva?.estado === 'cancelada') setEraLaMisma(true); // entró y se perdió la respuesta
      if (nueva == null || !nueva.terminado) setMotivo('No pudimos cancelarla. Probá de nuevo.');
    } finally {
      if (vivo.current) setOcupado(false);
    }
  }

  async function abrirEdicion() {
    if (ocupado) return;
    setOcupado(true);
    setMotivo(null);
    const nueva = await releer();
    if (vivo.current) {
      setOcupado(false);
      if (nueva == null) {
        setMotivo('No pudimos abrir la factura. Probá de nuevo.');
      } else {
        const paso = derivarPasoVisible(nueva);
        // Con algo faltante va directo a ese dato; si no, elige qué cambiar.
        setEdicion(nueva.faltantes.length > 0 && PASOS_EDITABLES.includes(paso) ? (paso as PasoEditable) : 'menu');
      }
    }
  }

  /** Manda el cambio y espera su eco. `false` si falló: el paso sigue abierto y lo dice. */
  async function guardar(mandar: () => Promise<unknown>): Promise<EstadoFacturaResp | null> {
    const previo = lectura;
    setMotivo(null);
    try {
      await mandar();
      const { estado: nueva } = await esperarEcoDelSignal(facturaId, previo);
      aplicar(nueva);
      return nueva;
    } catch {
      if (vivo.current) setMotivo('No pudimos guardar el cambio. Probá de nuevo.');
      await releer();
      return null;
    }
  }

  /** Un dato de una vez: al guardar se vuelve a la card, salvo que el backend lo haya rechazado. */
  async function guardarYVolver(mandar: () => Promise<unknown>) {
    const previo = lectura;
    const nueva = await guardar(mandar);
    if (nueva != null && vivo.current && (nueva.motivo == null || nueva.motivo === previo?.motivo)) {
      setEdicion(null);
    }
  }

  /** Los cambios de ítems: el fallo sube y el aviso lo pone `PasoItems`, que conserva lo tipeado. */
  async function cambiarItems(
    cambio: (previo: EstadoFacturaResp) => Promise<EstadoFacturaResp | null>,
  ): Promise<EstadoFacturaResp | null> {
    if (lectura == null) throw new Error('no hay una factura leída');
    setMotivo(null);
    const nueva = await cambio(lectura);
    if (nueva) aplicar(nueva);
    return nueva;
  }

  async function actualizarItems(): Promise<EstadoFacturaResp> {
    const nueva = await releer();
    if (nueva == null) throw new Error('no se pudo releer');
    return nueva;
  }

  const textoMotivo = motivo != null && (
    <Text testID={`${testID}-error`} style={{ color: tema.color.peligro, fontSize: tema.tipo.chico }}>
      {motivo}
    </Text>
  );

  if (edicion != null && edicion !== 'menu' && lectura != null) {
    const volver = () => setEdicion(null);
    return (
      <TarjetaPropuestaShell testID={testID} aviso="Cambiá lo que haga falta. Todavía no la mandé.">
        <View style={{ gap: tema.espacio.md }}>
          {textoMotivo}
          {edicion === 'datos_venta' && (
            <PasoDatosVenta
              estado={lectura}
              onGuardar={(datos: DatosVentaInput) => guardarYVolver(() => setDatosVenta(facturaId, datos))}
              modoEdicion
              onVolverResumen={volver}
              testID={`${testID}-editar-datos-venta`}
            />
          )}
          {edicion === 'items' && (
            <PasoItems
              estado={lectura}
              onAgregar={(item) => cambiarItems((previo) => guardarItem(facturaId, item, previo))}
              onQuitar={(item, indice) => cambiarItems((previo) => quitarItemYLeer(facturaId, item, indice, previo))}
              onActualizar={actualizarItems}
              permiteEditar
              modoEdicion
              onVolverResumen={volver}
              testID={`${testID}-editar-items`}
            />
          )}
          {edicion === 'cliente' && (
            <PasoCliente
              estado={lectura}
              onGuardar={(receptor: ReceptorInput) => guardarYVolver(() => setCliente(facturaId, receptor))}
              modoEdicion
              onVolverResumen={volver}
              testID={`${testID}-editar-cliente`}
            />
          )}
        </View>
      </TarjetaPropuestaShell>
    );
  }

  const receptor = lectura?.receptor ?? null;
  const items = lectura?.items ?? propuesta.items;
  const total = lectura?.total ?? propuesta.total;
  const lista = (lectura?.faltantes ?? propuesta.faltantes).length === 0;
  const apagados = ocupado || !leyo;
  // Mientras se vuelve a emitir, o sin saber si entró, no se afirma que no salió.
  const noSalio = !enviando && !huboDuda.current ? (lectura?.avisoNoSalio ?? null) : null;

  const documento = receptor != null && receptor.tipoDoc !== TIPO_DOC_CONSUMIDOR_FINAL ? receptor.nroDoc : null;
  const nombreCliente = (
    receptor != null
      ? [receptor.nombre, documento]
      : [propuesta.cliente?.razonSocial, propuesta.cliente?.cuit]
  )
    .filter((v) => (v ?? '').trim() !== '')
    .join(' · ');
  // La condición de IVA y la marca «del registro» salen de lo que mandó el backend (D7), no se infieren
  // acá: la precarga trae la condición del REGISTRO, y de ella depende la letra A/B/C del encabezado.
  const condicionIva =
    receptor != null
      ? (OPCIONES_CONDICION_IVA_RECEPTOR.find((o) => o.valor === String(receptor.condicionIva))?.etiqueta ?? null)
      : etiquetaCondicionIva(propuesta.cliente?.condicionIva ?? null);
  // Cambiado el documento, ese dato ya no salió del registro: la marca diría algo falso.
  const delRegistro =
    propuesta.cliente?.delRegistro === true && (receptor == null || documento === propuesta.cliente.cuit);

  // Los importes llegan como número del servidor («50000»): se muestran como plata. Lo que no sea un número,
  // `formatearImporte` lo devuelve tal cual.
  const plata = (v: string) => formatearImporteSinCentavosCero(v);

  return (
    // Martin 14/11: el mismo lenguaje que las otras cards (`theme/ResumenTarjeta`) —título que nombra, total
    // grande, una franja por dato con su línea, «Emitir» lleno y el resto como texto—. Acá NO hay «Cambiar» por
    // fila: una factura se corrige por sus pasos, contra el servidor, y esa puerta sigue siendo «Editar».
    <TarjetaPropuestaShell
      testID={testID}
      titulo="Nueva factura"
      aviso={lista ? 'Todavía no se emitió nada.' : 'Todavía no se emitió nada. Falta completar algo antes de emitirla.'}
    >
      <ResumenTarjeta>
        <FranjaPrincipal>
          <CifraResumen testID={`${testID}-total-fila`} testIDTexto={`${testID}-total`} nombre="Total" texto={plata(total)} />
          {/* `fact-hitl` (mapeo 2026-10-12): «Factura C · ARCA». El tipo es el que manda el backend en la
              propuesta (`tipo_comprobante`) — no se escribe «C» a mano: según la condición fiscal del emisor
              puede ser otro. Sin tipo, sin rótulo. */}
          {propuesta.tipoComprobante != null && (
            <DetalleFila testID={`${testID}-tipo`}>{`Factura ${propuesta.tipoComprobante} · ARCA`}</DetalleFila>
          )}
        </FranjaPrincipal>

        {(nombreCliente !== '' || items.length > 0) && (
          <FranjaDatos>
            {nombreCliente !== '' && (
              <FilaResumen testID={`${testID}-cliente`} rotulo="Cliente" valor={nombreCliente}>
                {condicionIva != null && <DetalleFila testID={`${testID}-cliente-condicion`}>{condicionIva}</DetalleFila>}
                {/* 🔴 Lo único que le dice a quien va a emitir que está confirmando un CUIT/condición que no
                    tipeó: salieron de su registro de clientes. Sin la marca, el dato ajeno parece dictado. */}
                {delRegistro && (
                  <DetalleFila testID={`${testID}-cliente-registro`} acento>
                    De tu registro de clientes
                  </DetalleFila>
                )}
              </FilaResumen>
            )}

            {items.map((item, indice) => (
              <FilaResumen
                key={`${item.descripcion}-${indice}`}
                testID={`${testID}-item-${indice}`}
                separada={nombreCliente !== '' || indice > 0}
                rotulo={`Ítem ${indice + 1}`}
                valor={item.descripcion}
              >
                <DetalleFila>
                  {formatearCantidad(item.cantidad)} × {plata(item.precioUnitario)}
                </DetalleFila>
              </FilaResumen>
            ))}
          </FranjaDatos>
        )}

        {/* En qué ambiente sale, arriba de los botones. Antes de la primera lectura no se afirma nada. */}
        {lista && leyo && (
          <View style={{ paddingVertical: 12, borderTopWidth: 1, borderColor: linea }}>
            <Text
              testID={`factura-propuesta-ambiente-${lectura?.ambiente ?? 'desconocido'}`}
              style={{ color: lectura?.ambiente === 'prod' ? tema.color.peligro : tema.color.texto, fontSize: tema.tipo.chico }}
            >
              {textoDeAmbiente(lectura?.ambiente)}
            </Text>
          </View>
        )}

        {(lectura != null && lectura.faltantes.length > 0) || motivo != null || noSalio != null || lista ? (
          <View style={{ gap: tema.espacio.sm, paddingVertical: 12, borderTopWidth: 1, borderColor: linea }}>
            {lectura != null && lectura.faltantes.length > 0 && (
              <Text testID={`${testID}-faltantes`} style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
                {/* El backend manda un faltante por CAMPO, y varios comparten la misma frase. */}
                {[...new Set(lectura.faltantes.map((f) => f.mensaje))].join(' · ')}
              </Text>
            )}

            {noSalio != null && (
              <Text
                // Literal, como en web: así lo ve el control de paridad. Nadie pasa otro `testID` a esta tarjeta.
                testID="factura-propuesta-no-salio"
                accessibilityRole="alert"
                accessibilityLiveRegion="polite"
                style={{ color: tema.color.texto, fontSize: tema.tipo.base }}
              >
                {noSalio}
              </Text>
            )}

            {pregunta != null && (
              <Text
                testID={`${testID}-repetida`}
                accessibilityRole="alert"
                style={{ color: tema.color.texto, fontSize: tema.tipo.base }}
              >
                {pregunta}
              </Text>
            )}

            {textoMotivo}

            {lista && (
              <Text
                testID={`${testID}-aviso-anulacion`}
                style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}
              >
                {AVISO_FACTURA_ANULACION}
              </Text>
            )}
          </View>
        ) : null}

        {edicion === 'menu' ? (
          // El menú de qué editar: cuatro destinos parejos, siguen como píldoras.
          <View style={{ borderTopWidth: 1, borderColor: linea, paddingTop: 14 }}>
            <FilaBotones
              testID={`${testID}-botones`}
              botones={[
                { etiqueta: 'Datos de venta', onPress: () => setEdicion('datos_venta'), testID: `${testID}-menu-datos-venta` },
                { etiqueta: 'Ítems', onPress: () => setEdicion('items'), testID: `${testID}-menu-items` },
                { etiqueta: 'Cliente', onPress: () => setEdicion('cliente'), testID: `${testID}-menu-cliente` },
                { etiqueta: 'Volver', onPress: () => setEdicion(null), testID: `${testID}-menu-volver` },
              ]}
            />
          </View>
        ) : (
          // La acción que sigue va LLENA y primera: «Emitir» si está lista, «Editar» si falta algo. El resto, texto.
          <FranjaAcciones testID={`${testID}-botones`}>
            {lista ? (
              <BotonLleno
                testID={`${testID}-emitir`}
                etiqueta={enviando ? 'Emitiendo…' : pregunta != null ? ETIQUETA_EMITIR_OTRA : lectura?.avisoNoSalio ? ETIQUETA_REINTENTAR : 'Emitir la factura'}
                deshabilitado={apagados}
                onPress={() => void emitir()}
              />
            ) : (
              <BotonLleno testID={`${testID}-editar`} etiqueta="Editar" deshabilitado={apagados} onPress={() => void abrirEdicion()} />
            )}
            {lista && (
              <BotonTexto testID={`${testID}-editar`} etiqueta="Editar" deshabilitado={apagados} onPress={() => void abrirEdicion()} />
            )}
            <BotonTexto
              testID={`${testID}-cancelar`}
              etiqueta={pregunta != null ? ETIQUETA_ERA_LA_MISMA : 'Cancelar'}
              deshabilitado={apagados}
              onPress={() => void cancelar()}
            />
          </FranjaAcciones>
        )}
      </ResumenTarjeta>
    </TarjetaPropuestaShell>
  );
}
