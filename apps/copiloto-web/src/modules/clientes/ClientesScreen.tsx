import { useCallback, useEffect, useRef, useState } from 'react';

import { listarClientes, obtenerCliente, sufijoArchivado, type Cliente, type DatosCliente, type DuplicadoCliente } from '@copiloto/core';

import { Button, Skeleton, Surface } from '../../design-system';
import { CargarMas } from '../paginas/CargarMas';
import { usePaginas } from '../paginas/usePaginas';
import { DockDictadoFuncion, useDictadoFuncion } from '../voz';
import { FichaCliente } from './FichaCliente';
import { FormularioCliente } from './FormularioCliente';
import { TarjetaCliente } from './TarjetaCliente';
import './clientes.css';

const SKELETON_ROWS = 3;
/** Lo que tarda en dispararse la búsqueda desde la última tecla — mismo valor que mobile. */
const ESPERA_BUSQUEDA_MS = 350;

type EstadoLista = 'cargando' | 'ok' | 'error' | 'no_disponible';

/**
 * `ClientesScreen` — M-WEB módulo 2: port de `apps/mobile/src/modules/clientes/PantallaClientes.tsx`
 * a `copiloto-web`. MISMA lógica: la búsqueda la hace el backend (con debounce), el alta a mano no
 * espera a la voz, la cartera vacía OFRECE el alta. Lo que NO se porta 1:1: `RefreshControl`
 * (gesto táctil) → botón "Actualizar" explícito, mismo criterio que `GastosScreen`.
 *
 * Repintado Tarea 3 (anatomía de función, CLAUDE.md §5), calcado de `#clientes` en
 * `Prototipo frontend/odobi-ui/prototipo/index.html`: stack (nombre + "Tu cartera", label FIJO —
 * esta función no tiene mes) + bloque negro (`Surface variant="bloque"`, la cifra accionable es
 * el TAMAÑO de la cartera, no plata) + rótulo "Con movimiento" con pill de alta "Nuevo cliente".
 */
export interface ClientesScreenProps {
  /** D14 — id de un cliente a abrir apenas monta (fila de Actividad, botón "Ver cliente" de
   * `TarjetaClientePropuesto`). El shell lo resetea a `null` en cada cambio de tab (ver
   * `AppShell`/`DesktopShell`), así que un remount posterior sin id nuevo no reabre la ficha vieja. */
  clienteIdInicial?: number;
  /** Lleva al chat principal: el dock del pie (SM-P7) deja el texto como pendiente y cambia de tab. */
  onAbrirChat?: () => void;
}

export function ClientesScreen({ clienteIdInicial }: ClientesScreenProps = {}) {
  const [estado, setEstado] = useState<EstadoLista>('cargando');
  const [clientes, setClientes] = useState<Cliente[]>([]);
  const [total, setTotal] = useState(0);
  const [busqueda, setBusqueda] = useState('');
  const [busquedaAplicada, setBusquedaAplicada] = useState('');
  const [verArchivados, setVerArchivados] = useState(false);
  /** A qué búsqueda y vista corresponde la última respuesta, buena o mala. */
  const [respondida, setRespondida] = useState<string | null>(null);
  /** Desde la primera respuesta buena la pantalla queda montada: cambiar lo de abajo no cierra el teclado. */
  const [huboRespuesta, setHuboRespuesta] = useState(false);
  const consulta = JSON.stringify([busquedaAplicada, verArchivados]);
  const [actualizando, setActualizando] = useState(false);
  const [ficha, setFicha] = useState<Cliente | null>(null);
  const [formulario, setFormulario] = useState<{ edita: Cliente | null; iniciales?: DatosCliente; clave?: number } | null>(null);
  // SM-P19 mitad A: lo dictado/escrito en el dock se prellena ACÁ, sin chat. `DatosCliente` ya es la
  // forma de `iniciales` del formulario; `clave` lo remonta para tomar un dictado nuevo.
  const dictado = useDictadoFuncion('cliente');
  const propuestaDictada = dictado.propuesta;
  const limpiarDictado = dictado.limpiar;
  useEffect(() => {
    if (propuestaDictada == null) return;
    setFicha(null);
    setFormulario((f) => ({ edita: null, iniciales: propuestaDictada, clave: (f?.clave ?? 0) + 1 }));
    limpiarDictado();
  }, [propuestaDictada, limpiarDictado]);
  const [avisoDuplicado, setAvisoDuplicado] = useState<DuplicadoCliente | null>(null);
  /**
   * "En tu cartera: N clientes" tiene que ser el tamaño de TODA la cartera, no el de una búsqueda
   * filtrada — se actualiza sólo con una respuesta SIN `q` (dentro de `cargar`) y mientras el
   * usuario busca queda congelado en el último valor real conocido. Recalcularlo sobre el
   * subconjunto filtrado mostraría una cifra que baja con cada letra tipeada, que no es lo que
   * dice ser.
   *
   * `agregadosEsteMes` viene del backend (BL-J6): los derivados del mes de TODA la cartera, no de la
   * página cargada — no subcuenta con cartera paginada. `null` = el backend no lo manda: sin chip.
   */
  const [carteraBase, setCarteraBase] = useState<{ total: number; agregadosEsteMes: number | null } | null>(null);
  // Ver el comentario equivalente en GastosScreen: `vivo.current = true` va DENTRO del setup del
  // efecto (no sólo en `useRef(true)`) por StrictMode.
  const vivo = useRef(true);
  useEffect(() => {
    vivo.current = true;
    return () => { vivo.current = false; };
  }, []);

  useEffect(() => {
    const t = setTimeout(() => setBusquedaAplicada(busqueda), ESPERA_BUSQUEDA_MS);
    return () => clearTimeout(t);
  }, [busqueda]);

  // La primera página y las siguientes piden lo mismo.
  const filtro = {
    ...(busquedaAplicada !== '' ? { q: busquedaAplicada } : {}),
    ...(verArchivados ? { archivados: true } : {}),
  };
  const { cortar, empezar, cargarMas, hayMas, cargando, error } = usePaginas<Cliente>({
    pedir: async (cursor) => {
      const res = await listarClientes({ ...filtro, cursor });
      return res.status === 'ok' ? { status: 'ok', filas: res.clientes, cursor: res.cursor } : res;
    },
    alSumar: (filas) => setClientes((prev) => [...prev, ...filas]),
    alCursorRoto: () => void cargar(true),
  });

  const cargar = useCallback(
    (silencioso = false): Promise<void> => {
      const vigente = cortar();
      if (!silencioso) setEstado('cargando');
      const qActual = busquedaAplicada;
      return listarClientes({
        ...(qActual !== '' ? { q: qActual } : {}),
        ...(verArchivados ? { archivados: true } : {}),
      })
        .then((res) => {
          if (!vivo.current || !vigente()) return;
          setRespondida(consulta);
          if (res.status === 'no_disponible') {
            setEstado('no_disponible');
            setClientes([]);
            return;
          }
          setClientes(res.clientes);
          setTotal(res.total);
          empezar(res.cursor);
          setEstado('ok');
          setHuboRespuesta(true);
          if (qActual === '' && !verArchivados) {
            setCarteraBase({
              total: res.total,
              agregadosEsteMes: res.agregadosEsteMes,
            });
          }
        })
        .catch(() => {
          if (!vivo.current || !vigente()) return;
          setRespondida(consulta);
          setEstado('error');
        });
    },
    [busquedaAplicada, verArchivados, consulta, cortar, empezar],
  );

  /** El último `cargar`: la ficha avisa un cambio cuando la vista ya puede ser otra. */
  const cargarRef = useRef(cargar);

  useEffect(() => {
    cargarRef.current = cargar;
    void cargar();
  }, [cargar]);

  async function actualizar() {
    setActualizando(true);
    await cargar(true);
    if (vivo.current) setActualizando(false);
  }

  function cambiarVista() {
    setAvisoDuplicado(null);
    setEstado('cargando');
    setVerArchivados((v) => !v);
  }

  function alGuardar(cliente: Cliente) {
    setFormulario(null);
    setAvisoDuplicado(null);
    void cargar(true);
    setFicha(cliente);
  }

  function abrirFormularioEnBlanco() {
    setAvisoDuplicado(null);
    setFormulario({ edita: null });
  }

  function alDuplicado(duplicado: DuplicadoCliente) {
    setFormulario(null);
    setAvisoDuplicado(duplicado);
  }

  function textoDuplicado(d: DuplicadoCliente): string {
    const quien = d.dueno?.nombre;
    const archivado = sufijoArchivado(d.dueno);
    if (d.por === 'nombre') {
      return quien != null && quien !== ''
        ? `Ya tenés un cliente con ese nombre: ${quien}${archivado}.`
        : 'Ya tenés un cliente con ese nombre.';
    }
    if (d.por === 'documento') {
      return quien != null && quien !== ''
        ? `Ese documento ya es de ${quien}${archivado}.`
        : 'Ese documento ya es de un cliente que tenés en la cartera.';
    }
    return quien != null && quien !== ''
      ? `Ese cliente ya está en tu cartera: ${quien}${archivado}.`
      : 'Ese cliente ya está en tu cartera.';
  }

  const abrirDueno = useCallback(async (id: number) => {
    // El aviso se saca recién con respuesta: sin red queda ahí, con su botón para volver a tocar.
    let res;
    try {
      res = await obtenerCliente(id);
    } catch {
      return;
    }
    setAvisoDuplicado(null);
    if (res.status === 'ok' && vivo.current) setFicha(res.ficha.cliente);
  }, []);

  // D14 — abre la ficha de `clienteIdInicial` apenas monta (fila de Actividad, "Ver cliente" del
  // chat). El componente se REMONTA en cada entrada al tab Clientes (ver los shells: `activeTab
  // === 'clientes' && <ClientesScreen .../>`), así que este efecto sólo corre una vez por entrada
  // — no hace falta "consumir" el prop para evitar reaperturas espurias.
  useEffect(() => {
    if (clienteIdInicial != null) void abrirDueno(clienteIdInicial);
  }, [clienteIdInicial, abrirDueno]);

  const hayClientes = clientes.length > 0;
  const buscando = busquedaAplicada !== '';
  // Se calcula al pintar: ningún dibujo muestra la lista vieja bajo la búsqueda nueva.
  const cargandoLista = estado === 'cargando' || respondida !== consulta;
  const listaVisible = !cargandoLista && estado === 'ok';
  // Lo que ocupa el lugar de la lista; antes de la primera respuesta buena, la pantalla entera.
  const avisoLista = cargandoLista ? (
    <div className="clientes-screen__loading" data-testid="clientes-cargando">
      {Array.from({ length: SKELETON_ROWS }).map((_, i) => (
        <Skeleton key={i} height={56} radius={16} />
      ))}
    </div>
  ) : estado === 'error' ? (
    <div className="clientes-screen__empty" data-testid="clientes-error">
      <p>No pudimos cargar tu cartera.</p>
      <Button variant="cancel" onClick={() => void cargar()}>
        Reintentar
      </Button>
    </div>
  ) : estado === 'no_disponible' ? (
    <p className="clientes-screen__empty" data-testid="clientes-no-disponible">
      Tus clientes todavía no están disponibles en tu copiloto.
    </p>
  ) : null;

  return (
    <div className="clientes-screen" data-testid="pantalla-clientes">
      {/* El detalle va afuera de lo que se desplaza: se abre donde la persona está mirando. */}
      <div className="clientes-screen__scroll dock-host">
        <header className="clientes-screen__stack">
          <span className="clientes-screen__nombre-fila">
            <span className="clientes-screen__nombre">Clientes</span>
            {huboRespuesta && (
              <Button
                variant="ghost"
                onClick={() => void actualizar()}
                disabled={actualizando}
                data-testid="clientes-actualizar"
                className="clientes-screen__actualizar"
              >
                {actualizando ? 'Actualizando…' : 'Actualizar'}
              </Button>
            )}
          </span>
          {/* "Tu cartera" es un label FIJO (mockup: `.atras .per`), no un período — a diferencia de
              gastos/ingresos esta función no tiene mes: es el tamaño total de la cartera. */}
          <span className="clientes-screen__periodo">Tu cartera</span>
        </header>

        {!huboRespuesta && avisoLista}

        {huboRespuesta && (
          <div className="clientes-screen__body">
            {formulario != null ? (
              <FormularioCliente
                key={formulario.clave ?? 0}
                edita={formulario.edita}
                iniciales={formulario.iniciales ?? null}
                onGuardado={alGuardar}
                onDuplicado={alDuplicado}
                onAbrirCliente={(c) => { setFormulario(null); setFicha(c); }}
                onCancelar={() => setFormulario(null)}
              />
            ) : (
              <>
                {/* Bloque negro (CLAUDE.md §5): acá la cifra NO es plata, es el TAMAÑO de la
                    cartera (mockup: `.cli-n`) — "En tu cartera" + N clientes + cuántos se agregaron
                    solos este mes (detectados al facturar/presupuestar, sin alta manual). Ver el
                    comentario de `carteraBase` sobre por qué esto se congela mientras se busca. */}
                {!verArchivados && (
                  <Surface variant="bloque" className="clientes-resumen" data-testid="clientes-resumen">
                    <p className="clientes-resumen__label">En tu cartera</p>
                    <p className="clientes-resumen__cifra" data-testid="clientes-resumen-cifra">
                      {carteraBase?.total ?? total}
                      <span className="clientes-resumen__unidad">
                        {(carteraBase?.total ?? total) === 1 ? 'cliente' : 'clientes'}
                      </span>
                    </p>
                    {carteraBase?.agregadosEsteMes != null && (
                      <span className="clientes-resumen__chip" data-testid="clientes-resumen-chip">
                        {carteraBase.agregadosEsteMes === 1
                          ? '1 se agregó solo este mes'
                          : `${carteraBase.agregadosEsteMes} se agregaron solos este mes`}
                      </span>
                    )}
                  </Surface>
                )}

                {avisoDuplicado != null && (
                  <div className="clientes-screen__duplicado" data-testid="clientes-duplicado">
                    <p>{textoDuplicado(avisoDuplicado)}</p>
                    {avisoDuplicado.dueno != null && (
                      <Button
                        variant="cancel"
                        onClick={() => void abrirDueno((avisoDuplicado.dueno as Cliente).id)}
                        data-testid="clientes-duplicado-abrir"
                      >
                        Abrir ese cliente
                      </Button>
                    )}
                  </div>
                )}

                <div className="clientes-screen__buscar-fila" data-testid="clientes-archivados-fila">
                  <label className="clientes-screen__buscar">
                    <span>Buscar</span>
                    <input
                      data-testid="clientes-buscar"
                      type="text"
                      value={busqueda}
                      onChange={(e) => setBusqueda(e.target.value)}
                      placeholder="Nombre del cliente"
                      autoCapitalize="none"
                    />
                  </label>
                  <Button variant="ghost" onClick={cambiarVista} data-testid="clientes-ver-archivados">
                    {verArchivados ? 'Ver tu cartera' : 'Ver archivados'}
                  </Button>
                </div>

                {/* Rótulo de sección + alta, en la misma fila (CLAUDE.md §5): el pill NUNCA es un
                    FAB — compite con el dock. "Con movimiento" y "Nuevo cliente" son el rótulo y el
                    verbo textuales del mockup (`.fila-lbl`/`.nuevo`), no genéricos inventados.
                    El campo y el mic viven en el dock del pie (`DockFuncion`, SM-P7). */}
                <div className="clientes-screen__fila-lbl">
                  <span className="clientes-screen__lista-lbl">{verArchivados ? 'Archivados' : 'Con movimiento'}</span>
                  <div className="clientes-screen__fila-lbl-acciones">
                    {!verArchivados && (
                      <button
                        type="button"
                        className="clientes-screen__pill-nuevo"
                        onClick={abrirFormularioEnBlanco}
                        data-testid="clientes-nuevo"
                      >
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                          <path d="M12 5v14M5 12h14" />
                        </svg>
                        Nuevo cliente
                      </button>
                    )}
                  </div>
                </div>

                {/* Cargando y los avisos van en el lugar de la lista: el campo de arriba no se desmonta. */}
                {avisoLista}

                {listaVisible && (
                  <>
                    {!hayClientes && (
                      <p className="clientes-screen__empty" data-testid="clientes-vacio">
                        {buscando
                          ? 'No encontramos ningún cliente con ese nombre.'
                          : verArchivados
                          ? 'No tenés clientes archivados.'
                          : 'Tu cartera se va a armar sola con lo que factures y presupuestes — y mientras tanto podés cargar el primero a mano.'}
                      </p>
                    )}

                    <div className="clientes-screen__lista">
                      {clientes.map((c) => (
                        <TarjetaCliente key={c.id} cliente={c} onSelect={setFicha} />
                      ))}
                    </div>

                    <CargarMas
                      hayMas={hayMas}
                      cargando={cargando}
                      error={error}
                      onCargarMas={() => void cargarMas()}
                      data-testid="clientes-cargar-mas"
                    />

                    {hayClientes && total > clientes.length && (
                      <p className="clientes-screen__total" data-testid="clientes-total">
                        Mostrando {clientes.length} de {total} clientes.
                      </p>
                    )}
                  </>
                )}
              </>
            )}
          </div>
        )}

        <DockDictadoFuncion dictado={dictado} placeholder="Contale un cliente al copiloto…" />
      </div>

      {ficha != null && (
        <FichaCliente
          cliente={ficha}
          onCerrar={() => setFicha(null)}
          onCambio={() => void cargarRef.current(true)}
          onEditar={(c) => { setFicha(null); setFormulario({ edita: c }); }}
        />
      )}
    </div>
  );
}
