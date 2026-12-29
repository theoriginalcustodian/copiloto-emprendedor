import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Linking } from 'react-native';

/** Partial mock: sólo la red. `leerPresupuestoPropuesto`, REAL. `listarConceptos` resuelve vacío —
 *  el catálogo es un acelerador aparte, no lo que se está probando acá. */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    crearPresupuesto: jest.fn(),
    obtenerPresupuesto: jest.fn(),
    listarConceptos: jest.fn().mockResolvedValue({ status: 'ok', conceptos: [] }),
  };
});

import { crearPresupuesto, leerPresupuestoPropuesto, obtenerPresupuesto, type ChatMessage, type Presupuesto } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { TarjetaPresupuestoPropuesto } from './TarjetaPresupuestoPropuesto';

const mockCrear = crearPresupuesto as jest.MockedFunction<typeof crearPresupuesto>;
const mockObtener = obtenerPresupuesto as jest.MockedFunction<typeof obtenerPresupuesto>;

function propuesta(over: Record<string, unknown> = {}) {
  const p = leerPresupuestoPropuesto({
    kind: 'presupuesto_propuesto',
    data: {
      concepto: 'Instalación eléctrica',
      receptor: { nombre: 'Juan Pérez', doc_tipo: 96, doc_nro: '20123456', contacto: 'juan@mail.com' },
      items: [
        { descripcion: 'Mano de obra', cantidad: '1', precio_unitario: '30000' },
        { descripcion: 'Materiales', cantidad: '1', precio_unitario: '15000' },
      ],
      ...over,
    },
  });
  if (p == null) throw new Error('la propuesta de prueba no debería ser null');
  return p;
}

function presupuestoGuardado(numero: number): Presupuesto {
  return {
    id: 9, numero, fecha: '2026-07-24T12:00:00Z', concepto: 'Instalación eléctrica',
    receptor: { nombre: 'Juan Pérez', docTipo: 96, docNro: '20123456', condicionIva: null, domicilio: '', contacto: 'juan@mail.com' },
    items: [], cantidadItems: 2, total: '45000.00', moneda: 'ARS', docLink: null, docId: null,
    sheetFila: null, reemplazaA: null, reemplazadoPor: null, facturaId: null, facturado: false, estado: 'pendiente',
  } as unknown as Presupuesto;
}

/** `resuelto` ya llega SINCRÓNICO (patrón B, vive en el mensaje) — pero `FormularioPresupuesto`
 *  sigue disparando `listarConceptos()` (red, async) sin gate en su propio mount (línea ~155-157).
 *  Sin esperar a que asiente, esa resolución de promesa cae FUERA de cualquier `act()` de este test
 *  y pisa el `screen` del próximo — mismo `waitFor` que usaba el `montar()` original (pre-migración,
 *  cuando lo que flusheaba era la lectura async de `AsyncStorage`), ahora sólo para el catálogo. */
async function montar(
  p = propuesta(),
  opts: { mensajeId?: string; resuelto?: ChatMessage['presupuestoResuelto']; onResolver?: (patch: NonNullable<ChatMessage['presupuestoResuelto']>) => void } = {},
) {
  const r = render(
    <ThemeProvider>
      <TarjetaPresupuestoPropuesto
        propuesta={p}
        mensajeId={opts.mensajeId ?? 'assistant-1'}
        resuelto={opts.resuelto}
        onResolver={opts.onResolver}
      />
    </ThemeProvider>,
  );
  await waitFor(() =>
    expect(
      screen.queryByTestId('presupuesto-propuesto') ??
        screen.queryByTestId('presupuesto-propuesto-guardado') ??
        screen.queryByTestId('presupuesto-propuesto-descartado'),
    ).toBeTruthy(),
  );
  return r;
}

describe('TarjetaPresupuestoPropuesto', () => {
  beforeEach(() => jest.clearAllMocks());

  it('dice explícitamente que TODAVÍA no se guardó', async () => {
    await montar();

    // 14/11: la card pasó a resumen. El título nombra el registro; el aviso conserva las dos promesas.
    expect(screen.getByTestId('presupuesto-propuesto-titulo')).toHaveTextContent('Nuevo presupuesto');
    expect(screen.getByTestId('presupuesto-propuesto-aviso')).toHaveTextContent(
      'Todavía no se guardó nada. Al guardar, a tu cliente no le llega nada: se lo mandás vos.',
    );
  });

  it('muestra el concepto, el receptor y CADA ítem como resumen, con el total', async () => {
    // 14/11: filas con «Cambiar», no campos abiertos.
    await montar();

    expect(screen.getByTestId('presupuesto-propuesto-formulario-total-cifra')).toHaveTextContent('$45.000');
    expect(screen.getByTestId('presupuesto-propuesto-formulario-concepto-cambiar')).toHaveTextContent(/Instalación eléctrica/);
    expect(screen.getByTestId('presupuesto-propuesto-formulario-nombre-cambiar')).toHaveTextContent(/Juan Pérez/);
    expect(screen.getByTestId('presupuesto-propuesto-formulario-item-0-cambiar')).toHaveTextContent(/Mano de obra/);
    expect(screen.getByTestId('presupuesto-propuesto-formulario-item-1-cambiar')).toHaveTextContent(/Materiales/);
    expect(screen.queryByTestId('presupuesto-propuesto-formulario-concepto-input')).toBeNull();
  });

  it('tocar un ítem abre sus tres campos ahí mismo, con lo dictado, y «Listo» lo vuelve a cerrar', async () => {
    await montar();

    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-item-1-cambiar'));
    });
    expect(screen.getByTestId('presupuesto-propuesto-formulario-item-1-descripcion-input').props.value).toBe('Materiales');

    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-item-1-listo'));
    });
    expect(screen.queryByTestId('presupuesto-propuesto-formulario-item-1-descripcion-input')).toBeNull();
  });

  it('🔴 permite CORREGIR el monto mal transcripto de un ítem antes de guardar', async () => {
    mockCrear.mockResolvedValue({ status: 'ok', presupuesto: presupuestoGuardado(7) });
    await montar();

    // En el resumen el ítem es una fila; tocarla abre sus campos ahí mismo.
    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-item-0-cambiar'));
    });
    await act(async () => {
      fireEvent.changeText(screen.getByTestId('presupuesto-propuesto-formulario-item-0-precio-input'), '35000');
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-guardar'));
    });

    expect(mockCrear).toHaveBeenCalledWith(
      expect.objectContaining({
        items: expect.arrayContaining([expect.objectContaining({ precioUnitario: '35000' })]),
      }),
    );
  });

  it('NO es una corrección — no manda `reemplazaA` ni dice "Corregir el N°"', async () => {
    mockCrear.mockResolvedValue({ status: 'ok', presupuesto: presupuestoGuardado(7) });
    await montar();

    expect(screen.queryByText(/Corregir el N°/)).toBeNull();

    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-guardar'));
    });

    expect(mockCrear).toHaveBeenCalledWith(expect.not.objectContaining({ reemplazaA: expect.anything() }));
  });

  it('al guardar se convierte en confirmación con el número asignado', async () => {
    mockCrear.mockResolvedValue({ status: 'ok', presupuesto: presupuestoGuardado(7) });
    await montar();

    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-guardar'));
    });

    await waitFor(() => expect(screen.getByTestId('presupuesto-propuesto-guardado')).toBeTruthy());
    expect(screen.getByTestId('presupuesto-propuesto-guardado-titulo')).toHaveTextContent('Presupuesto anotado — N° 7');
    // `pres-ciclo` (mapeo 2026-10-12): el recibo trae el total y el receptor, como el `REC` del prototipo.
    expect(screen.getByTestId('presupuesto-propuesto-guardado-detalle-0')).toHaveTextContent('$45.000 · Juan Pérez');
    // Sin docLink no hay «Doc guardado en tu Drive» ni enlace: `null` no es un error (docstring de `Presupuesto`).
    expect(screen.getByTestId('presupuesto-propuesto-guardado-detalle-1')).toHaveTextContent(/^Pendiente$/);
    expect(screen.queryByTestId('presupuesto-propuesto-guardado-enlace')).toBeNull();
    expect(screen.queryByTestId('presupuesto-propuesto-formulario-guardar')).toBeNull();
  });

  it('con Doc generado el recibo ofrece el enlace «Doc» y dice que quedó en su Drive', async () => {
    mockCrear.mockResolvedValue({
      status: 'ok',
      presupuesto: { ...presupuestoGuardado(7), docLink: 'https://docs.google.com/document/d/abc' },
    });
    await montar();

    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-guardar'));
    });

    await waitFor(() => expect(screen.getByTestId('presupuesto-propuesto-guardado-enlace')).toBeTruthy());
    expect(screen.getByTestId('presupuesto-propuesto-guardado-detalle-1')).toHaveTextContent(
      'Pendiente · Doc guardado en tu Drive',
    );
  });

  it('control negativo: sin estado del backend no afirma «Pendiente»', async () => {
    mockCrear.mockResolvedValue({ status: 'ok', presupuesto: { ...presupuestoGuardado(7), estado: null } });
    await montar();

    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-guardar'));
    });

    await waitFor(() => expect(screen.getByTestId('presupuesto-propuesto-guardado')).toBeTruthy());
    expect(screen.getByTestId('presupuesto-propuesto-guardado')).not.toHaveTextContent(/Pendiente/);
  });

  it('el botón de salida dice «Descartar», como el mapa', async () => {
    await montar();

    expect(screen.getByTestId('presupuesto-propuesto-formulario-cancelar')).toHaveTextContent('Descartar');
  });

  it('con la sugerencia del backend el recibo ofrece «Mandalo por mail» y abre el mailto con el presupuesto escrito, sin el link del Doc', async () => {
    const abrir = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    mockCrear.mockResolvedValue({
      status: 'ok',
      presupuesto: { ...presupuestoGuardado(7), docLink: 'https://docs.google.com/document/d/abc' },
      sugerencias: { mandarPorMail: { docLink: 'https://docs.google.com/document/d/abc' } },
    });
    await montar();

    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-guardar'));
    });

    await waitFor(() => expect(screen.getByTestId('presupuesto-propuesto-guardado-mandar-por-mail')).toBeTruthy());
    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-guardado-mandar-por-mail'));
    });
    expect(abrir).toHaveBeenCalledTimes(1);
    const url = String(abrir.mock.calls[0]?.[0]);
    expect(url.startsWith('mailto:')).toBe(true);
    expect(decodeURIComponent(url)).toContain('Total: $45.000');
    expect(url).not.toContain('docs.google.com');
    abrir.mockRestore();
  });

  it('control negativo: sin `sugerencias.mandarPorMail` el chip NO aparece (no hay Doc que mandar)', async () => {
    mockCrear.mockResolvedValue({ status: 'ok', presupuesto: presupuestoGuardado(7), sugerencias: null });
    await montar();

    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-guardar'));
    });

    await waitFor(() => expect(screen.getByTestId('presupuesto-propuesto-guardado')).toBeTruthy());
    expect(screen.queryByTestId('presupuesto-propuesto-guardado-mandar-por-mail')).toBeNull();
  });

  it('🔴 agregar/quitar filas YA está activo en la card — sin modo acotado (decisión del operador, se queda)', async () => {
    await montar();

    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-agregar-item'));
    });
    expect(screen.getByTestId('presupuesto-propuesto-formulario-item-2-descripcion-input')).toBeTruthy();

    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-item-2-quitar'));
    });
    expect(screen.queryByTestId('presupuesto-propuesto-formulario-item-2-descripcion-input')).toBeNull();
  });

  it('descartar no guarda nada', async () => {
    await montar();

    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-cancelar'));
    });

    expect(screen.getByTestId('presupuesto-propuesto-descartado')).toBeTruthy();
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('🔴 tocar Guardar dos veces rápido NO dispara una segunda llamada, y manda la idem_key derivada del mensajeId', async () => {
    let resolver: (v: Awaited<ReturnType<typeof crearPresupuesto>>) => void = () => {};
    mockCrear.mockReturnValue(new Promise((r) => { resolver = r; }));
    await montar();

    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-guardar'));
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-guardar'));
    });

    expect(mockCrear).toHaveBeenCalledTimes(1);
    // BL-V32: ya no nace con el montaje (UUID) — se DERIVA del `mensajeId` de la card ('assistant-1',
    // ver `montar()` arriba), con el prefijo `presupuesto:` para no chocar con la idem_key de otra alta.
    expect(mockCrear.mock.calls[0]?.[0].idemKey).toBe('presupuesto:assistant-1');
    await act(async () => resolver({ status: 'ok', presupuesto: presupuestoGuardado(7) }));
  });

  it('K-01: un reintento tras error usa la MISMA idem_key (regenerarla anularía la protección)', async () => {
    mockCrear.mockRejectedValueOnce(new Error('red')).mockResolvedValueOnce({ status: 'ok', presupuesto: presupuestoGuardado(7) });
    await montar();

    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-guardar'));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-guardar'));
    });

    expect(mockCrear).toHaveBeenCalledTimes(2);
    expect(mockCrear.mock.calls[1]?.[0].idemKey).toBe(mockCrear.mock.calls[0]?.[0].idemKey);
  });

  /**
   * GUARDM parte 2 — guard cross-remount MIGRADO de patrón A (`AsyncStorage`, K-01/BL-D1) a patrón B
   * (`resuelto`/`onResolver`, la marca vive DENTRO del mensaje). Control positivo/negativo mismo
   * criterio que `hitlRespondido` en `ListaMensajes.test.tsx`.
   */
  describe('guard cross-remount (patrón B)', () => {
    it('control positivo: `resuelto: guardado` renderiza DIRECTO el terminal, sin el formulario', async () => {
      await montar(propuesta(), { resuelto: { estado: 'guardado', numero: 7 } });

      expect(screen.getByTestId('presupuesto-propuesto-guardado')).toHaveTextContent(
        'Presupuesto anotado — N° 7',
      );
      expect(screen.queryByTestId('presupuesto-propuesto-formulario-guardar')).toBeNull();
      expect(mockCrear).not.toHaveBeenCalled();
    });

    it('control positivo: `resuelto: descartado` renderiza DIRECTO el terminal de descarte', async () => {
      await montar(propuesta(), { resuelto: { estado: 'descartado' } });

      expect(screen.getByTestId('presupuesto-propuesto-descartado')).toBeTruthy();
      expect(screen.queryByTestId('presupuesto-propuesto-formulario-guardar')).toBeNull();
    });

    it('control negativo: sin `resuelto` sigue arrancando editable, como antes', async () => {
      await montar();

      expect(screen.getByTestId('presupuesto-propuesto-formulario-guardar')).toBeTruthy();
    });

    it('al guardar, llama a `onResolver` con el número asignado', async () => {
      mockCrear.mockResolvedValue({ status: 'ok', presupuesto: presupuestoGuardado(7) });
      const onResolver = jest.fn();
      await montar(propuesta(), { onResolver });

      await act(async () => {
        fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-guardar'));
      });

      await waitFor(() => expect(screen.getByTestId('presupuesto-propuesto-guardado')).toBeTruthy());
      expect(onResolver).toHaveBeenCalledWith({ estado: 'guardado', numero: 7, id: 9 });
    });

    it('al descartar, llama a `onResolver` con `descartado`', async () => {
      const onResolver = jest.fn();
      await montar(propuesta(), { onResolver });

      await act(async () => {
        fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-cancelar'));
      });

      expect(onResolver).toHaveBeenCalledWith({ estado: 'descartado' });
    });
  });

  /**
   * SM-N5: lo persistido es el `id` y no una copia de los datos, para que haya una sola fuente de verdad. El
   * estado no vuelve al rehidratar aunque el backend lo traiga: lo que se muestra acá es el recibo de lo que se
   * anotó, y el estado de hoy se consulta en Presupuestos.
   */
  describe('rehidratación (SM-N5)', () => {
    const guardado = { estado: 'guardado', numero: 7, id: 9 } as const;

    it('relee por `id` y muestra importe y cliente, sin el estado', async () => {
      mockObtener.mockResolvedValue({ status: 'ok', presupuesto: presupuestoGuardado(7) });
      await montar(propuesta(), { resuelto: guardado });

      await waitFor(() =>
        expect(screen.getByTestId('presupuesto-propuesto-guardado-detalle-0')).toHaveTextContent('$45.000 · Juan Pérez'),
      );
      expect(mockObtener).toHaveBeenCalledWith(9);
      expect(screen.getByTestId('presupuesto-propuesto-guardado')).not.toHaveTextContent(/Pendiente/);
      expect(screen.queryByTestId('presupuesto-propuesto-guardado-detalle-1')).toBeNull();
    });

    it('un presupuesto aprobado después tampoco muestra estado, y el importe es el de hoy', async () => {
      mockObtener.mockResolvedValue({
        status: 'ok',
        presupuesto: { ...presupuestoGuardado(7), estado: 'aprobado', total: '60000.00' } as Presupuesto,
      });
      await montar(propuesta(), { resuelto: guardado });

      await waitFor(() =>
        expect(screen.getByTestId('presupuesto-propuesto-guardado-detalle-0')).toHaveTextContent('$60.000 · Juan Pérez'),
      );
      expect(screen.getByTestId('presupuesto-propuesto-guardado')).not.toHaveTextContent(/aprob|Pendiente/i);
    });

    it('un mensaje viejo, sin `id`, no consulta nada y queda con el título', async () => {
      await montar(propuesta(), { resuelto: { estado: 'guardado', numero: 7 } });

      expect(mockObtener).not.toHaveBeenCalled();
      expect(screen.getByTestId('presupuesto-propuesto-guardado-titulo')).toHaveTextContent('Presupuesto anotado — N° 7');
      expect(screen.queryByTestId('presupuesto-propuesto-guardado-detalle-0')).toBeNull();
    });

    it('🔴 un `id` que el backend no reconoce como propio (404) no pinta datos', async () => {
      mockObtener.mockResolvedValue({ status: 'no_encontrado' });
      await montar(propuesta(), { resuelto: guardado });

      await waitFor(() => expect(mockObtener).toHaveBeenCalledWith(9));
      await act(async () => {});
      expect(screen.getByTestId('presupuesto-propuesto-guardado-titulo')).toHaveTextContent('Presupuesto anotado — N° 7');
      expect(screen.queryByTestId('presupuesto-propuesto-guardado-detalle-0')).toBeNull();
    });

    it('si la relectura falla, la card sigue en pie con el título', async () => {
      mockObtener.mockRejectedValue(new Error('red'));
      await montar(propuesta(), { resuelto: guardado });

      await waitFor(() => expect(mockObtener).toHaveBeenCalledWith(9));
      await act(async () => {});
      expect(screen.getByTestId('presupuesto-propuesto-guardado-titulo')).toHaveTextContent('Presupuesto anotado — N° 7');
    });

    it('recién guardado no relee: ya tiene el dato, con su estado', async () => {
      mockCrear.mockResolvedValue({ status: 'ok', presupuesto: presupuestoGuardado(7) });
      await montar();

      await act(async () => {
        fireEvent.press(screen.getByTestId('presupuesto-propuesto-formulario-guardar'));
      });

      await waitFor(() => expect(screen.getByTestId('presupuesto-propuesto-guardado-detalle-1')).toHaveTextContent(/^Pendiente$/));
      expect(mockObtener).not.toHaveBeenCalled();
    });
  });
});
