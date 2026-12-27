# PRUEBA E1.121 (no se mergea). Se carga con `source` desde correr-android.sh, con el Android y el servidor listos.
M="$SALIDA/e1121"; mkdir -p "$M"

paso() { # paso <nombre> <flujo> <correo> <pedido>
  local c="$M/$1"; mkdir -p "$c"
  if (cd "$c" && "$MAESTRO" test --test-output-dir "$c" -e API="$SERVIDOR" -e CORREO="$3" -e CLAVE=prueba1234 -e PEDIDO="$4" \
      "$AQUI/flujos/$2") >"$c/consola.log" 2>&1; then echo "E1121|paso|$1|bien"; else echo "E1121|paso|$1|FALLA"; contar_falla "$c"; fi
}
volcar() {
  sleep 2
  adb shell uiautomator dump /data/local/tmp/ui.xml >/dev/null 2>&1 || true
  adb shell cat /data/local/tmp/ui.xml >"$M/ui.xml" 2>/dev/null || true
  adb shell dumpsys window displays >"$M/win.txt" 2>/dev/null || true
}
medir() { # medir <rotulo>: bordes de la hoja, los botones, la pestaña, el teclado y la barra
  volcar
  python3 -I - "$1" "$M/ui.xml" "$M/win.txt" <<'PY' | tee -a "$RESUMEN"
import re,sys
r,ui,win=sys.argv[1:]
u=open(ui,errors='replace').read(); w=open(win,errors='replace').read()
for n in re.findall(r'<node [^>]*>',u):
    i=re.search(r'resource-id="([^"]*)"',n).group(1); b=re.search(r'bounds="([^"]*)"',n).group(1)
    if re.search(r'sheet-requiere|pestana|asa|chat-composer$|chat-view|chat-area',i): print(f'E1121|{r}|{i}|{b}')
for m in re.finditer(r'type=(ime|navigationBars|statusBars)[^\n]*?frame=(\[[^\]]*\]\[[^\]]*\])[^\n]*?visible=(\w+)',w):
    print(f'E1121|{r}|ventana {m.group(1)}|{m.group(2)}|visible={m.group(3)}')
print(f'E1121|{r}|hoja en el árbol|{"si" if "sheet-requiere-conexion" in u else "no"}')
PY
  adb shell dumpsys input_method 2>/dev/null | grep -o "mInputShown=[a-z]*" | head -n 1 | sed "s/^/E1121|$1|/" || true
}
foto() { # foto <rotulo>
  adb exec-out screencap -p >"$M/$1.png" 2>/dev/null || return 0
  "$E1121_PY" -I -c 'import base64,io,sys
from PIL import Image
im=Image.open(sys.argv[1]).convert("RGB"); im.thumbnail((360,780)); b=io.BytesIO(); im.save(b,"JPEG",quality=60)
print("E1121IMG",sys.argv[2],base64.b64encode(b.getvalue()).decode())' "$M/$1.png" "$E1121_ROTULO-$1" || true
}
tocar() { # tocar <resource-id>: toque real en el centro, tape lo que tape lo que esté encima
  volcar
  local xy
  xy="$(python3 -I -c 'import re,sys
u=open(sys.argv[1],errors="replace").read()
m=re.search(r"resource-id=\""+sys.argv[2]+r"\"[^>]*bounds=\"\[(\d+),(\d+)\]\[(\d+),(\d+)\]\"",u)
if m: a=list(map(int,m.groups())); print((a[0]+a[2])//2,(a[1]+a[3])//2)' "$M/ui.xml" "$1")"
  if [ -n "$xy" ]; then echo "E1121|toque|$1|$xy"; adb shell input tap $xy; sleep 4; else echo "E1121|toque|$1|NO ESTÁ"; fi
}

for servicio in gmail mp; do
  if [ "$servicio" = gmail ]; then pedido='mandale un mail'; else pedido='pasame un link de pago por 5000'; fi
  marcar_comienzo
  adb shell wm size reset; adb shell wm density reset; adb shell settings put system font_scale 1.0
  adb shell pm clear "$PAQUETE" >/dev/null || no_pude "no se pudieron borrar los datos de la app"
  correo="e1121-$servicio-$(date +%s)@copiloto.test"
  paso "$servicio-alta" _alta.yaml "$correo" "$pedido"
  adb shell am force-stop "$PAQUETE"
  if [ "$E1121_PANTALLA" = chica ]; then
    adb shell wm size 1080x1920; adb shell wm density 480; adb shell settings put system font_scale 1.3
  fi
  sleep 3
  echo "E1121|config|$(adb shell wm size | tr -d '\r' | tr '\n' ' ')$(adb shell wm density | tr -d '\r' | tr '\n' ' ')letra=$(adb shell settings get system font_scale | tr -d '\r')"

  paso "$servicio-pedir" _e1121-pedir.yaml "$correo" "$pedido"
  medir "$servicio-con-teclado"; foto "$servicio-con-teclado"
  # El texto se desplaza adentro de la hoja: deslizar por encima de los botones.
  y="$(python3 -I -c 'import re,sys
m=re.search(r"resource-id=\"sheet-requiere-conexion-ahora-no\"[^>]*bounds=\"\[\d+,(\d+)\]",open(sys.argv[1],errors="replace").read())
print(m.group(1) if m else "")' "$M/ui.xml")"
  if [ -n "$y" ]; then adb shell input swipe 540 $((y - 60)) 540 $((y - 400)) 400; sleep 2; foto "$servicio-desplazada"; fi
  if [[ "$(adb shell dumpsys input_method 2>/dev/null)" == *mInputShown=true* ]]; then adb shell input keyevent BACK; sleep 4; fi
  medir "$servicio-sin-teclado"; foto "$servicio-sin-teclado"
  tocar sheet-requiere-conexion-ahora-no; medir "$servicio-ahora-no-sin-teclado"

  paso "$servicio-otra" _e1121-otra.yaml "$correo" "$pedido"
  medir "$servicio-antes-de-ahora-no"; tocar sheet-requiere-conexion-ahora-no
  medir "$servicio-tras-ahora-no-con-teclado"; foto "$servicio-tras-ahora-no"

  paso "$servicio-otra2" _e1121-otra.yaml "$correo" "$pedido"
  medir "$servicio-antes-de-conectar"; tocar sheet-requiere-conexion-conectar
  medir "$servicio-tras-conectar"; foto "$servicio-tras-conectar"
  registro_del_guion | grep -E "START u0 .*dat=" | tail -n 3 || true
done
adb shell wm size reset; adb shell wm density reset; adb shell settings put system font_scale 1.0
