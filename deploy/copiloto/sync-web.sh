#!/usr/bin/env bash
# deploy/copiloto/sync-web.sh — sync + build del cliente PWA (Task 5, plan
# 2026-07-03-copiloto-cliente-web.md). Corre DESDE la PC del operador (mismo patrón que
# deploy/copiloto/deploy.sh): sincroniza SOLO `apps/copiloto-web` al VPS y ahí baja fuentes +
# instala deps + builda. NO instala systemd/Caddy (eso es Task 8 -- servir el `dist/` resultante
# es un paso posterior, separado); este script se limita a dejar un `dist/` fresco en el VPS.
#
# IDEMPOTENTE: rm -rf del subárbol propio (`apps/copiloto-web`, NO todo `apps/`) + re-extract,
# corrible N veces sin acumular stale files. `npm install` (no `npm ci`) porque no asumimos un
# lockfile pre-generado -- ver constraint del Task 5.
#
# NOTA -- la colisión con deploy.sh que este comentario describía YA NO EXISTE. Decía que deploy.sh
#   hacía `rm -rf '$REMOTE'/apps` y por eso correrlo DESPUÉS de este script borraba la PWA. Medido el
#   2026-07-22 corriendo justo ese orden "peligroso" (sync-web.sh y después deploy.sh): el `dist/` y
#   el `sw.js` servido quedaron intactos. deploy.sh hoy borra `'$REMOTE'/apps/copiloto` --no `apps`
#   entero-- y de `apps/copiloto-web` preserva explícitamente `node_modules` y `dist`. Los dos
#   órdenes son seguros.
#
#   Se CORRIGE en vez de borrarse porque un aviso vencido no es inofensivo: hace ordenar deploys
#   alrededor de un peligro que ya no existe y, cuando alguien descubre que era falso, el descuento
#   se lo llevan también los demás avisos del archivo. Un aviso caduca igual que una evidencia; la
#   diferencia es que nadie lo va a chequear salvo que algo se rompa.
#   Este script sincroniza también su propio fetch-fonts.sh (deploy/copiloto/fetch-fonts.sh) para
#   no depender de que deploy.sh haya corrido antes -- self-contained.
#
# Parametrizable (cero hardcoding -- mismo estilo/defaults que deploy.sh):
#   UC_DEPLOY_HOST   alias SSH del VPS destino        (default: unreal-copilot)
#   UC_DEPLOY_PATH   path estable del código en el VPS (default: /opt/uc-repos/copiloto)
#   UC_AUTH_URL      base pública de auth para el botón Google (VITE_AUTH_URL en el build).
#                    (default: https://copilotoemprendedor.duckdns.org — dominio propio; evita el bloqueo
#                    de *.sslip.io en resolvers de terceros. El OAuth de auth vive en el MISMO dominio
#                    del chat, no en un subdominio auth.*). Vacío ("") ⇒ botón Google OCULTO.
set -euo pipefail

LOCAL="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# BL-B7: sólo se despliega lo mergeado (HEAD==origin/main), con árbol limpio y candado único.
# shellcheck source=guard-deploy.sh
source "$(dirname "${BASH_SOURCE[0]}")/guard-deploy.sh"
guard_deploy "$LOCAL" "sync-web.sh" || exit 1
HOST="${UC_DEPLOY_HOST:-unreal-copilot}"
REMOTE="${UC_DEPLOY_PATH:-/opt/uc-repos/copiloto}"
AUTH_URL="${UC_AUTH_URL-https://copilotoemprendedor.duckdns.org}"   # default = dominio propio duckdns (no *.sslip.io, que redes de terceros bloquean). nota: `-` (no `:-`) para permitir UC_AUTH_URL="" explícito
# BUILDSHA (2026-09-28, contrato planificación): guard_deploy ya exigió HEAD==origin/main arriba,
# así que HEAD es un valor seguro y honesto de "qué se está sirviendo" -- mismo patrón que deploy.sh.
_build_sha="$(git -C "$LOCAL" rev-parse HEAD 2>/dev/null || echo indeterminado)"
WEB_SUBDIR="apps/copiloto-web"
CORE_SUBDIR="packages/core"   # ADR-010: copiloto-web depende de @copiloto/core vía file:../../packages/core -- sin sincronizarlo, npm install en el VPS no resuelve el import (gap detectado 2026-08-04, PR#237)
# ODOBI hito 6: fetch-fonts.sh convierte este .otf a .woff2 (default UC_NEUE_EINSTELLUNG_SRC), pero
# vive en docs/ -- que este script nunca sincronizaba. Gap detectado 2026-08-06 corriendo el DoD del
# hito 6: fetch-fonts.sh falló ruidoso (sin fallback silencioso, por diseño) en vez de degradar la
# tipografía sin avisar. Se sincroniza sólo el .otf puntual (no todo `docs/`, que no hace falta acá).
NEUE_EINSTELLUNG_OTF="docs/Imagen de marca/Neue_Einstellung/Hanken Design Co - Neue Einstellung Bold.otf"
# Mismo gap, mismo fix, para la fuente del rebrand Odobi v2 (2026-09-07, contrato FE1 §Tarea 2):
# fetch-fonts.sh convierte este .ttf (default UC_PLUS_JAKARTA_SRC) y vive en `Prototipo frontend/`,
# que este script tampoco sincronizaba -- se sincroniza sólo el .ttf puntual, no la carpeta entera
# (mockups/audit/exploraciones no hacen falta para el build).
PLUS_JAKARTA_TTF="Prototipo frontend/odobi-ui/assets/fonts/PlusJakartaSans-Bold.ttf"

# El .otf NO está versionado (asset externo, docs/ASSETS-EXTERNAL.md): un worktree de deploy limpio
# (`wt-deploy`, BL-B7) no lo tiene y `tar` fallaba con exit 2. Si falta local se omite del tar y se
# deja el que ya está en el VPS; `fetch-fonts.sh` (paso 2) falla fuerte si allá tampoco existe.
TAR_ASSETS=("$PLUS_JAKARTA_TTF")
if [ -f "$LOCAL/$NEUE_EINSTELLUNG_OTF" ]; then TAR_ASSETS+=("$NEUE_EINSTELLUNG_OTF")
else echo "    (aviso: $NEUE_EINSTELLUNG_OTF no está en el árbol local; se usa la copia del VPS)"; fi

# Vuelta atrás (E1.6): copia de lo que corre ANTES de borrar la web publicada (el paso [1/3] se lleva `dist`).
UC_CANDADO_TOMADO=1 bash "$LOCAL/deploy/copiloto/volver-atras.sh" guardar --motivo "antes de sync-web.sh"

echo "==> [1/3] sync ${WEB_SUBDIR} + ${CORE_SUBDIR} + fuentes NeueEinstellung/Plus Jakarta Sans + fetch-fonts.sh -> ${HOST}:${REMOTE} (clean, idempotente, sin node_modules/dist)"
tar -C "$LOCAL" \
  --exclude="${WEB_SUBDIR}/node_modules" \
  --exclude="${WEB_SUBDIR}/dist" \
  --exclude="${CORE_SUBDIR}/node_modules" \
  -czf - "$WEB_SUBDIR" "$CORE_SUBDIR" "${TAR_ASSETS[@]}" deploy/copiloto/fetch-fonts.sh \
  | ssh "$HOST" "mkdir -p '$REMOTE/apps' '$REMOTE/packages' '$REMOTE/docs/Imagen de marca/Neue_Einstellung' '$REMOTE/Prototipo frontend/odobi-ui/assets/fonts' '$REMOTE/deploy/copiloto' && rm -rf '$REMOTE/$WEB_SUBDIR' '$REMOTE/$CORE_SUBDIR' && tar -C '$REMOTE' -xzf -"

echo "==> [2/3] fuentes self-hosted (idempotente: fetch-fonts.sh no re-baja si ya está)"
ssh "$HOST" "bash '$REMOTE/deploy/copiloto/fetch-fonts.sh'"

echo "==> [3/3] npm install (NO ci -- sin lockfile pre-generado asumido) + build (VITE_AUTH_URL=${AUTH_URL:-<vacío→sin botón Google>})"
# ARGVSSHVACIO: `ssh` NO preserva campos VACÍOS en el argv -- un argumento vacío desaparece y corre los
# índices de todos los posteriores (medido 2026-10-14, mismo defecto que deploy.sh [REMOTE_WEB]).
# `UC_AUTH_URL=""` es un uso DOCUMENTADO (botón Google oculto): sin sentinel el remoto recibía 2 args y
# `BUILD_SHA` quedaba unbound (o, peor, AUTH_URL = el sha). Se pasa un sentinel, no una cadena vacía.
ssh "$HOST" bash -s -- "$REMOTE/$WEB_SUBDIR" "${AUTH_URL:-__UC_VACIO__}" "$_build_sha" <<'REMOTE_BUILD'
set -euo pipefail
[ "$#" -eq 3 ] || { echo "ABORT [REMOTE_BUILD]: llegaron $# de 3 argumentos. ARGVSSHVACIO: ssh NO preserva campos VACIOS en el argv -- un argumento vacio desaparece y corre los indices de todos los posteriores. Pasa un sentinel, no una cadena vacia." >&2; exit 1; }
WEB_DIR="$1"; AUTH_URL="$2"; BUILD_SHA="$3"
if [ "$AUTH_URL" = __UC_VACIO__ ]; then AUTH_URL=""; fi  # ARGVSSHVACIO: el sentinel evita el campo vacio en el argv de ssh
cd "$WEB_DIR"
npm install
# Vite hornea las VITE_* del entorno al bundle. VITE_AUTH_URL habilita el botón "Entrar con Google"
# (vacío ⇒ botón oculto). Cero hardcoding: sale del parámetro UC_AUTH_URL (default dominio propio duckdns).
# VITE_BUILD_SHA: mismo patrón, para data-build-sha en <html> (BUILDSHA, 2026-09-28) -- esta ruta de
# build es la SEGUNDA definición que el contrato exige cubrir, no sólo la de deploy.sh.
VITE_AUTH_URL="$AUTH_URL" VITE_BUILD_SHA="$BUILD_SHA" npm run build
echo "--- dist/ generado en: ---"
realpath "$WEB_DIR/dist"
REMOTE_BUILD

# SHA real en el shell (hallazgo de frontend2, 2026-10-06): si el build no recibe VITE_BUILD_SHA, el
# index.html sale con el placeholder `unknown` y el único control de versión del frontend se pierde en silencio.
echo "==> [verif] data-build-sha del index.html buildeado == $_build_sha"
ssh "$HOST" bash -s -- "$REMOTE/$WEB_SUBDIR/dist/index.html" "$_build_sha" < "$LOCAL/deploy/copiloto/verifica-build-sha.sh" \
  || { echo "ABORT: el shell no declara el SHA real del build (ver verifica-build-sha.sh)." >&2; exit 1; }

# BL-B7: el bundle servido tiene que ser el que se acaba de buildear. Compara el `assets/index-<hash>.js`
# que referencia el index.html del dist remoto con el que sirve la URL pública (el SW no interviene:
# es un GET sin service worker). Un desfasaje = deploy que no llegó (o pisado por otro): falla ruidoso.
if [ -n "$AUTH_URL" ]; then
  echo "==> [verif] hash del bundle servido vs. buildeado"
  _build="$(ssh "$HOST" "grep -o 'assets/index-[A-Za-z0-9_-]*\.js' '$REMOTE/$WEB_SUBDIR/dist/index.html' | head -1")"
  _vivo=""
  for _i in 1 2 3 4 5; do
    _vivo="$(curl -fsS --max-time 15 "${AUTH_URL%/}/?_=$(date +%s)" | grep -o 'assets/index-[A-Za-z0-9_-]*\.js' | head -1 || true)"
    [ -n "$_vivo" ] && [ "$_vivo" = "$_build" ] && break
    sleep 3
  done
  if [ -z "$_build" ] || [ "$_vivo" != "$_build" ]; then
    echo "ABORT: bundle servido (${_vivo:-<nada>}) ≠ bundle buildeado (${_build:-<nada>})." >&2
    exit 1
  fi
  echo "    ok: ${_build}"
fi

echo "==> sync-web.sh completo."
