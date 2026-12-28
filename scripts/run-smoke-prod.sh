#!/usr/bin/env bash
# scripts/run-smoke-prod.sh — BL-Q2: smoke E2E de BETA contra prod, salida COMPLETA a archivo.
# Envía deploy/copiloto/smoke_beta_e2e.py al VPS y lo corre con el venv y los env de prod
# (tenant sintético smoke-<rand>@beta.local, con cleanup propio). Lanzar en segundo plano.
# Uso: bash scripts/run-smoke-prod.sh [salida.txt] [--con-voz-paga <wav local>]
#      (salida por defecto: _evidencia/<fecha>/BL-Q2/smoke.txt)
# Después corre deploy/copiloto/smoke_integraciones.py (E1.14): factura en homologación, link de cobro de
# prueba y voz. `--con-voz-paga` prende la transcripción real, que se paga. La credencial de MercadoPago de
# prueba va en /etc/unreal-copilot/smoke.env del servidor (SMOKE_MP_ACCESS_TOKEN).
# Salidas: 3 si un freno cortó; si no, la del primer programa; si ése da 0, la del segundo.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST="${UC_DEPLOY_HOST:-unreal-copilot}"
OUT=""
WAV=""
while [ $# -gt 0 ]; do
  case "$1" in
    --con-voz-paga)
      [ $# -ge 2 ] && [ -f "$2" ] || { echo "ABORT [run-smoke-prod]: --con-voz-paga necesita un archivo que exista." >&2; exit 2; }
      WAV="$2"; shift 2 ;;
    --*) echo "ABORT [run-smoke-prod]: opción desconocida: $1" >&2; exit 2 ;;
    *) [ -z "$OUT" ] || { echo "ABORT [run-smoke-prod]: sobra un argumento: $1" >&2; exit 2; }
       OUT="$1"; shift ;;
  esac
done
OUT="${OUT:-$ROOT/_evidencia/$(date +%F)/BL-Q2/smoke.txt}"
mkdir -p "$(dirname "$OUT")"
# SMOKESTDIN (2026-10-07, hallazgo auditoría): `smoke_beta_e2e.py` importa a su hermano
# `meclaves_check.py` (MECLAVESRUNTIME). Antes se canalizaba TODO por stdin (`python -`), y con
# stdin `sys.path[0]` es el CWD del login ssh, no el directorio del script — el import de un
# hermano no resuelve nunca por ese camino (`ModuleNotFoundError`, smoke entero caído antes del
# primer check). Fix: mandar los DOS archivos a un tmpdir remoto y correr como ARCHIVO desde ahí
# (el código sigue siendo el LOCAL, no el desplegado). Los SETS DECLARADOS (CLAVES_ME, CLAVES_LOGIN)
# en cambio apuntan por default al árbol DESPLEGADO vía UC_ME_CONTRATO_PATH / UC_LOGIN_CONTRATO_PATH:
# el rojo tiene que significar "el backend desplegado no cumple su propia declaración", no "prod
# está atrás de main local". 2026-10-08: MECLAVESRESTO agregó el segundo contrato (`/auth/login`)
# sin propagarle el override — el smoke real revivió el mismo bug por el hermano nuevo
# (FileNotFoundError de auth_login_contrato.py). Cualquier *_contrato.py nuevo necesita su export acá.
REMOTE_REPO="${UC_DEPLOY_PATH:-/opt/uc-repos/copiloto}"
TMPDIR_REMOTO="$(ssh "$HOST" 'mktemp -d')" || { echo "ABORT [run-smoke-prod]: no pude crear tmpdir remoto." >&2; exit 1; }
trap 'ssh "$HOST" "rm -rf '"'"'$TMPDIR_REMOTO'"'"'" >/dev/null 2>&1' EXIT
scp -q "$ROOT/deploy/copiloto/smoke_beta_e2e.py" "$ROOT/deploy/copiloto/meclaves_check.py" \
    "$ROOT/deploy/copiloto/smoke_integraciones.py" "$ROOT/deploy/copiloto/e2e_facturacion_http.py" \
    "$HOST:$TMPDIR_REMOTO/" \
  || { echo "ABORT [run-smoke-prod]: scp de los programas del smoke falló." >&2; exit 1; }
VOZ_ARG=""
if [ -n "$WAV" ]; then
  scp -q "$WAV" "$HOST:$TMPDIR_REMOTO/voz_paga.wav" \
    || { echo "ABORT [run-smoke-prod]: scp del audio falló." >&2; exit 1; }
  VOZ_ARG="--con-voz-paga voz_paga.wav"
fi
{
  echo "# smoke beta e2e · sha=$(git -C "$ROOT" rev-parse HEAD) · $(date -u +%FT%TZ) · host=$HOST · tmpdir_remoto=$TMPDIR_REMOTO"
  ssh "$HOST" "set -a; . /etc/unreal-copilot/copiloto.env; . /etc/unreal-copilot/fusion-pg.env; . /etc/unreal-copilot/fusion-supabase.env; set +a; export UC_ME_CONTRATO_PATH='$REMOTE_REPO/apps/copiloto/me_contrato.py'; export UC_LOGIN_CONTRATO_PATH='$REMOTE_REPO/apps/copiloto/auth_login_contrato.py'; export UC_CHAT_CONTRATO_PATH='$REMOTE_REPO/apps/copiloto/chat_contrato.py'; export UC_REPLY_CONTRATO_PATH='$REMOTE_REPO/apps/copiloto/reply_contrato.py'; export UC_CATALOG_CONTRATO_PATH='$REMOTE_REPO/apps/copiloto/catalog_contrato.py'; export UC_WARM_CONTRATO_PATH='$REMOTE_REPO/apps/copiloto/warm_contrato.py'; cd '$TMPDIR_REMOTO' && /opt/uc-copiloto-app-venv/bin/python smoke_beta_e2e.py"
  echo "# exit=$?"
  # Corre siempre, falle o no el primero. Carga sólo smoke.env: el resto lo hereda del servicio vivo.
  ssh "$HOST" "if [ -f /etc/unreal-copilot/smoke.env ]; then set -a; . /etc/unreal-copilot/smoke.env; set +a; fi; export UC_REPO_DESPLEGADO='$REMOTE_REPO'; cd '$TMPDIR_REMOTO' && /opt/uc-copiloto-app-venv/bin/python smoke_integraciones.py $VOZ_ARG"
  echo "# exit_integraciones=$?"
} > "$OUT" 2>&1
rc=$(grep -o '^# exit=[0-9]*' "$OUT" | tail -1 | cut -d= -f2)
rc_int=$(grep -o '^# exit_integraciones=[0-9]*' "$OUT" | tail -1 | cut -d= -f2)
rc_int="${rc_int:-1}"
echo "smoke rc=${rc:-?} · $(grep -c '^\[PASS\]' "$OUT") PASS · $(grep -c '^\[FAIL\]' "$OUT") FAIL · $OUT"
grep -E '^(\[INT-|ABORTA|integraciones:)' "$OUT"
echo "integraciones rc=$rc_int"

# Sello en el manifiesto del VPS (SMOKEFRESCURA §3.bis): sólo en verde, y para el sha que está VIVO
# según /healthz (no el HEAD local: el smoke prueba lo desplegado). Append-only, como el sello de
# deploy: se verifica por efecto (tail -1), y si no se confirma el script falla RUIDOSO.
sellar() {
  REMOTE="${UC_DEPLOY_PATH:-/opt/uc-repos/copiloto}"
  SMOKE_BASE_VIVO="${SMOKE_BASE:-http://127.0.0.1:8099}"
  sha_vivo="$(ssh "$HOST" "curl -sf '$SMOKE_BASE_VIVO/healthz'" 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin).get("sha") or "")' 2>/dev/null || true)"
  if [ -z "$sha_vivo" ] || [ "$sha_vivo" = "unknown" ]; then
    echo "🔴 smoke VERDE pero sin sha vivo en /healthz: no se estampa smoke_beta (el manifiesto queda PENDIENTE)" >&2
    return 1
  fi
  if ssh "$HOST" "grep -q '\"smoke_beta\":\"OK ${sha_vivo} ' '$REMOTE/DEPLOY-MANIFEST.json'" 2>/dev/null; then
    echo "smoke_beta ya estaba OK para $sha_vivo (no se duplica)"
  else
    linea="$(printf '{"evento":"smoke_beta","sha":"%s","smoke_beta":"OK %s %s","fuente":"run-smoke-prod.sh"}' \
      "$sha_vivo" "$sha_vivo" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')")"
    printf '%s\n' "$linea" | ssh "$HOST" "cat >> '$REMOTE/DEPLOY-MANIFEST.json'" || true
    verif="$(ssh "$HOST" "tail -1 '$REMOTE/DEPLOY-MANIFEST.json'" 2>/dev/null || true)"
    if [ "$verif" != "$linea" ]; then
      echo "🔴 smoke VERDE pero el sello smoke_beta NO quedó confirmado en $REMOTE/DEPLOY-MANIFEST.json" >&2
      return 1
    fi
    echo "smoke_beta OK estampado para $sha_vivo"
  fi
}
final="${rc:-1}"
if [ "$final" = "0" ]; then
  sellar || final=1
fi
if [ "$rc_int" = "3" ]; then exit 3; fi
if [ "$final" != "0" ]; then exit "$final"; fi
exit "$rc_int"
