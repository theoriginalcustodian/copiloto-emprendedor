import { useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import {
  ApiError,
  decimalParaEditar,
  esDecimal,
  esResultadoIncierto,
  esSesionCambiada,
  itemEnLaLista,
  normalizarDecimal,
  type EstadoFacturaResp,
  type ItemFactura,
  type NuevoItem,
} from '@copiloto/core';

import { useTema } from '../../theme/ThemeProvider';
import { CampoNumero, CampoTexto, FilaBotones } from '../../theme/glass/campos';
import { PRESS_FADE, pressableStyle } from '../../theme/glass/presion';
import { Row } from '../../theme/glass/Row';
import { generarId } from '../../util/id';

const SIN_VER = 'Mandamos el cambio, pero no pudimos actualizar la lista.';

/**
 * Paso 2 — Ítems. Lista + alta + borrado. 🔴 **`subtotal`/`total` los muestra tal cual los manda el
 * backend (`estado.items[].subtotal`, `estado.total`) -- ninguna suma ni multiplicación vive acá.** Es
 * la regla central del plan de facturación: dos calculadoras de importes (la app y AFIP) divergen, y
 * sólo el backend es la fiscal. `cantidad`/`precioUnitario` viajan y se muestran como STRING de punta a
 * punta (mismo criterio que `CampoNumero`).
 */
export interface PasoItemsProps {
  estado: EstadoFacturaResp;
  /** Agrega, o corrige el ítem de esa `clave`. Devuelve el estado leído; `null` si no se pudo ver. */
  onAgregar: (item: NuevoItem) => Promise<EstadoFacturaResp | null>;
  onQuitar: (item: ItemFactura, indice: number) => Promise<EstadoFacturaResp | null>;
  /** Relee y muestra lo leído; lanza si no pudo. */
  onActualizar: () => Promise<EstadoFacturaResp>;
  /** SM-H1 — cada fila con clave ofrece «Editar». */
  permiteEditar?: boolean;
  modoEdicion?: boolean;
  onVolverResumen?: () => void;
  testID?: string;
}

export function PasoItems({
  estado,
  onAgregar,
  onQuitar,
  onActualizar,
  permiteEditar = false,
  modoEdicion = false,
  onVolverResumen,
  testID = 'facturacion-paso-items',
}: PasoItemsProps) {
  const tema = useTema();
  const [descripcion, setDescripcion] = useState('');
  const [cantidad, setCantidad] = useState('');
  const [precioUnitario, setPrecioUnitario] = useState('');
  const [ocupado, setOcupado] = useState(false);
  const [quitando, setQuitando] = useState<number | null>(null);
  /** Clave del ítem que se está corrigiendo. */
  const [editando, setEditando] = useState<string | null>(null);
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
    setEditando(null);
    setDescripcion('');
    setCantidad('');
    setPrecioUnitario('');
  }

  function editar(item: ItemFactura) {
    if (item.clave === null) return;
    setAviso(null);
    setOfreceActualizar(false);
    setEditando(item.clave);
    setDescripcion(item.descripcion);
    setCantidad(decimalParaEditar(item.cantidad));
    setPrecioUnitario(decimalParaEditar(item.precioUnitario));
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
          clave: editando ?? sueltaLibre() ?? generarId(),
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
    <View testID={testID} style={[styles.contenedor, { gap: tema.espacio.md }]}>
      <Text style={{ color: tema.color.texto, fontFamily: tema.fuente.uiSemibold, fontSize: tema.tipo.grande }}>
        Ítems
      </Text>

      {estado.items.length === 0 && (
        <Text testID={`${testID}-vacio`} style={{ color: tema.color.textoTenue, fontSize: tema.tipo.base }}>
          Todavía no agregaste ningún ítem.
        </Text>
      )}

      {estado.items.map((item, indice) => (
        <Row key={item.clave ?? `${item.descripcion}-${indice}`} testID={`${testID}-fila-${indice}`}>
          <View style={[styles.filaContenido, { gap: tema.espacio.sm }]}>
            <View style={styles.filaTextos}>
              <Text style={{ color: tema.color.texto, fontFamily: tema.fuente.uiMedium, fontSize: tema.tipo.base }}>
                {item.descripcion}
              </Text>
              <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
                {item.cantidad} × {item.precioUnitario} = {item.subtotal}
              </Text>
            </View>
            {permiteEditar && item.clave !== null && (
              <Pressable
                testID={`${testID}-editar-${indice}`}
                accessibilityRole="button"
                onPress={() => editar(item)}
                // Tras un cambio sin ver no: dos correcciones sin una lectura en el medio pueden llegar al revés.
                disabled={ocupado || enDuda !== null || sinVer}
                style={pressableStyle(undefined, PRESS_FADE)}
              >
                <Text style={{ color: tema.color.acentoTinta, fontFamily: tema.fuente.uiSemibold, fontSize: tema.tipo.chico }}>
                  Editar
                </Text>
              </Pressable>
            )}
            <Pressable
              testID={`${testID}-eliminar-${indice}`}
              accessibilityRole="button"
              onPress={() => quitar(item, indice)}
              disabled={ocupado || enDuda !== null}
              style={pressableStyle(undefined, PRESS_FADE)}
            >
              <Text style={{ color: tema.color.peligro, fontFamily: tema.fuente.uiSemibold, fontSize: tema.tipo.chico }}>
                {quitando === indice ? 'Quitando…' : 'Eliminar'}
              </Text>
            </Pressable>
          </View>
        </Row>
      ))}

      <View style={{ gap: tema.espacio.sm }}>
        <CampoTexto
          etiqueta="Descripción"
          valor={descripcion}
          onChange={setDescripcion}
          deshabilitado={enDuda !== null || enviando}
          testID={`${testID}-descripcion`}
        />
        <CampoNumero
          etiqueta="Cantidad"
          valor={cantidad}
          onChange={setCantidad}
          deshabilitado={enDuda !== null || enviando}
          testID={`${testID}-cantidad`}
        />
        <CampoNumero
          etiqueta="Precio unitario"
          valor={precioUnitario}
          onChange={setPrecioUnitario}
          deshabilitado={enDuda !== null || enviando}
          testID={`${testID}-precio-unitario`}
        />
        {aviso != null && (
          <Text
            testID={`${testID}-error`}
            accessibilityRole="alert"
            style={{ color: tema.color.peligro, fontSize: tema.tipo.chico }}
          >
            {aviso}
          </Text>
        )}
        <FilaBotones
          testID={`${testID}-agregar-botones`}
          botones={[
            {
              etiqueta: enviando
                ? 'Guardando…'
                : enDuda !== null
                  ? 'Probar de nuevo'
                  : editando !== null
                    ? 'Guardar el ítem'
                    : 'Agregar ítem',
              onPress: agregar,
              variante: 'secundario',
              deshabilitado: !listoLocal || ocupado,
              testID: `${testID}-agregar`,
            },
            ...(faltaLeer
              ? [
                  {
                    etiqueta: 'Actualizar',
                    onPress: () => void actualizar(),
                    deshabilitado: ocupado,
                    testID: `${testID}-actualizar`,
                  },
                ]
              : []),
            ...(editando !== null && enDuda === null
              ? [
                  {
                    etiqueta: 'Dejarlo como está',
                    onPress: limpiar,
                    deshabilitado: ocupado,
                    testID: `${testID}-editar-cancelar`,
                  },
                ]
              : []),
          ]}
        />
      </View>

      <Text testID={`${testID}-total`} style={{ color: tema.color.acentoTinta, fontFamily: tema.fuente.uiBold, fontSize: tema.tipo.grande }}>
        Total: {estado.total}
      </Text>

      {modoEdicion && onVolverResumen && (
        <FilaBotones
          testID={`${testID}-volver-botones`}
          botones={[
            {
              etiqueta: 'Volver al resumen',
              onPress: () => void volver(),
              deshabilitado: ocupado,
              testID: `${testID}-volver`,
            },
          ]}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  contenedor: { flex: 1 },
  filaContenido: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flex: 1 },
  filaTextos: { flexShrink: 1, gap: 2 },
});
