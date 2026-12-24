#!/usr/bin/env bash
# Corre el job "backend" en una sesión en la nube, contra un Postgres 16 local, propio y efímero.
#
#   bash scripts/ci/backend-nube.sh                 # suite completa
#   bash scripts/ci/backend-nube.sh tests/test_x.py # args de pytest, como `backend.sh`
#
# Requiere los binarios de servidor de Postgres 16 ya instalados y Python 3.12 (el del CI).
# Cada corrida arranca con la base VACÍA, como el service container del CI; al salir la detiene.
# Opcional: UC_NUBE_DIR (datos y log), UC_NUBE_VENV, UC_PG_PORT, UC_PG_BIN, UC_PYTHON_BASE.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

PG_BIN="${UC_PG_BIN:-/usr/lib/postgresql/16/bin}"
DIR="${UC_NUBE_DIR:-/tmp/uc-backend-nube}"
VENV="${UC_NUBE_VENV:-$HOME/.cache/uc-backend-venv}"
PUERTO="${UC_PG_PORT:-5432}"
PY_BASE="${UC_PYTHON_BASE:-python3.12}"

[ -x "$PG_BIN/initdb" ] || { echo "ABORTA: no hay binarios de servidor en $PG_BIN" >&2; exit 2; }
command -v "$PY_BASE" >/dev/null || { echo "ABORTA: no está $PY_BASE" >&2; exit 2; }

echo "==> dependencias en $VENV"
[ -x "$VENV/bin/python" ] || "$PY_BASE" -m venv "$VENV"
"$VENV/bin/python" -m pip install -q -r requirements.txt

# Postgres no corre como root: en ese caso se usa el usuario `postgres` del paquete.
como_pg() { if [ "$(id -u)" = 0 ]; then runuser -u postgres -- "$@"; else "$@"; fi; }

mkdir -p "$DIR"
chmod 755 "$DIR"
DATOS="$DIR/pg/data"
detener() {
  if [ -f "$DATOS/postmaster.pid" ]; then como_pg "$PG_BIN/pg_ctl" -D "$DATOS" -m fast -w stop >/dev/null || true; fi
}
detener   # restos de una corrida interrumpida

# Si algo más ya escucha en el puerto, no es nuestro: no se le habla.
if "$PG_BIN/pg_isready" -q -h 127.0.0.1 -p "$PUERTO"; then
  echo "ABORTA: ya hay un Postgres en 127.0.0.1:$PUERTO que no levantó este script (UC_PG_PORT)" >&2
  exit 2
fi

rm -rf "$DIR/pg"
mkdir -p "$DIR/pg"
printf 'copiloto\n' > "$DIR/pg/pwfile"   # password de la base efímera, la misma que usa el CI
if [ "$(id -u)" = 0 ]; then chown -R postgres "$DIR/pg"; fi

echo "==> Postgres efímero en 127.0.0.1:$PUERTO"
como_pg "$PG_BIN/initdb" -D "$DATOS" -U copiloto --pwfile="$DIR/pg/pwfile" \
  --auth=scram-sha-256 --encoding=UTF8 --locale=C.UTF-8 >"$DIR/pg/initdb.log"
trap detener EXIT
como_pg "$PG_BIN/pg_ctl" -D "$DATOS" -l "$DIR/pg/postgres.log" -w \
  -o "-p $PUERTO -c listen_addresses=127.0.0.1 -k $DIR/pg" start >/dev/null

# Las mismas variables que el job `backend` de tests.yml (ahí está el porqué de cada rol).
unset PGHOST PGHOSTADDR PGSERVICE PGSERVICEFILE
export PGPASSWORD=copiloto
export UC_RLS_FORCE=1
export DATABASE_URL="postgresql://copiloto_app:copiloto@localhost:$PUERTO/copiloto_test"
export COPILOTO_AUTOSANACION_DSN="postgresql://copiloto_autosanacion:copiloto@localhost:$PUERTO/copiloto_test"
export COPILOTO_CONSOLA_DSN="postgresql://copiloto_consola:copiloto@localhost:$PUERTO/copiloto_test"
export UC_PG_ADMIN_URL="postgresql://copiloto:copiloto@localhost:$PUERTO/copiloto_test"
export PATH="$VENV/bin:$PATH"   # como `setup-python` en el CI: `python` es el del job
export PYTHON_BIN="$VENV/bin/python"
export UC_NUBE_SIN_RAG=1         # la red de la nube no llega al servicio de consulta; en el CI ese test corre

"$PG_BIN/createdb" -h 127.0.0.1 -p "$PUERTO" -U copiloto copiloto_test
bash scripts/ci/backend-preparar-base.sh
# El superuser sólo prepara: la suite no lo recibe.
unset UC_PG_ADMIN_URL
bash scripts/ci/backend.sh "$@"
