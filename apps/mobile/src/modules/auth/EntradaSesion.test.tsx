/**
 * BL-X12m — el reveal «volver»: sólo quien salió A PROPÓSITO lo ve; todo lo demás va directo al formulario.
 * ⚠️ Todo `fireEvent`/`render` va con `await` (RNTL 14).
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { BackHandler, Platform, StyleSheet } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';

import { MargenBarraSistema } from '../../theme/MargenBarraSistema';
import { ThemeProvider } from '../../theme/ThemeProvider';
import { EntradaSesion } from './EntradaSesion';
import { SessionContext, type UseSessionResult } from './useSession';

function sesion(over: Partial<UseSessionResult> = {}): UseSessionResult {
  return {
    estado: 'anon',
    me: null,
    primeraVez: false,
    login: jest.fn(),
    loginConGoogle: jest.fn(),
    registrar: jest.fn(),
    logout: jest.fn(),
    ...over,
  };
}

async function montar(valor: UseSessionResult) {
  return render(
    <ThemeProvider>
      <SessionContext.Provider value={valor}>
        <EntradaSesion />
      </SessionContext.Provider>
    </ThemeProvider>,
  );
}

describe('EntradaSesion', () => {
  const plataforma = Platform.OS;
  afterEach(() => {
    Platform.OS = plataforma;
  });

  it.each([48, 24, 0])('E1.119: el texto legal se abre en otra ventana y reserva él mismo los %i de la barra', async (margen) => {
    Platform.OS = 'android'; // Jest corre como iPhone, donde no se reserva nada.
    await render(
      <SafeAreaInsetsContext.Provider value={{ top: 24, left: 0, right: 0, bottom: margen }}>
        <ThemeProvider>
          <MargenBarraSistema>
            <SessionContext.Provider value={sesion({ primeraVez: true })}>
              <EntradaSesion />
            </SessionContext.Provider>
          </MargenBarraSistema>
        </ThemeProvider>
      </SafeAreaInsetsContext.Provider>,
    );
    await fireEvent.press(screen.getByTestId('reveal-entrada-primario'));
    await fireEvent.press(screen.getByTestId('metodo-ver-tos'));
    let nodo = screen.getByTestId('legal-screen-tos', { includeHiddenElements: true }).parent;
    const rellenos: number[] = [];
    while (nodo != null) {
      const r = (StyleSheet.flatten(nodo.props.style) as { paddingBottom?: number } | undefined)?.paddingBottom;
      // Cada vista nativa aparece una vez como `string`; el compuesto que la envuelve repetiría su estilo.
      if (r != null && typeof nodo.type === 'string') rellenos.push(r);
      nodo = nodo.parent;
    }
    // En jest el `Modal` dibuja adentro del árbol: uno es el suyo y el otro el de la raíz (que en device no lo alcanza).
    expect(rellenos).toEqual([margen, margen]);
  });

  it('tras un logout a propósito aterriza en el reveal con «Entrar» y «Entrar con otra cuenta»', async () => {
    await montar(sesion({ cierreVoluntario: { email: 'ana@x.com' } }));
    expect(screen.getByTestId('reveal-entrada')).toBeTruthy();
    expect(screen.getByText('Entrar')).toBeTruthy();
    expect(screen.getByText('Entrar con otra cuenta')).toBeTruthy();
    expect(screen.queryByTestId('login-screen')).toBeNull();
  });

  it('SM-N30: «volver» es el `reveal` del mapa — «Odobi» entero + pronunciación, sin descriptor', async () => {
    await montar(sesion({ cierreVoluntario: { email: 'ana@x.com' } }));
    expect(screen.getByText('Odobi')).toBeTruthy();
    expect(screen.getByTestId('reveal-entrada-pronunciacion')).toBeTruthy();
    expect(screen.queryByTestId('reveal-entrada-tagline')).toBeNull();
  });

  it('SM-N30: el primer arranque es el `splash` del mapa — glifo + «dobi» + descriptor, sin pronunciación', async () => {
    await montar(sesion({ primeraVez: true }));
    expect(screen.getByTestId('reveal-entrada-tagline')).toBeTruthy();
    expect(screen.queryByText('Odobi')).toBeNull();
    expect(screen.queryByTestId('reveal-entrada-pronunciacion')).toBeNull();
  });

  it('SM-N30 DoD 4: sesión caída SOLA va directo al formulario Y el aviso se ve ahí (no pasa por el reveal)', async () => {
    await montar(sesion({ avisoSesion: 'Tu sesión se cerró por seguridad. Entrá de nuevo.' }));
    expect(screen.queryByTestId('reveal-entrada')).toBeNull();
    expect(screen.getByTestId('login-aviso-sesion')).toBeTruthy();
  });

  it('«Entrar» va al formulario con el mail de la cuenta que salió precargado', async () => {
    await montar(sesion({ cierreVoluntario: { email: 'ana@x.com' } }));
    await fireEvent.press(screen.getByTestId('reveal-entrada-primario'));
    expect(screen.getByTestId('login-screen')).toBeTruthy();
    expect(screen.getByTestId('login-email').props.value).toBe('ana@x.com');
  });

  it('«Entrar con otra cuenta» va a elegir el método; con mail, al formulario de ingreso en blanco', async () => {
    await montar(sesion({ cierreVoluntario: { email: 'ana@x.com' } }));
    await fireEvent.press(screen.getByTestId('reveal-entrada-secundario'));
    expect(screen.getByTestId('metodo-screen')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('metodo-mail'));
    expect(screen.getByTestId('login-email').props.value).toBe('');
  });

  it('primer arranque (primeraVez) aterriza en el reveal con "Empecemos", sin botón secundario', async () => {
    await montar(sesion({ primeraVez: true }));
    expect(screen.getByTestId('reveal-entrada')).toBeTruthy();
    expect(screen.getByText('Empecemos')).toBeTruthy();
    expect(screen.queryByTestId('reveal-entrada-secundario')).toBeNull();
    expect(screen.queryByTestId('login-screen')).toBeNull();
  });

  it('"Empecemos" del primer arranque va a elegir el método; con mail, directo a crear la cuenta', async () => {
    await montar(sesion({ primeraVez: true }));
    await fireEvent.press(screen.getByTestId('reveal-entrada-primario'));
    expect(screen.getByTestId('metodo-screen')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('metodo-mail'));
    expect(screen.getByTestId('registro-screen')).toBeTruthy();
    expect(screen.getByTestId('registro-email').props.value).toBe('');
  });

  it('del formulario se pasa a crear la cuenta con el mail escrito, y de ahí se puede volver', async () => {
    await montar(sesion());
    await fireEvent.changeText(screen.getByTestId('login-email'), 'ana@x.com');
    await fireEvent.press(screen.getByTestId('login-crear-cuenta'));
    expect(screen.getByTestId('registro-email').props.value).toBe('ana@x.com');
    await fireEvent.press(screen.getByTestId('registro-volver'));
    expect(screen.getByTestId('metodo-screen')).toBeTruthy();
  });

  it('control negativo: sesión caída sola (CTA5, ni primeraVez ni cierreVoluntario) va directo al formulario', async () => {
    await montar(sesion());
    expect(screen.getByTestId('login-screen')).toBeTruthy();
    expect(screen.queryByTestId('reveal-entrada')).toBeNull();
  });
});

/** `BackHandler` simulado: manda el último que se registró, como en Android. */
let manejadores: Parameters<typeof BackHandler.addEventListener>[1][] = [];
function simularAtras() {
  beforeEach(() => {
    manejadores = [];
    jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_evento, fn) => {
      manejadores.push(fn);
      return { remove: () => { manejadores = manejadores.filter((m) => m !== fn); } };
    });
  });
  afterEach(() => jest.mocked(BackHandler.addEventListener).mockRestore());
}
/** `false` = nadie lo tomó: sale Android. */
async function atras() {
  let tomado = false;
  await act(async () => {
    tomado = manejadores.at(-1)?.({} as never) === true;
  });
  return tomado;
}

const tocar = (id: string) => fireEvent.press(screen.getByTestId(id));
const escribir = (id: string, v: string) => fireEvent.changeText(screen.getByTestId(id), v);
const valor = (id: string) => screen.getByTestId(id).props.value;
const enPantalla = (id: string) => expect(screen.getByTestId(id)).toBeTruthy();
const primeraVez = () => montar(sesion({ primeraVez: true }));
const salio = () => montar(sesion({ cierreVoluntario: { email: 'ana@x.com' } }));
const caida = (over: Partial<UseSessionResult> = {}) => montar(sesion(over));
/** Sin esperar al handler: `fireEvent` esperaría la promesa que la prueba deja pendiente. */
const enviar = (id: string) => act(async () => { void fireEvent.press(screen.getByTestId(id)); });
function pendiente<T>() {
  let resolver!: (v: T) => void;
  const promesa = new Promise<T>((r) => { resolver = r; });
  return { promesa, resolver };
}

describe('EntradaSesion · «atrás» de Android (E1.84)', () => {
  simularAtras();

  it('primera vez: método → portada, y en la portada sale Android', async () => {
    await primeraVez();
    expect(await atras()).toBe(false);
    await tocar('reveal-entrada-primario');
    expect(await atras()).toBe(true);
    enPantalla('reveal-entrada');
    expect(await atras()).toBe(false);
  });

  it('primera vez: registro → método, e ingreso → método', async () => {
    await primeraVez();
    await tocar('reveal-entrada-primario');
    await tocar('metodo-mail');
    expect(await atras()).toBe(true);
    enPantalla('metodo-screen');
    await tocar('metodo-mail');
    await tocar('registro-ir-ingreso');
    expect(await atras()).toBe(true);
    enPantalla('metodo-screen');
  });

  it('cierre voluntario: «Entrar» → ingreso → portada', async () => {
    await salio();
    await tocar('reveal-entrada-primario');
    expect(await atras()).toBe(true);
    enPantalla('reveal-entrada');
    expect(await atras()).toBe(false);
  });

  it('cierre voluntario: «otra cuenta» → método → portada; el ingreso desde ahí → método', async () => {
    await salio();
    await tocar('reveal-entrada-secundario');
    await tocar('metodo-mail');
    expect(await atras()).toBe(true);
    enPantalla('metodo-screen');
    expect(await atras()).toBe(true);
    enPantalla('reveal-entrada');
  });

  it('cierre voluntario: un ingreso al que se vuelve desde registro ya no «vino de la portada»', async () => {
    await salio();
    await tocar('reveal-entrada-primario');
    await tocar('login-crear-cuenta');
    await tocar('registro-ir-ingreso');
    expect(await atras()).toBe(true);
    enPantalla('metodo-screen');
  });

  it('sesión caída: en el ingreso base sale Android; método → ingreso base', async () => {
    await caida();
    expect(await atras()).toBe(false);
    await tocar('login-otras-formas');
    expect(await atras()).toBe(true);
    enPantalla('login-screen');
    expect(await atras()).toBe(false);
  });

  it('sesión caída: registro → método; ingreso que no es base → método', async () => {
    await caida();
    await tocar('login-crear-cuenta');
    expect(await atras()).toBe(true);
    enPantalla('metodo-screen');
    await tocar('metodo-mail'); // `nuevo`: a registro
    await tocar('registro-ir-ingreso');
    expect(await atras()).toBe(true);
    enPantalla('metodo-screen');
    expect(await atras()).toBe(true);
    expect(await atras()).toBe(false);
  });

  it('el mail escrito sobrevive a «atrás» y a los enlaces; la contraseña no', async () => {
    await primeraVez();
    await tocar('reveal-entrada-primario');
    await tocar('metodo-mail');
    await escribir('registro-email', 'ana@x.com');
    await escribir('registro-password', 'secreta123');
    await atras();
    await tocar('metodo-mail');
    expect(valor('registro-email')).toBe('ana@x.com');
    expect(valor('registro-password')).toBe('');
    await tocar('registro-volver');
    await tocar('metodo-mail');
    expect(valor('registro-email')).toBe('ana@x.com');
    await tocar('registro-ir-ingreso');
    await escribir('login-email', 'beto@x.com');
    await escribir('login-password', 'secreta123');
    await atras();
    await tocar('metodo-mail'); // tras el ingreso ya no es `nuevo`: con mail, a ingresar
    expect(valor('login-email')).toBe('beto@x.com');
    expect(valor('login-password')).toBe('');
  });

  it('sesión caída: el mail del ingreso base vuelve con «atrás»', async () => {
    await caida();
    await escribir('login-email', 'ana@x.com');
    await tocar('login-otras-formas');
    await atras();
    expect(valor('login-email')).toBe('ana@x.com');
    await tocar('login-otras-formas');
    await tocar('metodo-mail');
    expect(valor('login-email')).toBe('ana@x.com');
  });

  it('al volver a la portada el mail no se conserva', async () => {
    await salio();
    await tocar('reveal-entrada-primario');
    await escribir('login-email', 'otro@x.com');
    await atras();
    await tocar('reveal-entrada-primario');
    expect(valor('login-email')).toBe('ana@x.com');
    await escribir('login-email', 'otro@x.com');
    await tocar('login-otras-formas');
    await atras();
    await tocar('reveal-entrada-secundario');
    await tocar('metodo-mail');
    expect(valor('login-email')).toBe('');
  });

  it('ingresando: «atrás» no hace nada; si falla, vuelve a andar', async () => {
    const envio = pendiente<{ ok: false; error: 'credenciales' }>();
    await caida({ login: jest.fn(() => envio.promesa) });
    await tocar('login-otras-formas');
    await tocar('metodo-mail');
    await escribir('login-email', 'ana@x.com');
    await escribir('login-password', 'secreta123');
    await enviar('login-submit');
    expect(await atras()).toBe(true);
    enPantalla('login-screen');
    await act(async () => envio.resolver({ ok: false, error: 'credenciales' }));
    expect(await atras()).toBe(true);
    enPantalla('metodo-screen');
  });

  it('ingresando en la base: se traga el «atrás» y al fallar vuelve a salir Android', async () => {
    const envio = pendiente<{ ok: false; error: 'credenciales' }>();
    await caida({ login: jest.fn(() => envio.promesa) });
    await escribir('login-email', 'ana@x.com');
    await escribir('login-password', 'secreta123');
    await enviar('login-submit');
    expect(await atras()).toBe(true);
    await act(async () => envio.resolver({ ok: false, error: 'credenciales' }));
    expect(await atras()).toBe(false);
  });

  it('creando la cuenta: «atrás» no hace nada; si falla, vuelve a andar', async () => {
    const envio = pendiente<{ ok: false; error: 'red' }>();
    await montar(sesion({ primeraVez: true, registrar: jest.fn(() => envio.promesa) }));
    await tocar('reveal-entrada-primario');
    await tocar('metodo-mail');
    await escribir('registro-email', 'ana@x.com');
    await escribir('registro-password', 'secreta123');
    await enviar('registro-submit');
    expect(await atras()).toBe(true);
    enPantalla('registro-screen');
    await act(async () => envio.resolver({ ok: false, error: 'red' }));
    expect(await atras()).toBe(true);
    enPantalla('metodo-screen');
  });

  it('con Google pendiente: «atrás» no hace nada; si falla, vuelve a andar', async () => {
    const envio = pendiente<{ ok: false; error: 'red' }>();
    await montar(sesion({ primeraVez: true, loginConGoogle: jest.fn(() => envio.promesa) }));
    await tocar('reveal-entrada-primario');
    await enviar('metodo-google');
    expect(await atras()).toBe(true);
    enPantalla('metodo-screen');
    await act(async () => envio.resolver({ ok: false, error: 'red' }));
    expect(await atras()).toBe(true);
    enPantalla('reveal-entrada');
  });
});
