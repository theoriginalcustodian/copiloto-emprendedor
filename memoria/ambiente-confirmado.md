---
name: ambiente-confirmado
description: Lo que se confirma tiene que incluir todo lo que cambia el efecto, también lo que vive fuera del borrador (ambiente de ARCA).
metadata:
  type: feedback
---

# El ambiente se muestra, y la factura sale en ése o no sale (E1.180)

**Regla.** El ambiente de ARCA se lee al abrir el borrador y se muestra (`ambiente` en el estado). Al confirmar se compara con el
de la reserva del número: si difiere no se pide nada y se pregunta de nuevo. PDF, Drive y marca de anulada usan el ambiente donde
salió, no el activo.

**Por qué.** Cada paso leía por su cuenta el ambiente activo: entre mostrar y emitir podía cambiar, y nada comparaba.

**Cómo se aplica.** `workflow.patched("salir-en-el-ambiente-confirmado")` se llama sólo si difieren, así las demás historias no
llevan marca. Una historia que pasó por el aviso no se puede leer con el código anterior.
