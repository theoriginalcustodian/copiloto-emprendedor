import { forwardRef, memo, useCallback, useContext, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { ScrollView } from 'react-native';
import { FlatList } from 'react-native-gesture-handler';
import type { ListRenderItemInfo, NativeScrollEvent, NativeSyntheticEvent } from 'react-native';

import { ArrastreCuerpoContext, TOLERANCIA_TOPE } from '../../shell/arrastreCuerpo';

import {
  avisosDeEnvio,
  bloqueoDeCorreccion,
  idOriginal,
  nombreDeTarjeta,
  tarjetasAbiertas,
  type PatchTarjeta,
  type AvisoDeEnvio,
  clasificarChoices,
  desenlaceGate,
  type DesenlaceGate,
  leerArtefactoEnlace,
  leerClientePropuesto,
  leerDatosNegocio,
  leerFacturaPropuesta,
  leerLinkDeCobro,
  leerGastoPropuesto,
  leerRecibo,
  leerIngresoPropuesto,
  leerPresupuestoPropuesto,
  leerSugerenciaArmarFactura,
  ROTULO_VOLVER_AL_TABLERO,
  formatearHoraDeMensaje,
  idMensajeSinConfirmar,
  mapearGate,
  sanitizarHitlRespondido,
  separadoresDeDia,
  type ChatMessage,
  type DetalleGate,
  type Gate,
  type SendStatus,
} from '@copiloto/core';

import { Marca } from '../../theme/Marca';
import { LogoMarca, hayLogoDe } from '../apps/LogoMarca';
import { RodilloEjemplos } from './RodilloEjemplos';
import { BotonLleno, BotonTexto, FranjaAcciones } from '../../theme/ResumenTarjeta';
import { useTema } from '../../theme/ThemeProvider';
import { Burbuja } from './Burbuja';
import { TarjetaChat } from './TarjetaChat';
import { ChipArmarFactura } from './ChipArmarFactura';
import { ChipsDesambiguacion } from './ChipsDesambiguacion';
import { Recibo } from './Recibo';
import { TarjetaArtefacto } from './TarjetaArtefacto';
import { TarjetaLinkDeCobro } from './TarjetaLinkDeCobro';
import { TarjetaClientePropuesto } from './TarjetaClientePropuesto';
import { TarjetaDatosNegocio } from './TarjetaDatosNegocio';
import { TarjetaFacturaPropuesta } from './TarjetaFacturaPropuesta';
import { TarjetaGastoPropuesto } from './TarjetaGastoPropuesto';
import { TarjetaIngresoPropuesto } from './TarjetaIngresoPropuesto';
import { TarjetaPresupuestoPropuesto } from './TarjetaPresupuestoPropuesto';
import { TarjetaPropuestaTerminal } from './TarjetaPropuestaShell';
import { anotarPreguntaCerrada, borradorDe } from './tarjetasMontadas';
import { FilaBotones } from '../../theme/glass/campos';
import { ACOMODAR_MS } from '../../theme/glass/campos/ScrollFormulario';

/**
 * El contrato, debajo del rodillo. Es lo único fijo del vacío.
 *
 * ⚠️ Antes acá había un párrafo que enumeraba capacidades («mandar un mail, buscar algo en tus
 * archivos, revisar tus métricas, o cobrar con MercadoPago»). Esa lista la muestra ahora el
 * rodillo, con ejemplos DICHOS como los diría el usuario en vez de un catálogo de funciones — que
 * es lo que el prototipo hace. Lo que queda es la promesa de que nada se ejecuta a tus espaldas.
 */
const TEXTO_VACIO = 'Antes de ejecutar algo importante, te lo muestro para que lo confirmes.';

export interface ListaMensajesProps {
  messages: ChatMessage[];
  /**
   * `hitl (a.4)` — «Volver al tablero →» DENTRO del recibo (prototipo `index.html:2774`): cierra el ciclo
   * de un aviso (la tarjeta queda `hecha`, ver `CierreAviso`). Ausente = los recibos no llevan salida
   * (el chat sin aviso de origen, Soporte). Lo pasa `ChatView` sólo cuando hay un aviso entrante.
   * Tiene que ser ESTABLE (`useCallback`): `FilaMensaje` es `memo` y lo recibe por fila.
   */
  onVolverDelRecibo?: () => void;
  /**
   * Cuántos mensajes tenía la conversación cuando el aviso entró. Sólo los recibos de los mensajes
   * POSTERIORES (índice >= este número) llevan la salida: un recibo viejo de otra tarea que vive en el
   * historial no es el resultado de ESTE aviso, y cerrar la tarjeta desde él sería inventar un resultado.
   * Sin este número, ningún recibo lleva la salida aunque `onVolverDelRecibo` exista.
   */
  volverDesdeIndice?: number;
  /**
   * Ejemplos del rodillo del estado vacío. Ausente = los del chat (`EJEMPLOS_CHAT`, sin cambio para
   * `ChatView`/`MicFuncion`); `[]` = no se monta el rodillo. Soporte pasa `[]`: no tiene ejemplos propios
   * y el prototipo tampoco los define, así que no hereda los de gasto/facturación/cobro.
   */
  ejemplos?: readonly string[];
  /**
   * Qué se pinta cuando no hay mensajes. `completo` (default) = el vacío del chat: isotipo de 96,
   * «¿En qué te ayudo?», rodillo y la promesa de confirmación. `ninguno` = nada: la pantalla ya dice
   * quién es por otro lado (Soporte lo pone en `encabezadoExtra`), y repetirlo pinta dos isotipos y la
   * identidad del chat general en una pantalla que no es el chat. Es una variante y no tres strings
   * sueltos a propósito: cada pantalla que se monte sobre esta lista elegiría copy nuevo sin revisión.
   */
  vacio?: 'completo' | 'ninguno';
  /**
   * Lo que va DESPUÉS del último mensaje, dentro del scroll (`ListFooterComponent`). Existe para que Soporte
   * cuelgue la tarjeta de su ticket al final del hilo sin que `ListaMensajes` sepa de tickets: es un slot,
   * no una variante. Ausente = nada (el chat general no pasa nada, sin cambio).
   */
  pie?: ReactElement;
  /**
   * SM-N25 — alto que el dock (campo + mic) FLOTANTE tapa sobre el borde inferior de la lista. La lista llega hasta
   * el borde de la pantalla y corre POR DEBAJO del dock; este padding sólo garantiza que el último mensaje se
   * pueda scrollear hasta quedar libre del campo. Ausente = 0 (Soporte y los demás montajes no cambian).
   */
  margenInferior?: number;
  /** Lo que tapa por arriba la pestaña de vidrio del panel: el hilo arranca debajo y al scrollear pasa por detrás. */
  margenSuperior?: number;
  /**
   * El estado del ÚLTIMO envío (`useChat().estado.sendStatus`). Decide si el último mensaje propio ya se
   * puede rotular «✓✓ recibido» (fact-voz d): en `sending`/`error` el servidor no lo aceptó. Ausente = se
   * asume que nada está en vuelo (los tests y pantallas que no tienen envío no cambian).
   */
  sendStatus?: SendStatus;
  /** `opts.payload` viaja hasta `useChat().send` — queda disponible para un gate futuro que necesite
   * mandar datos extra junto con la confirmación (ver `SendOptions.payload` en `useChat.ts`). Ningún
   * gate de este sprint lo usa todavía.
   * `opts.displayText` (BL-D4) — el label que el usuario vio y tocó (`gate.confirmLabel`/
   * `cancelLabel`); `useChat().send` lo pinta en la burbuja optimista en vez del `value` técnico.
   * `opts.hitlMessageId` (H-A4-9) — el `id` de la card HITL que se está respondiendo; `useChat().send`
   * lo usa para marcar esa card `hitlRespondido` (persistido, sobrevive a un reload). */
  onChoice: (
    value: string,
    opts?: { payload?: Record<string, unknown> | null; displayText?: string; hitlMessageId?: string },
  ) => void;
  /** GUARDM parte 2 — `useChat().marcarCardResuelta`. Persiste el estado terminal de cualquiera de
   * las 5 cards de propuesta (gasto/ingreso/cliente/factura/presupuesto) en el mensaje que la trae,
   * para que sobreviva a un remount (scroll, recarga del hilo, reabrir la app) sin volver a mostrarse
   * editable. `FilaMensaje` la ata al `mensaje.id` de cada card antes de pasarla — las cards mismas
   * nunca conocen ningún id, sólo llaman `onResolver(patch)`.
   * Opcional: `PantallaSoporte.tsx` (hilo de soporte) y algún test montan `ListaMensajes` sin ninguna
   * de las 5 cards de propuesta posibles en sus mensajes — ahí no hay nada que persistir y no vale
   * forzarles un callback que nunca van a necesitar. Sin ella, `FilaMensaje` usa un no-op. */
  /** El botón de una pregunta de la app. */
  onResponder?: (mensajeId: string, tarjetaId: string) => void;
  onResolverTarjeta?: (mensajeId: string, patch: PatchTarjeta) => void;
}

/**
 * El detalle ESTRUCTURADO del gate (`card.detalle`, C-D3): título, filas, cuerpo citado y nota. Sale de
 * los `arguments` que se van a ejecutar, así que es lo que quien confirma está aprobando — por eso la
 * `cita` va ENTERA (un mail truncado no es lo que se manda). Reemplaza al nombre/monto/markdown sueltos.
 */
function DetalleConfirmacion({ detalle }: { detalle: DetalleGate }) {
  const tema = useTema();
  return (
    <View testID="confirmacion-detalle" style={{ gap: tema.espacio.sm }}>
      <Text
        testID="confirmacion-detalle-titulo"
        style={{ color: tema.color.texto, fontSize: tema.tipo.base, fontWeight: '700' }}
      >
        {detalle.titulo}
      </Text>
      {detalle.filas.map((fila, i) => (
        <View key={`${i}-${fila.clave}`} testID="confirmacion-detalle-fila" style={{ gap: 2 }}>
          <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>{fila.clave}</Text>
          <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base, fontWeight: '600' }}>
            {fila.valor}
          </Text>
          {fila.sub != null && (
            <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>{fila.sub}</Text>
          )}
        </View>
      ))}
      {detalle.cita != null && (
        <View
          style={{
            borderLeftWidth: 3,
            borderLeftColor: tema.color.acento,
            paddingLeft: tema.espacio.sm,
          }}
        >
          <Text
            testID="confirmacion-detalle-cita"
            style={{
              color: tema.color.texto,
              fontSize: tema.tipo.base,
              lineHeight: Math.round(tema.tipo.base * 1.4),
            }}
          >
            {detalle.cita}
          </Text>
        </View>
      )}
      {detalle.nota != null && (
        <Text testID="confirmacion-detalle-nota" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
          {detalle.nota}
        </Text>
      )}
    </View>
  );
}

interface TarjetaConfirmacionProps {
  gate: Gate;
  onConfirm: () => void;
  onCancel: () => void;
}

const TITULO_DESENLACE: Record<DesenlaceGate, string> = {
  confirmado: 'Confirmado',
  cancelado: 'No lo hicimos',
  indeterminado: 'Respondida en el chat',
};

/**
 * Tarjeta del gate de confirmación genérico (`mapearGate`, `@copiloto/core/chat`) — cualquier reply
 * cuyos `choices` sean exactamente el par confirmar/cancelar (ej. "vas a mandar este mail a Juan,
 * ¿confirmás?"). Fork ADAPTADO del `TarjetaRevisionClinica` de DocuMed
 * (`_staging/documed/apps/mobile/src/modules/chat/ListaMensajes.tsx`) — no un port literal:
 *
 * 🔴 **El origen la hacía un textarea EDITABLE** (el médico corregía el markdown de una nota clínica
 * antes de firmarla). Acá no hay nada de negocio que el usuario deba re-escribir a mano: la
 * confirmación de negocio real de este producto (ver `apps/copiloto-web/src/modules/chat/
 * HitlCard.tsx`, ya en producción) es de SOLO LECTURA — el usuario lee lo que el copiloto va a hacer
 * y aprieta Confirmar o Cancelar, nunca edita el texto. Portar el textarea tal cual habría sido
 * clonar una UX pensada para "corregir un borrador clínico" a un dominio donde no existe ese borrador
 * -- jerga sin equivalente natural, justo lo que la consigna de terminología pide evitar. Por eso acá
 * `gate.markdown` se muestra como texto plano, no editable.
 */
function TarjetaConfirmacion({ gate, onConfirm, onCancel }: TarjetaConfirmacionProps) {
  const tema = useTema();

  // Ya respondida (H-A4-9, persistida en `hitlRespondido`): el estado terminal es un `Recibo`, no la
  // card atenuada. Así la card resuelta dice qué pasó, y no hay botones que parezcan activos.
  const desenlace = desenlaceGate(gate);
  if (desenlace) {
    return (
      <Recibo
        testID="tarjeta-confirmacion"
        tono={desenlace === 'confirmado' ? 'exito' : 'tenue'}
        titulo={TITULO_DESENLACE[desenlace]}
      />
    );
  }

  // Martin 14/11: la misma superficie que el resto de las cards del hilo (`TarjetaChat`, blanca y opaca) en vez
  // del vidrio "informe". Sigue siendo ocluyente: el chat de atrás no se lee a través de donde se confirma.
  return (
    <TarjetaChat
      testID="tarjeta-confirmacion"
      style={
        gate.riesgo?.irreversible
          ? { ...styles.tarjetaGate, borderWidth: 1, borderColor: tema.color.peligro }
          : styles.tarjetaGate
      }
    >
      <View style={[styles.contenidoGate, { gap: tema.espacio.sm }]}>
        <View style={styles.encabezadoGate}>
          {gate.service != null && hayLogoDe(gate.service) ? (
            <LogoMarca servicio={gate.service} tamano={20} testID="tarjeta-confirmacion-logo" />
          ) : (
            <View
              testID="tarjeta-confirmacion-punto"
              style={{ width: 8, height: 8, borderRadius: 8, backgroundColor: tema.color.acento }}
            />
          )}
          <Text
            testID="tarjeta-confirmacion-servicio"
            style={{ color: tema.color.texto, fontSize: tema.tipo.base, fontWeight: '700', flex: 1 }}
          >
            {gate.service ? gate.label : 'Confirmá antes de continuar'}
          </Text>
          {gate.riesgo && (
            <Text
              testID="tarjeta-confirmacion-riesgo"
              style={{
                color: gate.riesgo.tono === 'danger' ? tema.color.peligro : tema.color.texto,
                fontSize: tema.tipo.base - 2,
                fontWeight: '700',
              }}
            >
              {gate.riesgo.badge}
            </Text>
          )}
        </View>
        {gate.detalle ? (
          // Con `detalle` (C-D3) el backend ya dijo QUÉ se aprueba, estructurado: las filas traen el
          // «Para» y el «Importe», así que el nombre/monto/markdown sueltos de abajo no se repiten.
          <DetalleConfirmacion detalle={gate.detalle} />
        ) : (
          <>
            {gate.name && (
              <Text testID="tarjeta-confirmacion-para" style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
                Para: <Text style={{ fontWeight: '700' }}>{gate.name}</Text>
              </Text>
            )}
            {gate.amount && (
              <Text testID="tarjeta-confirmacion-monto" style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
                Monto: <Text style={{ fontWeight: '700' }}>{`$${gate.amount}`}</Text>
              </Text>
            )}
            <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base, lineHeight: Math.round(tema.tipo.base * 1.4) }}>
              {gate.markdown}
            </Text>
          </>
        )}
        {gate.riesgo?.irreversible && (
          <Text
            testID="tarjeta-confirmacion-irreversible"
            accessibilityRole="alert"
            style={{ color: tema.color.peligro, fontSize: tema.tipo.base, fontWeight: '600' }}
          >
            No se puede deshacer · queda público
          </Text>
        )}
        {/* Martin 14/11: como en las otras cards — la acción que confirma LLENA y primera a la izquierda, cancelar
            como texto al lado. Antes eran dos botones parejos a lo ancho. */}
        <FranjaAcciones testID="tarjeta-confirmacion-acciones">
          <BotonLleno testID="tarjeta-confirmacion-confirmar" etiqueta={gate.confirmLabel} onPress={onConfirm} />
          <BotonTexto testID="tarjeta-confirmacion-cancelar" etiqueta={gate.cancelLabel} onPress={onCancel} />
        </FranjaAcciones>
      </View>
    </TarjetaChat>
  );
}

interface FilaMensajeProps {
  mensaje: ChatMessage;
  onChoice: ListaMensajesProps['onChoice'];
  onResolverTarjeta: ListaMensajesProps['onResolverTarjeta'];
  onResponder?: (mensajeId: string, tarjetaId: string) => void;
  /** De qué mensaje sale la clave de reintento: el primero de una cadena de correcciones. */
  idClave?: string;
  /** Por qué esta corrección no ofrece guardar. */
  bloqueo?: string | null;
  /** fact-voz (d) — este mensaje es el propio sin confirmar (envío en vuelo o fallido): sin «recibido». */
  sinConfirmar?: boolean;
  /** Qué decir bajo un mensaje propio que falló (`avisosDeEnvio`). */
  aviso?: AvisoDeEnvio | null;
  /** hitl (a.4) — sólo si ESTE recibo es resultado del aviso en curso (lo decide la lista). */
  onVolverDelRecibo?: () => void;
  /** SM-D1 — es el último mensaje del hilo: sólo ahí un `choices` sigue esperando respuesta. */
  ultimo?: boolean;
}

/**
 * Una fila de la lista — el mismo árbol de decisión que antes (gasto/cliente/ingreso/presupuesto/
 * factura propuestos -> gate confirmar/cancelar -> burbuja lisa), ahora aislado en su propio
 * componente memoizado. Con `ScrollView` + `.map` daba igual: React re-renderizaba las 300 filas
 * en cada mensaje nuevo porque todas vivían en un solo árbol. `FlatList` sólo re-renderiza lo que
 * cambia SI el `renderItem` no es una arrow function inline (si lo fuera, `React.memo` no podría
 * comparar props y memoizar no serviría de nada) — de ahí que viva afuera, no inline en el JSX.
 */
/** Lo que las cuatro tarjetas que se guardan reciben del mensaje, además de su resolución. */
function alta(
  mensaje: ChatMessage,
  idClave: string | undefined,
  onResolverTarjeta: NonNullable<ListaMensajesProps['onResolverTarjeta']>,
) {
  return {
    idClave,
    altaSinConfirmar: mensaje.altaSinConfirmar,
    onAltaSinConfirmar: (si: boolean) => onResolverTarjeta(mensaje.id, { altaSinConfirmar: si ? true : undefined }),
  };
}

/** Lo que la app contesta bajo un mensaje. Los botones esperan a que la pantalla se acomode. */
function NotaDeRespuesta({
  nota,
  onElegir,
}: {
  nota: NonNullable<ChatMessage['nota']>;
  onElegir: (tarjetaId: string) => void;
}) {
  const tema = useTema();
  const [quieta, setQuieta] = useState(false);
  const hayOpciones = (nota.opciones?.length ?? 0) > 0;
  useEffect(() => {
    if (!hayOpciones) return;
    const t = setTimeout(() => setQuieta(true), ACOMODAR_MS);
    return () => {
      clearTimeout(t);
      anotarPreguntaCerrada();
    };
  }, [hayOpciones]);
  return (
    <View testID="chat-nota" style={{ alignSelf: 'flex-end', maxWidth: '82%', gap: 6, marginTop: 6 }}>
      <Text accessibilityRole="alert" style={{ color: tema.color.texto, fontSize: tema.tipo.chico }}>
        {nota.texto}
      </Text>
      {hayOpciones && (
        <FilaBotones
          testID="chat-nota-opciones"
          botones={nota.opciones!.map((o) => ({
            etiqueta: o.etiqueta,
            onPress: () => onElegir(o.id),
            deshabilitado: !quieta,
            testID: `chat-nota-opcion-${o.id}`,
          }))}
        />
      )}
    </View>
  );
}

const FilaMensaje = memo(function FilaMensaje({
  mensaje,
  onResponder,
  idClave,
  bloqueo = null,
  onChoice,
  onResolverTarjeta = () => {},
  sinConfirmar = false,
  aviso = null,
  onVolverDelRecibo,
  ultimo = false,
}: FilaMensajeProps) {
  if (mensaje.role === 'user') {
    // El dictado del emprendedor SIEMPRE llega acá, antes de toda rama de card: lo que una card reemplaza es
    // el render del mensaje del ASISTENTE, nunca el del usuario.
    return (
      <>
        <Burbuja
          role="user"
          text={mensaje.text}
          porVoz={mensaje.porVoz}
          recibido={!sinConfirmar && !mensaje.noEnviado && !mensaje.sinAcuse && !mensaje.soloLocal}
          hora={formatearHoraDeMensaje(mensaje.creadoEn)}
          aviso={aviso}
        />
        {mensaje.nota && <NotaDeRespuesta nota={mensaje.nota} onElegir={(id) => onResponder?.(mensaje.id, id)} />}
      </>
    );
  }

  if (mensaje.reemplazadaPor) {
    return <TarjetaPropuestaTerminal testID="tarjeta-corregida" tono="tenue" texto="Corregida más abajo." />;
  }
  if (bloqueo != null) {
    return <TarjetaPropuestaTerminal testID="tarjeta-bloqueada" tono="tenue" texto={bloqueo} />;
  }

  // El gasto dictado va ANTES del gate: es una card propia y no lleva `choices`, así que
  // `mapearGate` la ignoraría y caería en `Burbuja` — el emprendedor vería el texto del
  // copiloto y ningún lugar donde corregir el monto.
  const propuesta = leerGastoPropuesto(mensaje.card);
  if (propuesta) {
    // GUARDM parte 2 — `resuelto` viene de `mensaje.gastoResuelto` (mismo criterio que
    // `gate.respondido` viniendo de `mensaje.hitlRespondido` más abajo); `onResolver` ya llega atado
    // a ESTE `mensaje.id` para el guard. `mensajeId` SÍ se pasa (IDEM-gasto/BL-V33): la card lo usa
    // sólo para derivar la `idemKey` de `FormularioGasto`, no para el guard cross-remount de arriba.
    return (
      <TarjetaGastoPropuesto
        propuesta={propuesta}
        resuelto={mensaje.gastoResuelto}
        mensajeId={mensaje.id}
        {...alta(mensaje, idClave, onResolverTarjeta)}
        onResolver={(patch) => onResolverTarjeta(mensaje.id, { gastoResuelto: patch })}
      />
    );
  }

  // Mismo motivo que el gasto: `cliente_propuesto` no lleva `choices`, así que `mapearGate` la
  // ignoraría y esto caería en `Burbuja` — se vería el texto del copiloto y ningún lugar donde
  // corregir el nombre que el LLM entendió mal.
  const clientePropuesto = leerClientePropuesto(mensaje.card);
  if (clientePropuesto) {
    // 🔴 `mensaje.text` VIAJA a la card. La card reemplaza a la burbuja, así que lo que no se
    // pase acá no se ve nunca — y ahí es donde el backend explica un documento que no cierra.
    return (
      <TarjetaClientePropuesto
        propuesta={clientePropuesto}
        texto={mensaje.text}
        resuelto={mensaje.clienteResuelto}
        mensajeId={mensaje.id}
        {...alta(mensaje, idClave, onResolverTarjeta)}
        onResolver={(patch) => onResolverTarjeta(mensaje.id, { clienteResuelto: patch })}
      />
    );
  }

  // `ingreso_propuesto` — CONFIRMADO en device (hito 8, PR#111/#112).
  const ingresoPropuesto = leerIngresoPropuesto(mensaje.card);
  if (ingresoPropuesto) {
    return (
      <TarjetaIngresoPropuesto
        propuesta={ingresoPropuesto}
        resuelto={mensaje.ingresoResuelto}
        mensajeId={mensaje.id}
        {...alta(mensaje, idClave, onResolverTarjeta)}
        onResolver={(patch) => onResolverTarjeta(mensaje.id, { ingresoResuelto: patch })}
      />
    );
  }

  // 🔴 [kind resuelto SM-N39 2026-11-03: `tool_catalog.py:1004` lo emite] — `data` ya está confirmada (contrato §2.4 de
  // Presupuestos). Si backend nunca mandara este `kind`, esta rama no dispara y cae a `Burbuja`.
  const presupuestoPropuesto = leerPresupuestoPropuesto(mensaje.card);
  if (presupuestoPropuesto) {
    return (
      <TarjetaPresupuestoPropuesto
        propuesta={presupuestoPropuesto}
        mensajeId={mensaje.id}
        resuelto={mensaje.presupuestoResuelto}
        {...alta(mensaje, idClave, onResolverTarjeta)}
        onResolver={(patch) => onResolverTarjeta(mensaje.id, { presupuestoResuelto: patch })}
      />
    );
  }

  // 🔴 [kind resuelto SM-N39 2026-11-03: `tool_catalog.py:1685` lo emite] — `data` ya está confirmada (contrato de hito
  // 9 §2.1). Si backend nunca mandara `factura_propuesta`, esta rama no dispara y cae a `Burbuja`.
  const facturaPropuesta = leerFacturaPropuesta(mensaje.card);
  if (facturaPropuesta) {
    return (
      <TarjetaFacturaPropuesta
        propuesta={facturaPropuesta}
        resuelto={mensaje.facturaResuelta}
        onResolver={() => onResolverTarjeta(mensaje.id, { facturaResuelta: true })}
      />
    );
  }

  // `payment_link` — el link que `mp_charge` ya generó (BL-F2). Sin `url` no hay card y cae a `Burbuja`.
  //
  // 🔴 Acá la card va SOLA, sin la burbuja del asistente (a diferencia de `datos_negocio`, abajo), y es a
  // propósito — `cobro-voz` #5 del veredicto del chat, ENMIENDA FUNDADA:
  //  · el `kind` `payment_link` ES el contenido: la card trae monto, concepto y Compartir/Abrir, que es el DoD
  //    de BL-F2. Un «acá está el link» arriba del link sería redundante.
  //  · el prototipo no modela esta tarjeta en el hilo (0 hits de `Compartir`/`Abrir`/`artefacto`/`init_point`
  //    en `index.html`, con control positivo en `cobrar`); `datos_negocio` sí lleva burbuja + card porque ahí
  //    hay referencia de prototipo y su comentario la cita.
  //  · el dictado del emprendedor no se pierde: la rama `role === 'user'` de arriba lo pinta antes de
  //    cualquier card. Lo que esta rama reemplaza es el texto del COPILOTO.
  // Si alguien ve dos ramas vecinas con tratamiento distinto: es esto, no un descuido.
  const linkDeCobro = leerLinkDeCobro(mensaje.card);
  if (linkDeCobro) {
    return <TarjetaLinkDeCobro link={linkDeCobro} />;
  }

  // `datos_negocio` — la respuesta de lectura a «¿cuánto entró este mes?» (preg-datos, C-D5). Burbuja con
  // el texto del agente + la card con las cifras debajo (igual que el prototipo y que la web). Sin
  // `titulo` o sin ninguna cifra legible el parser devuelve `null` y cae a la `Burbuja` de siempre.
  const datosNegocio = leerDatosNegocio(mensaje.card);
  if (datosNegocio) {
    return (
      <View style={{ gap: 8 }}>
        <Burbuja role="assistant" text={mensaje.text} />
        <TarjetaDatosNegocio datos={datosNegocio} />
      </View>
    );
  }

  // BL-J9 — `sugerencia_armar_factura`: burbuja con el texto + chip que abre el gate de factura.
  const sugerenciaFactura = leerSugerenciaArmarFactura(mensaje.card);
  if (sugerenciaFactura) {
    return (
      <View style={{ gap: 8 }}>
        <Burbuja role="assistant" text={mensaje.text} />
        <ChipArmarFactura sugerencia={sugerenciaFactura} />
      </View>
    );
  }

  // `recibo` (C-D3, piloto Gmail) — la acción confirmada se EJECUTÓ bien. La card final no lleva `kind`
  // ni `choices`, así que `mapearGate` la ignora: va ANTES de él. 🔴 La señal es la presencia de
  // `card.recibo`, no `confirmed_tool.status === 'ok'` ni el texto: sin `recibo` no se pinta «Mandado a…».
  const recibo = leerRecibo(mensaje.card);
  if (recibo) {
    return (
      <View style={{ gap: 8 }}>
        <Burbuja role="assistant" text={mensaje.text} />
        <Recibo
          testID="recibo-ejecutado"
          tono="exito"
          titulo={recibo.titulo}
          detalle={recibo.meta != null ? [recibo.meta] : undefined}
          enlace={
            onVolverDelRecibo != null
              ? {
                  texto: `${ROTULO_VOLVER_AL_TABLERO} →`,
                  onPress: onVolverDelRecibo,
                  testID: 'recibo-ejecutado-volver',
                }
              : undefined
          }
        />
      </View>
    );
  }

  // SM-D1 — el evento de Calendar / documento / planilla / archivo / borrador que dejó la acción. No lleva
  // `choices` ni los kinds de arriba: sin esta rama caía en `Burbuja` y el enlace se perdía.
  const artefacto = leerArtefactoEnlace(mensaje.card);
  if (artefacto) {
    return (
      <View style={{ gap: 8 }}>
        <Burbuja role="assistant" text={mensaje.text} />
        <TarjetaArtefacto artefacto={artefacto} />
      </View>
    );
  }

  const gate = mapearGate(mensaje);
  if (gate) {
    // H-A4-9 — `gate.respondido` viene de `mensaje.hitlRespondido` (ver `mapearGate`/`hitl.ts`): ya
    // sea porque esta sesión la marcó al responder, o porque `sanitizarHitlRespondido` la migró al
    // rehidratar. `TarjetaConfirmacion` la resuelve como `Recibo` (A5), sin botones.
    return (
      <TarjetaConfirmacion
        gate={gate}
        onConfirm={() =>
          onChoice(gate.confirmValue, { displayText: gate.confirmLabel, hitlMessageId: mensaje.id })
        }
        onCancel={() =>
          onChoice(gate.cancelValue, { displayText: gate.cancelLabel, hitlMessageId: mensaje.id })
        }
      />
    );
  }

  // SM-D1 — `choices` que NO es el par confirmar/cancelar (desambiguación): la pregunta + una opción por
  // chip. Tocable sólo mientras es el último mensaje: si ya llegó otro, la elección ya se mandó.
  if (clasificarChoices(mensaje.choices) === 'choices' && mensaje.choices) {
    return (
      <View style={{ gap: 8 }}>
        <Burbuja role="assistant" text={mensaje.text} />
        <ChipsDesambiguacion
          choices={mensaje.choices}
          deshabilitado={!ultimo}
          onSelect={(value, label) => onChoice(value, { displayText: label })}
        />
      </View>
    );
  }

  return <Burbuja role="assistant" text={mensaje.text} />;
});

/** El recordatorio sale del estado de las tarjetas, no de lo que diga el asistente. */
function recordatorios(messages: readonly ChatMessage[]): ReadonlyMap<string, string> {
  const abiertas = new Map(
    tarjetasAbiertas(messages)
      .filter((t) => t.regla.si === 'guardar')
      .map((t) => [t.id, t]),
  );
  const textos = new Map<string, string>();
  const pendientes: string[] = [];
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    const abierta = abiertas.get(m.id);
    if (abierta) pendientes.push(nombreDeTarjeta({ tipo: abierta.tipo, data: { ...abierta.data, ...borradorDe(m.id) } }));
    else if (pendientes.length > 0 && m.card?.kind !== 'actividad_registrada') {
      textos.set(m.id, `Sin guardar: ${pendientes.join(', ')}`);
    }
  }
  return textos;
}

/**
 * Lista de mensajes — fork mobile de `ListaMensajes.tsx` de DocuMed. Por mensaje decide qué
 * renderizar (ver `FilaMensaje`):
 *  - usuario -> `Burbuja` simple.
 *  - asistente cuyo `choices` es el par confirmar/cancelar (`mapearGate`, `@copiloto/core/chat`) ->
 *    `TarjetaConfirmacion`, NUNCA `Burbuja` — es el único HITL de este sprint.
 *  - asistente sin gate -> `Burbuja` de texto plano.
 *
 * Un `choices` que NO sea el par confirmar/cancelar (desambiguación multi-opción) se pinta como la
 * burbuja + `ChipsDesambiguacion` (SM-D1): una opción por chip, tocable sólo en el último mensaje.
 *
 * Auto-scroll al final del contenido en cada cambio (best-effort: `scrollToEnd` puede no existir bajo el
 * test-renderer).
 *
 * 🟢 **C6 (cotas de chat y listas):** `ScrollView` + `.map()` montaba TODOS los mensajes del
 * historial (hasta `MAX_MENSAJES_HISTORIAL = 300`, ver `chatMachine.ts`) como vistas nativas vivas,
 * sin importar cuántas entraran en pantalla. `FlatList` virtualiza: sólo monta lo visible + el
 * colchón de `windowSize`, y recicla vistas fuera de rango.
 *
 * 🔴 **`FlatList` de `react-native-gesture-handler`, no de `react-native` — y el `ref` se expone
 * hacia afuera.** Convención del repo (`ScrollFormulario`/`Tile`): mezclar el responder system de RN
 * con gestos de RNGH dentro del mismo árbol dejó un toque sin dueño (ver `contrato_..._dictado-por-
 * voz-sin-glass...`, el bug real de device). `BotonVoz` flota ENCIMA de esta lista con un gesto RNGH
 * propio (mantener apretado / deslizar); para que conviva con el scroll sin comerse el toque, su Pan
 * necesita `simultaneousWithExternalGesture(refDeEstaLista)` — por eso el `ref` que este componente
 * recibe apunta DIRECTO al `FlatList` nativo de RNGH, el mismo del que saca el `ScrollView` de adentro
 * para bajar al fondo, no un objeto envoltorio.
 */
/** A cuánto del fondo se sigue considerando que el usuario está mirando lo último. */
const MARGEN_PEGADO_AL_FONDO = 120;

/** Margen para que la última corrección de alto de la primera bajada siga sin animar. */
const ESPERA_TRAS_LA_PRIMERA_BAJADA = 300;

/**
 * Si el hilo sigue «pegado» al fondo después de un evento de scroll. Cerca del fondo, sí. Lejos, sólo se
 * despega cuando la posición BAJA respecto de la anterior (la persona subió): las posiciones intermedias de la
 * animación hacia el fondo y el contenido que creció de golpe (más que el margen) no despegan.
 */
export function siguePegado(
  antes: { pegado: boolean; y: number },
  ahora: { y: number; alto: number; contenido: number },
): boolean {
  if (ahora.y + ahora.alto >= ahora.contenido - MARGEN_PEGADO_AL_FONDO) return true;
  return ahora.y < antes.y ? false : antes.pegado;
}

export const ListaMensajes = forwardRef<FlatList<ChatMessage>, ListaMensajesProps>(
  function ListaMensajes(
    { messages, onChoice, onResolverTarjeta, onResponder, ejemplos, vacio = 'completo', pie, margenInferior = 0, margenSuperior = 0, sendStatus, onVolverDelRecibo, volverDesdeIndice },
    refExterno,
  ) {
    const tema = useTema();
    const listRef = useRef<FlatList<ChatMessage>>(null);
    useImperativeHandle(refExterno, () => listRef.current as FlatList<ChatMessage>, []);

    /**
     * 🔴 **El último mensaje SIEMPRE queda a la vista, abajo** (Martin 14/11, device: llegaba la respuesta de
     * Odobi y el hilo no subía).
     *
     * Bajar sólo cuando cambia `messages.length` no alcanzaba, por dos motivos: (1) el efecto corre ANTES de que
     * la lista mida la fila nueva, así que `scrollToEnd` iba al fondo viejo y la respuesta quedaba debajo del
     * dock; (2) hay cambios de alto que no agregan mensajes —una card que pasa de formulario a recibo, un campo
     * que se abre, el pie de «escribiendo»— y ahí no se bajaba nunca.
     *
     * Ahora se baja cuando la lista AVISA que su contenido cambió de alto (`onContentSizeChange`), que es
     * después de medir. `pegadoAlFondo` evita el tirón a quien subió a leer algo viejo: si subió y quedó lejos
     * del fondo (ver `siguePegado`), un cambio de alto no lo mueve. Un mensaje NUEVO sí lo trae siempre de vuelta.
     */
    const pegadoAlFondo = useRef(true);
    const ultimaY = useRef(0);
    // Se le pide al `ScrollView` de adentro y no al `FlatList`: el `scrollToEnd` de la lista calcula el destino
    // como último elemento + pie, sin el `paddingBottom` que reserva el dock, y lo último quedaba detrás del campo.
    // El del ScrollView va al final del contenido real. Con el hilo vacío no se baja (bienvenida, Soporte).
    const hayMensajes = messages.length > 0;
    // La primera bajada, la de abrir el hilo guardado, va sin animación: la lista crece por tandas y con animación
    // 300 mensajes tardaban más de 3 s en llegar al final. Se anima recién cuando la última fila ya se dibujó una
    // vez, no ante el primer mensaje distinto: al abrir, el servidor agrega mensajes mientras todavía se baja.
    const yaBajo = useRef(false);
    const alMedirLaUltima = useCallback(() => {
      setTimeout(() => {
        yaBajo.current = true;
      }, ESPERA_TRAS_LA_PRIMERA_BAJADA);
    }, []);
    const irAlFondo = useCallback(() => {
      if (!hayMensajes) return;
      // El tipo de `getScrollResponder()` no declara `scrollToEnd`.
      const scroll = listRef.current?.getScrollResponder?.() as unknown as ScrollView | null | undefined;
      scroll?.scrollToEnd?.({ animated: yaBajo.current });
    }, [hayMensajes]);

    useEffect(() => {
      pegadoAlFondo.current = true;
      irAlFondo();
    }, [messages.length, irAlFondo]);

    // BL-C3: un divisor por cambio de día (hora de Buenos Aires) sobre el primer mensaje del día.
    const separadores = useMemo(() => separadoresDeDia(messages, Date.now()), [messages]);

    // fact-voz (d): cuál mensaje propio no se puede dar por recibido todavía (ver `idMensajeSinConfirmar`).
    const idSinConfirmar = useMemo(() => idMensajeSinConfirmar(messages, sendStatus), [messages, sendStatus]);

    // Una card de confirmar a la que ya se le contestó escribiendo se cierra acá, sin esperar a reabrir el chat.
    const visibles = useMemo(() => sanitizarHitlRespondido(messages), [messages]);

    const avisos = useMemo(() => avisosDeEnvio(messages), [messages]);

    const sinGuardar = useMemo(() => recordatorios(messages), [messages]);

    // SM-D1: el último mensaje del hilo — el único cuyos `choices` siguen esperando respuesta.
    const idUltimo = messages.length > 0 ? messages[messages.length - 1].id : null;

    // hitl (a.4): ids de los mensajes que llegaron DESPUÉS de que entró el aviso — los únicos cuyo recibo
    // puede cerrar su tarjeta. `null` = nadie (sin salida o sin aviso de origen).
    const idsConSalida = useMemo(
      () =>
        onVolverDelRecibo != null && volverDesdeIndice != null
          ? new Set(messages.slice(volverDesdeIndice).map((m) => m.id))
          : null,
      [messages, onVolverDelRecibo, volverDesdeIndice],
    );

    const renderItem = useCallback(
      ({ item, index }: ListRenderItemInfo<ChatMessage>) => (
        // El RITMO del hilo (Martin 14/11): lo que dice el mismo que habló recién va pegado (6); cuando cambia
        // quién habla, aire (22). Antes todo iba a 8 y el hilo era una columna pareja, sin turnos.
        <View
          testID={item.id === idUltimo ? 'fila-ultima' : undefined}
          onLayout={item.id === idUltimo ? alMedirLaUltima : undefined}
          style={{ marginTop: index === 0 ? 0 : messages[index - 1]?.role === item.role ? 6 : 22 }}
        >
          {separadores.has(item.id) && (
            <Text
              testID="separador-dia"
              accessibilityRole="header"
              style={{
                alignSelf: 'center',
                color: tema.color.textoTenue,
                fontSize: tema.tipo.chico,
                fontWeight: '600',
                paddingTop: tema.espacio.xs,
                paddingBottom: tema.espacio.md,
              }}
            >
              {separadores.get(item.id)}
            </Text>
          )}
          <FilaMensaje
            mensaje={item}
            onResponder={onResponder}
            idClave={idOriginal(messages, item.id)}
            bloqueo={item.role === 'assistant' ? bloqueoDeCorreccion(messages, item.id) : null}
            onChoice={onChoice}
            onResolverTarjeta={onResolverTarjeta}
            sinConfirmar={item.id === idSinConfirmar}
            aviso={avisos.get(item.id) ?? null}
            onVolverDelRecibo={idsConSalida?.has(item.id) ? onVolverDelRecibo : undefined}
            ultimo={item.id === idUltimo}
          />
          {sinGuardar.has(item.id) && (
            <Text testID="chat-sin-guardar" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, marginTop: 4 }}>
              {sinGuardar.get(item.id)}
            </Text>
          )}
        </View>
      ),
      [onChoice, onResolverTarjeta, onResponder, sinGuardar, separadores, tema, idSinConfirmar, avisos, idsConSalida, onVolverDelRecibo, idUltimo, messages, alMedirLaUltima],
    );
    const keyExtractor = useCallback((item: ChatMessage) => item.id, []);

    // SM-P16: dentro del panel, avisarle si la lista está en su tope — ahí un arrastre hacia abajo es del panel.
    const arrastre = useContext(ArrastreCuerpoContext);
    const alScrollear = useCallback(
      (e: NativeSyntheticEvent<NativeScrollEvent>) => {
        const { contentOffset, layoutMeasurement, contentSize } = e.nativeEvent;
        if (arrastre != null) arrastre.enTope.value = contentOffset.y <= TOLERANCIA_TOPE;
        // «Cerca del fondo» y no «en el fondo exacto»: con el rebote de iOS y medio renglón de diferencia igual
        // cuenta como estar leyendo lo último.
        pegadoAlFondo.current = siguePegado(
          { pegado: pegadoAlFondo.current, y: ultimaY.current },
          { y: contentOffset.y, alto: layoutMeasurement.height, contenido: contentSize.height },
        );
        ultimaY.current = contentOffset.y;
      },
      [arrastre],
    );
    const alCambiarAlto = useCallback(() => {
      if (pegadoAlFondo.current) irAlFondo();
    }, [irAlFondo]);

    return (
      <FlatList
        testID="lista-mensajes"
        ref={listRef}
        // Ir a una tarjeta lejana: sin alto conocido se aproxima, y con eso la lista la monta.
        onScrollToIndexFailed={({ index, averageItemLength }) =>
          listRef.current?.scrollToOffset({ offset: index * averageItemLength, animated: false })
        }
        onScroll={alScrollear}
        onContentSizeChange={alCambiarAlto}
        // El teclado o el dock achican la lista: si estaba en el fondo, sigue en el fondo.
        onLayout={alCambiarAlto}
        // SM-P16: el scroll de la lista y el Pan del panel corren a la vez (ver `ArrastreCuerpo.refGestoCuerpo`).
        simultaneousHandlers={arrastre?.refGestoCuerpo as never}
        scrollEventThrottle={16}
        // El hilo ahora llega hasta el borde de arriba, bajo la barra de estado: su margen lo da `margenSuperior`,
        // no un inset que iOS sume por su cuenta.
        contentInsetAdjustmentBehavior="never"
        automaticallyAdjustContentInsets={false}
        data={visibles}
        renderItem={renderItem}
        keyExtractor={keyExtractor}
        contentContainerStyle={[
          styles.contenido,
          { padding: tema.espacio.md, paddingTop: tema.espacio.md + margenSuperior, paddingBottom: tema.espacio.md + margenInferior },
        ]}
        removeClippedSubviews
        initialNumToRender={15}
        maxToRenderPerBatch={10}
        windowSize={10}
        ListFooterComponent={pie ?? null}
        ListEmptyComponent={
          vacio === 'ninguno' ? null : (
            <View testID="chat-vacio" style={styles.vacio}>
              {/* El isotipo del vacío del prototipo (`index.html:1876`): el SIGNO de 96, terracota, sin badge.
                  Era un tile de 64 con el signo en 27: la fila `chat` de DEVICE15 lo midió DESVÍO. */}
              <Marca size={96} tono="desnudo" />
              <Text
                style={{
                  color: tema.color.texto,
                  fontSize: tema.tipo.titulo,
                  fontWeight: '700',
                  textAlign: 'center',
                  marginTop: tema.espacio.md,
                }}
              >
                ¿En qué te ayudo?
              </Text>
              {/* Con `ejemplos=[]` el rodillo no se pinta y, al ir el margen en su propio estilo, no deja hueco. */}
              <RodilloEjemplos testID="chat-vacio-rodillo" ejemplos={ejemplos} style={{ marginTop: tema.espacio.md }} />
              <Text
                style={{
                  color: tema.color.textoTenue,
                  fontSize: tema.tipo.chico,
                  lineHeight: Math.round(tema.tipo.chico * 1.5),
                  textAlign: 'center',
                  marginTop: tema.espacio.md,
                }}
              >
                {TEXTO_VACIO}
              </Text>
            </View>
          )
        }
      />
    );
  },
);

const styles = StyleSheet.create({
  contenido: { flexGrow: 1 },
  vacio: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 },
  // El fondo, la sombra y el radio los pone `TarjetaChat`; acá sólo el ancho.
  tarjetaGate: { alignSelf: 'stretch' },
  contenidoGate: { alignSelf: 'stretch' },
  encabezadoGate: { flexDirection: 'row', alignItems: 'center', gap: 8 },
});
