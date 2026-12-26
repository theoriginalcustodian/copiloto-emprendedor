# TEMPORAL (E1.71): 60 aperturas intercaladas. Se carga con `source` desde correr-android.sh.
#   A: launchApp de Maestro con clearState · B: pm clear, force-stop, am start · C: pm clear, am start
# A los 2 y a los 20 s del pedido: qué está al frente, si vive el proceso y una captura.
actividad="$(adb shell cmd package resolve-activity --brief -a android.intent.action.MAIN \
  -c android.intent.category.LAUNCHER "$PAQUETE" | tr -d '\r' | tail -n 1)"
echo "actividad: $actividad"
[[ "$actividad" == "$PAQUETE/"* ]] || no_pude "no se encontró la actividad de arranque"

observar() { # observar <carpeta> <seg> → deja frente_<seg> y pid_<seg>
  local frente pid
  frente="$(adb shell dumpsys activity activities 2>/dev/null | tr -d '\r' | grep -m1 -E "topResumedActivity" |
    grep -oE '[a-zA-Z0-9_.]+/[a-zA-Z0-9_.$]+' | head -n 1 || true)"
  pid="$(adb shell pidof "$PAQUETE" 2>/dev/null | tr -d '\r' || true)"
  adb exec-out screencap -p >"$1/captura-$2s.png" 2>/dev/null || true
  printf -v "frente_$2" '%s' "${frente:-nada}"
  printf -v "pid_$2" '%s' "${pid:-no}"
}

vistas=""
tope=$((SECONDS + 45 * 60))
hechas=0
grupos=(A B C)
for ((i = 1; i <= 60; i++)); do
  [ "$SECONDS" -lt "$tope" ] || break
  g="${grupos[$(((i - 1) % 3))]}"
  carpeta="$SALIDA/ap$i-$g"
  mkdir -p "$carpeta"
  avion disable
  marcar_comienzo
  adb shell pm clear "$PAQUETE" >/dev/null || no_pude "no se pudieron borrar los datos de la app"
  rm -f "$SALIDA/.cortar"
  grabar "ap$i" &
  grabando_pid=$!
  rc=0
  maestro_pid=""
  pedido=si
  case "$g" in
    A)
      (cd "$carpeta" && "$MAESTRO" test --format junit --output "$carpeta/resultado.xml" \
        --test-output-dir "$carpeta" "$AQUI/medir/abrir.yaml") >"$carpeta/consola.log" 2>&1 &
      maestro_pid=$!
      pedido=no
      while kill -0 "$maestro_pid" 2>/dev/null; do
        reg="$(registro_del_guion)"
        if grep -qE "START u0 .*$PAQUETE/" <<<"$reg"; then pedido=si; break; fi
        sleep 0.3
      done
      reg="$(registro_del_guion)"
      ! grep -qE "START u0 .*$PAQUETE/" <<<"$reg" || pedido=si
      ;;
    B) adb shell "pm clear $PAQUETE; am force-stop $PAQUETE; am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n $actividad" >"$carpeta/consola.log" 2>&1 || rc=$? ;;
    C) adb shell "pm clear $PAQUETE; am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n $actividad" >"$carpeta/consola.log" 2>&1 || rc=$? ;;
  esac
  visto=$SECONDS
  sleep 2
  observar "$carpeta" 2
  while [ $((SECONDS - visto)) -lt 20 ]; do sleep 1; done
  observar "$carpeta" 20
  if [ -n "$maestro_pid" ]; then wait "$maestro_pid" || rc=$?; fi
  cortar_grabacion
  adb shell "rm -f /data/local/tmp/ap$i-*.mp4" >/dev/null 2>&1 || true
  res=ok
  if [ "$rc" != 0 ] || [ "$pedido" != si ] || [[ "$frente_20" != "$PAQUETE/"* ]] || [ "$pid_20" = no ]; then res=FALLA; fi
  if [ "$res" = FALLA ] && [ "$g" = A ] && se_cayo_maestro "$carpeta/consola.log" "$carpeta"; then res=MAESTRO-CAIDO; fi
  hechas=$((hechas + 1))
  echo "APERTURA e=$EMULADOR i=$i g=$g pedido=$pedido rc=$rc frente2=$frente_2 pid2=$pid_2 frente20=$frente_20 pid20=$pid_20 res=$res desde=$desde"
  if [ "$g" = A ]; then
    grep -rhsE --include=maestro.log "(Tap on|Launch app).*(RUNNING|COMPLETED|FAILED)$" "$carpeta" |
      sed "s/^/TOQUE e=$EMULADOR i=$i /" || true
  fi
  if [ "$res" != ok ]; then
    echo "DETALLE FALLA e=$EMULADOR i=$i g=$g"
    contar_falla "$carpeta"
  elif [[ "$vistas" != *"$g"* ]]; then
    vistas+="$g"
    echo "DETALLE REFERENCIA (apertura buena) e=$EMULADOR i=$i g=$g"
    contar_falla "$carpeta"
  fi
done
echo "MEDICION e=$EMULADOR hechas=$hechas de 60"
[ "$hechas" = 60 ]
