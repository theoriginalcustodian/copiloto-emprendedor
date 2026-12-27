"""Ayudante de una recorrida: deja que un guion cambie lo que contesta de mentira el servidor de prueba.

    python3 ayuda.py <UC_ENTORNO_DIR> <puerto>

GET /arca?texto=rechazo|caida   (vacío = normal)      GET /voz?texto=<lo que se dictó>
Sólo escucha en 127.0.0.1 y sólo escribe esos dos archivos. Lo llama Maestro, que corre en la máquina, no en el teléfono.
"""
import os
import shutil
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

DIR, PUERTO = Path(sys.argv[1]), int(sys.argv[2])
ARCHIVOS = {"/arca": "arca_falla.txt", "/voz": "voz.txt"}


class Pedido(BaseHTTPRequestHandler):
    def log_message(self, *_):  # sin salida de errores abierta, anotar cada pedido lo dejaría sin contestar
        pass

    def do_GET(self):
        u = urlparse(self.path)
        texto = parse_qs(u.query).get("texto", [""])[0]
        if u.path == "/fijar":
            # Maestro no sostiene el dedo: se mantiene apretado el micrófono y se sube, para fijar la grabación.
            y = int(texto)
            pasos = f"input motionevent DOWN 958 {y}; sleep 1.5; input motionevent MOVE 958 {y - 150}; sleep 0.3; input motionevent MOVE 958 {y - 400}; sleep 0.3; input motionevent UP 958 {y - 400}"
            adb = shutil.which("adb") or os.environ.get("ANDROID_HOME", "/usr/local/lib/android/sdk") + "/platform-tools/adb"
            try:
                r = subprocess.run([adb, "-s", "emulator-5554", "shell", pasos], timeout=30, capture_output=True, text=True)
                salida = f"{r.returncode} {r.stdout} {r.stderr}"
                bien = r.returncode == 0
            except Exception as e:  # que se vea en el registro por qué no anduvo
                salida, bien = repr(e), False
            print("fijar:", salida, flush=True)
            self.send_response(200 if bien else 500)
            self.end_headers()
            self.wfile.write(salida.encode())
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
