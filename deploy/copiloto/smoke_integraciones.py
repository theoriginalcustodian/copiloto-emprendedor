"""Segunda parte de la prueba posterior a publicar: factura en homologación, link de cobro y voz (E1.14).

La corre `scripts/run-smoke-prod.sh` en el servidor. Tres frenos, que mandan sobre todo lo demás:
nunca emite una factura real, nunca cobra y no gasta en voz salvo pedido explícito.

    python smoke_integraciones.py [--con-voz-paga archivo.wav]

Salidas: 0 todo bien · 1 algo falló o faltó · 2 argumentos mal · 3 un freno cortó.
Sólo biblioteca estándar al importar: los tests corren sin las dependencias del servidor.
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import secrets
import sys
import urllib.error
import urllib.request
import wave
from pathlib import Path

import e2e_facturacion_http as factura

MP_ME_URL = "https://api.mercadopago.com/users/me"
MP_TIMEOUT_S = 30
VOZ_TIMEOUT_S = 60
FACTURA = "arca: factura emitida y anulada en homologación"
LINK = "mercadopago: link de cobro con credencial de prueba"
SILENCIO = "voz: el silencio se descarta sin pagar"
VOZ_PAGA = "voz: transcripción real (paga)"
SIN_VOZ = "no se entendió el audio"


class CredencialNoDePrueba(RuntimeError):
    """MercadoPago no confirma que la credencial sea de un vendedor de prueba: no se crea nada."""


class _SinRedireccion(urllib.request.HTTPRedirectHandler):
    """Una redirección llevaría la credencial a otra dirección."""

    def redirect_request(self, *args, **kwargs):
        return None


def _abrir(req, timeout):
    return urllib.request.build_opener(_SinRedireccion).open(req, timeout=timeout)


def exigir_mp_de_prueba(token: str) -> None:
    """Consulta de sólo lectura. Lanza salvo que MercadoPago marque al dueño como `test_user`. El prefijo no
    sirve: las credenciales de prueba y las de producción empiezan igual."""
    if not token or any(not "!" <= c <= "~" for c in token):
        raise CredencialNoDePrueba("la credencial de MercadoPago tiene espacios o caracteres que no corresponden.")
    try:
        req = urllib.request.Request(MP_ME_URL, headers={"Authorization": f"Bearer {token}"})
        with _abrir(req, MP_TIMEOUT_S) as r:
            codigo, cuerpo = r.status, json.loads(r.read().decode("utf-8"))
        tags = cuerpo.get("tags") if codigo == 200 and isinstance(cuerpo, dict) else None
    except Exception:  # noqa: BLE001 — el texto de la excepción puede traer la credencial
        tags = None
    if not (isinstance(tags, list) and "test_user" in tags):
        raise CredencialNoDePrueba("MercadoPago no confirma que la credencial sea de un vendedor de prueba. "
                                   "No se creó nada.")


def _motivo(exc: BaseException) -> str:
    """Tipo y código, nunca el texto: puede traer credenciales."""
    codigo = getattr(exc, "status_code", None)
    return type(exc).__name__ + (f" (status {codigo})" if codigo else "")


def _bien(nombre: str) -> bool:
    print(f"[INT-OK] {nombre}")
    return True


def _falla(nombre: str, motivo: str) -> bool:
    print(f"[INT-FALLA] {nombre}: {motivo}")
    return False


def probar_factura() -> bool:
    try:
        if factura.emitir_y_anular() == 0:
            return _bien(FACTURA)
        return _falla(FACTURA, f"comprobaciones en rojo: {', '.join(factura.fallas)}")
    except factura.AmbienteNoPermitido:
        raise
    except Exception as exc:  # noqa: BLE001
        return _falla(FACTURA, _motivo(exc))


def probar_link_mp(token: str, gateway) -> bool:
    try:
        link = gateway.create_payment_link(
            token, amount=1, external_reference=f"smoke-{secrets.token_hex(4)}",
            notification_url="https://example.com/smoke", title="Prueba posterior a publicar")
        if not link.get("init_point"):
            return _falla(LINK, "el link vino sin init_point")
    except Exception as exc:  # noqa: BLE001
        return _falla(LINK, _motivo(exc))
    return _bien(LINK)


def _silencio_wav() -> bytes:
    """5 s a 16 kHz, mono, 16 bits, todo en cero."""
    salida = io.BytesIO()
    with wave.open(salida, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(bytes(2 * 16000 * 5))
    return salida.getvalue()


def _transcribir(audio: bytes) -> tuple[int, dict]:
    limite = "smoke-" + secrets.token_hex(16)
    cuerpo = (f'--{limite}\r\nContent-Disposition: form-data; name="audio"; filename="smoke.wav"\r\n'
              f"Content-Type: audio/wav\r\n\r\n").encode() + audio + f"\r\n--{limite}--\r\n".encode()
    req = urllib.request.Request(
        factura.BASE + "/transcribir", data=cuerpo, method="POST",
        headers={"Authorization": f"Bearer {factura.TOKEN}",
                 "Content-Type": f"multipart/form-data; boundary={limite}"})
    try:
        with urllib.request.urlopen(req, timeout=VOZ_TIMEOUT_S) as r:
            codigo, crudo = r.status, r.read()
    except urllib.error.HTTPError as exc:
        codigo, crudo = exc.code, exc.read()
    try:
        datos = json.loads(crudo)
    except ValueError:
        datos = None
    return codigo, datos if isinstance(datos, dict) else {}


def probar_silencio(hay_voz) -> bool:
    try:
        audio = _silencio_wav()
        # Si el filtro desplegado no lo frena, mandarlo sería pagar una transcripción.
        if hay_voz(audio, "audio/wav"):
            return _falla(SILENCIO, "el filtro dice que el silencio tiene voz; no se mandó")
        codigo, datos = _transcribir(audio)
        if codigo != 422 or datos.get("detail") != SIN_VOZ:
            return _falla(SILENCIO, f"se esperaba 422 «{SIN_VOZ}» y contestó {codigo}")
    except Exception as exc:  # noqa: BLE001
        return _falla(SILENCIO, _motivo(exc))
    return _bien(SILENCIO)


def probar_voz_paga(ruta: str) -> bool:
    try:
        codigo, datos = _transcribir(Path(ruta).read_bytes())
        if codigo != 200 or not str(datos.get("transcript") or "").strip():
            return _falla(VOZ_PAGA, f"se esperaba 200 con texto y contestó {codigo}")
    except Exception as exc:  # noqa: BLE001
        return _falla(VOZ_PAGA, _motivo(exc))
    return _bien(VOZ_PAGA)


def _repo() -> Path:
    return Path(os.environ.get("UC_REPO_DESPLEGADO") or Path(__file__).resolve().parents[2])


def cargar_gateway(**opciones):
    motor = str(_repo() / "motor")
    if motor not in sys.path:
        sys.path.insert(0, motor)
    from clients.agent.providers.mercadopago_gateway import MercadoPagoGateway
    return MercadoPagoGateway(**opciones)


def cargar_hay_voz():
    """El filtro del árbol DESPLEGADO, por ruta. Se registra antes de ejecutar: su `@dataclass` lo necesita."""
    spec = importlib.util.spec_from_file_location("audio_sin_voz", _repo() / "apps" / "copiloto" / "audio_sin_voz.py")
    modulo = importlib.util.module_from_spec(spec)
    sys.modules["audio_sin_voz"] = modulo
    spec.loader.exec_module(modulo)
    return modulo.hay_voz


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if argv and (len(argv) != 2 or argv[0] != "--con-voz-paga"):
        print("uso: smoke_integraciones.py [--con-voz-paga <archivo.wav>]")
        return 2
    voz_paga = argv[1] if argv else None
    if voz_paga is not None and not os.path.isfile(voz_paga):
        print("no existe el archivo de --con-voz-paga")
        return 2

    sin_cuenta = None
    try:
        factura.preparar()
    except (Exception, SystemExit) as exc:  # noqa: BLE001 — el link no depende de la cuenta de pruebas
        sin_cuenta = f"no se pudo preparar la cuenta de pruebas ({_motivo(exc)})"

    token = os.environ.get("SMOKE_MP_ACCESS_TOKEN", "")
    resultados = []
    try:
        if sin_cuenta is None:
            factura.exigir_homologacion()
        if token:
            exigir_mp_de_prueba(token)

        resultados.append(_falla(FACTURA, sin_cuenta) if sin_cuenta else probar_factura())
        if not token:
            resultados.append(_falla(LINK, "falta SMOKE_MP_ACCESS_TOKEN en el servidor"))
        else:
            try:
                gateway = cargar_gateway()
            except Exception as exc:  # noqa: BLE001
                resultados.append(_falla(LINK, _motivo(exc)))
            else:
                resultados.append(probar_link_mp(token, gateway))
        if sin_cuenta:
            resultados.append(_falla(SILENCIO, sin_cuenta))
        else:
            try:
                hay_voz = cargar_hay_voz()
            except Exception as exc:  # noqa: BLE001
                resultados.append(_falla(SILENCIO, _motivo(exc)))
            else:
                resultados.append(probar_silencio(hay_voz))
        if voz_paga is None:
            print(f"[INT-APAGADA] {VOZ_PAGA}. Se prende con --con-voz-paga <archivo.wav>")
        else:
            resultados.append(_falla(VOZ_PAGA, sin_cuenta) if sin_cuenta else probar_voz_paga(voz_paga))
    except (factura.AmbienteNoPermitido, CredencialNoDePrueba) as freno:
        print(f"ABORTA: {freno}")
        return 3

    esperados = 3 if voz_paga is None else 4
    print(f"integraciones: {sum(resultados)} de {esperados}")
    return 0 if sum(resultados) == esperados else 1


if __name__ == "__main__":
    sys.exit(main())
