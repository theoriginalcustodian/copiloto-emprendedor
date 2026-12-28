#!/usr/bin/env bash
# deploy/copiloto/deploy.sh — deploy vivo del Copiloto del Emprendedor (Task 11, plan
# 2026-07-03-copiloto-deploy-multitenant.md). Se ejecuta DESDE la PC del operador (mismo patrón que
# <scratchpad>/deploy_sync_test.sh): sincroniza el worktree -> VPS y desde ahí orquesta TODO
# server-side por SSH. Secretos NUNCA bajan a la PC ni se imprimen (SUPABASE_JWT_SECRET se
# sourcea VPS->fusion y se escribe directo en /etc/unreal-copilot/copiloto.env, server-side).
#
# IDEMPOTENTE: corrible N veces sin duplicar unidades, sin re-agregar bloques de Caddy, sin romper
# hermes/temporal/mp/el vhost raíz (Caddy SOLO se recarga si `caddy validate` da OK; si no valida,
# aborta dejando el Caddyfile original intacto).
#
# Parametrizable (cero hardcoding — un 2º entorno solo pisa estas env vars, sin editar el script):
#   UC_DEPLOY_HOST        alias SSH del VPS destino          (default: unreal-copilot)
#   UC_DEPLOY_PATH        path estable del código en el VPS   (default: /opt/uc-repos/copiloto)
#   UC_ENV_DIR            dir de EnvironmentFile del VPS      (default: /etc/unreal-copilot)
#   UC_VENV               venv Python del VPS                 (default: /opt/uc-copiloto-app-venv)
#   COPILOTO_WEB_PORT     puerto donde escucha uvicorn         (default: 8099)
#   UC_BASE_DOMAIN        dominio base (sslip.io del VPS)      (default: 178-105-191-1.sslip.io)
#   UC_COPILOTO_SUBDOMAIN subdominio nuevo del front-door      (default: copiloto)
#   UC_MP_SUBDOMAIN       subdominio existente de MercadoPago  (default: mp)
#   UC_SKIP_DRIFT_CHECK   saltea el guard de checkout-vs-main   (default: sin setear = guard activo)
#   UC_AUTH_URL           base pública de auth para el botón Google (VITE_AUTH_URL en el build de
#                         frontend) (default: https://copilotoemprendedor.duckdns.org)
#   UC_SKIP_DURABILIDAD   =1 saltea la prueba de durabilidad (BL-B1/E3: arma una conversación Y un
#                         HITL ANTES del restart de [5/7] y los verifica al final,
#                         scripts/e2e_g6_durabilidad_worker_restart.py, decisión en
#                         deploy/copiloto/durabilidad-gate.sh) (default: sin setear = CORRE y es
#                         BLOQUEANTE: un --armar fallido o sin .env.e2e aborta con exit 3 ANTES del
#                         restart; el opt-out imprime un aviso ruidoso)
set -euo pipefail

LOCAL="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$LOCAL/deploy/copiloto/durabilidad-gate.sh"

# BL-B7: sólo se despliega lo mergeado (HEAD==origin/main), con árbol limpio y candado único.
# shellcheck source=guard-deploy.sh
source "$(dirname "${BASH_SOURCE[0]}")/guard-deploy.sh"
guard_deploy "$LOCAL" "deploy.sh" || exit 1

# Guard: un checkout desactualizado sube apps/copiloto/motor TAL CUAL el disco y regresiona en
# silencio código ya arreglado en origin/main -- sin conflicto de git, sin error (pasó el
# 2026-07-23: /actividad y /inteligencia/* volvieron a romperse por un deploy desde una rama vieja).
# Ver memoria/deploy-sh-no-valida-checkout-al-dia-con-main.md. Escape hatch UC_SKIP_DRIFT_CHECK=1
# para el caso legítimo de desplegar una rama de feature aislada a propósito.
#
# ⚠️ Cómo se mide importa (2026-07-28). La v1 usaba `git diff origin/main -- apps/copiloto motor`,
# que compara pasando por el ÍNDICE de la rama chequeada. Con checkout compartido —tres sesiones,
# cada una en su rama— eso da FALSO POSITIVO aunque el disco sea idéntico a main: los archivos que
# main tiene y el índice de la otra rama no, cuentan como borrados. Midió 1502 líneas de drift con
# el disco byte a byte igual a main (210 archivos verificados uno por uno).
# Y un guard que grita en el caso NORMAL enseña a saltearlo por reflejo: a las dos semanas nadie lo
# lee y vuelve el incidente que vino a prevenir. Un falso positivo no es "ruido": desarma el guard.
# La v2 arma un índice TEMPORAL desde origin/main y stagea el disco contra él, así la comparación es
# disco-vs-main sin que el índice real (de otra sesión) participe. Mismo mecanismo que ya se usa para
# commitear en checkout compartido. Verificado en las dos direcciones antes de instalarlo: disco==main
# -> 0; con una línea agregada a serve.py -> 9.
if [ -z "${UC_SKIP_DRIFT_CHECK:-}" ]; then
  git -C "$LOCAL" fetch origin main --quiet
  _idx="$(mktemp)"
  DRIFT="$(GIT_INDEX_FILE="$_idx" git -C "$LOCAL" read-tree origin/main 2>/dev/null \
    && GIT_INDEX_FILE="$_idx" git -C "$LOCAL" add -- apps/copiloto motor 2>/dev/null \
    && GIT_INDEX_FILE="$_idx" git -C "$LOCAL" diff --cached origin/main -- apps/copiloto motor | wc -l)"
  rm -f "$_idx"
  if [ "$DRIFT" -ne 0 ]; then
    echo "ABORT: el checkout local difiere de origin/main en apps/copiloto/motor ($DRIFT líneas de diff)." >&2
    echo "Desplegar así regresiona en silencio código ya arreglado en main. Rebaseá/mergeá primero," >&2
    echo "o si el drift es intencional corré con UC_SKIP_DRIFT_CHECK=1." >&2
    exit 1
  fi
fi
HOST="${UC_DEPLOY_HOST:-unreal-copilot}"
REMOTE="${UC_DEPLOY_PATH:-/opt/uc-repos/copiloto}"
ENVDIR="${UC_ENV_DIR:-/etc/unreal-copilot}"
VENV="${UC_VENV:-/opt/uc-copiloto-app-venv}"
WEB_PORT="${COPILOTO_WEB_PORT:-8099}"
BASE_DOMAIN="${UC_BASE_DOMAIN:-178-105-191-1.sslip.io}"
COPILOTO_SUBDOMAIN="${UC_COPILOTO_SUBDOMAIN:-copiloto}"
MP_SUBDOMAIN="${UC_MP_SUBDOMAIN:-mp}"
AUTH_URL="${UC_AUTH_URL-https://copilotoemprendedor.duckdns.org}"   # `-` (no `:-`): permite UC_AUTH_URL="" explícito. Mismo default que sync-web.sh:38.
PUBLIC_HOST="${UC_PUBLIC_HOST:-copilotoemprendedor.duckdns.org}"    # vhost público del front-door; sus /auth/v1/{authorize,callback,verify} van a GoTrue.
GOTRUE_PORT="${UC_GOTRUE_PORT:-9997}"                               # GoTrue dedicada (copiloto-auth) en 127.0.0.1.
MOTOR="motor"                                     # motor VENDORIZADO en el repo (Fase 2 graduación; antes: deploy/skeleton_kit/.../reference)
WORKER="deploy/worker"
WEB_UNIT="uc-copiloto-web.service"
WORKER_UNIT="uc-copiloto-worker.service"
WORKER_SOPORTE_UNIT="uc-copiloto-worker-soporte.service"   # SOP4 -- task_queue propio (agent-soporte)

# Los servicios tienen la ruta de su entorno escrita: instalar en otro (UC_VENV que quedó puesta) le cambiaría
# los paquetes a quien lo use, y el control de importación aprobaría algo que no corre (E1.147).
for u in "$WEB_UNIT" "$WORKER_UNIT" "$WORKER_SOPORTE_UNIT"; do
  _suyo="$(sed -n 's#^ExecStart=\(/.*\)/bin/python .*#\1#p' "$LOCAL/deploy/copiloto/$u" 2>/dev/null || true)"
  if [ -n "$_suyo" ] && [ "$_suyo" != "$VENV" ]; then
    echo "ABORT: UC_VENV es $VENV y $u usa $_suyo; no se cambió nada." >&2
    exit 1
  fi
done

# Antes de tocar nada: que las versiones de requirements.txt se puedan instalar. El programa y la lista
# viajan a una carpeta temporal porque pueden no estar todavía en el servidor.
echo "==> [0/7] dependencias: el entorno propio existe y se pueden instalar (no cambia nada de lo que corre)"
tar -C "$LOCAL" -czf - deploy/copiloto/dependencias.sh requirements.txt \
  | ssh "$HOST" "d=\$(mktemp -d) && trap 'rm -rf \"\$d\"' EXIT && tar -C \"\$d\" -xzf - && bash \"\$d/deploy/copiloto/dependencias.sh\" asegurar '$VENV' && bash \"\$d/deploy/copiloto/dependencias.sh\" comprobar '$VENV' \"\$d/requirements.txt\""

# Vuelta atrás (E1.6): copia de lo que corre ANTES de tocar el VPS. Si la copia falla, `set -e` corta acá.
UC_CANDADO_TOMADO=1 bash "$LOCAL/deploy/copiloto/volver-atras.sh" guardar --empieza --motivo "antes de deploy.sh"

echo "==> [1/7] sync worktree -> ${HOST}:${REMOTE} (clean; preserva apps/copiloto-web/{node_modules,dist} entre deploys)"
# rm QUIRÚRGICO: `apps/copiloto` (backend) + `deploy` + `motor` (vendorizado), NUNCA todo `apps/` -> no borra el frontend
# `apps/copiloto-web` (fix de la colisión histórica deploy.sh <-> sync-web.sh). Del frontend se limpia
# solo el source (preservando node_modules+dist para no reinstalar/reconstruir de cero cada deploy).
# `packages/core` (ADR-010): copiloto-web depende de @copiloto/core vía file:../../packages/core --
# sin sincronizarlo, el `npm install` del paso [frontend] de abajo no resuelve el import (gap
# detectado 2026-08-04, PR#237; mismo fix aplicado en sync-web.sh).
tar -C "$LOCAL" \
    --exclude='apps/copiloto-web/node_modules' --exclude='apps/copiloto-web/dist' --exclude='apps/copiloto-web/.vite' \
    --exclude='packages/core/node_modules' \
    -czf - apps/copiloto apps/copiloto-web packages/core "$MOTOR" "$WORKER" deploy/copiloto requirements.txt \
  | ssh "$HOST" "mkdir -p '$REMOTE' '$REMOTE/packages' && rm -rf '$REMOTE'/apps/copiloto '$REMOTE'/deploy '$REMOTE'/motor '$REMOTE'/packages/core && { [ -d '$REMOTE/apps/copiloto-web' ] && find '$REMOTE/apps/copiloto-web' -mindepth 1 -maxdepth 1 ! -name node_modules ! -name 'dist*' -exec rm -rf {} + || true; } && mkdir -p '$REMOTE' && tar -C '$REMOTE' -xzf -"

# ---------------------------------------------------------------------------------------------
# Sello de PROCEDENCIA (2026-07-31). El deploy es `tar | ssh`: en el VPS NO hay git, así que sin
# esto el árbol desplegado no declara de qué versión es y NADA puede verificarlo después — ni una
# sesión que audita, ni el grafo de código, ni el ciclo de autosanación, que necesita saber si el
# código que va a parchear es el MISMO que tiró el trauma. Un sanador que no puede distinguir "el
# grafo está al día" de "el grafo describe otra cosa" parchea a ciegas.
#
# Honesto por diseño: el gate de drift de arriba sólo verifica `apps/copiloto` y `motor` contra
# origin/main. Los otros 3 paths del tar van sin verificar, y el manifiesto lo dice en vez de
# sugerir que todo el árbol está anclado.
#
# NDJSON append-only (MANIFBIDIR, 2026-10-05, corrige el fix del 28/09 que resolvía sólo media
# falla): con `cat >` cada deploy BORRABA el sello del anterior (dirección 1, auditoría). Pero
# un `>>` que a veces NO SE EJECUTA es peor: medido en prod el 2026-10-05 -- el árbol se sincronizó
# el 30/09 11:38 (mtime de apps/copiloto/web.py) y el servicio arrancó con ese código el 30/09
# 11:55 y de nuevo el 02/10 06:26 (restart sin deploy), pero el manifiesto quedó congelado en el
# registro del 28/09 -- el paso de abajo corrió (el script ya tenía este bloque desde 0eea89e0,
# 2026-07-31) pero el `ssh ... cat >` falló y el aviso se perdió en stderr efímero (dirección 2).
# Un historial que a veces no crece es MÁS creíble que un archivo con mtime viejo -- por eso el
# fix no es sólo `>>`: es verificar POR EFECTO (tail -1 remoto == lo que mandé, no el exit code
# del pipe, que miente en los dos sentidos) y, si no coincide, fallar RUIDOSO al final del script
# (abajo, `_sello_ok`) sin abortar el resto del deploy ya aplicado.
echo "==> [1.bis] sello de procedencia -> ${REMOTE}/DEPLOY-MANIFEST.json (NDJSON append-only)"
# SHA_BUILD (el que REALMENTE se despliega) se computa ACÁ, antes del sello -- antes vivía más abajo,
# junto al staging dir, y el manifiesto nunca lo veía. MANIFBYPASS (hallazgo de auditoría, 2026-10-07):
# con UC_DEPLOY_FUERA_DE_MAIN=1 (guard-deploy.sh:22-23) HEAD puede ser ≠ origin/main, y el único campo
# que el manifiesto registraba (`origin_main_sha`) seguía afirmando que se desplegó el tip de main --
# justo la forma del incidente `1c92e25` (/healthz reportó 1c92e25 con 55b3f219 desplegado).
SHA_BUILD="$(git -C "$LOCAL" rev-parse HEAD)"
_sha="$(git -C "$LOCAL" rev-parse origin/main 2>/dev/null || echo indeterminado)"
_sucios="$(git -C "$LOCAL" status --porcelain -- apps/copiloto-web packages/core deploy/worker deploy/copiloto 2>/dev/null | wc -l | tr -d ' ')"
if [ -n "${UC_SKIP_DRIFT_CHECK:-}" ]; then _gate="SALTEADO (UC_SKIP_DRIFT_CHECK)"; else _gate="aplicado"; fi
# MANIFBYPASS: el segundo escape, el que faltaba. UC_DEPLOY_FUERA_DE_MAIN saltea HEAD==origin/main Y
# árbol limpio (guard-deploy.sh) -- hasta ahora sólo dejaba un `⚠️` en stderr efímero, cero registro.
# El candado mkdir de guard-deploy.sh NUNCA se saltea con esta variable; eso no cambia acá.
if [ -n "${UC_DEPLOY_FUERA_DE_MAIN:-}" ]; then _fuera_de_main="SI (UC_DEPLOY_FUERA_DE_MAIN) -- HEAD pudo no ser origin/main"; else _fuera_de_main="NO"; fi
_nonce="$(date +%s%N)-$$"
# smoke_beta: el smoke de la beta NO lo corre el deploy (muta prod). Nace PENDIENTE; sólo
# scripts/run-smoke-prod.sh agrega, en verde, una línea de evento `smoke_beta` OK (append-only: el
# estado es la última línea de ese sha). Un deploy sin smoke se lee como PENDIENTE, no como verificado.
# `sha_desplegado` = SHA_BUILD (HEAD real) -- distinto de `origin_main_sha` precisamente cuando
# `fuera_de_main` != "NO"; con el guard puesto, los dos coinciden POR EL GUARD, no por construcción.
_linea="$(printf '{"desplegado_en":"%s","origin_main_sha":"%s","sha_desplegado":"%s","fuera_de_main":"%s","gate_de_drift":"%s","paths_anclados_a_origin_main":["apps/copiloto","motor"],"paths_NO_verificados":["apps/copiloto-web","packages/core","deploy/worker","deploy/copiloto"],"archivos_sucios_en_paths_no_verificados":%s,"smoke_beta":"PENDIENTE %s","nonce":"%s"}' \
  "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "${_sha}" "${SHA_BUILD}" "${_fuera_de_main}" "${_gate}" "${_sucios:-null}" "${_sha}" "${_nonce}")"
_sello_ok=0
if printf '%s\n' "$_linea" | ssh "$HOST" "cat >> '$REMOTE/DEPLOY-MANIFEST.json'"; then
  _verif="$(ssh "$HOST" "tail -1 '$REMOTE/DEPLOY-MANIFEST.json'" 2>/dev/null || true)"
  if [ "$_verif" = "$_linea" ]; then
    _sello_ok=1
  fi
fi
if [ "$_sello_ok" != "1" ]; then
  echo "    🔴 SELLO DE PROCEDENCIA NO CONFIRMADO (nonce ${_nonce}) -- el deploy sigue, pero el manifiesto" >&2
  echo "       del VPS puede haber quedado SIN la entrada de esta corrida. El script va a fallar" >&2
  echo "       (exit≠0) al final para que esto no quede mudo, aunque el resto del deploy ya se aplicó." >&2
fi

# REDEPLOYMISMOSHA: el build va a un directorio de staging ÚNICO por corrida, nunca a `dist-<SHA>`.
# Antes `rm -rf "dist-$SHA"` + `--emptyOutDir` sobre el nombre que el symlink `dist` ya sirve: re-correr
# el deploy desde el SHA publicado dejaba prod sin shell durante todo el build (y roto si el build fallaba).
# Un nombre con RUN_ID nunca existe antes, así que el `rm -rf` sobre el publicado desaparece.
# SHA_BUILD ya se computó arriba (MANIFBYPASS, junto al sello de procedencia) -- se reusa tal cual.
STG="dist-${SHA_BUILD}-$(date +%s)$$"
echo "==> [frontend] build PWA en el VPS (fetch-fonts + npm install + vite build, VITE_AUTH_URL=${AUTH_URL:-<vacío→sin botón Google>}) -> staging $STG, promovido en [5.5/7]"
ssh "$HOST" bash -s -- "$REMOTE" "${AUTH_URL:-__UC_VACIO__}" "$SHA_BUILD" "$STG" <<'REMOTE_WEB'
set -euo pipefail
[ "$#" -eq 4 ] || { echo "ABORT [REMOTE_WEB]: llegaron $# de 4 argumentos. ARGVSSHVACIO: ssh NO preserva campos VACIOS en el argv -- un argumento vacio desaparece y corre los indices de todos los posteriores (medido 2026-10-14). Pasa un sentinel, no una cadena vacia." >&2; exit 1; }
REMOTE="$1"; AUTH_URL="$2"; SHA="$3"; STG="$4"
if [ "$AUTH_URL" = __UC_VACIO__ ]; then AUTH_URL=""; fi  # ARGVSSHVACIO: el sentinel evita el campo vacio en el argv de ssh
cd "$REMOTE/apps/copiloto-web"
# fuentes self-hosted reales (idempotente por tamaño -> reemplaza placeholders <2KB por los woff2 reales)
bash "$REMOTE/deploy/copiloto/fetch-fonts.sh"
npm install --no-audit --no-fund --loglevel=error
# Vite hornea las VITE_* del entorno al bundle -- sin esto, VITE_AUTH_URL queda sin definir y
# `oauth.ts::googleAuthUrl()` devuelve null (botón "Entrar con Google" oculto). CTA4: este deploy
# tiene su PROPIO paso de build, separado de sync-web.sh -- pasar AUTH_URL acá también, no alcanza
# con que sync-web.sh lo haga bien.
# VITE_BUILD_SHA: sin esto el shell sale con data-build-sha="unknown" (hallazgo FE2, 2026-10-06).
# BUILD a STAGING ($STG, único por corrida), NO al dist servido. El publish (symlink `dist`) va DESPUÉS del restart
# OK de [5/7]: un abort entre medio deja prod con el shell viejo, coherente con el API viejo.
# Decisión PIPELINEORDEN (planificación, 2026-10-06). `npm run build` = `tsc -b && vite build`; se
# llaman por separado porque `--outDir` no debe llegar a tsc.
export VITE_AUTH_URL="$AUTH_URL" VITE_BUILD_SHA="$SHA"
npx tsc -b
npx vite build --outDir "$STG" --emptyOutDir
test -f "$STG/index.html"
# control positivo: el shell DEBE declarar el SHA desplegado; si no, el deploy es ROJO.
grep -q "data-build-sha=\"$SHA\"" "$STG/index.html" || { echo "ABORT [frontend]: $STG/index.html no declara data-build-sha=$SHA"; exit 1; }
echo "frontend build OK en staging -> $REMOTE/apps/copiloto-web/$STG, shell declara $SHA (aún NO publicado)"
REMOTE_WEB
# canario de PIPELINEORDEN: UC_CANARIO_ABORT_TRAS_BUILD=1 aborta acá (build hecho, restart NO hecho,
# publish NO hecho). Prod debe quedar con el SHA VIEJO en /healthz y en data-build-sha.
if [ -n "${UC_CANARIO_ABORT_TRAS_BUILD:-}" ]; then echo "CANARIO: abort inyectado tras el build (exit 9)"; exit 9; fi

echo "==> [2/7] auth: repoint a la GoTrue DEDICADA — SOLO si el cutover ya se completó (marker); self-healing"
# Gate de seguridad (review A2): repointear apenas existe copiloto-gotrue.env puede apuntar el copiloto
# a una GoTrue VACÍA (deploy-gotrue.sh corrido pero migrate-and-cutover.sh no, o un DR fresco) → caída
# total de auth por un deploy que no pretendía tocar auth. El repoint procede SOLO si migrate-and-cutover.sh
# dejó el marker `.gotrue-cutover-done`; si falta, se SALTEA (aviso) y el deploy continúa (auth intacta).
# El repoint en sí lo hace repoint-env.sh (FUENTE ÚNICA, compartida con migrate-and-cutover.sh → sin drift).
ssh "$HOST" bash -s -- "$ENVDIR" "$REMOTE" <<'REMOTE_AUTH'
set -euo pipefail
[ "$#" -eq 2 ] || { echo "ABORT [REMOTE_AUTH]: llegaron $# de 2 argumentos. ARGVSSHVACIO: ssh NO preserva campos VACIOS en el argv -- un argumento vacio desaparece y corre los indices de todos los posteriores (medido 2026-10-14). Pasa un sentinel, no una cadena vacia." >&2; exit 1; }
ENVDIR="$1"; REMOTE="$2"
if [ ! -f "$ENVDIR/.gotrue-cutover-done" ]; then
  echo "AVISO [2/7]: falta $ENVDIR/.gotrue-cutover-done -> cutover a GoTrue dedicada NO completado; NO se repointea auth."
  echo "  Completá el cutover con deploy/copiloto/gotrue/migrate-and-cutover.sh. El resto del deploy continúa."
else
  UC_ENV_DIR="$ENVDIR" bash "$REMOTE/deploy/copiloto/gotrue/repoint-env.sh"
fi
REMOTE_AUTH

echo "==> [3/7] dependencias: instalar las versiones exactas de requirements.txt y comprobarlas"
ssh "$HOST" "bash '$REMOTE/deploy/copiloto/dependencias.sh' aplicar '$VENV' '$REMOTE/requirements.txt'"

echo "==> [3.5/7] GROQ_API_KEY server-side (clinic-agent.env -> copiloto.env), idempotente, sin imprimir el valor"
# La voz de /chat/audio (voz-backend) reusa la MISMA key que ya usa el agente de agenda (clinic-
# management) para su STT -- vive server-side en ${ENVDIR}/clinic-agent.env (nunca en este repo ni
# en el chat). Copiarla a copiloto.env es la fuente de verdad de ESTE servicio -- si mañana rota,
# rotar en clinic-agent.env y re-correr este deploy la propaga, sin duplicar el secreto a mano.
ssh "$HOST" bash -s -- "$ENVDIR" <<'REMOTE_GROQ'
set -euo pipefail
[ "$#" -eq 1 ] || { echo "ABORT [REMOTE_GROQ]: llegaron $# de 1 argumentos. ARGVSSHVACIO: ssh NO preserva campos VACIOS en el argv -- un argumento vacio desaparece y corre los indices de todos los posteriores (medido 2026-10-14). Pasa un sentinel, no una cadena vacia." >&2; exit 1; }
ENVDIR="$1"
SRC="$ENVDIR/clinic-agent.env"
DST="$ENVDIR/copiloto.env"
[ -f "$DST" ] || { echo "FALTA $DST" >&2; exit 1; }
if [ ! -f "$SRC" ]; then
  echo "AVISO: no existe $SRC -- /chat/audio quedará SIN configurar (503 'voz no configurada'), el resto del front-door sigue OK" >&2
else
  SECRET="$(grep '^GROQ_API_KEY=' "$SRC" | head -1 | cut -d= -f2-)"
  if [ -z "$SECRET" ]; then
    echo "AVISO: $SRC no tiene GROQ_API_KEY -- /chat/audio quedará SIN configurar (503), el resto del front-door sigue OK" >&2
  else
    if grep -q '^GROQ_API_KEY=' "$DST"; then
      sed -i "s|^GROQ_API_KEY=.*|GROQ_API_KEY=${SECRET}|" "$DST"
    else
      printf 'GROQ_API_KEY=%s\n' "$SECRET" >> "$DST"
    fi
    unset SECRET
    chmod 600 "$DST"
    echo "GROQ_API_KEY: OK (presente en $DST, valor NO impreso)"
  fi
fi
REMOTE_GROQ

echo "==> [3.6/7] alta por invitación (C4.1): COPILOTO_INVITE_TOKEN + COPILOTO_SIGNUP_ALLOWLIST, idempotente"
# El gate de alta de `web.py` es FAIL-CLOSED: sin estas dos variables NADIE se registra (ni por
# `/auth/signup` ni por first-login de Google). Eso es deliberado —un gate que "no aplica si falta la
# env" falla abierto y nadie se entera—, pero significa que el deploy TIENE que provisionarlas o el
# alta queda rota. Por eso va acá y no en un runbook manual.
#
# ⚠️ Ninguno de los dos valores se pisa si ya existe. Re-correr el deploy NO rota el token (invalidaría
# las invitaciones ya repartidas y tumbaría el smoke) ni borra emails que el operador agregó a mano.
# Agregar un tester es editar la variable en el VPS; este paso sólo garantiza que EXISTA.
#
# El alta de los tenants YA provisionados no depende de esto: el web llama `ensure-tenant` en cada
# callback pero se traga el 403, y mobile sólo lo llama cuando `/me` da 403 (o sea, first-login real).
# Verificado en SessionProvider.tsx de ambos clientes antes de encender el gate.
ssh "$HOST" bash -s -- "$ENVDIR" <<'REMOTE_INVITE'
set -euo pipefail
[ "$#" -eq 1 ] || { echo "ABORT [REMOTE_INVITE]: llegaron $# de 1 argumentos. ARGVSSHVACIO: ssh NO preserva campos VACIOS en el argv -- un argumento vacio desaparece y corre los indices de todos los posteriores (medido 2026-10-14). Pasa un sentinel, no una cadena vacia." >&2; exit 1; }
ENVDIR="$1"
DST="$ENVDIR/copiloto.env"
[ -f "$DST" ] || { echo "FALTA $DST" >&2; exit 1; }

# Token: se genera una sola vez, server-side, y NUNCA se imprime. Para repartirlo:
#   ssh <host> "grep '^COPILOTO_INVITE_TOKEN=' /etc/unreal-copilot/copiloto.env"
if grep -q '^COPILOTO_INVITE_TOKEN=.\+$' "$DST"; then
  echo "COPILOTO_INVITE_TOKEN: ya existe (NO se rota, valor NO impreso)"
else
  TOKEN="$(openssl rand -hex 32)"
  if grep -q '^COPILOTO_INVITE_TOKEN=' "$DST"; then
    sed -i "s|^COPILOTO_INVITE_TOKEN=.*|COPILOTO_INVITE_TOKEN=${TOKEN}|" "$DST"
  else
    printf 'COPILOTO_INVITE_TOKEN=%s\n' "$TOKEN" >> "$DST"
  fi
  unset TOKEN
  echo "COPILOTO_INVITE_TOKEN: GENERADO (valor NO impreso; leerlo con grep en el VPS para repartirlo)"
fi

# Allow-list: se siembra SOLO con el usuario canónico de prueba. Sembrarla con más sería adivinar a
# quién invitó el operador; dejarla vacía sería fail-closed total y rompería el smoke E2E, que es el
# control positivo de este mismo fix.
if grep -q '^COPILOTO_SIGNUP_ALLOWLIST=' "$DST"; then
  N="$(grep '^COPILOTO_SIGNUP_ALLOWLIST=' "$DST" | head -1 | cut -d= -f2- | tr ',' '\n' | grep -c '[^[:space:]]' || true)"
  echo "COPILOTO_SIGNUP_ALLOWLIST: ya existe con $N email(s) habilitado(s) — no se toca"
else
  printf 'COPILOTO_SIGNUP_ALLOWLIST=%s\n' 'e2e-device@copiloto.test' >> "$DST"
  echo "COPILOTO_SIGNUP_ALLOWLIST: SEMBRADA con el usuario canónico de prueba ÚNICAMENTE."
  echo "  ⚠️ Ningún tester nuevo de Google va a poder darse de alta hasta que lo agregues:"
  echo "     ssh <host> \"sed -i 's|^COPILOTO_SIGNUP_ALLOWLIST=.*|&,tester@gmail.com|' $DST\" && systemctl restart uc-copiloto-web"
fi
chmod 600 "$DST"
REMOTE_INVITE

echo "==> [3.7/7] COPILOTO_PUBLIC_URL (adónde vuelve la conexión de MercadoPago), a partir de UC_PUBLIC_HOST"
# Sin ella `/mp/connect` contesta 503: la dirección no se arma con la cabecera `Host` del pedido.
ssh "$HOST" bash -s -- "$ENVDIR" "$PUBLIC_HOST" <<'REMOTE_PUBLIC_URL'
set -euo pipefail
[ "$#" -eq 2 ] || { echo "ABORT [REMOTE_PUBLIC_URL]: llegaron $# de 2 argumentos" >&2; exit 1; }
DST="$1/copiloto.env"
[ -f "$DST" ] || { echo "FALTA $DST" >&2; exit 1; }
if grep -q '^COPILOTO_PUBLIC_URL=' "$DST"; then
  sed -i "s|^COPILOTO_PUBLIC_URL=.*|COPILOTO_PUBLIC_URL=https://$2|" "$DST"
else
  printf 'COPILOTO_PUBLIC_URL=https://%s\n' "$2" >> "$DST"
fi
REMOTE_PUBLIC_URL

echo "==> [4/7] provision.py (idempotente: CREATE ... IF NOT EXISTS / DROP+CREATE policy / GRANT repetible)"
# ⚠️ `UC_RLS_FORCE=1` va acá y no es opcional (2026-07-31). Sin él, `provision.py` crea las tablas con
# RLS pero SIN `FORCE`, y la app se conecta con el rol DUEÑO — que Postgres exime de sus propias
# policies salvo FORCE. O sea: **toda tabla nueva nacería desprotegida**, en silencio, y el catálogo
# diría `rowsecurity=t` igual. Lo cazamos con `copiloto_traumas`, la primera tabla creada después de
# encender el RLS: llegó a producción con `FORCE=False` porque este paso no pasaba el flag.
#
# El flag existió sólo para el ORDEN del despliegue —activar FORCE antes de que el código que declara
# el tenant estuviera corriendo dejaría a la app viendo 0 filas—, y ese paso YA se hizo: el 2026-07-31
# se verificó por efecto que la GUC llega (canary HTTP) y se encendió sobre las 18 tablas. Desde
# entonces, desplegar sin el flag es un downgrade silencioso para cualquier tabla nueva.
ssh "$HOST" bash -s -- "$REMOTE" "$ENVDIR" "$VENV" <<'REMOTE_PROVISION'
set -euo pipefail
[ "$#" -eq 3 ] || { echo "ABORT [REMOTE_PROVISION]: llegaron $# de 3 argumentos. ARGVSSHVACIO: ssh NO preserva campos VACIOS en el argv -- un argumento vacio desaparece y corre los indices de todos los posteriores (medido 2026-10-14). Pasa un sentinel, no una cadena vacia." >&2; exit 1; }
REMOTE="$1"; ENVDIR="$2"; VENV="$3"
set -a
. "$ENVDIR/fusion-pg.env"
set +a
cd "$REMOTE/apps/copiloto"
UC_RLS_FORCE="${UC_RLS_FORCE:-1}" "$VENV/bin/python" provision.py
REMOTE_PROVISION

echo "==> [4.5/7] ensure_mi_dia_schedules.py (idempotente: ScheduleAlreadyRunningError -> ya existía, no duplica)"
ssh "$HOST" bash -s -- "$REMOTE" "$ENVDIR" "$VENV" <<'REMOTE_MI_DIA_SCHEDULES'
set -euo pipefail
[ "$#" -eq 3 ] || { echo "ABORT [REMOTE_MI_DIA_SCHEDULES]: llegaron $# de 3 argumentos. ARGVSSHVACIO: ssh NO preserva campos VACIOS en el argv -- un argumento vacio desaparece y corre los indices de todos los posteriores (medido 2026-10-14). Pasa un sentinel, no una cadena vacia." >&2; exit 1; }
REMOTE="$1"; ENVDIR="$2"; VENV="$3"
set -a
. "$ENVDIR/fusion-pg.env"
. "$ENVDIR/copiloto.env"
set +a
cd "$REMOTE/deploy/worker"
PYTHONPATH="$REMOTE/apps/copiloto" "$VENV/bin/python" ensure_mi_dia_schedules.py
REMOTE_MI_DIA_SCHEDULES

echo "==> [4.6/7] ensure_autosanacion_schedules.py (Fase 3 — nace PAUSADO si el kill switch está activo)"
# Fail-open a propósito: un problema creando el Schedule del ciclo de auto-reparación NO puede
# abortar el deploy del copiloto. La feature es opcional y el resto de la app no depende de ella;
# tumbar un deploy entero por esto sería el mismo error de proporción que el worker que no arranca
# porque falta una API key opcional.
ssh "$HOST" bash -s -- "$REMOTE" "$ENVDIR" "$VENV" <<'REMOTE_AUTOSANACION_SCHEDULES' || \
  echo "    (aviso: no se pudo asegurar el Schedule de autosanación; el deploy sigue)" >&2
set -euo pipefail
[ "$#" -eq 3 ] || { echo "ABORT [REMOTE_AUTOSANACION_SCHEDULES]: llegaron $# de 3 argumentos. ARGVSSHVACIO: ssh NO preserva campos VACIOS en el argv -- un argumento vacio desaparece y corre los indices de todos los posteriores (medido 2026-10-14). Pasa un sentinel, no una cadena vacia." >&2; exit 1; }
REMOTE="$1"; ENVDIR="$2"; VENV="$3"
set -a
. "$ENVDIR/fusion-pg.env"
. "$ENVDIR/copiloto.env"
set +a
# El ciclo de autosanación es UNO para toda la app (2026-08-01) y corre con un rol propio
# (`copiloto_autosanacion`, BYPASSRLS) que ve la DLQ de todos los tenants. Ese rol se provisiona UNA
# vez con `deploy/copiloto/provision-rol-autosanacion.sh` —necesita el superusuario de la base, que
# el deploy no tiene ni debería tener— así que acá sólo se VERIFICA que esté. Sin el DSN el worker
# arranca igual y deja el ciclo apagado: avisar en el deploy es lo que evita que ese apagado pase
# desapercibido durante semanas.
if [ -z "${COPILOTO_AUTOSANACION_DSN:-}" ]; then
  echo "    ⚠️  falta COPILOTO_AUTOSANACION_DSN: el ciclo de autosanación queda APAGADO." >&2
  echo "        Corré deploy/copiloto/provision-rol-autosanacion.sh (una sola vez)." >&2
fi
cd "$REMOTE/deploy/worker"
# `apps/copiloto` en el path para que el script pueda leer el tope diario y avisar si los disparos
# del Schedule no alcanzan a agotarlo (es la incoherencia que vivió meses sin que nadie la notara:
# tope 5, un solo disparo). Sin este path el control nace mudo — imprimiría "OMITIDO" en cada
# deploy, que es la peor forma de un control: la que nunca protesta. `autosanacion_gates` sólo
# importa `os` y `dataclasses`, así que no arrastra nada al proceso del deploy.
PYTHONPATH="$REMOTE/apps/copiloto" "$VENV/bin/python" ensure_autosanacion_schedules.py
REMOTE_AUTOSANACION_SCHEDULES

echo "==> [4.9/7] gate de import: los entrypoints DEBEN importar antes de reiniciar nada"
# Por qué existe (incidente 2026-07-21, 15 x `ImportError: cannot import name 'make_consultar_anulacion'
# from 'web'` en producción): el paso [6/7] valida el Caddyfile ANTES de aplicarlo y aborta sin tocar
# nada, pero el paso [5/7] hacía `systemctl restart` SIN validar que el código nuevo siquiera importe.
# La asimetría era el bug: el smoke [7/7] detecta el servicio roto, pero DESPUÉS de haberlo reiniciado
# con código que no carga -> Restart=always lo deja en loop y el copiloto queda caído.
# Este gate corre con el MISMO cwd, PYTHONPATH, venv y EnvironmentFile que los units, así que un verde
# acá significa lo mismo que arrancar. Si falla: aborta por `set -e` con los servicios VIEJOS intactos.
# Importar es seguro: `serve.py:289` y `worker_b.py:301` tienen guard `if __name__ == "__main__"`, así
# que nada arranca al importarlos (verificado antes de escribir esto, no asumido).
ssh "$HOST" bash -s -- "$REMOTE" "$ENVDIR" "$VENV" <<'REMOTE_IMPORT_GATE'
set -euo pipefail
[ "$#" -eq 3 ] || { echo "ABORT [REMOTE_IMPORT_GATE]: llegaron $# de 3 argumentos. ARGVSSHVACIO: ssh NO preserva campos VACIOS en el argv -- un argumento vacio desaparece y corre los indices de todos los posteriores (medido 2026-10-14). Pasa un sentinel, no una cadena vacia." >&2; exit 1; }
REMOTE="$1"; ENVDIR="$2"; VENV="$3"
cd "$REMOTE/apps/copiloto"
export PYTHONPATH="$REMOTE/motor:$REMOTE/deploy/worker"
# Mismos EnvironmentFile que los units; si alguno falta, el gate igual corre (un import que dependa de
# una env ausente fallaría también al arrancar -> es exactamente lo que queremos que salte acá).
set -a
for f in "$ENVDIR/copiloto.env" "$ENVDIR/fusion-pg.env" "$ENVDIR/fusion-supabase.env"; do
  [ -f "$f" ] && . "$f"
done
set +a
for m in serve worker_b worker_soporte; do
  if "$VENV/bin/python" -c "import $m" 2>/tmp/import-gate.err; then
    echo "import $m: OK"
  else
    echo "IMPORT GATE FALLO en '$m' -- abortando SIN reiniciar (los servicios viejos siguen arriba)" >&2
    cat /tmp/import-gate.err >&2
    exit 1
  fi
done
REMOTE_IMPORT_GATE

if uc_durabilidad_activa; then
  echo "==> [4.95/7] armando conversación + HITL ANTES del restart de [5/7] (BL-B1/E3, BLOQUEANTE; opt-out ruidoso con UC_SKIP_DURABILIDAD=1)"
  # Tiene que correr ACÁ, no antes: el turno 1 y el gate HITL quedan "en vuelo" justo antes del
  # restart real de [5/7], que es lo que la prueba necesita ejercitar (BL-B1/E3, spec §0 -- el
  # moat es que Temporal sobrevive un restart real del worker, no uno simulado).
  # Bloqueante (contrato POSTDEPLOY B): sin credencial o con --armar fallido, NO hay restart.
  # Exit 3 distingue este aborto de un fallo general del deploy.
  if ! ENV_E2E="$(uc_durabilidad_env_e2e "$LOCAL")"; then
    echo "ABORT [4.95/7]: falta .env.e2e (no está en el worktree ni en el checkout común; es gitignored)." >&2
    echo "   Sin credencial no hay prueba de durabilidad: el deploy NO reinicia servicios. Ver durabilidad-gate.sh." >&2
    exit 3
  fi
  export UC_ENV_E2E_PATH="$ENV_E2E"
  if ! python "$LOCAL/scripts/e2e_g6_durabilidad_worker_restart.py" --armar; then
    echo "ABORT [4.95/7]: --armar falló. Los servicios viejos siguen arriba: el deploy NO reinicia." >&2
    exit 3
  fi
else
  uc_durabilidad_aviso_opt_out
fi

echo "==> [5/7] instalar units systemd (idempotente: copy+daemon-reload+enable --now, no duplica)"
ssh "$HOST" bash -s -- "$REMOTE" "$WEB_UNIT" "$WORKER_UNIT" "$WORKER_SOPORTE_UNIT" "$(git -C "$LOCAL" rev-parse HEAD)" "$WEB_PORT" "${UC_CANARIO_FALLA_TRAS_RESTART:-__UC_VACIO__}" "$VENV" "$_nonce" <<'REMOTE_UNITS'
set -euo pipefail
[ "$#" -eq 9 ] || { echo "ABORT [REMOTE_UNITS]: llegaron $# de 9 argumentos. ARGVSSHVACIO: ssh NO preserva campos VACIOS en el argv -- un argumento vacio desaparece y corre los indices de todos los posteriores (medido 2026-10-14). Pasa un sentinel, no una cadena vacia." >&2; exit 1; }
REMOTE="$1"; WEB_UNIT="$2"; WORKER_UNIT="$3"; WORKER_SOPORTE_UNIT="$4"; SHA="$5"; PORT="$6"; CANARIO_FALLA="$7"; VENV="$8"; DEPLOY_NONCE="$9"
if [ "$CANARIO_FALLA" = __UC_VACIO__ ]; then CANARIO_FALLA=""; fi  # ARGVSSHVACIO: el sentinel evita el campo vacio en el argv de ssh
install -m 644 "$REMOTE/deploy/copiloto/$WEB_UNIT" "/etc/systemd/system/$WEB_UNIT"
install -m 644 "$REMOTE/deploy/copiloto/$WORKER_UNIT" "/etc/systemd/system/$WORKER_UNIT"
install -m 644 "$REMOTE/deploy/copiloto/$WORKER_SOPORTE_UNIT" "/etc/systemd/system/$WORKER_SOPORTE_UNIT"
systemctl daemon-reload
systemctl enable "$WEB_UNIT" "$WORKER_UNIT" "$WORKER_SOPORTE_UNIT"
# UC_BUILD_SHA lo escribe el deploy (antes era un valor fijado a mano en copiloto.env que envejecía sin
# síntoma: /healthz reportó 1c92e25 con 55b3f219 desplegado; auditoría 2026-10-06). Va ANTES del restart.
ENVF=/etc/unreal-copilot/copiloto.env
if grep -q '^UC_BUILD_SHA=' "$ENVF"; then sed -i "s/^UC_BUILD_SHA=.*/UC_BUILD_SHA=$SHA/" "$ENVF"; else echo "UC_BUILD_SHA=$SHA" >> "$ENVF"; fi
# restart (NO solo enable --now): en un REDEPLOY los servicios YA corren, y `enable --now` no reinicia
# un servicio activo -> el código nuevo NO se cargaría. `restart` arranca si está parado y reinicia si
# está activo -> un redeploy siempre carga el código sincronizado. (Breve downtime por reinicio; OK para deploy.)
systemctl restart "$WEB_UNIT" "$WORKER_UNIT" "$WORKER_SOPORTE_UNIT"
# control positivo: /healthz DEBE devolver el SHA recién desplegado; si no, el deploy es ROJO (no declarado).
# canario CANARIOPOSTRESTART: UC_CANARIO_FALLA_TRAS_RESTART=1 corrompe el SHA ESPERADO por el guard (no el
# healthz). El guard tiene que disparar de verdad: [5.5/7] no corre y el symlink dist no se mueve.
SHA_GUARDA="$SHA"
[ -n "$CANARIO_FALLA" ] && SHA_GUARDA="0000000000000000000000000000000000000000"
got=""
for _ in $(seq 1 15); do
  got=$(curl -sf "http://127.0.0.1:$PORT/healthz" 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin).get("sha",""))' 2>/dev/null || true)
  [ "$got" = "$SHA_GUARDA" ] && break
  sleep 2
done
[ "$got" = "$SHA_GUARDA" ] || { echo "ABORT [5/7]: /healthz sha='$got' != desplegado '$SHA_GUARDA' (UC_BUILD_SHA no llegó al proceso)"; exit 1; }
echo "--- /healthz sha == desplegado ($SHA) ---"
echo "--- systemctl is-active (post restart) ---"
systemctl is-active "$WEB_UNIT"
systemctl is-active "$WORKER_UNIT"
systemctl is-active "$WORKER_SOPORTE_UNIT"
# WORKERPOLLER: `is-active` prueba PROCESO, no SUSCRIPCIÓN. Un worker `active` que no pollea su task
# queue es el moat muerto con el deploy en ✅. Temporal sabe quién pollea: el check exige que el MainPID
# ACTUAL de cada unit figure entre los pollers de su cola (cola/target se leen del /proc del worker, no
# de una copia). Tiene que ABORTAR antes del publish de [5.5/7]; el plazo cubre el arranque del worker.
# CUATRO salidas, no dos (el motivo de cada decisión vive en worker_pollers_check.py):
#   0 ok            -> sigue
#   1 falta         -> ABORTA: Temporal contestó y el worker no está (el caso que esta fila existe para cazar)
#   2 sin_api       -> AVISA Y SIGUE: Temporal está arriba pero no contestó ESTA pregunta (API ausente, versión
#                      nueva, bug del instrumento). Abortar acá castigaría a un deploy sano por una falla del
#                      instrumento, con prod ya reiniciada y el shell sin publicar. Degrada al estado anterior
#                      a esta fila (sólo is-active) y lo dice en voz alta: NO VERIFICADO.
#   3 inalcanzable  -> ABORTA: sin Temporal el worker tampoco puede pollear; dejarlo pasar es dar verde
#                      justo en el caso de activación del guard.
#   cualquier otro  -> ABORTA (el intérprete no corrió, lo mataron): no es un «no pude preguntar» declarado.
echo "--- WORKERPOLLER: el MainPID de cada worker pollea su task queue ---"
rc_poller=0
"$VENV/bin/python" "$REMOTE/deploy/copiloto/worker_pollers_check.py" --timeout "${UC_POLLER_TIMEOUT:-60}" \
  "$WORKER_UNIT:AGENT_B_TASK_QUEUE:agent-emprendedor" \
  "$WORKER_SOPORTE_UNIT:SOPORTE_TASK_QUEUE:agent-soporte" || rc_poller=$?
estado_poller="verificado"
case "$rc_poller" in
  0) ;;
  2) estado_poller="NO_VERIFICADO"
     echo "WARN [5/7] WORKERPOLLER NO VERIFICADO: Temporal no contestó DescribeTaskQueue (rc=2). El deploy SIGUE; que los workers pollean NO está comprobado: sólo is-active. Si esto se repite, es el instrumento -- no el worker." >&2 ;;
  1) echo "ABORT [5/7]: un worker está active pero NO pollea su task queue (WORKERPOLLER, rc=1)"; exit 1 ;;
  3) echo "ABORT [5/7]: no pude preguntarle a Temporal (WORKERPOLLER, rc=3: inalcanzable). Sin Temporal el worker tampoco puede pollear."; exit 1 ;;
  *) echo "ABORT [5/7]: el check de pollers terminó con rc=$rc_poller (no es un resultado declarado)"; exit 1 ;;
esac
# RASTRO del check en el artefacto que SOBREVIVE al deploy (DEPLOY-MANIFEST.json, NDJSON append-only).
# Con rc=2 el deploy sigue y el aviso de stdout es efímero: sin esta línea, «verificó» y «no pudo
# verificar» son INDISTINGUIBLES dos horas después -- el modo de falla que esta fila existe para cerrar.
# Se registran las dos mitades (verificado / NO_VERIFICADO): la ausencia de línea queda reservada a «el
# deploy no corrió este código o abortó antes». `deploy_nonce` ata el evento a SU línea de [1.bis]
# (un redeploy del mismo SHA no puede confundirse con el anterior). Verificado POR EFECTO (tail -1 ==
# lo que mandé, no el exit del append) y, si no queda confirmado, ABORTA: un deploy que no verificó Y
# no puede dejar constancia de ello es justo el caso silencioso. Misma forma que el evento
# `smoke_beta` de scripts/run-smoke-prod.sh (claves `evento`/`sha`).
linea_poller="$(printf '{"evento":"workerpoller","sha":"%s","deploy_nonce":"%s","workerpoller":"%s","rc":%s,"registrado_en":"%s"}' \
  "$SHA" "$DEPLOY_NONCE" "$estado_poller" "$rc_poller" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')")"
printf '%s\n' "$linea_poller" >> "$REMOTE/DEPLOY-MANIFEST.json" || true
if [ "$(tail -n 1 "$REMOTE/DEPLOY-MANIFEST.json" 2>/dev/null || true)" != "$linea_poller" ]; then
  # Ojo con el síntoma: si el manifiesto no es escribible (disco lleno, permisos) este abort corta un deploy
  # SANO, después del restart y antes del publish de [5.5/7] => API nueva + shell viejo (la mezcla que
  # PIPELINEORDEN declara tolerable). Parece «el deploy se rompió»; la causa es el registro. Se nombra acá.
  echo "ABORT [5/7]: WORKERPOLLER ($estado_poller) no quedó confirmado en $REMOTE/DEPLOY-MANIFEST.json -- la causa NO es el worker ni el check: lo que falló es el REGISTRO (revisar disco/permisos del manifiesto). Un deploy sin rastro de si verificó no se acredita. Quedó API nueva + shell viejo (sin publicar): repetir el deploy tras arreglar el manifiesto."
  exit 1
fi
echo "--- WORKERPOLLER registrado en DEPLOY-MANIFEST.json: $estado_poller (rc=$rc_poller) ---"
REMOTE_UNITS

# [5.5/7] PUBLISH del shell: swap del symlink `dist` -> `dist-<SHA>`. Va SOLO después del restart OK de
# [5/7] (PIPELINEORDEN). `mv -T` sobre un symlink es un rename(2): el swap es atómico para el servidor.
echo "==> [5.5/7] publish del shell (dist -> dist-<SHA>, SOLO tras el restart OK de [5/7])"
ssh "$HOST" bash -s -- "$REMOTE" "$SHA_BUILD" "$STG" <<'REMOTE_PUBLISH'
set -euo pipefail
[ "$#" -eq 3 ] || { echo "ABORT [REMOTE_PUBLISH]: llegaron $# de 3 argumentos. ARGVSSHVACIO: ssh NO preserva campos VACIOS en el argv -- un argumento vacio desaparece y corre los indices de todos los posteriores (medido 2026-10-14). Pasa un sentinel, no una cadena vacia." >&2; exit 1; }
REMOTE="$1"; SHA="$2"; STG="$3"
cd "$REMOTE/apps/copiloto-web"
test -f "$STG/index.html"
# migración única: un `dist` que quedó como directorio real (deploys anteriores) se aparta para que el
# symlink pueda tomar su nombre. Idempotente: en el segundo deploy ya es symlink y no se toca.
if [ -d dist ] && [ ! -L dist ]; then mv dist "dist-legacy-$(date +%s)"; fi
ln -sfn "$STG" dist.tmp
mv -T dist.tmp dist
# control positivo: el shell SERVIDO (no el staging) DEBE declarar el SHA publicado.
grep -q "data-build-sha=\"$SHA\"" dist/index.html || { echo "ABORT [5.5/7]: el shell publicado no declara $SHA"; exit 1; }
# retención: conservar el publicado y el anterior; los demás builds se borran (no se acumulan en el VPS).
for d in $(ls -1td dist-[0-9a-f]*/ 2>/dev/null | tail -n +3); do rm -rf "$d"; done
echo "shell publicado: dist -> $STG (shell declara $SHA)"
REMOTE_PUBLISH

echo "==> [5.7/7] ensure_grafo_sync_schedules.py (BETA-G0 — idempotente, fail-open como autosanación)"
# Mismo criterio que el bloque de arriba: el sync incremental evento→grafo es una feature opcional
# (Inteligencia de Negocio), no el camino crítico del chat. Un problema creando estos Schedules no
# puede tumbar el deploy del copiloto.
ssh "$HOST" bash -s -- "$REMOTE" "$ENVDIR" "$VENV" <<'REMOTE_GRAFO_SYNC_SCHEDULES' || \
  echo "    (aviso: no se pudo asegurar el Schedule de sync del grafo; el deploy sigue)" >&2
set -euo pipefail
[ "$#" -eq 3 ] || { echo "ABORT [REMOTE_GRAFO_SYNC_SCHEDULES]: llegaron $# de 3 argumentos. ARGVSSHVACIO: ssh NO preserva campos VACIOS en el argv -- un argumento vacio desaparece y corre los indices de todos los posteriores (medido 2026-10-14). Pasa un sentinel, no una cadena vacia." >&2; exit 1; }
REMOTE="$1"; ENVDIR="$2"; VENV="$3"
set -a
. "$ENVDIR/fusion-pg.env"
. "$ENVDIR/copiloto.env"
set +a
cd "$REMOTE/deploy/worker"
PYTHONPATH="$REMOTE/apps/copiloto" "$VENV/bin/python" ensure_grafo_sync_schedules.py
REMOTE_GRAFO_SYNC_SCHEDULES

# CONVERGENTE (DEPLOYNOCONVERGE): caddy_converge.py REEMPLAZA cada bloque gestionado si difiere del
# deseado; antes `if host in content: no-op` dejaba cualquier directiva nueva fuera de prod.
# Fuente única compartida con caddy-sync.sh (no duplicar la lógica acá). Valida con `caddy validate`
# ANTES de tocar el archivo; si no valida, sale != 0 y `set -e` corta antes del reload.
echo "==> [6/7] Caddy: converger bloques ${COPILOTO_SUBDOMAIN}.*, ${PUBLIC_HOST} (4 handles /auth/v1) y rewrite en ${MP_SUBDOMAIN}.* (convergente; valida ANTES de reload)"
ssh "$HOST" python3 - "$BASE_DOMAIN" "$COPILOTO_SUBDOMAIN" "$MP_SUBDOMAIN" "$WEB_PORT" "$PUBLIC_HOST" "$GOTRUE_PORT" \
  < "$LOCAL/deploy/copiloto/caddy_converge.py"

# El reload es un paso separado y explícito para que el log muestre qué exit code correspondió a qué.
ssh "$HOST" systemctl reload caddy
echo "Caddy recargado."

echo "==> [7/7] Sanidad del proceso vivo (NO es el smoke de la beta)"
ssh "$HOST" bash -s -- "$WEB_UNIT" "$WORKER_UNIT" "$WORKER_SOPORTE_UNIT" "$WEB_PORT" "$BASE_DOMAIN" <<'REMOTE_SMOKE'
set -euo pipefail
[ "$#" -eq 5 ] || { echo "ABORT [REMOTE_SMOKE]: llegaron $# de 5 argumentos. ARGVSSHVACIO: ssh NO preserva campos VACIOS en el argv -- un argumento vacio desaparece y corre los indices de todos los posteriores (medido 2026-10-14). Pasa un sentinel, no una cadena vacia." >&2; exit 1; }
WEB_UNIT="$1"; WORKER_UNIT="$2"; WORKER_SOPORTE_UNIT="$3"; WEB_PORT="$4"; BASE_DOMAIN="$5"
echo "--- systemctl is-active ---"
systemctl is-active "$WEB_UNIT"
systemctl is-active "$WORKER_UNIT"
systemctl is-active "$WORKER_SOPORTE_UNIT"
echo "--- curl /healthz (127.0.0.1:$WEB_PORT) ---"
curl -sf "http://127.0.0.1:${WEB_PORT}/healthz"; echo
echo "--- curl / (SPA index servido mismo-origen por _mount_spa) ---"
curl -sf "http://127.0.0.1:${WEB_PORT}/" | head -c 200; echo
echo "--- caddy validate (post-reload sanity) ---"
caddy validate --config /etc/caddy/Caddyfile
echo "--- vhosts preexistentes (INFORMATIVO: no cuenta como check; hermes/temporal usan basic_auth -> 401 esperado) ---"
curl -s -o /dev/null -w 'root [informativo]: %{http_code}\n' "https://${BASE_DOMAIN}/" || true
curl -s -o /dev/null -w 'hermes [informativo]: %{http_code}\n' "https://hermes.${BASE_DOMAIN}/" || true
curl -s -o /dev/null -w 'temporal [informativo]: %{http_code}\n' "https://temporal.${BASE_DOMAIN}/" || true
REMOTE_SMOKE
# El conteo de checks NO se escribe a mano: decia "37" y la corrida real del 2026-10-08 dio 39 PASS.
# Un numero hardcodeado en un `echo` no tiene quien lo re-mida, asi que envejece callado; el script
# imprime su propio total al final.
echo "    Smoke de la beta (muta prod; imprime su propio total de checks) = scripts/run-smoke-prod.sh — NO corrido por este deploy."

if uc_durabilidad_activa; then
  echo "==> [8/8] verificando que la conversación y el gate HITL sobrevivieron el restart real"
  python "$LOCAL/scripts/e2e_g6_durabilidad_worker_restart.py" --verificar
else
  echo "⚠️⚠️ [8/8] durabilidad NO verificada (UC_SKIP_DURABILIDAD=1). El deploy no lo acredita."
fi

if [ "${_sello_ok:-0}" != "1" ]; then
  echo "🔴 DEPLOY COMPLETO, PERO EL SELLO DE PROCEDENCIA NO SE PUDO CONFIRMAR (ver [1.bis] arriba)."
  echo "   DEPLOY-MANIFEST.json en el VPS puede estar desactualizado -- auditoría/autosanación/grafo"
  echo "   leerían un sha viejo. Repetir el deploy, o escribir la línea a mano (ver [1.bis] para el"
  echo "   formato NDJSON), antes de confiar en ese archivo."
  exit 1
fi
echo "==> Deploy completo."
