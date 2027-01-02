---
name: pruebas-backend
description: Leer al escribir o auditar tests de aislamiento por prefijo de id de Temporal, o tests de facturación que dependan del tiempo.
metadata:
  type: feedback
---

- **El prefijo de un id de Temporal no aísla solo.** `STARTS_WITH` con el prefijo de la cuenta `t` también trae los ids de
  `t-2`. Con ids reales (UUID) no se llega, pero el resto del id se controla contra las formas conocidas (`_FACTURA_ID` en
  `web.py`). Un listado nuevo por prefijo necesita el mismo control y un test con dos cuentas de nombres parecidos.
- **El libro simulado (`Libro`, en `test_dos_notas_de_credito.py`) no mira fechas.** Lo que depende del tiempo (ventanas,
  «desde cuándo») se prueba con el libro real (fixture `m` de `test_afip_libro_por_ambiente.py`).

**Por qué:** las dos fallas pasaban con los tests verdes (E1.178).
**Cómo aplicarlo:** antes de dar por probado un aislamiento o una ventana, sacá el filtro y mirá que el test caiga.
