import { act, fireEvent, render, screen } from '@testing-library/react-native';

import { configurarApi, leerFacturaPropuesta } from '@copiloto/core';

import { servidorRepetida, tokensDePrueba } from '../../../../../packages/core/src/api/facturaRepetida.fake';
import { ThemeProvider } from '../../theme/ThemeProvider';
import { TarjetaFacturaPropuesta } from './TarjetaFacturaPropuesta';

const propuesta = leerFacturaPropuesta({
  kind: 'factura_propuesta',
  data: {
    factura_id: 'f-1',
    faltantes: [],
    items: [{ descripcion: 'Service de aire', cantidad: 1, precio_unitario: 50000 }],
    cliente: { razon_social: 'Juan Pérez', cuit: '20304050607', condicion_iva: 'CONSUMIDOR_FINAL', del_registro: false },
    total: 50000,
    tipo_comprobante: 'FACTURA_C',
  },
})!;
const AVISO = 'No pudimos comunicarnos con ARCA y no se emitió nada. Puede tardar horas en volver: probá más tarde.';

/** El servidor de la repetida, más el corte al pedir el número: `ya` vuelve a esperar en el acto, `emitiendo` queda ahí. */
function servidorConCorte() {
  const s = servidorRepetida();
  s.freno = null;
  const real = s.http.enviar;
  const c = {
    modo: null as 'ya' | 'emitiendo' | null,
    intentos: 0,
    lecturas: 0,
    sinRed: false,
    retener: null as null | 'falla' | 'atrasada',
    desde: 1,
    demora: 8000,
    noSalio(extra: Record<string, unknown> = {}) {
      c.intentos += 1;
      Object.assign(s.estado, {
        estado: 'esperando_confirmacion',
        token_confirmacion: `tok-c${c.intentos}`,
        intentos_sin_salir: c.intentos,
        aviso_no_salio: AVISO,
        ...extra,
      });
    },
  };
  const enviar: typeof real = async (p) => {
    if (c.sinRed) throw new Error('sin red');
    if (c.retener && p.metodo === 'GET' && p.path.startsWith('/afip/facturas/') && s.confirmados.length >= c.desde) {
      const modo = c.retener; c.retener = null;
      const foto = JSON.parse(JSON.stringify(s.estado));
      await new Promise((r) => setTimeout(r, c.demora));
      if (modo === 'falla') throw new Error('timeout');
      return { ok: true, status: 200, json: async () => foto };
    }
    if (p.metodo === 'GET' && p.path.startsWith('/afip/facturas/')) c.lecturas += 1;
    if (c.modo !== null && p.path.endsWith('/confirmar')) {
      s.confirmados.push((p.cuerpoJson as { token: string }).token);
      Object.assign(s.estado, { estado: 'emitiendo', token_confirmacion: null, aviso_no_salio: null });
      if (c.modo === 'ya') c.noSalio();
      return { ok: true, status: 200, json: async () => ({ ok: true, aceptado: true }) };
    }
    return real(p);
  };
  return { s, c, http: { enviar } };
}

describe('TarjetaFacturaPropuesta (mobile) — ARCA no atiende: lecturas cruzadas y duda (E1.173)', () => {
  let t: ReturnType<typeof servidorConCorte>;
  beforeEach(() => {
    jest.useFakeTimers();
    t = servidorConCorte();
    configurarApi({ http: t.http, tokens: tokensDePrueba });
  });
  afterEach(() => jest.useRealTimers());

  const pasar = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
  const tocar = async (testId: string) => {
    await fireEvent.press(screen.getByTestId(testId));
    await pasar(20);
  };
  const montar = async (resuelto?: true) => {
    const r = await render(
      <ThemeProvider>
        <TarjetaFacturaPropuesta propuesta={propuesta} resuelto={resuelto} />
      </ThemeProvider>,
    );
    await pasar(20);
    return r;
  };
  const avisado = () => {
    expect(screen.getByTestId('factura-propuesta-no-salio')).toHaveTextContent(AVISO);
    expect(screen.getByTestId('factura-propuesta-emitir')).not.toBeDisabled();
    expect(screen.queryByTestId('factura-propuesta-error')).toBeNull();
  };


  it.each(['falla', 'atrasada'] as const)('A1 la relectura tras confirmar %s tarde y otra lectura ya vio el corte', async (r) => {
    await montar();
    t.c.modo = 'emitiendo';
    t.c.retener = r;
    await tocar('factura-propuesta-emitir');
    t.c.noSalio();
    for (let i = 0; i < 20; i += 1) await pasar(1500);
    expect(screen.queryByTestId('factura-propuesta-emitiendo')).toBeNull();
    avisado();
  });
  it('A1r control: lo mismo con la repetida', async () => {
    await montar();
    t.c.modo = 'emitiendo';
    t.c.retener = 'falla';
    await tocar('factura-propuesta-emitir');
    t.s.frenar();
    for (let i = 0; i < 20; i += 1) await pasar(1500);
    expect(screen.queryByTestId('factura-propuesta-emitiendo')).toBeNull();
    screen.getByTestId('factura-propuesta-repetida');
  });
  it('A2 en duda y segundo toque que se corta entero, con una lectura que vio el corte en el medio', async () => {
    await montar();
    t.s.cortar = true;
    await tocar('factura-propuesta-emitir');
    Object.assign(t.s.estado, { estado: 'esperando_confirmacion', token_confirmacion: 'tok-1', terminado: false, resultado: null });
    t.c.modo = 'emitiendo'; t.c.retener = 'falla'; t.c.desde = 2;
    await tocar('factura-propuesta-emitir');
    expect(t.s.confirmados).toHaveLength(2);
    t.c.noSalio();
    for (let i = 0; i < 20; i += 1) await pasar(1500);
    expect(screen.queryByTestId('factura-propuesta-emitiendo')).toBeNull();
    avisado();
  });
  it('A3 tres cortes seguidos', async () => {
    t.c.modo = 'ya';
    await montar();
    for (let i = 0; i < 3; i += 1) { await tocar('factura-propuesta-emitir'); await pasar(2000); avisado(); }
    expect(t.s.confirmados).toEqual(['tok-1', 'tok-c1', 'tok-c2']);
  });
  it('A4 lectura atrasada con los mismos intentos tras reintentar', async () => {
    await montar();
    t.c.modo = 'ya';
    await tocar('factura-propuesta-emitir'); await pasar(2000); avisado();
    t.c.modo = 'emitiendo'; t.c.retener = 'atrasada'; t.c.desde = 2; t.c.demora = 10;
    await tocar('factura-propuesta-emitir');
    await pasar(2000);
    expect(screen.queryByTestId('factura-propuesta-no-salio')).toBeNull();
    screen.getByTestId('factura-propuesta-emitiendo');
  });

  it('A5 en duda tras un corte: abrir y cerrar Editar no vuelve a decir que no salió', async () => {
    t.c.noSalio();
    await montar(); avisado();
    t.s.cortar = true;
    await tocar('factura-propuesta-emitir');
    Object.assign(t.s.estado, { estado: 'esperando_confirmacion', token_confirmacion: 'tok-c1', terminado: false, resultado: null, intentos_sin_salir: 1, aviso_no_salio: AVISO });
    expect(screen.queryByTestId('factura-propuesta-no-salio')).toBeNull();
    await tocar('factura-propuesta-editar');
    expect(screen.queryByTestId('factura-propuesta-no-salio')).toBeNull();
  });
});
