"""apps/copiloto/onboarding.py — signup admin-mediado + alta de tenant (Task 3, spec §5.1).

`disable_signup:true` en fusion (self-host Supabase) ⇒ el alta de un tenant nuevo se hace
SIEMPRE mediada por backend vía la GoTrue admin API (`Authorization: Bearer SERVICE_ROLE_KEY`):
crea el user en GoTrue + la fila en `uc_factory.tenants` (Task 1) + setea el claim
`app_metadata.cliente_id` (paridad de RLS para tokens futuros — el camino crítico de resolución
en runtime sigue siendo `resolve_cliente_id` por registry, spec §5.2/§5.3, no el claim del token).

Cero hardcoding: `base_url`/`service_role_key`/`conn_factory` se inyectan siempre desde el
composition root (nunca literales acá). Sumar un tenant nuevo = una llamada a
`signup_and_provision`, cero cambios de código.

Diseño de idempotencia (elección deliberada — el brief ofrecía 2 caminos, se eligió el más
simple): `cliente_id` se genera en PYTHON (`uuid4`) ANTES del INSERT, en vez de dejar que lo
genere el `DEFAULT gen_random_uuid()` de la tabla. Así el alta es UNA sola sentencia atómica
`INSERT (auth_user_id, cliente_id, email, composio_user_id) VALUES (...)` con
`composio_user_id = cliente_id` ya resuelto en el mismo INSERT — se evita el camino alternativo
(`INSERT ... RETURNING cliente_id` + `UPDATE ... SET composio_user_id`), que bajo la convención
de `conn_factory` de este repo (conexiones SIEMPRE `autocommit=True` — cada sentencia es su
propia transacción, ver `provision.py`/`reply_store.py`) NO sería atómico entre 2 sentencias
sueltas sin envolver un `BEGIN` explícito. `ON CONFLICT (auth_user_id) DO NOTHING` vuelve la 2ª
llamada un no-op de escritura; cuando el INSERT no insertó nada, el `cliente_id` REAL (el ya
existente, nunca el candidato descartado) se relee con `resolve_cliente_id` (Task 2) — así el
claim SIEMPRE se setea con el `cliente_id` correcto, sea la 1ª o la Nª llamada.

Idempotencia CONTRA GoTrue REAL (no solo contra el fake de test): con el login por email
habilitado, la re-signup es un camino de usuario real (doble-click, "me olvidé que ya tenía
cuenta"). Contra el GoTrue real, `admin_create_user` de un email YA registrado devuelve HTTP
422 — que sin tolerancia explotaría en `raise_for_status()` ANTES de llegar al `INSERT ... ON
CONFLICT`, tirando 500 en vez de devolver el tenant existente. Por eso `admin_create_user`
TOLERA el 422: ante email duplicado hace un lookup admin (`GET /auth/v1/admin/users`) y devuelve
el user existente (con su `id` real). Así el flujo completo es idempotente de punta a punta: la
2ª signup del mismo email → mismo `auth_user_id` → ON CONFLICT no-op → `resolve_cliente_id`
relee el `cliente_id` existente → mismo tenant, sin excepción, sin fila duplicada."""
from __future__ import annotations

import os
import uuid
from contextlib import closing
from typing import Callable

import httpx

from auth import resolve_cliente_id

_SCHEMA = "uc_factory"
_TENANTS_TABLE = f"{_SCHEMA}.tenants"
_HTTP_TIMEOUT_SECONDS = 30.0


_EMAIL_EXISTS_STATUS = 422  # GoTrue devuelve 422 al crear un user con email ya registrado
_INVALID_GRANT_STATUSES = (400, 401)  # GoTrue devuelve 400 (invalid_grant) o 401 ante login inválido


class GoTrueUserError(Exception):
    """Rechazo 4xx de GoTrue al actuar COMO el usuario (`PUT /auth/v1/user`). `codigo` es el
    `error_code` de GoTrue (`weak_password`, `same_password`, `email_exists`, `validation_failed`,
    `reauthentication_needed`, ...); las rutas lo traducen a su propio contrato, nunca lo reenvían crudo."""

    def __init__(self, codigo: str, status: int) -> None:
        super().__init__(f"gotrue user update rechazado: {status} {codigo}")
        self.codigo = codigo
        self.status = status


class InvalidCredentials(Exception):
    """Email/password inválidos en el password-grant de GoTrue (Task 6, `password_grant`). La ruta
    HTTP (`POST /auth/login`, web.py) la traduce a 401 sin filtrar el detalle del error de GoTrue
    al cliente."""


class GoTrueAdmin:
    """Adaptador HTTP fino sobre la GoTrue admin API (self-host fusion, spec §5.1). Inyectable —
    nunca se instancia contra literales; el real se construye con `from_env()`.

    El `httpx.Client` se inyecta (default: uno propio). El brief original pedía que los tests NUNCA
    llamaran a una GoTrue real y usaba `httpx.MockTransport` para todo — auditoría A2 lo marcó como
    sustituto inaceptable para K-12 (integración > mocks es regla dura, CLAUDE.md raíz §Testing): los
    tests de `/auth/cambiar-contrasena`/`/auth/cambiar-email` corren ahora contra una GoTrue de TEST
    efímera de verdad (`deploy/copiloto/test-gotrue.sh`, ver `tests/test_cambiar_cuenta_gotrue_real.py`).
    El `MockTransport` sigue siendo válido para lo que SÍ es una unidad pura: caminos que nunca tocan
    GoTrue (validación de formato, ausencia de token)."""

    def __init__(self, *, base_url: str, service_role_key: str, client: httpx.Client | None = None) -> None:
        self._base_url = base_url.rstrip("/")
        self._service_role_key = service_role_key
        self._client = client or httpx.Client(timeout=_HTTP_TIMEOUT_SECONDS)

    @classmethod
    def from_env(cls) -> "GoTrueAdmin":
        """Composition root: lee `SUPABASE_URL`/`SERVICE_ROLE_KEY` (mismas vars que
        `fusion-supabase.env`, ya en el dev loop). Cero hardcoding."""
        return cls(
            base_url=os.environ["SUPABASE_URL"],
            service_role_key=os.environ["SERVICE_ROLE_KEY"],
        )

    def _headers(self) -> dict:
        # `apikey` + `Authorization: Bearer` verificado empíricamente contra fusion para GET
        # /auth/v1/admin/users (de-risk del sprint). Se incluye también `apikey` en POST/PUT: el
        # gateway (Kong, self-host Supabase) exige ese header en toda ruta bajo /auth/v1, por lo
        # que es la misma barrera de acceso para las 3 operaciones admin (GET/POST/PUT).
        return {
            "apikey": self._service_role_key,
            "Authorization": f"Bearer {self._service_role_key}",
        }

    def admin_create_user(self, email: str, password: str) -> dict:
        """POST /auth/v1/admin/users — crea el user confirmado (`email_confirm:true`, spec §5.1).
        Devuelve el objeto GoTrue completo (incluye `id` = auth_user_id).

        Tolera el 422 (email ya registrado): la re-signup es un camino de usuario real (doble-clic,
        cuenta olvidada). En vez de explotar en `raise_for_status()`, busca el user existente
        (`_find_user_by_email`) y lo devuelve → hace idempotente al flujo completo (ver docstring
        del módulo). Si el 422 NO corresponde a un email hallable, se propaga el error original."""
        resp = self._client.post(
            f"{self._base_url}/auth/v1/admin/users",
            headers=self._headers(),
            json={"email": email, "password": password, "email_confirm": True},
        )
        if resp.status_code == _EMAIL_EXISTS_STATUS:
            existing = self._find_user_by_email(email)
            if existing is not None:
                return existing
            # 422 pero el lookup no encontró el email → error genuino (raro): propagar el 422.
        resp.raise_for_status()
        return resp.json()

    def _find_user_by_email(self, email: str) -> dict | None:
        """GET admin lookup del user por email (para tolerar el 422 de email duplicado). Devuelve
        el user (con `id`) o `None` si no aparece.

        [ASSUMED_PENDING_VERIFY @ 2026-11-03 vigente: el filtro `filter=<email>` nunca se midió contra GoTrue real; el match defensivo cubre cualquier respuesta] El parámetro de filtro exacto de GoTrue v2.186.0 no se
        pudo re-verificar en sesión (la lectura admin trae PII; el operador pidió no re-verificar
        contra fusion). Se manda `filter=<email>` (el query documentado de GoTrue para búsqueda de
        users) PERO el match final es defensivo: se recorre la lista devuelta y se compara el email
        exacto (case-insensitive) — así, aunque el server ignore/aproxime el filtro, un match exacto
        dentro de la página devuelta funciona. La forma real se valida en el go-live smoke (Task 12).
        Se parsea tanto `{"users": [...]}` (shape estándar de GoTrue admin list) como una lista pelada."""
        resp = self._client.get(
            f"{self._base_url}/auth/v1/admin/users",
            headers=self._headers(),
            params={"filter": email},
        )
        resp.raise_for_status()
        payload = resp.json()
        users = payload.get("users", []) if isinstance(payload, dict) else payload
        target = email.lower()
        for user in users or []:
            if (user.get("email") or "").lower() == target:
                return user
        return None

    def admin_set_claim(self, user_id: str, cliente_id: str) -> None:
        """PUT /auth/v1/admin/users/{id} — setea `app_metadata.cliente_id` (paridad RLS; NO es
        el camino crítico de resolución, ver docstring del módulo)."""
        resp = self._client.put(
            f"{self._base_url}/auth/v1/admin/users/{user_id}",
            headers=self._headers(),
            json={"app_metadata": {"cliente_id": cliente_id}},
        )
        resp.raise_for_status()

    def admin_delete_user(self, user_id: str) -> None:
        """DELETE /auth/v1/admin/users/{id} — baja del usuario (SEC-D8, ISO 27701 7.3). 404 = ya no
        existe -> OK (idempotente: el workflow de borrado reintenta)."""
        resp = self._client.delete(
            f"{self._base_url}/auth/v1/admin/users/{user_id}", headers=self._headers())
        if resp.status_code not in (200, 204, 404):
            resp.raise_for_status()

    def find_user_by_email(self, email: str) -> dict | None:
        """Lookup público — CONS0b (`deploy/copiloto/asignar-claim-admin.sh`) necesita resolver
        `email -> id` sin pasar por el flujo de alta. Envoltorio fino sobre `_find_user_by_email`,
        que existe hace más y se deja intacto (no renombrar, otros callers ya lo usan)."""
        return self._find_user_by_email(email)

    def admin_grant_operador(self, user_id: str) -> None:
        """PUT /auth/v1/admin/users/{id} — setea `app_metadata.copiloto_admin = True` (CONS0b, el
        gate de `/admin/*`). Verificado empíricamente contra GoTrue real que este PUT MERGEA
        `app_metadata` en vez de reemplazarlo entero: no pisa `cliente_id` si el user ya lo tenía
        (ver docs/copiloto-emprendedor/2026-08-06-RESULT-CONS0b-claim-admin.md, punto 2).
        Idempotente: correrlo dos veces da el mismo estado final."""
        resp = self._client.put(
            f"{self._base_url}/auth/v1/admin/users/{user_id}",
            headers=self._headers(),
            json={"app_metadata": {"copiloto_admin": True}},
        )
        resp.raise_for_status()

    def password_grant(self, email: str, password: str) -> dict:
        """POST /auth/v1/token?grant_type=password — login real vía GoTrue self-host (Task 6, spec
        login proxy). Devuelve el JSON completo del token (`access_token`, `token_type`,
        `expires_in`, `refresh_token`, `user`) tal cual lo emite GoTrue -- el front-door lo reenvía
        sin tocarlo (`POST /auth/login`, web.py) para que el frontend lo use como Bearer.

        Mismos headers que las rutas admin (`_headers()`): el gateway (Kong) exige `apikey` en TODA
        ruta bajo `/auth/v1`, y este endpoint NO recibe el JWT del usuario (todavía no existe) --
        solo el `service_role_key` que la clase ya tiene. [Nota de diseño, no bloqueante: un `anon
        key` dedicado sería más semántico para un endpoint público de login, pero el `service_role_key`
        es equivalente en permisos server-side (nunca llega al browser) -- no bloquea Task 6.]

        Ante credenciales inválidas, GoTrue responde 400 (`invalid_grant`) o 401 -- se traduce a
        `InvalidCredentials` en vez de dejar que `raise_for_status()` tire un `httpx.HTTPStatusError`
        genérico, así el caller (la ruta `/auth/login`) puede mapearlo a un 401 propio sin acoplarse
        al shape de excepción de httpx. [ASSUMED_PENDING_VERIFY @ 2026-11-03 vigente: el status exacto no se midió; `_INVALID_GRANT_STATUSES` cubre 400 y 401, sin efecto sobre el comportamiento] El status code EXACTO
        (400 vs 401) de GoTrue v2.186.0 ante credenciales inválidas no se re-verificó contra fusion
        en esta sesión -- se cubren ambos; se confirma en el go-live smoke (Task 12)."""
        resp = self._client.post(
            f"{self._base_url}/auth/v1/token",
            headers=self._headers(),
            params={"grant_type": "password"},
            json={"email": email, "password": password},
        )
        if resp.status_code in _INVALID_GRANT_STATUSES:
            raise InvalidCredentials(f"password grant failed: {resp.status_code}")
        resp.raise_for_status()
        return resp.json()

    def update_user(self, access_token: str, cambios: dict) -> dict:
        """PUT /auth/v1/user con el Bearer del PROPIO usuario (K-12) -- no con el `service_role_key` de las
        rutas admin: es el camino que GoTrue usa para disparar la confirmación por mail del cambio de email,
        y el token resuelve "de quién es" del lado de GoTrue (un token de A no puede tocar la cuenta de B).
        `apikey` va igual porque el gateway lo exige en todo `/auth/v1`. Ante un 4xx levanta
        `GoTrueUserError(error_code)`; 5xx/red propagan como error de httpx (transitorio, no del usuario).
        Verificado contra GoTrue v2.186.0 en `spikes/gotrue-cambiar-mail-contrasena/RESULT.md`."""
        resp = self._client.put(
            f"{self._base_url}/auth/v1/user",
            headers={"apikey": self._service_role_key, "Authorization": f"Bearer {access_token}"},
            json=cambios,
        )
        if 400 <= resp.status_code < 500:
            es_json = "json" in resp.headers.get("content-type", "")
            cuerpo = resp.json() if es_json else {}
            raise GoTrueUserError(str(cuerpo.get("error_code") or cuerpo.get("code") or "desconocido"),
                                  resp.status_code)
        resp.raise_for_status()
        return resp.json()

    def refresh_grant(self, refresh_token: str) -> dict:
        """POST /auth/v1/token?grant_type=refresh_token — renueva el access token usando el refresh
        token, sin re-login. GoTrue tiene rotación ON: la respuesta trae un refresh_token NUEVO (el
        caller DEBE persistirlo). Mismo patrón/headers que `password_grant` (el gateway exige `apikey`
        en /auth/v1; este endpoint tampoco recibe JWT del usuario). Ante refresh inválido/expirado/
        reusado GoTrue responde 400/401 -> InvalidCredentials (la ruta lo mapea a 401), nunca un
        httpx.HTTPStatusError crudo. [ASSUMED_PENDING_VERIFY @ 2026-11-03 vigente: ídem `password_grant`, se cubren 400 y 401] el status EXACTO (400 vs 401)
        de GoTrue ante refresh inválido se confirma en el smoke vivo; se cubren ambos."""
        resp = self._client.post(
            f"{self._base_url}/auth/v1/token",
            headers=self._headers(),
            params={"grant_type": "refresh_token"},
            json={"refresh_token": refresh_token},
        )
        if resp.status_code in _INVALID_GRANT_STATUSES:
            raise InvalidCredentials(f"refresh grant failed: {resp.status_code}")
        resp.raise_for_status()
        return resp.json()

    def id_token_grant(self, id_token: str) -> dict:
        """POST /auth/v1/token?grant_type=id_token — sign-in nativo (Credential Manager Android, sin
        browser): el `id_token` ya lo emitió Google nativamente en el device; GoTrue lo valida
        (firma + audience contra `GOTRUE_EXTERNAL_GOOGLE_CLIENT_ID`, que acepta una lista
        comma-separated -- el client_id Web Y el Android conviven ahí) y devuelve el token propio.
        Sin `nonce`: el sign-in nativo vía Credential Manager no expone un hook de nonce custom en la
        librería usada por el mobile -- requiere `GOTRUE_EXTERNAL_GOOGLE_SKIP_NONCE_CHECK=true`
        server-side (flag de primera clase de GoTrue, no un workaround: documentado exactamente para
        clientes nativos que no pueden hacer el round-trip de nonce). Mismos headers/manejo de error
        que `password_grant`/`refresh_grant` (apikey exigido por el gateway; 400/401 -> credencial
        inválida, nunca un `httpx.HTTPStatusError` crudo)."""
        resp = self._client.post(
            f"{self._base_url}/auth/v1/token",
            headers=self._headers(),
            params={"grant_type": "id_token"},
            json={"id_token": id_token, "provider": "google"},
        )
        if resp.status_code in _INVALID_GRANT_STATUSES:
            raise InvalidCredentials(f"id_token grant failed: {resp.status_code}")
        resp.raise_for_status()
        return resp.json()


def _provision_tenant_row(*, auth_user_id: str, email: str, conn_factory: Callable) -> tuple[str, bool]:
    """INSERT idempotente de la fila de tenant (una sentencia atómica `ON CONFLICT (auth_user_id) DO
    NOTHING`, ver diseño en el docstring del módulo) y devuelve el `cliente_id` REAL: el recién
    insertado, o —si ya existía— el existente releído con `resolve_cliente_id` (nunca el candidato
    descartado), más si ESTA llamada la creó (sólo una puede: lo decide el `ON CONFLICT`, también con dos
    a la vez). Compartido por el alta admin-mediada (email) y el first-login OAuth (Google): la
    ÚNICA diferencia entre ambos caminos es si el user se crea en GoTrue (email) o ya existe (OAuth)."""
    candidate_cliente_id = str(uuid.uuid4())
    with closing(conn_factory()) as conn, conn.cursor() as cur:
        cur.execute(
            f"INSERT INTO {_TENANTS_TABLE} (auth_user_id, cliente_id, email, composio_user_id) "
            f"VALUES (%s,%s,%s,%s) ON CONFLICT (auth_user_id) DO NOTHING RETURNING cliente_id::text",
            (auth_user_id, candidate_cliente_id, email, candidate_cliente_id),
        )
        row = cur.fetchone()
    if row is not None:
        return row[0], True
    return resolve_cliente_id(conn_factory, auth_user_id), False


def signup_and_provision(*, email: str, password: str, gotrue, conn_factory: Callable) -> dict:
    """Signup admin-mediado completo (spec §5.1): crea el user en GoTrue, da de alta el tenant
    (idempotente por `auth_user_id`) y propaga el claim. `gotrue` es cualquier objeto con
    `admin_create_user`/`admin_set_claim` (el `GoTrueAdmin` real o un fake de test).

    Devuelve `{cliente_id, auth_user_id, email, cuenta_nueva}`. Una 2ª llamada con el mismo
    `auth_user_id` (mismo email vía el mismo `gotrue`) NO duplica la fila, devuelve el `cliente_id` YA
    existente y `cuenta_nueva: False`.

    `cuenta_nueva` es `True` sólo en la llamada que insertó la fila de `uc_factory.tenants`. Límite: si
    la respuesta del primer intento se pierde por un corte, o falla después de crear la fila, el
    reintento da `False` aunque sea la misma persona."""
    user = gotrue.admin_create_user(email, password)
    auth_user_id = user["id"]
    cliente_id, cuenta_nueva = _provision_tenant_row(
        auth_user_id=auth_user_id, email=email, conn_factory=conn_factory)
    gotrue.admin_set_claim(auth_user_id, cliente_id)
    return {"cliente_id": cliente_id, "auth_user_id": auth_user_id, "email": email,
            "cuenta_nueva": cuenta_nueva}


def provision_oauth_tenant(*, auth_user_id: str, email: str, gotrue, conn_factory: Callable) -> dict:
    """First-login de un proveedor OAuth externo (Google): el user YA existe en GoTrue (alta
    self-service del proveedor, NO admin-mediada) → solo falta la fila de tenant. Da de alta el
    tenant (idempotente por `auth_user_id`) y propaga el claim. NO llama a `admin_create_user`
    (esa es la única diferencia con `signup_and_provision`). Idempotente: 2ª llamada = mismo tenant."""
    cliente_id, _ = _provision_tenant_row(auth_user_id=auth_user_id, email=email, conn_factory=conn_factory)
    gotrue.admin_set_claim(auth_user_id, cliente_id)
    return {"cliente_id": cliente_id, "auth_user_id": auth_user_id, "email": email}
