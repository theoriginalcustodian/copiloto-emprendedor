import { type FormEvent, useEffect, useRef, useState } from 'react';

import {
  cambiosDeCliente,
  crearCliente,
  editarCliente,
  esResultadoIncierto,
  sufijoArchivado,
  type Cliente,
  type DatosCliente,
  type DuplicadoCliente,
  textoDeFalloAlGuardar,
} from '@copiloto/core';

import { Button, useFocoAlMontar } from '../../design-system';
import { generarId } from '../../util/id';
import {
  anotarBorrador,
  recienCerradaUnaPregunta,
  useBorrador,
  useTarjetaMontada,
  type Resultado,
} from '../chat/tarjetasMontadas';

/**
 * Port de `apps/mobile/src/modules/clientes/FormularioCliente.tsx` — MISMA validación (sólo
 * `nombre` obligatorio), MISMO body armado (`loTipeado`, opcionales vacíos → `null`, nunca `''`),
 * MISMA lógica de duplicados (409 por documento = redirige, por nombre = pregunta, `forzar`) e
 * idem-key de alta (`generarId`, se conserva a través del paso "forzar"). Ver ese archivo para el
 * porqué de cada regla — acá sólo cambia `<input>`/`<select>` nativos por los primitivos glass.
 *
 * `iniciales` (contrato `cards-propuesto-web`, 2026-08-12): precarga de un ALTA por `cliente_propuesto`
 * dictado — mismo mecanismo que `iniciales` de `FormularioGasto`. `edita` manda si está; si no,
 * `iniciales`; si no, vacío. El `origen` de `iniciales` viaja SÓLO al crear (ver `loTipeado`).
 */
const OPCIONES_DOC: ReadonlyArray<{ valor: string; etiqueta: string }> = [
  { valor: '', etiqueta: 'Sin documento' },
  { valor: '96', etiqueta: 'DNI' },
  { valor: '80', etiqueta: 'CUIT' },
];

export interface FormularioClienteProps {
  edita?: Cliente | null;
  iniciales?: DatosCliente | null;
  onGuardado: (cliente: Cliente) => void;
  onDuplicado: (duplicado: DuplicadoCliente) => void;
  onAbrirCliente: (cliente: Cliente) => void;
  onCancelar: () => void;
  /**
   * El `id` del `ChatMessage` que trae la card (IDEMINGCLI, mismo mecanismo que `mensajeId` de
   * `FormularioGasto`). Si viene, la idem-key del alta se DERIVA de él (`cliente:<id>`) en vez de
   * nacer con `generarId()` en cada montaje: un remonte con el POST en vuelo reenvía la MISMA clave.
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

export function FormularioCliente({
  edita = null,
  iniciales = null,
  onGuardado,
  onDuplicado,
  onAbrirCliente,
  onCancelar,
  mensajeId,
  altaSinConfirmar = false,
  onAltaSinConfirmar,
  onEnDuda,
  idClave,
}: FormularioClienteProps) {
  const foco = useFocoAlMontar<HTMLFormElement>();
  const base = edita ?? iniciales;
  const [nombre, setNombre] = useBorrador(mensajeId, 'nombre', base?.nombre ?? '');
  const [docTipo, setDocTipo] = useBorrador(mensajeId, 'doc_tipo_texto', base?.docTipo != null ? String(base.docTipo) : '');
  const [docNro, setDocNro] = useBorrador(mensajeId, 'doc_nro', base?.docNro ?? '');
  const [domicilio, setDomicilio] = useBorrador(mensajeId, 'domicilio', base?.domicilio ?? '');
  const [email, setEmail] = useBorrador(mensajeId, 'email', base?.email ?? '');
  const [telefono, setTelefono] = useBorrador(mensajeId, 'telefono', base?.telefono ?? '');
  const [notas, setNotas] = useBorrador(mensajeId, 'notas', base?.notas ?? '');
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [homonimo, setHomonimo] = useState<DuplicadoCliente | null>(null);

  /** Se conserva entre reintentos y a través del paso "forzar" — mismo criterio que
   * `FormularioGasto`/`SeccionCobro`, ver el docstring de la versión mobile. */
  const claveAlta = useRef<string | null>(null);
  // El estado `guardando` llega un redibujo tarde: el candado corta el segundo pedido del mismo turno.
  const candado = useRef(false);
  const incierto = useRef(altaSinConfirmar);

  function loTipeado(): DatosCliente {
    const limpio = (v: string) => (v.trim() === '' ? null : v.trim());
    return {
      nombre: nombre.trim(),
      docTipo: docTipo === '' ? null : Number(docTipo),
      docNro: docTipo === '' ? null : limpio(docNro),
      domicilio: limpio(domicilio),
      email: limpio(email),
      telefono: limpio(telefono),
      notas: limpio(notas),
      // Sólo al crear, y sólo si vino: en la edición el backend lo ignora y `cambiosDeCliente` no lo
      // emite. Ver el docstring de `iniciales` arriba.
      ...(edita == null && iniciales?.origen != null ? { origen: iniciales.origen } : {}),
    };
  }

  function textoHomonimo(d: DuplicadoCliente): string {
    const quien = d.dueno?.nombre;
    const tieneNombre = quien != null && quien !== '';
    const archivado = sufijoArchivado(d.dueno);
    if (d.por === 'nombre') {
      return tieneNombre ? `Ya tenés un cliente que se llama ${quien}${archivado}.` : 'Ya tenés un cliente con ese nombre.';
    }
    return tieneNombre ? `Ya tenés un cliente parecido: ${quien}${archivado}.` : 'Ya tenés un cliente parecido en la cartera.';
  }

  const quedaraIndistinguible =
    homonimo != null && [docNro, domicilio, email, telefono, notas].every((v) => v.trim() === '');

  const puedeGuardar = nombre.trim() !== '' && !guardando;

  /** «Cancelar» de la card y «no» escrito o hablado. */
  function cancelar() {
    if (onEnDuda != null && candado.current) {
      setError('Esperá: se está guardando.');
      return;
    }
    if (onEnDuda != null && incierto.current) {
      onEnDuda();
      return;
    }
    onCancelar();
  }

  async function guardar(forzar = false): Promise<Resultado> {
    if (candado.current) return { estado: 'en_curso' };
    if (nombre.trim() === '') {
      setError('Falta el nombre.');
      return { estado: 'fallo', motivo: 'Falta el nombre.' };
    }
    candado.current = true;
    /** El servidor dijo que no: la marca se borra sólo si no había una duda de antes. */
    const rechazado = () => {
      if (!incierto.current) onAltaSinConfirmar?.(false);
    };
    if (edita == null) onAltaSinConfirmar?.(true);
    setGuardando(true);
    setError(null);
    try {
      const datos = loTipeado();
      let res;
      if (edita != null) {
        res = await editarCliente(edita.id, cambiosDeCliente(edita, datos), forzar ? { forzar: true } : undefined);
      } else {
        if (claveAlta.current === null) {
          claveAlta.current = mensajeId != null ? `cliente:${idClave ?? mensajeId}` : generarId();
        }
        res = await crearCliente(datos, { ...(forzar ? { forzar: true } : {}), idemKey: claveAlta.current });
      }

      if (res.status === 'no_disponible') {
        // Después de un alta puede ser una respuesta que no se entendió: queda en duda.
        if (edita == null) incierto.current = true;
        setError(
          edita != null
            ? 'Todavía no podemos guardar cambios de clientes en tu copiloto.'
            : 'Todavía no podemos dar de alta clientes en tu copiloto.',
        );
        return { estado: 'en_duda' };
      }
      if (res.status === 'duplicado') {
        rechazado();
        if (res.duplicado.por !== 'documento') {
          setHomonimo(res.duplicado);
          return { estado: 'pregunta', texto: textoHomonimo(res.duplicado) };
        }
        claveAlta.current = null;
        onDuplicado(res.duplicado);
        return { estado: 'fallo', motivo: 'Ese cliente ya está en tu cartera.' };
      }
      claveAlta.current = null;
      setHomonimo(null);
      onGuardado(res.cliente);
      return { estado: 'guardado' };
    } catch (e) {
      const motivo = textoDeFalloAlGuardar(e) ?? '';
      setError(motivo);
      if (esResultadoIncierto(e)) {
        incierto.current = true;
        return { estado: 'en_duda' };
      }
      rechazado();
      return { estado: 'fallo', motivo };
    } finally {
      candado.current = false;
      setGuardando(false);
    }
  }

  useTarjetaMontada(mensajeId, { guardar: () => guardar(), descartar: cancelar });
  useEffect(() => {
    anotarBorrador(mensajeId, { doc_tipo: docTipo === '' ? null : Number(docTipo) });
  }, [mensajeId, docTipo]);
  const tocarCancelar = () => {
    if (!recienCerradaUnaPregunta()) cancelar();
  };

  function alSubmit(event: FormEvent) {
    event.preventDefault();
    if (!puedeGuardar) return;
    void guardar();
  }

  return (
    <form ref={foco} className="formulario-cliente" data-testid="formulario-cliente" onSubmit={alSubmit}>
      <h2 className="formulario-cliente__titulo" data-testid="formulario-cliente-titulo">
        {edita != null ? `Editar ${edita.nombre}` : 'Nuevo cliente'}
      </h2>

      <label className="formulario-cliente__campo">
        <span className="formulario-cliente__etiqueta">Nombre</span>
        <input
          data-testid="cliente-nombre"
          type="text"
          maxLength={200}
          value={nombre}
          onChange={(e) => setNombre(e.target.value)}
          placeholder="ej.: Panadería Los Tilos"
          disabled={guardando}
        />
      </label>

      <label className="formulario-cliente__campo">
        <span className="formulario-cliente__etiqueta">Tipo de documento</span>
        <select
          data-testid="cliente-doc-tipo"
          value={docTipo}
          onChange={(e) => setDocTipo(e.target.value)}
          disabled={guardando}
        >
          {OPCIONES_DOC.map((o) => (
            <option key={o.valor} value={o.valor}>
              {o.etiqueta}
            </option>
          ))}
        </select>
      </label>

      {/* También se muestra SIN tipo si hay un número cargado — ver el docstring de la versión
          mobile (llega dictado con doc_tipo null a propósito). */}
      {(docTipo !== '' || docNro.trim() !== '') && (
        <label className="formulario-cliente__campo">
          <span className="formulario-cliente__etiqueta">Número</span>
          <input
            data-testid="cliente-doc-nro"
            type="text"
            inputMode="numeric"
            value={docNro}
            onChange={(e) => setDocNro(e.target.value)}
            placeholder="ej.: 30712345678"
            disabled={guardando}
          />
        </label>
      )}
      {docTipo === '' && docNro.trim() !== '' && (
        <p className="formulario-cliente__aviso" data-testid="cliente-doc-sin-tipo">
          Elegí si ese número es DNI o CUIT — si no, no lo vamos a poder guardar.
        </p>
      )}

      <label className="formulario-cliente__campo">
        <span className="formulario-cliente__etiqueta">Domicilio</span>
        <input
          data-testid="cliente-domicilio"
          type="text"
          maxLength={200}
          value={domicilio}
          onChange={(e) => setDomicilio(e.target.value)}
          placeholder="ej.: Av. Mitre 1234"
          disabled={guardando}
        />
      </label>

      <label className="formulario-cliente__campo">
        <span className="formulario-cliente__etiqueta">Email</span>
        <input
          data-testid="cliente-email"
          type="email"
          maxLength={120}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="ej.: panaderia@gmail.com"
          disabled={guardando}
        />
      </label>

      <label className="formulario-cliente__campo">
        <span className="formulario-cliente__etiqueta">Teléfono</span>
        <input
          data-testid="cliente-telefono"
          type="tel"
          maxLength={60}
          value={telefono}
          onChange={(e) => setTelefono(e.target.value)}
          placeholder="ej.: 11-5555-4444"
          disabled={guardando}
        />
      </label>

      <label className="formulario-cliente__campo">
        <span className="formulario-cliente__etiqueta">Notas</span>
        <textarea
          data-testid="cliente-notas"
          maxLength={500}
          value={notas}
          onChange={(e) => setNotas(e.target.value)}
          placeholder="Lo que quieras recordar de este cliente"
          disabled={guardando}
        />
      </label>

      {error != null && (
        <p className="formulario-cliente__error" data-testid="cliente-error" role="alert">
          {error}
        </p>
      )}

      {homonimo != null && (
        <div className="formulario-cliente__homonimo" data-testid="cliente-homonimo">
          <p className="formulario-cliente__homonimo-texto" data-testid="cliente-homonimo-texto">
            {textoHomonimo(homonimo)}
          </p>
          {quedaraIndistinguible && (
            <p className="formulario-cliente__aviso" data-testid="cliente-homonimo-sin-datos">
              Si lo creás así, van a quedar dos clientes iguales en tu cartera. Agregale un
              teléfono, un domicilio o una nota y los vas a poder distinguir.
            </p>
          )}
          <div className="formulario-cliente__homonimo-acciones" data-testid="cliente-homonimo-acciones">
            <Button
              type="button"
              onClick={() => void guardar(true)}
              disabled={guardando}
              data-testid="cliente-homonimo-forzar"
            >
              Es otro, crearlo igual
            </Button>
            {homonimo.dueno != null && (
              <Button
                type="button"
                variant="cancel"
                onClick={() => onAbrirCliente(homonimo.dueno as Cliente)}
                data-testid="cliente-homonimo-abrir"
              >
                Abrir ese
              </Button>
            )}
          </div>
        </div>
      )}

      <div className="formulario-cliente__acciones" data-testid="cliente-acciones">
        <Button type="button" variant="cancel" onClick={tocarCancelar} data-testid="cliente-cancelar">
          Cancelar
        </Button>
        <Button type="submit" disabled={!puedeGuardar} data-testid="cliente-guardar">
          {guardando ? 'Guardando…' : edita != null ? 'Guardar cambios' : 'Guardar el cliente'}
        </Button>
      </div>
    </form>
  );
}
