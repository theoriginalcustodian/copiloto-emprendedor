import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';

/**
 * Partial mock de `@copiloto/core`: sólo la red. `destinoDeImputacion` y `rotuloDeImputacion` quedan
 * REALES a propósito — lo que se prueba acá es que la pantalla las use; su comportamiento ya tiene
 * sus casos en `packages/core/src/api/gastos.test.ts` y `trabajos.test.ts`.
 */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    obtenerGasto: jest.fn(),
    borrarGasto: jest.fn(),
    imputarGasto: jest.fn(),
    listarTrabajosImputables: jest.fn(),
  };
});

import {
  ApiError,
  borrarGasto,
  imputarGasto,
  listarTrabajosImputables,
  obtenerGasto,
  type Gasto,
  type ImputacionGasto,
} from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { DetalleGasto } from './DetalleGasto';

const mockObtener = obtenerGasto as jest.MockedFunction<typeof obtenerGasto>;
const mockImputar = imputarGasto as jest.MockedFunction<typeof imputarGasto>;
const mockTrabajos = listarTrabajosImputables as jest.MockedFunction<typeof listarTrabajosImputables>;

/**
 * `DetalleGasto` (mobile) — **el bloque de imputación de `SM-E3`**, gemelo de
 * `apps/copiloto-web/src/modules/gastos/DetalleGasto.test.tsx`. Esta pantalla no tenía NINGÚN test en
 * ninguno de los dos fronts (medido el 2026-10-14).
 *
 * El caso que más importa es el primero: `imputacion === null` («este backend no lo dijo») **no** es
 * lo mismo que las tres referencias en `null` («sin imputar»). Afirmar «sin imputar» sobre el primero
 * sería inventar un dato sobre la plata del emprendedor, y pasaría justo contra un deploy anterior al
 * 2026-10-14, donde la clave no viaja.
 */
const SIN_IMPUTAR: ImputacionGasto = {
  gastoId: 2, presupuestoRef: null, comprobanteRef: null, cobroRef: null,
};

function gasto(over: Partial<Gasto> = {}): Gasto {
  return {
    id: 2,
    monto: '15000.50',
    montoSugerido: null,
    fecha: '2026-10-14',
    categoria: 'mercaderia',
    proveedor: null,
    medioPago: null,
    descripcion: null,
    origen: 'manual',
    creadoEn: '2026-10-14T01:41:08.185511+00:00',
    imputacion: SIN_IMPUTAR,
    ...over,
  };
}

async function montar(g: Gasto) {
  return render(
    <ThemeProvider>
      <DetalleGasto gasto={g} onCerrar={() => {}} />
    </ThemeProvider>,
  );
}

beforeEach(() => {
  mockObtener.mockReset();
  mockImputar.mockReset();
  mockTrabajos.mockReset();
  mockObtener.mockResolvedValue({ status: 'ok', gasto: gasto() });
  mockTrabajos.mockResolvedValue({
    status: 'ok',
    trabajos: [
      { eslabon: 'presupuesto', ref: 12, etiqueta: 'Panaderia del barrio · #7' },
      { eslabon: 'comprobante', ref: 90, etiqueta: 'Factura B 0001-00000090' },
    ],
  });
});

describe('DetalleGasto · imputación al trabajo (SM-E3)', () => {
  it('🔴 sin la clave `imputacion` el bloque NO se muestra: «no lo dijo» no es «sin imputar»', async () => {
    const viejo = gasto({ imputacion: null });
    mockObtener.mockResolvedValue({ status: 'ok', gasto: viejo });

    await montar(viejo);

    await waitFor(() => expect(screen.getByTestId('detalle-gasto-fecha')).toBeTruthy());
    expect(screen.queryByTestId('detalle-gasto-trabajo')).toBeNull();
    expect(screen.queryByTestId('detalle-gasto-sin-imputar')).toBeNull();
  });

  it('con las tres referencias en null dice que está sin imputar y nombra la consecuencia', async () => {
    await montar(gasto());

    await waitFor(() => expect(screen.getByTestId('detalle-gasto-sin-imputar')).toBeTruthy());
    expect(screen.getByText(/no le baja el margen a ningún trabajo/)).toBeTruthy();
    // Imputar no es obligatorio: no hay nada que bloquee ni que exija (`gastos_web.py:162`).
    expect(screen.queryByTestId('detalle-gasto-desimputar')).toBeNull();
  });

  it('imputado muestra el trabajo y ofrece quitarlo', async () => {
    const g = gasto({ imputacion: { ...SIN_IMPUTAR, presupuestoRef: 12 } });
    mockObtener.mockResolvedValue({ status: 'ok', gasto: g });

    await montar(g);

    await waitFor(() => expect(screen.getByTestId('detalle-gasto-trabajo-imputado')).toBeTruthy());
    expect(screen.getByTestId('detalle-gasto-desimputar')).toBeTruthy();
    expect(screen.queryByTestId('detalle-gasto-sin-imputar')).toBeNull();
  });

  it('🔴 imputado pinta EXACTAMENTE la etiqueta del backend, no un número re-derivado del id', async () => {
    // El defecto de device (2026-10-15): se eligió «asesoría contable · #3» (número humano) y el
    // detalle mostró «Presupuesto #227» (el id de base). `presupuestoRef` es 227 a propósito.
    const g = gasto({ imputacion: { ...SIN_IMPUTAR, presupuestoRef: 227, etiqueta: 'asesoría contable · #3' } });
    mockObtener.mockResolvedValue({ status: 'ok', gasto: g });

    await montar(g);

    await waitFor(() => expect(screen.getByText('asesoría contable · #3')).toBeTruthy());
    expect(screen.queryByText(/227/)).toBeNull();
  });

  it('🔴 imputado SIN etiqueta (`null`) no inventa ningún número: el nombre del eslabón solo', async () => {
    const g = gasto({ imputacion: { ...SIN_IMPUTAR, presupuestoRef: 227, etiqueta: null } });
    mockObtener.mockResolvedValue({ status: 'ok', gasto: g });

    await montar(g);

    await waitFor(() => expect(screen.getByTestId('detalle-gasto-trabajo-imputado')).toBeTruthy());
    expect(screen.getByText('Presupuesto')).toBeTruthy();
    expect(screen.queryByText(/#/)).toBeNull();
  });

  it('elegir un trabajo manda la imputación y la pantalla pasa a mostrarlo', async () => {
    mockImputar.mockResolvedValue({
      status: 'ok',
      imputacion: { ...SIN_IMPUTAR, presupuestoRef: 12, etiqueta: 'asesoría contable · #3' },
    });
    await montar(gasto());

    await waitFor(() => expect(screen.getByTestId('detalle-gasto-imputar')).toBeTruthy());
    await act(async () => { fireEvent.press(screen.getByTestId('detalle-gasto-imputar')); });

    await waitFor(() => expect(screen.getByTestId('detalle-gasto-trabajos-opcion-presupuesto:12')).toBeTruthy());
    await act(async () => { fireEvent.press(screen.getByTestId('detalle-gasto-trabajos-opcion-presupuesto:12')); });

    await waitFor(() => expect(screen.getByTestId('detalle-gasto-trabajo-imputado')).toBeTruthy());
    expect(mockImputar).toHaveBeenCalledWith(2, { eslabon: 'presupuesto', ref: 12 });
    // Lo que confirma es el rótulo que devolvió el PUT, el mismo del selector -- no `Presupuesto #12`.
    expect(screen.getByText('asesoría contable · #3')).toBeTruthy();
    expect(screen.queryByText('Presupuesto #12')).toBeNull();
  });

  it('🔴 quitar manda `null` y la pantalla vuelve a «sin imputar» -- el efecto, no sólo la llamada', async () => {
    const g = gasto({ imputacion: { ...SIN_IMPUTAR, comprobanteRef: 90 } });
    mockObtener.mockResolvedValue({ status: 'ok', gasto: g });
    mockImputar.mockResolvedValue({ status: 'ok', imputacion: SIN_IMPUTAR });

    await montar(g);

    await waitFor(() => expect(screen.getByTestId('detalle-gasto-desimputar')).toBeTruthy());
    await act(async () => { fireEvent.press(screen.getByTestId('detalle-gasto-desimputar')); });

    await waitFor(() => expect(screen.getByTestId('detalle-gasto-sin-imputar')).toBeTruthy());
    expect(mockImputar).toHaveBeenCalledWith(2, null);
  });

  it('🔴 si la escritura falla, el trabajo NO cambia en pantalla y se dice el error', async () => {
    // Un optimista que pinta el destino antes de la respuesta dejaría al emprendedor creyendo que el
    // gasto quedó imputado cuando el backend lo rechazó.
    mockImputar.mockResolvedValue({ status: 'no_encontrado' });
    await montar(gasto());

    await waitFor(() => expect(screen.getByTestId('detalle-gasto-imputar')).toBeTruthy());
    await act(async () => { fireEvent.press(screen.getByTestId('detalle-gasto-imputar')); });
    await waitFor(() => expect(screen.getByTestId('detalle-gasto-trabajos-opcion-presupuesto:12')).toBeTruthy());
    await act(async () => { fireEvent.press(screen.getByTestId('detalle-gasto-trabajos-opcion-presupuesto:12')); });

    await waitFor(() => expect(screen.getByTestId('detalle-gasto-trabajo-error')).toBeTruthy());
    expect(screen.queryByTestId('detalle-gasto-trabajo-imputado')).toBeNull();
    expect(screen.getByTestId('detalle-gasto-sin-imputar')).toBeTruthy();
  });

  it('sin trabajos todavía lo dice con el texto del primer día', async () => {
    mockTrabajos.mockResolvedValue({ status: 'ok', trabajos: [] });
    await montar(gasto());

    await waitFor(() => expect(screen.getByTestId('detalle-gasto-imputar')).toBeTruthy());
    await act(async () => { fireEvent.press(screen.getByTestId('detalle-gasto-imputar')); });

    await waitFor(() => expect(screen.getByTestId('detalle-gasto-trabajos-vacio')).toBeTruthy());
  });

  it('si los trabajos no se pueden traer lo dice, y NO como «no tenés trabajos»', async () => {
    // `[]` afirma algo sobre los datos del emprendedor; `no_disponible`, sobre la red.
    mockTrabajos.mockResolvedValue({ status: 'no_disponible' });
    await montar(gasto());

    await waitFor(() => expect(screen.getByTestId('detalle-gasto-imputar')).toBeTruthy());
    await act(async () => { fireEvent.press(screen.getByTestId('detalle-gasto-imputar')); });

    await waitFor(() => expect(screen.getByTestId('detalle-gasto-trabajos-no-disponible')).toBeTruthy());
    expect(screen.queryByTestId('detalle-gasto-trabajos-vacio')).toBeNull();
  });
});

describe('DetalleGasto · corregir y borrar (E1.11)', () => {
  const mockBorrar = borrarGasto as jest.MockedFunction<typeof borrarGasto>;
  const onCerrar = jest.fn();
  const onCorregir = jest.fn();
  const onBorrado = jest.fn();
  const onReleer = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    mockBorrar.mockResolvedValue({ status: 'ok' });
    mockObtener.mockResolvedValue({ status: 'ok', gasto: gasto() });
  });

  async function abrir() {
    await render(
      <ThemeProvider>
        <DetalleGasto
          gasto={gasto({ monto: '1.00' })}
          onCerrar={onCerrar}
          onCorregir={onCorregir}
          onBorrado={onBorrado}
          onReleer={onReleer}
        />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('detalle-gasto-borrar')).toBeTruthy());
  }
  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.press(screen.getByTestId(testID)); });
  };

  it('«Corregir» entrega el gasto recién leído, no el de la lista', async () => {
    await abrir();
    await tocar('detalle-gasto-corregir');
    expect(onCorregir).toHaveBeenCalledWith(gasto());
    expect(onReleer).not.toHaveBeenCalled();
  });

  it('(j) borrar pide confirmación, y «No» no llama a nada', async () => {
    await abrir();
    await tocar('detalle-gasto-borrar');
    expect(screen.getByTestId('detalle-gasto-confirmar')).toHaveTextContent(
      /¿Borramos este gasto de \$15\.000,50\? No se puede deshacer\./,
    );
    expect(mockBorrar).not.toHaveBeenCalled();
    await tocar('detalle-gasto-borrar-no');
    expect(screen.queryByTestId('detalle-gasto-confirmar')).toBeNull();
    expect(mockBorrar).not.toHaveBeenCalled();
    expect(onBorrado).not.toHaveBeenCalled();
  });

  it('(k) dos toques en «Sí, borrar» en el mismo turno → una sola llamada', async () => {
    mockBorrar.mockReturnValue(new Promise(() => {}));
    await abrir();
    await tocar('detalle-gasto-borrar');
    const boton = screen.getByTestId('detalle-gasto-borrar-si');
    await act(async () => { fireEvent.press(boton); fireEvent.press(boton); });
    expect(mockBorrar).toHaveBeenCalledTimes(1);
    expect(mockBorrar).toHaveBeenCalledWith(2);
  });

  it.each(['ok', 'no_encontrado'] as const)('(l) «%s» → onBorrado(id), sin error en pantalla', async (status) => {
    mockBorrar.mockResolvedValue({ status });
    await abrir();
    await tocar('detalle-gasto-borrar');
    await tocar('detalle-gasto-borrar-si');
    expect(onBorrado).toHaveBeenCalledWith(2);
    expect(screen.queryByTestId('detalle-gasto-borrar-error')).toBeNull();
  });

  it.each([
    ['detalle-gasto-cerrar', onCerrar],
    ['detalle-gasto-corregir', onCorregir],
  ])('(m) red caída: no afirma nada, el detalle sigue, y al tocar %s se relee', async (testID, salida) => {
    mockBorrar.mockRejectedValue(new TypeError('Network request failed'));
    await abrir();
    await tocar('detalle-gasto-borrar');
    await tocar('detalle-gasto-borrar-si');
    expect(screen.getByTestId('detalle-gasto-borrar-error')).toHaveTextContent(
      'No pudimos confirmar si se borró. Probá de nuevo.',
    );
    expect(screen.getByTestId('detalle-gasto')).toBeTruthy();
    expect(onBorrado).not.toHaveBeenCalled();
    expect(onReleer).not.toHaveBeenCalled();
    await tocar(testID);
    expect(onReleer).toHaveBeenCalledTimes(1);
    expect(salida).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ status: 'no_disponible' as const }, 'Todavía no se puede borrar gastos en tu copiloto.'],
    [new ApiError(409, 'x', 'No se puede borrar.'), 'No se puede borrar.'],
    [new ApiError(400, 'x'), 'No pudimos borrar el gasto.'],
  ])('dice el motivo cuando se sabe que no se borró (%#)', async (resultado, texto) => {
    if (resultado instanceof Error) mockBorrar.mockRejectedValue(resultado);
    else mockBorrar.mockResolvedValue(resultado);
    await abrir();
    await tocar('detalle-gasto-borrar');
    await tocar('detalle-gasto-borrar-si');
    expect(screen.getByTestId('detalle-gasto-borrar-error')).toHaveTextContent(texto);
    await tocar('detalle-gasto-cerrar');
    expect(onReleer).not.toHaveBeenCalled();
  });

  it('(n) un gasto de otra cuenta (404) no ofrece ni corregir ni borrar', async () => {
    mockObtener.mockResolvedValue({ status: 'no_encontrado' });
    await montar(gasto());
    await waitFor(() => expect(screen.getByTestId('detalle-gasto-no-encontrado')).toBeTruthy());
    expect(screen.queryByTestId('detalle-gasto-corregir')).toBeNull();
    expect(screen.queryByTestId('detalle-gasto-borrar')).toBeNull();
  });
});

describe('DetalleGasto — releer sin esconder lo que hay (E1.11b)', () => {
  const imputacion = (): ImputacionGasto => ({
    gastoId: 2, presupuestoRef: 4, comprobanteRef: null, cobroRef: null,
  });
  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.press(screen.getByTestId(testID)); });
  };

  it('(q) con otro objeto del mismo gasto pide una vez más, y mientras tanto sigue todo a la vista', async () => {
    mockObtener.mockReset();
    mockObtener.mockResolvedValueOnce({ status: 'ok', gasto: gasto() });
    mockTrabajos.mockResolvedValue({
      status: 'ok', trabajos: [{ eslabon: 'presupuesto', ref: 4, etiqueta: 'Trabajo de prueba' }],
    } as never);
    mockImputar.mockResolvedValue({ status: 'ok', imputacion: { ...imputacion(), etiqueta: 'Trabajo de prueba' } } as never);
    const vista = await render(<ThemeProvider><DetalleGasto gasto={gasto()} onCerrar={() => {}} /></ThemeProvider>);
    await screen.findByTestId('detalle-gasto-imputar');
    await tocar('detalle-gasto-imputar');
    await tocar('detalle-gasto-trabajos-opcion-presupuesto:4');
    await tocar('detalle-gasto-borrar');
    expect(screen.getByTestId('detalle-gasto-trabajo-imputado')).toHaveTextContent(/Trabajo de prueba/);
    expect(mockObtener).toHaveBeenCalledTimes(1);

    let contestar: () => void = () => {};
    mockObtener.mockReturnValue(new Promise((r) => { contestar = () => r({ status: 'no_disponible' }); }));
    await vista.rerender(<ThemeProvider><DetalleGasto gasto={{ ...gasto(), imputacion: { ...SIN_IMPUTAR } }} onCerrar={() => {}} /></ThemeProvider>);
    expect(mockObtener).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('detalle-gasto-trabajo-imputado')).toHaveTextContent(/Trabajo de prueba/);
    expect(screen.getByTestId('detalle-gasto-confirmar')).toBeTruthy();

    await act(async () => { contestar(); });
    expect(screen.getByTestId('detalle-gasto-no-disponible')).toBeTruthy();
    expect(screen.getByTestId('detalle-gasto-trabajo-imputado')).toHaveTextContent(/Trabajo de prueba/);
  });
});

describe('E1.33b · «Probar de nuevo» en el detalle', () => {
  it.each([
    ['no_disponible', () => mockObtener.mockResolvedValueOnce({ status: 'no_disponible' }), 'detalle-gasto-no-disponible'],
    ['un 500', () => mockObtener.mockRejectedValueOnce(new ApiError(500, 'x')), 'detalle-gasto-error'],
  ])('(a) %s: se ve el aviso y reintentar vuelve a leer', async (_caso, fallar, testID) => {
    fallar();
    await montar(gasto());

    expect(await screen.findByTestId(testID)).toHaveTextContent('No pudimos cargar el detalle.');
    await fireEvent.press(screen.getByTestId(`${testID}-reintentar`));

    expect(await screen.findByTestId('detalle-gasto-corregir')).toBeTruthy();
    expect(screen.queryByTestId(testID)).toBeNull();
    expect(mockObtener).toHaveBeenCalledTimes(2);
  });

  it('mientras reintenta se ve el indicador', async () => {
    mockObtener.mockResolvedValueOnce({ status: 'no_disponible' });
    await montar(gasto());
    await screen.findByTestId('detalle-gasto-no-disponible');
    mockObtener.mockReturnValue(new Promise(() => {}));

    await fireEvent.press(screen.getByTestId('detalle-gasto-no-disponible-reintentar'));

    expect(screen.getByTestId('detalle-gasto-cargando')).toBeTruthy();
  });

  it('una respuesta que ya no es la última se descarta', async () => {
    let contestarVieja: () => void = () => {};
    mockObtener.mockReturnValueOnce(new Promise((r) => { contestarVieja = () => r({ status: 'no_disponible' }); }));
    const vista = await montar(gasto());
    await vista.rerender(<ThemeProvider><DetalleGasto gasto={gasto()} onCerrar={() => {}} /></ThemeProvider>);
    await screen.findByTestId('detalle-gasto-corregir');

    await act(async () => { contestarVieja(); });

    expect(screen.queryByTestId('detalle-gasto-no-disponible')).toBeNull();
    expect(screen.getByTestId('detalle-gasto-corregir')).toBeTruthy();
  });

  it.each([
    ['no_disponible', () => mockTrabajos.mockResolvedValueOnce({ status: 'no_disponible' })],
    ['una excepción', () => mockTrabajos.mockRejectedValueOnce(new ApiError(500, 'x'))],
  ])('(a) los trabajos con %s: reintentar trae la lista', async (_caso, fallar) => {
    fallar();
    await montar(gasto());
    await fireEvent.press(await screen.findByTestId('detalle-gasto-imputar'));

    expect(await screen.findByTestId('detalle-gasto-trabajos-no-disponible')).toHaveTextContent(
      'No pudimos traer tus trabajos.',
    );
    await fireEvent.press(screen.getByTestId('detalle-gasto-trabajos-no-disponible-reintentar'));

    expect(await screen.findByTestId('detalle-gasto-trabajos')).toBeTruthy();
  });
});

describe('E1.110 · el detalle del gasto es opaco', () => {
  it('(f) el fondo no deja ver la pantalla de atrás', async () => {
    await montar(gasto());
    const fondo = StyleSheet.flatten(screen.getByTestId('detalle-gasto').props.style).backgroundColor;
    expect(fondo).toMatch(/^#[0-9a-fA-F]{6}$/);
  });
});
