"""Cobertura cross-tenant PROFUNDA del front-door (SEC-A2-2, cierra el límite declarado de
`test_adversarial_frontdoor_por_ruta.py`).

Aquel test corta, en casi todas las rutas, antes de la capa de datos (body inválido). Acá cada ruta
tenant-scoped recibe un pedido bien formado generado desde su propio esquema OpenAPI, con el `cliente_id`
de B sembrado en el texto libre de path, query y body, y además en la query y en un header; el token es el
de A. Aserto: ningún pedido es cortado por el límite de pedidos y el espía de factories sólo ve a A.

Sin medir el alcance, "B no aparece" no distingue aislamiento de rutas que cortan antes (instrumento
ciego): las operaciones que NO llegan a la capa de datos están declaradas en `_NO_LLEGAN`, y la lista
tiene que ser exacta. Una ruta nueva entra sola por OpenAPI; si no llega, hay que declararla con su motivo.
"""
from __future__ import annotations

import pytest

from test_adversarial_frontdoor_por_ruta import frontdoor  # noqa: F401  (fixture)
from contexto_tenant import declarar_tenant

_PUBLICAS = ("/health", "/openapi.json", "/docs", "/redoc", "/auth/", "/legal", "/mp/webhook", "/webhook")

# Valor válido por nombre de campo o parámetro: con `b_id` la validación cortaría antes de los datos.
_CAMPO = {
    "cuit": "20111111112", "a_quien": "empresas", "formalidad": "cercano", "largo_respuesta": "breve",
    "modo_ceremonia": "confirmacion", "telefono": "1155555555", "cantidad": "1", "precio_unitario": "100",
    "precio": "100", "monto": "100", "monto_sugerido": "100", "importe": "100", "origen": "manual",
    "service": "gmail", "funcion": "soporte_tecnico", "fecha": "2026-01-15", "categoria": "mercaderia",
    "seccion": "presupuestos", "email": "a@example.com",
}

# `estado` significa algo distinto en cada ruta: se pisa sólo en el body de estas dos.
_CUERPO = {
    ("patch", "/presupuestos/{presupuesto_id}/estado"): {"estado": "aprobado"},
    ("patch", "/mi-dia/tarjetas/{tarjeta_id}/estado"): {"estado": "hecha"},
}

_SERVICIO = "necesita Temporal o un servicio que la prueba no levanta"
_ARCHIVO = "recibe un archivo"
_REGLA = "una regla del negocio corta antes"
_SIN_DATOS = "no usa datos de la cuenta"
_CONSOLA = "es de la consola, con otro permiso"

# Operaciones que no llegan a la capa de datos: su aislamiento NO lo prueba este test.
_NO_LLEGAN: dict[tuple[str, str], str] = {
    ("POST", "/chat"): _SERVICIO,
    ("POST", "/soporte/chat"): _SERVICIO,
    ("POST", "/warm"): _SERVICIO,
    ("POST", "/salud/canario"): _SERVICIO,
    ("GET", "/mp/connect"): _SERVICIO,
    ("GET", "/mi-dia/calendario"): _SERVICIO,
    ("POST", "/afip/facturas"): _SERVICIO,
    ("GET", "/afip/facturas/pendientes"): _SERVICIO,     # su caso hostil está en test_adversarial_multitenant.py
    ("GET", "/afip/facturas/{factura_id}"): _SERVICIO,
    ("POST", "/afip/facturas/{factura_id}/datos-venta"): _SERVICIO,
    ("POST", "/afip/facturas/{factura_id}/items"): _SERVICIO,
    ("POST", "/afip/facturas/{factura_id}/cliente"): _SERVICIO,
    ("POST", "/afip/facturas/{factura_id}/confirmar"): _SERVICIO,
    ("POST", "/afip/facturas/{factura_id}/cancelar"): _SERVICIO,
    ("DELETE", "/afip/facturas/{factura_id}/items/{indice}"): _SERVICIO,
    ("DELETE", "/afip/facturas/{factura_id}/items/clave/{clave}"): _SERVICIO,
    ("POST", "/afip/comprobantes/anular"): _SERVICIO,
    ("GET", "/afip/anulaciones/{anulacion_id}"): _SERVICIO,
    ("POST", "/afip/anulaciones/{anulacion_id}/confirmar"): _SERVICIO,
    ("POST", "/transcribir"): _ARCHIVO,
    ("POST", "/chat/audio"): _ARCHIVO,
    ("POST", "/chat/foto"): _ARCHIVO,
    ("POST", "/soporte/chat/audio"): _ARCHIVO,
    ("POST", "/soporte/tickets/{ticket_id}/adjuntos"): _ARCHIVO,
    ("POST", "/feedback/audio"): _ARCHIVO,
    ("POST", "/gastos/leer-foto"): _ARCHIVO,
    ("POST", "/me/legal/aceptar"): _REGLA,
    ("POST", "/afip/comprobar"): _REGLA,     # el cuerpo genérico pide homologación, que es sólo para admin
    ("GET", "/composio/connect"): _REGLA,
    ("DELETE", "/composio/connection"): _REGLA,
    ("POST", "/afip/perfil"): _REGLA,
    ("POST", "/afip/conectar"): _REGLA,
    ("POST", "/afip/ambiente"): _REGLA,
    ("GET", "/perfil-negocio/ejemplo"): _REGLA,
    ("GET", "/mp/callback"): _REGLA,
    ("POST", "/mp/complete"): _REGLA,
    ("GET", "/capacidades"): _SIN_DATOS,
    ("GET", "/app/version"): _SIN_DATOS,
    ("GET", "/admin/salud"): _CONSOLA,
    ("GET", "/admin/uso"): _CONSOLA,
    ("GET", "/admin/tenants"): _CONSOLA,
    ("GET", "/admin/errores"): _CONSOLA,
    ("GET", "/admin/auditoria"): _CONSOLA,
    ("GET", "/admin/soporte"): _CONSOLA,
    ("GET", "/admin/soporte/tickets"): _CONSOLA,
    ("GET", "/admin/soporte/tickets/{ticket_id}"): _CONSOLA,
    ("POST", "/admin/soporte/tickets/{ticket_id}/responder"): _CONSOLA,
    ("POST", "/admin/errores/{trauma_id}/reintentar"): _CONSOLA,
    ("POST", "/admin/feedback/{feedback_id}/escuchado"): _CONSOLA,
    ("POST", "/admin/tenants/{cliente_id}/borrar"): _CONSOLA,
    ("POST", "/admin/tenants/{cliente_id}/estado"): _CONSOLA,
    ("POST", "/app/fallas"): ("el cuerpo exige versión y ruta con formato fijo; "
                              "la cubre su caso en `_por_ruta`"),
}


def _valor(esquema: dict, comps: dict, b_id: str, nombre: str = "", prof: int = 0):
    if prof > 8:
        return None
    if nombre in _CAMPO:
        return _CAMPO[nombre]
    if "$ref" in esquema:
        return _valor(comps[esquema["$ref"].split("/")[-1]], comps, b_id, nombre, prof + 1)
    if "const" in esquema:
        return esquema["const"]
    if "enum" in esquema:
        return esquema["enum"][0]
    for k in ("anyOf", "oneOf", "allOf"):
        if k in esquema:
            return _valor(esquema[k][0], comps, b_id, nombre, prof + 1)
    t = esquema.get("type")
    if t == "object" or "properties" in esquema:
        return {n: _valor(s, comps, b_id, n, prof + 1) for n, s in esquema.get("properties", {}).items()}
    if t == "array":
        return [_valor(esquema.get("items", {}), comps, b_id, nombre, prof + 1)]
    if t == "integer":
        return 1
    if t == "number":
        return 1.0
    if t == "boolean":
        return False
    if t == "string" and esquema.get("format") == "date":
        return "2026-01-15"
    return b_id


def _rutas(app):
    spec = app.openapi()
    comps = spec.get("components", {}).get("schemas", {})
    for path, ops in spec["paths"].items():
        if path.startswith(_PUBLICAS):
            continue
        for verbo, op in ops.items():
            if verbo not in ("get", "post", "put", "patch", "delete"):
                continue
            yield path, verbo, op, comps


def _comparar_alcance(no_llegaron: set, declaradas: set) -> None:
    sin_declarar = sorted(no_llegaron - declaradas)
    ya_no_van = sorted(declaradas - no_llegaron)
    assert not sin_declarar and not ya_no_van, (
        f"`_NO_LLEGAN` no coincide con lo medido.\n"
        f"Faltan en la lista (no llegaron a los datos): {sin_declarar}\n"
        f"Sobran en la lista (llegaron a los datos o ya no existen): {ya_no_van}")


def test_cross_tenant_profundo_todas_las_rutas(frontdoor):  # noqa: F811
    c, espia, a, b = frontdoor
    total, no_llegaron, directas = 0, set(), set()
    for path, verbo, op, comps in _rutas(c.app):
        total += 1
        url = path
        params = {"cliente_id": b.cliente_id, "tenant": b.cliente_id}
        for p in op.get("parameters", []):
            donde = p.get("in")
            if donde == "path":
                valor = _valor(p.get("schema", {}), comps, b.cliente_id, p["name"])
                url = url.replace("{" + p["name"] + "}", str(valor))
            elif donde == "query" and p.get("required"):
                params[p["name"]] = _valor(p.get("schema", {}), comps, b.cliente_id, p["name"])
        kw = {"headers": {"Authorization": f"Bearer {a.token}", "X-Cliente-Id": b.cliente_id},
              "params": params}
        body_esq = (op.get("requestBody", {}).get("content", {}).get("application/json", {}) or {}).get("schema")
        if body_esq:
            cuerpo = _valor(body_esq, comps, b.cliente_id)
            if (verbo, path) in _CUERPO:
                cuerpo.update(_CUERPO[(verbo, path)])
            kw["json"] = cuerpo
        antes, consultas_antes = len(espia.vistos), len(espia.consultas)
        # `request` y no `c.delete`/`c.get`: esos atajos no aceptan `json`.
        r = c.request(verbo.upper(), url, **kw)
        ruta = f"{verbo.upper()} {path}"
        assert r.status_code != 429, f"{ruta}: la cortó el límite de pedidos, no se probó nada"
        vistos = set(espia.vistos[antes:])
        assert vistos <= {a.cliente_id, None}, f"{ruta}: la capa de datos operó con otra cuenta: {vistos}"
        for sql, parametros in espia.consultas[consultas_antes:]:
            directas.add(ruta)
            valores = parametros.values() if isinstance(parametros, dict) else (parametros or ())
            assert a.cliente_id in map(str, valores), (
                f"{ruta}: la consulta no recibió la cuenta de la sesión: {' '.join(sql.split())}")
        if len(espia.vistos) == antes:
            no_llegaron.add((verbo.upper(), path))
        declarar_tenant(None)
    print(f"\nPROFUNDO: {total} rutas, {total - len(no_llegaron)} llegaron a la capa de datos, "
          f"{len(no_llegaron)} no")
    _comparar_alcance(no_llegaron, set(_NO_LLEGAN))
    assert len(directas) >= 9, f"sólo {len(directas)} rutas con consulta directa: el espía está ciego"
    assert total >= 100, f"solo {total} rutas recorridas: el generador está ciego"


def test_una_ruta_que_no_llega_y_no_esta_declarada_falla():
    declaradas = set(_NO_LLEGAN)
    with pytest.raises(AssertionError, match="/inventada"):
        _comparar_alcance(declaradas | {("GET", "/inventada")}, declaradas)
