#!/usr/bin/env bash
# deploy/copiloto/volver_atras_remoto.sh — la mitad de volver-atras.sh que corre EN EL SERVIDOR.
# No se invoca suelto: viaja por `ssh … bash -s --`. Todo es función y `main` se llama en la última
# línea, porque `bash -s` lee el guion de la misma entrada que heredan los programas que lanza.
set -euo pipefail

WEB_UNIT="uc-copiloto-web.service"
WORKER_UNIT="uc-copiloto-worker.service"
WORKER_SOPORTE_UNIT="uc-copiloto-worker-soporte.service"
CARPETAS=(apps/copiloto motor deploy)
PATRON_ID='^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$'

CORRIDA=""          # carpeta temporal de esta corrida (dentro de COPIAS_DIR)
CAMBIADO=0          # 1 desde que se tocan las carpetas que corren
EXITO=0             # 1 sólo cuando `volver` terminó entero
CODIGO=1            # código de salida de la falla en curso
ID_PREVIO=""        # copia de lo que había antes de `volver`
PAQUETES=0          # 1 desde que `volver` empieza a reponer los paquetes de Python

morir() { CODIGO="$1"; shift; echo "ERROR: $*" >&2; exit "$CODIGO"; }

# El éxito de `volver` lo marca su final (EXITO=1), nunca `$?`: con una señal, `$?` es el del último
# comando y suele ser 0. Sin EXITO, las carpetas reemplazadas no se borran.
al_salir() {
  local rc=$? d
  set +e
  trap '' HUP INT TERM PIPE   # nada vuelve a cortar la limpieza (ni un `echo` a una conexión caída)
  if [ "$CAMBIADO" = 1 ] && [ "$EXITO" != 1 ]; then
    # Corte entre dos `mv`: la carpeta que salió y no tiene reemplazo vuelve como copia (con sus .env).
    for d in "${CARPETAS[@]}"; do
      if [ ! -e "$REMOTE/$d" ] && [ -d "$CORRIDA/anterior/$d" ]; then cp -a "$CORRIDA/anterior/$d" "$REMOTE/$d"; fi
    done
    echo "La vuelta atrás quedó incompleta. Las carpetas reemplazadas están en $CORRIDA/anterior." >&2
    # Las banderas van siempre: es volver a lo que corría, y comparar contra un árbol a medias frenaría.
    if [ -n "$ID_PREVIO" ]; then
      echo "Para volver a lo que había: bash deploy/copiloto/volver-atras.sh volver ${ID_PREVIO} --aceptar base --aceptar workflows" >&2
    fi
    exit 1
  fi
  # Sin las carpetas cambiadas, corre la versión de antes: sus paquetes vuelven a ser los de antes.
  if [ "$PAQUETES" = 1 ] && [ "$CAMBIADO" = 0 ] && [ "$EXITO" != 1 ]; then
    if deps_pip "$VENV" install -q --no-deps -r "$CORRIDA/paquetes-antes.txt" < /dev/null; then
      echo "Los paquetes de Python quedaron como estaban." >&2
    else
      echo "No se pudieron reponer los paquetes de Python. La lista de lo que había está en $CORRIDA/paquetes-antes.txt" >&2
      CORRIDA=""
    fi
  fi
  [ -z "$CORRIDA" ] || rm -rf "$CORRIDA"
  [ "$rc" -eq 0 ] && exit 0
  exit "$CODIGO"
}

ahora() { date -u '+%Y-%m-%dT%H:%M:%SZ'; }

sha_web_de() { grep -o 'data-build-sha="[^"]*"' "$1" 2>/dev/null | head -1 | cut -d'"' -f2 || true; }

campo_json() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get(sys.argv[2],""))' "$1" "$2"; }

copia_sana() {
  local id="$1" base="$COPIAS_DIR/$1"
  [ -f "$base.tar.gz" ] && [ -f "$base.sha256" ] && [ -f "$base.json" ] || return 1
  [ "$(sha256sum < "$base.tar.gz" | cut -d' ' -f1)" = "$(cat "$base.sha256")" ] || return 1
  [ -n "$(campo_json "$base.json" sha_backend 2>/dev/null)" ]
}

# IDs con su .json, del más viejo al más nuevo según `creado`.
ids_por_antiguedad() {
  [ -d "$COPIAS_DIR" ] || return 0
  python3 -I - "$COPIAS_DIR" <<'PY'
import json, pathlib, re, sys
filas = []
for p in pathlib.Path(sys.argv[1]).glob("*.json"):
    if re.fullmatch(r"\d{8}T\d{6}Z-[0-9a-f]{8}", p.stem):
        try:
            creado = str(json.loads(p.read_text()).get("creado", ""))
        except (ValueError, AttributeError):
            creado = ""
        filas.append((creado, p.stem))
for _, i in sorted(filas):
    print(i)
PY
}

# Borra las más viejas por encima del tope; los IDs que recibe no se tocan nunca.
podar() {
  local ids=() id sobran
  mapfile -t ids < <(ids_por_antiguedad)
  sobran=$(( ${#ids[@]} - COPIAS_MAX ))
  for id in "${ids[@]}"; do
    [ "$sobran" -gt 0 ] || break
    case " $* " in *" $id "*) continue ;; esac
    rm -f "$COPIAS_DIR/$id.json" "$COPIAS_DIR/$id.sha256" "$COPIAS_DIR/$id.tar.gz" "$COPIAS_DIR/$id.pip"
    sobran=$((sobran - 1))
    echo "Copia vieja borrada: $id"
  done
}

# Lee lo que corre. Deja ESTADO=vacio|medias|entero y, si es entero, SHA_BACKEND y SHA_WEB.
leer_estado() {
  local manifiesto="$REMOTE/DEPLOY-MANIFEST.json" sha_manifiesto="" abierta="" sha_env d
  SHA_BACKEND=""; SHA_WEB=""; MOTIVO_MEDIAS=""
  if [ ! -d "$REMOTE/apps/copiloto" ] && [ ! -f "$manifiesto" ]; then ESTADO=vacio; return 0; fi
  ESTADO=medias
  for d in "${CARPETAS[@]}"; do
    [ -d "$REMOTE/$d" ] || { MOTIVO_MEDIAS="falta la carpeta $d"; return 0; }
  done
  if [ -f "$manifiesto" ]; then
    read -r sha_manifiesto abierta < <(python3 -I - "$manifiesto" <<'PY'
import json, sys
sha, i_sha, i_empezada = "-", -1, -1
for i, linea in enumerate(open(sys.argv[1], errors="replace")):
    try:
        d = json.loads(linea)
    except ValueError:
        continue
    if not isinstance(d, dict):
        continue
    if d.get("sha_desplegado"):
        sha, i_sha = d["sha_desplegado"], i
    if d.get("evento") == "publicacion_empezada":
        i_empezada = i
print(sha, "abierta" if i_empezada > i_sha else "cerrada")
PY
    )
  fi
  sha_env="$(grep '^UC_BUILD_SHA=' "$ENVDIR/copiloto.env" 2>/dev/null | tail -1 | cut -d= -f2- || true)"
  [ "$abierta" != abierta ] || { MOTIVO_MEDIAS="una publicación empezó y no terminó"; return 0; }
  [[ "$sha_manifiesto" =~ ^[0-9a-f]{8,}$ ]] && [ "$sha_manifiesto" = "$sha_env" ] \
    || { MOTIVO_MEDIAS="el manifiesto (${sha_manifiesto:--}) no coincide con UC_BUILD_SHA (${sha_env:--})"; return 0; }
  [ -f "$REMOTE/apps/copiloto-web/dist/index.html" ] || { MOTIVO_MEDIAS="falta la web publicada (dist/index.html)"; return 0; }
  SHA_WEB="$(sha_web_de "$REMOTE/apps/copiloto-web/dist/index.html")"
  [ -n "$SHA_WEB" ] || { MOTIVO_MEDIAS="la web publicada no declara data-build-sha"; return 0; }
  SHA_BACKEND="$sha_manifiesto"
  ESTADO=entero
}

abrir_copias() {
  mkdir -p "$COPIAS_DIR"
  chmod 700 "$COPIAS_DIR"
}

# El entorno de Python que usa un árbol: el de su servicio web. Si el servicio no lo dice, $2.
venv_de() {
  local v
  v="$(sed -n 's#^ExecStart=\(/.*\)/bin/python .*#\1#p' "$1/deploy/copiloto/$WEB_UNIT" 2>/dev/null | head -n 1)" || true
  printf '%s\n' "${v:-$2}"
}

# Copia lo que corre. Deja el ID en ID_COPIA (vacío si no se copió). Los argumentos son IDs que la poda
# no puede borrar.
guardar_copia() {
  local motivo="$1"; shift
  ID_COPIA=""
  leer_estado
  case "$ESTADO" in
    vacio) echo "No hay nada que guardar (servidor sin publicar)."; return 0 ;;
    medias) echo "AVISO: el árbol está a medias ($MOTIVO_MEDIAS): no se copia. Las copias anteriores quedan como estaban."; return 0 ;;
  esac
  abrir_copias
  local id paquetes
  paquetes="$(mktemp "$COPIAS_DIR/.paquetes-XXXXXXXX")"
  deps_foto "$VENV" > "$paquetes" < /dev/null || { rm -f "$paquetes"; morir 1 "no se pudo leer la lista de paquetes de Python"; }
  while read -r id; do
    [ -n "$id" ] || continue
    if [ "$(campo_json "$COPIAS_DIR/$id.json" sha_backend)" = "$SHA_BACKEND" ] \
      && [ "$(campo_json "$COPIAS_DIR/$id.json" sha_web)" = "$SHA_WEB" ] && copia_sana "$id" \
      && cmp -s "$paquetes" "$COPIAS_DIR/$id.pip"; then
      ID_COPIA="$id"
      rm -f "$paquetes"
      echo "Ya había una copia de lo que corre: $ID_COPIA"
      return 0
    fi
  done < <(ids_por_antiguedad)

  local nuevo tmp
  nuevo="$(date -u '+%Y%m%dT%H%M%SZ')-${SHA_BACKEND:0:8}"
  while [ -e "$COPIAS_DIR/$nuevo.json" ] || [ -e "$COPIAS_DIR/$nuevo.tar.gz" ]; do
    sleep 1
    nuevo="$(date -u '+%Y%m%dT%H%M%SZ')-${SHA_BACKEND:0:8}"
  done
  tmp="$(mktemp -d "$COPIAS_DIR/.tmp-XXXXXXXX")"
  if ! { mkdir "$tmp/web" \
    && cp -a "$REMOTE/apps/copiloto-web/dist/." "$tmp/web/" \
    && tar -czf "$tmp/copia.tar.gz" --exclude=__pycache__ --exclude='.env*' \
         -C "$REMOTE" "${CARPETAS[@]}" -C "$tmp" web \
    && sha256sum < "$tmp/copia.tar.gz" | cut -d' ' -f1 > "$tmp/copia.sha256" \
    && python3 -I -c 'import datetime,json,sys
print(json.dumps({"creado": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ"),
                  "sha_backend": sys.argv[1], "sha_web": sys.argv[2], "motivo": sys.argv[3]}))' \
         "$SHA_BACKEND" "$SHA_WEB" "$motivo" > "$tmp/copia.json" \
    && mv "$tmp/copia.tar.gz" "$COPIAS_DIR/$nuevo.tar.gz" \
    && mv "$tmp/copia.sha256" "$COPIAS_DIR/$nuevo.sha256" \
    && mv "$paquetes" "$COPIAS_DIR/$nuevo.pip" \
    && mv "$tmp/copia.json" "$COPIAS_DIR/$nuevo.json"; }; then
    rm -rf "$tmp" "$paquetes" "$COPIAS_DIR/$nuevo.tar.gz" "$COPIAS_DIR/$nuevo.sha256" "$COPIAS_DIR/$nuevo.pip"
    morir 1 "no se pudo guardar la copia en $COPIAS_DIR"
  fi
  rm -rf "$tmp"
  ID_COPIA="$nuevo"
  echo "Copia guardada: $ID_COPIA (backend ${SHA_BACKEND:0:8}, web ${SHA_WEB:0:8})"
  podar "$ID_COPIA" "$@"
}

marcar_empezada() {
  printf '{"evento":"publicacion_empezada","registrado_en":"%s"}\n' "$(ahora)" >> "$REMOTE/DEPLOY-MANIFEST.json" \
    || morir 1 "no se pudo escribir publicacion_empezada en el manifiesto"
}

listar() {
  local id n=0 estado
  while read -r id; do
    [ -n "$id" ] || continue
    estado=""; copia_sana "$id" || estado="  [DAÑADA]"
    python3 -I -c 'import json,sys
d = json.load(open(sys.argv[1]))
print("%s  %s  backend %s  web %s  %s%s" % (sys.argv[2], str(d.get("creado",""))[:19], str(d.get("sha_backend",""))[:8],
      str(d.get("sha_web",""))[:8], " ".join(str(d.get("motivo","")).split()), sys.argv[3]))' \
      "$COPIAS_DIR/$id.json" "$id" "$estado" || echo "$id  [DAÑADA]"
    n=$((n + 1))
  done < <(ids_por_antiguedad)
  [ "$n" -gt 0 ] || echo "No hay copias en $COPIAS_DIR."
}

# Imprime `BASE <ruta>` y `WORKFLOW <ruta>` por cada diferencia entre lo que corre y la copia.
comparar() {
  "$VENV/bin/python" -I - "$REMOTE" "$1" <<'PY'
import ast, pathlib, sys

vivo, copia = (pathlib.Path(a) for a in sys.argv[1:3])
CODIGO = ("apps/copiloto", "motor")


def leer(p):
    return p.read_bytes() if p.is_file() else None


bases = {"apps/copiloto/uc_tables.json", "apps/copiloto/provision.py", "deploy/worker/provision_tables.py"}
for raiz in (vivo, copia):
    bases |= {p.relative_to(raiz).as_posix() for p in (raiz / "apps/copiloto").glob("*.sql")}
for ruta in sorted(bases):
    if leer(vivo / ruta) != leer(copia / ruta):
        print("BASE", ruta)


def arbol(p):
    try:
        return ast.parse(p.read_bytes())
    except SyntaxError:
        return None


def define_workflow(t):
    for nodo in ast.walk(t):
        if isinstance(nodo, ast.ClassDef):
            for d in nodo.decorator_list:
                d = d.func if isinstance(d, ast.Call) else d
                if isinstance(d, ast.Attribute) and d.attr == "defn" and getattr(d.value, "id", None) == "workflow":
                    return True
    return False


def importados(raiz, archivo, t):
    """Archivos de `apps/copiloto` y `motor` que `archivo` importa directamente."""
    raices = [raiz / c for c in CODIGO]
    for nodo in ast.walk(t):
        if isinstance(nodo, ast.Import):
            candidatos = [(r, a.name.split(".")) for a in nodo.names for r in raices]
        elif isinstance(nodo, ast.ImportFrom):
            partes = nodo.module.split(".") if nodo.module else []
            bases_ = raices if nodo.level == 0 else [([archivo] + list(archivo.parents))[nodo.level]]
            candidatos = [(r, partes + extra) for r in bases_ for extra in [[]] + [[a.name] for a in nodo.names]]
        else:
            continue
        for base, partes in candidatos:
            if not partes:
                continue
            modulo = base.joinpath(*partes)
            for p in (modulo.parent / (modulo.name + ".py"), modulo / "__init__.py"):
                if p.is_file():
                    yield p


def con_workflows(raiz):
    rutas = set()
    for carpeta in CODIGO:
        for p in (raiz / carpeta).rglob("*.py"):
            rel = p.relative_to(raiz)
            if "tests" in rel.parts or "__pycache__" in rel.parts or p.name.startswith("test_") or p.name == "conftest.py":
                continue
            t = arbol(p)
            if t is not None and define_workflow(t):
                rutas.add(rel.as_posix())
                rutas |= {m.relative_to(raiz).as_posix() for m in importados(raiz, p, t)}
    return rutas


def forma(p):
    if not p.is_file():
        return None
    t = arbol(p)
    return p.read_bytes() if t is None else ast.dump(t)


for ruta in sorted(con_workflows(vivo) | con_workflows(copia)):
    if forma(vivo / ruta) != forma(copia / ruta):
        print("WORKFLOW", ruta)
PY
}

frenar_si_no_es_compatible() {
  local x="$1" diferencias base workflows frena=0
  diferencias="$(comparar "$x")" || morir 1 "no se pudo comparar la copia con lo que corre"
  base="$(sed -n 's/^BASE /  /p' <<<"$diferencias")"
  workflows="$(sed -n 's/^WORKFLOW /  /p' <<<"$diferencias")"
  if [ -n "$base" ]; then
    printf 'La base de datos se armó con otros archivos que los de esa copia:\n%s\n' "$base"
    if [ "$ACEPTA_BASE" = 1 ]; then echo "  Aceptado con --aceptar base."; else frena=1; echo "  Para seguir igual: --aceptar base"; fi
  fi
  if [ -n "$workflows" ]; then
    printf 'Los workflows (o lo que importan) son distintos:\n%s\n' "$workflows"
    echo "  Una conversación que ya pasó por una marca nueva (workflow.patched) no puede retomarse con la versión vieja: no se pierde,"
    echo "  queda sin responder, reintentando, hasta que se publique otra vez una versión que conozca la marca. Acá no se termina ni se reinicia ninguna."
    if [ "$ACEPTA_WORKFLOWS" = 1 ]; then echo "  Aceptado con --aceptar workflows."; else frena=1; echo "  Para seguir igual: --aceptar workflows"; fi
  fi
  [ "$frena" = 0 ] || morir 4 "versiones no compatibles; no se cambió nada"
}

# Mismo criterio que el gate de import de deploy.sh, pero sobre lo extraído aparte.
probar_importacion() {
  local x="$1" m
  for m in serve worker_b worker_soporte; do
    if ! (
      cd "$x/apps/copiloto"
      set -a
      for f in "$ENVDIR/copiloto.env" "$ENVDIR/fusion-pg.env" "$ENVDIR/fusion-supabase.env"; do
        [ -f "$f" ] && . "$f"
      done
      set +a
      export PYTHONPATH="$x/motor:$x/deploy/worker" UC_MOTOR_REF_PATH="$x/motor" PYTHONDONTWRITEBYTECODE=1
      "$VENV/bin/python" -c "import $m" < /dev/null
    ); then
      morir 5 "la versión vieja no importa ($m); no se cambió nada"
    fi
    echo "import $m: OK"
  done
}

publicar_web() {
  local x="$1" destino web="$REMOTE/apps/copiloto-web"
  destino="dist-${SHA_COPIA_WEB//[^0-9A-Za-z_-]/_}-$(date +%s)$$"
  mkdir -p "$web"
  cp -a "$x/web" "$web/$destino"
  if [ -d "$web/dist" ] && [ ! -L "$web/dist" ]; then mv "$web/dist" "$web/dist-legacy-$(date +%s)$$"; fi
  ln -sfn "$destino" "$web/dist.tmp"
  mv -T "$web/dist.tmp" "$web/dist"
  echo "web publicada: dist -> $destino"
}

# Los .env no forman parte de la versión: los del árbol pasan a lo extraído ANTES de cambiar nada, así
# cada carpeta llega con los suyos aunque el cambio se corte.
conservar_env() {
  local x="$1" d f
  for d in "${CARPETAS[@]}"; do
    [ -d "$REMOTE/$d" ] || continue
    while IFS= read -r -d '' f; do
      mkdir -p "$(dirname "$x/$d/$f")"
      cp -a "$REMOTE/$d/$f" "$x/$d/$f"
    done < <(cd "$REMOTE/$d" && find . -name '.env*' ! -type d -print0)
  done
}

cambiar_carpetas() {
  local x="$1" d
  mkdir -p "$CORRIDA/anterior/apps" "$REMOTE/apps"
  CAMBIADO=1
  for d in "${CARPETAS[@]}"; do
    [ ! -e "$REMOTE/$d" ] || mv "$REMOTE/$d" "$CORRIDA/anterior/$d"
    mv "$x/$d" "$REMOTE/$d"
  done
}

poner_en_marcha() {
  local sha="$1" u envf="$ENVDIR/copiloto.env" got="" rc=0 check
  for u in "$WEB_UNIT" "$WORKER_UNIT" "$WORKER_SOPORTE_UNIT"; do
    install -m 644 "$REMOTE/deploy/copiloto/$u" "$UNIT_DIR/$u"
  done
  systemctl daemon-reload
  if grep -q '^UC_BUILD_SHA=' "$envf"; then sed -i "s/^UC_BUILD_SHA=.*/UC_BUILD_SHA=$sha/" "$envf"; else echo "UC_BUILD_SHA=$sha" >> "$envf"; fi
  systemctl restart "$WEB_UNIT" "$WORKER_UNIT" "$WORKER_SOPORTE_UNIT"
  for _ in $(seq 1 15); do
    got="$(curl -sf --max-time 5 "http://127.0.0.1:$PUERTO/healthz" 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin).get("sha",""))' 2>/dev/null || true)"
    [ "$got" = "$sha" ] && break
    sleep 2
  done
  [ "$got" = "$sha" ] || morir 1 "/healthz sha='$got' distinto de la versión repuesta '$sha'"
  for u in "$WEB_UNIT" "$WORKER_UNIT" "$WORKER_SOPORTE_UNIT"; do
    systemctl is-active "$u" >/dev/null || morir 1 "$u no quedó activo"
  done
  check="$REMOTE/deploy/copiloto/worker_pollers_check.py"
  [ -f "$check" ] || check="$CORRIDA/anterior/deploy/copiloto/worker_pollers_check.py"
  [ -f "$check" ] || morir 1 "no está worker_pollers_check.py: no se puede comprobar que los workers trabajan"
  "$VENV/bin/python" "$check" --timeout "$POLLER_TIMEOUT" \
    "$WORKER_UNIT:AGENT_B_TASK_QUEUE:agent-emprendedor" \
    "$WORKER_SOPORTE_UNIT:SOPORTE_TASK_QUEUE:agent-soporte" < /dev/null || rc=$?
  case "$rc" in
    0) ;;
    2) echo "AVISO: workers NO VERIFICADOS (Temporal no contestó la consulta); se sigue." >&2 ;;
    *) morir 1 "un worker no está tomando tareas (worker_pollers_check rc=$rc)" ;;
  esac
}

volver() {
  local x u d sha linea
  [[ "$ID" =~ $PATRON_ID ]] || morir 2 "ID inválido"
  copia_sana "$ID" || morir 3 "la copia $ID no existe o está dañada; no se cambió nada"
  sha="$(campo_json "$COPIAS_DIR/$ID.json" sha_backend)"
  SHA_COPIA_WEB="$(campo_json "$COPIAS_DIR/$ID.json" sha_web)"
  CORRIDA="$(mktemp -d "$COPIAS_DIR/.corrida-XXXXXXXX")"
  x="$CORRIDA/copia"
  mkdir "$x"
  tar -xzf "$COPIAS_DIR/$ID.tar.gz" -C "$x" || morir 3 "no se pudo abrir la copia $ID; no se cambió nada"
  for d in "${CARPETAS[@]}"; do [ -d "$x/$d" ] || morir 3 "a la copia $ID le falta $d; no se cambió nada"; done
  [ -f "$x/web/index.html" ] || morir 3 "a la copia $ID le falta la web; no se cambió nada"
  for u in "$WEB_UNIT" "$WORKER_UNIT" "$WORKER_SOPORTE_UNIT"; do
    [ -f "$x/deploy/copiloto/$u" ] || morir 3 "a la copia $ID le falta $u; no se cambió nada"
  done

  frenar_si_no_es_compatible "$x"
  guardar_copia "antes de volver a $ID" "$ID"
  ID_PREVIO="$ID_COPIA"
  VENV="$(venv_de "$x" "$PROPIO")"
  deps_foto "$VENV" > "$CORRIDA/paquetes-antes.txt" < /dev/null || morir 1 "no se pudo leer la lista de paquetes; no se cambió nada"
  # La lista es la foto completa: se repone tal cual, sin volver a resolver dependencias.
  # Sólo en el entorno propio. En otro (el compartido de antes de E1.147) no se instala nada, porque puede
  # tener otros servicios: se avisa si no está como en la copia.
  if [ "$VENV" != "$PROPIO" ]; then
    echo "La copia $ID usa otro entorno de Python ($VENV): no se le toca ningún paquete."
    if [ -f "$COPIAS_DIR/$ID.pip" ] && ! cmp -s "$CORRIDA/paquetes-antes.txt" "$COPIAS_DIR/$ID.pip"; then
      echo "AVISO: ese entorno cambió desde la copia; abajo se comprueba si el código igual arranca." >&2
    fi
  elif [ -f "$COPIAS_DIR/$ID.pip" ]; then
    PAQUETES=1
    deps_pip "$VENV" install -q --no-deps -r "$COPIAS_DIR/$ID.pip" < /dev/null || morir 1 "no se pudieron reponer los paquetes de la copia $ID"
  else
    echo "AVISO: la copia $ID no tiene la lista de paquetes de Python: quedan como están."
  fi
  probar_importacion "$x"
  conservar_env "$x"
  marcar_empezada
  cambiar_carpetas "$x"
  local web_publicada=0
  if [ ! -f "$REMOTE/apps/copiloto-web/dist/index.html" ]; then publicar_web "$x"; web_publicada=1; fi
  poner_en_marcha "$sha"
  [ "$web_publicada" = 1 ] || publicar_web "$x"

  linea="$(python3 -I -c 'import json,sys
print(json.dumps(dict(zip(("evento","sha_desplegado","sha_web","copia","registrado_en"), ["vuelta_atras"] + sys.argv[1:])), separators=(",", ":")))' \
    "$sha" "$SHA_COPIA_WEB" "$ID" "$(ahora)")"
  printf '%s\n' "$linea" >> "$REMOTE/DEPLOY-MANIFEST.json"
  [ "$(tail -n 1 "$REMOTE/DEPLOY-MANIFEST.json")" = "$linea" ] || morir 1 "la vuelta atrás no quedó anotada en el manifiesto"
  EXITO=1
  echo "Vuelta atrás completa: corre la copia $ID (backend ${sha:0:8}, web ${SHA_COPIA_WEB:0:8})."
  [ -z "$ID_PREVIO" ] || echo "Lo que había quedó guardado como $ID_PREVIO."
}

main() {
  [ "$#" -eq 14 ] || { echo "ABORT [volver_atras_remoto]: llegaron $# de 14 argumentos." >&2; exit 1; }
  local args=() a
  for a in "$@"; do [ "$a" = __UC_VACIO__ ] && a=""; args+=("$a"); done
  local modo="${args[0]}" motivo="${args[8]}" empieza="${args[9]}"
  REMOTE="${args[1]}"; ENVDIR="${args[2]}"; VENV="${args[3]}"; PUERTO="${args[4]}"
  COPIAS_DIR="${args[5]}"; COPIAS_MAX="${args[6]}"; UNIT_DIR="${args[7]}"
  ID="${args[10]}"; ACEPTA_BASE="${args[11]}"; ACEPTA_WORKFLOWS="${args[12]}"; POLLER_TIMEOUT="${args[13]}"
  PROPIO="$VENV"   # el único en que se instala; VENV pasa a ser el del árbol con que se trabaja
  VENV="$(venv_de "$REMOTE" "$PROPIO")"
  trap al_salir EXIT
  # Una señal (incluida la conexión caída) es una falla, no el `$?` del último comando.
  trap 'exit 1' HUP INT TERM PIPE
  case "$modo" in
    guardar)
      guardar_copia "$motivo"
      # Servidor vacío: no se escribe nada.
      if [ "$empieza" = 1 ] && [ "$ESTADO" != vacio ]; then marcar_empezada; fi ;;
    listar) listar ;;
    volver) volver ;;
    *) morir 2 "modo desconocido: $modo" ;;
  esac
}

main "$@"; exit
