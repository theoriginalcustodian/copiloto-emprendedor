"""La DLQ del copiloto — Fase 2, ítems 2.1 a 2.4.

## Qué deposita, y por qué no es "otro log"

`log_estructurado.log_error` deja el error en journald: **consultable, pero no accionable**. Nadie
vuelve sobre una línea de log. Esta tabla es el otro lado del *Trauma Empaquetado*: el error queda
**con estado**, deduplicado y contado, para que algo lo reintente o alguien lo mire — el material del
que se alimenta la Fase 3.

El `fingerprint` no se inventa acá: ya lo calcula `fingerprint_de_error` y ya viaja en cada línea de
log desde la Fase 1. Esta tabla simplemente lo usa como clave.

## Las tres reglas duras

1. **Nunca lanza.** Un fallo al depositar un trauma no puede tumbar el turno del usuario — sería el
   manejo de errores generando el error. `depositar()` devuelve `None` si algo salió mal, y quien lo
   llama (las costuras) ya ignora el resultado. Mismo principio que `log_error`.
2. **Sin `error_message`.** Puede traer CUIT, montos, nombres. El `fingerprint` identifica el error
   sin exponer su contenido; el traceback vive en el canal de excepción, no acá.
3. **El tenant NO es un parámetro de negocio.** Viene del borde vía `contexto_tenant`, igual que en
   todos los stores: la fila se escribe con el `cliente_id` que la conexión ya declaró, y el
   `WITH CHECK` de la policy rechaza cualquier otra cosa.

## La deduplicación, medida (spike S2)

`ON CONFLICT (cliente_id, fingerprint) DO UPDATE … RETURNING (xmax = 0) AS insertado` distingue en
**una sola ida** si la fila nació o se actualizó — sin `SELECT` previo y sin la ventana de carrera
que ese `SELECT` abriría. `xmax = 0` es cierto sólo en la fila recién insertada.

⚠️ **La clave es compuesta a propósito.** Ver el encabezado de `traumas_indexes.sql`: con RLS, dos
tenants con el mismo error chocarían contra una fila que el segundo no puede ver.
"""
from __future__ import annotations

import json
import os
from typing import Any

#: Los tres estados. `pendiente` → `en_proceso` → `resuelto`. `descartado` es la salida sin reintento
#: (error de negocio que no se repara solo); no cuenta como cuarto estado del ciclo, es su terminal.
PENDIENTE = "pendiente"
EN_PROCESO = "en_proceso"
RESUELTO = "resuelto"
DESCARTADO = "descartado"

SCHEMA = "uc_factory"
TABLA = f"{SCHEMA}.copiloto_traumas"

#: Cuántas repeticiones del MISMO fingerprint marcan una inundación. Parametrizado y no el `10`
#: hardcodeado que traía ARCA (ítem 2.3): el umbral que sirve para un tenant con 3 usuarios no sirve
#: para uno con 3000, y un número fijo en el código se descubre tarde y se cambia por deploy.
FLOOD_THRESHOLD_DEFAULT = 10


def flood_threshold() -> int:
    """Umbral de inundación, con env var y default sano. Un valor inválido no puede tumbar la captura
    de errores: se degrada al default en vez de lanzar (regla 1)."""
    try:
        valor = int(os.environ.get("COPILOTO_FLOOD_THRESHOLD", FLOOD_THRESHOLD_DEFAULT))
        return valor if valor > 0 else FLOOD_THRESHOLD_DEFAULT
    except (TypeError, ValueError):
        # Degradar acá es correcto y deliberado (caso (c) del censo de `except`): una env var mal
        # tipeada no puede ser el motivo de que se deje de capturar errores. Lanzar tumbaría el
        # depósito entero por un problema de configuración de un umbral secundario, y loguear haría
        # que un valor inválido grite en CADA error registrado — ruido en el peor momento. El default
        # es sano y el test `test_un_umbral_invalido_se_degrada_al_default_en_vez_de_lanzar` lo fija.
        return FLOOD_THRESHOLD_DEFAULT


#: Evento de la línea que deja un depósito fallido. Nombre estable: es lo que se grepea/alarma.
EVENTO_DEPOSITO_FALLIDO = "dlq_deposito_fallido"


def avisar_deposito_fallido(exc: BaseException, *, cliente_id: str | None, fingerprint: str,
                            workflow: str) -> None:
    """Deja UNA línea estructurada cuando la DLQ no pudo guardar un trauma. **Nunca lanza.**

    Sin esto, una DLQ rota (tabla que no está, policy que rechaza, base caída) no daba ningún síntoma:
    el error original quedaba logueado, `depositar` devolvía `None`, y la DLQ vacía se leía como
    «no hay nada que reparar». Un mecanismo roto hacia el «no» tiene que dejar rastro él mismo,
    porque el silencio es justo el estado que parece sano. Medido 2026-11-03: 0 líneas de log con el
    INSERT reventando y 0 con la conexión caída.

    `fingerprint` es el del error que se quería depositar, no el de este fallo: es el dato que
    permite saber QUÉ trauma se perdió.
    """
    try:
        from log_estructurado import log_error
        log_error(exc, workflow=EVENTO_DEPOSITO_FALLIDO, cliente_id=cliente_id,
                  extra={"evento": EVENTO_DEPOSITO_FALLIDO, "fingerprint_perdido": fingerprint,
                         "workflow_perdido": workflow})
    except Exception:  # noqa: BLE001 — regla 1: avisar del fallo no puede generar otro
        pass


class TraumaStore:
    """Depósito de errores de la DLQ. **Dos modos de uso, y confundirlos falla en silencio.**

    - **Por tenant** (`cliente_id` presente, `conn_factory` envuelta con `conexion_con_tenant`): es
      el modo de la CAPTURA — `depositar`, y todo lo que escribe la fila de un emprendedor.
    - **Para toda la app** (`cliente_id` vacío, `conn_factory` del rol `copiloto_autosanacion` con
      `BYPASSRLS`): es el modo del CICLO DE REPARACIÓN — `tomar_un_bug_distinto` y
      `hermanos_del_mismo_bug`, que agrupan por bug **cruzando tenants** porque un bug de nuestro
      código no es de nadie en particular.

    Por qué importa la distinción: los métodos cross-tenant corridos con una conexión de tenant **no
    fallan** — devuelven lo de ese tenant y el `DISTINCT ON (fingerprint)` no agrupa nada, porque
    dentro de un tenant el fingerprint ya es único. O sea: mismo resultado que antes, medición
    equivocada, cero síntoma. De ahí que el nombre del parámetro en el composition root sea
    `conn_dlq` y no `conn_factory` a secas.
    """

    def __init__(self, conn_factory, cliente_id: str = "") -> None:  # noqa: ANN001
        self._conn_factory = conn_factory
        self._cid = cliente_id

    # ---------------------------------------------------------------- depositar
    def depositar(self, *, fingerprint: str, workflow: str, error_type: str,
                  costura: str | None = None, contexto: dict[str, Any] | None = None) -> dict | None:
        """Deposita (o vuelve a contar) un trauma. Devuelve `{dedupe_count, insertado, inundado}`.

        **Nunca lanza** (regla 1): ante cualquier fallo devuelve `None`. El llamador es una costura de
        captura de errores; si esto explotara, el error original se perdería y encima se sumaría uno
        nuevo.
        """
        try:
            conn = self._conn_factory()
        except Exception as exc:  # noqa: BLE001
            avisar_deposito_fallido(exc, cliente_id=self._cid, fingerprint=fingerprint,
                                    workflow=workflow)
            return None
        try:
            with conn.cursor() as cur:
                cur.execute(
                    f"""INSERT INTO {TABLA}
                            (cliente_id, fingerprint, workflow, error_type, costura, contexto,
                             estado, dedupe_count)
                        VALUES (%s, %s, %s, %s, %s, %s, %s, 1)
                        ON CONFLICT (cliente_id, fingerprint) DO UPDATE
                            SET dedupe_count = {TABLA}.dedupe_count + 1,
                                updated_at   = now(),
                                -- Un trauma que vuelve a ocurrir NO sigue 'resuelto': se reabre. Si no,
                                -- un error que reaparece queda enterrado bajo su propio cierre anterior.
                                estado = CASE WHEN {TABLA}.estado = %s THEN %s
                                              ELSE {TABLA}.estado END,
                                workflow = EXCLUDED.workflow,
                                error_type = EXCLUDED.error_type,
                                costura = COALESCE(EXCLUDED.costura, {TABLA}.costura),
                                contexto = COALESCE(EXCLUDED.contexto, {TABLA}.contexto)
                        RETURNING dedupe_count, (xmax = 0) AS insertado""",
                    (self._cid, fingerprint, workflow, error_type, costura,
                     json.dumps(contexto, ensure_ascii=False, default=str) if contexto else None,
                     PENDIENTE, RESUELTO, PENDIENTE))
                dedupe_count, insertado = cur.fetchone()
        except Exception as exc:  # noqa: BLE001 — regla 1: depositar un error no puede generar otro
            avisar_deposito_fallido(exc, cliente_id=self._cid, fingerprint=fingerprint,
                                    workflow=workflow)
            return None
        finally:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass
        return {"dedupe_count": dedupe_count, "insertado": bool(insertado),
                "inundado": dedupe_count >= flood_threshold()}

    def ya_deposito_la_activity(self, *, workflow_id: str, activity_id: str) -> bool | None:
        """¿El interceptor de activities ya dejó la fila de ESTA activity de ESTE workflow?

        Es la MARCA POSITIVA de SM-N53: el workflow que ve un `ActivityError` sólo puede saltear su
        propio depósito si el interceptor dejó rastro de esa activity. Un fallo que el interceptor
        nunca vio (activity no registrada → `NotFoundError`; `start_to_close` vencido) no tiene fila,
        y ahí el depósito del workflow es el único que existe.

        Devuelve `None` si no pudo mirar (conexión caída, RLS): "no pude mirar" NO es "no hay fila", y
        el llamador debe depositar igual — duplicar es el error barato, perder el fallo no.
        Si dos activities distintas fallan con el MISMO fingerprint, el upsert deja el `activity_id`
        de la última: la primera se vería "sin fila" y se deposita de más. Sobre-reportar, no perder.
        """
        try:
            conn = self._conn_factory()
        except Exception:  # noqa: BLE001
            return None
        try:
            with conn.cursor() as cur:
                cur.execute(
                    f"""SELECT 1 FROM {TABLA}
                         WHERE cliente_id = %s AND costura = 'activity_interceptor'
                           AND contexto ->> 'workflow_id' = %s
                           AND contexto ->> 'activity_id' = %s
                         LIMIT 1""",
                    (self._cid, workflow_id, activity_id))
                return cur.fetchone() is not None
        except Exception:  # noqa: BLE001
            return None
        finally:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass

    # ------------------------------------------------------- máquina de estados
    def tomar(self, *, limite: int = 10) -> list[dict]:
        """Marca hasta `limite` pendientes como `en_proceso` y los devuelve, en una sola sentencia.

        `FOR UPDATE SKIP LOCKED` para que dos recuperadores corriendo a la vez no tomen el mismo
        trauma. Sin eso, la única defensa sería que nunca haya dos — que es una suposición, no un
        mecanismo.

        **Devuelve `cliente_id`.** Es el dueño de la fila y lo necesita todo lo que viene después
        (declarar el tenant para marcarla, soltarla, o cerrarla). Antes no lo devolvía y el llamador
        lo inyectaba desde su propio argumento — algo que dejó de existir cuando el ciclo pasó a ser
        uno solo para toda la app.
        """
        conn = self._conn_factory()
        try:
            with conn.cursor() as cur:
                cur.execute(
                    f"""UPDATE {TABLA} SET estado = %s, intentos = intentos + 1,
                                           ultimo_intento_en = now(), updated_at = now()
                        WHERE id IN (SELECT id FROM {TABLA} WHERE estado = %s
                                     ORDER BY updated_at LIMIT %s FOR UPDATE SKIP LOCKED)
                        RETURNING id, cliente_id::text, fingerprint, workflow, error_type, costura,
                                  contexto, dedupe_count, intentos""",
                    (EN_PROCESO, PENDIENTE, limite))
                cols = [d[0] for d in cur.description]
                return [dict(zip(cols, fila)) for fila in cur.fetchall()]
        finally:
            conn.close()

    def tomar_un_bug_distinto(self) -> dict | None:
        """Toma **un** trauma por cada BUG distinto, no por cada ocurrencia. Cross-tenant.

        ## Por qué existe (2026-08-01, decisión del operador)

        El ciclo de auto-reparación era **uno por tenant**: 19 Schedules hoy, 5.000 el día que haya
        5.000 emprendedores, cada uno corriendo la suite completa dos veces a las 04:00. Y el error
        de fondo era conceptual, no de escala: **el bug está en NUESTRO código, no en los datos del
        emprendedor.** Un `KeyError` en `fingerprint.py` es el mismo defecto lo haya pegado el tenant
        A o el Z. El tenant es un atributo de la *ocurrencia*; la unidad de reparación es el *bug*.

        Y la deduplicación no es opcional acá: el índice único de la DLQ es
        **`(cliente_id, fingerprint)`**, así que un solo bug que toque a N tenants deja **N filas con
        el mismo fingerprint**. Sin agrupar, el ciclo propondría N parches idénticos y el humano que
        revisa recibiría N veces el mismo PR.

        `DISTINCT ON (fingerprint)` elige un representante por bug: el de mayor `dedupe_count`, o sea
        el que más veces pegó.

        ## El orden es por TURNOS, no sólo por dolor (2026-12-23)

        Primero los bugs que nunca se intentaron —entre ellos, el que más duele—, y después los ya
        intentados, empezando por el que hace más tiempo que no tiene su turno. Ordenar sólo por
        `dedupe_count DESC` trababa la cola: el ciclo toma UNO por corrida, y uno que se rechaza y
        vuelve a `pendiente` (categoría no reparable, parche que no pasó el gate) seguía siendo el
        más alto y se quedaba con TODAS las corridas. Medido en prod: el mismo trauma, sin categoría,
        cinco corridas seguidas, y nada más avanzaba.

        El turno es del BUG y no de la fila (`max(...) OVER (PARTITION BY fingerprint)`): con N
        tenants sufriendo el mismo bug, mirar sólo la fila tomada haría pasar a sus hermanas por
        nunca intentadas, y el mismo bug se llevaría N turnos.

        Requiere una conexión que vea la DLQ entera: el rol `copiloto_autosanacion` con `BYPASSRLS`.
        Con una conexión de tenant esto devuelve sólo lo de ese tenant y el `DISTINCT` no agrupa
        nada — funcionaría, en silencio, midiendo mal.
        """
        conn = self._conn_factory()
        try:
            with conn.cursor() as cur:
                cur.execute(
                    f"""UPDATE {TABLA} SET estado = %s, intentos = intentos + 1,
                                           ultimo_intento_en = now(), updated_at = now()
                        WHERE id = (
                            -- Tres niveles, y el anidado NO es adorno: `FOR UPDATE` sólo se puede
                            -- aplicar sobre una tabla REAL (Postgres: *"FOR UPDATE is not allowed
                            -- with DISTINCT clause"* si el nivel que bloquea es una tabla derivada
                            -- con DISTINCT). Así que el `DISTINCT ON` queda encerrado en el `JOIN`,
                            -- que sólo elige candidatos, y `OF t` bloquea nada más que {TABLA}.
                            SELECT t.id
                              FROM {TABLA} t
                              JOIN (
                                    SELECT DISTINCT ON (fingerprint) id,
                                           max(ultimo_intento_en) OVER (PARTITION BY fingerprint)
                                               AS bug_intentado_en
                                      FROM {TABLA} WHERE estado = %s
                                     ORDER BY fingerprint, dedupe_count DESC, updated_at
                              ) AS un_representante_por_bug ON un_representante_por_bug.id = t.id
                             ORDER BY bug_intentado_en ASC NULLS FIRST,
                                      t.dedupe_count DESC, t.updated_at
                             LIMIT 1
                             FOR UPDATE OF t SKIP LOCKED
                        )
                        RETURNING id, cliente_id::text, fingerprint, workflow, error_type, costura,
                                  contexto, dedupe_count, intentos""",
                    (EN_PROCESO, PENDIENTE))
                fila = cur.fetchone()
                if fila is None:
                    return None
                return dict(zip([d[0] for d in cur.description], fila))
        finally:
            conn.close()

    def hermanos_del_mismo_bug(self, fingerprint: str, *, excepto: int) -> list[dict]:
        """Las OTRAS filas pendientes con el mismo `fingerprint` — el mismo bug en otros tenants.

        No se tocan al tomar: si el ciclo falla a mitad de camino, quedan intactas para el próximo
        intento. Se cierran al **cerrar**, para que un bug reparado no vuelva a proponerse N veces.

        ⚠️ **Su único llamador hoy es el test de control**, y está dicho a propósito en vez de dejarlo
        como sorpresa. `marcar_trauma` NO usa este método: cierra a los hermanos con un solo `UPDATE
        … WHERE fingerprint = %s AND estado = 'pendiente'`, porque leer-y-después-escribir abriría
        una ventana entre las dos sentencias — la misma clase de agujero que
        `memoria/idempotencia-con-un-if-tiene-ventana.md`. Acá la lectura existe para **verificar** el
        invariante desde afuera (qué hermanos quedaron, y de quién), que es justo lo que un test
        necesita y lo que el UPDATE atómico no puede contar.
        """
        conn = self._conn_factory()
        try:
            with conn.cursor() as cur:
                cur.execute(
                    f"""SELECT id, cliente_id::text FROM {TABLA}
                         WHERE fingerprint = %s AND estado = %s AND id <> %s""",
                    (fingerprint, PENDIENTE, excepto))
                return [{"id": r[0], "cliente_id": r[1]} for r in cur.fetchall()]
        finally:
            conn.close()

    def cerrar(self, trauma_id: int, *, estado: str = RESUELTO) -> bool:
        """Cierra un trauma. `resuelto` (se reparó) o `descartado` (no se repara solo)."""
        if estado not in (RESUELTO, DESCARTADO):
            raise ValueError(f"estado de cierre inválido: {estado!r}")
        conn = self._conn_factory()
        try:
            with conn.cursor() as cur:
                cur.execute(f"UPDATE {TABLA} SET estado = %s, updated_at = now() WHERE id = %s",
                            (estado, trauma_id))
                return cur.rowcount == 1
        finally:
            conn.close()

    def reabrir(self, trauma_id: int) -> bool:
        """Vuelve un trauma a `pendiente` sea cual sea su estado actual (CONS7b: reintentar desde
        la Consola). Incondicional a propósito -- a diferencia de `depositar()`, que sólo reabre
        `resuelto` como efecto colateral de una ocurrencia nueva, esto es una acción EXPLÍCITA del
        operador: "quiero que el ciclo lo vuelva a intentar", sin importar si estaba `resuelto`,
        `descartado` o `reparacion_propuesta`.

        Borra `ultimo_intento_en` para que entre con los nunca intentados: `tomar_un_bug_distinto`
        reparte por turnos, y sin esto apretar "reintentar" lo mandaría al final de la fila."""
        conn = self._conn_factory()
        try:
            with conn.cursor() as cur:
                cur.execute(
                    f"UPDATE {TABLA} SET estado = %s, ultimo_intento_en = NULL, updated_at = now() "
                    f"WHERE id = %s",
                    (PENDIENTE, trauma_id))
                return cur.rowcount == 1
        finally:
            conn.close()

    def rescatar_colgados(self, *, minutos: int = 30) -> int:
        """Devuelve a `pendiente` los `en_proceso` que quedaron viejos, y dice cuántos.

        Un proceso que muere a mitad de reparar deja su trauma en `en_proceso` **para siempre**: sin
        esta ventana, la máquina de estados tiene un sumidero silencioso donde los errores entran y no
        vuelven a salir. Es el modo de fallo que no da síntoma — la cola se ve vacía porque todo está
        "en proceso".
        """
        conn = self._conn_factory()
        try:
            with conn.cursor() as cur:
                cur.execute(
                    f"""UPDATE {TABLA} SET estado = %s, updated_at = now()
                        WHERE estado = %s AND updated_at < now() - make_interval(mins => %s)""",
                    (PENDIENTE, EN_PROCESO, minutos))
                return cur.rowcount or 0
        finally:
            conn.close()

    def listar(self, *, estado: str | None = None, limite: int = 50) -> list[dict]:
        """Los traumas del tenant, el más reciente primero. Para diagnóstico y para la Fase 3."""
        conn = self._conn_factory()
        try:
            with conn.cursor() as cur:
                sql = (f"SELECT id, fingerprint, workflow, error_type, costura, estado, "
                       f"dedupe_count, intentos, created_at, updated_at FROM {TABLA}")
                params: tuple = ()
                if estado:
                    sql += " WHERE estado = %s"
                    params = (estado,)
                sql += " ORDER BY updated_at DESC LIMIT %s"
                cur.execute(sql, params + (limite,))
                cols = [d[0] for d in cur.description]
                return [dict(zip(cols, fila)) for fila in cur.fetchall()]
        finally:
            conn.close()
