"""Ayudante de una recorrida: deja que un guion cambie lo que contesta de mentira el servidor de prueba.

    python3 ayuda.py <UC_ENTORNO_DIR> <puerto>

GET /arca?texto=rechazo|caida   (vacío = normal)      GET /voz?texto=<lo que se dictó>
Sólo escucha en 127.0.0.1 y sólo escribe esos dos archivos. Lo llama Maestro, que corre en la máquina, no en el teléfono.
"""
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
