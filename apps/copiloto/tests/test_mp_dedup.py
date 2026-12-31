"""Tests de MpLinkDedupStore (Task 7, spike C): fake conn, sin Postgres real."""
from types import SimpleNamespace

from mp_dedup_store import MpLinkDedupStore


class _FakeCur:
    def __init__(self, store): self._store = store; self._row = None
    def execute(self, sql, params):
        if sql.strip().upper().startswith("SELECT"):
            self._row = self._store.get((params[0], params[1]))
        elif "ON CONFLICT" in sql:
            cid, key, pref, init, ext = params
            self._store.setdefault((cid, key), (pref, init, ext))
    def fetchone(self): return self._row
    def __enter__(self): return self
    def __exit__(self, *a): return False


class _FakeConn:
    def __init__(self, store): self._store = store; self.autocommit = True
    def cursor(self): return _FakeCur(self._store)


def _factory():
    store = {}
    return (lambda: _FakeConn(store)), store


def test_save_then_get_returns_cached():
    conn_factory, _ = _factory()
    s = MpLinkDedupStore(conn_factory, "42")
    assert s.get("run1-0") is None
    s.save("run1-0", preference_id="P1", init_point="https://mpago.la/x", external_reference="ext1")
    got = s.get("run1-0")
    assert got["preference_id"] == "P1"
    assert got["init_point"] == "https://mpago.la/x"


def test_second_save_same_key_is_noop():
    conn_factory, store = _factory()
    s = MpLinkDedupStore(conn_factory, "42")
    s.save("run1-0", preference_id="P1", init_point="u1", external_reference="e1")
    s.save("run1-0", preference_id="P2", init_point="u2", external_reference="e2")   # ON CONFLICT DO NOTHING
    assert s.get("run1-0")["preference_id"] == "P1"                                   # el primero gana


def test_dos_arranques_de_la_misma_conversacion_no_comparten_enlace():
    """Las dos claves sólo difieren en el arranque: cada cobro recibe su enlace y el reintento no llama de nuevo."""
    import tool_catalog

    class _Gateway:
        def __init__(self): self.montos = []
        def create_payment_link(self, token, *, amount, **kw):
            self.montos.append(amount)
            return {"id": f"p{len(self.montos)}", "init_point": f"https://mpago.la/{len(self.montos)}"}

    class _Cred:
        def get(self, seller): return {"access_token": "tok"}
        def salud(self): return "conectado"

    gw = _Gateway()
    ctx = SimpleNamespace(cliente_id="42", mp_gateway=gw, mp_cred_store=_Cred(),
                          mp_seller_user_id="s", mp_webhook_base="https://x")
    conn_factory, _ = _factory()
    ex = tool_catalog.make_tool_executor(object(), now_iso_provider=lambda: "t",
                                         mp_dedup_factory=lambda cid: MpLinkDedupStore(conn_factory, cid))

    def cobrar(monto, clave):
        return ex("mp_charge", {"amount": monto}, ctx, confirmed=True, idem_key=clave).artifact.data["url"]

    assert cobrar(5000, "conv-web-42-s1-arranque1-0-0") == "https://mpago.la/1"
    assert cobrar(80000, "conv-web-42-s1-arranque2-0-0") == "https://mpago.la/2"
    assert cobrar(80000, "conv-web-42-s1-arranque2-0-0") == "https://mpago.la/2"
    assert gw.montos == [5000, 80000]
