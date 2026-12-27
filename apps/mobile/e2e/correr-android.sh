#!/usr/bin/env bash
# correr-android.sh <apk> [etiqueta] — corre los recorridos en un Android virtual ya prendido, contra el
# servidor de prueba ya levantado con UC_ENTORNO_HOST_PUBLICO=10.0.2.2. Cómo se usa: README.md de esta carpeta.
#   0  corrieron todos los que hay con esa etiqueta y pasaron
#   1  falló alguno, o corrieron menos de los que hay (ninguno, también)
#   2  no se pudo preparar la corrida
set -euo pipefail

AQUI="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIR="${UC_ENTORNO_DIR:-/tmp/uc-entorno-prueba}"
PUERTO="${UC_ENTORNO_WEB_PORT:-18099}"
SERVIDOR="http://127.0.0.1:$PUERTO" # lo usan los guiones desde esta máquina (api.js); la app usa 10.0.2.2
PAQUETE=app.copiloto.emprendedor.e2e
PRODUCCION=app.copiloto.emprendedor
ESPERA_RED_S="${ESPERA_RED_S:-30}"

no_pude() { echo "correr-android: $*" >&2; exit 2; }

[ $# -ge 1 ] && [ $# -le 2 ] || no_pude "uso: $0 <apk> [etiqueta]"
APK="$1"
ETIQUETA="${2:-}"
[[ "$ETIQUETA" =~ ^[a-z-]*$ ]] || no_pude "la etiqueta sólo lleva minúsculas y guiones"

# ---------------------------------------------------------------- qué se corre
# Un guion por archivo sin `_` adelante, también los de `solo-android`.
guiones=()
for f in "$AQUI"/flujos/[!_]*.yaml; do
  etiquetas="$(sed -n 's/^tags: *\[\(.*\)\] *$/,\1,/p' "$f" | tr -d ' ')"
  [ -z "$ETIQUETA" ] || [[ "$etiquetas" == *",$ETIQUETA,"* ]] || continue
  guiones+=("$(basename "$f")")
done
esperados=${#guiones[@]}
[ "$esperados" -gt 0 ] || { echo "correr-android: no hay ningún guion con la etiqueta «$ETIQUETA»: 0 corridos" >&2; exit 1; }

source "$AQUI/preparar-maestro.sh"
export MAESTRO_DRIVER_STARTUP_TIMEOUT=180000

SALIDA="${UC_E2E_SALIDA:-$(mktemp -d /tmp/odobi-recorridos-XXXXXX)}"
mkdir -p "$SALIDA"
SALIDA="$(cd "$SALIDA" && pwd)"
RESUMEN="$SALIDA/resumen.md"
: >"$RESUMEN"
anotar() { echo "$*" | tee -a "$RESUMEN"; }

grabando_pid=""
preparado=0
cortar_grabacion() { # para la grabación en curso y espera a que el archivo quede cerrado
  [ -n "$grabando_pid" ] || return 0
  : >"$SALIDA/.cortar"
  while kill -0 "$grabando_pid" 2>/dev/null; do
    adb shell pkill -INT screenrecord >/dev/null 2>&1 || true
    sleep "${PAUSA_S:-1}"
  done
  wait "$grabando_pid" 2>/dev/null || true
  grabando_pid=""
}
al_salir() {
  cortar_grabacion
  rm -f "$SALIDA/.cortar"
  if [ "$preparado" = 1 ]; then
    adb shell cmd connectivity airplane-mode disable >/dev/null 2>&1 || true
    adb logcat -d >"$SALIDA/logcat.txt" 2>&1 || true
  fi
  mkdir -p "$SALIDA/servidor"
  # Sólo los registros: al lado hay archivos con las claves inventadas.
  cp "$DIR"/*.log "$SALIDA/servidor/" 2>/dev/null || true
  [ -z "${GITHUB_STEP_SUMMARY:-}" ] || cat "$RESUMEN" >>"$GITHUB_STEP_SUMMARY" || true
}
trap al_salir EXIT
trap 'exit 2' INT TERM

# ---------------------------------------------------------------- el aparato, la app y la red
command -v adb >/dev/null || no_pude "no está adb"
[ "$(adb get-state 2>/dev/null || true)" = device ] || no_pude "no hay ningún aparato"
preparado=1
[ -f "$APK" ] || no_pude "no está el APK: $APK"
adb install -r "$APK" >"$SALIDA/instalar.log" 2>&1 || no_pude "no se pudo instalar el APK: $SALIDA/instalar.log"

paquetes="$(adb shell pm list packages | tr -d '\r')" || no_pude "no se pudo listar lo instalado"
# Línea entera: un nombre empieza igual que el otro.
grep -qx "package:$PAQUETE" <<<"$paquetes" || no_pude "no quedó instalada $PAQUETE"
! grep -qx "package:$PRODUCCION" <<<"$paquetes" || no_pude "está instalada la app de producción ($PRODUCCION): se corre en un aparato limpio"

mio="$(sed -n 's/^UC_ENTORNO_ID=//p' "$DIR/app.env" 2>/dev/null || true)"
[ -n "$mio" ] || no_pude "no hay un servidor de prueba levantado en $DIR"
contesta="$(curl -s --noproxy '*' --max-time 10 "$SERVIDOR/_prueba/id" || true)"
[[ "$contesta" == *"\"$mio\""* ]] || no_pude "lo que contesta en el puerto $PUERTO no es el servidor de prueba de $DIR"

adb shell 'command -v nc' >/dev/null 2>&1 || no_pude "el Android no trae nc: no se puede comprobar la red"
# Desde el Android. Sin el `sleep`, nc cierra antes de leer la respuesta.
contesta_al_android() {
  local r
  r="$(adb shell "(printf 'GET /_prueba/id HTTP/1.0\r\nHost: 10.0.2.2\r\n\r\n'; sleep 3) | timeout 8 nc 10.0.2.2 $PUERTO" 2>/dev/null || true)"
  [[ "$r" == *"\"$mio\""* ]]
}
esperar_red() { # esperar_red si|no
  local hasta=$((SECONDS + ESPERA_RED_S))
  while :; do
    if contesta_al_android; then [ "$1" = si ] && return 0; else [ "$1" = no ] && return 0; fi
    [ "$SECONDS" -lt "$hasta" ] || return 1
    sleep "${PAUSA_S:-1}"
  done
}
avion() { adb shell cmd connectivity airplane-mode "$1" >/dev/null || no_pude "no se pudo cambiar el modo avión"; }

esperar_red si || no_pude "el Android no llega al servidor de prueba (10.0.2.2:$PUERTO)"
avion enable
esperar_red no || no_pude "con el modo avión el servidor sigue contestando: el modo avión no corta"
avion disable
esperar_red si || no_pude "después del modo avión el servidor no vuelve a contestar"

adb shell settings put secure show_ime_with_hard_keyboard 1 >/dev/null || no_pude "no se pudo prender el teclado en pantalla"
# La app va a pantalla completa y la primera vez Android la tapa con un cartel propio («Viewing full screen»).
adb shell settings put secure immersive_mode_confirmations confirmed >/dev/null || no_pude "no se pudo sacar el cartel de pantalla completa"
# Con el tamaño de fábrica, lo de la apertura ya se perdió cuando un guion falla un minuto después.
adb logcat -b main,system,events,crash -G 16M >/dev/null 2>&1 || echo "correr-android: no se pudo agrandar el registro de Android" >&2
anotar "## Recorridos en Android"
anotar "- Pantalla: $(adb shell wm size | tr -d '\r' | tr '\n' ' ') · $(adb shell wm density | tr -d '\r' | tr '\n' ' ')"
[ -z "${MINUTOS_COMPILAR:-}" ] || anotar "- Compilar: $MINUTOS_COMPILAR min"
[ -z "${INICIO_EMULADOR:-}" ] || anotar "- Prender el Android: $((($(date +%s) - INICIO_EMULADOR + 30) / 60)) min"

# ---------------------------------------------------------------- video
# `screenrecord` corta a los 3 minutos: se graba en partes hasta que se pide cortar.
MAX_PARTES=30 # más de lo que entra en el tope del trabajo: ningún bucle queda sin fin
grabar() { # grabar <nombre>
  local n=1
  while [ "$n" -le "$MAX_PARTES" ]; do
    adb shell screenrecord --size 540x1170 --bit-rate 1500000 --time-limit 170 "/data/local/tmp/$1-$n.mp4" >/dev/null 2>&1 || break
    [ ! -e "$SALIDA/.cortar" ] || break
    n=$((n + 1))
  done
}
traer_video() { # traer_video <nombre> <carpeta> → falla si no hay ninguna parte sana o alguna está rota
  local n=1 mal=0 parte
  while [ "$n" -le "$MAX_PARTES" ] && adb shell "[ -e /data/local/tmp/$1-$n.mp4 ]" >/dev/null 2>&1; do
    parte="$2/video-$n.mp4"
    adb pull "/data/local/tmp/$1-$n.mp4" "$parte" >/dev/null 2>&1 || mal=1
    [ -s "$parte" ] && grep -aq moov "$parte" || mal=1
    adb shell rm -f "/data/local/tmp/$1-$n.mp4" >/dev/null 2>&1 || true
    n=$((n + 1))
  done
  [ "$n" -gt 1 ] && [ "$mal" = 0 ]
}

# ---------------------------------------------------------------- de a uno
# Caídas de Maestro (no de la app): ese guion se repite una vez. Una comprobación que falla, nunca.
CAIDA='AndroidDriverTimeoutException|Maestro Android driver did not start up in time|AndroidInstrumentationSetupFailure|Maestro instrumentation could not be initialized'
se_cayo_maestro() { # se_cayo_maestro <consola> <carpeta>
  grep -qsE "$CAIDA" "$1" || grep -rqsE --include=maestro.log "$CAIDA" "$2"
}

correr() { # correr <archivo> <intento>
  local nombre="${1%.yaml}" carpeta correo
  carpeta="$SALIDA/$nombre-$2"
  correo="$nombre-$(date +%s)@copiloto.test"
  mkdir -p "$carpeta"
  # Desde su carpeta: ahí quedan las capturas del guion.
  (cd "$carpeta" && "$MAESTRO" test \
    --format junit --output "$carpeta/resultado.xml" --test-output-dir "$carpeta" \
    -e API="$SERVIDOR" -e CORREO="$correo" -e CLAVE=prueba1234 \
    -e DIA="$(date +%d)" -e MES="$(date +%m)" -e ANIO="$(date +%Y)" \
    "$AQUI/flujos/$1") >"$carpeta/consola.log" 2>&1
}

desde=""
# Con el reloj del aparato, que es el del registro (en UTC; Maestro escribe la hora de acá).
marcar_comienzo() {
  desde="$(adb shell "date '+%m-%d %H:%M:%S.000'" | tr -d '\r')" || no_pude "no se pudo leer la hora del aparato"
}
registro_del_guion() { adb logcat -d -b main,system,events,crash ${desde:+-T "$desde"} 2>/dev/null || true; }

# La nube no baja los archivos de la corrida: lo necesario para entender una falla va también al registro.
contar_falla() { # contar_falla <carpeta>
  echo "::group::falla en $(basename "$1")"
  tail -n 40 "$1/consola.log" || true
  grep -rhsE --include=maestro.log "CommandFailed|Exception:" "$1" | tail -n 15 || true
  echo "Últimos pasos:"
  grep -rhsE --include=maestro.log "(RUNNING|COMPLETED|FAILED)$" "$1" | tail -n 15 || true
  # Sin el punto no se sabe si un toque cayó donde se esperaba.
  echo "Toques:"
  grep -rhs --include=maestro.log "Tapping at" "$1" | tail -n 15 || true
  adb shell uiautomator dump /data/local/tmp/ui.xml >/dev/null 2>&1 || true
  echo "Caídas y cierres de la app:"
  registro_del_guion | grep -E "FATAL EXCEPTION|AndroidRuntime|ANR in|lowmemorykiller|Process .*$PAQUETE.*has died|Force stopping $PAQUETE" | tail -n 25 || true
  # Una caída nativa (se cierra sola, sin «FATAL EXCEPTION»): qué señal y en qué librería.
  echo "Caída nativa:"
  registro_del_guion |
    grep -E "am_crash|F libc *:|F DEBUG *:.*(signal |Abort message|Cmdline|>>>|backtrace|#[0-9]+ +pc )" |
    head -n 50 || true
  # Si la app no quedó en pantalla: ¿Android recibió el pedido de abrirla?, ¿arrancó el proceso?, ¿quién lo cerró?
  echo "Cómo abrió la app:"
  registro_del_guion |
    grep -E "(ActivityTaskManager|ActivityManager|WindowManager|am_[a-z_]+|wm_[a-z_]+) *:.*$PAQUETE|(START|wm_set_resumed_activity|wm_task_to_front).*(HOME|launcher3)" >"$1/apertura.txt" || true
  local ultima
  ultima="$(grep -nE "START u0 .*cmp=$PAQUETE/" "$1/apertura.txt" | tail -n 1 | sed 's/:.*//' || true)"
  # Un guion puede abrir la app más de una vez: importa la última, con lo que pasó justo antes.
  tail -n "+$((${ultima:-1} > 15 ? ultima - 15 : 1))" "$1/apertura.txt" | head -n 60 || true
  echo "Al frente, y si la app sigue viva:"
  adb shell dumpsys activity activities 2>/dev/null | grep -E "topResumedActivity|ResumedActivity:" | head -n 4 || true
  echo "proceso de la app: $(adb shell pidof "$PAQUETE" 2>/dev/null | tr -d '\r' || true)"
  # Primero la foto y el estado del teclado y de la entrada, antes de tocar nada.
  adb exec-out screencap -p >"$1/falla.png" 2>/dev/null || true
  echo "Teclado (E1.108):"
  adb shell dumpsys input_method 2>/dev/null |
    grep -E "mInputShown|mShowRequested|mWindowVisible|mIsInputViewShown|mServedView=|mCurFocusedWindow=|mImeWindowVis" | head -n 12 || true
  adb shell dumpsys window 2>/dev/null |
    grep -E "mCurrentFocus|mImeInputTarget|mImeLayeringTarget|type=ime|mImeShowing" | head -n 12 || true
  adb shell dumpsys window windows 2>/dev/null |
    awk '/Window #.*InputMethod/{p=1;n=0} p{print; if(++n>30)p=0}' |
    grep -E "Window #|Frames|mFrame|frame=|isOnScreen|isVisible|mHasSurface|touchable region" | head -n 12 || true
  echo "Entrada (E1.108):"
  adb shell dumpsys input 2>/dev/null | awk '/RecentQueue/{p=1;n=0} p{print; if(++n>14)p=0}' | head -n 16 || true
  adb shell dumpsys input 2>/dev/null | grep -E "name=.*(InputMethod|$PAQUETE)" | head -n 8 || true
  [ -z "${E108_PY:-}" ] || "$E108_PY" -I -c 'import base64,io,sys
from PIL import Image
im=Image.open(sys.argv[1]).convert("RGB"); im.thumbnail((360,780)); b=io.BytesIO(); im.save(b,"JPEG",quality=55)
print("E108IMG",sys.argv[2],base64.b64encode(b.getvalue()).decode())' "$1/falla.png" "$(basename "$1")" || true
  echo "Contador (E1.108):"
  adb shell cat /data/local/tmp/ui.xml 2>/dev/null | grep -oE '<node[^>]*(e108|r=[0-9]+ xy=)[^>]*>' | head -n 3 || true
  echo "En pantalla:"
  adb shell cat /data/local/tmp/ui.xml 2>/dev/null |
    grep -oE '(resource-id|text|content-desc)="[^"]+"' | head -n 60 || true
  echo "::endgroup::"
}

# ---------------------------------------------------------------- PRUEBA E1.112 (no se mergea)
if [ -n "${E112_MODO:-}" ]; then
  E="$SALIDA/e112"
  mkdir -p "$E"
  if [ "$E112_MODO" = gestos ]; then sufijo=gestural modo_esperado=2; else sufijo=threebutton modo_esperado=0; fi
  adb shell cmd overlay enable-exclusive --category "com.android.internal.systemui.navbar.$sufijo" || no_pude "no se pudo cambiar el modo de navegación"
  sleep 8
  modo="$(adb shell settings get secure navigation_mode | tr -d '\r')"
  anotar "- E112 navegación pedida: $E112_MODO · navigation_mode=$modo"
  [ "$modo" = "$modo_esperado" ] || no_pude "el modo de navegación no cambió"
  anotar "- E112 escalas de animación: $(for k in window_animation_scale transition_animation_scale animator_duration_scale; do printf '%s=%s ' "$k" "$(adb shell settings get global "$k" | tr -d '\r')"; done)"

  # El vigía corre adentro del Android y anota cada cambio de la barra, el teclado y el foco.
  cat >"$E/vigia.sh" <<'VIGIA'
prev=""
while :; do
  d=$( (dumpsys window displays | grep -E "type=navigationBars|Transient|mForcedShow|mCurrentFocus"
        dumpsys input_method | grep -m1 -oE "mInputShown=(true|false)"
        dumpsys window NavigationBar0 | grep -E "mViewVisibility|isOnScreen|isVisible") 2>/dev/null |
      sed 's/^ *//;s/  */ /g' | sort -u | tr '\n' ';')
  if [ "$d" != "$prev" ]; then echo "$(date +%s.%N) $d"; prev="$d"; fi
  sleep 0.4
done
VIGIA
  adb push "$E/vigia.sh" /data/local/tmp/vigia.sh >/dev/null
  adb shell 'sh /data/local/tmp/vigia.sh >/data/local/tmp/vigia.log 2>&1' &
  vigia_pid=$!

  interaccion() { adb logcat -d -v epoch -b events 2>/dev/null | grep -E "input_interaction|input_focus|wm_set_resumed" || true; }
  volcar() { # volcar <rotulo>: los cuatro datos, tal como los da Android
    echo "::group::E112 volcado $1"
    echo "hora $(adb shell date +%s.%N | tr -d '\r')"
    echo "-- window displays"
    adb shell dumpsys window displays 2>/dev/null | grep -E "type=navigationBars|type=ime|Transient|mForced|InsetsPolicy|nav:|mCurrentFocus|mImeInputTarget|mImeLayeringTarget" | head -n 40 || true
    echo "-- window NavigationBar0"
    adb shell dumpsys window NavigationBar0 2>/dev/null | grep -E "Window #|mViewVisibility|isOnScreen|isVisible|mHasSurface|Frames|frame=|mAttrs" | head -n 20 || true
    echo "-- teclado"
    adb shell dumpsys input_method 2>/dev/null | grep -E "mInputShown|mShowRequested|mImeWindowVis" | head -n 6 || true
    echo "-- statusbar"
    adb shell dumpsys statusbar 2>/dev/null | grep -iE "transient|navigation|mTransientState|appearance|behavior" | head -n 20 || true
    echo "-- input"
    adb shell dumpsys input 2>/dev/null | grep -E "name=.*(NavigationBar|InputMethod|$PAQUETE|edge-swipe)|FocusedWindows" | head -n 14 || true
    adb shell dumpsys input 2>/dev/null | grep -A8 "RecentQueue" | head -n 10 || true
    echo "-- eventos"
    interaccion | tail -n 8
    echo "::endgroup::"
  }
  contador() { # escribe en <carpeta>/ui.xml lo que hay en pantalla y muestra el contador y el campo
    adb shell uiautomator dump /data/local/tmp/ui.xml >/dev/null 2>&1 || true
    adb shell cat /data/local/tmp/ui.xml >"$1/ui.xml" 2>/dev/null || true
    grep -oE 'text="mb=[^"]*"' "$1/ui.xml" | head -n 1 || true
    grep -oE '<node[^>]*chat-composer"[^>]*>' "$1/ui.xml" | grep -oE ' text="[^"]*"' | head -n 1 || true
  }
  teclado_abierto() { adb shell dumpsys input_method 2>/dev/null | grep -q "mInputShown=true"; }
  centro() { # centro <id> <ui.xml> → "x y"
    grep -oE "<node[^>]*resource-id=\"$1\"[^>]*>" "$2" | head -n 1 | grep -oE 'bounds="\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]"' |
      grep -oE '[0-9]+' | tr '\n' ' ' | awk '{printf "%d %d", ($1+$3)/2, ($2+$4)/2}'
  }

  # -------- control: la barra a propósito y un envío bueno
  marcar_comienzo
  adb shell pm clear "$PAQUETE" >/dev/null || no_pude "no se pudieron borrar los datos de la app"
  mkdir -p "$E/control"
  if ! correr e108-b.yaml control; then contar_falla "$SALIDA/e108-b-control"; no_pude "no se pudo preparar el control"; fi
  echo "E112 control: teclado abierto al terminar de escribir: $(teclado_abierto && echo si || echo no)"
  if teclado_abierto; then adb shell input keyevent BACK; fi
  sleep 6
  echo "E112 control ANTES: $(contador "$E/control" | tr '\n' ' ')"
  read -r bx by <<<"$(centro chat-enviar "$E/control/ui.xml")"
  [ -n "${by:-}" ] || no_pude "control: no está el botón Enviar"
  echo "E112 control: Enviar en ($bx, $by)"
  volcar "control-barra-oculta"
  adb shell "input swipe 540 2338 540 2100 150; sleep 0.5; date +%s.%N; input tap $bx $by" | tr -d '\r' | sed 's/^/E112 control toque en /'
  volcar "control-barra-a-proposito"
  contador "$E/control" >"$E/control/despues.txt"
  echo "E112 control DESPUÉS: $(tr '\n' ' ' <"$E/control/despues.txt")"
  if grep -q 2750 "$E/control/despues.txt"; then
    anotar "- E112 control: con la barra a propósito el toque NO llegó (el texto quedó en el campo)"
    sleep 8
    echo "E112 control: barra después de 8 s: $(adb shell tail -n 1 /data/local/tmp/vigia.log | tr -d '\r')"
    echo "E112 control: toco el campo (abre el teclado) y lo cierro"
    read -r cx cy <<<"$(centro chat-composer "$E/control/ui.xml")"
    adb shell input tap "$cx" "$cy"; sleep 3
    volcar "control-con-teclado"
    if teclado_abierto; then adb shell input keyevent BACK; fi
    sleep 6
    volcar "control-teclado-cerrado"
    echo "E112 control ANTES del envío bueno: $(contador "$E/control" | tr '\n' ' ')"
    read -r bx by <<<"$(centro chat-enviar "$E/control/ui.xml")"
    adb shell input tap "$bx" "$by"; sleep 1
    volcar "control-envio-bueno"
    echo "E112 control DESPUÉS del envío bueno: $(contador "$E/control" | tr '\n' ' ')"
  else
    adb shell tail -n 30 /data/local/tmp/vigia.log | tr -d '\r' | cut -c1-600
    anotar "- E112 control: con la barra a propósito el toque SÍ llegó (o no quedó el campo)"
    [ "$E112_MODO" = gestos ] || no_pude "el control no reprodujo la falla: se corta acá"
  fi

  echo "::group::E112 vigía durante el control"
  adb shell tail -n 40 /data/local/tmp/vigia.log | tr -d '\r' | cut -c1-900 || true
  echo "::endgroup::"

  # -------- vueltas
  fin=$((SECONDS + ${E112_MIN:-60} * 60))
  fallas=0
  n=0
  buena_volcada=0
  while [ "$n" -lt "${E112_VUELTAS:-24}" ] && [ "$SECONDS" -lt "$fin" ]; do
    n=$((n + 1))
    marcar_comienzo
    adb shell pm clear "$PAQUETE" >/dev/null || no_pude "no se pudieron borrar los datos de la app"
    adb logcat -b events -c >/dev/null 2>&1 || true
    carpeta="$SALIDA/e108-a-$n"
    rc=0
    correr e108-a.yaml "$n" || rc=$?
    interaccion >"$carpeta/interaccion.log"
    adb shell cat /data/local/tmp/vigia.log >"$carpeta/vigia.log" 2>/dev/null || true
    echo "$rc" >"$carpeta/rc"
    contador "$carpeta" >/dev/null
    if [ "$rc" != 0 ]; then
      fallas=$((fallas + 1))
      volcar "falla-vuelta-$n"
      [ "$fallas" -gt 5 ] && export E108_PY=""
      contar_falla "$carpeta"
    elif [ "$buena_volcada" = 0 ]; then
      buena_volcada=1
      volcar "envio-bueno-vuelta-$n"
    fi
    python3 -I "$AQUI/contar-e108.py" "$E112_MODO" "$carpeta" || true
    anotar "- E112 vuelta $n: $([ "$rc" = 0 ] && echo PASA || echo FALLA)"
  done
  kill "$vigia_pid" 2>/dev/null || true
  python3 -I "$AQUI/contar-e108.py" "$E112_MODO" "$SALIDA"/e108-a-* --total | tee -a "$RESUMEN"
  anotar "correr-android E112: $n vueltas, $fallas con falla, modo $E112_MODO"
  exit 0
fi

corridos=0
fallados=()
repetidos=()
for guion in "${guiones[@]}"; do
  nombre="${guion%.yaml}"
  inicio=$SECONDS
  avion disable
  marcar_comienzo
  adb shell pm clear "$PAQUETE" >/dev/null || no_pude "no se pudieron borrar los datos de la app"
  rm -f "$SALIDA/.cortar"
  grabar "$nombre" &
  grabando_pid=$!
  rc=0
  carpeta="$SALIDA/$nombre-1"
  correr "$guion" 1 || rc=$?
  if [ "$rc" != 0 ] && se_cayo_maestro "$carpeta/consola.log" "$carpeta"; then
    repetidos+=("$nombre")
    avion disable
    marcar_comienzo
    adb shell pm clear "$PAQUETE" >/dev/null || no_pude "no se pudieron borrar los datos de la app"
    rc=0
    carpeta="$SALIDA/$nombre-2"
    correr "$guion" 2 || rc=$?
  fi
  cortar_grabacion
  detalle=""
  [ "$rc" = 0 ] || contar_falla "$carpeta"
  # PRUEBA E1.108: los contadores salen siempre, y junto a ellos cuándo se abrió y cerró el teclado.
  grep -rhsE "E108\|" "$carpeta" | sed 's/.*E108|/E108|/' | grep "|r=" | awk '!visto[$0]++' >"$carpeta/e108.log" || true
  cat "$carpeta/e108.log"
  registro_del_guion | grep -E "ImeTracker.*(onShown|onHidden|onRequest)" | tail -n 60 >"$carpeta/ime.log" || true
  if grep -q "|fallo|" "$carpeta/e108.log"; then
    echo "::group::E108 pasos y toques de $(basename "$carpeta")"
    grep -rhsE --include=maestro.log "Tapping at|Input text|chat-enviar|chat-composer|fallo" "$carpeta" | cut -c1-200 | tail -n 200 || true
    registro_del_guion | grep -E "ImeTracker|InputMethod.*(show|hide)|Choreographer.*Skipped" | cut -c1-200 | tail -n 300 || true
    echo "::endgroup::"
  fi
  if ! traer_video "$nombre" "$carpeta"; then
    detalle=" (sin video o con una parte rota)"
    rc=1
  fi
  corridos=$((corridos + 1))
  duro="$(((SECONDS - inicio) / 60)) min $(((SECONDS - inicio) % 60)) s"
  if [ "$rc" = 0 ]; then
    anotar "- PASA   $nombre · $duro"
  else
    anotar "- FALLA  $nombre · $duro$detalle"
    fallados+=("$nombre")
  fi
done

anotar ""
anotar "correr-android: corrieron $corridos de $esperados; pasaron $((corridos - ${#fallados[@]})) de $esperados; fallaron ${#fallados[@]}${fallados[*]:+ (${fallados[*]})}"
[ ${#repetidos[@]} -eq 0 ] || anotar "correr-android: repetidos una vez por una caída de Maestro: ${repetidos[*]}"
echo "correr-android: resultados, capturas, videos y registros en $SALIDA"
[ "$corridos" -eq "$esperados" ] && [ ${#fallados[@]} -eq 0 ]
