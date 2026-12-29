"""Facturación al azar: historias con semilla contra Postgres real y el ARCA simulado.

`AZAR=<n>` cambia la cantidad de historias de cada caso y `SEMILLA=<n>` la primera. Una falla dice su
semilla: `SEMILLA=<s> AZAR=1` y `-k <caso>` la repiten sola.
"""
from __future__ import annotations

import os
import random
import threading
from collections import Counter
from datetime import date, timedelta

import psycopg2
import pytest
from temporalio.exceptions import ApplicationError

import afip_factura_activities as act
import afip_rules
from afip_comprobante_store import ComprobanteDeOtroPedido
from afip_factura_workflow import FALLAS_QUE_YA_DICEN
from afip_gateway import ErrorAfip
from test_afip_libro_por_ambiente import Mundo
from test_afip_stores_integracion import limpiar, tenant_a, tenant_b  # noqa: F401 - fixtures
from test_dos_notas_de_credito import CUIT, FACTURA, NOTA, factura

N_HISTORIAS = int(os.environ.get("AZAR", "100"))
SEMILLA = int(os.environ.get("SEMILLA", "1"))

# Lo que un intento puede levantar por los cortes simulados. Cualquier otra cosa hace fallar el test.
FALLAS_DE_INTENTO = (ErrorAfip, RuntimeError, ComprobanteDeOtroPedido, psycopg2.errors.UniqueViolation)
METODOS_DEL_LIBRO = ("registrar", "por_idem_key", "get", "nros_sin_registrar")


def vaciar_libro(conn_de_tenant, cid):
    with conn_de_tenant(cid)().cursor() as cur:
        cur.execute("DELETE FROM uc_factory.afip_comprobantes WHERE cliente_id=%s", (cid,))
        cur.execute("DELETE FROM uc_factory.copiloto_eventos WHERE cliente_id=%s", (cid,))


def filas_completas(mundo):
    with mundo.conn().cursor() as cur:
        cur.execute("SELECT id, tipo_cbte, nro, ambiente, cae, idem_key, total, doc_nro, cbte_asoc_nro, "
                    "estado, pdf_url FROM uc_factory.afip_comprobantes WHERE cliente_id=%s ORDER BY id",
                    (mundo.cid,))
        columnas = [c.name for c in cur.description]
        return [dict(zip(columnas, fila)) for fila in cur.fetchall()]


def diferencias_con_arca(fila, arca):
    """Vacío si la fila nueva del libro es el comprobante que ese ARCA autorizó."""
    info = arca.comprobantes.get((1, fila["tipo_cbte"], fila["nro"]))
    if info is None or info["CodAutorizacion"] != fila["cae"]:
        return f"la fila {fila} no está en ARCA con ese CAE"
    asociada = None
    if info.get("CbtesAsoc"):
        asociada = info["CbtesAsoc"]["CbteAsoc"][0]["Nro"]
    if (float(fila["total"]), int(fila["doc_nro"] or 0), fila["cbte_asoc_nro"]) != (
            float(info["ImpTotal"]), int(info["DocNro"]), asociada):
        return f"la fila {fila} no dice lo mismo que ARCA: {info}"
    return None


def informe(caso, semilla, mal, traza):
    pasos = "\n".join(f"  {paso}" for paso in traza)
    return (f"{caso}: {sorted(set(mal))}\nrepetir con SEMILLA={semilla} AZAR=1\n"
            f"paso a paso:\n{pasos}")


# -- A: ventas, repeticiones, intentos viejos vivos, anulaciones y cambio de ambiente a la vez -------

class Turnos:
    """Hilos de verdad que avanzan de a uno: el azar de la semilla elige quién sigue."""

    def __init__(self, azar):
        self.azar, self.turno, self.vivos = azar, None, []
        self.cambio = threading.Condition()
        self.errores: list[str] = []

    def _elegir(self):
        self.turno = self.azar.choice(sorted(self.vivos)) if self.vivos else None
        self.cambio.notify_all()

    def ceder(self):
        yo = threading.current_thread().name
        with self.cambio:
            if yo not in self.vivos:
                return
            self._elegir()
            if not self.cambio.wait_for(lambda: self.turno == yo, 25):
                self.errores.append(f"{yo}: los turnos se trabaron")   # el intento atrapa el RuntimeError
                raise RuntimeError("los turnos se trabaron")

    def lanzar(self, tarea, nombre):
        def correr():
            with self.cambio:
                if not self.cambio.wait_for(lambda: self.turno == nombre, 25):
                    self.errores.append(f"{nombre}: no le llegó el turno")
            try:
                tarea()
            except BaseException as exc:  # noqa: BLE001 - se informa en la historia
                self.errores.append(f"{nombre}: {exc!r}")
            finally:
                with self.cambio:
                    self.vivos.remove(nombre)
                    self._elegir()

        with self.cambio:
            self.vivos.append(nombre)
        threading.Thread(target=correr, name=nombre, daemon=True).start()

    def terminar(self):
        """Arranca lo lanzado y espera. `False` si algo no terminó."""
        with self.cambio:
            self._elegir()
            return self.cambio.wait_for(lambda: not self.vivos, 60)


class HistoriaConcurrente:
    def __init__(self, mundo, azar, monkeypatch):
        self.mundo, self.azar = mundo, azar
        self.turnos = Turnos(azar)
        self.traza: list = []
        self.con_fallas = False
        self.demorados: list = []                       # pedidos que ARCA va a procesar tarde
        self.intentados = {"dev": set(), "prod": set()}  # claves de factura que llegaron a emitir
        self.respuestas: dict = {}                      # (ambiente, clave) -> resultados contestados
        self.ya_emitidas = {"dev": set(), "prod": set()}  # claves que ya tenían fila antes de empezar
        self.previas = {"dev": 0, "prod": 0}
        self.hilos_extra = 0
        for ambiente, arca in mundo.arca.items():
            self._romper_arca(ambiente, arca)
        for nombre in METODOS_DEL_LIBRO:
            self._romper_libro(nombre, monkeypatch)

    def anotar(self, *paso):
        self.traza.append((threading.current_thread().name, *paso))

    def _romper_arca(self, ambiente, arca):
        crear_sin_fallas = arca.createVoucher

        def crear(data):
            respuesta = crear_sin_fallas(data)
            # El ARCA simulado no guarda estos dos y la anulación los necesita.
            arca.comprobantes[(data["PtoVta"], data["CbteTipo"], data["CbteDesde"])].update(
                Concepto=1, CondicionIVAReceptorId=5)
            return respuesta

        def crear_con_fallas(data):
            self.turnos.ceder()
            suerte = self.azar.random() if self.con_fallas else 1
            if suerte < .12:
                self.demorados.append((crear, dict(data)))
                self.anotar("ARCA lo demora", ambiente, data["CbteTipo"], data["CbteDesde"])
                raise Exception("read timeout")
            respuesta = crear(data)
            self.turnos.ceder()
            self.anotar("ARCA emitió", ambiente, data["CbteTipo"], data["CbteDesde"],
                        "y la respuesta se pierde" if suerte < .32 else "")
            if suerte < .32:
                raise Exception("read timeout")
            return respuesta

        arca.createVoucher = crear_con_fallas
        for nombre in ("getLastVoucher", "getVoucherInfo"):
            setattr(arca, nombre, self._lectura_con_fallas(getattr(arca, nombre)))

    def _lectura_con_fallas(self, leer):
        def lectura(*args):
            self.turnos.ceder()
            if self.demorados and self.azar.random() < .3:
                self.procesar_demorado(self.azar.randrange(len(self.demorados)))
            if self.con_fallas and self.azar.random() < .06:
                raise Exception("timeout")
            visto = leer(*args)
            self.turnos.ceder()
            return visto
        return lectura

    def procesar_demorado(self, cual):
        crear, data = self.demorados.pop(cual)
        try:
            crear(data)
            self.anotar("ARCA procesa tarde", data["CbteTipo"], data["CbteDesde"])
        except Exception as exc:  # noqa: BLE001 - el número ya está usado
            self.anotar("ARCA rechaza el demorado", data["CbteTipo"], data["CbteDesde"], str(exc)[:40])

    def _romper_libro(self, nombre, monkeypatch):
        original = getattr(self.mundo.libro, nombre)

        def metodo(*args, **kwargs):
            self.turnos.ceder()
            escribe = nombre == "registrar"
            if self.con_fallas and escribe and self.azar.random() < .08:
                raise RuntimeError("se cae la base antes de registrar")
            visto = original(*args, **kwargs)
            if nombre in ("registrar", "por_idem_key"):
                self.anotar(nombre, kwargs.get("nro"), kwargs.get("idem_key"), str(visto)[:60])
            self.turnos.ceder()
            if self.con_fallas and escribe and self.azar.random() < .08:
                raise RuntimeError("se corta después de registrar")
            return visto

        monkeypatch.setattr(self.mundo.libro, nombre, metodo)

    def sembrar(self, libro):
        """Comprobantes anteriores, propios o ajenos, con fila sin ambiente o con él."""
        azar, usados = self.azar, set()
        for ambiente in ("dev", "prod"):
            for i in range(1, azar.randint(1, 6)):
                igual = azar.random() < .4             # mismo documento que las ventas nuevas
                clave = azar.choice([f"h-{ambiente}{i}", f"h-{ambiente}{i}", "v0", "v1"])
                self.mundo.arca[ambiente].cargar(
                    FACTURA, i, CodAutorizacion=f"{ambiente}-F{i}", CbteFch="20261220", Concepto=1,
                    CondicionIVAReceptorId=5, **({} if igual else {"DocNro": 99}))
                self.previas[ambiente] += 1
                columna = ambiente if libro == "con-ambiente" else None
                if (columna, i) in usados or (columna, clave) in usados or azar.random() < .15:
                    continue
                if clave in ("v0", "v1") and not igual:
                    clave = f"h-{ambiente}{i}"
                usados |= {(columna, i), (columna, clave)}
                self.mundo.fila_vieja(i, f"{ambiente}-F{i}", clave=clave, ambiente=columna)
                if clave in ("v0", "v1"):
                    self.ya_emitidas[ambiente].add(clave)

    def workflow(self, payload, clave, intentos):
        """Una reserva y reintentos con ella; a veces el intento anterior sigue vivo."""
        self.anotar("workflow nuevo", clave, payload["CbteTipo"])
        for _ in range(3):
            try:
                reserva = act._reservar_numero_sync(self.mundo.cid, CUIT, 1, payload["CbteTipo"])
                break
            except ErrorAfip:
                pass
        else:
            return
        ambiente = reserva["ambiente"]
        if payload["CbteTipo"] == FACTURA:
            self.intentados[ambiente].add(clave)
        fin: list = []

        def intento():
            try:
                fin.append(act._emitir_sync(self.mundo.cid, CUIT, payload, clave, clave, "x", reserva))
            except ApplicationError as exc:
                fin.append(exc.type)
            except FALLAS_DE_INTENTO as exc:
                self.anotar("intento falla", clave, repr(exc)[:70])

        for _ in range(intentos):
            if fin:
                break
            if self.azar.random() < .25:               # Temporal lo da por muerto y reintenta
                self.hilos_extra += 1
                self.turnos.lanzar(intento, f"z{self.hilos_extra}")
                for _ in range(self.azar.randint(0, 6)):
                    self.turnos.ceder()
            else:
                intento()
        self.anotar("workflow contesta", clave, str(fin[0] if fin else "agotado")[:80])
        if fin and isinstance(fin[0], dict):
            self.respuestas.setdefault((ambiente, clave), []).append(fin[0])

    def venta(self, clave):
        self.workflow(factura(), clave, 6)
        if self.azar.random() < .4 and any(k == clave for _, k in self.respuestas):
            self.workflow(factura(), clave, 6)          # repetir lo que ya contestó bien

    def anulaciones(self, ambiente, nro, cambia):
        for _ in range(self.azar.randint(1, 3)):
            otros = [ambiente] * 3 + ["dev", "prod"]
            self.mundo.activo = self.azar.choice(otros) if cambia else ambiente
            try:
                original = act._buscar_comprobante_sync(self.mundo.cid, CUIT, FACTURA, 1, nro)
                if original is None or afip_rules.validar_anulacion(original):
                    return
                fiscal = act._datos_fiscales_sync(self.mundo.cid, CUIT, original)
                if not fiscal:
                    continue
                payload = afip_rules.armar_payload_nota_credito({**original, "fiscal": fiscal},
                                                                hoy=date(2026, 12, 24))
            except FALLAS_DE_INTENTO as exc:
                self.anotar("no se pudo preparar la nota", nro, repr(exc)[:70])
                continue
            self.workflow(payload, f"nc-{CUIT}-11-1-{nro}", self.azar.randint(1, 4))

    def fin_de_etapa(self):
        terminaron = self.turnos.terminar()
        self.con_fallas = False
        while self.demorados:
            self.procesar_demorado(-1)
        return terminaron

    def correr(self, cambia):
        """Devuelve lo que quedó mal; vacío si la historia está bien."""
        antes = filas_completas(self.mundo)
        self.con_fallas = True
        claves = [f"v{i}" for i in range(self.azar.choice([2, 2, 3]))]
        for clave in claves:
            self.turnos.lanzar(lambda c=clave: self.venta(c), clave)
        if cambia:
            def cambiar_ambiente():
                for _ in range(self.azar.randint(1, 3)):
                    for _ in range(self.azar.randint(2, 25)):
                        self.turnos.ceder()
                    self.mundo.activo = "dev" if self.mundo.activo == "prod" else "prod"
                    self.anotar("la persona cambia de ambiente a", self.mundo.activo)
            self.turnos.lanzar(cambiar_ambiente, "zz")
        if not self.fin_de_etapa():
            return ["NO_TERMINA (ventas)"]

        self.con_fallas = True
        por_anular = [(a, n) for a in ("dev", "prod")
                      for (_, tipo, n) in list(self.mundo.arca[a].comprobantes) if tipo == FACTURA]
        self.azar.shuffle(por_anular)
        for i, (ambiente, nro) in enumerate(por_anular[:3]):
            for j in range(self.azar.choice([1, 2])):
                self.turnos.lanzar(lambda a=ambiente, n=nro: self.anulaciones(a, n, cambia), f"n{i}{j}")
        if not self.fin_de_etapa():
            return ["NO_TERMINA (anulaciones)"]
        return self.revisar(antes)

    def revisar(self, antes):
        mal = [f"ERROR_INESPERADO {e}" for e in self.turnos.errores]
        filas = filas_completas(self.mundo)
        for ambiente in ("dev", "prod"):
            comprobantes = self.mundo.arca[ambiente].comprobantes
            facturas = [n for (_, tipo, n) in comprobantes if tipo == FACTURA]
            pedidas = self.intentados[ambiente] - self.ya_emitidas[ambiente]
            if len(facturas) - self.previas[ambiente] > len(pedidas):
                mal.append("FACTURA_DE_MAS")
            caes_de_arca = {c["CodAutorizacion"] for c in comprobantes.values()}
            duenos: dict = {}
            for (donde, clave), resultados in self.respuestas.items():
                if donde != ambiente:
                    continue
                if len({r["cae"] for r in resultados}) > 1:
                    mal.append(f"DOS_CAE_UN_PEDIDO {clave}")
                for r in resultados:
                    if r["cae"] not in caes_de_arca:
                        mal.append(f"CAE_DE_OTRO_AMBIENTE {r['cae']}")
                    duenos.setdefault(r["cae"], set()).add(clave)
                    if not any(f["cae"] == r["cae"] and f["ambiente"] in (ambiente, None) for f in filas):
                        mal.append(f"LIBRO: se contestó {r['cae']} y no está")
            if any(len(claves) > 1 for claves in duenos.values()):
                mal.append("CAE_COMPARTIDO")
            notas = Counter(c["CbtesAsoc"]["CbteAsoc"][0]["Nro"]
                            for (_, tipo, _n), c in comprobantes.items() if tipo == NOTA)
            if any(veces > 1 for veces in notas.values()):
                mal.append("NOTA_REPETIDA")
            if any((1, FACTURA, nro) not in comprobantes for nro in notas):
                mal.append("NOTA_SIN_FACTURA")
        if filas[:len(antes)] != antes:
            mal.append("FILA_VIEJA_CAMBIADA")
        nuevas = filas[len(antes):]
        for fila in nuevas:
            if fila["ambiente"] not in ("dev", "prod"):
                mal.append(f"LIBRO: fila nueva sin ambiente {fila}")
            elif diferencia := diferencias_con_arca(fila, self.mundo.arca[fila["ambiente"]]):
                mal.append(f"LIBRO: {diferencia}")
        if len({(f["ambiente"], f["cae"]) for f in nuevas}) != len(nuevas):
            mal.append("LIBRO: un CAE en dos filas")
        return mal


@pytest.mark.parametrize("cambia", [False, True], ids=["fijo", "cambia"])
@pytest.mark.parametrize("libro", ["limpio", "con-ambiente", "sin-ambiente"])
def test_historias_concurrentes(conn_de_tenant, tenant_a, monkeypatch, libro, cambia):
    for semilla in range(SEMILLA, SEMILLA + N_HISTORIAS):
        vaciar_libro(conn_de_tenant, tenant_a)
        with monkeypatch.context() as parche:
            mundo = Mundo(conn_de_tenant, tenant_a, parche)
            historia = HistoriaConcurrente(mundo, random.Random(f"{libro}{cambia}{semilla}"), parche)
            historia.sembrar(libro)
            mal = historia.correr(cambia)
        if mal:
            pytest.fail(informe(f"{libro}, cambia={cambia}", semilla, mal, historia.traza),
                        pytrace=False)


# -- B: una persona factura en serie y vuelve a cargar lo que quedó en duda ---------------------------

HOY_DE_LA_SERIE = date(2026, 12, 20)
CLIENTES = [(96, 30111222), (96, 30111333), (99, 0)]      # (DocTipo, DocNro)
IMPORTES = [100.0, 250.0]


def afip(d: date) -> str:
    return d.strftime("%Y%m%d")


class HistoriaEnSerie:
    def __init__(self, mundo, azar, monkeypatch):
        self.mundo, self.azar = mundo, azar
        self.arca = mundo.arca["prod"]
        self.traza: list = []
        self.con_fallas = False
        self.demorados: list = []
        self.propias: Counter = Counter()      # ((DocTipo, DocNro), importe) ya registradas antes
        self.ajenas: Counter = Counter()       # las de otro sistema en el mismo punto de venta
        self._crear = self.arca.createVoucher
        self.arca.createVoucher = self._crear_con_fallas
        for nombre in ("getLastVoucher", "getVoucherInfo"):
            setattr(self.arca, nombre, self._lectura_con_fallas(getattr(self.arca, nombre)))
        self._registrar = mundo.libro.registrar
        monkeypatch.setattr(mundo.libro, "registrar", self._registrar_con_fallas)

    def _procesar_demorado(self):
        data = self.demorados.pop(0)
        try:
            self._crear(data)
            self.traza.append(("ARCA procesa tarde", data["CbteDesde"]))
        except Exception:  # noqa: BLE001 - el número ya está usado
            self.traza.append(("ARCA rechaza el demorado", data["CbteDesde"]))

    def _crear_con_fallas(self, data):
        suerte = self.azar.random() if self.con_fallas else 1
        if suerte < .1:
            self.demorados.append(dict(data))
            self.traza.append(("ARCA lo demora", data["CbteDesde"]))
            raise Exception("read timeout")
        respuesta = self._crear(data)
        self.traza.append(("ARCA emite", data["CbteDesde"], data["DocNro"], data["ImpTotal"],
                           "y la respuesta se pierde" if suerte < .4 else ""))
        if suerte < .4:
            raise Exception("read timeout")
        return respuesta

    def _lectura_con_fallas(self, leer):
        def lectura(*args):
            while self.demorados and self.azar.random() < .4:
                self._procesar_demorado()
            if self.con_fallas and self.azar.random() < .15:
                raise Exception("timeout")
            return leer(*args)
        return lectura

    def _registrar_con_fallas(self, **kwargs):
        if self.con_fallas and self.azar.random() < .1:
            raise RuntimeError("se cae la base antes de registrar")
        visto = self._registrar(**kwargs)
        if self.con_fallas and self.azar.random() < .12:
            raise RuntimeError("se corta después de registrar")
        return visto

    def sembrar(self, libro, ajenas):
        azar, nro = self.azar, 0
        hace_tres_dias = HOY_DE_LA_SERIE - timedelta(days=3)
        for _ in range(azar.randint(0, 4)):
            nro += 1
            (tipo_doc, doc), importe = azar.choice(CLIENTES), azar.choice(IMPORTES)
            self.arca.cargar(FACTURA, nro, DocTipo=tipo_doc, DocNro=doc, ImpTotal=importe,
                             CodAutorizacion=f"P{nro}", CbteFch=afip(hace_tres_dias))
            self.mundo.libro.registrar(
                cuit=CUIT, tipo_cbte=FACTURA, punto_venta=1, nro=nro, cae=f"P{nro}", cae_vto=None,
                fecha_emision=hace_tres_dias, ambiente="prod" if libro == "ambiente" else None,
                doc_tipo=tipo_doc, doc_nro=str(doc), total=importe, idem_key=f"p{nro}",
                cbte_asoc_nro=None)
            self.propias[((tipo_doc, doc), importe)] += 1
        cuantas = {"ninguna": 0, "distintas": azar.randint(1, 5), "una-igual": 1,
                   "varias-iguales": azar.randint(2, 4)}[ajenas]
        igual_a = (azar.choice(CLIENTES), azar.choice(IMPORTES))
        for _ in range(cuantas):
            nro += 1
            (tipo_doc, doc), importe = ((96, 77), 999.0) if ajenas == "distintas" else igual_a
            self.ajenas[((tipo_doc, doc), importe)] += 1
            self.arca.cargar(FACTURA, nro, DocTipo=tipo_doc, DocNro=doc, ImpTotal=importe,
                             CodAutorizacion=f"X{nro}",
                             CbteFch=afip(HOY_DE_LA_SERIE - timedelta(days=azar.randint(0, 2))))

    def cargar(self, payload, clave):
        """Lo que hace `FacturaWorkflow`: reserva, tres intentos y, si fallan, mira el libro."""
        for _ in range(3):
            try:
                reserva = act._reservar_numero_sync(self.mundo.cid, CUIT, 1, FACTURA)
                break
            except ErrorAfip:
                pass
        else:
            return "emision_no_iniciada"
        for _ in range(3):
            try:
                return act._emitir_sync(self.mundo.cid, CUIT, payload, clave, clave, "x", reserva)
            except ApplicationError as exc:
                if exc.type in FALLAS_QUE_YA_DICEN:
                    return exc.type
                raise
            except FALLAS_DE_INTENTO as exc:
                self.traza.append(("intento falla", clave, repr(exc)[:70]))
        try:
            ya = act._buscar_emision_registrada_sync(self.mundo.cid, CUIT, payload, clave, reserva)
        except ApplicationError as exc:
            return exc.type
        return ya or "emision_sin_confirmar"

    def correr(self):
        antes = filas_completas(self.mundo)
        fecha, carga, mal = HOY_DE_LA_SERIE, 0, []
        ventas: Counter = Counter()
        for venta in range(self.azar.randint(1, 5)):
            cliente, importe = self.azar.choice(CLIENTES), self.azar.choice(IMPORTES)
            for vuelta in range(8):
                self.con_fallas = vuelta < 5
                carga += 1
                while not self.con_fallas and self.demorados:
                    self._procesar_demorado()
                payload = {**factura(), "DocTipo": cliente[0], "DocNro": cliente[1],
                           "ImpTotal": importe, "ImpNeto": importe, "CbteFch": int(afip(fecha))}
                x = self.cargar(payload, f"g{carga}")
                self.traza.append((f"venta {venta}", cliente, importe, str(fecha), f"carga g{carga}",
                                   x if isinstance(x, str) else ("OK", x["nro"], x["duplicado"])))
                if isinstance(x, dict) or x == "FacturaRecuperada":
                    break                           # salió, o avisa que ya había salido
                if self.azar.random() < .3:
                    fecha += timedelta(days=self.azar.randint(1, 3))
            else:
                mal.append(f"NO_TERMINA la venta {venta}")
                continue
            ventas[(cliente, importe)] += 1
        self.con_fallas = False
        while self.demorados:
            self._procesar_demorado()
        return mal + self.revisar(antes, ventas)

    def revisar(self, antes, ventas):
        mal = []
        emitidas = Counter(((c["DocTipo"], int(c["DocNro"])), float(c["ImpTotal"]))
                           for c in self.arca.comprobantes.values())
        for dato in set(emitidas) | set(ventas):
            nuevas = emitidas[dato] - self.propias[dato] - self.ajenas[dato]
            # LIMITACIÓN DECLARADA («ajena igual»): otro sistema emitió una con el mismo documento e
            # importe. Puede salir una de más; y si es una sola, una venta puede quedarse con ella.
            # Sólo se afloja para ese documento e importe.
            if nuevas > ventas[dato] and not self.ajenas[dato]:
                mal.append(f"FACTURA_DE_MAS {dato}: {nuevas} para {ventas[dato]} ventas")
            if nuevas < ventas[dato] - (1 if self.ajenas[dato] == 1 else 0):
                mal.append(f"FACTURA_DE_MENOS {dato}: {nuevas} para {ventas[dato]} ventas")
        filas = filas_completas(self.mundo)
        if filas[:len(antes)] != antes:
            mal.append("FILA_VIEJA_CAMBIADA")
        nuevas = filas[len(antes):]
        if len(nuevas) != sum(ventas.values()):
            mal.append(f"LIBRO: {len(nuevas)} filas nuevas para {sum(ventas.values())} ventas")
        if len({f["cae"] for f in filas}) != len(filas):
            mal.append("CAE_COMPARTIDO")
        for fila in nuevas:
            if fila["ambiente"] != "prod":
                mal.append(f"CAE_DE_OTRO_AMBIENTE {fila}")
            elif diferencia := diferencias_con_arca(fila, self.arca):
                mal.append(f"LIBRO: {diferencia}")
        return mal


@pytest.mark.parametrize("ajenas", ["ninguna", "distintas", "una-igual", "varias-iguales"])
@pytest.mark.parametrize("libro", ["ambiente", "viejo"])
def test_historias_en_serie_con_facturas_en_duda(conn_de_tenant, tenant_a, monkeypatch, libro, ajenas):
    for semilla in range(SEMILLA, SEMILLA + N_HISTORIAS):
        vaciar_libro(conn_de_tenant, tenant_a)
        with monkeypatch.context() as parche:
            mundo = Mundo(conn_de_tenant, tenant_a, parche)
            historia = HistoriaEnSerie(mundo, random.Random(f"{ajenas}{libro}{semilla}"), parche)
            historia.sembrar(libro, ajenas)
            mal = historia.correr()
        if mal:
            pytest.fail(informe(f"{libro}, ajenas={ajenas}", semilla, mal, historia.traza),
                        pytrace=False)
