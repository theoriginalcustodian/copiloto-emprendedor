/**
 * Layout raíz — con sesión (F5).
 *
 * Lo que SÍ está, y por qué cada cosa (heredado de documed, donde cada una costó un bug):
 *   - `GestureHandlerRootView` en la raíz: sin él, el Pan del panel no recibe eventos en Android.
 *   - `SafeAreaProvider` con `initialMetrics`: sin `initialWindowMetrics` el primer render entrega
 *     insets en 0 y los reales llegan al segundo, así que el handle nace pegado a la status bar y
 *     un frame después baja — se ve como "dos golpes". Justo el tipo de artefacto visual que
 *     podría confundirse con el hitch que venimos a medir.
 *   - Fuentes antes de renderizar: pintar con la fuente del sistema y re-flowear al cargar la real
 *     es un salto visual que ensuciaría la medición.
 */
import { debeMostrarOnboarding } from '@copiloto/core';
import { Inter_400Regular, Inter_500Medium, useFonts } from '@expo-google-fonts/inter';
import { Stack, usePathname } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Platform, StyleSheet, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { initialWindowMetrics, SafeAreaProvider } from 'react-native-safe-area-context';

// Import por SIDE EFFECT y lo más arriba posible: registra `http` + `almacenTokens` ante
// `@copiloto/core`. Sin esto, cualquier llamada al backend sale sin transporte configurado. Es la
// única vez que se ejecuta en toda la app.
import '../src/adapters/plataforma';
import { ContadoresE108, toqueEnLaRaiz } from '../src/modules/chat/e108';
import { AvisoActualizacion } from '../src/modules/actualizacion/AvisoActualizacion';
import { useVueltaMercadoPago } from '../src/modules/apps/vueltaMercadoPago';
import { EntradaSesion, SessionProvider, useSession } from '../src/modules/auth';
import { olvidarMemoriaDeSesion } from '../src/modules/auth/memoriaDeSesion';
import { EnviadorDeFallas } from '../src/modules/fallas/EnviadorDeFallas';
import {
  enviarPendientes,
  fijarRutaActual,
  instalarCapturaGlobal,
  registrarFalla,
} from '../src/modules/fallas/registroDeFallas';
import { PantallaOnboarding } from '../src/modules/onboarding';
import { pedirTutorial } from '../src/shell/tutorialPendiente';
import { LimiteDeError } from '../src/shell/LimiteDeError';
import { EntradaDiaria } from '../src/modules/splash/EntradaDiaria';
import { BarraEstado } from '../src/theme/BarraEstado';
import { ThemeProvider, useTema } from '../src/theme/ThemeProvider';

// E1.13c: en desarrollo no se informa nada (son errores de quien programa). En web no hay `ErrorUtils`.
if (!__DEV__ && Platform.OS !== 'web') {
  const { ErrorUtils } = globalThis as { ErrorUtils?: Parameters<typeof instalarCapturaGlobal>[0] };
  if (ErrorUtils) instalarCapturaGlobal(ErrorUtils);
}

function informarFallaDeDibujo(error: Error) {
  void registrarFalla(error, 'render').then(enviarPendientes);
}

/**
 * `<NavigationBar hidden />` de `expo-navigation-bar` — oculta la barra de botones de Android
 * (inmersivo), igual que la app canónica (`documed-front/apps/mobile/app/_layout.tsx`): la pantalla
 * única de vidrio no debe compartir el borde inferior con una franja opaca del sistema. El
 * componente es declarativo, se re-aplica solo en cada render, y en la era edge-to-edge el ocultado
 * trae el comportamiento transient-por-swipe del sistema — un swipe desde el borde la revela un
 * instante y se re-oculta sola, que es el auto-ocultado buscado.
 *
 * 🔴 **Se resuelve en runtime, no con un `import` directo, y eso NO es paranoia.** El módulo es
 * NATIVO: existe sólo si el APK instalado se compiló con él. El APK actual del device es anterior a
 * que `expo-navigation-bar` entrara al proyecto, así que el import estático tiraba
 * `ReferenceError: Property 'NavigationBar' doesn't exist` **durante el render del layout raíz** —
 * y con el layout raíz caído la app quedaba clavada en el splash, sin login ni chat. Un defecto
 * cosmético tumbando la app entera.
 *
 * Con esto, la barra se oculta en cuanto haya un build que traiga el módulo, y mientras tanto la app
 * funciona con la barra visible. Cuando se rehaga el APK, esto empieza a andar solo: nada que tocar.
 */
function BarraNavegacionOculta() {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- ver el docstring: nativo opcional
    const mod = require('expo-navigation-bar');
    const Barra = mod?.NavigationBar;
    return Barra ? <Barra hidden /> : null;
  } catch {
    return null; // el APK no trae el módulo nativo todavía
  }
}

function Splash() {
  const tema = useTema();
  return (
    <View testID="splash" style={[styles.splash, { backgroundColor: tema.color.fondo }]}>
      <ActivityIndicator color={tema.color.acento} />
    </View>
  );
}

/** Va dentro de la sesión y por encima de `Guard`, para que también ande durante la bienvenida. */
function VueltaMercadoPago() {
  const { estado } = useSession();
  useVueltaMercadoPago(estado);
  return null;
}

/** Rutas alcanzables sin sesión. Hoy no hay ninguna: toda la app vive detrás del guard de sesión. */
const RUTAS_LIBRES: string[] = [];

// Identidad estable (no un arrow inline): `EntradaDiaria` depende de `onFin` en su propio efecto
// (timer de cierre) -- uno nuevo en cada render de `Guard` lo reiniciaría de más. El fin de la
// animación no gatea nada acá: en cuanto `estado` resuelve, `Guard` ya cambia de rama solo.
function sinOp() {}

/**
 * Decide qué se ve según el estado de sesión. Tres estados, no dos: mientras `AsyncStorage` resuelve
 * el token guardado el estado es `verificando`, y ahí NO se puede mostrar el login — quien ya tenía
 * sesión vería la pantalla de login parpadear en cada arranque antes de entrar.
 *
 * **BL-X8 resto (K-14, ANEXO 2026-09-22):** único punto de montaje del onboarding conversacional en
 * mobile (`PantallaOnboarding.tsx` lo declara así en su propio docstring). Mismo patrón que
 * `App.tsx` en web: un flag local `onboardingCerrado` evita que, tras «Entrar»/«Después», un
 * `me` todavía no refrescado por el backend vuelva a mostrar el hilo en el mismo arranque.
 */
export function Guard({ children }: { children: React.ReactNode }) {
  const { estado, me } = useSession();
  const ruta = usePathname();
  fijarRutaActual(ruta); // al dibujar y no en un efecto: si la pantalla falla, el efecto no corre
  const [onboardingCerrado, setOnboardingCerrado] = useState(false);
  // Sin sesión, por el camino que sea, la próxima empieza de cero.
  useEffect(() => {
    if (estado === 'autenticado') return;
    setOnboardingCerrado(false);
    olvidarMemoriaDeSesion();
  }, [estado]);

  if (RUTAS_LIBRES.includes(ruta)) return <>{children}</>;
  // BL-X10: arranques 2..n (token restaurado) -- el isotipo dibujándose cubre la latencia real de
  // `/me`, no la extiende (`EntradaDiaria` no gatea nada por sí sola).
  if (estado === 'verificando') return <EntradaDiaria onFin={sinOp} />;
  if (estado === 'autenticado') {
    if (!onboardingCerrado && debeMostrarOnboarding(me)) {
      return (
        <PantallaOnboarding
          onTerminar={() => {
            // Recién terminó la configuración: la app lo recibe con el tutorial (Martin 13/11).
            pedirTutorial();
            setOnboardingCerrado(true);
          }}
        />
      );
    }
    return <>{children}</>;
  }
  return <EntradaSesion />;
}

export default function LayoutRaiz() {
  // DOS FAMILIAS Y NADA MÁS (`odobi-ui/CLAUDE.md` §3): Plus Jakarta Sans Bold para display y
  // marca, Inter 400/500 para toda la UI. Se retiraron Space Grotesk, JetBrains Mono y
  // NeueEinstellung — esta última además tenía licencia de app impaga (pago aparte del EULA de
  // Hanken), así que su binario salió del bundle.
  //
  // ⚠️ El .ttf de Plus Jakarta es el MISMO archivo que validó el sistema de diseño: la elección se
  // hizo midiendo con `fontTools` sobre archivos reales (ratio ancho/alto de la O, contrapunzón,
  // trazo horizontal) porque **el monograma ES el glifo real de la O** — cambiar la fuente cambia
  // el símbolo de marca. Por eso va como asset local y no como paquete de Google Fonts.
  const [fuentesListas] = useFonts({
    Inter_400Regular,
    Inter_500Medium,
    'PlusJakartaSans-Bold': require('../assets/fonts/PlusJakartaSans-Bold.ttf'),
  });

  return (
    // `LimiteDeError` va POR FUERA de todo lo demás a propósito: si `ThemeProvider`, `SessionProvider`
    // o cualquier pantalla lanza en render, el árbol entero se desmonta y queda la pantalla negra.
    // Envolviéndolo desde afuera, el fallback sobrevive a la caída de cualquiera de esas capas.
    // Ojo: NO captura errores de handlers ni de código asíncrono (límite de React, no decisión).
    <LimiteDeError alFallar={__DEV__ ? undefined : informarFallaDeDibujo}>
      <GestureHandlerRootView style={styles.root}>
        <View style={styles.root} onTouchStart={(e) => toqueEnLaRaiz(e.nativeEvent.pageX, e.nativeEvent.pageY)}>
        <SafeAreaProvider initialMetrics={initialWindowMetrics}>
          <BarraNavegacionOculta />
          <ThemeProvider>
          <BarraEstado />
          {fuentesListas ? (
            <SessionProvider>
              <EnviadorDeFallas />
              <VueltaMercadoPago />
              <Guard>
                <Stack screenOptions={{ headerShown: false }}>
                  <Stack.Screen name="index" />
                  {/* Las 6 funciones del escritorio, clonado 1:1 del array de `documed-front/apps/
                      mobile/app/_layout.tsx`: `transparentModal` + `slide_from_bottom` deja VISIBLE
                      la pantalla de atrás (el escritorio), y cada una trae su propio `MarcoGlass`
                      (vidrio + handle + título + "Volver"). Reemplaza a `CapaFuncion` — la capa
                      `absoluteFill` montada como sibling que este repo había inventado en su lugar,
                      y que en device se comía los toques (ningún tile respondía, el vidrio no se
                      arrastraba): ver `coordinacion/2026-07-20_handoff_fixes-gestos-glass-mobile.md`.
                      `contentStyle` transparente evita el fondo opaco nativo que taparía el vidrio. */}
                  {([
                    // Las 6 funciones del escritorio, en el orden de `TILES`.
                    'facturacion', 'ingresos', 'gastos', 'presupuestos', 'clientes', 'inteligencia',
                    // ⚠️ `midia` conserva su ruta aunque ya NO sea un tile: Mi día es la portada, y
                    // se llega deslizando, no entrando. La ruta sigue viva porque el puente de las
                    // tarjetas (`destinoActividad`) y los enlaces internos la usan.
                    'midia',
                    // BL-J13: la agenda de varios días, glass hoja que se abre desde el panel de
                    // calendario de Mi día (`empujarUnaVez('/agenda')`).
                    'agenda',
                    // `ajustes` tampoco es tile: su única puerta es el avatar (Ola 4). La pantalla
                    // no cambió — cambió desde dónde se entra.
                    'ajustes',
                    // `apps` ya no es tile del escritorio —se llega desde Ajustes—, pero la pantalla
                    // es la misma y sigue siendo glass: sólo cambió desde dónde se entra.
                    'apps',
                    // ⚠️ `recientes` NO tiene TILE desde el 2026-07-22 (su lista ya vive abajo del grid del
                    // escritorio), pero la pantalla se conserva porque aporta algo que esa lista no tiene:
                    // PAGINADO (`cargarMas`/`onEndReached`).
                    // 🔴 **Hasta 2026-10-11 acá decía «hoy queda inalcanzable y está reportado como tal». Era
                    // FALSO.** Medido: `src/shell/PantallaPrincipal.tsx:179` cablea
                    // `onVerRecientes={() => empujarUnaVez('/recientes')}` al encabezado TAPEABLE «Actividad
                    // reciente» (`escritorio-encabezado-recientes`), con test verde en
                    // `PantallaPrincipal.test.tsx:146`. **Sin tile ≠ inalcanzable**: la entrada es el encabezado,
                    // no un tile, y el comentario confundía las dos cosas.
                    // ⚠️ Importa porque este comentario invitaba a BORRARLA por inalcanzable. No la borres: se
                    // llega navegando. El caso realmente inalcanzable de esta lista es `'apps'` (issue #1019),
                    // que no está en `TABS` — no lo contagies a `recientes`.
                    'recientes',
                    // Las sub-pantallas de Ajustes. Van con el MISMO tratamiento que las funciones
                    // del escritorio (transparentModal + slide desde abajo) porque son glass igual:
                    // se abren SOBRE Ajustes, que queda visible detrás.
                    'ajustes-afip', 'ajustes-skins', 'ajustes-cuenta',
                    'ajustes-negocio',
                    // La lista completa de trabajos: se abre sobre Inteligencia (Martin 15/11).
                    'inteligencia-trabajos',
                    // Ayuda (Ola 5). `ajustes-soporte` y `ajustes-feedback` ya existían como
                    // pantallas y se entraba desde Mi cuenta; lo que cambió es la puerta.
                    'ajustes-como-usar', 'ajustes-soporte', 'ajustes-feedback', 'soporte-ticket',
                    // BL-O6 parte A: ToS/Privacidad, mismo tratamiento — se abre sobre Mi cuenta.
                    'legal',
                  ] as const).map(
                    (glass) => (
                      <Stack.Screen
                        key={glass}
                        name={glass}
                        options={{
                          headerShown: false,
                          presentation: 'transparentModal',
                          animation: 'slide_from_bottom',
                          contentStyle: { backgroundColor: 'transparent' },
                        }}
                      />
                    ),
                  )}
                </Stack>
              </Guard>
            </SessionProvider>
            ) : (
              <Splash />
            )}
            {/* E1.22b: por fuera de la sesión, así lo ve también quien no puede entrar. */}
            <AvisoActualizacion />
            <ContadoresE108 />
          </ThemeProvider>
        </SafeAreaProvider>
        </View>
      </GestureHandlerRootView>
    </LimiteDeError>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  splash: { flex: 1, alignItems: 'center', justifyContent: 'center' },
});
