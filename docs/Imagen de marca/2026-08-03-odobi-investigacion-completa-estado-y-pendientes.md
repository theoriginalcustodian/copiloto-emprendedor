# Odobi — investigación completa: estado del rebrand, evidencia y pendientes para retomar

> **Fecha:** 2026-08-03 · **De:** sesión Planificación · **Para:** quien retome esto en la próxima
> sesión (humano o agente) — este doc reemplaza tener que releer el chat de Claude Design.
> **Qué es esto:** consolidación de DOS pasadas de investigación sobre el proyecto de diseño
> "Copiloto emprendedor Odobi" (vive en Claude Design, fuera de este repo) — la primera leyó lo que
> pudo del chat (46%, cap técnico) y los `.dc.html` por metadata; la segunda leyó los `.dc.html`
> **completos** (sin el cap del chat, que es por-conversación no por-archivo) y cerró con evidencia
> textual/estructural 3 de los 5 pendientes que la primera había dejado abiertos.
> **Fuente primaria de la identidad** (brief + handoff funcional) ya vive en esta misma carpeta:
> `ODOBI_Brief_Visual.md` y `2026-07-23_handoff-diseno-nuevo-cascaron-mapa-funcional-completo.md`.
> Este doc no los duplica — los referencia y agrega todo lo que se investigó DESPUÉS de ellos.

---

## 0. Advertencia metodológica — leer antes de confiar en cualquier fecha/cita de abajo

El historial de chat del proyecto de diseño se pudo leer **sólo parcialmente**: el tool de lectura de
conversaciones de Claude Design tiene un cap de 256 KiB **sin paginación real** (el parámetro
`chat_id` sólo filtra entre chats distintos del proyecto, no pagina dentro de uno) y la conversación
real pesa ~571 KB. Se leyó aproximadamente el **46%** — todo hasta **2026-07-24 02:18 UTC**, punto en
que el archivo se corta a mitad de un mensaje del usuario. Confirmado con 2 intentos independientes
(sin `chat_id` y con `chat_id` explícito) que devuelven el mismo corte byte a byte. **El 54% restante
—incluida toda la sesión de símbolo/ícono del 2026-08-02— sigue sin poder leerse por este canal.**
Única vía: abrir el proyecto directo en `claude.ai/design` (ver URL en §5).

En cambio, los archivos `.dc.html` individuales **sí se pudieron leer completos** (cada uno cabe bajo
el cap de 256 KiB por archivo) — son la fuente de evidencia más confiable de este doc.

Lo que sigue combina tres tipos de evidencia, marcados explícitamente en cada punto:

- **Texto capturado** — leído literalmente del chat, con hora UTC. Confianza alta.
- **Evidencia de archivo** — leído literalmente de un `.dc.html` (título interno, comentario, cita
  textual dentro del propio HTML/CSS). Confianza alta — no depende del chat.
- **Inferencia** — se reconstruye a partir de contenido/estructura sin declaración explícita.
  Confianza media. Nunca se disuelve en prosa segura: lleva `[ASSUMED_PENDING_VERIFY]` o
  `[REQUIRES_LIVE_VALIDATION]` cuando corresponde.

---

## 1. Qué es Odobi (del brief visual del proyecto)

Copiloto conversacional y de voz para emprendedores en Argentina — **el mismo producto de este
repo**, con nueva marca. Fuente: `ODOBI_Brief_Visual.md` (esta misma carpeta).

### 1.1 Identidad verbal

- **Esencia de marca:** respaldo — *"emprender sin estar solo"*.
- **Posicionamiento:** *"El socio que ve tu negocio entero, sin quedarse con la mitad."*
- **Tagline:** *"No emprendas solo."*
- **Arquitectura de marca:** Odobi + descriptor *"tu copiloto emprendedor"* — el descriptor acompaña,
  nunca compite con el nombre.
- **Pronunciación:** o-DO-bi (grave).
- **Caja:** SIEMPRE "Odobi" (mayúscula inicial, resto minúscula) — **nunca** "ODOBI" en mayúsculas
  sostenidas, en ningún entregable.

### 1.2 Personalidad

Hombre ~35 años simbólico, canchero pero serio, capaz, sincero, calidez rioplatense.

**Nunca:** servicial-genuflexo, técnico-frío, gurú motivacional, corporativo-solemne, infantil. Ni
startup juguetona con blobs/degradés, ni fintech azul-corporativa.

### 1.3 Símbolo

Abstracto — explícitamente **no** personaje ni mascota. Territorio conceptual: *"la O de Odobi
fusionada con la voz/onda de sonido"* — el producto al que le hablás.

Punto de partida del brief (no imposición cerrada): **"La O que habla"** — O concéntrica partida que
irradia ondas.

Riesgo de ejecución que el brief ya señalaba de entrada: que no se lea "ojo" ni "diana de tiro"; y
que tenga grosor suficiente para sobrevivir a 16px (favicon). **Este riesgo se concretó — ver §4.**

### 1.4 Paleta — DECIDIDA, no negociable

| Rol | Color | Hex |
|---|---|---|
| Lienzo | Blanco / crema | `#FFFFFF` / `#F7F3EC` |
| Estructura | Negro tostado | `#1A1512` |
| Acento (único, ≤10% de superficie) | Terracota | `#DE7250` |
| Acento sobre fondo claro | Terracota profunda | `#B04A2E` |
| Apoyo | Arena | `#E8A088` |

**Proporción obligatoria: 60/30/10** — blanco/crema ≈60%, negro tostado ≈30%, terracota nunca más del
10% de superficie.

**Racional:** el naranja despega de la categoría — fintech/IA argentina vive en azul-violeta
(Ualá, Brubank, MercadoPago).

**Contraste verificado (WCAG):**

| Combinación | Ratio | Resultado |
|---|---|---|
| Texto negro tostado sobre terracota | 5.71:1 | ✅ |
| Texto blanco sobre terracota | 3.17:1 | ❌ |
| Terracota `#DE7250` como texto sobre crema | 2.86:1 | ❌ |
| Terracota profunda `#B04A2E` como texto sobre crema | 4.91:1 | ✅ (usar esta, no `#DE7250`, para texto) |

**Consecuencia de diseño directa:** NO puede haber un ícono de app con fondo terracota pleno. Las
aplicaciones válidas del isotipo son: terracota sobre negro tostado, negro tostado sobre crema/blanco,
o monocromo.

**Confirmado en TODOS los archivos leídos (2ª pasada, 7 `.dc.html`):** paleta y tipografía Inter para
UI se mantienen consistentes sin contradicción con el brief en ese eje.

### 1.5 Tipografía — DECIDIDA por el brief, brecha de ejecución confirmada (ver §4)

- **Logotipo / display / títulos:** NeueEinstellung Bold (licencia adquirida).
- **Cuerpo / UI:** Inter (Regular, Medium) — Google Fonts.

### 1.6 Entregables requeridos del sistema de marca

1. Isotipo — positivo, monocromo, negativo sobre negro/terracota.
2. Lockup horizontal (isotipo + "Odobi" + descriptor).
3. Lockup vertical.
4. Ícono de app — fondo negro tostado y fondo crema — + favicon.
5. Área de resguardo / tamaño mínimo.
6. Usos incorrectos — mínimo 6 casos.
7. Archivos SVG editable + PNG.
8. Deseable: propuesta de animación del isotipo.

**Ninguno de estos 8 entregables existe todavía como archivo formal y cerrado** — lo que existe son
exploraciones (`Odobi Marca 10 Variantes.dc.html`, `Odobi Marca O Interior.dc.html`) sin variante
seleccionada. El lockup horizontal/vertical directamente no tiene archivo propio todavía.

### 1.7 Evaluación contra los 7 criterios de Chaves (*La Marca Corporativa*)

Calidad gráfica genérica · ajuste tipológico · vigencia · versatilidad (de 16px a vía pública) ·
vocatividad · singularidad (diferenciarse de: **Odoo** — riesgo fonético ya conocido —, de asistentes
IA genéricos con esferas/orbes, y de fintechs azul-violeta como Ualá/Brubank/MercadoPago) ·
reproducibilidad (1 tinta, monocromo, bordado, sello).

**Contacto del brief:** Martin, cofundador.

---

## 2. El handoff funcional — fuente de verdad que el rebrand visual debe respetar

Antes de este rebrand ya existía en este mismo repo (y también subido al proyecto de diseño como
insumo): `2026-07-23_handoff-diseno-nuevo-cascaron-mapa-funcional-completo.md` (esta misma carpeta) —
el mapeo completo de toda la funcionalidad real de la app (pantallas, flujos, arquitectura,
invariantes de UX) contra el código verificado.

**La tensión que el proyecto de diseño tuvo que resolver:**

- La cáscara actual de la app es un sistema **"glass" oscuro multi-tema** (5 skins:
  cian/violeta/ámbar/medicalWhite/black), tipografía Space Grotesk + JetBrains Mono, con un panel
  deslizable de dos capas (escritorio de funciones + conversación) — **muy distinto** de la
  identidad Odobi (clara, cálida, Inter, terracota).
- **6 principios que ningún rediseño puede romper**, heredados del handoff funcional:
  1. Voz como camino primario.
  2. La respuesta puede tardar — fire-and-forget + polling, sin streaming.
  3. Sesión única y permanente — no existe "nueva conversación".
  4. Lo irreversible siempre se confirma con card nombrando el servicio real.
  5. Un solo glass a la vez — invariante anti-bug de device.
  6. Todo por tokens y multi-tema — nada de hex sueltos.

---

## 3. Historial real del proyecto de diseño — cronología

### 3.1 Cronología capturada del chat (todo 2026-07-24, horas UTC — texto capturado, confianza alta)

| Hora UTC | Evento |
|---|---|
| 01:00 | Usuario pide reusar un diseño previo de otro proyecto ("Waves Ligeras"); el asistente descubre que ese PDF es en realidad la propuesta de rebrand Odobi (`propuesta_a_charlar.pdf`, esta carpeta). |
| 01:18 | Usuario sube el brief visual + el handoff funcional completo, pide "una ui/ux totalmente coherente con el copiloto emprendedor". El asistente identifica la tensión: brief = identidad clara/cálida/terracota; producto real = cáscara oscura "glass" multi-tema. |
| 01:20 | **El usuario resuelve la tensión.** Cita literal: **"La nueva UI adopta la identidad Odobi"** — clara/terracota como piel principal, mobile + web, pide bocetar antes de construir. |
| 01:24 | **Turno 1** — 4 direcciones low-fi: **1a** (mobile panel deslizable fiel al handoff), **1b** (mobile conversación-primero), **1c** (web dos paneles), **1d** (componentes: HUD de voz, gate de confirmación, tarjeta editable, Mi día). |
| 01:29 | Usuario pide modo oscuro y **confirma 1c para web**. |
| ~01:35 | **Turno 2** — variantes dark, cita textual del propio archivo: *"Dark de **1a** (mobile) y **1c** (web)."* — 1b no recibió variante oscura. |
| 01:53 | Usuario: se ve "muy plano...estricto...fijo", pide profundidad/relieve/tarjetas retroiluminadas. |
| ~01:57 | **Turno 3** — material con profundidad, cita textual: *"Misma estructura de **1a**, pero con relieve..."* |
| 02:12–02:14 | Usuario pide bajar intensidad de los glows en mobile claro, después aplicar mismo criterio a web. |
| — | **Turno 4** — web claro/oscuro con profundidad. |
| ~02:14 | Usuario pide **eliminar los glows/globos** — "con la profundidad ya está bien...más limpio y elegante". El asistente saca 25 glows, deja sólo sombra/relieve. |
| ~02:15 | Usuario pide, como experimento aparte ("no implementes nada" primero), un skin "Matrix". El asistente propone 4 ideas; el usuario pide los 4. |
| — | **Turno 5** — 4 skins Matrix bocetados. |
| **02:18** | **El usuario DESCARTA TODO Matrix por completo.** Cita literal: **"elimina todos los experimentos de matrix...no me gusta ninguno....dejemoslo todo como estaba"**. El asistente borra el Turno 5 entero. **Queda vigente: Turnos 1-4** (shells low-fi + dark + material con profundidad limpio, sin glows). |
| 02:18 (fin del texto capturado) | El asistente pregunta: **"¿Seguimos con el plan de construir la app interactiva? Sólo falta que confirmes el shell mobile (1a o 1b)."** El usuario responde "excelente...ahora quiero qu[CORTADO]" — el archivo se corta ahí. Ver §4 — **esto SÍ se resolvió, por evidencia de archivo, no de chat.** |

### 3.2 Lo que pasó después de 02:18 — reconstruido por evidencia de archivo (2ª pasada)

- **03:39 UTC (24/07)** — `Odobi Mobile.dc.html`, galería agrupada de TODAS las exploraciones
  (concepto O, glass, profundidad, dark, shells, componentes) — sigue siendo **galería de
  exploración**, no una app cerrada.
- **03:42 UTC** — `Odobi Web.dc.html`, equivalente web.
- **03:59–04:00 UTC** — `Odobi Mobile Mariposas.dc.html` y `Odobi Web Mariposas.dc.html`. Set más
  resuelto y completo de pantallas de producto (incluye ya facturación de 4 pasos). El "Home" muestra
  un escritorio (grid 4 columnas de íconos de función) como pantalla base + pantalla separada de
  conversación — **consistente con 1a, no con 1b** (ver §4.1). Sobre el nombre "Mariposas": no es un
  concepto de diseño literal (no hay elementos de mariposa) — es, con alta probabilidad, un codename
  automático de Claude Design para un fork/iteración (mismo patrón que "Waves Ligeras" al inicio).
  `[ASSUMED_PENDING_VERIFY]` el motivo exacto del nombre.
- **2026-08-02, 23:23–23:24 UTC** — actividad **más reciente** del proyecto (la única sesión del
  54% no leído del chat que dejó rastro de archivos): se crean/editan `Odobi Marca O Interior.dc.html`,
  `Odobi Marca 10 Variantes.dc.html`, `Iconos Odobi.dc.html` — sesión dedicada exclusivamente al
  símbolo/isotipo/ícono, separada de las pantallas de producto.

---

## 4. Los 5 pendientes de la 1ª pasada — resolución de la 2ª pasada (lectura de archivo completo)

Método de la 2ª pasada: `list_files(depth:-1)` confirmó que el árbol de archivos no cambió desde la
1ª pasada (mismo inventario, ver §5). Se leyeron **completos** los 7 `.dc.html` de diseño (todos caben
bajo el cap de 256 KiB por archivo, a diferencia del chat). Ningún archivo contenía texto que pareciera
instrucciones dirigidas a un modelo — es contenido de diseño (HTML/CSS/SVG) de principio a fin.

### 4.1 Shell mobile: 1a o 1b — ✅ RESUELTO

**Evidencia de archivo** (no de chat, que sigue cortado): `Boceto Odobi.dc.html` conserva las
secciones etiquetadas de la Turno 1 (`id="1a"` = *"Panel deslizable (fiel al handoff)"*, `id="1b"` =
*"Conversación primero (voz protagonista)"*). Los turnos siguientes referencian explícitamente **sólo
1a**: Turno 2 dice textualmente *"Dark de 1a (mobile) y 1c (web)"*; Turno 3 dice *"Misma estructura de
1a, pero con relieve..."*. **1b nunca vuelve a ser referenciado después de su aparición en el Turno
1.** Corroborado en `Odobi Mobile Mariposas.dc.html` (posterior): patrón de escritorio+conversación
como dos capas, consistente con 1a.

**Conclusión: 1a (panel deslizable, fiel al handoff) es el shell mobile vigente.** La pregunta final
del asistente en el chat era, con alta probabilidad, una confirmación formal de algo que ya venía
operando como decidido desde el Turno 2 — eso último sí es inferencia, no texto capturado.

### 4.2 Variante de símbolo definitiva — ❌ SIGUE ABIERTO (decisión del operador)

Ninguno de los dos archivos de marca tiene marca de "seleccionada"/"final"/"elegida" — ni como clase
CSS, ni atributo, ni texto.

- **`Odobi Marca 10 Variantes.dc.html`** (v1, sin etiqueta de versión explícita): 10 variantes,
  ninguna marcada como final. Título interno: *"La O que habla · 10 variantes"*. Cita a preservar:
  *"El micrófono es el corazón de la app: se opera por voz. Cada variante es la O de Odobi que cierra
  con ondas circulares de emisión."* La variante 01 se llama literalmente "Concéntrica". Único texto
  evaluativo del propio archivo: *"A 16px conviene la variante **10 (Geométrica)**: menos anillos, más
  aire"* — nota sobre legibilidad a tamaño favicon, no elección del símbolo completo.
- **`Odobi Marca O Interior.dc.html`** — marcada explícitamente en el propio archivo como **"Odobi ·
  Marca · v2"**. Título interno: *"La O cerrada, con la voz adentro"*. Cita a preservar: *"Ahora la O
  es un círculo completo — se lee O, no C — y adentro vive la voz: waveforms, un mic coherente con el
  sistema, u ondas que simulan la emisión."* 10 variantes NUEVAS: Ecualizador, Audio real, Emisión
  interior, Mic dentro, Sinusoide, Ecualizador mínimo, Niveles, Ondas simétricas, Mic minimal, Denso.
  Único texto evaluativo: *"A 16px, la de **3 barras (06/10)** es la que aguanta"* — mismo tipo de
  nota, sólo sobre favicon.

**El problema real que motivó la v2** (evidencia de archivo, no inferencia): la v1 (anillo
parcial/partido con ondas saliendo hacia afuera) se leía como la letra **"C"**, no como "O" — un
problema de **legibilidad de marca**. La v2 lo resuelve cerrando el círculo completo y moviendo el
elemento de voz **hacia adentro**.

**Lo que sí quedó resuelto:** v2 supersede conceptualmente a v1 (etiqueta "v2" explícita en el
archivo + resuelve el problema documentado de legibilidad). **Lo que sigue sin decidir:** cuál
variante puntual, dentro de v1 o v2, es la definitiva — es elección de gusto, no verificable en
archivo.

`Iconos Odobi.dc.html` (biblioteca de glifos, no sólo el isotipo de marca) propaga el mismo motivo de
forma consistente: *"El motivo: la O que habla — Una O concéntrica partida que irradia ondas... la
señal (terracota) se separa de la estructura (negro tostado)."*

### 4.3 ¿`Iconos Odobi.dc.html` terminado? — ✅ RESUELTO (evidencia estructural, confianza media-alta)

La 1ª pasada sólo había leído 60 de ~200 líneas; la 2ª leyó el archivo **completo** (27.393 bytes,
single-shot bajo el cap). Contiene: intro + motivo de marca, grid completo de **21 íconos** de función
de la app (Conversación, Facturación, Ingresos, Gastos, Presupuestos, Clientes, Mi día, Inteligencia,
Contabilidad, Cobros, Apps conectadas, Actividad reciente, Memoria, Grabar, Cómo hablarle, Mi negocio,
Perfil fiscal, Ajustes, Apariencia, Mi plan, Cuenta), sección de negativo monocromo sobre negro
tostado, y prueba de escala con cita textual explícita: *"A 16px el trazo se mantiene legible —
**condición de aprobación** (favicon)."*

Ese cierre (negativo + escala + declaración de "condición de aprobación" cumplida) replica el patrón
de cierre de los dos archivos de Marca tratados como deliverables maduros. Sin TODOs, placeholders ni
secciones truncadas. Los 21 íconos mapean 1:1 contra las pantallas/funciones reales de la app
(facturación, cobros, MercadoPago, etc.), sin huecos obvios contra el handoff funcional.

### 4.4 Recuperar la conversación no leída (07-24 desde 02:18 UTC + sesión 08-02) — ❌ NO RESUELTO (límite técnico confirmado, no decisión)

Confirmado con 2 intentos distintos (según instrucción de no insistir más de 2 veces):

- Intento 1: `get_conversation` sin `chat_id` → error de tamaño, guardado a disco: 261.496 caracteres
  (~256 KiB), cortado exactamente en el mismo punto que la 1ª pasada: *"...quedó todo como estaba...
  ¿Seguimos con el plan...? Sólo falta que confirmes el shell mobile (1a o 1b)."* seguido de *"David:
  excelente...ahora quiero qu[CORTE]"* — timestamp `2026-07-24T02:18:11.872Z`.
- Intento 2: `get_conversation` con `chat_id` explícito (único chat del proyecto:
  `6cf1702b-2fae-43e4-a6aa-14948a492a5d`, marcado "open") → mismo resultado, mismo corte exacto
  (verificado byte a byte).
- Mensaje de error del propio tool: *"this single chat exceeds the cap; tail dropped"*.

**Conclusión:** hay un único chat en todo el proyecto (no hay chats separados por sesión), y pesa más
que el cap de lectura sin ofrecer paginación real (`chat_id` sólo filtra entre chats, no pagina dentro
de uno). La sesión del 2026-08-02 23:23-23:24 UTC sigue sin poder leerse por este canal. **Única vía:
abrir el proyecto directo en el browser** (URL en §5) — no hay atajo vía MCP.

### 4.5 ¿Se usa NeueEinstellung Bold en algún entregable? — ✅ RESUELTO: brecha CONFIRMADA (decisión del operador sobre qué hacer)

Se buscó la cadena literal `NeueEinstellung` en los **7 archivos `.dc.html`** del proyecto (no sólo
los 3 de Marca/Iconos de la 1ª pasada, sino también `Odobi Mobile.dc.html`, `Odobi Mobile
Mariposas.dc.html`, `Odobi Web.dc.html`, `Odobi Web Mariposas.dc.html` — que sí tienen texto de
producto grande: H1 de 32-34px, el wordmark "Odobi" repetido en 16-17px/700 dentro de cada mockup de
pantalla). **0 coincidencias en los 7 archivos, sin excepción.**

Todos declaran únicamente Google Fonts `Inter` (+ `JetBrains Mono` para labels técnicos, + `Caveat`
para anotaciones a mano en `Odobi Mobile.dc.html`). El wordmark "Odobi" en cada mockup usa `font:700
16-17px Inter`, no NeueEinstellung — y estas SÍ son piezas de "display" en el sentido del brief
(títulos de pantalla, logotipo dentro de la UI), no sólo specimens de símbolo. Esto descarta la
hipótesis alternativa de la 1ª pasada ("puede ser que no aplique a estas piezas") — ya se revisaron
piezas con texto display real y la tipografía tampoco aparece ahí.

---

## 5. Archivos del proyecto de diseño (Claude Design — NO en este repo)

**Proyecto:** "Copiloto emprendedor Odobi"
**ID:** `eb2c9e3f-453b-4886-a5fc-5b038942e1c5`
**URL:** `https://claude.ai/design/p/eb2c9e3f-453b-4886-a5fc-5b038942e1c5`
**Chat único del proyecto:** `6cf1702b-2fae-43e4-a6aa-14948a492a5d` (estado "open")

| Archivo | Rol |
|---|---|
| `uploads/ODOBI_Brief_Visual.md` | Brief de identidad — copia también en esta carpeta del repo. |
| `uploads/2026-07-23_handoff-diseno-nuevo-cascaron-mapa-funcional-completo.md` | Copia subida del handoff funcional — también en esta carpeta del repo. |
| `uploads/ropuesta_a_charlar.pdf` | Propuesta original de rebrand ("Waves Ligeras" → Odobi) — también en esta carpeta (`propuesta_a_charlar.pdf`). |
| `Boceto Odobi.dc.html` | Canvas de trabajo original, Turnos 1-5 (incluye los descartados de Matrix, aunque el usuario pidió borrarlos del turno 5 — no confirmado si el HTML final los retiene). Contiene las etiquetas `id="1a"`/`id="1b"` que resolvieron §4.1. |
| `Odobi Mobile.dc.html` / `Odobi Web.dc.html` | Galería de TODAS las exploraciones agrupadas — snapshot de las 03:39-03:42 del 24/07. |
| `Odobi Mobile Mariposas.dc.html` / `Odobi Web Mariposas.dc.html` | Versión más resuelta y posterior, con más pantallas (incluye facturación de 4 pasos) — snapshot de las 03:59-04:00 del 24/07. Ver nota sobre el nombre "Mariposas" en §3.2. |
| `Odobi Marca 10 Variantes.dc.html` | 10 variantes del isotipo v1 "O que habla" (sin cerrar, sin seleccionada). |
| `Odobi Marca O Interior.dc.html` | v2 del símbolo — la O cerrada con la voz adentro (ajuste de legibilidad C→O). 10 variantes nuevas, sin seleccionada. |
| `Iconos Odobi.dc.html` | Biblioteca de 21 íconos de función de la app — estructuralmente completa (§4.3). |
| `scraps/check-tiles.png`, `scraps/mariposa-dark.png`, `scraps/mariposa-dark2.png` | Capturas de referencia. |
| `support.js` | Infraestructura interna de Claude Design, no contenido de diseño. |

---

## 6. Estado actual real — sin ambigüedad

- El proyecto de identidad Odobi **NO está cerrado ni aprobado**. La señal más fuerte es temporal: la
  sesión más reciente (símbolo/ícono) fue **2026-08-02 23:23-23:24 UTC**, sin resolución declarada
  entre 10 variantes candidatas (ni en v1 ni en v2).
- **Shell mobile: RESUELTO = 1a** (§4.1, evidencia de archivo).
- **`Iconos Odobi.dc.html`: RESUELTO = estructuralmente completo** (§4.3, evidencia de archivo).
- **Única decisión de cierre nítida y sin ambigüedad en TODO el chat capturado:** el descarte total de
  los 4 experimentos de skin "Matrix" — el usuario los rechazó enteros y pidió borrarlos, y así se
  hizo.
- **NeueEinstellung Bold: brecha CONFIRMADA** (§4.5) — 0 uso en los 7 archivos, incluidos los que
  tienen wordmark real. Ya no es "puede que no aplique", es una decisión de alcance pendiente.

---

## 7. Pendientes reales para la próxima sesión (sólo 2 — el resto ya está resuelto arriba)

### 7.1 Símbolo final — decisión del operador

1. **¿Familia v1 (O partida, anillo abierto, "se lee como C") o v2 (O cerrada, voz adentro)?** v2 ya
   resuelve el problema de legibilidad conocido de v1 — si no hay una razón estética fuerte para
   preferir v1, v2 es la opción con menos riesgo conocido.
2. **Dentro de la familia elegida, ¿cuál de las 10 variantes puntuales?**
   - En v1: candidata natural para favicon es la **10 "Geométrica"** (nota propia del archivo: "menos
     anillos, más aire" a 16px). Para lockup grande, la **01 "Concéntrica"** es la más fiel al brief
     original ("O que habla concéntrica").
   - En v2: candidatas para favicon son **06 "Ecualizador mínimo"** o **10 "Denso"** (nota propia:
     ambas "aguantan" a 16px). Para lockup grande, cualquiera de las otras 9.

### 7.2 NeueEinstellung Bold — decisión de alcance del operador

La brecha es real y consistente en los 7 archivos. Dos caminos:

- **(a)** Exigir que el próximo entregable de Marca (lockup horizontal/vertical, que aún no existe
  como archivo aparte) use NeueEinstellung Bold para "Odobi", tal como pide el brief.
- **(b)** Decisión consciente de bajar esa exigencia y quedarse con Inter 700 como wordmark en toda la
  UI de producto, reservando NeueEinstellung sólo para el logotipo de marca "oficial" (fuera de la UI
  de la app, en piezas institucionales).

### 7.3 Sólo si hace falta el 54% del chat no leído

Si en algún momento se necesita el contexto exacto de CÓMO se llegó a las decisiones del
2026-08-02 (no sólo el resultado en archivo), la única vía es abrir
`https://claude.ai/design/p/eb2c9e3f-453b-4886-a5fc-5b038942e1c5` directo en el browser — el canal MCP
no lo puede paginar (§4.4).

---

## 8. Lo que NO requiere más investigación ni decisión

- Paleta (`#DE7250` / `#1A1512` / `#F7F3EC` / 60-30-10) — decidida por el brief, consistente en todos
  los archivos, no se toca.
- Tipografía de UI (Inter) — decidida y en uso consistente.
- Shell mobile — 1a, resuelto (§4.1).
- Biblioteca de íconos — completa, resuelta (§4.3).
- Skin "Matrix" — descartado explícitamente por el operador, no se retoma.

---

## 9. Referencias

- Brief de identidad: `ODOBI_Brief_Visual.md` (esta carpeta).
- Handoff funcional (lo que el rebrand visual no puede romper): `2026-07-23_handoff-diseno-nuevo-cascaron-mapa-funcional-completo.md` (esta carpeta).
- Propuesta original: `propuesta_a_charlar.pdf` (esta carpeta).
- Doc de la 1ª pasada de investigación (más corto, sin la resolución de los 5 pendientes):
  `docs/copiloto-emprendedor/2026-08-03-odobi-rebrand-marca-y-skin-estado.md` — este doc lo
  **supersede** (incorpora todo su contenido + la 2ª pasada).
- Proyecto de diseño vivo: `https://claude.ai/design/p/eb2c9e3f-453b-4886-a5fc-5b038942e1c5`.
