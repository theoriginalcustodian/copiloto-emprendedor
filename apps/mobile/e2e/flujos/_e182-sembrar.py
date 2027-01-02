"""PRUEBA E1.182 (no se mergea): deja una factura que no salió y otra sin terminar, con datos inventados."""
import datetime as dt
import json
import os
import subprocess
import sys
import time
import uuid

sys.path.insert(0, os.path.join(sys.argv[1], "../../../scripts/entorno-prueba"))
import recorrido as r  # noqa: E402

r.comprobar_identidad()
tok = r.entrar("completo@copiloto.test")
hoy = dt.datetime.now(dt.timezone(dt.timedelta(hours=-3)))


def escribir(nombre, texto):
    subprocess.run(["sudo", "tee", os.path.join(r.DIR, nombre)], input=texto.encode(), stdout=subprocess.DEVNULL, check=True)


def borrador(nombre, monto, item):
    _, x = r.pedir("POST", "/afip/facturas", tok, {"cuit": r.CUIT, "idem_key": uuid.uuid4().hex})
    f = x["factura_id"]
    time.sleep(1)
    r.pedir("POST", f"/afip/facturas/{f}/datos-venta", tok, {"fecha": hoy.date().isoformat(), "concepto": 1, "condicion_venta": "Contado"})
    r.pedir("POST", f"/afip/facturas/{f}/items", tok, {"descripcion": item, "cantidad": 1, "precio_unitario": monto})
    r.pedir("POST", f"/afip/facturas/{f}/cliente", tok, {"nombre": nombre, "tipo_doc": 99, "nro_doc": "0", "condicion_iva": 5})
    time.sleep(2)
    return f


escribir("arca_falla.txt", "no_atiende")
f = borrador("Almacén Los Tilos", "48500.00", "Reparación de heladera")
e = r.pedir("GET", f"/afip/facturas/{f}", tok)[1]
print(r.pedir("POST", f"/afip/facturas/{f}/confirmar", tok, {"token": e.get("token_confirmacion") or ""}))
time.sleep(20)
borrador("Kiosco La Esquina", "12300.00", "Service de cafetera")
vencio = (hoy - dt.timedelta(hours=5)).astimezone(dt.timezone.utc).isoformat()
escribir("pendientes_extra.json", json.dumps([
    {"factura_id": "foto-emitiendo", "situacion": "emitiendo", "cliente": "Ferretería El Puente", "total": "7800.00", "aviso": None, "vence": None},
    {"factura_id": "foto-vencida", "situacion": "vencida", "cliente": "Taller La Rueda Azul de la Avenida", "total": "156000.00", "aviso": None, "vence": vencio},
]))
escribir("arca_falla.txt", "")
lista = r.pedir("GET", "/afip/facturas/pendientes", tok)[1]
print("situaciones:", [x["situacion"] for x in lista["facturas"]])
assert {"no_salio", "sin_terminar"} <= {x["situacion"] for x in lista["facturas"]}
