import { Dimensions, StyleSheet } from 'react-native';
import { fireEvent, render, screen, within } from '@testing-library/react-native';

// Jest (jest-expo) — describe/it/expect son globales, no se importan de vitest.

import { ThemeProvider } from '../../theme/ThemeProvider';
import { SKINS } from '../../theme/tokens';
import {
  agruparEnFilas,
  EscritorioFunciones,
  KEYS_OPERATIVAS,
  TILES,
  type FuncionKey,
} from './EscritorioFunciones';

/** Las keys esperadas, EXPLÍCITAS y no `TILES.length`: así agregar/sacar una función obliga a
 *  nombrarla acá, igual criterio que `GlassIcon.test.tsx` con el catálogo de íconos. */
const KEYS_ESPERADAS: FuncionKey[] = [
  'gastos', 'ingresos', 'facturacion', 'presupuestos', 'clientes', 'inteligencia',
];

async function envolver(props: Parameters<typeof EscritorioFunciones>[0] = {}) {
  return render(
    <ThemeProvider>
      <EscritorioFunciones {...props} />
    </ThemeProvider>,
  );
}

describe('agruparEnFilas — invariante genérico, sin acoplar al conteo de TILES', () => {
  it('nunca deja más de `porFila` elementos en una fila', () => {
    agruparEnFilas([1, 2, 3, 4, 5, 6, 7], 3).forEach((f) => expect(f.length).toBeLessThanOrEqual(3));
  });

  it('preserva el orden de los items al aplanar las filas', () => {
    const items = ['a', 'b', 'c', 'd', 'e'];
    expect(agruparEnFilas(items, 3).flat()).toEqual(items);
  });

  it('con porFila mayor que el total, arma una sola fila', () => {
    expect(agruparEnFilas([1, 2, 3], 10)).toEqual([[1, 2, 3]]);
  });
});

describe('EscritorioFunciones — el mapa (SM-I4)', () => {
  it('se titula «Tus funciones»', async () => {
    await envolver();
    expect(screen.getByText('Tus funciones')).toBeTruthy();
    expect(screen.queryByText('Funciones')).toBeNull();
  });

  it('el avatar abre Ajustes y lleva el punto de aviso', async () => {
    const onAjustes = jest.fn();
    await envolver({ onAjustes, avisa: true });
    await fireEvent.press(screen.getByTestId('escritorio-avatar'));
    expect(onAjustes).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('escritorio-avatar').props.accessibilityLabel).toMatch(/hay algo para mirar/);
  });

  it('la actividad va adentro del bloque, sin el ícono de la fila de vidrio', async () => {
    await envolver({
      actividad: [
        { id: 'g-1', tipo: 'gasto', titulo: 'Gasto · nafta', detalle: 'hoy', monto: '15000.00', signo: 'sale' },
        { id: 'f-1', tipo: 'factura', titulo: 'Factura B', detalle: 'ayer', monto: '80000.00', signo: 'entra' },
      ] as never,
    });
    const bloque = screen.getByTestId('escritorio-bloque-actividad');
    expect(within(bloque).getByTestId('actividad-g-1-titulo')).toHaveTextContent('Gasto · nafta');
    expect(within(bloque).getByTestId('actividad-g-1-monto')).toHaveTextContent(/^−/);
    expect(within(bloque).queryByTestId('glass-icon-gastos')).toBeNull();
  });

  it('el vacío también se dice adentro del bloque', async () => {
    await envolver({ actividad: [] });
    expect(within(screen.getByTestId('escritorio-bloque-actividad')).getByTestId('escritorio-actividad-vacia')).toBeTruthy();
  });
});

describe('EscritorioFunciones — el escritorio del copiloto', () => {
  // Sin número en el nombre: el conteo cambia cada vez que entra una función, y un título que dice
  // "6 funciones" sobre siete es una mentira que nadie corrige porque el test pasa igual.
  it('TILES tiene exactamente las keys del emprendedor, en el orden del diseño', () => {
    expect(TILES.map((t) => t.key)).toEqual(KEYS_ESPERADAS);
  });

  it('🔴 las PRIMERAS CUATRO son las operativas — es lo único que se ve sin scrollear', () => {
    // El orden de `TILES` decide qué aparece en pantalla, y se había degradado solo: cada función
    // nueva se agregaba al final por defecto, hasta que el emprendedor abría la app y veía las
    // cuatro que menos usa, con Facturación fuera de pantalla. Este test es lo que frena a quien
    // meta una función nueva arriba sin decidirlo — una regla escrita sin test se degrada igual.
    expect(TILES.slice(0, 4).map((t) => t.key)).toEqual([...KEYS_OPERATIVAS]);
  });

  it('🔴 ningún ícono se repite dentro del grid', () => {
    // Entrar por un glifo y llegar a otra función desorienta. Ya pasó en Ajustes con `note`.
    const iconos = TILES.map((t) => t.icono);
    expect(new Set(iconos).size).toBe(iconos.length);
  });

  it('🔴 los cascarones retirados no volvieron al grid', () => {
    // `redes` era un cascarón y `recientes` duplicaba la lista que ya vive abajo de este mismo grid.
    // Un tile que abre una pantalla vacía le enseña al emprendedor que hay funciones que no andan.
    const keys: string[] = TILES.map((t) => t.key);
    expect(keys).not.toContain('redes');
    expect(keys).not.toContain('recientes');
    // `apps` no se borró: se mudó a Ajustes. No es una función del negocio.
    expect(keys).not.toContain('apps');
  });

  it.each(KEYS_ESPERADAS)('renderiza el tile "%s" con su testID', async (key) => {
    await envolver();
    expect(screen.getByTestId(`tile-${key}`)).toBeTruthy();
  });

  it('al tocar un tile, llama a onFuncion con la key correspondiente', async () => {
    const onFuncion = jest.fn();
    await envolver({ onFuncion });

    fireEvent.press(screen.getByTestId('tile-facturacion'));

    expect(onFuncion).toHaveBeenCalledWith('facturacion');
    expect(onFuncion).toHaveBeenCalledTimes(1);
  });

  it('tocar un tile sin onFuncion no crashea (callback opcional)', async () => {
    await envolver();
    expect(() => fireEvent.press(screen.getByTestId('tile-clientes'))).not.toThrow();
  });

  it('🔴 lo que NO es un lugar salió del grid (Ola 4)', async () => {
    // Los tres se fueron por motivos distintos y ninguno es "no entraba": Mi día ES la portada,
    // Ajustes se entra por el avatar (su única puerta), y Contabilidad se fundió con Inteligencia.
    // Si alguno vuelve acá, vuelve el escritorio de 9 con la mitad fuera de pantalla.
    const keys: string[] = TILES.map((t) => t.key);
    expect(keys).not.toContain('midia');
    expect(keys).not.toContain('ajustes');
    expect(keys).not.toContain('contabilidad');
  });

  it('🔴 el grid entra COMPLETO: 6 tiles en 3 filas de 2, sin scroll horizontal', async () => {
    await envolver();
    expect(screen.getByTestId('fila-escritorio-0')).toBeTruthy();
    expect(screen.getByTestId('fila-escritorio-1')).toBeTruthy();
    expect(screen.getByTestId('fila-escritorio-2')).toBeTruthy();
    expect(screen.queryByTestId('fila-escritorio-3')).toBeNull();
    // La afordancia de «hay más a la derecha» ya no existe: no hay nada a la derecha.
    expect(screen.queryByTestId('escritorio-scroll-funciones')).toBeNull();
    expect(screen.queryByTestId('escritorio-fade-mas-funciones')).toBeNull();
  });

  it('pinta la actividad que le pasan, sin inventar ninguna', async () => {
    // El mock hardcodeado se borró: este componente RECIBE la actividad, no la consulta ni la
    // fabrica. Sin items y sin estar cargando, dice que no hay movimientos — nunca datos ajenos.
    await envolver({ actividad: [], cargandoActividad: false });

    expect(screen.getByTestId('escritorio-actividad-vacia')).toBeTruthy();
  });

  it('vocabulario del emprendedor: nada de "paciente"/"clínico"/"consulta médica" en las etiquetas', async () => {
    await envolver();
    const prohibidas = /paciente|clínic|consulta médica/i;
    TILES.forEach((t) => expect(t.label).not.toMatch(prohibidas));
  });
});

describe('EscritorioFunciones — el dibujo de cada función (14/11)', () => {
  it('en la piel clara cada casilla lleva su dibujo, no el glifo sobre chip', async () => {
    await envolver();
    KEYS_ESPERADAS.forEach((key) => expect(screen.getByTestId(`dibujo-${key}`)).toBeTruthy());
    expect(screen.queryByTestId('glass-icon-gastos')).toBeNull();
  });

  it('las casillas miden lo mismo aunque el rótulo ocupe dos renglones', async () => {
    await envolver();
    const alto = (key: string) => StyleSheet.flatten(screen.getByTestId(`tile-${key}`).props.style).height;
    expect(alto('inteligencia')).toBe(alto('gastos'));
    expect(alto('gastos')).toEqual(expect.any(Number));
  });

  it.each([
    [1, 96],
    [1.3, 107.4],
  ])('E1.157: con letra %s las seis casillas miden %s y no hay relleno al pie', async (fontScale, esperado) => {
    const ventana = Dimensions.get('window');
    Dimensions.set({ window: { ...ventana, fontScale } });
    try {
      await envolver();
      for (const key of KEYS_ESPERADAS) {
        expect(StyleSheet.flatten(screen.getByTestId(`tile-${key}`).props.style).height).toBeCloseTo(esperado);
      }
      const raiz = screen.toJSON() as unknown as { props: { style?: object } };
      expect(StyleSheet.flatten(raiz.props.style as never)).toMatchObject({ paddingBottom: 0, paddingTop: 58 });
    } finally {
      Dimensions.set({ window: ventana });
    }
  });

  it('🔴 en piel oscura van los MISMOS dibujos, en vector: nunca el glifo sobre chip', async () => {
    await render(
      <ThemeProvider skinForzado="oscuro">
        <EscritorioFunciones />
      </ThemeProvider>,
    );
    KEYS_ESPERADAS.forEach((key) => expect(screen.getByTestId(`dibujo-${key}`)).toBeTruthy());
    expect(screen.queryByTestId('glass-icon-gastos')).toBeNull();
  });
});

describe('EscritorioFunciones — casillas en piel oscura (SM-I4)', () => {
  const fondoDe = (key: string) => {
    const estilo = StyleSheet.flatten(screen.getByTestId(`tile-${key}`).props.style);
    return estilo.backgroundColor;
  };

  it('🔴 la casilla usa el token de CARD (`superficie`), no el del campo aplanado: no se funde con el lienzo', async () => {
    await render(
      <ThemeProvider skinForzado="oscuro">
        <EscritorioFunciones />
      </ThemeProvider>,
    );
    expect(fondoDe('gastos')).toBe(SKINS.oscuro.color.superficie);
    // Control negativo: el token anterior es otro valor, o sea que el test distingue el antes del después.
    expect(SKINS.oscuro.color.superficieAlta).not.toBe(SKINS.oscuro.color.superficie);
    expect(fondoDe('gastos')).not.toBe(SKINS.oscuro.color.superficieAlta);
  });
});
