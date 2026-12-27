#!/usr/bin/env python3
"""PRUEBA E1.112: cruza los toques de Maestro con la barra de Android y con la ventana que los tomó."""
import datetime as dt
import pathlib
import re
import sys

AR = dt.timezone(dt.timedelta(hours=-3))
TOQUE = re.compile(r"^(\d\d:\d\d:\d\d\.\d+).*Tapping at \(?(\d+), ?(\d+)")


def leer(p):
    return p.read_text(encoding="utf-8", errors="replace") if p.exists() else ""


def vigia(carpeta):
    out = []
    for linea in leer(carpeta / "vigia.log").splitlines():
        m = re.match(r"(\d+\.\d+) (.*)", linea)
        if m:
            d = m.group(2)
            visible = bool(re.search(r"type=navigationBars[^;]*visible=true", d))
            pasajera = bool(re.search(r"Transient[^;]*navigationBars", d))
            teclado = "mInputShown=true" in d
            out.append((float(m.group(1)), visible, pasajera, teclado, d))
    return out


def toques(carpeta):
    dia = dt.datetime.now(AR).date()
    out, paso = [], "?"
    for ruta in sorted(carpeta.rglob("maestro.log")):
        for linea in leer(ruta).splitlines():
            if linea.rstrip().endswith("RUNNING"):
                paso = linea.rstrip()[:-8].split(" - ")[-1].split("] ")[-1][-70:]
            m = TOQUE.match(linea)
            if m:
                hora = dt.time.fromisoformat(m.group(1)[:12])
                out.append((dt.datetime.combine(dia, hora, AR).timestamp(), int(m.group(2)), int(m.group(3)), paso))
    return out


def estado(muestras, t):
    """Barra en el momento t y hace cuántos segundos estaba a la vista."""
    antes = [s for s in muestras if s[0] <= t]
    if not antes:
        return None
    ultimo, desde = antes[-1], None
    for s in reversed(antes):
        if not s[1]:
            break
        desde = s[0]
    return ultimo, (t - desde if desde else 0.0)


def eventos(carpeta):
    out = []
    for linea in leer(carpeta / "interaccion.log").splitlines():
        m = re.match(r"\s*(\d+\.\d+).*input_interaction: *(.*)", linea)
        if m:
            out.append((float(m.group(1)), m.group(2)))
    return out


def describir(e):
    if e is None:
        return "barra=? sin muestra"
    (_, visible, pasajera, teclado, _), seg = e
    clase = ("pasajera" if pasajera else "fija") if visible else "oculta"
    return f"barra={clase} seg_a_la_vista={seg:.1f} teclado={'abierto' if teclado else 'cerrado'}"


def vuelta(modo, carpeta, detalle):
    muestras, tt, ev = vigia(carpeta), toques(carpeta), eventos(carpeta)
    fallo = leer(carpeta / "rc").strip() not in ("", "0")
    tomados = [(t, v) for t, v in ev if "NavigationBar" in v]
    con_barra = sum(1 for t, x, y, _ in tt if (e := estado(muestras, t)) and e[0][1] and not e[0][3])
    margen = re.search(r'text="mb=(\d+)', leer(carpeta / "ui.xml"))
    if detalle:
        print(f"E112|{modo}|{carpeta.name}|{'FALLA' if fallo else 'PASA'}|toques={len(tt)} tomados_por_la_barra={len(tomados)} con_barra_y_sin_teclado={con_barra} margen_al_final={margen.group(1) if margen else '?'}")
        previa, inicio = False, None
        for s in muestras:
            if tt and s[0] < tt[0][0] - 5:
                previa = s[1]
                continue
            if s[1] and not previa:
                inicio = s[0]
                antes = [f"{p} ({x},{y}) hace {s[0]-t:.1f}s" for t, x, y, p in tt if t <= s[0]][-1:]
                print(f"E112|aparece|{s[0]:.1f}|pasajera={s[2]} teclado={s[3]}|último toque: {antes}")
            if previa and not s[1] and inicio:
                print(f"E112|se-va|{s[0]:.1f}|duró={s[0]-inicio:.1f}s")
                inicio = None
            previa = s[1]
        for t, v in tomados:
            cerca = min(tt, key=lambda q: abs(q[0] - t), default=None)
            print(f"E112|tomado|{t:.1f}|{v[:200]}|toque={cerca[1:] if cerca else None}|{describir(estado(muestras, t))}")
        if fallo and tt:
            t, x, y, p = tt[-1]
            cerca = [v[:200] for te, v in ev if te <= t + 1.5][-1:]
            print(f"E112|perdido|{t:.1f}|{p}|({x},{y})|{describir(estado(muestras, t))}|última interacción: {cerca}|margen={margen.group(1) if margen else '?'}")
            for s in [s for s in muestras if t - 8 <= s[0] <= t + 4]:
                print(f"E112|vigía|{s[0]-t:+.1f}s|{s[4][:600]}")
    return fallo, len(tt), len(tomados), con_barra


def main(args):
    modo, total = args[0], "--total" in args
    res = [vuelta(modo, pathlib.Path(a), not total) for a in args[1:] if a != "--total"]
    if total:
        f, t, b, c = (sum(r[i] for r in res) for i in range(4))
        print(f"E112 TOTAL {modo}: vueltas={len(res)} vueltas_con_falla={f} toques={t} tomados_por_la_barra={b} toques_con_barra_y_sin_teclado={c}")


if __name__ == "__main__":
    main(sys.argv[1:])
