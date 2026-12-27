import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import {
  borrarTarjetaMiDia,
  cambiarEstadoTarjetaMiDia,
  crearTarjetaMiDia,
  esResultadoIncierto,
  esSesionCambiada,
  estadoDeServicio,
  ETIQUETA_CATEGORIA_TARJETA,
  fechaDeHoyMidia,
  filtrarPorCategoria,
  horaDeEvento,
  KEY_GOOGLE_CALENDAR,
  leerCalendario,
  leerPortada,
  leerTablero,
  listarCatalogo,
  type CalendarioMiDia,
  type CategoriaTarjeta,
  type EstadoConexion,
  type EventoCalendario,
  type IdSolapa,
  type Portada,
  type TarjetaMiDia,
  type TableroMiDia,
} from '@copiloto/core';

import { Button, Skeleton } from '../../design-system';
import { EstadoVacio } from '../../design-system/EstadoVacio';
import { BannerCritico, ChipsCategoria, ContadorTablero } from './ChipsCategoria';
import { ACOMODAR_MS } from '../ingresos/TarjetaIngreso';
import { AgendaScreen } from './AgendaScreen';
import { PortadaNegocio } from './PortadaNegocio';
import './midia.css';

const SKELETON_ROWS = 3;

type EstadoLista = 'cargando' | 'ok' | 'no_disponible';

/**
 * `MidiaScreen` — M-WEB módulo 6: port de `apps/mobile/src/modules/midia/PantallaMiDia.tsx` (el
 * tablero del detector proactivo, 3 solapas) a `copiloto-web`.
 *
 * MISMA lógica que mobile: se relee al recuperar el foco (acá, al volver a la pestaña del browser
 * vía `visibilitychange` — equivalente web de `useFocusEffect`), tap expande/contrae, `estado` NO
 * se asume tras la mutación — se relee el tablero entero.
 *
 * Lo que NO se porta 1:1: el swipe (`ReanimatedSwipeable`) → botones "Empezar"/"Terminé"/"Borrar"
 * explícitos en la fila, mismo criterio que `ActividadScreen` reemplazando `FlatList`+swipe táctil
 * por controles de mouse/teclado — no hay gesto de swipe en desktop.
 */
const OPCIONES_SOLAPA: readonly { valor: IdSolapa; etiqueta: string }[] = [
  { valor: 'para_hoy', etiqueta: 'Para hoy' },
  { valor: 'haciendo', etiqueta: 'Haciendo' },
  // `id` es `hecha` (singular, confirmado backend PR#96); el TÍTULO visible sí es plural.
  { valor: 'hecha', etiqueta: 'Hechas' },
];

/** A qué solapa avanza cada una, y cómo se llama la acción. `hecha` no tiene entrada: es terminal —
 *  sólo queda la acción de borrar. */
const SIGUIENTE: Partial<Record<IdSolapa, { estado: IdSolapa; etiqueta: string }>> = {
  para_hoy: { estado: 'haciendo', etiqueta: 'Empezar' },
  haciendo: { estado: 'hecha', etiqueta: 'Terminé' },
};

/**
 * El alta **a mano** de una tarjeta de Mi dia, gemelo de `apps/mobile/.../PantallaMiDia.tsx`.
 *
 * Por que existe: `POST /mi-dia/tarjetas` esta en el backend desde siempre y
 * `crearTarjetaMiDia` en el cliente compartido desde `miDia.ts:240`, pero **ninguna pantalla lo
 * llamaba** -- la capacidad estaba escrita y muerta (ficha SM-E3, hallazgo de las cinco
 * capacidades sin consumidor). Y la propia pantalla ya se lo prometia al emprendedor: la nota que
 * cierra la lista dice *«Las que anotaste vos las moves vos»* cuando no habia con que anotarlas.
 *
 * La tarjeta manual nace en `para_hoy` (`mi_dia_tarjeta_store.py:123` no fija estado, cae al
 * default de la tabla), asi que despues de crear se salta a esa solapa: si no, el emprendedor
 * toca «Agregar» parado en «Haciendo» y no ve aparecer nada.
 *
 * El error NO abre un cartel propio: va al banner `midia-error` que la pantalla ya tiene para
 * mover y borrar. Un segundo lugar donde mirar errores es el que nadie mira.
 */
function AltaTarjeta({
  onCreada,
  onError,
}: {
  onCreada: () => void;
  onError: (motivo: string) => void;
}) {
  const [texto, setTexto] = useState('');
  const [guardando, setGuardando] = useState(false);
  const vacio = texto.trim() === '';

  async function agregar() {
    if (vacio || guardando) return;
    setGuardando(true);
    try {
      const res = await crearTarjetaMiDia(texto.trim());
      if (res.status === 'ok') {
        setTexto('');
        onCreada();
        return;
      }
      // El motivo del backend se muestra TAL CUAL: es el unico que dice que corregir.
      if (res.status === 'texto_vacio') {
        onError(res.motivo);
        return;
      }
      onError('No se pudo anotar la tarjeta. Proba de nuevo en un momento.');
    } catch {
      onError('No se pudo anotar la tarjeta. Proba de nuevo en un momento.');
    } finally {
      setGuardando(false);
    }
  }

  return (
    <form
      className="midia-screen__alta"
      data-testid="midia-alta"
      onSubmit={(e) => {
        e.preventDefault();
        void agregar();
      }}
    >
      <label className="midia-screen__alta-campo">
        <span className="midia-screen__alta-etiqueta">Anotar algo para hoy</span>
        <input
          data-testid="midia-alta-texto"
          type="text"
          value={texto}
          onChange={(e) => setTexto(e.target.value)}
          placeholder="Llamar al proveedor"
          disabled={guardando}
        />
      </label>
      {/* El wrapper existe para que el gate de paridad de testIDs compare contra algo real: en
          mobile las acciones viven en un `FilaBotones` (`midia-alta-acciones`), no sueltas. */}
      <div className="midia-screen__alta-acciones" data-testid="midia-alta-acciones">
        <Button type="submit" variant="primary" disabled={vacio || guardando} data-testid="midia-alta-enviar">
          Agregar
        </Button>
      </div>
    </form>
  );
}

export function MidiaScreen({ avatar, onAbrirChat }: { avatar?: ReactNode; onAbrirChat?: () => void } = {}) {
  // BL-J13: la agenda de varios días es una sub-vista de Mi día (sin ruta propia, como las de Ajustes).
  const [verAgenda, setVerAgenda] = useState(false);
  const [estado, setEstado] = useState<EstadoLista>('cargando');
  const [tablero, setTablero] = useState<TableroMiDia | null>(null);
  const [solapaActiva, setSolapaActiva] = useState<IdSolapa>('para_hoy');
  const [expandida, setExpandida] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // La tarjeta por la que se está preguntando antes de borrar: una sola. La referencia corta el segundo «Sí».
  const [preguntando, setPreguntando] = useState<string | null>(null);
  const preguntaActual = useRef<string | null>(null);
  const [estadoCalendario, setEstadoCalendario] = useState<EstadoLista>('cargando');
  const [calendario, setCalendario] = useState<CalendarioMiDia | null>(null);
  // BL-W11: `/mi-dia/calendario` sólo trae `conectado: boolean` — no distingue "nunca conectada" de
  // "caída". Esa salud vive en el catálogo (K-09), se lee aparte y degrada en silencio (fail-soft,
  // mismo criterio que `AvatarCuenta`): sin catálogo, el panel muestra el texto de "nunca conectada".
  const [estadoGoogleCalendar, setEstadoGoogleCalendar] = useState<EstadoConexion | null>(null);
  const [categoria, setCategoria] = useState<CategoriaTarjeta>('todo');
  const [portada, setPortada] = useState<Portada | null>(null);
  const vivo = useRef(true);

  const cargar = useCallback(async () => {
    try {
      const res = await leerTablero();
      if (!vivo.current) return;
      if (res.status === 'ok') {
        setTablero(res.tablero);
        setEstado('ok');
        return;
      }
      setEstado('no_disponible');
    } catch {
      if (vivo.current) setEstado('no_disponible');
    }
  }, []);

  // Panel aparte, independiente del Kanban (contrato CAL1 §3) — degrada en su propio estado.
  const cargarCalendario = useCallback(async () => {
    try {
      const res = await leerCalendario();
      if (!vivo.current) return;
      if (res.status === 'ok') {
        setCalendario(res.calendario);
        setEstadoCalendario('ok');
        return;
      }
      setEstadoCalendario('no_disponible');
    } catch {
      if (vivo.current) setEstadoCalendario('no_disponible');
    }
  }, []);

  // Igual que el calendario: la portada carga y degrada por su cuenta. Sin portada la pantalla no se
  // rompe, sólo muestra menos.
  const cargarPortada = useCallback(async () => {
    try {
      const res = await leerPortada();
      if (vivo.current && res.status === 'ok') setPortada(res.portada);
    } catch {
      /* silencio deliberado */
    }
  }, []);

  // BL-W11: mismo criterio fail-soft que `AvatarCuenta` — sin catálogo, `estadoGoogleCalendar` queda
  // `null` y el panel cae al texto de "nunca conectada" (el mismo que mostraba antes de esta fila).
  const cargarSaludConexiones = useCallback(async () => {
    try {
      const res = await listarCatalogo();
      if (vivo.current && res.status === 'ok') {
        setEstadoGoogleCalendar(estadoDeServicio(res.servicios, KEY_GOOGLE_CALENDAR));
      }
    } catch {
      /* fail-soft: sin catálogo, el panel degrada a "nunca conectada". */
    }
  }, []);

  useEffect(() => {
    vivo.current = true;
    void cargar();
    void cargarCalendario();
    void cargarPortada();
    void cargarSaludConexiones();

    function alVolverElFoco() {
      if (document.visibilityState === 'visible') {
        void cargar();
        void cargarCalendario();
        void cargarPortada();
        void cargarSaludConexiones();
      }
    }
    document.addEventListener('visibilitychange', alVolverElFoco);

    return () => {
      vivo.current = false;
      document.removeEventListener('visibilitychange', alVolverElFoco);
    };
  }, [cargar, cargarCalendario, cargarPortada, cargarSaludConexiones]);

  async function avanzar(t: TarjetaMiDia) {
    const siguiente = SIGUIENTE[solapaActiva];
    if (siguiente == null) return;
    setError(null);
    try {
      const res = await cambiarEstadoTarjetaMiDia(t.id, siguiente.estado);
      if (res.status === 'ok') {
        void cargar();
        return;
      }
      if (res.status === 'no_encontrado') {
        setError('Esa tarjeta ya no está.');
        void cargar();
        return;
      }
      setError(res.status === 'estado_invalido' ? res.motivo : 'No se pudo mover la tarjeta. Probá de nuevo en un momento.');
    } catch (err) {
      if (esSesionCambiada(err)) return;
      // Sin conexión el pedido LANZA: tiene que avisar igual que cualquier otra falla.
      setError(
        esResultadoIncierto(err)
          ? 'No pudimos confirmar el cambio. Probá de nuevo en un momento.'
          : 'No se pudo mover la tarjeta. Probá de nuevo en un momento.',
      );
    }
  }

  async function borrar(t: TarjetaMiDia) {
    setError(null);
    try {
      const res = await borrarTarjetaMiDia(t.id);
      // `no_encontrado`: ya no está, que es lo que se pidió. Pasa al reintentar un borrado cuya respuesta se perdió.
      if (res.status === 'ok' || res.status === 'no_encontrado') {
        void cargar();
        return;
      }
      setError('No se pudo borrar la tarjeta. Probá de nuevo en un momento.');
    } catch (err) {
      if (esSesionCambiada(err)) return;
      setError(
        esResultadoIncierto(err)
          ? 'No pudimos confirmar si se borró. Probá de nuevo.'
          : 'No se pudo borrar la tarjeta. Probá de nuevo en un momento.',
      );
    }
  }

  function preguntar(id: string | null) {
    preguntaActual.current = id;
    setPreguntando(id);
  }

  function confirmarBorrado(t: TarjetaMiDia) {
    if (preguntaActual.current !== t.id) return;
    preguntar(null);
    void borrar(t);
  }

  if (verAgenda && onAbrirChat != null) {
    return <AgendaScreen onVolver={() => setVerAgenda(false)} onAbrirChat={onAbrirChat} />;
  }

  const solapa = tablero?.solapas.find((s) => s.id === solapaActiva) ?? null;
  const tarjetas = solapa != null ? filtrarPorCategoria(solapa.tarjetas, categoria) : [];

  return (
    <div className="midia-screen" data-testid="pantalla-midia">
      <header className="midia-screen__header">
        <div>
          <h1 className="midia-screen__title">Mi día</h1>
          <p className="midia-screen__fecha" data-testid="midia-fecha">{fechaDeHoyMidia()}</p>
        </div>
        {avatar}
      </header>

      {portada != null && <PortadaNegocio portada={portada} />}

      <ContadorTablero tablero={tablero} />

      <BannerCritico tablero={tablero} />

      <PanelCalendario estado={estadoCalendario} calendario={calendario} estadoConexion={estadoGoogleCalendar} />

      {/* AGCAID: con la conexión CAÍDA no hay agenda que mostrar (misma señal que el aviso de
          arriba, `PanelCalendario`) -- el botón llevaba a una pantalla vacía o a un error, no a
          "reconectar". Con `nunca_conectado` sigue visible: ese caso ya lo cubre AgendaScreen
          invitando a conectar. */}
      {estadoCalendario === 'ok' && onAbrirChat != null && estadoGoogleCalendar !== 'caido' && (
        <Button variant="ghost" data-testid="midia-ver-agenda" onClick={() => setVerAgenda(true)}>
          Ver agenda
        </Button>
      )}

      <div className="midia-screen__solapas" data-testid="midia-solapas">
        {OPCIONES_SOLAPA.map((o) => {
          const seleccionada = o.valor === solapaActiva;
          return (
            <button
              key={o.valor}
              type="button"
              className={`midia-screen__solapa${seleccionada ? ' midia-screen__solapa--activa' : ''}`}
              data-testid={`midia-solapa-${o.valor}`}
              aria-pressed={seleccionada}
              onClick={() => {
                preguntar(null);
                setSolapaActiva(o.valor);
              }}
            >
              {o.etiqueta}
            </button>
          );
        })}
      </div>

      <ChipsCategoria
        activa={categoria}
        onCambiar={(c) => {
          preguntar(null);
          setCategoria(c);
        }}
        tablero={tablero}
      />

      {/* SM-E3: anotar a mano. Va arriba de la lista, no al final: lo que se anota se anota antes
          de repasar el dia, y al final de una lista larga nadie lo encuentra. */}
      <AltaTarjeta
        onCreada={() => {
          setSolapaActiva('para_hoy');
          void cargar();
        }}
        onError={setError}
      />

      {error != null && (
        <div className="midia-screen__error" data-testid="midia-error" role="alert">
          <p>{error}</p>
          <Button variant="ghost" onClick={() => setError(null)}>
            Cerrar
          </Button>
        </div>
      )}

      {estado === 'cargando' && (
        <div className="midia-screen__loading" data-testid="midia-cargando">
          {Array.from({ length: SKELETON_ROWS }).map((_, i) => (
            <Skeleton key={i} height={64} radius={16} />
          ))}
        </div>
      )}

      {estado === 'no_disponible' && (
        <p className="midia-screen__empty" data-testid="midia-no-disponible">
          Tu día todavía no está disponible en tu copiloto.
        </p>
      )}

      {estado === 'ok' && (
        <>
          {tarjetas.length === 0 && categoria !== 'todo' && (
            /* Vacío POR EL FILTRO, no por el día: decirlo evita que un chip mal elegido se lea como
               «no tengo nada pendiente». Sin ilustración: este vacío no se celebra. */
            <EstadoVacio
              testId="midia-vacio-filtro"
              titulo={`Nada en ${ETIQUETA_CATEGORIA_TARJETA[categoria]} por acá.`}
              cuerpo="Tocá «Todo» para ver el resto."
            />
          )}

          {tarjetas.length === 0 && categoria === 'todo' && (
            /* La taza va SÓLO en «Para hoy» sin pendientes (buena noticia); en las otras solapas el
               vacío es «todavía no hay nada», que no se celebra. */
            solapaActiva === 'para_hoy' ? (
              <EstadoVacio
                testId="midia-vacio"
                ilustracion
                titulo="Nada urgente por hoy."
                cuerpo="Cuando haya algo que mirar, te lo dejo acá. Si querés saber algo, preguntame."
              />
            ) : (
              <EstadoVacio testId="midia-vacio" titulo="No hay tarjetas acá todavía." />
            )
          )}

          {tarjetas.length > 0 && (
            <div className="midia-screen__lista" data-testid="midia-lista">
              {tarjetas.map((t) => (
                <TarjetaMiDiaRow
                  key={t.id}
                  tarjeta={t}
                  expandida={expandida === t.id}
                  etiquetaAvanzar={SIGUIENTE[solapaActiva]?.etiqueta ?? null}
                  onPress={() => setExpandida((prev) => (prev === t.id ? null : t.id))}
                  onAvanzar={() => void avanzar(t)}
                  preguntando={preguntando === t.id}
                  onBorrar={() => preguntar(t.id)}
                  onConfirmarBorrado={() => confirmarBorrado(t)}
                  onNoBorrar={() => preguntar(null)}
                />
              ))}
              {/* `.nota-sub` del prototipo (`index.html:2497`): cierra la lista y dice qué se mueve solo.
                  Mismo texto y testID que mobile (`PantallaMiDia.tsx`, `midia-nota`). */}
              <p className="midia-screen__nota" data-testid="midia-nota">
                Las que detecta Odobi se cierran solas cuando hacés la acción real. Las que anotaste vos las movés vos.
              </p>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** Panel de sólo lectura de eventos de hoy (CAL1 §3) — mismo criterio que la versión mobile: sin
 *  acciones, sin swipe, un evento sin hora reconocible se muestra igual sólo con el título.
 *
 *  BL-W11 fila 4b: `!calendario.conectado` agrupa DOS casos que `/mi-dia/calendario` no distingue
 *  (nunca conectada / caída) — `estadoConexion`, leído aparte del catálogo (K-09), desempata. Sin
 *  esa señal (`null`, catálogo caído o backend viejo) se degrada al texto de "nunca conectada", que
 *  ya era correcto para ese caso y es el menos alarmante de los dos ante la duda. */
function PanelCalendario({
  estado,
  calendario,
  estadoConexion,
}: {
  estado: EstadoLista;
  calendario: CalendarioMiDia | null;
  estadoConexion: EstadoConexion | null;
}) {
  if (estado !== 'ok' || calendario == null) return null;

  if (!calendario.conectado) {
    if (estadoConexion === 'caido') {
      return (
        <p className="midia-screen__calendario-invitacion" data-testid="midia-calendario-caida">
          Se cayó la conexión con Google Calendar. Reconectala en Ajustes → Apps para volver a ver tus eventos de hoy.
        </p>
      );
    }
    return (
      <p className="midia-screen__calendario-invitacion" data-testid="midia-calendario-no-conectado">
        Conectá Google Calendar en Ajustes → Apps para ver acá tus eventos de hoy.
      </p>
    );
  }

  if (calendario.eventos.length === 0) {
    return (
      <p className="midia-screen__calendario-invitacion" data-testid="midia-calendario-vacio">
        Sin eventos en tu calendario hoy.
      </p>
    );
  }

  return (
    <div className="midia-screen__calendario" data-testid="midia-calendario">
      {calendario.eventos.map((ev: EventoCalendario) => {
        const hora = horaDeEvento(ev.inicioCrudo);
        return (
          <div key={ev.id} className="midia-screen__calendario-evento" data-testid={`midia-calendario-evento-${ev.id}`}>
            {hora != null && <span className="midia-screen__calendario-hora">{hora}</span>}
            <span className="midia-screen__calendario-titulo">{ev.titulo}</span>
          </div>
        );
      })}
    </div>
  );
}

function TarjetaMiDiaRow({
  tarjeta,
  expandida,
  etiquetaAvanzar,
  onPress,
  onAvanzar,
  preguntando,
  onBorrar,
  onConfirmarBorrado,
  onNoBorrar,
}: {
  tarjeta: TarjetaMiDia;
  expandida: boolean;
  /** `null` en la solapa "hecha": no hay siguiente, sólo se puede borrar. */
  etiquetaAvanzar: string | null;
  onPress: () => void;
  onAvanzar: () => void;
  preguntando: boolean;
  /** Sólo pregunta: el que borra es `onConfirmarBorrado`. */
  onBorrar: () => void;
  onConfirmarBorrado: () => void;
  onNoBorrar: () => void;
}) {
  // H12/DETALLEKV: la fecha y el importe los decide la regla y llegan ya formateados en `presentacion`
  // (`prosa` + `kv`); esta tarjeta ya no lee `monto`/`fecha` (ninguna regla los escribía). «Cliente» se queda
  // mientras `texto` no nombre la entidad (contrato H12 §5).
  const presentacion = tarjeta.presentacion ?? null;
  const prosa = presentacion?.prosa ?? null;
  const detalle = [tarjeta.cliente, ...(presentacion?.kv.map((f) => `${f.k}: ${f.v}`) ?? [])]
    .filter((x): x is string => x != null && x !== '')
    .join(' · ');

  return (
    <div className="midia-tarjeta" data-testid={`midia-tarjeta-${tarjeta.id}`}>
      <button
        type="button"
        className="midia-tarjeta__texto"
        onClick={onPress}
        aria-expanded={expandida}
        aria-label={expandida ? `${tarjeta.texto}, contraer` : `${tarjeta.texto}, expandir`}
      >
        <p className={`midia-tarjeta__frase${expandida ? '' : ' midia-tarjeta__frase--clamp'}`}>{tarjeta.texto}</p>
        {expandida && prosa != null && (
          <p className="midia-tarjeta__prosa" data-testid={`midia-tarjeta-${tarjeta.id}-prosa`}>
            {prosa}
          </p>
        )}
        {expandida && tarjeta.verbo != null && (
          <p className="midia-tarjeta__verbo" data-testid={`midia-tarjeta-${tarjeta.id}-verbo`}>
            {tarjeta.verbo}
          </p>
        )}
        {expandida && detalle !== '' && (
          <p className="midia-tarjeta__detalle" data-testid={`midia-tarjeta-${tarjeta.id}-detalle`}>
            {detalle}
          </p>
        )}
      </button>

      <div className="midia-tarjeta__acciones">
        {etiquetaAvanzar != null && (
          <Button variant="primary" onClick={onAvanzar} data-testid={`midia-tarjeta-${tarjeta.id}-avanzar`}>
            {etiquetaAvanzar}
          </Button>
        )}
        <Button variant="danger" onClick={onBorrar} data-testid={`midia-tarjeta-${tarjeta.id}-borrar`}>
          Borrar
        </Button>
      </div>
      {preguntando && <PreguntaBorrar id={tarjeta.id} onSi={onConfirmarBorrado} onNo={onNoBorrar} />}
    </div>
  );
}

/** La pregunta antes de borrar, dentro de la tarjeta. Los botones esperan, contra el doble clic. */
function PreguntaBorrar({ id, onSi, onNo }: { id: string; onSi: () => void; onNo: () => void }) {
  const [quieta, setQuieta] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setQuieta(true), ACOMODAR_MS);
    return () => clearTimeout(t);
  }, []);
  return (
    <div className="midia-tarjeta__pregunta" data-testid={`midia-tarjeta-${id}-borrar-confirmar`}>
      <p className="midia-tarjeta__frase">¿Borramos esta tarjeta? No se puede deshacer.</p>
      <div className="midia-tarjeta__acciones">
        <Button variant="danger" onClick={onSi} disabled={!quieta} data-testid={`midia-tarjeta-${id}-borrar-si`}>
          Sí, borrar
        </Button>
        <Button variant="ghost" onClick={onNo} disabled={!quieta} data-testid={`midia-tarjeta-${id}-borrar-no`}>
          No
        </Button>
      </div>
    </div>
  );
}
