"""Imprime las capturas de una corrida en el registro: la nube no baja artefactos, pero sí lee registros.

    python3 mostrar.py <carpeta de salida> [ancho]     # en el CI; necesita Pillow
    python3 mostrar.py --leer <registro.txt> <carpeta>  # acá: las vuelve a armar
"""
import base64
import io
import re
import sys
from pathlib import Path

LARGO = 4000


def imprimir(salida: Path, ancho: int) -> None:
    from PIL import Image

    for png in sorted(salida.rglob("*.png"), key=lambda p: (p.parent, p.stat().st_mtime)):
        im = Image.open(png).convert("RGB")
        im.thumbnail((ancho, ancho * 4))
        b = io.BytesIO()
        im.save(b, "JPEG", quality=55)
        nombre = re.sub(r"[^\w.-]+", "_", str(png.relative_to(salida)))
        t = base64.b64encode(b.getvalue()).decode()
        partes = [t[i : i + LARGO] for i in range(0, len(t), LARGO)]
        print(f"::group::captura {nombre}")
        for i, p in enumerate(partes, 1):
            print(f"CAPTURA {nombre} {i}/{len(partes)} {p}")
        print("::endgroup::")


def leer(registro: Path, destino: Path) -> int:
    piezas: dict[str, dict[int, str]] = {}
    totales: dict[str, int] = {}
    for m in re.finditer(r"CAPTURA (\S+) (\d+)/(\d+) ([A-Za-z0-9+/=]+)", registro.read_text(encoding="utf-8", errors="replace")):
        piezas.setdefault(m[1], {})[int(m[2])] = m[4]
        totales[m[1]] = int(m[3])
    destino.mkdir(parents=True, exist_ok=True)
    rotas = [n for n, p in piezas.items() if len(p) != totales[n]]
    for n, p in piezas.items():
        if n not in rotas:
            (destino / Path(n).with_suffix(".jpg").name).write_bytes(base64.b64decode("".join(p[i] for i in sorted(p))))
    print(f"{len(piezas) - len(rotas)} capturas en {destino}; incompletas: {', '.join(rotas) or 'ninguna'}")
    return 1 if rotas or not piezas else 0


if sys.argv[1] == "--leer":
    sys.exit(leer(Path(sys.argv[2]), Path(sys.argv[3])))
imprimir(Path(sys.argv[1]), int(sys.argv[2]) if len(sys.argv) > 2 else 420)
