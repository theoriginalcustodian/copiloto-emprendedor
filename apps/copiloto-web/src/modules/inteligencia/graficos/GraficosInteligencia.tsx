import { useCallback, useEffect, useRef, useState } from 'react';

import {
  CATEGORIAS_GASTO,
  ETIQUETA_CATEGORIA,
  esCategoriaValida,
  formatearPeriodoDeMeses,
  imputacionDeTrabajos,
  leerGraficoCategorias,
  leerGraficoEntroVsSalio,
  leerGraficoMargenTrabajo,
} from '@copiloto/core';

import { Surface } from '../../../design-system';
import { GraficoBarras } from './GraficoBarras';
import { GraficoTorta } from './GraficoTorta';

/**
 * `GraficosInteligencia` — port de `apps/mobile/src/modules/inteligencia/graficos/GraficosInteligencia.tsx`.
 * Los 4 gráficos, cada uno con su propia carga (endpoints independientes, no comparten el `estado`
 * de la portada). Sin drill-down en esta pasada — mismo alcance que mobile: los primitivos ya
 * exponen `onSegmentoClick`, pero wirear las 4 formas de `?detalle=` queda para después.
 *
 * Repintado (Tarea 3, anatomía de función): cada tarjeta pasa a ser una card blanca
 * (`Surface variant="card"`, mismo criterio que `AdminScreen`/`inteligencia-screen__card` del
 * `InteligenciaScreen` hermano) — el mockup fuente (`#inteligencia .bloque`) envuelve TODAS sus
 * secciones, gráficos incluidos, en la misma card. La lógica de dibujo de `GraficoBarras`/
 * `GraficoTorta` NO se toca (contrato: "no los reinventes") — sólo el contenedor. Las etiquetas de
 * "Entró vs salió"/"En qué se me va"/"Margen por trabajo" pasan a la redacción exacta del mockup
 * (`Prototipo frontend/odobi-ui/prototipo/index.html`, bloque `#inteligencia`); "Facturación" no
 * tiene sección propia en ese mockup (es una vista adicional que ya existía acá) — queda con su
 * rótulo tal cual, sólo con la card nueva.
 */

export interface Relectura {
  /** Cambia cuando hay que volver a leer. */
  relectura?: number;
  /** Recibe cada lectura; `false` = falló y sigue a la vista lo anterior. Tiene que ser estable (`useCallback`). */
  alLeer?: (lectura: Promise<boolean>) => void;
}

function useGrafico<R extends { status: string }>(
  leer: () => Promise<R>,
  { relectura, alLeer }: Relectura,
): R | { status: 'error' } | null {
  const hayDatos = useRef(false);
  const [resultado, setResultado] = useState<R | { status: 'error' } | null>(null);
  useEffect(() => {
    let vivo = true;
    const lectura = (async (): Promise<boolean> => {
      // Sin red la tarjeta no se dibuja, igual que con `no_disponible`.
      const res = await leer().catch(() => ({ status: 'error' as const }));
      if (!vivo) return true;
      if (res.status !== 'ok' && hayDatos.current) {
        return false;
      }
      hayDatos.current = res.status === 'ok';
      setResultado(res);
      return true;
    })();
    alLeer?.(lectura);
    return () => {
      vivo = false;
    };
  }, [leer, relectura, alLeer]);
  return resultado;
}

function Cargando({ testId }: { testId: string }) {
  return <div className="graficos-inteligencia__cargando" data-testid={testId} aria-hidden="true" />;
}

function TarjetaEntroVsSalio({ relectura }: { relectura: Relectura }) {
  const leer = useCallback(() => leerGraficoEntroVsSalio(), []);
  const res = useGrafico(leer, relectura);

  if (res == null) return <Cargando testId="inteligencia-grafico-entro-vs-salio-cargando" />;
  if (res.status !== 'ok' || res.modo !== 'serie') return null;

  return (
    <Surface variant="card" className="graficos-inteligencia__card" data-testid="inteligencia-grafico-entro-vs-salio">
      {/* Redacción exacta del mockup (`#inteligencia .bloque h4`: "Entró vs. salido"). */}
      <p className="graficos-inteligencia__rotulo">Entró vs. salido</p>
      <div className="graficos-inteligencia__scroll">
        <GraficoBarras
          testId="grafico-entro-vs-salio"
          puntos={res.serie.map((p) => p.mes)}
          series={[
            { id: 'entro', etiqueta: 'Entró', color: 'var(--ok-fg)', valores: res.serie.map((p) => p.entro) },
            { id: 'salio', etiqueta: 'Salió', color: 'var(--danger-fg)', valores: res.serie.map((p) => p.salio) },
          ]}
          epigrafe={res.periodo !== '' ? formatearPeriodoDeMeses(res.periodo) : undefined}
        />
      </div>
    </Surface>
  );
}

function TarjetaCategorias({ relectura }: { relectura: Relectura }) {
  const leer = useCallback(() => leerGraficoCategorias(), []);
  const res = useGrafico(leer, relectura);

  if (res == null) return <Cargando testId="inteligencia-grafico-categorias-cargando" />;
  if (res.status !== 'ok' || res.modo !== 'serie') return null;

  // `orden` colorea por ÍNDICE — se construye con las mismas etiquetas que se muestran, para que el
  // color de cada porción quede atado a la categoría, nunca a la posición en la respuesta.
  const ordenEtiquetas = CATEGORIAS_GASTO.map((c) => ETIQUETA_CATEGORIA[c]);
  const porciones = res.serie.map((p) => ({
    categoria: esCategoriaValida(p.categoria) ? ETIQUETA_CATEGORIA[p.categoria] : p.categoria,
    valor: p.total,
  }));

  return (
    <Surface variant="card" className="graficos-inteligencia__card" data-testid="inteligencia-grafico-categorias">
      {/* Redacción exacta del mockup: "En qué se te va la plata" (la torta reemplaza las barras de
          categoría del mockup — contrato: "no reinventes GraficoTorta", ya tiene su paleta resuelta). */}
      <p className="graficos-inteligencia__rotulo">En qué se te va la plata</p>
      <GraficoTorta
        testId="grafico-categorias"
        porciones={porciones}
        orden={ordenEtiquetas}
        epigrafe={res.periodo !== '' ? formatearPeriodoDeMeses(res.periodo) : undefined}
      />
    </Surface>
  );
}

function TarjetaMargenTrabajo({ relectura }: { relectura: Relectura }) {
  const leer = useCallback(() => leerGraficoMargenTrabajo(), []);
  const res = useGrafico(leer, relectura);

  if (res == null) return <Cargando testId="inteligencia-grafico-margen-trabajo-cargando" />;
  if (res.status !== 'ok' || res.modo !== 'lista') return null;

  if (res.trabajos.length === 0 && res.sinIngreso.length === 0) {
    return (
      <Surface variant="card" className="graficos-inteligencia__card" data-testid="inteligencia-grafico-margen-trabajo">
        <p className="graficos-inteligencia__rotulo">Margen por trabajo</p>
        <p className="graficos-inteligencia__vacio" data-testid="inteligencia-grafico-margen-trabajo-vacio">
          Todavía no hay trabajos con presupuesto o factura para medir margen.
        </p>
      </Surface>
    );
  }

  return (
    <Surface variant="card" className="graficos-inteligencia__card" data-testid="inteligencia-grafico-margen-trabajo">
      <p className="graficos-inteligencia__rotulo">Margen por trabajo</p>
      {res.trabajos.length > 0 && (
        <div className="graficos-inteligencia__scroll">
          <GraficoBarras
            testId="grafico-margen-trabajo"
            puntos={res.trabajos.map((t) => t.etiqueta)}
            series={[
              {
                id: 'margen',
                etiqueta: 'Margen',
                color: 'var(--core)',
                valores: res.trabajos.map((t) => t.margen),
              },
            ]}
          />
        </div>
      )}
      {/* SM-E3: el conteo va SIEMPRE que haya margen en pantalla -- un margen sobre cero gastos
          imputados se ve igual que uno completo (`apps/copiloto/gastos_web.py:188`). */}
      {res.trabajos.length > 0 && (
        <p
          className="graficos-inteligencia__vacio"
          data-testid="inteligencia-grafico-margen-trabajo-imputacion"
        >
          {imputacionDeTrabajos(res.trabajos).texto}
        </p>
      )}
      {res.sinIngreso.length > 0 && (
        <p className="graficos-inteligencia__vacio" data-testid="inteligencia-grafico-margen-trabajo-sin-ingreso">
          {res.sinIngreso.length} trabajo{res.sinIngreso.length === 1 ? '' : 's'} sin cobro registrado todavía —
          no entra{res.sinIngreso.length === 1 ? '' : 'n'} al margen.
        </p>
      )}
    </Surface>
  );
}

export function GraficosInteligencia(relectura: Relectura) {
  return (
    <div className="graficos-inteligencia" data-testid="inteligencia-graficos">
      {/* SM-N32 (decisión del operador, 2026-11-04): la tarjeta «Facturación» se RETIRA también de la web — el mapa no la dibuja. */}
      <TarjetaEntroVsSalio relectura={relectura} />
      <TarjetaCategorias relectura={relectura} />
      <TarjetaMargenTrabajo relectura={relectura} />
    </div>
  );
}
