import { useRef, useState } from 'react';

import {
  ApiError,
  esDecimal,
  esResultadoIncierto,
  esSesionCambiada,
  itemEnLaLista,
  normalizarDecimal,
  type EstadoFacturaResp,
  type ItemFactura,
  type NuevoItem,
} from '@copiloto/core';

import { Button, useFocoAlMontar } from '../../design-system';
import { generarId } from '../../util/id';

const SIN_VER = 'Mandamos el cambio, pero no pudimos actualizar la lista.';

/**
 * Paso 2 — Ítems. Port de `apps/mobile/src/modules/facturacion/PasoItems.tsx` — lista + alta + borrado.
 * 🔴 **`subtotal`/`total` los muestra tal cual los manda el backend (`estado.items[].subtotal`,
 * `estado.total`) -- ninguna suma ni multiplicación vive acá.** Es la regla central del plan de
 * facturación: dos calculadoras de importes (la app y AFIP) divergen, y sólo el backend es la fiscal.
 * `cantidad`/`precioUnitario` viajan y se muestran como STRING de punta a punta.
 */
export interface PasoItemsProps {
  estado: EstadoFacturaResp;
  /** Agrega el ítem de esa `clave`. Devuelve el estado leído; `null` si no se pudo ver. */
  onAgregar: (item: NuevoItem) => Promise<EstadoFacturaResp | null>;
  onQuitar: (item: ItemFactura, indice: number) => Promise<EstadoFacturaResp | null>;
  /** Relee y muestra lo leído; lanza si no pudo. */
  onActualizar: () => Promise<EstadoFacturaResp>;
  modoEdicion?: boolean;
  onVolverResumen?: () => void;
  testID?: string;
}

export function PasoItems({
  estado,
  onAgregar,
  onQuitar,
  onActualizar,
  modoEdicion = false,
  onVolverResumen,
  testID = 'facturacion-paso-items',
}: PasoItemsProps) {
  const foco = useFocoAlMontar<HTMLDivElement>();
  const [descripcion, setDescripcion] = useState('');
  const [cantidad, setCantidad] = useState('');
  const [precioUnitario, setPrecioUnitario] = useState('');
  const [ocupado, setOcupado] = useState(false);
  const [quitando, setQuitando] = useState<number | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  /** El pedido que se mandó y no contestó. */
  const [enDuda, setEnDuda] = useState<NuevoItem | null>(null);
  const [sinVer, setSinVer] = useState(false);
  const [ofreceActualizar, setOfreceActualizar] = useState(false);
  const enCurso = useRef(false);
  /** Clave del pedido que «Actualizar» no encontró: puede llegar después, y con la misma clave no duplica.
   * Se suelta recién al guardar o quitar un ítem con esa clave. */
  const claveSuelta = useRef<string | null>(null);

  const listoLocal = descripcion.trim() !== '' && cantidad !== '' && precioUnitario !== '';
  const enviando = ocupado && quitando === null;

  function limpiar() {
    setAviso(null);
    setEnDuda(null);
    setOfreceActualizar(false);
    setDescripcion('');
    setCantidad('');
    setPrecioUnitario('');
  }

  /** La suelta sirve sólo si no figura en la lista: si ya llegó, usarla pisaría ese ítem. */
  function sueltaLibre() {
    const clave = claveSuelta.current;
    return estado.items.some((i) => i.clave === clave) ? null : clave;
  }

  function soltar(clave: string | null) {
    if (clave === claveSuelta.current) claveSuelta.current = null;
  }

  /** Un pedido por vez: el `ref` corta el segundo toque del mismo instante, antes de deshabilitar. */
  async function deAUno(tarea: () => Promise<boolean>): Promise<boolean> {
    if (enCurso.current) return false;
    enCurso.current = true;
    setOcupado(true);
    try {
      return await tarea();
    } finally {
      enCurso.current = false;
      setOcupado(false);
      setQuitando(null);
    }
  }

  /** `null` = el cambio entró pero no se pudo ver en la lista. */
  function anotarLectura(leido: EstadoFacturaResp | null) {
    setSinVer(leido === null);
    if (leido === null) setAviso(SIN_VER);
  }

  function fallo(err: unknown, enDudaTexto: string, texto: string) {
    const incierto = esResultadoIncierto(err);
    setAviso(incierto ? enDudaTexto : (err instanceof ApiError && err.detail) || texto);
    // 404: la factura ya no está abierta; releer muestra cómo quedó.
    setOfreceActualizar(err instanceof ApiError && err.status === 404);
    return incierto;
  }

  function agregar() {
    void deAUno(async () => {
      let item = enDuda;
      if (item === null) {
        setAviso(null);
        if (!esDecimal(cantidad)) return (setAviso('Revisá la cantidad: escribila como 1.500,50.'), false);
        if (!esDecimal(precioUnitario)) return (setAviso('Revisá el precio: escribilo como 1.500,50.'), false);
        item = {
          clave: sueltaLibre() ?? generarId(),
          descripcion,
          cantidad: normalizarDecimal(cantidad),
          precioUnitario: normalizarDecimal(precioUnitario),
        };
      }
      setAviso(null);
      setOfreceActualizar(false);
      try {
        const leido = await onAgregar(item);
        soltar(item.clave);
        limpiar();
        anotarLectura(leido);
        return true;
      } catch (err) {
        if (esSesionCambiada(err)) return false;
        // Sin respuesta se guarda el pedido entero: repetirlo es mandar lo mismo, con la misma clave.
        setEnDuda(fallo(err, 'No pudimos confirmar si el ítem se guardó.', 'No pudimos guardar el ítem. Probá de nuevo.') ? item : null);
        return false;
      }
    });
  }

  function quitar(item: ItemFactura, indice: number) {
    void deAUno(async () => {
      setQuitando(indice);
      // El servidor descarta en silencio lo que llegue con una clave quitada.
      soltar(item.clave);
      limpiar();
      try {
        anotarLectura(await onQuitar(item, indice));
        return true;
      } catch (err) {
        if (esSesionCambiada(err)) return false;
        if (fallo(err, 'No pudimos confirmar si el ítem se quitó.', 'No pudimos quitar el ítem. Probá de nuevo.')) {
          setOfreceActualizar(true);
        }
        return false;
      }
    });
  }

  function actualizar(): Promise<boolean> {
    return deAUno(async () => {
      let leido: EstadoFacturaResp;
      try {
        leido = await onActualizar();
      } catch {
        return false; // todo queda como estaba: el aviso y el botón siguen
      }
      setSinVer(false);
      setOfreceActualizar(false);
      if (enDuda === null) setAviso(null);
      else if (itemEnLaLista(leido, enDuda)) limpiar();
      else {
        // Una clave que ya figura es de otro cambio (una corrección): no pisa la suelta.
        if (!leido.items.some((i) => i.clave === enDuda.clave)) claveSuelta.current = enDuda.clave;
        setEnDuda(null);
        setAviso('Fijate en la lista: si el cambio no está, volvé a guardarlo.');
      }
      return true;
    });
  }

  const faltaLeer = enDuda !== null || sinVer || ofreceActualizar;

  /** Con la lista sin ver no se llega al resumen: mostraría algo que la persona no vio. */
  async function volver() {
    if (faltaLeer && !(await actualizar())) return;
    onVolverResumen?.();
  }

  return (
    <div ref={foco} className="paso-items" data-testid={testID}>
      <h2 className="paso-items__titulo">Ítems</h2>

      {estado.items.length === 0 && (
        <p className="paso-items__vacio" data-testid={`${testID}-vacio`}>
          Todavía no agregaste ningún ítem.
        </p>
      )}

      <div className="paso-items__lista">
        {estado.items.map((item, indice) => (
          <div className="paso-items__fila" data-testid={`${testID}-fila-${indice}`} key={item.clave ?? `${item.descripcion}-${indice}`}>
            <div className="paso-items__fila-textos">
              <p className="paso-items__fila-descripcion">{item.descripcion}</p>
              <p className="paso-items__fila-detalle">
                {item.cantidad} × {item.precioUnitario} = {item.subtotal}
              </p>
            </div>
            <Button
              variant="danger"
              onClick={() => quitar(item, indice)}
              disabled={ocupado || enDuda !== null}
              data-testid={`${testID}-eliminar-${indice}`}
            >
              {quitando === indice ? 'Quitando…' : 'Eliminar'}
            </Button>
          </div>
        ))}
      </div>

      <div className="paso-items__alta">
        <label className="paso-items__campo">
          <span className="paso-items__etiqueta">Descripción</span>
          <input
            data-testid={`${testID}-descripcion`}
            type="text"
            disabled={enDuda !== null || enviando}
            value={descripcion}
            onChange={(e) => setDescripcion(e.target.value)}
          />
        </label>
        <label className="paso-items__campo">
          <span className="paso-items__etiqueta">Cantidad</span>
          <input
            data-testid={`${testID}-cantidad`}
            type="text"
            disabled={enDuda !== null || enviando}
            inputMode="decimal"
            value={cantidad}
            onChange={(e) => setCantidad(e.target.value)}
          />
        </label>
        <label className="paso-items__campo">
          <span className="paso-items__etiqueta">Precio unitario</span>
          <input
            data-testid={`${testID}-precio-unitario`}
            type="text"
            disabled={enDuda !== null || enviando}
            inputMode="decimal"
            value={precioUnitario}
            onChange={(e) => setPrecioUnitario(e.target.value)}
          />
        </label>
        {aviso != null && (
          <p className="seccion-cobro__error" role="alert" data-testid={`${testID}-error`}>
            {aviso}
          </p>
        )}
        <Button
          variant="ghost"
          onClick={agregar}
          disabled={!listoLocal || ocupado}
          data-testid={`${testID}-agregar`}
        >
          {enviando ? 'Agregando…' : enDuda !== null ? 'Probar de nuevo' : 'Agregar ítem'}
        </Button>
        {faltaLeer && (
          <Button variant="ghost" onClick={() => void actualizar()} disabled={ocupado} data-testid={`${testID}-actualizar`}>
            Actualizar
          </Button>
        )}
      </div>

      <p className="paso-items__total" data-testid={`${testID}-total`}>
        Total: {estado.total}
      </p>

      {modoEdicion && onVolverResumen && (
        <div className="paso-items__acciones" data-testid={`${testID}-volver-botones`}>
          <Button variant="cancel" onClick={() => void volver()} disabled={ocupado} data-testid={`${testID}-volver`}>
            Volver al resumen
          </Button>
        </div>
      )}
    </div>
  );
}
