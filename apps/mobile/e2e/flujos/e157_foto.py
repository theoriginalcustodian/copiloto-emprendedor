"""PRUEBA E1.157: de la foto y el árbol de «Tus funciones», el hueco lista → tirador y las filas enteras.
e157_foto.py <rótulo> <hierarchy> <png> <densidad>"""
import json
import re
import sys

from PIL import Image

rotulo, arbol, png, densidad = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
dp = densidad / 160
texto = open(arbol, encoding="utf-8", errors="replace").read()
nodos = []


def recorrer(n):
    a = n.get("attributes", {})
    b = re.fullmatch(r"\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]", a.get("bounds", ""))
    if a.get("resource-id") and b:
        nodos.append((a["resource-id"], tuple(map(int, b.groups()))))
    for h in n.get("children", []):
        recorrer(h)


recorrer(json.loads(texto[texto.index("{"):]))
por_id = dict(nodos)
lista = por_id.get("escritorio-actividad")
pestana = por_id.get("panel-funciones-pestana")
if not lista or not pestana:
    sys.exit(f"E157|foto|{rotulo}|falta lista={lista} pestana={pestana}")
im = Image.open(png).convert("RGB")
cx = im.width // 2
# El tirador es la primera fila distinta del fondo, en el centro, desde el borde de arriba de la pestaña.
fondo = im.getpixel((cx, pestana[1] + 1))
tirador = next((y for y in range(pestana[1] + 1, pestana[3]) if sum(abs(a - b) for a, b in zip(im.getpixel((cx, y)), fondo)) > 24), None)
filas = [b for r, b in nodos if re.fullmatch(r"actividad-.+(?<!-titulo)(?<!-detalle)(?<!-monto)", r)]
enteras = [b for b in filas if b[1] >= lista[1] and b[3] <= lista[3] and (b[3] - b[1]) >= 40 * dp]
print(f"E157|foto|{rotulo}|alto_dp={im.height / dp:.0f}x{im.width / dp:.0f}|lista_dp={(lista[3] - lista[1]) / dp:.1f}|pestana_dp={(pestana[3] - pestana[1]) / dp:.1f}"
      f"|lista_a_tirador_dp={None if tirador is None else round((tirador - lista[3]) / dp, 1)}|filas_en_arbol={len(filas)}|filas_enteras={len(enteras)}")
for k in ("tile-gastos", "tile-inteligencia"):
    if k in por_id:
        print(f"E157|foto|{rotulo}|{k}_alto_dp={(por_id[k][3] - por_id[k][1]) / dp:.1f}")
