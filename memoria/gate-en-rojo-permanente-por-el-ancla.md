---
name: gate-en-rojo-permanente-por-el-ancla
description: El contrato ancla de en-curso/ nunca renueva su mtime, así que vigilancia-check.sh grita EN-CURSO SIN AVANCE en cada ciclo y GATE-rc=1 pasa a ser rojo permanente.
metadata:
  type: project
---

`scripts/vigilancia-check.sh` mide silencio por `mtime` de cada archivo de `coordinacion/en-curso/`,
y **no tiene noción de «ancla abierta a propósito»**. Un `contrato_` que planificación deja abierto
como ancla del frente no renueva su `mtime` nunca: a partir de los 90 min grita
`EN-CURSO SIN AVANCE` en **cada** ciclo y `GATE-rc=1` deja de significar «hay novedad».

Medido el 2026-11-07 sobre `2026-11-06_contrato_planificacion-a-frontend1-y-frontend2-y-backend_ORDEN-NUEVA…`:
la misma alarma en ~20 ciclos consecutivos, con el contador subiendo monótonamente (252 → 311 min)
y nada más cambiando. Los tres destinatarios ya habían entregado y cerrado; el resto del frente
estaba congelado por orden del operador (no gastar más device).

**Por qué importa:** un rojo que está siempre encendido es indistinguible de un rojo nuevo, así que
el gate deja de poder sorprender — es el modo [[el-guard-que-grita-en-el-caso-normal-se-desarma-solo]]
visto desde el lado del lector. La lectura correcta de ese ciclo es **ruido estructural del
instrumento, no hallazgo**, y la única señal viva queda en los otros bloques del output
(escaladores nuevos, PRs propios, cola).

**Cómo aplicar:** ante `GATE-rc=1`, antes de concluir alarma, chequear si el único ítem es tu propio
`contrato_` ancla; si lo es, no bajes `dato_` ni mandes peer — reportá en una línea y seguí. El fix
de raíz (no construido) es que el chequeo de silencio sepa excluir un ancla declarada, por ejemplo
con un encabezado `Ancla: si` en el propio contrato.
