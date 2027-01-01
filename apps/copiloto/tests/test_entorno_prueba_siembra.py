"""La siembra del servidor de prueba (`scripts/entorno-prueba/sembrar.py`) contra los almacenes reales.

El CI no levanta ese servidor: sin este test, un cambio en la firma de un almacén lo deja sin arrancar."""
from __future__ import annotations

import importlib.util
import os
import uuid
from pathlib import Path

import pytest
from cryptography.fernet import Fernet

import onboarding
from conn_pool import pool_de_conexiones
from contexto_tenant import conexion_con_tenant, tenant

ENTORNO = Path(__file__).resolve().parents[3] / "scripts" / "entorno-prueba"

pytestmark = pytest.mark.skipif(not os.environ.get("DATABASE_URL"), reason="necesita Postgres")


class _GoTrue:
    def admin_create_user(self, email, password):
        return {"id": str(uuid.uuid4())}

    def admin_set_claim(self, auth_user_id, cliente_id):
        pass

    def admin_grant_operador(self, auth_user_id):
        pass


def _borrar(cuentas: list[str]) -> None:
    pool = pool_de_conexiones(os.environ["DATABASE_URL"], maxconn=2)
    for cid in cuentas:
        with tenant(cid):
            conn = conexion_con_tenant(pool)()
        with conn, conn.cursor() as cur:
            cur.execute("SELECT table_name FROM information_schema.columns "
                        "WHERE table_schema='uc_factory' AND column_name='cliente_id' AND table_name<>'tenants'")
            pendientes = [fila[0] for fila in cur.fetchall()]
            for _ in range(3):      # las claves foráneas se resuelven en otra pasada
                for tabla in list(pendientes):
                    try:
                        cur.execute(f"DELETE FROM uc_factory.{tabla} WHERE cliente_id=%s", (cid,))
                        pendientes.remove(tabla)
                    except Exception:  # noqa: BLE001 -- limpieza: se reintenta en la pasada siguiente
                        pass
            cur.execute("DELETE FROM uc_factory.tenants WHERE cliente_id=%s", (cid,))


def test_la_siembra_del_entorno_de_prueba_termina(tmp_path, monkeypatch):
    monkeypatch.setenv("UC_ENTORNO_DIR", str(tmp_path))
    monkeypatch.setenv("UC_ENTORNO_URL_PUBLICA", "http://127.0.0.1:18099")
    monkeypatch.setenv("COPILOTO_FERNET_KEY", Fernet.generate_key().decode())
    monkeypatch.setattr(onboarding.GoTrueAdmin, "from_env", classmethod(lambda cls: _GoTrue()))
    monkeypatch.syspath_prepend(str(ENTORNO))
    spec = importlib.util.spec_from_file_location("sembrar_en_prueba", ENTORNO / "sembrar.py")
    sembrar = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sembrar)

    cuentas = sembrar.main()
    _borrar(cuentas)
    assert len(cuentas) == 2
