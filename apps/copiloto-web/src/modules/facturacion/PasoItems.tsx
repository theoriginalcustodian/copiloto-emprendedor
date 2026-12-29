import { useRef, useState } from 'react';

import {
  ApiError,
  avisosDelPaso,
  esDecimal,
  esResultadoIncierto,
  esSesionCambiada,
  formatearCantidad,
  formatearImporte,
  normalizarDecimal,
  type EstadoFacturaResp,
  type ItemFactura,
  type NuevoItem,
  textoDeLoQueFalta,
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
  /** Clave cuya anulación ya se mandó: el servidor puede descartarla, así que no se vuelve a guardar con ella. */
  const claveAnulada = useRef<string | null>(null);

  const falta = textoDeLoQueFalta([
    ['descripción', descripcion.trim() !== ''],
    ['cantidad', cantidad !== ''],
    ['precio unitario', precioUnitario !== ''],
  ]);
  // Con los tres campos vacíos no se dice nada: puede no querer agregar otro ítem.
  const empezado = descripcion !== '' || cantidad !== '' || precioUnitario !== '';
  const enviando = ocupado && quitando === null;
  const avisos = ocupado ? [] : avisosDelPaso(estado, 'items');

  function limpiar() {
    setAviso(null);
    setEnDuda(null);
    setOfreceActualizar(false);
    setDescripcion('');
    setCantidad('');
    setPrecioUnitario('');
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
    if (enDuda?.clave === claveAnulada.current) return void actualizar();
    void deAUno(async () => {
      let item = enDuda;
      if (item === null) {
        setAviso(null);
        if (!esDecimal(cantidad)) return (setAviso('Revisá la cantidad: escribila como 1.500,50.'), false);
        if (!esDecimal(precioUnitario)) return (setAviso('Revisá el precio: escribilo como 1.500,50.'), false);
        item = {
          clave: generarId(),
          descripcion,
          cantidad: normalizarDecimal(cantidad),
          precioUnitario: normalizarDecimal(precioUnitario),
        };
      }
      setAviso(null);
      setOfreceActualizar(false);
      try {
        const leido = await onAgregar(item);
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
      let llego = false;
      if (enDuda !== null) {
        llego = enDuda.clave !== claveAnulada.current && leido.items.some((i) => i.clave === enDuda.clave);
        // El alta puede llegar después: se anula su clave en el servidor antes de soltarla.
        if (!llego) {
          claveAnulada.current = enDuda.clave;
          try {
            // Sin ver cómo quedó, la lista podría mostrar un ítem ya anulado: sigue en duda.
            if ((await onQuitar({ ...enDuda, subtotal: '' } as ItemFactura, -1)) === null) return false;
          } catch (err) {
            // 404: la factura se cerró y ya no recibe nada. Con otra falla sigue en duda.
            if (!(err instanceof ApiError && err.status === 404)) return false;
          }
        }
      }
      setSinVer(false);
      setOfreceActualizar(false);
      if (enDuda === null) setAviso(null);
      else if (llego) limpiar();
      else {
        setEnDuda(null);
        setAviso('Fijate en la lista: si el cambio no está, volvé a guardarlo.');
        return false; // «Volver al resumen» se queda: irse perdería lo escrito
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
                {formatearCantidad(item.cantidad)} × {formatearImporte(item.precioUnitario)} = {formatearImporte(item.subtotal)}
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
        {avisos.length > 0 && (
          <div className="seccion-cobro__error" role="alert" data-testid={`${testID}-avisos`}>
            {avisos.map((a) => (
              <div key={a}>{a}</div>
            ))}
          </div>
        )}
        {aviso != null && (
          <p className="seccion-cobro__error" role="alert" data-testid={`${testID}-error`}>
            {aviso}
          </p>
        )}
        {falta !== null && empezado && !ocupado && (
          <p className="facturacion-paso__falta" data-testid={`${testID}-falta`}>
            {falta}
          </p>
        )}
        <Button
          variant="ghost"
          onClick={agregar}
          disabled={falta !== null || ocupado}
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

      {/* Sin cliente el servidor manda 0: no es un total. */}
      {estado.receptor && (
        <p className="paso-items__total" data-testid={`${testID}-total`}>
          Total: {formatearImporte(estado.total)}
        </p>
      )}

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
