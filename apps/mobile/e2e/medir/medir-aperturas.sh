# TEMPORAL (E1.71): 30 reaperturas con la sesión guardada, sin borrar datos. Se carga con `source` desde correr-android.sh.
#   Sólo D: am force-stop y am start. Al primer am_crash, la traza entera.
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
volcar() { # todo lo de la primera caída, con la traza
  echo "::group::primera caída e=$EMULADOR: registro de caídas completo"
  adb logcat -d -b crash 2>/dev/null || true
  echo "::endgroup::"
  echo "::group::primera caída e=$EMULADOR: 200 líneas anteriores"
  adb logcat -d -b main,system,events,crash 2>/dev/null | grep -m1 -B200 -E "am_crash.*$PAQUETE" || true
  echo "::endgroup::"
  echo "::group::primera caída e=$EMULADOR: tombstone"
  adb root >/dev/null 2>&1 || true
  adb wait-for-device
  adb shell 'ls -l /data/tombstones; f=$(ls -t /data/tombstones/* | grep -v "\.pb$" | head -n 1); head -n 400 "$f"' 2>&1 || true
  adb unroot >/dev/null 2>&1 || true
  adb wait-for-device
  echo "::endgroup::"
}

volcada=no
caidas=0
tope=$((SECONDS + 38 * 60))
hechas=0
for ((i = 1; i <= 30; i++)); do
  [ "$SECONDS" -lt "$tope" ] || break
  carpeta="$SALIDA/re$i-D"
  mkdir -p "$carpeta"
  marcar_comienzo
  rm -f "$SALIDA/.cortar"
  grabar "re$i" &
  grabando_pid=$!
  rc=0
  adb shell am force-stop "$PAQUETE" || rc=$?
  "${arrancar[@]}" >"$carpeta/consola.log" 2>&1 || rc=$?
  visto=$SECONDS
  sleep 2
  observar "$carpeta" 2
  while [ $((SECONDS - visto)) -lt 20 ]; do sleep 1; done
  observar "$carpeta" 20
  cortar_grabacion
  adb shell "rm -f /data/local/tmp/re$i-*.mp4" >/dev/null 2>&1 || true
  res=ok
  if [ "$rc" != 0 ] || [[ "$frente_20" != "$PAQUETE/"* ]] || [ "$pid_20" = no ]; then res=FALLA; fi
  reg="$(registro_del_guion)"
  if grep -qE "am_crash.*$PAQUETE" <<<"$reg"; then res=CAIDA; caidas=$((caidas + 1)); fi
  hechas=$((hechas + 1))
  echo "APERTURA e=$EMULADOR i=$i g=D rc=$rc frente2=$frente_2 pid2=$pid_2 frente20=$frente_20 pid20=$pid_20 res=$res desde=$desde"
  if [ "$res" != ok ]; then
    echo "DETALLE FALLA e=$EMULADOR i=$i"
    contar_falla "$carpeta"
    if [ "$res" = CAIDA ] && [ "$volcada" = no ]; then
      volcada=si
      volcar
    fi
  fi
done
echo "MEDICION e=$EMULADOR hechas=$hechas de 30 caidas=$caidas"
[ "$hechas" = 30 ]
