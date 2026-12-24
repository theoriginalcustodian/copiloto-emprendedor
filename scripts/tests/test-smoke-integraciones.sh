#!/usr/bin/env bash
# Wrapper: el loop de scripts/ci/lint.sh sólo ejecuta scripts/tests/test-*.sh. Los frenos de la prueba
# posterior a publicar (E1.14) se prueban en Python, con servidor y ssh de mentira; acá sólo se invoca.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
python3 "$ROOT/scripts/test-smoke-integraciones.py"
