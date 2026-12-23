---
name: powershell-siempre-en-segundo-plano
description: "Todo comando PowerShell (y lo largo) va con run_in_background; mientras corre, avanzar con otra cosa de la cola"
metadata:
  type: feedback
---

Orden del operador (2026-11-07): *«todo lo que sea powershell correlo en segundo plano y tu ve avanzando con todo lo que puedas de mientras»*.

**Why:** un comando en primer plano bloquea la pantalla principal y frena al operador (la suite completa la dejó colgada).
**How to apply:** PowerShell → `run_in_background: true` siempre, salvo lecturas instantáneas. Al lanzarlo, tomar el siguiente ítem de la cola en el mismo turno; nunca esperar mirando. Ver [[ejecutar-autonomo-no-esperar-si-dale]].
