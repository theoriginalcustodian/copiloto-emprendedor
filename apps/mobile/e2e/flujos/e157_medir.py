"""PRUEBA E1.157 (no se mergea). e157_medir.py <rótulo> <hierarchy> <dumpsys window> [patrones de resource-id...]"""
import json
import re
import sys

rotulo, arbol, ventanas, patrones = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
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
print(f"E157|barra|{rotulo}|visible={nav_v}|frame={nav}|teclado={ime if ime_v else None}")

nodos = []


def recorrer(n):
    a = n.get("attributes", {})
    b = re.fullmatch(r"\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]", a.get("bounds", ""))
    if a.get("resource-id") and b:
        nodos.append((a["resource-id"], tuple(map(int, b.groups()))))
    for h in n.get("children", []):
        recorrer(h)


if patrones:
    texto = open(arbol, encoding="utf-8", errors="replace").read()
    recorrer(json.loads(texto[texto.index("{"):]))
for p in patrones:
    hallados = [(r, b) for r, b in nodos if re.fullmatch(p, r)]
    for r, (x1, y1, x2, y2) in hallados:
        tope = ime[1] if ime_v else (nav[1] if nav and nav_v else None)
        holgura = None if tope is None else tope - y2
        estado = "-" if tope is None else ("OK" if y2 <= tope else "INVADE")
        print(f"E157|medida|{rotulo}|{r}|x={x1}-{x2}|y={y1}-{y2}|holgura_px={holgura}|{estado}")
    if not hallados:
        print(f"E157|medida|{rotulo}|{p}|NO ESTA")
