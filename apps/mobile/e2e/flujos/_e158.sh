# PRUEBA E1.158 (no se mergea). Se carga con `source` desde correr-android.sh.
M="$SALIDA/e158"; mkdir -p "$M"
adb shell settings put system font_scale "$E158_LETRA"
"$E158_PY" -I -c 'import sys
from PIL import Image, ImageDraw
im=Image.new("RGB",(720,960),"white"); d=ImageDraw.Draw(im)
for i,t in enumerate(["FERRETERIA DE PRUEBA","Tornillos x 100","TOTAL 12345,67"]): d.text((60,80+60*i),t,fill="black")
im.save(sys.argv[1])' "$M/ticket.png"
adb shell mkdir -p /sdcard/Pictures
adb push "$M/ticket.png" /sdcard/Pictures/ticket.png >/dev/null || no_pude "no se pudo copiar la foto"
adb shell am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file:///sdcard/Pictures/ticket.png >/dev/null
adb shell content call --uri content://media --method scan_volume --arg external_primary >/dev/null 2>&1 || true
foto() {
  adb exec-out screencap -p >"$M/$1.png" 2>/dev/null || return 0
  "$E158_PY" -I -c 'import base64,io,sys
from PIL import Image
im=Image.open(sys.argv[1]).convert("RGB"); im.thumbnail((420,900)); b=io.BytesIO(); im.save(b,"JPEG",quality=60)
t=base64.b64encode(b.getvalue()).decode(); n=len(range(0,len(t),4000))
for i in range(n): print(f"CAPTURA {sys.argv[2]} {i+1}/{n} {t[i*4000:(i+1)*4000]}")' "$M/$1.png" "letra$E158_LETRA-$1" || true
}
fallas=0
paso() {
  local c="$M/$1"; mkdir -p "$c"
  if (cd "$c" && "$MAESTRO" test --test-output-dir "$c" -e API="$SERVIDOR" -e CORREO=completo@copiloto.test -e CLAVE=prueba1234 \
      "$AQUI/flujos/_e158-$1.yaml") >"$c/consola.log" 2>&1; then echo "E158|paso|$1|bien"; else echo "E158|paso|$1|FALLA"; fallas=$((fallas+1)); contar_falla "$c"; fi
  sleep 3; foto "$1"
}
marcar_comienzo
paso gastos
paso gastos-detalle
paso midia
paso chat
echo "E158|TOTAL|letra=$E158_LETRA|fallas=$fallas"
[ "$fallas" = 0 ]; exit $?
