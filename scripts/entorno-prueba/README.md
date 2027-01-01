# Entorno de prueba descartable

El backend entero (web, los dos workers, ingreso, base, Temporal y correo) con datos inventados. Lo que está
afuera contesta de mentira. No toca el servidor ni ningún servicio real.

## Uso

```bash
sudo dockerd &                                  # sólo en la nube, si Docker no está andando
bash scripts/entorno-prueba/entorno.sh subir    # ~20 s; la primera vez, además, instala y baja Temporal
python3 scripts/entorno-prueba/recorrido.py             # el producto, de punta a punta
python3 scripts/entorno-prueba/recorrido.py --candado   # que no pueda salir de lo de mentira
bash scripts/entorno-prueba/entorno.sh estado | mi-dia | bajar
```

Requiere Linux, Docker, `psql`, `openssl` y Python 3.12. `subir` empieza por `bajar`: se puede repetir.

| Variable | Por defecto | Para qué |
|---|---|---|
| `UC_ENTORNO_DIR` | `/tmp/uc-entorno-prueba` | Registros y estado. Si tiene cosas que no puso este script, no se toca |
| `UC_ENTORNO_VENV` | `/tmp/uc-entorno-venv` | Dependencias de Python |
| `UC_ENTORNO_WEB_PORT` | `18099` | Primero de cinco puertos seguidos: web, ingreso, correo, base y Temporal |
| `UC_ENTORNO_HOST_PUBLICO` | `127.0.0.1` | `10.0.2.2` para el Android virtual |
| `UC_ENTORNO_CORTAFUEGO` | `0` | `1`: todos los procesos corren con un usuario sin salida a la red (pide root o `sudo`). En GitHub Actions es obligatorio |

Todo escucha sólo en `127.0.0.1`. Dos entornos a la vez: otro `UC_ENTORNO_WEB_PORT` (a cinco o más de
distancia) y otro `UC_ENTORNO_DIR`, también al bajar y al recorrer.

Si algo falla, los registros quedan en `UC_ENTORNO_DIR` (`web.log`, `worker.log`, `soporte.log`,
`temporal.log`, `sembrar.log`, `base.log`, `compose.log`).

## Cuentas

`completo@copiloto.test` (listas con páginas, ARCA en homologación, Mi día, términos aceptados) y
`vacio@copiloto.test`. Clave de las dos: `prueba1234`. El único CUIT es `20111111112`. Los correos que manda
el ingreso se ven en `http://127.0.0.1:<puerto web + 2>`.

## Qué es de mentira

| Servicio | Qué contesta |
|---|---|
| Modelo | Reglas fijas por frase («gasté…», «factur…»). «falla del modelo» da error y «respuesta lenta» tarda 8 s |
| Voz | El texto de `UC_ENTORNO_DIR/voz.txt` |
| Foto de ticket | El JSON de `UC_ENTORNO_DIR/ticket.json` |
| ARCA | CAE que empieza con `99`. Con `rechazo` o `caida` en `UC_ENTORNO_DIR/arca_falla.txt`, falla al pedir el CAE; con `no_atiende`, al pedir el último número. Producción está prohibida |
| MercadoPago | Conecta sin salir; los links de pago van a `/_prueba/mp/pagar/…` |
| Aplicaciones conectadas | Ninguna está conectada |

## Qué no comprueba

La calidad del modelo y de la voz, entrar con Google, un MercadoPago real ni ARCA de homologación. Sin
cortafuego, Python no puede salir, pero la base y Temporal no pasan por ese control. Con cortafuego queda
`127.0.0.1`; los contenedores están fuera y sólo conocen direcciones propias.
