#!/usr/bin/env bash
# Preparación de la base EFÍMERA del job "backend": rol de aplicación, compatibilidad Supabase, schema
# y roles cross-tenant. Definición ÚNICA: la llaman `.github/workflows/tests.yml` (contra su service
# container) y `scripts/ci/backend-nube.sh` (contra un Postgres local de la sesión).
#
# Idempotente. NUNCA contra producción: se niega a correr si alguna URL no apunta a localhost.
#
# Entorno (todo obligatorio):
#   UC_PG_ADMIN_URL            superuser de la base efímera (sólo prepara; los tests no lo usan)
#   DATABASE_URL               rol de la app (`copiloto_app`, password `copiloto`)
#   COPILOTO_AUTOSANACION_DSN  rol del ciclo de reparación
#   COPILOTO_CONSOLA_DSN       rol de la consola de operador
# Opcional: PYTHON_BIN (intérprete para `provision.py`), UC_RLS_FORCE (lo lee `provision.py`).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
PY="${PYTHON_BIN:-python}"

# libpq deja que el entorno cambie el destino real aunque la URL diga localhost.
unset PGHOST PGHOSTADDR PGSERVICE PGSERVICEFILE

# Fail-closed: forma exacta `postgresql://usuario[:clave]@localhost|127.0.0.1[:puerto]/base`, sin query
# string (`?host=` redirige la conexión). El error nombra la variable, nunca su valor.
RX_LOCAL='^postgres(ql)?://[^/@?#,]+@(localhost|127\.0\.0\.1)(:[0-9]+)?/[A-Za-z0-9_]+$'
for var in UC_PG_ADMIN_URL DATABASE_URL COPILOTO_AUTOSANACION_DSN COPILOTO_CONSOLA_DSN; do
  if [ -z "${!var:-}" ]; then
    echo "ABORTA: falta la variable $var" >&2
    exit 2
  fi
  if [[ ! "${!var}" =~ $RX_LOCAL ]]; then
    echo "ABORTA: $var no apunta a localhost/127.0.0.1 (o trae parámetros): no preparo esa base" >&2
    exit 2
  fi
done

admin() { psql "$UC_PG_ADMIN_URL" -v ON_ERROR_STOP=1 "$@"; }

# El rol con el que corren los tests. Se crea con el superuser del contenedor y a partir de ahí
# NO se lo vuelve a usar: si los tests corrieran como superuser, el RLS no los alcanzaría y el
# job daría verde sobre un aislamiento inexistente.
echo "==> rol de aplicación NO-superuser (replica producción)"
admin -c \
  "DO \$\$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='copiloto_app') THEN
       CREATE ROLE copiloto_app LOGIN PASSWORD 'copiloto' NOSUPERUSER NOBYPASSRLS;
     END IF;
   END \$\$;"
admin -c "GRANT ALL ON DATABASE copiloto_test TO copiloto_app;"

# El provisionado activa RLS con una policy que llama `auth.jwt()` y otorga permisos a
# `anon`/`authenticated`/`service_role`: nada de eso es Postgres, es **Supabase**. En el VPS lo
# trae la instancia de Supabase; en un Postgres pelado hay que crearlo. Sin esto el provisionado
# muere con `schema "auth" does not exist` — y ese es el motivo real de que el runbook de
# "levantar el copiloto en un entorno nuevo" nunca se hubiera podido ejecutar.
echo "==> compatibilidad Supabase (roles + auth.jwt) — sólo para la base efímera"
admin -f deploy/worker/bootstrap-supabase-compat.sql
# El schema lo crea el superuser y se lo cede al rol de la app: `provision.py` corre como
# `copiloto_app` y necesita ser DUEÑO de sus tablas (igual que en producción), no sólo tener
# permiso de escritura.
admin -c \
  "CREATE SCHEMA IF NOT EXISTS uc_factory AUTHORIZATION copiloto_app;
   GRANT ALL ON SCHEMA uc_factory TO copiloto_app;
   -- El schema \`auth\` lo crea el bootstrap de compatibilidad y pertenece al superuser;
   -- el provisionado lo necesita (la policy legacy referencia \`auth.jwt()\`). En Supabase
   -- real estos permisos vienen dados: acá hay que otorgarlos explícitamente.
   GRANT USAGE ON SCHEMA auth TO copiloto_app;
   GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO copiloto_app;"

# Espejo de `deploy/copiloto/test-db.sh`: mismo rol y MISMO recorte que en producción —una sola
# tabla—, así que un test que intente tocar otra falla acá igual que allá. Los GRANT van DESPUÉS de
# provisionar (no se otorga sobre una tabla que no existe); el `provision.py` de `backend.sh` vuelve
# a correr y es idempotente.
echo "==> rol del ciclo de autosanación (BYPASSRLS, recortado a copiloto_traumas)"
admin -c \
  "DO \$\$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='copiloto_autosanacion') THEN
       CREATE ROLE copiloto_autosanacion LOGIN PASSWORD 'copiloto' NOSUPERUSER BYPASSRLS;
     END IF;
   END \$\$;"
(cd apps/copiloto && "$PY" provision.py)
admin -c \
  "GRANT USAGE ON SCHEMA uc_factory TO copiloto_autosanacion;
   GRANT SELECT, INSERT, UPDATE, DELETE ON uc_factory.copiloto_traumas TO copiloto_autosanacion;
   GRANT USAGE, SELECT ON SEQUENCE uc_factory.copiloto_traumas_id_seq TO copiloto_autosanacion;"

# Espejo de `deploy/copiloto/test-db.sh` (y de `provision-rol-consola.sh` en producción): SELECT-only
# sobre las mismas 7 tablas. Ningún GRANT de escritura — un test que intente escribir con este rol
# debe fallar, y falla. Las tablas ya existen: las provisionó el paso anterior.
echo "==> rol de la Consola de operador (BYPASSRLS, SELECT-only)"
admin -c \
  "DO \$\$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='copiloto_consola') THEN
       CREATE ROLE copiloto_consola LOGIN PASSWORD 'copiloto' NOSUPERUSER BYPASSRLS;
     END IF;
   END \$\$;"
admin -c \
  "GRANT USAGE ON SCHEMA uc_factory TO copiloto_consola;
   GRANT SELECT ON uc_factory.copiloto_metering  TO copiloto_consola;
   GRANT SELECT ON uc_factory.copiloto_feedback  TO copiloto_consola;
   GRANT SELECT ON uc_factory.copiloto_traumas   TO copiloto_consola;
   GRANT SELECT ON uc_factory.copiloto_auditoria TO copiloto_consola;
   GRANT SELECT ON uc_factory.tenants            TO copiloto_consola;
   GRANT SELECT ON uc_factory.copiloto_tickets   TO copiloto_consola;
   GRANT SELECT ON uc_factory.copiloto_mensajes  TO copiloto_consola;"
