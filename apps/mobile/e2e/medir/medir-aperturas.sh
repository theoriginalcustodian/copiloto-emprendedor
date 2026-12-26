# TEMPORAL (E1.71): 40 reaperturas intercaladas con la sesión guardada, sin borrar datos. Se carga con `source` desde correr-android.sh.
#   D: am force-stop y am start · E: botón de inicio, 10 s y am start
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

avion disable
marcar_comienzo
carpeta="$SALIDA/alta"
mkdir -p "$carpeta"
if ! (cd "$carpeta" && "$MAESTRO" test --format junit --output "$carpeta/resultado.xml" --test-output-dir "$carpeta" \
  -e CORREO="reabrir-$EMULADOR-$(date +%s)@copiloto.test" -e CLAVE=prueba1234 "$AQUI/medir/alta.yaml") >"$carpeta/consola.log" 2>&1; then
  contar_falla "$carpeta"
  no_pude "no se pudo entrar antes de medir"
fi
echo "ALTA e=$EMULADOR ok"

arrancar=(adb shell "am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n $actividad")
vistas=""
tope=$((SECONDS + 35 * 60))
hechas=0
nd=0
for ((i = 1; i <= 40; i++)); do
  [ "$SECONDS" -lt "$tope" ] || break
  if ((i % 2)); then g=D; else g=E; fi
  carpeta="$SALIDA/re$i-$g"
  mkdir -p "$carpeta"
  marcar_comienzo
  antes="$(adb shell pidof "$PAQUETE" 2>/dev/null | tr -d '\r' || true)"
  rm -f "$SALIDA/.cortar"
  grabar "re$i" &
  grabando_pid=$!
  rc=0
  case "$g" in
    D)
      adb shell am force-stop "$PAQUETE" || rc=$?
      "${arrancar[@]}" >"$carpeta/consola.log" 2>&1 || rc=$?
      ;;
    E)
      adb shell input keyevent KEYCODE_HOME || rc=$?
      sleep 10
      marcar_fondo="$(adb shell dumpsys activity activities 2>/dev/null | tr -d '\r' | grep -m1 topResumedActivity || true)"
      echo "FONDO e=$EMULADOR i=$i $marcar_fondo"
      "${arrancar[@]}" >"$carpeta/consola.log" 2>&1 || rc=$?
      ;;
  esac
  visto=$SECONDS
  sleep 2
  observar "$carpeta" 2
  while [ $((SECONDS - visto)) -lt 20 ]; do sleep 1; done
  observar "$carpeta" 20
  toques=no-medido
  if [ "$g" = D ]; then
    nd=$((nd + 1))
    if [ "$nd" -le 5 ]; then
      toques=ok
      (cd "$carpeta" && "$MAESTRO" test --format junit --output "$carpeta/resultado.xml" --test-output-dir "$carpeta" \
        "$AQUI/medir/toques.yaml") >"$carpeta/consola.log" 2>&1 || toques=FALLA
      grep -rhsE --include=maestro.log "(Tap on|Assert).*(RUNNING|COMPLETED|FAILED)$" "$carpeta" |
        sed "s/^/TOQUE e=$EMULADOR i=$i /" || true
    fi
  fi
  cortar_grabacion
  adb shell "rm -f /data/local/tmp/re$i-*.mp4" >/dev/null 2>&1 || true
  res=ok
  if [ "$rc" != 0 ] || [ "$toques" = FALLA ] || [[ "$frente_20" != "$PAQUETE/"* ]] || [ "$pid_20" = no ]; then res=FALLA; fi
  hechas=$((hechas + 1))
  echo "APERTURA e=$EMULADOR i=$i g=$g rc=$rc pid_antes=${antes:-no} frente2=$frente_2 pid2=$pid_2 frente20=$frente_20 pid20=$pid_20 toques=$toques res=$res desde=$desde"
  if [ "$res" != ok ]; then
    echo "DETALLE FALLA e=$EMULADOR i=$i g=$g"
    contar_falla "$carpeta"
  elif [[ "$vistas" != *"$g"* ]]; then
    vistas+="$g"
    echo "DETALLE REFERENCIA (apertura buena) e=$EMULADOR i=$i g=$g"
    contar_falla "$carpeta"
  fi
done
echo "MEDICION e=$EMULADOR hechas=$hechas de 40"
[ "$hechas" = 40 ]
