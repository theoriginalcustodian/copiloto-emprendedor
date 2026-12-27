import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Partial mock: sólo la red. El catálogo (otra sección de la pantalla) se apaga como no disponible. */
vi.mock('@copiloto/core', async (importOriginal) => {
  const original = await importOriginal<typeof import('@copiloto/core')>();
  return {
    ...original,
    leerPerfilNegocio: vi.fn(),
    guardarPerfilNegocio: vi.fn(),
    listarConceptos: vi.fn().mockResolvedValue({ status: 'no_disponible' }),
  };
});

import { guardarPerfilNegocio, leerPerfilNegocio, type PerfilNegocio } from '@copiloto/core';

import { PantallaPerfilNegocio } from './PantallaPerfilNegocio';

const mockLeer = vi.mocked(leerPerfilNegocio);
const mockGuardar = vi.mocked(guardarPerfilNegocio);

const PERFIL: PerfilNegocio = {
  queVende: 'Instalaciones eléctricas',
  aQuien: 'ambos',
  nombreComercial: 'Electricidad Pérez',
  horarioAtencion: 'Lunes a viernes de 8 a 17',
  telefono: '341 590 6309',
  email: 'contacto@elgalpon.com.ar',
  formalidad: 'cercano',
  largoRespuesta: 'breve',
  nombreCopiloto: 'Copi',
  modoCeremonia: 'confirmacion',
  actualizadoEn: '2026-07-21T22:14:03.120Z',
};

async function montar() {
  render(<PantallaPerfilNegocio />);
  await waitFor(() => expect(screen.getByTestId('perfil-negocio-telefono')).toBeInTheDocument());
}

describe('PantallaPerfilNegocio — BL-J10 (teléfono y email)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLeer.mockResolvedValue({ status: 'ok', perfil: PERFIL });
    mockGuardar.mockResolvedValue({ status: 'ok', perfil: PERFIL });
  });

  it('precarga teléfono y email del perfil guardado', async () => {
    await montar();
    expect(screen.getByTestId('perfil-negocio-telefono')).toHaveValue('341 590 6309');
    expect(screen.getByTestId('perfil-negocio-email')).toHaveValue('contacto@elgalpon.com.ar');
  });

  it('guardar válido llama al backend con teléfono y email junto al resto de Negocio', async () => {
    await montar();
    fireEvent.change(screen.getByTestId('perfil-negocio-telefono'), { target: { value: '011 4444 5555' } });

    fireEvent.click(screen.getByTestId('perfil-negocio-guardar-negocio'));

    await waitFor(() => expect(mockGuardar).toHaveBeenCalledTimes(1));
    expect(mockGuardar.mock.calls[0][0]).toMatchObject({
      telefono: '011 4444 5555',
      email: 'contacto@elgalpon.com.ar',
    });
  });

  it('🔴 formato inválido: avisa en el campo y NO llama al backend', async () => {
    await montar();
    fireEvent.change(screen.getByTestId('perfil-negocio-telefono'), { target: { value: '590 630' } });
    fireEvent.change(screen.getByTestId('perfil-negocio-email'), { target: { value: 'sin-arroba' } });

    fireEvent.click(screen.getByTestId('perfil-negocio-guardar-negocio'));

    expect(await screen.findByTestId('perfil-negocio-telefono-error')).toHaveTextContent(
      'Poné al menos 8 dígitos, con característica',
    );
    expect(screen.getByTestId('perfil-negocio-email-error')).toHaveTextContent('Falta el @ o el dominio');
    expect(mockGuardar).not.toHaveBeenCalled();
  });

  it('corregir el campo borra su aviso', async () => {
    await montar();
    fireEvent.change(screen.getByTestId('perfil-negocio-telefono'), { target: { value: '12' } });
    fireEvent.click(screen.getByTestId('perfil-negocio-guardar-negocio'));
    expect(await screen.findByTestId('perfil-negocio-telefono-error')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('perfil-negocio-telefono'), { target: { value: '341 590 6309' } });

    expect(screen.queryByTestId('perfil-negocio-telefono-error')).not.toBeInTheDocument();
  });

  it('«Qué vendés» corto: al salir del campo AVISA, y Guardar sigue funcionando (aviso, no bloqueo)', async () => {
    await montar();
    expect(screen.queryByTestId('perfil-negocio-que-vende-error')).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId('perfil-negocio-que-vende'), { target: { value: 'Pan' } });
    // A mitad de camino NO marca nada: se evalúa al salir del campo.
    expect(screen.queryByTestId('perfil-negocio-que-vende-error')).not.toBeInTheDocument();
    fireEvent.blur(screen.getByTestId('perfil-negocio-que-vende'));

    expect(screen.getByTestId('perfil-negocio-que-vende-error')).toHaveTextContent(
      'Escribí al menos 10 caracteres para que Odobi entienda tu negocio',
    );

    // 🔴 No bloquea: el contrato de guardado no se toca y el corto viaja tal cual.
    fireEvent.click(screen.getByTestId('perfil-negocio-guardar-negocio'));
    await waitFor(() => expect(mockGuardar).toHaveBeenCalledTimes(1));
    expect(mockGuardar.mock.calls[0][0]).toMatchObject({ queVende: 'Pan' });
  });

  it('«Qué vendés»: volver a escribir limpia el aviso, y un perfil guardado con largo suficiente no avisa', async () => {
    await montar();
    fireEvent.blur(screen.getByTestId('perfil-negocio-que-vende'));
    expect(screen.queryByTestId('perfil-negocio-que-vende-error')).not.toBeInTheDocument(); // PERFIL.queVende ya tiene >= 10

    fireEvent.change(screen.getByTestId('perfil-negocio-que-vende'), { target: { value: 'Pan' } });
    fireEvent.blur(screen.getByTestId('perfil-negocio-que-vende'));
    expect(screen.getByTestId('perfil-negocio-que-vende-error')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('perfil-negocio-que-vende'), { target: { value: 'Panadería artesanal' } });
    expect(screen.queryByTestId('perfil-negocio-que-vende-error')).not.toBeInTheDocument();
  });

  it('vaciar teléfono y email es válido (perfil a medio llenar) y viaja como string vacío', async () => {
    await montar();
    fireEvent.change(screen.getByTestId('perfil-negocio-telefono'), { target: { value: '' } });
    fireEvent.change(screen.getByTestId('perfil-negocio-email'), { target: { value: '' } });

    fireEvent.click(screen.getByTestId('perfil-negocio-guardar-negocio'));

    await waitFor(() => expect(mockGuardar).toHaveBeenCalled());
    expect(mockGuardar.mock.calls[0][0]).toMatchObject({ telefono: '', email: '' });
  });
});

describe('PantallaPerfilNegocio — fila-resumen de tono (K-15 / BL-X7)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLeer.mockResolvedValue({ status: 'ok', perfil: PERFIL });
  });

  it('refleja el valor guardado y navega a la pantalla de tono', async () => {
    const onAbrirTono = vi.fn();
    render(<PantallaPerfilNegocio onAbrirTono={onAbrirTono} />);
    expect(await screen.findByTestId('perfil-negocio-tono-resumen')).toHaveTextContent('Cercano · Breve · Copi');
    fireEvent.click(screen.getByTestId('perfil-negocio-tono-fila'));
    expect(onAbrirTono).toHaveBeenCalledTimes(1);
  });

  it('el editor de tono ya NO vive acá (sin selects duplicados)', async () => {
    await montar();
    expect(screen.queryByTestId('perfil-negocio-formalidad')).not.toBeInTheDocument();
    expect(screen.queryByTestId('perfil-negocio-largo')).not.toBeInTheDocument();
  });

  it('contrato foco-en-BODY: el foco va al primer campo CUANDO LLEGA EL DATO, no antes (control de timing)', async () => {
    let resolver!: (v: Awaited<ReturnType<typeof leerPerfilNegocio>>) => void;
    mockLeer.mockReturnValue(new Promise((r) => { resolver = r; }));
    render(<PantallaPerfilNegocio />);
    expect(document.activeElement).toBe(document.body);
    resolver({ status: 'ok', perfil: PERFIL });
    await waitFor(() => expect(screen.getByTestId('perfil-negocio-telefono')).toBeInTheDocument());
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(screen.getByTestId('pantalla-perfil-negocio').contains(document.activeElement)).toBe(true);
    expect(['INPUT', 'SELECT', 'TEXTAREA']).toContain(document.activeElement?.tagName);
  });
});

describe('PantallaPerfilNegocio — la respuesta tardía de «Antes de guardar» (E1.130)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLeer.mockResolvedValue({ status: 'ok', perfil: { ...PERFIL, modoCeremonia: 'automatico' } });
  });

  async function volviendo() {
    let soltar: () => void = () => {};
    mockGuardar.mockReturnValue(
      new Promise((r) => {
        soltar = () => r({ status: 'ok', perfil: PERFIL });
      }),
    );
    await montar();
    fireEvent.click(screen.getByTestId('perfil-negocio-volver-confirmacion'));
    return () => act(async () => soltar());
  }

  it('no pisa lo escrito ni lo da por guardado', async () => {
    const contestar = await volviendo();
    fireEvent.change(screen.getByTestId('perfil-negocio-que-vende'), { target: { value: 'Plomería' } });
    await contestar();
    expect(screen.getByTestId('perfil-negocio-que-vende')).toHaveValue('Plomería');
    expect(screen.getByTestId('perfil-negocio-modo')).toHaveTextContent('Pedir confirmación');
    expect(screen.queryByTestId('perfil-negocio-guardado')).toBeNull();
  });

  it('con algo sin guardar de antes tampoco dice «guardado»', async () => {
    mockGuardar.mockResolvedValue({ status: 'ok', perfil: PERFIL });
    await montar();
    fireEvent.change(screen.getByTestId('perfil-negocio-que-vende'), { target: { value: 'Plomería' } });
    fireEvent.click(screen.getByTestId('perfil-negocio-volver-confirmacion'));
    await waitFor(() => expect(screen.getByTestId('perfil-negocio-modo')).toHaveTextContent('Pedir confirmación'));
    expect(screen.queryByTestId('perfil-negocio-guardado')).toBeNull();
    expect(screen.getByTestId('perfil-negocio-que-vende')).toHaveValue('Plomería');
  });

  it('sin nada a medias, sí', async () => {
    const contestar = await volviendo();
    await contestar();
    expect(screen.getByTestId('perfil-negocio-guardado')).toBeInTheDocument();
  });
});
