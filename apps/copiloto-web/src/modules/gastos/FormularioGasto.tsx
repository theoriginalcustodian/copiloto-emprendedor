import { type FormEvent, useEffect, useRef, useState, type ReactNode } from 'react';

import {
  ApiError,
  AVISO_FECHA_NO_LEIDA,
  avisoFechaGasto,
  avisoMontoLeido,
  cambiosDeGasto,
  CATEGORIAS_GASTO,
  corregirGasto,
  crearGasto,
  ETIQUETA_CATEGORIA,
  ETIQUETA_ORIGEN_GASTO,
  decimalParaEditar,
  esDecimal,
  esDecimalPositivo,
  esResultadoIncierto,
  fechaParaConfirmar,
  hoyArgentinaISO,
  normalizarDecimal,
  preguntaGastoParecido,
  type CambiosGasto,
  type CategoriaGasto,
  type Gasto,
  type OrigenGasto,
} from '@copiloto/core';

import { Button, useFocoAlMontar } from '../../design-system';
import { generarId } from '../../util/id';
import {
  anotarPreguntaCerrada,
  recienCerradaUnaPregunta,
  useBorrador,
  useTarjetaMontada,
  type Resultado,
  useALaVista,
} from '../chat/tarjetasMontadas';
import { ACOMODAR_MS } from '../ingresos/TarjetaIngreso';
import { LoLeidoDelTicket } from './LoLeidoDelTicket';

/**
 * Port de `apps/mobile/src/modules/gastos/FormularioGasto.tsx` — MISMA validación (sólo el monto es
 * obligatorio, la condición de habilitado replica la del backend a propósito, ver ese archivo) y
 * MISMO body armado (opcionales vacíos no se mandan). Sólo cambia la capa de presentación:
 * `<input>`/`<select>` nativos de HTML en vez de los primitivos glass de RN.
 *
 * `iniciales` (contrato `cards-propuesto-web`, 2026-08-12): precarga desde `gasto_propuesto` —
 * mismo mecanismo que `ValoresInicialesPresupuesto` de `FormularioPresupuesto`. `montoSugerido` es
 * la lectura del OCR (origen `'foto'`): carga el campo del monto, con un aviso para que se revise.
 */
export interface ValoresInicialesGasto {
  monto?: string;
  categoria?: CategoriaGasto;
  proveedor?: string;
  medioPago?: string;
  descripcion?: string;
  fecha?: string;
  /** Lo que leyó el OCR: carga el campo si `monto` viene vacío. Ver `Gasto.montoSugerido`. */
  montoSugerido?: string;
  /** Lo impreso en el ticket, para «Ver lo que leímos». */
  renglones?: string[];
  /** `false`: el total leído no aparece entre los renglones. */
  montoVisto?: boolean | null;
  /** `false`: `fecha` no salió del ticket. */
  fechaLeida?: boolean;
}

export interface FormularioGastoProps {
  origen: OrigenGasto;
  iniciales?: ValoresInicialesGasto;
  /**
   * `abierto` es falso si la respuesta llegó con este formulario ya cerrado: quien escucha actualiza
   * los datos y no mueve la pantalla. Se llama igual en los dos casos.
   */
  onCreado: (gasto: Gasto, abierto: boolean) => void;
  onCancelar: () => void;
  /**
   * El `id` del `ChatMessage` que trae la card (IDEM-gasto/BL-V33, mismo mecanismo que `mensajeId`
   * de `FormularioPresupuesto` — ver el docstring mobile de `FormularioGasto` para el porqué). Si
   * viene, la `idemKey` se deriva de él en vez de nacer con el montaje.
   */
  mensajeId?: string;
  /** Sólo en la card del chat: el guardado sin confirmar vive en el mensaje, para que sobreviva a recargar. */
  altaSinConfirmar?: boolean;
  onAltaSinConfirmar?: (sinConfirmar: boolean) => void;
  /** «Cancelar» con un guardado sin confirmar: no se puede decir que no se anotó. */
  onEnDuda?: () => void;
  /** La card que la corrigió hereda la clave de reintento de la primera. */
  idClave?: string;
  /** Con un gasto, el formulario lo CORRIGE en vez de dar de alta otro. */
  corrige?: Gasto;
  /** La corrección dio 404: el gasto ya no existe. */
  onNoEncontrado?: (abierto: boolean) => void;
  /**
   * El servidor pudo haber guardado y hay que volver a leer: se cancela después de un resultado
   * incierto, o el resultado incierto llega con el formulario ya cerrado.
   */
  onReleer?: () => void;
  /**
   * Por `id` de gasto, los campos del último pedido de corrección que salió. Lo comparte quien monta
   * varios formularios: así, cerrar y volver a «Corregir» no olvida un pedido sin confirmar.
   */
  enDuda?: Map<number, Set<keyof CambiosGasto>>;
}

/** Se dice al salir del campo: el botón queda deshabilitado y sin esto no se sabría por qué. */
const AVISO_MONTO = 'Revisá el monto: escribilo como 1.500,50.';

/** Una pregunta antes de guardar, en el lugar de los botones. Esperan a que termine de acomodarse. */
function PreguntaEnBotones({ texto, botones }: { texto: string; botones: (quieta: boolean) => ReactNode }) {
  const caja = useALaVista<HTMLDivElement>(texto);
  const [quieta, setQuieta] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setQuieta(true), ACOMODAR_MS);
    return () => clearTimeout(t);
  }, []);
  return (
    <div ref={caja} className="formulario-gasto__pregunta-caja">
      <p className="formulario-gasto__pregunta" role="alert">
        {texto}
      </p>
      <div className="formulario-gasto__acciones">{botones(quieta)}</div>
    </div>
  );
}

export function FormularioGasto({
  origen,
  iniciales,
  onCreado,
  onCancelar,
  mensajeId,
  corrige,
  onNoEncontrado,
  onReleer,
  enDuda,
  altaSinConfirmar = false,
  onAltaSinConfirmar,
  onEnDuda,
  idClave,
}: FormularioGastoProps) {
  const foco = useFocoAlMontar<HTMLFormElement>();
  // La foto manda `monto` vacío y el total leído aparte: el campo nace con ese total.
  const montoInicial = decimalParaEditar(iniciales?.monto || iniciales?.montoSugerido || '');
  const [monto, setMonto] = useBorrador(mensajeId, 'monto', corrige != null ? decimalParaEditar(corrige.monto) : montoInicial);
  const [categoria, setCategoria] = useBorrador<CategoriaGasto>(mensajeId, 'categoria', corrige?.categoria ?? iniciales?.categoria ?? 'otros');
  const [proveedor, setProveedor] = useBorrador(mensajeId, 'proveedor', corrige?.proveedor ?? iniciales?.proveedor ?? '');
  const [medioPago, setMedioPago] = useBorrador(mensajeId, 'medio_pago', corrige?.medioPago ?? iniciales?.medioPago ?? '');
  const [descripcion, setDescripcion] = useBorrador(mensajeId, 'descripcion', corrige?.descripcion ?? iniciales?.descripcion ?? '');
  const [fecha, setFecha] = useBorrador(mensajeId, 'fecha', corrige?.fecha ?? iniciales?.fecha ?? '');
  // Sólo se manda (y se muestra) la fecha que vino con la propuesta: en el alta a mano la pone el backend.
  const fechaPropuesta = corrige == null && iniciales?.fecha !== undefined;
  const conFecha = corrige != null || fechaPropuesta;
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // IDEM-gasto/BL-V33: misma derivación que el mobile — ver el docstring de `mensajeId`.
  const idemKey = useRef(mensajeId != null ? `gasto:${idClave ?? mensajeId}` : generarId());

  // El estado `guardando` llega un redibujo tarde: el candado corta el segundo toque del mismo turno.
  const candado = useRef(false);
  const incierto = useRef(altaSinConfirmar);
  // Alta ya guardada cuya corrección todavía no salió: cancelar no puede decir que no se anotó.
  const yaCreado = useRef<Gasto | null>(null);
  const [dudasPropias] = useState(() => new Map<number, Set<keyof CambiosGasto>>());
  const dudas = enDuda ?? dudasPropias;
  const vivo = useRef(true);
  useEffect(() => {
    vivo.current = true;
    return () => { vivo.current = false; };
  }, []);

  // Se avisa y se deja guardar: puede ser un pago ya agendado o un ticket del mes pasado.
  const fechaSinLeer = corrige == null && iniciales?.fechaLeida === false && fecha === iniciales.fecha;
  const avisoFecha = conFecha
    ? [fechaSinLeer ? AVISO_FECHA_NO_LEIDA : null, avisoFechaGasto(fecha, hoyArgentinaISO(Date.now()))]
        .filter(Boolean)
        .join(' ') || null
    : null;
  // El aviso del total leído vale mientras el campo tiene lo que salió de la foto.
  const avisoMonto =
    corrige == null && iniciales?.montoSugerido != null && monto === decimalParaEditar(iniciales.montoSugerido)
      ? avisoMontoLeido(iniciales.montoVisto)
      : null;

  const puedeGuardar = esDecimalPositivo(monto) && !guardando && (!conFecha || fecha !== '');

  // La fecha que trajo la propuesta y nadie cambió se pregunta antes de guardar si es dudosa.
  const [preguntada, setPreguntada] = useState<string | null>(null);
  const confirmada = useRef<string | null>(null);
  const dudaDeFecha = () =>
    fechaPropuesta && fecha === iniciales?.fecha && confirmada.current !== fecha
      ? fechaParaConfirmar(fecha, hoyArgentinaISO(Date.now()))
      : null;
  const pregunta = preguntada === fecha ? dudaDeFecha() : null;
  // El servidor avisó que hay uno parecido.
  const [parecido, setParecido] = useState<string | null>(null);
  // Al irse la pregunta, «Cancelar» queda debajo del dedo: no toma el segundo toque.
  const cerrarPregunta = () => {
    anotarPreguntaCerrada();
    setPreguntada(null);
    setParecido(null);
  };

  function liberar(mensaje: string | null) {
    candado.current = false;
    setGuardando(false);
    setError(mensaje);
  }

  function fallo(motivo: string): Resultado {
    liberar(motivo);
    return { estado: 'fallo', motivo };
  }

  /** Sin respuesta no se sabe si quedó. */
  function sinConfirmar(): Resultado {
    incierto.current = true;
    liberar('No pudimos confirmar si se guardó. Probá de nuevo.');
    return { estado: 'en_duda' };
  }

  /** El servidor dijo que no: la marca se borra sólo si no había una duda de antes. */
  function rechazado() {
    if (!incierto.current) onAltaSinConfirmar?.(false);
  }

  function salirDelMonto() {
    if (normalizarDecimal(monto) !== '' && !esDecimal(monto)) setError(AVISO_MONTO);
    else setError((actual) => (actual === AVISO_MONTO ? null : actual));
  }

  function tocarCancelar() {
    if (!recienCerradaUnaPregunta()) cancelar();
  }

  /** «Cancelar» de la card y «no» escrito o hablado. */
  function cancelar() {
    if (onEnDuda != null && yaCreado.current == null) {
      if (candado.current) {
        setError('Esperá: se está guardando.');
        return;
      }
      if (incierto.current) {
        onEnDuda();
        return;
      }
    }
    if (incierto.current) onReleer?.();
    if (yaCreado.current != null) onCreado(yaCreado.current, true);
    else onCancelar();
  }

  /** Lo escrito, con la forma que compara `cambiosDeGasto`. */
  const escrito = (fechaEscrita: string) =>
    ({ monto, fecha: fechaEscrita, categoria, proveedor, medioPago, descripcion });

  /** Manda la corrección anotando antes sus campos: sin respuesta todavía, ya están en duda. */
  function mandarCorreccion(id: number, cambios: CambiosGasto) {
    dudas.set(id, new Set(Object.keys(cambios) as (keyof CambiosGasto)[]));
    return corregirGasto(id, cambios);
  }

  /**
   * El reintento de un alta devolvió el gasto del primer intento y no es lo que está escrito: se
   * corrige antes de avisar.
   */
  async function corregirAlta(creado: Gasto, cambios: CambiosGasto): Promise<Resultado> {
    yaCreado.current = creado;
    try {
      const res = await mandarCorreccion(creado.id, cambios);
      if (res.status === 'ok') {
        onCreado(res.gasto, vivo.current);
        return { estado: 'guardado' };
      }
      if (res.status === 'no_encontrado') yaCreado.current = null;
      const resultado = fallo(res.status === 'no_disponible'
        ? 'Todavía no se puede corregir gastos en tu copiloto.'
        : 'No pudimos guardar el gasto.');
      if (!vivo.current) onReleer?.();
      return resultado;
    } catch (err) {
      const resultado = esResultadoIncierto(err)
        ? sinConfirmar()
        : fallo((err instanceof ApiError && err.detail) || 'No pudimos guardar el gasto.');
      if (!vivo.current) onReleer?.();
      return resultado;
    }
  }

  async function corregir(original: Gasto): Promise<Resultado> {
    const cambios = cambiosDeGasto(original, escrito(fecha), dudas.get(original.id));
    if (Object.keys(cambios).length === 0) {
      onCreado(original, true);
      return { estado: 'guardado' };
    }
    try {
      const res = await mandarCorreccion(original.id, cambios);
      if (res.status === 'ok') {
        onCreado(res.gasto, vivo.current);
        return { estado: 'guardado' };
      }
      if (res.status === 'no_disponible') return fallo('Todavía no se puede corregir gastos en tu copiloto.');
      liberar(null);
      onNoEncontrado?.(vivo.current);
      return { estado: 'fallo', motivo: 'El gasto ya no existe.' };
    } catch (err) {
      if (esResultadoIncierto(err)) {
        const resultado = sinConfirmar();
        if (!vivo.current) onReleer?.();
        return resultado;
      }
      return fallo((err instanceof ApiError && err.detail) || 'No pudimos guardar el gasto.');
    }
  }

  function alEnviar(event: FormEvent) {
    event.preventDefault();
    void guardar();
  }

  function confirmarFecha() {
    confirmada.current = fecha;
    cerrarPregunta();
    void guardar();
  }

  async function guardar(confirmarDuplicado = false): Promise<Resultado> {
    if (candado.current) return { estado: 'en_curso' };
    if (parecido != null && !confirmarDuplicado) return { estado: 'pregunta', texto: parecido };
    const duda = dudaDeFecha();
    if (duda != null) {
      setPreguntada(fecha);
      return { estado: 'pregunta', texto: duda };
    }
    if (!puedeGuardar) return { estado: 'fallo', motivo: esDecimalPositivo(monto) ? 'Falta la fecha.' : AVISO_MONTO };
    candado.current = true;
    setGuardando(true);
    setError(null);
    if (corrige != null) return corregir(corrige);
    onAltaSinConfirmar?.(true);
    try {
      const res = await crearGasto({
        monto: normalizarDecimal(monto),
        origen,
        categoria,
        ...(proveedor.trim() !== '' ? { proveedor: proveedor.trim() } : {}),
        ...(medioPago.trim() !== '' ? { medioPago: medioPago.trim() } : {}),
        ...(descripcion.trim() !== '' ? { descripcion: descripcion.trim() } : {}),
        ...(fechaPropuesta ? { fecha } : {}),
        ...(iniciales?.montoSugerido !== undefined ? { montoSugerido: iniciales.montoSugerido } : {}),
        idemKey: idemKey.current,
        avisarParecido: true,
        ...(confirmarDuplicado ? { confirmarDuplicado: true } : {}),
      });
      // Después de un alta, «no disponible» puede ser una respuesta que no se entendió: queda en duda.
      if (res.status === 'no_disponible') {
        incierto.current = true;
        liberar('Los gastos todavía no están disponibles en tu copiloto.');
        return { estado: 'en_duda' };
      }
      // Sólo después de un intento sin confirmar: el `repetido` del servidor no alcanza, porque la
      // card del chat repite la clave al remontarse y pisaría lo que ya se corrigió en Gastos.
      if (incierto.current && vivo.current) {
        // Sin campo de fecha (alta a mano) se respeta la del servidor: mandar la vacía sería una corrección mala.
        const escritoAhora = escrito(fechaPropuesta ? fecha : res.gasto.fecha);
        const cambios = cambiosDeGasto(res.gasto, escritoAhora, dudas.get(res.gasto.id));
        if (Object.keys(cambios).length > 0) return corregirAlta(res.gasto, cambios);
      }
      onCreado(res.gasto, vivo.current);
      return { estado: 'guardado' };
    } catch (err) {
      const otro = preguntaGastoParecido(err);
      if (otro != null) {
        rechazado();
        liberar(null);
        setParecido(otro);
        return { estado: 'pregunta', texto: otro };
      }
      // Sin respuesta no se sabe si quedó: el detalle del error no puede decir que falló.
      if (esResultadoIncierto(err)) {
        const resultado = sinConfirmar();
        if (!vivo.current) onReleer?.();
        return resultado;
      }
      rechazado();
      return fallo((err instanceof ApiError && err.detail) || 'No pudimos guardar el gasto.');
    }
  }

  useTarjetaMontada(mensajeId, { guardar: () => guardar(), descartar: cancelar });

  return (
    <form ref={foco} className="formulario-gasto" data-testid="formulario-gasto" onSubmit={alEnviar}>
      {/* BL-C4: de dónde salió lo que se está confirmando. Es lo que le dice al usuario cuánto
          confiar en los valores precargados (una lectura de foto o de voz vs. algo que tipeó él). */}
      {corrige != null ? (
        <h2 className="formulario-gasto__titulo">Corregir el gasto</h2>
      ) : (
        <p className="formulario-gasto__origen" data-testid="gasto-origen" data-origen={origen}>
          {ETIQUETA_ORIGEN_GASTO[origen]}
        </p>
      )}

      <label className="formulario-gasto__campo">
        <span className="formulario-gasto__etiqueta">Cuánto gastaste</span>
        <input
          data-testid="gasto-monto"
          type="text"
          inputMode="decimal"
          value={monto}
          onChange={(e) => setMonto(e.target.value)}
          onBlur={salirDelMonto}
          placeholder="Ej.: 15.000,50"
          disabled={guardando}
        />
      </label>

      {avisoMonto != null && (
        <p className="formulario-gasto__aviso" data-testid="gasto-monto-aviso" role="status">
          {avisoMonto}
        </p>
      )}

      {corrige == null && origen === 'foto' && iniciales != null && <LoLeidoDelTicket leido={iniciales} />}

      {conFecha && (
        <label className="formulario-gasto__campo">
          <span className="formulario-gasto__etiqueta">Fecha</span>
          <input
            data-testid="gasto-fecha"
            type="date"
            required
            value={fecha}
            onChange={(e) => setFecha(e.target.value)}
            disabled={guardando}
          />
        </label>
      )}
      {avisoFecha != null && (
        <p className="formulario-gasto__aviso" data-testid="gasto-fecha-futura" role="status">
          {avisoFecha}
        </p>
      )}

      <label className="formulario-gasto__campo">
        <span className="formulario-gasto__etiqueta">Categoría</span>
        <select
          data-testid="gasto-categoria"
          value={categoria}
          onChange={(e) => setCategoria(e.target.value as CategoriaGasto)}
          disabled={guardando}
        >
          {CATEGORIAS_GASTO.map((c) => (
            <option key={c} value={c}>
              {ETIQUETA_CATEGORIA[c]}
            </option>
          ))}
        </select>
      </label>

      <label className="formulario-gasto__campo">
        <span className="formulario-gasto__etiqueta">Proveedor (opcional)</span>
        <input
          data-testid="gasto-proveedor"
          type="text"
          maxLength={120}
          value={proveedor}
          onChange={(e) => setProveedor(e.target.value)}
          disabled={guardando}
        />
      </label>

      <label className="formulario-gasto__campo">
        <span className="formulario-gasto__etiqueta">Cómo lo pagaste (opcional)</span>
        <input
          data-testid="gasto-medio-pago"
          type="text"
          maxLength={40}
          placeholder="efectivo, transferencia…"
          value={medioPago}
          onChange={(e) => setMedioPago(e.target.value)}
          disabled={guardando}
        />
      </label>

      <label className="formulario-gasto__campo">
        <span className="formulario-gasto__etiqueta">Detalle (opcional)</span>
        <textarea
          data-testid="gasto-descripcion"
          maxLength={500}
          value={descripcion}
          onChange={(e) => setDescripcion(e.target.value)}
          disabled={guardando}
        />
      </label>

      {error != null && (
        <p className="formulario-gasto__error" data-testid="gasto-error" role="alert">
          {error}
        </p>
      )}

      {pregunta != null ? (
        <div data-testid="gasto-fecha-pregunta">
          <PreguntaEnBotones
            texto={pregunta}
            botones={(quieta) => (
              <>
                <Button type="button" variant="cancel" onClick={cerrarPregunta} disabled={!quieta} data-testid="gasto-fecha-cambiarla">
                  Cambiarla
                </Button>
                <Button type="button" onClick={confirmarFecha} disabled={!quieta || !puedeGuardar} data-testid="gasto-fecha-si">
                  Sí, es esa
                </Button>
              </>
            )}
          />
        </div>
      ) : parecido != null ? (
        <div data-testid="gasto-parecido-pregunta">
          <PreguntaEnBotones
            texto={parecido}
            botones={(quieta) => (
              <>
                <Button
                  type="button"
                  variant="cancel"
                  onClick={() => {
                    cerrarPregunta();
                    cancelar();
                  }}
                  disabled={!quieta}
                  data-testid="gasto-parecido-mismo"
                >
                  Es el mismo
                </Button>
                <Button
                  type="button"
                  onClick={() => {
                    cerrarPregunta();
                    void guardar(true);
                  }}
                  disabled={!quieta || !puedeGuardar}
                  data-testid="gasto-parecido-otro"
                >
                  Es otro
                </Button>
              </>
            )}
          />
        </div>
      ) : (
        <div className="formulario-gasto__acciones" data-testid="gasto-acciones">
          <Button type="button" variant="cancel" onClick={tocarCancelar} data-testid="gasto-cancelar">
            Cancelar
          </Button>
          <Button type="submit" disabled={!puedeGuardar} data-testid="gasto-guardar">
            {guardando ? 'Guardando…' : corrige != null ? 'Guardar los cambios' : 'Guardar el gasto'}
          </Button>
        </div>
      )}
    </form>
  );
}
