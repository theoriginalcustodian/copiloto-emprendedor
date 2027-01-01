"""Stores de AFIP (capa CLIENTE, multi-tenant): certificado, perfil fiscal y claim-check del secreto.

Aislamiento por tenant: igual que `mp_credential_store`, el filtro EXPLÍCITO por `cliente_id` en CADA
query es la barrera efectiva — el worker usa el rol owner de `DATABASE_URL`, que BYPASSA la policy RLS.
La policy protege sólo si algo accede con un rol no-owner (PostgREST/anon).

Tres responsabilidades separadas a propósito:

- `AfipCredentialStore`  — certificado + clave privada, cifrados. Es lo ÚNICO que persiste para facturar.
- `AfipPerfilStore`      — perfil fiscal del emisor (no es secreto, pero sin él no se puede emitir).
- `AfipSecretHandoff`    — claim-check de la clave fiscal. Ver la nota grande abajo.

🔴 **Por qué existe `AfipSecretHandoff`.** La clave fiscal de AFIP NO se almacena (decisión del operador,
2026-07-21): se usa una vez para generar el certificado y se descarta. Pero hay un segundo filo menos
obvio: **los argumentos de un workflow y de sus activities quedan grabados en claro en el event history
de Temporal, para siempre.** Pasar la clave como argumento la persistiría igual, aunque no la
guardáramos en ninguna tabla. Por eso el endpoint la deja acá cifrada con TTL corto, el workflow recibe
sólo un `handle` opaco, y la activity la consume (lee Y borra en una sola sentencia atómica). El history
nunca ve el secreto.
"""
from __future__ import annotations

import hashlib
import json
import uuid
from contextlib import closing, contextmanager
from datetime import date, datetime, timezone
from typing import Callable

from cryptography import x509

from contexto_tenant import conexion_con_tenant, tenant
from evento_store import registrar_evento
from log_estructurado import log_error
from presupuesto_store import _transaccion

_SCHEMA = "uc_factory"
_T_CRED = f"{_SCHEMA}.afip_credentials"
_T_PERFIL = f"{_SCHEMA}.afip_perfil"
_T_HANDOFF = f"{_SCHEMA}.afip_secret_handoff"


class CertificadoIlegible(Exception):
    """El PEM guardado no se pudo parsear.

    Se levanta en vez de devolver `None`: un certificado ilegible NO es "sin vencimiento". Son dos
    estados distintos y confundirlos apaga el aviso — el vigilante quedaría ciego exactamente igual
    a como se ve cuando todo está bien ([[instrumento-que-no-mira-nunca-falla]]).
    """


def vencimiento_del_certificado(pem: str | bytes) -> datetime:
    """`notAfter` del certificado X.509, en UTC. Puro: no toca DB ni red.

    **Por qué no hay columna `vence_at`.** La fecha ya viene DENTRO del certificado que este store
    persiste; copiarla a una columna crearía dos fuentes que pueden desincronizarse, y la que
    mentiría es justo la que se consulta (el cert se pisa con `ON CONFLICT DO UPDATE` en `save()`,
    y nada obligaría a actualizar la copia). Derivarla en cada lectura cuesta un parseo por tenant
    y no puede quedar vieja.

    Es también la razón por la que esto vive acá y no en el detector: el detector consume la capa
    que ya existe, no define cálculos propios sobre los datos de otro módulo.
    """
    return _leer_certificado(pem).not_valid_after_utc


def emision_del_certificado(pem: str | bytes) -> datetime:
    """`notBefore` del certificado, en UTC: cuándo lo emitió ARCA."""
    return _leer_certificado(pem).not_valid_before_utc


def _leer_certificado(pem: str | bytes):
    crudo = pem.encode("utf-8") if isinstance(pem, str) else pem
    try:
        return x509.load_pem_x509_certificate(crudo)
    except Exception as exc:  # noqa: BLE001 — cualquier fallo de parseo es el MISMO estado accionable
        raise CertificadoIlegible(str(exc)) from exc


def _huella(cert: str) -> str:
    return hashlib.sha256(cert.encode()).hexdigest()[:16]


TTL_HANDOFF_SEGUNDOS = 900  # 15 minutos: alcanza de sobra para el RPA de AfipSDK


class ClaveFiscal(str):
    """Envoltorio de la clave fiscal que NO se imprime.

    Un `print` de debug, un `logger.info(payload)` o un traceback con variables locales alcanzan para
    filtrar el secreto a un archivo de log que nadie está mirando. Enmascarar en `__repr__` no es
    paranoia: es la única defensa contra el descuido, que es el vector real.
    """

    __slots__ = ()

    def __repr__(self) -> str:
        return "<ClaveFiscal oculta>"

    def __str__(self) -> str:  # noqa: D105 - str() tampoco debe filtrarla
        return "<ClaveFiscal oculta>"

    def revelar(self) -> str:
        """Único camino explícito al valor. Que se vea feo en el call site es intencional."""
        return str.__str__(self)


AMBIENTES = ("dev", "prod")


class AfipCredentialStore:
    """Certificado + clave privada del emprendedor, cifrados con Fernet.

    **Una credencial por ambiente, una sola activa.** AFIP emite certificados distintos para
    homologación y producción — no son dos configuraciones del mismo certificado, son dos
    credenciales. Guardarlas juntas es lo que permite que el switch de ambiente sea un toggle y no un
    re-alta con la clave fiscal cada vez.

    Cuál está activa lo garantiza un índice único parcial, no este código: `activar()` puede correr
    dos veces en paralelo y la base sigue teniendo exactamente una fila activa por (tenant, CUIT).
    """

    def __init__(self, conn_factory: Callable, cliente_id: str, crypto) -> None:
        self._conn_factory = conn_factory
        self._cid = cliente_id
        self._crypto = crypto

    def save(self, cuit: str, *, cert: str, key: str, ambiente: str = "dev",
             ws_autorizados: list[str] | None = None) -> None:
        """Guarda (o pisa) la credencial DE ESE ambiente.

        Un ambiente queda activo al vincularse por primera vez. Renovar uno que ya estaba no toca cuál está
        activo: eso lo elige la persona, con `activar`."""
        if ambiente not in AMBIENTES:
            raise ValueError(f"ambiente inválido: {ambiente!r} (esperado {AMBIENTES})")
        # `ws_autorizados` es jsonb: el provisioner no admite arrays nativos (`text[]` no está en
        # su allowlist de tipos), así que va serializado. Postgres castea el string a jsonb solo.
        datos = (self._crypto.encrypt(cert), self._crypto.encrypt(key), json.dumps(list(ws_autorizados or [])))
        with self._eligiendo(cuit) as cur:
            cur.execute(
                f"UPDATE {_T_CRED} SET cert_enc=%s, key_enc=%s, ws_autorizados=%s, updated_at=now() "
                f"WHERE cliente_id=%s AND cuit=%s AND ambiente=%s", (*datos, self._cid, cuit, ambiente))
            if cur.rowcount:
                return
            cur.execute(
                f"INSERT INTO {_T_CRED} (cert_enc, key_enc, ws_autorizados, cliente_id, cuit, ambiente, activo) "
                f"VALUES (%s,%s,%s,%s,%s,%s,false)", (*datos, self._cid, cuit, ambiente))
            self._dejar_activo(cur, cuit, ambiente)

    @contextmanager
    def _eligiendo(self, cuit: str):
        """Una transacción, de a una por cuenta y CUIT: dos cambios a la vez no chocan ni dejan ninguno activo."""
        conn = self._conn_factory()
        with _transaccion(conn), conn.cursor() as cur:
            cur.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))",
                        (f"afip_credentials:{self._cid}:{cuit}",))
            yield cur

    def _dejar_activo(self, cur, cuit: str, ambiente: str) -> None:
        # Apagar ANTES de prender: al revés, el índice único parcial rechaza el segundo activo.
        cur.execute(f"UPDATE {_T_CRED} SET activo=false "
                    f"WHERE cliente_id=%s AND cuit=%s AND ambiente<>%s AND activo", (self._cid, cuit, ambiente))
        cur.execute(f"UPDATE {_T_CRED} SET activo=true, updated_at=now() "
                    f"WHERE cliente_id=%s AND cuit=%s AND ambiente=%s", (self._cid, cuit, ambiente))

    def get(self, cuit: str, ambiente: str | None = None) -> dict | None:
        """La credencial ACTIVA (default) o la de un ambiente puntual.

        El default es deliberado: la emisión nunca debe elegir ambiente por su cuenta — usa el que el
        emprendedor dejó activo, y si no hay ninguno activo no factura.
        """
        conn = self._conn_factory()
        with conn.cursor() as cur:
            if ambiente is None:
                cur.execute(
                    f"SELECT cert_enc, key_enc, ambiente, ws_autorizados FROM {_T_CRED} "
                    f"WHERE cliente_id=%s AND cuit=%s AND activo", (self._cid, cuit))
            else:
                cur.execute(
                    f"SELECT cert_enc, key_enc, ambiente, ws_autorizados FROM {_T_CRED} "
                    f"WHERE cliente_id=%s AND cuit=%s AND ambiente=%s",
                    (self._cid, cuit, ambiente))
            row = cur.fetchone()
        if not row:
            return None
        cert_enc, key_enc, amb, ws = row
        return {"cert": self._crypto.decrypt(cert_enc), "key": self._crypto.decrypt(key_enc),
                "ambiente": amb, "ws_autorizados": list(ws or [])}

    def vencimientos(self) -> list[dict]:
        """Cuándo vence el certificado **activo** de cada CUIT del tenant.

        Filtra por `activo` y no por ambiente a propósito: activo es, por contrato de esta clase, el
        único con el que se factura (índice único parcial por tenant+CUIT). Un `prod` guardado pero
        inactivo puede vencer sin romper nada, y avisar de él sería un falso positivo — y un aviso
        que grita en el caso normal se termina ignorando, que es como se pierde el que importaba.

        Devuelve `dias_para_vencer` ya calculado, con el MISMO nombre de campo que
        `AfipComprobanteStore.con_cae_vigente()`: las dos reglas del detector comparan lo mismo, así
        que se leen igual.

        Un certificado ilegible sale con `ilegible=True` y `dias_para_vencer=None` en vez de
        omitirse. Omitirlo lo volvería invisible: la lista quedaría idéntica a la de un tenant sano
        y el fallo sería indistinguible del estado normal.
        """
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"SELECT cuit, ambiente, cert_enc FROM {_T_CRED} "
                f"WHERE cliente_id=%s AND activo ORDER BY cuit", (self._cid,))
            filas = cur.fetchall()
        ahora = datetime.now(timezone.utc)
        salida = []
        for cuit, ambiente, cert_enc in filas:
            fila = {"cuit": cuit, "ambiente": ambiente, "vence_at": None,
                    "dias_para_vencer": None, "ilegible": False}
            try:
                vence_at = vencimiento_del_certificado(self._crypto.decrypt(cert_enc))
            except CertificadoIlegible:
                # Degradar acá es correcto y NO es tragarse el error: la fila sale marcada y
                # `_evaluar_certificado_por_vencer` la hace disparar igual que un vencimiento. Lo que
                # no puede pasar es que un certificado roto de UN tenant impida leer los del resto.
                fila["ilegible"] = True
            else:
                fila["vence_at"] = vence_at
                fila["dias_para_vencer"] = (vence_at - ahora).days
            salida.append(fila)
        return salida

    def ambientes_vinculados(self, cuit: str) -> list[str]:
        """Para qué ambientes ya hay certificado. La UI lo necesita para distinguir un toggle de un
        alta: ofrecer "cambiar a producción" sin credencial de producción manda al usuario a un
        callejón."""
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"SELECT ambiente FROM {_T_CRED} WHERE cliente_id=%s AND cuit=%s ORDER BY ambiente",
                (self._cid, cuit))
            return [r[0] for r in cur.fetchall()]

    def activar(self, cuit: str, ambiente: str) -> bool:
        """Cambia el ambiente activo. Devuelve False si no hay credencial para ese ambiente —el
        llamador tiene que mandar al usuario a vincularlo, no fallar con un 500."""
        if ambiente not in AMBIENTES:
            raise ValueError(f"ambiente inválido: {ambiente!r} (esperado {AMBIENTES})")
        with self._eligiendo(cuit) as cur:
            cur.execute(
                f"SELECT 1 FROM {_T_CRED} WHERE cliente_id=%s AND cuit=%s AND ambiente=%s",
                (self._cid, cuit, ambiente))
            if cur.fetchone() is None:
                return False
            self._dejar_activo(cur, cuit, ambiente)
        return True

    def anotar_comprobacion(self, cuit: str, ambiente: str, punto_venta: int, *, cert: str, sirve: bool | None,
                            resultado: dict | None = None, preguntado: datetime | None = None) -> None:
        """Qué contestó ARCA la última vez con ESE certificado y ESE punto de venta. `sirve=None`: no se sabe.
        `resultado`: lo que se le dice a la persona, ya traducido; nunca el texto del proveedor.
        `preguntado`: cuándo se consultó; una respuesta que llega tarde no gana sobre una consulta posterior."""
        with closing(self._conn_factory()) as conn, conn.cursor() as cur:
            registrar_evento(cur, self._cid, entidad_tipo="alta_arca", entidad_id=f"{cuit}|{ambiente}",
                             evento="comprobada", ocurrido_en=preguntado,
                             datos={"punto_venta": punto_venta, "cert": _huella(cert),
                                    "sirve": sirve, "resultado": resultado})

    def comprobacion(self, cuit: str, creds: dict, punto_venta: int | None) -> dict:
        """`{"confirmado", "resultado"}` del certificado activo con ese punto de venta.

        Confirmado es que lo último definido fue un sí, o que se facturó con los dos después de eso. Una
        respuesta dudosa no cambia lo que se sabía. El avance del alta se borra: esto queda."""
        try:
            desde = emision_del_certificado(creds["cert"])
            if vencimiento_del_certificado(creds["cert"]) <= datetime.now(timezone.utc):
                return {"confirmado": False, "resultado": None, "vencido": True}
        except CertificadoIlegible:
            desde = None    # sin fecha de emisión ninguna factura se le atribuye: confirma sólo lo que ARCA conteste
        punto, ambiente = punto_venta or 0, creds["ambiente"]
        ultima = ("SELECT datos->'sirve', datos->'resultado', ocurrido_en FROM uc_factory.copiloto_eventos "
                  "WHERE cliente_id=%s AND entidad_tipo='alta_arca' AND entidad_id=%s "
                  "AND (datos->>'punto_venta')::int=%s AND datos->>'cert'=%s {} "
                  "ORDER BY ocurrido_en DESC, id DESC LIMIT 1")
        clave = (self._cid, f"{cuit}|{ambiente}", punto, _huella(creds["cert"]))
        with closing(self._conn_factory()) as conn, conn.cursor() as cur:
            cur.execute(ultima.format(""), clave)
            _, resultado, _ = cur.fetchone() or (None, None, None)
            cur.execute(ultima.format("AND datos->>'sirve' IS NOT NULL"), clave)
            sirve, definido, cuando = cur.fetchone() or (None, None, None)
            if sirve:
                return {"confirmado": True, "resultado": resultado}
            # Las filas viejas no dicen su ambiente: valen si la cuenta tiene uno solo vinculado.
            cur.execute(
                f"SELECT EXISTS (SELECT 1 FROM uc_factory.afip_comprobantes WHERE cliente_id=%s AND cuit=%s "
                f"AND punto_venta=%s AND created_at >= %s AND (%s::timestamptz IS NULL OR created_at > %s) "
                f"AND (ambiente=%s OR (ambiente IS NULL AND NOT EXISTS (SELECT 1 FROM {_T_CRED} "
                f"WHERE cliente_id=%s AND cuit=%s AND ambiente<>%s))))",
                (self._cid, cuit, punto, desde, cuando, cuando, ambiente, self._cid, cuit, ambiente))
            facturo = cur.fetchone()[0]
        # Una duda después de un «no» no tapa qué hacer con ese «no».
        if definido and (resultado or {}).get("accion") == "comprobar":
            resultado = definido
        return {"confirmado": facturo, "resultado": resultado}

    def primer_cuit(self) -> str | None:
        """El CUIT más recientemente vinculado por ESTE tenant (MVP: un CUIT por emprendedor)."""
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"SELECT cuit FROM {_T_CRED} WHERE cliente_id=%s ORDER BY updated_at DESC LIMIT 1",
                (self._cid,))
            row = cur.fetchone()
        return row[0] if row else None

    def tiene_credencial(self, cuit: str) -> bool:
        return self.get(cuit) is not None


def autorizado_para_facturar(creds: dict | None) -> bool:
    """¿La credencial sirve para facturar? Tener el certificado no alcanza: falta `wsfe` autorizado."""
    return bool(creds) and "wsfe" in (creds.get("ws_autorizados") or [])


class AfipPerfilStore:
    """Perfil fiscal del emisor. Sin perfil completo no se habilita emitir (regla R7)."""

    def __init__(self, conn_factory: Callable, cliente_id: str) -> None:
        self._conn_factory = conn_factory
        self._cid = cliente_id

    def save(self, cuit: str, *, razon_social: str, domicilio_comercial: str, condicion_iva: str,
             ingresos_brutos: str, inicio_actividades: date, punto_venta: int | None = None,
             categoria_monotributo: str | None = None) -> None:
        """`punto_venta` en `None` conserva el guardado; si no hay, queda en 0, que es «sin definir».

        SM-N36: `categoria_monotributo` sólo tiene sentido con `condicion_iva == 'monotributo'`.
        - condición distinta de monotributo => se LIMPIA (NULL): una categoría colgada de un responsable
          inscripto produciría un `tope` calculado contra algo que ya no tiene, y llegaría como número correcto.
        - monotributo y `None` => se CONSERVA la ya guardada (un cliente viejo que no manda el campo no
          debe borrarla)."""
        es_mono = condicion_iva == "monotributo"
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"INSERT INTO {_T_PERFIL} "
                f"(cliente_id, cuit, razon_social, domicilio_comercial, condicion_iva, "
                f"ingresos_brutos, inicio_actividades, punto_venta, categoria_monotributo) "
                f"VALUES (%s,%s,%s,%s,%s,%s,%s,COALESCE(%s,0),%s) "
                f"ON CONFLICT (cliente_id, cuit) DO UPDATE SET "
                f"razon_social=EXCLUDED.razon_social, domicilio_comercial=EXCLUDED.domicilio_comercial, "
                f"condicion_iva=EXCLUDED.condicion_iva, ingresos_brutos=EXCLUDED.ingresos_brutos, "
                f"inicio_actividades=EXCLUDED.inicio_actividades, "
                f"punto_venta=COALESCE(%s, {_T_PERFIL}.punto_venta), "
                f"categoria_monotributo=CASE WHEN EXCLUDED.condicion_iva = 'monotributo' "
                f"THEN COALESCE(EXCLUDED.categoria_monotributo, {_T_PERFIL}.categoria_monotributo) "
                f"ELSE NULL END, updated_at=now()",
                (self._cid, cuit, razon_social, domicilio_comercial, condicion_iva,
                 ingresos_brutos, inicio_actividades, punto_venta,
                 categoria_monotributo if es_mono else None, punto_venta))

    def get(self, cuit: str) -> dict | None:
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"SELECT cuit, razon_social, domicilio_comercial, condicion_iva, ingresos_brutos, "
                f"inicio_actividades, punto_venta, guardar_en_drive, categoria_monotributo FROM {_T_PERFIL} "
                f"WHERE cliente_id=%s AND cuit=%s", (self._cid, cuit))
            row = cur.fetchone()
        if not row:
            return None
        campos = ("cuit", "razon_social", "domicilio_comercial", "condicion_iva",
                  "ingresos_brutos", "inicio_actividades", "punto_venta", "guardar_en_drive",
                  "categoria_monotributo")
        return dict(zip(campos, row))

    def set_punto_venta(self, cuit: str, punto_venta: int, *, esperado: int) -> bool:
        """El punto de venta que dejó listo el alta. `False` si ya no es el `esperado`: lo cambió la persona."""
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(f"UPDATE {_T_PERFIL} SET punto_venta=%s, updated_at=now() "
                        f"WHERE cliente_id=%s AND cuit=%s AND punto_venta=%s",
                        (punto_venta, self._cid, cuit, esperado))
            return cur.rowcount > 0

    def ultimo_cuit(self) -> str | None:
        """El CUIT del perfil que ESTE tenant guardó último. Para quien todavía no vinculó ARCA: no dice
        con qué CUIT se factura, eso es `AfipCredentialStore.primer_cuit`."""
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"SELECT cuit FROM {_T_PERFIL} WHERE cliente_id=%s ORDER BY updated_at DESC LIMIT 1",
                (self._cid,))
            row = cur.fetchone()
        return row[0] if row else None

    def categoria_monotributo(self) -> str | None:
        """SM-N36: categoría vigente del emprendedor para calcular el tope. Sólo cuenta si la condición ACTUAL
        del perfil es monotributo (defensa en profundidad: `save` ya limpia la columna al cambiar de
        condición, pero esta lectura no depende de que lo haya hecho). Siempre filtrada por `cliente_id`."""
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"SELECT categoria_monotributo FROM {_T_PERFIL} "
                f"WHERE cliente_id=%s AND condicion_iva='monotributo' ORDER BY updated_at DESC LIMIT 1",
                (self._cid,))
            row = cur.fetchone()
        return row[0] if row else None

    def set_guardar_en_drive(self, cuit: str, activado: bool) -> bool:
        """Ajuste "guardar mis facturas en Drive". Devuelve False si no hay perfil para ese CUIT.

        El booleano de retorno NO es decorativo: un UPDATE que no matchea ninguna fila es un no-op
        silencioso, y el usuario vería el toggle prendido en su pantalla mientras la base no guardó
        nada. Quien llama tiene que poder distinguir "guardado" de "no había nada que guardar".
        """
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"UPDATE {_T_PERFIL} SET guardar_en_drive=%s, updated_at=now() "
                f"WHERE cliente_id=%s AND cuit=%s", (bool(activado), self._cid, cuit))
            return cur.rowcount > 0


class AfipSecretHandoff:
    """Claim-check de la clave fiscal: entra por HTTPS, sale una sola vez, nunca toca el event history."""

    def __init__(self, conn_factory: Callable, cliente_id: str, crypto) -> None:
        self._conn_factory = conn_factory
        self._cid = cliente_id
        self._crypto = crypto

    def stash(self, clave: ClaveFiscal | str, *, ttl_segundos: int = TTL_HANDOFF_SEGUNDOS) -> str:
        """Guarda la clave cifrada y devuelve un handle opaco. Lo único que puede viajar a Temporal.

        De paso borra las claves vencidas de esta cuenta."""
        valor = clave.revelar() if isinstance(clave, ClaveFiscal) else clave
        handle = str(uuid.uuid4())
        conn = self._conn_factory()
        with conn.cursor() as cur:
            self._borrar_vencidas(cur)
            cur.execute(
                f"INSERT INTO {_T_HANDOFF} (cliente_id, handle, secreto_enc, expira_at) "
                f"VALUES (%s,%s,%s, now() + make_interval(secs => %s))",
                (self._cid, handle, self._crypto.encrypt(valor), ttl_segundos))
        return handle

    def consume(self, handle: str) -> ClaveFiscal | None:
        """Lee Y BORRA en una sola sentencia atómica. One-shot real, no 'leer y después borrar'.

        El `DELETE ... RETURNING` garantiza que dos consumidores concurrentes no puedan obtener ambos
        la clave: el segundo se lleva cero filas. Si en cambio hiciéramos SELECT y luego DELETE, entre
        ambos habría una ventana en la que el secreto es legible dos veces. Una clave vencida se borra
        igual y no se entrega.
        """
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(
                f"DELETE FROM {_T_HANDOFF} WHERE cliente_id=%s AND handle=%s "
                f"RETURNING secreto_enc, expira_at > now()", (self._cid, handle))
            row = cur.fetchone()
        if not row or not row[1]:
            return None
        return ClaveFiscal(self._crypto.decrypt(row[0]))

    def descartar(self, handle: str) -> None:
        """Borra una clave que nadie va a usar."""
        conn = self._conn_factory()
        with conn.cursor() as cur:
            cur.execute(f"DELETE FROM {_T_HANDOFF} WHERE cliente_id=%s AND handle=%s", (self._cid, handle))

    def purgar_vencidos(self) -> int:
        """Higiene: un secreto vencido que nadie consumió no debe quedar en la tabla."""
        conn = self._conn_factory()
        with conn.cursor() as cur:
            return self._borrar_vencidas(cur)

    def _borrar_vencidas(self, cur) -> int:
        cur.execute(f"DELETE FROM {_T_HANDOFF} WHERE cliente_id=%s AND expira_at <= now()", (self._cid,))
        return cur.rowcount or 0


LOTE_CUENTAS_A_PURGAR = 500


def purgar_claves_vencidas(conn_factory: Callable) -> int:
    """Borra lo vencido de TODAS las cuentas; devuelve cuántas filas. No lee el secreto.

    La base aísla por cuenta (RLS forzado): una sentencia sin cuenta declarada no borra nada, así que se
    recorre `tenants` (la única tabla sin `FORCE`) y se borra una cuenta por vez con la suya. La falla de
    una cuenta queda registrada y no corta a las demás."""
    conectar = conexion_con_tenant(conn_factory)
    borradas, desde = 0, None
    while True:
        with conectar() as conn, conn.cursor() as cur:
            cur.execute(f"SELECT cliente_id::text FROM {_SCHEMA}.tenants "
                        "WHERE (%s::uuid IS NULL OR cliente_id > %s::uuid) ORDER BY cliente_id LIMIT %s",
                        (desde, desde, LOTE_CUENTAS_A_PURGAR))
            cuentas = [r[0] for r in cur.fetchall()]
        for cliente_id in cuentas:
            try:
                with tenant(cliente_id):
                    borradas += AfipSecretHandoff(conectar, cliente_id, None).purgar_vencidos()
            except Exception as exc:  # noqa: BLE001
                log_error(exc, workflow="purgar_claves_vencidas", cliente_id=cliente_id)
        if len(cuentas) < LOTE_CUENTAS_A_PURGAR:
            return borradas
        desde = cuentas[-1]
