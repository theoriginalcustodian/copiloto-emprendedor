"""Perfil del negocio + "soul" del copiloto — UNA fila por tenant (capa CLIENTE, multi-tenant).

Qué es: los pocos datos que hacen que el copiloto hable del negocio del emprendedor y no de uno
genérico. Se inyecta al system prompt por turno (ver `perfil_negocio_prompt.bloque_de_contexto`).

Qué NO es: el perfil FISCAL. Razón social, CUIT, domicilio y condición IVA ya viven en `afip_perfil`
y no se duplican acá — una segunda copia de un dato que ya existe diverge, y encima obligaría al
usuario a cargarlo dos veces.

Aislamiento por tenant: filtro EXPLÍCITO por `cliente_id` en CADA query. Es la barrera efectiva — el
proceso usa el rol owner de `DATABASE_URL`, que BYPASSA la policy RLS (mismo criterio que
`mp_credential_store` y `afip_comprobante_store`).
"""
from __future__ import annotations

from contextlib import closing
from typing import Callable

_SCHEMA = "uc_factory"
_TABLE = f"{_SCHEMA}.copiloto_perfil_negocio"

# Allowlists de los campos de opción. Viven acá (no en el módulo web) porque son parte del contrato de
# datos: el prompt las lee para traducirlas a lenguaje natural, y los tests las recorren enteras.
A_QUIEN = ("empresas", "consumidor_final", "ambos")
FORMALIDAD = ("formal", "cercano")
LARGO_RESPUESTA = ("breve", "detallado")

# ── el modo de ceremonia (contrato de modos §3) ──────────────────────────────────────────────────
# Vive acá y no en la app **por dos razones distintas**, y la segunda es la que importa: si viviera
# en el teléfono, cambiar de teléfono resetearía el modo (molesto) — pero además la app podría mandar
# `automatico` sobre algo sensible, y el backend no tendría con qué contradecirla. El backend decide
# y el backend impone; la app refleja.
CONFIRMACION, AUTOMATICO = "confirmacion", "automatico"
MODOS = (CONFIRMACION, AUTOMATICO)


def modo_de(perfil: dict | None) -> str:
    """El modo efectivo de un perfil. **Fail-closed: todo lo que no sea exactamente `automatico` es
    confirmación.**

    Está escrito como allowlist de UNO y no como «si dice confirmacion → confirmación», que es la
    forma que parece equivalente y no lo es: con un perfil `None`, una columna que todavía no existe,
    un typo (`automatic`) o basura, la segunda dejaría pasar el modo permisivo por omisión. Un
    default permisivo por un error de lectura es la clase de bug que se descubre por un registro que
    nadie autorizó — y para entonces ya se guardó.
    """
    if not isinstance(perfil, dict):
        return CONFIRMACION
    return AUTOMATICO if perfil.get("modo_ceremonia") == AUTOMATICO else CONFIRMACION

# Campo -> largo máximo. `que_vende` es el único de formato libre largo: es la descripción del negocio.
LIMITES = {"que_vende": 500, "nombre_comercial": 120, "horario_atencion": 120, "nombre_copiloto": 120,
           "telefono": 40, "email": 254}

# SM-C3 (decisión del operador 2026-10-12): lo mínimo para pasar del onboarding a la app. `a_quien`
# NO entra: su default es `"ambos"` y `upsert` crea la fila con los defaults del resto, así que
# «no vacío» sobre él pasa SIEMPRE y el gate sería hueco. Los dos de acá defaultean a `""`: vacío es señal real.
CAMPOS_OBLIGATORIOS = ("que_vende", "nombre_comercial")

CAMPOS = ("que_vende", "a_quien", "nombre_comercial", "horario_atencion", "telefono", "email",
          "formalidad", "largo_respuesta", "nombre_copiloto", "modo_ceremonia")

# El default de `modo_ceremonia` es `confirmacion`, y para usuarios NUEVOS también: el que recién
# llega no descubre el producto viendo cosas guardarse solas. Se cambia solo, cuando ya confía.
_DEFAULTS = {"que_vende": "", "a_quien": "ambos", "nombre_comercial": "", "horario_atencion": "",
             "telefono": "", "email": "", "formalidad": "cercano", "largo_respuesta": "breve", "nombre_copiloto": "",
             "modo_ceremonia": CONFIRMACION}


def faltantes_perfil_minimo(perfil: dict | None) -> list[str]:
    """Los campos obligatorios que NO tienen contenido. `[]` = el perfil mínimo está completo.

    Fail-closed: sin perfil (`None`, nunca configuró nada) faltan los dos. Un campo de sólo espacios
    cuenta como vacío: es lo que se tipea para «saltear» un campo obligatorio.
    """
    if not isinstance(perfil, dict):
        return list(CAMPOS_OBLIGATORIOS)
    return [c for c in CAMPOS_OBLIGATORIOS if not str(perfil.get(c) or "").strip()]


class PerfilNegocioStore:
    def __init__(self, conn_factory: Callable, cliente_id: str) -> None:
        self._conn_factory = conn_factory
        self._cid = cliente_id

    def get(self) -> dict | None:
        """El perfil de ESTE tenant, o `None` si nunca configuró nada.

        `None` NO es un error: es el estado normal del primer día, y el endpoint lo devuelve como
        `{"perfil": null}` con 200 — nunca 404. Un 404 acá empujaría al cliente a tratar "todavía no
        lo llenó" como "algo salió mal".
        """
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"SELECT {', '.join(CAMPOS)}, updated_at FROM {_TABLE} WHERE cliente_id=%s",
                (self._cid,))
            row = cur.fetchone()
        if not row:
            return None
        perfil = dict(zip(CAMPOS, row[:len(CAMPOS)]))
        perfil["actualizado_en"] = row[len(CAMPOS)]
        return perfil

    def upsert(self, cambios: dict) -> dict:
        """Actualización PARCIAL: sólo las claves presentes en `cambios` se tocan.

        Por qué parcial y no reemplazo total: la pantalla de Ajustes tiene dos secciones (negocio y
        personalidad) que se guardan por separado. Con reemplazo total, guardar una borraría la otra
        salvo que el cliente reenvíe siempre el objeto completo — y el día que se agregue un campo
        nuevo, un cliente viejo lo borraría sin querer al guardar.

        Para VACIAR un campo se manda `""` explícito; ausente significa "no lo toques".

        La fila se crea con los DEFAULTS del resto si todavía no existía, así que el primer POST
        parcial no deja columnas en NULL.
        """
        campos = [c for c in CAMPOS if c in cambios]
        if not campos:
            raise ValueError("no hay ningún campo para actualizar")
        fila = {**_DEFAULTS, **{c: cambios[c] for c in campos}}
        with closing(self._conn_factory()) as conn, conn.cursor() as cur:
            cur.execute(
                f"INSERT INTO {_TABLE} (cliente_id, {', '.join(CAMPOS)}) "
                f"VALUES (%s{', %s' * len(CAMPOS)}) "
                f"ON CONFLICT (cliente_id) DO UPDATE SET "
                + ", ".join(f"{c}=EXCLUDED.{c}" for c in campos)
                + ", updated_at=now()",
                (self._cid, *(fila[c] for c in CAMPOS)))
        return self.get() or {}
