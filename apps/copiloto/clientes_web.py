"""Endpoints de CLIENTES (capa CLIENTE, multi-tenant). Contrato: `contrato_..._clientes`.

**Hito 1 = el punto de encuentro (§9): los dos GET.** **Hito 3 = el alta, la edición parcial y el
`409` con el dueño del documento** (§2, §3.4, §7) — es la precondición del hito 7 de FRONTEND, la
pantalla de alta a mano. El backfill es el hito 2.

Mismo patrón que `gastos_web.py`: deps inyectadas, se testea entero sin DB. `cliente_id` sale SIEMPRE
de `Depends(require_tenant)`; un id de otro tenant devuelve **404, no 403** —confirmar que un recurso
ajeno existe ya es filtrar información.
"""
from __future__ import annotations

import asyncio
from typing import Callable

from fastapi import Depends, FastAPI, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from actividad_al_hilo import SESSION_ID_MAX
from errores_web import DOCUMENTO_DE_OTRO_CLIENTE
from afip_rules import LARGOS_DE_DOC
from cliente_store import (DOC_CONSUMIDOR_FINAL, DOC_DNI, LIMITES, ORIGENES, SECCIONES_HISTORIAL,
                           ClienteDuplicado, documento_incoherente, inferir_doc_tipo,
                           normalizar_documento)
from paginado import leer_cursor

LIMITE_LISTADO_DEFAULT = 50
LIMITE_LISTADO_MAX = 200


class ClienteBody(BaseModel):
    """Todos los campos opcionales **para pydantic** y obligatorios donde corresponde en el handler.

    No es descuido, y es el mismo criterio que `NuevoGastoBody`: pydantic rechaza un faltante con
    **422** y un `detail` en su formato (`[{type, loc, msg}]`); acá hace falta **400 con el motivo en
    texto**, porque es una pantalla donde el emprendedor tiene que leer *«falta el nombre»*.

    🔴 **El mismo body sirve para el alta y para la edición, y ahí está el punto:** la edición es
    PARCIAL, así que el handler no mira los valores sino `model_fields_set` —qué claves vinieron de
    verdad—. Con defaults en `None` y sin ese chequeo, editar el contacto mandaría `domicilio=None` y
    **borraría** el domicilio que vino de las facturas de AFIP, sin que nadie lo haya tocado.
    """
    nombre: str | None = None
    doc_tipo: int | None = None
    doc_nro: str | int | None = None
    condicion_iva: int | None = None
    domicilio: str | None = None
    # 🔴 `email` y `telefono` son DOS claves independientes, no un `contacto` de texto libre.
    # Llenar el mail y dejar el teléfono vacío tiene que mandar **sólo `email`**: si viaja
    # `telefono: ""`, la edición parcial lo interpreta como «borralo» y se lleva puesto el que el
    # backfill sacó de un presupuesto viejo, sin ningún error. Es el mismo bug del domicilio, con
    # otro nombre — y el que ya está cubierto por un test no cubre a éste.
    email: str | None = None
    telefono: str | None = None
    notas: str | None = None
    origen: str | None = None
    # 🔴 `forzar` NO es un campo del cliente: es la respuesta del emprendedor a «ya tenés uno que se
    # llama así». Aplica **sólo** al choque por NOMBRE; contra un choque por documento se ignora, y
    # sigue saliendo 409 — dos CUIT iguales no son dos personas, son un error de tipeo. Se saca del
    # body antes de llegar al store para que no se confunda con un dato a guardar.
    forzar: bool = False
    # SM-P19 B: el hilo donde se guardó (`actividad_al_hilo`). Igual que `forzar`, NO es un dato del
    # cliente: el handler lo saca antes del store.
    session_id: str | None = Field(default=None, max_length=SESSION_ID_MAX)
    # Clave del gesto de alta: repetirlo no crea otra ficha. Tampoco es un dato del cliente.
    idem_key: str | None = Field(default=None, max_length=100)


class ArchivadoBody(BaseModel):
    """E1.16: `true` archiva, `false` recupera. Obligatorio: sin él es 422."""
    archivado: bool


def _validar(datos: dict, *, es_alta: bool) -> dict:
    """Las reglas de §7, sobre las claves que VINIERON. En el alta faltar `nombre` es 400; en la
    edición, no mandarlo es simplemente no cambiarlo."""
    if es_alta or "nombre" in datos:
        nombre = (datos.get("nombre") or "").strip()
        if not nombre:
            raise HTTPException(status_code=400, detail="falta el nombre")
        datos["nombre"] = nombre

    if "doc_nro" in datos and datos["doc_nro"] is not None:
        doc = normalizar_documento(datos["doc_nro"])
        datos["doc_nro"] = doc
        # 🔴 El tipo EXPLÍCITO y el largo del número tienen que poder ser ciertos a la vez. «CUIT» con
        # 7 dígitos no es un dato incompleto: es un dato **imposible**, y hoy entraba — el 400 de abajo
        # sólo mira el caso en que NADIE dijo el tipo. Medido antes de agregarlo: **0 filas existentes**
        # lo incumplen en las tres tablas, así que no traba ninguna edición que hoy funcione.
        motivo = documento_incoherente(datos.get("doc_tipo"), doc)
        if motivo:
            raise HTTPException(status_code=400, detail=motivo)
        if doc and datos.get("doc_tipo") is None:
            # El tipo derivado del largo (11 = CUIT, 7-8 = DNI). Si el número no tiene un largo de
            # documento argentino, es 400: eso ya no es derivar, sería inventar.
            tipo = inferir_doc_tipo(doc)
            if tipo is None:
                # Con largo de DNI y sin ser DNI, son los ceros de adelante: se dice eso.
                if len(doc) in LARGOS_DE_DOC[DOC_DNI]:
                    raise HTTPException(status_code=400, detail=documento_incoherente(DOC_DNI, doc))
                raise HTTPException(
                    status_code=400,
                    detail=f"no se reconoce el documento {datos['doc_nro']!r} "
                           f"(un CUIT tiene 11 dígitos y un DNI 7 u 8)")
            datos["doc_tipo"] = tipo

    if datos.get("doc_tipo") is not None and int(datos["doc_tipo"]) == DOC_CONSUMIDOR_FINAL:
        # §3.2. Si esto entrara, la dedup por documento colapsaría TODAS las ventas de mostrador en
        # un único registro fantasma con el grueso de la facturación adentro.
        raise HTTPException(status_code=400,
                            detail="un cliente no puede ser consumidor final (99): "
                                   "una venta a consumidor final es una venta sin cliente")

    if "origen" in datos and datos["origen"] is not None:
        if str(datos["origen"]).strip().lower() not in ORIGENES:
            raise HTTPException(status_code=400,
                                detail=f"origen tiene que ser uno de: {', '.join(ORIGENES)}")
        datos["origen"] = str(datos["origen"]).strip().lower()

    for campo, tope in LIMITES.items():
        if campo in datos and datos[campo] is not None and len(str(datos[campo])) > tope:
            raise HTTPException(status_code=400,
                                detail=f"{campo} no puede superar los {tope} caracteres")
    return datos


def _conflicto(exc: ClienteDuplicado) -> JSONResponse:
    """El `409` de §3.4, **con la ficha entera del dueño** y no sólo su id.

    Para la app esto NO es un error rojo: es *«ya lo tenés»* + llevar a esa ficha. Con el id pelado
    haría falta un segundo GET sólo para poder nombrarlo, y el mensaje que el contrato pide —*«ese
    documento ya es de Juan Pérez»*— depende del nombre.
    """
    quien = (exc.duenio or {}).get("nombre") or "otro cliente"
    # Dar de alta a uno archivado no lo recupera solo: la persona tiene que saber por qué no lo ve.
    archivado = ", que está archivado" if (exc.duenio or {}).get("archivado_en") else ""
    # ⚠️ El `codigo` va en la RAÍZ y no dentro de `detail`, al revés que los demás conflictos: acá
    # `detail` es un string y la app ya lo consume así. Meterlo adentro obligaría a convertirlo en
    # dict, que es justo el cambio que rompe al cliente en silencio — el mismo modo de fallo que este
    # código viene a cerrar. La app lee `body.detail?.codigo ?? body.codigo` y cubre las dos formas.
    return JSONResponse(status_code=409,
                        content={"codigo": DOCUMENTO_DE_OTRO_CLIENTE,
                                 "detail": f"ese {exc.por} ya es de {quien}{archivado}",
                                 "por": exc.por, "cliente": exc.duenio})


def create_clientes_app(*, require_tenant: Callable, cliente_store_factory: Callable,
                        publicar_actividad: Callable | None = None) -> FastAPI:
    app = FastAPI(title="Copiloto Clientes")

    # ⚠️ GUARD DEL ORDEN DE RUTAS — leer antes de agregar cualquier ruta acá.
    #
    # FastAPI resuelve por ORDEN DE REGISTRO. **Todo segmento fijo (`/clientes/loquesea`) va declarado
    # ANTES de `/clientes/{cliente}`.** Al revés, el texto cae en la ruta del id, no parsea como
    # entero, y muere con `422 int_parsing` sobre un parámetro que el cliente nunca mandó — un error
    # que manda a buscar el bug del lado equivocado.
    #
    # Hoy no hay ningún segmento fijo, y el guard está igual **por eso mismo**: el que agregue el
    # primero es justamente el que no va a saber. (FRONTEND lo midió sobre `/presupuestos/resumen`, y
    # después encontró que la app arrastraba un `/clientes/opciones` muerto de la herencia clínica —
    # ese se elimina, no sobrevive en ninguna forma.)
    #
    # Si agregás uno: declaralo ARRIBA de `detalle_cliente` y sumale su test por HTTP. Un test que
    # llame al handler directo NO ve esto: el routing no participa.

    @app.get("/clientes")
    async def listar_clientes(q: str = "", limit: int = LIMITE_LISTADO_DEFAULT,
                              archivados: bool = False, cursor: str | None = None,
                              cliente_id: str = Depends(require_tenant)) -> dict:
        limit = max(1, min(int(limit), LIMITE_LISTADO_MAX))
        desde = leer_cursor(cursor, str)

        def _leer():
            store = cliente_store_factory(cliente_id)
            pagina = store.pagina(q=q, limit=limit, archivados=archivados, desde=desde)
            return pagina, store.agregados_este_mes()
        pagina, agregados = await asyncio.to_thread(_leer)
        # Cartera vacía → 200 con lista vacía. Nunca 404: «todavía no hay clientes» es una pantalla,
        # no un error, y es exactamente el estado hasta que corra el backfill del hito 2.
        # `agregados_este_mes`: tenant-wide, ignora `q` y `limit` como `total` (K-04, BL-J6). Aditivo.
        return {**pagina, "agregados_este_mes": agregados}

    @app.post("/clientes", status_code=201)
    async def crear_cliente(body: ClienteBody, cliente_id: str = Depends(require_tenant)):
        # `exclude_unset` también en el alta: así el store recibe sólo lo que vino y sus defaults
        # valen. Y `_validar` corre ANTES de tocar la base — la sonda de despliegue manda `{}` y
        # tiene que dar 400 sin escribir nada.
        datos = _validar(body.model_dump(exclude_unset=True), es_alta=True)
        datos.setdefault("origen", "manual")
        forzar = bool(datos.pop("forzar", False))
        session_id = datos.pop("session_id", None)
        idem_key = (datos.pop("idem_key", None) or "").strip()

        def _crear():
            store = cliente_store_factory(cliente_id)
            if idem_key:
                return store.crear_idem(idem_key=idem_key, forzar=forzar, **datos)
            return store.crear(forzar=forzar, **datos)
        try:
            creado = await asyncio.to_thread(_crear)
        except ClienteDuplicado as exc:
            return _conflicto(exc)      # 409: no se guardó nada, no hay turno
        if publicar_actividad is not None and isinstance(creado, dict) and creado.get("id") is not None:
            await asyncio.to_thread(publicar_actividad, cliente_id, session_id, "cliente",
                                    creado["id"], creado)
        return creado

    @app.post("/clientes/{cliente}")
    async def editar_cliente(cliente: int, body: ClienteBody,
                             cliente_id: str = Depends(require_tenant)):
        """Edición PARCIAL: las claves ausentes no se tocan (§2, §6.bis punto 4).

        🔴 `exclude_unset=True` es toda la regla, y la distinción que hace es la que importa: una
        clave que **no vino** no se toca; una que vino en `null` **borra**. Sin eso, la app que manda
        el objeto entero del formulario pisa con vacíos el domicilio y el contacto que el backfill
        sacó de las facturas de AFIP — datos que ningún formulario muestra porque nadie los cargó a
        mano, y que desaparecerían sin ningún error.
        """
        datos = _validar(body.model_dump(exclude_unset=True), es_alta=False)
        datos.pop("origen", None)      # el origen dice CÓMO nació el cliente; editarlo sería mentir
        datos.pop("idem_key", None)    # la clave es del alta; editar no la mira
        datos.pop("session_id", None)  # SM-P19 B publica el ALTA; la edición no es un turno nuevo
        forzar = bool(datos.pop("forzar", False))
        try:
            ficha = await asyncio.to_thread(
                lambda: cliente_store_factory(cliente_id).editar(cliente, datos, forzar=forzar))
        except ClienteDuplicado as exc:
            return _conflicto(exc)
        if ficha is None:
            raise HTTPException(status_code=404, detail="cliente no encontrado")
        return ficha

    @app.put("/clientes/{cliente}/archivado")
    async def archivar_cliente(cliente: int, body: ArchivadoBody,
                               cliente_id: str = Depends(require_tenant)) -> dict:
        """E1.16: archiva o recupera un cliente de la cartera. Idempotente."""
        ficha = await asyncio.to_thread(
            lambda: cliente_store_factory(cliente_id).archivar(cliente, body.archivado))
        if ficha is None:
            raise HTTPException(status_code=404, detail="cliente no encontrado")
        return ficha

    @app.get("/clientes/{cliente}")
    async def detalle_cliente(cliente: int, cliente_id: str = Depends(require_tenant)) -> dict:
        # SECCIONES, no un objeto plano (contrato §13): la ficha y, aparte, cada lista de su historial.
        # La forma la define `ClienteStore.historial`.
        historial = await asyncio.to_thread(cliente_store_factory(cliente_id).historial, cliente)
        if historial is None:
            raise HTTPException(status_code=404, detail="cliente no encontrado")
        return historial

    @app.get("/clientes/{cliente}/historial")
    async def seguir_historial(cliente: int, seccion: str, cursor: str | None = None,
                               limit: int = LIMITE_LISTADO_DEFAULT,
                               cliente_id: str = Depends(require_tenant)) -> dict:
        """E1.20c: sigue bajando en una lista de la ficha, desde su cursor."""
        if seccion not in SECCIONES_HISTORIAL:
            raise HTTPException(status_code=400,
                                detail="sección inválida: se espera presupuestos, facturas o cobros")
        desde = leer_cursor(cursor, SECCIONES_HISTORIAL[seccion])
        limit = max(1, min(limit, LIMITE_LISTADO_MAX))
        pagina = await asyncio.to_thread(
            lambda: cliente_store_factory(cliente_id).historial_seccion(
                cliente, seccion, limite=limit, desde=desde))
        if pagina is None:
            raise HTTPException(status_code=404, detail="cliente no encontrado")
        return pagina

    return app
