#!/usr/bin/env bash
rc=0
bash apps/mobile/e2e/correr-android.sh "$APK" foco || exit 1
timeout 1500 python3 apps/mobile/e2e/foco.py salida 2>&1 | tee salida/foco.txt
exit $rc
