import { act, render } from '@testing-library/react-native';
import { BackHandler } from 'react-native';

import { useAtras } from './useAtras';

/** `BackHandler` simulado: manda el último que se registró, como en Android. */
let manejadores: Parameters<typeof BackHandler.addEventListener>[1][] = [];
function simularAtras() {
  beforeEach(() => {
    manejadores = [];
    jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_evento, fn) => {
      manejadores.push(fn);
      return { remove: () => { manejadores = manejadores.filter((m) => m !== fn); } };
    });
  });
  afterEach(() => jest.mocked(BackHandler.addEventListener).mockRestore());
}
/** `false` = nadie lo tomó: sale Android. */
async function atras() {
  let tomado = false;
  await act(async () => {
    tomado = manejadores.at(-1)?.({} as never) === true;
  });
  return tomado;
}

function Prueba({ alVolver, ocupado }: { alVolver?: () => void; ocupado: boolean }) {
  useAtras(alVolver, ocupado);
  return null;
}

describe('useAtras', () => {
  simularAtras();

  it('sin `alVolver` y libre no registra nada', async () => {
    await render(<Prueba ocupado={false} />);
    expect(manejadores).toHaveLength(0);
  });

  it('con `alVolver` lo llama; ocupado se traga el gesto; al desmontar se retira', async () => {
    const alVolver = jest.fn();
    const vista = await render(<Prueba alVolver={alVolver} ocupado={false} />);
    expect(await atras()).toBe(true);
    expect(alVolver).toHaveBeenCalledTimes(1);
    await vista.rerender(<Prueba alVolver={alVolver} ocupado />);
    expect(await atras()).toBe(true);
    expect(alVolver).toHaveBeenCalledTimes(1);
    await vista.unmount();
    expect(manejadores).toHaveLength(0);
  });
});
