import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import {
  esResultadoIncierto,
  esSesionCambiada,
  ETIQUETA_EMITIR_OTRA,
  ETIQUETA_ERA_LA_MISMA,
  ETIQUETA_REINTENTAR,
  ETIQUETA_REINTENTAR_REAL,
  textoDeRepetida,
  formatearFechaLarga,
  formatearCantidad,
  formatearImporte,
  MOTIVO_EN_DUDA,
  type AmbienteAfip,
  type ConfirmarResultado,
  type DatosVentaInput,
  type EstadoFacturaResp,
  type ReceptorInput,
} from '@copiloto/core';

import { useTema } from '../../theme/ThemeProvider';
import { FilaBotones } from '../../theme/glass/campos';
import { Row } from '../../theme/glass/Row';
import {
  OPCIONES_CONCEPTO,
  OPCIONES_CONDICION_IVA_RECEPTOR,
  OPCIONES_CONDICION_VENTA,
  OPCIONES_TIPO_DOC,
  TIPO_DOC_CONSUMIDOR_FINAL,
} from './catalogos';
import { useSalidaDelPaso, type SalidaPaso } from './salidaDelPaso';

type PasoEditable = 'datos_venta' | 'items' | 'cliente';

function etiquetaDe(opciones: { valor: string; etiqueta: string }[], valor: string): string {
  return opciones.find((o) => o.valor === valor)?.etiqueta ?? valor;
}

/** «DNI 30111222»; vacío si va sin identificar. */
function documentoDe({ tipoDoc, nroDoc }: ReceptorInput): string {
  if (!/[1-9]/.test(nroDoc ?? '')) return '';
  return `${etiquetaDe(OPCIONES_TIPO_DOC, String(tipoDoc))} ${nroDoc.trim()}`;
}

/**
 * Paso 4 — Resumen + HITL. Todo lo que se va a emitir, con `[Confirmar] [Cancelar] [Editar y confirmar]`.
 *
 * 🔴 **`datosVenta`/`cliente` son un ECO LOCAL, no una relectura del backend.** `FacturaWorkflow.estado()`
 * devuelve 9 claves (`estado, faltantes, items, total, tokenConfirmacion, resultado, pdf, motivo,
 * terminado` -- verificado en el plan de UI §1) y NINGUNA de ellas trae de vuelta la fecha/concepto/
 * condición de venta ni los datos del receptor que se cargaron en los pasos 1 y 3. `items`/`total` SÍ
 * son del backend (siempre visibles acá, son la fuente fiscal); `datosVenta`/`cliente` los sostiene
 * `PantallaFacturacion` en memoria desde que el usuario los tipeó -- si son `null` (p.ej. la app se
 * cerró y se reabrió a mitad del flujo, perdiendo ese estado local), esta pantalla lo DICE en vez de
 * inventar un resumen a medias.
 *
 * 🔴 **El ambiente se muestra ACÁ, y cambia la etiqueta del botón.** Es un pedido explícito de la
 * sesión de backend (`coordinacion/2026-07-21_respuesta_backend-a-frontend-afip.md` §3): *"emitir un
 * comprobante fiscal real creyendo que se está probando es el error caro de este flujo, y el único
 * lugar donde se puede evitar es la pantalla donde el usuario aprieta Confirmar"*. Por eso en
 * producción el botón no dice "Confirmar y emitir" sino **"Emitir factura real"** — la etiqueta del
 * botón es lo último que se lee antes de apretarlo, y es lo único que se lee de verdad.
 *
 * 🔴 **Si el ambiente no se pudo confirmar, se DICE — no se asume homologación.** Asumir la opción
 * "segura" es exactamente lo que produce el error caro: alguien mirando un cartel que dice "prueba"
 * mientras emite un comprobante fiscal real.
 */
export interface PasoResumenProps {
  estado: EstadoFacturaResp;
  enDuda?: boolean;
  /** `null` = el backend no informó el ambiente. Ver el docstring de arriba: no se asume ninguno. */
  ambiente: AmbienteAfip | null;
  datosVenta: DatosVentaInput | null;
  cliente: ReceptorInput | null;
  onConfirmar: () => Promise<ConfirmarResultado>;
  onCancelar: () => Promise<void>;
  onEditar: (paso: PasoEditable) => void;
  /** Sin esto el paso no atiende «atrás». */
  salida?: SalidaPaso;
  testID?: string;
}

export function PasoResumen({
  estado,
  enDuda = false,
  ambiente,
  datosVenta,
  cliente,
  onConfirmar,
  onCancelar,
  onEditar,
  salida,
  testID = 'facturacion-paso-resumen',
}: PasoResumenProps) {
  const tema = useTema();
  const [enviando, setEnviando] = useState(false);
  const [avisoNoOp, setAvisoNoOp] = useState<string | null>(null);
  const [eligiendoPaso, setEligiendoPaso] = useState(false);
  /** Frenada por repetida: «Emitir» pasa a ser «Emitir otra igual» y «Cancelar», «No, era la misma». */
  const pregunta = textoDeRepetida(estado);
  // Si llega la pregunta, el aviso anterior («no sabemos si salió») ya no vale.
  useEffect(() => {
    if (pregunta != null) setAvisoNoOp(null);
  }, [estado.repetida?.id]);
  // Se supo que el intento no salió: el aviso anterior ya no vale.
  useEffect(() => {
    if (estado.avisoNoSalio) setAvisoNoOp(null);
  }, [estado.intentosSinSalir]);

  useSalidaDelPaso(salida, { cambios: false, ocupado: enviando });

  async function confirmar() {
    setEnviando(true);
    setAvisoNoOp(null);
    try {
      const resultado = await onConfirmar();
      // La pregunta por repetida ya se muestra aparte: no se repite como aviso.
      const yaALaVista =
        resultado.motivo != null &&
        (resultado.motivo === textoDeRepetida(resultado.estado) || resultado.motivo === resultado.estado?.avisoNoSalio);
      if (!resultado.emitida && !yaALaVista) {
        setAvisoNoOp(resultado.motivo ?? 'los datos cambiaron, revisá el resumen antes de confirmar');
      }
    } finally {
      setEnviando(false);
    }
  }

  async function cancelar() {
    setEnviando(true);
    setAvisoNoOp(null);
    try {
      await onCancelar();
    } catch (err) {
      if (esSesionCambiada(err)) return;
      setAvisoNoOp(esResultadoIncierto(err) ? 'No pudimos confirmar si se canceló. Probá de nuevo.' : 'No pudimos cancelarla. Probá de nuevo.');
    } finally {
      setEnviando(false);
    }
  }

  // La duda la sabe la pantalla: se dice mientras dure, también al volver de editar, y ni un momento más.
  const avisoALaVista = enDuda && !enviando ? (avisoNoOp ?? MOTIVO_EN_DUDA) : avisoNoOp === MOTIVO_EN_DUDA ? null : avisoNoOp;

  return (
    <View testID={testID} style={[styles.contenedor, { gap: tema.espacio.md }]}>
      <Text style={{ color: tema.color.texto, fontFamily: tema.fuente.uiSemibold, fontSize: tema.tipo.grande }}>
        Resumen
      </Text>

      <View
        testID={`${testID}-aviso-ambiente`}
        style={[
          styles.avisoAmbiente,
          {
            backgroundColor: ambiente === 'prod' ? tema.color.peligroFondo : tema.color.superficieAlta,
            borderColor: ambiente === 'prod' ? tema.color.peligroBorde : tema.color.borde,
            borderWidth: 1,
            borderRadius: tema.radio.sm,
            padding: tema.espacio.sm,
          },
        ]}
      >
        <Text
          testID={`${testID}-ambiente-${ambiente ?? 'desconocido'}`}
          style={{ color: ambiente === 'prod' ? tema.color.peligro : tema.color.texto, fontSize: tema.tipo.chico }}
        >
          {ambiente === 'prod'
            ? 'Producción: esto emite un comprobante fiscal REAL a tu nombre. Anularlo requiere una nota de crédito.'
            : ambiente === 'dev'
              ? 'Homologación: es una factura de prueba, sin efecto fiscal.'
              : 'No pudimos confirmar si tu cuenta está en Homologación (prueba, sin efecto fiscal) o Producción (comprobante fiscal real). Revisá Ajustes antes de confirmar.'}
        </Text>
      </View>

      {datosVenta ? (
        <Row testID={`${testID}-datos-venta`}>
          <View style={styles.filaResumen}>
            <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>Venta</Text>
            <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
              {formatearFechaLarga(datosVenta.fecha)} · {etiquetaDe(OPCIONES_CONCEPTO, String(datosVenta.concepto))} ·{' '}
              {etiquetaDe(OPCIONES_CONDICION_VENTA, datosVenta.condicionVenta)}
            </Text>
            {(datosVenta.fechaServicioDesde || datosVenta.fechaServicioHasta) && (
              <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
                Servicio: del {formatearFechaLarga(datosVenta.fechaServicioDesde ?? '') || '—'} al{' '}
                {formatearFechaLarga(datosVenta.fechaServicioHasta ?? '') || '—'}
              </Text>
            )}
            {datosVenta.fechaVtoPago ? (
              <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>Vence el pago: {formatearFechaLarga(datosVenta.fechaVtoPago)}</Text>
            ) : null}
          </View>
        </Row>
      ) : (
        <Text testID={`${testID}-datos-venta-no-disponible`} style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
          No tenemos en esta sesión el detalle de la venta -- los datos ya están guardados en el borrador.
        </Text>
      )}

      <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>Ítems ({estado.items.length})</Text>
      {estado.items.map((item, indice) => (
        <Row key={`${item.descripcion}-${indice}`} testID={`${testID}-item-${indice}`}>
          <View style={styles.filaResumen}>
            <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>{item.descripcion}</Text>
            <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
              {formatearCantidad(item.cantidad)} × {formatearImporte(item.precioUnitario)} = {formatearImporte(item.subtotal)}
            </Text>
          </View>
        </Row>
      ))}
      <Text testID={`${testID}-total`} style={{ color: tema.color.acentoTinta, fontFamily: tema.fuente.uiBold, fontSize: tema.tipo.grande }}>
        Total: {formatearImporte(estado.total)}
      </Text>

      {cliente ? (
        <Row testID={`${testID}-cliente`}>
          <View style={styles.filaResumen}>
            <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>Cliente</Text>
            {/* 🔴 Nombre y domicilio son OPCIONALES (ver `PasoCliente`: el backend no los exige, y
                para consumidor final es lo normal no cargarlos). Sin este filtro, el resumen de una
                venta a consumidor final mostraba un " · " suelto — visto en device el 2026-07-21.
                Un separador huérfano parece un dato que no cargó, cuando en realidad no hacía falta. */}
            <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
              {[cliente.nombre, documentoDe(cliente), cliente.domicilio].filter((v) => !['', '-'].includes((v ?? '').trim())).join(' · ') ||
                'Consumidor final sin identificar'}
            </Text>
            <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
              IVA: {etiquetaDe(OPCIONES_CONDICION_IVA_RECEPTOR, cliente.tipoDoc === TIPO_DOC_CONSUMIDOR_FINAL ? '5' : String(cliente.condicionIva))}
            </Text>
          </View>
        </Row>
      ) : (
        <Text testID={`${testID}-cliente-no-disponible`} style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
          No tenemos en esta sesión el detalle del cliente -- los datos ya están guardados en el borrador.
        </Text>
      )}

      {/* Mientras se vuelve a emitir, o sin saber si entró, no se afirma que no salió. */}
      {!!estado.avisoNoSalio && !enviando && !enDuda && (
        <View
          testID={`${testID}-no-salio`}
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
          <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>{estado.avisoNoSalio}</Text>
        </View>
      )}

      {pregunta != null && (
        <View
          testID={`${testID}-repetida`}
          accessibilityRole="alert"
          style={{
            backgroundColor: tema.color.superficieAlta,
            borderColor: tema.color.borde,
            borderWidth: 1,
            borderRadius: tema.radio.sm,
            padding: tema.espacio.sm,
          }}
        >
          <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>{pregunta}</Text>
        </View>
      )}

      {avisoALaVista != null && (
        <Text testID={`${testID}-aviso-no-op`} accessibilityRole="alert" style={{ color: tema.color.peligro, fontSize: tema.tipo.chico }}>
          {avisoALaVista}
        </Text>
      )}

      {eligiendoPaso ? (
        <FilaBotones
          testID={`${testID}-selector-edicion`}
          botones={[
            { etiqueta: 'Datos de venta', onPress: () => onEditar('datos_venta'), testID: `${testID}-editar-datos-venta` },
            { etiqueta: 'Ítems', onPress: () => onEditar('items'), testID: `${testID}-editar-items` },
            { etiqueta: 'Cliente', onPress: () => onEditar('cliente'), testID: `${testID}-editar-cliente` },
          ]}
        />
      ) : (
        <FilaBotones
          testID={`${testID}-botones`}
          botones={[
            {
              // 🔴 La etiqueta cambia con el ambiente. Ver el docstring del módulo: es el último
              // texto que el usuario lee antes de emitir, y en producción tiene que nombrar lo que
              // realmente va a pasar.
              etiqueta: enviando
                ? 'Emitiendo…'
                : pregunta != null
                  ? ETIQUETA_EMITIR_OTRA
                  : estado.avisoNoSalio
                  ? ambiente === 'prod'
                    ? ETIQUETA_REINTENTAR_REAL
                    : ETIQUETA_REINTENTAR
                  : ambiente === 'prod'
                  ? 'Emitir factura real'
                  : 'Confirmar y emitir',
              onPress: confirmar,
              variante: 'primario',
              deshabilitado: enviando,
              testID: `${testID}-confirmar`,
            },
            {
              etiqueta: pregunta != null ? ETIQUETA_ERA_LA_MISMA : 'Cancelar',
              onPress: cancelar,
              variante: 'peligro',
              deshabilitado: enviando,
              testID: `${testID}-cancelar`,
            },
            {
              etiqueta: 'Editar y confirmar',
              onPress: () => setEligiendoPaso(true),
              variante: 'secundario',
              deshabilitado: enviando,
              testID: `${testID}-editar`,
            },
          ]}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  contenedor: { flex: 1 },
  avisoAmbiente: {},
  filaResumen: { gap: 2, flex: 1 },
});
