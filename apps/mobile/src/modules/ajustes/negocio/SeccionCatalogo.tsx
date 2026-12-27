/**
 * `SeccionCatalogo` — **lo que vendo**, con su precio de referencia. Ajustes → Mi negocio.
 *
 * Contrato: `contrato_planificacion-a-todos_los-dos-huecos-y-el-catalogo` §2.3/§3. Es la lista desde
 * la que se arman los presupuestos sin volver a tipear el mismo trabajo cada vez.
 *
 * 🔴 **No reemplaza a «qué vendés» de arriba, y no es un descuido tener las dos.** Aquél es la
 * descripción del negocio que lee el copiloto para conversar (*«arreglo bicicletas en Villa Crespo»*);
 * esto es una lista de ítems con precio. Fundirlos obligaría a que un texto libre sirviera de
 * catálogo, y el día que se quiera sugerir un precio habría que adivinarlo de una oración.
 *
 * 🔴 **Pide los desactivados explícitamente** (`incluirInactivos: true`). El backend los filtra por
 * defecto, y ésta es la ÚNICA pantalla desde donde se puede volver a ofrecer uno: si no los pidiera,
 * un concepto retirado quedaría irrecuperable sin que nadie notara nada — porque ver sólo los activos
 * es exactamente lo que uno espera ver.
 *
 * 🔴 **Quitar es DESACTIVAR, y el copy lo dice.** Borrar de verdad dejaría los presupuestos viejos
 * apuntando a la nada. Por eso el botón dice «Ya no lo ofrezco» y no «Borrar»: prometer un borrado que
 * no ocurre es peor que no ofrecerlo.
 *
 * 🔴 **El precio es de REFERENCIA y no toca lo ya emitido.** Se dice en pantalla porque es la primera
 * duda de cualquiera que edite un precio — y la respuesta silenciosa («¿me acaba de cambiar los
 * presupuestos que mandé?») es la que hace que no se anime a tocarlo.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import {
  crearConcepto,
  decimalParaEditar,
  desactivarConcepto,
  editarConcepto,
  esDecimal,
  formatearImporte,
  listarConceptos,
  normalizarDecimal,
  type Concepto,
  textoDeFalloAlGuardar,
} from '@copiloto/core';

import { useSalidaCuidada, useSinGuardar } from '../../../navegacion/useSinGuardar';
import { CampoTexto, FilaBotones } from '../../../theme/glass/campos';
import { AvisoReintentar } from '../../../theme/AvisoReintentar';
import { PRESS_FADE, pressableStyle } from '../../../theme/glass/presion';
import { FilaGrupo, GrupoFilas } from '../GrupoFilas';
import { useTema } from '../../../theme/ThemeProvider';

type EstadoCarga = 'cargando' | 'ok' | 'no_disponible';

export interface SeccionCatalogoProps {
  testID?: string;
}

export function SeccionCatalogo({ testID = 'catalogo' }: SeccionCatalogoProps) {
  const tema = useTema();
  const salir = useSalidaCuidada();
  const [carga, setCarga] = useState<EstadoCarga>('cargando');
  const [conceptos, setConceptos] = useState<readonly Concepto[]>([]);
  const [nombre, setNombre] = useState('');
  const [precio, setPrecio] = useState('');
  /** `null` = el formulario está en modo alta. Un id = se está editando ese concepto. */
  const [editando, setEditando] = useState<number | null>(null);
  const [guardando, setGuardando] = useState(false);
  /** Lo que salió a guardarse y todavía no contestó. */
  const [enviado, setEnviado] = useState<{ editando: number | null; nombre: string; precio: string } | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const vivo = useRef(true);
  /** Lo que hay ahora en el formulario, para compararlo con lo que se mandó cuando llegue la respuesta. */
  const enPantalla = useRef({ editando, nombre, precio });
  enPantalla.current = { editando, nombre, precio };
  const cambioDesde = (envio: { editando: number | null; nombre: string; precio: string }) =>
    enPantalla.current.editando !== envio.editando ||
    enPantalla.current.nombre !== envio.nombre ||
    enPantalla.current.precio !== envio.precio;

  const cargar = useCallback(async () => {
    try {
      const res = await listarConceptos({ incluirInactivos: true });
      if (!vivo.current) return;
      if (res.status === 'ok') {
        setConceptos(res.conceptos);
        setCarga('ok');
        return;
      }
      setCarga('no_disponible');
    } catch {
      if (vivo.current) setCarga('no_disponible');
    }
  }, []);

  useEffect(() => {
    vivo.current = true;
    void cargar();
    return () => {
      vivo.current = false;
    };
  }, [cargar]);

  function limpiar() {
    setNombre('');
    setPrecio('');
    setEditando(null);
    setAviso(null);
  }

  const original = conceptos.find((c) => c.id === editando);
  useSinGuardar({
    // Sin la lista no hay formulario a la vista: no se pregunta por algo que no se ve.
    activo: carga !== 'no_disponible' && (editando != null || nombre !== '' || precio !== ''),
    sucio: nombre !== (original?.nombre ?? '') || precio !== decimalParaEditar(original?.precioReferencia ?? ''),
    // Lo escrito después de enviar no está viajando: salir lo perdería, así que se pregunta.
    ocupado: enviado != null && !cambioDesde(enviado),
    alCerrar: limpiar,
  });

  /**
   * El precio va **tal cual lo tipeó**, sin `Number()` ni redondeo.
   *
   * Vacío = `null` explícito en la edición ("sacale el precio") y ausente en el alta ("no le puse").
   * Son cosas distintas y por eso no se colapsan: mandar `null` al crear diría que decidió no tener
   * precio, cuando simplemente no lo escribió.
   */
  function precioParaGuardar(): string | null | undefined {
    const t = normalizarDecimal(precio);
    if (t !== '') return t;
    return editando != null ? null : undefined;
  }

  async function guardar() {
    if (guardando) return;
    const limpio = nombre.trim();
    // La ÚNICA validación, y es la misma que el backend: sin nombre no hay concepto. Exigir precio
    // sería pedir más que el otro lado y trabar el caso común.
    if (limpio === '') {
      setAviso('Poné un nombre para poder guardarlo.');
      return;
    }
    if (normalizarDecimal(precio) !== '' && !esDecimal(precio)) {
      setAviso('Revisá el precio: escribilo como 1.500,50.');
      return;
    }
    const envio = { editando, nombre, precio };
    setEnviado(envio);
    setGuardando(true);
    setAviso(null);
    try {
      const p = precioParaGuardar();
      const res =
        editando != null
          ? await editarConcepto(editando, { nombre: limpio, ...(p !== undefined ? { precioReferencia: p } : {}) })
          : await crearConcepto({ nombre: limpio, ...(p !== undefined ? { precioReferencia: p } : {}) });
      if (!vivo.current) return;
      if (res.status === 'ok') {
        if (!cambioDesde(envio)) limpiar();
        await cargar();
        return;
      }
      if (res.status === 'duplicado') {
        // No es un error en rojo: ese concepto YA lo tiene. Se nombra para que no busque a ciegas.
        const ya = res.existente;
        setAviso(
          ya != null && ya.nombre !== ''
            ? `Ya tenés «${ya.nombre}» en tu lista${ya.activo ? '.' : ', aunque está guardado como que ya no lo ofrecés.'}`
            : 'Ya tenés un concepto con ese nombre.',
        );
        return;
      }
      setAviso('No pudimos guardarlo. Probá de nuevo.');
    } catch (err) {
      // El backend explica el 400 mejor de lo que podríamos acá (nombre vacío, precio inválido).
      if (vivo.current) setAviso(textoDeFalloAlGuardar(err));
    } finally {
      if (vivo.current) {
        setEnviado(null);
        setGuardando(false);
      }
    }
  }

  async function alternarActivo(c: Concepto) {
    if (guardando) return;
    setGuardando(true);
    setAviso(null);
    try {
      const res = c.activo ? await desactivarConcepto(c.id) : await editarConcepto(c.id, { activo: true });
      if (!vivo.current) return;
      // 🔴 Se relee siempre, incluso con respuesta `ok`: el `DELETE` puede no devolver el concepto, y
      // pintar «desactivado» sin verlo sería mostrar un efecto que nadie confirmó.
      if (res.status === 'ok') await cargar();
      else setAviso('No pudimos cambiarlo. Probá de nuevo.');
    } catch {
      if (vivo.current) setAviso('No pudimos cambiarlo. Probá de nuevo.');
    } finally {
      if (vivo.current) setGuardando(false);
    }
  }

  function editar(c: Concepto) {
    setEditando(c.id);
    setNombre(c.nombre);
    setPrecio(decimalParaEditar(c.precioReferencia ?? ''));
    setAviso(null);
  }

  function escribir(poner: (v: string) => void) {
    return (v: string) => {
      poner(v);
      setAviso(null);
    };
  }

  const formulario = (
    <View style={styles.formulario}>
      <CampoTexto
        etiqueta={editando != null ? 'Editando' : 'Agregar un trabajo'}
        valor={nombre}
        onChange={escribir(setNombre)}
        placeholder="ej.: Corte de pelo"
        testID={`${testID}-nombre`}
      />
      <CampoTexto
        etiqueta="Precio de referencia (opcional)"
        valor={precio}
        onChange={escribir(setPrecio)}
        placeholder="ej.: 8000"
        keyboardType="decimal-pad"
        testID={`${testID}-precio`}
      />
      <FilaBotones
        testID={`${testID}-botones`}
        botones={[
          {
            etiqueta: guardando ? 'Guardando…' : editando != null ? 'Guardar cambios' : 'Agregar',
            onPress: () => void guardar(),
            variante: 'primario',
            deshabilitado: guardando,
            testID: `${testID}-guardar`,
          },
          ...(editando != null
            ? [
                {
                  etiqueta: 'Cancelar',
                  onPress: limpiar,
                  variante: 'secundario' as const,
                  testID: `${testID}-cancelar`,
                },
              ]
            : []),
        ]}
      />
      {aviso != null && (
        <Text testID={`${testID}-aviso`} style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
          {aviso}
        </Text>
      )}
    </View>
  );

  return (
    <View testID={testID} style={styles.seccion}>
      <Text style={{ color: tema.color.texto, fontFamily: tema.fuente.display, fontSize: tema.tipo.grande }}>
        Lo que vendo
      </Text>
      <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
        Tu lista de trabajos con su precio de referencia, para armar presupuestos sin escribir lo mismo
        cada vez. Cambiar un precio acá no cambia los presupuestos que ya mandaste.
      </Text>

      {carga === 'cargando' && <ActivityIndicator testID={`${testID}-cargando`} color={tema.color.acento} />}

      {carga === 'no_disponible' && (
        <AvisoReintentar
          testID={`${testID}-no-disponible`}
          texto="No pudimos cargar tu lista de trabajos."
          onReintentar={cargar}
        />
      )}

      {carga === 'ok' && conceptos.length === 0 && (
        <Text testID={`${testID}-vacio`} style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
          Todavía no cargaste ninguno. Agregá el primero acá abajo.
        </Text>
      )}

      {carga === 'ok' && conceptos.length > 0 && (
        <GrupoFilas>
          {conceptos.map((c, i) => (
          <FilaGrupo key={c.id} primera={i === 0} testID={`${testID}-fila-${c.id}`}>
            {c.id === editando ? formulario : (
            <>
            <Pressable
              testID={`${testID}-editar-${c.id}`}
              onPress={() => salir(() => editar(c))}
              // Guardando, cambiar de fila perdería lo escrito si el guardado falla.
              disabled={guardando}
              accessibilityRole="button"
              accessibilityLabel={`Editar ${c.nombre}`}
              style={pressableStyle(styles.textos)}
            >
              <Text
                style={{
                  color: c.activo ? tema.color.texto : tema.color.textoTenue,
                  fontFamily: tema.fuente.uiMedium,
                  fontSize: tema.tipo.base,
                }}
              >
                {c.nombre}
              </Text>
              <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
                {/* Sin precio no se escribe «$0»: no ponerle precio es una decisión, no un cero. */}
                {c.precioReferencia != null ? formatearImporte(c.precioReferencia) : 'Sin precio de referencia'}
                {c.activo ? '' : ' · ya no lo ofrecés'}
              </Text>
            </Pressable>
            <Pressable
              testID={`${testID}-alternar-${c.id}`}
              onPress={() => void alternarActivo(c)}
              disabled={guardando}
              hitSlop={10}
              style={pressableStyle(undefined, PRESS_FADE)}
            >
              <Text style={{ color: tema.color.acentoTinta, fontFamily: tema.fuente.uiSemibold, fontSize: tema.tipo.chico }}>
                {c.activo ? 'Ya no lo ofrezco' : 'Volver a ofrecerlo'}
              </Text>
            </Pressable>
            </>
            )}
          </FilaGrupo>
          ))}
        </GrupoFilas>
      )}

      {/* El alta va al final; editando, el formulario está en la fila tocada. */}
      {carga !== 'no_disponible' && original == null && formulario}
    </View>
  );
}

const styles = StyleSheet.create({
  seccion: { gap: 10 },
  textos: { flex: 1, gap: 2 },
  formulario: { flex: 1, gap: 10 },
});
