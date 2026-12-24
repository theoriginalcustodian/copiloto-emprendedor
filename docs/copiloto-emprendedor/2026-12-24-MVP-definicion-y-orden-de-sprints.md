# Qué es el MVP y en qué orden se trabaja

> **Decidido por David el 2026-12-23.** Es la definición vigente. Si otro documento de esta carpeta dice otra cosa sobre
> MVP, beta o lanzamiento, vale éste. El estado de cada trabajo no está acá: está en los issues del repo de coordinación.

## Definición

**La app usable entera, compilada y probada en celulares**, sin nada de lo que la rodea. Facturar, cobrarles a los clientes
propios y MercadoPago son funciones de la app y entran. Cobrar la suscripción, administrar suscriptores y ampliar el soporte
técnico no entran.

Está terminado cuando estas catorce respuestas son sí:

1. **Entra:** instala el APK, se da de alta desde el teléfono y queda registrada la versión de los términos que aceptó.
2. **Vuelve a entrar:** un corte de red no le cierra la sesión, y puede cambiar de teléfono.
3. **Factura:** vincula ARCA, emite una factura C y ve su CAE en «Mis comprobantes».
4. **Anula:** la nota de crédito lleva los datos de la factura, y no se vuelve a ofrecer «Anular».
5. **Les cobra a sus clientes:** un cobro manual y uno por MercadoPago aparecen una sola vez cada uno.
6. **Gasta:** registra un gasto, lo corrige y lo borra.
7. **Ve sus números:** portada y detalle dan la misma cifra para el mismo mes.
8. **Conversa:** por texto y por voz, recibe una tarjeta, la confirma y queda resuelta.
9. **Mi día** le funciona al día siguiente de darse de alta.
10. **Se va cuando quiere:** exporta sus datos y borra su cuenta desde la app.
11. **Sus datos están a salvo:** hay copia diaria, se restauró una de prueba y la revisión de seguridad está cerrada o
    aceptada por David por escrito.
12. **Lo publicado es lo que está en `main`:** textos legales aprobados por David para probar, prueba posterior en verde y vuelta atrás ensayada.
13. **Maneja sus clientes:** la ficha muestra facturas, presupuestos, cobros y deuda, con los mismos números que «Te deben».
14. **Está pensada para muchos:** están hechos los arreglos de escala acordados y hay un número medido de cuántas conversaciones aguanta a la vez.

La 3 y la 4 se prueban en homologación de ARCA, y la 5, con MercadoPago de prueba. **Nunca con una factura ni un pago reales.**

## Orden

| Sprint | Qué | Empieza cuando |
|---|---|---|
| 1. MVP | Lo de arriba | En curso desde el 2026-12-23 |
| 2. Lo que rodea a la app | Cobro de la suscripción, gestión de suscriptores, soporte técnico, recuperar la clave por correo (#1002) | El MVP está cerrado |
| 3. Usuarios reales | Personas ajenas al equipo, aviso de caída, copia fuera del servidor | El sprint 2 está cerrado |

**Afuera por ahora:** iPhone, Google Play, factura A y B (hoy se rechazan con un mensaje), Tienda Nube, WhatsApp y HubSpot.
HubSpot figura en documentos viejos como integrado: no lo está, y ninguna herramienta del agente lo usa.

## Qué documentos quedaron superados

Se conservan como historia. No se toma trabajo de ellos.

| Documento | Qué vale hoy |
|---|---|
| [Roadmap del 29/6](2026-06-29-copiloto-emprendedor-roadmap.md) | Superado. Su «MVP del agente personal» no es éste |
| [Plan de beta sin cobro, 3/8](2026-08-03-plan-beta-sin-cobro-y-agentes-de-soporte.md) | Superado como plan. No se abre beta en este sprint |
| [Plan de producción post-beta, 3/8](2026-08-03-plan-produccion-post-beta-cobro-y-p2.md) | Sin empezar. Es materia del sprint 2, que se vuelve a planificar |
| [Acta de la beta Odobi, 21/9](2026-09-21-acta-decisiones-beta-odobi.md) | Sus decisiones siguen, `DEC-8` incluida: plan y límites no entran |
| [Backlog de la beta Odobi, 21/9](2026-09-21-backlog-beta-odobi-con-dod.md) | Cerrado el 8/10 por `DEC-20` |
| [Plan del sprint mobile, 11/10](2026-10-11-PLAN-sprint-mobile-beta.md) | Sus 8 criterios quedaron dentro de los catorce |
| [Pitch de Tienda Nube](PITCH_TIENDANUBE.md) | Es otro producto y no tiene código |

**Documentos que dicen que el repo es público, que el alta pide invitación o que los tests corren sólo en el VPS:** eran
ciertos en su fecha. Hoy el repo es privado (2026-12-23), el alta por correo está abierta (2026-10-14; el primer ingreso con
Google sigue con lista de correos) y el backend se prueba también en la nube.
