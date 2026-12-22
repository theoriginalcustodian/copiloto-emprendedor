---
name: el-criterio-de-mergeado-no-se-deduce-con-squash
description: "Con squash-merge, \"¿esta rama ya está mergeada?\" no se puede medir desde la historia local — ni is-ancestor ni diff de árbol ni cherry; la señal canónica es el PR."
metadata:
  type: feedback
---

Este repo mergea con **squash**. Eso rompe los tres instrumentos obvios para preguntar *«¿lo que
esta rama aportó ya está en main?»*, y cada uno falla **callado y hacia el "no"**, que es el lado
sin síntoma: el limpiador dice «el sistema está limpio» y nadie revisa un verde.

- `merge-base --is-ancestor <rama> origin/main` → **falso para toda rama realmente mergeada**: el
  squash crea un commit nuevo y el de la rama nunca entra a la historia.
- `git diff --quiet origin/main <rama>` → pregunta «¿es **idéntica** a main?». Cierto sólo mientras
  main no avance. **Caduca a los minutos**: de 3 ramas mergeadas detectó 1, la última.
- `git cherry` → los patch-id no sobreviven al aplastado de N commits en uno.

**Señal canónica: el PR.** `gh pr list --head <rama> --state merged`. Un PR **abierto** es
información, no ignorancia: la rama está viva por definición. El diff de árbol sirve de fallback
offline **avisando** que puede dar falsos negativos.

**Why:** la pregunta no era «¿es igual a main?» sino «¿queda algo acá que no esté adentro?», y con
squash la respuesta no vive en el repo local — vive en GitHub.

**How to apply:** cualquier gate o limpiador que clasifique ramas/worktrees por «ya mergeado»
pregunta al PR, no a la historia. Y se prueba **contra un merge real de este repo antes de
embarcarlo**: acá costó 4 PRs donde debía ser 1, porque abrí el PR del instrumento antes de
autoaplicarlo. Ver [[medir-si-un-gate-dispara-antes-de-embarcarlo]] y
[[un-mecanismo-roto-hacia-el-no-no-da-sintoma]].

Implementado en `scripts/housekeeping.sh` (`_ya_entro`) @ `869c3f0d`, 2026-11-09.
