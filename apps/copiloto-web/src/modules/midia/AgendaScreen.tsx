import { useCallback, useEffect, useRef, useState } from 'react';

import {
  estadoDeServicio,
  KEY_GOOGLE_CALENDAR,
  leerAgenda,
  leerVencimientos,
  listarCatalogo,
  formatearFechaLarga,
  plazoVencimiento,
  rangoAgenda,
  TEXTO_NUEVO_EVENTO,
  dejarPendiente,
  franjaDeEvento,
  type AgendaMiDia,
  type EstadoConexion,
  type Vencimiento,
} from '@copiloto/core';

import { Button, Skeleton } from '../../design-system';
import './midia.css';

/**
 * `AgendaScreen` (BL-J13, K-13, ADR-004) — la agenda de los próximos días, sólo lectura: Hoy · Mañana ·
 * Esta semana · Sin hora, con los `titulo` EXACTOS que manda el backend (los 4 grupos vienen siempre).
 *
 * 🔴 **Con Calendar sin conectar NUNCA se dice «no tenés eventos»**: es falso, no sabemos nada. Se
 * ofrece conectar. Un endpoint caído (incluido un 400) degrada a un aviso; no rompe la pantalla.
 *
 * 🔴 **«Nuevo evento» no escribe en Calendar**: deja «Quiero agendar un evento» en el buzón del chat
 * principal (`dejarPendiente`, puente de BL-W9) y navega ahí. El alta la hace el agente con
 * `calendar_book` y confirm-gate HITL (ADR-004 §3).
 *
 * 🔴 **BL-V23:** `/mi-dia/agenda` trae sólo `conectado: boolean`, igual que `/mi-dia/calendario` —
 * no distingue "nunca conectada" de "caída". Esta pantalla decía siempre «Conectá», mandando a
 * reconectar a quien ya lo había hecho. Mismo desempate que `MidiaScreen` (BL-W11 fila 4b): la salud
 * real vive en el catálogo (`estadoDeServicio`, K-09), se lee aparte y degrada fail-soft — sin ella
 * (`null`, catálogo caído, backend viejo) cae a "nunca conectada", la lectura menos alarmante.
 */
type Estado = 'cargando' | 'ok' | 'no_disponible';

export interface AgendaScreenProps {
  onVolver: () => void;
  /** Lleva al chat principal. Lo inyecta el shell (`changeTab('chat')`). */
  onAbrirChat: () => void;
}

export function AgendaScreen({ onVolver, onAbrirChat }: AgendaScreenProps) {
  const [estado, setEstado] = useState<Estado>('cargando');
  const [agenda, setAgenda] = useState<AgendaMiDia | null>(null);
  // BL-V23: mismo criterio fail-soft que `MidiaScreen` — sin catálogo, `estadoGoogleCalendar` queda
  // `null` y el aviso cae al texto de "nunca conectada" (el que mostraba esta pantalla antes de leer
  // la señal).
  const [estadoGoogleCalendar, setEstadoGoogleCalendar] = useState<EstadoConexion | null>(null);
  // SM-P20 punto 2: vencimientos del negocio (CAE, certificado ARCA). Fail-soft: sin datos la sección no se muestra.
  const [vencimientos, setVencimientos] = useState<readonly Vencimiento[] | null>(null);
  const vivo = useRef(true);

  const cargarVencimientos = useCallback(async () => {
    try {
      const res = await leerVencimientos();
      if (vivo.current) setVencimientos(res.status === 'ok' ? res.vencimientos : null);
    } catch {
      /* fail-soft: sin vencimientos la sección no se muestra. */
    }
  }, []);

  const cargar = useCallback(async () => {
    setEstado('cargando');
    const res = await leerAgenda(rangoAgenda());
    if (!vivo.current) return;
    if (res.status === 'ok') {
      setAgenda(res.agenda);
      setEstado('ok');
      return;
    }
    setEstado('no_disponible');
  }, []);

  const cargarSaludConexiones = useCallback(async () => {
    try {
      const res = await listarCatalogo();
      if (vivo.current && res.status === 'ok') {
        setEstadoGoogleCalendar(estadoDeServicio(res.servicios, KEY_GOOGLE_CALENDAR));
      }
    } catch {
      /* fail-soft: sin catálogo, el aviso degrada a "nunca conectada". */
    }
  }, []);

  // Una sola lista para la entrada y «Reintentar»: si se cayó la red, se cayó todo.
  const cargarTodo = useCallback(() => {
    void cargar();
    void cargarSaludConexiones();
    void cargarVencimientos();
  }, [cargar, cargarSaludConexiones, cargarVencimientos]);

  useEffect(() => {
    vivo.current = true;
    cargarTodo();
    return () => {
      vivo.current = false;
    };
  }, [cargarTodo]);

  return (
    <div className="midia-screen agenda-screen" data-testid="pantalla-agenda">
      <header className="midia-screen__header">
        <div className="agenda-screen__titulos">
          <button type="button" className="agenda-screen__volver" data-testid="agenda-volver" onClick={onVolver}>
            ← Mi día
          </button>
          <h1 className="midia-screen__title">Agenda</h1>
        </div>
        <Button
          variant="primary"
          data-testid="agenda-nuevo-evento"
          onClick={() => {
            dejarPendiente(TEXTO_NUEVO_EVENTO);
            onAbrirChat();
          }}
        >
          Nuevo evento
        </Button>
      </header>

      {/* Mapeo `agenda` (index.html:2502): subtítulo y estado de la conexión, mismos testid que mobile. */}
      <p className="midia-screen__calendario-invitacion" data-testid="agenda-intro">
        Tus eventos y lo que vence, en la misma línea.
      </p>
      {estado === 'ok' && agenda != null && agenda.conectado && (
        <p className="midia-screen__calendario-invitacion" data-testid="agenda-estado">
          Google Calendar conectada
        </p>
      )}

      {estado === 'cargando' && <Skeleton height={64} />}

      {estado === 'no_disponible' && (
        <p className="midia-screen__calendario-invitacion" data-testid="agenda-no-disponible">
          No pudimos cargar tu agenda. Probá de nuevo en un momento.{' '}
          <button type="button" className="agenda-screen__volver" data-testid="agenda-reintentar" onClick={cargarTodo}>
            Reintentar
          </button>
        </p>
      )}

      {estado === 'ok' && agenda != null && !agenda.conectado && estadoGoogleCalendar === 'caido' && (
        <p className="midia-screen__calendario-invitacion" data-testid="agenda-calendario-caida">
          Se cayó la conexión con Google Calendar. Reconectala en Ajustes → Apps para volver a ver tu agenda.
        </p>
      )}

      {estado === 'ok' && agenda != null && !agenda.conectado && estadoGoogleCalendar !== 'caido' && (
        <p className="midia-screen__calendario-invitacion" data-testid="agenda-no-conectado">
          Conectá Google Calendar en Ajustes → Apps para ver acá tu agenda.
        </p>
      )}

      {estado === 'ok' && agenda != null && agenda.conectado && (
        <div className="agenda-screen__grupos">
          {agenda.grupos.map((g) => (
            <section key={g.id} className="agenda-screen__grupo" data-testid={`agenda-grupo-${g.id}`}>
              <h2 className="agenda-screen__grupo-titulo">{g.titulo}</h2>
              {g.eventos.length === 0 ? (
                <p className="midia-screen__calendario-invitacion" data-testid={`agenda-grupo-${g.id}-vacio`}>
                  Nada por acá.
                </p>
              ) : (
                <div className="midia-screen__calendario">
                  {g.eventos.map((ev) => {
                    const franja = franjaDeEvento(ev);
                    return (
                      <div key={ev.id} className="midia-screen__calendario-evento" data-testid={`agenda-evento-${ev.id}`}>
                        {franja != null && <span className="midia-screen__calendario-hora">{franja}</span>}
                        <span className="midia-screen__calendario-titulo">{ev.titulo}</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          ))}
        </div>
      )}

      {/* SM-P20 punto 2: mismos testID que mobile (`agenda-vencimientos`, `agenda-vencimiento-<tipo>-<id>`). */}
      {vencimientos != null && vencimientos.length > 0 && (
        <section className="agenda-screen__grupo" data-testid="agenda-vencimientos">
          <h2 className="agenda-screen__grupo-titulo">Vencen esta semana</h2>
          <div className="midia-screen__calendario">
            {vencimientos.map((v) => (
              <div
                key={`${v.tipo}-${v.id}`}
                className="midia-screen__calendario-evento"
                data-testid={`agenda-vencimiento-${v.tipo}-${v.id}`}
              >
                <span className="midia-screen__calendario-hora">{v.tipo === 'cae' ? 'CAE' : 'ARCA'}</span>
                <span className="midia-screen__calendario-titulo">
                  {[v.titulo, plazoVencimiento(v), formatearFechaLarga(v.fecha ?? '')].filter(Boolean).join(' · ')}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
