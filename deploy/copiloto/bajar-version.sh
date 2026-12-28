#!/usr/bin/env bash
# bajar-version.sh — corre EN el servidor, desde un timer: si `origin/produccion` cambió, la instala con el
# deploy.sh de ESA versión, sin modificarlo (un `ssh` de reemplazo ejecuta acá lo que iba por la red).
#
# No corre desde el clon: es una copia instalada a mano desde la PC (y otra vez cada vez que cambie; si la
# copia difiere de la de la versión pedida, no instala):
#   d=/usr/local/lib/uc-bajar-version; install -d $d
#   install -m 755 deploy/copiloto/{bajar-version.sh,ssh-local.sh,gh-publico.sh} $d
#   install -m 644 deploy/copiloto/uc-copiloto-bajar.{service,timer} $d
#   install -m 644 $d/uc-copiloto-bajar.{service,timer} /etc/systemd/system/
#   git clone <url https del repo> /var/lib/uc-bajar-version/repo
#   el archivo .env.e2e va en /var/lib/uc-bajar-version/.env.e2e (modo 600)
#   systemctl daemon-reload && systemctl enable --now uc-copiloto-bajar.timer
# Antes de encender el timer, comprobar que systemd encuentra todo (su PATH no es el de una sesión ssh):
#   systemd-run --pipe --wait -p Environment=HOME=/root bash -c \
#     'command -v git jq curl flock node npm caddy openssl && python3 -c "import fontTools, brotli"'
#
# Cómo se pide una versión, con sus seis pruebas ya en verde: git push origin <sha de main>:refs/heads/produccion
# (con un PR no sirve: crea un commit que no está en main).
#
# Parámetros: UC_BAJAR_DIR (/var/lib/uc-bajar-version) · UC_BAJAR_CLON ($UC_BAJAR_DIR/repo) · los de deploy.sh.
# Si una condición pasajera da NO, espera hasta dos horas (UC_BAJAR_PLAZO_S) y después la da por vencida.
# El plazo corre desde que ve la versión: vencido, no instala aunque las condiciones se cumplan.
# Un sha que ya se empezó a instalar no se reintenta. Después de un fallo no instala nada más hasta que alguien
# mire y borre $UC_BAJAR_DIR/fallo.
# Estado, visible en https://<sitio>/publicacion.json: pedida, instalada (a esa hora; lo
# vigente está en /healthz), hora, resultado y motivo.
# Sale 0 salvo que el despliegue falle o no se pueda hablar con el origen.
set -euo pipefail

AQUI="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIR="${UC_BAJAR_DIR:-/var/lib/uc-bajar-version}"
CLON="${UC_BAJAR_CLON:-$DIR/repo}"
REMOTE="${UC_DEPLOY_PATH:-/opt/uc-repos/copiloto}"
VENV="${UC_VENV:-/opt/uc-copiloto-app-venv}"
WEB_PORT="${COPILOTO_WEB_PORT:-8099}"
PLAZO_S="${UC_BAJAR_PLAZO_S:-7200}"
# Lo que sólo se hace desde la PC.
SOLO_PC=(':(glob)**/*.sql' ':(glob)**/provision.py' ':(glob)**/provision_tables.py'
         ':(glob)**/uc_tables.json' ':(glob)deploy/copiloto/provision-*.sh')
# Lo que decide si una versión se puede instalar: la nueva no se juzga a sí misma.
JUECES=(deploy/copiloto/previas.sh deploy/copiloto/previas_remoto.py deploy/copiloto/durabilidad-gate.sh
        deploy/copiloto/dependencias.sh .github/workflows/tests.yml)
MECANISMO=(bajar-version.sh ssh-local.sh gh-publico.sh uc-copiloto-bajar.service uc-copiloto-bajar.timer)

mkdir -p "$DIR"
exec 9>"$DIR/candado"
flock -n 9 || exit 0

git -C "$CLON" fetch -q --prune origin
pedida="$(git -C "$CLON" rev-parse -q --verify 'refs/remotes/origin/produccion^{commit}')" || exit 0

# La copia visible va dentro de la web publicada; cada despliegue la cambia, así que se repone en cada vuelta.
publicar_estado() {
  local web="$REMOTE/apps/copiloto-web/dist"
  [ -f "$DIR/publicacion.json" ] && [ -d "$web" ] || return 0
  cmp -s "$DIR/publicacion.json" "$web/publicacion.json" || cp "$DIR/publicacion.json" "$web/publicacion.json"
}

version_viva() {
  curl -fsS --max-time 5 "http://127.0.0.1:$WEB_PORT/healthz" 2>/dev/null | jq -r '.sha // empty' 2>/dev/null || true
}

# anotar <instalada|rechazada|pendiente|instalando|fallo> [motivo]. Sólo shas y palabras fijas.
anotar() {
  local viva; viva="$(version_viva)"
  [[ "$viva" =~ ^[0-9a-f]{40}$ ]] || viva=""
  printf '{"pedida":"%s","instalada":"%s","hora":"%s","resultado":"%s","motivo":"%s"}\n' \
    "$pedida" "$viva" "$(date -u +%FT%TZ)" "$1" "${2:-}" > "$DIR/publicacion.tmp"
  mv "$DIR/publicacion.tmp" "$DIR/publicacion.json"
  publicar_estado
  echo "bajar-version: ${pedida:0:8} $1 ${2:-}"
}

# `terminar` deja el sha como intentado; `esperar` no, y se vuelve a mirar en la próxima vuelta, hasta el plazo.
terminar() { echo "$pedida" > "$DIR/intento"; anotar "$@"; exit 0; }
vencida() { [ $(( $(date +%s) - desde )) -gt "$PLAZO_S" ]; }
esperar() {
  if vencida; then terminar rechazada vencida; fi
  anotar pendiente "$1"; exit 0
}
# No se vuelve atrás solo: con una emisión a medias puede duplicar una factura, y `previas.sh volver` deja
# condiciones que sólo comprueba una persona.
fallar() { : > "$DIR/fallo"; anotar fallo hay_que_mirar; exit 1; }

# El plazo corre desde que se vio la versión, también mientras hay un fallo sin mirar.
sha="" desde=0
read -r sha desde 2>/dev/null < "$DIR/visto" || true
if [ "$sha" != "$pedida" ]; then
  desde="$(date +%s)"
  echo "$pedida $desde" > "$DIR/visto"
fi

# Con el candado tomado nadie está instalando: un `instalando` viejo es una corrida cortada.
if grep -q '"resultado":"instalando"' "$DIR/publicacion.json" 2>/dev/null; then
  jq -r .pedida "$DIR/publicacion.json" > "$DIR/intento"
  fallar
fi
publicar_estado
[ ! -f "$DIR/fallo" ] || exit 0
[ "$pedida" != "$(cat "$DIR/intento" 2>/dev/null)" ] || exit 0

viva="$(version_viva)"
[[ "$viva" =~ ^[0-9a-f]{40}$ ]] || esperar sin_version_instalada
# Lo último que anotó el manifiesto tiene que ser lo que corre: si no, hay una publicación abierta o a medias.
marca="$(grep -o '"sha_desplegado":"[^"]*"\|"evento":"publicacion_empezada"' "$REMOTE/DEPLOY-MANIFEST.json" | tail -1 || true)"
[ "$marca" = "\"sha_desplegado\":\"$viva\"" ] || esperar instalacion_a_medias
[ "$pedida" != "$viva" ] || terminar instalada

git -C "$CLON" merge-base --is-ancestor "$pedida" origin/main || terminar rechazada no_esta_en_main
git -C "$CLON" merge-base --is-ancestor "$viva" "$pedida" 2>/dev/null || terminar rechazada no_avanza_desde_la_instalada
for f in "${MECANISMO[@]}"; do
  git -C "$CLON" show "$pedida:deploy/copiloto/$f" 2>/dev/null | cmp -s - "$AQUI/$f" || terminar rechazada cambia_mecanismo
done
git -C "$CLON" diff --quiet "$viva" "$pedida" -- "${JUECES[@]}" || terminar rechazada cambia_mecanismo
git -C "$CLON" diff --quiet "$viva" "$pedida" -- "${SOLO_PC[@]}" || terminar rechazada cambia_base

git -C "$CLON" checkout -q --force --detach "$pedida"
git -C "$CLON" clean -qfd

BIN="$(mktemp -d)"
trap 'rm -rf "$BIN"' EXIT
ln -s "$AQUI/ssh-local.sh" "$BIN/ssh"
ln -s "$AQUI/gh-publico.sh" "$BIN/gh"
printf '#!/bin/sh\nexec "%s/bin/python" "$@"\n' "$VENV" > "$BIN/python"   # deploy.sh llama `python`
chmod +x "$BIN/python"
export PATH="$BIN:$PATH"
export UC_DEPLOY_HOST=este-servidor UC_DEPLOY_PATH="$REMOTE" UC_VENV="$VENV" COPILOTO_WEB_PORT="$WEB_PORT"
export UC_ENV_E2E_PATH="${UC_ENV_E2E_PATH:-$DIR/.env.e2e}"
# deploy.sh sólo copia la fuente si ya estaba en el servidor; se toma del clon.
export UC_PLUS_JAKARTA_SRC="$CLON/Prototipo frontend/odobi-ui/assets/fonts/PlusJakartaSans-Bold.ttf"

rc=0
salida="$(UC_PREVIAS_ANCESTRO_DE_MAIN=1 bash "$CLON/deploy/copiloto/previas.sh" publicar 2>&1)" || rc=$?
printf '%s\n' "$salida"
if [ "$rc" != 0 ]; then
  if [ "$rc" = 3 ] || grep -q '^\[NO SE PUDO\] pruebas ' <<<"$salida"; then esperar no_se_pudo_medir; fi
  if grep -q '^\[NO\] pruebas ' <<<"$salida"; then esperar pruebas_no_verdes; fi
  esperar previas_no
fi

if vencida; then terminar rechazada vencida; fi   # el sí también vence si las condiciones se cumplen tarde

# Se anota ANTES: si algo corta la corrida a la mitad, la vuelta siguiente lo ve y no la repite.
anotar instalando
echo "$pedida" > "$DIR/intento"
# sync-web.sh no se corre: deploy.sh ya arma y publica la web, y aquél la borra mientras la vuelve a armar.
# FUERA_DE_MAIN y SKIP_DRIFT: `pedida` es un commit de main que puede no ser la punta (comprobado arriba); el
# manifiesto lo deja escrito.
UC_DEPLOY_FUERA_DE_MAIN=1 UC_SKIP_DRIFT_CHECK=1 bash "$CLON/deploy/copiloto/deploy.sh" || fallar
[ "$(version_viva)" = "$pedida" ] || fallar
anotar instalada
