/**
 * `EscritorioFunciones` — Capa 0 (fondo) del panel deslizable: el "escritorio" detrás del panel de
 * chat, con el grid de las 6 funciones del copiloto y la lista de actividad reciente. Composición
 * pura de primitivos ya existentes (`Tile`/`Row`/`GlassIcon`/`useTema`) — sin lógica de navegación ni
 * de red acá (eso lo cablea la ruta, vía los callbacks `onFuncion`/`onAbrirReciente`).
 *
 * Adaptado desde el escritorio equivalente de DocuMed (fork hermano, `_staging/documed/apps/mobile/
 * src/modules/escritorio/EscritorioFunciones.tsx`), acotado a las funciones del emprendedor en vez
 * de las 9 clínicas de esa app — ver `TILES` abajo, que además fija la REGLA DE ORDEN (frecuencia de
 * uso esperada, nunca "al final por defecto"). El mecanismo de grid se conserva TAL CUAL: el
 * pedido del operador que lo generó allá ("preparate para más funciones, esto no puede ser 3×2 fijo")
 * aplica igual acá — `automatizaciones recurrentes` y `trazabilidad` ya están anotadas como candidatas
 * post-v1 en la memoria del proyecto, así que este escritorio va a crecer.
 *
 * 🔵 **Grid FIJO, sin scroll (Ola 4; 2 columnas × 3 filas desde el 14/11).** Hasta el 2026-09-18 eran 9 tiles en dos filas con scroll
 * horizontal, más su afordancia de «hay más a la derecha» (fade + solapa + medición de anchos): la
 * mitad de las funciones vivía fuera de pantalla. Con 6 entra todo, así que el scroll y la
 * afordancia se fueron — una flecha que señala el vacío enseña a desconfiar de las que sí señalan
 * algo. Ver el docstring de `TILES` para por qué son 6 y no 9.
 *
 * Layout (`.esc`, `index.html:1611-1631`, SM-I4): el avatar a la misma altura que en Mi día, el título, el grid
 * y el bloque negro con el encabezado TAPEABLE "Actividad reciente" (→ `/recientes`) y su lista, que scrollea
 * adentro. El negro va abajo, en lo que ya pasó: en Mi día va arriba, en lo que hay que hacer.
 */
import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import Svg, { G, Path } from 'react-native-svg';
/**
 * 🔴 **`ScrollView` sale de Gesture Handler, NO de `react-native`, y no es preferencia de estilo.**
 *
 * Es la OTRA mitad del arreglo que `Tile.tsx` ya tiene hecho (ahí está el detalle medido). Reportado
 * en documed: *"los botones tardan mucho en reaccionar… hay que hacer click muy profundo o mantener
 * el dedo presionado; con un tap rápido no abren las funciones"*. La causa es tener DOS sistemas de
 * toque en el mismo árbol: el `ScrollView` de RN usa el responder system de React Native, mientras la
 * app entera cuelga de un `GestureHandlerRootView` con gestos de RNGH vivos (el panel deslizable, el
 * marco de vidrio). El `ScrollView` de RN reclama el toque para decidir si es scroll y, al competir
 * con RNGH, un tap corto queda sin dueño.
 *
 * Con los dos en RNGH hay UNA sola arena: un toque quieto lo gana el tile, uno que se arrastra lo gana
 * el scroll. Software Mansion pide las dos mitades juntas —*"import ScrollView/FlatList from
 * react-native-gesture-handler"* Y *"use RectButton/Touchable for tappable items inside scroll
 * containers"*—; con una sola no alcanza. Clonado de
 * `documed-front/apps/mobile/src/modules/escritorio/EscritorioFunciones.tsx`.
 */
import { ScrollView } from 'react-native-gesture-handler';

import type { ActividadItem } from '@copiloto/core';

import { FilaActividad } from '../actividad/FilaActividad';
import { AvatarCuenta } from '../midia/AvatarCuenta';
import { AvisoReintentar } from '../../theme/AvisoReintentar';
import { EncabezadoListado } from '../../theme/glass/EncabezadoListado';
import type { NombreIconoGlass } from '../../theme/glass/icons';
import { Tile } from '../../theme/glass/Tile';
import { useTema } from '../../theme/ThemeProvider';
import { DIBUJOS_CASILLA, DIBUJO_CASILLA_TRANSFORMACION, DIBUJO_CASILLA_VIEWBOX } from './dibujosCasilla';

/** Las funciones del escritorio del copiloto. Ver `TILES` para la regla que fija su ORDEN. */
export type FuncionKey =
  | 'gastos'
  | 'ingresos'
  | 'facturacion'
  | 'presupuestos'
  | 'clientes'
  | 'inteligencia';

export interface DefinicionTile {
  key: FuncionKey;
  label: string;
  icono: NombreIconoGlass;
}

/**
 * Los 6 tiles del escritorio.
 *
 * 🔴 **Eran 9 hasta el 2026-09-18 (Ola 4).** Bajaron a 6 por la razón que el sistema declara
 * (`odobi-ui/CLAUDE.md` §Modelo de capas, rev. 20/08): Hick-Hyman — elegir entre 9 cuesta, y tres de
 * esos nueve **no eran lugares de información**, que es lo único que este escritorio nombra:
 *   - **Mi día** salió porque **es la portada**, no un destino al que se entra;
 *   - **Ajustes** salió porque se entra **por el avatar**, su única puerta;
 *   - **Contabilidad** salió porque se **fundió** con Inteligencia — eran dos pantallas leyendo el
 *     mismo negocio, y la de Contabilidad sólo aportaba el acumulado del año y el tope de
 *     monotributo, que ahora viven allá.
 *
 * Con 6 el grid entra COMPLETO en 3×2 y **desaparece el scroll horizontal**: ya no hay funciones
 * fuera de pantalla, así que tampoco hace falta la afordancia de "hay más a la derecha".
 *
 * 🔴 **`TILES` se ordena por FRECUENCIA DE USO ESPERADA. Agregar una función obliga a decidir su
 * posición: no existe "al final" como opción por omisión.**
 *
 * No es una preferencia de estilo — **el orden de este array decide qué se ve sin scrollear**, y hasta
 * el 2026-07-22 ese orden lo había decidido el azar de la cronología: los seis del diseño original y
 * después Presupuestos, Gastos y Clientes pegados al final a medida que se construían. El resultado
 * medido: el emprendedor abría la app y veía **las cuatro funciones que menos usa**, con Facturación
 * —la razón por la que instaló esto— fuera de pantalla y Ajustes en la segunda posición más visible.
 *
 * El invariante lo sostiene un test (`las primeras cuatro son las operativas`), no la buena memoria
 * del próximo que agregue una función. Una regla escrita sin test se degrada igual que ésta.
 *
 * **Íconos: ninguno se repite DENTRO de este grid** — entrar por un glifo y llegar a otra función
 * desorienta, y hay un test que lo impide. Desde ODOBI hito 5 cada tile usa el ícono de función que
 * lleva su MISMO nombre en el set de 21 (`icons.ts`) — ya no hace falta pedir prestado un glifo de
 * otra función ni agregar uno nuevo al catálogo compartido: el vocabulario alcanza.
 */
export const TILES: readonly DefinicionTile[] = [
  // Las CUATRO OPERATIVAS — los cuatro verbos diarios: facturar, cobrar, gastar, presupuestar. Es lo
  // único que tiene que verse SIN SCROLLEAR, y ése es el criterio de aceptación real del orden. Entre ellas
  // manda el mapa (SM-I4): Gastos primero, y Facturación cierra la fila de arriba.
  { key: 'gastos', label: 'Gastos', icono: 'gastos' },
  // 🆕 2026-07-22. Simétrica de Gastos, y **por eso va al lado**: si el emprendedor ve Gastos y no
  // ve Ingresos, asume que la plata que entra no se registra — y no la va a ir a buscar adentro de
  // otra pantalla. Hoy un cobro sólo existe si pasó por MercadoPago; el efectivo y las
  // transferencias no dejaban rastro, así que la caja daba números coherentes y falsos.
  { key: 'ingresos', label: 'Ingresos', icono: 'ingresos' },
  { key: 'facturacion', label: 'Facturación', icono: 'facturacion' },
  { key: 'presupuestos', label: 'Presupuestos', icono: 'presupuestos' },
  // Baja al 5º: la cartera **se llena sola** a medida que se factura, así que casi no se entra a
  // mano. Los cuatro de arriba son los cuatro verbos diarios — facturar, cobrar, gastar, presupuestar.
  { key: 'clientes', label: 'Clientes', icono: 'clientes' },
  // Ex "Métricas", y desde el 2026-09-18 también ex "Contabilidad": las dos pantallas se fundieron
  // (ver `PantallaInteligencia`). El módulo se REUSA — sólo cambia qué contiene.
  { key: 'inteligencia', label: 'Inteligencia de Negocio', icono: 'inteligencia' },
];


/**
 * El DIBUJO de cada función (Martin 14/11): trazo a mano + una mancha arena, en la familia de la taza de Mi día.
 * Reemplaza al glifo sobre chip rosa, que se leía frío.
 *
 * Es UN solo dibujo para las dos pieles (Martin 17/11: «deberían ser los mismos en oscuro»): el boceto está
 * vectorizado en `dibujosCasilla.ts` con el trazo y la mancha por separado, así el trazo toma la tinta de la
 * piel —negro tostado en claro, crema en oscuro— y la mancha queda arena en las dos. Antes eran PNG con el
 * fondo blanco pintado, que no empalmaban con la casilla oscura, y la piel oscura mostraba otro ícono.
 */
function DibujoCasilla({ funcion, testID }: { funcion: FuncionKey; testID: string }) {
  const tema = useTema();
  const d = DIBUJOS_CASILLA[funcion];
  return (
    // Decorativo: el nombre de la función ya lo dice el rótulo y el `accessibilityLabel` de la casilla.
    <Svg testID={testID} width={LADO_DIBUJO} height={LADO_DIBUJO} viewBox={DIBUJO_CASILLA_VIEWBOX} accessible={false}>
      <G transform={DIBUJO_CASILLA_TRANSFORMACION}>
        <Path d={d.mancha} fill={tema.color.apoyo} />
        <Path d={d.trazos} fill={tema.color.texto} />
      </G>
    </Svg>
  );
}

const LADO_DIBUJO = 36;

/** Alto de las casillas según la letra del teléfono: el dibujo y dos renglones de nombre, sin recortar. */
export function altoCasilla(escalaLetra: number): number {
  return Math.max(96, 58 + 38 * escalaLetra);
}

/**
 * Las funciones OPERATIVAS, en orden. Es lo que el DoD del contrato exige que se vea sin scrollear, y
 * lo que el test usa para frenar a quien meta una función nueva arriba sin pensarlo.
 */
export const KEYS_OPERATIVAS: readonly FuncionKey[] = [
  'gastos',
  'ingresos',
  'facturacion',
  'presupuestos',
];

/**
 * Columnas del grid. **2×3 fijo, sin scroll** (Martin 14/11; eran 3 columnas): con 6 funciones entra
 * todo, y lo que entra no se esconde. Dos columnas dan casillas anchas —el dibujo arriba, el nombre
 * abajo a la izquierda—, «Inteligencia de Negocio» deja de apretarse y el grid ocupa la mitad de la
 * pantalla que con tres columnas quedaba vacía.
 *
 * ⚠️ **Si mañana vuelven a ser 7+, esto NO se resuelve agregando una 3ª fila ni volviendo al scroll
 * horizontal** — se resuelve decidiendo qué función no es un lugar. El scroll horizontal existió
 * mientras el escritorio tenía 9 tiles, y lo que enseñó es que la mitad de las funciones vivían
 * fuera de pantalla.
 */
const COLUMNAS_GRID = 2;

/**
 * Agrupa `items` en filas de `porFila` elementos, preservando el orden. Genérica y sin el conteo de
 * funciones adentro: es lo que se prueba directo, sin acoplar el test a cuántos tiles haya hoy.
 */
export function agruparEnFilas<T>(items: readonly T[], porFila: number): readonly (readonly T[])[] {
  const filas: T[][] = [];
  for (let i = 0; i < items.length; i += porFila) {
    filas.push(items.slice(i, i + porFila) as T[]);
  }
  return filas;
}

const FILAS_TILES = agruparEnFilas(TILES, COLUMNAS_GRID);


export interface EscritorioFuncionesProps {
  /** Un handler único para todas las funciones del grid — el tile tocado se identifica por `key`. */
  onFuncion?: (key: FuncionKey) => void;
  /**
   * Las últimas operaciones REALES del emprendedor (20, las trae el shell).
   *
   * 🔴 **Antes acá había un array hardcodeado** —*"Presupuesto Acme S.A."*, *"Factura #1042"*,
   * *"Publicación en Instagram"*— que se mostraba en la pantalla principal de producción.
   * *(El nombre de esa constante no se escribe acá a propósito: el DoD del contrato pide
   * `grep <nombre> apps/mobile/src/` → cero hits, y un comentario que lo mencione haría fallar el
   * check por hablar de él. Está en el mensaje del commit que lo borró.)* El tenant del operador
   * tenía 0 presupuestos y sus facturas iban del #1 al #18 — ninguna era la #1042. **Se borró y no se
   * deja fallback:** datos falsos de respaldo convierten cada caída del backend en una mentira
   * silenciosa, y un emprendedor nuevo que ve actividad ajena no concluye "está vacío" sino
   * **"esta app no es mía"**.
   *
   * Este componente NO consulta: recibe. El fetch vive en el shell, que es quien tiene el foco.
   */
  actividad?: readonly ActividadItem[];
  /** `true` mientras el shell trae la primera página — para no pintar el vacío antes de tiempo. */
  cargandoActividad?: boolean;
  /** No se pudo preguntar (sin red, servidor caído): lista vacía no quiere decir «no hay movimientos». */
  falloActividad?: boolean;
  onReintentarActividad?: () => void | Promise<unknown>;
  /**
   * Tocar una operación. Llega del shell, que es quien navega — este componente no conoce
   * `expo-router`, igual que con `onFuncion`. Si no se pasa, las filas no son tocables.
   */
  onAbrirActividad?: (item: ActividadItem) => void;
  /**
   * Tocar el ENCABEZADO "Actividad reciente" → entra a la lista completa (`/recientes`). Del shell,
   * que es quien navega (`addendum_mi-dia` §3). Si no se pasa, el encabezado se muestra sin flecha, no
   * tapeable — nunca una flecha sin destino.
   */
  onVerRecientes?: () => void;
  /** El avatar, la puerta a Ajustes: la misma que en Mi día, para que no dependa de en qué capa estás. */
  onAjustes?: () => void;
  inicialCuenta?: string;
  /** Enciende el punto del avatar. Ver `AvatarCuenta`. */
  avisa?: boolean;
  /** Sólo para la muestra del tutorial del primer ingreso (Martin 14/11): sin el bloque «Actividad reciente»,
   *  que ahí no tiene nada que mostrar y le saca lugar a los accesos. En la app real nunca se pasa. */
  sinActividad?: boolean;
}

export function EscritorioFunciones({
  onFuncion,
  actividad = [],
  cargandoActividad = false,
  falloActividad = false,
  onReintentarActividad = () => {},
  onAbrirActividad,
  onVerRecientes,
  onAjustes,
  inicialCuenta,
  avisa = false,
  sinActividad = false,
}: EscritorioFuncionesProps) {
  const tema = useTema();
  const alto = altoCasilla(useWindowDimensions().fontScale);

  return (
    <View style={styles.contenedor}>
      <View style={styles.filaAvatar}>
        <AvatarCuenta testID="escritorio-avatar" inicial={inicialCuenta} avisa={avisa} onPress={onAjustes} />
      </View>
      <Text style={[styles.titulo, { color: tema.color.texto, fontFamily: tema.fuente.display }]}>
        Tus funciones
      </Text>

      {/* 2×3 fijo. Se fue el `ScrollView` horizontal con su fade y su solapa: con 6 funciones no hay
          nada a la derecha que anunciar, y una afordancia que señala hacia el vacío enseña a
          desconfiar de las que sí señalan algo. */}
      <View style={styles.contenedorGrid} testID="escritorio-grid-contenedor">
        {FILAS_TILES.map((fila, iFila) => (
          <View key={iFila} style={styles.filaGrid} testID={`fila-escritorio-${iFila}`}>
            {fila.map((t) => (
              <Tile
                key={t.key}
                testID={`tile-${t.key}`}
                accessibilityLabel={t.label}
                onPress={() => onFuncion?.(t.key)}
                solido
                // SM-I4 (oscuro): `superficieAlta` es el token del CAMPO aplanado (1,02:1 contra el lienzo): la
                // casilla desaparecía. `superficie` es el de las cards (Tarjeta, SM-N45), ya medido legible en
                // oscuro en device. En claro los dos son iguales: sin cambio.
                style={[styles.tile, { height: alto, backgroundColor: tema.color.superficie }]}
              >
                <DibujoCasilla funcion={t.key} testID={`dibujo-${t.key}`} />
                {/* `numberOfLines={2}` acota el peor caso: una etiqueta más larga que las actuales
                    no puede volver a romper la grilla creciendo a 3 líneas — se recorta con "…". */}
                <Text
                  numberOfLines={2}
                  style={[
                    styles.labelTile,
                    { color: tema.color.texto, fontFamily: tema.fuente.uiSemibold },
                  ]}
                >
                  {t.label}
                </Text>
              </Tile>
            ))}
          </View>
        ))}
      </View>

      {/* 🔴 De texto muerto a encabezado TAPEABLE → `/recientes` (addendum_mi-dia §3). El CONTENIDO
          sigue siendo la actividad reciente: el rediseño del centro a "Mi Día" (tareas del día) espera
          su endpoint —hoy no existe— y el swipe-left, y sacar la actividad de acá sin ese reemplazo
          sería una regresión (quedaría inalcanzable desde el principal). El título tapeable, en cambio,
          es adelantable sobre el layout actual, y de yapa destraba ver la lista COMPLETA, que hoy no
          tiene entrada. */}
      {!sinActividad && (
      // Martin 14/11: SIN el bloque negro, que acá pesaba más que las funciones. Rótulo de sección suelto sobre
      // el lienzo y, si hay movimientos, la lista en una tarjeta como las casillas. Vacío: una línea, sin caja.
      <View testID="escritorio-bloque-actividad" style={styles.seccionReciente}>
        <EncabezadoListado
          titulo="Actividad reciente"
          onPress={onVerRecientes}
          style={styles.encabezadoReciente}
          testID="escritorio-encabezado-recientes"
        />

        {falloActividad && (
          <AvisoReintentar
            testID="escritorio-actividad-fallo"
            texto="No pudimos cargar tu actividad."
            onReintentar={onReintentarActividad}
          />
        )}
        {!cargandoActividad && !falloActividad && actividad.length === 0 && (
          <Text
            testID="escritorio-actividad-vacia"
            style={[styles.vacio, { color: tema.color.textoTenue, fontFamily: tema.fuente.ui }]}
          >
            Todavía no hay movimientos. Lo que hagas va a aparecer acá.
          </Text>
        )}
        {actividad.length > 0 && (
          <ScrollView
            style={[styles.scrollReciente, styles.tarjetaReciente, { backgroundColor: tema.color.superficie }]}
            testID="escritorio-actividad"
          >
            {actividad.map((item, i) => (
              <FilaActividad
                key={item.id}
                item={item}
                onPress={onAbrirActividad}
                enBloque
                sobreClaro
                ultima={i === actividad.length - 1}
              />
            ))}
          </ScrollView>
        )}
      </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  // `paddingBottom`: la lista queda a unos 10 dp de la línea del tirador (medido con letra 1,0 y 1,3).
  // `paddingTop` y la fila del avatar repiten los de `PantallaMiDia`: si no, el avatar saltaría al cambiar de capa.
  contenedor: { flex: 1, paddingTop: 58, paddingHorizontal: 16, paddingBottom: 3 },
  filaAvatar: { flexDirection: 'row', justifyContent: 'flex-end', paddingBottom: 8 },
  // El título se alinea con el contenido de las casillas (16 + 4), no flota suelto más adentro.
  titulo: { fontSize: 28, lineHeight: 32, paddingHorizontal: 4, paddingTop: 4, paddingBottom: 20 },
  contenedorGrid: { marginBottom: 20, gap: 12 },
  filaGrid: { flexDirection: 'row', gap: 12 },
  // `flex:1` y NO un ancho fijo: sin scroll horizontal las tres columnas se reparten el ancho real
  // del teléfono, que es lo que hace que el grid entre igual en un 360 y en un 430.
  // Alto FIJO (`altoCasilla`): todas las casillas miden lo mismo aunque un rótulo ocupe dos renglones (con `minHeight` la
  // fila de «Inteligencia de Negocio» salía más alta que la otra). Dibujo arriba, nombre abajo a la izquierda.
  tile: {
    flex: 1,
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderRadius: 22,
    borderWidth: 0,
  },
  labelTile: { fontSize: 15, lineHeight: 19 },
  // `flexShrink`: con muchas operaciones el bloque termina en el borde y la lista scrollea adentro. Con pocas,
  // mide lo que mide su contenido y no se estira hasta la pestaña.
  seccionReciente: { flexShrink: 1, paddingTop: 4 },
  encabezadoReciente: { marginBottom: 10, paddingHorizontal: 4 },
  scrollReciente: { flexGrow: 0 },
  tarjetaReciente: { borderRadius: 22, paddingHorizontal: 16, paddingVertical: 4 },
  vacio: { fontSize: 13, lineHeight: 18, paddingHorizontal: 4 },
});
