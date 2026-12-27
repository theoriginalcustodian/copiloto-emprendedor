# Recorridos de la app (Maestro)

Cada guion recorre una función de la app como la usaría una persona y comprueba el resultado en la pantalla **y** en el
servidor de prueba. No usa cuentas reales, ni ARCA, ni el modelo real.

## Correrlos en web

```bash
bash apps/mobile/e2e/correr-web.sh          # todos menos `solo-android`
bash apps/mobile/e2e/correr-web.sh gasto    # uno solo, por etiqueta
```

Hace falta lo mismo que para `scripts/entorno-prueba/entorno.sh` (Docker y Temporal) y Chrome. La primera vez baja
Maestro 2.14.0 y comprueba su suma. Si el servidor de prueba ya estaba levantado lo usa y lo deja; si lo levanta, lo baja
al terminar. La última línea dice cuántos pasaron y dónde quedaron las capturas y los registros.

Variables: `UC_E2E_PUENTE_PORT`, `UC_E2E_HERRAMIENTAS`, `UC_E2E_SALIDA` y las `UC_ENTORNO_*` del servidor.

## Correrlos en un Android virtual

Lo hace solo el workflow `android-virtual.yml` en un PR que toque los guiones o estos comandos, y se puede lanzar a mano
con una etiqueta. Compila el APK de prueba (`compilar-apk.sh`), levanta el servidor de prueba, prende un Android 34 con
pantalla de Pixel 5 y corre todos con `correr-android.sh <apk> [etiqueta]` (mismas salidas que `correr-web.sh`). Ese
comando también sirve en una máquina con un Android virtual ya prendido, sin la app de producción instalada, y con el
servidor levantado con `UC_ENTORNO_HOST_PUBLICO=10.0.2.2`. Antes de correr comprueba que el modo avión corta la red.

En un PR, si no cambió nada de lo que entra al APK, no se compila: se usa el guardado. `huella-apk.sh` calcula una huella
de todo lo versionado menos una lista corta de exclusiones (guiones, pruebas, documentación y servidor), más las versiones
de Node y de la imagen del ejecutor; un archivo nuevo o desconocido obliga a compilar. Lanzado a mano compila siempre, y la
primera corrida de cada PR también, porque GitHub no comparte la caché entre PR. Cuál se probó figura en el resumen, en el
registro del trabajo `compilar` y en `salida/apk.txt`. Antes de sumar una exclusión: de más se compila, de menos se prueba
un APK viejo. La compilación para publicar no usa nada de esto.

Queda por guion el resultado, las capturas y el video en partes de hasta 3 minutos, más los registros del Android y del
servidor (artefacto `android-recorridos`, 7 días). Cuando uno falla, el final de su consola y lo que había en pantalla
salen también en el registro del trabajo.

Sin probar: iPhone, un teléfono real, los arrastres con el dedo y el botón de lanzarlo a mano.

## Qué cubre cada uno

| Guion | Qué recorre | Qué comprueba en el servidor |
|---|---|---|
| `alta` | Crear la cuenta por correo y leer los textos legales | Los términos quedaron aceptados |
| `gasto` | Cargar, corregir y borrar un gasto | El gasto existe, el total sube y al borrarlo vuelve |
| `factura` | Emitir una factura en homologación y anularla | CAE de prueba y factura anulada |
| `cobro` | Anotar un ingreso a mano | El ingreso figura con su monto |
| `chat` | Conversar y guardar el gasto que propone Odobi | El gasto existe |
| `midia` | Anotar una tarea en Mi día | La tarea existe |
| `cliente` | La ficha de un cliente con historial y deuda; archivarlo y recuperarlo | La deuda de la factura creada antes; archivado y recuperado |
| `listas` | Llegar a lo más viejo de gastos, ingresos, presupuestos, comprobantes y clientes | Antes de abrir: recorre las páginas y completa las que no alcanzan a tener dos |
| `cuenta` | Descargar los datos y borrar la cuenta | La cuenta ya no entra |
| `corte-de-red` | Perder y recuperar la red con la sesión abierta | Sólo Android |
| `atras` | «Atrás» cierra «Tus funciones», una función y el chat sin salir de la app | Sólo Android |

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
   `name`, `tags: [<nombre>]` y en la primera línea qué recorre. Los dos comandos lo toman solos.
2. Si no entra en 1.600 de alto, agregar `# alto-web: <n>`.
3. Comprobar el resultado con una acción en `scripts/api.js`.
4. Que cree su propia cuenta con `_alta.yaml`, o que mire sólo lo que él creó.
5. `maestro check-syntax flujos/<nombre>.yaml` y romper a propósito la función para verlo fallar.
