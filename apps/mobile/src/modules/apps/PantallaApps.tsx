import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Linking, StyleSheet, Text, View } from 'react-native';
// 🔴 `ScrollView` de Gesture Handler, no de `react-native` — misma regla y misma razón que en
// `EscritorioFunciones.tsx` (ver su docstring). Acá pesa todavía más: esta lista vive DENTRO del
// `GestureDetector` de `MarcoGlass`, así que un `ScrollView` de RN compite por el mismo dedo con el
// Pan que cierra el vidrio; el operador lo reportó como *"el glass de apps no se puede deslizar
// hacia abajo"*.
import { ScrollView } from 'react-native-gesture-handler';

import {
  desconectarServicio,
  listarCatalogo,
  type ServicioCatalogo,
  verbosDeAcciones,
} from '@copiloto/core';

import { useTema } from '../../theme/ThemeProvider';
import { AvisoReintentar } from '../../theme/AvisoReintentar';
import { FilaBotones } from '../../theme/glass/campos';
import { GlassIcon } from '../../theme/glass/GlassIcon';
import { hayLogoDe, LogoMarca } from './LogoMarca';
import { MarcoGlass } from '../../theme/glass/MarcoGlass';
import { Row } from '../../theme/glass/Row';
import type { NombreIconoGlass } from '../../theme/glass/icons';
import { alTerminarVueltaMercadoPago, pedirLinkDesdeLaApp } from './vueltaMercadoPago';

/**
 * `PantallaApps` — las integraciones del copiloto, con su estado real y el botón para vincularlas.
 *
 * 🔴 **Era un catálogo de papel.** Hasta el 2026-07-21 esta pantalla tenía los ocho servicios
 * HARDCODEADOS y no conectaba ninguno: listaba lo que el copiloto sabe hacer sin ofrecer forma de
 * habilitarlo. Se descubrió buscando otra cosa — el backend recomendó al operador *"entrar a Apps y
 * conectar Drive"* y al ir a verificar que ese camino existiera, no existía. El endpoint sí estaba
 * (`GET /catalog`, `GET /composio/connect`), cableado y vivo desde hacía tiempo; lo que faltaba era
 * el consumidor.
 *
 * 🔴 **La lista sale del backend.** `build_catalog` la arma desde la policy real de toolkits, así que
 * un servicio nuevo del lado del servidor aparece acá solo. La lista local se veía idéntica mientras
 * coincidiera y habría mentido en silencio el día que divergiera — el ícono es lo único que queda
 * del lado del cliente, porque es presentación pura y el backend no manda íconos.
 *
 * 🔴 **Volver del navegador NO significa "conectado".** Vincular ocurre afuera de la app: se abre el
 * link, el usuario autoriza (o abandona, o falla), y la app no se entera de cuál de las tres pasó.
 * Por eso al volver del navegador se RE-CONSULTA el catálogo y se pinta lo que diga `conectado` —
 * nunca lo que se supone que el usuario hizo. Es el mismo error que la app ya pagó dos veces esta
 * semana: afirmar un hecho por haber iniciado la acción que lo produciría.
 */

/**
 * Ícono por servicio — presentación pura del lado del cliente: el backend no manda íconos.
 *
 * 🔴 **Es el RESPALDO, no el camino principal (2026-09-18).** Los seis servicios que el catálogo
 * publica hoy se dibujan con su **logo real** (`LogoMarca`): el emprendedor los reconoce por su
 * marca, y una analogía visual —Gmail con el ícono de Facturación, Drive con el de Presupuestos—
 * obliga a leer el nombre para saber qué está conectando. Encima dos servicios distintos compartían
 * glifo, que es justo lo que el escritorio prohíbe.
 *
 * Esta tabla queda para el servicio que aparezca mañana sin logo portado: fail-open a «aparece con un
 * ícono genérico», nunca a «no se muestra» — omitir un servicio real es peor que mostrarlo con el
 * ícono equivocado. Ninguno de los nombres del set Odobi significa literalmente "Gmail"/"Drive": son
 * íconos de FUNCIÓN, así que la asignación de abajo es la analogía más cercana, no un mapeo exacto.
 */
export const ICONO_POR_SERVICIO: Record<string, NombreIconoGlass> = {
  gmail: 'facturacion',
  googledrive: 'presupuestos',
  googlesheets: 'contabilidad',
  googledocs: 'presupuestos',
  googlecalendar: 'miDia',
  hubspot: 'clientes',
  mercadopago: 'cobros',
};
const ICONO_POR_DEFECTO: NombreIconoGlass = 'appsConectadas';

type EstadoCatalogo = 'cargando' | 'ok' | 'error' | 'no_disponible';

/**
 * Qué pierde el usuario al desconectar, dicho con las acciones REALES del conector (`acciones` de
 * `/catalog`, inventario derivado de `TOOLS` en backend) en vez de un "¿estás seguro?" que no informa
 * nada. NUNCA desde `capacidades`: dice «leer y buscar» en Gmail, que el conector no hace (A8).
 *
 * Un servicio sin acciones con verbo conocido cae en una frase genérica — nunca en una lista vacía que
 * insinúe que no se pierde nada.
 */
function loQueSePierde(s: ServicioCatalogo): string {
  const verbos = verbosDeAcciones(s.acciones);
  if (verbos.length === 0) {
    return `El copiloto va a dejar de poder usar ${s.nombre} hasta que lo vuelvas a conectar.`;
  }
  return `El copiloto va a dejar de poder ${verbos.join(', ')} hasta que vuelvas a conectar ${s.nombre}.`;
}

/**
 * 🔴 **Drive tiene una consecuencia que no está en sus `capabilities`: la facturación.** Si el
 * emprendedor tiene activado "guardar mis facturas en Drive", desconectarlo deja ese ajuste prendido
 * sobre una capacidad que ya no existe y las facturas dejan de archivarse.
 *
 * Se dice en CONDICIONAL ("si tenés activado…") a propósito: esta pantalla no conoce el perfil
 * fiscal, y afirmar que el ajuste está prendido sin haberlo leído sería inventar un dato — el error
 * que este repo viene cazando toda la semana. Consultarlo desde acá acoplaría Apps a Facturación por
 * una línea de copy; el aviso honesto cuesta menos y no miente.
 *
 * El estado REAL ya se dice donde sí se conoce: Ajustes → Copia en tu Drive lo pinta con
 * `drive_conectado`.
 */
const CONSECUENCIA_EXTRA: Record<string, string> = {
  googledrive:
    'Si tenés activado "guardar mis facturas en Drive", tus facturas nuevas van a dejar de archivarse ahí.',
  mercadopago: 'Vas a dejar de poder generar links de cobro desde el chat.',
};

/** Servicios que NO se piden por chat: trabajan solos de fondo (index.html:2334, «Trabaja sola, de
 *  fondo»). Hoy sólo Drive — archiva las facturas y «no se usa por chat». */
const SERVICIOS_DE_FONDO = new Set(['googledrive']);

/** Orden de las filas del prototipo (index.html:2338-2344): Gmail, Calendar, Mercado Pago, Sheets, Docs · Drive.
 *  La lista llegaba en el orden que sirve el backend (Mercado Pago primero): el orden es del diseño, no del
 *  servidor. Una key que el mapa no conoce va al final, en el orden en que llegó — nunca se esconde una fila. */
const ORDEN_DEL_MAPA = ['gmail', 'googlecalendar', 'mercadopago', 'googlesheets', 'googledocs', 'googledrive'];
const lugarEnElMapa = (key: string) => {
  const i = ORDEN_DEL_MAPA.indexOf(key);
  return i === -1 ? ORDEN_DEL_MAPA.length : i;
};

/** Los dos grupos del prototipo, sin el que quede vacío (no se pinta un rótulo sin filas). */
function gruposDe(serviciosLlegados: ServicioCatalogo[], destacado: string | null = null) {
  // `sort` es estable: los empatados (keys que el mapa no conoce) conservan el orden de llegada.
  const servicios = [...serviciosLlegados].sort((a, b) => lugarEnElMapa(a.key) - lugarEnElMapa(b.key));
  // H5b: si llegamos desde «Reconectar» de Mi día, esa conexión va PRIMERA de su grupo y su grupo primero
  // del todo — es a lo que vino el usuario. Un `destacado` que no está en el catálogo no reordena nada
  // (lista tal cual): nunca rompe ni esconde filas.
  const primero = (items: ServicioCatalogo[]) =>
    destacado == null ? items : [...items.filter((s) => s.key === destacado), ...items.filter((s) => s.key !== destacado)];
  const grupos = [
    { id: 'chat', rotulo: 'Para pedirle por chat', items: primero(servicios.filter((s) => !SERVICIOS_DE_FONDO.has(s.key))) },
    { id: 'fondo', rotulo: 'Trabaja sola, de fondo', items: primero(servicios.filter((s) => SERVICIOS_DE_FONDO.has(s.key))) },
  ].filter((g) => g.items.length > 0);
  if (destacado == null) return grupos;
  const conDestacado = grupos.filter((g) => g.items.some((s) => s.key === destacado));
  return [...conDestacado, ...grupos.filter((g) => !conDestacado.includes(g))];
}

/** «4 conectadas de 6» — el contador del encabezado (estado-pag del prototipo). */
function textoConectadas(servicios: ServicioCatalogo[]): string {
  const n = servicios.filter((s) => s.conectado).length;
  return `${n} ${n === 1 ? 'conectada' : 'conectadas'} de ${servicios.length}`;
}

export function PantallaApps({ servicioDestacado = null }: { servicioDestacado?: string | null } = {}) {
  const tema = useTema();
  const [estado, setEstado] = useState<EstadoCatalogo>('cargando');
  const [servicios, setServicios] = useState<ServicioCatalogo[]>([]);
  /** El servicio cuyo link se está pidiendo — para no dejar el botón mudo mientras viaja el request. */
  const [pidiendo, setPidiendo] = useState<string | null>(null);
  const [errorVinculo, setErrorVinculo] = useState<string | null>(null);
  /** La `key` del servicio que el usuario pidió desconectar y todavía no confirmó. */
  const [objetivoBaja, setObjetivoBaja] = useState<string | null>(null);
  const [desconectando, setDesconectando] = useState(false);
  const vivo = useRef(true);
  useEffect(() => () => { vivo.current = false; }, []);

  /** `silencioso`: una RE-carga no manda la lista al spinner. Ver `SeccionMisComprobantes.cargar`. */
  const cargar = useCallback((silencioso = false): Promise<void> => {
    if (!silencioso) setEstado('cargando');
    return listarCatalogo()
      .then((res) => {
        if (!vivo.current) return;
        if (res.status === 'no_disponible') {
          setEstado('no_disponible');
          return;
        }
        setServicios(res.servicios);
        setEstado('ok');
      })
      .catch(() => {
        if (vivo.current) setEstado('error');
      });
  }, []);

  useEffect(() => {
    void cargar();
  }, [cargar]);

  /**
   * 🔴 **Re-consultar al volver del navegador — y por eso `AppState` y no `useFocusEffect`.** El
   * navegador es otra APP: esta pantalla nunca pierde el foco de navegación, así que `useFocusEffect`
   * no dispara al volver. Lo que sí cambia es el estado de la aplicación (`background` → `active`).
   *
   * Sin esto, el usuario autoriza Google, vuelve, y la pantalla le sigue diciendo "No conectada"
   * sobre una conexión que ya existe: exactamente el bug del listado de comprobantes que se arregló
   * esta misma tarde, con otra cara.
   */
  useEffect(() => {
    const sub = AppState.addEventListener('change', (siguiente) => {
      if (siguiente === 'active') void cargar(true);
    });
    // MercadoPago se termina de conectar después de volver: hay que releer otra vez.
    const dejarDeOir = alTerminarVueltaMercadoPago(() => void cargar(true));
    return () => {
      sub.remove();
      dejarDeOir();
    };
  }, [cargar]);

  async function vincular(servicio: ServicioCatalogo) {
    setPidiendo(servicio.key);
    setErrorVinculo(null);
    try {
      const res = await pedirLinkDesdeLaApp(servicio.connectPath);
      if (!vivo.current) return;
      if (res.status === 'no_disponible') {
        setErrorVinculo(`Vincular ${servicio.nombre} todavía no está disponible.`);
        return;
      }
      // DECISIÓN REGISTRADA (2026-10-06, planificación): se usa `Linking` (navegador del sistema) y NO se
      // migra a `expo-web-browser`/`openAuthSessionAsync`, que en Android ES Custom Tabs — el mecanismo que
      // el operador rechazó por su nombre para el login (ver `auth/oauth.ts:3-9`, BETA-4b, 2026-08-05,
      // quince días DESPUÉS del TODO que esto reemplaza). NO es deuda para el próximo build EAS: el
      // único argumento a favor era ergonómico (devolver el control a la app al terminar el OAuth).
      // Se reabre SÓLO si el operador pide Custom Tabs con ese nombre. Costo del camino actual, acotado y
      // cubierto: el usuario vuelve a mano y la re-consulta del `AppState` repinta el estado real.
      const puede = await Linking.canOpenURL(res.url);
      if (!puede) {
        if (vivo.current) setErrorVinculo('No pudimos abrir el navegador en este teléfono.');
        return;
      }
      await Linking.openURL(res.url);
    } catch {
      if (vivo.current) setErrorVinculo(`No pudimos pedir el link de ${servicio.nombre}. Probá de nuevo.`);
    } finally {
      if (vivo.current) setPidiendo(null);
    }
  }

  /**
   * 🔴 **Al terminar NO se pinta "desconectado": se re-consulta.** Que el `DELETE` devuelva ok dice
   * que el pedido se aceptó, no que la conexión ya no exista — y si el backend fallara a medias, la
   * pantalla estaría afirmando una baja que no ocurrió. Misma disciplina que en `Conectar`.
   */
  async function confirmarBaja(servicio: ServicioCatalogo) {
    setDesconectando(true);
    setErrorVinculo(null);
    try {
      const res = await desconectarServicio(servicio);
      if (!vivo.current) return;
      if (res.status === 'no_disponible') {
        setErrorVinculo(`Desconectar ${servicio.nombre} todavía no está disponible.`);
        return;
      }
      setObjetivoBaja(null);
      await cargar(true);
    } catch {
      if (vivo.current) setErrorVinculo(`No pudimos desconectar ${servicio.nombre}. Probá de nuevo.`);
    } finally {
      if (vivo.current) setDesconectando(false);
    }
  }

  return (
    // Mismo ícono que el tile de entrada en `EscritorioFunciones` ('folder') — ver docstring de
    // `MarcoGlass`: entrar por un ícono y llegar a otro desorienta.
    <MarcoGlass titulo="Apps conectadas" icono="appsConectadas" testID="pantalla-apps">
      <ScrollView
        // 🔴 `flex:1` en el ScrollView MISMO, no sólo en su contenedor. Un ScrollView sin flex se
        // mide por su CONTENIDO: aunque el padre esté acotado, el hijo se estira más allá y lo
        // que sobra se recorta (overflow:hidden del vidrio) sin poder desplazarse. Verificado en
        // device: la lista de integraciones quedaba cortada en MercadoPago y el gesto no hacía nada.
        style={styles.scroll}
        testID="apps-lista"
        contentContainerStyle={[styles.contenido, { padding: tema.espacio.lg, gap: tema.espacio.sm }]}
      >
        <Text
          testID="apps-descripcion"
          style={{ color: tema.color.textoTenue, fontSize: tema.tipo.base, marginBottom: tema.espacio.sm }}
        >
          Cada app que conectás le da a Odobi una capacidad concreta. Se la pedís por chat, sin
          nombrarla.
        </Text>

        {estado === 'ok' && (
          <Text testID="apps-estado" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, fontFamily: tema.fuente.uiSemibold }}>
            {textoConectadas(servicios)}
          </Text>
        )}

        {estado === 'cargando' && <ActivityIndicator testID="apps-cargando" color={tema.color.acento} />}

        {estado === 'error' && (
          <AvisoReintentar testID="apps-error" texto="No pudimos cargar tus aplicaciones." onReintentar={() => cargar()} />
        )}

        {estado === 'no_disponible' && (
          <AvisoReintentar
            testID="apps-no-disponible"
            texto="No pudimos cargar tus aplicaciones."
            onReintentar={() => cargar()}
          />
        )}

        {errorVinculo != null && (
          <Text testID="apps-error-vinculo" style={{ color: tema.color.peligro, fontSize: tema.tipo.chico }}>
            {errorVinculo}
          </Text>
        )}

        {estado === 'ok' &&
          gruposDe(servicios, servicioDestacado).map((g) => (
            <View key={g.id} style={{ gap: tema.espacio.sm }}>
              <Text
                testID={`apps-grupo-${g.id}`}
                style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, fontFamily: tema.fuente.uiSemibold, marginTop: tema.espacio.sm }}
              >
                {g.rotulo}
              </Text>
              {g.items.map((s) => (
            <Row key={s.key} testID={`app-${s.key}`}>
              {/* `flexShrink: 1`: `Row` es una fila y en RN `flexShrink` arranca en 0, así que este contenedor
                  tomaba el ancho de su contenido y la descripción larga empujaba la píldora «● Conectada»
                  fuera de la tarjeta (visto en device, SM-K4, 2026-11-02). */}
              <View style={{ gap: tema.espacio.sm, flexShrink: 1 }}>
                <View style={[styles.fila, { gap: tema.espacio.sm }]}>
                  {hayLogoDe(s.key) ? (
                    <LogoMarca servicio={s.key} testID={`app-${s.key}-logo`} />
                  ) : (
                    <GlassIcon name={ICONO_POR_SERVICIO[s.key] ?? ICONO_POR_DEFECTO} size={24} />
                  )}
                  <View style={styles.textos}>
                    <Text style={{ color: tema.color.texto, fontFamily: tema.fuente.uiSemibold, fontSize: tema.tipo.base }}>
                      {s.nombre}
                    </Text>
                    <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, marginTop: 2 }}>
                      {s.descripcion}
                    </Text>
                  </View>
                  {/* SM-K4: el estado va como ETIQUETA a la derecha del nombre (mapa: «● Conectada»), no
                      como texto suelto debajo. Sigue sin dar «Conectada» por supuesto: sale de `s.conectado`. */}
                  {s.conectado && (
                    <Text
                      testID={`app-${s.key}-conectada`}
                      style={{
                        color: tema.color.exito,
                        fontFamily: tema.fuente.uiSemibold,
                        fontSize: tema.tipo.chico,
                        backgroundColor: tema.color.superficieAlta,
                        borderRadius: tema.radio.completo,
                        paddingHorizontal: tema.espacio.sm,
                        paddingVertical: 2,
                        overflow: 'hidden',
                      }}
                    >
                      ● Conectada
                    </Text>
                  )}
                </View>

                {s.conectado ? (
                  <View style={{ gap: tema.espacio.sm }}>
                    {objetivoBaja !== s.key ? (
                      <FilaBotones
                        compacto
                        testID={`app-${s.key}-baja-botones`}
                        botones={[
                          {
                            etiqueta: 'Desconectar',
                            onPress: () => { setObjetivoBaja(s.key); setErrorVinculo(null); },
                            variante: 'peligro',
                            testID: `app-${s.key}-desconectar`,
                          },
                        ]}
                      />
                    ) : (
                      /* 🔴 La confirmación NOMBRA lo que se pierde, con las capacidades reales del
                         backend. Un "¿estás seguro?" pelado no le da al usuario con qué decidir —
                         mismo criterio que la anulación de comprobantes, que dice "esto emite una
                         nota de crédito" en vez de "¿anular?". */
                      <View
                        testID={`app-${s.key}-confirmar-baja`}
                        style={{
                          backgroundColor: tema.color.superficieAlta,
                          borderRadius: tema.radio.md,
                          padding: tema.espacio.sm,
                          gap: tema.espacio.sm,
                        }}
                      >
                        <Text
                          testID={`app-${s.key}-baja-aviso`}
                          style={{ color: tema.color.texto, fontSize: tema.tipo.chico }}
                        >
                          {loQueSePierde(s)}
                        </Text>
                        {CONSECUENCIA_EXTRA[s.key] != null && (
                          <Text
                            testID={`app-${s.key}-baja-consecuencia`}
                            style={{ color: tema.color.texto, fontSize: tema.tipo.chico }}
                          >
                            {CONSECUENCIA_EXTRA[s.key]}
                          </Text>
                        )}
                        <FilaBotones
                          testID={`app-${s.key}-baja-confirmar-botones`}
                          botones={[
                            {
                              etiqueta: desconectando ? 'Desconectando…' : 'Sí, desconectar',
                              onPress: () => void confirmarBaja(s),
                              variante: 'peligro',
                              deshabilitado: desconectando,
                              testID: `app-${s.key}-baja-si`,
                            },
                            {
                              etiqueta: 'No',
                              onPress: () => setObjetivoBaja(null),
                              deshabilitado: desconectando,
                              testID: `app-${s.key}-baja-no`,
                            },
                          ]}
                        />
                      </View>
                    )}
                  </View>
                ) : (
                  <View style={{ gap: tema.espacio.sm }}>
                    {/* K-09: «caído» = existió una conexión y ya no sirve; se dice, no se disfraza de «nunca». */}
                    {s.estado === 'caido' && (
                      <Text
                        testID={`app-${s.key}-reconectar-aviso`}
                        style={{ color: tema.color.acento, fontSize: tema.tipo.chico }}
                      >
                        Reconectar: se cayó la conexión
                      </Text>
                    )}
                  <FilaBotones
                    compacto
                    testID={`app-${s.key}-botones`}
                    botones={[
                      {
                        etiqueta: pidiendo === s.key ? 'Abriendo…' : s.estado === 'caido' ? 'Reconectar' : 'Conectar',
                        onPress: () => void vincular(s),
                        deshabilitado: pidiendo != null,
                        testID: `app-${s.key}-conectar`,
                      },
                    ]}
                  />
                  </View>
                )}
              </View>
            </Row>
              ))}
            </View>
          ))}

        {estado === 'ok' && (
          <Text testID="apps-aviso-navegador" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, marginTop: tema.espacio.sm }}>
            Conectar abre el navegador para que autorices con tu cuenta. Cuando vuelvas, esta pantalla
            se actualiza sola.
          </Text>
        )}
      </ScrollView>
    </MarcoGlass>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  contenido: { flexGrow: 1 },
  fila: { flexDirection: 'row', alignItems: 'center' },
  textos: { flexShrink: 1 },
});
