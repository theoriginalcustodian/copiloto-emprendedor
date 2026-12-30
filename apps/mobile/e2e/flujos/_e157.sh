# PRUEBA E1.157 (no se mergea). Se carga con `source` desde correr-android.sh.
M="$SALIDA/e157"; mkdir -p "$M"
for k in window_animation_scale transition_animation_scale animator_duration_scale; do adb shell settings put global $k "$E157_ANIM"; done
adb shell settings put system font_scale "$E157_LETRA"
[ -z "$E157_TAMANO" ] || { adb shell wm size "$E157_TAMANO"; adb shell wm density "$E157_DENSIDAD"; }
sleep 5
echo "E157|config|que=$E157_QUE|letra=$E157_LETRA|animaciones=$(adb shell settings get global transition_animation_scale | tr -d '\r')|$(adb shell wm size | tr -d '\r' | tr '\n' ' ')$(adb shell wm density | tr -d '\r' | tr '\n' ' ')"
correo="e157-$(date +%s)@copiloto.test"

paso() { # paso <nombre del guion> [correo]
  local c="$M/$1"; mkdir -p "$c"
  if (cd "$c" && "$MAESTRO" test --test-output-dir "$c" -e API="$SERVIDOR" -e CORREO="${2:-$correo}" -e CLAVE=prueba1234 \
      "$AQUI/flujos/_e157-$1.yaml") >"$c/consola.log" 2>&1; then echo "E157|paso|$1|bien"; else echo "E157|paso|$1|FALLA"; contar_falla "$c"; fi
}
medir() { # medir <rotulo> <patrones de resource-id...>
  local r="$1"; shift
  sleep 2
  [ $# = 0 ] || "$MAESTRO" hierarchy >"$M/$r.json" 2>/dev/null || true
  adb shell dumpsys window displays >"$M/$r.win" 2>/dev/null || true
  python3 -I "$AQUI/flujos/e157_medir.py" "$r" "$M/$r.json" "$M/$r.win" "$@" | tee -a "$RESUMEN"
}
foto() { # foto <rotulo>
  adb exec-out screencap -p >"$M/$1.png" 2>/dev/null || return 0
  "$E157_PY" -I -c 'import base64,io,sys
from PIL import Image
im=Image.open(sys.argv[1]).convert("RGB"); im.thumbnail((420,900)); b=io.BytesIO(); im.save(b,"JPEG",quality=60)
t=base64.b64encode(b.getvalue()).decode(); n=len(range(0,len(t),4000))
for i in range(n): print(f"CAPTURA {sys.argv[2]} {i+1}/{n} {t[i*4000:(i+1)*4000]}")' "$M/$1.png" "$E157_ROTULO-$1" || true
}
teclado_abierto() { adb shell dumpsys input_method 2>/dev/null | grep -q "mInputShown=true"; }
cerrar_teclado() { if teclado_abierto; then adb shell input keyevent BACK; fi; }

marcar_comienzo
case "$E157_QUE" in
  aviso)
    paso aviso; medir aviso actualizacion-si actualizacion-no; foto aviso ;;
  medir)
    paso entrada; medir al-abrir reveal-entrada-primario; foto entrada
    paso legal; medir texto-legal legal-screen-tos legal-screen-tos-contenido; foto legal
    paso legal-fin; medir texto-legal-al-final legal-screen-version; foto legal-fin
    if [ "$E157_LETRA" = 1.0 ]; then paso alta; else paso entrar completo@copiloto.test; fi; medir midia chat-composer-tocar panel-funciones-pestana; foto midia-cerrado
    paso midia-teclado; medir midia-con-teclado chat-composer chat-enviar; foto midia-teclado
    adb shell input text borrador; sleep 3; medir midia-con-borrador chat-composer chat-enviar; foto midia-borrador
    cerrar_teclado; sleep 5; medir midia-5s-despues chat-composer-tocar chat-composer
    for i in 1 2 3; do
      paso midia-teclado; medir "abrir-$i" chat-composer; foto "abrir-$i"
      cerrar_teclado; sleep 4; medir "cerrar-$i" chat-composer chat-composer-tocar
    done
    paso chat-teclado; medir chat-con-teclado chat-composer chat-enviar; foto chat-teclado
    cerrar_teclado; sleep 5; medir chat-5s-despues chat-composer chat-enviar
    paso conexion; medir conexion-con-teclado sheet-requiere-conexion-ahora-no sheet-requiere-conexion-conectar; foto conexion
    paso funcion-teclado; medir funcion-con-teclado chat-composer chat-enviar; foto funcion-teclado
    cerrar_teclado; sleep 5; medir funcion-5s-despues chat-composer-tocar; foto funcion
    # (vi) cartel del sistema con la barra oculta, y arranque en frío.
    paso tarjeta; medir antes-del-cartel
    avion enable; sleep 5
    paso cartel; medir con-cartel; foto cartel
    paso cartel-cerrar; medir despues-del-cartel; foto despues-del-cartel
    avion disable; sleep 5
    adb shell settings delete secure immersive_mode_confirmations >/dev/null
    adb shell am force-stop "$PAQUETE"; sleep 2
    adb shell monkey -p "$PAQUETE" -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1
    for s in 1 3 8; do sleep "$s"; medir "frio-$s"; foto "frio-$s"; done ;;
  fotos)
    paso entrar completo@copiloto.test
    paso midia-quieta; medir cerrado panel-funciones-pestana; foto cerrado
    paso funciones; sleep 5
    "$MAESTRO" hierarchy >"$M/funciones.json" 2>/dev/null || true
    foto funciones
    "$E157_PY" -I "$AQUI/flujos/e157_foto.py" "$E157_ROTULO" "$M/funciones.json" "$M/funciones.png" "$(adb shell wm density | tr -d '\r' | tail -n1 | grep -oE '[0-9]+')" | tee -a "$RESUMEN"
    medir funciones ;;
  vueltas)
    tomados=0 fallas=0 visibles=0 n=0 fin=$((SECONDS + 42 * 60))
    while [ "$n" -lt "$E157_VUELTAS" ] && [ "$SECONDS" -lt "$fin" ]; do
      n=$((n + 1))
      adb shell pm clear "$PAQUETE" >/dev/null || no_pude "no se pudieron borrar los datos"
      adb logcat -b events -c >/dev/null 2>&1 || true
      marcar_comienzo
      correo="v$n-$(date +%s)$RANDOM@copiloto.test"
      c="$M/vuelta-$n"; mkdir -p "$c"; rc=0
      (cd "$c" && "$MAESTRO" test --test-output-dir "$c" -e API="$SERVIDOR" -e CORREO="$correo" -e CLAVE=prueba1234 \
        "$AQUI/flujos/_e157-vuelta.yaml") >"$c/consola.log" 2>&1 || rc=$?
      adb logcat -d -v epoch -b events 2>/dev/null | grep -E "input_interaction" >"$c/interaccion.log" || true
      k="$(grep -c NavigationBar "$c/interaccion.log" || true)"
      tomados=$((tomados + k))
      [ "$k" = 0 ] || grep NavigationBar "$c/interaccion.log" | head -n 3 | cut -c1-300 | sed 's/^/E157|evento|/'
      cerrar_teclado; sleep 3
      r="$(medir "vuelta-$n" | grep '^E157|barra' || true)"; echo "$r"
      [[ "$r" == *"visible=False"* ]] || visibles=$((visibles + 1))
      if [ "$rc" != 0 ]; then
        fallas=$((fallas + 1)); echo "E157|vuelta|$n|FALLA"; foto "falla-$n"; contar_falla "$c"
      else
        echo "E157|vuelta|$n|PASA|toques_NavigationBar=$k"
      fi
      [ "$n" != 1 ] || foto vuelta-1
    done
    anotar "E157|TOTAL|vueltas=$n|con_falla=$fallas|barra_no_oculta=$visibles|eventos_con_NavigationBar=$tomados|toques=$(grep -rhs --include=maestro.log 'Tapping at' "$M" | wc -l)" ;;
esac
exit 0
