import { render, screen } from '@testing-library/react-native';

import { ThemeProvider } from '../../../theme/ThemeProvider';
import { AnilloCategorias } from './AnilloCategorias';

describe('AnilloCategorias — con letra grande (E1.131)', () => {
  it('el nombre de la categoría no tiene límite de renglones y el importe puede bajar', async () => {
    await render(
      <ThemeProvider>
        <AnilloCategorias testID="anillo" porciones={[{ categoria: 'Mercadería', valor: '3555.00' }]} />
      </ThemeProvider>,
    );
    expect(screen.getByText('Mercadería').props.numberOfLines).toBeUndefined();
    expect(screen.getAllByText('$3.555,00').length).toBeGreaterThan(0);
  });
});
