import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  ApiError,
  borrarGasto,
  destinoDeImputacion,
  esResultadoIncierto,
  ETIQUETA_CATEGORIA,
  formatearFechaLarga,
  formatearImporte,
  imputarGasto,
  listarTrabajosImputables,
  obtenerGasto,
  rotuloDeImputacion,
  type DestinoTrabajo,
  type Gasto,
  type ImputacionGasto,
  type TrabajoImputable,
} from '@copiloto/core';

import { useSinGuardar } from '../../navegacion/useSinGuardar';
import { AvisoReintentar } from '../../theme/AvisoReintentar';
import { CampoSelect, FilaBotones, ScrollFormulario } from '../../theme/glass/campos';
import { useRevelarCampo } from '../../theme/glass/campos/ScrollFormulario';
import { useTema } from '../../theme/ThemeProvider';

/**
 * `DetalleGasto` — un gasto completo, con lo que la card de la lista no muestra.
 *
 * 🔴 **Se monta FUERA del scroll de la lista.** Un overlay `position:absolute` montado dentro del área
 * scrolleable se posiciona contra el CONTENIDO del scroll —que con veinte cards mide miles de
 * píxeles— y queda centrado lejísimos de lo que el usuario está viendo: se monta, existe, responde, y
 * está fuera de cuadro. Verificado en device el 2026-07-21 con el detalle de comprobantes.
 *
 * 🔴 **Se RE-PIDE por id aunque la lista ya tenga el objeto.** El listado puede estar viejo —el
 * copiloto pudo registrar algo por voz mientras la pantalla estaba abierta—, y un detalle es
 * justamente donde uno va a mirar el número con atención. Pintar el objeto de la lista mostraría un
 * dato de hace rato con cara de recién traído.
 *
 * Corregir y borrar (E1.11) sólo aparecen con el gasto recién leído. Borrar pide confirmación en el
 * lugar (no se puede deshacer); corregir no.
 */

type Estado = 'cargando' | 'ok' | 'no_encontrado' | 'no_disponible' | 'error';

/** Cómo se dice de dónde vino, cuando no fue tipeado a mano. */
const ETIQUETA_ORIGEN: Record<string, string> = {
  voz: 'Lo dictaste',
  foto: 'Salió de una foto',
};

export interface DetalleGastoProps {
  /** El de la lista — se usa para pintar de entrada mientras llega el fresco. */
  gasto: Gasto;
  onCerrar: () => void;
  /** Recibe el gasto recién leído, no el de la lista. */
  onCorregir?: (gasto: Gasto) => void;
  onBorrado?: (id: number) => void;
  /** El borrado quedó incierto y ya se salió (o el corte llegó después): el servidor pudo haber borrado. */
  onReleer?: () => void;
}

function Dato({ etiqueta, valor, testID }: { etiqueta: string; valor: string; testID: string }) {
  const tema = useTema();
  return (
    <View style={styles.filaDato} testID={testID}>
      <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, flex: 1 }}>{etiqueta}</Text>
      <Text style={{ color: tema.color.texto, fontSize: tema.tipo.chico }}>{valor}</Text>
    </View>
  );
}

/**
 * «¿De qué trabajo es este gasto?» — el bloque de **imputación**, gemelo de
 * `apps/copiloto-web/src/modules/gastos/DetalleGasto.tsx`. Lo que decide qué mostrar vive en
 * `@copiloto/core` (`destinoDeImputacion`, `rotuloDeImputacion`, `listarTrabajosImputables`), no acá:
 * el mismo defecto en dos pantallas gemelas es el que ya pagamos
 * (`memoria/dos-implementaciones-del-mismo-cliente-el-fix-llega-a-una.md`). Lo único que difiere
 * entre los dos fronts es el JSX.
 *
 * 🔴 **Tres estados, no dos.** `gasto.imputacion === null` NO es «sin imputar»: es «este backend no
 * lo dijo» (la clave entró al GET el 2026-10-14, PR #1175). En ese caso el bloque **no se muestra**
 * — «sin imputar» es una afirmación sobre la plata del emprendedor y no se inventa. Sin imputar de
 * verdad son las tres referencias en `null`, y eso lo contesta `destinoDeImputacion`.
 *
 * 🔴 **Imputar no es obligatorio y esta pantalla no lo vuelve obligatorio** — lo dice el endpoint en
 * su docstring (`apps/copiloto/gastos_web.py:162`): *«el gasto ya entró a la caja sin esto; si
 * imputar se volviera un requisito, el emprendedor dejaría de cargar gastos»*. Por eso el texto del
 * caso sin imputar nombra la **consecuencia** (no le baja el margen a ningún trabajo) y no pide que
 * lo arregle.
 *
 * Elegir el trabajo es `CampoSelect` —chips de vidrio— y no un `Picker` nativo ni una lista propia:
 * es el componente canónico de «elegir entre opciones» de esta app, con el `Pressable` de
 * gesture-handler ya adentro (dos árbitros de gesto sobre el mismo dedo es un bug ya cazado acá).
 */
type EstadoLista = 'cerrada' | 'cargando' | 'abierta' | 'no_disponible';

function clave(d: DestinoTrabajo): string {
  return `${d.eslabon}:${d.ref}`;
}

function BloqueTrabajo({ gasto }: { gasto: Gasto }) {
  const tema = useTema();
  // Se guarda la IMPUTACIÓN entera y no sólo el destino: el rótulo (`etiqueta`) viaja con ella, y
  // re-derivarlo desde el `ref` mostraba el id de base donde el selector decía el número del trabajo (gemelo del web).
  const [imputado, setImputado] = useState<ImputacionGasto | null>(gasto.imputacion);
  const destino: DestinoTrabajo | null = destinoDeImputacion(imputado);
  const [lista, setLista] = useState<EstadoLista>('cerrada');
  const [trabajos, setTrabajos] = useState<readonly TrabajoImputable[]>([]);
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // El gasto fresco puede traer otra imputación que la del listado (el detalle se abrió con el
  // objeto viejo). Gana el del servidor, igual que el resto de la pantalla.
  useEffect(() => {
    setImputado(gasto.imputacion);
  }, [gasto.imputacion]);

  if (gasto.imputacion === null) return null;

  const abrir = async () => {
    setError(null);
    setLista('cargando');
    try {
      const res = await listarTrabajosImputables();
      if (res.status !== 'ok') {
        setLista('no_disponible');
        return;
      }
      setTrabajos(res.trabajos);
      setLista('abierta');
    } catch {
      setLista('no_disponible');
    }
  };

  const escribir = async (nuevo: DestinoTrabajo | null) => {
    setGuardando(true);
    setError(null);
    try {
      const res = await imputarGasto(gasto.id, nuevo);
      if (res.status === 'no_encontrado') {
        // 404 cubre dos casos que el backend no distingue a propósito: el gasto o el trabajo. El
        // texto no afirma cuál, porque esta capa no lo sabe.
        setError('No encontramos ese gasto o ese trabajo.');
        return;
      }
      if (res.status !== 'ok') {
        setError('No pudimos guardar el trabajo. Probá de nuevo.');
        return;
      }
      setImputado(res.imputacion);
      setLista('cerrada');
    } catch {
      setError('No pudimos guardar el trabajo. Probá de nuevo.');
    } finally {
      setGuardando(false);
    }
  };

  return (
    <View style={{ gap: tema.espacio.sm }} testID="detalle-gasto-trabajo">
      {destino !== null ? (
        <>
          <Dato etiqueta="Trabajo" valor={rotuloDeImputacion(imputado) ?? ''} testID="detalle-gasto-trabajo-imputado" />
          <FilaBotones
            testID="detalle-gasto-trabajo-acciones"
            compacto
            botones={[{
              etiqueta: 'Quitar del trabajo',
              onPress: () => { void escribir(null); },
              variante: 'secundario',
              deshabilitado: guardando,
              testID: 'detalle-gasto-desimputar',
            }]}
          />
        </>
      ) : (
        <>
          <Text
            testID="detalle-gasto-sin-imputar"
            style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}
          >
            Sin imputar: este gasto no le baja el margen a ningún trabajo.
          </Text>
          {lista === 'cerrada' && (
            <FilaBotones
              testID="detalle-gasto-trabajo-acciones"
              compacto
              botones={[{
                etiqueta: 'Imputar a un trabajo',
                onPress: () => { void abrir(); },
                variante: 'secundario',
                deshabilitado: guardando,
                testID: 'detalle-gasto-imputar',
              }]}
            />
          )}
        </>
      )}

      {lista === 'cargando' && (
        <ActivityIndicator testID="detalle-gasto-trabajos-cargando" color={tema.color.acento} />
      )}

      {lista === 'no_disponible' && (
        <AvisoReintentar
          testID="detalle-gasto-trabajos-no-disponible"
          texto="No pudimos traer tus trabajos."
          onReintentar={abrir}
        />
      )}

      {lista === 'abierta' && trabajos.length === 0 && (
        <Text
          testID="detalle-gasto-trabajos-vacio"
          style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}
        >
          Todavía no tenés trabajos a los que imputarlo.
        </Text>
      )}

      {lista === 'abierta' && trabajos.length > 0 && (
        <CampoSelect
          etiqueta="¿De qué trabajo es?"
          testID="detalle-gasto-trabajos"
          valor=""
          disabled={guardando}
          opciones={trabajos.map((t) => ({ valor: clave(t), etiqueta: t.etiqueta }))}
          onChange={(v) => {
            const elegido = trabajos.find((t) => clave(t) === v);
            if (elegido != null) void escribir({ eslabon: elegido.eslabon, ref: elegido.ref });
          }}
        />
      )}

      {error != null && (
        <Text testID="detalle-gasto-trabajo-error" style={{ color: tema.color.peligro, fontSize: tema.tipo.chico }}>
          {error}
        </Text>
      )}
    </View>
  );
}

/** La confirmación aparece al pie: al montarse se lleva a la vista. */
function ConfirmacionBorrado({ monto, borrando, onSi, onNo }: {
  monto: string;
  borrando: boolean;
  onSi: () => void;
  onNo: () => void;
}) {
  const tema = useTema();
  const revelar = useRevelarCampo();
  const caja = useRef<View>(null);
  return (
    <View
      ref={caja}
      testID="detalle-gasto-confirmar"
      onLayout={() => revelar(caja.current)}
      style={{ backgroundColor: tema.color.superficie, borderRadius: 22, padding: tema.espacio.md, gap: tema.espacio.sm }}
    >
      <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
        ¿Borramos este gasto de {formatearImporte(monto)}? No se puede deshacer.
      </Text>
      <FilaBotones
        botones={[
          { etiqueta: 'Sí, borrar', onPress: onSi, variante: 'peligro', deshabilitado: borrando, testID: 'detalle-gasto-borrar-si' },
          { etiqueta: 'No', onPress: onNo, deshabilitado: borrando, testID: 'detalle-gasto-borrar-no' },
        ]}
      />
    </View>
  );
}

export function DetalleGasto({ gasto, onCerrar, onCorregir, onBorrado, onReleer }: DetalleGastoProps) {
  const tema = useTema();
  const insets = useSafeAreaInsets();
  const [estado, setEstado] = useState<Estado>('cargando');
  const [fresco, setFresco] = useState<Gasto | null>(null);
  const [confirmando, setConfirmando] = useState(false);
  const [borrando, setBorrando] = useState(false);
  const [errorBorrar, setErrorBorrar] = useState<string | null>(null);
  // Corta el segundo toque del mismo turno, antes de que el botón llegue a deshabilitarse.
  const candado = useRef(false);
  const incierto = useRef(false);
  const vivo = useRef(true);
  useEffect(() => () => { vivo.current = false; }, []);

  // Sólo vale la respuesta del último pedido.
  const pedido = useRef(0);
  // Depende del objeto y no del `id`: la pantalla pasa una copia para que se vuelva a leer. No se
  // limpia nada antes de pedir: lo que está a la vista sigue hasta que llegue lo nuevo.
  const cargar = useCallback((): Promise<void> => {
    const numero = ++pedido.current;
    const vigente = () => vivo.current && numero === pedido.current;
    return obtenerGasto(gasto.id)
      .then((res) => {
        if (!vigente()) return;
        if (res.status === 'ok') {
          setFresco(res.gasto);
          setEstado('ok');
          return;
        }
        setEstado(res.status === 'no_encontrado' ? 'no_encontrado' : 'no_disponible');
      })
      .catch(() => {
        if (vigente()) setEstado('error');
      });
  }, [gasto]);

  useEffect(() => {
    void cargar();
  }, [cargar]);

  const reintentar = () => {
    setEstado('cargando');
    return cargar();
  };

  // Mientras llega el fresco se muestra el de la lista: es el mismo gasto y evita un salto en blanco.
  // Cuando llega, gana el del servidor.
  const g = fresco ?? gasto;
  const origen = ETIQUETA_ORIGEN[g.origen];

  const liberar = (mensaje: string) => {
    candado.current = false;
    setBorrando(false);
    setErrorBorrar(mensaje);
  };

  const borrar = async () => {
    if (candado.current) return;
    candado.current = true;
    setBorrando(true);
    setErrorBorrar(null);
    try {
      const res = await borrarGasto(g.id);
      if (res.status === 'no_disponible') {
        liberar('Todavía no se puede borrar gastos en tu copiloto.');
        return;
      }
      // `ok` y `no_encontrado`: en los dos casos el gasto ya no está.
      onBorrado?.(g.id);
    } catch (err) {
      if (esResultadoIncierto(err)) {
        incierto.current = true;
        liberar('No pudimos confirmar si se borró. Probá de nuevo.');
        if (!vivo.current) onReleer?.();
        return;
      }
      liberar((err instanceof ApiError && err.detail) || 'No pudimos borrar el gasto.');
    }
  };

  const salir = (accion: () => void) => {
    if (incierto.current) onReleer?.();
    accion();
  };

  // Es una capa y no una ruta: sin esto «atrás» sale de toda la función.
  useSinGuardar({ sucio: false, ocupado: false, alCerrar: () => salir(onCerrar) });

  return (
    <View style={[styles.overlay, { backgroundColor: tema.color.fondo }]} testID="detalle-gasto">
      <ScrollFormulario
        testID="detalle-gasto-scroll"
        contentContainerStyle={{
          padding: tema.espacio.md,
          gap: tema.espacio.md,
          paddingBottom: 80,
          // Ver el comentario de `overlay` abajo: el inset lo pone el overlay, no el marco.
          paddingTop: tema.espacio.md + insets.top,
        }}
      >
        <Text
          style={{ color: tema.color.texto, fontSize: tema.tipo.titulo, fontWeight: '700' }}
          testID="detalle-gasto-monto"
        >
          {formatearImporte(g.monto)}
        </Text>

        {estado === 'cargando' && <ActivityIndicator testID="detalle-gasto-cargando" color={tema.color.acento} />}

        {estado === 'no_encontrado' && (
          <Text testID="detalle-gasto-no-encontrado" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.base }}>
            No encontramos ese gasto.
          </Text>
        )}

        {estado === 'no_disponible' && (
          <AvisoReintentar testID="detalle-gasto-no-disponible" texto="No pudimos cargar el detalle." onReintentar={reintentar} />
        )}

        {estado === 'error' && (
          <AvisoReintentar testID="detalle-gasto-error" texto="No pudimos cargar el detalle." onReintentar={reintentar} />
        )}

        <View style={{ gap: tema.espacio.sm }}>
          <Dato etiqueta="Categoría" valor={ETIQUETA_CATEGORIA[g.categoria]} testID="detalle-gasto-categoria" />
          {/* H-A4-6: `g.fecha` llega "YYYY-MM-DD" (sin hora) del backend — ISO crudo si se pinta tal
              cual. `Larga` (con año) porque acá SÍ importa — es el detalle, no la card. */}
          <Dato etiqueta="Fecha" valor={formatearFechaLarga(g.fecha)} testID="detalle-gasto-fecha" />
          {g.proveedor != null && (
            <Dato etiqueta="Proveedor" valor={g.proveedor} testID="detalle-gasto-proveedor" />
          )}
          {g.medioPago != null && (
            <Dato etiqueta="Cómo lo pagaste" valor={g.medioPago} testID="detalle-gasto-medio-pago" />
          )}
          {origen != null && <Dato etiqueta="Origen" valor={origen} testID="detalle-gasto-origen" />}
        </View>

        {/* Lo que dictó, textual. Es el registro de lo que dijo antes de corregir, así que un monto
            editado en la card queda contrastable contra su dictado — sin esto, la corrección humana
            deja de ser auditable. */}
        {g.descripcion != null && g.descripcion !== '' && (
          <Text
            testID="detalle-gasto-descripcion"
            style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, fontStyle: 'italic' }}
          >
            «{g.descripcion}»
          </Text>
        )}

        {/* Sólo si el OCR sugirió algo: permite ver de un vistazo si el emprendedor lo corrigió. */}
        {g.montoSugerido != null && (
          <Text
            testID="detalle-gasto-monto-sugerido"
            style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}
          >
            Del ticket leímos: {formatearImporte(g.montoSugerido)}
          </Text>
        )}

        {/* SM-E3: a qué trabajo pertenece el gasto. Después de los datos y antes de las acciones:
            no es un dato del ticket, es lo que decide si el margen de ese trabajo está completo. */}
        <BloqueTrabajo gasto={g} />

        {estado === 'ok' && confirmando && (
          <ConfirmacionBorrado
            monto={g.monto}
            borrando={borrando}
            onSi={() => { void borrar(); }}
            onNo={() => { setConfirmando(false); setErrorBorrar(null); }}
          />
        )}

        {errorBorrar != null && (
          <Text testID="detalle-gasto-borrar-error" style={{ color: tema.color.peligro, fontSize: tema.tipo.base }}>
            {errorBorrar}
          </Text>
        )}

        <FilaBotones
          testID="detalle-gasto-acciones"
          botones={[
            ...(estado === 'ok'
              ? [{ etiqueta: 'Corregir', onPress: () => salir(() => onCorregir?.(g)), deshabilitado: borrando, testID: 'detalle-gasto-corregir' }]
              : []),
            ...(estado === 'ok' && !confirmando
              ? [{ etiqueta: 'Borrar el gasto', onPress: () => setConfirmando(true), variante: 'peligro' as const, testID: 'detalle-gasto-borrar' }]
              : []),
            { etiqueta: 'Cerrar', onPress: () => salir(onCerrar), testID: 'detalle-gasto-cerrar' },
          ]}
        />
      </ScrollFormulario>
    </View>
  );
}

const styles = StyleSheet.create({
  // El `paddingTop` con `insets.top` de arriba no es cosmético: `absoluteFill` cubre la barra
  // de estado, que en una pantalla normal la respeta `MarcoGlass`. Ver `FichaCliente`.
  overlay: { ...StyleSheet.absoluteFill, zIndex: 10 },
  filaDato: { flexDirection: 'row', alignItems: 'center', gap: 8 },
});
