/**
 * `PantallaInteligencia` — la portada de IN.
 *
 * **[CONNECT] — el endpoint no está vivo; la pantalla habla con `leerPortada()` mockeado.** Lo que se
 * fija acá son las dos reglas que un tablero de KPIs no puede violar: (1) *«todavía no está»* ≠ *«tu
 * negocio está en cero»*, y (2) un número que no vino se muestra «—», nunca «$0».
 *
 * ⚠️ Todo `fireEvent` va con `await` — ver el docstring de `jest.config.js`.
 */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    leerPortada: jest.fn(),
    leerGraficoFacturacion: jest.fn(),
    leerGraficoEntroVsSalio: jest.fn(),
    leerGraficoCategorias: jest.fn(),
    leerGraficoMargenTrabajo: jest.fn(),
    obtenerResumenContabilidad: jest.fn(),
  };
});

import { router } from 'expo-router';
import { StyleSheet } from 'react-native';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';

import {
  leerGraficoCategorias,
  leerGraficoEntroVsSalio,
  leerGraficoFacturacion,
  leerGraficoMargenTrabajo,
  leerPortada,
  obtenerResumenContabilidad,
} from '@copiloto/core';

import { PantallaInteligencia } from './PantallaInteligencia';
import { ThemeProvider } from '../../theme/ThemeProvider';

const leerMock = leerPortada as jest.MockedFunction<typeof leerPortada>;
const facturacionMock = leerGraficoFacturacion as jest.MockedFunction<typeof leerGraficoFacturacion>;
const entroVsSalioMock = leerGraficoEntroVsSalio as jest.MockedFunction<typeof leerGraficoEntroVsSalio>;
const categoriasMock = leerGraficoCategorias as jest.MockedFunction<typeof leerGraficoCategorias>;
const margenTrabajoMock = leerGraficoMargenTrabajo as jest.MockedFunction<typeof leerGraficoMargenTrabajo>;

const PORTADA = {
  caja: { saldo: '184000.00', moneda: 'ARS', fechaCorte: null, variacionPct: null, incompleta: false },
  mes: { ingresos: '95000.00', gastos: '31000.00', rentabilidad: '64000.00', facturado: '120000.00', cobrado: '90000.00' },
  serieMensual: [
    { mes: '2026-03', ingresos: '80000.00', gastos: '20000.00' },
    { mes: '2026-04', ingresos: '95000.00', gastos: '31000.00' },
  ],
  mejoresClientes: [{ cliente: 'Panadería Los Tilos', total: '48000.00', comprobantes: 2 }],
  porCobrar: { total: '30000.00', vencido: '12000.00' },
};

async function montar() {
  return render(
    <ThemeProvider>
      <PantallaInteligencia />
    </ThemeProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  leerMock.mockResolvedValue({ status: 'ok', portada: PORTADA });
  // Los 4 gráficos no son el objeto de este archivo (tienen el propio `GraficosInteligencia.test.tsx`)
  // — `no_disponible` los deja sin pintar nada, así no interfieren con las aserciones de la portada.
  facturacionMock.mockResolvedValue({ status: 'no_disponible' });
  entroVsSalioMock.mockResolvedValue({ status: 'no_disponible' });
  categoriasMock.mockResolvedValue({ status: 'no_disponible' });
  margenTrabajoMock.mockResolvedValue({ status: 'no_disponible' });
  jest.mocked(obtenerResumenContabilidad).mockResolvedValue({ status: 'no_disponible' });
});

describe('PantallaInteligencia — lo que muestra', () => {
  it('pinta la caja, los cinco números del mes y los mejores clientes', async () => {
    await montar();

    await waitFor(() => expect(screen.getByTestId('inteligencia-caja')).toBeTruthy());
    expect(screen.getByTestId('inteligencia-mes-rentabilidad')).toBeTruthy();
    expect(screen.getByText('Panadería Los Tilos')).toBeTruthy();
  });

  it('«Lo que te quedó» abre en el último mes y dice la resta, no dos barras', async () => {
    await montar();

    await waitFor(() => expect(screen.getByTestId('inteligencia-ganancia-frase')).toHaveTextContent('En abril te quedaron'));
    expect(screen.getByTestId('inteligencia-ganancia-neto')).toHaveTextContent('$64.000,00');
    expect(screen.getByTestId('inteligencia-ganancia-detalle')).toHaveTextContent('Entró $95.000,00 · Salió $31.000,00');
  });

  it('tocar otro mes cambia la frase a ese mes', async () => {
    await montar();

    await waitFor(() => expect(screen.getByTestId('inteligencia-ganancia-mes-2026-03')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('inteligencia-ganancia-mes-2026-03'));
    expect(screen.getByTestId('inteligencia-ganancia-frase')).toHaveTextContent('En marzo te quedaron');
    expect(screen.getByTestId('inteligencia-ganancia-neto')).toHaveTextContent('$60.000,00');
  });

  it('tocar sobre el gráfico elige el mes de esa posición', async () => {
    await montar();

    await waitFor(() => expect(screen.getByTestId('inteligencia-ganancia-superficie')).toBeTruthy());
    await fireEvent(screen.getByTestId('inteligencia-ganancia-superficie').parent!, 'layout', { nativeEvent: { layout: { width: 300, height: 148 } } });
    await fireEvent(screen.getByTestId('inteligencia-ganancia-superficie'), 'touchStart', { nativeEvent: { locationX: 40 } });
    expect(screen.getByTestId('inteligencia-ganancia-frase')).toHaveTextContent('En marzo te quedaron');
  });

  it('🔴 un mes en el que salió más de lo que entró dice «perdiste», y uno sin dato no inventa un cero', async () => {
    leerMock.mockResolvedValue({
      status: 'ok',
      portada: {
        ...PORTADA,
        serieMensual: [
          { mes: '2026-03', ingresos: '80000.00', gastos: null },
          { mes: '2026-04', ingresos: '20000.00', gastos: '31000.00' },
        ],
      },
    } as never);
    await montar();

    await waitFor(() => expect(screen.getByTestId('inteligencia-ganancia-frase')).toHaveTextContent('En abril perdiste'));
    expect(screen.getByTestId('inteligencia-ganancia-neto')).toHaveTextContent('$11.000,00');
    await fireEvent.press(screen.getByTestId('inteligencia-ganancia-mes-2026-03'));
    expect(screen.getByTestId('inteligencia-ganancia-frase')).toHaveTextContent('De marzo todavía no tengo lo que entró y lo que salió.');
    expect(screen.queryByTestId('inteligencia-ganancia-neto')).toBeNull();
  });

  it('lo vencido se muestra aparte, porque es lo accionable', async () => {
    await montar();

    await waitFor(() => expect(screen.getByTestId('inteligencia-vencido')).toBeTruthy());
  });

  it('el título "Inteligencia de Negocio" lo aporta su MarcoGlass, una sola vez', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('inteligencia-caja')).toBeTruthy());
    expect(screen.getAllByText('Inteligencia de Negocio')).toHaveLength(1);
  });
});

describe('SM-N45 — las secciones del prototipo son CARDS, y la portada sigue siendo el bloque', () => {
  const SECCIONES = [
    'inteligencia-por-cobrar',
    'inteligencia-grafico-categorias',
    'inteligencia-serie',
    'inteligencia-clientes',
    'inteligencia-acumulado',
    'inteligencia-grafico-margen-trabajo',
  ];

  async function conTodoCargado() {
    facturacionMock.mockResolvedValue({ status: 'ok', modo: 'serie', tipo: 'barras', periodo: '2026-07', serie: [{ mes: '2026-07', total: '120000.00', cantidad: 8 }] });
    entroVsSalioMock.mockResolvedValue({ status: 'ok', modo: 'serie', tipo: 'barras_enfrentadas', periodo: '2026-07', serie: [{ mes: '2026-07', entro: '95000.00', salio: '31000.00' }] });
    categoriasMock.mockResolvedValue({ status: 'ok', modo: 'serie', tipo: 'torta', periodo: '2026-07', serie: [{ categoria: 'servicios', total: '18000.00' }] });
    margenTrabajoMock.mockResolvedValue({
      status: 'ok', modo: 'lista', tipo: 'barras',
      trabajos: [{ eslabon: 'comprobante', ref: 1, etiqueta: 'Factura #12', cobrado: '30000.00', gastado: '10000.00', margen: '20000.00', gastosImputados: 2 }],
      sinIngreso: [],
    });
    jest.mocked(obtenerResumenContabilidad).mockResolvedValue({ status: 'ok', resumen: { facturado: { doceMeses: '4420000.00', tope: null } } } as never);
    await montar();
    await waitFor(() => expect(screen.getByTestId('inteligencia-grafico-margen-trabajo')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('inteligencia-acumulado')).toBeTruthy());
  }

  const fondo = (testID: string) => StyleSheet.flatten(screen.getByTestId(testID).props.style)?.backgroundColor;

  it('🔴 las seis tienen contenedor con el color de SUPERFICIE del tema (no un blanco fijo)', async () => {
    await conTodoCargado();
    const esperado = fondo('inteligencia-por-cobrar');
    expect(esperado).toBeTruthy();
    for (const id of SECCIONES) expect(fondo(id)).toBe(esperado);
  });

  it('🔴 y la portada «Saldo en caja» NO es una card clara: sigue siendo el bloque de máximo contraste', async () => {
    await conTodoCargado();
    // Sin esta mitad, «envolví las seis» no se distingue de «envolví todo»: las dos salen verdes.
    expect(fondo('inteligencia-caja')).not.toBe(fondo('inteligencia-por-cobrar'));
  });

  it('🔴 «Acumulado del año» es la etiqueta de sección FUERA de la card, y el h4 de la card es «Facturado en los últimos 12 meses» (index.html:1996-1998)', async () => {
    await conTodoCargado();
    expect(screen.getByTestId('inteligencia-acumulado-rotulo')).toHaveTextContent('Facturado en los últimos 12 meses');
    expect(screen.getByTestId('inteligencia-acumulado-etiqueta')).toHaveTextContent('Acumulado del año');
    // Control negativo: la etiqueta NO está dentro de la card (sería el estado de antes, título adentro).
    expect(screen.getByTestId('inteligencia-acumulado')).not.toContainElement(screen.getByTestId('inteligencia-acumulado-etiqueta'));
    expect(screen.getByTestId('inteligencia-acumulado-doce-meses')).toHaveTextContent('$4.420.000,00');
  });

  const conTope = async (proyeccion: unknown) => {
    jest.mocked(obtenerResumenContabilidad).mockResolvedValue({
      status: 'ok',
      resumen: { facturado: { doceMeses: '4420000.00', tope: { valor: '10000000.00', porcentaje: 44, semaforo: 'verde', proyeccion } } },
    } as never);
    await montar();
    await waitFor(() => expect(screen.getByTestId('inteligencia-acumulado-tope')).toBeTruthy());
  };

  it('🔴 sin proyección del backend NO se dibuja ninguna: la app no la calcula', async () => {
    await conTope(null);
    expect(screen.queryByTestId('inteligencia-acumulado-proyeccion')).toBeNull();
    expect(screen.queryByTestId('inteligencia-acumulado-medidor-proyeccion')).toBeNull();
    expect(screen.getByTestId('inteligencia-acumulado-resto')).toHaveTextContent('Te quedan $5.580.000,00 antes de pasarte.');
  });

  it('con proyección dice en qué mes se llega al tope y dibuja el tramo punteado', async () => {
    await conTope({ mesAlcance: '2027-03', porcentaje: 120 });
    expect(screen.getByTestId('inteligencia-acumulado-proyeccion')).toHaveTextContent('A este ritmo llegás al tope en marzo de 2027.');
    expect(screen.getByTestId('inteligencia-acumulado-medidor-proyeccion')).toBeTruthy();
  });

  it('si a este ritmo no se llega, lo dice con el porcentaje', async () => {
    await conTope({ mesAlcance: null, porcentaje: 60 });
    expect(screen.getByTestId('inteligencia-acumulado-proyeccion')).toHaveTextContent('A este ritmo no llegás al tope: en un año vas a estar en el 60%.');
  });
});

describe('PantallaInteligencia — lo que NO inventa', () => {
  it('🔴 sin endpoint desplegado lo DICE, y no muestra ningún número', async () => {
    leerMock.mockResolvedValue({ status: 'no_disponible' });

    await montar();

    await waitFor(() => expect(screen.getByTestId('inteligencia-no-disponible')).toBeTruthy());
    expect(screen.queryByTestId('inteligencia-portada')).toBeNull();
  });

  it('🔴 un KPI en `null` se muestra «—», nunca «$0»', async () => {
    // La regla que sostiene el tablero entero: «no sé cuánto facturó» y «facturó cero» son cosas
    // distintas, y un cero por default sería un KPI que miente.
    leerMock.mockResolvedValue({
      status: 'ok',
      portada: { ...PORTADA, caja: { saldo: null, moneda: 'ARS', fechaCorte: null, variacionPct: null, incompleta: false }, mes: { ...PORTADA.mes, facturado: null } },
    });

    await montar();

    await waitFor(() => expect(screen.getByTestId('inteligencia-caja')).toBeTruthy());
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
    // Y NO hay ningún «$0» inventado en pantalla.
    expect(screen.queryByText(/\$\s?0(\D|$)/)).toBeNull();
  });

  it('🔴 rentabilidad en `null` muestra la nota "no se puede calcular", nunca «$0» ni «NaN» (H-A4-3)', async () => {
    // Cuando el backend no puede calcular la rentabilidad del mes (p.ej. gastos sin asignar a
    // trabajos), viene `null` — no es que el negocio rindió cero. Mismo patrón que web
    // (InteligenciaScreen `.kpi.sindato`): "—" en el número + una nota explicando por qué.
    leerMock.mockResolvedValue({
      status: 'ok',
      portada: { ...PORTADA, mes: { ...PORTADA.mes, rentabilidad: null } },
    });

    await montar();

    await waitFor(() => expect(screen.getByTestId('inteligencia-mes-rentabilidad')).toBeTruthy());
    expect(screen.getByTestId('inteligencia-rentabilidad-nota')).toBeTruthy();
    expect(
      screen.getByText('Falta asignar gastos a trabajos. No es cero: es que todavía no se puede calcular.'),
    ).toBeTruthy();

    const celdaRentabilidad = screen.getByTestId('inteligencia-mes-rentabilidad');
    expect(within(celdaRentabilidad).getByText('—')).toBeTruthy();
    expect(within(celdaRentabilidad).queryByText(/\$\s?0(\D|$)/)).toBeNull();
    expect(within(celdaRentabilidad).queryByText(/NaN/)).toBeNull();
  });

  it('🔴 rentabilidad con dato NO muestra la nota "no se puede calcular"', async () => {
    await montar();

    await waitFor(() => expect(screen.getByTestId('inteligencia-mes-rentabilidad')).toBeTruthy());
    expect(screen.queryByTestId('inteligencia-rentabilidad-nota')).toBeNull();
  });

  it('mapeo `bi`: el saldo en caja lleva el chip «Al <fecha> · variación» y SIN dato no dibuja chip', async () => {
    leerMock.mockResolvedValue({
      status: 'ok',
      portada: { ...PORTADA, caja: { ...PORTADA.caja, fechaCorte: '2026-08-19', variacionPct: '-18.0' } },
    });
    await montar();
    await waitFor(() => expect(screen.getByTestId('inteligencia-caja-chip')).toBeTruthy());
    expect(screen.getByTestId('inteligencia-caja-chip').props.children).toBe('Al 19 de agosto · −18% vs mes anterior');
  });

  it('mapeo `bi` (control): con `fechaCorte` y `variacionPct` nulos el chip NO se dibuja', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('inteligencia-caja')).toBeTruthy());
    expect(screen.queryByTestId('inteligencia-caja-chip')).toBeNull();
  });

  it('🔴 mejores clientes vacío muestra el aviso, no una lista rota', async () => {
    // Degrada a [] si Clientes no está (contrato §3.1): la card muestra vacío, no rompe.
    leerMock.mockResolvedValue({ status: 'ok', portada: { ...PORTADA, mejoresClientes: [] } });

    await montar();

    await waitFor(() => expect(screen.getByTestId('inteligencia-clientes-vacio')).toBeTruthy());
    // Mapeo `bi-vacio` (index.html:1990): el vacío EXPLICA cómo se llena, no sólo dice que está vacío.
    expect(screen.getByTestId('inteligencia-clientes-vacio').props.children).toBe(
      'Todavía no registraste ventas a ningún cliente. Cuando factures o anotes un cobro con nombre, el ranking se arma solo.',
    );
  });

  it('🔴 CONTROL — el buscador encuentra un cliente presente y NO uno ausente', async () => {
    await montar();

    await waitFor(() => expect(screen.getByText('Panadería Los Tilos')).toBeTruthy());
    expect(screen.queryByText('Cliente Que No Existe')).toBeNull();
  });
});

describe('PantallaInteligencia — SM-J3: mes en la cabecera y «Sin ventas todavía»', () => {
  const VACIA = {
    ...PORTADA,
    mes: { ...PORTADA.mes, ingresos: '0.00', facturado: '0.00', cobrado: '0.00' },
    serieMensual: [],
    mejoresClientes: [],
  };

  it('con fecha de corte la cabecera lleva el mes («Agosto»); sin ella, ninguno inventado', async () => {
    leerMock.mockResolvedValue({
      status: 'ok',
      portada: { ...PORTADA, caja: { ...PORTADA.caja, fechaCorte: '2026-08-19' } },
    });
    await montar();
    expect((await screen.findByTestId('glass-etiqueta')).props.children).toBe('Agosto');
  });

  it('sin fecha de corte NO hay etiqueta de mes', async () => {
    leerMock.mockResolvedValue({ status: 'ok', portada: PORTADA });
    await montar();
    await screen.findByTestId('inteligencia-portada');
    expect(screen.queryByTestId('glass-etiqueta')).toBeNull();
  });

  it('con todo en cero medido dice que todavía no hay ventas', async () => {
    leerMock.mockResolvedValue({ status: 'ok', portada: VACIA });
    await montar();
    // 14/11: el aviso pasó a ser el vacío con dibujo (`VacioFuncion`); se busca por testID, no por el copy.
    expect(await screen.findByTestId('inteligencia-sin-ventas')).toHaveTextContent(/Todavía no hay ventas/);
  });

  it('🔴 control: con ventas NO lo dice', async () => {
    leerMock.mockResolvedValue({ status: 'ok', portada: PORTADA });
    await montar();
    await screen.findByTestId('inteligencia-portada');
    expect(screen.queryByTestId('inteligencia-sin-ventas')).toBeNull();
  });

  it('🔴 un `null` («no se puede calcular») NO se lee como cero: tampoco lo dice', async () => {
    leerMock.mockResolvedValue({ status: 'ok', portada: { ...VACIA, mes: { ...VACIA.mes, ingresos: null } } });
    await montar();
    await screen.findByTestId('inteligencia-portada');
    expect(screen.queryByTestId('inteligencia-sin-ventas')).toBeNull();
  });
});

describe('PantallaInteligencia — SM-N32: «N comprobantes» por cliente', () => {
  it('muestra «2 comprobantes» y «0 comprobantes» reales, y OCULTA el sufijo con null (nunca un 0 inventado)', async () => {
    leerMock.mockResolvedValue({
      status: 'ok',
      portada: {
        ...PORTADA,
        mejoresClientes: [
          { cliente: 'Con dos', total: '10.00', comprobantes: 2 },
          { cliente: 'Con cero', total: '5.00', comprobantes: 0 },
          { cliente: 'Sin dato', total: '1.00', comprobantes: null },
        ],
      },
    });
    await montar();
    await waitFor(() => expect(screen.getByText('Con dos')).toBeTruthy());
    expect(screen.getByText('2 comprobantes')).toBeTruthy();
    expect(screen.getByText('0 comprobantes')).toBeTruthy();
    expect(screen.queryByTestId('inteligencia-cliente-Sin dato-comprobantes')).toBeNull();
  });
});

describe('PantallaInteligencia — SM-N32: sin selector «Resumen»/«Preguntar» y montos del mes en negro', () => {
  it('el selector NO se monta (el mapa lo sacó)', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('inteligencia-caja')).toBeTruthy());
    expect(screen.queryByTestId('inteligencia-solapas')).toBeNull();
    expect(screen.queryByTestId('inteligencia-solapa-preguntar')).toBeNull();
    expect(screen.queryByTestId('inteligencia-solapa-resumen')).toBeNull();
    expect(screen.queryByText('Preguntar')).toBeNull();
  });

  it('Ingresos y Gastos del mes usan el mismo color que Facturado y Cobrado (sin verde/rojo)', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('inteligencia-mes-ingresos')).toBeTruthy());
    const color = (id: string) => {
      const textos = within(screen.getByTestId(id)).getAllByText(/./);
      return StyleSheet.flatten(textos[textos.length - 1].props.style).color;
    };
    const base = color('inteligencia-mes-facturado');
    expect(color('inteligencia-mes-ingresos')).toBe(base);
    expect(color('inteligencia-mes-gastos')).toBe(base);
  });

  it('🔴 los 3 gráficos entran DEBAJO de la portada, en el mismo scroll — sin «Facturación» (SM-N32)', async () => {
    facturacionMock.mockResolvedValue({
      status: 'ok',
      modo: 'serie',
      tipo: 'barras',
      periodo: 'Julio 2026',
      serie: [{ mes: '2026-07', total: '50000.00', cantidad: 3 }],
    });

    await montar();

    await waitFor(() => expect(screen.getByTestId('inteligencia-graficos-seccion')).toBeTruthy());
    // El mock de arriba devuelve la serie `ok`: que la tarjeta no esté es retiro, no falta de dato.
    expect(screen.queryByTestId('inteligencia-grafico-facturacion')).toBeNull();
    expect(facturacionMock).not.toHaveBeenCalled(); // ni siquiera se pide el endpoint
  });
});

describe('PantallaInteligencia — estados textuales del refresco (BL-W6)', () => {
  it('reposo: sin indicador; arrastre corto: «Tirá»; pasado el umbral: «Soltá»; al soltar: «Actualizando…» y luego «Al día · recién»', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('inteligencia-portada')).toBeTruthy());
    const texto = () => screen.getByTestId('inteligencia-refresco-estado').props.children as string;
    // En reposo el indicador mide 0 (prototipo `index.html:3526`): no hay línea permanente.
    expect(screen.queryByTestId('inteligencia-refresco-estado')).toBeNull();

    await fireEvent.scroll(screen.getByTestId('inteligencia-portada'), {
      nativeEvent: { contentOffset: { y: -20 } },
    });
    expect(texto()).toBe('Tirá para actualizar');

    // iOS: arrastrar más allá del tope da contentOffset.y negativo.
    await fireEvent.scroll(screen.getByTestId('inteligencia-portada'), {
      nativeEvent: { contentOffset: { y: -80 } },
    });
    expect(texto()).toBe('Soltá para actualizar');

    // Soltar: el RefreshControl dispara onRefresh.
    let liberar: () => void = () => undefined;
    leerMock.mockImplementationOnce(
      () => new Promise((res) => { liberar = () => res({ status: 'ok', portada: PORTADA }); }),
    );
    await act(async () => {
      screen.getByTestId('inteligencia-portada').props.refreshControl.props.onRefresh();
    });
    expect(texto()).toBe('Actualizando…');

    await act(async () => liberar());
    await waitFor(() => expect(texto()).toBe('Al día · recién'));
  });
});

describe('PantallaInteligencia — el refresh se dispara al SOLTAR, no al apoyar el dedo (DEVICE15 H4, fila `bi-refresh`)', () => {
  // 🔴 El defecto de device: con el `RefreshControl` de `react-native`, `onRefresh` se disparaba a los 0,3 s del
  // DOWN, 6 s antes del UP. La causa es el ÁRBITRO del gesto: el `ScrollView` de RNGH hace `waitFor` sobre el
  // handler del `RefreshControl` de RNGH (le inyecta un `ref`); con el de RN ese `waitFor` apunta a nada y los dos
  // árbitros se disputan el dedo. Jest no tiene dedo ni UP, así que NO puede medir «después del UP» -- eso lo mide el
  // device. Lo que SÍ puede fijar es el mecanismo que lo causa: de QUÉ componente es el control. El test de arriba
  // llama `onRefresh()` a mano y por eso seguía verde con el control equivocado.
  it('el control de refresco es el de react-native-gesture-handler, NO el de react-native', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('inteligencia-portada')).toBeTruthy());

    const control = screen.getByTestId('inteligencia-portada').props.refreshControl;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rngh = require('react-native-gesture-handler').RefreshControl;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native').RefreshControl;

    // Control positivo del instrumento: los dos son componentes DISTINTOS, si no la aserción de abajo no separa nada.
    expect(rngh).toBeDefined();
    expect(rn).toBeDefined();
    expect(rngh).not.toBe(rn);

    expect(control.type).toBe(rngh);
    expect(control.type).not.toBe(rn);
  });
});

describe('PantallaInteligencia — el indicador NATIVO del refresh no se dibuja (N2, relevamiento 2026-10-16)', () => {
  // 🔴 El defecto de device: al tirar para actualizar, el círculo con flecha de Android se dibujaba ENCIMA del saldo; el
  // prototipo sólo muestra «Actualizando…» (el texto de arriba). jsdom no dibuja el círculo, así que se fija lo que lo
  // ubica: `progressViewOffset` muy negativo (lo saca de cuadro). NO se afirma `colors: ['transparent']`: en Android el
  // alfa del color se pisa y el arco sale negro opaco (medido en device, 1er intento de este arreglo). Que en el teléfono
  // ya no se vea se prueba en device (captura en el doc del relevamiento).
  it('el círculo nativo queda FUERA de cuadro, y el gesto intacto (`onRefresh` + `refreshing` siguen ahí)', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('inteligencia-portada')).toBeTruthy());

    const { props } = screen.getByTestId('inteligencia-portada').props.refreshControl;

    expect(props.tintColor).toBe('transparent'); // iOS: la flecha sí respeta el alfa
    expect(props.progressViewOffset).toBeLessThanOrEqual(-500);
    expect(props.colors).toBeUndefined(); // no se confía en un color «transparente» (Android lo pinta negro)
    expect(typeof props.onRefresh).toBe('function');
    expect(props.refreshing).toBe(false);
  });
});

describe('PantallaInteligencia — no pudo cargar (E1.33a)', () => {
  it('ofrece probar de nuevo, y si la segunda lectura anda muestra el resumen', async () => {
    leerMock.mockResolvedValueOnce({ status: 'no_disponible' });
    await montar();

    await waitFor(() => expect(screen.getByTestId('inteligencia-no-disponible')).toHaveTextContent('No pudimos cargar el resumen de tu negocio.'));
    expect(screen.queryByText(/todavía no está disponible/)).toBeNull();
    await fireEvent.press(screen.getByTestId('inteligencia-no-disponible-reintentar'));

    await waitFor(() => expect(screen.getByTestId('inteligencia-caja')).toBeTruthy());
    expect(screen.queryByTestId('inteligencia-no-disponible')).toBeNull();
  });
});

describe('PantallaInteligencia — refrescar sin borrar lo bueno (E1.128)', () => {
  const otra = (saldo: string) => ({ status: 'ok' as const, portada: { ...PORTADA, caja: { ...PORTADA.caja, saldo } } });
  const tirar = () => act(async () => { screen.getByTestId('inteligencia-portada').props.refreshControl.props.onRefresh(); });
  const AVISO = 'No pudimos actualizar estos números. Pueden faltar los últimos movimientos.';

  it('una falla deja los números, avisa y no dice «Al día»; uno bueno saca el aviso y relee lo de abajo', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('inteligencia-caja')).toBeTruthy());
    const graficos = categoriasMock.mock.calls.length;
    const acumulado = jest.mocked(obtenerResumenContabilidad).mock.calls.length;

    leerMock.mockResolvedValueOnce({ status: 'no_disponible' });
    await tirar();
    expect(screen.getByText('$184.000,00')).toBeTruthy();
    expect(screen.getByTestId('inteligencia-sin-actualizar')).toHaveTextContent(AVISO);
    expect(screen.queryByText(/Al día/)).toBeNull();
    expect(categoriasMock.mock.calls.length).toBe(graficos);

    leerMock.mockResolvedValueOnce(otra('200000.00'));
    await fireEvent.press(screen.getByTestId('inteligencia-sin-actualizar-reintentar'));
    expect(screen.queryByTestId('inteligencia-sin-actualizar')).toBeNull();
    expect(screen.getByText('$200.000,00')).toBeTruthy();
    expect(screen.getByText(/Al día/)).toBeTruthy();
    expect(categoriasMock.mock.calls.length).toBe(graficos + 1);
    expect(jest.mocked(obtenerResumenContabilidad).mock.calls.length).toBe(acumulado + 1);
  });

  it('dos refrescos que contestan al revés: vale el último pedido', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('inteligencia-caja')).toBeTruthy());
    let primero: (v: ReturnType<typeof otra>) => void = () => undefined;
    let segundo: (v: ReturnType<typeof otra>) => void = () => undefined;
    leerMock
      .mockImplementationOnce(() => new Promise((r) => { primero = r; }))
      .mockImplementationOnce(() => new Promise((r) => { segundo = r; }));
    await tirar();
    await tirar();
    await act(async () => segundo(otra('2.00')));
    await act(async () => primero(otra('1.00')));
    expect(screen.getByText('$2,00')).toBeTruthy();
    expect(screen.queryByText('$1,00')).toBeNull();
  });

  it.each([null, '0', '0.00'])('vencido %s: no se muestra', async (vencido) => {
    leerMock.mockResolvedValue({ status: 'ok', portada: { ...PORTADA, porCobrar: { total: '30000.00', vencido } } });
    await montar();
    await waitFor(() => expect(screen.getByTestId('inteligencia-por-cobrar')).toBeTruthy());
    expect(screen.queryByTestId('inteligencia-vencido')).toBeNull();
  });

  it('vencido 10.50: se muestra', async () => {
    leerMock.mockResolvedValue({ status: 'ok', portada: { ...PORTADA, porCobrar: { total: '30000.00', vencido: '10.50' } } });
    await montar();
    await waitFor(() => expect(screen.getByTestId('inteligencia-vencido')).toHaveTextContent('$10,50 vencido'));
  });

  it('el nombre del cliente va entero y el importe puede bajar', async () => {
    await montar();
    await waitFor(() => expect(screen.getByText('Panadería Los Tilos')).toBeTruthy());
    expect(screen.getByText('Panadería Los Tilos').props.numberOfLines).toBeUndefined();
    const importe = screen.getByText('$48.000,00');
    expect(StyleSheet.flatten(importe.props.style).marginLeft).toBe('auto');
    expect(StyleSheet.flatten(importe.parent?.props.style)).toMatchObject({ flexWrap: 'wrap', flex: 1 });
  });
});

describe('PantallaInteligencia — «Al día» espera a los gráficos y al acumulado (E1.131)', () => {
  const otra = (saldo: string) => ({ status: 'ok' as const, portada: { ...PORTADA, caja: { ...PORTADA.caja, saldo } } });
  const tirar = () => act(async () => { screen.getByTestId('inteligencia-portada').props.refreshControl.props.onRefresh(); });
  const refrescando = () => screen.getByTestId('inteligencia-portada').props.refreshControl.props.refreshing as boolean;
  const aviso = () => screen.queryByTestId('inteligencia-sin-actualizar');
  const alDia = () => screen.queryByText(/Al día/);

  const categorias = (total: string) => ({ status: 'ok' as const, modo: 'serie' as const, tipo: 'torta' as const, periodo: '2026-07', serie: [{ categoria: 'servicios', total }] });
  const margen = (etiqueta: string) => ({
    status: 'ok' as const, modo: 'lista' as const, tipo: 'barras' as const, sinIngreso: [],
    trabajos: [{ eslabon: 'comprobante' as const, ref: 1, etiqueta, cobrado: '30000.00', gastado: '10000.00', margen: '20000.00', gastosImputados: 2 }],
  });
  const acumulado = (doceMeses: string) => ({ status: 'ok' as const, resumen: { facturado: { periodo: '1000', doceMeses, tope: null } } });
  const acumuladoMock = () => jest.mocked(obtenerResumenContabilidad);

  type Parte = {
    mock: () => jest.Mock;
    caido: unknown;
    antes: unknown;
    despues: unknown;
    viejo: string;
    nuevo: string;
  };
  const PARTES: Record<string, Parte> = {
    categorias: { mock: () => categoriasMock as jest.Mock, caido: { status: 'no_disponible' }, antes: categorias('18000.00'), despues: categorias('27000.00'), viejo: '$18.000,00', nuevo: '$27.000,00' },
    margen: { mock: () => margenTrabajoMock as jest.Mock, caido: { status: 'no_disponible' }, antes: margen('Trabajo viejo'), despues: margen('Trabajo nuevo'), viejo: 'Trabajo viejo', nuevo: 'Trabajo nuevo' },
    acumulado: { mock: () => acumuladoMock() as jest.Mock, caido: { status: 'no_disponible' }, antes: acumulado('9500000.00'), despues: acumulado('9900000.00'), viejo: '$9.500.000,00', nuevo: '$9.900.000,00' },
  };

  const listo = async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('inteligencia-caja')).toBeTruthy());
  };
  const diferida = () => {
    let bien: (v: unknown) => void = () => undefined;
    let mal: (e: unknown) => void = () => undefined;
    const promesa = new Promise<never>((a, b) => { bien = a as never; mal = b; });
    return { promesa, bien: (v: unknown) => bien(v), mal: (e: unknown) => mal(e) };
  };

  describe.each(Object.keys(PARTES))('%s', (nombre) => {
    const p = () => PARTES[nombre]!;

    it.each(['rechaza', 'no_disponible'])('falla al actualizar (%s): queda lo anterior, avisa y nunca «Al día»; el reintento lo arregla', async (como) => {
      p().mock().mockResolvedValue(p().antes);
      await listo();
      expect(screen.getAllByText(p().viejo).length).toBeGreaterThan(0);

      if (como === 'rechaza') p().mock().mockRejectedValueOnce(new Error('sin red'));
      else p().mock().mockResolvedValueOnce(p().caido);
      leerMock.mockResolvedValueOnce(otra('200000.00'));
      await tirar();
      expect(screen.getByText('$200.000,00')).toBeTruthy();
      expect(screen.getAllByText(p().viejo).length).toBeGreaterThan(0);
      expect(aviso()).toBeTruthy();
      expect(alDia()).toBeNull();
      expect(refrescando()).toBe(false);

      p().mock().mockResolvedValue(p().despues);
      await fireEvent.press(screen.getByTestId('inteligencia-sin-actualizar-reintentar'));
      expect(screen.getAllByText(p().nuevo).length).toBeGreaterThan(0);
      expect(screen.queryByText(p().viejo)).toBeNull();
      expect(aviso()).toBeNull();
      expect(alDia()).toBeTruthy();
      expect(refrescando()).toBe(false);
    });

    it.each(['falla', 'sale bien'])('tarda y después %s: «Al día» no aparece antes', async (como) => {
      p().mock().mockResolvedValue(p().antes);
      await listo();
      const lenta = diferida();
      p().mock().mockReturnValueOnce(lenta.promesa);
      jest.useFakeTimers();
      try {
        await tirar();
        await act(async () => { jest.advanceTimersByTime(5000); });
        expect(alDia()).toBeNull();
        expect(refrescando()).toBe(true);
        await act(async () => (como === 'falla' ? lenta.mal(new Error('sin red')) : lenta.bien(p().despues)));
        expect(refrescando()).toBe(false);
        expect(Boolean(alDia())).toBe(como === 'sale bien');
        expect(Boolean(aviso())).toBe(como === 'falla');
      } finally {
        jest.useRealTimers();
      }
    });

    it('la primera lectura contesta después de actualizar: no pisa el dato nuevo', async () => {
      const primera = diferida();
      p().mock().mockReturnValueOnce(primera.promesa).mockResolvedValue(p().despues);
      await listo();
      await tirar();
      expect(screen.getAllByText(p().nuevo).length).toBeGreaterThan(0);
      await act(async () => primera.bien(p().antes));
      expect(screen.getAllByText(p().nuevo).length).toBeGreaterThan(0);
      expect(screen.queryByText(p().viejo)).toBeNull();
    });

    it.each(['rechaza', 'no_disponible'])('nunca se leyó y vuelve a fallar (%s): no avisa', async (como) => {
      if (como === 'rechaza') p().mock().mockRejectedValue(new Error('sin red'));
      else p().mock().mockResolvedValue(p().caido);
      await listo();
      await tirar();
      expect(aviso()).toBeNull();
      expect(alDia()).toBeTruthy();
    });
  });

  it('una falla vieja que llega con la segunda actualización en curso no avisa ni frena el indicador', async () => {
    categoriasMock.mockResolvedValue(categorias('18000.00'));
    await listo();
    const vieja = diferida();
    categoriasMock.mockReturnValueOnce(vieja.promesa);
    await tirar();
    const portada2 = diferida();
    leerMock.mockReturnValueOnce(portada2.promesa);
    await tirar();
    await act(async () => vieja.mal(new Error('sin red')));
    expect(aviso()).toBeNull();
    expect(alDia()).toBeNull();
    expect(refrescando()).toBe(true);
    await act(async () => portada2.bien(otra('2.00')));
    expect(aviso()).toBeNull();
    expect(alDia()).toBeTruthy();
  });

  it('una falla vieja que llega después de otra actualización buena no avisa', async () => {
    categoriasMock.mockResolvedValue(categorias('18000.00'));
    await listo();
    const vieja = diferida();
    categoriasMock.mockReturnValueOnce(vieja.promesa);
    await tirar();
    leerMock.mockResolvedValueOnce(otra('2.00'));
    await tirar();
    expect(alDia()).toBeTruthy();
    await act(async () => vieja.mal(new Error('sin red')));
    expect(aviso()).toBeNull();
    expect(alDia()).toBeTruthy();
  });

  it('una respuesta vieja que sale bien y llega tarde no pisa el número nuevo', async () => {
    categoriasMock.mockResolvedValue(categorias('18000.00'));
    await listo();
    const vieja = diferida();
    categoriasMock.mockReturnValueOnce(vieja.promesa).mockResolvedValueOnce(categorias('27000.00'));
    await tirar();
    await tirar();
    await act(async () => vieja.bien(categorias('11000.00')));
    expect(screen.getAllByText('$27.000,00').length).toBeGreaterThan(0);
    expect(screen.queryByText('$11.000,00')).toBeNull();
  });

  it('si falla la portada, el indicador no queda girando', async () => {
    await listo();
    leerMock.mockResolvedValueOnce({ status: 'no_disponible' });
    await tirar();
    expect(aviso()).toBeTruthy();
    expect(refrescando()).toBe(false);
  });

  it('sin act: la falla vieja llega cuando la portada 2 ya contestó y no se redibujó; el aviso no queda puesto', async () => {
    categoriasMock.mockResolvedValue(categorias('18000.00'));
    await listo();
    const vieja = diferida();
    categoriasMock.mockReturnValueOnce(vieja.promesa);
    await tirar();
    const portada2 = diferida();
    leerMock.mockReturnValueOnce(portada2.promesa);
    await tirar();
    const global_ = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previo = global_.IS_REACT_ACT_ENVIRONMENT;
    global_.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      portada2.bien(otra('2.00'));
      vieja.mal(new Error('sin red'));
      await waitFor(() => expect(alDia()).toBeTruthy());
      expect(aviso()).toBeNull();
      expect(refrescando()).toBe(false);
    } finally {
      global_.IS_REACT_ACT_ENVIRONMENT = previo;
    }
  });

  it.each(['falla', 'sale bien'])('salir en el medio (la parte %s después) no da error', async (como) => {
    categoriasMock.mockResolvedValue(categorias('18000.00'));
    const error = jest.spyOn(console, 'error');
    const vista = await montar();
    await waitFor(() => expect(screen.getByTestId('inteligencia-grafico-categorias')).toBeTruthy());
    const lenta = diferida();
    categoriasMock.mockReturnValueOnce(lenta.promesa);
    await tirar();
    await vista.unmount();
    await act(async () => (como === 'falla' ? lenta.mal(new Error('sin red')) : lenta.bien(categorias('27000.00'))));
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
