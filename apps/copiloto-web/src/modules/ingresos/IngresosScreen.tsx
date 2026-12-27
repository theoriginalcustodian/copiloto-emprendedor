import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError, borrarIngreso, esResultadoIncierto, formatearFechaCorta, listarIngresos, obtenerResumenIngresos, type Ingreso, type ResumenIngresos as ResumenIngresosDato } from '@copiloto/core';

import { Button, Skeleton } from '../../design-system';
import { CargarMas } from '../paginas/CargarMas';
import { usePaginas } from '../paginas/usePaginas';
import { DockDictadoFuncion, inicialesDeIngreso, useDictadoFuncion, type PropuestaDe } from '../voz';
import type { ValoresInicialesIngreso } from './FormularioIngreso';
import { FormularioIngreso } from './FormularioIngreso';
import { ResumenIngresos } from './ResumenIngresos';
import { TarjetaIngreso } from './TarjetaIngreso';
import './ingresos.css';

const SKELETON_ROWS = 3;

type EstadoLista = 'cargando' | 'ok' | 'error' | 'no_disponible';
type Vista = 'listado' | 'formulario';

/**
 * `IngresosScreen` — port de `apps/mobile/src/modules/ingresos/PantallaIngresos.tsx` a `copiloto-web`,
 * mismo molde que `GastosScreen` (ver ese archivo para el porqué de `vivo.current = true` DENTRO del
 * setup del efecto — StrictMode). El total de la LISTA lo suma el BACKEND, nunca la UI: dos números
 * para la misma pregunta es exactamente lo que este módulo existe para evitar (ver
 * `PantallaIngresos.tsx`).
 *
 * Repintado a la "anatomía de función" de Tarea 3 (CLAUDE.md §5): stack nombre+período + "bloque
 * negro" (`ResumenIngresos`, vía `GET /ingresos/resumen` — PR#488, backend cerró el gap que este
 * módulo escaló al buzón el mismo día) + rótulo de sección "Últimos" con pill de alta "Anotar que
 * me pagaron" (verbo del repo, nunca "Nuevo ingreso") + lista. Mismo patrón de `Promise.all` que
 * `GastosScreen`: el resumen no bloquea la lista si falla, y viceversa.
 *
 * No se porta: `RefreshControl` (no existe en web, reemplazado por botón "Actualizar") ni
 * `BuscadorActividad` (pertenece al módulo `actividad`, todavía no portado a web — fuera de scope).
 */
export interface IngresosScreenProps {
  /** Lleva al chat principal: el dock del pie (SM-P7) deja el texto como pendiente y cambia de tab. */
  onAbrirChat?: () => void;
}

export function IngresosScreen(_props: IngresosScreenProps = {}) {
  const [estado, setEstado] = useState<EstadoLista>('cargando');
  const [ingresos, setIngresos] = useState<Ingreso[]>([]);
  const [resumen, setResumen] = useState<ResumenIngresosDato | null>(null);
  const [vista, setVista] = useState<Vista>('listado');
  const [actualizando, setActualizando] = useState(false);
  // E1.94: la pregunta, el aviso y el candado, por ingreso.
  const [confirmando, setConfirmando] = useState<number | null>(null);
  const [borrando, setBorrando] = useState(false);
  const [errorBorrar, setErrorBorrar] = useState<{ id: number; texto: string } | null>(null);
  // Corta el segundo clic del mismo turno, antes de que los botones lleguen a deshabilitarse.
  const candado = useRef(false);
  // SM-P19 mitad A: lo dictado/escrito en el dock se prellena ACÁ, sin chat. `claveAlta` remonta el form.
  const dictado = useDictadoFuncion('ingreso');
  const [inicialesDictado, setInicialesDictado] = useState<ValoresInicialesIngreso | undefined>(undefined);
  const [claveAlta, setClaveAlta] = useState(0);
  const propuestaDictada: PropuestaDe<'ingreso'> | null = dictado.propuesta;
  const limpiarDictado = dictado.limpiar;
  useEffect(() => {
    if (propuestaDictada == null) return;
    setInicialesDictado(inicialesDeIngreso(propuestaDictada));
    setClaveAlta((n) => n + 1);
    setVista('formulario');
    limpiarDictado();
  }, [propuestaDictada, limpiarDictado]);
  const vivo = useRef(true);
  useEffect(() => {
    vivo.current = true;
    return () => { vivo.current = false; };
  }, []);

  const { cortar, empezar, cargarMas, hayMas, cargando, error: errorPagina } = usePaginas<Ingreso>({
    pedir: async (cursor) => {
      const res = await listarIngresos({ cursor });
      return res.status === 'ok' ? { status: 'ok', filas: res.ingresos, cursor: res.cursor } : res;
    },
    alSumar: (filas) => setIngresos((prev) => [...prev, ...filas]),
    alCursorRoto: () => void cargar(true),
  });

  // `conservar`: si esta relectura falla, la lista que está a la vista se queda.
  const cargar = useCallback((silencioso = false, conservar = false): Promise<void> => {
    if (!silencioso) setEstado('cargando');
    const vigente = cortar();
    const resumenPedido = obtenerResumenIngresos().catch(() => ({ status: 'no_disponible' as const }));
    return Promise.all([listarIngresos(), resumenPedido])
      .then(([res, resResumen]) => {
        if (!vigente()) return;
        if (res.status === 'no_disponible') {
          if (conservar) return;
          setEstado('no_disponible');
          setIngresos([]);
          setResumen(null);
          return;
        }
        setIngresos(res.ingresos);
        empezar(res.cursor);
        setResumen(resResumen.status === 'ok' ? resResumen.resumen : null);
        setEstado('ok');
      })
      .catch(() => {
        if (vigente() && !conservar) setEstado('error');
      });
  }, [cortar, empezar]);

  useEffect(() => {
    void cargar();
  }, [cargar]);

  async function actualizar() {
    setActualizando(true);
    await cargar(true);
    if (vivo.current) setActualizando(false);
  }

  function alGuardar() {
    setVista('listado');
    setInicialesDictado(undefined);
    void cargar(true);
  }

  function abrirFormularioEnBlanco() {
    setInicialesDictado(undefined);
    setClaveAlta((n) => n + 1);
    setVista('formulario');
  }

  function preguntar(ingreso: Ingreso) {
    if (candado.current) return;
    setErrorBorrar(null);
    setConfirmando(ingreso.id);
  }

  function cancelarBorrado() {
    setErrorBorrar(null);
    setConfirmando(null);
  }

  async function borrar(ingreso: Ingreso) {
    if (candado.current) return;
    candado.current = true;
    setBorrando(true);
    setErrorBorrar(null);
    const avisar = (texto: string) => setErrorBorrar({ id: ingreso.id, texto });
    try {
      const res = await borrarIngreso(ingreso.id);
      if (!vivo.current) return;
      if (res.status === 'no_disponible') {
        avisar('Todavía no se puede borrar ingresos en tu copiloto.');
        return;
      }
      // `ok` y `no_encontrado`: en los dos casos el ingreso ya no está. Se relee en vez de sacar la
      // fila localmente: el TOTAL lo suma el backend (mismo criterio que el mobile).
      await cargar(true);
      if (vivo.current) setConfirmando(null);
    } catch (err) {
      if (!vivo.current) return;
      if (esResultadoIncierto(err)) {
        avisar('No pudimos confirmar si se borró. Probá de nuevo.');
        await cargar(true, true);
        return;
      }
      avisar((err instanceof ApiError && err.detail) || 'No pudimos borrarlo. Probá de nuevo.');
    } finally {
      candado.current = false;
      if (vivo.current) setBorrando(false);
    }
  }

  const hayIngresos = ingresos.length > 0;

  // El formulario se muestra aunque la lista esté cargando o en error: una relectura que falla no
  // puede sacar de la pantalla un formulario con datos.
  const estadoVisible: EstadoLista = vista === 'formulario' ? 'ok' : estado;

  // Si el ingreso del aviso ya no está tras releer, el aviso se muestra arriba de la lista.
  const errorSinFila = errorBorrar != null && !ingresos.some((i) => i.id === errorBorrar.id) ? errorBorrar : null;

  return (
    <div className="ingresos-screen dock-host" data-testid="pantalla-ingresos">
      {/* Anatomía de función (Tarea 3, CLAUDE.md §5): stack con nombre + período. Mismo criterio que
          `GastosScreen` — web no lleva "Volver ‹" (Rail/TabBar propios). El período no depende de
          `estado`: es el mes en curso, siempre disponible. */}
      <header className="ingresos-screen__stack">
        <span className="ingresos-screen__nombre-fila">
          <span className="ingresos-screen__nombre">Ingresos</span>
          {estado === 'ok' && (
            <Button
              variant="ghost"
              onClick={() => void actualizar()}
              disabled={actualizando}
              data-testid="ingresos-actualizar"
              className="ingresos-screen__actualizar"
            >
              {actualizando ? 'Actualizando…' : 'Actualizar'}
            </Button>
          )}
        </span>
        {/* H-A4-6: `resumen.periodo` llega "YYYY-MM" (sin día) del backend — ISO crudo si se pinta
            tal cual. `formatearFechaCorta` ya resuelve un período sin día como su día 1. */}
        {resumen != null && <span className="ingresos-screen__periodo">{formatearFechaCorta(resumen.periodo)}</span>}
      </header>

      {estadoVisible === 'cargando' && (
        <div className="ingresos-screen__loading" data-testid="ingresos-cargando">
          {Array.from({ length: SKELETON_ROWS }).map((_, i) => (
            <Skeleton key={i} height={64} radius={16} />
          ))}
        </div>
      )}

      {estadoVisible === 'error' && (
        <div className="ingresos-screen__empty" data-testid="ingresos-error-carga">
          <p>No pudimos cargar tus ingresos.</p>
          <Button variant="cancel" onClick={() => void cargar()}>
            Reintentar
          </Button>
        </div>
      )}

      {estadoVisible === 'no_disponible' && (
        <p className="ingresos-screen__empty" data-testid="ingresos-no-disponible">
          Los ingresos todavía no están disponibles en tu copiloto.
        </p>
      )}

      {estadoVisible === 'ok' && (
        <div className="ingresos-screen__body">
          {vista === 'formulario' ? (
            <FormularioIngreso
              key={claveAlta}
              origen="manual"
              iniciales={inicialesDictado}
              onGuardado={alGuardar}
              onCancelar={() => { setVista('listado'); setInicialesDictado(undefined); }}
            />
          ) : (
            <>
              {resumen != null && <ResumenIngresos resumen={resumen} />}

              {/* Rótulo de sección + alta, en la misma fila (CLAUDE.md §5): el pill NUNCA es un FAB
                  — compite con el dock. "Anotar que me pagaron" es el verbo textual del repo, nunca
                  "Nuevo ingreso". El campo y el mic viven en el dock del pie (`DockFuncion`, SM-P7). */}
              <div className="ingresos-screen__fila-lbl">
                <span className="ingresos-screen__lista-lbl">Últimos</span>
                <div className="ingresos-screen__fila-lbl-acciones">
                  <button
                    type="button"
                    className="ingresos-screen__pill-nuevo"
                    onClick={abrirFormularioEnBlanco}
                    data-testid="ingresos-nuevo"
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                      <path d="M12 5v14M5 12h14" />
                    </svg>
                    Anotar que me pagaron
                  </button>
                </div>
              </div>

              {!hayIngresos && (
                <p className="ingresos-screen__empty" data-testid="ingresos-vacio">
                  Todavía no entró nada. Cuando cobres, anotalo acá — o decíselo al copiloto hablando.
                </p>
              )}

              {errorSinFila != null && (
                <p className="ingresos-screen__error" data-testid={`ingreso-${errorSinFila.id}-borrar-error`} role="alert">
                  {errorSinFila.texto}
                </p>
              )}

              <div className="ingresos-screen__lista">
                {ingresos.map((i) => (
                  <TarjetaIngreso
                    key={i.id}
                    ingreso={i}
                    onBorrar={preguntar}
                    confirmando={confirmando === i.id}
                    borrando={borrando}
                    errorBorrar={errorBorrar?.id === i.id ? errorBorrar.texto : null}
                    onConfirmar={(ing) => void borrar(ing)}
                    onCancelar={cancelarBorrado}
                  />
                ))}
              </div>

              <CargarMas
                hayMas={hayMas}
                cargando={cargando}
                error={errorPagina}
                onCargarMas={() => void cargarMas()}
                data-testid="ingresos-cargar-mas"
              />
            </>
          )}
        </div>
      )}

      <DockDictadoFuncion dictado={dictado} placeholder="Contale un cobro al copiloto…" />
    </div>
  );
}
