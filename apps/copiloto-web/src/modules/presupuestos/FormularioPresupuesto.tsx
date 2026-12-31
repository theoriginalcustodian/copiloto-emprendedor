import { type FormEvent, useEffect, useRef, useState } from 'react';

import {
  calcularTotalAproximado,
  crearPresupuesto,
  presupuestoVigente,
  esResultadoIncierto,
  sePuedeReemplazar,
  formatearImporte,
  listarConceptos,
  decimalParaEditar,
  esDecimal,
  normalizarDecimal,
  type Concepto,
  type NuevoItemPresupuesto,
  type Presupuesto,
  type SugerenciasPresupuesto,
  textoDeFalloAlGuardar,
} from '@copiloto/core';

import { Button, Chip, useFocoAlMontar } from '../../design-system';
import { generarId } from '../../util/id';
import {
  anotarBorrador,
  recienCerradaUnaPregunta,
  useBorrador,
  useTarjetaMontada,
  type Resultado,
} from '../chat/tarjetasMontadas';

/**
 * Port de `apps/mobile/src/modules/presupuestos/FormularioPresupuesto.tsx` — MISMA lógica de negocio:
 *
 * 🔴 **No hay edición, sólo alta con `reemplazaA`.** Corregir un presupuesto es crear otro que apunta
 * al anterior (`reemplazaA: corrige.id`) — no existe `PUT`/`PATCH`. El reemplazo consume un número
 * correlativo nuevo (backend), así que se avisa antes de guardar.
 *
 * 🔴 **El total NO se calcula acá.** Lo calcula el backend (`Σ cantidad × precio_unitario`). El
 * "aproximado" de abajo es sólo ayuda visual, con aritmética decimal exacta vía `BigInt` (mismo
 * criterio que mobile — nunca `Number()` sobre plata).
 *
 * 🔴 **El catálogo de conceptos es un ACELERADOR, no un requisito.** Si `listarConceptos` falla o
 * vuelve vacío, no se muestra nada — ni error, ni vacío explicado. El formulario sigue funcionando
 * exactamente igual sin catálogo.
 */
const OPCIONES_DOC: ReadonlyArray<{ valor: string; etiqueta: string }> = [
  { valor: '99', etiqueta: 'Sin identificar' },
  { valor: '96', etiqueta: 'DNI' },
  { valor: '80', etiqueta: 'CUIT' },
];

interface FilaItem {
  descripcion: string;
  cantidad: string;
  precioUnitario: string;
}

const FILA_VACIA: FilaItem = { descripcion: '', cantidad: '1', precioUnitario: '' };

/** Valores de arranque de un presupuesto DICTADO (card `presupuesto_propuesto` del chat) — a
 * diferencia de `corrige`, NO es una corrección (no lleva `reemplazaA`, no muestra "Corregir el N°
 * X"). Mismo shape que `apps/mobile/.../FormularioPresupuesto.tsx` — puerto 1:1 del hito 8. */
export interface ValoresInicialesPresupuesto {
  concepto?: string;
  receptor?: {
    nombre?: string;
    docTipo?: number | null;
    docNro?: string | null;
    contacto?: string | null;
  };
  items?: readonly FilaItem[];
}

// BL-D5: el cálculo (multiplicar+sumar+redondear a 2 decimales) vivía acá duplicado línea a línea
// con mobile — mudado a `packages/core/src/dinero/totalAproximado.ts` (`calcularTotalAproximado`),
// consumido por las dos apps. Ver su docstring para el porqué del bug («$30.000,0000»).

export interface FormularioPresupuestoProps {
  /** Si viene, el alta lleva `reemplazaA` — es una corrección. */
  corrige?: Presupuesto | null;
  /** Si viene (y `corrige` no), el formulario arranca con lo dictado — ver `ValoresInicialesPresupuesto`. */
  iniciales?: ValoresInicialesPresupuesto | null;
  onCreado: (presupuesto: Presupuesto, sugerencias: SugerenciasPresupuesto | null) => void;
  onCancelar: () => void;
  /**
   * El `id` del `ChatMessage` que trae la card que envuelve este formulario (BL-V32/K-01, mismo
   * mecanismo que el mobile — puerto 1:1, ver su docstring). Si viene, la `idemKey` se DERIVA de él
   * en vez de nacer con el montaje: sobrevive a un remount de `TarjetaPresupuestoPropuesto` (reload
   * de página) cuando el guard cross-reload best-effort (`resolucionCardPropuesta.ts`, localStorage)
   * falla abierto — antes de este fix, ESE remount sí generaba una `idemKey` nueva y el backend no
   * podía dedupear, exactamente el bug que K-01 ya había cerrado en mobile pero no acá. Sin
   * `mensajeId` (alta manual desde `PantallaPresupuestos`, sin card) se mantiene una clave por
   * instancia, como antes.
   */
  mensajeId?: string;
  /** Sólo en la card del chat: el guardado sin confirmar vive en el mensaje, para que sobreviva a recargar. */
  altaSinConfirmar?: boolean;
  onAltaSinConfirmar?: (sinConfirmar: boolean) => void;
  /** «Cancelar» con un guardado sin confirmar: no se puede decir que no se anotó. */
  onEnDuda?: () => void;
  /** La card que la corrigió hereda la clave de reintento de la primera. */
  idClave?: string;
}

/** El primer ítem con algo tipeado que no es un número. Vacío no es error: vale `1` y `0`. */
function avisoDeItems(items: readonly FilaItem[]): string | null {
  const mal = (v: string) => normalizarDecimal(v) !== '' && !esDecimal(v);
  for (const it of items) {
    const nombre = it.descripcion.trim();
    if (nombre === '') continue;
    if (mal(it.cantidad)) return `Revisá la cantidad de «${nombre}»: escribila como 1.500,50.`;
    if (mal(it.precioUnitario)) return `Revisá el precio de «${nombre}»: escribilo como 1.500,50.`;
  }
  return null;
}

export function FormularioPresupuesto({
  corrige = null,
  iniciales = null,
  onCreado,
  onCancelar,
  mensajeId,
  altaSinConfirmar = false,
  onAltaSinConfirmar,
  onEnDuda,
  idClave,
}: FormularioPresupuestoProps) {
  const foco = useFocoAlMontar<HTMLFormElement>();
  const [concepto, setConcepto] = useBorrador(mensajeId, 'concepto', corrige?.concepto ?? iniciales?.concepto ?? '');
  const [nombre, setNombre] = useBorrador(mensajeId, 'nombre_texto', corrige?.receptor.nombre ?? iniciales?.receptor?.nombre ?? '');
  const [docTipo, setDocTipo] = useBorrador(
    mensajeId,
    'doc_tipo_texto',
    String(corrige?.receptor.docTipo ?? iniciales?.receptor?.docTipo ?? 99),
  );
  const [docNro, setDocNro] = useBorrador(mensajeId, 'doc_nro_texto', corrige?.receptor.docNro ?? iniciales?.receptor?.docNro ?? '');
  const [contacto, setContacto] = useBorrador(mensajeId, 'contacto_texto', corrige?.receptor.contacto ?? iniciales?.receptor?.contacto ?? '');
  const [items, setItems] = useBorrador<FilaItem[]>(mensajeId, 'filas', (() => {
    if (corrige != null && corrige.items.length > 0) {
      return corrige.items.map((i) => ({
        descripcion: i.descripcion,
        cantidad: decimalParaEditar(i.cantidad),
        precioUnitario: decimalParaEditar(i.precioUnitario),
      }));
    }
    if (iniciales?.items != null && iniciales.items.length > 0) {
      return iniciales.items.map((i) => ({
        ...i,
        cantidad: decimalParaEditar(i.cantidad),
        precioUnitario: decimalParaEditar(i.precioUnitario),
      }));
    }
    return [{ ...FILA_VACIA }];
  })());
  const [enviando, setEnviando] = useState(false);
  const enviandoRef = useRef(false);
  // BL-V32/K-01: si viene `mensajeId` (la card sobrevive a un reload), la clave se DERIVA de él — misma
  // card, misma clave, siempre. Sin `mensajeId` se mantiene una por instancia, estable a través de
  // reintentos del mismo submit (comportamiento previo).
  const idemKey = useRef(mensajeId != null ? `presupuesto:${idClave ?? mensajeId}` : generarId());
  const [error, setError] = useState<string | null>(null);
  /**
   * E1.111 — tras un resultado incierto el reintento lleva la misma clave y el servidor devuelve el
   * presupuesto del primer intento sin compararlo: si no es lo escrito, se reemplaza.
   */
  const incierto = useRef(altaSinConfirmar);
  /** Lo que se mandó con la clave de hoy: si siempre fue lo mismo, no hay nada que comparar. */
  const mandados = useRef(new Set<string>());
  /** A quién reemplaza el alta. Cambia junto con la clave y los dos quedan fijos para los reintentos. */
  const reemplaza = useRef(corrige?.id);
  /** El que ya está guardado y todavía no es lo escrito. */
  const yaCreado = useRef<{ presupuesto: Presupuesto; sugerencias: SugerenciasPresupuesto | null } | null>(null);
  const sinConfirmar = useRef(false);
  /** Quedó el del primer intento y no se puede reemplazar: se avisa antes de abrirlo. */
  const [sinReemplazar, setSinReemplazar] = useState<Presupuesto | null>(null);
  const vivo = useRef(true);
  useEffect(() => {
    vivo.current = true;
    return () => { vivo.current = false; };
  }, []);

  /** Cancelar cuando ya se sabe que quedó guardado avisa lo que quedó. */
  async function cancelar() {
    const creado = yaCreado.current;
    if (creado == null) {
      if (onEnDuda != null && enviandoRef.current) {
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
    // Con un reemplazo sin confirmar, el que se sabía guardado puede ya no ser el vigente.
    if (!sinConfirmar.current) {
      onCreado(creado.presupuesto, creado.sugerencias);
      return;
    }
    if (enviandoRef.current) return;
    enviandoRef.current = true;
    const vigente = await presupuestoVigente(creado.presupuesto.id);
    enviandoRef.current = false;
    if (vigente !== undefined) {
      onCreado(vigente, vigente.id === creado.presupuesto.id ? creado.sugerencias : null);
      return;
    }
    // La card deja escrito lo que se le avise; la pantalla sólo vuelve a la lista.
    if (mensajeId == null) {
      if (vivo.current) onCancelar();
      return;
    }
    setError('No pudimos confirmar qué quedó guardado. Probá de nuevo.');
  }

  const [conceptos, setConceptos] = useState<readonly Concepto[]>([]);

  useEffect(() => {
    let vivo = true;
    listarConceptos()
      .then((res) => {
        if (vivo && res.status === 'ok') setConceptos(res.conceptos);
      })
      .catch(() => {
        // Silencio deliberado: ver el docstring del módulo.
      });
    return () => {
      vivo = false;
    };
  }, []);

  /** Rellena la última fila si está vacía; si no, agrega una — así tocar varios conceptos no pisa. */
  function agregarDelCatalogo(c: Concepto) {
    const fila: FilaItem = {
      descripcion: c.nombre,
      cantidad: '1',
      // Sin precio de referencia queda VACÍO, no en "0": un cero es un precio.
      precioUnitario: decimalParaEditar(c.precioReferencia ?? ''),
    };
    setItems((prev) => {
      const ultima = prev[prev.length - 1];
      const ultimaVacia = ultima != null && ultima.descripcion.trim() === '' && ultima.precioUnitario.trim() === '';
      return ultimaVacia ? [...prev.slice(0, -1), fila] : [...prev, fila];
    });
  }

  function actualizarItem(indice: number, campo: keyof FilaItem, valor: string) {
    setItems((prev) => prev.map((it, i) => (i === indice ? { ...it, [campo]: valor } : it)));
  }

  function agregarFila() {
    setItems((prev) => [...prev, { ...FILA_VACIA }]);
  }

  function quitarFila(indice: number) {
    // Nunca se queda sin filas: sin ninguna línea no hay qué enviar.
    setItems((prev) => (prev.length <= 1 ? prev : prev.filter((_, i) => i !== indice)));
  }

  const itemsValidos: NuevoItemPresupuesto[] = items
    .filter((it) => it.descripcion.trim() !== '')
    .map((it) => ({
      descripcion: it.descripcion.trim(),
      cantidad: normalizarDecimal(it.cantidad) || '1',
      precioUnitario: normalizarDecimal(it.precioUnitario) || '0',
    }));

  const puedeGuardar = concepto.trim() !== '' && nombre.trim() !== '' && itemsValidos.length > 0 && !enviando;

  async function guardar(): Promise<Resultado> {
    // Guard SÍNCRONO (ver mobile): `enviando` recién cambia en el próximo render y dos clicks rápidos pasaban.
    if (enviandoRef.current) return { estado: 'en_curso' };
    if (sinReemplazar != null) {
      void cancelar();
      return { estado: 'guardado' };
    }
    const fallo = (motivo: string): Resultado => {
      setError(motivo);
      return { estado: 'fallo', motivo };
    };
    if (!puedeGuardar) return fallo('Falta completar el concepto, el cliente o un ítem.');
    const aviso = avisoDeItems(items);
    if (aviso != null) return fallo(aviso);
    enviandoRef.current = true;
    onAltaSinConfirmar?.(true);
    setEnviando(true);
    setError(null);
    const pedido = {
      concepto: concepto.trim(),
      receptor: {
        nombre: nombre.trim(),
        docTipo: Number(docTipo),
        docNro: docNro.trim(),
        contacto: contacto.trim(),
      },
      items: itemsValidos,
    };
    const mandar = async () => {
      const contenido = JSON.stringify(pedido);
      const yaEstaba = mandados.current.has(contenido);
      mandados.current.add(contenido);
      try {
        return await crearPresupuesto({
          ...pedido,
          ...(reemplaza.current !== undefined ? { reemplazaA: reemplaza.current } : {}),
          idemKey: idemKey.current,
        });
      } catch (e) {
        // Lo que el servidor rechazó no se guardó. Si un intento igual quedó en duda, se conserva.
        if (!yaEstaba && !esResultadoIncierto(e)) mandados.current.delete(contenido);
        throw e;
      }
    };
    try {
      let res = await mandar();
      // Con el formulario cerrado no se escribe: quien escucha relee.
      if (
        res.status === 'ok' &&
        incierto.current &&
        vivo.current &&
        // El servidor devolvió la fila de un intento anterior y con esta clave salió algo distinto de lo
        // escrito ahora. No se compara la respuesta: el servidor recorta los decimales.
        res.repetido === true &&
        mandados.current.size > 1
      ) {
        yaCreado.current = { presupuesto: res.presupuesto, sugerencias: res.sugerencias ?? null };
        sinConfirmar.current = false;
        if (!sePuedeReemplazar(res.presupuesto)) {
          setSinReemplazar(res.presupuesto);
          return fallo(
            `Quedó guardado lo del primer intento, como N° ${res.presupuesto.numero}, y no lo que está escrito ahora. ` +
              'No lo reemplazamos porque ya cambió de estado o tiene factura.',
          );
        }
        reemplaza.current = res.presupuesto.id;
        idemKey.current = generarId();
        mandados.current.clear();
        sinConfirmar.current = true;
        try {
          res = await mandar();
        } catch (e) {
          if (!esResultadoIncierto(e)) sinConfirmar.current = false;
          throw e;
        }
      }
      if (res.status === 'no_disponible') {
        // Después de un alta puede ser una respuesta que no se entendió: queda en duda.
        incierto.current = true;
        setError('Los presupuestos todavía no están disponibles en tu copiloto.');
        return { estado: 'en_duda' };
      }
      onCreado(res.presupuesto, res.sugerencias ?? null);
      return { estado: 'guardado' };
    } catch (e) {
      const motivo = textoDeFalloAlGuardar(e) ?? '';
      if (esResultadoIncierto(e)) {
        incierto.current = true;
        setError(motivo);
        return { estado: 'en_duda' };
      }
      // El servidor dijo que no: la marca se borra sólo si no había una duda de antes.
      if (!incierto.current) onAltaSinConfirmar?.(false);
      return fallo(motivo);
    } finally {
      enviandoRef.current = false;
      setEnviando(false);
    }
  }

  useTarjetaMontada(mensajeId, { guardar, descartar: () => void cancelar() });
  const tocarCancelar = () => {
    if (!recienCerradaUnaPregunta()) void cancelar();
  };
  useEffect(() => {
    anotarBorrador(mensajeId, {
      receptor: { nombre, doc_tipo: Number(docTipo), doc_nro: docNro, contacto },
      items: items.map((i) => ({ descripcion: i.descripcion, cantidad: i.cantidad, precio_unitario: i.precioUnitario })),
    });
  }, [mensajeId, nombre, docTipo, docNro, contacto, items]);

  function alSubmit(event: FormEvent) {
    event.preventDefault();
    if (!puedeGuardar && sinReemplazar == null) return;
    void guardar();
  }

  const aproximado = calcularTotalAproximado(items);

  return (
    <form ref={foco} className="formulario-presupuesto" data-testid="formulario-presupuesto" onSubmit={alSubmit}>
      <h2 className="formulario-presupuesto__titulo" data-testid="formulario-presupuesto-titulo">
        {corrige != null ? `Corregir el N° ${corrige.numero}` : 'Nuevo presupuesto'}
      </h2>

      {corrige != null && (
        <p className="formulario-presupuesto__aviso" data-testid="presupuesto-aviso-correccion">
          Se va a crear un presupuesto nuevo con número propio que reemplaza al N° {corrige.numero}. El
          anterior queda en el historial.
        </p>
      )}

      <label className="formulario-presupuesto__campo">
        <span className="formulario-presupuesto__etiqueta">Concepto</span>
        <input
          data-testid="presupuesto-concepto"
          type="text"
          maxLength={120}
          value={concepto}
          onChange={(e) => setConcepto(e.target.value)}
          placeholder="Instalación eléctrica"
          disabled={enviando}
        />
      </label>

      <label className="formulario-presupuesto__campo">
        <span className="formulario-presupuesto__etiqueta">Cliente</span>
        <input
          data-testid="presupuesto-nombre"
          type="text"
          value={nombre}
          onChange={(e) => setNombre(e.target.value)}
          placeholder="Juan Pérez"
          disabled={enviando}
        />
      </label>

      <label className="formulario-presupuesto__campo">
        <span className="formulario-presupuesto__etiqueta">Tipo de documento</span>
        <select
          data-testid="presupuesto-doc-tipo"
          value={docTipo}
          onChange={(e) => setDocTipo(e.target.value)}
          disabled={enviando}
        >
          {OPCIONES_DOC.map((o) => (
            <option key={o.valor} value={o.valor}>
              {o.etiqueta}
            </option>
          ))}
        </select>
      </label>

      {docTipo !== '99' && (
        <label className="formulario-presupuesto__campo">
          <span className="formulario-presupuesto__etiqueta">Número de documento</span>
          <input
            data-testid="presupuesto-doc-nro"
            type="text"
            inputMode="numeric"
            value={docNro}
            onChange={(e) => setDocNro(e.target.value)}
            disabled={enviando}
          />
        </label>
      )}

      <label className="formulario-presupuesto__campo">
        <span className="formulario-presupuesto__etiqueta">Contacto (mail o teléfono)</span>
        <input
          data-testid="presupuesto-contacto"
          type="text"
          value={contacto}
          onChange={(e) => setContacto(e.target.value)}
          placeholder="juan@mail.com"
          autoCapitalize="none"
          disabled={enviando}
        />
      </label>

      <p className="formulario-presupuesto__subtitulo">Ítems</p>

      {/* La tira del catálogo. NO se dibuja si no hay conceptos — ver el docstring del módulo. */}
      {conceptos.length > 0 && (
        <div className="formulario-presupuesto__catalogo" data-testid="presupuesto-catalogo">
          <span className="formulario-presupuesto__catalogo-etiqueta">De tu lista:</span>
          <div className="formulario-presupuesto__catalogo-chips">
            {conceptos.map((c) => (
              <Chip
                key={c.id}
                data-testid={`presupuesto-catalogo-${c.id}`}
                onClick={() => agregarDelCatalogo(c)}
              >
                {c.nombre}
                {c.precioReferencia != null ? ` · ${formatearImporte(c.precioReferencia)}` : ''}
              </Chip>
            ))}
          </div>
        </div>
      )}

      <div className="formulario-presupuesto__items">
        {items.map((it, i) => (
          <div key={i} className="formulario-presupuesto__item" data-testid={`presupuesto-item-${i}`}>
            <label className="formulario-presupuesto__campo">
              <span className="formulario-presupuesto__etiqueta">Descripción</span>
              <input
                data-testid={`presupuesto-item-${i}-descripcion`}
                type="text"
                value={it.descripcion}
                onChange={(e) => actualizarItem(i, 'descripcion', e.target.value)}
                placeholder="Mano de obra"
                disabled={enviando}
              />
            </label>
            <div className="formulario-presupuesto__item-numeros">
              <label className="formulario-presupuesto__campo">
                <span className="formulario-presupuesto__etiqueta">Cantidad</span>
                <input
                  data-testid={`presupuesto-item-${i}-cantidad`}
                  type="text"
                  inputMode="decimal"
                  value={it.cantidad}
                  onChange={(e) => actualizarItem(i, 'cantidad', e.target.value)}
                  disabled={enviando}
                />
              </label>
              <label className="formulario-presupuesto__campo">
                <span className="formulario-presupuesto__etiqueta">Precio unitario</span>
                <input
                  data-testid={`presupuesto-item-${i}-precio`}
                  type="text"
                  inputMode="decimal"
                  value={it.precioUnitario}
                  onChange={(e) => actualizarItem(i, 'precioUnitario', e.target.value)}
                  placeholder="1500,50"
                  disabled={enviando}
                />
              </label>
            </div>
            {items.length > 1 && (
              <Button
                type="button"
                variant="ghost"
                onClick={() => quitarFila(i)}
                data-testid={`presupuesto-item-${i}-quitar`}
              >
                Quitar ítem
              </Button>
            )}
          </div>
        ))}
      </div>

      <Button type="button" variant="cancel" onClick={agregarFila} data-testid="presupuesto-agregar-item">
        Agregar ítem
      </Button>

      {/* "aproximado" en el texto, no decorativo: el total definitivo lo calcula el backend. */}
      {aproximado != null && (
        <p className="formulario-presupuesto__aproximado" data-testid="presupuesto-total-aproximado">
          Total aproximado: {formatearImporte(aproximado)} — el definitivo lo calcula el sistema al
          guardar.
        </p>
      )}

      {error != null && (
        <p className="formulario-presupuesto__error" data-testid="presupuesto-error" role="alert">
          {error}
        </p>
      )}

      <div className="formulario-presupuesto__acciones" data-testid="presupuesto-acciones">
        <Button type="button" variant="cancel" onClick={tocarCancelar} data-testid="presupuesto-cancelar">
          Cancelar
        </Button>
        <Button type="submit" disabled={!puedeGuardar && sinReemplazar == null} data-testid="presupuesto-guardar">
          {sinReemplazar != null ? `Ver el N° ${sinReemplazar.numero}` : enviando ? 'Guardando…' : 'Guardar el presupuesto'}
        </Button>
      </div>
    </form>
  );
}
