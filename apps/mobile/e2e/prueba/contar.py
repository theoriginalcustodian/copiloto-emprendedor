"""Por cada borrado de datos: milésimas hasta que arranca la app, y si venció el temporizador de Android."""
import re
import sys
from datetime import datetime

PAQUETE = "app.copiloto.emprendedor.e2e"
borrado, intervalos, avisos = None, [], 0
for linea in open(sys.argv[1], encoding="utf-8", errors="replace"):
    hora = re.match(r"(\d\d-\d\d \d\d:\d\d:\d\d\.\d{3})", linea)
    if "Destroy timeout of remove-task" in linea:
        avisos += 1
        print("AVISO", linea.strip()[:200])
    if not hora:
        continue
    t = datetime.strptime("2026-" + hora[1], "%Y-%m-%d %H:%M:%S.%f")
    if "Force stopping " + PAQUETE in linea and linea.rstrip().endswith("clear data"):
        borrado = t
    elif borrado and "START u0" in linea and "cmp=" + PAQUETE + "/" in linea:
        intervalos.append(round((t - borrado).total_seconds() * 1000))
        borrado = None
print(f"arranques tras borrar: {len(intervalos)}; avisos del temporizador: {avisos}")
print("milésimas:", sorted(intervalos))
