#!/usr/bin/env python3
"""Controles del veredicto del smoke de la beta (deploy/copiloto/smoke_beta_e2e.py).

Tres cosas, en este orden:
  1. `veredicto()` por AST (el script hace HTTP al importarse, no se importa): casos con los 44 reales.
  2. El denominador MEDIDO: el script completo corre contra un httpx de mentira (sin red, sin prod)
     y tiene que emitir exactamente EXPECTED_TOTAL checks en la ruta feliz. Incluye el set de /me
     (MECLAVESRUNTIME), el de /auth/login y los de /chat /reply /catalog /warm (MECLAVESRESTO) en las
     dos direcciones: clave de más y clave faltante ⇒ ROJO.
  3. Control positivo sobre el script real: borrar UN rec() ⇒ ROJO (denominador).

Uso: python scripts/test-smoke-veredicto.py
"""
import ast
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile

sys.stdout.reconfigure(encoding="utf-8")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEPLOY = os.path.join(ROOT, "deploy", "copiloto")
SMOKE = os.path.join(DEPLOY, "smoke_beta_e2e.py")
MECLAVES = os.path.join(DEPLOY, "meclaves_check.py")
fallos = 0


def chk(nombre, cond, detalle=""):
    global fallos
    print(("ok   " if cond else "FAIL ") + nombre + ("" if cond else f"  -- {detalle}"))
    if not cond:
        fallos += 1


# --- 1) veredicto() por AST -------------------------------------------------------------------
tree = ast.parse(open(SMOKE, encoding="utf-8").read())
keep = [n for n in tree.body
        if (isinstance(n, ast.FunctionDef) and n.name == "veredicto")
        or (isinstance(n, ast.Assign) and any(getattr(t, "id", "") in ("CRIT", "EXPECTED_TOTAL") for t in n.targets))]
ns = {}
exec(compile(ast.Module(body=keep, type_ignores=[]), SMOKE, "exec"), ns)
veredicto, CRIT, EXPECTED = ns["veredicto"], ns["CRIT"], ns["EXPECTED_TOTAL"]
chk("AST: CRIT tiene 11 nombres y EXPECTED_TOTAL = 44", len(CRIT) == 11 and EXPECTED == 44, f"{len(CRIT)} / {EXPECTED}")


def caso(mutar):
    res = [(n, True, "") for n in CRIT] + [(f"no-critico-{i}", True, "") for i in range(EXPECTED - len(CRIT))]
    return mutar(list(res))


def run(res):
    return veredicto(res, CRIT, EXPECTED)


lin, cod = run(caso(lambda r: r))
chk("44 en verde ⇒ exit 0, BETA-READY, '11/11 críticos · 33/33 no-críticos'",
    cod == 0 and "BETA-READY" in " ".join(lin) and "11/11 críticos · 33/33 no-críticos" in lin[1], f"{cod} {lin}")

lin, cod = run(caso(lambda r: [(s, ok and s != "login (/auth/login)", d) for s, ok, d in r]))
chk("crítico login rojo ⇒ exit 1, BLOQUEA",
    cod == 1 and "BLOQUEA" in " ".join(lin) and "login (/auth/login)" in " ".join(lin), f"{cod} {lin}")

lin, cod = run(caso(lambda r: [(s, ok and not s.startswith("no-critico-"), d) for s, ok, d in r]))
chk("33 no-críticos rojos ⇒ exit 0 (política), contadores lo dicen y nombra los rojos",
    cod == 0 and "11/11 críticos · 0/33 no-críticos" in lin[1] and "no-critico-0" in " ".join(lin)
    and "BETA-READY" in " ".join(lin), f"{cod} {lin}")

lin, cod = run(caso(lambda r: [x for x in r if x[0] != "no-critico-7"]))
chk("un rec no-crítico borrado ⇒ exit 1, DENOMINADOR",
    cod == 1 and "DENOMINADOR" in " ".join(lin), f"{cod} {lin}")

lin, cod = run(caso(lambda r: [x for x in r if x[0] != "login (/auth/login)"]))
chk("un crítico ausente ⇒ exit 1, AUSENTE",
    cod == 1 and "AUSENTE: login (/auth/login)" in " ".join(lin), f"{cod} {lin}")

ultima = lin[-1]
chk("la última línea nunca dice que 'los 43 pasaron'", "pasaron" not in ultima.lower(), ultima)


# --- 2) denominador MEDIDO con el script completo y un httpx de mentira -----------------------
# Los sets de /me y /auth/login salen de sus *_contrato.py (la fuente, vía meclaves_check), no de
# una copia en este archivo.
_spec = importlib.util.spec_from_file_location("meclaves_check", MECLAVES)
_mc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_mc)
CLAVES_ME = sorted(_mc.cargar_claves_declaradas())
CLAVES_LOGIN = sorted(_mc.cargar_claves_login_declaradas())
CLAVES_RESTO = {ep: sorted(_mc.cargar_claves_de(ep)) for ep in _mc.ENDPOINTS_RESTO}

STUB = '''
import json as _j
import os as _os
CLAVES = _j.loads('__CLAVES_ME__')
CLAVES_LOGIN = _j.loads('__CLAVES_LOGIN__')
CLAVES_RESTO = _j.loads('__CLAVES_RESTO__')
def _modo(ep):
    # STUB_<EP>_MODE = SOBRA | FALTA: clave de mentira de más / una declarada que no llega.
    return _os.environ.get("STUB_" + ep.upper() + "_MODE")
def _forma(ep, base):
    d = {k: None for k in CLAVES_RESTO[ep]}
    d.update(base)
    if _modo(ep) == "SOBRA": d["clave_de_mentira"] = 1
    if _modo(ep) == "FALTA": d.pop(sorted(CLAVES_RESTO[ep])[0])
    return d
class _R:
    def __init__(self, code=200, data=None, text=None, ctype="application/json", headers=None):
        self.status_code = code; self._d = data if data is not None else {}
        self.text = text if text is not None else _j.dumps(self._d)
        self.headers = {"content-type": ctype, **(headers or {})}
    def json(self): return self._d
    def raise_for_status(self): pass
# Con forma de JWT: el smoke lee la cuenta del token para compararla con la de /me.
TOKEN = "x." + __import__("base64").urlsafe_b64encode(b'{"app_metadata": {"cliente_id": "c1"}}').decode().rstrip("=") + ".x"
BODY = {"cliente_id": "c1", "access_token": "t", "refresh_token": "r", "es_admin": True,
        "services": [1], "url": "http://x", "accepted": True, "wf_id": "w1",
        "replies": [{"reply_text": "hola"}], "eventos": [{"accion": "tenant.estado", "detalle": {"cliente_id": "c1", "a": "suspended"}}],
        "errores": []}
class Client:
    def __init__(self, base_url=None, timeout=None): pass
    def get(self, path, params=None, headers=None):
        if path == "/index.html":
            if _os.environ.get("STUB_MODE") == "INDEX_SIN_SCRIPT":
                return _R(text="<html>sin script</html>", ctype="text/html")
            return _R(text='<script src="/assets/a.js"></script>', ctype="text/html")
        if path.startswith("/assets/"): return _R(text="x copilotoemprendedor.duckdns.org x", ctype="application/javascript")
        if path == "/catalog": return _R(data=_forma("catalog", {"services": [1]}))
        if path == "/reply": return _R(data=_forma("reply", {"replies": [{"reply_text": "hola"}], "next_id": 1}))
        if path == "/me":
            d = {k: None for k in CLAVES}
            d["cliente_id"] = "c1"
            if _os.environ.get("STUB_ME_MODE") == "SOBRA": d["clave_de_mentira"] = 1
            if _os.environ.get("STUB_ME_MODE") == "FALTA": d.pop("email")
            return _R(data=d)
        return _R(data=BODY)
    def post(self, path, json=None, headers=None):
        if path == "/auth/signup" and "password" not in (json or {}):
            # La sonda del alta (SM-C2): body inválido => la validación del contrato corta con 422 y no
            # escribe nada. STUB_SIGNUP_MODE=GATE simula que reapareció un gate previo (403).
            return _R(403 if _os.environ.get("STUB_SIGNUP_MODE") == "GATE" else 422, {"detail": "x"})
        if path == "/auth/signup":
            return _R(data={"email": json["email"], "cuenta_nueva": True})
        if path == "/auth/login":
            d = {k: None for k in CLAVES_LOGIN}
            d["access_token"] = TOKEN; d["refresh_token"] = "r"
            if _os.environ.get("STUB_LOGIN_MODE") == "SOBRA": d["clave_de_mentira"] = 1
            if _os.environ.get("STUB_LOGIN_MODE") == "FALTA": d.pop("refresh_token")
            return _R(data=d)
        if path == "/warm": return _R(data=_forma("warm", {"warmed": True}))
        if path == "/chat": return _R(data=_forma("chat", {"accepted": True, "wf_id": "w1"}))
        return _R(data=BODY)
def get(url, headers=None, params=None, timeout=None, follow_redirects=None):
    if "rag.test" in url:
        # 200 sólo con la ruta exacta y el corte de 15 s; STUB_RAG_MODE simula las fallas.
        if url != "https://rag.test/healthz" or timeout != 15: return _R(404)
        modo = _os.environ.get("STUB_RAG_MODE")
        if modo == "CAIDO": return _R(503)
        if modo == "EXCEPCION": raise RuntimeError("servicio de ayuda inalcanzable")
        if modo == "EXIGE_SIN_TOKEN" and any(k.lower() == "authorization" for k in (headers or {})): return _R(401)
        return _R(200)
    if "/auth/v1/authorize" in url: return _R(302, text="", headers={"location": "https://accounts.google.com/o"})
    return _R(data={"users": [{"id": "u1", "email": (params or {}).get("filter", "")}]})
def put(url, headers=None, json=None, timeout=None): return _R()
def request(method, url, headers=None, timeout=None): return _R()
'''.replace("__CLAVES_ME__", json.dumps(CLAVES_ME)).replace("__CLAVES_LOGIN__", json.dumps(CLAVES_LOGIN)).replace("__CLAVES_RESTO__", json.dumps(CLAVES_RESTO))


# El doble de httpx no alcanzaba: el smoke tambien importa `psycopg2` (:385, :526) y
# `temporalio.client` (:506), DENTRO de funciones, asi que el PYTHONPATH al tempdir los intercepta
# por el mismo mecanismo. Sin estos dos, cada corrida esperaba 4,07 s a un Postgres inexistente y
# 2,45 s a un Temporal inexistente -- 6,5 de los 6,8 s de cada corrida, x16 = los 110 s del test
# (medido con cProfile el 2026-10-16). Y lo peor no era el tiempo: con DATABASE_URL definida en el
# entorno, el test salia a una base REAL y le hacia el INSERT de la :396. El aislamiento dependia de
# que la maquina no estuviera configurada.
# Fallan al instante y con el MISMO tipo de excepcion que hoy, para que el `except` del smoke tome
# exactamente la misma rama: lo que se quita es la espera, no el resultado.
STUB_PSYCOPG2 = """
class Error(Exception): pass
class OperationalError(Error): pass
class ProgrammingError(Error): pass
def connect(*a, **k):
    raise OperationalError("psycopg2 de mentira: este test no toca ninguna base de datos")
"""

STUB_TEMPORALIO_CLIENT = """
class Client:
    @classmethod
    async def connect(cls, *a, **k):
        raise RuntimeError("temporalio de mentira: este test no habla con ningun Temporal")
"""


def correr_script(smoke_path, env_extra=None):
    d = tempfile.mkdtemp()
    try:
        open(os.path.join(d, "httpx.py"), "w", encoding="utf-8").write(STUB)
        open(os.path.join(d, "psycopg2.py"), "w", encoding="utf-8").write(STUB_PSYCOPG2)
        os.makedirs(os.path.join(d, "temporalio"), exist_ok=True)
        open(os.path.join(d, "temporalio", "__init__.py"), "w", encoding="utf-8").write("")
        open(os.path.join(d, "temporalio", "client.py"), "w", encoding="utf-8").write(
            STUB_TEMPORALIO_CLIENT)
        env = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONPATH": d, "SUPABASE_URL": "https://sup.test", "SERVICE_ROLE_KEY": "k-de-prueba",
               "RAG_ORQUESTADOR_BASE_URL": "https://rag.test/"}  # barra final a propósito
        env.update(env_extra or {})
        p = subprocess.run([sys.executable, smoke_path], capture_output=True, encoding="utf-8", env=env, timeout=120)
        return p.returncode, p.stdout + p.stderr
    finally:
        shutil.rmtree(d, ignore_errors=True)


rc, out = correr_script(SMOKE)
chk("ruta feliz medida: 44 checks ejecutados y exit 0",
    f"checks ejecutados: {EXPECTED} de {EXPECTED}" in out and rc == 0, f"rc={rc}\n{out[-1500:]}")
# Sólo el conteo: el stub no reproduce los 403 ni el trauma, así que los no-críticos quedan rojos a propósito
# y nombrados. Lo que se mide acá es el DENOMINADOR, no el estado de cada check.
chk("ruta feliz: los 11 críticos verdes en el stub y veredicto con los dos números",
    "11/11 críticos" in out and "no-críticos ROJOS" in out and "BETA-READY" in out, out[-800:])

# --- 2a) MECLAVESRUNTIME: el set real de /me contra CLAVES_ME, en las dos direcciones -------------
rc5, out5 = correr_script(SMOKE, {"STUB_ME_MODE": "SOBRA"})  # clave de mentira en /me
chk("MECLAVES control: clave de más en /me ⇒ exit 1, BLOQUEA y la nombra",
    rc5 == 1 and "BLOQUEA" in out5 and "clave_de_mentira" in out5, f"rc={rc5}\n{out5[-800:]}")
rc6, out6 = correr_script(SMOKE, {"STUB_ME_MODE": "FALTA"})  # falta 'email' en /me
chk("MECLAVES control: clave declarada que no llega ⇒ exit 1, BLOQUEA y la nombra",
    rc6 == 1 and "BLOQUEA" in out6 and "'email'" in out6, f"rc={rc6}\n{out6[-800:]}")

# --- 2a.bis) MECLAVESRESTO: el set real de /auth/login contra CLAVES_LOGIN, en las dos direcciones --
rc7, out7 = correr_script(SMOKE, {"STUB_LOGIN_MODE": "SOBRA"})  # clave de mentira en el login
chk("MECLAVES control: clave de más en login ⇒ exit 1, BLOQUEA y la nombra",
    rc7 == 1 and "BLOQUEA" in out7 and "clave_de_mentira" in out7, f"rc={rc7}\n{out7[-800:]}")
rc8, out8 = correr_script(SMOKE, {"STUB_LOGIN_MODE": "FALTA"})  # falta 'refresh_token' en el login
chk("MECLAVES control: clave declarada que no llega en login ⇒ exit 1, BLOQUEA y la nombra",
    rc8 == 1 and "BLOQUEA" in out8 and "'refresh_token'" in out8, f"rc={rc8}\n{out8[-800:]}")

# --- 2a.ter) MECLAVESRESTO: /chat /reply /catalog /warm contra su CLAVES_<EP>, en las dos direcciones --
# `una_declarada` es la que el stub quita en FALTA (la primera en orden alfabético, igual que _forma).
for ep in sorted(CLAVES_RESTO):
    una_declarada = sorted(CLAVES_RESTO[ep])[0]
    rcs, outs = correr_script(SMOKE, {f"STUB_{ep.upper()}_MODE": "SOBRA"})
    chk(f"MECLAVES control: clave de más en /{ep} ⇒ exit 1, BLOQUEA y la nombra",
        rcs == 1 and "BLOQUEA" in outs and "clave_de_mentira" in outs
        and f"FAIL] /{ep}: set de claves = CLAVES_{ep.upper()}" in outs, f"rc={rcs}\n{outs[-800:]}")
    rcf, outf = correr_script(SMOKE, {f"STUB_{ep.upper()}_MODE": "FALTA"})
    chk(f"MECLAVES control: clave declarada que no llega en /{ep} ⇒ exit 1, BLOQUEA y la nombra",
        rcf == 1 and "BLOQUEA" in outf and f"'{una_declarada}'" in outf
        and f"FAIL] /{ep}: set de claves = CLAVES_{ep.upper()}" in outf, f"rc={rcf}\n{outf[-800:]}")

# --- 2a.quater) SM-C2: la sonda del alta es CRÍTICA. Si reaparece un gate previo (403), el smoke cae --
rcg, outg = correr_script(SMOKE, {"STUB_SIGNUP_MODE": "GATE"})
chk("SM-C2 control: la sonda del alta devuelve 403 ⇒ exit 1 y nombra la sonda",
    rcg == 1 and "FAIL] alta sin invite-token llega a validación, ya no es 403 (SM-C2)" in outg
    and "status=403" in outg, f"rc={rcg}\n{outg[-800:]}")

# --- 2a.quinquies) E0.4: el servicio de ayuda se consulta en el smoke, y no es crítico -------------
RAG = "ayuda: el servicio de consulta responde /healthz"
chk("E0.4: con la dirección configurada la comprobación sale en verde", f"[PASS] {RAG}" in out, out[-800:])
for nombre, env_rag, motivo in (
        ("503", {"STUB_RAG_MODE": "CAIDO"}, "status=503"),
        ("excepción de red", {"STUB_RAG_MODE": "EXCEPCION"}, "servicio de ayuda inalcanzable"),
        ("sin RAG_ORQUESTADOR_BASE_URL", {"RAG_ORQUESTADOR_BASE_URL": ""},
         "falta RAG_ORQUESTADOR_BASE_URL en el env")):
    rcr, outr = correr_script(SMOKE, env_rag)
    linea = next((x for x in outr.splitlines() if f"FAIL] {RAG}" in x), "")
    chk(f"E0.4 control: {nombre} ⇒ rojo con su motivo, 44 de 44 y exit 0 (no-crítico)",
        rcr == 0 and motivo in linea and f"checks ejecutados: {EXPECTED} de {EXPECTED}" in outr,
        f"rc={rcr}\n{outr[-800:]}")
rct, outt = correr_script(SMOKE, {"STUB_RAG_MODE": "EXIGE_SIN_TOKEN"})
chk("E0.4: el pedido a /healthz no lleva encabezado de autorización",
    rct == 0 and f"[PASS] {RAG}" in outt, f"rc={rct}\n{outt[-800:]}")

# --- 2b) recuento FIJO: una rama que falla NO cambia el denominador (44), la falla sale roja con nombre
rc3, out3 = correr_script(SMOKE, {"SUPABASE_URL": ""})  # grant admin sin credenciales => rama de falla
chk("grant admin falla: sigue 44 de 44 (recuento fijo), exit 0 (no-crítico)",
    f"checks ejecutados: {EXPECTED} de {EXPECTED}" in out3 and rc3 == 0, f"rc={rc3}\n{out3[-600:]}")
chk("grant admin falla: el rojo sale NOMBRADO (grant y re-login)",
    "FAIL] consola: otorgar claim admin" in out3 and "FAIL] consola: re-login post-grant" in out3, out3[-600:])

rc4, out4 = correr_script(SMOKE, {"STUB_MODE": "INDEX_SIN_SCRIPT"})  # artefacto sin <script>
chk("artefacto sin <script>: sigue 44 de 44 (no baja a 42)",
    f"checks ejecutados: {EXPECTED} de {EXPECTED}" in out4 and rc4 == 0, f"rc={rc4}\n{out4[-600:]}")
chk("artefacto sin <script>: index, bundle y control negativo salen rojos con nombre",
    all(f"FAIL] {n}" in out4 for n in ("artefacto: index.html sirve un <script> de /assets",
                                       "artefacto: control negativo -- string imposible da 0 ocurrencias")),
    out4[-600:])

# --- 3) control positivo sobre el script REAL: borrar un rec() ⇒ ROJO -------------------------
LINEA = '    rec("/catalog", r.status_code == 200 and len(svcs) > 0, f"status={r.status_code} n_services={len(svcs)}")'
src = open(SMOKE, encoding="utf-8").read()
chk("precondición: la línea a borrar existe exactamente una vez", src.count(LINEA) == 1, src.count(LINEA))
tmpd = tempfile.mkdtemp()
try:
    # El mutante vive en un temporal: replico la estructura que el smoke necesita (deploy/copiloto con
    # su módulo + apps/copiloto/*_contrato.py de los 6 endpoints medidos). Si
    # falta algo, el control falla por FileNotFoundError y no por el denominador: por eso el control
    # exige "DENOMINADOR" explícito.
    dep_tmp = os.path.join(tmpd, "deploy", "copiloto")
    os.makedirs(dep_tmp)
    os.makedirs(os.path.join(tmpd, "apps", "copiloto"))
    shutil.copy(MECLAVES, dep_tmp)
    for _c in ("me", "auth_login", "chat", "reply", "catalog", "warm"):
        shutil.copy(os.path.join(ROOT, "apps", "copiloto", f"{_c}_contrato.py"), os.path.join(tmpd, "apps", "copiloto"))
    mutado = os.path.join(dep_tmp, "smoke_sin_rec.py")
    open(mutado, "w", encoding="utf-8").write(src.replace(LINEA + "\n", ""))
    rc2, out2 = correr_script(mutado)
    chk("control positivo: borrar un rec() del script real ⇒ exit 1 y DENOMINADOR",
        rc2 == 1 and "DENOMINADOR" in out2 and "checks ejecutados: 43 de 44" in out2, f"rc={rc2}\n{out2[-800:]}")
finally:
    shutil.rmtree(tmpd, ignore_errors=True)

print("==> OK" if fallos == 0 else f"==> {fallos} FALLO(S)")
sys.exit(1 if fallos else 0)
