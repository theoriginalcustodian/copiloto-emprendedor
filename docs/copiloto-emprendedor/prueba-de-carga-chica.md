# Prueba de carga chica (E1.23)

Medido el 24/12/2026 sobre `d29f5abb` (`main` `c4a82d68` más la prueba), en la nube: 4 núcleos y 16 GB, con la web, el worker, Postgres y Temporal en la misma máquina. Se repite con `bash scripts/ci/backend-nube.sh tests/carga/carga_conversaciones.py -s -q` (unos 15 minutos). Desde E1.54, `por_defecto` ya guarda 10 conexiones y `pool_en_uno` repite el valor de ese día.

Cada conversación manda 4 mensajes seguidos y pregunta la respuesta cada 1,5 s, como la web. El modelo es simulado y tarda 1,5 s. «Aguanta N» es el último escalón con p95 menor a 5 s y sin respuestas perdidas; de dos repeticiones vale la peor.

## Respuesta

Con los valores de ese día se contestan en menos de 5 s **entre 100 y 120 conversaciones a la vez**, y lo primero que cede es la **espera de turno del modelo** (tope de 40 llamadas a la vez). Con ese tope en 400 (y 800 activities) se llega a **entre 140 y 160**; 160 es el máximo que prueba.

Son rangos porque la prueba se corrió dos veces por separado: las tablas son de la primera (120, 160 y 120) y la segunda dio 100, 140 y 120 ([auditoría del PR 1920](https://github.com/theoriginalcustodian/copiloto-emprendedor/pull/1920)). El número es grueso: como se pregunta cada 1,5 s, los tiempos saltan de 3 a 4,5 y a 6 s. A 120 el margen es de 0,15 s.

## Resultados

### `por_defecto`

| Conversaciones | p95 (s) | Perdidas | Errores | CPU web % | CPU worker % | Conexiones abiertas | Por mensaje |
|---|---|---|---|---|---|---|---|
| 20 | 3.02 | 0 | 0 | 5 | 9 | 0 | 0.0 |
| 40 | 3.04 | 0 | 0 | 9 | 18 | 132 | 0.82 |
| 60 | 3.03 | 0 | 0 | 11 | 24 | 210 | 0.88 |
| 80 | 3.18 | 0 | 0 | 22 | 33 | 681 | 2.13 |
| 100 | 4.7 | 0 | 0 | 26 | 33 | 1117 | 2.79 |
| 120 | 4.85 | 0 | 0 | 31 | 36 | 1460 | 3.04 |
| 140 | 6.4 | 0 | 0 | 34 | 36 | 1893 | 3.38 |
| 160 | 6.52 | 0 | 0 | 34 | 36 | 2174 | 3.4 |

aguanta 120 · cede primero turno del modelo (p95 0.007 s en 20 → 3.639 s en 140)

### `tope_subido`

| Conversaciones | p95 (s) | Perdidas | Errores | CPU web % | CPU worker % | Conexiones abiertas | Por mensaje |
|---|---|---|---|---|---|---|---|
| 20 | 3.02 | 0 | 0 | 4 | 8 | 0 | 0.0 |
| 40 | 3.06 | 0 | 0 | 9 | 18 | 118 | 0.74 |
| 60 | 3.1 | 0 | 0 | 12 | 25 | 341 | 1.42 |
| 80 | 3.13 | 0 | 0 | 19 | 32 | 653 | 2.04 |
| 100 | 3.33 | 0 | 0 | 29 | 41 | 1007 | 2.52 |
| 120 | 3.23 | 0 | 0 | 34 | 47 | 1401 | 2.92 |
| 140 | 3.39 | 0 | 0 | 38 | 51 | 1398 | 2.5 |
| 160 | 3.45 | 0 | 0 | 40 | 56 | 1566 | 2.45 |

aguanta 160 · cede primero nada hasta 160

### `pool_en_diez`

| Conversaciones | p95 (s) | Perdidas | Errores | CPU web % | CPU worker % | Conexiones abiertas | Por mensaje |
|---|---|---|---|---|---|---|---|
| 20 | 3.02 | 0 | 0 | 5 | 8 | 0 | 0.0 |
| 40 | 3.02 | 0 | 0 | 7 | 14 | 0 | 0.0 |
| 60 | 3.02 | 0 | 0 | 10 | 21 | 0 | 0.0 |
| 80 | 3.03 | 0 | 0 | 14 | 27 | 0 | 0.0 |
| 100 | 4.53 | 0 | 0 | 14 | 25 | 0 | 0.0 |
| 120 | 4.56 | 0 | 0 | 17 | 28 | 0 | 0.0 |
| 140 | 6.06 | 0 | 0 | 18 | 27 | 0 | 0.0 |
| 160 | 6.1 | 0 | 0 | 20 | 27 | 0 | 0.0 |

aguanta 120 · cede primero turno del modelo (p95 0.006 s en 20 → 3.945 s en 140)

## Qué se recomienda

- **`COPILOTO_LLM_A_LA_VEZ`** (hoy 40): es lo que limita acá. Subirlo sólo después de confirmar cuántas llamadas a la vez permite el proveedor del modelo, que esta prueba no mide. `COPILOTO_LLM_POR_CUENTA` (3) no se probó: cada cuenta tiene una sola conversación.
- **`COPILOTO_ACTIVIDADES_MAX`** (200): no mostró ser el límite; no hace falta tocarlo solo.
- **`COPILOTO_HILOS_TRABAJO`** (8): no mostró ser el límite (las activities no hicieron cola); no se probaron otros valores.
- **`COPILOTO_DB_POOL_MIN`** (era 1 al medir; desde E1.54 es 10): con 1 el pool cierra y reabre conexiones bajo carga (2.174 aperturas en 640 mensajes a las 160 conversaciones); con 10, ninguna. Baja apenas el p95 (6,5 → 6,1 s a las 160), porque conectar en la misma máquina es barato; contra un servidor con red y contraseña pesa más. Cada conexión guardada se comprueba al prestarla, así que después de un reinicio de la base los pedidos nuevos no fallan. Son tres procesos contra el mismo límite del servidor: hasta 10 cada uno, igual que antes en los picos, y ahora no se cierran al bajar.

## Qué no representa

Otra máquina; la app, la base y Temporal comparten los mismos núcleos; no hay red real; el modelo tiene una demora fija; no hay herramientas, memoria, audio ni fotos; la base está vacía; y Temporal es el servidor de pruebas, no el de producción. **No es una promesa de cuántos clientes aguanta.**
