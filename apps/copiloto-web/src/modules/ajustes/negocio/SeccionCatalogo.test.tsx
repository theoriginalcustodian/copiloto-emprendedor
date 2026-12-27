import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Partial mock: sólo la red. */
vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return { ...original, listarConceptos: vi.fn(), crearConcepto: vi.fn(), editarConcepto: vi.fn() };
});

import { crearConcepto, editarConcepto, listarConceptos } from '@copiloto/core';

import { SeccionCatalogo } from './SeccionCatalogo';

const mockListar = vi.mocked(listarConceptos);
const mockCrear = vi.mocked(crearConcepto);
const CORTE = { id: 1, nombre: 'Corte de pelo', precioReferencia: '8000.00', activo: true };

describe('SeccionCatalogo — importes con punto de miles (E1.45)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListar.mockResolvedValue({ status: 'ok', conceptos: [CORTE] });
    mockCrear.mockResolvedValue({ status: 'ok', concepto: CORTE });
  });

  async function montar() {
    render(<SeccionCatalogo />);
    await screen.findByTestId('catalogo-fila-1');
  }

  async function agregarCon(precio: string) {
    await montar();
    fireEvent.change(screen.getByTestId('catalogo-nombre'), { target: { value: 'Barba' } });
    fireEvent.change(screen.getByTestId('catalogo-precio'), { target: { value: precio } });
    fireEvent.click(screen.getByTestId('catalogo-guardar'));
  }

  it('«12.000» son doce mil', async () => {
    await agregarCon('12.000');
    await waitFor(() => expect(mockCrear).toHaveBeenCalledWith({ nombre: 'Barba', precioReferencia: '12000' }));
  });

  it('«12.34.5» no se manda, y lo dice', async () => {
    await agregarCon('12.34.5');
    expect(screen.getByTestId('catalogo-aviso')).toHaveTextContent('Revisá el precio: escribilo como 1.500,50.');
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('al editar, el precio del servidor aparece con coma', async () => {
    await montar();
    fireEvent.click(screen.getByTestId('catalogo-editar-1'));
    expect(screen.getByTestId('catalogo-precio')).toHaveValue('8000,00');
  });
});

describe.each([
  ['el alta', crearConcepto, () => {}],
  ['la edición', editarConcepto, () => fireEvent.click(screen.getByTestId('catalogo-editar-1'))],
])('SeccionCatalogo — lo escrito mientras se guarda %s (E1.130)', (_caso, mock, abrir) => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListar.mockResolvedValue({ status: 'ok', conceptos: [CORTE] });
  });

  const nombre = () => screen.getByTestId('catalogo-nombre');

  async function guardando() {
    let soltar: () => void = () => {};
    vi.mocked(mock as typeof crearConcepto).mockReturnValue(
      new Promise((r) => {
        soltar = () => r({ status: 'ok', concepto: CORTE });
      }),
    );
    render(<SeccionCatalogo />);
    await screen.findByTestId('catalogo-fila-1');
    abrir();
    fireEvent.change(nombre(), { target: { value: 'Barba' } });
    fireEvent.click(screen.getByTestId('catalogo-guardar'));
    return () => act(async () => soltar());
  }

  it('sin tocar nada se limpia', async () => {
    const contestar = await guardando();
    await contestar();
    await waitFor(() => expect(nombre()).toHaveValue(''));
  });

  it('escribiendo en el medio queda', async () => {
    const contestar = await guardando();
    fireEvent.change(nombre(), { target: { value: 'Barba y bigote' } });
    await contestar();
    expect(nombre()).toHaveValue('Barba y bigote');
  });
});
