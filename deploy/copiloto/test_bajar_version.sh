#!/usr/bin/env bash
# test_bajar_version.sh — bajar-version.sh con un origin de git local y los guiones reales bajar-version.sh,
# ssh-local.sh, gh-publico.sh y previas.sh. deploy.sh es falso; `curl` es un doble (healthz y API de GitHub);
# previas_remoto.py es el real, recortado a los controles de git y de pruebas más dos de mentira. Nada se conecta.
#
# Uso: bash deploy/copiloto/test_bajar_version.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RAIZ="$(mktemp -d)"
trap 'rm -rf "$RAIZ"' EXIT

fallo=0
ok()  { echo "OK    $1"; }
mal() { echo "FALLA $1" >&2; fallo=1; sed 's/^/      | /' <<<"${SALIDA:-}" >&2; }
verificar() { local nombre="$1"; shift; if "$@"; then ok "$nombre"; else mal "$nombre"; fi; }
contiene() { grep -qF -- "$1" <<<"$SALIDA"; }
g() { git -C "$A" -c user.email=t@t -c user.name=t -c push.negotiate=false "$@"; }

mkdir -p "$RAIZ/bin" "$RAIZ/venv/bin"
ln -s "$(command -v python3)" "$RAIZ/venv/bin/python"
# Lo que se instala a mano en el servidor.
M="$RAIZ/mecanismo"; mkdir "$M"
for f in bajar-version.sh ssh-local.sh gh-publico.sh uc-copiloto-bajar.service uc-copiloto-bajar.timer; do
  cp "$HERE/$f" "$M/$f"
done

cat > "$RAIZ/bin/curl" <<'STUB'
#!/usr/bin/env bash
url="${*: -1}"
# Corte al consultar healthz con las condiciones ya medidas: justo antes de anotar \`instalando\`.
if [[ "$url" == */healthz ]] && [ -f "$MUNDO/corte-healthz" ] && [ -s "$MUNDO/api.log" ]; then
  rm "$MUNDO/corte-healthz"; pkill -9 -f "$MECANISMO_DIR/bajar-version.sh"; exit 7
fi
case "$url" in
  */healthz) [ -f "$MUNDO/sha" ] || exit 7; printf '{"sha":"%s"}\n' "$(cat "$MUNDO/sha")" ;;
  https://api.github.com/*)
    echo "$url" >> "$MUNDO/api.log"
    modo="$(cat "$MUNDO/api")"
    [ "$modo" != caida ] || exit 22
    case "$url" in
      */jobs\?*)
        mobile=success; [ "$modo" != roja ] || mobile=failure
        printf '{"jobs":['
        for j in backend core web lint drift; do printf '{"name":"%s","conclusion":"success"},' "$j"; done
        printf '{"name":"mobile","conclusion":"%s"}]}\n' "$mobile" ;;
      *) echo '{"workflow_runs":[{"id":123}]}' ;;
    esac ;;
  *) exit 6 ;;
esac
STUB
# Corte justo después de anotar `instalando`, antes de gastar el intento.
cat > "$RAIZ/bin/cp" <<STUB
#!/usr/bin/env bash
if [ -f "\$MUNDO/corte-cp" ] && grep -q instalando "\$1"; then rm "\$MUNDO/corte-cp"; kill -9 "\$PPID"; exit 9; fi
exec "$(command -v cp)" "\$@"
STUB
chmod +x "$RAIZ/bin/curl" "$RAIZ/bin/cp"
export MECANISMO_DIR="$M"

nuevo_mundo() {
  MUNDO="$(mktemp -d "$RAIZ/mundo-XXXXXX")"; export MUNDO
  A="$MUNDO/autor"; R="$MUNDO/srv con espacio/copiloto"; D="$MUNDO/estado"
  mkdir -p "$A/deploy/copiloto" "$A/apps/copiloto" "$A/packages/core/src" "$R/apps/copiloto-web/dist" "$D"
  cp "$M"/* "$HERE/previas.sh" "$HERE/durabilidad-gate.sh" "$HERE/dependencias.sh" "$A/deploy/copiloto/"
  cp "$HERE/previas_remoto.py" "$A/deploy/copiloto/previas_real.py"
  mkdir -p "$A/.github/workflows"; echo "name: tests" > "$A/.github/workflows/tests.yml"
  cat > "$A/deploy/copiloto/previas_remoto.py" <<'PY'
import os, sys
sys.path.insert(0, os.environ["MUNDO"] + "/autor/deploy/copiloto")
sys.dont_write_bytecode = True
import previas_real as p

p.CONTROLES[:] = [c for c in p.CONTROLES if c[0] in ("arbol", "pruebas")]
for nombre in ("copia", "emitiendo"):
    p.control(nombre, "de mentira", p.PUBLICAR)(
        lambda _ctx, n=nombre: p.si_no(not os.path.exists(os.environ["MUNDO"] + "/no-" + n), "x"))
ctx = p.argumentos()
sys.exit(p.correr_controles(ctx, ctx.modo))
PY
  cat > "$A/deploy/copiloto/deploy.sh" <<'DEPLOY'
#!/usr/bin/env bash
set -euo pipefail
aqui="$(cd "$(dirname "$0")/../.." && pwd)"
sha="$(git -C "$aqui" rev-parse HEAD)"
{ echo "sha=$sha host=$UC_DEPLOY_HOST"; echo "fuera=${UC_DEPLOY_FUERA_DE_MAIN:-} drift=${UC_SKIP_DRIFT_CHECK:-}"
  echo "e2e=$UC_ENV_E2E_PATH"; echo "python=$(python -c 'print("ok")')"; } >> "$MUNDO/deploy.log"
[ "$(cat "$MUNDO/deploy-falla" 2>/dev/null)" != antes ] || exit 3
echo '{"evento":"publicacion_empezada"}' >> "$UC_DEPLOY_PATH/DEPLOY-MANIFEST.json"
case "$(cat "$MUNDO/deploy-falla" 2>/dev/null)" in
  medio) exit 3 ;;
  corte) kill -9 "$PPID"; exit 9 ;;
  callado) exit 0 ;;
esac
ssh "$UC_DEPLOY_HOST" bash -s -- "$sha" "$UC_DEPLOY_PATH/DEPLOY-MANIFEST.json" <<'REMOTO'
printf '{"sha_desplegado":"%s"}\n' "$1" >> "$2"
REMOTO
echo "$sha" > "$MUNDO/sha"
[ "$(cat "$MUNDO/deploy-falla" 2>/dev/null)" != despues ] || exit 1
DEPLOY
  touch "$A/apps/copiloto/"{serve,worker_b,worker_soporte,provision}.py "$A/apps/copiloto/uc_tables.json" \
        "$A/requirements.txt" "$A/packages/core/src/legal.ts"
  git -C "$A" init -q -b main
  g add -A; g commit -qm v1
  git init -q --bare -b main "$MUNDO/origen.git"
  g remote add origin "$MUNDO/origen.git"
  g push -q origin main main:produccion
  git clone -q "$MUNDO/origen.git" "$MUNDO/clon"
  V1="$(g rev-parse HEAD)"
  echo "$V1" > "$MUNDO/sha"
  echo verde > "$MUNDO/api"
  printf '{"sha_desplegado":"%s"}\n' "$V1" > "$R/DEPLOY-MANIFEST.json"
}

# version <archivo> [rama]: un commit que toca ese archivo, subido a main y a produccion.
version() {
  mkdir -p "$A/$(dirname "$1")"; echo "# cambio $RANDOM" >> "$A/$1"
  g add -A; g commit -qm "toca $1"
  [ "${2:-main}" = main ] && g push -q origin HEAD:main
  g push -q -f origin HEAD:produccion
  V2="$(g rev-parse HEAD)"
}

correr() {
  RC=0
  SALIDA="$(PATH="$RAIZ/bin:$PATH" UC_BAJAR_DIR="$D" UC_BAJAR_CLON="$MUNDO/clon" UC_DEPLOY_PATH="$R" \
    UC_VENV="$RAIZ/venv" GH_REPO=duenio/repo bash "$M/bajar-version.sh" 2>&1)" || RC=$?
}
estado() { jq -r ".$1" "$D/publicacion.json"; }
es() { [ "$(estado resultado)/$(estado motivo)" = "$1" ]; }
vencer() { echo "$V2 1" > "$D/visto"; correr; }   # como si se hubiera pedido hace mucho
espera() {  # espera <motivo>: queda pendiente, sin desplegar ni gastar el intento
  verificar "$1: pendiente" es "pendiente/$1"
  verificar "$1: no despliega ni gasta el intento" test "$RC:$(cat "$D/intento" 2>/dev/null)" = "0:"
  verificar "$1: no corrió deploy.sh" sin_deploy
}
sin_deploy() { [ ! -f "$MUNDO/deploy.log" ]; }
intento_es() { [ "$(cat "$D/intento" 2>/dev/null || echo ninguno)" = "$1" ]; }
rechaza() {  # rechaza <motivo>: sale en 0, no corre deploy.sh, gasta el intento
  verificar "$1: rechazada" es "rechazada/$1"
  verificar "$1: sale en 0 sin desplegar" test "$RC" = 0
  verificar "$1: no corrió deploy.sh" sin_deploy
  verificar "$1: el intento queda gastado" intento_es "$V2"
}

# --- sin cambios ---
nuevo_mundo; correr
verificar "sin cambios: instalada, sin desplegar" es instalada/
verificar "sin cambios: no corrió deploy.sh" sin_deploy
correr
verificar "segunda vuelta: callada y en 0" test "$RC:$SALIDA" = "0:"

# --- versión nueva, con main más adelante que produccion ---
nuevo_mundo; version apps/copiloto/web.py
echo x >> "$A/apps/copiloto/serve.py"; g commit -qam "main sigue"; g push -q origin HEAD:main
correr
verificar "versión nueva: instalada" es instalada/
verificar "versión nueva: sale en 0" test "$RC" = 0
verificar "corrió el deploy.sh de esa versión" grep -qF "sha=$V2 host=este-servidor" "$MUNDO/deploy.log"
verificar "con los dos escapes del guard" grep -qF "fuera=1 drift=1" "$MUNDO/deploy.log"
verificar "con el .env.e2e del servidor" grep -qF "e2e=$D/.env.e2e" "$MUNDO/deploy.log"
verificar "con python en el PATH" grep -qF "python=ok" "$MUNDO/deploy.log"
verificar "estado: pedida e instalada" test "$(estado pedida):$(estado instalada)" = "$V2:$V2"
verificar "estado visible en la web" cmp -s "$D/publicacion.json" "$R/apps/copiloto-web/dist/publicacion.json"
verificar "estado sólo con los cinco campos" test "$(jq -c keys_unsorted "$D/publicacion.json")" = '["pedida","instalada","hora","resultado","motivo"]'
verificar "consultó las pruebas de ese sha" grep -qF "head_sha=$V2&event=workflow_dispatch" "$MUNDO/api.log"
rm "$R/apps/copiloto-web/dist/publicacion.json"; correr
verificar "repone el estado si la web se volvió a armar" test -f "$R/apps/copiloto-web/dist/publicacion.json"
verificar "y sigue callada" test -z "$SALIDA"

# --- pruebas que todavía no están en verde ---
nuevo_mundo; version apps/copiloto/web.py; echo roja > "$MUNDO/api"; correr
espera pruebas_no_verdes
echo verde > "$MUNDO/api"; correr
verificar "cuando dan verde, instala" es instalada/
nuevo_mundo; version apps/copiloto/web.py; echo roja > "$MUNDO/api"; correr; vencer
rechaza vencida
echo verde > "$MUNDO/api"; correr
verificar "vencida: ya no se instala, callada" sin_deploy
verificar "vencida: sin salida" test -z "$SALIDA"

# --- el plazo vence aunque las condiciones ya se cumplan ---
nuevo_mundo; version apps/copiloto/web.py; echo "$V2 1" > "$D/visto"; correr
rechaza vencida
# --- pedida mientras hay un fallo sin mirar: el plazo corre igual ---
nuevo_mundo; version apps/copiloto/web.py; : > "$D/fallo"; correr
verificar "durante un fallo: anota cuándo se pidió" grep -q "^$V2 [0-9]*$" "$D/visto"
echo "$V2 1" > "$D/visto"; rm "$D/fallo"; correr
rechaza vencida

# --- API caída ---
nuevo_mundo; version apps/copiloto/web.py; echo caida > "$MUNDO/api"; correr
espera no_se_pudo_medir
echo verde > "$MUNDO/api"; correr
verificar "cuando vuelve, instala" es instalada/

# --- main avanza entre el fetch y las condiciones ---
nuevo_mundo; version apps/copiloto/web.py
cat > "$MUNDO/clon/.git/hooks/post-checkout" <<HOOK
#!/bin/sh
cd "$A" && echo x >> apps/copiloto/serve.py && git -c user.email=t@t -c user.name=t commit -qam sigue && git push -q origin HEAD:main
HOOK
chmod +x "$MUNDO/clon/.git/hooks/post-checkout"; correr
verificar "main avanza en el medio: instala igual" es instalada/

# --- fuera de main ---
nuevo_mundo; version apps/copiloto/web.py otra; correr
rechaza no_esta_en_main

# --- hacia atrás ---
nuevo_mundo; version apps/copiloto/web.py; echo "$V2" > "$MUNDO/sha"
printf '{"sha_desplegado":"%s"}\n' "$V2" >> "$R/DEPLOY-MANIFEST.json"
g push -q -f origin "$V1:produccion"; V2="$V1"; correr
rechaza no_avanza_desde_la_instalada

# --- publicación a medias (o una desde la PC en curso) ---
nuevo_mundo; version apps/copiloto/web.py
echo '{"evento":"publicacion_empezada"}' >> "$R/DEPLOY-MANIFEST.json"; correr
verificar "publicación abierta: pendiente" es pendiente/instalacion_a_medias
verificar "publicación abierta: no despliega" sin_deploy
printf '{"sha_desplegado":"%040d"}\n' 7 >> "$R/DEPLOY-MANIFEST.json"; correr
verificar "manifiesto distinto de lo que corre: pendiente" es pendiente/instalacion_a_medias
verificar "manifiesto distinto: no despliega" sin_deploy

nuevo_mundo; version apps/copiloto/web.py; rm "$MUNDO/sha"; correr
verificar "sin healthz: pendiente" es pendiente/sin_version_instalada
verificar "sin healthz: no despliega" sin_deploy

# --- lo que sólo va desde la PC ---
for f in apps/copiloto/nueva_migrations.sql apps/copiloto/provision.py deploy/worker/provision_tables.py \
         apps/copiloto/uc_tables.json deploy/copiloto/provision-rol-x.sh; do
  echo "-- $f"; nuevo_mundo; version "$f"; correr
  rechaza cambia_base
done
for f in deploy/copiloto/{bajar-version.sh,ssh-local.sh,gh-publico.sh,uc-copiloto-bajar.service,uc-copiloto-bajar.timer} \
         deploy/copiloto/previas.sh deploy/copiloto/previas_remoto.py .github/workflows/tests.yml \
         deploy/copiloto/durabilidad-gate.sh deploy/copiloto/dependencias.sh; do
  echo "-- $f"; nuevo_mundo; version "$f"; correr
  rechaza cambia_mecanismo
done

# --- una condición da NO ---
for c in copia emitiendo; do
  echo "-- $c"; nuevo_mundo; version apps/copiloto/web.py; touch "$MUNDO/no-$c"; correr
  espera previas_no
  rm "$MUNDO/no-$c"; correr
  verificar "cuando se cumple, instala" es instalada/
done

# --- deploy falla: antes de tocar nada, en el medio, después de reiniciar, y sale en 0 sin cambiar la versión ---
for modo in antes medio despues callado; do
  echo "-- $modo"; nuevo_mundo; version apps/copiloto/web.py; echo "$modo" > "$MUNDO/deploy-falla"; correr
  verificar "falla: anotado, y sale en 1" test "$(estado resultado)/$(estado motivo):$RC" = fallo/hay_que_mirar:1
  rm "$MUNDO/deploy-falla"; correr
  verificar "no reintenta" test "$(grep -c '^sha=' "$MUNDO/deploy.log"):$RC:$SALIDA" = "1:0:"
  version apps/copiloto/web.py; correr
  verificar "tampoco instala otra encima" test "$(grep -c '^sha=' "$MUNDO/deploy.log"):$(estado resultado)" = 1:fallo
done
# Alguien miró y dejó el servidor sano en la primera versión pedida.
P1="$(g rev-parse HEAD~1)"; echo "$P1" > "$MUNDO/sha"; printf '{"sha_desplegado":"%s"}\n' "$P1" >> "$R/DEPLOY-MANIFEST.json"
rm "$D/fallo"; correr
verificar "borrado \`fallo\`, instala la siguiente" es instalada/

# --- la corrida se corta a la mitad ---
nuevo_mundo; version apps/copiloto/web.py; echo corte > "$MUNDO/deploy-falla"; correr
verificar "cortada: quedó instalando" es instalando/
correr
verificar "vuelta siguiente: fallo, sin repetir" test "$(estado resultado):$(grep -c '^sha=' "$MUNDO/deploy.log")" = fallo:1

# --- cortes alrededor de gastar el intento ---
nuevo_mundo; version apps/copiloto/web.py; touch "$MUNDO/corte-healthz"; correr
verificar "cortada antes de anotar: no desplegó" sin_deploy
correr
verificar "vuelta siguiente: instala, el pedido no se pierde" es instalada/
nuevo_mundo; version apps/copiloto/web.py; touch "$MUNDO/corte-cp"; correr
verificar "cortada antes de gastar el intento: quedó instalando" es instalando/
correr
verificar "vuelta siguiente: fallo" es fallo/hay_que_mirar
verificar "y el intento queda gastado" intento_es "$V2"
verificar "sin desplegar" sin_deploy

# --- el clon con un archivo suelto ---
nuevo_mundo; version apps/copiloto/web.py; echo x > "$MUNDO/clon/suelto"; correr
verificar "limpia el clon" test ! -e "$MUNDO/clon/suelto"
verificar "y instala" es instalada/

# --- dos a la vez ---
nuevo_mundo; version apps/copiloto/web.py
exec 8>"$D/candado"; flock -n 8
correr
verificar "con el candado tomado: sale en 0, callada" test "$RC:$SALIDA" = "0:"
verificar "con el candado tomado: no despliega" sin_deploy
exec 8>&-
correr
verificar "liberado, instala" es instalada/

# --- ssh de reemplazo ---
S="$M/ssh-local.sh"
rc_de() { local rc=0; "$@" >/dev/null 2>&1 || rc=$?; echo "$rc"; }
SALIDA="$(bash "$S" este-servidor printf '%s,' "a  b" c)"
verificar "une los argumentos y los vuelve a partir, como ssh" test "$SALIDA" = "a,b,c,"
SALIDA="$(bash "$S" este-servidor "printf '%s|' $(printf '%q ' "a  b" "it's")")"
verificar "lo citado con %q llega entero" test "$SALIDA" = "a  b|it's|"
SALIDA="$(bash "$S" este-servidor bash -s -- uno "${VACIO:-}" dos <<'REMOTO'
echo "$#:$1:$2"
REMOTO
)"
verificar "heredoc por stdin; un vacío se pierde, como en ssh" test "$SALIDA" = "2:uno:dos"
SALIDA="$(printf 'x y\n' | bash "$S" este-servidor cat)"
verificar "stdin pasa tal cual" test "$SALIDA" = "x y"
verificar "arranca en HOME, como ssh" test "$(cd /tmp && HOME="$RAIZ" bash "$S" este-servidor pwd)" = "$RAIZ"
verificar "código de salida" test "$(rc_de bash "$S" este-servidor 'exit 7')" = 7
for destino in otro unreal-copilot este-servidor2 -q ""; do
  SALIDA="$(bash "$S" "$destino" "touch $RAIZ/corrio" 2>&1 || true)"
  verificar "destino '$destino': sale en 255" test "$(rc_de bash "$S" "$destino" "touch $RAIZ/corrio")" = 255
done
verificar "y no ejecutó nada" test ! -e "$RAIZ/corrio"
verificar "sin orden: 255" test "$(rc_de bash "$S" este-servidor </dev/null)" = 255

exit "$fallo"
