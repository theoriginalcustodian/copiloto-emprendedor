import { readFileSync } from 'fs';
import { join } from 'path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';

// Jest (jest-expo) -- describe/it/expect/jest son globales, no se importan de vitest.

/** Almacén en memoria -- mismo patrón que `useChat.test.ts` (`jest.mock('../../adapters/almacen')`):
 *  aísla la caché del CUIT de `AsyncStorage` real y deja controlar por test qué "ya conocía" la
 *  pantalla al montar. */
jest.mock('../../../adapters/almacen', () => ({
  almacenClave: {
    leer: jest.fn().mockResolvedValue(null),
    guardar: jest.fn().mockResolvedValue(undefined),
    borrar: jest.fn().mockResolvedValue(undefined),
  },
}));

/** Partial mock de `@copiloto/core`: sólo se reemplazan las 4 funciones de red de `afip.ts`.
 *  `ErrorValidacionFiscal` se conserva REAL (`...actual`) -- el componente hace
 *  `e instanceof ErrorValidacionFiscal`, así que un mock de la clase rompería ese chequeo. */
// SM-K1: `es_admin` sale de `useSession().me`. Por defecto admin (los tests previos ejercitan los dos
// ambientes); los de no-admin lo bajan a `false` explícitamente.
const mockSesion = { me: { es_admin: true } as { es_admin: boolean } | null };
jest.mock('../../auth', () => ({ useSession: () => mockSesion }));

jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    leerPerfil: jest.fn(),
    guardarPerfil: jest.fn(),
    conectarArca: jest.fn(),
    comprobarArca: jest.fn(),
    estadoAfip: jest.fn(),
    cambiarAmbiente: jest.fn(),
    guardarAjustesAfip: jest.fn(),
  };
});

import {
  ErrorValidacionFiscal,
  cambiarAmbiente,
  comprobarArca,
  conectarArca,
  estadoAfip,
  guardarAjustesAfip,
  guardarPerfil,
  leerPerfil,
  type EstadoAfip,
  type OnboardingProgreso,
  type PerfilFiscal,
} from '@copiloto/core';

import { almacenClave } from '../../../adapters/almacen';
import { ThemeProvider } from '../../../theme/ThemeProvider';
import { opcionesCondicionIva, PantallaAfipSetup } from './PantallaAfipSetup';

const CUIT = '20123456786';
const CUIT_FORMATEADO = '20-12345678-6';

function perfilMock(over: Partial<PerfilFiscal> = {}): PerfilFiscal {
  return {
    cuit: CUIT,
    razonSocial: 'Panadería Ana',
    domicilioComercial: 'Av. Siempre Viva 742',
    condicionIva: 'monotributo',
    ingresosBrutos: '123456',
    inicioActividades: '2020-01-15',
    puntoVenta: 3,
    guardarEnDrive: false,
    ...over,
  };
}

function onboardingMock(over: Partial<OnboardingProgreso> = {}): OnboardingProgreso {
  return { paso: 'iniciado', motivo: null, wsAutorizados: [], terminado: false, ok: false, ...over };
}

function estadoOk(over: Partial<EstadoAfip> = {}): { status: 'ok' } & EstadoAfip {
  return {
    status: 'ok',
    conectado: false,
    wsAutorizados: [],
    perfilCompleto: false,
    puedeFacturar: false,
    onboarding: null,
    ...over,
  };
}

async function montar() {
  return render(
    <ThemeProvider>
      <PantallaAfipSetup />
    </ThemeProvider>,
  );
}

/** Lleva el bloque "Conectar con ARCA" hasta el paso 3 (usuario + clave) -- pasa por el CUIT (paso 1)
 *  y la confirmación de identidad (paso 2). Deja al `screen` posicionado en paso 3. */
async function avanzarAPaso3() {
  await fireEvent.changeText(screen.getByTestId('afip-arca-cuit-input'), CUIT);
  await fireEvent.press(screen.getByTestId('afip-arca-paso-1-continuar'));
  await fireEvent.press(screen.getByTestId('afip-arca-paso-2-confirmar'));
}

async function completarFecha(dia = '15', mes = '01', anio = '2020') {
  await fireEvent.changeText(screen.getByTestId('afip-perfil-inicio-actividades-dia'), dia);
  await fireEvent.changeText(screen.getByTestId('afip-perfil-inicio-actividades-mes'), mes);
  await fireEvent.changeText(screen.getByTestId('afip-perfil-inicio-actividades-anio'), anio);
}

describe('PantallaAfipSetup', () => {
  beforeEach(() => {
    jest.mocked(almacenClave.leer).mockReset().mockResolvedValue(null);
    jest.mocked(almacenClave.guardar).mockReset().mockResolvedValue(undefined);
    jest.mocked(leerPerfil).mockReset();
    jest.mocked(guardarPerfil).mockReset();
    jest.mocked(conectarArca).mockReset();
    jest.mocked(comprobarArca).mockReset().mockResolvedValue({ status: 'ok', ok: true, workflowId: 'w2', mensaje: 'Comprobando.' });
    jest.mocked(estadoAfip).mockReset().mockResolvedValue(estadoOk());
    jest.mocked(cambiarAmbiente).mockReset().mockResolvedValue({ ok: true });
    jest.mocked(guardarAjustesAfip).mockReset().mockResolvedValue({ ok: true, guardarEnDrive: true });
  });

  // -----------------------------------------------------------------------------------------
  // Bloque 4 — copia en Drive. El estado se toma del backend, nunca del toque del usuario.
  // -----------------------------------------------------------------------------------------
  describe('copia en Drive', () => {
    async function montarConPerfil(guardarEnDrive: boolean) {
      jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
      jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock({ guardarEnDrive }) });
      await montar();
      await waitFor(() => expect(leerPerfil).toHaveBeenCalledWith(CUIT));
    }

    /** Lo que el lector de pantalla y el toque ven de una opción del toggle. */
    function opcion(valor: 'si' | 'no') {
      const el = screen.getByTestId(`afip-drive-toggle-opcion-${valor}`);
      return {
        deshabilitada: el.props.accessibilityState?.disabled === true,
        seleccionada: el.props.accessibilityState?.selected === true,
      };
    }

    /** Monta con Drive CONECTADO y espera a que el estado llegue y habilite el toggle. */
    async function montarConDrive(guardarEnDrive: boolean) {
      jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ driveConectado: true }));
      await montarConPerfil(guardarEnDrive);
      await waitFor(() => expect(opcion('si').deshabilitada).toBe(false));
    }

    it('refleja el valor que vino en el perfil', async () => {
      await montarConPerfil(true);
      expect(screen.getByTestId('afip-drive-toggle')).toBeTruthy();
      // Con el ajuste prendido se advierte que hace falta Drive conectado en Apps.
      expect(screen.getByTestId('afip-drive-requiere-conexion')).toBeTruthy();
    });

    it('prenderlo manda el ajuste con el CUIT del perfil', async () => {
      await montarConDrive(false);

      await fireEvent.press(screen.getByTestId('afip-drive-toggle-opcion-si'));

      await waitFor(() => expect(guardarAjustesAfip).toHaveBeenCalledWith(CUIT, true));
    });

    /**
     * 🔴 El caso que justifica que no haya actualización optimista. Un `UPDATE` sobre cero filas
     * "funciona" en SQL: si se pintara el toggle con lo que tocó el usuario, quedaría prendido en
     * pantalla sobre una base que no guardó nada, y el emprendedor creería tener sus facturas
     * archivándose. El 409 vuelve como VALOR justamente para poder distinguirlo.
     */
    it('el 409 no prende el toggle: explica que falta el perfil', async () => {
      await montarConDrive(false);
      jest.mocked(guardarAjustesAfip).mockResolvedValueOnce({
        ok: false, sinPerfil: true, mensaje: 'todavía no cargaste tus datos fiscales para ese CUIT',
      });

      await fireEvent.press(screen.getByTestId('afip-drive-toggle-opcion-si'));

      await waitFor(() => expect(screen.getByTestId('afip-drive-sin-perfil')).toBeTruthy());
      // Y el aviso de "necesitás Drive conectado" NO aparece: el ajuste sigue apagado.
      expect(screen.queryByTestId('afip-drive-requiere-conexion')).toBeNull();
    });

    it('un error de red se dice, no se traga', async () => {
      await montarConDrive(false);
      jest.mocked(guardarAjustesAfip).mockRejectedValueOnce(new Error('red'));

      await fireEvent.press(screen.getByTestId('afip-drive-toggle-opcion-si'));

      await waitFor(() => expect(screen.getByTestId('afip-drive-error')).toBeTruthy());
    });

    /**
     * 🔴 **`driveConectado` tiene TRES valores y cada uno dice algo distinto** (backend, 2026-07-21).
     *
     * El `null` —"no se pudo averiguar", Composio no respondió— NO se colapsa a `false`. Si se
     * colapsara, una caída ajena le diría *"conectá tu Drive"* a alguien que lo tiene conectado
     * hace meses: el rastro de una consulta fallida pisando el hecho, exactamente el bug que ya
     * pagamos con el alta de ARCA. Con `null` se mantiene el condicional genérico, que no afirma
     * nada sobre Drive.
     *
     * Los tres van en la misma tabla porque el riesgo real no es que un copy esté mal escrito: es
     * que dos estados terminen pintando lo mismo. Sólo un caso que los distinga puede detectarlo.
     */
    it.each([
      ['true → afirma que está conectado', true, 'afip-drive-conectado'],
      ['false → dice que NO lo está', false, 'afip-drive-desconectado'],
      ['null → no afirma nada (condicional genérico)', null, 'afip-drive-requiere-conexion'],
      ['undefined (backend viejo) → igual que null', undefined, 'afip-drive-requiere-conexion'],
    ])('drive_conectado %s', async (_caso, driveConectado, testIdEsperado) => {
      jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ driveConectado }));
      await montarConPerfil(true);

      await waitFor(() => expect(screen.getByTestId(testIdEsperado)).toBeTruthy());
      for (const otro of ['afip-drive-conectado', 'afip-drive-desconectado', 'afip-drive-requiere-conexion']) {
        if (otro !== testIdEsperado) expect(screen.queryByTestId(otro)).toBeNull();
      }
    });

    // SM-K3: con la copia en «no» y sin Drive el toggle está apagado — y tiene que decir POR QUÉ.
    it.each([
      ['false → dice que no está conectado', false, /no está conectado/],
      ['null → dice que no se pudo verificar', null, /no pudimos verificar/],
    ])('toggle apagado con drive_conectado %s', async (_caso, driveConectado, texto) => {
      jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ driveConectado }));
      await montarConPerfil(false);

      await waitFor(() => expect(screen.getByTestId('afip-drive-apagado-motivo')).toBeTruthy());
      expect(screen.getByTestId('afip-drive-apagado-motivo').props.children).toMatch(texto);
    });

    it('con Drive conectado el toggle no está apagado: no hay motivo que dar', async () => {
      jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ driveConectado: true }));
      await montarConPerfil(false);

      await waitFor(() => expect(screen.getByTestId('afip-drive-toggle')).toBeTruthy());
      expect(screen.queryByTestId('afip-drive-apagado-motivo')).toBeNull();
    });
  });

  // -----------------------------------------------------------------------------------------
  // DRIVETOGGLEMOBILE — sin Drive conectado el toggle queda apagado y NO interactivo (misma regla
  // que la web, `DRIVETOGGLE`). Antes el test PRESIONABA el toggle sin capacidad y pasaba: ejercitaba
  // un camino que no debería existir.
  // -----------------------------------------------------------------------------------------
  describe('DRIVETOGGLEMOBILE — la UI no ofrece una capacidad que el tenant no tiene', () => {
    async function montarSinCapacidad(driveConectado: boolean | null | undefined, guardarEnDrive = false) {
      jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ driveConectado }));
      jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
      jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock({ guardarEnDrive }) });
      await montar();
      await waitFor(() => expect(estadoAfip).toHaveBeenCalled());
      await waitFor(() => expect(leerPerfil).toHaveBeenCalledWith(CUIT));
    }

    const estado = (valor: 'si' | 'no') => {
      const el = screen.getByTestId(`afip-drive-toggle-opcion-${valor}`);
      return { deshabilitada: el.props.accessibilityState?.disabled === true, seleccionada: el.props.accessibilityState?.selected === true };
    };

    it.each([
      ['false (desconectado)', false],
      ['null (no se pudo verificar)', null],
      ['undefined (backend viejo)', undefined],
    ])('drive_conectado %s: las dos opciones quedan deshabilitadas y «No» seleccionada', async (_caso, valor) => {
      await montarSinCapacidad(valor);
      // Espera a que el estado ya haya llegado a la pantalla (el texto condicional sólo aparece con el perfil).
      await waitFor(() => expect(screen.getByTestId('afip-drive-toggle')).toBeTruthy());

      expect(estado('si').deshabilitada).toBe(true);
      expect(estado('no').deshabilitada).toBe(true);
      expect(estado('no').seleccionada).toBe(true);
      expect(estado('si').seleccionada).toBe(false);
    });

    it('presionar el toggle sin capacidad NO manda ningún ajuste', async () => {
      await montarSinCapacidad(false);

      await fireEvent.press(screen.getByTestId('afip-drive-toggle-opcion-si'));

      expect(guardarAjustesAfip).not.toHaveBeenCalled();
    });

    // Control positivo: con Drive conectado el MISMO toggle sí se habilita. Sin este caso, un
    // `disabled` siempre puesto pasaría los de arriba.
    it('control positivo — drive_conectado true: el toggle se habilita y presionarlo guarda', async () => {
      await montarSinCapacidad(true);
      await waitFor(() => expect(estado('si').deshabilitada).toBe(false));
      expect(estado('no').deshabilitada).toBe(false);

      await fireEvent.press(screen.getByTestId('afip-drive-toggle-opcion-si'));

      await waitFor(() => expect(guardarAjustesAfip).toHaveBeenCalledWith(CUIT, true));
    });

    // Caso MIXTO (DRIVETEXTOCOBERTURA en la web): la preferencia guardada es `true` y el tenant NO
    // tiene capacidad. El toggle ya está deshabilitado por otra razón, así que el único que le avisa
    // al usuario es el texto — y NO lo manda a «Apps» a conectar algo que hoy no puede escribir.
    it('preferencia guardada en true + sin capacidad: se pinta «No», avisa, y no manda a Apps', async () => {
      await montarSinCapacidad(false, true);

      await waitFor(() => expect(screen.getByTestId('afip-drive-desconectado')).toBeTruthy());
      expect(screen.getByTestId('afip-drive-desconectado')).toHaveTextContent(
        /La copia en Drive no está disponible por ahora/,
      );
      expect(screen.queryByText(/Conectalo en Apps|conectado en Apps/)).toBeNull();
      expect(estado('no').seleccionada).toBe(true);
      expect(estado('si').seleccionada).toBe(false);
    });

    it('control positivo del texto — preferencia true + CON capacidad: «Sí» seleccionada y sin aviso de «no disponible»', async () => {
      await montarSinCapacidad(true, true);

      await waitFor(() => expect(screen.getByTestId('afip-drive-conectado')).toBeTruthy());
      expect(estado('si').seleccionada).toBe(true);
      expect(screen.queryByText(/La copia en Drive no está disponible por ahora/)).toBeNull();
    });
  });

  // -----------------------------------------------------------------------------------------
  // Precarga del perfil.
  // -----------------------------------------------------------------------------------------
  it('precarga el perfil desde el CUIT cacheado al montar, bloquea el CUIT y no ofrece cambiarlo', async () => {
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });

    await montar();

    await waitFor(() => expect(leerPerfil).toHaveBeenCalledWith(CUIT));
    await waitFor(() => expect(screen.getByTestId('afip-perfil-cuit-fijo')).toHaveTextContent(CUIT_FORMATEADO));
    expect(screen.getByTestId('afip-perfil-razon-social-input').props.value).toBe('Panadería Ana');
    expect(screen.getByTestId('afip-perfil-domicilio-input').props.value).toBe('Av. Siempre Viva 742');
    expect(screen.getByTestId('afip-perfil-ingresos-brutos-input').props.value).toBe('123456');
    expect(screen.getByTestId('afip-perfil-punto-venta-input').props.value).toBe('3');
    // Bloqueado -- el CampoTexto editable del CUIT ya no está en el árbol.
    expect(screen.queryByTestId('afip-perfil-cuit-input')).toBeNull();
    // BL-V27: chip "Bloqueado" visible y CERO control que sugiera cambiar el CUIT vinculado.
    expect(screen.getByTestId('afip-perfil-cuit-bloqueado')).toHaveTextContent('Bloqueado');
    expect(screen.queryByTestId('afip-perfil-cuit-cambiar')).toBeNull();
  });

  it('SM-N44: si el CUIT cacheado no es del tenant, la caché se CORRIGE con `cuitVinculado` y el perfil se recarga con ése', async () => {
    const PROPIO = '20111111112';
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
    jest
      .mocked(estadoAfip)
      .mockResolvedValueOnce(estadoOk({ cuit: CUIT, conectado: false, cuitVinculado: PROPIO }))
      .mockResolvedValue(estadoOk({ cuit: PROPIO, conectado: true }));

    await montar();

    await waitFor(() => expect(almacenClave.guardar).toHaveBeenCalledWith(expect.any(String), PROPIO));
    await waitFor(() => expect(leerPerfil).toHaveBeenCalledWith(PROPIO));
    expect(almacenClave.guardar).not.toHaveBeenCalledWith(expect.any(String), CUIT);
  });

  it('SM-N44 control negativo: sin `cuitVinculado` la caché no se toca', async () => {
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
    jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ cuit: CUIT, conectado: true }));

    await montar();

    await waitFor(() => expect(leerPerfil).toHaveBeenCalledWith(CUIT));
    await waitFor(() => expect(estadoAfip).toHaveBeenCalled());
    expect(almacenClave.guardar).not.toHaveBeenCalled();
  });

  it('mapeo `afip`: con vínculo dice «ARCA vinculada · CUIT …» y sin vínculo NO lo afirma; label «Condición frente al IVA»', async () => {
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
    jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ conectado: true }));

    await montar();

    await waitFor(() => expect(screen.getByTestId('afip-estado-vinculo')).toBeTruthy());
    expect(screen.getByTestId('afip-estado-vinculo')).toHaveTextContent(`ARCA vinculada · CUIT ${CUIT_FORMATEADO}`);
    expect(screen.getByText('Condición frente al IVA')).toBeTruthy();
  });

  it('mapeo `afip` (control): sin credencial vinculada el encabezado de vínculo NO se dibuja', async () => {
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
    jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ conectado: false }));

    await montar();

    await waitFor(() => expect(screen.getByTestId('afip-perfil-cuit-fijo')).toBeTruthy());
    expect(screen.queryByTestId('afip-estado-vinculo')).toBeNull();
  });

  it('SM-E1: el selector de condición NO ofrece «Responsable inscripto» (daría 422) y dice por qué', async () => {
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
    jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ conectado: true }));

    await montar();

    await waitFor(() => expect(screen.getByTestId('afip-perfil-condicion-iva-aviso')).toBeTruthy());
    expect(screen.getByTestId('afip-perfil-condicion-iva-aviso')).toHaveTextContent(
      /Responsable inscripto todavía no está disponible/,
    );
    // Control del par: lo que SÍ se puede elegir sigue ahí, y un perfil guardado como RI la conserva.
    expect(opcionesCondicionIva('monotributo').map((o) => o.valor)).toEqual(['monotributo', 'exento']);
    expect(opcionesCondicionIva('responsable_inscripto').map((o) => o.valor)).toEqual([
      'monotributo',
      'responsable_inscripto',
      'exento',
    ]);
  });

  // -----------------------------------------------------------------------------------------
  // SM-N35 — categoría de monotributo.
  // -----------------------------------------------------------------------------------------
  it('SM-N35: la categoría se elige SOLO con monotributo, y viaja en el guardado', async () => {
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
    jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ conectado: true }));
    jest.mocked(guardarPerfil).mockResolvedValue({ status: 'ok', ok: true });

    await montar();
    await waitFor(() => expect(screen.getByTestId('afip-perfil-categoria-monotributo')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('afip-perfil-categoria-monotributo-opcion-A'));
    await fireEvent.press(screen.getByTestId('afip-perfil-guardar'));

    await waitFor(() => expect(guardarPerfil).toHaveBeenCalled());
    expect(jest.mocked(guardarPerfil).mock.calls[0]![0]).toMatchObject({ condicionIva: 'monotributo', categoriaMonotributo: 'A' });
  });

  it('SM-N35: NO elegir categoría sigue siendo válido (fail-soft): se guarda con null, sin bloquear', async () => {
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
    jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ conectado: true }));
    jest.mocked(guardarPerfil).mockResolvedValue({ status: 'ok', ok: true });

    await montar();
    await waitFor(() => expect(screen.getByTestId('afip-perfil-categoria-monotributo')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('afip-perfil-guardar'));

    await waitFor(() => expect(guardarPerfil).toHaveBeenCalled());
    expect(jest.mocked(guardarPerfil).mock.calls[0]![0].categoriaMonotributo).toBeNull();
  });

  it('SM-N35: una condición que no es monotributo no muestra el campo ni manda categoría', async () => {
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({
      status: 'ok',
      perfil: perfilMock({ condicionIva: 'exento', categoriaMonotributo: 'C' }),
    });
    jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ conectado: true }));
    jest.mocked(guardarPerfil).mockResolvedValue({ status: 'ok', ok: true });

    await montar();
    await waitFor(() => expect(screen.getByTestId('afip-perfil-condicion-iva')).toBeTruthy());
    expect(screen.queryByTestId('afip-perfil-categoria-monotributo')).toBeNull();
    await fireEvent.press(screen.getByTestId('afip-perfil-guardar'));
    await waitFor(() => expect(guardarPerfil).toHaveBeenCalled());
    expect(jest.mocked(guardarPerfil).mock.calls[0]![0].categoriaMonotributo).toBeNull();
  });

  it('sin CUIT cacheado, el CUIT del perfil arranca editable y sin datos precargados', async () => {
    await montar();

    expect(screen.getByTestId('afip-perfil-cuit-input').props.value).toBe('');
    expect(screen.queryByTestId('afip-perfil-cuit-fijo')).toBeNull();
    expect(leerPerfil).not.toHaveBeenCalled();
  });

  // -----------------------------------------------------------------------------------------
  // 422 de guardarPerfil -- pinta el campo correcto.
  // -----------------------------------------------------------------------------------------
  it('SM-N35: con la fecha de inicio incompleta NO se manda nada y se marca el campo (el 422 llegaría sin campo)', async () => {
    jest.mocked(guardarPerfil).mockClear();
    await montar();
    await fireEvent.changeText(screen.getByTestId('afip-perfil-cuit-input'), CUIT);
    await fireEvent.changeText(screen.getByTestId('afip-perfil-inicio-actividades-dia'), '01');
    await fireEvent.press(screen.getByTestId('afip-perfil-guardar'));

    await waitFor(() =>
      expect(screen.getByTestId('afip-perfil-inicio-actividades-error')).toHaveTextContent(
        'Completá la fecha entera (DD/MM/AAAA).',
      ),
    );
    expect(guardarPerfil).not.toHaveBeenCalled();

    // Control positivo: con la fecha cerrada el MISMO botón sí manda, y el aviso se va.
    jest.mocked(guardarPerfil).mockResolvedValue({ status: 'ok', ok: true });
    await completarFecha('01', '01', '2020');
    await fireEvent.press(screen.getByTestId('afip-perfil-guardar'));
    await waitFor(() => expect(guardarPerfil).toHaveBeenCalledTimes(1));
    expect(jest.mocked(guardarPerfil).mock.calls[0]![0].inicioActividades).toBe('2020-01-01');
    expect(screen.queryByTestId('afip-perfil-inicio-actividades-error')).toBeNull();
  });

  it('un 422 de guardarPerfil pinta CADA campo con SU mensaje, código del backend sin traducir', async () => {
    jest.mocked(guardarPerfil).mockRejectedValueOnce(
      new ErrorValidacionFiscal([
        { codigo: 'razon_social_vacia', campo: 'razon_social', mensaje: 'La razón social es obligatoria' },
        { codigo: 'domicilio_vacio', campo: 'domicilio_comercial', mensaje: 'Falta el domicilio comercial' },
      ]),
    );

    await montar();
    await fireEvent.changeText(screen.getByTestId('afip-perfil-cuit-input'), CUIT);
    await completarFecha();
    await fireEvent.press(screen.getByTestId('afip-perfil-guardar'));

    await waitFor(() =>
      expect(screen.getByTestId('afip-perfil-razon-social-error')).toHaveTextContent(
        'La razón social es obligatoria',
      ),
    );
    expect(screen.getByTestId('afip-perfil-domicilio-error')).toHaveTextContent('Falta el domicilio comercial');
    // Ningún otro campo se pinta -- el error es del CAMPO que lo trajo, no un banner genérico.
    expect(screen.queryByTestId('afip-perfil-ingresos-brutos-error')).toBeNull();
  });

  it('un 409 cuit_no_vinculado (K-02) pinta el error sobre el campo CUIT y deja el formulario editable', async () => {
    jest.mocked(guardarPerfil).mockRejectedValueOnce(
      new ErrorValidacionFiscal([
        { codigo: 'cuit_no_vinculado', campo: 'cuit', mensaje: 'Ese CUIT no está vinculado a tu clave fiscal.' },
      ]),
    );

    await montar();
    await fireEvent.changeText(screen.getByTestId('afip-perfil-cuit-input'), CUIT);
    await completarFecha();
    await fireEvent.press(screen.getByTestId('afip-perfil-guardar'));

    await waitFor(() =>
      expect(screen.getByTestId('afip-perfil-cuit-error')).toHaveTextContent(
        'Ese CUIT no está vinculado a tu clave fiscal.',
      ),
    );
    // No se re-bloquea: el usuario puede corregir el CUIT y reintentar.
    expect(screen.getByTestId('afip-perfil-cuit-input')).toBeTruthy();
    expect(screen.queryByTestId('afip-perfil-cuit-fijo')).toBeNull();
  });

  // -----------------------------------------------------------------------------------------
  // Flujo de 3 pasos de ARCA.
  // -----------------------------------------------------------------------------------------
  it('el flujo de ARCA NO muestra el campo de clave antes del paso 3', async () => {
    await montar();

    // Paso 1 -- sólo CUIT, sin clave.
    expect(screen.getByTestId('afip-arca-paso-1')).toBeTruthy();
    expect(screen.queryByTestId('afip-arca-clave-campo-input')).toBeNull();

    await fireEvent.changeText(screen.getByTestId('afip-arca-cuit-input'), CUIT);
    await fireEvent.press(screen.getByTestId('afip-arca-paso-1-continuar'));

    // Paso 2 -- confirmación de identidad, todavía sin clave.
    expect(screen.getByTestId('afip-arca-paso-2')).toHaveTextContent(CUIT_FORMATEADO, { exact: false });
    expect(screen.queryByTestId('afip-arca-clave-campo-input')).toBeNull();

    await fireEvent.press(screen.getByTestId('afip-arca-paso-2-confirmar'));

    // Paso 3 -- recién ahí aparece la clave.
    expect(screen.getByTestId('afip-arca-clave-campo-input')).toBeTruthy();
    expect(screen.getByTestId('afip-arca-clave-aviso')).toHaveTextContent(
      'Tu clave fiscal no se guarda. Se usa una sola vez para vincular tu cuenta con ARCA y se descarta.',
      { exact: false },
    );
    expect(screen.getByTestId('afip-arca-clave-aviso')).toHaveTextContent('Tiene que ser de nivel 3.', { exact: false });
    expect(screen.getByTestId('afip-arca-clave-aviso')).toHaveTextContent('No se emite ninguna factura.', { exact: false });
    expect(screen.queryByTestId('afip-arca-usuario-input')).toBeNull();
  });

  // -----------------------------------------------------------------------------------------
  // La clave fiscal NO sobrevive al submit.
  // -----------------------------------------------------------------------------------------
  it('la clave fiscal se limpia del estado apenas se envía -- no sobrevive al submit', async () => {
    jest.mocked(conectarArca).mockReturnValueOnce(new Promise(() => {})); // nunca resuelve en este test

    await montar();
    await avanzarAPaso3();

    await fireEvent.changeText(screen.getByTestId('afip-arca-clave-campo-input'), 'miClaveFiscalSecreta');
    await fireEvent.press(screen.getByTestId('afip-arca-vincular'));

    // Se mandó CON la clave real...
    expect(conectarArca).toHaveBeenCalledWith(
      expect.objectContaining({ cuit: CUIT, usuario: CUIT, claveFiscal: 'miClaveFiscalSecreta' }),
    );
    // ...pero el campo en pantalla (espejo del estado del componente) ya no la tiene.
    expect(screen.getByTestId('afip-arca-clave-campo-input').props.value).toBe('');
  });

  // -----------------------------------------------------------------------------------------
  // Polling: muestra el paso y PARA al terminar.
  // -----------------------------------------------------------------------------------------
  it('el polling muestra el paso real y se DETIENE cuando el onboarding termina', async () => {
    jest.useFakeTimers();
    try {
      jest.mocked(conectarArca).mockResolvedValueOnce({ status: 'ok', ok: true, workflowId: 'w1', mensaje: 'ok' });
      jest
        .mocked(estadoAfip)
        // La primera es la del montaje, sin CUIT guardado.
        .mockResolvedValueOnce(estadoOk({ cuit: null }))
        .mockResolvedValueOnce(estadoOk({ onboarding: onboardingMock({ paso: 'dando_de_alta' }) }))
        .mockResolvedValueOnce(
          estadoOk({ conectado: true, onboarding: onboardingMock({ paso: 'habilitado', terminado: true, ok: true }) }),
        );

      await montar();
      await avanzarAPaso3();
      await fireEvent.changeText(screen.getByTestId('afip-arca-clave-campo-input'), 'clave123');

      await act(async () => {
        await fireEvent.press(screen.getByTestId('afip-arca-vincular'));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByTestId('afip-arca-progreso-paso')).toHaveTextContent(
        'Dando de alta tu cuenta en el portal de ARCA',
        { exact: false },
      );

      await act(async () => {
        jest.advanceTimersByTime(3000);
        await Promise.resolve();
        await Promise.resolve();
      });

      // Terminó: ya no hay vista de progreso, y el bloque muestra el resumen "conectado".
      expect(screen.queryByTestId('afip-arca-progreso')).toBeNull();
      expect(screen.getByTestId('afip-arca-conectado')).toBeTruthy();
      expect(estadoAfip).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  // -----------------------------------------------------------------------------------------
  // El HECHO (hay credencial) gana sobre el RASTRO (cómo terminó el último intento).
  // -----------------------------------------------------------------------------------------
  it('un alta fallida NO tapa una vinculación que ya existe', async () => {
    // El caso real (2026-07-21): el operador estaba vinculado desde hacía horas, intentó un re-alta,
    // ARCA le rechazó la clave, y la pantalla pasó a mostrar SÓLO el error. Lo reportó como "me
    // figura como si estuviera desconectado de ARCA" -- y encima lo empujaba a reintentar un alta
    // que no necesitaba, gastando intentos contra el bloqueo de clave de ARCA.
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
    jest.mocked(estadoAfip).mockResolvedValue(
      estadoOk({
        conectado: true,
        ambiente: 'dev',
        perfilCompleto: true,
        puedeFacturar: true,
        onboarding: onboardingMock({ paso: 'fallido', terminado: true, motivo: 'se interrumpió' }),
      }),
    );

    await montar();

    // Manda el estado real...
    expect(await screen.findByTestId('afip-arca-conectado')).toBeTruthy();
    // ...y el fallo sigue estando, como nota secundaria: quien tipeó su clave merece saber que no
    // prendió. Esconderlo sería el error espejo del que se está arreglando.
    expect(screen.getByTestId('afip-arca-conectado-aviso-fallo')).toBeTruthy();
    // Lo que NO puede pasar: que el bloque quede tomado por la vista de error.
    expect(screen.queryByTestId('afip-arca-progreso-fallido')).toBeNull();
  });

  it('sin credencial, un alta fallida SÍ es el estado del bloque', async () => {
    // El control del test anterior: si el `!conectado` estuviera de más, este caso -- el usuario que
    // nunca se vinculó y cuyo primer intento falló -- se quedaría sin ver el error en ningún lado.
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
    jest.mocked(estadoAfip).mockResolvedValue(
      estadoOk({
        conectado: false,
        onboarding: onboardingMock({ paso: 'fallido', terminado: true, motivo: 'se interrumpió' }),
      }),
    );

    await montar();

    expect(await screen.findByTestId('afip-arca-progreso-fallido')).toBeTruthy();
    expect(screen.queryByTestId('afip-arca-conectado')).toBeNull();
  });

  it.each([
    ['dato', /dato que cargaste/],
    ['servicio', /problema del servicio/],
    ['desconocida', /No pudimos determinar/],
  ] as const)('SM-K3: el fallo del alta nombra la causa «%s»', async (causa, texto) => {
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
    jest.mocked(estadoAfip).mockResolvedValue(
      estadoOk({ conectado: false, onboarding: onboardingMock({ paso: 'fallido', terminado: true, motivo: 'x', causa }) }),
    );
    await montar();
    expect(await screen.findByText(texto)).toBeTruthy();
  });

  it.each([
    ['dato', 'Corregir mis datos', 'afip-arca-rehacer', 'afip-arca-paso-1'],
    ['servicio', 'Reintentar', 'afip-arca-rehacer', 'afip-arca-paso-3'],
    ['desconocida', 'Rehacer', 'afip-arca-rehacer', 'afip-arca-paso-1'],
  ] as const)('SM-K3: la acción sigue a la causa «%s» (botón «%s», cae en %s)', async (causa, etiqueta, boton, paso) => {
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
    jest.mocked(estadoAfip).mockResolvedValue(
      estadoOk({ conectado: false, onboarding: onboardingMock({ paso: 'fallido', terminado: true, motivo: 'x', causa }) }),
    );
    await montar();
    await screen.findByTestId('afip-arca-progreso-fallido');
    expect(screen.getByTestId(boton)).toHaveTextContent(etiqueta);
    await fireEvent.press(screen.getByTestId(boton));
    expect(await screen.findByTestId(paso)).toBeTruthy();
  });

  it('SM-K3: sin causa (backend viejo) no se afirma ninguna', async () => {
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
    jest.mocked(estadoAfip).mockResolvedValue(
      estadoOk({ conectado: false, onboarding: onboardingMock({ paso: 'fallido', terminado: true, motivo: 'x' }) }),
    );
    await montar();
    await screen.findByTestId('afip-arca-progreso-fallido');
    expect(screen.queryByText(/dato que cargaste|problema del servicio|No pudimos determinar/)).toBeNull();
  });

  // -----------------------------------------------------------------------------------------
  // Corte honesto a los 10 minutos.
  // -----------------------------------------------------------------------------------------
  it('corta el polling a los 40 minutos y ofrece reintentar -- nunca un spinner infinito', async () => {
    jest.useFakeTimers();
    try {
      jest.mocked(conectarArca).mockResolvedValueOnce({ status: 'ok', ok: true, workflowId: 'w1', mensaje: 'ok' });
      jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ onboarding: onboardingMock({ paso: 'dando_de_alta' }) }));

      await montar();
      await avanzarAPaso3();
      await fireEvent.changeText(screen.getByTestId('afip-arca-clave-campo-input'), 'clave123');

      await act(async () => {
        await fireEvent.press(screen.getByTestId('afip-arca-vincular'));
        await Promise.resolve();
        await Promise.resolve();
      });

      await act(async () => {
        jest.advanceTimersByTime(40 * 60 * 1000);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByTestId('afip-arca-progreso-tardando')).toBeTruthy();
      expect(screen.getByTestId('afip-arca-reintentar')).toBeTruthy();
      // Nunca "terminado": el estado real seguía en `dando_de_alta` -- esto es un CORTE, no un éxito.
      expect(screen.queryByTestId('afip-arca-conectado')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  // -----------------------------------------------------------------------------------------
  // SM-N55 -- `paso=consulta_no_disponible`: un alta que NO se pudo consultar no es un alta lenta.
  // Los dos caminos en el mismo bloque: con uno solo no se distingue "leo el paso nuevo" de
  // "cambié el texto para todos".
  // -----------------------------------------------------------------------------------------
  async function vincularYEsperar(ms: number) {
    await montar();
    await avanzarAPaso3();
    await fireEvent.changeText(screen.getByTestId('afip-arca-clave-campo-input'), 'clave123');
    await act(async () => {
      await fireEvent.press(screen.getByTestId('afip-arca-vincular'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      jest.advanceTimersByTime(ms);
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('SM-N55: con `consulta_no_disponible` corta el polling y dice «no pude consultar», no «está tardando»', async () => {
    jest.useFakeTimers();
    try {
      jest.mocked(conectarArca).mockResolvedValueOnce({ status: 'ok', ok: true, workflowId: 'w1', mensaje: 'ok' });
      jest
        .mocked(estadoAfip)
        .mockResolvedValue(estadoOk({ onboarding: onboardingMock({ paso: 'consulta_no_disponible' }) }));

      await vincularYEsperar(3_000);

      expect(screen.getByTestId('afip-arca-progreso-no-consulta')).toHaveTextContent('No pude consultar', {
        exact: false,
      });
      expect(screen.queryByTestId('afip-arca-progreso-tardando')).toBeNull();
      expect(screen.getByTestId('afip-arca-reintentar')).toBeTruthy();

      // El polling se detuvo de verdad: pasar los 40 min NO cambia el aviso ni vuelve a consultar.
      const llamadas = jest.mocked(estadoAfip).mock.calls.length;
      await act(async () => {
        jest.advanceTimersByTime(40 * 60 * 1000);
        await Promise.resolve();
      });
      expect(jest.mocked(estadoAfip).mock.calls.length).toBe(llamadas);
      expect(screen.queryByTestId('afip-arca-progreso-tardando')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('SM-N55 (control positivo): el alta que de verdad está en curso sigue pollenado y termina en «está tardando»', async () => {
    jest.useFakeTimers();
    try {
      jest.mocked(conectarArca).mockResolvedValueOnce({ status: 'ok', ok: true, workflowId: 'w1', mensaje: 'ok' });
      jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ onboarding: onboardingMock({ paso: 'dando_de_alta' }) }));

      await vincularYEsperar(3_000);
      // En curso: muestra el paso, NO el aviso de consulta caída.
      expect(screen.getByTestId('afip-arca-progreso-paso')).toBeTruthy();
      expect(screen.queryByTestId('afip-arca-progreso-no-consulta')).toBeNull();

      await act(async () => {
        jest.advanceTimersByTime(40 * 60 * 1000);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByTestId('afip-arca-progreso-tardando')).toBeTruthy();
      expect(screen.queryByTestId('afip-arca-progreso-no-consulta')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  // -----------------------------------------------------------------------------------------
  // Bloque de ambiente -- modo degradado.
  // -----------------------------------------------------------------------------------------
  /**
   * 🔴 `ambientesVinculados` ausente significa **"no sé"**, no "no hay ninguno". La diferencia decide
   * si se muestra un selector o si la pantalla admite que no sabe — y mostrar un selector con
   * ambientes inventados llevaría al usuario a tocar un switch que después falla.
   */
  it('sin `ambientesVinculados` NO inventa un selector: dice que no sabe', async () => {
    // El mock por defecto (`estadoOk()`) no trae el campo.
    await montar();

    expect(screen.getByTestId('afip-ambiente-no-disponible')).toHaveTextContent(
      'Todavía no sabemos qué ambientes tenés vinculados',
      { exact: false },
    );
    expect(screen.queryByTestId('afip-ambiente-lista')).toBeNull();
  });

  it('con dos ambientes vinculados, el activo dice "Activo" y el otro se puede USAR', async () => {
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
    jest.mocked(estadoAfip).mockResolvedValue({
      ...estadoOk(),
      ambiente: 'dev',
      ambientesVinculados: ['dev', 'prod'],
    });

    await montar();

    await waitFor(() => expect(screen.getByTestId('afip-ambiente-lista')).toBeTruthy());
    expect(screen.getByTestId('afip-ambiente-dev')).toHaveTextContent('Activo', { exact: false });
    // 🔴 El no-activo tiene que ser TOCABLE. Una etiqueta muerta que diga "Vinculado" es
    // indistinguible de una función rota: el usuario ve que su otro ambiente existe y no encuentra
    // cómo pasarse a él.
    expect(screen.getByTestId('afip-ambiente-prod-usar')).toBeTruthy();
  });

  it('un ambiente NO vinculado ofrece vincularlo, no "usarlo"', async () => {
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
    jest.mocked(estadoAfip).mockResolvedValue({
      ...estadoOk(),
      ambiente: 'dev',
      ambientesVinculados: ['dev'],
    });

    await montar();

    await waitFor(() => expect(screen.getByTestId('afip-ambiente-lista')).toBeTruthy());
    expect(screen.getByTestId('afip-ambiente-prod-vincular')).toBeTruthy();
    expect(screen.queryByTestId('afip-ambiente-prod-usar')).toBeNull();
  });

  it('SM-K1: un NO admin no ve Homologación y su primer vínculo manda ambiente prod EXPLÍCITO', async () => {
    mockSesion.me = { es_admin: false };
    try {
      jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
      jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
      jest.mocked(estadoAfip).mockResolvedValue({ ...estadoOk(), ambientesVinculados: [] });
      jest.mocked(conectarArca).mockReturnValueOnce(new Promise(() => {}));

      await montar();
      await waitFor(() => expect(screen.getByTestId('afip-ambiente-lista')).toBeTruthy());
      expect(screen.queryByTestId('afip-ambiente-dev-vincular')).toBeNull();
      expect(screen.queryByTestId('afip-ambiente-dev')).toBeNull();
      expect(screen.getByTestId('afip-ambiente-prod-vincular')).toBeTruthy();

      await avanzarAPaso3();
      await fireEvent.changeText(screen.getByTestId('afip-arca-clave-campo-input'), 'x');
      await fireEvent.press(screen.getByTestId('afip-arca-vincular'));
      expect(conectarArca).toHaveBeenCalledWith(expect.objectContaining({ ambiente: 'prod' }));
    } finally {
      mockSesion.me = { es_admin: true };
    }
  });

  it('SM-K1: un admin sigue viendo Homologación', async () => {
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
    jest.mocked(estadoAfip).mockResolvedValue({ ...estadoOk(), ambiente: 'prod', ambientesVinculados: ['prod'] });
    await montar();
    await waitFor(() => expect(screen.getByTestId('afip-ambiente-dev-vincular')).toBeTruthy());
  });

  it('SM-K2: el recuadro ENTERO de un ambiente no vinculado es lo tocable, y el formulario dice a cuál vincula', async () => {
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
    jest.mocked(estadoAfip).mockResolvedValue({
      ...estadoOk(),
      ambiente: 'dev',
      ambientesVinculados: ['dev'],
    });

    await montar();

    await waitFor(() => expect(screen.getByTestId('afip-ambiente-lista')).toBeTruthy());
    // El testID del recuadro es el del Pressable: el nombre del ambiente está DENTRO de lo tocable.
    expect(within(screen.getByTestId('afip-ambiente-prod-vincular')).getByText('Producción')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('afip-ambiente-prod-vincular'));
    expect(screen.getByText(/Vas a vincular en Producción/)).toBeTruthy();
  });

  it('tocar "Usar este" llama a cambiarAmbiente con el ambiente elegido', async () => {
    jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
    jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock() });
    jest.mocked(estadoAfip).mockResolvedValue({
      ...estadoOk(),
      ambiente: 'dev',
      ambientesVinculados: ['dev', 'prod'],
    });
    jest.mocked(cambiarAmbiente).mockResolvedValue({ ok: true });

    await montar();
    await waitFor(() => expect(screen.getByTestId('afip-ambiente-prod-usar')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('afip-ambiente-prod-usar'));

    await waitFor(() => expect(cambiarAmbiente).toHaveBeenCalledWith(CUIT, 'prod'));
  });

  // -----------------------------------------------------------------------------------------
  // E1.33c — la primera carga: se dice cuando no se pudo leer, y se le pregunta al servidor el
  // CUIT de la cuenta en un teléfono que no lo tiene guardado.
  // -----------------------------------------------------------------------------------------
  describe('E1.33c — la primera carga', () => {
    const PROPIO = '20111111112';
    const sinRed = () => new Error('Network request failed');

    function pendiente<T>() {
      let resolver!: (v: T) => void;
      let rechazar!: (e: Error) => void;
      const promesa = new Promise<T>((res, rej) => {
        resolver = res;
        rechazar = rej;
      });
      return { promesa, resolver, rechazar };
    }
    type Estado = Awaited<ReturnType<typeof estadoAfip>>;
    type Perfil = Awaited<ReturnType<typeof leerPerfil>>;
    const perfilOk = (): Perfil => ({ status: 'ok', perfil: perfilMock() });

    function conCuitGuardado() {
      jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
      jest.mocked(leerPerfil).mockResolvedValue(perfilOk());
      jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ cuit: CUIT, conectado: true }));
    }

    const aviso = () => screen.findByTestId('afip-carga-error');
    const reintentar = () => fireEvent.press(screen.getByTestId('afip-carga-error-reintentar'));

    function esperarSinFormulario() {
      for (const id of ['afip-bloque-perfil', 'afip-perfil-botones', 'afip-perfil-error', 'afip-bloque-arca']) {
        expect(screen.queryByTestId(id)).toBeNull();
      }
    }

    async function esperarFormularioCargado() {
      await waitFor(() => expect(screen.getByTestId('afip-perfil-razon-social-input').props.value).toBe('Panadería Ana'));
      expect(screen.queryByTestId('afip-carga-error')).toBeNull();
    }

    it('(c) falla el perfil: el aviso, sin formulario y sin pedir el estado', async () => {
      conCuitGuardado();
      jest.mocked(leerPerfil).mockRejectedValue(sinRed());
      await montar();
      expect(await aviso()).toHaveTextContent('No pudimos cargar tu configuración de ARCA.');
      esperarSinFormulario();
      expect(estadoAfip).not.toHaveBeenCalled();
    });

    it('(d) falla el estado: el mismo aviso, sin nada que ofrezca vincular', async () => {
      conCuitGuardado();
      jest.mocked(estadoAfip).mockRejectedValue(sinRed());
      await montar();
      await aviso();
      esperarSinFormulario();
    });

    it('(e) «Probar de nuevo» con las dos bien: el formulario con los datos, también la fecha', async () => {
      conCuitGuardado();
      jest.mocked(leerPerfil).mockRejectedValueOnce(sinRed());
      await montar();
      await aviso();
      await reintentar();
      await esperarFormularioCargado();
      expect(screen.getByTestId('afip-perfil-inicio-actividades-dia').props.value).toBe('15');
      expect(screen.getByTestId('afip-perfil-inicio-actividades-anio').props.value).toBe('2020');
    });

    it('(f) falla otra vez: el aviso sigue mientras espera y el botón vuelve a estar disponible', async () => {
      conCuitGuardado();
      const segunda = pendiente<Estado>();
      jest.mocked(estadoAfip).mockRejectedValueOnce(sinRed()).mockReturnValueOnce(segunda.promesa);
      await montar();
      await aviso();
      await reintentar();
      await waitFor(() => expect(estadoAfip).toHaveBeenCalledTimes(2));
      expect(screen.getByTestId('afip-carga-error')).toBeTruthy();
      expect(screen.getByText('Probando…')).toBeTruthy();
      await act(async () => {
        segunda.rechazar(sinRed());
      });
      expect(screen.getByTestId('afip-carga-error')).toBeTruthy();
      expect(screen.getByText('Probar de nuevo')).toBeTruthy();
    });

    it('(g) falla el guardado: «No pudimos guardar tu perfil», con lo escrito', async () => {
      conCuitGuardado();
      jest.mocked(guardarPerfil).mockRejectedValue(sinRed());
      await montar();
      await esperarFormularioCargado();
      await fireEvent.changeText(screen.getByTestId('afip-perfil-razon-social-input'), 'Otra razón');
      await fireEvent.press(screen.getByTestId('afip-perfil-guardar'));
      expect(await screen.findByTestId('afip-perfil-error')).toHaveTextContent(/No pudimos guardar tu perfil/);
      expect(screen.getByTestId('afip-perfil-razon-social-input').props.value).toBe('Otra razón');
    });

    it('(h) después de una carga buena, un fallo del estado al guardar no tapa el formulario', async () => {
      conCuitGuardado();
      jest.mocked(guardarPerfil).mockResolvedValue({ status: 'ok' } as Awaited<ReturnType<typeof guardarPerfil>>);
      await montar();
      await esperarFormularioCargado();
      jest.mocked(estadoAfip).mockRejectedValue(sinRed());
      await fireEvent.press(screen.getByTestId('afip-perfil-guardar'));
      await waitFor(() => expect(estadoAfip).toHaveBeenCalledTimes(2));
      expect(screen.queryByTestId('afip-carga-error')).toBeNull();
      expect(screen.getByTestId('afip-perfil-botones')).toBeTruthy();
    });

    it('(i) perfil `no_disponible`: el texto de hoy, sin el aviso nuevo', async () => {
      conCuitGuardado();
      jest.mocked(leerPerfil).mockResolvedValue({ status: 'no_disponible' });
      await montar();
      expect(await screen.findByTestId('afip-perfil-no-disponible')).toBeTruthy();
      expect(screen.queryByTestId('afip-carga-error')).toBeNull();
    });

    it('(i) estado `no_disponible`: tampoco hay aviso', async () => {
      conCuitGuardado();
      jest.mocked(estadoAfip).mockResolvedValue({ status: 'no_disponible' });
      await montar();
      await waitFor(() =>
        expect(screen.getByTestId('afip-ambiente-no-disponible')).toHaveTextContent(
          'La configuración de ARCA todavía no está disponible.',
        ),
      );
      expect(screen.queryByTestId('afip-carga-error')).toBeNull();
    });

    it.each(['perfil', 'estado'])(
      '(j) CUIT ajeno guardado y falla la segunda lectura del %s: aviso; el reintento va sólo con el vinculado',
      async (cual) => {
        let guardado = CUIT;
        jest.mocked(almacenClave.leer).mockImplementation(async () => guardado);
        jest.mocked(almacenClave.guardar).mockImplementation(async (_clave, valor) => {
          guardado = valor;
        });
        jest.mocked(leerPerfil).mockResolvedValue(perfilOk());
        const ajeno = estadoOk({ cuit: CUIT, conectado: false, cuitVinculado: PROPIO });
        const propio = estadoOk({ cuit: PROPIO, conectado: true });
        jest.mocked(estadoAfip).mockResolvedValueOnce(ajeno).mockResolvedValue(propio);
        if (cual === 'perfil') {
          jest.mocked(leerPerfil).mockResolvedValueOnce(perfilOk()).mockRejectedValueOnce(sinRed());
        } else {
          jest.mocked(estadoAfip).mockReset().mockResolvedValueOnce(ajeno).mockRejectedValueOnce(sinRed()).mockResolvedValue(propio);
        }
        await montar();
        await aviso();
        esperarSinFormulario();

        jest.mocked(leerPerfil).mockClear();
        jest.mocked(estadoAfip).mockClear();
        await reintentar();
        await esperarFormularioCargado();
        expect(jest.mocked(leerPerfil).mock.calls).toEqual([[PROPIO]]);
        expect(jest.mocked(estadoAfip).mock.calls).toEqual([[PROPIO]]);
      },
    );

    it('(k) sin CUIT guardado y con la cuenta vinculada: CUIT fijo, perfil, «ARCA vinculada» y queda guardado', async () => {
      jest.mocked(leerPerfil).mockResolvedValue(perfilOk());
      jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ cuit: CUIT, conectado: true }));
      await montar();
      await esperarFormularioCargado();
      expect(screen.getByTestId('afip-perfil-cuit-fijo')).toHaveTextContent(CUIT_FORMATEADO);
      expect(screen.getByTestId('afip-estado-vinculo')).toHaveTextContent(`ARCA vinculada · CUIT ${CUIT_FORMATEADO}`);
      expect(jest.mocked(estadoAfip).mock.calls).toEqual([[undefined]]);
      expect(almacenClave.guardar).toHaveBeenCalledWith(expect.any(String), CUIT);
    });

    it('(k) con `conectado:false` se muestra igual y no se guarda', async () => {
      jest.mocked(leerPerfil).mockResolvedValue(perfilOk());
      jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ cuit: CUIT, conectado: false }));
      await montar();
      await esperarFormularioCargado();
      expect(screen.getByTestId('afip-perfil-cuit-fijo')).toHaveTextContent(CUIT_FORMATEADO);
      expect(almacenClave.guardar).not.toHaveBeenCalled();
    });

    it('(l) `cuit: null`: el formulario vacío y editable, sin aviso y sin guardar nada', async () => {
      jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ cuit: null }));
      await montar();
      expect(await screen.findByTestId('afip-perfil-cuit-input')).toBeTruthy();
      expect(screen.getByTestId('afip-perfil-razon-social-input').props.value).toBe('');
      expect(screen.queryByTestId('afip-carga-error')).toBeNull();
      expect(screen.queryByTestId('afip-drive-apagado-motivo')).toBeNull();
      expect(leerPerfil).not.toHaveBeenCalled();
      expect(almacenClave.guardar).not.toHaveBeenCalled();
    });

    it('(m) mientras el servidor no contesta: el indicador y ningún campo', async () => {
      const estado = pendiente<Estado>();
      jest.mocked(estadoAfip).mockReturnValue(estado.promesa);
      await montar();
      expect(screen.getByTestId('afip-cargando')).toBeTruthy();
      expect(screen.queryByTestId('afip-perfil-cuit-input')).toBeNull();
      expect(screen.queryByTestId('afip-arca-cuit-input')).toBeNull();
      await act(async () => {
        estado.resolver(estadoOk({ cuit: null }));
      });
      expect(screen.queryByTestId('afip-cargando')).toBeNull();
      expect(screen.getByTestId('afip-perfil-cuit-input')).toBeTruthy();
    });

    it('(n) falla la pregunta por la cuenta: el aviso; al reintentar, entra', async () => {
      jest.mocked(leerPerfil).mockResolvedValue(perfilOk());
      jest
        .mocked(estadoAfip)
        .mockRejectedValueOnce(sinRed())
        .mockResolvedValue(estadoOk({ cuit: CUIT, conectado: true }));
      await montar();
      await aviso();
      esperarSinFormulario();
      await reintentar();
      await esperarFormularioCargado();
    });

    it('(ñ) vino el CUIT y falla el perfil: el CUIT no se guarda y el reintento vuelve a preguntar', async () => {
      jest.mocked(leerPerfil).mockRejectedValueOnce(sinRed()).mockResolvedValue(perfilOk());
      jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ cuit: CUIT, conectado: true }));
      await montar();
      await aviso();
      expect(almacenClave.guardar).not.toHaveBeenCalled();
      await reintentar();
      await esperarFormularioCargado();
      expect(jest.mocked(estadoAfip).mock.calls).toEqual([[undefined], [undefined]]);
      expect(almacenClave.guardar).toHaveBeenCalledWith(expect.any(String), CUIT);
    });

    it('(o) sin CUIT guardado y `no_disponible`: el texto de hoy, el formulario y ningún aviso', async () => {
      jest.mocked(estadoAfip).mockResolvedValue({ status: 'no_disponible' });
      await montar();
      await waitFor(() =>
        expect(screen.getByTestId('afip-ambiente-no-disponible')).toHaveTextContent(
          'La configuración de ARCA todavía no está disponible.',
        ),
      );
      expect(screen.getByTestId('afip-perfil-cuit-input')).toBeTruthy();
      expect(screen.queryByTestId('afip-carga-error')).toBeNull();
    });

    it('(p) se sale antes de que conteste el estado: no se pide el perfil ni se guarda', async () => {
      const estado = pendiente<Estado>();
      jest.mocked(estadoAfip).mockReturnValue(estado.promesa);
      const pantalla = await montar();
      await waitFor(() => expect(estadoAfip).toHaveBeenCalled());
      await pantalla.unmount();
      await act(async () => {
        estado.resolver(estadoOk({ cuit: CUIT, conectado: true }));
      });
      expect(leerPerfil).not.toHaveBeenCalled();
      expect(almacenClave.guardar).not.toHaveBeenCalled();
    });

    it('(p) se sale mientras llega el perfil: no se guarda', async () => {
      const perfil = pendiente<Perfil>();
      jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ cuit: CUIT, conectado: true }));
      jest.mocked(leerPerfil).mockReturnValue(perfil.promesa);
      const pantalla = await montar();
      await waitFor(() => expect(leerPerfil).toHaveBeenCalled());
      await pantalla.unmount();
      await act(async () => {
        perfil.resolver(perfilOk());
      });
      expect(almacenClave.guardar).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------------------------
  // E1.177 — el alta sólo pide la clave, el avance sale del servidor y el botón, de `accion`.
  // -----------------------------------------------------------------------------------------
  describe('E1.177 — alta en ARCA', () => {
    const fallo = (over: Partial<OnboardingProgreso> = {}) =>
      onboardingMock({ paso: 'fallido', terminado: true, motivo: 'Motivo del servidor.', ambiente: 'prod', ...over });
    const vinculada = (over: Partial<EstadoAfip> = {}) =>
      estadoOk({ cuit: CUIT, conectado: true, puedeFacturar: true, puntoVenta: 3, ambiente: 'prod', ...over });

    /** Abre la pantalla con el perfil guardado y lo que el servidor conteste en `estado`. */
    async function abrir(estado: Partial<EstadoAfip>, perfil: Partial<PerfilFiscal> = {}) {
      jest.mocked(almacenClave.leer).mockResolvedValue(CUIT);
      jest.mocked(leerPerfil).mockResolvedValue({ status: 'ok', perfil: perfilMock(perfil) });
      jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ cuit: CUIT, puntoVenta: 3, ambiente: 'prod', ...estado }));
      jest.mocked(guardarPerfil).mockResolvedValue({ status: 'ok', ok: true });
      await montar();
      await screen.findByDisplayValue('Panadería Ana');
    }

    const avanzar = async (ms: number) => {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(ms);
      });
    };

    const enviarClave = async (clave = 'clave123') => {
      await avanzarAPaso3();
      await fireEvent.changeText(screen.getByTestId('afip-arca-clave-campo-input'), clave);
      await fireEvent.press(screen.getByTestId('afip-arca-vincular'));
    };

    it('(a) abrir con un alta en curso muestra el avance, no el formulario, y termina sola', async () => {
      jest.useFakeTimers();
      try {
        jest.mocked(estadoAfip).mockReset();
        await abrir({ onboarding: onboardingMock({ paso: 'verificando' }) });
        expect(screen.getByTestId('afip-arca-progreso-paso')).toHaveTextContent(
          'Estamos esperando que ARCA lo habilite. Podés cerrar: seguimos solos.',
        );
        expect(screen.queryByTestId('afip-arca-paso-1')).toBeNull();
        jest.mocked(estadoAfip).mockResolvedValue(
          vinculada({ onboarding: onboardingMock({ paso: 'habilitado', terminado: true, ok: true }) }),
        );
        await avanzar(3000);
        expect(screen.getByTestId('afip-arca-conectado-punto-venta')).toHaveTextContent('Facturás con el punto de venta 3.');
        expect(screen.queryByTestId('afip-arca-progreso')).toBeNull();
      } finally {
        jest.useRealTimers();
      }
    });

    it('(b) abrir con un alta terminada no sondea', async () => {
      jest.useFakeTimers();
      try {
        await abrir({ conectado: true, puedeFacturar: true, onboarding: onboardingMock({ paso: 'habilitado', terminado: true, ok: true }) });
        const llamadas = jest.mocked(estadoAfip).mock.calls.length;
        await avanzar(12_000);
        expect(jest.mocked(estadoAfip).mock.calls.length).toBe(llamadas);
      } finally {
        jest.useRealTimers();
      }
    });

    it('(c) `clave`: el motivo y un botón que va directo a la clave', async () => {
      await abrir({ onboarding: fallo({ accion: 'clave' }) });
      expect(screen.getByTestId('afip-arca-progreso-fallido')).toHaveTextContent('Motivo del servidor.');
      await fireEvent.press(screen.getByText('Escribir la clave de nuevo'));
      expect(screen.getByTestId('afip-arca-paso-3')).toBeTruthy();
    });

    it('(c) `comprobar`: no pide la clave ni la manda; al lado, escribirla de nuevo', async () => {
      await abrir({ conectado: true, onboarding: fallo({ accion: 'comprobar' }) });
      expect(screen.queryByTestId('afip-arca-clave-campo-input')).toBeNull();
      expect(screen.getByTestId('afip-arca-clave-de-nuevo')).toHaveTextContent('Escribir la clave de nuevo');
      await fireEvent.press(screen.getByTestId('afip-arca-comprobar'));
      expect(comprobarArca).toHaveBeenCalledWith({ cuit: CUIT, ambiente: 'prod' });
      expect(conectarArca).not.toHaveBeenCalled();
    });

    it('(c) `punto_venta`: los pasos, el número, y «Comprobar» guarda y comprueba', async () => {
      await abrir({ conectado: true, puntoVenta: null, onboarding: fallo({ accion: 'punto_venta' }) }, { puntoVenta: null });
      expect(screen.getByText('2. Abrí “Administración de puntos de venta y domicilios”.')).toBeTruthy();
      await fireEvent.changeText(screen.getByTestId('afip-arca-punto-venta-input'), '7');
      await fireEvent.press(screen.getByTestId('afip-arca-comprobar-punto'));
      expect(guardarPerfil).toHaveBeenCalledWith(expect.objectContaining({ cuit: CUIT, puntoVenta: 7 }));
      expect(comprobarArca).toHaveBeenCalledWith({ cuit: CUIT, ambiente: 'prod' });
      expect(screen.getByTestId('afip-arca-progreso')).toBeTruthy();
    });

    it('(d) sin `accion` (servidor anterior): lo de hoy', async () => {
      await abrir({ onboarding: fallo({ causa: 'desconocida' }) });
      expect(screen.getByTestId('afip-arca-rehacer')).toHaveTextContent('Rehacer');
      expect(screen.queryByTestId('afip-arca-comprobar')).toBeNull();
      expect(screen.queryByTestId('afip-arca-clave-de-nuevo')).toBeNull();
    });

    it('(e) si puede facturar, lo dice primero y la falla va como aviso', async () => {
      await abrir({ conectado: true, puedeFacturar: true, onboarding: fallo({ accion: 'clave' }) });
      expect(screen.getByTestId('afip-arca-conectado-punto-venta')).toBeTruthy();
      expect(screen.getByTestId('afip-arca-conectado-aviso-fallo')).toHaveTextContent('Motivo del servidor.', { exact: false });
      expect(screen.queryByTestId('afip-arca-progreso')).toBeNull();
    });

    it.each(['comprobar', 'clave', null] as const)(
      '(e) con `conectado` y sin poder facturar (%s) no dice que factura',
      async (accion) => {
        await abrir({ conectado: true, puedeFacturar: false, onboarding: fallo({ accion }) });
        expect(screen.queryByText(/Facturás con el punto de venta/)).toBeNull();
        if (accion) expect(screen.queryByTestId('afip-arca-conectado')).toBeNull();
      },
    );

    it('(f) guardar sin tocar el punto de venta no lo manda, tampoco si el alta lo cambió', async () => {
      jest.useFakeTimers();
      try {
        await abrir({ onboarding: onboardingMock({ paso: 'dando_de_alta' }) });
        jest.mocked(estadoAfip).mockResolvedValue(
          vinculada({ puntoVenta: 5, onboarding: onboardingMock({ paso: 'habilitado', terminado: true, ok: true }) }),
        );
        await avanzar(3000);
        expect(screen.getByTestId('afip-perfil-punto-venta-actual')).toHaveTextContent('Punto de venta: 5');
        await fireEvent.press(screen.getByTestId('afip-perfil-guardar'));
        expect(jest.mocked(guardarPerfil).mock.calls[0]![0]).not.toHaveProperty('puntoVenta');
        expect(comprobarArca).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('(f) al editarlo sí viaja, y se comprueba', async () => {
      await abrir({ conectado: true, puedeFacturar: true });
      await fireEvent.press(screen.getByTestId('afip-perfil-punto-venta-cambiar'));
      await fireEvent.changeText(screen.getByTestId('afip-perfil-punto-venta-input'), '8');
      await fireEvent.press(screen.getByTestId('afip-perfil-guardar'));
      expect(guardarPerfil).toHaveBeenCalledWith(expect.objectContaining({ puntoVenta: 8 }));
      expect(comprobarArca).toHaveBeenCalledWith({ cuit: CUIT, ambiente: 'prod' });
    });

    it('sin número todavía: lo dice y no muestra el campo', async () => {
      await abrir({ puntoVenta: null }, { puntoVenta: null });
      expect(screen.getByTestId('afip-perfil-punto-venta-automatico')).toHaveTextContent(
        'Punto de venta: lo buscamos o lo creamos al vincular',
      );
      expect(screen.queryByTestId('afip-perfil-punto-venta-input')).toBeNull();
      await fireEvent.press(screen.getByTestId('afip-perfil-guardar'));
      expect(jest.mocked(guardarPerfil).mock.calls[0]![0]).not.toHaveProperty('puntoVenta');
    });

    it('(g) (j) manda el CUIT como usuario y la clave no queda, ni después de un error', async () => {
      jest.mocked(conectarArca).mockRejectedValue(new Error('red'));
      await abrir({});
      await enviarClave('secreta');
      expect(conectarArca).toHaveBeenCalledWith(expect.objectContaining({ usuario: CUIT, claveFiscal: 'secreta' }));
      expect(screen.getByTestId('afip-arca-clave-campo-input').props.value).toBe('');
      expect(screen.getByTestId('afip-arca-error')).toBeTruthy();
    });

    it('sin respuesta al enviar: consulta el avance antes de ofrecer la clave otra vez', async () => {
      jest.mocked(conectarArca).mockRejectedValue(new Error('red'));
      await abrir({});
      jest.mocked(estadoAfip).mockResolvedValue(
        estadoOk({ cuit: CUIT, onboarding: onboardingMock({ paso: 'dando_de_alta' }) }),
      );
      await enviarClave();
      expect(await screen.findByTestId('afip-arca-progreso-paso')).toBeTruthy();
      expect(screen.queryByTestId('afip-arca-clave-campo-input')).toBeNull();
    });

    it('(h) 409 sin_perfil_fiscal: dice que primero guarde sus datos', async () => {
      jest.mocked(conectarArca).mockRejectedValue(
        new ErrorValidacionFiscal([{ codigo: 'sin_perfil_fiscal', campo: '', mensaje: 'Primero guardá tus datos fiscales.' }]),
      );
      await abrir({});
      await enviarClave();
      expect(screen.getByTestId('afip-arca-error')).toHaveTextContent('Primero guardá tus datos fiscales.');
    });

    it('(i) doble toque: un solo pedido', async () => {
      jest.mocked(comprobarArca).mockReturnValue(new Promise(() => {}));
      await abrir({ conectado: true, onboarding: fallo({ accion: 'comprobar' }) });
      // Los dos toques en el mismo `act`: el botón todavía no llegó a pintarse apagado.
      const boton = screen.getByTestId('afip-arca-comprobar');
      await act(async () => {
        void fireEvent.press(boton);
        void fireEvent.press(boton);
      });
      expect(comprobarArca).toHaveBeenCalledTimes(1);
    });

    it('(k) pasado el tope de espera sigue ofreciendo consultar', async () => {
      jest.useFakeTimers();
      try {
        await abrir({ onboarding: onboardingMock({ paso: 'dando_de_alta' }) });
        await avanzar(39 * 60 * 1000);
        expect(screen.queryByTestId('afip-arca-progreso-tardando')).toBeNull();
        await avanzar(60 * 1000);
        expect(screen.getByTestId('afip-arca-progreso-tardando')).toHaveTextContent('40 minutos', { exact: false });
        const llamadas = jest.mocked(estadoAfip).mock.calls.length;
        await fireEvent.press(screen.getByTestId('afip-arca-reintentar'));
        await avanzar(0);
        expect(jest.mocked(estadoAfip).mock.calls.length).toBeGreaterThan(llamadas);
      } finally {
        jest.useRealTimers();
      }
    });

    it('(l) servidor anterior (sin `punto_venta` en estado): campo visible y el número viaja', async () => {
      await abrir({ puntoVenta: undefined });
      expect(screen.getByTestId('afip-perfil-punto-venta-input').props.value).toBe('3');
      await fireEvent.press(screen.getByTestId('afip-perfil-guardar'));
      expect(guardarPerfil).toHaveBeenCalledWith(expect.objectContaining({ puntoVenta: 3 }));
    });

    it('(m) si el servidor siguió una comprobación en curso, se ve su mensaje y el avance', async () => {
      const mensaje = 'Ya estamos comprobando tu cuenta con ARCA. Esperá a que termine.';
      jest.mocked(conectarArca).mockResolvedValue({ status: 'ok', ok: true, workflowId: 'w1', mensaje });
      await abrir({});
      await enviarClave();
      expect(screen.getByTestId('afip-arca-progreso-aviso')).toHaveTextContent(mensaje);
      expect(screen.getByTestId('afip-arca-progreso-paso')).toBeTruthy();
    });

    describe('cortes de red y ambiente del alta', () => {
      beforeEach(() => jest.useFakeTimers());
      afterEach(() => jest.useRealTimers());

      const ERROR_ENVIO = /No pudimos iniciar la vinculación/;
      const enCurso = () => estadoOk({ cuit: CUIT, ambiente: 'prod', onboarding: onboardingMock({ paso: 'dando_de_alta' }) });

      it('(n) envío sin respuesta que sí llegó: ni durante el avance ni al terminar dice que no arrancó', async () => {
        jest.mocked(conectarArca).mockRejectedValue(new Error('red'));
        await abrir({});
        jest.mocked(estadoAfip).mockResolvedValue(enCurso());
        await enviarClave();
        await avanzar(0);
        expect(screen.getByTestId('afip-arca-progreso-paso')).toBeTruthy();
        expect(screen.queryByText(ERROR_ENVIO)).toBeNull();
        jest.mocked(estadoAfip).mockResolvedValue(
          vinculada({ onboarding: onboardingMock({ paso: 'habilitado', terminado: true, ok: true }) }),
        );
        await avanzar(3000);
        expect(screen.getByTestId('afip-arca-conectado')).toBeTruthy();
        expect(screen.queryByText(ERROR_ENVIO)).toBeNull();
      });

      it('(o) sin poder consultar tampoco, no ofrece la clave; al volver la red muestra el avance', async () => {
        jest.mocked(conectarArca).mockRejectedValue(new Error('red'));
        await abrir({});
        jest.mocked(estadoAfip).mockRejectedValue(new Error('red'));
        await enviarClave();
        await avanzar(0);
        expect(screen.getByTestId('afip-arca-progreso-sin-confirmar')).toBeTruthy();
        expect(screen.queryByTestId('afip-arca-clave-campo-input')).toBeNull();
        jest.mocked(estadoAfip).mockResolvedValue(enCurso());
        await avanzar(3000);
        expect(screen.getByTestId('afip-arca-progreso-paso')).toBeTruthy();
        expect(screen.queryByText(ERROR_ENVIO)).toBeNull();
      });

      it('(p) si al volver la red resulta que no llegó, lo dice y ofrece la clave', async () => {
        jest.mocked(conectarArca).mockRejectedValue(new Error('red'));
        await abrir({});
        jest.mocked(estadoAfip).mockRejectedValue(new Error('red'));
        await enviarClave();
        jest.mocked(estadoAfip).mockResolvedValue(estadoOk({ cuit: CUIT }));
        await avanzar(3000);
        expect(screen.getByTestId('afip-arca-error')).toHaveTextContent(ERROR_ENVIO);
        expect(screen.getByTestId('afip-arca-clave-campo-input')).toBeTruthy();
      });

      it('(u) envío sin respuesta que llegó y ya terminó: muestra que factura, sin error', async () => {
        jest.mocked(conectarArca).mockRejectedValue(new Error('red'));
        await abrir({});
        jest.mocked(estadoAfip).mockResolvedValue(
          vinculada({ onboarding: onboardingMock({ paso: 'habilitado', terminado: true, ok: true }) }),
        );
        await enviarClave();
        await avanzar(0);
        expect(screen.getByTestId('afip-arca-conectado')).toBeTruthy();
        expect(screen.queryByText(ERROR_ENVIO)).toBeNull();
      });

      it('(q) comprobando una cuenta vinculada, una consulta fallida no corta ni afirma que factura', async () => {
        const verificando = { puedeFacturar: false, onboarding: onboardingMock({ paso: 'verificando' }) };
        await abrir({ conectado: true, ...verificando });
        jest.mocked(estadoAfip).mockResolvedValue(
          vinculada({ onboarding: onboardingMock({ paso: 'consulta_no_disponible' }) }),
        );
        await avanzar(3000);
        expect(screen.queryByText(/Facturás con el punto de venta/)).toBeNull();
        expect(screen.getByTestId('afip-arca-progreso-no-consulta')).toBeTruthy();
        jest.mocked(estadoAfip).mockResolvedValue(
          vinculada({ puedeFacturar: false, onboarding: fallo({ accion: 'comprobar' }) }),
        );
        await avanzar(3000);
        expect(screen.getByTestId('afip-arca-comprobar')).toBeTruthy();
      });

      it('con una falla de otro ambiente, dice de cuál antes de comprobar', async () => {
        await abrir({ conectado: true, onboarding: fallo({ accion: 'comprobar', ambiente: 'dev' }) });
        expect(screen.getByTestId('afip-arca-progreso-ambiente')).toHaveTextContent('Homologación');
      });

      it('ya factura y se está comprobando: dice las dos cosas', async () => {
        await abrir({ conectado: true, puedeFacturar: true, onboarding: onboardingMock({ paso: 'verificando' }) });
        expect(screen.getByTestId('afip-arca-progreso-paso')).toBeTruthy();
        expect(screen.getByText(/Facturás con el punto de venta/)).toBeTruthy();
      });

      it('`clave` con punto de venta cargado y sin poder facturar: nunca dice «Facturás»', async () => {
        await abrir({ conectado: true, puntoVenta: 1, onboarding: fallo({ accion: 'clave' }) });
        expect(screen.getByTestId('afip-arca-rehacer')).toBeTruthy();
        expect(screen.queryByText(/Facturás con el punto de venta/)).toBeNull();
      });

      it('el avance armado con lo guardado muestra motivo, pasos, campo y botón, sin sondear', async () => {
        await abrir({ conectado: true, puntoVenta: null, onboarding: fallo({ accion: 'punto_venta' }) }, { puntoVenta: null });
        expect(screen.getByTestId('afip-arca-progreso-fallido')).toHaveTextContent('Motivo del servidor.');
        expect(screen.getByTestId('afip-arca-punto-venta-input')).toBeTruthy();
        expect(screen.getByTestId('afip-arca-comprobar-punto')).toBeTruthy();
        const llamadas = jest.mocked(estadoAfip).mock.calls.length;
        await avanzar(30_000);
        expect(jest.mocked(estadoAfip).mock.calls.length).toBe(llamadas);
      });

      it('sin confirmar y sin poder consultar al abrir: aviso y «Reintentar»', async () => {
        await abrir({ conectado: true, onboarding: onboardingMock({ paso: 'consulta_no_disponible' }) });
        expect(screen.getByTestId('afip-arca-progreso-no-consulta')).toBeTruthy();
        expect(screen.getByTestId('afip-arca-reintentar')).toBeTruthy();
      });

      it('ya factura y sin avance: como siempre, aunque la consulta del avance haya fallado', async () => {
        await abrir({ conectado: true, puedeFacturar: true, onboarding: onboardingMock({ paso: 'consulta_no_disponible' }) });
        expect(screen.getByTestId('afip-arca-conectado-punto-venta')).toBeTruthy();
        expect(screen.queryByTestId('afip-arca-progreso')).toBeNull();
      });

      it('el pedido nunca llegó y el servidor arma de nuevo el mismo avance: lo dice', async () => {
        await abrir({ conectado: true, onboarding: fallo({ accion: 'comprobar' }) });
        jest.mocked(comprobarArca).mockRejectedValue(new Error('red'));
        jest.mocked(estadoAfip).mockResolvedValue(
          vinculada({ puedeFacturar: false, onboarding: fallo({ accion: 'comprobar', puntoVenta: 3 }) }),
        );
        await fireEvent.press(screen.getByTestId('afip-arca-comprobar'));
        await avanzar(0);
        expect(screen.getByTestId('afip-arca-error')).toHaveTextContent('No pudimos comprobar tu cuenta', { exact: false });
      });

      it('administrador con los dos vinculados: dice el ambiente activo y es el que manda', async () => {
        jest.mocked(conectarArca).mockResolvedValue({ status: 'ok', ok: true, workflowId: 'w', mensaje: 'Vinculando.' });
        await abrir({ conectado: true, puedeFacturar: true, ambiente: 'prod', ambientesVinculados: ['dev', 'prod'] });
        await fireEvent.press(screen.getByTestId('afip-arca-reconectar'));
        expect(screen.getByText('Vas a vincular en Producción.')).toBeTruthy();
        await enviarClave();
        expect(conectarArca).toHaveBeenCalledWith(expect.objectContaining({ ambiente: 'prod' }));
      });

      const falloDeRenovacion = () =>
        vinculada({ onboarding: fallo({ accion: 'clave', motivo: 'Dejamos el que ya tenías.' }) });

      it('ya factura, renueva y el alta falla: el motivo se ve sin reabrir', async () => {
        jest.mocked(conectarArca).mockResolvedValue({ status: 'ok', ok: true, workflowId: 'w', mensaje: 'Vinculando.' });
        await abrir({ conectado: true, puedeFacturar: true });
        await fireEvent.press(screen.getByTestId('afip-arca-reconectar'));
        jest.mocked(estadoAfip).mockResolvedValue(enCurso());
        await enviarClave();
        jest.mocked(estadoAfip).mockResolvedValue(falloDeRenovacion());
        await avanzar(3000);
        expect(screen.getByTestId('afip-arca-conectado-aviso-fallo')).toHaveTextContent('Dejamos el que ya tenías.', { exact: false });
      });

      it('lo mismo con corte y sin red hasta que terminó: el motivo se ve al volver', async () => {
        jest.mocked(conectarArca).mockRejectedValue(new Error('red'));
        await abrir({ conectado: true, puedeFacturar: true });
        await fireEvent.press(screen.getByTestId('afip-arca-reconectar'));
        jest.mocked(estadoAfip).mockRejectedValue(new Error('red'));
        await enviarClave();
        jest.mocked(estadoAfip).mockResolvedValue(falloDeRenovacion());
        await avanzar(3000);
        expect(screen.getByTestId('afip-arca-conectado-aviso-fallo')).toHaveTextContent('Dejamos el que ya tenías.', { exact: false });
      });

      it('si el pedido llegó tarde, después de decir que no arrancó, el error se borra', async () => {
        jest.mocked(conectarArca).mockRejectedValue(new Error('red'));
        await abrir({});
        await enviarClave();
        await avanzar(0);
        expect(screen.getByTestId('afip-arca-error')).toHaveTextContent(ERROR_ENVIO);
        jest.mocked(estadoAfip).mockResolvedValue(enCurso());
        await fireEvent.press(screen.getByTestId('afip-perfil-guardar'));
        await avanzar(0);
        expect(screen.getByTestId('afip-arca-progreso-paso')).toBeTruthy();
        expect(screen.queryByText(ERROR_ENVIO)).toBeNull();
      });

      it('(r) comprueba en el ambiente del alta, no en el activo', async () => {
        await abrir({ ambiente: 'prod', onboarding: fallo({ accion: 'comprobar', ambiente: 'dev' }) });
        await fireEvent.press(screen.getByTestId('afip-arca-comprobar'));
        expect(comprobarArca).toHaveBeenCalledWith({ cuit: CUIT, ambiente: 'dev' });
      });

      it('(s) una falla de otro ambiente no ofrece comprobar sobre el que factura', async () => {
        await abrir({
          conectado: true,
          puedeFacturar: true,
          onboarding: fallo({ accion: 'comprobar', ambiente: 'dev' }),
        });
        expect(screen.getByTestId('afip-arca-conectado-aviso-fallo')).toBeTruthy();
        expect(screen.queryByTestId('afip-arca-comprobar')).toBeNull();
      });

      it('(t) «Vincular otro ambiente» manda el ambiente que muestra', async () => {
        jest.mocked(conectarArca).mockResolvedValue({ status: 'ok', ok: true, workflowId: 'w', mensaje: 'Vinculando.' });
        await abrir({ conectado: true, puedeFacturar: true, ambiente: 'dev', ambientesVinculados: ['dev'] });
        await fireEvent.press(screen.getByTestId('afip-arca-reconectar'));
        expect(screen.getByText('Vas a vincular en Producción.')).toBeTruthy();
        await enviarClave();
        expect(conectarArca).toHaveBeenCalledWith(expect.objectContaining({ ambiente: 'prod' }));
      });
    });
  });
});

// SM-L4 entrada 46: el subtítulo del mapa se LEE de la fuente (`index.html` §afip), no se repite acá.
describe('PantallaAfipSetup -- subtítulo del mapa (SM-L4 entrada 46)', () => {
  it('muestra el subtítulo que dibuja `.titulo-pag p` de «Facturación ARCA»', async () => {
    const html = readFileSync(join(__dirname, '../../../../../../Prototipo frontend/odobi-ui/prototipo/index.html'), 'utf8');
    const m = /<h2>Facturación ARCA<\/h2><p>([^<]+)<\/p>/.exec(html);
    // Control de ceguera: si el mapa cambia de forma, falla acá y no pasa por vacío.
    expect(m).not.toBeNull();
    await montar();
    expect(await screen.findByText(m![1])).toBeTruthy();
  });
});
