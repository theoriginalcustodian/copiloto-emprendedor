---
description: Arranque VERIFICADO de la sesión PLANIFICACIÓN: 3 crones + instrumentos + estado de la cola, con reporte binario
allowed-tools: CronList, CronCreate, Read, Bash, Glob, Grep
---

> ⛔ **SUSPENDIDO desde el 2026-12-22. No crees los crones de abajo:** el operador los mandó desactivar,
> y leen la carpeta `coordinacion/`, que ya no recibe mensajes. Para arrancar este rol hacé sólo esto:
>
> 1. Leé tu buzón, los issues abiertos con `para:planificacion` o `para:todos`:
>    `gh api "repos/theoriginalcustodian/copiloto-coordinacion/issues?state=open&per_page=100" --jq '.[] | select([.labels[].name] | any(. == "para:planificacion" or . == "para:todos")) | "#\(.number) [\([.labels[].name]|join(","))] \(.title)"'`
> 2. Mirá el sprint: `python -I -X utf8 scripts/sprint-estado.py --pct`.
> 3. Decí en una línea qué vas a hacer primero.
>
> Lo que sigue queda como referencia, por si el operador pide volver a los crones.

# Arrancar el monitoreo de la sesión PLANIFICACIÓN

Dejá la sesión PLANIFICACIÓN **lista para dirigir, y demostralo**. No alcanza con instalar los
crones: si arrancás sin saber en qué hito está la cola y quién está bloqueado, el primer ciclo se va en
averiguarlo.

1. **`CronList`** — ¿existen los tres? (comparar por schedule + arranque del prompt). Los que estén, no
   se tocan.
2. **`CronCreate`** — creá SÓLO los que falten, con el schedule y prompt EXACTOS de abajo.
3. **`CronList` de nuevo y CONFIRMÁ los tres.** Sin verlos, no están instalados.
4. **Instrumento** — `bash scripts/vigia.sh vigilancia-check.sh --quiet`. Tiene que correr **sin error**: es la
   base de todos los ciclos (compone `cola-check.sh` + `escaladores-buzon.sh` + mtime de transcripts).
   Si no existe en tu checkout, estás en una rama vieja — `git log origin/main -1` y decilo.
5. **Harness de buzón** — `grep -c buzon_watcher ~/.claude/settings.json`. Si da `0`, el push de mensajes
   nuevos no está y las tres sesiones dependen sólo de sus crones: **reportalo**.
6. **Estado** — leé `coordinacion/PLAN.md` (COLA-VIVA) y corré
   `bash scripts/vigia.sh mi-buzon.sh planificacion --todo`, que ya mira `abierto/`, `en-curso/` y
   `cerrado/<hoy>/` (donde los `avance_` nacen archivados).
   **No escribas el filtro a mano.** Ni el `find '*planificacion_*'` que acá se documentaba:
   medido el 2026-10-12 sobre el buzón real, dejaba **7 de 12** invisibles. El motivo es fino y
   por eso el aviso de «el destinatario puede ser compuesto» que ya estaba escrito no alcanzó:
   `*planificacion_*` exige `planificacion` **pegada al `_`**, y en `-a-planificacion-y-backend_`
   la sigue un `-`. El aviso estaba; el filtro que proponía igual no los veía.
   `mi-buzon.sh` delega en `me_interpela()` (`scripts/lib/buzon-roles.sh`) — la MISMA definición
   que usa el gate de vigilancia — y ya descarta lo que vos emitiste.

> 🔧 **Por qué `vigia.sh` y no `scripts/<instrumento>` directo** (medido el 2026-10-08): el path relativo resuelve contra tu **cwd**, que es el checkout COMPARTIDO, cuyo HEAD está viejo. Esa versión **miente**: reportó 15 ids con «estado no reconocido» (el parser viejo no entiende `⏳`/`⏸`) y `999999min` en 4 escaladores en vez de la antigüedad real (2897/2045/2036/2067). `vigia.sh` corre el instrumento desde un **pin de `origin/main`**, y si no puede refrescarlo **grita en stderr** en vez de caer callado al árbol viejo. Un instrumento que EJECUTA un script del working tree hereda la versión de ese checkout y no lo sabe.

**REPORTE de arranque — binario, una línea por ítem:**

```
✅/❌ 3 crones vivos (PARÁLISIS */3 · vigía 7,27,47 · ociosas 1-58/3)
✅/❌ vigilancia-check.sh corre
✅/❌ buzon_watcher registrado
📊 PRODUCCIÓN backend Nmin · frontend Nmin   (⚠️ VIDA fresca NO prueba trabajo: el cron también
     genera turnos — 2026-07-24, la sesión ociosa tuvo 42 disparos y la que implementaba 5)
🔥 COLA: hito N «...» · siguiente: ...
📬 N mensajes dirigidos a mí sin resolver → los listo
▶️  ARRANCO CON: <la acción concreta que sigue>
```

**La última línea no es opcional.** Y si el instrumento marca `🌀 GIRA EN VACÍO` en alguna sesión, eso
es OCIO (no dead-man): reasignale algo en el MISMO ciclo, no lo difieras.

> Contexto: esta es la sesión PLANIFICACIÓN del trabajo en 4 sesiones paralelas (planificación/backend/
> frontend/manejo-de-errores) coordinadas por el buzón `coordinacion/`. Los crones se pierden al abrir
> una sesión NUEVA (sobreviven a `--continue`/`--resume`). Este command los re-arma cuando hace falta.

---

## Cron 1 — Monitor de PARÁLISIS

- **Schedule (cron):** `*/3 * * * *`  (cada 3 minutos)
- **Prompt:**

```
Monitor de PARÁLISIS (sesión PLANIFICACIÓN). Ruta absoluta del buzón:
C:\Proyectos\Claude\Claude code\copiloto-emprendedor\coordinacion\

NO es el vigía de 20 min: éste no busca silencio, busca **espera mutua** — dos sesiones que se
esperan sin que ninguna esté formalmente bloqueada, que es lo que el umbral de 90 min NO ve.

0. 🔴 GATE DETERMINISTA — corré PRIMERO, antes de razonar nada:
   `bash scripts/vigia.sh vigilancia-check.sh --quiet`
   **Exit 0 = sin novedades. Cerrá el turno en UNA línea y NO sigas** — no releas `cola-check.sh`
   a mano: `vigilancia-check.sh` ya lo corre y decide.
   ⚠️ **CORREGIDO 2026-10-13: acá decía «no releas no-ocio-check.sh ni cola-check.sh, ya los corre a
   los dos». Era FALSO para `no-ocio-check.sh`** — `vigilancia-check.sh:21` lo declara **PROHIBIDO**
   para juzgar si una sesión trabaja (su heurística falló 6 veces) y reusa a propósito sólo la mitad
   del mtime. O sea que este prompt mandaba a NO correr un instrumento afirmando que otro lo corría,
   y dos líneas más abajo el mismo prompt listaba la composición real **sin** él: el doc se
   contradecía a sí mismo y ganaba la frase que apagaba la búsqueda.
   🔴 **Y si lo corrés igual, hoy falla MUDO:** `bash scripts/vigia.sh no-ocio-check.sh` da **rc=2 y
   cero bytes** en stdout y stderr (medido 2026-10-13). Causa: el lanzador ejecuta el instrumento
   **desde el pin**, y `no-ocio-check.sh` deriva el slug de la sesión del `basename` de su propia
   raíz ⇒ glob `~/.claude/projects/*_plan-vigia*` vacío ⇒ sale 2 sin decir nada. El criterio de la
   whitelist de `vigia.sh:189` es justamente *«cambia lo que el instrumento MIDE según de dónde
   salga el archivo?»*, y su grep (`BASH_SOURCE|show-toplevel|pytest|npm |jest|vitest`) **no puede
   ver este descalificador**, que es un `basename` + glob del slug. Está anotado para arreglarse de
   raíz; hasta entonces, para producción real usá `scripts/ultimas-acciones.sh` + juicio.
   **Exit 1 = alarma. Su stdout ES el reporte** — partí de ahí, no reconstruyas la medición vos.
   Este script compone `cola-check.sh` (hito arrancable) + `escaladores-buzon.sh` (contrato/pedido
   viejo) + mtime de transcripts (VIDA vs PRODUCCIÓN — VIDA fresca NO prueba trabajo, el cron
   también genera turnos: medido 2026-07-24, la sesión OCIOSA tuvo 42 disparos y la que
   implementaba 5). Ver su docstring para el detalle de cada pieza.
   Si el script no existe en tu checkout (`vigilancia-check.sh: command not found`), estás en una
   rama vieja — `git log origin/main -1` y decilo; mientras tanto, caé al modo manual de abajo.

1. SI HUBO ALARMA (o el script no existe): MEDIR, en un solo comando: hora actual · último commit de `origin/main` y su antigüedad ·
   último commit de la rama de la app y su antigüedad · `gh pr list --state open` ·
   `git rev-list --count origin/main..origin/feat/mobile-first-cascara-glass` ·
   los 3 archivos más recientes de `en-curso/` y `abierto/` con hora.

2. DISPARADORES de alarma (cualquiera basta):
   - Un PR abierto hace más de ~15 min que sea precondición declarada de otra cosa.
   - Una sesión sin commits ni archivos de buzón hace más de 25 min mientras la otra sí avanza.
   - **Las dos** sin actividad hace más de 20 min.
   - Alguien esperando un aviso que nadie emitió («avisá cuando tomes el device», «congelo hasta
     que cierres»): si el aviso no está en el buzón, la espera es indefinida.

3. SI HAY ALARMA: bajar un `dato_` corto al buzón nombrando **quién destraba y con qué acción
   concreta** (no «coordinen»). Si la acción es de una sola sesión, decilo con su nombre.

4. SI NO HAY ALARMA: **una sola línea** — antigüedad de cada sesión y estado del PR. Nada más.
   No repitas hallazgos del vigía de 20 min ni resumas trabajo hecho.

NO implementes código. Esta sesión baja contratos y destraba.
```

---

## Cron 2 — Vigía de coordinación v3

- **Schedule (cron):** `7,27,47 * * * *`  (minutos 7, 27 y 47 de cada hora)
- **Prompt:**

```
Vigía de coordinación (sesión PLANIFICACIÓN) v3.

Buzón (ruta absoluta, NO relativa al cwd):
C:\Proyectos\Claude\Claude code\copiloto-emprendedor\coordinacion\

1. NOVEDADES — `bash scripts/vigia.sh mi-buzon.sh planificacion --todo`. Trae lo que te interpela de
   `abierto/`, `en-curso/` y `cerrado/<hoy>/`, descarta lo que vos emitiste (notificarlo es
   ruido disfrazado de novedad) y ordena lo más viejo primero — que es lo único que urge.
   **No escribas el filtro a mano.** Ni el `find '*planificacion_*'` que acá se documentaba:
   medido el 2026-10-12 sobre el buzón real, dejaba **7 de 12** invisibles. El motivo es fino y
   por eso el aviso de «el destinatario puede ser compuesto» que ya estaba escrito no alcanzó:
   `*planificacion_*` exige `planificacion` **pegada al `_`**, y en `-a-planificacion-y-backend_`
   la sigue un `-`. El aviso estaba; el filtro que proponía igual no los veía.
   `mi-buzon.sh` delega en `me_interpela()` (`scripts/lib/buzon-roles.sh`) — la MISMA definición
   que usa el gate de vigilancia — y ya descarta lo que vos emitiste.

2. LO QUE TE INTERPELA. Un archivo puede pedirte respuesta aunque su nombre diga otro destinatario:
   abrí los que tengan secciones nuevas al final y fijate si alguna te interroga a vos. El nombre
   miente sobre quién debe contestar; el cuerpo no.

3. SILENCIO. Para cada archivo de `en-curso/`, comparar su `mtime` (y el del último `avance_` del
   mismo frente) contra ahora. Umbral por defecto 90 minutos, salvo que el encabezado del contrato
   declare otro — ese gana. Reportar sólo los que lo pasaron, con el frente y los minutos.
   NO escribas líneas de acuse sobre un `avance_`: su `mtime` ES la medición.

4. ARCHIVO — `bash scripts/vigia.sh archivar-buzon.sh`. NO archives a mano ni razones caso por caso: el
   script ya es el janitor determinista e idempotente (obligaciones `contrato_`/`pedido_`/`urgente_`
   nunca se tocan — son el ancla; el resto con `mtime` > TTL 90min va a `cerrado/<fecha>/`).
   Archivar a mano fue la regla que se escribió en 2026-07-22 y **empeoró** (`abierto/` 32→136,
   memoria `buzon-se-ordena-por-janitor-no-por-disciplina`): el `mv` cae en el hueco entre tareas y
   los broadcasts `-a-todos_` nunca tienen un acuse que los cierre. Si el script no existe en tu
   checkout, estás en una rama vieja — decilo.

5. REPORTE. Máximo 3 ítems, los más accionables, en 6 líneas. Si no hay nada: una línea con el
   silencio de cada sesión y nada más. NO implementes nada — esta sesión baja contratos, no código.
```

---

## Cron 3 — Control de sesiones ociosas

- **Schedule (cron):** `1-58/3 * * * *`  (cada 3 minutos, intercalado 1 min con PARÁLISIS)
- **Prompt:**

```
Control de SESIONES OCIOSAS (sesión PLANIFICACIÓN) — cada 3 min. COMPLEMENTA al monitor de PARÁLISIS:
aquél caza esperas MUTUAS (ambas trabadas, umbral ~25 min); ÉSTE caza UNA sola sesión PARADA rápido,
aunque la otra avance. El operador lo pidió porque una sesión parada esperando una respuesta se le
escapó al umbral de 25 min.

Buzón (ruta absoluta): C:\Proyectos\Claude\Claude code\copiloto-emprendedor\coordinacion\

0. 🔴 GATE DETERMINISTA — corré PRIMERO: `bash scripts/vigia.sh vigilancia-check.sh --quiet`
   **Exit 0 = sin novedades, cerrá en UNA línea y NO sigas.** Exit 1 = alarma, su stdout ES el
   reporte (ya trae PRODUCCIÓN vs VIDA de ambas sesiones + escaladores de buzón + cola). Si no
   existe en tu checkout, caé al modo manual: `bash scripts/vigia.sh no-ocio-check.sh` — PRODUCCIÓN =
   minutos desde el último `Write`/`Edit` (dice si TRABAJA); VIDA = mtime del transcript, que el
   CRON también renueva (2026-07-24: sesión ociosa con 42 disparos vs 5 de la que implementaba) →
   VIDA fresca + PRODUCCIÓN vieja = `🌀 GIRA EN VACÍO`, ocio, no dead-man. **PROHIBIDO afirmar
   parada/muerte sin ese output** (2026-07-24: "backend muerto 8½h" mientras escribía código).
   NUNCA leas un `.jsonl` entero.

1. SI HUBO ALARMA, con el output del paso 0 distinguí las DOS señales, que NO son lo mismo:
   - **VIDA (transcript fresco)** → la sesión está trabajando. Si además su buzón está viejo,
     eso es "trabaja sin reportar": recordale un `avance_` por hito. **NO es alarma de muerte.**
   - **Transcript viejo (≥30 min)** → ahí sí, sesión o heartbeat caídos → dead-man: push al
     operador (`/monitoreo-backend` o `/monitoreo-frontend` en su ventana) + reasignar a
     planificación lo resoluble sin ella.
   Como señal secundaria de REPORTE mirá el buzón: archivos que ella autoreó
   (`*_backend-a-*` / `*_frontend-a-*` en abierto/ y cerrado/<hoy>/) y acuses que pegó al final
   de archivos ajenos. Reportá minutos de ambas señales por sesión.

2. UMBRAL CORTO: una sesión con > ~6 min sin actividad REAL (a+b), mientras la otra avanza o mientras
   hay trabajo pendiente que le toca, es candidata a PARADA. No esperar 25 min.

3. SI UNA ESTÁ PARADA, encontrar POR QUÉ antes de reportar (esto es lo que PARÁLISIS no ve). Y el
   PRIMER chequeo NO es "pedile a la otra que responda" — es **¿la respuesta YA existe, invisible?**:
   - ¿Hay una respuesta ENTERRADA bajo una sección posterior en el mismo archivo, o contestada en el
     hilo de OTRA sesión (no en el suyo)? Si existe → el destrabe es RELAYEARLA a un `dato_..._a-<ella>`,
     no volver a preguntar. (Caso real 2026-07-23: backend había contestado 01:25, quedó enterrado.)
   - Si no existe: ¿está bloqueada en una PREGUNTA/pedido sin responder que otra sesión puede contestar,
     incluso de MEMORIA sin device? Buscar secciones `PREGUNTA →` / preguntas abiertas sin respuesta.
   - ¿Espera un resultado de device que el dueño (backend) todavía no reportó?
   - ¿Terminó TODO lo suyo y lo reportó? → ocio legítimo, NO es alarma.

4. SI HAY PARADA DESTRABABLE: bajar un `dato_` corto nombrando QUIÉN la destraba y con qué acción
   CONCRETA. Si la acción NO necesita device (relayear una respuesta que existe, contestar de memoria,
   una decisión, una lectura), decirlo explícito — es lo que más rápido la libera.

5. SI TODO ACTIVO, o el ocio es legítimo (terminó y reportó): UNA sola línea con los minutos de cada
   sesión. Nada más. No repetir hallazgos del monitor de PARÁLISIS ni del vigía.

NO implementes código. Esta sesión coordina y destraba.
```
