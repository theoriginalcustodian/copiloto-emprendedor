# HANDOFF — Copiloto del Emprendedor

> **Punto de entrada del repo.** Todo lo necesario para arrancar una sesión limpia con **cero fricción**
> y seguir trabajando como si nunca hubieras salido. Si es tu primera vez acá, leé §1 y §2 y ejecutá el init.
> Idioma: instrucciones/comentarios en español; código e identificadores en inglés.

---

## 0. Qué es (30 segundos)

**Copiloto del Emprendedor** = un **agente conversacional durable multi-tenant** para emprendedores: chatea por
web/PWA (y voz), conecta sus servicios (MercadoPago, Gmail, Google Calendar/Sheets/Docs/Drive)
vía gateways, y ejecuta tareas concatenadas con confirmación humana (HITL) sobre un motor **ReAct**
corriendo en **Temporal** (durable: sobrevive cortes, reintenta, no pierde estado). Tiene memoria conversacional
(Graphity), auth propia (GoTrue dedicada) y BI básica de pagos.

**Origen:** se **graduó a repo propio el 2026-07-06** desde la fábrica `unreal-copilot` (driver: separación
comercial/producto). El motor conversacional agnóstico se **vendorizó** en `motor/` (patrón vendorizar-con-sync);
todo lo demás es la capa producto.

**Moat / identidad:** automatización + agentes-IA **durables** (orquestación Temporal). Frontend fino de gestión,
sí; frontend-pesado-como-producto, no.

---

## 1. Estado actual (2026-12-24)

> **Lo vivo está en dos lugares, no en esta tabla:** el estado de cada ficha, en el backlog del sprint
> (`scripts/sprint-estado.py --pct`); los pedidos entre sesiones, en los issues del repo privado
> `copiloto-coordinacion` (`CLAUDE.md` §3.quater). Acá va lo estructural; si discrepan, ganan ellos.

| Frente | Estado |
|---|---|
| **Qué se construye ahora** | **El MVP: la app usable entera, compilada y probada en celulares.** Definición, orden de sprints y qué plan quedó superado: [`2026-12-24-MVP-definicion-y-orden-de-sprints.md`](docs/copiloto-emprendedor/2026-12-24-MVP-definicion-y-orden-de-sprints.md). |
| **El repo es público** | Desde el **2026-12-24**. Lo que haya en la historia se trata como expuesto. Ver `CLAUDE.md` §cabecera. |
| **Sprint BETA + sprint M-WEB** | ✅ **Cerrados el 2026-08-05**, verificados independientemente. |
| **Beta Odobi — criterio de cierre §13** | ✍️ **CERRADA el 2026-10-08 — `DEC-20`, firmada por el operador** («damos por cerrado el sprint… lo firmo») sobre `4ca28551f96b914d520f75f72c6773eae69f8090`. **No se reabre:** `DEC-18` fijó que un hallazgo nuevo no reabre un punto cerrado. Lo que sigue es el sprint **MOBILE**, que **abre el operador** (`docs/copiloto-emprendedor/2026-10-08-ARRANQUE-sprint-mobile.md`; su ítem cero `M-00` es **instrumental**, no una pantalla). Deuda que la firma **no** cancela: `BL-O8` (rotar token `39decb95` + `DATABASE_URL`, diferido a pre-prod). ⚠️ **Firmar cierra el SPRINT, no congela el runtime:** el día que un commit toque `apps/`, `motor/` o `packages/`, el `39 PASS` sobre `4ca28551f` deja de acreditar lo desplegado. — *Lo de abajo es cómo se llegó, no el estado:* con `DEC-19` fuera los puntos **3** y **5** (matriz mobile 13/54 y tester externo con video → **sprint MOBILE**; cambian de sprint, no de alcance), el criterio vivo son **tres**: **1** ✅ (`§12.bis` del backlog en `main`, `BL-O1`·`BL-O2` con su firma) · **2** ✅ (los **3 falsos** que el muestreo adversarial encontró — `BL-J9`, `BL-J11`, `BL-B1` — corregidos y mergeados: #981, #984, #985) · **4** ✅ (`smoke_beta_e2e.py` → **39 PASS · 0 FAIL sobre `4ca28551`**, con prod desplegado en ese SHA — verificado por `data-build-sha` **y** `/healthz` — y el gate de durabilidad post-restart en **VERDE**). **La fuente única es `docs/copiloto-emprendedor/ALCANCE-CIERRE-BETA.md`** (bloque 🏁 + la tabla declarada «la que mide»); si esta fila la contradice, **gana el doc**. ⚠️ **Esta fila envejeció TRES veces en un mismo día:** dijo «3, 4 y 5 siguen 🔴» con el 4 ya cerrado, después citó el `39 PASS` **sobre `92fd8a06`** cuando prod ya había cambiado de SHA, y dio el punto 2 por «0 filas asignables» cuando tenía tres. **Un número de evidencia sin su SHA al lado no es evidencia: es una fecha.** |
| **CI propio (ADR-001)** | ✅ **Cerrado 2026-08-06**, ADR `ACCEPTED`. La definición de la suite ya **no vive en GitHub**: `scripts/ci/{backend,core,web,mobile,lint}.sh` + `scripts/gate.sh` (escribe recibo `.ci-recibos/<sha>.json`) + guard `no-drift.sh`. Actions es respaldo/atestación. Nació de un outage `critical` de 5 h con los webhooks al 15%. **Deuda PAGADA el 2026-08-07 por backend**, con control positivo: el bare del VPS existía pero `main` nunca había llegado (`does not have any commits yet`). Tras `setup-vps-mirror.sh main`, verificado por SSH en `8d040e4`, idéntico a `origin/main`. |
| **Sprint CONSOLA DE OPERADOR** | ✅ **Cerrado el 2026-08-07** (CONS8, 30/30). |
| **Graduación Fase 0+1+2** | ✅ Hecha. Repo propio `github.com/theoriginalcustodian/copiloto-emprendedor`, con la historia preservada (filter-repo, 2026-07-06). Motor vendorizado en `motor/` (**fork duro** desde 2026-07-07: no se sincroniza más con la fábrica). |
| **Copiloto vivo (prod-beta)** | ✅ Desplegado en el VPS, multitenant real, smoke E2E en **BETA-READY**. Corre desde `/opt/uc-repos/copiloto`, **deployado desde ESTE repo** (cutover hecho 2026-07-06). |
| **Fase 2.5 — cutover del deploy** | ✅ **Hecho (2026-07-06).** El servicio vivo corre desde este repo (layout `motor/`; PYTHONPATH del proceso verificado en `/proc/PID/environ`; `reference` viejo eliminado). Smoke E2E **BETA-READY** post-switch. Backup del origen previo: `/opt/uc-repos/copiloto.bak-pre-graduacion-20260706T141252Z`. |
| **Fase 3 — infra 3 nodos dedicados** | ⏳ Diferida (hoy comparte VPS con la fábrica). Ver `memoria/copiloto-arquitectura-prod-3-nodos.md`. |

**Deudas abiertas relevantes:** lo que hay que hacer antes de abrir a usuarios reales, en el registro interno · `dispatcher_emprendedor` divergente del genérico R1 (deuda visible, registrada).

> El registro con **dueño y fecha** de cada diferido vive en
> `docs/copiloto-emprendedor/Auditorias/2026-08-12-DEUDA-diferidos-con-dueno-y-fecha.md`; la ronda
> de auditorías que lo abrió cerró el 2026-08-12 (`Auditorias/2026-08-12-G8-INFORME-DE-CIERRE-de-la-ronda.md`).

> **Crear un usuario.** El alta por correo está **abierta** desde el 2026-10-14 (SM-C2, decisión del
> operador): `POST /auth/signup` ya no pide código. El primer ingreso con **Google** sí pasa por una
> lista de correos habilitados, que es otra puerta y otra decisión (`apps/copiloto/web.py`,
> `_email_en_allowlist`). Ampliarla es **decisión del operador**.

> 🔴 **D9 — el flake de `mobile` en el gate.** Causa raíz encontrada y fixeada el 2026-09-22 (#657
> `076c9a3c`: `useVozComando` corría un `setInterval` **real** de 100 ms; fake timers en ambos
> describes de voz). **Sin declaración formal de cierre:** el registro de deuda la mantiene `abierto`
> por la sub-clase EPERM intra-run, y la única evidencia post-fix son 13 recibos verdes en una
> ventana de 7 h — eso no cierra un flake intermitente. Un `mobile` rojo **se discrimina**
> (re-correr aislado, log completo **a archivo**), **no se atribuye** por parecido: una vez que
> «es el flake conocido» queda instalado como explicación disponible, la próxima regresión real pasa
> con la misma frase.

> ⚠️ **Si trabajás en el checkout compartido de las tres sesiones, leé esto antes de commitear.**
> **Docs y memoria: escribilos en un worktree desde `origin/main` y abrí PR.** La razón de fondo no
> es el drift —hoy es chico: **5 detrás / 4 adelante** al 2026-09-23— sino que lo que commiteás ahí
> **puede no llegar nunca a `main`** (ni al grafo de código, que ingesta `main`), y que el cwd sirve
> las herramientas de la rama en la que esté: hooks, slash commands y scripts **de entonces**.
> **Medilo, no lo cites de memoria:** `git rev-list --left-right --count origin/main...HEAD`.
>
> Y el riesgo que de verdad muerde no es el drift: si `core.hooksPath` quedó
> apuntando al path absoluto de otro worktree, **el pre-push de gitleaks no corre**
> (`memoria/hookspath-absoluto-apaga-el-pre-push-de-todos-los-worktrees.md`). Detalle y controles en
> `memoria/el-working-tree-compartido-guarda-trabajo-que-no-esta-en-ninguna-rama.md`.

---

## 2. Init cero-fricción (primera vez en este checkout)

```bash
# 1) Cloná (si no lo tenés) — checkout esperado: sibling de unreal-copilot
git clone git@github.com:theoriginalcustodian/copiloto-emprendedor.git
cd copiloto-emprendedor

# 2) Sembrá la memoria del proyecto en el slug de auto-memory de Claude Code
#    (idempotente y BIDIRECCIONAL: rescata al repo lo que sólo vive en el slug antes de reconciliar)
./scripts/seed-memory.sh

# 3) Apuntá a la fábrica para poder sincronizar el motor vendorizado (ver §4)
#    (dejalo en tu shell profile si trabajás seguido con ambos repos)
export UC_FABRICA_PATH="../unreal-copilot"     # checkout de la fábrica; ajustá si está en otro path

# 4) Abrí el repo en Claude Code → la memoria y este HANDOFF cargan solos.
#    El backend se prueba en la nube o en el VPS (la PC no tiene temporalio/psycopg2): ver §5.
```

Requisitos de la PC: `git`, `bash` (Git Bash en Windows), `ssh` con el alias **`unreal-copilot`** configurado
(`~/.ssh/config` → root@178.105.191.1). **No** necesitás Python/deps en la PC: todo lo que importa el stack
corre en el venv del VPS.

---

## 3. Arquitectura de 1 vistazo

```
Usuario (web/PWA, voz)
      │  HTTPS  copilotoemprendedor.duckdns.org  (Caddy → 127.0.0.1:8099)
      ▼
apps/copiloto  ── front-door FastAPI multitenant (serve.py / web.py)
      │           · auth JWT (GoTrue dedicada, docker `copiloto-auth`)
      │           · /chat /chat/audio /catalog /connect /me /signup /mp/*
      ▼
Temporal (127.0.0.1:7233)  ── ConversationWorkflow (motor ReAct DURABLE) + MpRefreshWorkflow
      │           worker_b.py registra workflows+activities, atado al tenant
      ▼
motor/  (VENDORIZADO)  ── backend/agent (runtime, workflow, activities, router)
      │                   clients/agent (channels/web, providers: llm, composio_gateway,
      │                   mercadopago_gateway, stt, crypto, datetime_resolver)
      ▼
Servicios: MercadoPago (gateway directo, OAuth) · Composio (Gmail/Calendar/Sheets/Docs/Drive)
Memoria:   Graphity (aislada por tenant) · Persistencia: Postgres (fusion) · STT: Groq Whisper
```

**Boundary del motor:** `apps/copiloto/_paths.py` es la **fuente única** del mount — resuelve `motor/` (o el env
`UC_MOTOR_REF_PATH`) y lo agrega a `sys.path` vía `ensure_paths()`, que llaman los entry points y
**todos** los módulos que cruzan el boundary — cuántos son se mide, no se cita:
`grep -rl ensure_paths --include=*.py apps/ deploy/`. En el VPS el systemd además setea `PYTHONPATH=.../motor:.../deploy/worker`
(doble cinturón). **Graduar/mover el repo NO toca los módulos del backend** — solo el default de `_paths.py`.

---

## 4. Mapa del repo

```
copiloto-emprendedor/
├── HANDOFF.md              ← este archivo (punto de entrada)
├── CLAUDE.md               ← constitución del producto
├── apps/
│   ├── copiloto/           ← backend front-door + worker (serve.py, web.py, worker_b.py, provision.py,
│   │                          services/, tool_catalog.py, context_factory.py, _paths.py, conftest.py, tests/)
│   ├── copiloto-web/       ← cliente PWA (Vite; build servido mismo-origen por _mount_spa)
│   └── mobile/             ← app Expo/RN `copiloto-mobile` — la que va a beta en device
├── motor/                  ← MOTOR VENDORIZADO (arquetipo conversational_agent de la fábrica)
│   ├── backend/agent/      ← runtime durable, conversation_workflow, activities, inbound_router
│   └── clients/agent/      ← channels/web, providers (llm, composio_gateway, mercadopago_gateway, stt…)
├── deploy/
│   ├── copiloto/           ← deploy.sh, uc-copiloto-{web,worker}.service, smoke_beta_e2e.py,
│   │                          sync-web.sh, sync-test-backend.sh, fetch-fonts.sh, Caddyfile.snippet,
│   │                          gotrue/ (GoTrue dedicada: deploy-gotrue.sh, migrate-and-cutover.sh, compose…)
│   └── worker/             ← provision_tables.py (infra-fábrica compartida)
├── scripts/                 ← ~50 utilidades; las que importan al arrancar:
│   ├── seed-memory.sh      ← siembra memoria/ en el slug de auto-memory (init, bidireccional)
│   ├── gate.sh             ← EL gate (ADR-001): 5 jobs + recibo .ci-recibos/<sha>.json
│   └── sync-motor.sh       ← RETIRADO (fail-closed): fork duro desde 2026-07-07, ver la sección 6
├── docs/                   ← diseño, planes, decisiones (incl. copiloto-emprendedor/)
├── memoria/                ← memoria del proyecto (MEMORY.md = índice vivo, HISTORIA.md = bajadas,
│                              checkpoints). Los conteos y los DOS techos del índice se miden con
│                              `python scripts/medir-indice-memoria.py` — nunca se citan de memoria
├── requirements.txt        ← pin de deps del venv de prod (fuente: pip freeze del VPS)
└── .github/workflows/      ← CI de RESPALDO: 6 jobs (backend, core, mobile, web, lint, drift).
                               La suite se DEFINE en `scripts/ci/`, no acá (ADR-001)
```

---

## 5. Cómo trabajar

> **Regla dura:** no se declara "verde" sin haberlo corrido. La PC no tiene `temporalio`/`psycopg2`: el
> backend se prueba en una sesión en la nube (§5.7) o en el VPS (`/opt/uc-copiloto-app-venv`, Python 3.12).

### 5.1 Tests
```bash
# En la nube: Postgres 16 propio y efímero, sin tocar el VPS. Acepta args de pytest.
bash scripts/ci/backend-nube.sh

# Dev-loop: sincroniza a un STAGE aislado del VPS y corre pytest (NO toca el vivo). Idempotente.
bash deploy/copiloto/sync-test-backend.sh                 # default: "tests -q"
bash deploy/copiloto/sync-test-backend.sh tests --co -q   # solo colección (valida imports/mount del motor)
bash deploy/copiloto/sync-test-backend.sh tests/test_dispatcher.py -v
```

### 5.2 Deploy (backend + frontend, idempotente, desde la PC)
**Antes de `deploy.sh` o de `sync-web.sh`: las pruebas en verde sobre el sha exacto que se despliega. Sin ese verde no se
despliega.** Desde el 2026-12-23 las pruebas no corren solas al mergear a `main`; las del PR no reemplazan a éstas, porque
`main` pudo moverse después.
```bash
git fetch origin main && SHA=$(git rev-parse origin/main) && echo "$SHA"
gh workflow run tests.yml --ref main            # corre los 6 jobs sobre la punta de main
gh run list --workflow tests.yml --commit "$SHA" --event workflow_dispatch   # tiene que aparecer; si no, main se movió
gh run watch <id> --exit-status                 # 0 = verde; cualquier otra cosa, no se despliega
```
Si `main` avanza antes de desplegar, se corre de nuevo: vale para un sha, no para la rama. Si ese sha ya tiene una corrida en
verde, no hace falta repetirla. `deploy.sh` todavía **no** controla esto solo: es un paso de quien despliega.

Justo antes de `deploy.sh`, `bash deploy/copiloto/previas.sh publicar` (antes de volver atrás, `previas.sh volver`): sale
0 si todas dan SI, 1 si alguna da NO, 2 si está mal usado y 3 si alguna quedó sin medir. Sólo lee, vale para ese momento y
no reemplaza lo que la propia corrida lista como «Sigue a mano».

```bash
bash deploy/copiloto/deploy.sh        # sync worktree→VPS + build PWA + provision + units + Caddy + smoke [7/7]
bash deploy/copiloto/sync-web.sh      # SOLO frontend (sync+build del PWA; correr DESPUÉS de deploy.sh)
```
Parametrizable sin editar (cero hardcoding): `UC_DEPLOY_HOST`, `UC_DEPLOY_PATH`, `UC_ENV_DIR`, `UC_VENV`,
`COPILOTO_WEB_PORT`, `UC_BASE_DOMAIN`, `UC_AUTH_URL`. Secretos viven server-side en `/etc/unreal-copilot/*.env`,
nunca bajan a la PC ni al repo.

**Volver a la versión anterior** (E1.6, desde la PC). `deploy.sh` y `sync-web.sh` guardan solos una copia de lo que
está corriendo (código, web publicada y servicios) antes de tocar el servidor; si la copia falla, no publican.
```bash
bash deploy/copiloto/volver-atras.sh listar                       # copias: ID, fecha, versión de servidor y de web, motivo
bash deploy/copiloto/volver-atras.sh volver <ID>                  # repone esa copia y guarda antes lo actual (imprime su ID)
bash deploy/copiloto/volver-atras.sh guardar --motivo "texto"     # copia a mano
```
Al empezar, `volver` avisa: «Esto repone el código, la web y los servicios. No vuelve atrás: los datos y las tablas de la base, las conversaciones que ya avanzaron, las tareas programadas, la configuración (.env), Caddy, los términos que la gente ya aceptó ni la app instalada en los teléfonos.»

`deploy.sh` instala en el servidor las versiones exactas de `requirements.txt` (`deploy/copiloto/dependencias.sh`): antes de
tocar nada comprueba que se puedan instalar, y después comprueba que hayan quedado así. No desinstala paquetes. Cada copia
guarda la lista de paquetes y `volver` la repone; en una copia sin lista, los paquetes quedan como están y lo avisa. Para
mirar qué cambiaría, sin cambiar nada: `dependencias.sh comprobar <venv> requirements.txt`, en el servidor.

**Entorno propio (E1.147):** Copiloto usa `/opt/uc-copiloto-app-venv` y nadie más. `deploy.sh` lo crea si falta. Antes compartía
`/opt/uc-copiloto-venv` con otro servicio, que lo sigue usando: no se borra ni se le instala nada. `volver` a una copia de
aquella época usa ese entorno tal como esté y avisa si cambió desde la copia.
Se vuelve atrás siempre con el `volver-atras.sh` de `main`: el anterior a este cambio instala en el compartido. Cambiar la ruta
es cambiar los tres servicios y `UC_VENV` juntos; si no coinciden, `deploy.sh` y `volver` cortan antes de tocar nada.

Se frena (salida 4) sin cambiar nada si la copia tiene otra versión de los archivos de la base (`--aceptar base`) o de los
workflows y lo que importan (`--aceptar workflows`). Aceptar workflows puede dejar conversaciones sin responder, reintentando
(`TMPRL1100`), hasta publicar otra vez una versión que conozca la marca; no se pierden y no se terminan ni se reinician.
Salidas: 0 bien · 1 falla · 2 mal uso · 3 copia inexistente o dañada · 4 versiones no compatibles · 5 la versión vieja no
importa. Las copias quedan en `<UC_DEPLOY_PATH>-copias` (`UC_COPIAS_DIR`), las últimas 6 (`UC_COPIAS_MAX`), en el disco del
servidor: no reemplazan al backup de la base. Si la publicación quedó a medias no se copia nada y sirve la última copia sana.

### 5.3 Cutover del servicio vivo a ESTE repo (Fase 2.5 — ✅ EJECUTADO 2026-07-06, 10/10 verde)
Ya ejecutado: el copiloto vivo corre desde este repo graduado. El runbook queda documentado como referencia
(re-deploy o repetir en otra instancia; una sola instancia, mismo dominio/DB/usuarios — solo cambia el origen):
```bash
# 0) backup del vivo (rollback instantáneo)
ssh unreal-copilot "cp -a /opt/uc-repos/copiloto /opt/uc-repos/copiloto.bak-pre-graduacion-$(date +%Y%m%dT%H%M%SZ)"
# 1) deploy desde este repo al mismo path vivo (units ya apuntan a motor/, verificado por spike)
bash deploy/copiloto/deploy.sh
# 2) smoke E2E extendido (evidencia real)
bash scripts/run-smoke-prod.sh
# ROLLBACK si algo falla: `bash deploy/copiloto/volver-atras.sh volver <ID>` (§5.2); el .bak manual era de este cutover.
```

### 5.4 Smoke / verificación
```bash
bash scripts/run-smoke-prod.sh  # el veredicto es la linea final, no el numero
```

> **El veredicto es la línea final (`BETA-READY` / `BLOQUEA BETA`), no el total.** Acá decía `10/10`,
> después `30` (CONS8 sumó el bloque `consola`), después `36` (CTA4 sumó el artefacto de la web
> servida); la última corrida, del 2026-09-21, fue **37/37**. Va a volver a cambiar: el smoke crece
> con cada bloque nuevo. Un número esperado que envejece es peor que ninguno — te hace leer `26/30`
> como "sobran 20" en vez de "faltan 4".

### 5.5 Entrar a la Consola de operador

**La consola NO tiene URL propia**: es un tab dentro de la app web (`Consola`), que sólo aparece si tu
token trae el claim de administrador. No existe en mobile.

```bash
# 1) Otorgar el claim (idempotente — PUT que MERGEA app_metadata, no un toggle).
#    Requiere que la cuenta YA exista en GoTrue: esto otorga el claim, no crea usuarios.
bash deploy/copiloto/asignar-claim-admin.sh <tu-email>

# 2) RE-LOGIN OBLIGATORIO en https://copilotoemprendedor.duckdns.org
#    El JWT es un snapshot del momento en que se emitió: el token viejo NO refleja el claim nuevo.
#    Sin este paso el grant parece haber fallado, y no falló.

# 3) Aparece el tab «Consola» (TabBar.tsx, único con `soloAdmin: true`).
```

**Por qué el claim vive en `app_metadata` y no en `user_metadata`** (CONS0b, `auth.py:171`): se verificó
contra la GoTrue real que `user_metadata` es auto-editable por el propio usuario vía `PUT /auth/v1/user`
— un claim ahí sería **auto-otorgable**. `app_metadata` sólo se escribe con la Admin API, y los 3 intentos
de escalada probados fallaron los 3.

**Esconder el tab es cosmética, no es el control.** El gate real es `require_admin` server-side: 401 sin
Bearer, **403** con token válido sin el claim, en los 6 endpoints. Por eso el shell igual valida
`activeTab === 'admin' && esAdmin` al renderizar — si el claim se pierde, el contenido no queda colgado.

Para auditar quién es admin hoy (read-only, no muta nada):

```bash
ssh unreal-copilot 'set -a; . /etc/unreal-copilot/fusion-supabase.env; set +a; \
  curl -s "$SUPABASE_URL/auth/v1/admin/users?per_page=100" -H "apikey: $SERVICE_ROLE_KEY" \
  -H "Authorization: Bearer $SERVICE_ROLE_KEY" | python3 -c "
import sys,json
for u in json.load(sys.stdin).get(\"users\",[]):
    if (u.get(\"app_metadata\") or {}).get(\"copiloto_admin\"): print(u[\"email\"])
"'
```

---

### 5.6 Al CERRAR el sprint: podar worktrees (obligatorio)

`bash scripts/podar-worktrees.sh --base /c/gfw-src` (DRY-RUN) y después el mismo comando con **`--podar`**. ⚠️ **Los dos flags importan y hasta el 2026-10-08 esta línea los tenía mal los dos:** `--aplicar` **no existe** (el flag es `--podar`, y el inexistente sale con `exit 2`, así que al menos falla ruidoso) y **sin `--base /c/gfw-src` el podador mira 1 de 54 y dice «1 podable»** — con el flag mira 48 y encuentra **21**. Ese es el error que engaña: produce un éxito falso en vez de un error. **El veredicto no es que el script termine bien:** en Windows el `remove` falla sobre el junction de `node_modules` y **desregistra igual**, así que cada poda parcial deja un huérfano que ninguna poda posterior ve. Medido el 2026-10-08 al cierre: **54 registrados contra 140 en disco ⇒ 86 invisibles** (a la mañana eran 52/117/65 — **el número crece con cada worktree del día, así que se mide al podar, no se cita de memoria**). Se verifica contando las dos cosas, y un huérfano se juzga por **contenido**, no por `mtime`. Detalle y procedimiento: §13.bis del backlog de la beta.

### 5.7 Trabajar desde una sesión en la nube

- Abrí la sesión con los dos repos: éste y `copiloto-coordinacion` (reglas, skills y buzón).
- `gh pr` y `gh issue` no funcionan (GraphQL bloqueado): usá `gh api` (REST).
- `scripts/ci-verde.sh <PR>` y `scripts/mergear-pr.sh <PR> <sha revisado>` traen esa adaptación (`scripts/lib/gh-rest.sh`).
- `scripts/ci/lint.sh` completa solo la historia si el clon es superficial.
- Los hooks del repo no corren solos (`core.hooksPath` sin configurar; con los dos repos clonados
  tampoco corrieron los de `.claude/settings.json`): los controles se ejecutan a mano.
- Tests de backend: `bash scripts/ci/backend-nube.sh` (Postgres 16 local y efímero). La suite completa
  necesita que la red del entorno permita `temporal.download`; sin eso fallan los tests que levantan Temporal.
- Los deploys se hacen desde la PC del operador (§5.2).

## 6. El motor (fork duro desde 2026-07-07)

`motor/` **nació** como copia vendorizada del arquetipo `conversational_agent/reference/` de la fábrica
`unreal-copilot` (patrón vendorizar-con-sync). El **2026-07-07 se declaró el FORK DURO**: el primer cambio
divergente fue `fix(motor-react)` — el copiloto arregló el bug del buffer de corto plazo del motor react (el
turno react no inyectaba `self._history` al prompt → amnesia entre turnos), fix que NO existe en la fábrica.

Desde entonces el copiloto **evoluciona el motor por su cuenta**: todo fix del motor se hace **acá**.
`scripts/sync-motor.sh` quedó **retirado** (fail-closed) — un `rsync --delete` desde la fábrica pisaría la
divergencia. Si algún día se quiere traer algo puntual de la fábrica, es a mano con un diff dirigido y revisado,
nunca un sync ciego.

---

## 7. Infra viva y accesos (punteros — el detalle en memoria/)

- **VPS:** alias SSH `unreal-copilot` → `178.105.191.1` (Hetzner, CX33 8GB). Copiloto vivo `/opt/uc-repos/copiloto`,
  venv `/opt/uc-copiloto-app-venv` (py3.12). `memoria/plataforma-agentica-estado.md`, `memoria/copiloto-deploy-multitenant-vivo.md`.
- **Dominio:** `copilotoemprendedor.duckdns.org` (Caddy → :8099). Legacy `copiloto.178-105-191-1.sslip.io` sigue vivo
  para callbacks de MercadoPago. `memoria/copiloto-dominio-duckdns.md`.
- **Auth:** GoTrue **dedicada**, docker-compose project `copiloto-auth` (gotrue+caddy+pg, :9997 loopback), Google
  OAuth live. `memoria/copiloto-gotrue-dedicada-cutover.md`.
- **Temporal:** `127.0.0.1:7233`, ns `default`. **Memoria:** Graphity (aislada por tenant, [VERIFIED]).
  `memoria/copiloto-memoria-provider-ladrillo.md`, `memoria/graphity-aislamiento-cross-tenant-verificado.md`.
- **EnvironmentFiles (secretos, server-side):** `/etc/unreal-copilot/{copiloto,fusion-pg,fusion-supabase}.env`.

---

## 8. Relación con la fábrica `unreal-copilot`

- **De dónde salió:** extraído con `git filter-repo` preservando historia. La fábrica sigue siendo la **fuente del
  motor** (vía `sync-motor.sh`) hasta el fork duro.
- **Qué comparte hoy:** el motor (vendorizado), el **VPS** (hasta Fase 3), y la **doctrina universal** — que NO se
  duplicó acá: vive en el `CLAUDE.md` **global** del operador y carga en toda sesión (incluida esta). Por eso la
  memoria migrada incluye entradas de la fábrica como *referencia histórica*, pero la doctrina de trabajo la trae
  el global, no `memoria/`.
- **Qué NO comparte:** la lógica del producto (apps/copiloto, deploy/copiloto, auth dedicada, dominio propio).

---

## 9. Qué sigue

**La cola viva no vive acá:** está en el backlog del sprint y en los issues abiertos del repo privado
`copiloto-coordinacion` (`CLAUDE.md` §3.quater). Esto es lo estructural; si discrepan, ganan ellos.

**Ahora, el MVP; después, lo que lo rodea.** Está en
[`2026-12-24-MVP-definicion-y-orden-de-sprints.md`](docs/copiloto-emprendedor/2026-12-24-MVP-definicion-y-orden-de-sprints.md). La lista del 2026-09-23 que
estaba acá (cierres A y B de la beta Odobi) quedó superada: la beta se cerró el 2026-10-08 (`DEC-20`).

Diferido, sin dueño hoy:

1. **Fase 3** — infra de prod en 3 nodos dedicados (app+temporal / clon fusion / clon graphity) + load
   test. `memoria/copiloto-arquitectura-prod-3-nodos.md`.
2. **Limpieza del VPS** — tras confirmar estabilidad, borrar el backup
   `/opt/uc-repos/copiloto.bak-pre-graduacion-*`. Pendiente desde el cutover del 2026-07-06.
3. **Producto** — los frentes del roadmap (voz, automatizaciones recurrentes, trazabilidad/BI):
   `memoria/copiloto-emprendedor-roadmap.md`.
