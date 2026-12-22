# Siguiente sprint — lo que la auditoría no pudo ver

**Abierto:** 2026-08-13 · planificación · **NO arrancar todavía** — disparador: cierre del sprint
post-beta en curso (`docs/copiloto-emprendedor/Auditorias/2026-08-12-DEUDA-diferidos-con-dueno-y-fecha.md`,
D12/D6/D2/D3/D1/D4/D11/D9). Este documento es scope, no contrato — cuando el sprint actual cierre,
planificación baja los contratos reales a partir de esto.

---

## Por qué existe

El sprint en curso cierra la deuda que la ronda de auditorías **supo nombrar**. Este documento es la
otra mitad: lo que quedó fuera **por diseño**, no por olvido — cosas que ninguna auditoría interna
puede probar sola. Cerrar el sprint actual con evidencia no es lo mismo que "robustez completa"; este
es el techo real que queda después.

## Los 4 ítems

### 1. E3 — durabilidad ante restart real del worker

Es el moat del producto. Hoy la evidencia es **sólo estructural** (0 no-determinismo, `RetryPolicy`
acotada al 100%, `continue_as_new` con flush) — nunca comportamental. El script ya existe y está listo:
`scripts/e2e_g6_durabilidad_worker_restart.py`. **No se fuerza un deploy para conseguir el restart**
(sería el mismo rodeo que ya bloqueó el clasificador de seguridad, con otro nombre). Disparador de
arranque: el próximo deploy real de `apps/copiloto`/`motor` que reinicie `uc-copiloto-worker.service`
**por mérito propio**.

### 2. Login Google end-to-end en browser real

El gate app-side (`ensure-tenant`, allowlist) ya está cerrado con test positivo+hostil. Lo que falta
es el tramo browser real — un browser headless no pasa el challenge/2FA de una cuenta Google real.
Necesita una **cuenta de prueba Google dedicada** + correrlo con browser no-headless a mano. Decisión
del operador, no de una sesión sola (`decision_frontend-a-todos_pedido-cuenta-google-de-prueba-para-e2e-oauth.md`).

### 3. Nada de esto pasó por un pentest externo, chaos testing, ni carga real

Las 3 pasadas de auditoría fueron **internas** (0 P0 encontrado) y corridas con **0 usuarios reales**
— la beta todavía no abrió. Ningún test hasta ahora ejercitó: fallo de dependencia externa inyectado
(Groq/OpenAI/MercadoPago/AFIP caídos a mitad de turno), carga concurrente real, o un adversario externo
sin conocimiento del código. Alcance a decidir con el operador cuando la beta tenga los primeros
testers reales — no es un ítem con dueño de sesión hoy, es una categoría a abrir.

### 4. D12 a escala real — el fix reduce la tasa de falla, no la garantiza

Si el spike de D12 (contrato en curso) converge a "0/5 dos veces", eso es evidencia de que el bug
identificado se corrigió — **no** una garantía contra un 3er o 4to modo de falla no visto todavía, a
escala, con el fraseo real y variado de usuarios (el ReAct sigue siendo no-determinístico). Seguimiento:
una vez con testers reales, medir la tasa de éxito real de `facturar por voz` sobre volumen real, no
sólo sobre el dataset sintético de 5 casos.

## Regla de arranque

Ninguno de estos 4 arranca por decisión de sesión sola:
- **1 y 4** tienen disparador propio (deploy real / testers reales) — no se fabrican.
- **2** espera una decisión operativa (cuenta de prueba).
- **3** ni siquiera tiene dueño de sesión todavía — es scope a abrir con el operador.

Cuando el sprint actual cierre, este documento pasa a ser la base del contrato siguiente — no se
re-descubre desde cero.
