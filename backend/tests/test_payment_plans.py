"""M4: 고정지출·구독 회차별 납부 예정 (모든 값은 합성 예시, 시계는 2027-03-01 고정)."""
import importlib.util
import pathlib
from datetime import date

import pytest
from httpx import AsyncClient

pytestmark = pytest.mark.asyncio

BASE = "/api/v1"
PP = f"{BASE}/subscriptions/payment-plans"
TODAY = date(2027, 3, 1)


@pytest.fixture(autouse=True)
def fixed_clock(monkeypatch):
    from app.services import subscription_service
    monkeypatch.setattr(subscription_service, "_today", lambda: TODAY)


async def _acc(client, name="KB", kind="checking", opening=1_000_000):
    r = await client.post(f"{BASE}/accounts", json={
        "name": name, "kind": kind, "opening_balance": opening, "opening_date": "2026-12-01"})
    assert r.status_code == 201
    return r.json()["id"]


async def _tx(client, account_id, amount=700_000, on="2027-02-28", kind="expense", **extra):
    body = {"kind": kind, "amount": amount, "occurred_on": on, "account_id": account_id, "merchant": "월세집주인"}
    body.update(extra)
    r = await client.post(f"{BASE}/transactions", json=body)
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _plan(client, **over):
    body = {"name": "월세", "expected_amount": 700_000, "due_date": "2027-02-28"}
    body.update(over)
    return await client.post(PP, json=body)


async def _items(client):
    r = await client.get(PP)
    assert r.status_code == 200
    return r.json()


async def _snapshot(client):
    out = []
    for p in ("accounts", "transactions?limit=500", "budget-periods", "obligations", "dashboard", "purchase-goals",
              "cards", "card-statements"):
        r = await client.get(f"{BASE}/{p}")
        assert r.status_code == 200, p
        out.append(r.json())
    return out


async def test_states_use_fixed_as_of_without_date_shift(client: AsyncClient):
    for name, due in (("월세", "2027-02-28"), ("관리비", "2027-03-01"), ("보험", "2027-03-02"), ("미정항목", None)):
        assert (await _plan(client, name=name, due_date=due)).status_code == 201
    data = await _items(client)
    assert data["as_of"] == "2027-03-01"
    got = {i["name"]: (i["state"], i["due_date"]) for i in data["items"]}
    assert got == {
        "월세": ("overdue", "2027-02-28"),      # 일요일이어도 이동하지 않음
        "관리비": ("today", "2027-03-01"),
        "보험": ("upcoming", "2027-03-02"),
        "미정항목": ("undated", None),
    }


async def test_next_cycle_is_manual_and_keeps_previous(client: AsyncClient):
    acc = await _acc(client)
    sub = (await client.post(f"{BASE}/subscriptions", json={
        "name": "넷플릭스", "expected_amount": 17_000, "next_due": "2027-02-28"})).json()
    p1 = (await _plan(client, name="넷플릭스", expected_amount=17_000, due_date="2027-02-28",
                      subscription_id=sub["id"])).json()
    tx = await _tx(client, acc, 17_000)
    assert (await client.post(f"{PP}/{p1['id']}/link", json={"transaction_id": tx})).status_code == 200
    # 자동 생성 없음
    assert len((await _items(client))["items"]) == 1
    # 같은 구독·같은 날짜 중복 거절, 다음 회차는 직접 등록
    assert (await _plan(client, name="넷플릭스", expected_amount=17_000, due_date="2027-02-28",
                        subscription_id=sub["id"])).status_code == 409
    assert (await _plan(client, name="넷플릭스", expected_amount=17_000, due_date="2027-03-28",
                        subscription_id=sub["id"])).status_code == 201
    items = {i["due_date"]: i for i in (await _items(client))["items"]}
    assert items["2027-02-28"]["transaction_id"] == tx and items["2027-03-28"]["transaction_id"] is None
    # 구독 자체는 변하지 않음
    subs = (await client.get(f"{BASE}/subscriptions")).json()
    assert subs[0]["next_due"] == "2027-02-28" and subs[0]["linked_transaction_id"] is None
    # 잘못된 구독/금액
    assert (await _plan(client, subscription_id=9999)).status_code == 404
    assert (await _plan(client, expected_amount=0)).status_code == 422
    assert (await _plan(client, name="  ")).status_code == 422


async def test_link_cash_and_card_unlink_idempotent_and_no_ledger_effect(client: AsyncClient):
    cash = await _acc(client)
    card = await _acc(client, "삼성카드 채무", "card", 0)
    p1 = (await _plan(client)).json()
    p2 = (await _plan(client, name="카드구독", expected_amount=17_000, due_date="2027-03-05")).json()
    t_cash = await _tx(client, cash)
    t_card = await _tx(client, card, 17_000, "2027-03-05")
    before = await _snapshot(client)

    r = await client.post(f"{PP}/{p1['id']}/link", json={"transaction_id": t_cash})
    assert r.status_code == 200 and r.json()["transaction_id"] == t_cash and r.json()["state"] == "linked"
    assert (await client.post(f"{PP}/{p1['id']}/link", json={"transaction_id": t_cash})).status_code == 200  # 재요청
    assert (await client.post(f"{PP}/{p2['id']}/link", json={"transaction_id": t_card})).status_code == 200
    mid = await _snapshot(client)
    assert mid == before                                    # 연결은 소비·채무·원장·예산·의무 불변

    # 다른 거래로 바꾸려면 먼저 해제
    other = await _tx(client, cash, 700_000, "2027-02-27")
    assert (await client.post(f"{PP}/{p1['id']}/link", json={"transaction_id": other})).status_code == 409
    r = await client.delete(f"{PP}/{p1['id']}/link")
    assert r.status_code == 200 and r.json()["transaction_id"] is None and r.json()["state"] == "overdue"
    after_ids = {t["id"] for t in (await client.get(f"{BASE}/transactions")).json()}
    assert {t_cash, t_card, other} <= after_ids            # 거래는 그대로
    assert (await client.delete(f"{PP}/{p1['id']}/link")).status_code == 200   # 해제 재요청도 안전


async def test_wrong_kinds_and_duplicates_rejected(client: AsyncClient):
    cash = await _acc(client)
    card = await _acc(client, "카드 채무", "card", 0)
    p1 = (await _plan(client)).json()
    p2 = (await _plan(client, name="관리비", expected_amount=100_000, due_date="2027-03-10")).json()
    inc = await _tx(client, cash, 700_000, kind="income")
    pay_to = await _acc(client, "저축", "savings", 0)
    trf = (await client.post(f"{BASE}/transfers", json={
        "amount": 700_000, "occurred_on": "2027-02-28", "from_account_id": cash, "to_account_id": pay_to})).json()["id"]
    cp = (await client.post(f"{BASE}/transactions", json={
        "kind": "card_payment", "amount": 700_000, "occurred_on": "2027-02-28",
        "from_account_id": cash, "card_account_id": card})).json()["id"]
    exp = await _tx(client, cash)
    part = (await client.post(f"{BASE}/transactions/{exp}/reverse", json={
        "occurred_on": "2027-03-01", "amount": 100_000})).json()["id"]    # 환불 행
    full = await _tx(client, cash, 50_000, "2027-02-20")
    assert (await client.post(f"{BASE}/transactions/{full}/reverse", json={"occurred_on": "2027-02-21"})).status_code == 201
    for bad in (inc, trf, cp, part, full):
        r = await client.post(f"{PP}/{p1['id']}/link", json={"transaction_id": bad, "confirm_mismatch": True})
        assert r.status_code in (409, 422), (bad, r.text)
    assert (await client.post(f"{PP}/{p1['id']}/link", json={"transaction_id": 99999})).status_code == 404
    assert (await client.post(f"{PP}/99999/link", json={"transaction_id": exp})).status_code == 404
    assert (await _items(client))["items"][0]["transaction_id"] is None

    t = await _tx(client, cash, 100_000, "2027-03-10")
    assert (await client.post(f"{PP}/{p2['id']}/link", json={"transaction_id": t})).status_code == 200
    p3 = (await _plan(client, name="다른 항목", expected_amount=100_000, due_date="2027-03-10")).json()
    assert (await client.post(f"{PP}/{p3['id']}/link", json={"transaction_id": t})).status_code == 409  # 중복 사용


async def test_mismatch_requires_confirmation(client: AsyncClient):
    cash = await _acc(client)
    p = (await _plan(client)).json()
    t = await _tx(client, cash, 690_000, "2027-03-02")
    r = await client.post(f"{PP}/{p['id']}/link", json={"transaction_id": t})
    assert r.status_code == 409
    d = r.json()["detail"]
    assert d["code"] == "mismatch" and d["expected_amount"] == 700_000 and d["transaction_amount"] == 690_000
    assert d["due_date"] == "2027-02-28" and d["occurred_on"] == "2027-03-02"
    assert (await _items(client))["items"][0]["transaction_id"] is None
    r = await client.post(f"{PP}/{p['id']}/link", json={"transaction_id": t, "confirm_mismatch": True})
    assert r.status_code == 200 and r.json()["transaction_id"] == t
    # 날짜 미정 항목은 날짜 불일치로 보지 않음(금액만)
    p2 = (await _plan(client, name="미정", due_date=None, expected_amount=5_000)).json()
    t2 = await _tx(client, cash, 5_000, "2027-03-03")
    assert (await client.post(f"{PP}/{p2['id']}/link", json={"transaction_id": t2})).status_code == 200


async def test_legacy_subscription_link_preserved_and_both_paths_block_reuse(client: AsyncClient):
    cash = await _acc(client)
    sub = (await client.post(f"{BASE}/subscriptions", json={
        "name": "유튜브", "expected_amount": 14_900, "next_due": "2027-03-13"})).json()
    old_tx = await _tx(client, cash, 14_900, "2027-03-13")
    r = await client.post(f"{BASE}/subscriptions/{sub['id']}/link", params={"transaction_id": old_tx})
    assert r.status_code == 200 and r.json()["linked_transaction_id"] == old_tx
    assert (await client.post(f"{BASE}/subscriptions/{sub['id']}/link", params={"transaction_id": old_tx})).status_code == 200
    # 기존 링크로 쓰인 거래는 예정에 못 쓴다
    p = (await _plan(client, name="유튜브", expected_amount=14_900, due_date="2027-03-13")).json()
    assert (await client.post(f"{PP}/{p['id']}/link", json={"transaction_id": old_tx})).status_code == 409
    # 예정에 쓴 거래는 기존 링크·PATCH 경로로 못 쓴다
    new_tx = await _tx(client, cash, 14_900, "2027-04-13")
    p2 = (await _plan(client, name="유튜브", expected_amount=14_900, due_date="2027-04-13",
                      subscription_id=sub["id"])).json()
    assert (await client.post(f"{PP}/{p2['id']}/link", json={"transaction_id": new_tx})).status_code == 200
    sub2 = (await client.post(f"{BASE}/subscriptions", json={"name": "다른구독", "expected_amount": 1})).json()
    assert (await client.post(f"{BASE}/subscriptions/{sub2['id']}/link", params={"transaction_id": new_tx})).status_code == 409
    assert (await client.patch(f"{BASE}/subscriptions/{sub2['id']}", json={"linked_transaction_id": new_tx})).status_code == 409
    subs = {s["id"]: s for s in (await client.get(f"{BASE}/subscriptions")).json()}
    assert subs[sub["id"]]["linked_transaction_id"] == old_tx and subs[sub2["id"]]["linked_transaction_id"] is None
    # 해제 후에는 기존 경로에서도 쓸 수 있다
    assert (await client.delete(f"{PP}/{p2['id']}/link")).status_code == 200
    assert (await client.post(f"{BASE}/subscriptions/{sub2['id']}/link", params={"transaction_id": new_tx})).status_code == 200


async def test_refund_keeps_link_and_flags_check(client: AsyncClient):
    cash = await _acc(client)
    p = (await _plan(client)).json()
    t = await _tx(client, cash)
    assert (await client.post(f"{PP}/{p['id']}/link", json={"transaction_id": t})).status_code == 200
    assert (await _items(client))["items"][0]["refund_check_needed"] is False
    r = await client.post(f"{BASE}/transactions/{t}/reverse", json={"occurred_on": "2027-03-01", "amount": 100_000})
    assert r.status_code == 201
    it = (await _items(client))["items"][0]
    assert it["transaction_id"] == t and it["refund_check_needed"] is True and it["state"] == "refund_check"
    assert it["transaction_refunded_amount"] == 100_000
    r = await client.post(f"{BASE}/transactions/{t}/reverse", json={
        "occurred_on": "2027-03-01", "expected_remaining": 600_000})
    assert r.status_code == 201
    it = (await _items(client))["items"][0]
    assert it["transaction_id"] == t and it["state"] == "refund_check" and it["transaction_refunded_amount"] == 700_000


async def test_linked_transaction_delete_protected_until_unlinked(client: AsyncClient):
    cash = await _acc(client)
    p = (await _plan(client)).json()
    t = await _tx(client, cash)
    assert (await client.post(f"{PP}/{p['id']}/link", json={"transaction_id": t})).status_code == 200
    r = await client.delete(f"{BASE}/transactions/{t}")
    assert r.status_code == 409 and "연결" in r.json()["detail"]
    assert t in {x["id"] for x in (await client.get(f"{BASE}/transactions")).json()}
    assert (await client.delete(f"{PP}/{p['id']}/link")).status_code == 200
    assert (await client.delete(f"{BASE}/transactions/{t}")).status_code == 204


async def test_edit_and_delete_plan(client: AsyncClient):
    cash = await _acc(client)
    p = (await _plan(client, due_date=None)).json()
    r = await client.patch(f"{PP}/{p['id']}", json={"due_date": "2027-03-31", "expected_amount": 710_000})
    assert r.status_code == 200 and r.json()["due_date"] == "2027-03-31" and r.json()["state"] == "upcoming"
    r = await client.patch(f"{PP}/{p['id']}", json={"due_date": None})
    assert r.json()["due_date"] is None and r.json()["state"] == "undated"
    t = await _tx(client, cash, 710_000, "2027-03-31")
    assert (await client.post(f"{PP}/{p['id']}/link", json={"transaction_id": t})).status_code == 200
    assert (await client.delete(f"{PP}/{p['id']}")).status_code == 409    # 연결 중이면 삭제 불가
    await client.delete(f"{PP}/{p['id']}/link")
    assert (await client.delete(f"{PP}/{p['id']}")).status_code == 204
    assert (await _items(client))["items"] == []


def _load_0011():
    path = pathlib.Path(__file__).resolve().parents[1] / "migrations/versions/0011_payment_plans.py"
    spec = importlib.util.spec_from_file_location("m0011", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


async def test_migration_0011_upgrade_preserves_rows_and_downgrade_guard():
    from sqlalchemy import create_engine, text
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    mod = _load_0011()
    assert (mod.revision, mod.down_revision) == ("0011", "0010")
    eng = create_engine("sqlite://")
    with eng.begin() as c:
        c.execute(text("CREATE TABLE transactions (id INTEGER PRIMARY KEY)"))
        c.execute(text("CREATE TABLE subscriptions (id INTEGER PRIMARY KEY, name VARCHAR(200), expected_amount BIGINT, "
                       "next_due DATE, linked_transaction_id INTEGER REFERENCES transactions(id))"))
        c.execute(text("INSERT INTO transactions VALUES (1)"))
        c.execute(text("INSERT INTO subscriptions VALUES (1, '합성구독', 9900, '2027-03-05', 1)"))
        with Operations.context(MigrationContext.configure(c)):
            mod.upgrade()
        # 기존 행은 그대로, 새 테이블은 비어 있음(추정 변환 없음)
        assert c.execute(text("SELECT id, name, expected_amount, next_due, linked_transaction_id FROM subscriptions")).one() \
            == (1, "합성구독", 9900, "2027-03-05", 1)
        assert c.execute(text("SELECT COUNT(*) FROM payment_plans")).scalar() == 0
        cols = {r[1] for r in c.execute(text("PRAGMA table_info(payment_plans)"))}
        assert {"id", "name", "expected_amount", "due_date", "subscription_id", "transaction_id", "created_at"} <= cols
        c.execute(text("INSERT INTO payment_plans (name, expected_amount, due_date, subscription_id, transaction_id, created_at) "
                       "VALUES ('월세', 700000, '2027-02-28', 1, 1, '2027-03-01')"))
    # 새 행이 있으면 거절하고 데이터는 그대로
    with pytest.raises(Exception, match="새로 등록한 납부 예정"):
        with eng.begin() as c, Operations.context(MigrationContext.configure(c)):
            mod.downgrade()
    with eng.begin() as c:
        assert c.execute(text("SELECT COUNT(*) FROM payment_plans")).scalar() == 1
        # 같은 거래를 두 예정에 연결할 수 없다 (DB 고유 제약)
        with pytest.raises(Exception):
            c.execute(text("INSERT INTO payment_plans (name, expected_amount, transaction_id, created_at) "
                           "VALUES ('중복', 1, 1, '2027-03-01')"))
    with eng.begin() as c:
        c.execute(text("DELETE FROM payment_plans"))
        with Operations.context(MigrationContext.configure(c)):
            mod.downgrade()
        names = {r[0] for r in c.execute(text("SELECT name FROM sqlite_master WHERE type='table'"))}
        assert "payment_plans" not in names
        assert c.execute(text("SELECT COUNT(*) FROM subscriptions")).scalar() == 1
