#!/usr/bin/env bash
# `ssh` de reemplazo para correr deploy.sh EN el servidor (lo instala bajar-version.sh con el nombre `ssh`).
# Como el de verdad, junta los argumentos con espacios y los vuelve a partir un shell; stdin y código de salida
# pasan tal cual. Sólo acepta el host que arma bajar-version.sh: cualquier otro destino (u opción) sale en 255.
# Una diferencia con ssh: lo que corre hereda las variables de entorno.
if [ "$#" -lt 2 ] || [ "$1" != este-servidor ]; then
  echo "ssh de reemplazo: destino no permitido" >&2
  exit 255
fi
shift
cd "${HOME:-/}" || exit 255   # ssh arranca en la carpeta del usuario
exec bash -c "$*"
