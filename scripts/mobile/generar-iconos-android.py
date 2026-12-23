#!/usr/bin/env python3
"""Genera las tres capas del ícono adaptable de Android a partir de `icon.png` (el de iPhone).

Uso: `python3 scripts/mobile/generar-iconos-android.py [--check]`
Sin argumentos escribe los PNG; con `--check` compara los del repo contra lo generado y sale
con 1 si falta alguno o difiere. Necesita Pillow (herramienta de trabajo, no dependencia del producto).
"""
import sys
from pathlib import Path

from PIL import Image, ImageChops

ASSETS = Path(__file__).resolve().parents[2] / "apps" / "mobile" / "assets"
SIZE = 1024
BACKGROUND_RGB = (0xDE, 0x72, 0x50)
BACKGROUND_BLUE = BACKGROUND_RGB[2]
# La marca es blanca: el canal azul va del fondo (opacidad 0) al blanco (opacidad 255).
BLUE_RANGE = 255 - BACKGROUND_BLUE
# El lanzador sólo muestra 72 de los 108 dp de la capa: la marca se reduce en esa proporción.
MASK_SIZE = round(SIZE * 72 / 108)
MASK_OFFSET = (SIZE - MASK_SIZE) // 2
TOLERANCE = 2


def build_layers() -> dict:
    """Devuelve {nombre de archivo: imagen} calculado desde `icon.png`."""
    icon = Image.open(ASSETS / "icon.png").convert("RGB")
    if icon.size != (SIZE, SIZE) or icon.getpixel((0, 0)) != BACKGROUND_RGB:
        sys.exit(f"icon.png tiene que medir {SIZE}x{SIZE} y tener fondo #DE7250; no se genera nada")
    opacity = icon.getchannel("B").point(
        [max(0, min(255, round((b - BACKGROUND_BLUE) * 255 / BLUE_RANGE))) for b in range(256)]
    )
    mask = Image.new("L", (SIZE, SIZE), 0)
    mask.paste(opacity.resize((MASK_SIZE, MASK_SIZE), Image.LANCZOS), (MASK_OFFSET, MASK_OFFSET))
    foreground = Image.new("RGBA", (SIZE, SIZE), (255, 255, 255, 0))
    foreground.putalpha(mask)
    return {
        "android-icon-foreground.png": foreground,
        "android-icon-monochrome.png": foreground.copy(),
        "android-icon-background.png": Image.new("RGB", (SIZE, SIZE), BACKGROUND_RGB),
    }


def differs(path: Path, expected: Image.Image) -> bool:
    if not path.is_file():
        return True
    current = Image.open(path)
    if current.size != expected.size or current.mode != expected.mode:
        return True
    return any(high > TOLERANCE for _, high in ImageChops.difference(current, expected).getextrema())


def main(argv: list) -> int:
    if argv not in ([], ["--check"]):
        print(__doc__, file=sys.stderr)
        return 2
    layers = build_layers()
    if not argv:
        for name, image in layers.items():
            image.save(ASSETS / name)
            print(f"escrito {name}")
        return 0
    stale = [name for name, image in layers.items() if differs(ASSETS / name, image)]
    for name in stale:
        print(f"difiere o falta: {name}", file=sys.stderr)
    return 1 if stale else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
