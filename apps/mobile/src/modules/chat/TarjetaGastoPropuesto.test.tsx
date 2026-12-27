import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

/** Partial mock: sólo la red. `ApiError`, `leerGastoPropuesto` y los formateadores, REALES. */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return { ...actual, crearGasto: jest.fn() };
});

import { crearGasto, leerGastoPropuesto, type ChatMessage, type Gasto } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { TarjetaGastoPropuesto } from './TarjetaGastoPropuesto';

const mockCrear = crearGasto as jest.MockedFunction<typeof crearGasto>;

function propuesta(over: Record<string, unknown> = {}) {
  const p = leerGastoPropuesto({
    kind: 'gasto_propuesto',
    data: {
      monto: '50000.00',
      fecha: '2026-07-20',
      categoria: 'mercaderia',
      proveedor: 'Distribuidora Sur',
      medio_pago: null,
      descripcion: 'pagué quince mil de mercadería',
      origen: 'voz',
      ...over,
    },
  });
  if (p == null) throw new Error('la propuesta de prueba no debería ser null');
  return p;
}

function gastoGuardado(monto: string): Gasto {
  return {
    id: 9, monto, montoSugerido: null, fecha: '2026-07-20', categoria: 'mercaderia',
    proveedor: 'Distribuidora Sur', medioPago: null, descripcion: null, origen: 'voz',
    creadoEn: '2026-07-22T02:00:00+00:00', imputacion: null,
  };
}

async function montar(
  p = propuesta(),
  opts: { resuelto?: ChatMessage['gastoResuelto']; onResolver?: (patch: NonNullable<ChatMessage['gastoResuelto']>) => void } = {},
) {
  return render(
    <ThemeProvider>
      <TarjetaGastoPropuesto propuesta={p} resuelto={opts.resuelto} onResolver={opts.onResolver} />
    </ThemeProvider>,
  );
}

describe('TarjetaGastoPropuesto', () => {
  beforeEach(() => jest.clearAllMocks());

  it('dice explícitamente que TODAVÍA no se guardó', async () => {
    // Sin este cartel el emprendedor lee el "listo" del copiloto, no toca Guardar, y el gasto se
    // pierde creyendo los dos que estaba hecho.
    await montar();

    // 14/11: la card pasó a resumen. El título nombra el registro y el aviso es el contrato, textual.
    expect(screen.getByTestId('gasto-propuesto-titulo')).toHaveTextContent('Nuevo gasto');
    expect(screen.getByTestId('gasto-propuesto-aviso')).toHaveTextContent('Todavía no se guardó nada.');
  });

  it('muestra lo que entendió como RESUMEN: la cifra y una fila por dato, sin la cita de lo dictado', async () => {
    // 14/11 (Martin): la cita repetía por tercera vez lo que ya está en la burbuja del usuario y en «Detalle».
    await montar();

    expect(screen.queryByTestId('gasto-propuesto-dicho')).toBeNull();
    expect(screen.getByTestId('gasto-monto-cifra')).toHaveTextContent('$50.000,00');
    expect(screen.getByTestId('gasto-categoria-cambiar')).toBeTruthy();
    // Lo dictado sigue a la vista, como dato editable.
    expect(screen.getByTestId('gasto-descripcion-cambiar')).toHaveTextContent(/pagué quince mil de mercadería/);
    // Los campos no están abiertos de entrada: ni el monto ni los ocho chips de categoría.
    expect(screen.queryByTestId('gasto-monto-input')).toBeNull();
    expect(screen.queryByTestId('gasto-categoria')).toBeNull();
  });

  it('los opcionales vacíos quedan detrás de «Agregar…» y se abren al tocarlo', async () => {
    await montar();

    expect(screen.queryByTestId('gasto-medio-pago-input')).toBeNull();
    await act(async () => {
      fireEvent.press(screen.getByTestId('gasto-mas-datos'));
    });
    expect(screen.getByTestId('gasto-medio-pago-input')).toBeTruthy();
  });

  it('tocar la categoría abre los chips ahí mismo y elegir uno la cierra', async () => {
    await montar();

    await act(async () => {
      fireEvent.press(screen.getByTestId('gasto-categoria-cambiar'));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('gasto-categoria-opcion-transporte'));
    });

    expect(screen.queryByTestId('gasto-categoria')).toBeNull();
    expect(screen.getByTestId('gasto-categoria-cambiar')).toHaveTextContent(/Transporte/);
  });

  it('🔴 permite CORREGIR el monto mal transcripto antes de guardar', async () => {
    // El caso que justifica que esto sea un formulario y no un sí/no: Whisper entendió "cincuenta
    // mil" donde se dijo "quince mil". Con un sí/no sólo se podría aceptar el error o repetir todo
    // el dictado.
    mockCrear.mockResolvedValue({ status: 'ok', gasto: gastoGuardado('15000.00') });
    await montar();

    // En el resumen el monto es una cifra; tocarla abre el campo ahí mismo.
    await act(async () => {
      fireEvent.press(screen.getByTestId('gasto-monto-cambiar'));
    });
    await act(async () => {
      fireEvent.changeText(screen.getByTestId('gasto-monto-input'), '15000');
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('gasto-guardar'));
    });

    expect(mockCrear).toHaveBeenCalledWith(expect.objectContaining({ monto: '15000' }));
  });

  it('manda la FECHA que resolvió el motor, no la de hoy', async () => {
    // Es la única situación en la que la app manda `fecha`: el motor ya resolvió «ayer»/«el lunes».
    // Omitirla haría que el backend ponga hoy, y los días 30 y 31 eso mueve el gasto de MES.
    mockCrear.mockResolvedValue({ status: 'ok', gasto: gastoGuardado('50000.00') });
    await montar();

    await act(async () => {
      fireEvent.press(screen.getByTestId('gasto-guardar'));
    });

    expect(mockCrear).toHaveBeenCalledWith(expect.objectContaining({ fecha: '2026-07-20', origen: 'voz' }));
  });

  it('al guardar se convierte en confirmación y ya no se puede volver a mandar', async () => {
    mockCrear.mockResolvedValue({ status: 'ok', gasto: gastoGuardado('50000.00') });
    await montar();

    await act(async () => {
      fireEvent.press(screen.getByTestId('gasto-guardar'));
    });

    await waitFor(() => expect(screen.getByTestId('gasto-propuesto-guardado')).toBeTruthy());
    expect(screen.getByTestId('gasto-propuesto-guardado')).toHaveTextContent('Gasto anotado: $50.000,00');
    // El botón desaparece: una card que sigue posteable después de guardar es un gasto duplicado.
    expect(screen.queryByTestId('gasto-guardar')).toBeNull();
  });

  it('descartar no guarda nada', async () => {
    await montar();

    await act(async () => {
      fireEvent.press(screen.getByTestId('gasto-cancelar'));
    });

    expect(screen.getByTestId('gasto-propuesto-descartado')).toBeTruthy();
    expect(mockCrear).not.toHaveBeenCalled();
  });

  describe('origen: "foto" — Gastos Fase 2, addendum de la foto', () => {
    it('🔴 arranca con el monto VACÍO y Guardar deshabilitado — el diseño, no un dato roto', async () => {
      const p = propuesta({ origen: 'foto', monto: '', monto_sugerido: '1076.21' });
      await montar(p);

      expect(screen.getByTestId('gasto-monto-input').props.value).toBe('');
      expect(screen.getByTestId('gasto-guardar').props.accessibilityState?.disabled).toBe(true);
    });

    it('🔴 la sugerencia se muestra pero NO pre-carga el monto — hay que TOCARLA', async () => {
      const p = propuesta({ origen: 'foto', monto: '', monto_sugerido: '1076.21' });
      await montar(p);

      expect(screen.getByTestId('gasto-monto-sugerido')).toHaveTextContent('Del ticket leímos: $1.076,21 — tocá para usarlo');
      expect(screen.getByTestId('gasto-monto-input').props.value).toBe('');
    });

    it('tocar la sugerencia llena el campo — recién ahí se puede guardar', async () => {
      mockCrear.mockResolvedValue({ status: 'ok', gasto: gastoGuardado('1076.21') });
      const p = propuesta({ origen: 'foto', monto: '', monto_sugerido: '1076.21' });
      await montar(p);

      await act(async () => { fireEvent.press(screen.getByTestId('gasto-monto-sugerido')); });

      expect(screen.getByTestId('gasto-monto-input').props.value).toBe('1076,21');
      await act(async () => { fireEvent.press(screen.getByTestId('gasto-guardar')); });
      expect(mockCrear).toHaveBeenCalledWith(
        expect.objectContaining({ monto: '1076.21', origen: 'foto', montoSugerido: '1076.21' }),
      );
    });

    it('el usuario puede IGNORAR la sugerencia y tipear otro monto — nunca se le impone', async () => {
      mockCrear.mockResolvedValue({ status: 'ok', gasto: gastoGuardado('500.00') });
      const p = propuesta({ origen: 'foto', monto: '', monto_sugerido: '1076.21' });
      await montar(p);

      await act(async () => {
        fireEvent.changeText(screen.getByTestId('gasto-monto-input'), '500');
      });
      await act(async () => { fireEvent.press(screen.getByTestId('gasto-guardar')); });

      // `montoSugerido` viaja igual (para poder medir que el usuario corrigió), pero `monto` es el suyo.
      expect(mockCrear).toHaveBeenCalledWith(
        expect.objectContaining({ monto: '500', montoSugerido: '1076.21' }),
      );
    });

    it('sin `monto_sugerido` (el OCR no pudo leer nada) no muestra ninguna sugerencia', async () => {
      const p = propuesta({ origen: 'foto', monto: '' });
      await montar(p);

      expect(screen.queryByTestId('gasto-monto-sugerido')).toBeNull();
    });
  });

  /**
   * GUARDM parte 2 — guard cross-remount patrón B: la marca vive en `mensaje.gastoResuelto`
   * (`ListaMensajes.tsx` la deriva y la pasa como `resuelto`), no en un `useState` que se evapora al
   * remontar. Control positivo/negativo mismo criterio que `hitlRespondido` en `ListaMensajes.test.tsx`.
   */
  describe('guard cross-remount (patrón B)', () => {
    it('control positivo: `resuelto: guardado` renderiza DIRECTO el terminal, sin el formulario', async () => {
      await montar(propuesta(), { resuelto: { estado: 'guardado', monto: '50000.00' } });

      expect(screen.getByTestId('gasto-propuesto-guardado')).toHaveTextContent('Gasto anotado: $50.000,00');
      expect(screen.queryByTestId('gasto-guardar')).toBeNull();
      expect(mockCrear).not.toHaveBeenCalled();
    });

    it('control positivo: `resuelto: descartado` renderiza DIRECTO el terminal de descarte', async () => {
      await montar(propuesta(), { resuelto: { estado: 'descartado' } });

      expect(screen.getByTestId('gasto-propuesto-descartado')).toBeTruthy();
      expect(screen.queryByTestId('gasto-guardar')).toBeNull();
    });

    it('control negativo: sin `resuelto` sigue arrancando editable, como antes', async () => {
      await montar();

      // «Editable» = sigue ofreciendo guardar y cambiar; el campo del monto ya no está abierto de entrada.
      expect(screen.getByTestId('gasto-guardar')).toBeTruthy();
      expect(screen.getByTestId('gasto-monto-cambiar')).toBeTruthy();
      expect(screen.queryByTestId('gasto-propuesto-guardado')).toBeNull();
    });

    it('al guardar, llama a `onResolver` con el monto guardado -- lo que persiste el mensaje', async () => {
      mockCrear.mockResolvedValue({ status: 'ok', gasto: gastoGuardado('50000.00') });
      const onResolver = jest.fn();
      await montar(propuesta(), { onResolver });

      await act(async () => {
        fireEvent.press(screen.getByTestId('gasto-guardar'));
      });

      await waitFor(() => expect(screen.getByTestId('gasto-propuesto-guardado')).toBeTruthy());
      expect(onResolver).toHaveBeenCalledWith({ estado: 'guardado', monto: '50000.00' });
    });

    it('al descartar, llama a `onResolver` con `descartado`', async () => {
      const onResolver = jest.fn();
      await montar(propuesta(), { onResolver });

      await act(async () => {
        fireEvent.press(screen.getByTestId('gasto-cancelar'));
      });

      expect(onResolver).toHaveBeenCalledWith({ estado: 'descartado' });
    });
  });
});
