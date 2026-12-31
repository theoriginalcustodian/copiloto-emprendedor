import { StyleSheet } from 'react-native';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { Alert } from 'react-native';

import { despacharTextoAlChat } from '../../navegacion/despachoAlChat';

// Jest (jest-expo) -- describe/it/expect/jest son globales, no se importan de vitest.

jest.mock('../../adapters/almacen', () => ({
  almacenClave: {
    leer: jest.fn().mockResolvedValue(null),
    guardar: jest.fn().mockResolvedValue(undefined),
    borrar: jest.fn().mockResolvedValue(undefined),
  },
}));

/** `ChatView` lee `useSession()` para scopear el chat por tenant (hallazgo 2026-07-23, cross-tenant
 *  leak) -- fuera de `<SessionProvider>` (que vive en `_layout.tsx`, no en este árbol de test) el hook
 *  real explota. Fijo un `cliente_id` estable; no es lo que este archivo prueba. */
jest.mock('../auth/useSession', () => ({
  useSession: () => ({ me: { cliente_id: 'cli-chatview-test', email: 'usuario@copiloto.test' } }),
}));

/** `leerPerfilNegocio` mockeado por seguridad: el chat ya no monta el indicador de modo (SM-N26), pero
 *  si algo del árbol la llamara intentaría un `fetch` real, que ningún test de este archivo prueba. */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    apiReal: {
      ...actual.apiReal,
      sendChat: jest.fn(),
      sendAudio: jest.fn(),
      sendFoto: jest.fn(),
      getReply: jest.fn(),
    },
    leerPerfilNegocio: jest.fn().mockResolvedValue({ status: 'no_disponible' }),
    transcribir: jest.fn(),
  };
});

/** `deleteAsync` (`useChat.enviarAudio`, CERO retención) -- sin esto, F6 haría explotar cualquier
 *  test de este archivo apenas ChatView monta `useVozComando`/`useChat` en la misma sesión. */
jest.mock('expo-file-system/legacy', () => ({
  deleteAsync: jest.fn().mockResolvedValue(undefined),
}));

/**
 * `BotonVoz`/`ControlesFlotantes` MOCKEADOS acá -- no en general, sólo en este archivo de
 * integración. `GestureDetector` está mockeado GLOBAL a passthrough (`jest.setup.js`: "no
 * ejercitamos el gesto -- se valida en el device"), así que el `BotonVoz` REAL no tiene ningún
 * `Pressable`/`onPress` que `fireEvent.press` pueda disparar -- el gesto entero (mantener/deslizar/
 * soltar) es intocable desde jsdom. Lo que ESTE archivo prueba no es el gesto (ya cubierto por
 * `BotonVoz.test.tsx` a nivel render + por `useVozComando.test.ts` a nivel máquina de fases): es el
 * CABLEADO de `ChatView` -- qué le pasa a `voz`/`fijado`/`enviarAudio` cuando cada callback dispara.
 * Los stand-ins exponen un `Pressable` por callback, wireados a las MISMAS props que el componente
 * real recibiría de un gesto real.
 */
jest.mock('./BotonVoz', () => {
  const { Pressable, Text } = require('react-native');
  return {
    BotonVoz: ({ onIniciar, onSoltarSinFijar, onFijar, onCancelando, onCerca, disabled }: any) => (
      <>
        <Pressable testID="boton-voz" disabled={disabled} onPress={onIniciar}>
          <Text>mic</Text>
        </Pressable>
        <Pressable testID="boton-voz-fijar-test" onPress={onFijar}>
          <Text>fijar (mock del deslizar)</Text>
        </Pressable>
        <Pressable testID="boton-voz-soltar-test" onPress={onSoltarSinFijar}>
          <Text>soltar sin fijar (mock)</Text>
        </Pressable>
        <Pressable testID="boton-voz-cancelando-test" onPress={() => onCancelando?.(true)}>
          <Text>armar cancelación (mock del deslizar a la izquierda)</Text>
        </Pressable>
        <Pressable testID="boton-voz-cerca-test" onPress={() => onCerca?.(true)}>
          <Text>cerca de fijar (mock del deslizar hacia arriba)</Text>
        </Pressable>
      </>
    ),
  };
});
jest.mock('./ControlesFlotantes', () => {
  const { Pressable, Text } = require('react-native');
  return {
    ControlesFlotantes: ({ fase, segundos, niveles, alPausar, alReanudar, alEnviar, alEliminar }: any) => (
      <>
        <Text testID="controles-flotantes-fase">{fase}</Text>
        <Text testID="controles-flotantes-niveles">{Array.isArray(niveles) ? 'ok' : 'falta'}</Text>
        <Text testID="controles-flotantes-segundos">{String(segundos)}</Text>
        <Pressable testID="voz-pausar" onPress={alPausar}>
          <Text>Pausar</Text>
        </Pressable>
        <Pressable testID="voz-reanudar" onPress={alReanudar}>
          <Text>Reanudar</Text>
        </Pressable>
        <Pressable testID="voz-enviar" onPress={alEnviar}>
          <Text>Enviar</Text>
        </Pressable>
        <Pressable testID="voz-eliminar" onPress={alEliminar}>
          <Text>Eliminar</Text>
        </Pressable>
      </>
    ),
  };
});

/**
 * Override LOCAL de `react-native-reanimated`: el mock GLOBAL (`jest.setup.js`) no exporta
 * `SlideInDown`/`SlideOutDown` porque, hasta F6, nada en el árbol de `ChatView` los usaba.
 * `GlassGrabacionCopiloto` sí (la entrada/salida del HUD de voz) -- sin este override, CUALQUIER test
 * que abra el HUD revienta con "Cannot read properties of undefined (reading 'duration')". El resto
 * de la superficie mockeada es idéntica a la global (documentado ahí mismo, "los tests que necesitan
 * controlar X declaran su propio jest.mock").
 */
jest.mock('react-native-reanimated', () => {
  // `Text` lo necesita el rodillo de ejemplos del vacío, que ChatView monta.
  const { View, Text } = require('react-native');
  const entradaSalida = { duration: () => ({}) };
  return {
    __esModule: true,
    default: { View, Text, createAnimatedComponent: (Comp: unknown) => Comp },
    createAnimatedComponent: (Comp: unknown) => Comp,
    useSharedValue: (inicial: unknown) => ({ value: inicial }),
    useAnimatedStyle: () => ({}),
    withTiming: (destino: unknown) => destino,
    withSpring: (destino: unknown) => destino,
    runOnJS: (fn: unknown) => fn,
    Extrapolation: { CLAMP: 'clamp' },
    interpolate: (x: unknown) => x,
    Easing: { bezier: () => () => 0, out: (fn: unknown) => fn, ease: () => 0 },
    SlideInDown: entradaSalida,
    SlideOutDown: entradaSalida,
  };
});

/**
 * Override LOCAL de `expo-audio`: el mock GLOBAL le falta `getStatus`/`pause` (documentado en
 * `jest.setup.js`) -- suficiente para que importar la lib no explote, insuficiente para ejercitar una
 * grabación de verdad. `useVozComando.test.ts` ya prueba la máquina de fases a fondo con su propio
 * mock; acá sólo hace falta lo mínimo para que tocar `BotonVoz` abra el HUD sin crashear.
 */
const mockGrabadorVoz = {
  prepareToRecordAsync: jest.fn().mockResolvedValue(undefined),
  record: jest.fn(),
  pause: jest.fn(),
  stop: jest.fn().mockResolvedValue(undefined),
  getStatus: jest.fn(() => ({ durationMillis: 0, metering: -60 })),
  uri: null as string | null,
};
// `expo-image-picker` (Gastos Fase 2) -- `useCapturaFoto` NO se mockea (a diferencia de `BotonVoz`):
// no tiene gesto que un `GestureDetector` mockeado se coma, así que se ejercita REAL a través de su
// `Alert.alert` (mismo criterio que `useCapturaFoto.test.ts`).
const mockRequestCameraPermissionsAsync = jest.fn().mockResolvedValue({ granted: true });
const mockLaunchCameraAsync = jest.fn();
jest.mock('expo-image-picker', () => ({
  requestCameraPermissionsAsync: (...args: unknown[]) => mockRequestCameraPermissionsAsync(...args),
  requestMediaLibraryPermissionsAsync: jest.fn().mockResolvedValue({ granted: true }),
  launchCameraAsync: (...args: unknown[]) => mockLaunchCameraAsync(...args),
  launchImageLibraryAsync: jest.fn().mockResolvedValue({ canceled: true, assets: null }),
}));

// Expuesto aparte (y no inline en el factory) para que el test de permiso denegado pueda pisarlo con
// `mockResolvedValueOnce({granted:false})` sin tocar el resto de la suite.
const mockRequestRecordingPermissionsAsync = jest.fn().mockResolvedValue({ granted: true });
jest.mock('expo-audio', () => ({
  RecordingPresets: { HIGH_QUALITY: {} },
  useAudioRecorder: () => mockGrabadorVoz,
  requestRecordingPermissionsAsync: (...args: unknown[]) => mockRequestRecordingPermissionsAsync(...args),
  setAudioModeAsync: jest.fn().mockResolvedValue(undefined),
}));

import { apiReal as api, dejarPendiente, tomarPendiente, transcribir } from '@copiloto/core';
import { useConexionRequerida } from './useConexionRequerida';

import { almacenClave } from '../../adapters/almacen';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { ChatView } from './ChatView';

jest.mock('./useConexionRequerida', () => {
  const actual = jest.requireActual('./useConexionRequerida');
  return { ...actual, useConexionRequerida: jest.fn(actual.useConexionRequerida) };
});

async function renderChatView() {
  return render(
    <ThemeProvider>
      <ChatView />
    </ThemeProvider>,
  );
}

describe('ChatView (integración lista+composer+useChat -- cáscara de texto, sin cliente activo)', () => {
  beforeEach(() => {
    jest.mocked(api.sendChat).mockReset();
    jest.mocked(api.sendAudio).mockReset();
    jest.mocked(api.getReply).mockReset();
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
  });

  it('monta sin props obligatorias y termina con el composer editable', async () => {
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
  });

  it('el composer manda un mensaje y aparece de forma optimista en la lista', async () => {
    // La red nunca resuelve: si el mensaje sólo apareciera tras el POST, esta promesa colgada lo
    // dejaría afuera de la pantalla para siempre -- prueba que el "optimista" es real.
    jest.mocked(api.sendChat).mockReturnValue(new Promise(() => {}));

    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));

    // `fireEvent` de esta versión es `async` -- awaitear cada uno evita que el `press` corra antes de
    // que React procese el `setState` del `changeText`.
    await fireEvent.changeText(screen.getByTestId('chat-composer'), 'hola copiloto');
    await fireEvent.press(screen.getByTestId('chat-enviar'));

    expect(await screen.findByText('hola copiloto')).toBeTruthy();
    expect(screen.getByTestId('chat-composer').props.value).toBe(''); // el composer se vacía al enviar
    await waitFor(() => expect(screen.getByTestId('composer-status')).toHaveTextContent('Trabajando…'));
  });

  it('no se puede enviar con el composer vacío o sólo espacios', async () => {
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));

    // SM-I2: sin texto real no hay avión que tocar, el lugar es del mic.
    await fireEvent.changeText(screen.getByTestId('chat-composer'), '   ');
    expect(screen.queryByTestId('chat-enviar')).toBeNull();
    expect(screen.getByTestId('boton-voz')).toBeTruthy();
    expect(api.sendChat).not.toHaveBeenCalled();
  });

  it('el mensaje NUNCA manda cliente_id/alcance/modo -- ningún selector de cliente activo existe todavía', async () => {
    jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-1', accepted: true });

    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));

    await fireEvent.changeText(screen.getByTestId('chat-composer'), 'hola copiloto');
    await fireEvent.press(screen.getByTestId('chat-enviar'));

    await waitFor(() => expect(api.sendChat).toHaveBeenCalled());
    const llamada = jest.mocked(api.sendChat).mock.calls.at(-1)?.[0];
    expect(llamada).toMatchObject({ text: 'hola copiloto', kind: 'text' });
    expect(llamada).not.toHaveProperty('cliente_id');
    expect(llamada).not.toHaveProperty('alcance');
    expect(llamada).not.toHaveProperty('modo');
  });

  // Fila `onb-cumplida` #5: el onboarding se renderiza EN LUGAR del chat; al cerrarse, el chat se monta de
  // cero con el pedido YA en el buzón. `useChat` arranca con `estado === null` y `send` descarta en
  // silencio: sin esperar la hidratación, `tomarPendiente()` vaciaba el buzón y el pedido se perdía.
  it('🔴 un pedido que ya estaba en el buzón al MONTAR se manda UNA vez, tras hidratar (no se pierde)', async () => {
    tomarPendiente();
    jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-p', accepted: true });
    dejarPendiente('Armame el detalle de quiénes son los clientes con facturas sin cobrar.');

    await renderChatView();

    await waitFor(() => expect(api.sendChat).toHaveBeenCalledTimes(1));
    expect(jest.mocked(api.sendChat).mock.calls[0]?.[0]).toMatchObject({
      text: 'Armame el detalle de quiénes son los clientes con facturas sin cobrar.',
      kind: 'text',
    });
    expect(tomarPendiente()).toBeNull();
  });

  // SM-P1: «Cómo usar» deja la pregunta y cierra su glass; el chat la manda pero quedaba DETRÁS del escritorio. El shell
  // sólo puede subir el chat si el chat le avisa que acaba de mandar un pendiente.
  it('SM-P1 (control negativo): sin pendiente en el buzón no avisa al shell', async () => {
    tomarPendiente();
    const sinPendiente = jest.fn();
    await render(
      <ThemeProvider>
        <ChatView onPendienteMandado={sinPendiente} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
    expect(sinPendiente).not.toHaveBeenCalled();
  });

  it('🔴 SM-P1: al mandar un pendiente avisa al shell UNA vez', async () => {
    tomarPendiente();
    jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-q', accepted: true });
    const aviso = jest.fn();
    dejarPendiente('¿Cómo cargo un gasto hablando?');
    await render(
      <ThemeProvider>
        <ChatView onPendienteMandado={aviso} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(api.sendChat).toHaveBeenCalledTimes(1));
    expect(aviso).toHaveBeenCalledTimes(1);
  });

  // SM-P14: el dock de una función manda por el DESPACHO (no por el buzón). Medido en device (2026-11-06): se mandaba pero
  // el emprendedor quedaba en Funciones con el chat abajo, porque nada avisaba al shell que subiera la conversación.
  it('🔴 SM-P14: un texto despachado desde una función se manda Y avisa al shell que suba el chat', async () => {
    tomarPendiente();
    jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-d', accepted: true });
    const aviso = jest.fn();
    await render(
      <ThemeProvider>
        <ChatView onPendienteMandado={aviso} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
    expect(aviso).not.toHaveBeenCalled(); // control negativo: montar no sube nada
    expect(despacharTextoAlChat('Pagué 1500 de café')).toBe(true);
    await waitFor(() => expect(api.sendChat).toHaveBeenCalledTimes(1));
    expect(jest.mocked(api.sendChat).mock.calls[0]?.[0]).toMatchObject({ text: 'Pagué 1500 de café', kind: 'text' });
    expect(aviso).toHaveBeenCalledTimes(1);
  });

  it('una card con kind desconocido en la respuesta del agente no rompe la pantalla', async () => {
    jest.mocked(api.getReply).mockResolvedValueOnce({
      replies: [{ id: 1, text: 'ya lo vi', card: { kind: 'kind_del_futuro' } }],
      next_id: 1,
    });

    await renderChatView();

    expect(await screen.findByText('ya lo vi')).toBeTruthy();
    expect(screen.queryByTestId(/^tarjeta-/)).toBeNull();
  });

  it('confirmar un gate reenvía el value como kind:"callback"', async () => {
    jest.mocked(api.getReply).mockResolvedValueOnce({
      replies: [
        {
          id: 1,
          text: 'Vas a enviarle este mail a Juan. ¿Confirmás?',
          choices: [
            { label: 'Enviar', value: 'confirm' },
            { label: 'Cancelar', value: 'cancel' },
          ],
        },
      ],
      next_id: 1,
    });
    jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-2', accepted: true });

    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('tarjeta-confirmacion')).toBeTruthy());

    await fireEvent.press(screen.getByTestId('tarjeta-confirmacion-confirmar'));

    await waitFor(() =>
      expect(api.sendChat).toHaveBeenCalledWith(expect.objectContaining({ text: 'confirm', kind: 'callback' })),
    );
  });

  // ─── DoD: el componente vive DENTRO del cristal del panel, que ya aporta el chrome ─────────────
  // SM-H7 — `ChatView` reenviaba el toque sin `hitlMessageId`: la card nunca se marcaba, seguía con los
  // dos botones activos (`app-hitl-cancelada-card-sigue-visible.png`) y la guarda de SM-D5 no corría.
  describe('SM-H7: el toque en el gate marca ESA card', () => {
    const gateCalendar = {
      replies: [
        {
          id: 1,
          text: 'agendar «Recordatorio para Lucía»',
          choices: [
            { label: 'Confirmar', value: 'confirm:2:0' },
            { label: 'Cancelar', value: 'cancel:2:0' },
          ],
        },
      ],
      next_id: 1,
    };

    it('tocar Cancelar deja la card resuelta en el acto, sin botones', async () => {
      jest.mocked(api.getReply).mockResolvedValueOnce(gateCalendar);
      jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-2', accepted: true });

      await renderChatView();
      await waitFor(() => expect(screen.getByTestId('tarjeta-confirmacion-cancelar')).toBeTruthy());
      await fireEvent.press(screen.getByTestId('tarjeta-confirmacion-cancelar'));

      await waitFor(() => expect(screen.getByText('No lo hicimos')).toBeTruthy());
      expect(screen.queryByTestId('tarjeta-confirmacion-cancelar')).toBeNull();
      expect(screen.queryByTestId('tarjeta-confirmacion-confirmar')).toBeNull();
      expect(api.sendChat).toHaveBeenCalledWith(expect.objectContaining({ text: 'cancel:2:0', kind: 'callback' }));
    });

    it('si el envío falla, no dice «Confirmado»: los botones vuelven y se puede reintentar', async () => {
      jest.mocked(api.getReply).mockResolvedValueOnce(gateCalendar);
      jest.mocked(api.sendChat).mockRejectedValueOnce(new Error('sin red'));

      await renderChatView();
      await waitFor(() => expect(screen.getByTestId('tarjeta-confirmacion-confirmar')).toBeTruthy());
      await fireEvent.press(screen.getByTestId('tarjeta-confirmacion-confirmar'));

      await waitFor(() => expect(api.sendChat).toHaveBeenCalled());
      await waitFor(() => expect(screen.getByTestId('tarjeta-confirmacion-confirmar')).toBeTruthy());
      expect(screen.queryByText('Confirmado')).toBeNull();

      jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-2', accepted: true });
      jest.mocked(api.getReply).mockResolvedValue({
        replies: [{ id: 2, text: 'Listo', card: { confirmed_tool: { status: 'ok' } } }],
        next_id: 2,
      });
      await fireEvent.press(screen.getByTestId('tarjeta-confirmacion-confirmar'));
      await waitFor(() => expect(screen.getByText('Confirmado')).toBeTruthy());
      expect(jest.mocked(api.sendChat).mock.calls.filter(([r]) => r.text === 'confirm:2:0')).toHaveLength(2);
    });

    it('dos toques seguidos en Confirmar mandan UN solo callback', async () => {
      jest.mocked(api.getReply).mockResolvedValueOnce(gateCalendar);
      jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-2', accepted: true });

      await renderChatView();
      await waitFor(() => expect(screen.getByTestId('tarjeta-confirmacion-confirmar')).toBeTruthy());
      const confirmar = screen.getByTestId('tarjeta-confirmacion-confirmar');
      await fireEvent.press(confirmar);
      await fireEvent.press(confirmar);

      await waitFor(() => expect(api.sendChat).toHaveBeenCalled());
      expect(jest.mocked(api.sendChat).mock.calls.filter(([r]) => r.text === 'confirm:2:0')).toHaveLength(1);
    });
  });

  it('no pinta fondo propio -- el vidrio lo aporta el panel que lo monta', async () => {
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));

    const estilos = [screen.getByTestId('chat-view').props.style].flat(Infinity);
    for (const e of estilos) {
      expect(e?.backgroundColor).toBeUndefined();
    }
  });
});

describe('ChatView -- voz-comando (F6): hold-graba / soltar-envía / deslizar-fija, SIN glass', () => {
  // Mismo margen insuficiente que `PantallaSoporte.test.tsx` -- ver el comentario ahí (D9,
  // frontend, 2026-08-13): 15000ms seguía sin alcanzar bajo carga real, discriminado H1 vs H2 con
  // experimento controlado. No es una carrera de lógica.
  jest.setTimeout(30000);

  // BL-V12 (2026-09-22): mismo hook (`useVozComando`), mismo `setInterval` real de 100ms mientras
  // `fase==='grabando'`, mismo riesgo de degradación bajo contención que `PantallaSoporte.test.tsx`
  // (ver el comentario ahí para el detalle completo) -- decisión de alcance: se arregla también acá
  // porque es el describe hermano con el patrón idéntico, no porque este archivo haya fallado todavía.
  beforeEach(() => {
    jest.useFakeTimers({ legacyFakeTimers: false });
    jest.mocked(api.sendChat).mockReset();
    jest.mocked(api.sendAudio).mockReset();
    jest.mocked(api.sendAudio).mockResolvedValue({ replies: [], next_id: 0 } as any);
    jest.mocked(transcribir).mockReset().mockResolvedValue({ transcript: 'gasté cuatro mil en nafta' });
    jest.mocked(api.getReply).mockReset();
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
    mockRequestRecordingPermissionsAsync.mockReset().mockResolvedValue({ granted: true });
    mockGrabadorVoz.uri = null;
  });

  // Teardown OBLIGATORIO -- ver el mismo comentario en `PantallaSoporte.test.tsx` (riesgo de fuga de
  // timer entre archivos del mismo worker de Jest, documentado en `jest.setup.js:58-68`).
  afterEach(() => {
    jest.useRealTimers();
  });

  it('mantener apretado (mock: tocar el botón) arranca -- SIN glass, con la onda flotante', async () => {
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));

    await fireEvent.press(screen.getByTestId('boton-voz'));

    await waitFor(() => expect(screen.getByTestId('onda-flotante')).toBeTruthy());
    // No hay glass: ni el HUD viejo, ni ningún `MarcoGlass` de por medio -- el botón sigue de pie.
    expect(screen.queryByTestId('glass-grabacion-copiloto')).toBeNull();
    expect(screen.getByTestId('boton-voz')).toBeTruthy();
    // Sin fijar todavía: los controles flotantes no existen.
    expect(screen.queryByTestId('voz-enviar')).toBeNull();
  });

  // Filas `bloqueado`/`grabando` (TRIAJE15): el usuario no tiene que ADIVINAR el gesto.
  it('grabando sin fijar: pistas de candado y de cancelar; en reposo no hay ninguna', async () => {
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
    expect(screen.queryByTestId('voz-pistas')).toBeNull();

    await fireEvent.press(screen.getByTestId('boton-voz'));

    await waitFor(() => expect(screen.getByTestId('voz-pistas')).toBeTruthy());
    expect(screen.getByTestId('voz-pista-cancelar')).toBeTruthy();
    expect(screen.getByTestId('voz-pista-candado')).toBeTruthy();
    expect(screen.queryByTestId('voz-cancelar-aviso')).toBeNull();
  });

  // Fila `grabando`, G2 (contrato «el prototipo GANA», 2026-10-13): el reloj `0:07` del prototipo. El dato
  // es `voz.segundos` (el reloj del propio grabador, que no cuenta la pausa), no un contador paralelo.
  it('grabando sin fijar: el reloj de las pistas es el tiempo que dice el grabador', async () => {
    mockGrabadorVoz.getStatus.mockImplementation(() => ({ durationMillis: 7500, metering: -60 }));
    try {
      await renderChatView();
      await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));

      await fireEvent.press(screen.getByTestId('boton-voz'));

      await waitFor(() => expect(screen.getByTestId('voz-reloj')).toHaveTextContent('0:07'));
    } finally {
      mockGrabadorVoz.getStatus.mockImplementation(() => ({ durationMillis: 0, metering: -60 }));
    }
  });

  it('fijado: los controles reciben los MISMOS segundos que el grabador (no arrancan de cero)', async () => {
    mockGrabadorVoz.getStatus.mockImplementation(() => ({ durationMillis: 7500, metering: -60 }));
    try {
      await renderChatView();
      await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
      await fireEvent.press(screen.getByTestId('boton-voz'));
      await waitFor(() => expect(screen.getByTestId('voz-reloj')).toHaveTextContent('0:07'));

      await fireEvent.press(screen.getByTestId('boton-voz-fijar-test'));

      await waitFor(() => expect(screen.getByTestId('controles-flotantes-segundos')).toHaveTextContent('7'));
    } finally {
      mockGrabadorVoz.getStatus.mockImplementation(() => ({ durationMillis: 0, metering: -60 }));
    }
  });

  it('al armar la cancelación el aviso «Soltá para cancelar» REEMPLAZA a las pistas', async () => {
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
    await fireEvent.press(screen.getByTestId('boton-voz'));
    await waitFor(() => expect(screen.getByTestId('voz-pistas')).toBeTruthy());

    await fireEvent.press(screen.getByTestId('boton-voz-cancelando-test'));

    await waitFor(() => expect(screen.getByTestId('voz-cancelar-aviso')).toBeTruthy());
    expect(screen.queryByTestId('voz-pistas')).toBeNull();
  });

  it('fijar apaga las pistas del gesto: ya no hay nada que deslizar', async () => {
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
    await fireEvent.press(screen.getByTestId('boton-voz'));
    await waitFor(() => expect(screen.getByTestId('voz-pistas')).toBeTruthy());

    await fireEvent.press(screen.getByTestId('boton-voz-fijar-test'));

    await waitFor(() => expect(screen.getByTestId('voz-enviar')).toBeTruthy());
    expect(screen.queryByTestId('voz-pistas')).toBeNull();
  });

  it('en pausa: la fase «pausado» le llega a la barra fijada (ella pinta «En pausa»); al reanudar vuelve «grabando»', async () => {
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
    await fireEvent.press(screen.getByTestId('boton-voz'));
    await fireEvent.press(screen.getByTestId('boton-voz-fijar-test'));
    await waitFor(() => expect(screen.getByTestId('voz-pausar')).toBeTruthy());

    await fireEvent.press(screen.getByTestId('voz-pausar'));

    // «En pausa» en texto y la onda que se apaga son del componente real: `ControlesFlotantes.test.tsx`.
    await waitFor(() => expect(screen.getByTestId('controles-flotantes-fase')).toHaveTextContent('pausado'));

    await fireEvent.press(screen.getByTestId('voz-reanudar'));

    await waitFor(() => expect(screen.getByTestId('controles-flotantes-fase')).toHaveTextContent('grabando'));
  });

  it('deslizar hacia arriba (mock: onFijar) muestra los controles flotantes y esconde el botón', async () => {
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
    await fireEvent.press(screen.getByTestId('boton-voz'));
    await waitFor(() => expect(screen.getByTestId('onda-flotante')).toBeTruthy());

    await fireEvent.press(screen.getByTestId('boton-voz-fijar-test'));

    await waitFor(() => expect(screen.getByTestId('voz-enviar')).toBeTruthy());
    expect(screen.getByTestId('voz-eliminar')).toBeTruthy();
    // 🔴 NO alcanza con `getByTestId('voz-pausar')`: el stand-in de `ControlesFlotantes` (arriba)
    // renderiza los cuatro botones SIEMPRE, sin la guarda `grabando &&` del componente real. Ese
    // assert pasaba con el bug #468 puesto -- confirmaba en vez de verificar. Lo que hay que mirar
    // es la FASE que le llega al componente, que es lo ÚNICO que el mock transmite fiel: si al
    // fijar la fase fuera `'listo'`, el componente REAL no pintaría Pausar (ver
    // `ControlesFlotantes.tsx:37` y su propio test) y el usuario se queda sin pausar.
    expect(screen.getByTestId('controles-flotantes-fase')).toHaveTextContent('grabando');
    expect(screen.getByTestId('voz-pausar')).toBeTruthy();
    // G3: la onda ya no flota aparte, vive en el centro de la barra -- el componente tiene que
    // recibir los niveles para dibujarla.
    expect(screen.getByTestId('controles-flotantes-niveles')).toHaveTextContent('ok');
    expect(screen.queryByTestId('overlay-voz-fijado')).toBeNull();
    // El botón de mantener-apretado ya no está: los controles flotantes tomaron el mando.
    expect(screen.queryByTestId('boton-voz')).toBeNull();
  });

  it('G3: mientras graba, la BARRA de grabación ocupa el lugar del composer (que sigue montado, oculto)', async () => {
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
    expect(screen.queryByTestId('voz-barra-sostenida')).toBeNull();
    expect(screen.getByTestId('chat-composer-campo', { includeHiddenElements: true })).not.toHaveStyle({ display: 'none' });

    await fireEvent.press(screen.getByTestId('boton-voz'));

    await waitFor(() => expect(screen.getByTestId('voz-barra-sostenida')).toBeTruthy());
    expect(screen.getByTestId('chat-composer', { includeHiddenElements: true })).toBeTruthy(); // montado: el borrador no se pierde
    expect(screen.getByTestId('chat-composer-campo', { includeHiddenElements: true })).toHaveStyle({ display: 'none' });
  });

  it('G3: al terminar la captura el composer vuelve y la barra se va', async () => {
    mockGrabadorVoz.uri = 'file:///cache/voz.m4a';
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
    await fireEvent.press(screen.getByTestId('boton-voz'));
    await waitFor(() => expect(screen.getByTestId('voz-barra-sostenida')).toBeTruthy());

    await fireEvent.press(screen.getByTestId('boton-voz-soltar-test'));

    await waitFor(() => expect(screen.queryByTestId('voz-barra-sostenida')).toBeNull());
    expect(screen.getByTestId('chat-composer-campo', { includeHiddenElements: true })).not.toHaveStyle({ display: 'none' });
  });

  it('🔴 fijado: soltar el dedo (mock: onSoltarSinFijar) NO hace nada -- se termina por Enviar/Eliminar', async () => {
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
    await fireEvent.press(screen.getByTestId('boton-voz'));
    await fireEvent.press(screen.getByTestId('boton-voz-fijar-test'));
    await waitFor(() => expect(screen.getByTestId('voz-enviar')).toBeTruthy());

    // El mock de "soltar" ya no está montado (el botón se ocultó al fijar) -- soltar el dedo
    // literalmente no tiene ningún control al que llegarle, que es la MISMA garantía que el contrato
    // pide ("ya NO detiene"): no hay callback de soltar disponible una vez fijado.
    expect(screen.queryByTestId('boton-voz-soltar-test')).toBeNull();
    expect(api.sendAudio).not.toHaveBeenCalled();
  });

  it('🔴 soltar SIN fijar MANDA el audio al chat (como WhatsApp) -- no transcribe ni pega', async () => {
    mockGrabadorVoz.uri = 'file:///cache/voz.m4a';
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
    await fireEvent.press(screen.getByTestId('boton-voz'));
    await waitFor(() => expect(screen.getByTestId('onda-flotante')).toBeTruthy());

    await fireEvent.press(screen.getByTestId('boton-voz-soltar-test'));

    await waitFor(() => expect(api.sendAudio).toHaveBeenCalledTimes(1));
    expect(transcribir).not.toHaveBeenCalled();
    expect(screen.getByTestId('chat-composer').props.value).toBe('');
    await waitFor(() => expect(screen.queryByTestId('onda-flotante')).toBeNull());
    expect(screen.queryByTestId('voz-enviar')).toBeNull();
  });

  it('fijado, Enviar -- mismo camino que soltar: manda el audio', async () => {
    mockGrabadorVoz.uri = 'file:///cache/voz.m4a';
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
    await fireEvent.press(screen.getByTestId('boton-voz'));
    await fireEvent.press(screen.getByTestId('boton-voz-fijar-test'));
    await waitFor(() => expect(screen.getByTestId('voz-enviar')).toBeTruthy());

    await fireEvent.press(screen.getByTestId('voz-enviar'));

    await waitFor(() => expect(api.sendAudio).toHaveBeenCalledTimes(1));
    expect(transcribir).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByTestId('voz-enviar')).toBeNull());
  });

  it('fijado, Eliminar -- cancela ANTES de transcribir: no se transcribe ni se manda nada (salida de descarte #1)', async () => {
    mockGrabadorVoz.uri = 'file:///cache/voz.m4a';
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
    await fireEvent.press(screen.getByTestId('boton-voz'));
    await fireEvent.press(screen.getByTestId('boton-voz-fijar-test'));
    await waitFor(() => expect(screen.getByTestId('voz-eliminar')).toBeTruthy());

    await fireEvent.press(screen.getByTestId('voz-eliminar'));

    await waitFor(() => expect(screen.queryByTestId('voz-enviar')).toBeNull());
    expect(transcribir).not.toHaveBeenCalled();
    expect(api.sendAudio).not.toHaveBeenCalled();
    expect(screen.getByTestId('chat-composer').props.value).toBe('');
    expect(screen.getByTestId('boton-voz')).toBeTruthy();
  });

  it('permiso de micrófono denegado: aviso legible, sin crash ni controles', async () => {
    // 🔴 `mockResolvedValue` (persistente), NO `...Once`: con el pre-warm (useVozComando §2.bis) el
    // permiso se consulta YA al montar (precalentar), no recién al tocar el botón — un mock de un
    // solo uso lo consumiría el montaje y el press vería el default (`granted: true`) del `beforeEach`.
    mockRequestRecordingPermissionsAsync.mockResolvedValue({ granted: false });
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);

    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));

    await fireEvent.press(screen.getByTestId('boton-voz'));

    await waitFor(() => expect(alertSpy).toHaveBeenCalledTimes(1));
    expect(alertSpy.mock.calls[0]?.[0]).toBe('Sin acceso al micrófono');
    expect(screen.queryByTestId('onda-flotante')).toBeNull();

    alertSpy.mockRestore();
  });
});

describe('ChatView -- la cámara del chat (E1.158, reemplaza a SM-N24)', () => {
  const FOTO = { nombre: 'ticket.jpg', mime: 'image/jpeg', datos: 'file:///cache/t.jpg' };
  let alerta: jest.SpyInstance;

  beforeEach(() => {
    jest.mocked(api.sendFoto).mockReset();
    jest.mocked(api.sendFoto).mockResolvedValue({ accepted: true } as never);
    jest.mocked(api.getReply).mockReset();
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
    mockLaunchCameraAsync.mockReset();
    mockRequestRecordingPermissionsAsync.mockReset().mockResolvedValue({ granted: true });
    alerta = jest.spyOn(Alert, 'alert');
  });
  afterEach(() => alerta.mockRestore());

  const elegir = (texto: string) => act(async () => {
    alerta.mock.calls.at(-1)![2]!.find((b: { text?: string }) => b.text === texto)!.onPress!();
  });

  async function listo() {
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
  }

  it('sacar la foto la manda al chat una vez', async () => {
    mockLaunchCameraAsync.mockResolvedValue({ canceled: false, assets: [{ uri: FOTO.datos, mimeType: FOTO.mime }] });
    await listo();
    await act(async () => { fireEvent.press(screen.getByTestId('chat-foto')); });
    await elegir('Cámara');
    await waitFor(() => expect(api.sendFoto).toHaveBeenCalledTimes(1));
  });

  it('cancelar no hace nada', async () => {
    await listo();
    await act(async () => { fireEvent.press(screen.getByTestId('chat-foto')); });
    await elegir('Cancelar');
    expect(api.sendFoto).not.toHaveBeenCalled();
  });

  it('con un audio en curso el botón no está', async () => {
    await listo();
    await fireEvent.press(screen.getByTestId('boton-voz'));
    await waitFor(() => expect(screen.getByTestId('onda-flotante')).toBeTruthy());
    expect(screen.queryByTestId('chat-foto')).toBeNull();
  });

  it('la foto de Mi día espera a que el chat cargue y se manda una sola vez', async () => {
    let cargar: (v: null) => void = () => {};
    jest.mocked(almacenClave.leer).mockReturnValueOnce(new Promise((r) => { cargar = r; }));
    const arbol = (foto: { foto: typeof FOTO; id: number }) => (
      <ThemeProvider>
        <ChatView fotoEntrante={foto} />
      </ThemeProvider>
    );
    const { rerender } = await render(arbol({ foto: FOTO, id: 1 }));
    expect(api.sendFoto).not.toHaveBeenCalled();
    await act(async () => { cargar(null); });
    await waitFor(() => expect(api.sendFoto).toHaveBeenCalledTimes(1));
    await rerender(arbol({ foto: FOTO, id: 1 }));
    expect(api.sendFoto).toHaveBeenCalledTimes(1);
  });
});

describe('ChatView -- SM-N26: sin indicador «Pedir confirmación» en la cabecera', () => {
  it('el chat no monta el indicador de modo (era una constante: nadie escribe el campo)', async () => {
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));

    expect(screen.queryByTestId('indicador-modo-ceremonia')).toBeNull();
    expect(screen.queryByText('Pedir confirmación')).toBeNull();
  });
});

describe('ChatView -- hitl (a): el aviso de una tarjeta de Mi día entra sembrado', () => {
  const AVISO = {
    aviso: {
      tarjetaId: 'lucia',
      texto: 'Sobre este aviso de Mi día: «Hace 12 días que le mandaste el presupuesto a Lucía». Acción: Mandarle un recordatorio',
      contexto: 'Desde tu aviso · Presupuestos · Lucía',
    },
    id: 1,
  };

  beforeEach(() => {
    jest.mocked(api.sendChat).mockReset();
    jest.mocked(api.getReply).mockReset();
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
  });

  it('🔴 siembra el texto en el composer y NO lo manda solo: la card de confirmación viene DESPUÉS de que lo lea', async () => {
    await render(
      <ThemeProvider>
        <ChatView avisoEntrante={AVISO} onVolverAlTablero={jest.fn()} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.value).toBe(AVISO.aviso.texto));
    expect(api.sendChat).not.toHaveBeenCalled();
    expect(screen.getByTestId('chat-contexto-aviso-texto')).toHaveTextContent('Desde tu aviso · Presupuestos · Lucía');
  });

  it('lo que viaja es el texto del composer; el chip es sólo UI y no entra al request', async () => {
    jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-aviso', accepted: true });
    await render(
      <ThemeProvider>
        <ChatView avisoEntrante={AVISO} onVolverAlTablero={jest.fn()} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.value).toBe(AVISO.aviso.texto));
    await fireEvent.press(screen.getByTestId('chat-enviar'));

    await waitFor(() => expect(api.sendChat).toHaveBeenCalledTimes(1));
    const llamada = jest.mocked(api.sendChat).mock.calls[0]?.[0];
    expect(llamada).toMatchObject({ text: AVISO.aviso.texto, kind: 'text' });
    expect(JSON.stringify(llamada)).not.toContain('Desde tu aviso');
  });

  it('«Volver al tablero» llama a la salida', async () => {
    const onVolver = jest.fn();
    await render(
      <ThemeProvider>
        <ChatView avisoEntrante={AVISO} onVolverAlTablero={onVolver} />
      </ThemeProvider>,
    );
    await fireEvent.press(await screen.findByTestId('chat-contexto-aviso-volver'));
    expect(onVolver).toHaveBeenCalledTimes(1);
  });

  it('sin aviso no hay chip ni salida (el chat de siempre); sin salida el chip no ofrece un botón muerto', async () => {
    const sin = await render(
      <ThemeProvider>
        <ChatView />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
    expect(screen.queryByTestId('chat-contexto-aviso')).toBeNull();
    // RNTL 14: `unmount()` devuelve una Promise. Sin `await` el desmontaje queda a medias y contamina al bloque
    // que corre después (fact-voz (d): «Unable to find an element with testID: chat-composer»).
    await sin.unmount();

    await render(
      <ThemeProvider>
        <ChatView avisoEntrante={AVISO} />
      </ThemeProvider>,
    );
    expect(await screen.findByTestId('chat-contexto-aviso')).toBeTruthy();
    expect(screen.queryByTestId('chat-contexto-aviso-volver')).toBeNull();
  });
});

// fact-voz (d) — la COSTURA: `ChatView` le pasa a la lista el `sendStatus` real de `useChat`. Un test de
// `ListaMensajes` con `sendStatus` armado a mano no ve un cableado roto acá (la prop se pierde y la lista
// asume «nada en vuelo» → «recibido» sobre un mensaje que todavía no salió).
describe('ChatView — fact-voz (d): «✓✓ recibido» sólo cuando el servidor aceptó el envío', () => {
  beforeEach(() => {
    jest.mocked(api.sendChat).mockReset();
    jest.mocked(api.getReply).mockReset();
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
  });

  async function enviar(texto: string) {
    await renderChatView();
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
    await fireEvent.changeText(screen.getByTestId('chat-composer'), texto);
    await fireEvent.press(screen.getByTestId('chat-enviar'));
    return screen.findByText(texto);
  }

  it('🔴 con el POST todavía en vuelo el mensaje está en pantalla SIN «recibido»', async () => {
    jest.mocked(api.sendChat).mockReturnValue(new Promise(() => {}));
    await enviar('hola copiloto');
    expect(screen.queryByTestId('chat-bubble-recibido')).toBeNull();
  });

  it('cuando el POST lo aceptó, el mismo mensaje pasa a «<hora> ✓✓ recibido»', async () => {
    jest.mocked(api.sendChat).mockResolvedValue({ wf_id: 'wf-r', accepted: true });
    await enviar('hola copiloto');
    await waitFor(() => expect(screen.getByTestId('chat-bubble-recibido')).toHaveTextContent(/^\d{1,2}:\d{2} ✓✓ recibido$/));
  });

  it('🔴 si el envío falla, el mensaje queda en pantalla y NO dice «recibido»', async () => {
    jest.mocked(api.sendChat).mockRejectedValue(new Error('sin red'));
    await enviar('hola copiloto');
    await waitFor(() => expect(screen.getByTestId('composer-status')).not.toHaveTextContent('Trabajando…'));
    expect(screen.queryByTestId('chat-bubble-recibido')).toBeNull();
  });
});

// hitl (a.4) — la COSTURA: `ChatView` decide quién lleva la salida (`tarjetaId` del aviso, `resultado: 'hecha'`,
// sólo recibos posteriores al aviso). Un test de `ListaMensajes` con el índice armado a mano no ve un cableado
// roto acá (el índice sale de cuántos mensajes había al entrar el aviso).
describe('ChatView -- hitl (a.4): «Volver al tablero →» dentro del recibo cierra la tarjeta del aviso', () => {
  const AVISO = {
    aviso: { tarjetaId: 'lucia', texto: 'Sobre este aviso de Mi día: «…». Acción: Mandarle un recordatorio', contexto: 'Desde tu aviso · Lucía' },
    id: 1,
  };
  const RECIBO_REPLY = {
    id: 1,
    text: 'Listo, mandé el mail a Lucía.',
    card: {
      service: 'gmail',
      label: 'Gmail',
      confirmed_tool: { activity: 'gmail', name: 'GMAIL_SEND_EMAIL', confirmed: true, status: 'ok' },
      recibo: { titulo: 'Mandado a lucia@x.com', meta: '15:41', accion: null },
    },
  };

  beforeEach(() => {
    jest.mocked(api.sendChat).mockReset();
    jest.mocked(api.getReply).mockReset();
  });

  it('🔴 el recibo que llega tras el aviso cierra la tarjeta como `hecha`; el chip, en cambio, vuelve SIN cerrarla', async () => {
    let enviado = false;
    jest.mocked(api.sendChat).mockImplementation(async () => {
      enviado = true;
      return { wf_id: 'wf-a4', accepted: true };
    });
    jest.mocked(api.getReply).mockImplementation(async () =>
      enviado ? { replies: [RECIBO_REPLY], next_id: 1 } : { replies: [], next_id: 0 },
    );
    const onVolver = jest.fn();

    await render(
      <ThemeProvider>
        <ChatView avisoEntrante={AVISO} onVolverAlTablero={onVolver} />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.editable).toBe(true));
    await waitFor(() => expect(screen.getByTestId('chat-composer').props.value).toBe(AVISO.aviso.texto));
    await fireEvent.press(screen.getByTestId('chat-enviar'));

    const volver = await screen.findByTestId('recibo-ejecutado-volver', undefined, { timeout: 8000 });
    await fireEvent.press(volver);
    expect(onVolver).toHaveBeenCalledTimes(1);
    expect(onVolver).toHaveBeenCalledWith({ tarjetaId: 'lucia', resultado: 'hecha' });

    // El chip sigue siendo «salir de la charla»: SIN argumento, la tarjeta no se toca.
    await fireEvent.press(screen.getByTestId('chat-contexto-aviso-volver'));
    expect(onVolver).toHaveBeenLastCalledWith();
  });

  // 🔴 El control que cuida la hidratación: antes de que `useChat` cargue el historial `messages` es `[]`, y si la
  // base del aviso se fijara ahí (en 0) TODO recibo viejo ya persistido pasaría a ser «posterior» al aviso.
  it('🔴 el recibo de una tarea vieja que ya estaba en el historial NO lleva la salida aunque el aviso entre antes de hidratar', async () => {
    const viejo = {
      id: 'assistant-viejo',
      role: 'assistant',
      text: 'Listo, mandé el mail a otro.',
      card: RECIBO_REPLY.card,
    };
    jest.mocked(almacenClave.leer).mockImplementation(async (clave: string) =>
      clave.includes('mensajes') || clave.includes('messages') || clave.includes('msgs')
        ? JSON.stringify([viejo])
        : 'sess-a4',
    );
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 0 });
    try {
      await render(
        <ThemeProvider>
          <ChatView avisoEntrante={AVISO} onVolverAlTablero={jest.fn()} />
        </ThemeProvider>,
      );
      // El recibo viejo se hidrató y se MIRÓ (si no, el assert de abajo sería vacío)…
      expect(await screen.findByTestId('recibo-ejecutado')).toBeTruthy();
      expect(screen.getByText('Listo, mandé el mail a otro.')).toBeTruthy();
      // …y no lleva la salida: no es el resultado de este aviso.
      expect(screen.queryByTestId('recibo-ejecutado-volver')).toBeNull();
    } finally {
      jest.mocked(almacenClave.leer).mockReset();
      jest.mocked(almacenClave.leer).mockResolvedValue(null);
    }
  });

  it('un recibo del chat SIN aviso de origen no lleva salida (no hay tarjeta que cerrar)', async () => {
    jest.mocked(api.getReply).mockResolvedValueOnce({ replies: [RECIBO_REPLY], next_id: 1 });
    jest.mocked(api.getReply).mockResolvedValue({ replies: [], next_id: 1 });

    await renderChatView();

    expect(await screen.findByTestId('recibo-ejecutado')).toBeTruthy();
    expect(screen.queryByTestId('recibo-ejecutado-volver')).toBeNull();
  });
});

describe('ChatView -- sheet «conectá X»: debe pintar ENCIMA del composer y del botón de voz', () => {
  const CONEXION = {
    pendiente: {
      mensajeId: 'm-conexion',
      textoOriginal: null,
      conexion: { service: 'mercadopago', label: 'Mercado Pago', alcance: [], pendiente: null, connectPath: '/x' },
    },
    conectar: jest.fn(),
    ahoraNo: jest.fn(),
    ocupado: false,
    error: null,
  };
  const actualHook = jest.requireActual('./useConexionRequerida').useConexionRequerida;

  /** Hermanos del contenedor raíz de ChatView, en orden de pintado (el último queda arriba). */
  function ordenDePintado(): string[] {
    const hermanos = (n: any): any[] | null => {
      if (n == null || typeof n !== 'object') return null;
      const hijos: any[] = Array.isArray(n.children) ? n.children : [];
      const ids = hijos.map((h) => h?.props?.testID);
      if (ids.includes('sheet-requiere-conexion-ancla')) return hijos;
      for (const h of hijos) { const r = hermanos(h); if (r) return r; }
      return null;
    };
    const hs = hermanos(screen.toJSON());
    return (hs ?? []).map((h) => h?.props?.testID).filter(Boolean);
  }

  afterEach(() => jest.mocked(useConexionRequerida).mockImplementation(actualHook));

  it('🔴 el ancla del sheet es el ÚLTIMO hermano con testID: el composer y el overlay de voz no la tapan', async () => {
    jest.mocked(useConexionRequerida).mockReturnValue(CONEXION as any);
    await renderChatView();
    const orden = ordenDePintado();
    expect(orden).toContain('sheet-requiere-conexion-ancla');
    expect(orden).toContain('chat-dock-flotante');
    expect(orden.at(-1)).toBe('sheet-requiere-conexion-ancla');
  });

  it('E1.121: el ancla vive en `chat-area`, que se achica con el teclado; colgada de la raíz quedaba detrás', async () => {
    jest.mocked(useConexionRequerida).mockReturnValue(CONEXION as any);
    await renderChatView();
    expect(within(screen.getByTestId('chat-area')).getByTestId('sheet-requiere-conexion-ancla')).toBeTruthy();
  });

  it('E1.121: el tope de la hoja es el margen de la pestaña; con el chip de contexto, 0 (el chip ya bajó el área)', async () => {
    jest.mocked(useConexionRequerida).mockReturnValue(CONEXION as any);
    const top = () => StyleSheet.flatten(screen.getByTestId('sheet-requiere-conexion-ancla').props.style).top;
    const vista = await render(
      <ThemeProvider>
        <ChatView margenSuperior={44} />
      </ThemeProvider>,
    );
    expect(top()).toBe(44);
    await vista.rerender(
      <ThemeProvider>
        <ChatView margenSuperior={44} avisoEntrante={{ aviso: { tarjetaId: 't', texto: 'x', contexto: 'Desde tu aviso' }, id: 1 }} />
      </ThemeProvider>,
    );
    expect(top()).toBe(0);
  });
});

describe('ChatView -- SM-N25: el campo y el mic FLOTAN sobre la lista', () => {
  it('DoD 5: scrim superior bajo el asa — overlay absoluto arriba que no captura toques y se desvanece a alfa 0', async () => {
    await renderChatView();
    const scrim = screen.getByTestId('chat-scrim-superior');
    expect(StyleSheet.flatten(scrim.props.style)).toMatchObject({ position: 'absolute', top: 0, left: 0, right: 0 });
    expect(scrim.props.pointerEvents).toBe('none');
    const colores = scrim.props.colors as number[];
    expect(colores[0] >>> 24).toBeGreaterThan(0);
    expect(colores[1] >>> 24).toBe(0);
  });

  it('el dock es un overlay absoluto anclado abajo, y la lista NO es hermana en flujo (corre por debajo)', async () => {
    await renderChatView();
    const dock = screen.getByTestId('chat-dock-flotante');
    const estilo = StyleSheet.flatten(dock.props.style);
    expect(estilo).toMatchObject({ position: 'absolute', bottom: 0, left: 0, right: 0 });
    // La lista vive en un contenedor que llena el área, no como hijo en flujo antes del dock.
    const lista = screen.getByTestId('lista-mensajes');
    let nodo = lista.parent;
    let llenaArea = false;
    while (nodo != null && nodo.props?.testID !== 'chat-area') {
      const e = StyleSheet.flatten(nodo.props?.style);
      if (e?.position === 'absolute' && e.top === 0 && e.bottom === 0) llenaArea = true;
      nodo = nodo.parent;
    }
    expect(nodo?.props?.testID).toBe('chat-area');
    expect(llenaArea).toBe(true);
  });

  it('la lista reserva al final el alto REAL medido del dock (el último mensaje se puede scrollear hasta quedar libre)', async () => {
    await renderChatView();
    fireEvent(screen.getByTestId('chat-dock-flotante'), 'layout', { nativeEvent: { layout: { height: 120, width: 390, x: 0, y: 0 } } });
    await waitFor(() => {
      // El `contentContainerStyle` baja a la `View` interna del scroll: se busca el nodo con ese padding.
      const paddings: number[] = [];
      const recorrer = (n: any): void => {
        if (n == null || typeof n !== 'object') return;
        const e = StyleSheet.flatten(n.props?.style) as { paddingBottom?: number } | undefined;
        if (typeof e?.paddingBottom === 'number') paddings.push(e.paddingBottom);
        for (const h of Array.isArray(n.children) ? n.children : []) recorrer(h);
      };
      recorrer(screen.getByTestId('lista-mensajes'));
      expect(Math.max(...paddings, 0)).toBeGreaterThanOrEqual(120);
    });
  });

  it('control negativo: el scrim del dock no captura toques ni es opaco arriba (el contenido se ve correr)', async () => {
    await renderChatView();
    const scrim = screen.getByTestId('chat-dock-scrim');
    expect(scrim.props.pointerEvents).toBe('none');
    // `colors` llega procesado a ARGB entero: el byte alto es el alfa.
    expect(Number(scrim.props.colors[0]) >>> 24).toBe(0);
  });
});
