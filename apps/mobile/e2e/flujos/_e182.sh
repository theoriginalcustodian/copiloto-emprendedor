# PRUEBA E1.182 (no se mergea). Se carga con `source` desde correr-android.sh.
M="$SALIDA/e182"; mkdir -p "$M"
foto() {
  adb exec-out screencap -p >"$M/$1.png" 2>/dev/null || return 0
  "$E182_PY" -I -c 'import base64,io,sys
from PIL import Image
im=Image.open(sys.argv[1]).convert("RGB"); im.thumbnail((540,1170)); b=io.BytesIO(); im.save(b,"JPEG",quality=70)
t=base64.b64encode(b.getvalue()).decode(); n=len(range(0,len(t),4000))
for i in range(n): print(f"CAPTURA {sys.argv[2]} {i+1}/{n} {t[i*4000:(i+1)*4000]}")' "$M/$1.png" "$1" || true
}
UC_ENTORNO_DIR="$DIR" UC_ENTORNO_WEB_PORT="$PUERTO" python3 "$AQUI/flujos/_e182-sembrar.py" "$AQUI" || no_pude "no se pudo sembrar"
fallas=0
paso() { # paso <nombre> <guion>
  local c="$M/$1"; mkdir -p "$c"
  marcar_comienzo
  if (cd "$c" && "$MAESTRO" test --test-output-dir "$c" -e API="$SERVIDOR" -e CORREO=completo@copiloto.test -e CLAVE=prueba1234 \
      "$AQUI/flujos/$2") >"$c/consola.log" 2>&1; then
    echo "E182|$1|bien"; else echo "E182|$1|FALLA"; fallas=$((fallas+1)); contar_falla "$c"; fi
  sleep 2; foto "$1"
}
for letra in 1.0 1.3; do
  adb shell settings put system font_scale "$letra"
  adb shell pm clear "$PAQUETE" >/dev/null || no_pude "no se pudieron borrar los datos de la app"
  paso "lista1-$letra" _e182-lista.yaml
  paso "lista2-$letra" _e182-bajar.yaml
  paso "resumen1-$letra" _e182-reintentar.yaml
  paso "resumen2-$letra" _e182-bajar.yaml
done
echo "E182|TOTAL|fallas=$fallas"
[ "$fallas" = 0 ]; exit $?
