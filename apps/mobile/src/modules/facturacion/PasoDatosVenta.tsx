import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { avisosDelFormulario, textoDeFalloAlGuardar, textoDeLoQueFalta, type DatosVentaInput, type EstadoFacturaResp } from '@copiloto/core';

import { useTema } from '../../theme/ThemeProvider';
import { CampoFecha, CampoSelect, FilaBotones, useRevelarCampo } from '../../theme/glass/campos';
import { OPCIONES_CONCEPTO, OPCIONES_CONDICION_VENTA } from './catalogos';
import { useSalidaDelPaso, type SalidaPaso } from './salidaDelPaso';

/**
 * Paso 1 — Datos de venta. `fecha` + `concepto` (Productos/Servicios/Ambos) + `condicionVenta`, y con
 * concepto 2 (Servicios) o 3 (Ambos) las TRES fechas de servicio (`afip_rules.py`, regla R6 citada en
 * `afip.ts::DatosVentaInput`) — se muestran apenas se elige el concepto, no se esconden hasta que el
 * backend rechace: mismo criterio que el resto del formulario, "si algo es obligatorio la UI lo pide
 * antes, no después de fallar".
 *
 * El botón "Continuar" queda deshabilitado hasta que lo local-obligatorio esté completo -- una
 * verificación de UX, no la validación real (esa es del backend: `cargar_datos_venta` no tira 4xx, dejan
 * un `motivo` en el próximo `estadoFactura()`, que `PantallaFacturacion` ya vuelve a mostrar como este
 * mismo paso porque el `estado` no habrá avanzado).
 */
export interface PasoDatosVentaProps {
  estado: EstadoFacturaResp;
  /** `false` = se mandó y no se vio el cambio. */
  onGuardar: (datos: DatosVentaInput) => Promise<boolean | void>;
  /** `true` cuando se llegó acá desde "Editar y confirmar" del resumen -- suma el botón de volver. */
  modoEdicion?: boolean;
  onVolverResumen?: () => void;
  /** Sin esto el paso no atiende «atrás». */
  salida?: SalidaPaso;
  testID?: string;
}

export function PasoDatosVenta({
  estado,
  onGuardar,
  modoEdicion = false,
  onVolverResumen,
  salida,
  testID = 'facturacion-paso-datos-venta',
}: PasoDatosVentaProps) {
  const tema = useTema();
  // SM-H1 — arranca con lo cargado: para cambiar un dato no hay que volver a tipear los otros.
  const cargado = estado.datosVenta;
  const [fecha, setFecha] = useState(cargado?.fecha ?? '');
  const [concepto, setConcepto] = useState(cargado ? String(cargado.concepto) : '1');
  const [condicionVenta, setCondicionVenta] = useState(cargado?.condicionVenta ?? '');
  const [fechaServicioDesde, setFechaServicioDesde] = useState(cargado?.fechaServicioDesde ?? '');
  const [fechaServicioHasta, setFechaServicioHasta] = useState(cargado?.fechaServicioHasta ?? '');
  const [fechaVtoPago, setFechaVtoPago] = useState(cargado?.fechaVtoPago ?? '');
  const [enviando, setEnviando] = useState(false);
  const [fallo, setFallo] = useState<string | null>(null);
  const [sinEco, setSinEco] = useState(false);

  const actual = JSON.stringify([fecha, concepto, condicionVenta, fechaServicioDesde, fechaServicioHasta, fechaVtoPago]);
  const [inicial] = useState(actual);
  const [guardado, setGuardado] = useState(actual);
  useSalidaDelPaso(salida, {
    // Un `motivo` tras guardar es que el servidor no tomó el dato.
    cambios: actual !== guardado || (guardado !== inicial && estado.motivo != null),
    ocupado: enviando,
    alResumen: modoEdicion ? onVolverResumen : undefined,
  });

  const requiereFechasServicio = concepto === '2' || concepto === '3';
  const falta = textoDeLoQueFalta([
    ['fecha', fecha !== ''],
    ['condición de venta', condicionVenta !== ''],
    ['servicio desde', !requiereFechasServicio || fechaServicioDesde !== ''],
    ['servicio hasta', !requiereFechasServicio || fechaServicioHasta !== ''],
    ['vencimiento de pago', !requiereFechasServicio || fechaVtoPago !== ''],
  ]);

  async function continuar() {
    setEnviando(true);
    setFallo(null);
    setSinEco(false);
    try {
      const visto = await onGuardar({
        fecha,
        concepto: Number(concepto) as 1 | 2 | 3,
        condicionVenta,
        fechaServicioDesde: requiereFechasServicio ? fechaServicioDesde : null,
        fechaServicioHasta: requiereFechasServicio ? fechaServicioHasta : null,
        fechaVtoPago: requiereFechasServicio ? fechaVtoPago : null,
      });
      setSinEco(visto === false);
      if (visto !== false) setGuardado(actual);
    } catch (err) {
      setFallo(textoDeFalloAlGuardar(err));
    } finally {
      setEnviando(false);
    }
  }

  const avisos = avisosDelFormulario(estado, 'datos_venta', { enviando, fallo, sinEco });
  // El aviso va arriba y «Continuar» abajo: sin traerlo a la vista, queda tapado.
  const refAviso = useRef<Text>(null);
  const revelar = useRevelarCampo();
  const textoAviso = avisos.join('\n');
  useEffect(() => {
    if (textoAviso !== '') revelar(refAviso.current);
  }, [textoAviso, revelar]);

  return (
    <View testID={testID} style={[styles.contenedor, { gap: tema.espacio.md }]}>
      <Text style={{ color: tema.color.texto, fontFamily: tema.fuente.uiSemibold, fontSize: tema.tipo.grande }}>
        Datos de venta
      </Text>

      {avisos.length > 0 && (
        <Text
          ref={refAviso}
          testID={`${testID}-motivo`}
          accessibilityRole="alert"
          style={{ color: tema.color.peligro, fontSize: tema.tipo.chico, fontFamily: tema.fuente.mono }}
        >
          {textoAviso}
        </Text>
      )}

      <CampoFecha etiqueta="Fecha" valor={fecha} onChange={setFecha} testID={`${testID}-fecha`} />
      <CampoSelect
        etiqueta="Concepto"
        opciones={OPCIONES_CONCEPTO}
        valor={concepto}
        onChange={setConcepto}
        testID={`${testID}-concepto`}
      />
      <CampoSelect
        etiqueta="Condición de venta"
        opciones={OPCIONES_CONDICION_VENTA}
        valor={condicionVenta}
        onChange={setCondicionVenta}
        testID={`${testID}-condicion-venta`}
      />

      {requiereFechasServicio && (
        <View testID={`${testID}-fechas-servicio`} style={{ gap: tema.espacio.md }}>
          <CampoFecha
            etiqueta="Servicio desde"
            valor={fechaServicioDesde}
            onChange={setFechaServicioDesde}
            testID={`${testID}-servicio-desde`}
          />
          <CampoFecha
            etiqueta="Servicio hasta"
            valor={fechaServicioHasta}
            onChange={setFechaServicioHasta}
            testID={`${testID}-servicio-hasta`}
          />
          <CampoFecha
            etiqueta="Vencimiento de pago"
            valor={fechaVtoPago}
            onChange={setFechaVtoPago}
            testID={`${testID}-vto-pago`}
          />
        </View>
      )}

      {falta !== null && !enviando && (
        <Text testID={`${testID}-falta`} style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
          {falta}
        </Text>
      )}

      <FilaBotones
        testID={`${testID}-botones`}
        botones={[
          {
            etiqueta: enviando ? 'Guardando…' : 'Continuar',
            onPress: continuar,
            variante: 'primario',
            deshabilitado: falta !== null || enviando,
            testID: `${testID}-continuar`,
          },
          ...(modoEdicion && onVolverResumen
            ? [{ etiqueta: 'Volver al resumen', onPress: onVolverResumen, testID: `${testID}-volver` }]
            : []),
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  contenedor: { flex: 1 },
});
