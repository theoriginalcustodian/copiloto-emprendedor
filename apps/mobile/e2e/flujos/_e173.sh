# PRUEBA E1.173 (no se mergea). Se carga con `source` desde correr-android.sh.
M="$SALIDA/e173"; mkdir -p "$M"
echo no_atiende >"$DIR/arca_falla.txt" 2>/dev/null || echo no_atiende | sudo tee "$DIR/arca_falla.txt" >/dev/null
foto() {
  adb exec-out screencap -p >"$M/$1.png" 2>/dev/null || return 0
  "$E173_PY" -I -c 'import base64,io,sys
from PIL import Image
im=Image.open(sys.argv[1]).convert("RGB"); im.thumbnail((540,1170)); b=io.BytesIO(); im.save(b,"JPEG",quality=70)
t=base64.b64encode(b.getvalue()).decode(); n=len(range(0,len(t),4000))
for i in range(n): print(f"CAPTURA {sys.argv[2]} {i+1}/{n} {t[i*4000:(i+1)*4000]}")' "$M/$1.png" "$1" || true
}
fallas=0
# La tarjeta va con letra grande.
adb shell settings put system font_scale 1.3
for nombre in tarjeta; do
  c="$M/$nombre"; mkdir -p "$c"
  marcar_comienzo
  adb shell pm clear "$PAQUETE" >/dev/null || no_pude "no se pudieron borrar los datos de la app"
  if (cd "$c" && "$MAESTRO" test --test-output-dir "$c" -e API="$SERVIDOR" -e CORREO=completo@copiloto.test -e CLAVE=prueba1234 \
      -e DIA="$(date +%d)" -e MES="$(date +%m)" -e ANIO="$(date +%Y)" "$AQUI/flujos/_e173-$nombre.yaml") >"$c/consola.log" 2>&1; then
    echo "E173|$nombre|bien"; else echo "E173|$nombre|FALLA"; fallas=$((fallas+1)); contar_falla "$c"; fi
  sleep 3; foto "$nombre"
done
echo "E173|TOTAL|fallas=$fallas"
[ "$fallas" = 0 ]; exit $?
