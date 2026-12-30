/**
 * Pantalla principal del copiloto — el shell real: `PanelDeslizable` con el escritorio de 6 funciones
 * detrás (Capa 0) y la conversación adelante (Capa 1). Reemplaza el viejo `index.tsx` de exploración
 * del arranque del sprint mobile-first.
 *
 * `ChatView` (el chat real, `src/modules/chat`) está cableado en la Capa 1 del panel desde F5.
 *
 * 🔴 **Cómo abren las 6 funciones, y por qué cambió (2026-07-21).** Hasta acá esta pantalla montaba
 * `CapaFuncion` — una capa `Animated.View` `absoluteFill` como sibling DENTRO de esta misma pantalla,
 * sin `router.push`. Era una invención propia de este repo, no algo que documed tuviera: la app
 * canónica abre cada función como **ruta** de expo-router con `presentation: 'transparentModal'`, y
 * cada pantalla trae su propio `MarcoGlass`. En device, `CapaFuncion` se comía los toques — ningún
 * tile respondía, Apps no se podía abrir, el botón de grabación no reaccionaba, y el panel se
 * replegaba una vez y dejaba de responder (`coordinacion/2026-07-20_handoff_fixes-gestos-glass-mobile.
 * md`). La causa: una capa absoluta montada por encima de todo el árbol, capturando los eventos que
 * documed reparte entre rutas apiladas del stack de navegación.
 *
 * La corrección es clonar el mecanismo real: `alFuncion` ya no guarda estado local ni monta una capa
 * — navega. `CapaFuncion.tsx` se borró (junto con su test); el chrome de cada función (vidrio, handle,
 * título, "Volver") ahora lo aporta `MarcoGlass`, uno por pantalla, igual que `PantallaAjustes` y
 * `PantallaRecientes` ya lo hacían antes de esta convergencia.
 */
import { useFocusEffect } from 'expo-router';
import { useInicialCuenta } from '../modules/midia/useInicialCuenta';
import { useSharedValue } from 'react-native-reanimated';
import { useCallback, useRef, useState } from 'react';
import { BackHandler, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { listarActividad, type ActividadItem, type ArchivoSubida, type AvisoAlChat, type CierreAviso } from '@copiloto/core';

import { destinoDe } from '../modules/actividad/destinoActividad';
import { ChatView } from '../modules/chat';
import { ALTO_COMPOSER_REPOSO } from '../modules/chat/Composer';
import { DockEntrada } from '../modules/chat/DockEntrada';
import { useCapturaFoto } from '../modules/chat/useCapturaFoto';
import { hayCapturaEnCurso } from '../navegacion/capturaEnCurso';
import { despacharTextoAlChat } from '../navegacion/despachoAlChat';
import { EscritorioFunciones, type FuncionKey } from '../modules/escritorio/EscritorioFunciones';
import { hrefDeRuta } from '../modules/midia/destinoTarjeta';
import { PantallaMiDia } from '../modules/midia/PantallaMiDia';
import { tomarAvisoParaElChat } from '../navegacion/avisoParaElChat';
import { empujarUnaVez, reabrirNavegacion } from '../navegacion/empujarUnaVez';
import { AIRE_PESTANA, ALTO_HANDLE, ALTO_ZONA_ARRASTRE, espacioSuperior, PanelDeslizable } from './PanelDeslizable';
import { TutorialPrimerIngreso } from './TutorialPrimerIngreso';
import { tomarTutorialPendiente } from './tutorialPendiente';
import { PanelFunciones } from './PanelFunciones';

/**
 * A qué ruta navega cada tile del escritorio — 1:1 con los archivos de `app/` (`apps.tsx`,
 * `ajustes.tsx`, etc.). `Record<FuncionKey, string>` y no un `switch`/lookup suelto a propósito: si
 * mañana entra una `FuncionKey` nueva sin su ruta, esto no compila — mismo criterio que tenía
 * `CONTENIDO_POR_FUNCION` antes de esta convergencia.
 */
const RUTA_POR_FUNCION: Record<FuncionKey, string> = {
  facturacion: '/facturacion',
  ingresos: '/ingresos',
  gastos: '/gastos',
  presupuestos: '/presupuestos',
  clientes: '/clientes',
  inteligencia: '/inteligencia',
};

/** Margen de coma flotante: hasta acá una capa cuenta como en reposo (cerrada o abajo). */
const EN_REPOSO = 0.01;

export function PantallaPrincipal() {
  // 🔴 El escritorio es la pantalla LANZADORA: cada vez que recupera el foco —al arrancar y al volver
  // de cualquier glass— reabre la puerta de navegación. Es la mitad que hace cumplir "un solo glass
  // hasta volver": al abrir uno, `empujarUnaVez` cierra la puerta; sólo este efecto la reabre. Clon
  // de `documed-front/apps/mobile/app/(tabs)/index.tsx`. Ver `empujarUnaVez.ts`.
  const [actividad, setActividad] = useState<readonly ActividadItem[]>([]);
  const [cargandoActividad, setCargandoActividad] = useState(true);
  const [falloActividad, setFalloActividad] = useState(false);
  const vivo = useRef(true);

  /**
   * 🔴 **La actividad se re-pide al RECUPERAR EL FOCO, no sólo al montar.** El escritorio es la
   * pantalla a la que se vuelve después de CADA operación: el emprendedor carga un gasto, cierra el
   * glass, y lo primero que ve es esta lista. Si sólo cargara al montar mostraría el estado de
   * **antes** de lo que acaba de hacer — y el dato viejo se ve **idéntico** al fresco, así que no
   * tiene forma de notar que le falta su propia operación. Es la lección de "Mis comprobantes", donde
   * el operador vio hasta la factura N° 15 mientras la 18 ya existía.
   *
   * No hay tirón para refrescar acá y no es un olvido: esto es la **capa de fondo de un panel
   * gestual**, no un scroll con `RefreshControl` — un gesto vertical propio competiría con el panel.
   * El foco cubre el caso real; lo que cambia desde otro dispositivo se ve al volver.
   *
   * Tampoco hay polling: gastaría batería para un caso que el foco ya cubre casi siempre.
   */
  const pedidoActividad = useRef(0);
  const cargarActividad = useCallback(() => {
    const pedido = ++pedidoActividad.current;
    const vigente = () => pedido === pedidoActividad.current && vivo.current;
    return listarActividad({ limit: 20 })
      .then((res) => {
        if (!vigente()) return;
        // Sin lista, se avisa que no se pudo cargar. **Nunca un fallback con datos inventados**:
        // convertiría cada caída del backend en una mentira silenciosa.
        if (res.status === 'ok') setActividad(res.items);
        setFalloActividad(res.status !== 'ok');
        setCargandoActividad(false);
      })
      .catch(() => {
        if (!vigente()) return;
        setFalloActividad(true);
        setCargandoActividad(false);
      });
  }, []);

  useFocusEffect(
    useCallback(() => {
      reabrirNavegacion();
      void cargarActividad();
      return () => {
        pedidoActividad.current += 1;
      };
    }, [cargarActividad])
  );

  // 🔴 `empujarUnaVez` y NO `router.push` directo. Verificado en device el 2026-07-21: dos toques
  // rápidos sobre un tile abren DOS glass apilados de la misma función, y un solo "Volver" cierra
  // uno — el segundo queda arriba, transparente, dejando ver el escritorio detrás mientras se traga
  // todos los toques. Se percibe exactamente como lo reportó el operador: *"cuando ingreso a apps y
  // luego salgo, al volver a la pantalla principal se queda bloqueada y no responde"*. La causa no
  // es el tile ni el gesto del panel (el instrumento mostró el `onBegin` llegando con `recorrido`
  // bien medido): es que la navegación no tenía invariante de "uno a la vez".
  const alFuncion = (key: FuncionKey) => empujarUnaVez(RUTA_POR_FUNCION[key]);

  // SM-N16 + SM-N28: el avatar vive SÓLO en el escritorio de funciones (Mi día ya no lo pinta). El camino
  // a cerrar sesión pasa por acá: un operador quedó sin salida cuando el acceso vivía sólo en Mi día, y
  // quitarlo del escritorio repetiría ese incidente. No restaurar el de Mi día: es decisión del operador.
  const alAjustes = () => empujarUnaVez('/ajustes');
  const inicialCuenta = useInicialCuenta();

  /**
   * Tocar una operación de la lista la abre **en su función**, con su id.
   *
   * 🔴 `empujarUnaVez` y no `router.push`: dos toques rápidos apilarían dos glass de la misma
   * pantalla, y un solo "Volver" cerraría uno — el segundo queda arriba, transparente, tragándose los
   * toques. Ya se cazó en device.
   *
   * `destinoDe` devuelve `null` para los tipos sin destino, pero acá igual no llega: la fila no es
   * tocable en ese caso. La guarda está por si el mapeo y el pintado se desincronizan.
   */
  function alAbrirActividad(item: ActividadItem) {
    const destino = destinoDe(item);
    if (destino == null) return;
    empujarUnaVez({ pathname: destino.pathname, params: destino.params });
  }

  const [senalSubir, setSenalSubir] = useState(0);
  /**
   * 🔴 **Regla A del operador (2026-10-12): al bajar el chat, el escritorio se cierra.** El reposo es
   * único —siempre Mi día—. DEVICE15 H1 lo midió incumplido: con el escritorio abierto, subir el chat y
   * volver a bajarlo lo dejaba abierto. El escritorio no tenía canal para cerrarse desde afuera; este
   * contador es ese canal (mismo patrón que `senalSubir`), y lo dispara `PanelDeslizable.alBajar` en el
   * instante en que la conversación empieza a bajar, para que se cierren en paralelo.
   */
  const [senalCerrar, setSenalCerrar] = useState(0);
  // Tutorial del primer ingreso (Martin 13/11): se toma del buzón UNA vez, al montar. Es una capa encima de
  // esta pantalla: no mueve ni toca las capas reales (muestra la conversación y las funciones con hojas de
  // demostración propias).
  const [tutorial, setTutorial] = useState(() => tomarTutorialPendiente());
  // Cuánto hay desplegado de cada capa (0 en reposo, 1 entera). Las publican los paneles; «atrás» las lee al tocar.
  // `progresoFunciones` además lleva el gesto del escritorio a la tira del chat.
  const progresoFunciones = useSharedValue(0);
  const progresoChat = useSharedValue(0);
  // Cada «atrás» con el tutorial a la vista: vuelve un paso.
  const [senalAtras, setSenalAtras] = useState(0);
  // El punto del avatar es el mismo en las dos capas: lo sabe Mi día, que es quien pide el catálogo.
  const [conexionCaida, setConexionCaida] = useState(false);
  /**
   * `hitl (a)` — el puente tarjeta → chat (C-D5 Opción A). Mi día y el chat son la MISMA pantalla: el
   * aviso no navega ni pasa por un buzón de módulo, baja por props. `id` crece con cada aviso, así el
   * mismo aviso dos veces siembra dos veces.
   */
  const insets = useSafeAreaInsets();
  const [avisoEntrante, setAvisoEntrante] = useState<{ aviso: AvisoAlChat; id: number } | null>(null);
  const avisoSeq = useRef(0);
  const [senalBajar, setSenalBajar] = useState(0);
  const alAvisoAlChat = useCallback((aviso: AvisoAlChat) => {
    avisoSeq.current += 1;
    setAvisoEntrante({ aviso, id: avisoSeq.current });
    setSenalSubir((n) => n + 1);
  }, []);
  /**
   * SM-I2 — el dock de Mi día (D2). Tocar el campo sube el chat, como el prototipo (`index.html:2717`): el
   * teclado se abre donde hay lugar para la respuesta. Lo que se graba acá se manda allá, por el mismo
   * canal que el aviso.
   */
  const [audioEntrante, setAudioEntrante] = useState<{ audio: ArchivoSubida; duracionSeg: number; id: number } | null>(null);
  const audioSeq = useRef(0);
  const alAudioDesdeMiDia = useCallback((audio: ArchivoSubida, duracionSeg: number) => {
    audioSeq.current += 1;
    setAudioEntrante({ audio, duracionSeg, id: audioSeq.current });
    setSenalSubir((n) => n + 1);
  }, []);
  // La foto del ticket desde Mi día va al chat, como la voz: ahí está la tarjeta y queda en el historial.
  const [fotoEntrante, setFotoEntrante] = useState<{ foto: ArchivoSubida; id: number } | null>(null);
  const fotoSeq = useRef(0);
  const captura = useCapturaFoto();
  const alFotoDesdeMiDia = useCallback(async () => {
    const foto = await captura.elegir();
    if (foto === null) return;
    fotoSeq.current += 1;
    setFotoEntrante({ foto, id: fotoSeq.current });
    setSenalSubir((n) => n + 1);
  }, [captura]);
  // SM-P9 (decisión del operador, 2026-11-04): el campo de Mi día SE EDITA, igual que en todas las funciones. Al enviar,
  // el mensaje se manda y recién entonces sube el chat, que llega con la card en camino. Tocar el campo ya no sube nada.
  const alTextoDesdeMiDia = useCallback(
    (texto: string) => {
      // Con el chat listo se despacha directo; si no (aún hidratando) cae al buzón del aviso, que lo siembra al subir.
      if (!despacharTextoAlChat(texto)) alAvisoAlChat({ tarjetaId: 'midia:campo', texto, contexto: 'Mi día' });
      else setSenalSubir((n) => n + 1);
    },
    [alAvisoAlChat],
  );
  // SM-I1: el verbo tocado en Tu día (una ruta, sin props hasta acá) llega al volver. El «Volver al tablero»
  // de esa charla baja a Mi día: Tu día ya se cerró.
  useFocusEffect(
    useCallback(() => {
      const aviso = tomarAvisoParaElChat();
      if (aviso != null) alAvisoAlChat(aviso);
    }, [alAvisoAlChat]),
  );
  // El contexto se cierra acá, explícito, y no sólo «porque el panel avisó que bajó»: la salida es del
  // emprendedor, y que el chip siga diciendo «Desde tu aviso» sobre una conversación que ya dejó no depende
  // de que la animación del panel se haya completado.
  const [cierreDeAviso, setCierreDeAviso] = useState<{ tarjetaId: string; n: number } | null>(null);
  const cierreSeq = useRef(0);
  // a.5: SÓLO un cierre `hecha` explícito toca la tarjeta. Volver sin argumento (el chip) o `sin_resolver` no.
  const alVolverAlTablero = useCallback((cierre?: CierreAviso) => {
    if (cierre?.resultado === 'hecha') {
      cierreSeq.current += 1;
      setCierreDeAviso({ tarjetaId: cierre.tarjetaId, n: cierreSeq.current });
    }
    setAvisoEntrante(null);
    setSenalBajar((n) => n + 1);
  }, []);
  // SM-P1: una pantalla (Cómo usar, Nuevo evento) dejó una pregunta y cerró su glass: el chat la manda y TIENE que quedar
  // arriba, con el escritorio cerrado. Si no, la pregunta se manda pero el usuario ve el escritorio y el chat queda detrás.
  const alMandarPendiente = useCallback(() => {
    setSenalCerrar((n) => n + 1);
    setSenalSubir((n) => n + 1);
  }, []);
  const alBajarChat = useCallback(() => {
    setSenalCerrar((n) => n + 1);
    // El contexto de un aviso vive mientras la conversación está arriba por ese aviso: bajarla (con el
    // gesto o con «Volver al tablero») lo termina. Sin esto el chip seguiría diciendo «Desde tu aviso»
    // sobre una charla que ya no es de ese aviso.
    setAvisoEntrante(null);
  }, []);
  /**
   * «Atrás» de Android: cierra lo que está encima de Mi día (la base) y, en reposo, deja salir a Android.
   * Con `useFocusEffect` y no `useEffect`: esta pantalla sigue montada detrás de cada función, y ahí el
   * «atrás» es de la ruta de encima.
   */
  useFocusEffect(
    useCallback(() => {
      const suscripcion = BackHandler.addEventListener('hardwareBackPress', () => {
        // Con un audio sin resolver nada se mueve, igual que con los gestos.
        if (hayCapturaEnCurso()) return true;
        if (tutorial) {
          setSenalAtras((n) => n + 1);
          return true;
        }
        if (progresoChat.value > EN_REPOSO) {
          setSenalBajar((n) => n + 1);
          return true;
        }
        if (progresoFunciones.value > EN_REPOSO) {
          setSenalCerrar((n) => n + 1);
          return true;
        }
        return false;
      });
      return () => suscripcion.remove();
    }, [tutorial, progresoChat, progresoFunciones]),
  );

  /**
   * 🔴 **Las tres capas del sistema, en el orden que manda el modelo (Ola 4, 2026-09-18).**
   *
   *   - **Base: Mi día.** *«El copiloto habla primero»* — la app abre en la portada del negocio.
   *     Antes abría adentro del chat, con el escritorio de fondo y Mi día como una ruta del grid: o
   *     sea que a la pantalla que el sistema define como la base se llegaba **entrando a una
   *     función**.
   *   - **Arriba, el escritorio** (`PanelFunciones`): baja desde el borde superior.
   *   - **Adelante, la conversación** (`PanelDeslizable`): arranca ABAJO, asomando por el borde
   *     inferior, y sube con el mismo gesto de siempre.
   *
   * Los dos gestos son OPUESTOS y por bordes distintos: se reparten el eje vertical en vez de
   * competir por él.
   */
  return (
    <View style={estilosRaiz.raiz}>
    <PanelDeslizable
      testID="panel-principal"
      senalSubir={senalSubir}
      senalBajar={senalBajar}
      progreso={progresoChat}
      alBajar={alBajarChat}
      arrancaAbajo
      ocultarTira={progresoFunciones}
      // SM-N22: el asa queda ENCIMA del campo (mapa). El campo vive en el panel, bajo el asa.
      pieAbajo={
        <DockEntrada
          onEnviarTexto={alTextoDesdeMiDia}
          onAudio={alAudioDesdeMiDia}
          onFoto={() => void alFotoDesdeMiDia()}
          enfocarAlTocar
        />
      }
      altoPieAbajo={ALTO_COMPOSER_REPOSO}
      fondo={
        <PanelFunciones
          senalCerrar={senalCerrar}
          progreso={progresoFunciones}
          escritorio={
            <EscritorioFunciones
              onFuncion={alFuncion}
              actividad={actividad}
              cargandoActividad={cargandoActividad}
              falloActividad={falloActividad}
              onReintentarActividad={cargarActividad}
              onAbrirActividad={alAbrirActividad}
              // El encabezado "Actividad reciente" entra a la lista COMPLETA. `empujarUnaVez` y no
              // `router.push`, igual que los tiles y las filas: dos toques rápidos apilarían dos glass.
              onVerRecientes={() => empujarUnaVez('/recientes')}
              onAjustes={alAjustes}
              inicialCuenta={inicialCuenta}
              avisa={conexionCaida}
            />
          }
        >
          <PantallaMiDia
            // Durante TODO el tutorial (Martin 14/11): la tira de abajo es transparente y el texto del vacío
            // («Nada urgente por hoy.») queda justo detrás del campo, ensuciando los pasos que lo dejan nítido.
            ocultarVacio={tutorial}
            onConexionCaida={setConexionCaida}
            onAgenda={() => empujarUnaVez('/agenda')}
            onVerTablero={() => empujarUnaVez('/midia')}
            // H5b: la acción de la tarjeta abre la pantalla de su `destino` (conexión, comprobante, AFIP).
            onDestino={(ruta) => empujarUnaVez(hrefDeRuta(ruta))}
            // hitl (a): el verbo de una tarjeta detectada lleva su aviso al chat, sembrado en el composer.
            onAvisoAlChat={alAvisoAlChat}
            cierreDeAviso={cierreDeAviso}
            pie={
              // La tira de la conversación tapa el borde de abajo: el asa más el campo (ver `PanelFunciones`).
              // SM-N38: sin el spacer de status bar. Colapsado el panel no pinta superficie, así que ese
              // espacio sólo dejaba un hueco entre «Para hoy» y la línea; el spacer queda transparente.
              // Martin 15/11: más 44 de aire. La zona de agarre de la línea se extiende hacia arriba, y sin este
              // margen la última tarjeta de «Para hoy» terminaba metida en ella aun con el scroll al final.
              <View testID="midia-reserva-tira" style={{ height: ALTO_HANDLE + ALTO_COMPOSER_REPOSO + ALTO_ZONA_ARRASTRE }} />
            }
          />
        </PanelFunciones>
      }>
      <ChatView
        avisoEntrante={avisoEntrante}
        onVolverAlTablero={alVolverAlTablero}
        audioEntrante={audioEntrante}
        fotoEntrante={fotoEntrante}
        onPendienteMandado={alMandarPendiente}
        margenSuperior={ALTO_HANDLE + AIRE_PESTANA + espacioSuperior(insets.top)}
      />
    </PanelDeslizable>
      {tutorial && (
        <TutorialPrimerIngreso
          // El MISMO escritorio de la app, sin acciones: lo que el tutorial deja ver es lo que hay de verdad.
          muestraFunciones={<EscritorioFunciones inicialCuenta={inicialCuenta} sinActividad />}
          onFin={() => setTutorial(false)}
          senalAtras={senalAtras}
        />
      )}
    </View>
  );
}

const estilosRaiz = StyleSheet.create({ raiz: { flex: 1 } });
