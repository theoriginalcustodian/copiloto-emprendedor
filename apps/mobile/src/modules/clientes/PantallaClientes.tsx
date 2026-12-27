import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
// 🔴 `RefreshControl` de RNGH, no el de `react-native`: el scroll de RNGH espera a ESE handler
// (`waitFor`). Con el de RN, `onRefresh` se disparaba a mitad del arrastre (DEVICE15 H4).
import { RefreshControl } from 'react-native-gesture-handler';

import {
  listarClientes,
  obtenerCliente,
  sufijoArchivado,
  type Cliente,
  type DatosCliente,
  type DuplicadoCliente,
} from '@copiloto/core';

import { FichaCliente } from './FichaCliente';
import { FormularioCliente } from './FormularioCliente';
import { TarjetaCliente } from './TarjetaCliente';
import { DIBUJO_CLIENTE } from './dibujoCliente';
import { IconoLupa } from '../actividad/BuscadorActividad';
import { AvisoDictado, DockFuncion, useDictadoPorFuncion } from '../voz';
import { AvisoReintentar } from '../../theme/AvisoReintentar';
import { BotonAcceso, IconoLapiz } from '../../theme/BotonAcceso';
import { CampoTexto, FilaBotones, ScrollFormulario } from '../../theme/glass/campos';
import { BloqueCifra, elevacion } from '../../theme/BloqueCifra';
import { MarcoGlass } from '../../theme/glass/MarcoGlass';
import { useTema } from '../../theme/ThemeProvider';
import { CargarMas } from '../paginas/CargarMas';
import { usePaginas } from '../paginas/usePaginas';
import { VacioFuncion } from '../../theme/VacioFuncion';

const PLACEHOLDER_DOCK = 'Un cliente nuevo, o hablá…';

/**
 * `PantallaClientes` — la cartera: listado, búsqueda y ficha, todo en UN `MarcoGlass`.
 *
 * 🔴 **La búsqueda la hace el BACKEND, no un `filter` local.** Ignora tildes y mayúsculas del lado del
 * servidor (`unaccent`), y con paginación un filtro local sólo miraría la página cargada: buscar
 * *"panaderia"* devolvería vacío mientras el cliente existe en la página 2. Una respuesta que a veces
 * acierta es peor que uno que siempre pregunta.
 *
 * 🔴 **La búsqueda espera a que el usuario deje de tipear** (350 ms). Sin eso, "panaderia" son nueve
 * peticiones, y las respuestas pueden llegar desordenadas: la de "pan" llegando después de la de
 * "panaderia" pisaría el resultado bueno con uno viejo. El `debounce` no es sólo ahorro de red — es
 * lo que evita que la lista muestre el resultado de una búsqueda que el usuario ya abandonó.
 *
 * 🔴 **El alta a mano NO es un extra del alta por voz: es el camino que funciona siempre.** Sin
 * micrófono, sin señal, y sin que el LLM entienda un apellido. Por eso no espera al hito 5.
 *
 * 🔴 **La cartera vacía OFRECE el alta, no sólo informa que no hay nada.** El día 1 no hay facturas de
 * las que derivar: un vacío que sólo informa deja la función nacida muerta — es el mecanismo exacto
 * por el que se abandonó el Sheet de presupuestos.
 *
 * ⚠️ `POST /clientes` respondía **405 medido** cuando se escribió esto (hito 3 de backend sin
 * desplegar). El formulario existe igual porque la forma la fija el contrato y las dos suposiciones
 * del wire están aisladas en `clientes.ts`; si el `POST` no está, el alta degrada con un texto
 * honesto en vez de un error. Lo que NO se puede es declarar esto cerrado sin medirlo.
 *
 * 🔴 **Tres disparadores de recarga**, como en Presupuestos y Gastos: al montar, al cambiar la
 * búsqueda, y el tirón — que es el único que cubre lo que cambió AFUERA (el backfill del backend
 * corriendo, o el copiloto dando de alta por voz).
 */

type EstadoLista = 'cargando' | 'ok' | 'error' | 'no_disponible';

/** Lo que tarda en dispararse la búsqueda desde la última tecla. */
const ESPERA_BUSQUEDA_MS = 350;

export interface PantallaClientesProps {
  /** Id que llegó desde la lista de actividad — abre su ficha al montar. */
  clienteIdInicial?: number;
}

export function PantallaClientes({ clienteIdInicial }: PantallaClientesProps = {}) {
  const tema = useTema();
  const [estado, setEstado] = useState<EstadoLista>('cargando');
  const [clientes, setClientes] = useState<Cliente[]>([]);
  const [total, setTotal] = useState(0);
  /**
   * El tamaño de la cartera **entera**, congelado mientras se busca. «En tu cartera: N clientes» es
   * el tamaño de TODA la cartera: si se recalculara con el resultado de una búsqueda, escribir tres
   * letras haría que el emprendedor "pierda" clientes de golpe.
   *
   * `agregadosEsteMes` viene del backend (BL-J6): los derivados del mes de TODA la cartera, no de la
   * página cargada — no subcuenta con cartera paginada. `null` = el backend no lo manda: sin chip.
   */
  const [carteraBase, setCarteraBase] = useState<{ total: number; agregadosEsteMes: number | null } | null>(null);
  const [busqueda, setBusqueda] = useState('');
  const [busquedaAplicada, setBusquedaAplicada] = useState('');
  const [refrescando, setRefrescando] = useState(false);
  const [ficha, setFicha] = useState<Cliente | null>(null);
  /** `null` = no hay formulario. `{edita: null}` = alta. `{edita: cliente}` = edición. */
  const [formulario, setFormulario] = useState<{ edita: Cliente | null } | null>(null);
  const [avisoDuplicado, setAvisoDuplicado] = useState<DuplicadoCliente | null>(null);
  // BL-J7/K-10 — ver el mismo comentario en `PantallaGastos.tsx`: dictado desde la fila de acciones
  // llena `nombre` (el único dato con el que este alta puede arrancar sin tipear nada).
  const [inicialesDictado, setInicialesDictado] = useState<DatosCliente | undefined>(undefined);
  const [errorMic, setErrorMic] = useState<string | null>(null);
  const dictado = useDictadoPorFuncion('cliente');
  const [verArchivados, setVerArchivados] = useState(false);
  /** A qué búsqueda y vista corresponde la última respuesta, buena o mala. */
  const [respondida, setRespondida] = useState<string | null>(null);
  /** Desde la primera respuesta buena la pantalla queda montada: cambiar lo de abajo no cierra el teclado. */
  const [huboRespuesta, setHuboRespuesta] = useState(false);
  const consulta = JSON.stringify([busquedaAplicada, verArchivados]);
  const vivo = useRef(true);
  useEffect(() => () => { vivo.current = false; }, []);

  // El debounce: sólo cuando pasan `ESPERA_BUSQUEDA_MS` sin teclas, la búsqueda se "aplica".
  useEffect(() => {
    const t = setTimeout(() => setBusquedaAplicada(busqueda), ESPERA_BUSQUEDA_MS);
    return () => clearTimeout(t);
  }, [busqueda]);

  // La primera página y las siguientes piden lo mismo.
  const filtro = {
    ...(busquedaAplicada !== '' ? { q: busquedaAplicada } : {}),
    ...(verArchivados ? { archivados: true } : {}),
  };
  const { cortar, empezar, cargarMas, hayMas, cargando, error } = usePaginas<Cliente>({
    pedir: async (cursor) => {
      const res = await listarClientes({ ...filtro, cursor });
      return res.status === 'ok' ? { status: 'ok', filas: res.clientes, cursor: res.cursor } : res;
    },
    alSumar: (filas) => setClientes((prev) => [...prev, ...filas]),
    alCursorRoto: () => void cargar(true),
  });

  const cargar = useCallback(
    (silencioso = false): Promise<void> => {
      if (!silencioso) setEstado('cargando');
      const vigente = cortar();
      return listarClientes({
        ...(busquedaAplicada !== '' ? { q: busquedaAplicada } : {}),
        ...(verArchivados ? { archivados: true } : {}),
      })
        .then((res) => {
          if (!vivo.current || !vigente()) return;
          setRespondida(consulta);
          if (res.status === 'no_disponible') {
            setEstado('no_disponible');
            setClientes([]);
            return;
          }
          setClientes(res.clientes);
          setTotal(res.total);
          empezar(res.cursor);
          setEstado('ok');
          setHuboRespuesta(true);
          if (busquedaAplicada === '' && !verArchivados) {
            setCarteraBase({
              total: res.total,
              agregadosEsteMes: res.agregadosEsteMes,
            });
          }
        })
        .catch(() => {
          if (!vivo.current || !vigente()) return;
          setRespondida(consulta);
          setEstado('error');
        });
    },
    [busquedaAplicada, verArchivados, consulta, cortar, empezar],
  );

  // La ficha avisa cambios cuando quizás ya se cambió de vista: hay que releer la de AHORA.
  const cargarActual = useRef(cargar);
  useEffect(() => {
    cargarActual.current = cargar;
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
    if (clienteIdInicial == null) return;
    let cancelado = false;
    void obtenerCliente(clienteIdInicial).then((res) => {
      if (cancelado || !vivo.current) return;
      if (res.status === 'ok') setFicha(res.ficha.cliente);
    }).catch(() => undefined);
    return () => { cancelado = true; };
  }, [clienteIdInicial]);

  async function tirarParaRefrescar() {
    setRefrescando(true);
    await cargar(true);
    if (vivo.current) setRefrescando(false);
  }

  /**
   * Después de guardar, la cartera tiene que MOSTRARLO. Un listado que sólo carga al montar muestra
   * dato viejo idéntico al fresco: el cliente recién creado no aparecería y el emprendedor lo daría
   * de alta otra vez. Se recarga en silencio (sin el spinner de pantalla completa) porque la lista
   * que ya está en pantalla sigue siendo válida mientras llega la nueva.
   */
  function alGuardar(cliente: Cliente) {
    setFormulario(null);
    setInicialesDictado(undefined);
    setAvisoDuplicado(null);
    void cargar(true);
    // Se abre la ficha del que se acaba de tocar: cierra el bucle "¿se guardó?" con el dato, no con
    // un cartel de éxito que hay que creer.
    setFicha(cliente);
  }

  function abrirFormularioEnBlanco() {
    setAvisoDuplicado(null);
    setInicialesDictado(undefined);
    setFormulario({ edita: null });
  }

  // Ver `alDictarGasto` en `PantallaGastos.tsx`: los datos del cliente que el motor entendió si hay,
  // texto crudo en `nombre` (el comportamiento de antes) si el camino está apagado o falló.
  async function alDictarCliente(texto: string) {
    setErrorMic(null);
    const propuesta = await dictado.dictar(texto);
    if (!vivo.current) return;
    setAvisoDuplicado(null);
    setInicialesDictado(propuesta !== null ? propuesta : { nombre: texto });
    setFormulario({ edita: null });
  }

  /**
   * Ese cliente ya existe (§3.4). **No es un error**: se avisa y se ofrece abrir al dueño, cuya ficha
   * viene entera en el `409`. Si no vino nada reconocible, el aviso se da igual — sin el botón:
   * inventar un id llevaría a la ficha equivocada, que es peor que un atajo de menos.
   */
  function alDuplicado(duplicado: DuplicadoCliente) {
    setFormulario(null);
    setAvisoDuplicado(duplicado);
  }

  /**
   * 🔴 **Se nombra al dueño, y por eso el motivo importa.** Decir *"ese documento ya es de X"* a quien
   * **no tipeó ningún documento** —el choque por nombre repetido, que el contrato §7 no listaba— es
   * explicar mal algo que sí pasó: el emprendedor busca un documento que no puso y concluye que la
   * app se equivocó. Sin nombre se cae a lo genérico, que es feo y cierto.
   */
  function textoDuplicado(d: DuplicadoCliente): string {
    const nombre = d.dueno?.nombre;
    const quien = nombre != null && nombre !== '' ? `${nombre}${sufijoArchivado(d.dueno)}` : '';
    if (d.por === 'nombre') {
      return quien !== ''
        ? `Ya tenés un cliente con ese nombre: ${quien}.`
        : 'Ya tenés un cliente con ese nombre.';
    }
    if (d.por === 'documento') {
      return quien !== ''
        ? `Ese documento ya es de ${quien}.`
        : 'Ese documento ya es de un cliente que tenés en la cartera.';
    }
    return quien !== ''
      ? `Ese cliente ya está en tu cartera: ${quien}.`
      : 'Ese cliente ya está en tu cartera.';
  }

  async function abrirDueno(id: number) {
    // El aviso se saca recién con respuesta: sin red queda ahí, con su botón para volver a tocar.
    let res;
    try {
      res = await obtenerCliente(id);
    } catch {
      return;
    }
    setAvisoDuplicado(null);
    if (res.status === 'ok' && vivo.current) setFicha(res.ficha.cliente);
  }

  const hayClientes = clientes.length > 0;
  const buscando = busquedaAplicada !== '';
  // Se calcula al pintar: ningún dibujo muestra la lista vieja bajo la búsqueda nueva.
  const cargandoLista = estado === 'cargando' || respondida !== consulta;
  const listaVisible = !cargandoLista && estado === 'ok';
  // Lo que ocupa el lugar de la lista; antes de la primera respuesta buena, la pantalla entera.
  const avisoLista = cargandoLista ? (
    <ActivityIndicator testID="clientes-cargando" color={tema.color.acento} />
  ) : estado === 'error' ? (
    <AvisoReintentar testID="clientes-error" texto="No pudimos cargar tus clientes." onReintentar={() => cargar()} />
  ) : estado === 'no_disponible' ? (
    <AvisoReintentar testID="clientes-no-disponible" texto="No pudimos cargar tus clientes." onReintentar={() => cargar()} />
  ) : null;

  return (
    <MarcoGlass titulo="Clientes" icono="clientes" sinIcono testID="pantalla-clientes">
      {!huboRespuesta && avisoLista != null && <View style={styles.centro}>{avisoLista}</View>}

      {huboRespuesta && (
        <ScrollFormulario
          testID="clientes-lista"
          contenidoVisible={formulario != null ? 'formulario' : verArchivados ? 'archivados' : 'listado'}
          contentContainerStyle={{ padding: tema.espacio.md, gap: 24, paddingBottom: 120 }}
          refreshControl={
            <RefreshControl
              refreshing={refrescando}
              onRefresh={() => void tirarParaRefrescar()}
              tintColor={tema.color.acento}
              colors={[tema.color.acento]}
              testID="clientes-refresh"
            />
          }
        >
          {/* El formulario REEMPLAZA a la lista mientras está abierto: compartir el scroll con veinte
              cards deja los campos lejos del teclado, que acá se dibuja encima y no empuja nada. */}
          {/* Dictado por chat: «esperando» y, si cayó al texto crudo, el porqué (ver `PantallaGastos.tsx`). */}
          <AvisoDictado
            testID="clientes-dictado"
            ocupado={dictado.ocupado}
            aviso={formulario != null && inicialesDictado !== undefined ? dictado.aviso : null}
          />

          {formulario != null ? (
            <FormularioCliente
              edita={formulario.edita}
              iniciales={inicialesDictado}
              onGuardado={alGuardar}
              onDuplicado={alDuplicado}
              onAbrirCliente={(c) => { setFormulario(null); setFicha(c); }}
              onCancelar={() => { setFormulario(null); setInicialesDictado(undefined); }}
            />
          ) : (
            <>
              {/* El bloque de esta pantalla: acá la cifra NO es plata, es el TAMAÑO de la cartera.
                  Y el chip no es decoración — el mapa de pantallas lo marca esencial: «si el usuario
                  no sabe que la cartera se arma sola, ver nombres que no cargó se lee como error». */}
              {!verArchivados && (
              <BloqueCifra
                testID="clientes-resumen"
                rotulo="En tu cartera"
                cifra={`${carteraBase?.total ?? total} ${(carteraBase?.total ?? total) === 1 ? 'cliente' : 'clientes'}`}
                chip={
                  carteraBase?.agregadosEsteMes == null
                    ? undefined
                    : carteraBase.agregadosEsteMes === 1
                      ? '1 se agregó solo este mes'
                      : `${carteraBase.agregadosEsteMes} se agregaron solos este mes`
                }
              />
              )}

              {/* BL-J7/K-10 — ver el mismo comentario en `PantallaGastos.tsx`: dictar acá abre el
                  alta con `nombre` prellenado (K-10, `/transcribir`, sin sesión de chat). */}
              {/* Mismo criterio que Gastos (Martin 14/11, ver `BotonAcceso`). */}
              {!verArchivados && (
              <View testID="clientes-acciones">
                <BotonAcceso
                  testID="clientes-nuevo"
                  onPress={abrirFormularioEnBlanco}
                  icono={<IconoLapiz color={tema.color.acentoTinta} />}
                  etiqueta="Nuevo cliente"
                />
              </View>
              )}

              {errorMic != null && (
                <Text testID="clientes-mic-error" style={{ color: tema.color.peligro, fontSize: tema.tipo.chico }}>
                  {errorMic}
                </Text>
              )}

              {avisoDuplicado != null && (
                <View style={{ gap: tema.espacio.sm }} testID="clientes-duplicado">
                  {/* 🔴 En tenue, no en rojo: "ya lo tenés" es un resultado útil, no un fallo. */}
                  <Text
                    testID="clientes-duplicado-texto"
                    style={{ color: tema.color.textoTenue, fontSize: tema.tipo.base }}
                  >
                    {textoDuplicado(avisoDuplicado)}
                  </Text>
                  {avisoDuplicado.dueno != null && (
                    <FilaBotones
                      testID="clientes-duplicado-acciones"
                      compacto
                      botones={[
                        {
                          etiqueta: 'Abrir ese cliente',
                          onPress: () => void abrirDueno((avisoDuplicado.dueno as Cliente).id),
                          testID: 'clientes-duplicado-abrir',
                        },
                      ]}
                    />
                  )}
                </View>
              )}

              {/* El buscador se va sólo con la cartera vacía de verdad. Si no hay resultados porque se está
                  buscando, se queda: sin el campo no habría cómo borrar lo escrito. */}
              {(hayClientes || busqueda !== '' || buscando || cargandoLista) && (
                <CampoTexto
                  etiqueta="Buscar"
                  etiquetaOculta
                  accesorioDerecha={<IconoLupa color={tema.color.textoTenue} />}
                  valor={busqueda}
                  onChange={setBusqueda}
                  placeholder="Buscar un cliente"
                  autoCapitalize="none"
                  testID="clientes-buscar"
                />
              )}

              <FilaBotones
                testID="clientes-archivados-fila"
                compacto
                botones={[
                  {
                    etiqueta: verArchivados ? 'Ver tu cartera' : 'Ver archivados',
                    onPress: () => {
                      setAvisoDuplicado(null);
                      setVerArchivados((v) => !v);
                    },
                    testID: 'clientes-ver-archivados',
                  },
                ]}
              />

              {/* Cargando y los avisos van en el lugar de la lista: el campo de arriba no se desmonta. */}
              {avisoLista != null && <View style={styles.enLista}>{avisoLista}</View>}

              {listaVisible && (
                <>
                  {!hayClientes && buscando && (
                    <Text testID="clientes-vacio" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.base }}>
                      No encontramos ningún cliente con ese nombre.
                    </Text>
                  )}
                  {!hayClientes && !buscando && verArchivados && (
                    <Text testID="clientes-vacio" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.base }}>
                      No tenés clientes archivados.
                    </Text>
                  )}
                  {!hayClientes && !buscando && !verArchivados && (
                    <VacioFuncion
                      testID="clientes-vacio"
                      dibujo={DIBUJO_CLIENTE}
                      titulo="Todavía no hay clientes"
                      cuerpo="Tu cartera se arma sola con lo que factures y presupuestes. Mientras tanto, cargá el primero a mano."
                    />
                  )}

                  {hayClientes && (
                    <View
                      testID="clientes-tarjeta"
                      style={[styles.tarjeta, elevacion(tema.color.sombra), { backgroundColor: tema.color.superficie }]}
                    >
                      {clientes.map((c, i) => (
                        <TarjetaCliente key={c.id} cliente={c} onPress={setFicha} conDivisor={i > 0} />
                      ))}
                    </View>
                  )}

                  <CargarMas
                    hayMas={hayMas}
                    cargando={cargando}
                    error={error}
                    onCargarMas={() => void cargarMas()}
                    testID="clientes-cargar-mas"
                  />
                </>
              )}
            </>
          )}

          {formulario == null && listaVisible && hayClientes && total > clientes.length && (
            <Text testID="clientes-total" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
              Mostrando {clientes.length} de {total} clientes.
            </Text>
          )}
        </ScrollFormulario>
      )}

      {/* SM-J1: el dock de SM-I2 al pie, fuera del scroll. Escribir o dictar abren el formulario prellenado; nada se envía solo. */}
      {huboRespuesta && formulario === null && (
        <DockFuncion
          contexto="cliente"
          placeholder={PLACEHOLDER_DOCK}
          onTexto={(t) => void alDictarCliente(t)}
          onError={setErrorMic}
          disabled={dictado.ocupado}
        />
      )}

      {/* Fuera del scroll — ver el docstring de `FichaCliente`. */}
      {ficha != null && formulario == null && (
        <FichaCliente
          cliente={ficha}
          onCerrar={() => setFicha(null)}
          onEditar={(c) => { setFicha(null); setFormulario({ edita: c }); }}
          onCambio={() => void cargarActual.current(true)}
        />
      )}
    </MarcoGlass>
  );
}

const styles = StyleSheet.create({
  centro: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  enLista: { alignItems: 'center', padding: 24 },
  tarjeta: { borderRadius: 22, paddingHorizontal: 16 },
});
