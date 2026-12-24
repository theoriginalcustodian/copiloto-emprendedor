"""Dos cuentas inventadas: `completo@copiloto.test` (todo cargado) y `vacio@copiloto.test`. Usa los stores reales."""
from __future__ import annotations

import datetime as dt
import importlib.util
import os
from pathlib import Path

CUIT, CLAVE = "20111111112", "prueba1234"
N = 60


def main() -> list[str]:
    import fingidos
    from afip_comprobante_store import AfipComprobanteStore
    from afip_credential_store import AfipCredentialStore, AfipPerfilStore
    from clients.agent.providers.crypto import FernetCrypto
    from cliente_store import ClienteStore
    from cobro_store import CobroStore
    from concepto_store import ConceptoStore
    from conn_pool import pool_de_conexiones
    from contexto_tenant import conexion_con_tenant, tenant
    from gasto_store import GastoStore, hoy_del_negocio
    from onboarding import GoTrueAdmin, signup_and_provision
    from perfil_negocio_store import PerfilNegocioStore
    from presupuesto_store import PresupuestoStore
    from tenant_legal_store import LEGAL_VERSION_VIGENTE, TenantLegalStore
    from tenant_onboarding_store import TenantOnboardingStore

    # El pool de producción: los stores abren una conexión dentro de otra (con una sola, psycopg2 falla).
    cf = conexion_con_tenant(pool_de_conexiones(os.environ["DATABASE_URL"], minconn=1, maxconn=8))
    gotrue = GoTrueAdmin.from_env()
    cid = {}
    for email in ("completo@copiloto.test", "vacio@copiloto.test"):
        t = signup_and_provision(email=email, password=CLAVE, gotrue=gotrue, conn_factory=cf)
        cid[email] = t["cliente_id"]
        if email.startswith("completo"):
            gotrue.admin_grant_operador(t["auth_user_id"])     # homologación es sólo para admin (afip_web D6)
        print(f"cuenta {email} -> {t['cliente_id']}")
    c, hoy = str(cid["completo@copiloto.test"]), hoy_del_negocio()

    with tenant(c):
        PerfilNegocioStore(cf, c).upsert({"que_vende": "Instalaciones eléctricas", "nombre_comercial": "Electricidad de Prueba"})
        TenantOnboardingStore(cf, c).completar()
        TenantLegalStore(cf, c).aceptar(LEGAL_VERSION_VIGENTE)
        AfipPerfilStore(cf, c).save(CUIT, razon_social="PERSONA DE PRUEBA", domicilio_comercial="Calle Falsa 123",
                                    condicion_iva="monotributo", ingresos_brutos="Exento", categoria_monotributo="C",
                                    inicio_actividades=dt.date(2020, 1, 1), punto_venta=1)
        # Mi día: la siembra que ya existe (certificado de homologación, 8 reglas), tal cual.
        ruta = Path(__file__).resolve().parents[2] / "deploy/copiloto/seed-midia-e2e.py"
        spec = importlib.util.spec_from_file_location("seed_midia", ruta)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        mod.sembrar(cf, c)
        # Facturar pide el certificado Y `wsfe` autorizado, y esa siembra guarda sólo el certificado.
        credenciales = AfipCredentialStore(cf, c, FernetCrypto())
        guardada = credenciales.get(mod.CUIT_SEED, "dev")
        credenciales.save(mod.CUIT_SEED, cert=guardada["cert"], key=guardada["key"], ambiente="dev", ws_autorizados=["wsfe"])

        cl, co, ga, pr, cb = ClienteStore(cf, c), ConceptoStore(cf, c), GastoStore(cf, c), PresupuestoStore(cf, c), CobroStore(cf, c)
        cbtes, arca = AfipComprobanteStore(cf, c), fingidos.ArcaDePrueba(CUIT).ElectronicBilling
        for i in range(1, N + 1):
            quien, dia = f"Cliente Prueba {i:03d}", hoy - dt.timedelta(days=i * 3)
            fila = cl.crear(nombre=quien, email=f"cliente{i:03d}@prueba.invalid")
            ga.crear_idem(monto=1000 + i * 37, fecha=dia, categoria=("mercaderia", "servicios", "transporte")[i % 3],
                          proveedor=f"Proveedor {i % 7}", descripcion=f"Gasto de prueba {i}", idem_key=f"ep-g-{i}")
            pr.crear_idem(concepto=f"Trabajo de prueba {i}", receptor={"nombre": quien}, idem_key=f"ep-p-{i}",
                          items=[{"descripcion": "Mano de obra", "cantidad": 1, "precio_unitario": str(20000 + i * 100)}])
            cb.registrar_suelto(monto=3000 + i * 11, medio="efectivo", fecha=dia, cliente_ref=fila["id"],
                                cliente_nombre=quien, concepto=f"Cobro de prueba {i}", idem_key=f"ep-i-{i}")
            total = 10000 + i * 50
            r = arca.createNextVoucher({"PtoVta": 1, "CbteTipo": 11, "Concepto": 1, "DocTipo": 99, "DocNro": 0, "ImpTotal": total,
                                        "CbteFch": int(dia.strftime("%Y%m%d")), "CondicionIVAReceptorId": 5})
            cbtes.registrar(cuit=CUIT, tipo_cbte=11, punto_venta=1, nro=r["voucherNumber"], cae=r["CAE"],
                            cae_vto=dt.date.fromisoformat(r["CAEFchVto"]), fecha_emision=dia, doc_tipo=99, doc_nro="0",
                            total=total, receptor_nombre=quien, idem_key=f"ep-f-{i}")
            if i <= 12:
                co.crear(f"Concepto de prueba {i:02d}", 1000 * i)
    print("siembra lista")
    return [str(v) for v in cid.values()]
