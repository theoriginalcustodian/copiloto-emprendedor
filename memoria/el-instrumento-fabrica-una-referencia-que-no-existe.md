---
name: el-instrumento-fabrica-una-referencia-que-no-existe
description: Capturar la referencia en un viewport/modo que la referencia no soporta no produce "nada" — produce un archivo con nombre de referencia que no lo es. El instrumento no falla, y quien mire esa captura acusa al producto por un artefacto
metadata:
  type: feedback
---

**El caso (2026-09-29, criterio 3).** El criterio compara cada pantalla de la app contra el prototipo,
en **teléfono y escritorio**. El generador captura, por cada id, cuatro PNGs:
`…-app-390`, `…-proto-390`, `…-app-desktop`, `…-proto-desktop`.

**`…-proto-desktop` no es una referencia de escritorio.** El prototipo es mobile-only por diseño —
`Prototipo frontend/odobi-ui/prototipo/index.html:57-66`, **única media query en 3900 líneas**:

```css
/* En el teléfono ocupa todo; en escritorio, un marco de 390×844 para verlo en contexto. */
@media (min-width:520px){ #app{width:390px;height:844px;border-radius:40px;...} }
```

A 1440px el prototipo **no reflowea**: dibuja una maqueta de teléfono centrada sobre fondo gris. Así
que la comparación `@desktop` enfrenta el diseño *mobile* del proto contra el layout *desktop* de la
app. **Todo «desvío de escritorio» que salga de ahí es artefacto.**

## Por qué no da síntoma

El instrumento **no falla**: pide la URL, recibe 200, guarda el PNG, sale 0. Produce un archivo cuyo
**nombre afirma** lo que el contenido no cumple. No hay error, no hay vacío, no hay warning — hay
evidencia falsa con nombre correcto.

Y **acusa al producto**: quien mire `app-desktop` contra `proto-desktop` sin abrir el CSS del prototipo
reporta que la app «no respeta el diseño en escritorio». El defecto está en el instrumento y la factura
se la lleva la app ([[el-instrumento-tambien-CONDENA-no-solo-absuelve]]).

## La regla

**Antes de capturar una referencia en un modo, verificá que la referencia EXISTA en ese modo.** El
control no es «¿la captura salió?» sino **«¿la referencia cambia cuando cambio el modo?»**: capturá la
referencia en los dos viewports y **diffeá los dos archivos**. Si son iguales, no hay referencia para
ese modo — y el criterio, en ese eje, no es medible: la mitad que falta no es trabajo pendiente del
producto, es **una referencia inexistente**.

Es el mismo control que [[idempotente-no-es-convergente]] («¿si cambio el valor, cambia el recurso?»),
aplicado a la evidencia: *¿si cambio el modo, cambia la referencia?*

## La vuelta útil (no todo lo inservible es inútil)

La captura `proto-desktop` es inservible como referencia de escritorio, **pero es la referencia mobile
COMPLETA**: muestra el marco entero de 390×844 con el fondo vacío al pie. Eso resuelve otro límite del
mismo instrumento — las capturas son de **viewport**, y el proto corre con `overflow:hidden` y scroll
interno, así que «este bloque no está en el proto» normalmente significa «puede estar debajo del fold»
y **una ausencia no es afirmable**. Con el marco completo a la vista, si sobra fondo al pie, la pantalla
terminó ahí y la ausencia **sí** se puede afirmar.

**Un artefacto entendido cambia de rol: dejó de ser referencia de escritorio y pasó a ser el control de
completitud del mobile.** Lo que no se puede hacer es seguir usándolo con el nombre que tiene.

Emparentado: [[el-nombre-es-una-hipotesis-sobre-el-contenido]] · [[instrumento-que-no-mira-nunca-falla]] ·
[[un-instrumento-ciego-por-rls-dice-no-hay-en-vez-de-no-veo]] (el instrumento contesta «no hay» cuando
lo cierto es «no veo»).

---

## Refuerzo (2026-10-05): la referencia fabricada puede ser **la cita de versión de tu propio informe**

Dos formas del mismo defecto, medidas el mismo día sobre `contar-veredictos.py`:

- **El sello del instrumento.** El reporte publica `instrumento.git_blob` para que cualquiera verifique qué
  versión corrió. Se computa a propósito con `hashlib` sobre `Path(__file__).read_bytes()` —decisión
  documentada en el código, para poder sellarse sin git en el PATH— y en Windows el checkout es **CRLF**
  mientras git almacena **LF**: el valor publicado (`cfb210f6…`) da `fatal: could not get object info`, y el
  mismo contenido en LF da `06c700a3…`, que sí resuelve. Un campo llamado `git_blob` que **nunca** resuelve
  con git. Alcance medido: **0 de 2876** archivos lo publican todavía — el riesgo es del primero que lo cite.
- **Mi propia cita.** Mi informe decía «instrumento @ `527e5408`». Ese commit existía en mi checkout y **no en
  la historia de `main`**: era la rama de #770, squasheada a `515d50f6` y borrada. `git show` lo encuentra acá
  y **falla en un clon nuevo**. Era la cita que más parecía verificable del documento.

**La prueba, en una línea:** `git merge-base --is-ancestor <sha> origin/main` y `git cat-file -t <hash>`. Si
no resuelven, la referencia es verificable sólo para quien la escribió.

**Cómo aplicarlo:** antes de publicar un identificador —SHA, blob, id de corrida, ruta— preguntá *¿esto
resuelve desde un clon limpio, en la máquina de otro?* Un SHA de rama borrada y un hash computado sobre bytes
que el sistema no almacena fallan igual: **parecen** trazabilidad. Para versión de código citá el commit de
`main` que la contiene (el squash), nunca el commit en que la escribiste.

Emparentado: [[push-es-el-ultimo-paso-no-el-primero]] (el squash toma otro HEAD) ·
[[medir-contra-un-ref-que-no-existe-da-vacio-y-vacio-se-parsea-como-cero]] ·
[[un-id-que-fabrica-el-instrumento-no-puede-parecerse-a-uno-real]].

---

## 🔻 Refuerzo 2026-10-07 — el número de línea que reporté lo fabricó el pipe, no el archivo: `grep -n` numera el stream que recibe

Fui a auditar la cita `guard-deploy.sh:35-38` de una decisión ajena y la declaré equivocada contra mi
propia medición, «:16-18». La equivocada era **la mía**, y el instrumento que la fabricó era mío:

```
git show origin/main:deploy/copiloto/guard-deploy.sh | sed -n '/guard_deploy()/,/^}/p' | grep -n 'rev-parse HEAD'   -> 16
git show origin/main:deploy/copiloto/guard-deploy.sh |                                    grep -n 'rev-parse HEAD'   -> 33
```

Misma pregunta, mismo archivo, dos números. `grep -n` numera **lo que recibe por stdin**, y lo que
recibía era el fragmento que `sed -n '/…/,/…/p'` ya había recortado: el `:16` es la línea 16 **de la
función**, no del archivo. La cita ajena (`:35-38`, real `:33-36`) estaba a dos líneas; la mía, a
diecisiete — y con la forma exactamente correcta.

**Por qué es la misma clase que el resto de esta entrada:** un número de línea fabricado no se
distingue de uno real. No hay dígito fuera de rango, no hay sintaxis rara, y la línea 16 del archivo
existe y tiene código. El lector que va a buscar encuentra **otra cosa** y concluye que la cita
envejeció. El agravante: lo usé para **auditar las citas de otros**, el único trabajo donde un número
inventado se propaga firmado y con autoridad.

**How to apply:**
1. **Un número de línea sale de `grep -n` sobre el archivo completo, nunca sobre un pipe que ya
   filtró.** Si hay que recortar, se recorta *después*: `grep -n <patrón> | sed -n '…'`, no al revés.
2. **Si antes del `grep -n` hay un `sed -n '/a/,/b/p'`, un `head`, un `tail` o un `awk`, el número es
   del fragmento.** El mismo grep sobre el archivo entero es el control positivo, y cuesta un comando.
3. **Antes de reportar que la cita de otro está mal, corré tu medición de las dos formas.** Una cita
   ajena a dos líneas es redondeo; una propia a diecisiete es un instrumento roto.
4. Para números de línea sobre el estado mergeado: `git show origin/main:<path> | grep -n`, y nada
   más en el medio.
5. **Y el `basename` del reporte borra el directorio.** Media hora después del punto 4 reincidí en la
   otra mitad: barrí `git ls-tree -r --name-only origin/main -- scripts`, que **incluye
   subdirectorios**, imprimí la lista con `basename`, y reporté 15 rutas `scripts/<x>.py` de las que
   dos **no existen** — viven en `scripts/ci/` y `scripts/evidencia/`. Lo cazó el `git show` que falló
   (`fatal: path ... does not exist`), no yo. **Un instrumento que acorta la ruta para que el reporte
   quepa fabrica rutas; imprimí el path tal como lo devolvió la búsqueda.**
6. **Y `git grep -l <nombre>` cuenta los comentarios.** En el mismo barrido declaré un script
   «cableado en `lint.sh`» porque el nombre aparecía ahí: las dos líneas eran un comentario que
   explica, textualmente, que ese script **NO puede entrar** al CI. Un grep por nombre no distingue
   «lo invoca» de «explica por qué no lo invoca» — [[el-guard-se-satisface-con-su-propio-comentario]].

Emparentado: [[instrumento-que-no-mira-nunca-falla]] · [[al-juez-tambien-hay-que-darle-el-plano]].

---

## Refuerzo 2026-11-05 — la referencia inventada no era una captura: era un NÚMERO dentro del DoD

El mismo mecanismo, un nivel más arriba: no inventé el archivo, inventé **el conjunto contra el cual
se compara**. El DoD de `SM-P5` y `SM-P6` del sprint de pulido decía *«comparar el dock de cada
función contra el chat en **las 5 pieles**»*. Lo escribí yo, sin instrumento.

**Medido:** el sistema declara **DOS** pieles — `apps/mobile/src/modules/ajustes/skinsCatalogo.ts:6`
(«Catálogo de presentación de las 2 pieles ODOBI»), `:17`, `:22`, `PantallaSkins.tsx:11,138`, y
`PantallaSkins.test.tsx:88` dice textual que «Nocturno» se eliminó y «el sistema declara DOS pieles».
«Como el teléfono» **no es una piel**, es una regla (`PantallaSkins.tsx:20`).

**Por qué es el mismo defecto y no otro.** Una referencia fabricada no produce un error: produce algo
con el nombre correcto que nadie puede distinguir de lo real. Acá produjo un **DoD imposible de
cumplir**, y el costo lo pagó el ejecutor, no yo: frontend1 corrió la pasada de device, llegó al
punto 7, abrió Ajustes → Apariencia, encontró dos opciones y tuvo que **devolver la pregunta**
(«no sé a qué refieren las 5 pieles»). Un punto de DoD gastado en averiguar que el criterio no
existía.

**Lo que lo caza:** un DoD que cuenta elementos («las 5 X», «los 9 Y», «las 4 funciones») es una
afirmación medible como cualquier otra, y la escribe quien baja el contrato — que es justo quien no
va a ejecutarla y por eso no tropieza con el número. **Antes de escribir un número en un DoD, el
`path:línea` que lo cuenta va en la misma oración.** Si no lo tengo, el DoD dice «en cada piel
disponible», no «en las 5».

**Lo que NO se retira:** la comparación en sí era correcta y sigue en pie. Lo que se retira es el
cardinal. El punto 7 se cumple con dos pieles.

## ➕ Refuerzo 2026-11-03 — la referencia fabricada entró en un **DoD**, que es peor que en un reporte

Escribí en `SM-N53` que los casos sin rastro eran `schedule_to_start` y `NotFound`, **por analogía
con los modos de falla de Temporal**, sin medirlos contra **este** workflow. manejo-de-errores midió:
`NotFound` sí, el timeout `start_to_close` sí, y **`schedule_to_start` no existe en el workflow**.

**Por qué en un DoD es peor que en un reporte.** Un dato inventado en un reporte se refuta leyéndolo
contra el sistema. Un caso inventado en un **DoD** se convierte en **trabajo**: el dueño lo toma, no
puede reproducirlo, y de ahí sale cualquiera de las dos salidas malas — lo declara cumplido «porque
no se da» (y el DoD queda verde por un caso que nunca existió), o se atasca persiguiendo un fantasma.
El DoD es el contrato de cierre: lo que se escriba ahí **se va a intentar probar**.

**Lo que lo hizo pasar:** el caso inventado era el **más plausible** de la lista. `schedule_to_start`
es un modo de falla real de Temporal, el nombre es correcto, y aparecía al lado de dos casos que sí
existen. Un id plausible y uno real no se distinguen al leerlos — y acá la vecindad con los
verdaderos le prestó credibilidad.

**Y el hallazgo que vino con la corrección vale más que el error:** la medición cambió la **forma del
fix**. Saltear **enumerando tipos** («si la causa es `ApplicationError`») dejaría a `NotFound` sin
ningún rastro, porque `NotFound` *es* un `ApplicationError`. La regla correcta es la **marca
positiva**: saltear sólo cuando el interceptor marcó que ya depositó. **Enumerar lo que hay que
ignorar es una lista que envejece; preguntar si el rastro bueno ya existe, no.**

**How to apply:** un caso nombrado en un DoD se **mide contra el sistema concreto** antes de
escribirlo, no se deriva del catálogo de modos de falla de la tecnología. Si no se midió, va con
`[NO MEDIDO]` **y el DoD no lo exige** — exigir lo no medido es pedir que otro demuestre algo que
nadie vio.
