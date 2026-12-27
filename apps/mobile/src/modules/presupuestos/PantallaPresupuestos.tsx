import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
// 🔴 `RefreshControl` de RNGH, no el de `react-native`: el scroll de RNGH espera a ESE handler
// (`waitFor`). Con el de RN, `onRefresh` se disparaba a mitad del arrastre (DEVICE15 H4).
import { RefreshControl } from 'react-native-gesture-handler';

import {
  formatearImporte,
  LIMITE_LISTADO_PRESUPUESTOS,
  listadoTruncado,
  listarPresupuestos,
  obtenerPresupuesto,
  type Presupuesto,
  type SugerenciasPresupuesto,
} from '@copiloto/core';

import { DetallePresupuesto } from './DetallePresupuesto';
import { FormularioPresupuesto, type ValoresInicialesPresupuesto } from './FormularioPresupuesto';
import { TarjetaPresupuesto } from './TarjetaPresupuesto';
import { BuscadorActividad } from '../actividad/BuscadorActividad';
import { CargarMas } from '../paginas/CargarMas';
import { usePaginas } from '../paginas/usePaginas';
import { AvisoReintentar } from '../../theme/AvisoReintentar';
import { BloqueCifra, elevacion } from '../../theme/BloqueCifra';
import { centavosADecimal, chipResumenEspera, resumenEspera } from './resumenEspera';
import { DIBUJO_PRESUPUESTO } from './dibujoPresupuesto';
import { AvisoDictado, inicialesDePresupuesto, DockFuncion, useDictadoPorFuncion } from '../voz';
import { BotonAcceso, IconoLapiz } from '../../theme/BotonAcceso';
import { FilaBotones, ScrollFormulario } from '../../theme/glass/campos';
import { MarcoGlass } from '../../theme/glass/MarcoGlass';
import { useTema } from '../../theme/ThemeProvider';
import { VacioFuncion } from '../../theme/VacioFuncion';

const PLACEHOLDER_DOCK = 'Un presupuesto, o hablá…';

/**
 * `PantallaPresupuestos` — la función "Presupuestos" del escritorio: listado, alta y detalle, todo en
 * UN solo `MarcoGlass`.
 *
 * 🔴 **Un glass, no una ruta por paso.** Mismo criterio que Facturación, y por el mismo motivo ya
 * pagado: *"apilar 5 modales para un formulario es justo lo que rompió la app"* (`empujarUnaVez`). El
 * alta es una vista de esta pantalla; el detalle es un overlay LOCAL. Ninguno toca el stack.
 *
 * 🔴 **Tres disparadores de recarga, y ninguno sobra** — la lección de "Mis comprobantes", donde la
 * lista cargaba al montar y nada más, y el operador vio hasta la factura N° 15 mientras la 18 ya
 * existía:
 *   1. **al montar** — la primera pintura;
 *   2. **al crear** un presupuesto — el cambio que produjo esta misma pantalla;
 *   3. **al tirar hacia abajo** — y este es el único que cubre lo que cambió AFUERA (el copiloto
 *      creando un presupuesto por chat, u otro dispositivo). Sin él, el dato viejo se ve idéntico al
 *      fresco y no hay forma de que el usuario pida "volvé a preguntar".
 *
 * 🔴 **El listado trae SÓLO los vigentes.** Lo decide el backend (`NOT EXISTS` en SQL), no un filtro
 * de acá: filtrar del lado del cliente con `reemplazadoPor` sería correcto sólo si toda la cadena de
 * reemplazos entrara en la página pedida — una respuesta que a veces acierta. El historial se pide
 * explícito.
 *
 * 🔴 **No conoce `expo-router`.** La navegación a Facturación entra por `onFacturar`, que cablea la
 * ruta — igual que el resto de los módulos, y lo que permite testear esta pantalla sin navegación.
 */

type EstadoLista = 'cargando' | 'ok' | 'error' | 'no_disponible';

/** Qué se está mostrando en el cuerpo. El detalle NO entra acá: es un overlay que se superpone. */
type Vista = 'listado' | 'formulario';

export interface PantallaPresupuestosProps {
  /** Id que llegó desde la lista de actividad — abre su detalle al montar. */
  presupuestoIdInicial?: number;
  /**
   * Lleva al gate de confirmación de factura con el borrador ya armado.
   *
   * 🔴 El id que llega es de un **BORRADOR**, no de una factura emitida: `POST .../facturar` no
   * emite. Quien implemente esto tiene que depositar al usuario en el gate que ya existe, nunca
   * emitir por su cuenta.
   */
  onFacturar: (facturaId: string) => void;
}

export function PantallaPresupuestos({ onFacturar, presupuestoIdInicial }: PantallaPresupuestosProps) {
  const tema = useTema();
  const [estado, setEstado] = useState<EstadoLista>('cargando');
  const [presupuestos, setPresupuestos] = useState<Presupuesto[]>([]);
  const [total, setTotal] = useState<number | undefined>(undefined);
  const [vista, setVista] = useState<Vista>('listado');
  const [corrigiendo, setCorrigiendo] = useState<Presupuesto | null>(null);
  const [detalle, setDetalle] = useState<Presupuesto | null>(null);
  // K-07: «Mandalo por mail» sólo se ofrece sobre el presupuesto recién guardado con Doc.
  const [sugerenciaMail, setSugerenciaMail] = useState<{ docLink: string } | null>(null);
  const [refrescando, setRefrescando] = useState(false);
  const [verHistorial, setVerHistorial] = useState(false);
  // BL-J7/K-10 — ver el mismo comentario en `PantallaGastos.tsx`: dictado desde la fila de acciones
  // llena `concepto` (nunca es una corrección, por eso no toca `corrigiendo`).
  const [inicialesDictado, setInicialesDictado] = useState<ValoresInicialesPresupuesto | undefined>(undefined);
  const [errorMic, setErrorMic] = useState<string | null>(null);
  const dictado = useDictadoPorFuncion('presupuesto');
  const vivo = useRef(true);
  useEffect(() => () => { vivo.current = false; }, []);
  // La primera página y las siguientes se piden con lo mismo.
  const filtro = { limit: LIMITE_LISTADO_PRESUPUESTOS, ...(verHistorial ? { incluirReemplazados: true } : {}) };
  const { cortar, empezar, cargarMas, hayMas, cargando, error: errorAlCargarMas } = usePaginas<Presupuesto>({
    pedir: async (cursor) => {
      const res = await listarPresupuestos({ ...filtro, cursor });
      return res.status === 'ok' ? { status: 'ok', filas: res.presupuestos, cursor: res.cursor } : res;
    },
    alSumar: (filas) => setPresupuestos((prev) => [...prev, ...filas]),
    alCursorRoto: () => void cargar(true),
  });

  /**
   * `silencioso` = no pasar por `cargando`. Una RE-carga ocurre sobre una lista que el usuario está
   * mirando: mandarla al spinner la haría desaparecer y volver, un parpadeo que sugiere que algo se
   * perdió. La carga inicial sí lo pasa, porque ahí no hay nada que preservar.
   */
  const cargar = useCallback(
    (silencioso = false): Promise<void> => {
      if (!silencioso) setEstado('cargando');
      const sigue = cortar();
      const vigente = () => vivo.current && sigue();
      return listarPresupuestos({ limit: LIMITE_LISTADO_PRESUPUESTOS, ...(verHistorial ? { incluirReemplazados: true } : {}) })
        .then((res) => {
          if (!vigente()) return;
          if (res.status === 'no_disponible') {
            setEstado('no_disponible');
            setPresupuestos([]);
            return;
          }
          setPresupuestos(res.presupuestos);
          setTotal(res.total);
          setEstado('ok');
          empezar(res.cursor);
        })
        .catch(() => {
          if (vigente()) setEstado('error');
        });
    },
    [verHistorial, cortar, empezar],
  );

  useEffect(() => {
    void cargar();
  }, [cargar]);

  /**
   * Abrir directo un ítem que llegó por la lista de actividad.
   *
   * 🔴 **Se busca por id, no se confía en la lista.** Quien navega acá sólo trae un número; el objeto
   * puede no estar en la página cargada —o la lista puede estar vieja—. Si no se encuentra, no se
   * abre nada: es preferible a un detalle vacío que parece roto.
   */
  useEffect(() => {
    if (presupuestoIdInicial == null) return;
    let cancelado = false;
    void obtenerPresupuesto(presupuestoIdInicial).then((res) => {
      if (cancelado || !vivo.current) return;
      if (res.status === 'ok') setDetalle(res.presupuesto);
    }).catch(() => undefined);
    return () => { cancelado = true; };
  }, [presupuestoIdInicial]);

  async function tirarParaRefrescar() {
    setRefrescando(true);
    await cargar(true);
    if (vivo.current) setRefrescando(false);
  }

  function alCrear(nuevo: Presupuesto, sugerencias: SugerenciasPresupuesto | null) {
    setVista('listado');
    setCorrigiendo(null);
    setInicialesDictado(undefined);
    // Se RELEE en vez de insertar el objeto devuelto en la lista local: el alta puede haber
    // reemplazado a otro, y ese otro tiene que DESAPARECER del listado vigente. Insertar a mano
    // dejaría los dos visibles — justo el problema que el filtro del backend resuelve.
    void cargar(true);
    setSugerenciaMail(sugerencias?.mandarPorMail ?? null);
    setDetalle(nuevo);
  }

  function abrirFormularioEnBlanco() {
    setCorrigiendo(null);
    setInicialesDictado(undefined);
    setVista('formulario');
  }

  // Ver `alDictarGasto` en `PantallaGastos.tsx`: propuesta del motor (concepto, receptor e ítems) si hay,
  // texto crudo en `concepto` (el comportamiento de antes) si el camino está apagado o falló.
  async function alDictarPresupuesto(texto: string) {
    setErrorMic(null);
    const propuesta = await dictado.dictar(texto);
    if (!vivo.current) return;
    setCorrigiendo(null);
    setInicialesDictado(propuesta !== null ? inicialesDePresupuesto(propuesta) : { concepto: texto });
    setVista('formulario');
  }

  function abrirCorreccion(p: Presupuesto) {
    setDetalle(null);
    setCorrigiendo(p);
    setVista('formulario');
  }

  function facturarDesdeDetalle(facturaId: string) {
    setDetalle(null);
    onFacturar(facturaId);
  }

  const hayPresupuestos = presupuestos.length > 0;

  const resumen = resumenEspera(presupuestos);
  // SM-D2 (3): la cifra sale de lo cargado. Mientras falte traer, se declara parcial.
  const resumenParcial = listadoTruncado(presupuestos.length, total);

  // El formulario se muestra aunque la lista esté cargando o en error: una relectura que falla no
  // puede sacar de la pantalla un formulario con datos.
  const estadoVisible: EstadoLista = vista === 'formulario' ? 'ok' : estado;

  return (
    <MarcoGlass titulo="Presupuestos" icono="presupuestos" sinIcono testID="pantalla-presupuestos">
      {estadoVisible === 'cargando' && (
        <View style={styles.centro}>
          <ActivityIndicator testID="presupuestos-cargando" color={tema.color.acento} />
        </View>
      )}

      {estadoVisible === 'error' && (
        <View style={styles.centro}>
          <AvisoReintentar testID="presupuestos-error" texto="No pudimos cargar tus presupuestos." onReintentar={() => cargar()} />
        </View>
      )}

      {estadoVisible === 'no_disponible' && (
        <View style={styles.centro}>
          <AvisoReintentar testID="presupuestos-no-disponible" texto="No pudimos cargar tus presupuestos." onReintentar={() => cargar()} />
        </View>
      )}

      {estadoVisible === 'ok' && (
        <ScrollFormulario
          testID="presupuestos-lista"
          contenidoVisible={vista}
          contentContainerStyle={{ padding: tema.espacio.md, gap: 24, paddingBottom: 120 }}
          refreshControl={
            // El tirón es el ÚNICO disparador que cubre lo que cambió afuera de esta pantalla.
            <RefreshControl
              refreshing={refrescando}
              onRefresh={() => void tirarParaRefrescar()}
              tintColor={tema.color.acento}
              colors={[tema.color.acento]}
              testID="presupuestos-refresh"
            />
          }
        >
          {/* Dictado por chat: «esperando» y, si cayó al texto crudo, el porqué (ver `PantallaGastos.tsx`). */}
          <AvisoDictado
            testID="presupuestos-dictado"
            ocupado={dictado.ocupado}
            aviso={vista === 'formulario' && inicialesDictado !== undefined ? dictado.aviso : null}
          />

          {vista === 'formulario' ? (
            <FormularioPresupuesto
              corrige={corrigiendo}
              iniciales={inicialesDictado}
              onCreado={alCrear}
              onCancelar={() => {
                setVista('listado');
                setCorrigiendo(null);
                setInicialesDictado(undefined);
              }}
            />
          ) : (
            <>
              {/* `presu` (mapeo 2026-10-12): el resumen que el prototipo pone arriba de la lista. Derivado
                  del listado — ver `resumenEspera.ts`. Sin `estado` en ningún presupuesto no se pinta. */}
              {resumen != null && (
                <BloqueCifra
                  testID="presupuestos-resumen"
                  rotulo="Esperando respuesta"
                  cifra={formatearImporte(centavosADecimal(resumen.centavosEsperando))}
                  chip={chipResumenEspera(resumen)}
                >
                  {resumenParcial && (
                    <Text
                      testID="presupuestos-resumen-aviso"
                      accessibilityRole="alert"
                      style={{ color: tema.color.bloqueApoyo, fontSize: tema.tipo.chico }}
                    >
                      {`Mostrando los últimos ${presupuestos.length} presupuestos: la cifra puede ser mayor.`}
                    </Text>
                  )}
                </BloqueCifra>
              )}

              {/* Mismo criterio que Gastos (Martin 14/11, ver `BotonAcceso`): la vía manual va callada, en tarjeta
                  blanca, DEBAJO de la cifra; la terracota queda para el micrófono del dock. */}
              <View testID="presupuestos-acciones">
                <BotonAcceso
                  testID="presupuestos-nuevo"
                  onPress={abrirFormularioEnBlanco}
                  icono={<IconoLapiz color={tema.color.acentoTinta} />}
                  etiqueta="Nuevo presupuesto"
                />
              </View>

              {errorMic != null && (
                <Text testID="presupuestos-mic-error" style={{ color: tema.color.peligro, fontSize: tema.tipo.chico }}>
                  {errorMic}
                </Text>
              )}

              {/* 🔴 Decisión C: la lista rica de presupuestos (con estado, el toggle de historial) NO
                  se toca — la envuelve el buscador. Sin query, se muestra intacta; con query, pega a
                  `/actividad?funcion=presupuestos&q=` y muestra el card uniforme. */}
              {/* Sin presupuestos no hay buscador (ver `VacioFuncion`). El historial vacío no es «todavía no
                  hiciste ninguno»: ahí va una línea, sin dibujo. */}
              {!hayPresupuestos && !verHistorial && (
                <VacioFuncion
                  testID="presupuestos-vacio"
                  dibujo={DIBUJO_PRESUPUESTO}
                  titulo="Todavía no hay presupuestos"
                  cuerpo="Decime abajo para quién y qué lleva, o armalo a mano."
                />
              )}
              {!hayPresupuestos && verHistorial && (
                <Text testID="presupuestos-vacio" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.base }}>
                  No hay presupuestos en el historial.
                </Text>
              )}

              {hayPresupuestos && (
              <BuscadorActividad funcion="presupuestos" testIDBase="presupuestos-busqueda" placeholder="Buscar un presupuesto" sinEtiqueta>
              <View
                testID="presupuestos-tarjeta"
                style={[styles.tarjeta, elevacion(tema.color.sombra), { backgroundColor: tema.color.superficie }]}
              >
                {presupuestos.map((p, i) => (
                  <TarjetaPresupuesto key={p.id} presupuesto={p} onPress={setDetalle} conDivisor={i > 0} />
                ))}
              </View>

              <CargarMas
                testID="presupuestos-cargar-mas"
                hayMas={hayMas}
                cargando={cargando}
                error={errorAlCargarMas}
                onCargarMas={() => void cargarMas()}
              />
              </BuscadorActividad>
              )}

              {/* El historial existe porque corregir un presupuesto lo saca del listado vigente, y el
                  emprendedor puede necesitar el que ya le mandó a su cliente. */}
              <FilaBotones
                compacto
                testID="presupuestos-historial-botones"
                botones={[
                  {
                    etiqueta: verHistorial ? 'Ver sólo los vigentes' : 'Ver también los reemplazados',
                    onPress: () => setVerHistorial((v) => !v),
                    testID: 'presupuestos-toggle-historial',
                  },
                ]}
              />
            </>
          )}
        </ScrollFormulario>
      )}

      {/* SM-J1: el dock de SM-I2 al pie, fuera del scroll. Escribir o dictar abren el formulario prellenado; nada se envía solo. */}
      {estado === 'ok' && vista === 'listado' && (
        <DockFuncion
          contexto="presupuesto"
          placeholder={PLACEHOLDER_DOCK}
          onTexto={(t) => void alDictarPresupuesto(t)}
          onError={setErrorMic}
          disabled={dictado.ocupado}
        />
      )}

      {/* 🔴 El detalle se monta ACÁ, fuera del scroll, y no dentro de la lista. Un overlay
          `position:absolute` montado dentro del área scrolleable se posiciona contra el CONTENIDO del
          scroll —que con veinte cards mide miles de píxeles— y queda centrado lejísimos de lo que el
          usuario está viendo: se monta, existe, responde, y simplemente está fuera de cuadro.
          Verificado en device el 2026-07-21 con el detalle de comprobantes. */}
      {detalle != null && vista !== 'formulario' && (
        <DetallePresupuesto
          presupuesto={detalle}
          sugerenciaMandarPorMail={sugerenciaMail}
          onCerrar={() => { setDetalle(null); setSugerenciaMail(null); }}
          onFacturar={facturarDesdeDetalle}
          onCorregir={abrirCorreccion}
          // El estado cambió en la hoja: se pisa la fila de la lista de atrás con lo que devolvió el
          // backend. Sin esto, cerrar el detalle deja el listado mostrando el estado anterior —
          // idéntico a que la acción no hubiera surtido efecto, y el emprendedor la repite.
          onEstadoCambiado={(actualizado) => {
            setPresupuestos((prev) => prev.map((x) => (x.id === actualizado.id ? actualizado : x)));
            // La respuesta puede llegar con el detalle ya cerrado: no se reabre.
            setDetalle((d) => (d?.id === actualizado.id ? actualizado : d));
          }}
        />
      )}
    </MarcoGlass>
  );
}

const styles = StyleSheet.create({
  centro: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  tarjeta: { borderRadius: 22, paddingHorizontal: 20 },
});
