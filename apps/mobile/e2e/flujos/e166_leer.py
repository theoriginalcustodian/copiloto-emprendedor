"""PRUEBA E1.166 (no se mergea). e166_leer.py <hierarchy> <resource-id> → «x y x1,y1,x2,y2 rótulo», o nada si no está."""
import json
import re
import sys

texto = open(sys.argv[1], encoding="utf-8", errors="replace").read()


def recorrer(n):
    a = n.get("attributes", {})
    b = re.fullmatch(r"\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]", a.get("bounds", ""))
    if a.get("resource-id") == sys.argv[2] and b:
        x1, y1, x2, y2 = map(int, b.groups())
        rotulo = a.get("accessibilityText") or a.get("content-desc") or ""
        print((x1 + x2) // 2, (y1 + y2) // 2, f"{x1},{y1},{x2},{y2}", rotulo)
        return True
    return any(recorrer(h) for h in n.get("children", []))


recorrer(json.loads(texto[texto.index("{"):]))
