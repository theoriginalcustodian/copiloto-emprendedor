#!/usr/bin/env python3
"""PRUEBA E1.108: cuenta los envíos de uno o más registros y separa los toques sin efecto."""
import re
import sys

CAMPOS = re.compile(r"(\w+)=([\d,]*(?::\w*)?)")


def leer(texto):
    return dict(CAMPOS.findall(texto))


def main(rutas):
    pares, vistos = {}, set()
    for ruta in rutas:
        for linea in open(ruta, encoding="utf-8", errors="replace"):
            m = re.search(r"E108\|([\w-]+)\|([\w-]+)\|(antes|despues|fallo|retoque)\|(r=.*)", linea)
            if not m:
                continue
            guion, vuelta, momento, datos = m.groups()
            clave = (ruta, guion, vuelta)
            if (clave, momento, datos) in vistos:
                continue
            vistos.add((clave, momento, datos))
            pares.setdefault(clave, {})[momento] = leer(datos)
    total, fallas = {}, []
    for (ruta, guion, vuelta), m in pares.items():
        if vuelta == "control" or "antes" not in m or "despues" not in m:
            if vuelta == "control":
                print("control", guion, m)
            continue
        total[guion] = total.get(guion, 0) + 1
        a, d = m["antes"], m["despues"]
        if int(d["env"]) != int(a["env"]) + 1 or "fallo" in m:
            fallas.append((ruta, guion, vuelta, a, d))
    print("envíos:", sum(total.values()), total)
    print("sin efecto:", len(fallas))
    for f in fallas:
        print(f[0], f[1], f[2])
        print("  antes  ", f[3])
        print("  después", f[4])


if __name__ == "__main__":
    main(sys.argv[1:])
