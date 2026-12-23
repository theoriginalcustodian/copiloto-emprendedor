#!/usr/bin/env bash
# lint-contratos-eficiencia.sh — un contrato_ nuevo debe invocar /ejecutar-con-eficiencia.
#
# POR QUÉ (COORDINACION.md §4.quater, reforzado 2026-08-11 por pedido del operador): sin la
# invocación explícita EN el contrato, las sesiones trabajan inline y secuencial aunque el trabajo
# tenga varios frentes independientes — evidencia real, no sospecha: la propia auto-auditoría de
# planificación (coordinacion/cerrado/2026-08-06/..._recordatorio-ejecutar-con-eficiencia-los-5-pilares.md)
# confesó incumplir 3/6 pilares en una sola sesión, y los 2 contratos que planificación bajó el
# 2026-08-11 (CAL1, ODOBI8-C) tampoco llevaban la sección. Un recordatorio que sólo vive en
# COORDINACION.md no se relee (mismo motivo que ya exigió el lint de referencias, §2.bis) — este
# gate lo hace estructural, no dependiente de disciplina.
#
# QUÉ CUENTA: el contrato menciona literalmente "/ejecutar-con-eficiencia" en algún punto. No
# valida que las skills de dominio estén nombradas una por una (§4.quater punto 2) — eso depende
# del dominio de cada contrato y un grep no lo puede juzgar sin falsos negativos; queda a criterio
# de quien redacta, reforzado en texto, no en gate.
#
# GRANDFATHER: sólo lintea contratos con fecha >= 2026-08-11 (los anteriores ya están tomados o
# cerrados; re-exigirles formato retroactivo sería ruido sin acción posible) — mismo criterio que
# lint-contratos-referencias.sh.
#
# Uso:  scripts/lint-contratos-eficiencia.sh [--quiet]
#       BUZON_DIR=/tmp/fixture scripts/lint-contratos-eficiencia.sh   # para test
# Exit: 0 = todos los contratos nuevos invocan la skill · 1 = alguno no la menciona (lista a stdout).
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUZON="${BUZON_DIR:-$REPO_ROOT/coordinacion}"
DESDE="${LINT_DESDE:-2026-08-11}"
QUIET=0
[ "${1:-}" = "--quiet" ] && QUIET=1

violaciones=()

for dir in "$BUZON/abierto" "$BUZON/en-curso"; do
  [ -d "$dir" ] || continue
  while IFS= read -r -d '' f; do
    base="$(basename "$f")"
    fecha="${base:0:10}"
    # sólo archivos con prefijo de fecha válido y >= DESDE (comparación lexicográfica sirve en ISO)
    case "$fecha" in
      [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;;
      *) continue ;;
    esac
    [ "$fecha" \< "$DESDE" ] && continue

    if ! grep -q -F '/ejecutar-con-eficiencia' "$f"; then
      violaciones+=("SIN /ejecutar-con-eficiencia: $base — COORDINACION.md §4.quater exige invocarla antes del DoD.")
    fi
  done < <(find "$dir" -maxdepth 1 \( -name '*contrato_*' -o -name '*addendum_*' \) -name '*.md' -print0 2>/dev/null)
done

if [ "${#violaciones[@]}" -gt 0 ]; then
  printf '%s\n' "${violaciones[@]}"
  exit 1
fi
[ "$QUIET" = "1" ] || echo "LINT EFICIENCIA: los contratos desde $DESDE invocan /ejecutar-con-eficiencia."
exit 0
