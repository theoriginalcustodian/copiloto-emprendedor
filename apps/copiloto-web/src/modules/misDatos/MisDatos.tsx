import {
  borrarCuenta,
  CONFIRMACION_BORRAR_CUENTA,
  exportarCuenta,
  motivoFalloBorrado,
  NOMBRE_ARCHIVO_DATOS,
  TEXTOS_MIS_DATOS as T,
} from '@copiloto/core';
import { useCallback, useEffect, useRef, useState } from 'react';

import { Button } from '../../design-system';
import { marcaDeSesion } from '../../auth/session';
import { useSession } from '../../auth/useSession';
import '../account/account.css';

function limpiarAparato() {
  // Cada uno con su try: que falle uno no puede dejar el otro sin limpiar.
  try {
    window.localStorage.clear();
  } catch {
    /* modo privado */
  }
  try {
    window.sessionStorage.clear();
  } catch {
    /* modo privado */
  }
}

function descargar(datos: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(datos, null, 2)], { type: 'application/json' }));
  const enlace = document.createElement('a');
  enlace.href = url;
  enlace.download = NOMBRE_ARCHIVO_DATOS;
  enlace.click();
  URL.revokeObjectURL(url);
}

/** «Mis datos» de Cuenta (E1.9): exportar los datos y borrar la cuenta. Espejo de mobile. */
export function MisDatos() {
  const { logout } = useSession();
  const [exportando, setExportando] = useState(false);
  const [errorExportar, setErrorExportar] = useState<string | null>(null);
  const [panel, setPanel] = useState(false);
  const [texto, setTexto] = useState('');
  const [borrando, setBorrando] = useState(false);
  const [errorBorrar, setErrorBorrar] = useState<string | null>(null);
  const [final, setFinal] = useState<'borrada' | 'inactiva' | null>(null);
  // Refs y no estado: el segundo toque llega antes del re-render.
  const exportandoRef = useRef(false);
  const borrandoRef = useRef(false);
  const borradaRef = useRef(false);
  const saliendoRef = useRef(false);
  const fueraRef = useRef(false);
  // La sesión que se borró; `null` mientras no hay borrado.
  const marcaBorradaRef = useRef<string | null>(null);

  const salir = useCallback(() => {
    if (saliendoRef.current) return;
    // Ya entró otra cuenta en otra pestaña: lo guardado es suyo.
    if (marcaBorradaRef.current !== null && marcaBorradaRef.current !== marcaDeSesion()) return;
    saliendoRef.current = true;
    // Se limpia otra vez: algo pudo escribir entre el 202 y la salida (el historial del chat).
    limpiarAparato();
    logout();
  }, [logout]);

  // Irse sin tocar «Salir» cierra igual: la cuenta ya no existe para este navegador.
  useEffect(() => {
    fueraRef.current = false; // StrictMode monta, desmonta y vuelve a montar
    return () => {
      fueraRef.current = true;
      if (borradaRef.current) salir();
    };
  }, [salir]);

  async function exportar() {
    if (exportandoRef.current) return;
    exportandoRef.current = true;
    setExportando(true);
    setErrorExportar(null);
    try {
      descargar(await exportarCuenta());
    } catch {
      setErrorExportar(T.errorExportar);
    } finally {
      exportandoRef.current = false;
      setExportando(false);
    }
  }

  async function borrar() {
    if (texto !== CONFIRMACION_BORRAR_CUENTA || borrandoRef.current) return;
    borrandoRef.current = true;
    setBorrando(true);
    setErrorBorrar(null);
    try {
      await borrarCuenta(texto);
      borradaRef.current = true;
      limpiarAparato();
      marcaBorradaRef.current = marcaDeSesion();
      setFinal('borrada');
      // El 202 llegó con la persona ya en otra pantalla: nadie va a tocar «Salir».
      if (fueraRef.current) salir();
    } catch (err) {
      const motivo = motivoFalloBorrado(err);
      if (motivo === 'inactiva') setFinal('inactiva');
      else setErrorBorrar(motivo === 'sin_servicio' ? T.sinServicio : T.sinConfirmar);
    } finally {
      borrandoRef.current = false;
      setBorrando(false);
    }
  }

  function cancelar() {
    setPanel(false);
    setTexto('');
    setErrorBorrar(null);
  }

  const botonSalir = (
    <div className="account-screen__confirmar-salida-botones">
      <Button onClick={salir} data-testid="misdatos-salir">
        {T.salir}
      </Button>
    </div>
  );

  return (
    <div className="account-screen__list">
      <div className="account-screen__row">
        <span className="account-screen__row-label">{T.rotulo}</span>
      </div>
      {final === 'borrada' ? (
        <div className="account-screen__confirmar-salida" data-testid="misdatos-borrada">
          <p role="status">{T.borrada}</p>
          {botonSalir}
        </div>
      ) : final === 'inactiva' ? (
        <div className="account-screen__confirmar-salida" data-testid="misdatos-error">
          <p role="status">{T.inactiva}</p>
          {botonSalir}
        </div>
      ) : (
        <>
          <button
            type="button"
            className="account-screen__row"
            data-testid="misdatos-exportar"
            disabled={exportando}
            onClick={() => void exportar()}
          >
            <span className="account-screen__row-label">{exportando ? T.exportando : T.exportar}</span>
          </button>
          {errorExportar !== null && (
            <div className="account-screen__row">
              <p role="alert" className="account-screen__credencial-error" data-testid="misdatos-error">
                {errorExportar}
              </p>
            </div>
          )}
          {!panel ? (
            <button
              type="button"
              className="account-screen__row"
              data-testid="misdatos-borrar"
              onClick={() => setPanel(true)}
            >
              <span className="account-screen__row-label account-screen__row-label--danger">{T.borrar}</span>
            </button>
          ) : (
            <div className="account-screen__confirmar-salida account-screen__credencial" data-testid="misdatos-panel">
              <p>{T.panelQueSeBorra}</p>
              <p>{T.panelQueQueda}</p>
              <label>
                {T.campo}
                <input
                  type="text"
                  autoFocus
                  autoCapitalize="characters"
                  autoCorrect="off"
                  autoComplete="off"
                  spellCheck={false}
                  value={texto}
                  onChange={(e) => setTexto(e.target.value)}
                  data-testid="misdatos-confirmacion"
                />
              </label>
              {errorBorrar !== null && (
                <p role="alert" className="account-screen__credencial-error" data-testid="misdatos-error">
                  {errorBorrar}
                </p>
              )}
              <div className="account-screen__confirmar-salida-botones">
                <Button
                  variant="danger"
                  disabled={borrando || texto !== CONFIRMACION_BORRAR_CUENTA}
                  onClick={() => void borrar()}
                  data-testid="misdatos-borrar-si"
                >
                  {borrando ? T.borrando : T.confirmar}
                </Button>
                <Button variant="ghost" disabled={borrando} onClick={cancelar} data-testid="misdatos-borrar-no">
                  {T.cancelar}
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
