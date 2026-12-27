import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockContrasena = vi.fn();
vi.mock('@copiloto/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@copiloto/core')>()),
  cambiarContrasena: (...a: unknown[]) => mockContrasena(...a),
}));

import { CambiarCredenciales } from './CambiarCredenciales';

const escribir = (id: string, v: string) => fireEvent.change(screen.getByTestId(id), { target: { value: v } });

describe('CambiarCredenciales (K-12 / BL-J11)', () => {
  beforeEach(() => {
    mockContrasena.mockReset();
  });

  it('cuenta de Google: no se renderiza nada (ni fila de contraseña ni de email)', () => {
    render(<CambiarCredenciales cuentaGoogle />);
    expect(screen.queryByTestId('account-credenciales')).not.toBeInTheDocument();
  });

  // [DIFERIDO_CIERRE_B] la fila «Cambiar email» no se monta hasta que haya SMTP real: un 200 sin mail
  // sería un éxito falso (planificación, K-12 opción b).
  it('la fila «Cambiar email» NO existe', () => {
    render(<CambiarCredenciales cuentaGoogle={false} />);
    expect(screen.getByTestId('account-cambiar-contrasena')).toBeInTheDocument();
    expect(screen.queryByTestId('account-cambiar-email')).not.toBeInTheDocument();
  });

  it('contraseña actual incorrecta: error inline con el mensaje del backend', async () => {
    mockContrasena.mockResolvedValue({ ok: false, codigo: 'contrasena_actual_incorrecta', mensaje: 'La contraseña actual no coincide.' });
    render(<CambiarCredenciales cuentaGoogle={false} />);
    fireEvent.click(screen.getByTestId('account-cambiar-contrasena'));
    escribir('account-contrasena-actual', 'mala');
    escribir('account-contrasena-nueva', 'nueva-larga');
    escribir('account-contrasena-repetida', 'nueva-larga');
    fireEvent.click(screen.getByTestId('account-contrasena-guardar'));
    expect(await screen.findByTestId('account-contrasena-error')).toHaveTextContent('La contraseña actual no coincide.');
    expect(mockContrasena).toHaveBeenCalledWith('mala', 'nueva-larga');
  });

  it('nueva de 7: no va a la red; con 8 sí, aunque la actual sea más corta', async () => {
    mockContrasena.mockResolvedValue({ ok: true, confirmacionPendiente: false });
    render(<CambiarCredenciales cuentaGoogle={false} />);
    fireEvent.click(screen.getByTestId('account-cambiar-contrasena'));
    escribir('account-contrasena-actual', 'corta1');
    escribir('account-contrasena-nueva', '1234567');
    escribir('account-contrasena-repetida', '1234567');
    fireEvent.click(screen.getByTestId('account-contrasena-guardar'));
    expect(await screen.findByTestId('account-contrasena-error')).toHaveTextContent('al menos 8 caracteres');
    expect(mockContrasena).not.toHaveBeenCalled();
    escribir('account-contrasena-nueva', '12345678');
    escribir('account-contrasena-repetida', '12345678');
    fireEvent.click(screen.getByTestId('account-contrasena-guardar'));
    expect(await screen.findByTestId('account-contrasena-ok')).toBeInTheDocument();
    expect(mockContrasena).toHaveBeenCalledWith('corta1', '12345678');
  });

  it('las dos nuevas no coinciden: no va a la red', async () => {
    render(<CambiarCredenciales cuentaGoogle={false} />);
    fireEvent.click(screen.getByTestId('account-cambiar-contrasena'));
    escribir('account-contrasena-actual', 'a');
    escribir('account-contrasena-nueva', 'nueva-larga');
    escribir('account-contrasena-repetida', 'otra-cosa');
    fireEvent.click(screen.getByTestId('account-contrasena-guardar'));
    expect(await screen.findByTestId('account-contrasena-error')).toHaveTextContent('no coinciden');
    expect(mockContrasena).not.toHaveBeenCalled();
  });

  it('contrato foco-en-BODY: al EXPANDIR «Cambiar contraseña» el foco va a «Contraseña actual»', () => {
    render(<CambiarCredenciales cuentaGoogle={false} />);
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(screen.getByTestId('account-cambiar-contrasena'));
    expect(document.activeElement).toBe(screen.getByTestId('account-contrasena-actual'));
  });
});
