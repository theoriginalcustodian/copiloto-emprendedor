#!/usr/bin/env bash
rc=0
UC_E2E_SALIDA=salida/todos bash apps/mobile/e2e/correr-android.sh "$APK" "" || rc=1
bash apps/mobile/e2e/correr-android.sh "$APK" foco || exit 1
timeout 900 python3 apps/mobile/e2e/foco.py salida 2>&1 | tee salida/foco.txt
exit $rc
