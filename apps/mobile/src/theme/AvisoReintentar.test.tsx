import { act, fireEvent, render, screen } from '@testing-library/react-native';

import { AvisoReintentar } from './AvisoReintentar';
import { ThemeProvider } from './ThemeProvider';

function montar(onReintentar: () => Promise<unknown> | void) {
  return render(
    <ThemeProvider>
      <AvisoReintentar testID="aviso" texto="No pudimos cargar eso." onReintentar={onReintentar} />
    </ThemeProvider>,
  );
}

/** Una promesa que el test resuelve o rechaza cuando quiere. */
function diferida() {
  let resolver!: () => void;
  let rechazar!: (e: Error) => void;
  const promesa = new Promise<void>((ok, mal) => {
    resolver = ok;
    rechazar = mal;
  });
  return { promesa, resolver, rechazar };
}

describe('AvisoReintentar', () => {
  it('muestra el texto y el botón, con su nombre accesible', async () => {
    await montar(jest.fn());

    expect(screen.getByTestId('aviso')).toHaveTextContent('No pudimos cargar eso.');
    expect(screen.getByTestId('aviso-reintentar').props.accessibilityLabel).toBe('Probar de nuevo');
    expect(screen.getByText('Probar de nuevo')).toBeTruthy();
  });

  it('dos toques en el mismo instante son UNA llamada, y mientras espera dice «Probando…»', async () => {
    const d = diferida();
    const onReintentar = jest.fn(() => d.promesa);
    await montar(onReintentar);

    const boton = screen.getByTestId('aviso-reintentar');
    await act(async () => {
      fireEvent.press(boton);
      fireEvent.press(boton);
    });

    expect(onReintentar).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Probando…')).toBeTruthy();
    expect(screen.getByTestId('aviso-reintentar').props.accessibilityState.disabled).toBe(true);
    await act(async () => d.resolver());
    expect(screen.getByText('Probar de nuevo')).toBeTruthy();
  });

  it('si reintentar rechaza, vuelve «Probar de nuevo» y se puede tocar otra vez', async () => {
    const onReintentar = jest.fn(() => Promise.reject(new Error('sin red')));
    await montar(onReintentar);

    await fireEvent.press(screen.getByTestId('aviso-reintentar'));
    expect(screen.getByText('Probar de nuevo')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('aviso-reintentar'));

    expect(onReintentar).toHaveBeenCalledTimes(2);
  });

  it('si se desmonta mientras espera y después rechaza, no hay errores ni rechazos sueltos', async () => {
    const consola = jest.spyOn(console, 'error').mockImplementation(() => {});
    const d = diferida();
    const vista = await montar(() => d.promesa);

    await fireEvent.press(screen.getByTestId('aviso-reintentar'));
    await vista.unmount();
    await act(async () => d.rechazar(new Error('sin red')));

    expect(consola).not.toHaveBeenCalled();
    consola.mockRestore();
  });
});
