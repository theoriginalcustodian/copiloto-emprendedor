#!/usr/bin/env bash
bash apps/mobile/e2e/correr-android.sh "$APK" foco || exit 1
timeout 1200 python3 apps/mobile/e2e/foco.py salida 2>&1 | tee salida/foco.txt
