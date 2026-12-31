# PRUEBA E1.166 (no se mergea). Se carga con `source` desde correr-android.sh.
M="$SALIDA/e166"; mkdir -p "$M"
for k in window_animation_scale transition_animation_scale animator_duration_scale; do adb shell settings put global $k 1; done
sleep 5
anotar "E166|config|animaciones=$(adb shell settings get global transition_animation_scale | tr -d '\r')|navegacion=$(adb shell settings get secure navigation_mode | tr -d '\r') (0 = tres botones)|$(adb shell wm size | tr -d '\r' | tr '\n' ' ')"
alto="$(adb shell wm size | tr -d '\r' | tail -n1 | grep -oE '[0-9]+$')"
paso() { # paso <guion> <carpeta>
  mkdir -p "$2"
  (cd "$2" && "$MAESTRO" test --test-output-dir "$2" -e API="$SERVIDOR" -e CORREO=completo@copiloto.test -e CLAVE=prueba1234 \
    "$AQUI/flujos/_e166-$1.yaml") >"$2/consola.log" 2>&1
}
leer() { # leer <archivo> <resource-id>
  "$MAESTRO" hierarchy >"$1" 2>/dev/null || true
  python3 -I "$AQUI/flujos/e166_leer.py" "$1" "$2"
}
barra() { adb shell dumpsys window displays | grep -oE 'InsetsSource[^\n]*type=navigationBars[^\n]*' | head -n1 | grep -oE 'visible=(true|false)'; }
teclado() { adb shell dumpsys input_method | grep -c mInputShown=true || true; }

marcar_comienzo
paso entrar "$M/entrar" || { contar_falla "$M/entrar"; no_pude "no se pudo entrar"; }
pasan=0 fallan=0 sin_medir=0 n=0
ms=200
while [ $((pasan + fallan)) -lt 3 ] && [ "$fallan" = 0 ] && [ "$n" -lt 15 ]; do
  n=$((n + 1)); c="$M/vuelta-$n"; marcar_comienzo
  if ! paso chat-teclado "$c"; then sin_medir=$((sin_medir + 1)); anotar "E166|vuelta|$n|${ms}ms|SIN MEDIR: no llegó al chat con teclado"; contar_falla "$c"; continue; fi
  read -r x y _ <<<"$(leer "$c/antes.json" panel-handle)" || true
  if [ -z "${x:-}" ]; then sin_medir=$((sin_medir + 1)); anotar "E166|vuelta|$n|${ms}ms|SIN MEDIR: no está panel-handle"; continue; fi
  adb shell input swipe "$x" "$y" "$x" $((alto - 200)) "$ms"; sleep 3
  b="$(barra)"
  read -r cx cy limites _ <<<"$(leer "$c/abajo.json" chat-composer-tocar)" || true
  asa="$(python3 -I "$AQUI/flujos/e166_leer.py" "$c/abajo.json" panel-handle)"
  if [ -z "${cx:-}" ]; then sin_medir=$((sin_medir + 1)); anotar "E166|vuelta|$n|${ms}ms|SIN MEDIR: no está chat-composer-tocar (el chat no bajó)|asa=$asa"; continue; fi
  adb shell input tap "$cx" "$cy"; sleep 2
  t="$(teclado)"
  if [ "$t" -ge 1 ]; then pasan=$((pasan + 1)); r=PASA; else fallan=$((fallan + 1)); r=FALLA; fi
  anotar "E166|vuelta|$n|${ms}ms|$r|barra_antes_del_toque=$b|campo=$limites|asa=$asa|teclado=$t"
  unset x y cx cy
done
anotar "E166|TOTAL|vueltas=$n|pasan=$pasan|fallan=$fallan|sin_medir=$sin_medir"
exit 0
