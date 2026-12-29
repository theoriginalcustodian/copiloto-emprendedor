import { useEffect, useRef, useState } from 'react';

import { avisosDelFormulario, textoDeFalloAlGuardar, textoDeLoQueFalta, type EstadoFacturaResp, type ReceptorInput } from '@copiloto/core';

import { Button, useFocoAlMontar } from '../../design-system';
import { OPCIONES_CONDICION_IVA_RECEPTOR, OPCIONES_TIPO_DOC, TIPO_DOC_CONSUMIDOR_FINAL } from './catalogos';

/**
 * Paso 3 — Cliente (receptor). Port de `apps/mobile/src/modules/facturacion/PasoCliente.tsx`. Se
 * muestra tanto en `items_ok` como en `cliente_ok` -- ver el docstring de `derivarPasoVisible` para el
 * porqué de ese mapeo doble a UNA pantalla. Si `cargar_cliente` dejó un `motivo` sin avanzar el estado
 * (`afip.ts::ReceptorInput`: "el backend valida y, si el valor no matchea el enum, deja `motivo` en el
 * estado, no lanza 4xx"), esta MISMA pantalla lo muestra inline.
 */
export interface PasoClienteProps {
  estado: EstadoFacturaResp;
  /** `false` = se mandó y no se vio el cambio. */
  onGuardar: (receptor: ReceptorInput) => Promise<boolean | void>;
  modoEdicion?: boolean;
  onVolverResumen?: () => void;
  testID?: string;
}

export function PasoCliente({
  estado,
  onGuardar,
  modoEdicion = false,
  onVolverResumen,
  testID = 'facturacion-paso-cliente',
}: PasoClienteProps) {
  const foco = useFocoAlMontar<HTMLDivElement>();
  // SM-P13 (gemelo del SM-H1 de mobile) — arranca con lo cargado, por lo mismo que `PasoDatosVenta`.
  const cargado = estado.receptor;
  const [condicionIva, setCondicionIva] = useState(cargado ? String(cargado.condicionIva) : '');
  const [tipoDoc, setTipoDoc] = useState(cargado ? String(cargado.tipoDoc) : '');
  const [nroDoc, setNroDoc] = useState(cargado?.nroDoc ?? '');
  const [nombre, setNombre] = useState(cargado?.nombre ?? '');
  const [domicilio, setDomicilio] = useState(cargado?.domicilio ?? '');
  const [enviando, setEnviando] = useState(false);
  const [fallo, setFallo] = useState<string | null>(null);
  const [sinEco, setSinEco] = useState(false);

  /**
   * 🔴 **Sólo se exige lo que el backend exige. Ni un campo más.**
   *
   * Verificado en device el 2026-07-21 y contra `afip_rules.validar_receptor`: la pantalla de mobile
   * pedía documento **Y** nombre **Y** domicilio siempre, y con eso el flujo quedaba **trabado** para
   * el caso más común de todos —una venta a consumidor final—, que el backend acepta sin ninguno de
   * los tres. El contrato real (`validar_receptor`):
   *   - `tipo_doc = 99` (consumidor final) → **nada** obligatorio, salvo que el total supere el tope
   *     de venta sin identificar (y ESE límite lo decide el backend con el total real, no la app).
   *   - cualquier otro tipo de documento → `nro_doc` obligatorio (y CUIT bien formado si es CUIT).
   *   - `nombre` y `domicilio` → **nunca** obligatorios.
   *
   * Duplicar reglas fiscales en la app es además una trampa a futuro: el día que AFIP cambie un
   * mínimo, esta copia queda vieja y bloquea ventas legítimas sin que nadie sepa por qué. La app
   * anticipa lo evidente; el gate duro sigue siendo el backend, que ya devuelve `faltantes`.
   */
  const requiereDocumento = tipoDoc !== '' && tipoDoc !== String(TIPO_DOC_CONSUMIDOR_FINAL);
  const falta = textoDeLoQueFalta([
    ['condición IVA', condicionIva !== ''],
    ['tipo de documento', tipoDoc !== ''],
    ['número de documento', !requiereDocumento || nroDoc.trim() !== ''],
  ]);

  async function continuar() {
    setEnviando(true);
    setFallo(null);
    setSinEco(false);
    try {
      const visto = await onGuardar({
        condicionIva: Number(condicionIva),
        tipoDoc: Number(tipoDoc),
        nroDoc,
        nombre,
        domicilio,
      });
      setSinEco(visto === false);
    } catch (err) {
      setFallo(textoDeFalloAlGuardar(err));
    } finally {
      setEnviando(false);
    }
  }

  const avisos = avisosDelFormulario(estado, 'cliente', { enviando, fallo, sinEco });
  // El aviso va arriba y «Continuar» abajo: sin traerlo a la vista, puede quedar fuera.
  const refAviso = useRef<HTMLDivElement>(null);
  const textoAviso = avisos.join('\n');
  useEffect(() => {
    if (textoAviso !== '') refAviso.current?.scrollIntoView?.({ block: 'nearest' });
  }, [textoAviso]);

  return (
    <div ref={foco} className="paso-cliente" data-testid={testID}>
      <h2 className="paso-cliente__titulo">Cliente</h2>

      {avisos.length > 0 && (
        <div ref={refAviso} className="paso-cliente__motivo" role="alert" data-testid={`${testID}-motivo`}>
          {avisos.map((aviso) => (
            <div key={aviso}>{aviso}</div>
          ))}
        </div>
      )}

      <label className="paso-cliente__campo">
        <span className="paso-cliente__etiqueta">Condición IVA</span>
        <select
          data-testid={`${testID}-condicion-iva`}
          value={condicionIva}
          onChange={(e) => setCondicionIva(e.target.value)}
        >
          <option value="">Elegí una opción</option>
          {OPCIONES_CONDICION_IVA_RECEPTOR.map((o) => (
            <option key={o.valor} value={o.valor}>
              {o.etiqueta}
            </option>
          ))}
        </select>
      </label>

      <label className="paso-cliente__campo">
        <span className="paso-cliente__etiqueta">Tipo de documento</span>
        <select
          data-testid={`${testID}-tipo-doc`}
          value={tipoDoc}
          onChange={(e) => setTipoDoc(e.target.value)}
        >
          <option value="">Elegí una opción</option>
          {OPCIONES_TIPO_DOC.map((o) => (
            <option key={o.valor} value={o.valor}>
              {o.etiqueta}
            </option>
          ))}
        </select>
      </label>

      <label className="paso-cliente__campo">
        {/* La etiqueta dice la verdad según el tipo elegido, en vez de dejar al usuario adivinando
            por qué el botón no se habilita. Es la otra mitad del arreglo: no alcanza con dejar de
            exigir de más, hay que decir qué se exige. */}
        <span className="paso-cliente__etiqueta">
          {requiereDocumento ? 'Número de documento' : 'Número de documento (opcional)'}
        </span>
        <input
          data-testid={`${testID}-nro-doc`}
          type="text"
          inputMode="numeric"
          value={nroDoc}
          onChange={(e) => setNroDoc(e.target.value)}
        />
      </label>

      <label className="paso-cliente__campo">
        <span className="paso-cliente__etiqueta">Nombre / Razón social (opcional)</span>
        <input
          data-testid={`${testID}-nombre`}
          type="text"
          value={nombre}
          onChange={(e) => setNombre(e.target.value)}
        />
      </label>

      <label className="paso-cliente__campo">
        <span className="paso-cliente__etiqueta">Domicilio (opcional)</span>
        <input
          data-testid={`${testID}-domicilio`}
          type="text"
          value={domicilio}
          onChange={(e) => setDomicilio(e.target.value)}
        />
      </label>

      {falta !== null && !enviando && (
        <p className="facturacion-paso__falta" data-testid={`${testID}-falta`}>
          {falta}
        </p>
      )}
      <div className="paso-cliente__acciones" data-testid={`${testID}-botones`}>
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
