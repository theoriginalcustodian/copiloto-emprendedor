"""Arranca UN proceso del entorno: `lanzar.py {bajar-temporal|temporal|web|worker|soporte|sembrar|mi-dia|probar-candado}`. Lo llama `entorno.sh` con `env -i`."""
import asyncio
import os
import sys
import traceback
from pathlib import Path

AQUI = Path(__file__).resolve().parent
sys.path[:0] = [str(AQUI), str(AQUI.parents[1] / "apps" / "copiloto")]


async def _temporal(sostener: bool) -> None:
    from temporalio.testing import WorkflowEnvironment
    env = await WorkflowEnvironment.start_local(
        ip="127.0.0.1", dev_server_download_version="v1.11.0", port=int(os.environ["UC_ENTORNO_TEMPORAL_PORT"]), namespace="entorno-prueba",
        download_dest_dir=os.environ["HOME"])
    print("temporal arriba", flush=True)
    try:
        if sostener:
            await asyncio.Event().wait()
    finally:
        await env.shutdown()


async def _cliente():
    from temporalio.client import Client
    return await Client.connect(os.environ["TEMPORAL_TARGET"], namespace=os.environ["TEMPORAL_NAMESPACE"])


def _probar_candado() -> None:
    """Desde un proceso armado como la app, con la red cerrada y los dobles puestos: lo que tiene que fallar."""
    import socket

    import psycopg2
    from afip_gateway import AfipGateway
    from conn_pool import pool_de_conexiones
    from contexto_tenant import conexion_con_tenant, tenant

    def debe_fallar(que, f, *tipos):
        try:
            f()
        except tipos as e:
            print(f"OK    {que}: {type(e).__name__}", flush=True)
            return
        raise SystemExit(f"FALLA {que}: no falló")

    def guardar_prod():
        cid = "00000000-0000-0000-0000-000000000001"
        cf = conexion_con_tenant(pool_de_conexiones(os.environ["DATABASE_URL"], minconn=1, maxconn=2))
        with tenant(cid), cf() as conn, conn.cursor() as cur:
            cur.execute("INSERT INTO uc_factory.afip_credentials (cliente_id, cuit, cert_enc, key_enc, ambiente, "
                        "activo, ws_autorizados) VALUES (%s, '20111111112', 'x', 'x', 'prod', true, '[]')", (cid,))

    debe_fallar("credencial de producción", guardar_prod, psycopg2.errors.CheckViolation)
    debe_fallar("doble de ARCA en producción",
                lambda: AfipGateway._construir_cliente(type("G", (), {"_production": True, "_cuit": "20111111112"})()),
                RuntimeError)
    debe_fallar("conexión hacia afuera desde Python",
                lambda: socket.create_connection(("192.0.2.1", 443), timeout=1), ConnectionRefusedError)


async def _disparar_mi_dia() -> None:
    c = await _cliente()
    async for s in await c.list_schedules():
        if s.id.startswith("mi-dia-"):
            await c.get_schedule_handle(s.id).trigger()
            print("disparado", s.id, flush=True)


async def _crear_mi_dia(cuentas) -> None:
    from tareas_del_tenant import asegurar_mi_dia
    c = await _cliente()
    for cid in cuentas:
        await asegurar_mi_dia(c, cid, "agent-emprendedor")


def main(rol: str) -> None:
    import candado
    candado.revisar_entorno()
    if rol == "bajar-temporal":
        asyncio.run(_temporal(False))
        return
    if rol == "temporal":        # el binario se baja una vez: este rol no cierra la red (lo hace el cortafuego)
        asyncio.run(_temporal(True))
        return
    candado.revisar_base()
    candado.cerrar_la_red()
    from _paths import ensure_paths
    ensure_paths()
    import fingidos
    fingidos.instalar(rol)
    if rol == "web":
        import serve
        asyncio.run(serve._serve())
    elif rol == "worker":
        import worker_b
        asyncio.run(worker_b.main())
    elif rol == "soporte":
        import worker_soporte
        asyncio.run(worker_soporte.main())
    elif rol == "sembrar":
        import sembrar
        asyncio.run(_crear_mi_dia(sembrar.main()))
    elif rol == "mi-dia":
        asyncio.run(_disparar_mi_dia())
    elif rol == "probar-candado":
        _probar_candado()
    else:
        raise SystemExit(f"rol desconocido: {rol}")


if __name__ == "__main__":
    codigo = 0
    try:
        main(sys.argv[1])
    except SystemExit as e:
        if isinstance(e.code, int) or e.code is None:
            codigo = e.code or 0
        else:
            print(e.code, file=sys.stderr)
            codigo = 1
    except BaseException:
        traceback.print_exc()
        codigo = 1
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(codigo)   # sin el cierre de Python: con el hilo de Temporal vivo, a veces aborta
