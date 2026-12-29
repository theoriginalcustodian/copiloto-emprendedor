import { useCallback, useEffect, useRef, useState } from 'react';

import {
  cambiarEstadoPresupuesto,
  facturarPresupuesto,
  formatearFechaLarga,
  formatearCantidad,
  formatearImporte,
  mailtoMandarPresupuesto,
  obtenerPresupuesto,
  textoPresupuesto,
  type EstadoPresupuesto,
  type Presupuesto,
} from '@copiloto/core';

import { Badge, Button, Skeleton, useFocoAlMontar } from '../../design-system';
import { ACOMODAR_MS } from '../ingresos/TarjetaIngreso';

/**
 * Port de `apps/mobile/src/modules/presupuestos/DetallePresupuesto.tsx` — overlay de ficha con las
 * acciones. MISMO criterio que `FichaCliente`: `position:absolute` + `inset:0` + scroll interno.
 *
 * 🔴 **Pide datos, a diferencia de `FichaCliente`.** El listado omite `items` a propósito — se pide
 * el detalle completo al montar. Arranca con lo que la card ya tenía (todo menos ítems) para no
 * mostrar la hoja en blanco.
 *
 * 🔴 **«Continuar la factura» hace lo mismo que «Facturar».** La factura que hubo puede seguir abierta, o
 * haberse cancelado, vencido o rechazado: el servidor devuelve la abierta o abre otra atada al presupuesto,
 * sin duplicar. Abrir `facturaId` directo dejaba sin salida — mismo criterio que mobile.
 *
 * 🔴 **No hay botón "Aprobar".** Aprobado sale gratis de Facturar; no hay "volver a pendiente" (el
 * backend lo rechaza con 409, la transición borraría que alguien ya respondió).
 */
const ETIQUETA_DOC: Record<number, string> = { 80: 'CUIT', 86: 'CUIL', 96: 'DNI', 99: 'Consumidor final' };

const ETIQUETA_ESTADO: Record<EstadoPresupuesto, string> = {
  pendiente: 'Todavía sin respuesta',
  aprobado: 'Te lo aprobaron',
  desestimado: 'No te lo tomaron',
};

const VARIANTE_ESTADO: Record<EstadoPresupuesto, 'ok' | 'danger' | 'warning'> = {
  pendiente: 'warning',
  aprobado: 'ok',
  desestimado: 'danger',
};

type EstadoFacturar =
  | 'idle'
  | 'enviando'
  | 'ya_facturado'
  | 'falta_perfil'
  | 'estado_incompatible'
  | 'error'
  | 'no_disponible';

/** El pedido del detalle: en qué quedó. `ok` es lo único que confirma estado y facturación. */
type Lectura = 'cargando' | 'ok' | 'caida' | 'no_encontrado';

export interface DetallePresupuestoProps {
  /** El presupuesto de la card — sin `items`. El detalle completo se pide al montar. */
  presupuesto: Presupuesto;
  onCerrar: () => void;
  /** Lleva al gate de confirmación de factura con el borrador ya armado. */
  onFacturar: (facturaId: string) => void;
  /** El usuario quiere corregirlo: abre el formulario en modo "reemplaza a este". */
  onCorregir: (presupuesto: Presupuesto) => void;
  /** Cambió el estado acá adentro. La lista de atrás lo usa para no quedar mostrando el anterior. */
  onEstadoCambiado?: (presupuesto: Presupuesto) => void;
  /** K-07: «Mandalo por mail» sugerido al guardar (sólo con Doc). Abre el correo del usuario; NO envía. */
  sugerenciaMandarPorMail?: { docLink: string } | null;
}

function Dato({ etiqueta, valor, testId }: { etiqueta: string; valor: string; testId?: string }) {
  return (
    <div className="detalle-presupuesto__dato">
      <span className="detalle-presupuesto__dato-etiqueta">{etiqueta}</span>
      <span className="detalle-presupuesto__dato-valor" data-testid={testId}>
        {valor}
      </span>
    </div>
  );
}

/**
 * «No me lo tomaron» no tiene vuelta, así que se pregunta antes, en el lugar del botón. El error es de la
 * pregunta, que queda abierta para reintentar.
 */
function PreguntaDesestimar({ marcando, facturando, error, onSi, onNo }: {
  marcando: boolean;
  facturando: boolean;
  error: string | null;
  onSi: () => void;
  onNo: () => void;
}) {
  const caja = useRef<HTMLDivElement>(null);
  // La pregunta aparece donde estaba el botón: sin esta espera, el segundo clic de un doble clic confirma.
  const [quieta, setQuieta] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setQuieta(true), ACOMODAR_MS);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    caja.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error]);
  return (
    <div ref={caja} className="detalle-presupuesto__pregunta" data-testid="detalle-presupuesto-desestimar-pregunta">
      <p className="detalle-presupuesto__pregunta-texto">¿Marcamos que no te lo tomaron? No se puede volver atrás.</p>
      {error != null && (
        <p className="detalle-presupuesto__error" data-testid="detalle-presupuesto-motivo-estado" role="alert">
          {error}
        </p>
      )}
      <div className="detalle-presupuesto__pregunta-acciones">
        <Button variant="danger" onClick={onSi} disabled={!quieta || marcando || facturando} data-testid="detalle-presupuesto-desestimar-si">
          {marcando ? 'Marcando…' : 'Sí, marcar'}
        </Button>
        <Button variant="cancel" onClick={onNo} disabled={!quieta || marcando} data-testid="detalle-presupuesto-desestimar-no">
          No
        </Button>
      </div>
    </div>
  );
}

// Chrome en Windows descartaba en silencio, hasta la versión 142, un enlace a otro programa de más de 2.048 caracteres.
const TOPE_MAILTO = 2000;

export function DetallePresupuesto({
  presupuesto: inicial,
  onCerrar,
  onFacturar,
  onCorregir,
  onEstadoCambiado,
  sugerenciaMandarPorMail = null,
}: DetallePresupuestoProps) {
  const foco = useFocoAlMontar<HTMLDivElement>();
  const [p, setP] = useState<Presupuesto>(inicial);
  const [lectura, setLectura] = useState<Lectura>('cargando');
  // Los pedidos van numerados: la respuesta de uno viejo no pisa lo que vino después.
  const pedido = useRef(0);
  const [probando, setProbando] = useState(false);
  const [estadoFacturar, setEstadoFacturar] = useState<EstadoFacturar>('idle');
  const [facturaIdPrevia, setFacturaIdPrevia] = useState<string | null>(null);
  const [motivoEstado, setMotivoEstado] = useState<string | null>(null);
  const [avisoMail, setAvisoMail] = useState<string | null>(null);
  const [marcando, setMarcando] = useState(false);
  const [preguntando, setPreguntando] = useState(false);
  // Al marcar, «Corregir» sube adonde estaba «Sí, marcar»: espera, para no tomar el segundo toque.
  const [recienMarcado, setRecienMarcado] = useState(false);
  useEffect(() => {
    if (!recienMarcado) return;
    const t = setTimeout(() => setRecienMarcado(false), ACOMODAR_MS);
    return () => clearTimeout(t);
  }, [recienMarcado]);
  const [errorMarcar, setErrorMarcar] = useState<string | null>(null);
  // Corta el segundo clic del mismo turno, antes de que los botones lleguen a deshabilitarse.
  const candado = useRef(false);
  // `vivo.current = true` DENTRO del setup del efecto — StrictMode, ver el comentario equivalente en
  // GastosScreen/ClientesScreen.
  const vivo = useRef(true);
  useEffect(() => {
    vivo.current = true;
    return () => { vivo.current = false; };
  }, []);

  const leer = useCallback(async () => {
    const numero = ++pedido.current;
    let res: Awaited<ReturnType<typeof obtenerPresupuesto>> | null = null;
    try {
      res = await obtenerPresupuesto(inicial.id);
    } catch {
      // Sin red: queda lo que trajo la card, y se dice.
    }
    if (numero !== pedido.current) return;
    if (res?.status === 'ok') {
      setP(res.presupuesto);
      setLectura('ok');
    } else {
      setLectura(res?.status === 'no_encontrado' ? 'no_encontrado' : 'caida');
    }
  }, [inicial.id]);

  useEffect(() => {
    void leer();
    return () => {
      pedido.current += 1;
    };
  }, [leer]);

  async function reintentar() {
    setProbando(true);
    await leer();
    if (vivo.current) setProbando(false);
  }

  async function facturar() {
    setEstadoFacturar('enviando');
    try {
      const res = await facturarPresupuesto(p.id);
      switch (res.status) {
        case 'ok':
          // No se marca nada como facturado acá: esto abrió un BORRADOR. `facturado` pasa a true
          // sólo cuando la emisión se confirma en el gate.
          onFacturar(res.facturaId);
          return;
        case 'ya_facturado':
          setFacturaIdPrevia(res.facturaId);
          setEstadoFacturar('ya_facturado');
          return;
        case 'falta_perfil_fiscal':
          setEstadoFacturar('falta_perfil');
          return;
        case 'estado_incompatible':
          setMotivoEstado(res.motivo);
          setEstadoFacturar('estado_incompatible');
          return;
        case 'no_encontrado':
        case 'no_disponible':
          setEstadoFacturar('no_disponible');
          return;
        default:
          setEstadoFacturar('error');
      }
    } catch {
      setEstadoFacturar('error');
    }
  }

  async function marcarDesestimado() {
    if (candado.current) return;
    candado.current = true;
    setMarcando(true);
    setErrorMarcar(null);
    try {
      const res = await cambiarEstadoPresupuesto(p.id, 'desestimado');
      if (res.status === 'ok') {
        pedido.current += 1;
        setP(res.presupuesto);
        setLectura('ok');
        setPreguntando(false);
        setRecienMarcado(true);
        onEstadoCambiado?.(res.presupuesto);
        return;
      }
      setErrorMarcar(res.status === 'transicion_invalida' ? res.motivo : 'No pudimos marcar el presupuesto. Probá de nuevo.');
    } catch {
      setErrorMarcar('No pudimos marcar el presupuesto. Probá de nuevo.');
    } finally {
      candado.current = false;
      if (vivo.current) setMarcando(false);
    }
  }

  async function mandarPorMail() {
    const url = mailtoMandarPresupuesto(p);
    if (url.length <= TOPE_MAILTO) {
      window.location.href = url;
      return;
    }
    try {
      await navigator.clipboard.writeText(textoPresupuesto(p));
      setAvisoMail('Es largo para abrirlo en el correo: lo copiamos, pegalo en un mail nuevo.');
    } catch {
      setAvisoMail('Es largo para abrirlo en el correo y no pudimos copiarlo. Copialo de esta pantalla.');
    }
  }

  /** Ya hay un borrador de factura sin emitir para este presupuesto — ver el docstring del módulo. */
  const hayBorradorPendiente = p.facturaId != null && !p.facturado;
  const yaFacturado = p.facturado || estadoFacturar === 'ya_facturado';
  // Sin ítems a la vista y sin lectura que lo confirme, no se sabe si faltan: no se corrige.
  const completo = lectura === 'ok' || p.items.length > 0;
  // Con un borrador sin emitir sí se ofrece: el borrador pudo cancelarse.
  const puedeDesestimar = lectura === 'ok' && !yaFacturado && p.estado !== 'desestimado';
  const propsFacturar = { onClick: () => void facturar(), disabled: estadoFacturar === 'enviando' || marcando };

  return (
    <div ref={foco} tabIndex={-1} className="detalle-presupuesto" data-testid="detalle-presupuesto">
      <div className="detalle-presupuesto__scroll" data-testid="detalle-presupuesto-scroll">
        <div className="detalle-presupuesto__encabezado">
          <p className="detalle-presupuesto__titulo" data-testid="detalle-presupuesto-titulo">
            Presupuesto N° {p.numero}
          </p>
          <Button variant="ghost" onClick={onCerrar} data-testid="detalle-presupuesto-cerrar">
            Cerrar
          </Button>
        </div>

        <Dato etiqueta="Concepto" valor={p.concepto} testId="detalle-presupuesto-concepto" />
        {p.receptor.nombre !== '' && (
          <Dato etiqueta="Cliente" valor={p.receptor.nombre} testId="detalle-presupuesto-receptor" />
        )}
        {p.receptor.docTipo != null && p.receptor.docNro !== '' && (
          <Dato
            etiqueta="Documento"
            valor={`${ETIQUETA_DOC[p.receptor.docTipo] ?? `Tipo ${p.receptor.docTipo}`} ${p.receptor.docNro}`}
          />
        )}
        {p.receptor.contacto !== '' && <Dato etiqueta="Contacto" valor={p.receptor.contacto} />}
        {formatearFechaLarga(p.fecha) !== '' && (
          <Dato etiqueta="Fecha" valor={formatearFechaLarga(p.fecha)} testId="detalle-presupuesto-fecha" />
        )}

        <div className="detalle-presupuesto__seccion">
          <span className="detalle-presupuesto__seccion-titulo">Ítems</span>
          {lectura === 'cargando' && p.items.length === 0 && <Skeleton height={16} radius={8} />}
          {!completo && lectura === 'caida' && (
            <>
              <p className="detalle-presupuesto__aviso" data-testid="detalle-presupuesto-items-error">
                No pudimos traer los ítems de este presupuesto.
              </p>
              <Button variant="ghost" onClick={() => void reintentar()} disabled={probando} data-testid="detalle-presupuesto-items-error-reintentar">
                {probando ? 'Probando…' : 'Probar de nuevo'}
              </Button>
            </>
          )}
          {!completo && lectura === 'no_encontrado' && (
            <p className="detalle-presupuesto__aviso" data-testid="detalle-presupuesto-no-encontrado">
              Este presupuesto ya no está.
            </p>
          )}
          {p.items.map((item) => (
            <div key={item.orden} className="detalle-presupuesto__item" data-testid={`detalle-presupuesto-item-${item.orden}`}>
              <span className="detalle-presupuesto__item-descripcion">{item.descripcion}</span>
              <span className="detalle-presupuesto__item-cantidad">
                {formatearCantidad(item.cantidad)} × {formatearImporte(item.precioUnitario)}
              </span>
            </div>
          ))}
        </div>

        {/* El total sale del backend TAL CUAL, sin recomputarlo desde los ítems. */}
        <div className="detalle-presupuesto__dato detalle-presupuesto__dato--destacado">
          <span className="detalle-presupuesto__dato-etiqueta">Total</span>
          <span className="detalle-presupuesto__dato-valor detalle-presupuesto__dato-valor--destacado" data-testid="detalle-presupuesto-total">
            {formatearImporte(p.total)}
          </span>
        </div>

        {p.estado != null ? (
          <div data-testid="detalle-presupuesto-estado">
            <Badge variant={VARIANTE_ESTADO[p.estado]}>{ETIQUETA_ESTADO[p.estado]}</Badge>
          </div>
        ) : (
          <p className="detalle-presupuesto__aviso" data-testid="detalle-presupuesto-estado-desconocido">
            No pudimos leer el estado de este presupuesto.
          </p>
        )}
        {p.sinRespuesta === true && (
          <p className="detalle-presupuesto__aviso" data-testid="detalle-presupuesto-sin-respuesta">
            Hace más de un mes que no tenés respuesta. Quizá valga la pena preguntar.
          </p>
        )}
        {p.estado === 'desestimado' && !yaFacturado && (
          <p className="detalle-presupuesto__aviso" data-testid="detalle-presupuesto-hacer-nuevo">
            Si al final te lo aceptaron, hacé un presupuesto nuevo.
          </p>
        )}

        {p.reemplazaA != null && (
          <p className="detalle-presupuesto__aviso" data-testid="detalle-presupuesto-reemplaza-a">
            Reemplaza a un presupuesto anterior.
          </p>
        )}
        {p.reemplazadoPor != null && (
          <p className="detalle-presupuesto__aviso" data-testid="detalle-presupuesto-reemplazado-por">
            Este presupuesto fue reemplazado por otro más nuevo. Ya no es el
            vigente.
          </p>
        )}
        {p.facturado && (
          <p className="detalle-presupuesto__exito" data-testid="detalle-presupuesto-facturado">
            Ya se emitió la factura de este presupuesto.
          </p>
        )}

        {p.docLink != null ? (
          <div className="detalle-presupuesto__acciones-doc" data-testid="detalle-presupuesto-botones-doc">
            <Button variant="cancel" onClick={() => window.open(p.docLink ?? undefined, '_blank', 'noopener,noreferrer')} data-testid="detalle-presupuesto-ver-doc">
              Ver en Google Docs
            </Button>
            {sugerenciaMandarPorMail != null && (
              <Button
                onClick={() => void mandarPorMail()}
                disabled={!completo}
                data-testid="detalle-presupuesto-mandar-por-mail"
              >
                Mandalo por mail
              </Button>
            )}
            {avisoMail != null && (
              <p className="detalle-presupuesto__aviso" role="status">
                {avisoMail}
              </p>
            )}
          </div>
        ) : (
          <p className="detalle-presupuesto__aviso" data-testid="detalle-presupuesto-sin-doc">
            Este presupuesto no tiene documento de Google. Conectá Google Docs desde Apps para que los
            próximos se generen solos — el presupuesto funciona igual sin él.
          </p>
        )}

        <div className="detalle-presupuesto__acciones" data-testid="detalle-presupuesto-acciones">
          {/* Dos ids literales, una sola acción: el control de paridad con mobile sólo lee literales. */}
          {p.estado !== 'desestimado' && !yaFacturado &&
            (hayBorradorPendiente ? (
              <Button {...propsFacturar} data-testid="detalle-presupuesto-continuar-factura">
                {estadoFacturar === 'enviando' ? 'Preparando…' : 'Continuar la factura'}
              </Button>
            ) : (
              <Button {...propsFacturar} data-testid="detalle-presupuesto-facturar">
                {estadoFacturar === 'enviando' ? 'Preparando…' : 'Facturar'}
              </Button>
            ))}
          <Button variant="cancel" onClick={() => onCorregir(p)} disabled={!completo || marcando || recienMarcado} data-testid="detalle-presupuesto-corregir">
            Corregir
          </Button>
          {puedeDesestimar &&
            (preguntando ? (
              <PreguntaDesestimar
                marcando={marcando}
                facturando={estadoFacturar === 'enviando'}
                error={errorMarcar}
                onSi={() => void marcarDesestimado()}
                onNo={() => setPreguntando(false)}
              />
            ) : (
              <Button
                variant="cancel"
                onClick={() => {
                  setErrorMarcar(null);
                  setPreguntando(true);
                }}
                disabled={estadoFacturar === 'enviando'}
                data-testid="detalle-presupuesto-desestimar"
              >
                No me lo tomaron
              </Button>
            ))}
        </div>

        {estadoFacturar === 'ya_facturado' && (
          <p className="detalle-presupuesto__aviso" data-testid="detalle-presupuesto-ya-facturado">
            Este presupuesto ya se facturó{facturaIdPrevia != null ? ' (la factura ya existe).' : '.'}
          </p>
        )}
        {estadoFacturar === 'estado_incompatible' && (
          <p className="detalle-presupuesto__error" data-testid="detalle-presupuesto-estado-incompatible">
            {motivoEstado ?? 'Ese presupuesto no se puede facturar como está.'} Si al final te lo
            aceptaron, hacé un presupuesto nuevo.
          </p>
        )}
        {estadoFacturar === 'falta_perfil' && (
          <p className="detalle-presupuesto__error" data-testid="detalle-presupuesto-falta-perfil">
            Antes de facturar tenés que cargar tu CUIT en Ajustes → Facturación ARCA.
          </p>
        )}
        {estadoFacturar === 'error' && (
          <p className="detalle-presupuesto__error" data-testid="detalle-presupuesto-error">
            No pudimos completar la acción. Probá de nuevo.
          </p>
        )}
        {estadoFacturar === 'no_disponible' && (
          <p className="detalle-presupuesto__aviso" data-testid="detalle-presupuesto-no-disponible">
            Facturar desde un presupuesto todavía no está disponible.
          </p>
        )}
      </div>
    </div>
  );
}
