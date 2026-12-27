// PRUEBA E1.108: contadores a la vista para saber qué recibe un toque. Esta rama NO se mergea.
import { useEffect, useState } from 'react';
import { Keyboard, Text, type View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

const c = { raiz: 0, x: 0, y: 0, ti: '', in: 0, out: 0, pr: 0, env: 0, mic: 0, asa: 0, cuerpo: 0, kbs: 0, kbh: 0, kbY: 0, bx: 0, by: 0 };
const estado = { pe: false, st: '', boton: null as View | null };
const oyentes = new Set<() => void>();
const avisar = () => oyentes.forEach((f) => f());

export function anotar(k: 'in' | 'out' | 'pr' | 'env' | 'mic' | 'asa' | 'cuerpo') {
  c[k] += 1;
  avisar();
}

export function mirarComposer(pe: boolean, st: string) {
  estado.pe = pe;
  estado.st = st;
}

export function mirarBoton(v: View | null) {
  estado.boton = v;
}

/** El dedo tocó la app: dónde, con qué estaba el botón y dónde estaba dibujado en ese momento. */
export function toqueEnLaRaiz(x: number, y: number) {
  c.raiz += 1;
  c.x = Math.round(x);
  c.y = Math.round(y);
  c.ti = `${estado.pe ? 1 : 0}:${estado.st}`;
  c.bx = 0;
  c.by = 0;
  estado.boton?.measureInWindow((bx, by, w, h) => {
    c.bx = Math.round(bx + w / 2);
    c.by = Math.round(by + h / 2);
    avisar();
  });
  avisar();
}

export function ContadoresE108() {
  const [, pintar] = useState(0);
  const margen = useSafeAreaInsets();
  useEffect(() => {
    const f = () => pintar((n) => n + 1);
    oyentes.add(f);
    const abre = Keyboard.addListener('keyboardDidShow', (e) => {
      c.kbs += 1;
      c.kbY = Math.round(e.endCoordinates.screenY);
      avisar();
    });
    const cierra = Keyboard.addListener('keyboardDidHide', () => {
      c.kbh += 1;
      c.kbY = 0;
      avisar();
    });
    return () => {
      oyentes.delete(f);
      abre.remove();
      cierra.remove();
    };
  }, []);
  return (
    <Text
      testID="e108"
      pointerEvents="none"
      style={{ position: 'absolute', top: 70, left: 4, right: 4, fontSize: 8, color: '#000', backgroundColor: '#ff0', zIndex: 99, elevation: 99 }}
    >
      {`mb=${Math.round(margen.bottom)} r=${c.raiz} xy=${c.x},${c.y} ti=${c.ti} in=${c.in} out=${c.out} pr=${c.pr} env=${c.env} mic=${c.mic} asa=${c.asa} cu=${c.cuerpo} kbs=${c.kbs} kbh=${c.kbh} kbY=${c.kbY} b=${c.bx},${c.by}`}
    </Text>
  );
}
