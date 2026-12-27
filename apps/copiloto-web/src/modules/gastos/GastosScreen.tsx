import { useCallback, useEffect, useRef, useState } from 'react';

import {
  formatearFechaCorta,
  listarGastos,
  obtenerGasto,
  obtenerResumenGastos,
  type CambiosGasto,
  type Gasto,
  type ResumenGastos,
} from '@copiloto/core';

import { Button, Skeleton } from '../../design-system';
import { CargarMas } from '../paginas/CargarMas';
import { usePaginas } from '../paginas/usePaginas';
import { DockDictadoFuncion, inicialesDeGasto, useDictadoFuncion } from '../voz';
import { DetalleGasto } from './DetalleGasto';
import { FormularioGasto, type ValoresInicialesGasto } from './FormularioGasto';
import { FotoFuncion } from './FotoFuncion';
import { ResumenMes } from './ResumenMes';
import { TarjetaGasto } from './TarjetaGasto';
import './gastos.css';

const SKELETON_ROWS = 3;

type EstadoLista = 'cargando' | 'ok' | 'error' | 'no_disponible';
type Vista = 'listado' | 'formulario';

export interface GastosScreenProps {
  /** ACTID — id que llegó desde una fila de Actividad/Escritorio: abre su detalle al montar.
   * Mismo criterio que `clienteIdInicial` de `ClientesScreen`: el shell lo resetea a `null` en
   * cada cambio de tab, así que un remount sin id nuevo no reabre el detalle viejo. */
  gastoIdInicial?: number;
  /** Lleva al chat principal. Ya NO lo usa el dictado (SM-P19 mitad A: se prellena acá, sin chat);
   * queda para la mitad B («al guardar, la actividad aparece en el chat»). */
  onAbrirChat?: () => void;
}

/**
 * `GastosScreen` — M-WEB spike 1 (`contrato_planificacion-a-frontend_MWEB-spike-gastos-portado-a-web.md`):
 * port de `apps/mobile/src/modules/gastos/PantallaGastos.tsx` a `copiloto-web`. Misma lógica de carga
 * (listado + resumen en paralelo, resumen no bloquea la lista si falla), mismo store compartido
 * (`@copiloto/core`, sin cambios). Lo que NO se porta 1:1: `RefreshControl` (gesto táctil de "tirar
 * para refrescar") no existe en web — se reemplaza por un botón "Actualizar" explícito.
 */
export function GastosScreen({ gastoIdInicial }: GastosScreenProps = {}) {
  const [estado, setEstado] = useState<EstadoLista>('cargando');
  const [gastos, setGastos] = useState<Gasto[]>([]);
  const [total, setTotal] = useState(0);
  const [resumen, setResumen] = useState<ResumenGastos | null>(null);
  const [vista, setVista] = useState<Vista>('listado');
  const [actualizando, setActualizando] = useState(false);
  const [detalle, setDetalle] = useState<Gasto | null>(null);
  // Valores con los que abre el alta: lectura de foto (`alLeerFoto`) o dictado del dock (`dictado`).
  // `undefined` = en blanco.
  const [inicialesDictado, setInicialesDictado] = useState<ValoresInicialesGasto | undefined>(undefined);
  // SM-P19 mitad A: lo dictado/escrito en el dock se prellena ACÁ (no viaja al chat ni lo necesita).
  // `claveAlta` remonta el formulario para que tome las `iniciales` de un dictado nuevo.
  const dictado = useDictadoFuncion('gasto');
  const [claveAlta, setClaveAlta] = useState(0);
  // Gasto que se está corrigiendo. Sólo manda con el formulario a la vista (`correccion`).
  const [corrigiendo, setCorrigiendo] = useState<Gasto | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const [totalesViejos, setTotalesViejos] = useState(false);
  // Campos de las correcciones que salieron, por gasto (ver `FormularioGasto.enDuda`).
  const [enDuda] = useState(() => new Map<number, Set<keyof CambiosGasto>>());
  // BL-J7 3er ítem del DoD: `origen` viaja con la card que abrió el formulario — 'foto' sólo cuando
  // `/gastos/leer-foto` devolvió 200, nunca por defecto (ver `FormularioGasto.__origen` que lo pinta).
  const [origenAlta, setOrigenAlta] = useState<'manual' | 'foto'>('manual');
  const [errorFoto, setErrorFoto] = useState<string | null>(null);
  // `vivo.current = true` va DENTRO del setup del efecto, no sólo en `useRef(true)` -- en
  // StrictMode (dev) React invoca cada efecto setup→cleanup→setup de nuevo al montar; sin repetir
  // la asignación acá, el cleanup del primer paso deja `vivo.current` en `false` para siempre y
  // NINGÚN `cargar()` posterior puede actualizar estado (encontrado en este spike: la pantalla
  // quedaba en 'cargando' eterno en dev -- el fetch resolvía bien, pero el guard cortaba el
  // `setEstado` porque `vivo` nunca volvía a `true`). No se manifiesta en producción -- sin
  // StrictMode los efectos no se re-invocan -- pero el patrón original (sólo `useRef(true)` +
  // cleanup-only effect) es frágil ante exactamente lo que StrictMode existe para cazar.
  const vivo = useRef(true);
  useEffect(() => {
    vivo.current = true;
    return () => { vivo.current = false; };
  }, []);

  const { cortar, empezar, cargarMas, hayMas, cargando, error } = usePaginas<Gasto>({
    pedir: async (cursor) => {
      const res = await listarGastos({ cursor });
      return res.status === 'ok' ? { status: 'ok', filas: res.gastos, cursor: res.cursor } : res;
    },
    alSumar: (filas) => setGastos((prev) => [...prev, ...filas]),
    alCursorRoto: () => void cargar(true),
  });

  // `conservar` = relectura después de corregir o borrar: si falla, la lista queda como está (con el
  // cambio aplicado) y el resumen, que ya se sabe viejo, se oculta.
  const cargar = useCallback((silencioso = false, { conservar = false } = {}): Promise<void> => {
    if (!silencioso) setEstado('cargando');
    // La respuesta de una carga anterior se descarta, y la página que esté en vuelo también.
    const vigente = cortar();
    const fallaRelectura = () => {
      setResumen(null);
      setTotalesViejos(true);
      // Sin lista previa no hay qué conservar, y la primera carga ya quedó descartada.
      setEstado((e) => (e === 'cargando' ? 'error' : e));
    };
    // El resumen que falla no voltea la lista: es un total menos, como con `no_disponible`.
    const resumenPedido = obtenerResumenGastos().catch(() => ({ status: 'no_disponible' as const }));
    return Promise.all([listarGastos(), resumenPedido])
      .then(([lista, res]) => {
        if (!vigente()) return;
        if (conservar && (lista.status !== 'ok' || res.status !== 'ok')) {
          fallaRelectura();
          return;
        }
        if (lista.status === 'no_disponible') {
          setEstado('no_disponible');
          setGastos([]);
          setResumen(null);
          return;
        }
        setGastos(lista.gastos);
        setTotal(lista.total);
        empezar(lista.cursor);
        setResumen(res.status === 'ok' ? res.resumen : null);
        if (res.status === 'ok') setTotalesViejos(false);
        setEstado('ok');
      })
      .catch(() => {
        if (!vigente()) return;
        if (conservar) fallaRelectura();
        else setEstado('error');
      });
  }, [cortar, empezar]);

  useEffect(() => {
    void cargar();
  }, [cargar]);

  // Llegó la propuesta del dictado: se abre el alta prellenada y se descarta (ya es borrador del form).
  const propuestaDictada = dictado.propuesta;
  const limpiarDictado = dictado.limpiar;
  useEffect(() => {
    if (propuestaDictada == null) return;
    setInicialesDictado(inicialesDeGasto(propuestaDictada));
    setOrigenAlta('manual');
    setErrorFoto(null);
    setCorrigiendo(null);
    setAviso(null);
    setClaveAlta((n) => n + 1);
    setVista('formulario');
    limpiarDictado();
  }, [propuestaDictada, limpiarDictado]);

  /**
   * ACTID — abrir directo un gasto que llegó por la lista de Actividad/Escritorio. Se busca por
   * id, no se confía en el listado (puede estar viejo o el id puede no estar en la página
   * cargada): si no se encuentra, no se abre nada y la pantalla queda en su listado — mismo
   * criterio que `PantallaGastos` en mobile.
   */
  useEffect(() => {
    if (gastoIdInicial == null) return;
    let cancelado = false;
    void obtenerGasto(gastoIdInicial).then((res) => {
      if (cancelado || !vivo.current) return;
      if (res.status === 'ok') {
        setAviso(null);
        setDetalle(res.gasto);
      }
    }).catch(() => undefined);
    return () => { cancelado = true; };
  }, [gastoIdInicial]);

  async function actualizar() {
    setActualizando(true);
    await cargar(true);
    if (vivo.current) setActualizando(false);
  }

  // `abierto` falso = contestó un formulario ya cerrado: se actualizan los datos y nada más. No pasa
  // por `cargar(true)`: si la relectura falla, la lista queda.
  function alCrear(_gasto: Gasto, abierto: boolean) {
    if (!abierto) {
      releer();
      return;
    }
    setVista('listado');
    setInicialesDictado(undefined);
    setOrigenAlta('manual');
    setErrorFoto(null);
    void cargar(true);
  }

  const releer = () => void cargar(true, { conservar: true });

  /**
   * Algo se guardó (o pudo guardarse) sin formulario abierto. El gasto de esa respuesta no se usa —puede
   * ser más viejo que otra corrección ya contestada—: se relee, el detalle incluido si es de ese gasto.
   */
  function alTardio(id: number) {
    setDetalle((d) => (d?.id === id ? { ...d } : d));
    releer();
  }

  function abrirDetalle(gasto: Gasto) {
    setAviso(null);
    setDetalle(gasto);
  }

  function abrirCorreccion(gasto: Gasto) {
    setDetalle(null);
    setAviso(null);
    setInicialesDictado(undefined);
    setOrigenAlta('manual');
    setErrorFoto(null);
    setCorrigiendo(gasto);
    setVista('formulario');
  }

  function alCorregido(gasto: Gasto, abierto: boolean) {
    if (!abierto) {
      alTardio(gasto.id);
      return;
    }
    setGastos((lista) => lista.map((g) => (g.id === gasto.id ? gasto : g)));
    setCorrigiendo(null);
    setVista('listado');
    abrirDetalle(gasto);
    releer();
  }

  function alBorrado(id: number) {
    setGastos((lista) => lista.filter((g) => g.id !== id));
    setTotal((t) => Math.max(0, t - 1));
    // Sólo se cierra el detalle de ese gasto: la respuesta puede llegar con otro abierto.
    setDetalle((d) => (d?.id === id ? null : d));
    releer();
  }

  function alNoEncontrado(id: number, abierto: boolean) {
    if (!abierto) {
      alTardio(id);
      return;
    }
    setCorrigiendo(null);
    setVista('listado');
    alBorrado(id);
    setAviso('Ese gasto ya no existe.');
  }

  function abrirFormularioEnBlanco() {
    setCorrigiendo(null);
    setAviso(null);
    setInicialesDictado(undefined);
    setOrigenAlta('manual');
    setErrorFoto(null);
    setVista('formulario');
  }

  // BL-J7 3er ítem del DoD: 200 → abre el alta con la propuesta del OCR, `origen: 'foto'`.
  function alLeerFoto(iniciales: ValoresInicialesGasto) {
    setErrorFoto(null);
    setCorrigiendo(null);
    setAviso(null);
    setInicialesDictado(iniciales);
    setOrigenAlta('foto');
    setVista('formulario');
  }

  // Cualquier error (413/415/422/502/503/401) NUNCA bloquea la carga manual (contrato §3): se
  // muestra el aviso y el alta se abre igual, en blanco, para que el emprendedor tipee a mano.
  function alErrorFoto(mensaje: string) {
    setErrorFoto(mensaje);
    setCorrigiendo(null);
    setAviso(null);
    setInicialesDictado(undefined);
    setOrigenAlta('manual');
    setVista('formulario');
  }

  const hayGastos = gastos.length > 0;
  const correccion = vista === 'formulario' ? corrigiendo : null;
  // El formulario se muestra aunque la lista esté cargando o en error: una relectura que falla no
  // puede sacar de la pantalla un formulario con datos.
  const estadoVisible: EstadoLista = vista === 'formulario' ? 'ok' : estado;

  return (
    <div className="gastos-screen" data-testid="pantalla-gastos">
      {/* El detalle va afuera de lo que se desplaza: se abre donde la persona está mirando. */}
      <div className="gastos-screen__scroll dock-host">
        {/* Anatomía de función (Tarea 3, CLAUDE.md §5, 19/08): stack con nombre + período — el
            nombre migra del header a esta card blanca, igual que en el mockup fuente. Web conserva
            su propio chrome (Rail/TabBar) en vez del "Volver ‹" mobile — el contrato dice explícito
            "no se toca el modelo de capas", así que acá no hay retroceso apilado. `--r-xl` porque es
            la MISMA card que el bloque negro de abajo (mismo ancho, mismo radio — mockup: `.fn-stack
            .atras`). */}
        <header className="gastos-screen__stack">
          <span className="gastos-screen__nombre-fila">
            <span className="gastos-screen__nombre">Gastos</span>
            {estado === 'ok' && (
              <Button
                variant="ghost"
                onClick={() => void actualizar()}
                disabled={actualizando}
                data-testid="gastos-actualizar"
                className="gastos-screen__actualizar"
              >
                {actualizando ? 'Actualizando…' : 'Actualizar'}
              </Button>
            )}
          </span>
          {/* H-A4-6: `resumen.periodo` llega "YYYY-MM" (sin día) del backend — ISO crudo si se pinta
              tal cual. `formatearFechaCorta` ya resuelve un período sin día como su día 1. */}
          {resumen != null && <span className="gastos-screen__periodo">{formatearFechaCorta(resumen.periodo)}</span>}
        </header>

        {aviso != null && (
          <p className="gastos-screen__aviso" data-testid="gastos-aviso" role="status">
            {aviso}
          </p>
        )}

        {estadoVisible === 'cargando' && (
          <div className="gastos-screen__loading" data-testid="gastos-cargando">
            {Array.from({ length: SKELETON_ROWS }).map((_, i) => (
              <Skeleton key={i} height={64} radius={16} />
            ))}
          </div>
        )}

        {estadoVisible === 'error' && (
          <div className="gastos-screen__empty" data-testid="gastos-error">
            <p>No pudimos cargar tus gastos.</p>
            <Button variant="cancel" onClick={() => void cargar()}>
              Reintentar
            </Button>
          </div>
        )}

        {estadoVisible === 'no_disponible' && (
          <p className="gastos-screen__empty" data-testid="gastos-no-disponible">
            Los gastos todavía no están disponibles en tu copiloto.
          </p>
        )}

        {estadoVisible === 'ok' && (
          <div className="gastos-screen__body">
            {/* BL-J7 3er ítem del DoD: un error de lectura de foto se muestra ACÁ, fuera del ternario
                de abajo — `alErrorFoto` ya abrió el formulario en blanco (contrato §3: nunca bloquea
                la carga manual), así que el aviso tiene que sobrevivir al cambio de vista o desaparece
                justo cuando el emprendedor lo necesita leer. */}
            {errorFoto != null && (
              <p className="gastos-screen__mic-error" data-testid="gastos-foto-error" role="alert">
                {errorFoto}
              </p>
            )}

            {vista === 'formulario' ? (
              <FormularioGasto
                key={correccion != null ? `corrige-${correccion.id}` : claveAlta}
                origen={correccion?.origen ?? origenAlta}
                iniciales={inicialesDictado}
                corrige={correccion ?? undefined}
                onCreado={correccion != null ? alCorregido : alCrear}
                onNoEncontrado={correccion != null ? (abierto) => alNoEncontrado(correccion.id, abierto) : undefined}
                onReleer={correccion != null ? () => alTardio(correccion.id) : releer}
                enDuda={enDuda}
                onCancelar={() => {
                  setVista('listado');
                  setInicialesDictado(undefined);
                  setOrigenAlta('manual');
                  setErrorFoto(null);
                  // Cancelar una corrección vuelve al detalle.
                  if (correccion != null) abrirDetalle(correccion);
                }}
              />
            ) : (
              <>
                {resumen != null && <ResumenMes resumen={resumen} />}

                {totalesViejos && (
                  <div className="gastos-screen__totales-error" data-testid="gastos-totales-error" role="alert">
                    <p>No pudimos actualizar los totales.</p>
                    <Button variant="cancel" onClick={releer} data-testid="gastos-totales-reintentar">
                      Reintentar
                    </Button>
                  </div>
                )}

                {/* Rótulo de sección + alta, en la misma fila (CLAUDE.md §5): el pill NUNCA es un FAB
                    — compite con el mic, que es el gesto que el producto quiere enseñar. "Nuevo
                    gasto" es el verbo textual del repo, no "Agregar"/"Cargar". BL-J7/K-10: el mic vive
                    acá, junto al pill — dictar abre el formulario con `descripcion` prellenada (K-10,
                    `/transcribir`, sin sesión de chat), nunca envía nada solo. */}
                <div className="gastos-screen__fila-lbl">
                  <span className="gastos-screen__lista-lbl">Últimos</span>
                  <div className="gastos-screen__fila-lbl-acciones">
                    <FotoFuncion onLectura={alLeerFoto} onError={alErrorFoto} />
                    <button
                      type="button"
                      className="gastos-screen__pill-nuevo"
                      onClick={abrirFormularioEnBlanco}
                      data-testid="gastos-nuevo"
                    >
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                        <path d="M12 5v14M5 12h14" />
                      </svg>
                      Nuevo gasto
                    </button>
                  </div>
                </div>

                {!hayGastos && (
                  <p className="gastos-screen__empty" data-testid="gastos-vacio">
                    Todavía no anotaste ningún gasto.
                  </p>
                )}

                <div className="gastos-screen__lista">
                  {gastos.map((g) => (
                    <TarjetaGasto key={g.id} gasto={g} onSelect={abrirDetalle} />
                  ))}
                </div>

                <CargarMas
                  hayMas={hayMas}
                  cargando={cargando}
                  error={error}
                  onCargarMas={() => void cargarMas()}
                  data-testid="gastos-cargar-mas"
                />

                {hayGastos && total > gastos.length && (
                  <p className="gastos-screen__total" data-testid="gastos-total">
                    Mostrando {gastos.length} de {total} gastos.
                  </p>
                )}
              </>
            )}
          </div>
        )}

        <DockDictadoFuncion dictado={dictado} placeholder="Contale un gasto al copiloto…" />
      </div>

      {detalle != null && (
        <DetalleGasto
          key={detalle.id}
          gasto={detalle}
          onCerrar={() => setDetalle(null)}
          onCorregir={abrirCorreccion}
          onBorrado={alBorrado}
          onReleer={() => alTardio(detalle.id)}
        />
      )}
    </div>
  );
}
