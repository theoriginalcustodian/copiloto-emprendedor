"""Ayudante de una recorrida: deja que un guion cambie lo que contesta de mentira el servidor de prueba.

    python3 ayuda.py <UC_ENTORNO_DIR> <puerto>

GET /arca?texto=rechazo|caida   (vacío = normal)      GET /voz?texto=<lo que se dictó>
Sólo escucha en 127.0.0.1 y sólo escribe esos dos archivos. Lo llama Maestro, que corre en la máquina, no en el teléfono.
"""
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

DIR, PUERTO = Path(sys.argv[1]), int(sys.argv[2])
ARCHIVOS = {"/arca": "arca_falla.txt", "/voz": "voz.txt"}


PAQUETE = "app.copiloto.emprendedor.e2e"
BASE = f"/data/data/{PAQUETE}/databases"


def adb(*args, **kw):
    ejecutable = shutil.which("adb") or os.environ.get("ANDROID_HOME", "/usr/local/lib/android/sdk") + "/platform-tools/adb"
    r = subprocess.run([ejecutable, "-s", "emulator-5554", *args], capture_output=True, timeout=60, **kw)
    if r.returncode != 0:
        print("adb", args, r.returncode, r.stderr[-300:], flush=True)
    return r.stdout


def hilo_largo():
    """Cambia el historial guardado por 300 mensajes, abre la app con animaciones y captura mientras baja."""
    try:
        time.sleep(3)
        adb("shell", "am", "force-stop", PAQUETE)
        tmp = Path(tempfile.mkdtemp())
        for nombre in ("RKStorage", "RKStorage-wal", "RKStorage-journal"):
            adb("pull", f"{BASE}/{nombre}", str(tmp / nombre))
        con = sqlite3.connect(tmp / "RKStorage")
        claves = [k for (k,) in con.execute("select key from catalystLocalStorage where key like 'copiloto-chat-msgs%'")]
        print("claves:", len(claves), flush=True)
        mensajes = [{"id": f"largo-{i}", "role": "assistant" if i % 2 else "user",
                     "text": f"Mensaje {i} " + "texto de relleno " * (1 + i % 9)} for i in range(300)]
        for clave in claves:
            con.execute("update catalystLocalStorage set value=? where key=?", (json.dumps(mensajes), clave))
        con.commit()
        con.execute("pragma journal_mode=delete")
        con.close()
        uid = adb("shell", "stat", "-c", "%u", BASE).decode().strip()
        adb("shell", "rm", "-f", f"{BASE}/RKStorage-wal", f"{BASE}/RKStorage-shm", f"{BASE}/RKStorage-journal")
        adb("push", str(tmp / "RKStorage"), f"{BASE}/RKStorage")
        adb("shell", f"chown {uid}:{uid} {BASE}/RKStorage && chmod 660 {BASE}/RKStorage && restorecon {BASE}/RKStorage")
        adb("shell", "settings", "put", "global", "animator_duration_scale", "1")
        destino = Path("salida/hilo")
        destino.mkdir(parents=True, exist_ok=True)
        inicio = time.monotonic()
        adb("shell", "monkey", "-p", PAQUETE, "-c", "android.intent.category.LAUNCHER", "1")
        toque = None
        while (t := time.monotonic() - inicio) < 24:
            if toque is None and t >= 8:
                adb("shell", "input", "swipe", "540", "1918", "540", "234", "400")
                toque = time.monotonic() - inicio
                print("hilo: arrastre para subir la charla a los ms", int(toque * 1000), flush=True)
                continue
            (destino / f"t{int(t * 1000):05d}.png").write_bytes(adb("exec-out", "screencap", "-p"))
            time.sleep(3 if toque and t - toque > 5 else 0.3 if t > 7 else 1.5)
        adb("shell", "settings", "put", "global", "animator_duration_scale", "0")
        print("hilo: listo", flush=True)
    except Exception as e:
        print("hilo:", repr(e), flush=True)


class Pedido(BaseHTTPRequestHandler):
    def log_message(self, *_):  # sin salida de errores abierta, anotar cada pedido lo dejaría sin contestar
        pass

    def do_GET(self):
        u = urlparse(self.path)
        texto = parse_qs(u.query).get("texto", [""])[0]
        if u.path == "/hilo":
            threading.Thread(target=hilo_largo).start()
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"ok")
            return
        mal = u.path not in ARCHIVOS or (u.path == "/arca" and texto not in ("", "rechazo", "caida"))
        if not mal:
            archivo = DIR / ARCHIVOS[u.path]
            if texto:
                archivo.write_text(texto, encoding="utf-8")
                archivo.chmod(0o644)
            else:
                archivo.unlink(missing_ok=True)
        self.send_response(400 if mal else 200)
        self.end_headers()
        self.wfile.write(b"mal" if mal else b"ok")


HTTPServer(("127.0.0.1", PUERTO), Pedido).serve_forever()
