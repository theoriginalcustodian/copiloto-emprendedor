import { cleanup, fireEvent, render as renderRaw, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@copiloto/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@copiloto/core')>()),
  registrarIngreso: vi.fn(), completarIngreso: vi.fn(), releerIngreso: vi.fn(),
}));

import { ApiError, registrarIngreso, completarIngreso, releerIngreso, type Ingreso } from '@copiloto/core';

import { FormularioIngreso } from './FormularioIngreso';

const registrarIngresoMock = registrarIngreso as unknown as ReturnType<typeof vi.fn>;
const completarIngresoMock = completarIngreso as unknown as ReturnType<typeof vi.fn>;
const releerIngresoMock = releerIngreso as unknown as ReturnType<typeof vi.fn>;
const escribir = async (id: string, v: string) => { fireEvent.change(screen.getByTestId(id), { target: { value: v } }); };
const tocar = async (id: string) => { fireEvent.click(screen.getByTestId(id)); };
const render = async (el: React.ReactElement) => renderRaw(el);
afterEach(cleanup);

const fila = (over: Partial<Ingreso> = {}) =>
  ({ id: 7, monto: '1000.00', medio: 'efectivo', clienteNombre: null, concepto: null, fecha: '2026-12-27', falta: [], ...over }) as Ingreso;
const corte = () => new TypeError('Network request failed');
const NO_CONFIRMADO = 'No pudimos confirmar si se guardó. Probá de nuevo.';
const onGuardado = vi.fn();
const onCancelar = vi.fn();
const onListo = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  registrarIngresoMock.mockReset();
  completarIngresoMock.mockReset();
});

async function montar() {
  const r = await render(<FormularioIngreso onGuardado={onGuardado} onCancelar={onCancelar} onListo={onListo} />);
  await escribir('ingreso-monto', '1000');
  await escribir('ingreso-medio', 'efectivo');
  return r;
}
async function guardar(veces: number) {
  await tocar('ingreso-guardar');
  await waitFor(() => expect(registrarIngresoMock).toHaveBeenCalledTimes(veces));
}
/** El primer intento se corta; el reintento devuelve la fila de ese intento. */
async function cortarYCambiar(monto: string, medio = 'efectivo') {
  registrarIngresoMock.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', ingreso: fila() });
  await montar();
  await guardar(1);
  await waitFor(() => expect(screen.getByText(NO_CONFIRMADO)).toBeTruthy());
  await escribir('ingreso-monto', monto);
  await escribir('ingreso-medio', medio);
  await guardar(2);
}

describe('FormularioIngreso — el monto corregido tras un corte (E1.111)', () => {
  it('corrige la fila con un PATCH y recién ahí avisa', async () => {
    completarIngresoMock.mockResolvedValue({ status: 'ok', ingreso: fila({ monto: '1500.00' }) });
    await cortarYCambiar('1500');
    await waitFor(() => expect(onGuardado).toHaveBeenCalledWith(fila({ monto: '1500.00' })));
    expect(completarIngresoMock).toHaveBeenCalledWith(7, { monto: '1500' });
    expect(onGuardado).toHaveBeenCalledTimes(1);
    expect(registrarIngresoMock.mock.calls[1]?.[0].idemKey).toBe(registrarIngresoMock.mock.calls[0]?.[0].idemKey);
  });

  it('también vacía el medio', async () => {
    completarIngresoMock.mockResolvedValue({ status: 'ok', ingreso: fila({ medio: null }) });
    await cortarYCambiar('1000', '');
    await waitFor(() => expect(completarIngresoMock).toHaveBeenCalledWith(7, { medio: '' }));
  });

  it('el reintento idéntico no escribe nada', async () => {
    await cortarYCambiar('1000');
    await waitFor(() => expect(onGuardado).toHaveBeenCalledWith(fila()));
    expect(completarIngresoMock).not.toHaveBeenCalled();
  });

  it('sin un corte previo no escribe, aunque lo devuelto difiera (tarjeta del chat remontada)', async () => {
    registrarIngresoMock.mockResolvedValue({ status: 'ok', ingreso: fila() });
    await montar();
    await escribir('ingreso-monto', '1500');
    await guardar(1);
    await waitFor(() => expect(onGuardado).toHaveBeenCalled());
    expect(completarIngresoMock).not.toHaveBeenCalled();
  });

  it('dos intentos distintos sin ningún corte tampoco escriben', async () => {
    registrarIngresoMock
      .mockResolvedValueOnce({ status: 'posible_duplicado', mensaje: 'Hay uno parecido', candidato: fila() })
      .mockResolvedValue({ status: 'ok', ingreso: fila() });
    await montar();
    await guardar(1);
    await waitFor(() => expect(screen.getByTestId('ingreso-confirmar-duplicado')).toBeTruthy());
    await escribir('ingreso-monto', '1500');
    await tocar('ingreso-confirmar-duplicado');
    await waitFor(() => expect(onGuardado).toHaveBeenCalled());
    expect(completarIngresoMock).not.toHaveBeenCalled();
  });

  it('una respuesta ilegible (`no_disponible`) también cuenta como corte', async () => {
    registrarIngresoMock.mockResolvedValueOnce({ status: 'no_disponible' }).mockResolvedValue({ status: 'ok', ingreso: fila() });
    completarIngresoMock.mockResolvedValue({ status: 'ok', ingreso: fila({ monto: '1500.00' }) });
    await montar();
    await guardar(1);
    await escribir('ingreso-monto', '1500');
    await guardar(2);
    await waitFor(() => expect(completarIngresoMock).toHaveBeenCalledWith(7, { monto: '1500' }));
  });

  for (const [caso, falla] of [
    ['se corta', () => completarIngresoMock.mockRejectedValueOnce(corte())],
    ['vuelve ilegible', () => completarIngresoMock.mockResolvedValueOnce({ status: 'no_disponible' })],
  ] as const) {
    it(`si el PATCH ${caso} no dice que guardó, y el reintento conserva la clave y vuelve a mandar el monto`, async () => {
      falla();
      completarIngresoMock.mockResolvedValue({ status: 'ok', ingreso: fila({ monto: '1500.00' }) });
      await cortarYCambiar('1500');
      await waitFor(() => expect(screen.getByText(NO_CONFIRMADO)).toBeTruthy());
      expect(onGuardado).not.toHaveBeenCalled();
      // Vuelve a lo del primer intento: el monto quedó en duda y se manda igual.
      await escribir('ingreso-monto', '1000');
      await guardar(3);
      await waitFor(() => expect(onGuardado).toHaveBeenCalledTimes(1));
      expect(completarIngresoMock).toHaveBeenLastCalledWith(7, { monto: '1000' });
      const claves = registrarIngresoMock.mock.calls.map((c) => c[0].idemKey);
      expect(new Set(claves).size).toBe(1);
    });
  }

  for (const [quedo, monto] of [['entró', '1500.00'], ['no entró', '1000.00']] as const) {
    it(`con el PATCH sin confirmar (${quedo}), cancelar relee y avisa lo guardado`, async () => {
      completarIngresoMock.mockRejectedValue(corte());
      releerIngresoMock.mockResolvedValue(fila({ monto, falta: null }));
      await cortarYCambiar('1500');
      await waitFor(() => expect(screen.getByText(NO_CONFIRMADO)).toBeTruthy());
      await tocar('ingreso-cancelar');
      await waitFor(() => expect(onGuardado).toHaveBeenCalledWith(fila({ monto })));
      expect(releerIngresoMock).toHaveBeenCalledWith(7);
      expect(onGuardado).toHaveBeenCalledTimes(1);
      expect(onCancelar).not.toHaveBeenCalled();
    });

    it(`con el PATCH sin confirmar (${quedo}), «es el mismo» avisa con el candidato`, async () => {
      completarIngresoMock.mockRejectedValue(corte());
      await cortarYCambiar('1500');
      await waitFor(() => expect(screen.getByText(NO_CONFIRMADO)).toBeTruthy());
      registrarIngresoMock.mockResolvedValueOnce({ status: 'posible_duplicado', mensaje: 'Hay uno parecido', candidato: fila({ monto, falta: null }) });
      await guardar(3);
      await waitFor(() => expect(screen.getByTestId('ingreso-descartar-duplicado')).toBeTruthy());
      await tocar('ingreso-descartar-duplicado');
      expect(onGuardado).toHaveBeenCalledWith(fila({ monto }));
      expect(onGuardado).toHaveBeenCalledTimes(1);
      expect(releerIngresoMock).not.toHaveBeenCalled();
      expect(onCancelar).not.toHaveBeenCalled();
    });
  }

  it('mientras relee, otro toque no avisa dos veces ni escribe', async () => {
    completarIngresoMock.mockRejectedValue(corte());
    let soltar: (v: unknown) => void = () => {};
    releerIngresoMock.mockImplementation(() => new Promise((r) => { soltar = r; }));
    await cortarYCambiar('1500');
    await waitFor(() => expect(screen.getByText(NO_CONFIRMADO)).toBeTruthy());
    await tocar('ingreso-cancelar');
    await tocar('ingreso-cancelar');
    await tocar('ingreso-guardar');
    soltar(fila({ monto: '1500.00' }));
    await waitFor(() => expect(onGuardado).toHaveBeenCalledTimes(1));
    expect(releerIngresoMock).toHaveBeenCalledTimes(1);
    expect(registrarIngresoMock).toHaveBeenCalledTimes(2);
  });

  it('si la fila ya no existe al corregir, cancelar no afirma nada', async () => {
    completarIngresoMock.mockResolvedValue({ status: 'no_encontrado' });
    await cortarYCambiar('1500');
    await waitFor(() => expect(completarIngresoMock).toHaveBeenCalled());
    await tocar('ingreso-cancelar');
    expect(onCancelar).toHaveBeenCalled();
    expect(onGuardado).not.toHaveBeenCalled();
  });

  it('un rechazo del alta no cuenta como corte', async () => {
    registrarIngresoMock.mockRejectedValueOnce(new ApiError(401, 'no', 'no')).mockResolvedValue({ status: 'ok', ingreso: fila() });
    await montar();
    await guardar(1);
    await escribir('ingreso-monto', '1500');
    await guardar(2);
    await waitFor(() => expect(onGuardado).toHaveBeenCalled());
    expect(completarIngresoMock).not.toHaveBeenCalled();
  });

  it('si no se puede releer, la card no afirma nada y la pantalla vuelve a la lista', async () => {
    completarIngresoMock.mockRejectedValue(corte());
    releerIngresoMock.mockResolvedValue(undefined);
    for (const mensajeId of ['m1', undefined]) {
      vi.clearAllMocks();
      registrarIngresoMock.mockReset();
      registrarIngresoMock.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', ingreso: fila() });
      const r = await render(<FormularioIngreso mensajeId={mensajeId} onGuardado={onGuardado} onCancelar={onCancelar} />);
      await escribir('ingreso-monto', '1000');
      await guardar(1);
      await escribir('ingreso-monto', '1500');
      await guardar(2);
      await waitFor(() => expect(completarIngresoMock).toHaveBeenCalled());
      await waitFor(() => expect(screen.getByText(NO_CONFIRMADO)).toBeTruthy());
      await tocar('ingreso-cancelar');
      if (mensajeId === undefined) await waitFor(() => expect(onCancelar).toHaveBeenCalled());
      else await waitFor(() => expect(screen.getByText(/No pudimos confirmar qué quedó guardado/)).toBeTruthy());
      expect(onGuardado).not.toHaveBeenCalled();
      expect(onCancelar).toHaveBeenCalledTimes(mensajeId === undefined ? 1 : 0);
      await r.unmount();
    }
  });

  it('cancelar después de un PATCH rechazado avisa lo que sí quedó, sin releer', async () => {
    completarIngresoMock.mockRejectedValue(new ApiError(400, 'no', 'no'));
    await cortarYCambiar('1500');
    await waitFor(() => expect(completarIngresoMock).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('ingreso-error')).toBeTruthy());
    await tocar('ingreso-cancelar');
    expect(onGuardado).toHaveBeenCalledWith(fila());
    expect(onListo).toHaveBeenCalled();
    expect(onCancelar).not.toHaveBeenCalled();
    expect(releerIngresoMock).not.toHaveBeenCalled();
  });

  it('tras «es otro cobro» también corrige, y el botón de guardar vuelve si el PATCH falla', async () => {
    registrarIngresoMock
      .mockRejectedValueOnce(corte())
      .mockResolvedValueOnce({ status: 'posible_duplicado', mensaje: 'Hay uno parecido', candidato: fila() })
      .mockResolvedValue({ status: 'ok', ingreso: fila() });
    completarIngresoMock.mockRejectedValue(corte());
    await montar();
    await guardar(1);
    await escribir('ingreso-monto', '1500');
    await guardar(2);
    await waitFor(() => expect(screen.getByTestId('ingreso-confirmar-duplicado')).toBeTruthy());
    await tocar('ingreso-confirmar-duplicado');
    await waitFor(() => expect(completarIngresoMock).toHaveBeenCalledWith(7, { monto: '1500' }));
    await waitFor(() => expect(screen.getByTestId('ingreso-guardar')).toBeTruthy());
    expect(onGuardado).not.toHaveBeenCalled();
  });

  it('si la respuesta llega con el formulario cerrado, no escribe: quien escucha relee', async () => {
    let soltar: (v: unknown) => void = () => {};
    registrarIngresoMock.mockRejectedValueOnce(corte()).mockImplementationOnce(() => new Promise((r) => { soltar = r; }));
    const r = await montar();
    await guardar(1);
    await escribir('ingreso-monto', '1500');
    await guardar(2);
    await r.unmount();
    soltar({ status: 'ok', ingreso: fila() });
    await waitFor(() => expect(onGuardado).toHaveBeenCalledWith(fila()));
    expect(completarIngresoMock).not.toHaveBeenCalled();
  });
});

describe('tarjeta del chat vuelta a dibujar (E1.130)', () => {
  const tarjeta = () =>
    render(
      <FormularioIngreso
        mensajeId="m1"
        iniciales={{ monto: '1000', medio: 'efectivo' }}
        onGuardado={onGuardado}
        onCancelar={onCancelar}
        onListo={onListo}
      />,
    );

  /** Un intento que se corta y la tarjeta que se arma de nuevo, sin memoria de él. */
  async function remontada() {
    registrarIngresoMock.mockRejectedValueOnce(corte());
    await tarjeta();
    await guardar(1);
    await waitFor(() => expect(screen.getByText(NO_CONFIRMADO)).toBeTruthy());
    cleanup();
    await tarjeta();
  }

  it('corregir el medio y reintentar: un PATCH con ese medio y nada más', async () => {
    registrarIngresoMock.mockResolvedValue({ status: 'ok', ingreso: fila({ monto: '1500.00' }) });
    completarIngresoMock.mockResolvedValue({ status: 'ok', ingreso: fila({ monto: '1500.00', medio: 'cheque' }) });
    await remontada();
    await escribir('ingreso-medio', 'cheque');
    await guardar(2);
    await waitFor(() => expect(completarIngresoMock).toHaveBeenCalledWith(7, { medio: 'cheque' }));
    expect(completarIngresoMock).toHaveBeenCalledTimes(1);
  });

  it('corrección ya guardada y reintento sin tocar nada: ningún PATCH, y se muestra', async () => {
    const corregida = fila({ monto: '1500.00', medio: 'transferencia' });
    registrarIngresoMock.mockResolvedValue({ status: 'ok', ingreso: corregida });
    await remontada();
    await guardar(2);
    await waitFor(() => expect(onGuardado).toHaveBeenCalledWith(corregida));
    expect(completarIngresoMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('ingreso-medio')).toHaveProperty('value', 'transferencia');
  });

  it('un campo vaciado tras redibujarse no borra lo guardado', async () => {
    registrarIngresoMock.mockResolvedValue({ status: 'ok', ingreso: fila({ medio: 'transferencia' }) });
    await remontada();
    await escribir('ingreso-medio', '');
    await guardar(2);
    await waitFor(() => expect(onGuardado).toHaveBeenCalled());
    expect(completarIngresoMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('ingreso-medio')).toHaveProperty('value', 'transferencia');
  });

  it('un alta normal no manda PATCH', async () => {
    registrarIngresoMock.mockResolvedValue({ status: 'ok', ingreso: fila() });
    await tarjeta();
    await escribir('ingreso-medio', 'efectivo');
    await guardar(1);
    await waitFor(() => expect(onGuardado).toHaveBeenCalledWith(fila()));
    expect(completarIngresoMock).not.toHaveBeenCalled();
  });

  it('en la misma tarjeta, vaciar lo que ella mandó sí corrige', async () => {
    registrarIngresoMock.mockRejectedValueOnce(corte()).mockResolvedValue({ status: 'ok', ingreso: fila() });
    completarIngresoMock.mockResolvedValue({ status: 'ok', ingreso: fila({ medio: null }) });
    await tarjeta();
    await guardar(1);
    await waitFor(() => expect(screen.getByText(NO_CONFIRMADO)).toBeTruthy());
    await escribir('ingreso-medio', '');
    await guardar(2);
    await waitFor(() => expect(completarIngresoMock).toHaveBeenCalledWith(7, { medio: '' }));
  });
});

describe('FormularioIngreso — ingreso ya completo (E1.130)', () => {
  it('apaga los cuatro campos', async () => {
    registrarIngresoMock.mockResolvedValue({ status: 'ok', ingreso: fila({ clienteNombre: 'Ana', concepto: 'pintura' }) });
    await montar();
    await guardar(1);
    await waitFor(() => expect(screen.getByTestId('ingreso-completo')).toBeTruthy());
    for (const campo of ['monto', 'cliente', 'medio', 'concepto']) {
      expect(screen.getByTestId(`ingreso-${campo}`)).toHaveProperty('disabled', true);
    }
  });
});
