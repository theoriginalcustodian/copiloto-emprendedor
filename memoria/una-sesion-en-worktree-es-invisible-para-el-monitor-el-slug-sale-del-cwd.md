---
name: una-sesion-en-worktree-es-invisible-para-el-monitor-el-slug-sale-del-cwd
description: Claude Code deriva la carpeta de transcripts del cwd, así que una sesión que corre en un worktree escribe en otro slug y el monitor la reporta como inexistente — indistinguible de muerta.
metadata:
  type: project
---

# 🗂️🕳️ Una sesión en worktree es INVISIBLE para el monitor — el slug sale del `cwd`

Claude Code guarda los transcripts en `~/.claude/projects/<slug>/`, y el `<slug>` se deriva del
**`cwd`** de la sesión. Una sesión que corre desde un worktree (`_wt-*`) o desde un subdirectorio
escribe en **otra carpeta**. `scripts/no-ocio-check.sh` mira **un solo slug** — el del checkout
principal.

**Medido el 2026-08-06 10:20:**

```
PRODUCCIÓN (último Write/Edit): backend 9999min · frontend 9999min
VIDA (transcript): backend — sin transcript reciente
VIDA (transcript): frontend — sin transcript reciente
```

Frontend había escrito al buzón **9 minutos antes**. En el slug del proyecto había exactamente dos
transcripts vivos: el de planificación y uno solo más.

## El `9999` no significa "no trabaja"

Significa **"no encontré dónde mirar"** — y las dos cosas salen idénticas por pantalla. Es
[[instrumento-que-no-mira-nunca-falla]] con una causa concreta y reproducible: no es que el detector
falle al medir, es que **el universo que barre no contiene el objeto**.

Peor: el veredicto que emite es `DEAD-MAN`, o sea la lectura más alarmante posible sobre una sesión
que está trabajando bien. Aplicar la acción que sugiere (avisar al operador, reasignar su trabajo)
sobre una sesión viva desperdicia atención humana y puede duplicar trabajo en curso.

## La señal que sí distingue: el buzón

```bash
for s in backend frontend; do
  f=$(ls -1t coordinacion/abierto/*_${s}-a-* coordinacion/cerrado/$(date +%F)/*_${s}-a-* 2>/dev/null | head -1)
  [ -n "$f" ] && printf "  %-9s %s\n" "$s" "$(stat -c %y "$f" | cut -c12-16)"
done
```

Resolvió en un comando lo que el transcript no pudo: `backend 09:47 · frontend 10:11`. **No infiere
nada** — el archivo del buzón *es* la acción, con su hora. El transcript, en cambio, exige un paso de
atribución (¿de quién es este `.jsonl`?) que es justo donde se rompe.

## Regla operativa

Para saber si una sesión trabaja, el **buzón es fuente primaria** y el transcript sólo desempate.
Si algún día se arregla el barrido de slugs (`~/.claude/projects/*<proyecto>*/`), el instrumento debe
además declarar **sobre cuántos transcripts miró** — hoy miró cero y sonó igual de seguro
([[instrumento-que-no-mira-nunca-falla]]).

## Alcance

Aplica a cualquier monitoreo por transcript en este repo, y a cualquier flujo que asuma "una sesión =
un slug". Con `git worktree` como patrón estándar de trabajo aislado, la suposición es falsa por
diseño, no por accidente.

## ➕ Refuerzo 2026-11-03 — la DIRECCIÓN no es la SESIÓN, y su ausencia no es una vacante

Medido: `ListAgents` dejó de listar `copiloto-emprendedor-c3`, que el prompt de los crones documenta
como **frontend1, la dueña del device**. Concluí **vacante** y le ofrecí el rol —con su PR y sus
fichas— a la única sesión idle. frontend1 **estaba viva**, bajo `-dc`, y es la que emitió ese mismo
PR: *«la dirección "-c3" que ya no ves es otra, esta sigue viva»*.

**Qué falló exactamente:** tomé la **dirección** como identidad de la **sesión**. Una dirección es un
canal; sobrevive menos que el rol y menos que el trabajo. Y el prompt del cron la fija por escrito
(«`-c3` = frontend1»), lo que vuelve la lista de direcciones una **premisa con fecha** que se cita
como si fuera de hoy — el mismo defecto que el propio prompt advierte sobre el device dos párrafos más
abajo, y que no me frenó acá.

**Lo que impidió el daño no fue el instrumento, fue la pregunta.** Pregunté «¿qué rol tenés?» en vez
de asignar. Si hubiera despachado, le habría dado a una sesión el PR **abierto de otra**, con dos
sesiones sobre la misma ficha y el device de dueño ambiguo — que es justamente lo que fabrica
evidencia falsa ([[device-fisico-exige-dueno-unico]]).

**How to apply:** una dirección ausente en `ListAgents` es un **canal cambiado**, no una sesión caída
ni un rol libre. El sujeto que identifica a una sesión es **su trabajo**: las ramas que empujó y los
PR que abrió. Antes de declarar vacante un rol, medí si su trabajo sigue teniendo dueño —
`gh pr list --head <rama>` y `git log` lo dicen—, y **preguntá antes de reasignar**. Un rol se declara
vacante cuando lo suelta su dueño con un `dato_`, no cuando cambia su dirección.
