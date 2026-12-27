import { useCallback, useEffect, useRef, useState } from 'react';

import { formatearImporte, leerPortada, MS_AL_DIA, TEXTO_REFRESCO, type Portada } from '@copiloto/core';

import { Button, Skeleton, Surface } from '../../design-system';
import { AcumuladoAnual } from './AcumuladoAnual';
import { GraficosInteligencia } from './graficos/GraficosInteligencia';
import './inteligencia.css';

const SKELETON_ROWS = 3;
/** El botón es `<id>-reintentar`, armado igual que en `AvisoReintentar` de la app. */
const ID_SIN_ACTUALIZAR = 'inteligencia-sin-actualizar';
const ID_NO_DISPONIBLE = 'inteligencia-no-disponible';

type EstadoLista = 'cargando' | 'ok' | 'error' | 'no_disponible';
/** `viejo` = contestó después de que saliera otro pedido: no se usa para nada. */
type Carga = 'ok' | 'fallo' | 'viejo';
/**
 * "Mes actual" en español, capitalizado — mismo criterio que `PresupuestosScreen.mesActual()`:
 * "usá el período real si existe el dato; si no, mes actual". A diferencia de `ResumenGastos`,
 * `Portada` (`packages/core/src/api/inteligencia.ts`) no trae un período propio.
 */
function mesActual(): string {
  const nombre = new Intl.DateTimeFormat('es-AR', { month: 'long' }).format(new Date());
  return nombre.charAt(0).toUpperCase() + nombre.slice(1);
}

/**
 * "Al 19 de agosto" — el chip de comparación del "bloque" de cifra (mockup: `.bi-port .comp`). La
 * caja es un saldo DE HOY (no un snapshot con fecha propia que mande el backend) — el "al" es la
 * fecha de hoy, calculada acá, nunca un dato inventado del wire.
 */
function alHoy(): string {
  const f = new Intl.DateTimeFormat('es-AR', { day: 'numeric', month: 'long' }).format(new Date());
  return `Al ${f}`;
}

/**
 * `InteligenciaScreen` — port de `apps/mobile/src/modules/inteligencia/PantallaInteligencia.tsx` a
 * `copiloto-web`, repintado a la anatomía de función (Tarea 3, CLAUDE.md §5): stack (nombre +
 * período) → "bloque" de cifra (Saldo en caja, LA cifra accionable de esta función — CLAUDE.md §5)
 * → contenido. Inteligencia de Negocio "responde, no registra": es la única función del lote sin
 * rótulo+pill de alta.
 *
 * Markup calcado del mockup fuente (`Prototipo frontend/odobi-ui/prototipo/index.html`,
 * `#inteligencia`) — ver el detalle de cada sección en su comentario local. Lo que NO se porta 1:1:
 * `RefreshControl` (gesto táctil "Tirá para actualizar") → botón "Actualizar" explícito, mismo
 * criterio que `GastosScreen`/`ClientesScreen`.
 *
 * `null` no es `0`: un KPI que no vino se muestra como «—», nunca como «$0» — el helper `kpi()`
 * centraliza esa regla.
 *
 * «Preguntar» NO es del mockup fuente — ese diseño ya la sacó (`Prototipo frontend/odobi-ui/CLAUDE.md`
 * ~L554: "sería la duplicación que ya sacamos con 'Preguntar' de Inteligencia"). Decisión TÁCTICA de
 * planificación (2026-10-13): es una SALIDA al chat — `onAbrirChat()` directo, sin pantalla
 * intermedia ni endpoint. El selector se conserva por contrato de ids; ya no hay un cuerpo «Preguntar».
 */
export function InteligenciaScreen({ onAbrirChat }: { onAbrirChat: () => void }) {
  const [estado, setEstado] = useState<EstadoLista>('cargando');
  const [portada, setPortada] = useState<Portada | null>(null);
  const [actualizando, setActualizando] = useState(false);
  const [alDia, setAlDia] = useState(false);
  const timerAlDia = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Ver el comentario equivalente en GastosScreen/ClientesScreen: `vivo.current = true` va DENTRO
  // del setup del efecto (no sólo en `useRef(true)`) por StrictMode.
  const vivo = useRef(true);
  useEffect(() => {
    vivo.current = true;
    return () => {
      vivo.current = false;
      if (timerAlDia.current != null) clearTimeout(timerAlDia.current);
    };
  }, []);

  const pedido = useRef(0);
  const hayDatos = useRef(false);
  const [sinActualizar, setSinActualizar] = useState(false);
  // El número del último refresco bueno: los gráficos y el acumulado releen lo suyo sin borrar lo que muestran.
  const [relectura, setRelectura] = useState(0);
  // La portada pudo salir bien y un gráfico no: lo que se ve de él quedó viejo y no se dice «Al día».
  const lecturas = useRef<Promise<boolean>[]>([]);
  const alLeer = useCallback((l: Promise<boolean>) => void lecturas.current.push(l), []);
  // Los efectos de los hijos corren antes que éste: acá ya están las lecturas de esta vuelta.
  useEffect(() => {
    if (relectura === 0) return;
    void Promise.all(lecturas.current).then((bien) => {
      // Ya salió otro pedido: esta vuelta no toca nada, aunque falte redibujar.
      if (!vivo.current || pedido.current !== relectura) return;
      setActualizando(false);
      if (bien.includes(false)) return setSinActualizar(true);
      setSinActualizar(false);
      // Confirmación textual de que terminó (WCAG 1.4.1), no sólo el indicador que se va.
      setAlDia(true);
      timerAlDia.current = setTimeout(() => setAlDia(false), MS_AL_DIA);
    });
  }, [relectura]);

  const cargar = useCallback((silencioso = false): Promise<Carga> => {
    if (!silencioso) setEstado('cargando');
    const n = ++pedido.current;
    // Una falla no borra los números que ya están a la vista: se avisa que quedaron viejos.
    const fallo = (sinDatos: EstadoLista): Carga => {
      if (hayDatos.current) setSinActualizar(true);
      else setEstado(sinDatos);
      return 'fallo';
    };
    return leerPortada().then(
      (res): Carga => {
        if (!vivo.current || n !== pedido.current) return 'viejo';
        if (res.status === 'no_disponible') return fallo('no_disponible');
        lecturas.current = [];
        if (hayDatos.current) setRelectura(n);
        hayDatos.current = true;
        setPortada(res.portada);
        setEstado('ok');
        return 'ok';
      },
      (): Carga => (!vivo.current || n !== pedido.current ? 'viejo' : fallo('error')),
    );
  }, []);

  useEffect(() => {
    void cargar();
  }, [cargar]);

  async function actualizar() {
    setActualizando(true);
    setAlDia(false);
    if (timerAlDia.current != null) clearTimeout(timerAlDia.current);
    const carga = await cargar(true);
    if (!vivo.current || carga === 'viejo') return;
    if (carga === 'fallo') setActualizando(false);
  }

  /** Un importe para un KPI: «—» si no vino, nunca «$0». */
  const kpi = (v: string | null) => (v != null ? formatearImporte(v) : '—');

  return (
    <div className="inteligencia-screen" data-testid="pantalla-inteligencia">
      {/* Stack (CLAUDE.md §5, calcado de `.fn-stack .atras` del mockup) — igual criterio que
          `GastosScreen`: web conserva su propio chrome (Rail/TabBar) en vez del "Volver ‹" mobile. */}
      <header className="inteligencia-screen__stack">
        <span className="inteligencia-screen__nombre-fila">
          <span className="inteligencia-screen__nombre">Inteligencia de Negocio</span>
          {estado === 'ok' && (
            <Button
              variant="ghost"
              onClick={() => void actualizar()}
              disabled={actualizando}
              data-testid="inteligencia-actualizar"
              className="inteligencia-screen__actualizar"
            >
              Actualizar
            </Button>
          )}
        </span>
        <span className="inteligencia-screen__periodo">{mesActual()}</span>
        {/* BL-W6 — estado del refresco en texto, anunciado. Decisión: web refresca con BOTÓN, no con
            gesto de arrastre (WCAG 2.5.1: el arrastre necesita alternativa de un solo puntero, y con
            mouse/teclado no existe «tirar»); por eso «Tirá»/«Soltá» son sólo de mobile. */}
        <span className="inteligencia-screen__refresco" role="status" data-testid="inteligencia-refresco-estado">
          {actualizando ? TEXTO_REFRESCO.actualizando : alDia ? TEXTO_REFRESCO.aldia : ''}
        </span>
      </header>

      <div className="inteligencia-screen__solapas" data-testid="inteligencia-solapas">
        {/* «Resumen» es ESTA pantalla: siempre activa, sin acción (no es un botón). */}
        <span
          data-testid="inteligencia-solapa-resumen"
          aria-current="page"
          className="inteligencia-screen__solapa inteligencia-screen__solapa--activa"
        >
          Resumen
        </span>
        {/* «Preguntar» es una SALIDA al chat (decisión táctica de planificación, 2026-10-13). */}
        <button
          type="button"
          data-testid="inteligencia-solapa-preguntar"
          className="inteligencia-screen__solapa"
          onClick={onAbrirChat}
        >
          Preguntar
        </button>
      </div>

      <div className="inteligencia-screen__body">
        {sinActualizar && (
          <div className="inteligencia-screen__empty" data-testid="inteligencia-sin-actualizar" role="alert">
            <p>No pudimos actualizar estos números. Pueden faltar los últimos movimientos.</p>
            <Button
              variant="cancel"
              onClick={() => void actualizar()}
              disabled={actualizando}
              data-testid={`${ID_SIN_ACTUALIZAR}-reintentar`}
            >
              Probar de nuevo
            </Button>
          </div>
        )}

        {estado === 'cargando' && (
          <div className="inteligencia-screen__loading" data-testid="inteligencia-cargando">
            {Array.from({ length: SKELETON_ROWS }).map((_, i) => (
              <Skeleton key={i} height={64} radius={16} />
            ))}
          </div>
        )}

        {estado === 'error' && (
          <div className="inteligencia-screen__empty" data-testid="inteligencia-error">
            <p>No pudimos cargar el resumen de tu negocio.</p>
            <Button variant="cancel" onClick={() => void cargar()}>
              Reintentar
            </Button>
          </div>
        )}

        {estado === 'no_disponible' && (
          <div className="inteligencia-screen__empty" data-testid="inteligencia-no-disponible" role="alert">
            <p>No pudimos cargar el resumen de tu negocio.</p>
            <Button variant="cancel" onClick={() => void cargar()} data-testid={`${ID_NO_DISPONIBLE}-reintentar`}>
              Probar de nuevo
            </Button>
          </div>
        )}

        {estado === 'ok' && portada != null && (
          <div className="inteligencia-screen__contenido" data-testid="inteligencia-portada">
            {/* "BLOQUE" DE CIFRA — Saldo en caja, LA cifra accionable de esta función (CLAUDE.md
                §5). Mockup: `.bi-port` — mismo tratamiento que `.resumen` (gastos/facturación),
                con el agregado del mini-grid Entró/Salió (mockup: `.bi-grid`). Caja y Facturado
                NUNCA se suman (regla dura del repo: una factura emitida no es caja hasta que se
                cobra) — por eso el grid reusa `mes.ingresos`/`mes.gastos`, no `mes.facturado`. */}
            <Surface variant="bloque" className="inteligencia-screen__bloque" data-testid="inteligencia-caja">
              <p className="inteligencia-screen__bloque-etiqueta">Saldo en caja</p>
              <p className="inteligencia-screen__bloque-valor">{kpi(portada.caja.saldo)}</p>
              {portada.caja.saldo != null && (
                <span className="inteligencia-screen__bloque-chip">{alHoy()}</span>
              )}
              <div className="inteligencia-screen__bloque-grid">
                <div data-testid="inteligencia-caja-entro">
                  <span>Entró</span>
                  <b>{kpi(portada.mes.ingresos)}</b>
                </div>
                <div data-testid="inteligencia-caja-salio">
                  <span>Salió</span>
                  <b>{kpi(portada.mes.gastos)}</b>
                </div>
              </div>
            </Surface>

            {/* ESTE MES — cuatro KPIs en grilla de 2 columnas (mockup: `.cinco`) + Rentabilidad
                en fila completa con su explicación cuando falta el dato (mockup: `.kpi.sindato`,
                "no es cero: es que todavía no se puede calcular" — nunca `$0`). */}
            <p className="inteligencia-screen__rotulo">Este mes</p>
            <div className="inteligencia-screen__grilla-kpis">
              {(
                [
                  ['Ingresos', portada.mes.ingresos],
                  ['Gastos', portada.mes.gastos],
                  ['Facturado', portada.mes.facturado],
                  ['Cobrado', portada.mes.cobrado],
                ] as const
              ).map(([etiqueta, valor]) => (
                <Surface
                  key={etiqueta}
                  variant="tile"
                  className="inteligencia-screen__kpi-celda"
                  data-testid={`inteligencia-mes-${etiqueta.toLowerCase()}`}
                >
                  <span className="inteligencia-screen__kpi-etiqueta">{etiqueta}</span>
                  <span className="inteligencia-screen__kpi-valor">{kpi(valor)}</span>
                </Surface>
              ))}
              <Surface
                variant="tile"
                className={
                  portada.mes.rentabilidad == null
                    ? 'inteligencia-screen__kpi-celda inteligencia-screen__kpi-celda--ancha inteligencia-screen__kpi-celda--sindato'
                    : 'inteligencia-screen__kpi-celda inteligencia-screen__kpi-celda--ancha'
                }
                data-testid="inteligencia-mes-rentabilidad"
              >
                <span className="inteligencia-screen__kpi-etiqueta">Rentabilidad</span>
                <span className="inteligencia-screen__kpi-valor">{kpi(portada.mes.rentabilidad)}</span>
                {portada.mes.rentabilidad == null && (
                  <small className="inteligencia-screen__kpi-nota" data-testid="inteligencia-rentabilidad-nota">
                    Falta asignar gastos a trabajos. No es cero: es que todavía no se puede calcular.
                  </small>
                )}
              </Surface>
            </div>

            {/* ACUMULADO DEL AÑO (BL-X2) — ex-Contabilidad; fail-soft: si su endpoint falla no se dibuja. */}
            <AcumuladoAnual relectura={relectura} alLeer={alLeer} />

            {/* POR COBRAR — mockup: `.bloque` con cifra "grande" + vencido resaltado (acento de
                marca, no un rojo semántico aparte). */}
            <Surface variant="card" className="inteligencia-screen__card" data-testid="inteligencia-por-cobrar">
              <p className="inteligencia-screen__card-titulo">Por cobrar</p>
              <p className="inteligencia-screen__card-cifra">{kpi(portada.porCobrar.total)}</p>
              {portada.porCobrar.vencido != null && /[1-9]/.test(portada.porCobrar.vencido) && (
                <p className="inteligencia-screen__card-sub" data-testid="inteligencia-vencido">
                  <span className="inteligencia-screen__vencido">
                    {formatearImporte(portada.porCobrar.vencido)} vencidos
                  </span>
                </p>
              )}
            </Surface>

            {/* MEJORES CLIENTES — mockup: `.bloque#bi-clientes` con ranking; degrada a vacío si
                Clientes no está. */}
            <Surface variant="card" className="inteligencia-screen__card" data-testid="inteligencia-clientes">
              <p className="inteligencia-screen__card-titulo">Mejores clientes</p>
              {portada.mejoresClientes.length === 0 ? (
                <p className="inteligencia-screen__vacio-chico" data-testid="inteligencia-clientes-vacio">
                  Todavía no registraste ventas a ningún cliente. Cuando factures o anotes un cobro con nombre, el ranking se arma solo.
                </p>
              ) : (
                portada.mejoresClientes.map((c) => (
                  <div
                    key={c.cliente}
                    className="inteligencia-screen__fila-entre"
                    data-testid={`inteligencia-cliente-${c.cliente}`}
                  >
                    <span className="inteligencia-screen__fila-entre-label">{c.cliente}</span>
                    <span className="inteligencia-screen__fila-entre-valor inteligencia-screen__fila-entre-valor--acento">
                      {kpi(c.total)}
                    </span>
                  </div>
                ))
              )}
            </Surface>

            {/* LOS GRÁFICOS — cada uno con su propia carga, endpoints independientes de la
                portada (facturación, entró vs salió, en qué se te va la plata, margen por
                trabajo). "Facturado en los últimos 12 meses" (medidor de tope de monotributo,
                mockup: `.bloque` con `.medidor.sem-*`) queda afuera de esta pasada: ni el dato
                agregado ni los tokens semánticos de semáforo existen hoy — ver el hallazgo en
                `coordinacion/abierto/`. */}
            <div className="inteligencia-screen__graficos" data-testid="inteligencia-graficos-seccion">
              <GraficosInteligencia relectura={relectura} alLeer={alLeer} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
