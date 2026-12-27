import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, RefreshControl, StyleSheet, Text, View } from 'react-native';

import { type ActividadItem, type ActividadResult } from '@copiloto/core';

import { destinoDe } from './destinoActividad';
import { FilaActividad } from './FilaActividad';
import { elevacion } from '../../theme/BloqueCifra';
import { AvisoReintentar } from '../../theme/AvisoReintentar';
import { useTema } from '../../theme/ThemeProvider';
import { CargarMas } from '../paginas/CargarMas';
import { usePaginas } from '../paginas/usePaginas';

/**
 * `ListaActividad` — el feed de operaciones, con scroll infinito por cursor. **Un solo componente,
 * parametrizado por su FUENTE**: lo consume tanto "Recientes" (toda la actividad) como el listado de
 * cada función (`/actividad?funcion=X`) y el panel del swipe-left del principal. Todos muestran el
 * MISMO card (`FilaActividad`) sobre el MISMO endpoint — cambia sólo el query de la fuente.
 *
 * Nace de extraer la máquina de estados que vivía dentro de `PantallaRecientes`, para no clonar seis
 * copias divergentes (la divergencia entre glasses fue justo la causa del bug del minimizado). El
 * componente NO conoce `funcion`/`q` ni la ruta: recibe `fuente`, que ya sabe qué pedir.
 *
 * 🔴 **La paginación va por CURSOR opaco**, igual que antes: no se parsea, no se construye, no se
 * recorta. Y no es offset porque la lista se lee hacia abajo mientras crece por arriba (el emprendedor
 * carga un gasto entre página y página) — con offset se saltea o repite un ítem sin que nadie lo note.
 *
 * 🔴 **El final lo dice `cursor === null`, no el largo de la página.** Una página corta no es el final.
 */

type Estado = 'cargando' | 'ok' | 'error' | 'no_disponible';

/**
 * La fuente del feed: recibe `{limit, cursor}` y devuelve el resultado. Ya lleva incorporado
 * `funcion`/`q` (o nada, para Recientes). **DEBE ser estable** (referencia identitaria constante entre
 * renders — `useCallback` con las deps correctas, o la función-módulo tal cual): la carga inicial
 * depende de ella, así que una `fuente` inline nueva por render re-dispararía el fetch en loop.
 */
export type FuenteActividad = (
  params: { limit: number; cursor?: string | null },
) => Promise<ActividadResult>;

export interface ListaActividadProps {
  fuente: FuenteActividad;
  /**
   * Prefijo de los `testID` (`${base}-lista`, `-vacio`, `-cargando`, `-error`, `-no-disponible`,
   * `-refresh`, `-cargando-mas`, `-cargar-mas`). Cada lugar que monta la lista trae el suyo (`recientes`,
   * `recientes-gastos`, …) para que dos listas en la misma pantalla no colisionen.
   */
  testIDBase: string;
  /** Tocar una fila. Ausente, o un ítem sin destino (`destinoDe`) = esa fila no es tocable (ver `FilaActividad`). */
  onAbrirItem?: (item: ActividadItem) => void;
  /** El vacío HONESTO — nunca datos de nadie. Cada función pone el suyo ("Todavía no hay gastos"). */
  textoVacio?: string;
  /** Igual al default del backend; explícito para que el número viva en un solo lado visible. */
  limitePagina?: number;
}

const LIMITE_PAGINA_DEFAULT = 20;

export function ListaActividad({
  fuente,
  testIDBase,
  onAbrirItem,
  textoVacio = 'Todavía no hay movimientos. Lo que hagas va a aparecer acá.',
  limitePagina = LIMITE_PAGINA_DEFAULT,
}: ListaActividadProps) {
  const tema = useTema();
  const [items, setItems] = useState<ActividadItem[]>([]);
  const [estado, setEstado] = useState<Estado>('cargando');
  const [refrescando, setRefrescando] = useState(false);
  // Sólo apaga `refrescando`: las respuestas viejas las descarta `cortar()`, también al desmontar.
  const vivo = useRef(true);
  useEffect(() => () => { vivo.current = false; }, []);

  const { cortar, empezar, cargarMas, hayMas, cargando, error } = usePaginas<ActividadItem>({
    pedir: async (cursor) => {
      const res = await fuente({ limit: limitePagina, cursor });
      // `no_disponible` (también sin red) se deja como viene: es un fallo, no el final de la lista.
      return res.status === 'ok' ? { status: 'ok', filas: res.items, cursor: res.cursor ?? undefined } : res;
    },
    // Un id repetido se vería duplicado: visible y reportable, mejor que esconder un bug de paginación.
    alSumar: (filas) => setItems((previos) => [...previos, ...filas]),
    // Sin `silencioso`: la lista a la vista volvería a disparar `onEndReached` con el cursor roto.
    alCursorRoto: () => void cargarPrimera(),
  });

  const cargarPrimera = useCallback((silencioso = false): Promise<void> => {
    if (!silencioso) setEstado('cargando');
    const vigente = cortar();
    return fuente({ limit: limitePagina })
      .then((res) => {
        if (!vigente()) return;
        if (res.status === 'no_disponible') {
          setEstado('no_disponible');
          setItems([]);
          return;
        }
        setItems(res.items);
        setEstado('ok');
        empezar(res.cursor ?? undefined);
      })
      .catch(() => {
        if (vigente()) setEstado('error');
      });
  }, [fuente, limitePagina, cortar, empezar]);

  useEffect(() => {
    void cargarPrimera();
  }, [cargarPrimera]);

  async function tirarParaRefrescar() {
    setRefrescando(true);
    await cargarPrimera(true);
    if (vivo.current) setRefrescando(false);
  }

  if (estado === 'cargando') {
    return (
      <View style={styles.centro}>
        <ActivityIndicator testID={`${testIDBase}-cargando`} color={tema.color.acento} />
      </View>
    );
  }

  if (estado === 'error' || estado === 'no_disponible') {
    return (
      <View style={styles.centro}>
        <AvisoReintentar
          testID={`${testIDBase}-${estado === 'error' ? 'error' : 'no-disponible'}`}
          texto="No pudimos cargar tu actividad."
          onReintentar={() => cargarPrimera()}
        />
      </View>
    );
  }

  const dias = agruparPorDia(items);

  return (
    <FlatList
      testID={`${testIDBase}-lista`}
      data={dias}
      keyExtractor={(dia) => dia.clave}
      // Rediseño (Martin 16/11): los movimientos van agrupados por día —«Hoy», «Ayer», «14 de noviembre»— y cada
      // día es UNA tarjeta blanca de filas, como las listas de las funciones. Antes era una fila de vidrio suelta
      // por movimiento, sin nada que dijera de cuándo era cada uno.
      renderItem={({ item: dia }) => (
        <View style={styles.dia}>
          <Text
            testID={`${testIDBase}-dia-${dia.clave}`}
            accessibilityRole="header"
            style={{ color: tema.color.texto, fontFamily: tema.fuente.display, fontSize: tema.tipo.grande, paddingHorizontal: 4 }}
          >
            {dia.rotulo}
          </Text>
          <View style={[styles.tarjeta, elevacion(tema.color.sombra), { backgroundColor: tema.color.superficie }]}>
            {dia.items.map((it, i) => (
              <FilaActividad key={it.id} item={it} onPress={destinoDe(it) != null ? onAbrirItem : undefined} enTarjeta primera={i === 0} />
            ))}
          </View>
        </View>
      )}
      contentContainerStyle={{ padding: tema.espacio.md, gap: 24, paddingBottom: 120 }}
      // Con el aviso de error a la vista no se pide solo: al aparecer cambia el alto, `onEndReached` vuelve a
      // dispararse y pediría sin parar.
      onEndReached={() => { if (!error) void cargarMas(); }}
      // 0.5 y no 0.1: en un teléfono lento, pedir recién al borde deja al usuario mirando el final de
      // la lista mientras llega la página. Media pantalla antes es imperceptible.
      onEndReachedThreshold={0.5}
      refreshControl={
        <RefreshControl
          refreshing={refrescando}
          onRefresh={() => void tirarParaRefrescar()}
          tintColor={tema.color.acento}
          colors={[tema.color.acento]}
          testID={`${testIDBase}-refresh`}
        />
      }
      ListEmptyComponent={
        <Text testID={`${testIDBase}-vacio`} style={{ color: tema.color.textoTenue, fontSize: tema.tipo.base, lineHeight: 22 }}>
          {textoVacio}
        </Text>
      }
      ListFooterComponent={
        cargando ? (
          <ActivityIndicator testID={`${testIDBase}-cargando-mas`} color={tema.color.acento} />
        ) : error ? (
          <CargarMas
            testID={`${testIDBase}-cargar-mas`}
            hayMas={hayMas}
            cargando={cargando}
            error={error}
            onCargarMas={() => void cargarMas()}
          />
        ) : null
      }
    />
  );
}

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

function claveLocal(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export interface DiaActividad {
  /** `AAAA-MM-DD` en hora local, o `sin-fecha`. */
  clave: string;
  rotulo: string;
  items: ActividadItem[];
}

/**
 * Parte la lista en días, RESPETANDO el orden en que llegó (el backend ya la manda de lo más nuevo a lo más
 * viejo; acá no se reordena nada). El día sale de la fecha en hora LOCAL del teléfono: un cobro de las 23 hs no
 * puede caer en «mañana» por el huso. Una fecha ilegible no se descarta: va a un grupo «Sin fecha».
 */
export function agruparPorDia(items: readonly ActividadItem[], ahora: Date = new Date()): DiaActividad[] {
  const hoy = claveLocal(ahora);
  const ayer = claveLocal(new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate() - 1));
  const dias: DiaActividad[] = [];
  for (const it of items) {
    const d = new Date(it.fecha);
    const legible = !Number.isNaN(d.getTime());
    const clave = legible ? claveLocal(d) : 'sin-fecha';
    let dia = dias.find((x) => x.clave === clave);
    if (dia == null) {
      const rotulo = !legible
        ? 'Sin fecha'
        : clave === hoy
          ? 'Hoy'
          : clave === ayer
            ? 'Ayer'
            : `${d.getDate()} de ${MESES[d.getMonth()]}${d.getFullYear() !== ahora.getFullYear() ? ` de ${d.getFullYear()}` : ''}`;
      dia = { clave, rotulo, items: [] };
      dias.push(dia);
    }
    dia.items.push(it);
  }
  return dias;
}

const styles = StyleSheet.create({
  centro: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  dia: { gap: 10 },
  tarjeta: { borderRadius: 22, paddingLeft: 16 },
});
