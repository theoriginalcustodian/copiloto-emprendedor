import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
// 🔴 `RefreshControl` de RNGH, no el de `react-native`: el scroll de RNGH espera a ESE handler
// (`waitFor`). Con el de RN, `onRefresh` se disparaba a mitad del arrastre (DEVICE15 H4).
import { RefreshControl } from 'react-native-gesture-handler';

import {
  listarGastos,
  obtenerGasto,
  obtenerResumenGastos,
  type CambiosGasto,
  type Gasto,
  type OrigenGasto,
  type ResumenGastos,
} from '@copiloto/core';

import { DetalleGasto } from './DetalleGasto';
import { DIBUJO_BILLETE } from './dibujoBillete';
import { FormularioGasto, type ValoresInicialesGasto } from './FormularioGasto';
import { FotoFuncion } from './FotoFuncion';
import { ResumenMes } from './ResumenMes';
import { TarjetaGasto } from './TarjetaGasto';
import { BuscadorActividad } from '../actividad/BuscadorActividad';
import { CargarMas } from '../paginas/CargarMas';
import { usePaginas } from '../paginas/usePaginas';
import { AvisoDictado, DockFuncion, inicialesDeGasto, useDictadoPorFuncion, type ViaTexto } from '../voz';
import { AvisoReintentar } from '../../theme/AvisoReintentar';
import { FilaBotones, ScrollFormulario } from '../../theme/glass/campos';
import { elevacion } from '../../theme/BloqueCifra';
import { BotonAcceso, IconoLapiz } from '../../theme/BotonAcceso';
import { MarcoGlass } from '../../theme/glass/MarcoGlass';
import { useTema } from '../../theme/ThemeProvider';
import { VacioFuncion } from '../../theme/VacioFuncion';

/**
 * `PantallaGastos` — la función "Gastos" del escritorio: resumen del mes, listado y alta manual, todo
 * en UN solo `MarcoGlass`.
 *
 * 🔴 **Un glass, no una ruta por paso** — mismo criterio que Presupuestos y Facturación, por el mismo
 * motivo ya pagado: apilar modales para un formulario es justo lo que rompió la app (`empujarUnaVez`).
 *
 * 🔴 **Tres disparadores de recarga, y ninguno sobra** (la lección de "Mis comprobantes", donde la
 * lista cargaba al montar y nada más):
 *   1. **al montar**;
 *   2. **al crear** un gasto — el cambio que produjo esta misma pantalla;
 *   3. **al tirar hacia abajo** — el único que cubre lo que cambió AFUERA: el copiloto registrando un
 *      gasto por voz desde el chat, u otro dispositivo. Sin él, el dato viejo se ve idéntico al fresco.
 *
 * 🔴 **El resumen se re-pide junto con el listado, siempre.** Es un agregado del backend: crear un
 * gasto lo cambia, y refrescar sólo la lista dejaría el total del mes desactualizado al lado de la
 * card que acaba de aparecer. Dos números que se contradicen en la misma pantalla destruyen la
 * confianza en el que importa.
 *
 * 🔴 **El resumen NO bloquea la pantalla.** Si el listado responde y el resumen falla, se muestra el
 * listado: son dos endpoints, y tratarlos como uno haría que un fallo del agregado esconda los datos
 * que sí llegaron.
 */

/** El campo del dock en Gastos (`index.html:1924`). */
const PLACEHOLDER_DOCK = 'Anotá un gasto, o hablá…';

type EstadoLista = 'cargando' | 'ok' | 'error' | 'no_disponible';

type Vista = 'listado' | 'formulario';

export interface PantallaGastosProps {
  /** Id que llegó desde la lista de actividad — abre su detalle al montar. */
  gastoIdInicial?: number;
}

export function PantallaGastos({ gastoIdInicial }: PantallaGastosProps = {}) {
  const tema = useTema();
  const [estado, setEstado] = useState<EstadoLista>('cargando');
  const [gastos, setGastos] = useState<Gasto[]>([]);
  const [total, setTotal] = useState(0);
  const [resumen, setResumen] = useState<ResumenGastos | null>(null);
  const [vista, setVista] = useState<Vista>('listado');
  const [refrescando, setRefrescando] = useState(false);
  const [detalle, setDetalle] = useState<Gasto | null>(null);
  // BL-J7/K-10: dictado desde la fila de acciones (fuera del formulario) — llena `descripcion`, el
  // campo libre; el monto y el resto los sigue completando el emprendedor a mano, mismo criterio
  // que `montoSugerido` del OCR (nunca se autocompleta el número solo). `undefined` = alta en blanco.
  const [inicialesDictado, setInicialesDictado] = useState<ValoresInicialesGasto | undefined>(undefined);
  const [errorMic, setErrorMic] = useState<string | null>(null);
  // BL-J7 3er ítem del DoD: `origen` viaja con la card que abrió el formulario — 'foto' sólo cuando
  // `/gastos/leer-foto` devolvió 200, nunca por defecto.
  // `'voz'` sólo cuando el dictado por chat devolvió una propuesta del motor (la misma `origen` que trae
  // la card del chat); el texto crudo sigue siendo `'manual'`, como antes.
  const [origenAlta, setOrigenAlta] = useState<OrigenGasto>('manual');
  const dictado = useDictadoPorFuncion('gasto');
  const [errorFoto, setErrorFoto] = useState<string | null>(null);
  // Gasto que se está corrigiendo. Sólo manda con el formulario a la vista (`correccion`).
  const [corrigiendo, setCorrigiendo] = useState<Gasto | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const [totalesViejos, setTotalesViejos] = useState(false);
  // Campos de las correcciones que salieron, por gasto (ver `FormularioGasto.enDuda`).
  const [enDuda] = useState(() => new Map<number, Set<keyof CambiosGasto>>());
  const vivo = useRef(true);
  useEffect(() => () => { vivo.current = false; }, []);
  const { cortar, empezar, cargarMas, hayMas, cargando, error: errorAlCargarMas } = usePaginas<Gasto>({
    pedir: async (cursor) => {
      const res = await listarGastos({ cursor });
      return res.status === 'ok' ? { status: 'ok', filas: res.gastos, cursor: res.cursor } : res;
    },
    alSumar: (filas) => setGastos((prev) => [...prev, ...filas]),
    alCursorRoto: () => void cargar(true),
  });

  /**
   * `silencioso` = no pasar por `cargando`. Una RE-carga ocurre sobre una lista que el usuario está
   * mirando: mandarla al spinner la haría desaparecer y volver, un parpadeo que sugiere que algo se
   * perdió. La carga inicial sí lo pasa, porque ahí no hay nada que preservar.
   */
  // `conservar` = relectura después de corregir o borrar: si falla, la lista queda como está (con el
  // cambio aplicado) y el resumen, que ya se sabe viejo, se oculta.
  const cargar = useCallback((silencioso = false, { conservar = false } = {}): Promise<void> => {
    if (!silencioso) setEstado('cargando');
    // La respuesta de una carga anterior se descarta, y la página que estuviera en vuelo también.
    const sigue = cortar();
    const vigente = () => vivo.current && sigue();
    const fallaRelectura = () => {
      setResumen(null);
      setTotalesViejos(true);
      // Sin lista previa no hay qué conservar, y la primera carga ya quedó descartada.
      setEstado((e) => (e === 'cargando' ? 'error' : e));
    };
    // Los dos en paralelo: son independientes y encadenarlos duplicaría la espera en un teléfono.
    // El resumen que falla no voltea la lista: es un total menos, como con `no_disponible`.
    const resumenPedido = obtenerResumenGastos().catch(() => ({ status: 'no_disponible' as const }));
    return Promise.all([listarGastos(), resumenPedido])
      .then(([lista, res]) => {
        if (!vigente()) return;
        if (conservar && (lista.status !== 'ok' || res.status !== 'ok')) {
          fallaRelectura();
          return;
        }
        if (lista.status === 'no_disponible') {
          setEstado('no_disponible');
          setGastos([]);
          setResumen(null);
          return;
        }
        setGastos(lista.gastos);
        setTotal(lista.total);
        empezar(lista.cursor);
        // Un resumen caído NO tumba el listado. `null` = no se muestra la tarjeta, nada más.
        setResumen(res.status === 'ok' ? res.resumen : null);
        if (res.status === 'ok') setTotalesViejos(false);
        setEstado('ok');
      })
      .catch(() => {
        if (!vigente()) return;
        if (conservar) fallaRelectura();
        else setEstado('error');
      });
  }, [cortar, empezar]);

  useEffect(() => {
    void cargar();
  }, [cargar]);

  /**
   * Abrir directo un ítem que llegó por la lista de actividad.
   *
   * 🔴 **Se busca por id, no se confía en la lista.** Quien navega acá sólo trae un número; el objeto
   * puede no estar en la página cargada —o la lista puede estar vieja—. Si no se encuentra, no se
   * abre nada y la pantalla queda en su listado: es preferible a un detalle vacío que parece roto.
   */
  useEffect(() => {
    if (gastoIdInicial == null) return;
    let cancelado = false;
    void obtenerGasto(gastoIdInicial).then((res) => {
      if (cancelado || !vivo.current) return;
      if (res.status === 'ok') {
        setAviso(null);
        setDetalle(res.gasto);
      }
    }).catch(() => undefined);
    return () => { cancelado = true; };
  }, [gastoIdInicial]);

  async function tirarParaRefrescar() {
    setRefrescando(true);
    await cargar(true);
    if (vivo.current) setRefrescando(false);
  }

  // `abierto` falso = contestó un formulario ya cerrado: se actualizan los datos y nada más. No pasa
  // por `cargar(true)`: si la relectura falla, la lista queda.
  function alCrear(_gasto: Gasto, abierto: boolean) {
    if (!abierto) {
      releer();
      return;
    }
    setVista('listado');
    setInicialesDictado(undefined);
    setOrigenAlta('manual');
    setErrorFoto(null);
    // Se RELEE en vez de insertar el objeto devuelto: el resumen es un agregado del backend y no se
    // puede recalcular a mano sin volver a hacer aritmética de plata del lado del cliente.
    void cargar(true);
  }

  const releer = () => { void cargar(true, { conservar: true }); };

  /**
   * Algo se guardó (o pudo guardarse) sin formulario abierto. El gasto de esa respuesta no se usa —puede
   * ser más viejo que otra corrección ya contestada—: se relee, el detalle incluido si es de ese gasto.
   */
  function alTardio(id: number) {
    setDetalle((d) => (d?.id === id ? { ...d } : d));
    releer();
  }

  function abrirDetalle(gasto: Gasto) {
    setAviso(null);
    setDetalle(gasto);
  }

  /** Abrir un alta (en blanco, por foto o por dictado): nunca sale como corrección. */
  function descartarCorreccion() {
    setCorrigiendo(null);
    setAviso(null);
  }

  function abrirCorreccion(gasto: Gasto) {
    setDetalle(null);
    setAviso(null);
    setInicialesDictado(undefined);
    setOrigenAlta('manual');
    setErrorFoto(null);
    setCorrigiendo(gasto);
    setVista('formulario');
  }

  function alCorregido(gasto: Gasto, abierto: boolean) {
    if (!abierto) {
      alTardio(gasto.id);
      return;
    }
    setGastos((lista) => lista.map((g) => (g.id === gasto.id ? gasto : g)));
    setCorrigiendo(null);
    setVista('listado');
    abrirDetalle(gasto);
    releer();
  }

  function alBorrado(id: number) {
    setGastos((lista) => lista.filter((g) => g.id !== id));
    setTotal((t) => Math.max(0, t - 1));
    // Sólo se cierra el detalle de ese gasto: la respuesta puede llegar con otro abierto.
    setDetalle((d) => (d?.id === id ? null : d));
    releer();
  }

  function alNoEncontrado(id: number, abierto: boolean) {
    if (!abierto) {
      alTardio(id);
      return;
    }
    setCorrigiendo(null);
    setVista('listado');
    alBorrado(id);
    setAviso('Ese gasto ya no existe.');
  }

  function cancelarFormulario() {
    setVista('listado');
    setInicialesDictado(undefined);
    setOrigenAlta('manual');
    setErrorFoto(null);
    // Cancelar una corrección vuelve al detalle. `corrigiendo` lo limpia quien abre un alta.
    if (correccion != null) abrirDetalle(correccion);
    // Un dictado o una foto taparon el detalle y lo desmontaron: se relee por si su borrado quedó incierto.
    else if (detalle != null) releer();
  }

  function abrirFormularioEnBlanco() {
    descartarCorreccion();
    setInicialesDictado(undefined);
    setOrigenAlta('manual');
    setErrorFoto(null);
    setVista('formulario');
  }

  // El dictado va por el chat (`useDictadoPorFuncion`): si el motor devuelve la propuesta, el formulario
  // abre con monto/categoría/proveedor ya extraídos; si el camino está apagado o falla, cae al texto
  // crudo en `descripcion` (el comportamiento de antes) y el hook deja el `aviso` que lo dice.
  // SM-I2: lo escrito en el dock usa el mismo camino, pero `propuesta.origen` siempre dice `voz`:
  // guardarlo así persistiría que lo dictó.
  async function alDictarGasto(texto: string, via: ViaTexto) {
    setErrorMic(null);
    const propuesta = await dictado.dictar(texto);
    if (!vivo.current) return;
    descartarCorreccion();
    setInicialesDictado(propuesta !== null ? inicialesDeGasto(propuesta) : { descripcion: texto });
    setOrigenAlta(propuesta !== null && via === 'dictado' ? propuesta.origen : 'manual');
    setErrorFoto(null);
    setVista('formulario');
  }

  // BL-J7 3er ítem del DoD: 200 → abre el alta con la propuesta del OCR, `origen: 'foto'`.
  function alLeerFoto(iniciales: ValoresInicialesGasto) {
    descartarCorreccion();
    setErrorFoto(null);
    setInicialesDictado(iniciales);
    setOrigenAlta('foto');
    setVista('formulario');
  }

  // Cualquier error (413/415/422/502/503/401) NUNCA bloquea la carga manual (contrato §3): se
  // muestra el aviso y el alta se abre igual, en blanco, para que el emprendedor tipee a mano.
  function alErrorFoto(mensaje: string) {
    descartarCorreccion();
    setErrorFoto(mensaje);
    setInicialesDictado(undefined);
    setOrigenAlta('manual');
    setVista('formulario');
  }

  const hayGastos = gastos.length > 0;
  const correccion = vista === 'formulario' ? corrigiendo : null;
  // El formulario se muestra aunque la lista esté cargando o en error: una relectura que falla no
  // puede sacar de la pantalla un formulario con datos.
  const estadoVisible: EstadoLista = vista === 'formulario' ? 'ok' : estado;

  // Las dos vías de alta que no son la voz, PAREJAS (ver `BotonAcceso`). Dictar y escribir viven en el dock del
  // pie; leer una foto abre el formulario con la propuesta del OCR prellenada.
  const viasDeAlta = (
    <View style={styles.filaAlta} testID="gastos-acciones">
      <FotoFuncion onLectura={alLeerFoto} onError={alErrorFoto} />
      <View style={styles.mitad}>
        <BotonAcceso
          testID="gastos-nuevo"
          accessibilityLabel="Anotar un gasto a mano"
          onPress={abrirFormularioEnBlanco}
          icono={<IconoLapiz color={tema.color.acentoTinta} />}
          etiqueta="Anotar a mano"
        />
      </View>
    </View>
  );

  return (
    <MarcoGlass titulo="Gastos" icono="gastos" sinIcono testID="pantalla-gastos">
      {aviso != null && (
        <Text
          testID="gastos-aviso"
          style={{ color: tema.color.textoTenue, fontSize: tema.tipo.base, paddingHorizontal: tema.espacio.md }}
        >
          {aviso}
        </Text>
      )}

      {estadoVisible === 'cargando' && (
        <View style={styles.centro}>
          <ActivityIndicator testID="gastos-cargando" color={tema.color.acento} />
        </View>
      )}

      {estadoVisible === 'error' && (
        <View style={styles.centro}>
          <AvisoReintentar testID="gastos-error" texto="No pudimos cargar tus gastos." onReintentar={() => cargar()} />
        </View>
      )}

      {estadoVisible === 'no_disponible' && (
        <View style={styles.centro}>
          <AvisoReintentar testID="gastos-no-disponible" texto="No pudimos cargar tus gastos." onReintentar={() => cargar()} />
        </View>
      )}

      {estadoVisible === 'ok' && (
        <ScrollFormulario
          testID="gastos-lista"
          contenidoVisible={vista}
          // 20 entre bloques: la cifra, las vías de alta, el desglose y la lista se leen cada uno por separado.
          contentContainerStyle={{ padding: tema.espacio.md, gap: 20, paddingBottom: 120 }}
          refreshControl={
            <RefreshControl
              refreshing={refrescando}
              onRefresh={() => void tirarParaRefrescar()}
              tintColor={tema.color.acento}
              colors={[tema.color.acento]}
              testID="gastos-refresh"
            />
          }
        >
          {/* BL-J7 3er ítem del DoD: el error de lectura de foto se muestra ACÁ, fuera del ternario
              de abajo — `alErrorFoto` ya abrió el formulario en blanco (contrato §3: nunca bloquea
              la carga manual), así que el aviso tiene que sobrevivir al cambio de vista. */}
          {errorFoto != null && (
            <Text testID="gastos-foto-error" style={{ color: tema.color.peligro, fontSize: tema.tipo.chico }}>
              {errorFoto}
            </Text>
          )}

          {/* Dictado por chat: «esperando» y, si cayó al texto crudo, el porqué. Fuera del ternario por el
              mismo motivo que `errorFoto`. El aviso sólo vive mientras el formulario abierto es el que
              nació del dictado (`inicialesDictado` se limpia al salir). */}
          <AvisoDictado
            testID="gastos-dictado"
            ocupado={dictado.ocupado}
            aviso={vista === 'formulario' && inicialesDictado !== undefined ? dictado.aviso : null}
          />

          {vista === 'formulario' ? (
            <FormularioGasto
              // La `key` evita que queden los campos de otro gasto.
              key={correccion != null ? `corrige-${correccion.id}` : 'alta'}
              origen={correccion?.origen ?? origenAlta}
              iniciales={inicialesDictado}
              corrige={correccion ?? undefined}
              onCreado={correccion != null ? alCorregido : alCrear}
              onNoEncontrado={correccion != null ? (abierto) => alNoEncontrado(correccion.id, abierto) : undefined}
              onReleer={correccion != null ? () => alTardio(correccion.id) : releer}
              enDuda={enDuda}
              onCancelar={cancelarFormulario}
            />
          ) : (
            <>
              {/* Las vías de alta van pegadas a la cifra y ANTES del desglose: son lo que se viene a hacer. Con el
                  resumen sin cargar igual se muestran. */}
              {resumen != null ? <ResumenMes resumen={resumen} entre={viasDeAlta} /> : viasDeAlta}

              {totalesViejos && (
                <View style={{ gap: tema.espacio.sm }}>
                  <Text testID="gastos-totales-error" style={{ color: tema.color.peligro, fontSize: tema.tipo.base }}>
                    No pudimos actualizar los totales.
                  </Text>
                  <FilaBotones
                    compacto
                    botones={[{ etiqueta: 'Reintentar', onPress: releer, testID: 'gastos-totales-reintentar' }]}
                  />
                </View>
              )}

              {errorMic != null && (
                <Text testID="gastos-mic-error" style={{ color: tema.color.peligro, fontSize: tema.tipo.chico }}>
                  {errorMic}
                </Text>
              )}

              {/* 🔴 Decisión C: el buscador NO reemplaza la lista rica de gastos — la envuelve. Sin
                  query muestra las `TarjetaGasto` (con categoría) tal cual; con query pega a
                  `/actividad?funcion=gastos&q=` y muestra el card uniforme. La lista rica queda intacta. */}
              {/* Sin gastos no hay buscador ni rótulo «Últimos»: buscar en una lista vacía no encuentra nada, y
                  el campo ahí arriba hacía pensar que faltaba cargar algo. El vacío dice las tres vías, en la
                  voz de Odobi. */}
              {!hayGastos && (
                <VacioFuncion
                  testID="gastos-vacio"
                  dibujo={DIBUJO_BILLETE}
                  titulo="Todavía no hay gastos"
                  cuerpo="Decímelo abajo, sacale una foto al ticket o anotalo a mano."
                />
              )}

              {hayGastos && (
              <BuscadorActividad funcion="gastos" testIDBase="gastos-busqueda" placeholder="Buscar un gasto" rotuloLista="Últimos" sinEtiqueta>
                {/* Una sola tarjeta blanca con una fila por gasto (ver `TarjetaGasto`). */}
                <View style={[styles.tarjetaLista, elevacion(tema.color.sombra), { backgroundColor: tema.color.superficie }]}>
                  {gastos.map((g, i) => (
                    <TarjetaGasto key={g.id} gasto={g} onPress={abrirDetalle} conDivisor={i > 0} />
                  ))}
                </View>

                <CargarMas
                  testID="gastos-cargar-mas"
                  hayMas={hayMas}
                  cargando={cargando}
                  error={errorAlCargarMas}
                  onCargarMas={() => void cargarMas()}
                />

                {/* `total` es el conteo del TENANT, no el de la página: con 50 cards en pantalla y 137
                    gastos, decir "50" sería mentir por omisión. Sólo se muestra si difiere. */}
                {hayGastos && total > gastos.length && (
                  <Text testID="gastos-total" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
                    Mostrando {gastos.length} de {total} gastos.
                  </Text>
                )}
              </BuscadorActividad>
              )}
            </>
          )}
        </ScrollFormulario>
      )}

      {/* SM-I2: el dock, fijo al pie y fuera del scroll. Dictar o escribir abren el formulario prellenado, nunca
          envían nada solo: lo escrito va por el mismo camino que lo dictado (K-10/§2, sin sesión de chat). */}
      {estado === 'ok' && vista === 'listado' && (
        <DockFuncion
          contexto="gasto"
          placeholder={PLACEHOLDER_DOCK}
          onTexto={(t, via) => void alDictarGasto(t, via)}
          onError={setErrorMic}
          disabled={dictado.ocupado}
        />
      )}

      {/* 🔴 Fuera del scroll, como el detalle de presupuestos y la ficha de clientes: un overlay
          montado DENTRO del área scrolleable se posiciona contra el contenido del scroll y queda
          fuera de cuadro. Ver el docstring de `DetalleGasto`. */}
      {detalle != null && vista !== 'formulario' && (
        <DetalleGasto
          key={detalle.id}
          gasto={detalle}
          onCerrar={() => setDetalle(null)}
          onCorregir={abrirCorreccion}
          onBorrado={alBorrado}
          onReleer={() => alTardio(detalle.id)}
        />
      )}
    </MarcoGlass>
  );
}

const styles = StyleSheet.create({
  centro: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  filaAlta: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  mitad: { flex: 1 },
  tarjetaLista: { borderRadius: 22, paddingHorizontal: 20 },
});
