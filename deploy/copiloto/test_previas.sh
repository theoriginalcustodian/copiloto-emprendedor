#!/usr/bin/env bash
# test_previas.sh — la mitad de previas.sh que corre en la PC, con los guiones reales.
# `ssh` junta los argumentos en un solo texto, como el de verdad; `gh` es un doble. Nada se conecta.
# Cada condición se prueba aparte, en apps/copiloto/tests/test_previas.py.
#
# Uso: bash deploy/copiloto/test_previas.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ORIGEN="$(cd "$HERE/../.." && pwd)"
RAIZ="$(mktemp -d)"
trap 'rm -rf "$RAIZ"' EXIT

fallo=0
ok()  { echo "OK    $1"; }
mal() { echo "FALLA $1" >&2; fallo=1; sed 's/^/      | /' <<<"${SALIDA:-}" >&2; }
verificar() { local nombre="$1"; shift; if "$@"; then ok "$nombre"; else mal "$nombre"; fi; }
contiene() { grep -qF -- "$1" <<<"$SALIDA"; }

L="$RAIZ/pc con espacio"
mkdir -p "$L" "$RAIZ/bin" "$RAIZ/srv con espacio/venv/bin" "$RAIZ/srv con espacio/repo" \
  "$RAIZ/srv con espacio/etc" "$RAIZ/tmp-servidor"
for f in deploy/copiloto/previas.sh deploy/copiloto/previas_remoto.py deploy/copiloto/dependencias.sh \
         deploy/copiloto/durabilidad-gate.sh \
         requirements.txt apps/copiloto/serve.py apps/copiloto/worker_b.py apps/copiloto/worker_soporte.py \
         packages/core/src/legal.ts; do
  mkdir -p "$L/$(dirname "$f")"; cp "$ORIGEN/$f" "$L/$f"
done
git -C "$L" init -q -b main
git -C "$L" -c user.email=t@t -c user.name=t add -A
git -C "$L" -c user.email=t@t -c user.name=t commit -qm local
git clone -q --bare "$L" "$RAIZ/origen.git"
git -C "$L" remote add origin "$RAIZ/origen.git"
ln -s "$(command -v python3)" "$RAIZ/srv con espacio/venv/bin/python"

# La vuelta de MercadoPago apuntando al segundo sitio de la web, el que arma previas.sh.
echo "MP_REDIRECT_URI=https://copiloto.178-105-191-1.sslip.io/callback" > "$RAIZ/srv con espacio/etc/copiloto.env"
touch "$RAIZ/srv con espacio/etc/fusion-pg.env" "$RAIZ/srv con espacio/etc/fusion-supabase.env"
unset UC_PUBLIC_HOST UC_COPILOTO_SUBDOMAIN UC_BASE_DOMAIN UC_ENV_E2E_PATH

cat > "$RAIZ/bin/ssh" <<'STUB'
#!/usr/bin/env bash
[ -z "${UC_TEST_SSH_CAIDO:-}" ] || exit 255
shift
[ -n "${UC_TEST_SSH_CORTADO:-}" ] || TMPDIR="$UC_TEST_TMP" exec bash -c "$*"
cat > /dev/null; printf "VEREDICTO %s: SI" "$UC_TEST_SSH_CORTADO"; exit 255
STUB
cat > "$RAIZ/bin/gh" <<'STUB'
#!/usr/bin/env bash
[ -z "${UC_TEST_GH_CAIDO:-}" ] || exit 1
echo "$*" >> "$UC_TEST_TMP/../gh.log"
case "$2" in
  */jobs\?*) echo "backend=success,core=success,web=success,mobile=success,lint=success,drift=success" ;;
  *) echo 123 ;;
esac
STUB
chmod +x "$RAIZ/bin/"*

export PATH="$RAIZ/bin:$PATH" GH_REPO=duenio/repo UC_TEST_TMP="$RAIZ/tmp-servidor"
export UC_DEPLOY_PATH="$RAIZ/srv con espacio/repo" UC_ENV_DIR="$RAIZ/srv con espacio/etc"
export UC_VENV="$RAIZ/srv con espacio/venv" UC_COPIA_NEGOCIO_DIR="$RAIZ/srv con espacio/copias"

correr() { RC=0; SALIDA="$(bash "$L/deploy/copiloto/previas.sh" "$@" 2>&1)" || RC=$?; }
foto() { (cd "$RAIZ" && find "pc con espacio" "srv con espacio" -type f -print0 | sort -z | xargs -0 sha1sum); }

antes="$(foto)"
correr;          verificar "sin argumentos: mal uso" test "$RC" = 2
correr otra;     verificar "modo desconocido: mal uso" test "$RC" = 2
correr publicar volver; verificar "dos argumentos: mal uso" test "$RC" = 2

correr publicar
verificar "con una condición en NO sale en 1" test "$RC" = 1
verificar "el árbol medido en la PC llega al servidor" contiene "[SI] arbol"
verificar "las pruebas medidas en la PC llegan al servidor" contiene "6 de 6 en verde"
verificar "pide las corridas a mano sobre este sha" \
  grep -qF "head_sha=$(git -C "$L" rev-parse HEAD)&event=workflow_dispatch" "$RAIZ/gh.log"
verificar "denominador a la vista" contiene "de 12 en SI"
verificar "el veredicto dice sobre qué sha" contiene "sha $(git -C "$L" rev-parse HEAD | cut -c1-7) · "
verificar "la vuelta de MercadoPago en el segundo sitio da NO" contiene "[NO] vuelta-mp"
verificar "sin .env.e2e da NO" contiene "[NO] env-e2e"
verificar "lista lo que sigue a mano" contiene "Sigue a mano"

correr volver
verificar "sin ninguna en NO y sin poder medir sale en 3" test "$RC" = 3
verificar "volver corre su única condición" contiene "0 de 1 en SI, 0 en NO, 1 sin medir"

verificar "no quedó nada en la carpeta temporal del servidor" test -z "$(ls -A "$RAIZ/tmp-servidor")"
verificar "no escribió en la PC ni en el servidor" test "$antes" = "$(foto)"

touch "$RAIZ/e2e de prueba"
UC_ENV_E2E_PATH="$RAIZ/e2e de prueba" correr publicar
verificar "con .env.e2e da SI" contiene "[SI] env-e2e"

git -C "$L" -c user.email=t@t -c user.name=t commit -qm "sin subir" --allow-empty
correr publicar
verificar "con un commit sin subir el árbol da NO" contiene "[NO] arbol"
git -C "$L" reset -q --hard HEAD~1

UC_TEST_GH_CAIDO=1 correr publicar
verificar "sin GitHub, las pruebas no se pudieron medir" contiene "[NO SE PUDO] pruebas"

echo x > "$L/suelto"
correr publicar
verificar "con un archivo sin commitear el árbol da NO" contiene "[NO] arbol"
rm "$L/suelto"

UC_TEST_SSH_CAIDO=1 correr publicar
verificar "sin servidor: sale en 3, nunca en 0 ni en 1" test "$RC" = 3
verificar "sin servidor: lo dice" contiene "VEREDICTO publicar: NO SE PUDO"

for modo in publicar volver; do
  UC_TEST_SSH_CORTADO=$modo correr "$modo"
  verificar "$modo, cortado después del veredicto: sale en 3" test "$RC" = 3
  verificar "$modo, cortado después del veredicto: la última línea no dice SI" \
    test "${SALIDA##*$'\n'}" = "VEREDICTO $modo: NO SE PUDO · terminó mal después del veredicto (código 255)"
done

UC_VENV="$RAIZ/no-esta" correr publicar
verificar "sin Python en el servidor sale en 3" test "$RC" = 3

# Lo que algo del servidor escriba en stderr no llega a la pantalla de la PC.
sed -i '/^if __name__ == /i @control("ruido", "x", PUBLICAR)\ndef c_ruido(_ctx):\n    print("valor-sembrado", file=sys.stderr)\n    return SI, "x"\n' \
  "$L/deploy/copiloto/previas_remoto.py"
correr publicar
verificar "corrió el control agregado" contiene "[SI] ruido"
verificar "stderr del servidor no llega a la PC" test "${SALIDA/valor-sembrado/}" = "$SALIDA"

exit "$fallo"
