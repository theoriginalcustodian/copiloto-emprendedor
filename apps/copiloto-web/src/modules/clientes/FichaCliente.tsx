import { useCallback, useEffect, useRef, useState } from 'react';

import {
  archivarCliente,
  cargarMasHistorial,
  deudaDeCliente,
  enlaceMail,
  enlaceTelefono,
  importeDeOperacion,
  obtenerCliente,
  textoDeuda,
  type Cliente,
  type CursoresHistorial,
  type FichaCliente as Ficha,
  type OperacionCliente,
  type PaginaHistorial,
} from '@copiloto/core';

import { Button, Skeleton } from '../../design-system';
import { CargarMas } from '../paginas/CargarMas';
import { usePaginas } from '../paginas/usePaginas';

/**
 * Port de `apps/mobile/src/modules/clientes/FichaCliente.tsx` — MISMO criterio: la ficha se pide
 * SIEMPRE al abrir (el listado no trae el historial), las secciones vacías se dicen (no se
 * esconden), y las operaciones se muestran con `formatearImporte`. En web no hay insets de status
 * bar que compensar (razón original del overlay `position:absolute` + `insets.top` en mobile) —
 * acá el overlay cubre sólo el área de contenido del módulo, vía CSS (`clientes.css`).
 */
type Estado = 'cargando' | 'ok' | 'no_encontrado' | 'no_disponible' | 'error';

export interface FichaClienteProps {
  cliente: Cliente;
  onCerrar: () => void;
  onEditar?: (cliente: Cliente) => void;
  /** Se archivó, se recuperó o el cliente ya no está: la lista de atrás tiene que releerse. */
  onCambio?: () => void;
}

/** Llamar y mandar mail: enlaces del navegador. Un dato sin enlace posible no muestra botón. */
function Contacto({ cliente }: { cliente: Cliente }) {
  const tel = enlaceTelefono(cliente.telefono);
  const mail = enlaceMail(cliente.email);
  if (tel == null && mail == null) return null;
  return (
    <div className="ficha-cliente__contacto" data-testid="ficha-cliente-contacto">
      {tel != null && (
        <a
          className="ficha-cliente__contacto-boton"
          data-testid="ficha-cliente-llamar"
          href={tel}
          aria-label={`Llamar a ${cliente.nombre}`}
        >
          Llamar
        </a>
      )}
      {mail != null && (
        <a
          className="ficha-cliente__contacto-boton"
          data-testid="ficha-cliente-mail"
          href={mail}
          aria-label={`Escribirle un mail a ${cliente.nombre}`}
        >
          Mandar mail
        </a>
      )}
    </div>
  );
}

function Seccion({ titulo, items, testID }: { titulo: string; items: OperacionCliente[]; testID: string }) {
  return (
    <div className="ficha-cliente__seccion" data-testid={testID}>
      <p className="ficha-cliente__seccion-titulo">{titulo.toUpperCase()}</p>
      {items.length === 0 ? (
        <p className="ficha-cliente__seccion-vacio" data-testid={`${testID}-vacio`}>
          Todavía no vemos operaciones acá.
        </p>
      ) : (
        items.map((o) => (
          <div key={o.id} className="ficha-cliente__operacion" data-testid={`${testID}-${o.id}`}>
            <span className="ficha-cliente__operacion-detalle">{o.detalle}</span>
            <span className="ficha-cliente__operacion-total">{importeDeOperacion(o)}</span>
          </div>
        ))
      )}
    </div>
  );
}

export function FichaCliente({ cliente, onCerrar, onEditar, onCambio }: FichaClienteProps) {
  const [estado, setEstado] = useState<Estado>('cargando');
  const [ficha, setFicha] = useState<Ficha | null>(null);
  const vivo = useRef(true);
  useEffect(() => {
    vivo.current = true;
    return () => { vivo.current = false; };
  }, []);

  const paginas = usePaginas<PaginaHistorial, CursoresHistorial>({
    pedir: (cursores) => cargarMasHistorial(cliente.id, cursores),
    alSumar: ([pagina]) =>
      setFicha((f) =>
        f == null
          ? f
          : {
              ...f,
              presupuestos: [...f.presupuestos, ...(pagina.presupuestos ?? [])],
              facturas: [...f.facturas, ...(pagina.facturas ?? [])],
              ...(pagina.cobros ? { cobros: [...(f.cobros ?? []), ...pagina.cobros] } : {}),
            },
      ),
    alCursorRoto: () => void cargar(true),
  });
  const { cortar, empezar } = paginas;

  /** `silencioso` = releer sin volver a «cargando»; si falla, la ficha queda como estaba. */
  const cargar = useCallback(
    (silencioso = false): Promise<void> => {
      const vigente = cortar();
      return obtenerCliente(cliente.id)
        .then((res) => {
          if (!vigente() || !vivo.current) return;
          if (res.status === 'ok') {
            setFicha(res.ficha);
            empezar(res.ficha.cursores);
            setEstado('ok');
            return;
          }
          if (!silencioso) setEstado(res.status === 'no_encontrado' ? 'no_encontrado' : 'no_disponible');
        })
        .catch(() => {
          if (!silencioso && vigente() && vivo.current) setEstado('error');
        });
    },
    [cliente.id, cortar, empezar],
  );

  useEffect(() => {
    void cargar();
  }, [cargar]);

  const [errorArchivo, setErrorArchivo] = useState<string | null>(null);
  const archivando = useRef(false);

  async function archivar(archivado: boolean) {
    if (archivando.current) return;
    archivando.current = true;
    setErrorArchivo(null);
    try {
      const res = await archivarCliente(cliente.id, archivado);
      if (res.status === 'no_disponible') {
        if (vivo.current) setErrorArchivo('Todavía no se puede archivar clientes en tu copiloto.');
        return;
      }
      // Antes del control de `vivo`: la lista se relee aunque la ficha ya se haya cerrado.
      onCambio?.();
      if (!vivo.current) return;
      if (res.status === 'no_encontrado') {
        setEstado('no_encontrado');
        return;
      }
      setFicha((f) => (f == null ? f : { ...f, cliente: res.cliente }));
    } catch {
      if (vivo.current) setErrorArchivo('No pudimos confirmar el cambio. Probá de nuevo.');
    } finally {
      archivando.current = false;
    }
  }

  const datos = ficha?.cliente ?? cliente;
  const deuda = ficha != null ? textoDeuda(deudaDeCliente(ficha)) : null;
  const hayMas = ficha?.hayMas;
  // Con un servidor sin cursores sólo queda el `hayMas` de la primera página.
  const faltaHistorial =
    paginas.hayMas ||
    (ficha?.cursores == null && hayMas != null && (hayMas.presupuestos || hayMas.facturas || hayMas.cobros));

  return (
    <div className="ficha-cliente" data-testid="ficha-cliente">
      <div className="ficha-cliente__scroll" data-testid="ficha-cliente-scroll">
        <p className="ficha-cliente__nombre" data-testid="ficha-cliente-nombre">
          {datos.nombre}
        </p>

        {estado === 'ok' && datos.archivadoEn != null && (
          <p className="ficha-cliente__aviso" data-testid="ficha-cliente-archivado">
            Este cliente está archivado. No aparece en tu lista.
          </p>
        )}

        {estado !== 'no_encontrado' && <Contacto cliente={datos} />}

        {estado === 'cargando' && (
          <div data-testid="ficha-cliente-cargando" className="ficha-cliente__loading">
            <Skeleton height={16} radius={8} />
            <Skeleton height={16} radius={8} />
            <Skeleton height={80} radius={12} />
          </div>
        )}

        {estado === 'no_encontrado' && (
          <p className="ficha-cliente__aviso" data-testid="ficha-cliente-no-encontrado">
            No encontramos ese cliente.
          </p>
        )}

        {estado === 'no_disponible' && (
          <p className="ficha-cliente__aviso" data-testid="ficha-cliente-no-disponible">
            La ficha todavía no está disponible en tu copiloto.
          </p>
        )}

        {estado === 'error' && (
          <p className="ficha-cliente__error" data-testid="ficha-cliente-error">
            No pudimos cargar la ficha.
          </p>
        )}

        {estado === 'ok' && ficha != null && (
          <>
            {deuda != null && (
              <p className="ficha-cliente__deuda" data-testid="ficha-cliente-deuda">
                {deuda}
              </p>
            )}

            {(datos.docNro != null || datos.domicilio != null || datos.email != null || datos.telefono != null) && (
              <div className="ficha-cliente__datos" data-testid="ficha-cliente-datos">
                {datos.docNro != null && (
                  <p>{datos.docTipo === 80 ? 'CUIT' : datos.docTipo === 96 ? 'DNI' : 'Doc'} {datos.docNro}</p>
                )}
                {datos.domicilio != null && <p>{datos.domicilio}</p>}
                {datos.telefono != null && <p>{datos.telefono}</p>}
                {datos.email != null && <p>{datos.email}</p>}
              </div>
            )}

            {datos.notas != null && datos.notas !== '' && (
              <p className="ficha-cliente__notas" data-testid="ficha-cliente-notas">
                {datos.notas}
              </p>
            )}

            <Seccion titulo="Presupuestos" items={ficha.presupuestos} testID="ficha-presupuestos" />
            <Seccion titulo="Facturas" items={ficha.facturas} testID="ficha-facturas" />
            {ficha.cobros != null && <Seccion titulo="Cobros" items={ficha.cobros} testID="ficha-cobros" />}

            {faltaHistorial && (
              <p className="ficha-cliente__aviso" data-testid="ficha-historial-hay-mas">
                Hay movimientos más viejos que todavía no se ven acá.
              </p>
            )}

            <CargarMas
              hayMas={paginas.hayMas}
              cargando={paginas.cargando}
              error={paginas.error}
              onCargarMas={() => void paginas.cargarMas()}
              data-testid="ficha-historial-cargar-mas"
            />

            {datos.archivadoEn !== undefined && (
              <div className="ficha-cliente__archivo" data-testid="ficha-cliente-archivo">
              {datos.archivadoEn === null && (
                <Button variant="ghost" onClick={() => void archivar(true)} data-testid="ficha-cliente-archivar">
                  Archivar cliente
                </Button>
              )}
              {datos.archivadoEn != null && (
                <Button variant="ghost" onClick={() => void archivar(false)} data-testid="ficha-cliente-recuperar">
                  Recuperar cliente
                </Button>
              )}
              {errorArchivo != null && (
                <p className="ficha-cliente__error" data-testid="ficha-cliente-archivar-error" role="alert">
                  {errorArchivo}
                </p>
              )}
              </div>
            )}
          </>
        )}

        <div className="ficha-cliente__acciones" data-testid="ficha-cliente-acciones">
          {onEditar != null && estado === 'ok' && (
            <Button onClick={() => onEditar(datos)} data-testid="ficha-cliente-editar">
              Editar
            </Button>
          )}
          <Button variant="cancel" onClick={onCerrar} data-testid="ficha-cliente-cerrar">
            Cerrar
          </Button>
        </div>
      </div>
    </div>
  );
}
