# PRUEBA E1.119 (no se mergea). Copia en una carpeta que no cambia la huella del APK. Se carga con `source` desde correr-android.sh.
if [ "$E119_GESTOS" = 1 ]; then sufijo=gestural esperado=2; else sufijo=threebutton esperado=0; fi
adb shell cmd overlay enable-exclusive --category "com.android.internal.systemui.navbar.$sufijo" || no_pude "no se pudo cambiar la navegación"
sleep 8
[ "$(adb shell settings get secure navigation_mode | tr -d '\r')" = "$esperado" ] || no_pude "el modo de navegación no cambió"
[ "$E119_ROTULO" != aviso-gestos-10 ] || E119_LETRA=1.3
[ "$E119_ROTULO" != aviso-botones-13 ] || exit 0
adb shell settings put system font_scale "$E119_LETRA"
sleep 3
echo "E119|config|modo=$sufijo|letra=$E119_LETRA|animaciones=$(adb shell settings get global animator_duration_scale | tr -d '\r')"
correo="e119-$(date +%s)@copiloto.test"
M="$SALIDA/e119"; mkdir -p "$M"

paso() { # paso <nombre> [correo]
  local c="$M/$1"; mkdir -p "$c"
  if (cd "$c" && "$MAESTRO" test --test-output-dir "$c" -e API="$SERVIDOR" -e CORREO="$correo" -e CLAVE=prueba1234 \
      "$AQUI/flujos/_e119-$1.yaml") >"$c/consola.log" 2>&1; then echo "E119|paso|$1|bien"; else echo "E119|paso|$1|FALLA"; contar_falla "$c"; fi
}
medir() { # medir <rotulo> <patrones de resource-id...>
  local r="$1"; shift
  sleep 2
  adb shell uiautomator dump /data/local/tmp/ui.xml >/dev/null 2>&1 || true
  adb shell cat /data/local/tmp/ui.xml >"$M/$r.xml" 2>/dev/null || true
  adb shell dumpsys window displays >"$M/$r.win" 2>/dev/null || true
  python3 -I "$AQUI/e119_medir.py" "$r" "$M/$r.xml" "$M/$r.win" "$@" | tee -a "$RESUMEN"
}
foto() { # foto <rotulo>
  adb exec-out screencap -p >"$M/$1.png" 2>/dev/null || return 0
  "$E119_PY" -I -c 'import base64,io,sys
from PIL import Image
im=Image.open(sys.argv[1]).convert("RGB"); im.thumbnail((360,780)); b=io.BytesIO(); im.save(b,"JPEG",quality=60)
print("E119IMG",sys.argv[2],base64.b64encode(b.getvalue()).decode())' "$M/$1.png" "$E119_ROTULO-$1" || true
}
teclado_abierto() { adb shell dumpsys input_method 2>/dev/null | grep -q "mInputShown=true"; }
cerrar_teclado() { if teclado_abierto; then adb shell input keyevent BACK; else echo "E119|aviso|el teclado ya estaba cerrado"; fi; }

marcar_comienzo
if [ "$E119_QUE" = aviso ]; then
  paso aviso; medir aviso actualizacion-si actualizacion-no; foto aviso
  exit 0
fi

if [ "$E119_QUE" = medir ]; then
  adb shell cmd uimode night yes >/dev/null   # la app arranca clara: el teléfono en el tema contrario
  paso entrada; medir al-abrir reveal-entrada-primario; foto claro-entrada
  paso legal; medir texto-legal legal-screen-tos legal-screen-tos-contenido; foto claro-legal
  paso legal-fin; medir texto-legal-al-final legal-screen-version legal-screen-tos-contenido; foto claro-legal-fin
  paso despues; medir despues onboarding-despues; foto claro-despues
  paso guardar; medir guardar-y-entrar onboarding-perfil-guardar; foto claro-guardar
  paso tutorial; medir tutorial 'tutorial-.*'; foto claro-tutorial
  paso midia; medir despues-del-texto-legal chat-composer-tocar chat-enviar chat-composer; foto claro-midia
  paso midia-teclado; medir midia-con-teclado chat-composer chat-enviar; foto claro-midia-teclado
  adb shell input text borrador; sleep 2; medir midia-enviar-con-teclado chat-composer chat-enviar; foto claro-midia-enviar-teclado
  cerrar_teclado; sleep 5; medir midia-5s-despues chat-composer chat-enviar chat-composer-tocar; foto claro-midia-enviar
  paso chat-teclado; medir chat-con-teclado chat-composer chat-enviar; foto claro-chat-teclado
  cerrar_teclado; sleep 5; medir chat-5s-despues chat-composer chat-enviar
  paso conexion; medir ahora-no-con-teclado sheet-requiere-conexion-ahora-no sheet-requiere-conexion-conectar; foto claro-ahora-no-con-teclado
  cerrar_teclado; sleep 5; medir ahora-no sheet-requiere-conexion-ahora-no sheet-requiere-conexion-conectar; foto claro-ahora-no
  paso funcion-teclado; medir funcion-con-teclado chat-composer chat-enviar; foto claro-funcion-teclado
  cerrar_teclado; sleep 5; medir funcion-5s-despues chat-composer chat-enviar chat-composer-tocar; foto claro-funcion
  paso presupuesto; medir pie-presupuesto '.*-compartir' '.*-anular' '.*-desestimar'; foto claro-presupuesto
  paso oscuro; adb shell cmd uimode night no >/dev/null; sleep 3
  paso relanzar; medir oscuro-midia chat-composer-tocar chat-enviar; foto oscuro-midia
  paso midia-teclado; medir oscuro-midia-teclado chat-composer; foto oscuro-midia-teclado
  cerrar_teclado; sleep 5; medir oscuro-midia-5s chat-composer chat-enviar
  adb shell settings put system font_scale 1.0
  exit 0
fi

# vueltas: el camino de #373
tomados=0 fallas=0 n=0 fin=$((SECONDS + 40 * 60))
while [ "$n" -lt "$E119_VUELTAS" ] && [ "$SECONDS" -lt "$fin" ]; do
  n=$((n + 1))
  adb shell pm clear "$PAQUETE" >/dev/null || no_pude "no se pudieron borrar los datos"
  adb logcat -b events -c >/dev/null 2>&1 || true
  marcar_comienzo
  correo="v$n-$(date +%s)@copiloto.test"
  c="$M/vuelta-$n"; mkdir -p "$c"; rc=0
  (cd "$c" && "$MAESTRO" test --test-output-dir "$c" -e API="$SERVIDOR" -e CORREO="$correo" -e CLAVE=prueba1234 \
    "$AQUI/flujos/_e119-vuelta.yaml") >"$c/consola.log" 2>&1 || rc=$?
  adb logcat -d -v epoch -b events 2>/dev/null | grep -E "input_interaction" >"$c/interaccion.log" || true
  k="$(grep -c NavigationBar "$c/interaccion.log" || true)"
  tomados=$((tomados + k))
  [ "$k" = 0 ] || grep NavigationBar "$c/interaccion.log" | head -n 3 | cut -c1-300 | sed 's/^/E119|evento|/'
  if [ "$rc" != 0 ]; then
    fallas=$((fallas + 1))
    echo "E119|vuelta|$n|FALLA"
    medir "falla-$n" chat-enviar chat-composer
    foto "falla-$n"
    contar_falla "$c"
  else
    echo "E119|vuelta|$n|PASA"
  fi
done
anotar "E119|TOTAL|vueltas=$n|con_falla=$fallas|eventos_con_NavigationBar=$tomados|toques=$(grep -rhs --include=maestro.log 'Tapping at' "$M" | wc -l)"
exit 0
