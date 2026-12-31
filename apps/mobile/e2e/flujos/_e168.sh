# PRUEBA E1.168 (no se mergea). Se carga con `source` desde correr-android.sh.
M="$SALIDA/e168"; mkdir -p "$M"
"$E168_PY" -V >/dev/null
adb shell settings put system font_scale 1.3
foto() {
  adb exec-out screencap -p >"$M/$1.png" 2>/dev/null || return 0
  "$E168_PY" -I -c 'import base64,io,sys
from PIL import Image
im=Image.open(sys.argv[1]).convert("RGB"); im.thumbnail((420,900)); b=io.BytesIO(); im.save(b,"JPEG",quality=60)
t=base64.b64encode(b.getvalue()).decode(); n=len(range(0,len(t),4000))
for i in range(n): print(f"CAPTURA {sys.argv[2]} {i+1}/{n} {t[i*4000:(i+1)*4000]}")' "$M/$1.png" "$1" || true
}
fallas=0
paso() {
  local c="$M/$1"; mkdir -p "$c"
  marcar_comienzo
  adb shell pm clear "$PAQUETE" >/dev/null || no_pude "no se pudieron borrar los datos de la app"
  if (cd "$c" && "$MAESTRO" test --test-output-dir "$c" -e API="$SERVIDOR" -e CORREO="$2" -e CLAVE=prueba1234 \
      "$AQUI/flujos/_e168-$1.yaml") >"$c/consola.log" 2>&1; then echo "E168|paso|$1|bien"; else echo "E168|paso|$1|FALLA"; fallas=$((fallas+1)); contar_falla "$c"; fi
  sleep 3; foto "letra13-$1"
}
paso si "e168-si-$(date +%s)@copiloto.test"
paso dos "e168-dos-$(date +%s)@copiloto.test"
paso corregir "e168-cor-$(date +%s)@copiloto.test"
paso boton completo@copiloto.test
echo "E168|TOTAL|fallas=$fallas"
[ "$fallas" = 0 ]; exit $?
