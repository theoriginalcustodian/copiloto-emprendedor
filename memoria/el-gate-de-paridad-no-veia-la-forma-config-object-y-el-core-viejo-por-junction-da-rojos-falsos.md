---
name: el-gate-de-paridad-no-veia-la-forma-config-object-y-el-core-viejo-por-junction-da-rojos-falsos
description: testid_paridad no veía `testID: '...'` (config-object) y reportaba falsos «falta en mobile»; tsc local en un worktree da TS2305/TS2339 falsos por la junction al core del checkout compartido; un const sin uso al volver literal un testid rompe CI.
metadata:
  type: feedback
---

Tres lecciones medidas el 2026-10-14 (frontend2, #1192 `759124a1` y #1194 `f037307e`):

1. **Un gate de paridad por regex sólo ve las formas que su regex nombra.** `testid_paridad.py` contaba
   `testID="x"` (atributo JSX) y no `testID: 'x'` (prop de objeto de `FilaBotones`/`CampoSelect`), así que
   reportaba como «falta en mobile» ids que existían y el test tocaba (36 excepciones obsoletas). Fix: segunda
   regex `CONFIG_OBJ_MOBILE_RE` + control positivo con mutante (quitar la regex hace fallar los 2 checks nuevos).
   Los ids dinámicos (`testID={...}`) siguen «no medidos» — nunca par ni falta.
2. **El core en un worktree resuelve por junction al checkout compartido.** `apps/copiloto-web/node_modules/@copiloto/core`
   apunta al core del compartido (rancio) ⇒ `tsc --build` local da TS2305/TS2339 falsos. El árbitro es CI;
   para vitest, un `vitest.local.config.ts` temporal con `resolve.alias` al core del worktree (borrarlo después).
3. **Volver literal un testid deja huérfano el `const` que lo guardaba.** `noUnusedLocals` + `no-unused-vars` ⇒
   CI web+lint rojo por mi propio cambio (`ID_GUARDAR`, #1194 → `d3796697`). Barrer los consts del id al
   literalizarlo.

**Why:** los tres dieron rojo/verde que no medía lo que decía. **How to apply:** antes de culpar a la UI por un
«falta en X», ver si el gate reconoce la forma sintáctica; antes de creer un TS2305 local, medir contra el core
del worktree; al tocar un testid, grepear el const.
Relacionado: [[un-control-a-nivel-archivo-no-ve-la-divergencia-adentro]] · [[instrumentos-que-confirman-en-vez-de-verificar]]
