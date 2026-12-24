import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AppState, Linking } from 'react-native';

jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    listarCatalogo: jest.fn(),
    pedirLinkDeVinculacion: jest.fn(),
    desconectarServicio: jest.fn(),
  };
});

import { ApiError, desconectarServicio, listarCatalogo, pedirLinkDeVinculacion, type ServicioCatalogo } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { ICONO_POR_SERVICIO, PantallaApps } from './PantallaApps';
import * as vuelta from './vueltaMercadoPago';

function servicioMock(over: Partial<ServicioCatalogo> = {}): ServicioCatalogo {
  return {
    key: 'googledrive',
    nombre: 'Google Drive',
    etiquetaTrabajo: 'Archivos',
    categoria: 'Archivos',
    kind: 'composio',
    descripcion: 'Creá y buscá archivos en tu Google Drive.',
    capacidades: ['Crear archivo'],
    acciones: [],
    conectado: false,
    estado: 'nunca_conectado',
    connectPath: '/composio/connect?service=googledrive',
    ...over,
  };
}

async function envolver() {
  return render(
    <ThemeProvider>
      <PantallaApps />
    </ThemeProvider>,
  );
}

describe('PantallaApps', () => {
  // SM-N17: Instagram no es un servicio de Copiloto. Rojo si vuelve a la tabla de íconos.
  it('no tiene ícono para instagram (no es un servicio) y sí para los reales', () => {
    expect(Object.keys(ICONO_POR_SERVICIO)).not.toContain('instagram');
    expect(Object.keys(ICONO_POR_SERVICIO)).toContain('gmail');
  });

  beforeEach(() => {
    jest.mocked(listarCatalogo).mockReset().mockResolvedValue({ status: 'ok', servicios: [servicioMock()] });
    jest.mocked(pedirLinkDeVinculacion).mockReset().mockResolvedValue({
      status: 'ok', url: 'https://connect.composio.dev/link/lk_abc',
    });
    jest.mocked(desconectarServicio).mockReset().mockResolvedValue({ status: 'ok' });
    jest.spyOn(Linking, 'canOpenURL').mockReset().mockResolvedValue(true);
    jest.spyOn(Linking, 'openURL').mockReset().mockResolvedValue(undefined as never);
  });

  /**
   * Devuelve el listener que la pantalla registró en `AppState`, para poder emitir el cambio a
   * `active` a mano: el mock de `AppState` de jest-expo no expone `emit`, así que se lo captura
   * del `addEventListener`. Es el evento REAL que usa la pantalla, no un atajo por otra puerta.
   */
  function capturarListenerDeAppState() {
    const suscripciones: Array<(estado: string) => void> = [];
    jest.spyOn(AppState, 'addEventListener').mockImplementation(((_evento: string, cb: (e: string) => void) => {
      suscripciones.push(cb);
      return { remove: () => {} };
    }) as never);
    return () => {
      for (const cb of suscripciones) cb('active');
    };
  }

  /**
   * 🔴 **La lista sale del BACKEND, no de una constante local.** Hasta el 2026-07-21 esta pantalla
   * tenía los ocho servicios hardcodeados: se veía idéntica mientras coincidiera con la policy real
   * y habría mentido en silencio el día que divergiera. El test usa a propósito un servicio que NO
   * estaba en aquella lista — si alguien vuelve a hardcodearla, esto falla.
   */
  it('lista lo que devuelve el catálogo, incluso un servicio que la app no conoce', async () => {
    jest.mocked(listarCatalogo).mockResolvedValue({
      status: 'ok',
      servicios: [servicioMock({ key: 'servicio_nuevo', nombre: 'Servicio Nuevo' })],
    });

    await envolver();

    await waitFor(() => expect(screen.getByText('Servicio Nuevo')).toBeTruthy());
    // Y aparece con ícono por defecto en vez de omitirse: fail-open, nunca fail-closed.
    expect(screen.getByTestId('app-servicio_nuevo')).toBeTruthy();
  });

  it('un servicio conectado lo DICE y no ofrece conectarlo; uno sin conectar ofrece el botón', async () => {
    jest.mocked(listarCatalogo).mockResolvedValue({
      status: 'ok',
      servicios: [
        servicioMock({ key: 'gmail', nombre: 'Gmail', conectado: true }),
        servicioMock({ key: 'googledrive', conectado: false }),
      ],
    });

    await envolver();

    await waitFor(() => expect(screen.getByTestId('app-gmail-conectada')).toBeTruthy());
    expect(screen.queryByTestId('app-gmail-conectar')).toBeNull();
    expect(screen.getByTestId('app-googledrive-conectar')).toBeTruthy();
    expect(screen.queryByTestId('app-googledrive-conectada')).toBeNull();
    // SM-K4: el estado es una etiqueta («● Conectada»), no texto suelto.
    expect(screen.getByTestId('app-gmail-conectada').props.children).toBe('● Conectada');
  });

  it('mapeo `apps`: contador «N conectadas de M» y dos grupos, con Drive en «Trabaja sola, de fondo»', async () => {
    jest.mocked(listarCatalogo).mockResolvedValue({
      status: 'ok',
      servicios: [
        servicioMock({ key: 'gmail', nombre: 'Gmail', conectado: true }),
        servicioMock({ key: 'googlesheets', nombre: 'Google Sheets', conectado: false }),
        servicioMock({ key: 'googledrive', conectado: true }),
      ],
    });

    await envolver();

    await waitFor(() => expect(screen.getByTestId('apps-estado')).toBeTruthy());
    expect(screen.getByTestId('apps-estado').props.children).toBe('2 conectadas de 3');
    expect(screen.getByTestId('apps-grupo-chat').props.children).toBe('Para pedirle por chat');
    expect(screen.getByTestId('apps-grupo-fondo').props.children).toBe('Trabaja sola, de fondo');
    // Orden de pantalla: el grupo de fondo (Drive) va DESPUÉS de las apps de chat.
    const ids: string[] = [];
    const visitar = (n: any): void => {
      if (!n || typeof n === 'string') return;
      if (Array.isArray(n)) return n.forEach(visitar);
      if (n.props?.testID) ids.push(n.props.testID);
      visitar(n.children);
    };
    visitar(screen.toJSON());
    expect(ids.indexOf('app-gmail')).toBeLessThan(ids.indexOf('apps-grupo-fondo'));
    expect(ids.indexOf('apps-grupo-fondo')).toBeLessThan(ids.indexOf('app-googledrive'));
  });

  it('mapeo `apps` (control): sin ninguna app de fondo NO se pinta el rótulo del grupo vacío', async () => {
    jest.mocked(listarCatalogo).mockResolvedValue({
      status: 'ok',
      servicios: [servicioMock({ key: 'gmail', nombre: 'Gmail', conectado: true })],
    });

    await envolver();

    await waitFor(() => expect(screen.getByTestId('apps-estado').props.children).toBe('1 conectada de 1'));
    expect(screen.queryByTestId('apps-grupo-fondo')).toBeNull();
  });

  /**
   * 🔴 El `connectPath` se usa TAL CUAL como lo mandó el backend. Reconstruirlo en el cliente
   * ("`/composio/connect?service=` + key") duplicaría una regla que ya tiene dueño — y se rompería
   * con MercadoPago, que no es Composio y va por `/mp/connect`.
   */
  it('conectar pide el link con el connectPath del backend y abre ESA url', async () => {
    jest.mocked(listarCatalogo).mockResolvedValue({
      status: 'ok',
      servicios: [servicioMock({ key: 'mercadopago', nombre: 'Mercado Pago', kind: 'payments', connectPath: '/mp/connect' })],
    });

    await envolver();
    await waitFor(() => expect(screen.getByTestId('app-mercadopago-conectar')).toBeTruthy());

    await fireEvent.press(screen.getByTestId('app-mercadopago-conectar'));

    await waitFor(() => expect(pedirLinkDeVinculacion).toHaveBeenCalledWith('/mp/connect', { origen: 'app' }));
    await waitFor(() => expect(Linking.openURL).toHaveBeenCalledWith('https://connect.composio.dev/link/lk_abc'));
  });

  /**
   * 🔴 **Abrir el navegador NO es haber conectado.** El usuario puede autorizar, abandonar o fallar,
   * y la app no se entera de cuál de las tres. Pintar "Conectada" al volver sería afirmar un hecho
   * por haber iniciado la acción que lo produciría — el error que este repo ya pagó dos veces esta
   * semana. Lo correcto es re-preguntar y creerle al backend.
   */
  it('E1.7c (e): al terminar la vuelta relee el catálogo y pinta lo que diga el backend', async () => {
    jest.mocked(listarCatalogo)
      .mockResolvedValueOnce({ status: 'ok', servicios: [servicioMock({ conectado: false })] })
      .mockResolvedValue({ status: 'ok', servicios: [servicioMock({ conectado: true })] });
    const avisos = jest.spyOn(vuelta, 'alTerminarVueltaMercadoPago');

    await envolver();
    await waitFor(() => expect(screen.getByTestId('app-googledrive-conectar')).toBeTruthy());

    await act(async () => {
      avisos.mock.calls.at(-1)![0]();
    });

    await waitFor(() => expect(screen.getByTestId('app-googledrive-conectada')).toBeTruthy());
    avisos.mockRestore();
  });

  it('al volver del navegador re-consulta el catálogo y pinta lo que diga el backend', async () => {
    jest.mocked(listarCatalogo)
      .mockResolvedValueOnce({ status: 'ok', servicios: [servicioMock({ conectado: false })] })
      .mockResolvedValue({ status: 'ok', servicios: [servicioMock({ conectado: true })] });

    const volverAPrimerPlano = capturarListenerDeAppState();

    await envolver();
    await waitFor(() => expect(screen.getByTestId('app-googledrive-conectar')).toBeTruthy());

    // La app vuelve a primer plano — es lo que ocurre al cerrar el navegador.
    await act(async () => {
      volverAPrimerPlano();
    });

    await waitFor(() => expect(screen.getByTestId('app-googledrive-conectada')).toBeTruthy());
    expect(screen.queryByTestId('app-googledrive-conectar')).toBeNull();
  });

  it('un fallo al pedir el link se dice, no se traga', async () => {
    jest.mocked(pedirLinkDeVinculacion).mockRejectedValue(new Error('red'));

    await envolver();
    await waitFor(() => expect(screen.getByTestId('app-googledrive-conectar')).toBeTruthy());

    await fireEvent.press(screen.getByTestId('app-googledrive-conectar'));

    await waitFor(() => expect(screen.getByTestId('apps-error-vinculo')).toBeTruthy());
    expect(Linking.openURL).not.toHaveBeenCalled();
  });

  describe('desconectar', () => {
    function conectado(over: Partial<ServicioCatalogo> = {}) {
      return servicioMock({ conectado: true, capacidades: ['Crear archivo', 'Buscar archivo'], ...over });
    }

    /**
     * 🔴 **CONTROL POSITIVO (A8): capacidades que MIENTEN.** Gmail declara «Leer y buscar» en
     * `capabilities`, pero el conector sólo ejecuta `gmail_send`. La confirmación tiene que decir lo
     * que el conector HACE («enviar emails») y no lo que el catálogo viejo afirmaba. Si la pantalla
     * volviera a leer `capacidades`, este caso se pone rojo — verificado por efecto (ver `avance_`).
     */
    it('dice lo que el conector hace (acciones), no lo que dice capacidades', async () => {
      jest.mocked(listarCatalogo).mockResolvedValue({
        status: 'ok',
        servicios: [conectado({ key: 'gmail', nombre: 'Gmail', capacidades: ['Leer y buscar'], acciones: ['gmail_send'] })],
      });

      await envolver();
      await waitFor(() => expect(screen.getByTestId('app-gmail-desconectar')).toBeTruthy());
      await fireEvent.press(screen.getByTestId('app-gmail-desconectar'));

      await waitFor(() => expect(screen.getByTestId('app-gmail-baja-aviso')).toBeTruthy());
      const aviso = screen.getByTestId('app-gmail-baja-aviso');
      expect(aviso).toHaveTextContent('enviar emails', { exact: false });
      expect(aviso).not.toHaveTextContent('leer y buscar', { exact: false });
      // Y no desconectó nada todavía: falta confirmar.
      expect(desconectarServicio).not.toHaveBeenCalled();
    });

    /**
     * 🔴 **CONTROL NEGATIVO (A8): sin `acciones` la pantalla NO inventa capacidades.** Drive no
     * declara acciones (su módulo no tiene `TOOLS`), así que el aviso cae en la frase genérica. Aunque
     * `capacidades` diga «Crear archivo», ese texto no sale: la pantalla no lo lee.
     */
    it('sin acciones declaradas, dice la frase genérica y no reusa capacidades', async () => {
      jest.mocked(listarCatalogo).mockResolvedValue({ status: 'ok', servicios: [conectado({ acciones: [] })] });

      await envolver();
      await waitFor(() => expect(screen.getByTestId('app-googledrive-desconectar')).toBeTruthy());
      await fireEvent.press(screen.getByTestId('app-googledrive-desconectar'));

      await waitFor(() => expect(screen.getByTestId('app-googledrive-baja-aviso')).toBeTruthy());
      const aviso = screen.getByTestId('app-googledrive-baja-aviso');
      expect(aviso).toHaveTextContent('dejar de poder usar Google Drive', { exact: false });
      expect(aviso).not.toHaveTextContent('crear archivo', { exact: false });
      expect(desconectarServicio).not.toHaveBeenCalled();
    });

    /** Drive arrastra una consecuencia que no está en sus `capabilities`: la facturación. */
    it('avisa que las facturas dejan de archivarse al desconectar Drive', async () => {
      jest.mocked(listarCatalogo).mockResolvedValue({ status: 'ok', servicios: [conectado()] });

      await envolver();
      await waitFor(() => expect(screen.getByTestId('app-googledrive-desconectar')).toBeTruthy());
      await fireEvent.press(screen.getByTestId('app-googledrive-desconectar'));

      await waitFor(() => expect(screen.getByTestId('app-googledrive-baja-consecuencia')).toBeTruthy());
      expect(screen.getByTestId('app-googledrive-baja-consecuencia')).toHaveTextContent('facturas', { exact: false });
    });

    it('decir que no cierra la confirmación sin desconectar', async () => {
      jest.mocked(listarCatalogo).mockResolvedValue({ status: 'ok', servicios: [conectado()] });

      await envolver();
      await waitFor(() => expect(screen.getByTestId('app-googledrive-desconectar')).toBeTruthy());
      await fireEvent.press(screen.getByTestId('app-googledrive-desconectar'));
      await waitFor(() => expect(screen.getByTestId('app-googledrive-baja-no')).toBeTruthy());
      await fireEvent.press(screen.getByTestId('app-googledrive-baja-no'));

      await waitFor(() => expect(screen.queryByTestId('app-googledrive-confirmar-baja')).toBeNull());
      expect(desconectarServicio).not.toHaveBeenCalled();
      expect(screen.getByTestId('app-googledrive-conectada')).toBeTruthy();
    });

    /**
     * 🔴 **Que el DELETE devuelva ok NO es que la conexión ya no exista.** Se re-consulta el catálogo
     * y se pinta lo que diga `conectado`. Si el backend fallara a medias, pintar optimista dejaría al
     * usuario creyendo que desconectó algo que sigue vivo — y en una acción de seguridad, esa mentira
     * es la peor de todas.
     */
    it('al confirmar, re-consulta el catálogo y pinta lo que diga el backend', async () => {
      jest.mocked(listarCatalogo)
        .mockResolvedValueOnce({ status: 'ok', servicios: [conectado()] })
        .mockResolvedValue({ status: 'ok', servicios: [conectado({ conectado: false })] });

      await envolver();
      await waitFor(() => expect(screen.getByTestId('app-googledrive-desconectar')).toBeTruthy());
      await fireEvent.press(screen.getByTestId('app-googledrive-desconectar'));
      await waitFor(() => expect(screen.getByTestId('app-googledrive-baja-si')).toBeTruthy());
      await fireEvent.press(screen.getByTestId('app-googledrive-baja-si'));

      await waitFor(() => expect(desconectarServicio).toHaveBeenCalled());
      await waitFor(() => expect(screen.getByTestId('app-googledrive-conectar')).toBeTruthy());
      expect(screen.queryByTestId('app-googledrive-conectada')).toBeNull();
    });

    /** El endpoint todavía no existe (pedido al backend el 2026-07-21): eso se DICE, no se traga. */
    it('si el endpoint no está desplegado, lo dice en vez de fingir que desconectó', async () => {
      jest.mocked(listarCatalogo).mockResolvedValue({ status: 'ok', servicios: [conectado()] });
      jest.mocked(desconectarServicio).mockResolvedValue({ status: 'no_disponible' });

      await envolver();
      await waitFor(() => expect(screen.getByTestId('app-googledrive-desconectar')).toBeTruthy());
      await fireEvent.press(screen.getByTestId('app-googledrive-desconectar'));
      await waitFor(() => expect(screen.getByTestId('app-googledrive-baja-si')).toBeTruthy());
      await fireEvent.press(screen.getByTestId('app-googledrive-baja-si'));

      await waitFor(() => expect(screen.getByTestId('apps-error-vinculo')).toBeTruthy());
      // Y sigue mostrándose como conectada, que es la verdad.
      expect(screen.getByTestId('app-googledrive-conectada')).toBeTruthy();
    });
  });

  /**
   * 🔴 Invariante invertido con la convergencia a `MarcoGlass` (2026-07-21). Antes esta pantalla se
   * montaba dentro de `CapaFuncion`, que aportaba el título — así que `PantallaApps` NO podía
   * repetirlo. `CapaFuncion` se borró: ahora es esta misma pantalla la que trae su propio
   * `MarcoGlass`, así que el título tiene que aparecer — pero UNA sola vez, nunca duplicado por el
   * contenido propio.
   */
  describe('H5b — servicio destacado (llegada desde «Reconectar» de Mi día)', () => {
    const CATALOGO = [
      servicioMock({ key: 'googledrive', nombre: 'Google Drive' }),
      servicioMock({ key: 'gmail', nombre: 'Gmail', estado: 'caido' }),
      servicioMock({ key: 'mercadopago', nombre: 'MercadoPago' }),
    ];
    const orden = () => screen.getAllByTestId(/^app-[a-z]+$/).map((n) => n.props.testID as string);

    it('el servicio destacado va primero de su grupo; el resto conserva el orden', async () => {
      jest.mocked(listarCatalogo).mockResolvedValue({ status: 'ok', servicios: CATALOGO });
      render(
        <ThemeProvider>
          <PantallaApps servicioDestacado="mercadopago" />
        </ThemeProvider>,
      );
      await waitFor(() => expect(screen.getByTestId('app-mercadopago')).toBeTruthy());
      expect(orden()).toEqual(['app-mercadopago', 'app-gmail', 'app-googledrive']);
    });

    it('un destacado que NO está en el catálogo no rompe ni esconde filas', async () => {
      jest.mocked(listarCatalogo).mockResolvedValue({ status: 'ok', servicios: CATALOGO });
      render(
        <ThemeProvider>
          <PantallaApps servicioDestacado="lo-que-sea" />
        </ThemeProvider>,
      );
      await waitFor(() => expect(screen.getByTestId('app-gmail')).toBeTruthy());
      expect(orden()).toEqual(['app-gmail', 'app-mercadopago', 'app-googledrive']);
    });
  });

  it('SM-K4 · el orden de las filas es el del mapa aunque el servidor las mande en otro', async () => {
    // Orden de llegada = el que se vio en device (MP, Gmail, Calendar, Docs, Sheets, sin Drive en medio).
    jest.mocked(listarCatalogo).mockResolvedValue({
      status: 'ok',
      servicios: ['mercadopago', 'gmail', 'googlecalendar', 'googledocs', 'googlesheets', 'googledrive'].map((key) =>
        servicioMock({ key, nombre: key }),
      ),
    });
    render(
      <ThemeProvider>
        <PantallaApps />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('app-gmail')).toBeTruthy());
    expect(screen.getAllByTestId(/^app-[a-z]+$/).map((n) => n.props.testID as string)).toEqual([
      'app-gmail',
      'app-googlecalendar',
      'app-mercadopago',
      'app-googlesheets',
      'app-googledocs',
      'app-googledrive',
    ]);
  });

  it('una key que el mapa no conoce no se esconde: va al final de su grupo, en orden de llegada', async () => {
    jest.mocked(listarCatalogo).mockResolvedValue({
      status: 'ok',
      servicios: ['nueva', 'mercadopago', 'gmail'].map((key) => servicioMock({ key, nombre: key })),
    });
    render(
      <ThemeProvider>
        <PantallaApps />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('app-nueva')).toBeTruthy());
    expect(screen.getAllByTestId(/^app-[a-z]+$/).map((n) => n.props.testID as string)).toEqual([
      'app-gmail',
      'app-mercadopago',
      'app-nueva',
    ]);
  });

  it('el título "Apps conectadas" lo aporta el MarcoGlass propio, una sola vez', async () => {
    await envolver();
    expect(screen.getByTestId('glass-titulo').props.children).toBe('Apps conectadas');
    expect(screen.getAllByText('Apps conectadas')).toHaveLength(1);
  });
});

describe('PantallaApps — no pudo cargar (E1.33a)', () => {
  it.each([
    ['apps-no-disponible', () => jest.mocked(listarCatalogo).mockResolvedValueOnce({ status: 'no_disponible' })],
    ['apps-error', () => jest.mocked(listarCatalogo).mockRejectedValueOnce(new ApiError(500, 'error'))],
  ])('%s: ofrece probar de nuevo y la segunda lectura muestra las aplicaciones', async (testID, fallar) => {
    jest.mocked(listarCatalogo).mockReset().mockResolvedValue({ status: 'ok', servicios: [servicioMock()] });
    fallar();
    await envolver();

    await waitFor(() => expect(screen.getByTestId(testID)).toHaveTextContent('No pudimos cargar tus aplicaciones.'));
    expect(screen.queryByText(/todavía no está(n)? disponible/)).toBeNull();
    await fireEvent.press(screen.getByTestId(`${testID}-reintentar`));

    await waitFor(() => expect(screen.getByTestId('app-googledrive')).toBeTruthy());
    expect(screen.queryByTestId(testID)).toBeNull();
  });
});
