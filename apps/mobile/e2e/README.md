# Recorridos de la app (Maestro)

Cada guion recorre una función de la app como la usaría una persona y comprueba el resultado en la pantalla **y** en el
servidor de prueba. No usa cuentas reales, ni ARCA, ni el modelo real.

## Correrlos en web

```bash
bash apps/mobile/e2e/correr-web.sh          # los siete
bash apps/mobile/e2e/correr-web.sh gasto    # uno solo, por etiqueta
```

Hace falta lo mismo que para `scripts/entorno-prueba/entorno.sh` (Docker y Temporal) y Chrome. La primera vez baja
Maestro 2.14.0 y comprueba su suma. Si el servidor de prueba ya estaba levantado lo usa y lo deja; si lo levanta, lo baja
al terminar. La última línea dice cuántos pasaron y dónde quedaron las capturas y los registros.

Variables: `UC_E2E_PUENTE_PORT`, `UC_E2E_HERRAMIENTAS`, `UC_E2E_SALIDA` y las `UC_ENTORNO_*` del servidor.

## Qué cubre cada uno

| Guion | Qué recorre | Qué comprueba en el servidor |
|---|---|---|
| `alta` | Crear la cuenta por correo y leer los textos legales | Los términos quedaron aceptados |
| `gasto` | Cargar, corregir y borrar un gasto | El gasto existe, el total sube y al borrarlo vuelve |
| `factura` | Emitir una factura en homologación y anularla | CAE de prueba y factura anulada |
| `cobro` | Anotar un ingreso a mano | El ingreso figura con su monto |
| `chat` | Conversar y guardar el gasto que propone Odobi | El gasto existe |
| `midia` | Anotar una tarea en Mi día | La tarea existe |
| `cuenta` | Descargar los datos y borrar la cuenta | La cuenta ya no entra |
| `corte-de-red` | Perder y recuperar la red con la sesión abierta | Sólo Android: todavía no se corrió |

## Qué no se puede ver en web

Que la web pase comprueba el guion y la lógica, **no** la app en un teléfono.

- Arrastres: los paneles se abren tocando la pestaña, no arrastrando.
- El teclado del teléfono: no tapa nada ni cambia el alto de la pantalla.
- Un botón deshabilitado: Maestro lo toca igual y no falla; el guion lo detecta recién en el paso siguiente.
- El modo avión (`corte-de-red`).
- Compartir y guardar archivos: en web la descarga de los datos muestra un aviso de error; sólo se comprueba el pedido.

El puente (`web/puente.mjs`) copia `data-testid` a `id`, que es lo que Maestro lee en web.

## Agregar uno

1. Archivo nuevo en `flujos/` (los que empiezan con `_` son partes reutilizables), con `appId: app.copiloto.emprendedor.e2e`,
   `name`, `tags: [<nombre>]` y en la primera línea qué recorre. `correr-web.sh` lo toma solo.
2. Si no entra en 1.600 de alto, agregar `# alto-web: <n>`.
3. Comprobar el resultado con una acción en `scripts/api.js`.
4. Que cree su propia cuenta con `_alta.yaml`, o que mire sólo lo que él creó.
5. `maestro check-syntax flujos/<nombre>.yaml` y romper a propósito la función para verlo fallar.
