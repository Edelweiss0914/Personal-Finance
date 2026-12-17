"""D031 server-side storage of spendable-account / essential-category checkboxes."""
import importlib.util
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

ACC = {"name": "급여통장", "kind": "checking", "opening_balance": 500000, "opening_date": "2026-01-01"}


async def _acc(client, **over):
    return await client.post("/api/v1/accounts", json={**ACC, **over})


# ---- accounts ----
async def test_account_default_false_on_create_list_and_patch(client):
    r = await _acc(client)
    assert r.status_code == 201
    assert r.json()["include_in_spendable"] is False
    aid = r.json()["id"]
    lst = (await client.get("/api/v1/accounts")).json()
    assert lst[0]["include_in_spendable"] is False
    r = await client.patch(f"/api/v1/accounts/{aid}", json={"note": "x"})
    assert r.json()["include_in_spendable"] is False


async def test_account_create_true_and_roundtrip_preserves_other_fields(client):
    r = await _acc(client, include_in_spendable=True, note="메모")
    assert r.status_code == 201 and r.json()["include_in_spendable"] is True
    aid = r.json()["id"]
    # PATCH without the field keeps true
    r = await client.patch(f"/api/v1/accounts/{aid}", json={"name": "새이름"})
    assert r.json()["include_in_spendable"] is True and r.json()["name"] == "새이름"
    # true -> false
    r = await client.patch(f"/api/v1/accounts/{aid}", json={"include_in_spendable": False})
    assert r.status_code == 200 and r.json()["include_in_spendable"] is False
    assert r.json()["note"] == "메모" and r.json()["opening_balance"] == 500000
    # false -> true
    r = await client.patch(f"/api/v1/accounts/{aid}", json={"include_in_spendable": True})
    assert r.json()["include_in_spendable"] is True
    got = (await client.get("/api/v1/accounts")).json()[0]
    assert got["include_in_spendable"] is True


async def test_card_account_cannot_be_spendable(client):
    r = await _acc(client, kind="card", include_in_spendable=True)
    assert r.status_code == 422
    assert (await client.get("/api/v1/accounts")).json() == []
    r = await _acc(client, kind="card")
    assert r.status_code == 201 and r.json()["include_in_spendable"] is False
    cid = r.json()["id"]
    r = await client.patch(f"/api/v1/accounts/{cid}", json={"include_in_spendable": True})
    assert r.status_code == 422
    got = (await client.get("/api/v1/accounts")).json()[0]
    assert got["include_in_spendable"] is False


async def test_card_account_rejects_true_even_with_other_fields(client):
    cid = (await _acc(client, kind="card")).json()["id"]
    r = await client.patch(f"/api/v1/accounts/{cid}", json={"name": "바뀜", "include_in_spendable": True})
    assert r.status_code == 422
    assert (await client.get("/api/v1/accounts")).json()[0]["name"] == "급여통장"
    # explicit false on a card is fine
    r = await client.patch(f"/api/v1/accounts/{cid}", json={"include_in_spendable": False})
    assert r.status_code == 200


async def test_changing_spendable_account_to_card_is_rejected(client):
    aid = (await _acc(client, include_in_spendable=True)).json()["id"]
    r = await client.patch(f"/api/v1/accounts/{aid}", json={"kind": "card"})
    assert r.status_code == 422
    got = (await client.get("/api/v1/accounts")).json()[0]
    assert got["kind"] == "checking" and got["include_in_spendable"] is True


async def test_non_spendable_account_can_become_card_and_back_off(client):
    aid = (await _acc(client)).json()["id"]
    r = await client.patch(f"/api/v1/accounts/{aid}", json={"kind": "card"})
    assert r.status_code == 200 and r.json()["kind"] == "card"
    # kind change and clearing the flag in the same request is allowed
    bid = (await _acc(client, name="b", include_in_spendable=True)).json()["id"]
    r = await client.patch(f"/api/v1/accounts/{bid}", json={"kind": "card", "include_in_spendable": False})
    assert r.status_code == 200 and r.json()["include_in_spendable"] is False


async def test_flag_change_keeps_balance_and_transactions(client):
    aid = (await _acc(client)).json()["id"]
    cats = await client.post("/api/v1/categories", json={"name": "식비", "kind": "expense"})
    tx = await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": 12000, "occurred_on": "2026-02-01",
        "account_id": aid, "category_id": cats.json()["id"],
    })
    assert tx.status_code in (200, 201), tx.text
    before_tx = (await client.get("/api/v1/transactions")).json()
    before_bal = (await client.get("/api/v1/accounts")).json()[0]["balance"]
    assert before_bal == 488000
    await client.patch(f"/api/v1/accounts/{aid}", json={"include_in_spendable": True})
    await client.patch(f"/api/v1/accounts/{aid}", json={"include_in_spendable": False})
    assert (await client.get("/api/v1/accounts")).json()[0]["balance"] == before_bal
    assert (await client.get("/api/v1/transactions")).json() == before_tx


async def test_export_includes_account_flag(client):
    await _acc(client, include_in_spendable=True)
    data = (await client.get("/api/v1/export")).json()
    assert data["accounts"][0]["include_in_spendable"] is True
    assert data["accounts"][0]["name"] == "급여통장" and data["accounts"][0]["balance"] == 500000


# ---- categories ----
async def test_category_default_and_roundtrip(client):
    r = await client.post("/api/v1/categories", json={"name": "월세", "kind": "expense"})
    assert r.status_code == 201 and r.json()["is_essential"] is False
    cid = r.json()["id"]
    assert (await client.get("/api/v1/categories")).json()[0]["is_essential"] is False
    r = await client.patch(f"/api/v1/categories/{cid}", json={"is_essential": True})
    assert r.json()["is_essential"] is True
    r = await client.patch(f"/api/v1/categories/{cid}", json={"name": "월세2"})
    assert r.json()["is_essential"] is True and r.json()["name"] == "월세2"
    r = await client.patch(f"/api/v1/categories/{cid}", json={"is_essential": False})
    assert r.json()["is_essential"] is False and r.json()["name"] == "월세2"
    assert (await client.get("/api/v1/categories")).json()[0]["is_essential"] is False


async def test_category_create_with_true(client):
    r = await client.post("/api/v1/categories", json={"name": "통신비", "kind": "expense", "is_essential": True})
    assert r.status_code == 201 and r.json()["is_essential"] is True
    assert r.json()["sort_order"] == 0 and r.json()["active"] is True


# ---- migration 0013 on a synthetic 0012-shaped DB ----
_MIG = Path(__file__).resolve().parents[1] / "migrations" / "versions" / "0013_spendable_flags.py"


def _load():
    spec = importlib.util.spec_from_file_location("mig0013", _MIG)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _run(engine, fn):
    with engine.begin() as conn:
        ctx = MigrationContext.configure(conn)
        with Operations.context(ctx):
            fn()


@pytest.fixture
def old_db():
    eng = sa.create_engine("sqlite://")
    with eng.begin() as c:
        c.execute(sa.text("CREATE TABLE accounts (id INTEGER PRIMARY KEY, name VARCHAR(100) NOT NULL, "
                          "kind VARCHAR(8) NOT NULL, active BOOLEAN NOT NULL DEFAULT 1)"))
        c.execute(sa.text("CREATE TABLE categories (id INTEGER PRIMARY KEY, name VARCHAR(100) NOT NULL, "
                          "active BOOLEAN NOT NULL DEFAULT 1)"))
        c.execute(sa.text("INSERT INTO accounts (id,name,kind,active) VALUES (1,'a','checking',1),(2,'c','card',0)"))
        c.execute(sa.text("INSERT INTO categories (id,name,active) VALUES (1,'식비',1),(2,'월세',0)"))
    yield eng
    eng.dispose()


def _rows(eng, sql):
    with eng.connect() as c:
        return [tuple(r) for r in c.execute(sa.text(sql))]


def test_migration_revision_chain():
    m = _load()
    assert m.revision == "0013" and m.down_revision == "0012"


def test_upgrade_keeps_rows_and_defaults_false(old_db):
    m = _load()
    _run(old_db, m.upgrade)
    assert _rows(old_db, "SELECT id,name,kind,active,include_in_spendable FROM accounts ORDER BY id") == [
        (1, "a", "checking", 1, 0), (2, "c", "card", 0, 0)]
    assert _rows(old_db, "SELECT id,name,active,is_essential FROM categories ORDER BY id") == [
        (1, "식비", 1, 0), (2, "월세", 0, 0)]
    # server default applies to rows inserted without the column
    with old_db.begin() as c:
        c.execute(sa.text("INSERT INTO accounts (id,name,kind,active) VALUES (3,'n','other',1)"))
        c.execute(sa.text("INSERT INTO categories (id,name,active) VALUES (3,'n',1)"))
    assert _rows(old_db, "SELECT include_in_spendable FROM accounts WHERE id=3") == [(0,)]
    assert _rows(old_db, "SELECT is_essential FROM categories WHERE id=3") == [(0,)]
    with pytest.raises(sa.exc.IntegrityError):
        with old_db.begin() as c:
            c.execute(sa.text("UPDATE accounts SET include_in_spendable=NULL WHERE id=1"))


@pytest.mark.parametrize("sql", [
    "UPDATE accounts SET include_in_spendable=1 WHERE id=1",
    "UPDATE categories SET is_essential=1 WHERE id=1",
])
def test_downgrade_refused_when_true_exists(old_db, sql):
    m = _load()
    _run(old_db, m.upgrade)
    with old_db.begin() as c:
        c.execute(sa.text(sql))
    with pytest.raises(RuntimeError):
        _run(old_db, m.downgrade)
    # nothing was dropped
    assert _rows(old_db, "SELECT COUNT(*) FROM accounts WHERE include_in_spendable=1 OR 1=1")
    assert _rows(old_db, "SELECT COUNT(*) FROM categories WHERE is_essential IN (0,1)")


def test_downgrade_and_reupgrade_when_all_false(old_db):
    m = _load()
    _run(old_db, m.upgrade)
    _run(old_db, m.downgrade)
    cols = {r[1] for r in _rows(old_db, "PRAGMA table_info(accounts)")}
    assert "include_in_spendable" not in cols and {"id", "name", "kind", "active"} <= cols
    cols = {r[1] for r in _rows(old_db, "PRAGMA table_info(categories)")}
    assert "is_essential" not in cols
    assert _rows(old_db, "SELECT id,name FROM accounts ORDER BY id") == [(1, "a"), (2, "c")]
    _run(old_db, m.upgrade)
    assert _rows(old_db, "SELECT include_in_spendable FROM accounts ORDER BY id") == [(0,), (0,)]
