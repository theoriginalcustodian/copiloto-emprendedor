import { type FormEvent, useRef, useState } from 'react';

import {
  ApiError,
  cambiosDeGasto,
  CATEGORIAS_GASTO,
  corregirGasto,
  crearGasto,
  ETIQUETA_CATEGORIA,
  ETIQUETA_ORIGEN_GASTO,
  esDecimalPositivo,
  esResultadoIncierto,
  normalizarDecimal,
  type CategoriaGasto,
  type Gasto,
  type OrigenGasto,
} from '@copiloto/core';

import { Button, useFocoAlMontar } from '../../design-system';
import { generarId } from '../../util/id';

/**
 * Port de `apps/mobile/src/modules/gastos/FormularioGasto.tsx` — MISMA validación (sólo el monto es
 * obligatorio, la condición de habilitado replica la del backend a propósito, ver ese archivo) y
 * MISMO body armado (opcionales vacíos no se mandan). Sólo cambia la capa de presentación:
 * `<input>`/`<select>` nativos de HTML en vez de los primitivos glass de RN.
 *
 * `iniciales` (contrato `cards-propuesto-web`, 2026-08-12): precarga desde `gasto_propuesto` —
 * mismo mecanismo que `ValoresInicialesPresupuesto` de `FormularioPresupuesto`. `montoSugerido` es
 * la lectura del OCR (origen `'foto'`): se muestra como cita tocable, NUNCA precarga sola el campo
 * `monto` — ver el docstring del mobile para el porqué (no prestarle autoridad a un número alucinado).
 */
export interface ValoresInicialesGasto {
  monto?: string;
  categoria?: CategoriaGasto;
  proveedor?: string;
  medioPago?: string;
  descripcion?: string;
  fecha?: string;
  montoSugerido?: string;
}

export interface FormularioGastoProps {
  origen: OrigenGasto;
  iniciales?: ValoresInicialesGasto;
  onCreado: (gasto: Gasto) => void;
  onCancelar: () => void;
  /**
   * El `id` del `ChatMessage` que trae la card (IDEM-gasto/BL-V33, mismo mecanismo que `mensajeId`
   * de `FormularioPresupuesto` — ver el docstring mobile de `FormularioGasto` para el porqué). Si
   * viene, la `idemKey` se deriva de él en vez de nacer con el montaje.
   */
  mensajeId?: string;
  /** Con un gasto, el formulario lo CORRIGE en vez de dar de alta otro. */
  corrige?: Gasto;
  /** La corrección dio 404: el gasto ya no existe. */
  onNoEncontrado?: () => void;
  /** Se cancela después de un resultado incierto: el servidor pudo haber guardado. */
  onReleer?: () => void;
}

export function FormularioGasto({
  origen,
  iniciales,
  onCreado,
  onCancelar,
  mensajeId,
  corrige,
  onNoEncontrado,
  onReleer,
}: FormularioGastoProps) {
  const foco = useFocoAlMontar<HTMLFormElement>();
  const [monto, setMonto] = useState(corrige?.monto ?? iniciales?.monto ?? '');
  const [categoria, setCategoria] = useState<CategoriaGasto>(corrige?.categoria ?? iniciales?.categoria ?? 'otros');
  const [proveedor, setProveedor] = useState(corrige?.proveedor ?? iniciales?.proveedor ?? '');
  const [medioPago, setMedioPago] = useState(corrige?.medioPago ?? iniciales?.medioPago ?? '');
  const [descripcion, setDescripcion] = useState(corrige?.descripcion ?? iniciales?.descripcion ?? '');
  const [fecha, setFecha] = useState(corrige?.fecha ?? '');
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // IDEM-gasto/BL-V33: misma derivación que el mobile — ver el docstring de `mensajeId`.
  const idemKey = useRef(mensajeId != null ? `gasto:${mensajeId}` : generarId());

  // El estado `guardando` llega un redibujo tarde: el candado corta el segundo toque del mismo turno.
  const candado = useRef(false);
  const incierto = useRef(false);

  const puedeGuardar = esDecimalPositivo(monto) && !guardando && (corrige == null || fecha !== '');

  function liberar(mensaje: string | null) {
    candado.current = false;
    setGuardando(false);
    setError(mensaje);
  }

  function cancelar() {
    if (incierto.current) onReleer?.();
    onCancelar();
  }

  async function corregir(original: Gasto) {
    const cambios = cambiosDeGasto(original, { monto, fecha, categoria, proveedor, medioPago, descripcion });
    if (Object.keys(cambios).length === 0) {
      onCreado(original);
      return;
    }
    try {
      const res = await corregirGasto(original.id, cambios);
      if (res.status === 'ok') {
        onCreado(res.gasto);
        return;
      }
      if (res.status === 'no_disponible') {
        liberar('Todavía no se puede corregir gastos en tu copiloto.');
        return;
      }
      liberar(null);
      onNoEncontrado?.();
    } catch (err) {
      if (esResultadoIncierto(err)) {
        incierto.current = true;
        liberar('No pudimos confirmar si se guardó. Probá de nuevo.');
        return;
      }
      liberar((err instanceof ApiError && err.detail) || 'No pudimos guardar el gasto.');
    }
  }

  async function guardar(event: FormEvent) {
    event.preventDefault();
    if (!puedeGuardar || candado.current) return;
    candado.current = true;
    setGuardando(true);
    setError(null);
    if (corrige != null) {
      await corregir(corrige);
      return;
    }
    try {
      const res = await crearGasto({
        monto: normalizarDecimal(monto),
        origen,
        categoria,
        ...(proveedor.trim() !== '' ? { proveedor: proveedor.trim() } : {}),
        ...(medioPago.trim() !== '' ? { medioPago: medioPago.trim() } : {}),
        ...(descripcion.trim() !== '' ? { descripcion: descripcion.trim() } : {}),
        ...(iniciales?.fecha !== undefined ? { fecha: iniciales.fecha } : {}),
        ...(iniciales?.montoSugerido !== undefined ? { montoSugerido: iniciales.montoSugerido } : {}),
        idemKey: idemKey.current,
      });
      if (res.status === 'no_disponible') {
        liberar('Los gastos todavía no están disponibles en tu copiloto.');
        return;
      }
      onCreado(res.gasto);
    } catch (err) {
      const detalle = err instanceof ApiError ? err.detail : null;
      liberar(detalle != null && detalle !== '' ? detalle : 'No pudimos guardar el gasto.');
    }
  }

  return (
    <form ref={foco} className="formulario-gasto" data-testid="formulario-gasto" onSubmit={(e) => void guardar(e)}>
      {/* BL-C4: de dónde salió lo que se está confirmando. Es lo que le dice al usuario cuánto
          confiar en los valores precargados (una lectura de foto o de voz vs. algo que tipeó él). */}
      {corrige != null ? (
        <h2 className="formulario-gasto__titulo">Corregir el gasto</h2>
      ) : (
        <p className="formulario-gasto__origen" data-testid="gasto-origen" data-origen={origen}>
          {ETIQUETA_ORIGEN_GASTO[origen]}
        </p>
      )}

      <label className="formulario-gasto__campo">
        <span className="formulario-gasto__etiqueta">Cuánto gastaste</span>
        <input
          data-testid="gasto-monto"
          type="text"
          inputMode="decimal"
          value={monto}
          onChange={(e) => setMonto(e.target.value)}
          placeholder="15000,50"
          disabled={guardando}
        />
      </label>

      {/* La sugerencia del OCR (origen 'foto') se muestra como CITA del ticket, sin tratamiento que
          sugiera validación — ver el docstring de arriba y el de `apps/mobile/.../FormularioGasto.tsx`.
          Es TOCABLE: llena el campo, no lo precarga sola. */}
      {corrige == null && iniciales?.montoSugerido != null && (
        <button
          type="button"
          className="formulario-gasto__sugerido"
          data-testid="gasto-monto-sugerido"
          onClick={() => setMonto(iniciales.montoSugerido as string)}
          disabled={guardando}
        >
          Del ticket leímos: {iniciales.montoSugerido} — tocá para usarlo
        </button>
      )}

      {corrige != null && (
        <label className="formulario-gasto__campo">
          <span className="formulario-gasto__etiqueta">Fecha</span>
          <input
            data-testid="gasto-fecha"
            type="date"
            required
            value={fecha}
            onChange={(e) => setFecha(e.target.value)}
            disabled={guardando}
          />
        </label>
      )}

      <label className="formulario-gasto__campo">
        <span className="formulario-gasto__etiqueta">Categoría</span>
        <select
          data-testid="gasto-categoria"
          value={categoria}
          onChange={(e) => setCategoria(e.target.value as CategoriaGasto)}
          disabled={guardando}
        >
          {CATEGORIAS_GASTO.map((c) => (
            <option key={c} value={c}>
              {ETIQUETA_CATEGORIA[c]}
            </option>
          ))}
        </select>
      </label>

      <label className="formulario-gasto__campo">
        <span className="formulario-gasto__etiqueta">Proveedor (opcional)</span>
        <input
          data-testid="gasto-proveedor"
          type="text"
          maxLength={120}
          value={proveedor}
          onChange={(e) => setProveedor(e.target.value)}
          disabled={guardando}
        />
      </label>

      <label className="formulario-gasto__campo">
        <span className="formulario-gasto__etiqueta">Cómo lo pagaste (opcional)</span>
        <input
          data-testid="gasto-medio-pago"
          type="text"
          maxLength={40}
          placeholder="efectivo, transferencia…"
          value={medioPago}
          onChange={(e) => setMedioPago(e.target.value)}
          disabled={guardando}
        />
      </label>

      <label className="formulario-gasto__campo">
        <span className="formulario-gasto__etiqueta">Detalle (opcional)</span>
        <textarea
          data-testid="gasto-descripcion"
          maxLength={500}
          value={descripcion}
          onChange={(e) => setDescripcion(e.target.value)}
          disabled={guardando}
        />
      </label>

      {error != null && (
        <p className="formulario-gasto__error" data-testid="gasto-error" role="alert">
          {error}
        </p>
      )}

      <div className="formulario-gasto__acciones" data-testid="gasto-acciones">
        <Button type="button" variant="cancel" onClick={cancelar} data-testid="gasto-cancelar">
          Cancelar
        </Button>
        <Button type="submit" disabled={!puedeGuardar} data-testid="gasto-guardar">
          {guardando ? 'Guardando…' : corrige != null ? 'Guardar los cambios' : 'Guardar el gasto'}
        </Button>
      </div>
    </form>
  );
}
