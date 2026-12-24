#!/usr/bin/env bash
# Levanta el backend ENTERO con datos inventados y sin servicios externos.
#   bash scripts/entorno-prueba/entorno.sh subir | bajar | estado | mi-dia
# Uso, puertos, cuentas y qué es de mentira: scripts/entorno-prueba/README.md
set -euo pipefail
case "${1:-}" in
  subir|bajar|estado|mi-dia) ;;
  *) echo "uso: $0 subir|bajar|estado|mi-dia" >&2; exit 2 ;;
esac
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"; AQUI="$ROOT/scripts/entorno-prueba"
DIR="${UC_ENTORNO_DIR:-/tmp/uc-entorno-prueba}"; VENV="${UC_ENTORNO_VENV:-/tmp/uc-entorno-venv}"
MARCA="$DIR/casa/.entorno-prueba"; ESTADO="$DIR/estado"   # la marca vive en `casa`, que es lo único que queda al bajar
SUDO=""; [ "$(id -u)" = 0 ] || SUDO=sudo
T0=$(date +%s); paso() { echo "[$(( $(date +%s) - T0 ))s] $*"; }
morir() { echo "ABORTA: $1" >&2; exit "${2:-1}"; }
G="$ROOT/deploy/copiloto/gotrue"

# Un directorio que ya tiene cosas y no lo creó este script no se toca.
if [ -d "$DIR" ] && [ -n "$(ls -A "$DIR" 2>/dev/null || $SUDO ls -A "$DIR")" ] && ! [ -f "$MARCA" ] && ! $SUDO test -f "$MARCA"; then
  morir "$DIR no está vacío y no lo creó entorno.sh: no toco nada" 2
fi

puertos() {  # puertos <web> → define los cinco puertos y los nombres que dependen de ellos
  [[ "$1" =~ ^[0-9]+$ ]] || morir "UC_ENTORNO_WEB_PORT no es un número" 2
  P_WEB="$1"; P_AUTH=$((P_WEB+1)); P_MAIL=$((P_WEB+2)); P_PG=$((P_WEB+3)); P_TEMP=$((P_WEB+4))
  PROY=copiloto-entorno-prueba-$P_WEB; USUARIO=uc-entorno-$P_WEB
}
anotado() { [ -f "$ESTADO" ] && sed -n "s/^$1=//p" "$ESTADO" || true; }
docker_local() {
  local h; h="$(env -i PATH="$PATH" HOME="$HOME" docker context inspect --format '{{.Endpoints.docker.Host}}')"
  case "$h" in unix://*|npipe://*) ;; *) morir "el contexto de Docker no es local" ;; esac
}
dc() { env -i PATH="$PATH" HOME="$HOME" docker compose -p $PROY --env-file "$DIR/compose.env" --project-directory "$G" \
  -f "$G/docker-compose.gotrue.yml" -f "$G/docker-compose.test-override.yml" -f "$AQUI/compose.entorno.yml" "$@"; }
candar() {  # un solo subir/bajar por puerto; los procesos de fondo no heredan el candado
  exec 9>"/tmp/uc-entorno-$P_WEB.lock"
  flock -n 9 || morir "ya hay otro subir o bajar con el puerto $P_WEB"
}

es_nuestro() {  # es_nuestro <grupo> → algún proceso del grupo salió de esta carpeta o de este directorio
  local p
  for p in $(pgrep -g "$1" 2>/dev/null); do
    $SUDO cat "/proc/$p/cmdline" 2>/dev/null | tr '\0' '\n' | grep -qF -e "$AQUI/lanzar.py" -e "$DIR/casa/" && return 0
  done
  return 1
}

bajar() {
  local puerto; puerto="$(anotado puerto)"
  # Sin nada anotado no hay nada que bajar: no se toca ni el directorio ni Docker.
  [ -n "$puerto" ] || return 0
  puertos "$puerto"; docker_local
  local r g
  for r in web worker soporte temporal; do
    [ -f "$DIR/$r.pid" ] || continue
    g="$(cat "$DIR/$r.pid")"; es_nuestro "$g" || continue
    $SUDO kill -TERM -- "-$g" 2>/dev/null || true
    for _ in $(seq 50); do $SUDO kill -0 -- "-$g" 2>/dev/null || break; sleep 0.1; done
    $SUDO kill -KILL -- "-$g" 2>/dev/null || true
  done
  if [ -f "$DIR/compose.env" ]; then dc down -v --remove-orphans --timeout 2 >/dev/null 2>&1 || true; fi
  if id $USUARIO >/dev/null 2>&1; then
    local t
    for t in iptables ip6tables; do
      command -v $t >/dev/null || continue
      while $SUDO $t -w -D OUTPUT -m owner --uid-owner $USUARIO ! -o lo -j REJECT 2>/dev/null; do :; done
    done
    for _ in $(seq 50); do $SUDO userdel $USUARIO 2>/dev/null && break; sleep 0.1; done
  fi
  # `casa` guarda el programa de Temporal: se conserva para que el próximo arranque no lo baje.
  $SUDO chown -R "$(id -u):$(id -g)" "$DIR/casa"; $SUDO chgrp "$(id -g)" "$DIR"
  $SUDO find "$DIR" -mindepth 1 -maxdepth 1 ! -name casa -exec rm -rf {} +
}

correr() {  # correr <rol> [cortafuego] → con el entorno armado desde cero
  local pre=(); [ "${2:-$(anotado cortafuego)}" = 1 ] && pre=($SUDO setpriv --reuid $USUARIO --regid $USUARIO --clear-groups)
  local vars=(); mapfile -t vars < "$DIR/app.env"
  exec "${pre[@]}" env -i "${vars[@]}" "$VENV/bin/python" "$AQUI/lanzar.py" "$1" 9>&-
}
fondo() { ( set -m; correr "$1" >"$DIR/$1.log" 2>&1 & echo $! >"$DIR/$1.pid" ); }
esperar() {  # esperar <rol> <comando...>
  local r="$1"; shift
  for _ in $(seq 300); do
    "$@" >/dev/null 2>&1 && return 0
    $SUDO kill -0 "$(cat "$DIR/$r.pid")" 2>/dev/null || break
    sleep 0.2
  done
  echo "ABORTA: $r no arrancó" >&2; tail -25 "$DIR/$r.log" >&2; exit 1
}
es_este_entorno() { curl -fsS --noproxy '*' "http://127.0.0.1:$P_WEB/_prueba/id" | grep -qF "\"$1\""; }

venv_listo() {  # instala las dependencias una vez por versión de requirements.txt, aunque se corte a la mitad
  local sello; sello="$(sha256sum "$ROOT/requirements.txt" | cut -d' ' -f1)"
  ( flock 8
    [ "$(cat "$VENV/.listo" 2>/dev/null || true)" = "$sello" ] && exit 0
    [ -x "$VENV/bin/python" ] || python3.12 -m venv "$VENV"
    "$VENV/bin/pip" install -q -r "$ROOT/requirements.txt"
    echo "$sello" > "$VENV/.listo"; chmod -R a+rX "$VENV"; paso "dependencias"
  ) 8>"$VENV.lock"
}

subir() {
  [ ! -e /etc/unreal-copilot ] || morir "esto es el servidor real" 2
  local web="${UC_ENTORNO_WEB_PORT:-18099}" corta="${UC_ENTORNO_CORTAFUEGO:-0}"
  [ "${GITHUB_ACTIONS:-}" != true ] || corta=1   # en el CI el cortafuego no es opcional
  puertos "$web"; candar; docker_local
  venv_listo
  bajar; puertos "$web"
  local p
  for p in $P_WEB $P_AUTH $P_MAIL $P_PG $P_TEMP; do
    if (exec 3<>/dev/tcp/127.0.0.1/$p) 2>/dev/null; then morir "el puerto $p está ocupado"; fi
  done
  mkdir -p "$DIR/casa"; : > "$MARCA"
  printf 'puerto=%s\ncortafuego=%s\n' "$P_WEB" "$corta" > "$ESTADO"
  local pub="http://${UC_ENTORNO_HOST_PUBLICO:-127.0.0.1}:$P_WEB" id jwt pg srk
  id="$(openssl rand -hex 8)"; jwt="$(openssl rand -hex 32)"; pg="$(openssl rand -hex 16)"
  srk="$("$VENV/bin/python" -c 'import jwt,sys;print(jwt.encode({"role":"service_role","iss":"entorno-prueba"},sys.argv[1],"HS256"))' "$jwt")"
  ( umask 077; cat >"$DIR/compose.env" <<X
COMPOSE_PROJECT_NAME=$PROY
COPILOTO_AUTH_PORT=$P_AUTH
COPILOTO_SUPABASE_URL=http://127.0.0.1:$P_AUTH
COPILOTO_JWT_SECRET=$jwt
COPILOTO_JWT_ISSUER=https://entorno-prueba.invalid/auth/v1
GOTRUE_SITE_URL=https://entorno-prueba.invalid
GOTRUE_PG_PASSWORD=$pg
GOTRUE_SMTP_HOST=mailpit
GOTRUE_SMTP_PORT=1025
GOTRUE_SMTP_ADMIN_EMAIL=admin@entorno-prueba.invalid
UC_TESTGOTRUE_MAIL_PORT=$P_MAIL
UC_ENTORNO_PG_PORT=$P_PG
X
  cat >"$DIR/app.env" <<X
PATH=/usr/local/bin:/usr/bin:/bin
HOME=$DIR/casa
LANG=C.UTF-8
TZ=UTC
PYTHONUNBUFFERED=1
PYTHONDONTWRITEBYTECODE=1
UC_ENTORNO_ID=$id
UC_ENTORNO_DIR=$DIR
UC_ENTORNO_PUERTOS=$P_WEB,$P_AUTH,$P_PG,$P_TEMP
UC_ENTORNO_URL_PUBLICA=$pub
UC_ENTORNO_TEMPORAL_PORT=$P_TEMP
DATABASE_URL=postgresql://copiloto_app:copiloto@127.0.0.1:$P_PG/copiloto_test
COPILOTO_AUTOSANACION_DSN=postgresql://copiloto_autosanacion:copiloto@127.0.0.1:$P_PG/copiloto_test
COPILOTO_CONSOLA_DSN=postgresql://copiloto_consola:copiloto@127.0.0.1:$P_PG/copiloto_test
TEMPORAL_TARGET=127.0.0.1:$P_TEMP
TEMPORAL_NAMESPACE=entorno-prueba
COPILOTO_WEB_HOST=127.0.0.1
COPILOTO_WEB_PORT=$P_WEB
SUPABASE_URL=http://127.0.0.1:$P_AUTH
SUPABASE_JWT_SECRET=$jwt
SERVICE_ROLE_KEY=$srk
COPILOTO_JWT_ISSUER=https://entorno-prueba.invalid/auth/v1
COPILOTO_DEDICATED_GOTRUE=true
COPILOTO_FERNET_KEY=$("$VENV/bin/python" -c 'from cryptography.fernet import Fernet;print(Fernet.generate_key().decode())')
AFIP_ACCESS_TOKEN=PRUEBA-FALSA-arca
MP_CLIENT_ID=PRUEBA-FALSA-mp
MP_CLIENT_SECRET=PRUEBA-FALSA-mp
MP_WEBHOOK_SECRET=PRUEBA-FALSA-mp
MP_REDIRECT_URI=$pub/mp/callback
MP_WEBHOOK_BASE=$pub
COPILOTO_PUBLIC_URL=$pub
COPILOTO_RATE_LIMIT_MAX_REQUESTS=100000
COPILOTO_GRAFO_SYNC_MINUTOS=1440
COPILOTO_ENGINE_MODE=react
STT_GUARD_ENERGIA=0
UC_BUILD_SHA=entorno-prueba
X
  )
  ( correr bajar-temporal 0 ) >"$DIR/temporal.log" 2>&1 || { tail -20 "$DIR/temporal.log" >&2; exit 1; }
  if [ "$corta" = 1 ]; then
    id $USUARIO >/dev/null 2>&1 || $SUDO useradd -r -M $USUARIO
    $SUDO iptables -w -I OUTPUT -m owner --uid-owner $USUARIO ! -o lo -j REJECT
    if command -v ip6tables >/dev/null && [ -e /proc/net/if_inet6 ]; then
      $SUDO ip6tables -w -I OUTPUT -m owner --uid-owner $USUARIO ! -o lo -j REJECT
    fi
    $SUDO chown -R $USUARIO "$DIR/casa"; $SUDO chgrp $USUARIO "$DIR"; $SUDO chmod 775 "$DIR"
  fi
  fondo temporal
  dc up -d --wait >"$DIR/compose.log" 2>&1 || { tail -30 "$DIR/compose.log" >&2; exit 1; }
  paso "contenedores (Postgres, GoTrue, proxy, mailpit)"
  local adm="postgresql://postgres:$pg@127.0.0.1:$P_PG"
  env -i PATH="$PATH" HOME="$HOME" psql "$adm/postgres" -qv ON_ERROR_STOP=1 -c "CREATE DATABASE copiloto_test"
  env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 PYTHON_BIN="$VENV/bin/python" UC_RLS_FORCE=1 UC_PG_ADMIN_URL="$adm/copiloto_test" \
    $(grep -E '^(DATABASE_URL|COPILOTO_AUTOSANACION_DSN|COPILOTO_CONSOLA_DSN)=' "$DIR/app.env") \
    bash "$ROOT/scripts/ci/backend-preparar-base.sh" >"$DIR/base.log" 2>&1 || { tail -20 "$DIR/base.log" >&2; exit 1; }
  env -i PATH="$PATH" HOME="$HOME" psql "$adm/copiloto_test" -qv ON_ERROR_STOP=1 -c "COMMENT ON DATABASE copiloto_test IS 'entorno-prueba:$id';
    ALTER TABLE uc_factory.afip_credentials ADD CONSTRAINT entorno_prueba_solo_homologacion CHECK (ambiente = 'dev');"
  paso "base preparada"
  esperar temporal grep -q "temporal arriba" "$DIR/temporal.log"; paso "Temporal"
  ( correr sembrar ) >"$DIR/sembrar.log" 2>&1 || { tail -25 "$DIR/sembrar.log" >&2; exit 1; }; paso "datos sembrados"
  for r in web worker soporte; do fondo $r; done
  esperar worker grep -q "worker up" "$DIR/worker.log"; esperar soporte grep -q "worker up" "$DIR/soporte.log"
  esperar web es_este_entorno "$id"
  paso "LISTO: $pub · correos: http://127.0.0.1:$P_MAIL · completo@copiloto.test / vacio@copiloto.test, clave prueba1234"
}

arriba() { [ -f "$DIR/app.env" ] || morir "no hay un entorno levantado en $DIR"; puertos "$(anotado puerto)"; }

case "$1" in
  subir) trap 'c=$?; [ $c = 0 ] || echo "falló (código $c); registros en $DIR" >&2' EXIT; subir ;;
  bajar) p="$(anotado puerto)"; if [ -n "$p" ]; then puertos "$p"; candar; bajar; fi; paso "bajado" ;;
  mi-dia) arriba; ( correr mi-dia ) ;;   # dispara ya la tarea diaria de cada cuenta
  estado) arriba; docker_local; dc ps
    for r in temporal web worker soporte; do
      echo "$r: $(ps -o user=,rss=,etime= -p "$(cat "$DIR/$r.pid")" 2>/dev/null || echo caído)"
    done ;;
esac
