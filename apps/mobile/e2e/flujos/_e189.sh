# PRUEBA E1.89 (no se mergea): alto del campo con la barra de botones a la vista. Se carga con `source` desde correr-android.sh.
adb shell cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.threebutton || no_pude "no se pudo poner la barra de botones"
sleep 8
adb shell settings put system font_scale "$E189_LETRA"
sleep 3
M="$SALIDA/e189"; mkdir -p "$M"
echo "E189|config|letra=$E189_LETRA|modo=$(adb shell settings get secure navigation_mode | tr -d '\r')|densidad=$(adb shell wm density | tr -d '\r')"
paso() {
  local c="$M/$1"; mkdir -p "$c"
  if (cd "$c" && "$MAESTRO" test --test-output-dir "$c" -e CORREO=completo@copiloto.test -e CLAVE=prueba1234 \
      "$AQUI/flujos/_e189-$1.yaml") >"$c/consola.log" 2>&1; then echo "E189|paso|$1|bien"; else echo "E189|paso|$1|FALLA"; contar_falla "$c"; fi
}
medir() {
  sleep 3
  adb shell uiautomator dump /data/local/tmp/ui.xml >/dev/null 2>&1 || true
  adb shell cat /data/local/tmp/ui.xml >"$M/$1.xml" 2>/dev/null || true
  adb shell dumpsys window displays >"$M/$1.win" 2>/dev/null || true
  python3 -I - "$1" "$M/$1.xml" "$M/$1.win" <<'PY'
import re, sys
r, xml, win = sys.argv[1:]
w = open(win, errors="replace").read()
def fuente(tipo):
    for m in re.finditer(r"InsetsSource[^\n]*type=" + tipo + r"\b[^\n]*", w):
        f = re.search(r"frame=\[(\d+),(\d+)\]\[(\d+),(\d+)\]", m.group(0))
        v = re.search(r"visible=(true|false)", m.group(0))
        if f and v:
            return int(f.group(2)) if v.group(1) == "true" else None
print(f"E189|bordes|{r}|barra_desde={fuente('navigationBars')}|teclado_desde={fuente('ime')}")
nodos = re.findall(r"<node [^>]*>", open(xml, encoding="utf-8", errors="replace").read())
for p in ["chat-composer", "chat-composer-campo", "chat-enviar", "feedback-texto-error", "feedback-pregunta"]:
    for n in nodos:
        if re.search(r'resource-id="%s"' % p, n):
            x1, y1, x2, y2 = map(int, re.search(r'bounds="\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]"', n).groups())
            t = re.search(r' text="([^"]*)"', n).group(1)
            extra = f"|largo={len(t)}|renglon1={'uno-1 ' in t}|renglon12={'uno-12 ' in t}" if p == "chat-composer" else ""
            print(f"E189|medida|{r}|{p}|y={y1}-{y2}|alto={y2-y1}{extra}")
PY
}
foto() {
  adb exec-out screencap -p >"$M/$1.png" 2>/dev/null || return 0
  "$E189_PY" -I -c 'import base64,io,sys
from PIL import Image
im=Image.open(sys.argv[1]).convert("RGB"); im.thumbnail((360,780)); b=io.BytesIO(); im.save(b,"JPEG",quality=60)
print("E189IMG",sys.argv[2],base64.b64encode(b.getvalue()).decode())' "$M/$1.png" "letra$E189_LETRA-$1" || true
}
escribir() { # 12 renglones
  for i in $(seq 1 12); do
    adb shell input text "uno-$i%sesto%ses%sun%stexto%slargo"
    [ "$i" = 12 ] || adb shell input keyevent 66
  done
  sleep 2
}
teclado_abierto() { adb shell dumpsys input_method 2>/dev/null | grep -q "mInputShown=true"; }
cerrar_teclado() { if teclado_abierto; then adb shell input keyevent BACK; sleep 3; fi; }

marcar_comienzo
paso entrar
paso midia; escribir; medir midia-largo; foto midia-largo
cerrar_teclado; medir midia-sin-teclado; foto midia-sin-teclado
adb shell am force-stop "$PAQUETE"; adb shell monkey -p "$PAQUETE" -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1; sleep 15
paso comentarios; escribir; medir antes-de-enviar; foto antes-de-enviar
avion enable; sleep 5
paso enviar; medir rechazado; foto rechazado
cerrar_teclado; medir rechazado-sin-teclado; foto rechazado-sin-teclado
avion disable
adb shell settings put system font_scale 1.0
exit 0
