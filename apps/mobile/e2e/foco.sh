#!/usr/bin/env bash
rc=0
bash apps/mobile/e2e/correr-android.sh "$APK" foco || exit 1
PAQ=app.copiloto.emprendedor.e2e timeout 1500 python3 -X utf8 apps/mobile/e2e/corta.py salida 2>&1 | tee salida/foco.txt
exit $rc
