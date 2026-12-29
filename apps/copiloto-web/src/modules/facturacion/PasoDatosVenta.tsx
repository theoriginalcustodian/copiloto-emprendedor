import { useEffect, useRef, useState } from 'react';

import { avisosDelFormulario, textoDeFalloAlGuardar, textoDeLoQueFalta, type DatosVentaInput, type EstadoFacturaResp } from '@copiloto/core';

import { Button, useFocoAlMontar } from '../../design-system';
import { OPCIONES_CONCEPTO, OPCIONES_CONDICION_VENTA } from './catalogos';

/**
 * Paso 1 — Datos de venta. Port de `apps/mobile/src/modules/facturacion/PasoDatosVenta.tsx` — MISMA
 * lógica (fecha + concepto + condición de venta, y con concepto 2/3 las tres fechas de servicio, regla
 * R6 de `afip_rules.py`). Sólo cambia la capa de presentación: `<input>`/`<select>` nativos de HTML en
 * vez de los primitivos glass de RN.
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
  testID?: string;
}

export function PasoDatosVenta({
  estado,
  onGuardar,
  modoEdicion = false,
  onVolverResumen,
  testID = 'facturacion-paso-datos-venta',
}: PasoDatosVentaProps) {
  const foco = useFocoAlMontar<HTMLDivElement>();
  // SM-P13 (gemelo del SM-H1 de mobile) — arranca con lo cargado: «Editar y confirmar» desde el resumen
  // abría este formulario VACÍO aunque el backend ya tenía los datos (medido en navegador real), y para
  // cambiar un dato había que volver a tipear todos. Un borrador nuevo no trae `datosVenta` → mismo vacío.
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
    } catch (err) {
      setFallo(textoDeFalloAlGuardar(err));
    } finally {
      setEnviando(false);
    }
  }

  const avisos = avisosDelFormulario(estado, 'datos_venta', { enviando, fallo, sinEco });
  // El aviso va arriba y «Continuar» abajo: sin traerlo a la vista, puede quedar fuera.
  const refAviso = useRef<HTMLDivElement>(null);
  const textoAviso = avisos.join('\n');
  useEffect(() => {
    if (textoAviso !== '') refAviso.current?.scrollIntoView?.({ block: 'nearest' });
  }, [textoAviso]);

  return (
    <div ref={foco} className="paso-datos-venta" data-testid={testID}>
      <h2 className="paso-datos-venta__titulo">Datos de venta</h2>

      {avisos.length > 0 && (
        <div ref={refAviso} className="paso-datos-venta__motivo" role="alert" data-testid={`${testID}-motivo`}>
          {avisos.map((aviso) => (
            <div key={aviso}>{aviso}</div>
          ))}
        </div>
      )}

      <label className="paso-datos-venta__campo">
        <span className="paso-datos-venta__etiqueta">Fecha</span>
        <input
          data-testid={`${testID}-fecha`}
          type="date"
          value={fecha}
          onChange={(e) => setFecha(e.target.value)}
        />
      </label>

      <label className="paso-datos-venta__campo">
        <span className="paso-datos-venta__etiqueta">Concepto</span>
        <select
          data-testid={`${testID}-concepto`}
          value={concepto}
          onChange={(e) => setConcepto(e.target.value)}
        >
          {OPCIONES_CONCEPTO.map((o) => (
            <option key={o.valor} value={o.valor}>
              {o.etiqueta}
            </option>
          ))}
        </select>
      </label>

      <label className="paso-datos-venta__campo">
        <span className="paso-datos-venta__etiqueta">Condición de venta</span>
        <select
          data-testid={`${testID}-condicion-venta`}
          value={condicionVenta}
          onChange={(e) => setCondicionVenta(e.target.value)}
        >
          <option value="">Elegí una opción</option>
          {OPCIONES_CONDICION_VENTA.map((o) => (
            <option key={o.valor} value={o.valor}>
              {o.etiqueta}
            </option>
          ))}
        </select>
      </label>

      {requiereFechasServicio && (
        <div className="paso-datos-venta__fechas-servicio" data-testid={`${testID}-fechas-servicio`}>
          <label className="paso-datos-venta__campo">
            <span className="paso-datos-venta__etiqueta">Servicio desde</span>
            <input
              data-testid={`${testID}-servicio-desde`}
              type="date"
              value={fechaServicioDesde}
              onChange={(e) => setFechaServicioDesde(e.target.value)}
            />
          </label>
          <label className="paso-datos-venta__campo">
            <span className="paso-datos-venta__etiqueta">Servicio hasta</span>
            <input
              data-testid={`${testID}-servicio-hasta`}
              type="date"
              value={fechaServicioHasta}
              onChange={(e) => setFechaServicioHasta(e.target.value)}
            />
          </label>
          <label className="paso-datos-venta__campo">
            <span className="paso-datos-venta__etiqueta">Vencimiento de pago</span>
            <input
              data-testid={`${testID}-vto-pago`}
              type="date"
              value={fechaVtoPago}
              onChange={(e) => setFechaVtoPago(e.target.value)}
            />
          </label>
        </div>
      )}

      {falta !== null && !enviando && (
        <p className="facturacion-paso__falta" data-testid={`${testID}-falta`}>
          {falta}
        </p>
      )}
      <div className="paso-datos-venta__acciones" data-testid={`${testID}-botones`}>
        <Button
          onClick={() => void continuar()}
          disabled={falta !== null || enviando}
          data-testid={`${testID}-continuar`}
        >
          {enviando ? 'Guardando…' : 'Continuar'}
        </Button>
        {modoEdicion && onVolverResumen && (
          <Button variant="cancel" onClick={onVolverResumen} data-testid={`${testID}-volver`}>
            Volver al resumen
          </Button>
        )}
      </div>
    </div>
  );
}
