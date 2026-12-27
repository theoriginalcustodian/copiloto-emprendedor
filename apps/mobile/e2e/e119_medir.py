"""PRUEBA E1.119 (no se mergea): borde de cada control contra la barra y el teclado."""
import re
import sys

rotulo, xml, ventanas, patrones = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
w = open(ventanas, encoding="utf-8", errors="replace").read()


def fuente(tipo):
    for m in re.finditer(r"InsetsSource[^\n]*type=" + tipo + r"\b[^\n]*", w):
        f = re.search(r"frame=\[(\d+),(\d+)\]\[(\d+),(\d+)\]", m.group(0))
        v = re.search(r"visible=(true|false)", m.group(0))
        if f and v:
            return tuple(map(int, f.groups())), v.group(1) == "true"
    return None, False


nav, nav_v = fuente("navigationBars")
ime, ime_v = fuente("ime")
print(f"E119|barra|{rotulo}|frame={nav}|visible={nav_v}|teclado={ime if ime_v else None}")
nodos = re.findall(r"<node [^>]*>", open(xml, encoding="utf-8", errors="replace").read())
for p in patrones:
    hallado = False
    for n in nodos:
        rid = re.search(r'resource-id="([^"]*)"', n)
        if rid and re.fullmatch(p, rid.group(1)):
            x1, y1, x2, y2 = map(int, re.search(r'bounds="\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]"', n).groups())
            tope = ime[1] if ime_v else (nav[1] if nav and nav_v else None)
            estado = "?" if tope is None else ("OK" if y2 <= tope else "INVADE")
            holgura = None if tope is None else tope - y2
            print(f"E119|medida|{rotulo}|{rid.group(1)}|y={y1}-{y2}|contra={'teclado' if ime_v else 'barra'}|holgura_px={holgura}|{estado}")
            hallado = True
    if not hallado:
        print(f"E119|medida|{rotulo}|{p}|NO ESTA")
