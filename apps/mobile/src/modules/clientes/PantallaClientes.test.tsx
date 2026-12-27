import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { Alert, BackHandler } from 'react-native';
import { Profiler } from 'react';
import { Gesture } from 'react-native-gesture-handler';

/** Partial mock: sólo la red. `formatearImporte` y las clases de error, REALES. */
jest.mock('@copiloto/core', () => {
  const actual = jest.requireActual('@copiloto/core');
  return {
    ...actual,
    listarClientes: jest.fn(),
    obtenerCliente: jest.fn(),
    crearCliente: jest.fn(),
    editarCliente: jest.fn(),
    transcribir: jest.fn(),
    archivarCliente: jest.fn(),
  };
});

// Dictado por chat (contrato 2026-10-13): el hook tiene su propio test (`voz/useDictadoPorFuncion.test`).
// Acá se reemplaza para ejercitar lo que la PANTALLA hace con su resultado. Sin override devuelve `null`
// (texto crudo, como antes del contrato) para no pegar a la red desde un test que no la mockeó.
const mockUseDictado = jest.fn();
jest.mock('../voz/useDictadoPorFuncion', () => {
  const actual = jest.requireActual('../voz/useDictadoPorFuncion');
  return {
    ...actual,
    useDictadoPorFuncion: (...args: unknown[]) => {
      const sobreescrito = mockUseDictado(...args);
      // Sin override, el dictado «no responde» (`null` = texto crudo, como antes de este contrato): el
      // hook real pegaría a la red desde un test que no la mockeó.
      return sobreescrito !== undefined ? sobreescrito : { ocupado: false, aviso: null, dictar: async () => null };
    },
  };
});

// BL-J7/K-10 — mismo arnés que `modules/voz/MicFuncion.test.tsx`: `MicFuncion` (mobile) envuelve
// `BotonVoz`/`useVozComando`, no `MediaRecorder` como en web.
jest.mock('expo-file-system/legacy', () => ({
  deleteAsync: jest.fn().mockResolvedValue(undefined),
}));

const mockVoz = {
  fase: 'inactivo' as 'inactivo' | 'grabando' | 'pausado' | 'listo',
  niveles: [] as number[],
  iniciar: jest.fn().mockResolvedValue(true),
  pausar: jest.fn(),
  reanudar: jest.fn(),
  detener: jest.fn().mockResolvedValue(undefined),
  descartar: jest.fn().mockResolvedValue(undefined),
  tomar: jest.fn(),
};
jest.mock('../chat/useVozComando', () => ({ useVozComando: () => mockVoz }));

import { ApiError, archivarCliente, crearCliente, editarCliente, listarClientes, obtenerCliente, transcribir } from '@copiloto/core';
import type { Cliente, FichaCliente } from '@copiloto/core';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { PantallaClientes } from './PantallaClientes';

const mockListar = listarClientes as jest.MockedFunction<typeof listarClientes>;
const mockFicha = obtenerCliente as jest.MockedFunction<typeof obtenerCliente>;
const mockCrear = crearCliente as jest.MockedFunction<typeof crearCliente>;
const mockEditar = editarCliente as jest.MockedFunction<typeof editarCliente>;
const mockArchivar = archivarCliente as jest.MockedFunction<typeof archivarCliente>;
const mockTranscribir = transcribir as jest.MockedFunction<typeof transcribir>;

/** Dispara el ciclo completo del gesto de `BotonVoz` (apretar `MIN_HOLD_MS` y soltar) — mismo
 * mecanismo que `modules/voz/MicFuncion.test.tsx` (mobile). `espiaPan` tiene que estar activo DESDE
 * ANTES del `render`: el recognizer se crea al montar `MicFuncion`, que vive en el listado. */
async function dictar(espiaPan: ReturnType<typeof jest.spyOn>) {
  const recognizer = espiaPan.mock.results[espiaPan.mock.results.length - 1]?.value as {
    handlers: { onBegin?: (e: unknown) => void; onFinalize?: (e: unknown, exito: boolean) => void };
  };
  // `BotonVoz` arranca la grabación al cumplirse DURACION_MINIMA_MS de mantener (temporizador).
  jest.useFakeTimers();
  await act(async () => {
    recognizer.handlers.onBegin?.({});
  });
  await act(async () => {
    jest.advanceTimersByTime(1100);
  });
  jest.useRealTimers();
  await act(async () => {
    recognizer.handlers.onFinalize?.({}, true);
  });
}

function cliente(over: Partial<Cliente> = {}): Cliente {
  return {
    id: 12,
    nombre: 'Panadería Los Tilos',
    docTipo: 80,
    docNro: '30712345678',
    condicionIva: 1,
    domicilio: null,
    email: null,
    telefono: null,
    notas: null,
    origen: 'derivado',
    creadoEn: '2026-07-22T10:00:00+00:00',
    ...over,
  };
}

function ficha(over: Partial<FichaCliente> = {}): FichaCliente {
  return { cliente: cliente(), presupuestos: [], facturas: [], ...over };
}

/** Qué contenido declara la pantalla en cada dibujo: `ScrollFormulario` vuelve arriba cuando cambia. */
const mockContenidos: Array<string | undefined> = [];
jest.mock('../../theme/glass/campos/ScrollFormulario', () => {
  const real = jest.requireActual('../../theme/glass/campos/ScrollFormulario');
  return {
    ...real,
    ScrollFormulario: (props: { contenidoVisible?: string }) => {
      mockContenidos.push(props.contenidoVisible);
      return real.ScrollFormulario(props);
    },
  };
});

async function montar() {
  return render(
    <ThemeProvider>
      <PantallaClientes />
    </ThemeProvider>,
  );
}

describe('PantallaClientes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListar.mockResolvedValue({ status: 'ok', clientes: [cliente()], total: 1, agregadosEsteMes: 1 });
    mockFicha.mockResolvedValue({ status: 'ok', ficha: ficha() });
    mockCrear.mockResolvedValue({ status: 'ok', cliente: cliente({ id: 30, nombre: 'Kiosco' }) });
    mockEditar.mockResolvedValue({ status: 'ok', cliente: cliente() });
  });

  it('pinta la cartera', async () => {
    await montar();

    await waitFor(() => expect(screen.getByTestId('cliente-12-nombre')).toBeTruthy());
    expect(screen.getByTestId('cliente-12-nombre')).toHaveTextContent('Panadería Los Tilos');
    expect(screen.getByTestId('cliente-12-sub')).toHaveTextContent('CUIT 30712345678 · Resp. Inscripto');
  });

  it('un cliente sin documento NO muestra ninguna etiqueta de que le falta', async () => {
    // Es el caso NORMAL de esta cartera (se deriva de presupuestos, donde el documento es opcional).
    // Un "sin CUIT" marcaría como incompleta a media cartera.
    mockListar.mockResolvedValue({
      status: 'ok',
      clientes: [cliente({ docNro: null, docTipo: null, telefono: null })],
      total: 1,
      agregadosEsteMes: null,
    });

    await montar();

    await waitFor(() => expect(screen.getByTestId('cliente-12-nombre')).toBeTruthy());
    expect(screen.queryByTestId('cliente-12-sub')).toBeNull();
  });

  it('no marca los derivados y sí los cargados a mano', async () => {
    mockListar.mockResolvedValue({ status: 'ok', clientes: [cliente({ origen: 'voz' })], total: 1, agregadosEsteMes: null });

    await montar();

    await waitFor(() => expect(screen.getByTestId('cliente-12-origen')).toBeTruthy());
  });

  it('la cartera vacía explica que se arma sola, sin parecer un error', async () => {
    mockListar.mockResolvedValue({ status: 'ok', clientes: [], total: 0, agregadosEsteMes: null });

    await montar();

    await waitFor(() => expect(screen.getByTestId('clientes-vacio')).toBeTruthy());
    expect(screen.getByTestId('clientes-vacio')).toHaveTextContent(
      // El texto ofrece el alta a mano: la cartera vacia del dia 1 no puede ser solo un aviso. (Copy del 14/11.)
      /Tu cartera se arma sola con lo que factures y presupuestes\. Mientras tanto, cargá el primero a mano\./,
    );
  });

  it('el endpoint no desplegado avisa, no explota', async () => {
    mockListar.mockResolvedValue({ status: 'no_disponible' });

    await montar();

    await waitFor(() => expect(screen.getByTestId('clientes-no-disponible')).toBeTruthy());
  });

  describe('búsqueda', () => {
    it('🔴 la resuelve el BACKEND — manda `q`, no filtra la página local', async () => {
      // Con paginación, un filter local sólo miraría la página cargada: buscar "panaderia"
      // devolvería vacío mientras el cliente existe en la página 2.
      jest.useFakeTimers();
      await montar();
      await waitFor(() => expect(mockListar).toHaveBeenCalledTimes(1));

      await act(async () => {
        fireEvent.changeText(screen.getByTestId('clientes-buscar-input'), 'panaderia');
      });
      await act(async () => {
        jest.advanceTimersByTime(400);
      });

      await waitFor(() => expect(mockListar).toHaveBeenLastCalledWith({ q: 'panaderia' }));
      jest.useRealTimers();
    });

    it('espera a que se deje de tipear — no una petición por tecla', async () => {
      // Sin el debounce, "pan" son tres peticiones y las respuestas pueden llegar desordenadas:
      // la de "p" llegando después de la de "pan" pisaría el resultado bueno con uno viejo.
      jest.useFakeTimers();
      await montar();
      await waitFor(() => expect(mockListar).toHaveBeenCalledTimes(1));

      await act(async () => {
        fireEvent.changeText(screen.getByTestId('clientes-buscar-input'), 'p');
        fireEvent.changeText(screen.getByTestId('clientes-buscar-input'), 'pa');
        fireEvent.changeText(screen.getByTestId('clientes-buscar-input'), 'pan');
      });
      await act(async () => {
        jest.advanceTimersByTime(400);
      });

      // 1 la inicial + 1 la búsqueda. No 4.
      await waitFor(() => expect(mockListar).toHaveBeenCalledTimes(2));
      jest.useRealTimers();
    });
  });

  describe('ficha', () => {
    it('se pide SIEMPRE al abrir, aunque el listado ya tenga el cliente', async () => {
      // El listado no trae el historial: reusar su objeto dejaría una ficha sin operaciones que se
      // ve idéntica a una con cero.
      await montar();
      await waitFor(() => expect(screen.getByTestId('cliente-12')).toBeTruthy());

      await act(async () => {
        fireEvent.press(screen.getByTestId('cliente-12'));
      });

      await waitFor(() => expect(mockFicha).toHaveBeenCalledWith(12));
    });

    it('las secciones vacías se DICEN, no se esconden', async () => {
      // Ocultarlas haría que la ficha se vea completa y que el emprendedor concluya que nunca le
      // compró nada. Llegan vacías hasta el hito 3 del backend.
      await montar();
      await waitFor(() => expect(screen.getByTestId('cliente-12')).toBeTruthy());

      await act(async () => {
        fireEvent.press(screen.getByTestId('cliente-12'));
      });

      // Un solo historial (Martin 15/11): sin operaciones hay UN aviso, no uno por sección.
      await waitFor(() => expect(screen.getByTestId('ficha-historial-vacio')).toBeTruthy());
    });

    it('un 404 dice "no encontramos", no "no disponible"', async () => {
      mockFicha.mockResolvedValue({ status: 'no_encontrado' });
      await montar();
      await waitFor(() => expect(screen.getByTestId('cliente-12')).toBeTruthy());

      await act(async () => {
        fireEvent.press(screen.getByTestId('cliente-12'));
      });

      await waitFor(() => expect(screen.getByTestId('ficha-cliente-no-encontrado')).toBeTruthy());
    });
  });

  describe('alta a mano y edicion (hito 7)', () => {
    /** Abre el formulario de alta y deja el nombre puesto. */
    async function abrirAltaCon(nombre: string) {
      await waitFor(() => expect(screen.getByTestId('clientes-nuevo')).toBeTruthy());
      fireEvent.press(screen.getByTestId('clientes-nuevo'));
      // El formulario aparece un tick despues del press (el Pressable es de gesture-handler).
      await waitFor(() => expect(screen.getByTestId('formulario-cliente')).toBeTruthy());
      await act(async () => {
        fireEvent.changeText(screen.getByTestId('formulario-cliente-nombre-input'), nombre);
      });
    }

    it('la cartera VACIA ofrece el alta - no solo informa que no hay nada', async () => {
      // El dia 1 no hay facturas de las que derivar. Un vacio que solo informa deja la funcion
      // nacida muerta: es el mecanismo por el que se abandono el Sheet de presupuestos.
      mockListar.mockResolvedValue({ status: 'ok', clientes: [], total: 0, agregadosEsteMes: null });

      await montar();

      await waitFor(() => expect(screen.getByTestId('clientes-vacio')).toBeTruthy());
      expect(screen.getByTestId('clientes-nuevo')).toBeTruthy();
    });

    it('el formulario vive DENTRO del scroll — si no, el teclado le tapa los campos', async () => {
      // 🔴 Guard estructural, no cosmetico. `CampoTexto` se revela por encima del teclado pidiendoselo
      // al `ScrollFormulario` via contexto, y el default de ese contexto es **noop**: un campo fuera
      // del scroll no falla ni avisa, simplemente deja de revelarse. En el glass eso no se degrada a
      // "un poco peor" — el teclado se dibuja ENCIMA y ademas mata el scroll, asi que el campo queda
      // inalcanzable. Es un bug que este repo ya pago y que el gate de jsdom no puede ver.
      await montar();
      await abrirAltaCon('Kiosco');

      const scroll = screen.getByTestId('clientes-lista');
      expect(within(scroll).getByTestId('formulario-cliente-nombre-input')).toBeTruthy();

      // 🔴 El control, horneado: `glass-titulo` existe en la pantalla pero VIVE FUERA del scroll (lo
      // pone `MarcoGlass`). Si `within` lo encontrara, no estaria acotando nada y la asercion de
      // arriba pasaria con el formulario en cualquier lado — verde y sin significado.
      expect(within(scroll).queryByTestId('glass-titulo')).toBeNull();
      expect(screen.getByTestId('glass-titulo')).toBeTruthy();
    });

    it('con SOLO el nombre se puede guardar, y no viaja ningun documento', async () => {
      // Regla dura: la UI no puede exigir mas que el backend. Pedir el CUIT trabaria al cliente de
      // mostrador Y taparia desacuerdos entre las dos capas.
      await montar();
      await abrirAltaCon('Kiosco');
      await act(async () => { fireEvent.press(screen.getByTestId('formulario-cliente-guardar')); });

      // `forzar` NO viaja sin la confirmacion del humano — sigue sin default. `idemKey` SI viaja
      // siempre en el alta (ítem 2 del reparto, ver clientes.ts): es la clave de idempotencia del
      // gesto, no una comodidad.
      expect(mockCrear).toHaveBeenCalledWith(
        expect.objectContaining({ nombre: 'Kiosco', docTipo: null, docNro: null }),
        { idemKey: expect.any(String) },
      );
    });

    it('sin nombre no se guarda - es lo UNICO que el backend exige', async () => {
      await montar();
      await waitFor(() => expect(screen.getByTestId('clientes-nuevo')).toBeTruthy());
      fireEvent.press(screen.getByTestId('clientes-nuevo'));
      await waitFor(() => expect(screen.getByTestId('formulario-cliente')).toBeTruthy());
      await act(async () => { fireEvent.press(screen.getByTestId('formulario-cliente-guardar')); });

      expect(mockCrear).not.toHaveBeenCalled();
    });

    it('despues de guardar, la cartera VUELVE A PREGUNTAR', async () => {
      // Un listado que solo carga al montar muestra dato viejo identico al fresco: el cliente recien
      // creado no apareceria y el emprendedor lo daria de alta otra vez.
      await montar();
      await abrirAltaCon('Kiosco');
      const antes = mockListar.mock.calls.length;
      await act(async () => { fireEvent.press(screen.getByTestId('formulario-cliente-guardar')); });

      expect(mockListar.mock.calls.length).toBeGreaterThan(antes);
    });

    it('el 409 NOMBRA al dueno y ofrece abrirlo - NO es un error rojo', async () => {
      // El backend manda la ficha entera, no un id, justamente para poder escribir el nombre. Con el
      // id pelado haria falta un GET extra solo para redactar la frase.
      mockCrear.mockResolvedValue({
        status: 'duplicado',
        duplicado: { por: 'documento', dueno: cliente({ id: 7, nombre: 'Ferretería El Tornillo' }) },
      });

      await montar();
      await abrirAltaCon('Repetido');
      await act(async () => { fireEvent.press(screen.getByTestId('formulario-cliente-guardar')); });

      expect(screen.getByTestId('clientes-duplicado-texto')).toHaveTextContent(
        'Ese documento ya es de Ferretería El Tornillo.',
      );
      expect(screen.queryByTestId('formulario-cliente-error')).toBeNull();
      expect(screen.getByTestId('clientes-duplicado-abrir')).toBeTruthy();
    });

    it('🔴 el choque por NOMBRE se queda EN el formulario y ofrece las dos salidas', async () => {
      // Dos clientes pueden llamarse igual de verdad. Cerrar el formulario le borraria lo tipeado y lo
      // dejaria sin maniobra: le pediriamos un CUIT que no tiene, justo lo que §6.bis prohibe exigir.
      mockCrear.mockResolvedValue({
        status: 'duplicado',
        duplicado: { por: 'nombre', dueno: cliente({ id: 9, nombre: 'Juan Pérez' }) },
      });

      await montar();
      await abrirAltaCon('Juan Pérez');
      await act(async () => { fireEvent.press(screen.getByTestId('formulario-cliente-guardar')); });

      // El formulario NO se cerro, y lo tipeado sigue ahi.
      expect(screen.getByTestId('formulario-cliente')).toBeTruthy();
      expect(screen.getByTestId('formulario-cliente-nombre-input').props.value).toBe('Juan Pérez');
      expect(screen.getByTestId('formulario-cliente-homonimo-texto')).toHaveTextContent(
        'Ya tenés un cliente que se llama Juan Pérez.',
      );
      // Las DOS salidas. Si solo estuviera "abrir el otro", entro a cargar un cliente y se va sin
      // haber cargado nada.
      expect(screen.getByTestId('formulario-cliente-homonimo-forzar')).toBeTruthy();
      expect(screen.getByTestId('formulario-cliente-homonimo-abrir')).toBeTruthy();
    });

    it('🔴 avisa que van a quedar DOS iguales, y NO bloquea', async () => {
      // Es la consecuencia de `forzar` que no vimos al implementarlo: forzar ocurre justo despues del
      // 409, cuando lo normal es tener solo el nombre, y quedan dos filas identicas en la cartera.
      // Este es el unico momento en que alguien sabe en que se diferencian.
      mockCrear.mockResolvedValue({
        status: 'duplicado',
        duplicado: { por: 'nombre', dueno: cliente({ id: 9, nombre: 'Juan Pérez' }) },
      });

      await montar();
      await abrirAltaCon('Juan Pérez');
      await act(async () => { fireEvent.press(screen.getByTestId('formulario-cliente-guardar')); });

      expect(screen.getByTestId('formulario-cliente-homonimo-sin-datos')).toBeTruthy();
      // Avisa, no bloquea: exigir un dato seria el tapon que este formulario existe para no tener.
      expect(screen.getByTestId('formulario-cliente-homonimo-forzar')).toBeTruthy();
    });

    it('con un dato que los distinga, el aviso NO aparece', async () => {
      // El control del test de arriba: si el aviso saliera siempre, no estaria midiendo nada.
      mockCrear.mockResolvedValue({
        status: 'duplicado',
        duplicado: { por: 'nombre', dueno: cliente({ id: 9, nombre: 'Juan Pérez' }) },
      });

      await montar();
      await abrirAltaCon('Juan Pérez');
      await act(async () => {
        fireEvent.changeText(screen.getByTestId('formulario-cliente-telefono-input'), '11-5555-4444');
      });
      await act(async () => { fireEvent.press(screen.getByTestId('formulario-cliente-guardar')); });

      expect(screen.queryByTestId('formulario-cliente-homonimo-sin-datos')).toBeNull();
    });

    it('🔴 la cartera distingue dos homonimos por su primer dato identificatorio', async () => {
      mockListar.mockResolvedValue({
        status: 'ok',
        total: 2,
        agregadosEsteMes: null,
        clientes: [
          cliente({ id: 20, nombre: 'Juan Pérez', docNro: null, docTipo: null, telefono: '11-1111-1111' }),
          cliente({ id: 23, nombre: 'Juan Pérez', docNro: null, docTipo: null, telefono: null, domicilio: 'Mitre 500' }),
        ],
      });

      await montar();

      await waitFor(() => expect(screen.getByTestId('cliente-20-sub')).toBeTruthy());
      expect(screen.getByTestId('cliente-20-sub')).toHaveTextContent('11-1111-1111');
      expect(screen.getByTestId('cliente-23-sub')).toHaveTextContent('Mitre 500');
    });

    it('🔴 "Es otro, crearlo igual" reenvia lo MISMO con forzar - nada se re-tipea', async () => {
      mockCrear.mockResolvedValueOnce({
        status: 'duplicado',
        duplicado: { por: 'nombre', dueno: cliente({ id: 9, nombre: 'Juan Pérez' }) },
      });
      mockCrear.mockResolvedValueOnce({
        status: 'ok',
        cliente: cliente({ id: 41, nombre: 'Juan Pérez' }),
      });

      await montar();
      await abrirAltaCon('Juan Pérez');
      await act(async () => { fireEvent.press(screen.getByTestId('formulario-cliente-guardar')); });
      await act(async () => {
        fireEvent.press(screen.getByTestId('formulario-cliente-homonimo-forzar'));
      });

      expect(mockCrear).toHaveBeenLastCalledWith(
        expect.objectContaining({ nombre: 'Juan Pérez' }),
        { forzar: true, idemKey: expect.any(String) },
      );
      // Y el primer intento NO llevaba forzar, pero SÍ una idemKey.
      const primeraOpciones = mockCrear.mock.calls[0]?.[1] as { idemKey?: string } | undefined;
      expect(primeraOpciones?.idemKey).toEqual(expect.any(String));
      // 🔴 La invariante que importa: es LA MISMA clave en los dos toques -- "crear igual" es el
      // mismo gesto de alta confirmado, no uno nuevo. Con claves distintas, un reintento de red justo
      // en el medio dejaria dos clientes.
      const segundasOpciones = mockCrear.mock.calls[1]?.[1] as { idemKey?: string } | undefined;
      expect(segundasOpciones?.idemKey).toBe(primeraOpciones?.idemKey);
    });

    it('🔴 un choque por DOCUMENTO no ofrece "crearlo igual" - dos CUIT iguales son un tipeo', async () => {
      // Es la distincion entera: mismo status, dos preguntas distintas. Ofrecer "crearlo igual" aca
      // seria empujar a forzar algo que el backend ignora, y el alta nunca entraria.
      mockCrear.mockResolvedValue({
        status: 'duplicado',
        duplicado: { por: 'documento', dueno: cliente({ id: 7, nombre: 'Ferretería El Tornillo' }) },
      });

      await montar();
      await abrirAltaCon('Otro nombre');
      await act(async () => { fireEvent.press(screen.getByTestId('formulario-cliente-guardar')); });

      expect(screen.queryByTestId('formulario-cliente-homonimo')).toBeNull();
      expect(screen.getByTestId('clientes-duplicado-texto')).toHaveTextContent(
        'Ese documento ya es de Ferretería El Tornillo.',
      );
    });

    it('🔴 un `por` que no reconozco cae en el camino de la PREGUNTA, no en el de documento', async () => {
      // Decision declarada: ante un `por` ilegible las dos lecturas son posibles, y las consecuencias
      // de errar NO son simetricas.
      //   - Tratarlo como documento: cierro el formulario, le borro lo tipeado y lo mando a una ficha
      //     ajena. Si era un choque de nombre, "parece que funciono" y se va creyendo que cargo a su
      //     cliente mientras mira a otro.
      //   - Tratarlo como nombre: conserva lo tipeado y ofrece las dos salidas. Si en realidad era un
      //     documento repetido, "crearlo igual" vuelve a dar 409 (el backend ignora `forzar` ahi) y se
      //     ve el aviso otra vez. Molesto, nunca enganoso.
      // Ante la duda, el camino que no destruye datos ni afirma de mas.
      mockCrear.mockResolvedValue({
        status: 'duplicado',
        duplicado: { por: 'desconocido', dueno: null },
      });

      await montar();
      await abrirAltaCon('Repetido');
      await act(async () => { fireEvent.press(screen.getByTestId('formulario-cliente-guardar')); });

      expect(screen.getByTestId('formulario-cliente-homonimo')).toBeTruthy();
      // Y no afirma el motivo que no midio: "parecido", no "con ese nombre".
      expect(screen.getByTestId('formulario-cliente-homonimo-texto')).toHaveTextContent(
        'Ya tenés un cliente parecido en la cartera.',
      );
      // Sin dueno no hay a donde abrir: se degrada el atajo, no el aviso.
      expect(screen.queryByTestId('formulario-cliente-homonimo-abrir')).toBeNull();
      expect(screen.getByTestId('formulario-cliente-homonimo-forzar')).toBeTruthy();
    });

    it('el alta no desplegada se dice, no explota', async () => {
      mockCrear.mockResolvedValue({ status: 'no_disponible' });

      await montar();
      await abrirAltaCon('Kiosco');
      await act(async () => { fireEvent.press(screen.getByTestId('formulario-cliente-guardar')); });

      expect(screen.getByTestId('formulario-cliente-error')).toBeTruthy();
    });

    it('editar SOLO el telefono no manda el domicilio ni el mail', async () => {
      // El bug mas caro de esta pantalla: el objeto entero borra el domicilio que vino de las
      // facturas de AFIP - un dato que el emprendedor nunca tipeo y no sabe que puede perder.
      const conDomicilio = cliente({ domicilio: 'Av. Mitre 1234', telefono: null });
      mockListar.mockResolvedValue({ status: 'ok', clientes: [conDomicilio], total: 1, agregadosEsteMes: null });
      mockFicha.mockResolvedValue({ status: 'ok', ficha: ficha({ cliente: conDomicilio }) });

      await montar();
      await waitFor(() => expect(screen.getByTestId('cliente-12-nombre')).toBeTruthy());
      await act(async () => { fireEvent.press(screen.getByTestId('cliente-12')); });
      await waitFor(() => expect(screen.getByTestId('ficha-cliente-editar')).toBeTruthy());
      fireEvent.press(screen.getByTestId('ficha-cliente-editar'));
      await waitFor(() => expect(screen.getByTestId('formulario-cliente')).toBeTruthy());

      await act(async () => {
        fireEvent.changeText(screen.getByTestId('formulario-cliente-telefono-input'), '11-5555-4444');
      });
      await act(async () => { fireEvent.press(screen.getByTestId('formulario-cliente-guardar')); });

      expect(mockEditar).toHaveBeenCalledWith(12, { telefono: '11-5555-4444' }, undefined);
    });

    it('🔴 editar SOLO el mail no manda el telefono — el mismo bug con otra cara', async () => {
      // El test del domicilio ya existia y NO cubre este: son dos claves nuevas que se llenan en el
      // mismo formulario, y el telefono que se borraria es el que el backfill saco de un presupuesto
      // viejo — nadie lo tipeo y nadie sabe que puede perderlo.
      const conTelefono = cliente({ telefono: '11-5555-4444', email: null });
      mockListar.mockResolvedValue({ status: 'ok', clientes: [conTelefono], total: 1, agregadosEsteMes: null });
      mockFicha.mockResolvedValue({ status: 'ok', ficha: ficha({ cliente: conTelefono }) });

      await montar();
      await waitFor(() => expect(screen.getByTestId('cliente-12-nombre')).toBeTruthy());
      await act(async () => { fireEvent.press(screen.getByTestId('cliente-12')); });
      await waitFor(() => expect(screen.getByTestId('ficha-cliente-editar')).toBeTruthy());
      fireEvent.press(screen.getByTestId('ficha-cliente-editar'));
      await waitFor(() => expect(screen.getByTestId('formulario-cliente')).toBeTruthy());

      await act(async () => {
        fireEvent.changeText(screen.getByTestId('formulario-cliente-email-input'), 'pan@mail.com');
      });
      await act(async () => { fireEvent.press(screen.getByTestId('formulario-cliente-guardar')); });

      expect(mockEditar).toHaveBeenCalledWith(12, { email: 'pan@mail.com' }, undefined);
    });

    it('la ficha que NO cargo no ofrece editar - el diff seria contra datos incompletos', async () => {
      mockFicha.mockResolvedValue({ status: 'no_disponible' });

      await montar();
      await waitFor(() => expect(screen.getByTestId('cliente-12-nombre')).toBeTruthy());
      await act(async () => { fireEvent.press(screen.getByTestId('cliente-12')); });

      await waitFor(() => expect(screen.getByTestId('ficha-cliente-no-disponible')).toBeTruthy());
      expect(screen.queryByTestId('ficha-cliente-editar')).toBeNull();
    });
  });
});

describe('PantallaClientes — el bloque de la cartera', () => {
  it('muestra el tamaño de la cartera y cuántos entraron solos', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('clientes-resumen-cifra')).toBeTruthy());
    expect(screen.getByTestId('clientes-resumen-rotulo')).toHaveTextContent('En tu cartera');
    expect(screen.getByTestId('clientes-resumen-chip')).toBeTruthy();
  });

  it('BL-J6: el chip sale del agregado del backend, no de contar la página (cartera paginada)', async () => {
    // 1 cliente en la página, 42 en la cartera, 5 derivados este mes — el chip dice 5, no 1 ni 0.
    mockListar.mockResolvedValue({
      status: 'ok',
      clientes: [cliente({ origen: 'manual' })],
      total: 42,
      agregadosEsteMes: 5,
    });
    await montar();
    await waitFor(() => expect(screen.getByTestId('clientes-resumen-chip')).toHaveTextContent('5 se agregaron solos este mes'));
  });

  it('BL-J6: sin agregado del backend (null) no hay chip — nunca «0 se agregaron»', async () => {
    mockListar.mockResolvedValue({ status: 'ok', clientes: [cliente()], total: 1, agregadosEsteMes: null });
    await montar();
    await waitFor(() => expect(screen.getByTestId('clientes-resumen-cifra')).toBeTruthy());
    expect(screen.queryByTestId('clientes-resumen-chip')).toBeNull();
  });

  it('🔴 buscar NO cambia el tamaño de la cartera', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('clientes-resumen-cifra')).toBeTruthy());
    const antes = screen.getByTestId('clientes-resumen-cifra').props.children;

    mockListar.mockResolvedValue({ status: 'ok', clientes: [], total: 0, agregadosEsteMes: null });
    fireEvent.changeText(screen.getByTestId('clientes-buscar'), 'zzz');

    await waitFor(() => expect(screen.getByTestId('clientes-resumen-cifra').props.children).toEqual(antes));
  });
});

describe('PantallaClientes — BL-J7/K-10 (mic en la fila del rótulo)', () => {
  let espiaPan: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockListar.mockResolvedValue({ status: 'ok', clientes: [], total: 0, agregadosEsteMes: null });
    mockVoz.fase = 'inactivo';
    mockVoz.niveles = [];
    mockVoz.iniciar.mockResolvedValue(true);
    mockVoz.detener.mockResolvedValue(undefined);
    mockVoz.descartar.mockResolvedValue(undefined);
    mockVoz.tomar.mockReset();
    // `Gesture.Pan` se espía DESDE ANTES del `render`: `MicFuncion` vive en el listado.
    espiaPan = jest.spyOn(Gesture, 'Pan');
  });

  afterEach(() => {
    espiaPan.mockRestore();
  });

  it('dictado → abre el alta con `nombre` prellenado, y NO guarda nada solo (DoD FE2 §4)', async () => {
    mockVoz.tomar.mockReturnValue({ nombre: 'voz.m4a', mime: 'audio/m4a', datos: 'file:///cache/voz.m4a' });
    mockTranscribir.mockResolvedValue({ transcript: 'Panadería La Esquina' });

    await montar();
    await waitFor(() => expect(screen.getByTestId('clientes-nuevo')).toBeTruthy());

    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('formulario-cliente-nombre-input')).toBeTruthy());
    expect(screen.getByTestId('formulario-cliente-nombre-input').props.value).toBe('Panadería La Esquina');
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('transcripción vacía NO abre el alta — se queda en el listado con el error del mic', async () => {
    mockVoz.tomar.mockReturnValue({ nombre: 'voz.m4a', mime: 'audio/m4a', datos: 'file:///cache/voz.m4a' });
    mockTranscribir.mockResolvedValue({ transcript: '   ' });

    await montar();
    await waitFor(() => expect(screen.getByTestId('clientes-nuevo')).toBeTruthy());

    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('clientes-mic-error')).toBeTruthy());
    expect(screen.getByTestId('clientes-mic-error')).toHaveTextContent('No se entendió el audio. Probá de nuevo.');
    expect(screen.queryByTestId('formulario-cliente-nombre-input')).toBeNull();
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('«Nuevo cliente» sigue abriendo el alta EN BLANCO — el mic no le pisa el flujo manual', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('clientes-nuevo')).toBeTruthy());

    await act(async () => {
      fireEvent.press(screen.getByTestId('clientes-nuevo'));
    });

    await waitFor(() => expect(screen.getByTestId('formulario-cliente-nombre-input')).toBeTruthy());
    expect(screen.getByTestId('formulario-cliente-nombre-input').props.value).toBeFalsy();
    expect(mockTranscribir).not.toHaveBeenCalled();
  });
});

describe('PantallaClientes — dictado por chat (contrato 2026-10-13)', () => {
  let espiaPan: ReturnType<typeof jest.spyOn>;
  const mockDictar = jest.fn();
  function hook(over: { ocupado?: boolean; aviso?: string | null } = {}) {
    mockUseDictado.mockReturnValue({ ocupado: false, aviso: null, dictar: mockDictar, ...over });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockListar.mockResolvedValue({ status: 'ok', clientes: [], total: 0, agregadosEsteMes: null });
    mockVoz.fase = 'inactivo';
    mockVoz.niveles = [];
    mockVoz.iniciar.mockResolvedValue(true);
    mockVoz.detener.mockResolvedValue(undefined);
    mockVoz.descartar.mockResolvedValue(undefined);
    mockVoz.tomar.mockReset();
    mockVoz.tomar.mockReturnValue({ nombre: 'voz.m4a', mime: 'audio/m4a', datos: 'file:///cache/voz.m4a' });
    mockTranscribir.mockResolvedValue({ transcript: 'nuevo cliente Panadería La Esquina, CUIT 30712345678' });
    mockDictar.mockReset();
    hook();
    espiaPan = jest.spyOn(Gesture, 'Pan');
  });

  afterEach(() => {
    mockUseDictado.mockReset();
    espiaPan.mockRestore();
  });

  it('los datos que el motor entendió abren el alta con nombre y documento YA cargados, sin guardar', async () => {
    mockDictar.mockResolvedValue({ nombre: 'Panadería La Esquina', docTipo: 80, docNro: '30712345678', origen: 'voz' });

    await montar();
    await waitFor(() => expect(screen.getByTestId('clientes-nuevo')).toBeTruthy());
    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('formulario-cliente-nombre-input')).toBeTruthy());
    expect(mockUseDictado).toHaveBeenCalledWith('cliente');
    expect(mockDictar).toHaveBeenCalledWith('nuevo cliente Panadería La Esquina, CUIT 30712345678');
    expect(screen.getByTestId('formulario-cliente-nombre-input').props.value).toBe('Panadería La Esquina');
    expect(screen.getByTestId('formulario-cliente-doc-nro-input').props.value).toBe('30712345678');
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('🔴 si el motor no devuelve la card, cae al texto crudo en `nombre` Y LO DICE', async () => {
    mockDictar.mockResolvedValue(null);
    hook({ aviso: 'Tardó demasiado en responder. Te dejé lo que dijiste para que lo completes a mano.' });

    await montar();
    await waitFor(() => expect(screen.getByTestId('clientes-nuevo')).toBeTruthy());
    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('formulario-cliente-nombre-input')).toBeTruthy());
    expect(screen.getByTestId('formulario-cliente-nombre-input').props.value).toBe(
      'nuevo cliente Panadería La Esquina, CUIT 30712345678',
    );
    expect(screen.getByTestId('clientes-dictado-aviso')).toHaveTextContent(/Tardó demasiado en responder/);
    expect(mockCrear).not.toHaveBeenCalled();
  });

  it('mientras espera la card se ve «Entendiendo…» y el alta no abre todavía', async () => {
    mockDictar.mockReturnValue(new Promise(() => {}));
    hook({ ocupado: true });

    await montar();
    await waitFor(() => expect(screen.getByTestId('clientes-nuevo')).toBeTruthy());
    await dictar(espiaPan);

    await waitFor(() => expect(screen.getByTestId('clientes-dictado-ocupado')).toBeTruthy());
    expect(screen.queryByTestId('formulario-cliente-nombre-input')).toBeNull();
  });
});

describe('PantallaClientes — vista de archivados', () => {
  type Lista = Awaited<ReturnType<typeof listarClientes>>;

  const lista = (clientes: Cliente[], total = clientes.length): Lista => ({
    status: 'ok',
    clientes,
    total,
    agregadosEsteMes: null,
  });
  const ana = (archivadoEn: string | null = null) => cliente({ id: 4, nombre: 'Ana', archivadoEn });
  const vieja = () => cliente({ id: 8, nombre: 'Vieja', archivadoEn: '2026-12-01' });
  const fichaDe = (c: Cliente) => ({ status: 'ok' as const, ficha: ficha({ cliente: c }) });

  /** Cinco en la cartera (Ana es la que se ve) y uno archivado. */
  function servidor() {
    let recuperado = false;
    mockListar.mockImplementation(async (p = {}) =>
      p.archivados === true ? lista(recuperado ? [] : [vieja()]) : lista([ana()], 5),
    );
    return { recuperar: () => { recuperado = true; } };
  }

  async function tocar(testID: string) {
    await fireEvent.press(screen.getByTestId(testID));
  }

  async function escribir(testID: string, valor: string) {
    await fireEvent.changeText(screen.getByTestId(testID), valor);
  }

  beforeEach(() => jest.clearAllMocks());

  it('en archivados no hay resumen ni alta, y la vista vacía lo dice', async () => {
    mockListar.mockImplementation(async (p = {}) => (p.archivados === true ? lista([]) : lista([ana()])));
    await montar();
    await screen.findByTestId('cliente-4');

    await tocar('clientes-ver-archivados');

    expect(await screen.findByTestId('clientes-vacio')).toHaveTextContent('No tenés clientes archivados.');
    expect(screen.queryByTestId('clientes-resumen')).toBeNull();
    expect(screen.queryByTestId('clientes-nuevo')).toBeNull();
    expect(screen.getByTestId('clientes-ver-archivados')).toHaveTextContent('Ver tu cartera');
  });

  it('(o) mirar y buscar en archivados no cambia el tamaño de la cartera', async () => {
    servidor();
    await montar();
    await screen.findByTestId('cliente-4');
    await tocar('clientes-ver-archivados');
    await screen.findByTestId('cliente-8');
    expect(mockListar).toHaveBeenLastCalledWith({ archivados: true });

    await escribir('clientes-buscar-input', 'ana');
    await waitFor(() => expect(mockListar).toHaveBeenLastCalledWith({ q: 'ana', archivados: true }));
    await tocar('clientes-ver-archivados');

    expect(await screen.findByTestId('clientes-resumen-cifra')).toHaveTextContent('5 clientes');
    expect(mockListar).toHaveBeenLastCalledWith({ q: 'ana' });
    expect(screen.getByTestId('clientes-buscar-input').props.value).toBe('ana');
  });

  it('(p) recuperar desde la ficha relee los archivados y ese cliente ya no está', async () => {
    const srv = servidor();
    mockFicha.mockResolvedValue(fichaDe(vieja()));
    mockArchivar.mockImplementation(async () => {
      srv.recuperar();
      return { status: 'ok', cliente: { ...vieja(), archivadoEn: null } };
    });
    await montar();
    await screen.findByTestId('cliente-4');
    await tocar('clientes-ver-archivados');
    await screen.findByTestId('cliente-8');
    await tocar('cliente-8');
    await screen.findByTestId('ficha-cliente-recuperar');

    await tocar('ficha-cliente-recuperar');

    expect(await screen.findByTestId('clientes-vacio')).toHaveTextContent('No tenés clientes archivados.');
    expect(mockArchivar).toHaveBeenCalledWith(8, false);
  });

  it('(q) una relectura vieja que contesta tarde no pisa la vista nueva', async () => {
    servidor();
    mockFicha.mockResolvedValue(fichaDe(ana()));
    mockArchivar.mockResolvedValue({ status: 'ok', cliente: ana('2026-12-24') });
    await montar();
    await screen.findByTestId('cliente-4');
    await tocar('cliente-4');
    await screen.findByTestId('ficha-cliente-archivar');
    let contestar!: (v: Lista) => void;
    mockListar.mockImplementationOnce(() => new Promise((r) => { contestar = r; }));
    await tocar('ficha-cliente-archivar');
    await waitFor(() => expect(mockListar).toHaveBeenCalledTimes(2));

    await tocar('ficha-cliente-cerrar');
    await tocar('clientes-ver-archivados');
    await screen.findByTestId('cliente-8');
    await act(async () => contestar(lista([ana()], 5)));

    expect(screen.getByTestId('cliente-8')).toBeTruthy();
    expect(screen.queryByTestId('cliente-4')).toBeNull();
  });

  it('(s) si la vista cambió antes de que conteste el archivado, relee la nueva', async () => {
    servidor();
    mockFicha.mockResolvedValue(fichaDe(ana()));
    let contestar!: (v: Awaited<ReturnType<typeof archivarCliente>>) => void;
    mockArchivar.mockImplementation(() => new Promise((r) => { contestar = r; }));
    await montar();
    await screen.findByTestId('cliente-4');
    await tocar('cliente-4');
    await screen.findByTestId('ficha-cliente-archivar');
    await tocar('ficha-cliente-archivar');
    await tocar('ficha-cliente-cerrar');
    await tocar('clientes-ver-archivados');
    await screen.findByTestId('cliente-8');
    const antes = mockListar.mock.calls.length;

    await act(async () => contestar({ status: 'ok', cliente: ana('2026-12-24') }));

    expect(mockListar).toHaveBeenCalledTimes(antes + 1);
    expect(mockListar).toHaveBeenLastCalledWith({ archivados: true });
    expect(screen.getByTestId('cliente-8')).toBeTruthy();
  });

  async function altaDeAna() {
    await montar();
    await screen.findByTestId('clientes-nuevo');
    await tocar('clientes-nuevo');
    await escribir('formulario-cliente-nombre-input', 'Ana');
    await tocar('formulario-cliente-guardar');
  }

  it('(r) 409 con dueño archivado: lo dice y «Abrir ese cliente» abre su ficha', async () => {
    mockListar.mockResolvedValue(lista([]));
    mockCrear.mockResolvedValue({ status: 'duplicado', duplicado: { por: 'documento', dueno: ana('2026-12-01') } });
    mockFicha.mockResolvedValue(fichaDe(ana('2026-12-01')));
    await altaDeAna();

    expect(await screen.findByTestId('clientes-duplicado')).toHaveTextContent(/de Ana, que está archivado\./);
    await tocar('clientes-duplicado-abrir');

    expect(await screen.findByTestId('ficha-cliente-recuperar')).toBeTruthy();
  });

  it('homónimo archivado: el formulario lo dice', async () => {
    mockListar.mockResolvedValue(lista([]));
    mockCrear.mockResolvedValue({ status: 'duplicado', duplicado: { por: 'nombre', dueno: ana('2026-12-01') } });
    await altaDeAna();

    expect(await screen.findByTestId('formulario-cliente-homonimo-texto')).toHaveTextContent(
      /se llama Ana, que está archivado\./,
    );
  });
});

describe('PantallaClientes — «Cargar más» (E1.21b)', () => {
  /** Una respuesta que se contesta a mano, para que llegue después de otra. */
  function retenida<T>() {
    let soltar!: (v: T) => void;
    const promesa = new Promise<T>((resolve) => { soltar = resolve; });
    return {
      promesa,
      contestar: (v: T) => act(async () => { soltar(v); }),
    };
  }
  
  type Resp = Awaited<ReturnType<typeof listarClientes>>;
  const uno = (id: number, nombre: string) => cliente({ id, nombre });
  const resp = (clientes: Cliente[], cursor?: string, total = 120): Resp => ({
    status: 'ok',
    clientes,
    total,
    agregadosEsteMes: null,
    ...(cursor ? { cursor } : {}),
  });
  const nombres = () =>
    screen.queryAllByTestId(/^cliente-\d+-nombre$/).map((n) => String(n.props.children));
  const tanda = (desde: number) => Array.from({ length: 50 }, (_, i) => uno(desde + i, `C${desde + i}`));
  const tocarMas = async () => {
    await act(async () => {
      fireEvent.press(screen.getByTestId('clientes-cargar-mas'));
    });
  };

  beforeEach(() => jest.clearAllMocks());

  it('(g) respeta el orden del servidor y la segunda página va debajo', async () => {
    mockListar.mockImplementation(async (p = {}) =>
      p.cursor ? resp([uno(3, 'Ana')]) : resp([uno(1, 'Zoe'), uno(2, 'Mario')], 's'),
    );
    await montar();
    await waitFor(() => expect(nombres()).toEqual(['Zoe', 'Mario']));

    await tocarMas();

    expect(nombres()).toEqual(['Zoe', 'Mario', 'Ana']);
  });

  it('(h) buscando y en archivados, la segunda página repite el filtro', async () => {
    mockListar.mockImplementation(async (p = {}) => resp([uno(p.cursor ? 2 : 1, 'Ana')], p.cursor ? undefined : 's'));
    await montar();
    await waitFor(() => expect(nombres()).toHaveLength(1));

    await act(async () => { fireEvent.changeText(screen.getByTestId('clientes-buscar-input'), 'ana'); });
    await waitFor(() => expect(mockListar).toHaveBeenLastCalledWith({ q: 'ana' }));
    await tocarMas();
    expect(mockListar).toHaveBeenLastCalledWith({ q: 'ana', cursor: 's' });

    await act(async () => { fireEvent.changeText(screen.getByTestId('clientes-buscar-input'), ''); });
    await act(async () => { fireEvent.press(screen.getByTestId('clientes-ver-archivados')); });
    await waitFor(() => expect(mockListar).toHaveBeenLastCalledWith({ archivados: true }));
    await tocarMas();
    expect(mockListar).toHaveBeenLastCalledWith({ archivados: true, cursor: 's' });
  });

  it('(i) cambiar la búsqueda con cargas viejas en vuelo no las mezcla', async () => {
    const pagina2 = retenida<Resp>();
    const refrescoViejo = retenida<Resp>();
    mockListar.mockImplementation((p = {}) => {
      if (p.cursor) return pagina2.promesa;
      return Promise.resolve(p.q === 'an' ? resp([uno(9, 'Nueva')]) : resp([uno(1, 'Inicial')], 's'));
    });
    await montar();
    await waitFor(() => expect(nombres()).toEqual(['Inicial']));
    await tocarMas();
    // Además de la página, un tirón para refrescar que todavía no contestó.
    mockListar.mockReturnValueOnce(refrescoViejo.promesa);
    await act(async () => {
      screen.getByTestId('clientes-lista').props.refreshControl.props.onRefresh();
    });

    await act(async () => { fireEvent.changeText(screen.getByTestId('clientes-buscar-input'), 'an'); });
    await waitFor(() => expect(nombres()).toEqual(['Nueva']));

    await pagina2.contestar(resp([uno(2, 'Vieja')]));
    await refrescoViejo.contestar(resp([uno(3, 'Otra')]));

    expect(nombres()).toEqual(['Nueva']);
  });

  it('(j) «Mostrando 50 de 120» pasa a 100', async () => {
    mockListar.mockImplementation(async (p = {}) => (p.cursor ? resp(tanda(100), 't') : resp(tanda(0), 's')));
    await montar();
    await waitFor(() => expect(screen.getByText('Mostrando 50 de 120 clientes.')).toBeTruthy());

    await tocarMas();

    expect(screen.getByText('Mostrando 100 de 120 clientes.')).toBeTruthy();
  });
});

describe('E1.33b · «Probar de nuevo»', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListar.mockResolvedValue({ status: 'ok', clientes: [cliente()], total: 1, agregadosEsteMes: 1 });
  });

  it.each([
    ['no_disponible', () => mockListar.mockResolvedValueOnce({ status: 'no_disponible' }), 'clientes-no-disponible'],
    ['un 500', () => mockListar.mockRejectedValueOnce(new ApiError(500, 'x')), 'clientes-error'],
  ])('(a) %s: se ve el aviso y reintentar trae el contenido', async (_caso, fallar, testID) => {
    fallar();
    await montar();

    expect(await screen.findByTestId(testID)).toHaveTextContent('No pudimos cargar tus clientes.');
    expect(screen.queryByText(/Tirá hacia abajo|todavía no/i)).toBeNull();

    await fireEvent.press(screen.getByTestId(`${testID}-reintentar`));

    expect(await screen.findByTestId('clientes-lista')).toBeTruthy();
    expect(mockListar).toHaveBeenCalledTimes(2);
  });
});

describe('E1.33b · reintentar conserva lo que se estaba mirando', () => {
  const pagina = (nombre: string) => ({
    status: 'ok' as const, clientes: [cliente({ id: 4, nombre })], total: 1, agregadosEsteMes: null,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockListar.mockResolvedValue(pagina('Ana'));
  });

  it.each([
    ['la cartera', false],
    ['los archivados', true],
  ])('(b) en %s con «ana» escrita, el reintento pide lo mismo', async (_vista, archivados) => {
    await montar();
    await screen.findByTestId('clientes-lista');
    if (archivados) {
      await fireEvent.press(screen.getByTestId('clientes-ver-archivados'));
      await screen.findByTestId('clientes-lista');
    }
    mockListar.mockImplementation(async (p = {}) => (p.q === 'ana' ? { status: 'no_disponible' } : pagina('Ana')));
    await fireEvent.changeText(screen.getByTestId('clientes-buscar-input'), 'ana');
    await screen.findByTestId('clientes-no-disponible');

    mockListar.mockResolvedValue(pagina('Ana'));
    await fireEvent.press(screen.getByTestId('clientes-no-disponible-reintentar'));
    await screen.findByTestId('clientes-lista');

    expect(mockListar).toHaveBeenLastCalledWith(archivados ? { q: 'ana', archivados: true } : { q: 'ana' });
    expect(screen.getByTestId('clientes-buscar-input').props.value).toBe('ana');
  });
});

describe('PantallaClientes — al cambiar de vista la pantalla vuelve arriba (E1.70)', () => {
  it('🔴 de la lista al formulario cambia el contenido declarado; al escribir, no', async () => {
    await montar();
    await waitFor(() => expect(screen.getByTestId('clientes-nuevo')).toBeTruthy());
    expect(mockContenidos.at(-1)).toBe('listado');
    await act(async () => { fireEvent.press(screen.getByTestId('clientes-nuevo')); });
    expect(mockContenidos.at(-1)).toBe('formulario');
    const antes = mockContenidos.length;
    await act(async () => { fireEvent.changeText(screen.getByTestId('formulario-cliente-nombre-input'), '12'); });
    expect(screen.getByTestId('formulario-cliente-nombre-input').props.value).toBe('12');
    expect(new Set(mockContenidos.slice(antes - 1))).toEqual(new Set(['formulario']));
  });
});

describe('E1.81 · buscar no desmonta el campo', () => {
  type Resp = Awaited<ReturnType<typeof listarClientes>>;
  const resp = (clientes: Cliente[], total = clientes.length, cursor?: string): Resp => ({
    status: 'ok',
    clientes,
    total,
    agregadosEsteMes: null,
    ...(cursor ? { cursor } : {}),
  });
  const conCartera = () => resp([cliente()], 5, 's');

  /** Una respuesta que se contesta o se rompe a mano. */
  function retenida() {
    let soltar!: (v: Resp) => void;
    let romper!: (e: Error) => void;
    const promesa = new Promise<Resp>((res, rej) => { soltar = res; romper = rej; });
    return {
      promesa,
      contestar: (v: Resp) => act(async () => { soltar(v); }),
      fallar: () => act(async () => { romper(new ApiError(500, 'x')); }),
    };
  }

  const campo = () => screen.getByTestId('clientes-buscar-input');
  const escribir = (valor: string) => act(async () => { fireEvent.changeText(campo(), valor); });
  const pedido = (p: object) => waitFor(() => expect(mockListar).toHaveBeenLastCalledWith(p));

  function sinLista() {
    expect(screen.queryByTestId('cliente-12')).toBeNull();
    expect(screen.queryByTestId('clientes-total')).toBeNull();
    expect(screen.queryByTestId('clientes-vacio')).toBeNull();
    expect(screen.queryByTestId('clientes-cargar-mas')).toBeNull();
  }

  /** Lo que hubo en cada dibujo desde que se llama a `grabar`. */
  async function montarGrabando() {
    const dibujos: Array<{ campo: boolean; vacioFalso: boolean; vieja: boolean }> = [];
    let grabando = false;
    await render(
      <ThemeProvider>
        <Profiler
          id="clientes"
          onRender={() => {
            if (!grabando) return;
            dibujos.push({
              campo: screen.queryByTestId('clientes-buscar-input') !== null,
              vacioFalso: screen.queryByText('Todavía no hay clientes') !== null,
              // La lista de la cartera bajo la vista de archivados.
              vieja: screen.queryByText('Ver tu cartera') !== null && screen.queryByTestId('cliente-12') !== null,
            });
          }}
        >
          <PantallaClientes />
        </Profiler>
      </ThemeProvider>,
    );
    return { dibujos, grabar: () => { grabando = true; } };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockListar.mockReset();
    mockListar.mockResolvedValue(conCartera());
  });

  it('(a) con la respuesta pendiente, el campo es el mismo y conserva lo escrito', async () => {
    await montar();
    await screen.findByTestId('cliente-12');
    const antes = campo();
    const r = retenida();
    mockListar.mockReturnValueOnce(r.promesa);

    await escribir('pan');
    await pedido({ q: 'pan' });

    expect(screen.getByTestId('clientes-cargando')).toBeTruthy();
    expect(campo()).toBe(antes);
    expect(campo().props.value).toBe('pan');
    await escribir('pana');
    await r.contestar(conCartera());
    expect(campo()).toBe(antes);
    expect(campo().props.value).toBe('pana');
  });

  it.each([
    ['(b) error', 'clientes-error'],
    ['(c) no disponible', 'clientes-no-disponible'],
  ])('%s durante una búsqueda: el campo sigue y reintentar la repite', async (_caso, testID) => {
    await montar();
    await screen.findByTestId('cliente-12');
    const antes = campo();
    if (testID === 'clientes-error') mockListar.mockRejectedValueOnce(new ApiError(500, 'x'));
    else mockListar.mockResolvedValueOnce({ status: 'no_disponible' });

    await escribir('pan');
    await screen.findByTestId(testID);

    expect(campo()).toBe(antes);
    expect(campo().props.value).toBe('pan');
    sinLista();
    mockListar.mockClear();
    await act(async () => { fireEvent.press(screen.getByTestId(`${testID}-reintentar`)); });
    expect(mockListar).toHaveBeenCalledWith({ q: 'pan' });
    expect(await screen.findByTestId('cliente-12')).toBeTruthy();
    expect(campo()).toBe(antes);
  });

  it('(d) buscar «zzz» y borrar: ni un dibujo sin campo ni con el vacío falso', async () => {
    const { dibujos, grabar } = await montarGrabando();
    await screen.findByTestId('cliente-12');
    mockListar.mockResolvedValueOnce(resp([]));
    await escribir('zzz');
    await screen.findByText('No encontramos ningún cliente con ese nombre.');
    const r = retenida();
    mockListar.mockReturnValueOnce(r.promesa);

    grabar();
    await escribir('');
    await pedido({});
    await r.contestar(conCartera());

    await screen.findByTestId('cliente-12');
    expect(dibujos.length).toBeGreaterThan(0);
    expect(dibujos.filter((d) => !d.campo || d.vacioFalso)).toEqual([]);
  });

  it('(e) mientras carga no hay lista vieja, total, vacío ni «cargar más», tampoco en archivados', async () => {
    const { dibujos, grabar } = await montarGrabando();
    await screen.findByTestId('cliente-12');
    expect(screen.getByTestId('clientes-total')).toBeTruthy();
    expect(screen.getByTestId('clientes-cargar-mas')).toBeTruthy();
    const r = retenida();
    mockListar.mockReturnValueOnce(r.promesa);
    await escribir('pan');
    await pedido({ q: 'pan' });
    expect(screen.getByTestId('clientes-cargando')).toBeTruthy();
    sinLista();
    await r.contestar(conCartera());

    const archivados = retenida();
    mockListar.mockReturnValueOnce(archivados.promesa);
    grabar();
    await act(async () => { fireEvent.press(screen.getByTestId('clientes-ver-archivados')); });

    expect(screen.getByTestId('clientes-cargando')).toBeTruthy();
    expect(campo()).toBeTruthy();
    sinLista();
    expect(dibujos.length).toBeGreaterThan(0);
    expect(dibujos.filter((d) => d.vieja || !d.campo)).toEqual([]);
    expect(mockContenidos.at(-1)).toBe('archivados');
  });

  it('(f) una respuesta vieja que llega tarde no se ve', async () => {
    await montar();
    await screen.findByTestId('cliente-12');
    const vieja = retenida();
    mockListar.mockReturnValueOnce(vieja.promesa);
    await escribir('a');
    await pedido({ q: 'a' });
    mockListar.mockResolvedValueOnce(resp([cliente({ id: 9, nombre: 'Nueva' })]));
    await escribir('an');
    await screen.findByTestId('cliente-9');

    await vieja.contestar(resp([cliente({ id: 3, nombre: 'Vieja' })]));

    expect(screen.getByTestId('cliente-9')).toBeTruthy();
    expect(screen.queryByTestId('cliente-3')).toBeNull();
  });

  it('(g) la primera carga lenta, con error y después buena: pantalla completa como hoy', async () => {
    const r = retenida();
    mockListar.mockReturnValueOnce(r.promesa);
    await montar();
    expect(screen.getByTestId('clientes-cargando')).toBeTruthy();
    expect(screen.queryByTestId('clientes-buscar-input')).toBeNull();
    expect(screen.queryByTestId('dock-funcion')).toBeNull();

    await r.fallar();
    expect(screen.getByTestId('clientes-error')).toBeTruthy();
    expect(screen.queryByTestId('clientes-lista')).toBeNull();

    await act(async () => { fireEvent.press(screen.getByTestId('clientes-error-reintentar')); });
    expect(await screen.findByTestId('cliente-12')).toBeTruthy();
  });

  it('(h) una recarga en silencio que falla no destruye el formulario abierto', async () => {
    await montar();
    await screen.findByTestId('cliente-12');
    const r = retenida();
    mockListar.mockReturnValueOnce(r.promesa);
    await act(async () => { screen.getByTestId('clientes-lista').props.refreshControl.props.onRefresh(); });
    await act(async () => { fireEvent.press(screen.getByTestId('clientes-nuevo')); });
    const nombre = await screen.findByTestId('formulario-cliente-nombre-input');
    await act(async () => { fireEvent.changeText(nombre, 'Kiosco'); });

    await r.fallar();

    expect(screen.getByTestId('formulario-cliente-nombre-input')).toBe(nombre);
    expect(screen.getByTestId('formulario-cliente-nombre-input').props.value).toBe('Kiosco');
    expect(screen.queryByTestId('clientes-error')).toBeNull();
  });

  it('(i) el dock conserva lo escrito al buscar', async () => {
    await montar();
    await screen.findByTestId('cliente-12');
    await act(async () => { fireEvent.changeText(screen.getByTestId('chat-composer'), 'un borrador'); });
    const r = retenida();
    mockListar.mockReturnValueOnce(r.promesa);

    await escribir('pan');
    await pedido({ q: 'pan' });

    expect(screen.getByTestId('chat-composer').props.value).toBe('un borrador');
    await r.contestar(conCartera());
    expect(screen.getByTestId('chat-composer').props.value).toBe('un borrador');
  });
});

/** `BackHandler` simulado: manda el último que se registró, como en Android. */
function simularAtras() {
  let manejadores: Parameters<typeof BackHandler.addEventListener>[1][] = [];
  beforeEach(() => {
    manejadores = [];
    jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_evento, fn) => {
      manejadores.push(fn);
      return { remove: () => { manejadores = manejadores.filter((m) => m !== fn); } };
    });
  });
  afterEach(() => jest.mocked(BackHandler.addEventListener).mockRestore());
  /** `false` = nadie lo tomó: sale de la ruta. */
  return async () => {
    let tomado = false;
    await act(async () => { tomado = manejadores.at(-1)?.({} as never) === true; });
    return tomado;
  };
}

describe('E1.110 · «atrás» cierra la ficha del cliente, no la función', () => {
  const atras = simularAtras();
  const mockDictar = jest.fn();
  let espiaPan: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockUseDictado.mockReset().mockReturnValue({ ocupado: false, aviso: null, dictar: mockDictar });
    mockDictar.mockReset().mockResolvedValue(null);
    mockListar.mockResolvedValue({ status: 'ok', clientes: [cliente()], total: 1, agregadosEsteMes: null });
    mockFicha.mockResolvedValue({ status: 'ok', ficha: ficha() });
    mockVoz.fase = 'inactivo';
    mockVoz.tomar.mockReturnValue({ nombre: 'voz.m4a', mime: 'audio/m4a', datos: 'file:///cache/voz.m4a' });
    mockTranscribir.mockResolvedValue({ transcript: 'nuevo cliente La Esquina' });
    espiaPan = jest.spyOn(Gesture, 'Pan');
  });
  afterEach(() => {
    espiaPan.mockRestore();
    mockUseDictado.mockReset();
  });

  const tocar = async (testID: string) => {
    await act(async () => { fireEvent.press(screen.getByTestId(testID)); });
  };
  async function empezar() {
    await montar();
    await waitFor(() => expect(screen.getByTestId('cliente-12')).toBeTruthy());
  }
  async function abrirFicha() {
    await tocar('cliente-12');
    await waitFor(() => expect(screen.getByTestId('ficha-cliente-editar')).toBeTruthy());
  }

  it('(a) cierra la ficha y queda la lista; el segundo «atrás» ya sale', async () => {
    await empezar();
    await abrirFicha();
    expect(await atras()).toBe(true);
    expect(screen.queryByTestId('ficha-cliente')).toBeNull();
    expect(screen.getByTestId('cliente-12')).toBeTruthy();
    expect(await atras()).toBe(false);
  });

  it('(d) un dictado que contesta con la ficha abierta: se ve sólo el formulario y «atrás» actúa sobre él', async () => {
    let contestar: (v: null) => void = () => {};
    mockDictar.mockReturnValue(new Promise<null>((r) => { contestar = r; }));
    await empezar();
    await dictar(espiaPan);
    await abrirFicha();
    await act(async () => { contestar(null); });
    expect(screen.getByTestId('formulario-cliente')).toBeTruthy();
    expect(screen.queryByTestId('ficha-cliente')).toBeNull();
    const pregunta = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    expect(await atras()).toBe(true);
    expect(pregunta).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('formulario-cliente')).toBeTruthy();
    pregunta.mockRestore();
  });

  it('(e) «Editar» y «atrás» hace lo mismo que Cancelar', async () => {
    await empezar();
    await abrirFicha();
    await tocar('ficha-cliente-editar');
    expect(await atras()).toBe(true);
    expect(screen.queryByTestId('formulario-cliente')).toBeNull();
    expect(screen.queryByTestId('ficha-cliente')).toBeNull();
    expect(screen.getByTestId('cliente-12')).toBeTruthy();
    expect(await atras()).toBe(false);
  });
});
