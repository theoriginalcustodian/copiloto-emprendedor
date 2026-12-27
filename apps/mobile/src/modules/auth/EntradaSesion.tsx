import { useCallback, useState } from 'react';
import { Modal, StyleSheet } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

import { TEXTOS_REVEAL, type LegalKind } from '@copiloto/core';

import { useMargenBarraSistema } from '../../theme/MargenBarraSistema';
import { useTema } from '../../theme/ThemeProvider';
import { PantallaLegal } from '../ajustes/PantallaLegal';
import { PantallaLogin } from './PantallaLogin';
import { PantallaMetodo } from './PantallaMetodo';
import { PantallaRegistro } from './PantallaRegistro';
import { RevealEntrada } from './RevealEntrada';
import { useSession } from './useSession';

/**
 * BL-X12m — lo que se ve sin sesión. Quien salió a PROPÓSITO (`cierreVoluntario`) aterriza en el reveal
 * «volver» con dos puertas: «Entrar» (mismo mail, sólo falta la contraseña) y «Entrar con otra cuenta»
 * (formulario en blanco). El PRIMER arranque (`primeraVez`, BL-X10 fila 2) aterriza en el MISMO reveal
 * con las puertas de `TEXTOS_REVEAL.primeraVez` («Empecemos» / «Crear una nueva cuenta»). La sesión
 * caída SOLA (CTA5, ninguno de los dos flags) sigue yendo directo al formulario, como hasta ahora: el
 * aviso de sesión caída vive ahí.
 *
 * SM-N30 DoD 4 (decisión, 2026-11-03): el aviso NO viaja al reveal. `avisoSesion` se pinta sólo en
 * `PantallaLogin` (`login-aviso-sesion`); pasar por el reveal sumaría un toque antes de verlo y rompería SM-K6,
 * que acredita ese aviso. Test: `EntradaSesion.test.tsx` («sesión caída SOLA…»).
 *
 * Desde el 12/11 hay alta propia con mail (`PantallaRegistro`) y la elección de método (`PantallaMetodo`).
 */
// El mail viaja entre pasos (la contraseña no). `reveal` es la base: la portada o, con la sesión caída, el ingreso.
type Paso =
  | { tipo: 'reveal'; email: string }
  | { tipo: 'metodo'; nuevo: boolean; email: string }
  | { tipo: 'login'; email: string; dePortada?: boolean }
  | { tipo: 'registro'; email: string };

/**
 * Flujo «Entrada a Odobi» (Martin 12/11): reveal → «Elegí cómo seguir» (Apple · Google · mail) → con mail,
 * entrar o crear la cuenta. Quien salió a propósito («volver») vuelve a entrar directo con su mail;
 * «Entrar con otra cuenta» pasa por la elección de método.
 */
export function EntradaSesion() {
  const tema = useTema();
  const margenBarra = useMargenBarraSistema();
  const [textoLegal, setTextoLegal] = useState<LegalKind | null>(null);
  const cerrarLegal = useCallback(() => setTextoLegal(null), []);

  // El texto se abre ENCIMA, en un `Modal`: el paso de abajo sigue montado, con lo que ya se escribió.
  // `GestureHandlerRootView` propio porque en Android un `Modal` es otra ventana y el gesto de cerrar
  // del marco no le llega desde la raíz de la app.
  return (
    <>
      <PasoEntrada onVerLegal={setTextoLegal} />
      <Modal visible={textoLegal != null} animationType="slide" onRequestClose={cerrarLegal}>
        {/* E1.119: el `Modal` es otra ventana, el margen de la raíz no la alcanza. */}
        <GestureHandlerRootView style={[styles.legal, { backgroundColor: tema.color.fondo, paddingBottom: margenBarra }]}>
          {textoLegal != null && <PantallaLegal kind={textoLegal} onVolver={cerrarLegal} />}
        </GestureHandlerRootView>
      </Modal>
    </>
  );
}

function PasoEntrada({ onVerLegal }: { onVerLegal: (kind: LegalKind) => void }) {
  const { cierreVoluntario, primeraVez } = useSession();
  const [paso, setPaso] = useState<Paso>({ tipo: 'reveal', email: '' });

  const aLogin = (email: string, dePortada = false) => setPaso({ tipo: 'login', email, dePortada });
  const aRegistro = (email: string) => setPaso({ tipo: 'registro', email });
  // `nuevo`: llegó por «Empecemos» — con mail, lo más probable es que no tenga cuenta y va directo a crearla.
  const aMetodo = (email: string, nuevo = false) => setPaso({ tipo: 'metodo', nuevo, email });
  const aBase = (email: string) => setPaso({ tipo: 'reveal', email });

  if (paso.tipo === 'metodo') {
    return (
      <PantallaMetodo
        onMail={() => (paso.nuevo ? aRegistro(paso.email) : aLogin(paso.email))}
        onAtras={() => aBase(paso.email)}
        onVerLegal={onVerLegal}
      />
    );
  }
  if (paso.tipo === 'registro') {
    return <PantallaRegistro emailInicial={paso.email} onIrAIngreso={aLogin} onVolver={(email) => aMetodo(email, true)} onVerLegal={onVerLegal} />;
  }
  if ((cierreVoluntario == null && !primeraVez) || paso.tipo === 'login') {
    // La base se decide por `paso.tipo`, no por la pantalla: el ingreso se dibuja como base y como paso.
    const onAtras = paso.tipo !== 'login' ? undefined : paso.dePortada ? () => aBase('') : (email: string) => aMetodo(email);
    return <PantallaLogin emailInicial={paso.email} onCrearCuenta={aRegistro} onOtrasFormas={(email) => aMetodo(email)} onAtras={onAtras} />;
  }

  const textos = cierreVoluntario != null ? TEXTOS_REVEAL.volver : TEXTOS_REVEAL.primeraVez;
  return (
    <RevealEntrada
      variante={cierreVoluntario != null ? 'reveal' : 'splash'}
      primario={textos.primario}
      secundario={cierreVoluntario != null ? textos.secundario : ''}
      onPrimario={() => (cierreVoluntario != null ? aLogin(cierreVoluntario.email ?? '', true) : aMetodo('', true))}
      onSecundario={() => aMetodo('')}
    />
  );
}

const styles = StyleSheet.create({
  legal: { flex: 1 },
});
