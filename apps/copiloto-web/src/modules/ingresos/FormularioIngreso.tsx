import { type FormEvent, useEffect, useRef, useState } from 'react';

import {
  completarIngreso,
  diferenciasDeIngreso,
  esResultadoIncierto,
  type CambiosIngreso,
  formatearFechaCorta,
  formatearImporte,
  decimalParaEditar,
  esDecimal,
  normalizarDecimal,
  registrarIngreso,
  releerIngreso,
  type FaltanteIngreso,
  type Ingreso,
  type OrigenIngreso,
  textoDeFalloAlGuardar,
} from '@copiloto/core';

import { Button, useFocoAlMontar } from '../../design-system';
import { generarId } from '../../util/id';
import { recienCerradaUnaPregunta, useBorrador, useTarjetaMontada, type Resultado } from '../chat/tarjetasMontadas';

/** Cómo se le pide cada dato que faltó, en el idioma del emprendedor — mismo texto que
 *  `apps/mobile/src/modules/ingresos/FormularioIngreso.tsx` (`COMO_SE_PIDE`). */
const COMO_SE_PIDE: Record<FaltanteIngreso, string> = {
  cliente: 'de quién',
  medio: 'cómo te pagaron',
  concepto: 'por qué trabajo',
};

/**
 * Valores de arranque de un ingreso DICTADO — mismo criterio que `ValoresInicialesGasto`. `fecha` es
 * silenciosa: viaja al guardar pero no tiene campo propio en este formulario (el motor ya resolvió lo
 * dictado — omitirla haría que el backend ponga "hoy").
 */
export interface ValoresInicialesIngreso {
  monto?: string;
  cliente?: string;
  medio?: string;
  concepto?: string;
  fecha?: string;
}

export interface FormularioIngresoProps {
  iniciales?: ValoresInicialesIngreso;
  /**
   * El `id` del `ChatMessage` que trae la card (IDEMINGCLI, mismo mecanismo que `mensajeId` de
   * `FormularioGasto`). Si viene, la idem-key del POST se DERIVA de él (`ingreso:<id>`) en vez de
   * nacer con `generarId()` en cada montaje: un remonte con el POST en vuelo reenvía la MISMA clave.
   */
  mensajeId?: string;
  origen?: OrigenIngreso;
  onGuardado: (ingreso: Ingreso) => void;
  onCancelar: () => void;
  /**
   * Botón "Así está bien" del aviso post-guardado (`ingreso-listo`) — se pisa APARTE de `onCancelar`
   * porque, a diferencia de éste, se dispara con el ingreso YA guardado (sólo declina completar los
   * datos opcionales). Tratarlo como cancelar es lo que hacía mobile (mismo botón → `onCancelar`) y
   * es un bug real: un caller con estado terminal propio (la card web) mostraba "no se guardó" sobre
   * un ingreso que sí estaba en la base — medido en vivo contra prod, 2026-08-12. Opcional: sin
   * proveerlo cae a `onCancelar`, que es lo que ya hacía `IngresosScreen` (ahí "así está bien" y
   * "cancelar" llevan al mismo lugar — el listado — así que el default preserva su comportamiento).
   */
  onListo?: () => void;
  /** Sólo en la card del chat: el guardado sin confirmar vive en el mensaje, para que sobreviva a recargar. */
  altaSinConfirmar?: boolean;
  onAltaSinConfirmar?: (sinConfirmar: boolean) => void;
  /** «Cancelar» con un guardado sin confirmar: no se puede decir que no se anotó. */
  onEnDuda?: () => void;
  /** La card que la corrigió hereda la clave de reintento de la primera. */
  idClave?: string;
}

/**
 * Port de `apps/mobile/src/modules/ingresos/FormularioIngreso.tsx` — MISMA lógica de negocio:
 * sólo el monto es obligatorio, el duplicado (409) se pregunta ANTES de guardar y corta el guardado,
 * lo que faltó se avisa DESPUÉS con el ingreso ya guardado y se completa con `completarIngreso`
 * (PATCH sobre el mismo registro, nunca uno nuevo). Ver ese archivo para el porqué de cada regla.
 */
export function FormularioIngreso({
  iniciales,
  origen,
  onGuardado,
  onCancelar,
  onListo,
  mensajeId,
  altaSinConfirmar = false,
  onAltaSinConfirmar,
  onEnDuda,
  idClave,
}: FormularioIngresoProps) {
  const foco = useFocoAlMontar<HTMLFormElement>();
  const [monto, setMonto] = useBorrador(mensajeId, 'monto', decimalParaEditar(iniciales?.monto ?? ''));
  const [cliente, setCliente] = useBorrador(mensajeId, 'cliente_nombre', iniciales?.cliente ?? '');
  const [medio, setMedio] = useBorrador(mensajeId, 'medio', iniciales?.medio ?? '');
  const [concepto, setConcepto] = useBorrador(mensajeId, 'concepto', iniciales?.concepto ?? '');
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [duplicado, setDuplicado] = useState<{ mensaje: string; candidato: Ingreso | null } | null>(null);
  const [guardado, setGuardado] = useState<Ingreso | null>(null);

  /** Misma clave por gesto que el mobile: conservada entre reintentos, descartada sólo al guardar. */
  const claveGesto = useRef<string | null>(null);

  /**
   * E1.111 — tras un resultado incierto el reintento lleva la misma clave y el servidor devuelve la
   * fila del primer intento sin compararla: se corrige antes de decir que se anotó.
   */
  const incierto = useRef(altaSinConfirmar);
  // El estado `enviando` llega un redibujo tarde: el candado corta el segundo pedido del mismo turno.
  const candado = useRef(false);
  /** Lo que se mandó con esta clave: si siempre fue lo mismo, no hay nada que comparar. */
  const mandados = useRef(new Set<string>());
  /** Campos de una corrección que salió y no se sabe cómo terminó. */
  const dudas = useRef(new Set<keyof CambiosIngreso>());
  /** La fila que ya está guardada y todavía no se terminó de corregir. */
  const yaCreado = useRef<Ingreso | null>(null);
  const sinConfirmar = useRef(false);
  const releyendo = useRef(false);
  /** Los campos que la persona tocó: en la tarjeta del chat, lo único que puede corregir la fila. */
  const tocados = useRef(new Set<keyof CambiosIngreso>());
  /** Los que salieron escritos desde acá: sólo ésos se pueden vaciar. */
  const conTexto = useRef(new Set<keyof CambiosIngreso>());
  function escribirCampo(campo: keyof CambiosIngreso, poner: (v: string) => void) {
    return (v: string) => {
      tocados.current.add(campo);
      poner(v);
    };
  }
  /** Lo que la persona no decidió se muestra como está guardado. */
  function mostrarLoGuardado(fila: Ingreso, decididos: ReadonlySet<keyof CambiosIngreso>) {
    if (!decididos.has('monto')) setMonto(decimalParaEditar(fila.monto ?? ''));
    if (!decididos.has('clienteNombre')) setCliente(fila.clienteNombre ?? '');
    if (!decididos.has('medio')) setMedio(fila.medio ?? '');
    if (!decididos.has('concepto')) setConcepto(fila.concepto ?? '');
  }
  const vivo = useRef(true);
  useEffect(() => {
    vivo.current = true;
    return () => { vivo.current = false; };
  }, []);

  function confirmado(ingreso: Ingreso) {
    claveGesto.current = null;
    yaCreado.current = null;
    sinConfirmar.current = false;
    incierto.current = false;
    mandados.current.clear();
    dudas.current.clear();
    setDuplicado(null);
    setGuardado(ingreso);
    onGuardado(ingreso);
  }

  /** Cancelar cuando ya se sabe que quedó guardado avisa lo que quedó, no que no se anotó. */
  async function cancelar() {
    const creado = yaCreado.current;
    if (creado == null) {
      if (onEnDuda != null && candado.current) {
        setError('Esperá: se está guardando.');
        return;
      }
      if (onEnDuda != null && incierto.current) {
        onEnDuda();
        return;
      }
      onCancelar();
      return;
    }
    let quedo = creado;
    // Con una corrección sin confirmar, lo que se sabía antes de mandarla puede ya no ser cierto.
    if (sinConfirmar.current) {
      if (enviando || releyendo.current) return;
      releyendo.current = true;
      const fila = await releerIngreso(creado.id);
      releyendo.current = false;
      if (fila === undefined) {
        // La card deja escrito lo que se le avise; la pantalla sólo vuelve a la lista.
        if (mensajeId != null) setError('No pudimos confirmar qué quedó guardado. Probá de nuevo.');
        else if (vivo.current) onCancelar();
        return;
      }
      // El listado no dice qué faltó.
      quedo = { ...fila, falta: creado.falta };
    }
    onGuardado(quedo);
    (onListo ?? onCancelar)();
  }

  /** «Es el mismo»: si el candidato es la fila que se estaba corrigiendo, ya trae lo guardado. */
  function esElMismo() {
    const creado = yaCreado.current;
    const candidato = duplicado?.candidato;
    if (creado == null || candidato == null || candidato.id !== creado.id) {
      void cancelar();
      return;
    }
    onGuardado({ ...candidato, falta: creado.falta });
    (onListo ?? onCancelar)();
  }

  async function corregirAlta(creado: Ingreso, cambios: CambiosIngreso): Promise<Resultado> {
    yaCreado.current = creado;
    for (const campo of Object.keys(cambios)) dudas.current.add(campo as keyof CambiosIngreso);
    setDuplicado(null);
    // `creado` se acaba de leer: hasta que la corrección conteste, no se sabe cómo quedó.
    sinConfirmar.current = true;
    let res;
    try {
      res = await completarIngreso(creado.id, cambios);
    } catch (e) {
      if (!esResultadoIncierto(e)) sinConfirmar.current = false;
      throw e;
    }
    if (res.status === 'ok') {
      confirmado(res.ingreso);
      return { estado: 'guardado' };
    }
    if (res.status === 'no_encontrado') {
      yaCreado.current = null;
      setError('No pudimos anotarlo. Probá de nuevo.');
      return { estado: 'fallo', motivo: 'No pudimos anotarlo. Probá de nuevo.' };
    }
    setError('No pudimos confirmar si se guardó. Probá de nuevo.');
    return { estado: 'en_duda' };
  }

  async function guardar(event: FormEvent | null, confirmarDuplicado = false): Promise<Resultado> {
    event?.preventDefault();
    if (candado.current || enviando || releyendo.current) return { estado: 'en_curso' };
    if (guardado != null) return { estado: 'guardado' };
    if (duplicado != null && !confirmarDuplicado) return { estado: 'pregunta', texto: duplicado.mensaje };
    const fallo = (motivo: string): Resultado => {
      setError(motivo);
      return { estado: 'fallo', motivo };
    };
    const dudoso = (motivo: string): Resultado => {
      incierto.current = true;
      setError(motivo);
      return { estado: 'en_duda' };
    };
    /** El servidor dijo que no: la marca se borra sólo si no había una duda de antes. */
    const rechazado = () => {
      if (!incierto.current) onAltaSinConfirmar?.(false);
    };
    const crudo = monto.trim();
    if (crudo === '') return fallo('Escribí cuánto te pagaron.');
    if (!esDecimal(crudo)) return fallo('Revisá el monto: escribilo como 1.500,50.');
    candado.current = true;
    onAltaSinConfirmar?.(true);
    const importe = normalizarDecimal(crudo);
    setEnviando(true);
    setError(null);
    const clave = claveGesto.current ?? (mensajeId != null ? `ingreso:${idClave ?? mensajeId}` : generarId());
    claveGesto.current = clave;
    const pedido = {
      monto: importe,
      ...(origen !== undefined ? { origen } : {}),
      ...(cliente.trim() !== '' ? { clienteNombre: cliente.trim() } : {}),
      ...(medio.trim() !== '' ? { medio: medio.trim() } : {}),
      ...(concepto.trim() !== '' ? { concepto: concepto.trim() } : {}),
      ...(iniciales?.fecha !== undefined ? { fecha: iniciales.fecha } : {}),
    };
    mandados.current.add(JSON.stringify(pedido));
    const tocadosAlEnviar = new Set(tocados.current);
    for (const campo of ['clienteNombre', 'medio', 'concepto'] as const) {
      if (campo in pedido) conTexto.current.add(campo);
    }
    try {
      const res = await registrarIngreso({
        ...pedido,
        idemKey: clave,
        ...(confirmarDuplicado ? { confirmarDuplicado: true } : {}),
      });
      if (res.status === 'ok') {
        // Con el formulario cerrado no se escribe: quien escucha relee.
        // Con la clave derivada del mensaje se compara siempre: la tarjeta redibujada no sabe si ya mandó.
        if (vivo.current && (mensajeId != null || (incierto.current && mandados.current.size > 1))) {
          const cambios = diferenciasDeIngreso(
            res.ingreso,
            { monto: crudo, medio, clienteNombre: cliente, concepto },
            dudas.current,
            mensajeId != null ? { campos: tocadosAlEnviar, conTexto: conTexto.current } : undefined,
          );
          // Una fila ya corregida no se pisa en pantalla con lo dictado.
          if (mensajeId != null) {
            // Vaciar sin haber mandado nunca ese dato no lo borra: se vuelve a mostrar el guardado.
            const decididos = new Set(tocados.current);
            for (const campo of tocadosAlEnviar) {
              if (campo !== 'monto' && !(campo in pedido) && !conTexto.current.has(campo)) decididos.delete(campo);
            }
            mostrarLoGuardado(res.ingreso, decididos);
          }
          if (Object.keys(cambios).length > 0) {
            return await corregirAlta(res.ingreso, cambios);
          }
        }
        confirmado(res.ingreso);
        return { estado: 'guardado' };
      }
      if (res.status === 'posible_duplicado') {
        rechazado();
        setDuplicado({ mensaje: res.mensaje, candidato: res.candidato });
        return { estado: 'pregunta', texto: res.mensaje };
      }
      if (res.status === 'rechazado') {
        rechazado();
        return fallo(res.motivo);
      }
      // Tras un alta, `core` convierte en `no_disponible` una respuesta ilegible: pudo haber guardado.
      return dudoso('No pudimos anotarlo. Probá de nuevo.');
    } catch (e) {
      if (esResultadoIncierto(e)) return dudoso(textoDeFalloAlGuardar(e) ?? '');
      rechazado();
      return fallo(textoDeFalloAlGuardar(e) ?? '');
    } finally {
      candado.current = false;
      setEnviando(false);
    }
  }

  useTarjetaMontada(mensajeId, { guardar: () => guardar(null), descartar: () => void cancelar() });
  const tocarCancelar = () => {
    if (!recienCerradaUnaPregunta()) void cancelar();
  };

  async function completar() {
    if (guardado == null || enviando) return;
    setEnviando(true);
    setError(null);
    try {
      const res = await completarIngreso(guardado.id, {
        ...(cliente.trim() !== '' ? { clienteNombre: cliente.trim() } : {}),
        ...(medio.trim() !== '' ? { medio: medio.trim() } : {}),
        ...(concepto.trim() !== '' ? { concepto: concepto.trim() } : {}),
      });
      if (res.status === 'ok') {
        setGuardado(res.ingreso);
        onGuardado(res.ingreso);
        return;
      }
      setError('No pudimos completarlo. Probá de nuevo.');
    } catch (e) {
      setError(textoDeFalloAlGuardar(e));
    } finally {
      setEnviando(false);
    }
  }

  const faltan = guardado?.falta ?? null;
  /** Guardado y sin nada para completar: ya no hay botón que guarde lo que se escriba. */
  const cerrado = guardado != null && (faltan == null || faltan.length === 0);

  return (
    <form ref={foco} className="formulario-ingreso" data-testid="formulario-ingreso" onSubmit={(e) => void guardar(e)}>
      <label className="formulario-ingreso__campo">
        <span className="formulario-ingreso__etiqueta">Cuánto te pagaron</span>
        <input
          data-testid="ingreso-monto"
          type="text"
          inputMode="decimal"
          value={monto}
          onChange={(e) => escribirCampo('monto', setMonto)(e.target.value)}
          placeholder="85000"
          disabled={enviando || guardado != null}
        />
      </label>

      <label className="formulario-ingreso__campo">
        <span className="formulario-ingreso__etiqueta">De quién (opcional)</span>
        <input
          data-testid="ingreso-cliente"
          type="text"
          maxLength={120}
          value={cliente}
          onChange={(e) => escribirCampo('clienteNombre', setCliente)(e.target.value)}
          placeholder="ej.: Panadería La Esquina"
          disabled={enviando || cerrado}
        />
      </label>

      <label className="formulario-ingreso__campo">
        <span className="formulario-ingreso__etiqueta">Cómo te pagaron (opcional)</span>
        <input
          data-testid="ingreso-medio"
          type="text"
          maxLength={40}
          value={medio}
          onChange={(e) => escribirCampo('medio', setMedio)(e.target.value)}
          placeholder="ej.: efectivo"
          disabled={enviando || cerrado}
        />
      </label>

      <label className="formulario-ingreso__campo">
        <span className="formulario-ingreso__etiqueta">Por qué trabajo (opcional)</span>
        <input
          data-testid="ingreso-concepto"
          type="text"
          maxLength={200}
          value={concepto}
          onChange={(e) => escribirCampo('concepto', setConcepto)(e.target.value)}
          placeholder="ej.: pintura del local"
          disabled={enviando || cerrado}
        />
      </label>

      {duplicado != null && (
        <div className="formulario-ingreso__aviso" data-testid="ingreso-duplicado" role="alert">
          <p>{duplicado.mensaje}</p>
          {duplicado.candidato != null && (
            <p className="formulario-ingreso__aviso-candidato" data-testid="ingreso-duplicado-candidato">
              {duplicado.candidato.monto != null ? formatearImporte(duplicado.candidato.monto) : 'Sin monto'}
              {/* H-A4-6: `fecha` llega "YYYY-MM-DD" (sin hora) del backend — ISO crudo si se pinta tal cual. */}
              {duplicado.candidato.fecha != null ? ` · ${formatearFechaCorta(duplicado.candidato.fecha)}` : ''}
              {duplicado.candidato.clienteNombre != null ? ` · ${duplicado.candidato.clienteNombre}` : ''}
            </p>
          )}
          <div className="formulario-ingreso__acciones">
            <Button
              onClick={() => void guardar(null, true)}
              disabled={enviando}
              data-testid="ingreso-confirmar-duplicado"
            >
              Es otro cobro, anotalo
            </Button>
            <Button variant="cancel" onClick={esElMismo} data-testid="ingreso-descartar-duplicado">
              Es el mismo
            </Button>
          </div>
        </div>
      )}

      {guardado != null && faltan != null && faltan.length > 0 && (
        <div className="formulario-ingreso__aviso" data-testid="ingreso-falta">
          <p>
            Anotado. No me dijiste {faltan.map((f) => COMO_SE_PIDE[f]).join(', ')} — si querés, completalo
            arriba y guardá de nuevo.
          </p>
          <div className="formulario-ingreso__acciones">
            <Button onClick={() => void completar()} disabled={enviando} data-testid="ingreso-completar">
              {enviando ? 'Guardando…' : 'Completar'}
            </Button>
            <Button variant="cancel" onClick={onListo ?? onCancelar} data-testid="ingreso-listo">
              Así está bien
            </Button>
          </div>
        </div>
      )}

      {guardado != null && faltan != null && faltan.length === 0 && (
        <p className="formulario-ingreso__completo" data-testid="ingreso-completo">
          Anotado, con todos los datos.
        </p>
      )}

      {error != null && (
        <p className="formulario-ingreso__error" data-testid="ingreso-error" role="alert">
          {error}
        </p>
      )}

      {guardado == null && duplicado == null && (
        <div className="formulario-ingreso__acciones" data-testid="ingreso-acciones">
          <Button type="button" variant="cancel" onClick={tocarCancelar} data-testid="ingreso-cancelar">
            Cancelar
          </Button>
          <Button type="submit" disabled={enviando} data-testid="ingreso-guardar">
            {enviando ? 'Anotando…' : 'Anotar que me pagaron'}
          </Button>
        </div>
      )}
    </form>
  );
}
