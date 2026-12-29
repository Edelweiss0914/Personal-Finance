"""
T06: 용돈 200,000원 중 70,000원 소비 후 주기 마감
     → carry_out = 130,000
     → 다음 주기 carry_in = 130,000, total_budget = 330,000 (200k + 130k)

T07: 주기 마감 재실행 → 이월 중복 없음 (carry_out still 130,000)
"""
import pytest
from datetime import date
from httpx import AsyncClient

pytestmark = pytest.mark.asyncio

BASE = "/api/v1"


async def _make_period(client: AsyncClient, cat_id: int, allocated: int, carry_in: int = 0) -> dict:
    r = await client.post(f"{BASE}/budget-periods", json={
        "start_date": "2026-12-10",
        "end_date": "2027-01-09",
        "allocations": [{
            "category_id": cat_id,
            "allocated": allocated,
            "carry_in": carry_in,
            "protection_policy": "carryover",
        }]
    })
    assert r.status_code == 201, r.text
    return r.json()


async def _record_usage(client: AsyncClient, period_id: int, alloc_id: int, tx_id: int, amount: int):
    r = await client.post(
        f"{BASE}/budget-periods/{period_id}/usage",
        params={"allocation_id": alloc_id, "transaction_id": tx_id, "amount": amount}
    )
    assert r.status_code == 201, r.text


async def _close(client: AsyncClient, period_id: int) -> dict:
    r = await client.post(f"{BASE}/budget-periods/{period_id}/close")
    assert r.status_code == 200, r.text
    return r.json()


# ── T06 ──────────────────────────────────────────────────────────────────────

async def test_T06_carryover(client: AsyncClient, db_session):
    from app.models.category import Category

    # Seed a category directly
    cat = Category(name="용돈", kind="expense")
    db_session.add(cat)
    await db_session.commit()
    await db_session.refresh(cat)
    cat_id = cat.id  # capture before any expire_all may invalidate the object

    # Also need an account + transaction for usage recording
    acc_r = await client.post(f"{BASE}/accounts", json={
        "name": "토스", "kind": "checking",
        "opening_balance": 200_000, "opening_date": "2026-12-01"
    })
    acc_id = acc_r.json()["id"]

    # Period 1
    p1 = await _make_period(client, cat_id, allocated=200_000)
    p1_id = p1["id"]
    alloc1_id = p1["allocations"][0]["id"]

    # Spend 70,000
    tx_r = await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 70_000,
        "occurred_on": "2026-12-15", "account_id": acc_id,
        "category_id": cat_id,  # usage 검증: 배정 분류와 일치해야 함
    })
    tx_id = tx_r.json()["id"]
    await _record_usage(client, p1_id, alloc1_id, tx_id, 70_000)

    # Close period
    closed = await _close(client, p1_id)

    alloc1 = closed["allocations"][0]
    carry_out_movements = [m for m in alloc1["movements"] if m["kind"] == "carry_out"]
    assert len(carry_out_movements) == 1
    assert carry_out_movements[0]["amount"] == 130_000, "carry_out = 130,000"

    # Period 2: seed with carry_in = 130,000
    p2 = await _make_period(client, cat_id, allocated=200_000, carry_in=130_000)
    alloc2 = p2["allocations"][0]

    assert alloc2["carry_in"] == 130_000
    assert alloc2["total_budget"] == 330_000, "200k + 130k = 330k"
    assert alloc2["recognized_expense"] == 0


# ── T07 ──────────────────────────────────────────────────────────────────────

async def test_T07_idempotent_close(client: AsyncClient, db_session):
    from app.models.category import Category

    cat = Category(name="생필품", kind="expense")
    db_session.add(cat)
    await db_session.commit()
    await db_session.refresh(cat)
    cat_id = cat.id  # capture before any expire_all may invalidate the object

    acc_r = await client.post(f"{BASE}/accounts", json={
        "name": "토스2", "kind": "checking",
        "opening_balance": 50_000, "opening_date": "2026-12-01"
    })
    acc_id = acc_r.json()["id"]

    p = await _make_period(client, cat_id, allocated=50_000)
    p_id = p["id"]
    alloc_id = p["allocations"][0]["id"]

    # Spend 20,000
    tx_r = await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 20_000,
        "occurred_on": "2026-12-15", "account_id": acc_id,
        "category_id": cat_id,  # usage 검증: 배정 분류와 일치해야 함
    })
    tx_id = tx_r.json()["id"]
    await _record_usage(client, p_id, alloc_id, tx_id, 20_000)

    # Close once
    c1 = await _close(client, p_id)
    carry_out_1 = sum(m["amount"] for m in c1["allocations"][0]["movements"] if m["kind"] == "carry_out")

    # Close again (idempotent)
    c2 = await _close(client, p_id)
    carry_out_2 = sum(m["amount"] for m in c2["allocations"][0]["movements"] if m["kind"] == "carry_out")

    assert carry_out_1 == carry_out_2 == 30_000, "이월 중복 없음"


# ── A: usage 경로 검증 (PLAN A-2) ────────────────────────────────────────────

async def _setup_usage(client: AsyncClient, db_session, cat_name: str = "식비"):
    from app.models.category import Category
    cat = Category(name=cat_name, kind="expense")
    db_session.add(cat)
    await db_session.commit()
    await db_session.refresh(cat)
    cat_id = cat.id
    cash = (await client.post(f"{BASE}/accounts", json={
        "name": "현금", "kind": "checking", "opening_balance": 100_000, "opening_date": "2026-12-01"})).json()["id"]
    card = (await client.post(f"{BASE}/accounts", json={
        "name": "카드", "kind": "card", "opening_balance": 0, "opening_date": "2026-12-01"})).json()["id"]
    return cat_id, cash, card


async def _post_usage(client, period_id, alloc_id, tx_id, amount):
    return await client.post(
        f"{BASE}/budget-periods/{period_id}/usage",
        params={"allocation_id": alloc_id, "transaction_id": tx_id, "amount": amount},
    )


async def test_A_usage_rejects_card_payment(client: AsyncClient, db_session):
    cat_id, cash, card = await _setup_usage(client, db_session)
    p = await _make_period(client, cat_id, 30_000)
    pay = (await client.post(f"{BASE}/transactions", json={
        "kind": "card_payment", "amount": 5_000, "occurred_on": "2026-12-13",
        "from_account_id": cash, "card_account_id": card})).json()["id"]
    r = await _post_usage(client, p["id"], p["allocations"][0]["id"], pay, 5_000)
    assert r.status_code == 409, r.text
    assert r.json()["detail"]
    got = (await client.get(f"{BASE}/budget-periods/{p['id']}")).json()
    assert got["allocations"][0]["recognized_expense"] == 0


async def test_A_usage_rejects_mismatch(client: AsyncClient, db_session):
    cat_id, cash, card = await _setup_usage(client, db_session)
    p = await _make_period(client, cat_id, 30_000)
    aid = p["allocations"][0]["id"]
    # 분류 일치 지출
    tx = (await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 3_000, "occurred_on": "2027-01-20",  # 기간 밖: 자동 연결 없음
        "account_id": cash, "category_id": cat_id})).json()["id"]
    r = await _post_usage(client, p["id"], aid, tx, 3_000)
    assert r.status_code == 409, "기간 불일치"
    tx2 = (await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 3_000, "occurred_on": "2026-12-15", "account_id": cash})).json()["id"]
    r = await _post_usage(client, p["id"], aid, tx2, 3_000)
    assert r.status_code == 409, "분류 불일치(분류 없음)"
    tx3 = (await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 3_000, "occurred_on": "2026-12-15",
        "account_id": cash, "category_id": cat_id})).json()["id"]
    r = await _post_usage(client, p["id"], aid, tx3, 2_999)
    assert r.status_code == 409, "금액 불일치"
    r = await _post_usage(client, p["id"] + 999, aid, tx3, 3_000)
    assert r.status_code in (404, 409), "기간-배정 불일치"
    r = await _post_usage(client, p["id"], aid, 99999, 3_000)
    assert r.status_code == 404, "원거래 없음"


async def test_A_usage_idempotent_retry_vs_conflict(client: AsyncClient, db_session):
    cat_id, cash, _ = await _setup_usage(client, db_session)
    p = await _make_period(client, cat_id, 30_000)
    aid = p["allocations"][0]["id"]
    tx = (await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 3_000, "occurred_on": "2026-12-15",
        "account_id": cash, "category_id": cat_id})).json()["id"]
    # 자동 연결로 이미 usage 1건. 같은 요청 재전송은 중복 없이 성공
    for _ in range(2):
        r = await _post_usage(client, p["id"], aid, tx, 3_000)
        assert r.status_code == 201, r.text
    got = (await client.get(f"{BASE}/budget-periods/{p['id']}")).json()
    usage = [m for m in got["allocations"][0]["movements"] if m["kind"] == "usage"]
    assert len(usage) == 1
    assert got["allocations"][0]["recognized_expense"] == 3_000


# ── A 후속 1: 기간·배정 미존재 / 중복 배정 (합성, 메모리 SQLite) ───────────────────

async def test_A1_missing_period_and_allocation_return_404(client: AsyncClient, db_session):
    cat_id, cash, _ = await _setup_usage(client, db_session)
    assert (await client.get(f"{BASE}/budget-periods/9999")).status_code == 404
    assert (await client.post(f"{BASE}/budget-periods/9999/close")).status_code == 404
    r = await client.post(f"{BASE}/budget-periods/9999/allocations",
                          json={"category_id": cat_id, "allocated": 1_000})
    assert r.status_code == 404
    r = await client.patch(f"{BASE}/budget-periods/allocations/9999", json={"allocated": 5_000})
    assert r.status_code == 404
    assert (await client.get(f"{BASE}/budget-periods")).json() == []


async def test_A1_duplicate_allocation_returns_409_without_change(client: AsyncClient, db_session):
    cat_id, cash, _ = await _setup_usage(client, db_session)
    p = await _make_period(client, cat_id, 30_000)
    r = await client.post(f"{BASE}/budget-periods/{p['id']}/allocations",
                          json={"category_id": cat_id, "allocated": 1_000})
    assert r.status_code == 409, r.text
    got = (await client.get(f"{BASE}/budget-periods/{p['id']}")).json()
    assert len(got["allocations"]) == 1 and got["allocations"][0]["allocated"] == 30_000
    # 같은 요청 본문 안의 중복 분류도 기간을 만들지 않고 거부
    r = await client.post(f"{BASE}/budget-periods", json={
        "start_date": "2028-01-01", "end_date": "2028-01-31",
        "allocations": [{"category_id": cat_id, "allocated": 1}, {"category_id": cat_id, "allocated": 2}]})
    assert r.status_code == 409, r.text
    assert len((await client.get(f"{BASE}/budget-periods")).json()) == 1


async def test_A1_delete_missing_allocation_returns_404_without_write(client: AsyncClient, db_session):
    cat_id, cash, _ = await _setup_usage(client, db_session)
    p = await _make_period(client, cat_id, 30_000)
    r = await client.delete(f"{BASE}/budget-periods/allocations/9999")
    assert r.status_code == 404, r.text
    got = (await client.get(f"{BASE}/budget-periods/{p['id']}")).json()
    assert len(got["allocations"]) == 1 and got["allocations"][0]["allocated"] == 30_000
    # 실제 배정 삭제는 기존대로 204, 같은 배정 재삭제는 404
    aid = got["allocations"][0]["id"]
    assert (await client.delete(f"{BASE}/budget-periods/allocations/{aid}")).status_code == 204
    assert (await client.delete(f"{BASE}/budget-periods/allocations/{aid}")).status_code == 404


async def test_A1_missing_period_and_real_conflict_are_distinguishable(client: AsyncClient, db_session):
    cat_id, cash, _ = await _setup_usage(client, db_session)
    p = await _make_period(client, cat_id, 30_000)
    body = {"category_id": cat_id, "allocated": 1_000}
    missing = await client.post(f"{BASE}/budget-periods/9999/allocations", json=body)
    conflict = await client.post(f"{BASE}/budget-periods/{p['id']}/allocations", json=body)
    assert missing.status_code == 404 and conflict.status_code == 409
    assert missing.json()["detail"] != conflict.json()["detail"]
    assert "기간" in missing.json()["detail"] and "배정" in conflict.json()["detail"]


# ── M1-4: 연결 환불의 음수 사용 (날짜 고정 2026-12-16, 합성 예시) ─────────────────

@pytest.fixture
def frozen_today(monkeypatch):
    from app.services import budget_service, dashboard_service

    class FakeDate(date):
        @classmethod
        def today(cls):
            return date(2026, 12, 16)

    monkeypatch.setattr(budget_service, "_today", FakeDate.today)
    monkeypatch.setattr(dashboard_service, "korea_today", FakeDate.today)


async def test_M14_negative_usage_raises_remaining_carries_over_and_leaves_closed_period(client: AsyncClient, db_session, frozen_today):
    cat_id, cash, _ = await _setup_usage(client, db_session)

    async def make(start, end, carryover=False):
        r = await client.post(f"{BASE}/budget-periods", json={
            "start_date": start, "end_date": end,
            "allocations": [{"category_id": cat_id, "allocated": 100_000,
                             "protection_policy": "carryover" if carryover else "spendable"}]})
        assert r.status_code == 201, r.text
        return r.json()

    p1 = await make("2026-11-10", "2026-12-09", carryover=True)   # 날짜상 이미 종료
    p2 = await make("2026-12-10", "2027-01-09", carryover=True)   # 진행 중
    orig = (await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 30_000, "occurred_on": "2026-11-20",
        "account_id": cash, "category_id": cat_id})).json()["id"]
    p1_before = (await client.get(f"{BASE}/budget-periods/{p1['id']}")).json()

    r = await client.post(f"{BASE}/transactions/{orig}/reverse", json={
        "occurred_on": "2026-12-12", "amount": 10_000, "expected_remaining": 30_000})
    assert r.status_code == 201, r.text
    refund_id = r.json()["id"]

    got2 = (await client.get(f"{BASE}/budget-periods/{p2['id']}")).json()["allocations"][0]
    usage = [(m["transaction_id"], m["amount"]) for m in got2["movements"] if m["kind"] == "usage"]
    assert usage == [(refund_id, -10_000)]
    # 음수 사용은 0으로 잘리지 않고 남은 예산을 늘린다
    assert got2["recognized_expense"] == -10_000
    assert got2["remaining"] == 110_000 and got2["overrun"] == 0
    # 이미 종료된 원기간은 사용·이월 모두 불변
    assert (await client.get(f"{BASE}/budget-periods/{p1['id']}")).json() == p1_before

    # 환불 행·원거래는 수동 사용 등록 경로로 건드릴 수 없다
    assert (await _post_usage(client, p2["id"], got2["id"], refund_id, 10_000)).status_code == 409
    assert (await _post_usage(client, p2["id"], got2["id"], refund_id, -10_000)).status_code == 409
    assert (await client.get(f"{BASE}/budget-periods/{p2['id']}")).json()["allocations"][0]["recognized_expense"] == -10_000

    # 이 기간의 정상 마감은 기존 이월 규칙 그대로 (남은 예산 110,000 → carry_out)
    closed = (await client.post(f"{BASE}/budget-periods/{p2['id']}/close")).json()
    outs = [m["amount"] for m in closed["allocations"][0]["movements"] if m["kind"] == "carry_out"]
    assert outs == [110_000]
    assert (await client.get(f"{BASE}/budget-periods/{p1['id']}")).json() == p1_before


# ── M3-1: 급여 예산 마감·이월 연결 (고정 시계, 모두 합성 예시) ─────────────────────
# 2026-12-10~2027-01-09 예산에 용돈 200,000원(이월) 배정, 12/31 50,000원·1/9 20,000원 지출.

import asyncio
from sqlalchemy import select, func


@pytest.fixture
def clock(monkeypatch):
    """budget/dashboard 서비스의 오늘 날짜를 테스트가 정한다."""
    from app.services import budget_service, dashboard_service
    state = {"today": date(2026, 12, 10)}

    class FakeDate(date):
        @classmethod
        def today(cls):
            return state["today"]

    monkeypatch.setattr(budget_service, "_today", FakeDate.today)
    monkeypatch.setattr(dashboard_service, "korea_today", FakeDate.today)

    def set_today(d: date):
        state["today"] = d
    return set_today


async def _m3_setup(client, db_session, clock, start="2026-12-10", end="2027-01-09", spend=True):
    from app.models.category import Category
    clock(date.fromisoformat(start))
    ids = {}
    for name in ("용돈", "식비", "적금", "교통"):
        c = Category(name=name, kind="expense")
        db_session.add(c)
        await db_session.commit()
        await db_session.refresh(c)
        ids[name] = c.id
    acc = (await client.post(f"{BASE}/accounts", json={
        "name": "급여통장", "kind": "checking", "opening_balance": 1_000_000, "opening_date": "2026-01-01"})).json()["id"]
    r = await client.post(f"{BASE}/budget-periods", json={
        "start_date": start, "end_date": end, "allocations": [
            {"category_id": ids["용돈"], "allocated": 200_000, "protection_policy": "carryover"},
            {"category_id": ids["식비"], "allocated": 100_000, "protection_policy": "spendable"},
            {"category_id": ids["적금"], "allocated": 50_000, "protection_policy": "protected"},
            {"category_id": ids["교통"], "allocated": 10_000, "protection_policy": "carryover"},
        ]})
    assert r.status_code == 201, r.text
    source = r.json()
    if spend:
        for on, amt, cat in (("2026-12-31", 50_000, "용돈"), ("2027-01-09", 20_000, "용돈"),
                             ("2026-12-20", 30_000, "식비"), ("2026-12-25", 15_000, "교통")):
            tr = await client.post(f"{BASE}/transactions", json={
                "kind": "expense", "amount": amt, "occurred_on": on, "account_id": acc, "category_id": ids[cat]})
            assert tr.status_code == 201, tr.text
    return ids, acc, source


def _rollover_body(ids, start="2027-01-10", end="2027-02-09", drop=(), policy_override=None, extra=None):
    allocs = [
        {"category_id": ids["용돈"], "allocated": 200_000, "protection_policy": "carryover"},
        {"category_id": ids["식비"], "allocated": 100_000, "protection_policy": "spendable"},
        {"category_id": ids["적금"], "allocated": 50_000, "protection_policy": "protected"},
        {"category_id": ids["교통"], "allocated": 10_000, "protection_policy": "carryover"},
    ]
    allocs = [a for a in allocs if a["category_id"] not in [ids[d] for d in drop]]
    for a in allocs:
        if policy_override and a["category_id"] in policy_override:
            a["protection_policy"] = policy_override[a["category_id"]]
    return {"start_date": start, "end_date": end, "allocations": allocs + (extra or [])}


async def _ledger_snapshot(client, db_session):
    from app.models.transaction import Transaction, LedgerEntry
    accounts = {a["id"]: a["balance"] for a in (await client.get(f"{BASE}/accounts")).json()}
    tx_count = (await db_session.execute(select(func.count()).select_from(Transaction))).scalar()
    entries = (await db_session.execute(select(func.count(), func.coalesce(func.sum(LedgerEntry.signed_amount), 0)).select_from(LedgerEntry))).one()
    return accounts, tx_count, tuple(entries)


async def _budget_snapshot(client):
    return (await client.get(f"{BASE}/budget-periods")).json()


async def _rollover(client, source_id, body):
    return await client.post(f"{BASE}/budget-periods/{source_id}/rollover", json=body)


def _alloc(period, category_id):
    return next(a for a in period["allocations"] if a["category_id"] == category_id)


# 묶음 1: 확정 가능일·이월 대상·새 배정/받은 이월 분리·원장 불변

async def test_M3_confirm_carries_only_positive_carryover_balance(client: AsyncClient, db_session, clock):
    ids, acc, source = await _m3_setup(client, db_session, clock)
    ledger_before = await _ledger_snapshot(client, db_session)

    clock(date(2027, 1, 9))   # 종료일 당일: 아직 확정 불가
    listed = {p["id"]: p for p in (await client.get(f"{BASE}/budget-periods")).json()}
    assert listed[source["id"]]["rollover_eligible"] is False
    assert "끝나지" in listed[source["id"]]["rollover_reason"]
    r = await _rollover(client, source["id"], _rollover_body(ids))
    assert r.status_code == 409, r.text
    assert len((await client.get(f"{BASE}/budget-periods")).json()) == 1

    clock(date(2027, 1, 10))  # 종료 다음 날: 확정 가능
    listed = {p["id"]: p for p in (await client.get(f"{BASE}/budget-periods")).json()}
    assert listed[source["id"]]["rollover_eligible"] is True
    assert listed[source["id"]]["stored_status"] == "open"   # 저장 행 상태는 덮어쓰지 않는다

    body = _rollover_body(ids)
    body["allocations"][0]["expected_carry_in"] = 130_000
    r = await _rollover(client, source["id"], body)
    assert r.status_code == 201, r.text
    out = r.json()
    nxt, src = out["next_period"], out["source_period"]
    assert out["replayed"] is False
    assert (nxt["start_date"], nxt["end_date"]) == ("2027-01-10", "2027-02-09")
    assert nxt["rollover_source_id"] == source["id"] and src["rollover_next_period_id"] == nxt["id"]

    pocket = _alloc(nxt, ids["용돈"])
    assert (pocket["allocated"], pocket["carry_in"], pocket["total_budget"]) == (200_000, 130_000, 330_000)
    for name in ("식비", "적금", "교통"):
        assert _alloc(nxt, ids[name])["carry_in"] == 0, name
    # 보내는 기록은 이월 정책의 양수 잔액 한 건뿐 (일반·보호 양수 잔액, 초과액은 0)
    outs = [(a["category_id"], m["amount"]) for a in src["allocations"] for m in a["movements"] if m["kind"] == "carry_out"]
    assert outs == [(ids["용돈"], 130_000)]
    assert _alloc(src, ids["용돈"])["recognized_expense"] == 70_000
    assert _alloc(src, ids["교통"])["overrun"] == 5_000
    assert src["stored_status"] == "closed"
    ins = [m["amount"] for a in nxt["allocations"] for m in a["movements"] if m["kind"] == "carry_in"]
    assert ins == [130_000]
    # 거래·원장·계좌 잔액은 그대로
    assert await _ledger_snapshot(client, db_session) == ledger_before


async def test_M3_zero_carry_still_links_and_can_be_read_again(client: AsyncClient, db_session, clock):
    ids, acc, source = await _m3_setup(client, db_session, clock, spend=False)
    for cat, amt in (("용돈", 200_000), ("교통", 10_000)):   # 전액 사용 → 이월 0원
        tr = await client.post(f"{BASE}/transactions", json={
            "kind": "expense", "amount": amt, "occurred_on": "2026-12-20", "account_id": acc, "category_id": ids[cat]})
        assert tr.status_code == 201
    clock(date(2027, 1, 10))
    r = await _rollover(client, source["id"], _rollover_body(ids))
    assert r.status_code == 201, r.text
    nxt = r.json()["next_period"]
    assert all(a["carry_in"] == 0 for a in nxt["allocations"])
    again = {p["id"]: p for p in (await client.get(f"{BASE}/budget-periods")).json()}
    assert again[source["id"]]["rollover_next_period_id"] == nxt["id"]
    assert again[nxt["id"]]["rollover_source_id"] == source["id"]


@pytest.mark.parametrize("start,end,today,next_end", [
    ("2028-01-10", "2028-02-09", date(2028, 2, 10), "2028-03-09"),   # 윤년: 2/29 포함 주기
    ("2027-01-10", "2027-02-09", date(2027, 2, 10), "2027-03-09"),   # 평년 2월 말
    ("2026-12-10", "2027-01-09", date(2027, 1, 10), "2027-02-09"),   # 연말 경계
])
async def test_M3_cycle_boundaries(client: AsyncClient, db_session, clock, start, end, today, next_end):
    ids, acc, source = await _m3_setup(client, db_session, clock, start=start, end=end, spend=False)
    clock(today)
    next_start = today.isoformat()
    r = await _rollover(client, source["id"], _rollover_body(ids, start=next_start, end=next_end))
    assert r.status_code == 201, r.text
    assert r.json()["next_period"]["end_date"] == next_end


async def test_M3_rejects_wrong_dates_and_non_standard_source(client: AsyncClient, db_session, clock):
    ids, acc, source = await _m3_setup(client, db_session, clock)
    clock(date(2027, 1, 10))
    for start, end in (("2027-01-11", "2027-02-09"), ("2027-01-10", "2027-02-08"), ("2027-01-10", "2027-02-28")):
        r = await _rollover(client, source["id"], _rollover_body(ids, start=start, end=end))
        assert r.status_code == 409, (start, end, r.text)
    assert len((await client.get(f"{BASE}/budget-periods")).json()) == 1
    odd = (await client.post(f"{BASE}/budget-periods", json={"start_date": "2026-11-01", "end_date": "2026-11-30"})).json()
    r = await _rollover(client, odd["id"], _rollover_body(ids, start="2026-12-01", end="2026-12-31"))
    assert r.status_code == 409 and "10일" in r.json()["detail"]


# 묶음 2: 재요청·충돌·누락 배정·실패 원복·연결 보호

async def test_M3_resend_returns_same_linked_result_once(client: AsyncClient, db_session, clock):
    ids, acc, source = await _m3_setup(client, db_session, clock)
    clock(date(2027, 1, 10))
    first = await _rollover(client, source["id"], _rollover_body(ids))
    second = await _rollover(client, source["id"], _rollover_body(ids))
    assert (first.status_code, second.status_code) == (201, 200)
    assert second.json()["replayed"] is True
    assert second.json()["next_period"]["id"] == first.json()["next_period"]["id"]
    periods = (await client.get(f"{BASE}/budget-periods")).json()
    assert len(periods) == 2
    kinds = [m["kind"] for p in periods for a in p["allocations"] for m in a["movements"]]
    assert kinds.count("carry_out") == 1 and kinds.count("carry_in") == 1


async def test_M3_race_loser_gets_linked_result_via_unique_link(client: AsyncClient, db_session, clock, monkeypatch):
    """두 요청이 모두 '아직 연결 없음'을 읽은 상황을 만든다: 유일 제약이 막고 한 세트만 남는다."""
    from app.services import budget_service
    ids, acc, source = await _m3_setup(client, db_session, clock)
    clock(date(2027, 1, 10))
    assert (await _rollover(client, source["id"], _rollover_body(ids))).status_code == 201
    real = budget_service._find_linked_next
    calls = {"n": 0}

    async def blind_once(db, source_id):
        calls["n"] += 1
        return None if calls["n"] == 1 else await real(db, source_id)
    monkeypatch.setattr(budget_service, "_find_linked_next", blind_once)
    # 두 번째 요청은 사전 확인을 놓쳐도 겹침 검사 전 단계에서 걸러지거나 유일 연결이 막는다.
    r = await _rollover(client, source["id"], _rollover_body(ids))
    assert r.status_code in (200, 409), r.text
    periods = (await client.get(f"{BASE}/budget-periods")).json()
    assert len(periods) == 2
    kinds = [m["kind"] for p in periods for a in p["allocations"] for m in a["movements"]]
    assert kinds.count("carry_out") == 1 and kinds.count("carry_in") == 1


async def test_M3_real_concurrent_confirm_on_file_sqlite(tmp_path, clock):
    """파일 SQLite + 서로 다른 두 세션으로 동시에 확정. (PostgreSQL 동시성은 이 환경에서 검증하지 않는다.)"""
    from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker
    from app.core.database import Base
    from app.models.category import Category
    from app.models.budget import BudgetMovement, BudgetMovementKind, BudgetPeriod
    from app.schemas.budget import BudgetPeriodCreate, AllocationInput, RolloverRequest, RolloverAllocationInput
    from app.services import budget_service
    url = f"sqlite+aiosqlite:///{tmp_path}/m3.db"
    engine = create_async_engine(url, connect_args={"timeout": 30})
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    clock(date(2026, 12, 10))
    async with factory() as s:
        c = Category(name="용돈", kind="expense")
        s.add(c)
        await s.commit()
        cid = c.id
        src = await budget_service.create_period(s, BudgetPeriodCreate(
            start_date=date(2026, 12, 10), end_date=date(2027, 1, 9),
            allocations=[AllocationInput(category_id=cid, allocated=200_000, protection_policy="carryover")]))
        sid = src.id
    clock(date(2027, 1, 10))
    req = RolloverRequest(start_date=date(2027, 1, 10), end_date=date(2027, 2, 9),
                          allocations=[RolloverAllocationInput(category_id=cid, allocated=200_000, protection_policy="carryover")])

    async def one():
        async with factory() as s:
            return await budget_service.rollover_period(s, sid, req)
    results = await asyncio.gather(one(), one(), return_exceptions=True)
    oks = [r for r in results if not isinstance(r, Exception)]
    assert oks, results
    assert sorted(r[2] for r in oks) in ([False], [False, True])
    async with factory() as s:
        n_periods = (await s.execute(select(func.count()).select_from(BudgetPeriod))).scalar()
        outs = (await s.execute(select(func.count()).select_from(BudgetMovement).where(BudgetMovement.kind == BudgetMovementKind.carry_out))).scalar()
        ins = (await s.execute(select(func.count()).select_from(BudgetMovement).where(BudgetMovement.kind == BudgetMovementKind.carry_in))).scalar()
    await engine.dispose()
    assert (n_periods, outs, ins) == (2, 1, 1), results


@pytest.mark.parametrize("case", ["already_next", "overlap", "missing_carry", "wrong_policy", "stale_preview", "duplicate", "skipped", "unknown_category"])
async def test_M3_rejections_change_nothing(client: AsyncClient, db_session, clock, case):
    ids, acc, source = await _m3_setup(client, db_session, clock)
    clock(date(2027, 1, 10))
    body = _rollover_body(ids)
    expect = 409
    if case == "already_next":
        assert (await client.post(f"{BASE}/budget-periods", json={"start_date": "2027-01-10", "end_date": "2027-02-09"})).status_code == 201
    elif case == "overlap":
        assert (await client.post(f"{BASE}/budget-periods", json={"start_date": "2027-02-01", "end_date": "2027-02-28"})).status_code == 201
    elif case == "missing_carry":
        body = _rollover_body(ids, drop=("용돈",))
    elif case == "wrong_policy":
        body = _rollover_body(ids, policy_override={ids["용돈"]: "spendable"})
    elif case == "stale_preview":
        body["allocations"][0]["expected_carry_in"] = 120_000
    elif case == "duplicate":
        body["allocations"].append(dict(body["allocations"][1]))
    elif case == "skipped":
        clock(date(2027, 2, 10))
    elif case == "unknown_category":
        body["allocations"].append({"category_id": 99_999, "allocated": 1})
        expect = 404
    before_budget = await _budget_snapshot(client)
    before_ledger = await _ledger_snapshot(client, db_session)
    r = await _rollover(client, source["id"], body)
    assert r.status_code == expect, r.text
    assert r.json()["detail"]
    assert await _budget_snapshot(client) == before_budget
    assert await _ledger_snapshot(client, db_session) == before_ledger


async def test_M3_midway_save_failure_rolls_everything_back(client: AsyncClient, db_session, clock, monkeypatch):
    from sqlalchemy.ext.asyncio import AsyncSession
    ids, acc, source = await _m3_setup(client, db_session, clock)
    clock(date(2027, 1, 10))
    before = await _budget_snapshot(client)
    real_commit = AsyncSession.commit

    async def boom(self):
        raise RuntimeError("저장 중 장애(합성)")
    monkeypatch.setattr(AsyncSession, "commit", boom)
    with pytest.raises(RuntimeError):
        await _rollover(client, source["id"], _rollover_body(ids))
    monkeypatch.setattr(AsyncSession, "commit", real_commit)
    assert await _budget_snapshot(client) == before
    # 장애 후 같은 요청을 다시 보내면 정상 확정된다
    assert (await _rollover(client, source["id"], _rollover_body(ids))).status_code == 201


async def test_M3_confirmed_link_cannot_be_cut_or_rewritten(client: AsyncClient, db_session, clock):
    ids, acc, source = await _m3_setup(client, db_session, clock)
    clock(date(2027, 1, 10))
    out = (await _rollover(client, source["id"], _rollover_body(ids))).json()
    nxt, src = out["next_period"], out["source_period"]
    before = await _budget_snapshot(client)
    assert (await client.delete(f"{BASE}/budget-periods/{source['id']}")).status_code == 409
    assert (await client.delete(f"{BASE}/budget-periods/{nxt['id']}")).status_code == 409
    assert (await client.delete(f"{BASE}/budget-periods/allocations/{_alloc(nxt, ids['용돈'])['id']}")).status_code == 409
    assert (await client.delete(f"{BASE}/budget-periods/allocations/{_alloc(src, ids['용돈'])['id']}")).status_code == 409
    assert (await client.patch(f"{BASE}/budget-periods/allocations/{_alloc(src, ids['용돈'])['id']}", json={"allocated": 1})).status_code == 409
    assert (await client.post(f"{BASE}/budget-periods/{src['id']}/allocations", json={"category_id": ids["적금"], "allocated": 1})).status_code in (409,)
    assert await _budget_snapshot(client) == before
    # 새 기간의 새 배정액 편집은 허용되고 받은 이월액은 그대로
    pid = _alloc(nxt, ids["용돈"])["id"]
    r = await client.patch(f"{BASE}/budget-periods/allocations/{pid}", json={"allocated": 250_000})
    assert r.status_code == 200 and r.json()["carry_in"] == 130_000 and r.json()["total_budget"] == 380_000


async def test_M3_legacy_rows_and_manual_carry_stay_unlinked(client: AsyncClient, db_session, clock):
    ids, acc, source = await _m3_setup(client, db_session, clock, spend=False)
    manual = await _make_period_manual(client, ids["용돈"])
    assert manual["rollover_source_id"] is None and manual["rollover_next_period_id"] is None
    assert manual["allocations"][0]["carry_in"] == 130_000      # 수동 이월 입력은 그대로 허용·보존
    assert source["rollover_source_id"] is None


async def _make_period_manual(client, cat_id):
    r = await client.post(f"{BASE}/budget-periods", json={
        "start_date": "2027-03-10", "end_date": "2027-04-09",
        "allocations": [{"category_id": cat_id, "allocated": 200_000, "carry_in": 130_000, "protection_policy": "carryover"}]})
    assert r.status_code == 201, r.text
    return r.json()


# 묶음 3: 확정 후 환불 (1/12에 12/31 지출 10,000원 부분환불)

async def test_M3_refund_after_confirm_lands_in_new_period_only(client: AsyncClient, db_session, clock):
    ids, acc, source = await _m3_setup(client, db_session, clock)
    clock(date(2027, 1, 10))
    out = (await _rollover(client, source["id"], _rollover_body(ids))).json()
    src_before = (await client.get(f"{BASE}/budget-periods/{source['id']}")).json()
    clock(date(2027, 1, 12))
    from app.models.transaction import Transaction
    orig = (await db_session.execute(select(Transaction.id).where(Transaction.occurred_on == date(2026, 12, 31)))).scalar()
    r = await client.post(f"{BASE}/transactions/{orig}/reverse", json={
        "occurred_on": "2027-01-12", "amount": 10_000, "expected_remaining": 50_000})
    assert r.status_code == 201, r.text
    assert r.json().get("budget_applied") is True
    assert (await client.get(f"{BASE}/budget-periods/{source['id']}")).json() == src_before   # 원기간·이월 불변
    nxt = (await client.get(f"{BASE}/budget-periods/{out['next_period']['id']}")).json()
    pocket = _alloc(nxt, ids["용돈"])
    assert pocket["carry_in"] == 130_000 and pocket["recognized_expense"] == -10_000
    assert pocket["total_budget"] == 330_000 and pocket["remaining"] == 340_000


async def test_M3_refund_on_ended_source_date_keeps_m1_rejection_and_unassigned_note(client: AsyncClient, db_session, clock):
    ids, acc, source = await _m3_setup(client, db_session, clock)
    clock(date(2027, 1, 10))
    # 다음 배정에서 일반 분류(식비)를 뺀다: 이월 대상이 아니므로 허용
    out = (await _rollover(client, source["id"], _rollover_body(ids, drop=("식비",)))).json()
    clock(date(2027, 1, 12))
    from app.models.transaction import Transaction
    food = (await db_session.execute(select(Transaction.id).where(Transaction.occurred_on == date(2026, 12, 20)))).scalar()
    snap = await _budget_snapshot(client)
    # M1 기존 정책 그대로: 이미 끝난 원기간 날짜의 환불은 거절
    r = await client.post(f"{BASE}/transactions/{food}/reverse", json={"occurred_on": "2027-01-05", "amount": 5_000, "expected_remaining": 30_000})
    assert r.status_code == 409
    assert await _budget_snapshot(client) == snap
    # 새 기간 날짜 환불인데 해당 분류 배정이 없으면 원장·소비는 기록, 예산 미반영 안내
    r = await client.post(f"{BASE}/transactions/{food}/reverse", json={"occurred_on": "2027-01-12", "amount": 5_000, "expected_remaining": 30_000})
    assert r.status_code == 201, r.text
    assert r.json()["budget_applied"] is False and "예산" in r.json()["budget_note"]
    assert await _budget_snapshot(client) == snap


# ── D026 재현: 이월 확정 뒤 사용액 변경 (고정 시계, 모두 합성 예시) ─────────────────────
# 가상 12/10~1/9 용돈(이월) 100,000원, 용돈 지출 20,000원. 1/10에 다음 기간으로 확정 이월한 뒤
# 사용액이 (a) 뒤늦은 /usage 요청 (b) 과거 날짜 지출 등록 (c) 분류 변경 (d) 삭제로 바뀐다.
# 정상 기대(정책 중립): 사용액이 바뀌면서 '원기간 잔여'와 '보낸/받은 이월'이 조용히 어긋나면 안 된다
# (거절하든 일관되게 처리하든 무방 — 과거 정정·소급 재계산 방식은 이 묶음에서 정하지 않는다).
# D027 이후: 네 경우의 정상 기대는 '원본 이월 불변 + 정정 기준 이월 + 현재 유효 예산·잔여 + 반영/보류'로 교체했고,
# 옛 strict xfail 4건은 실제 통과를 확인한 뒤 제거했다(옛 불변식 _carry_consistent는 선실패 근거로만 남김).
# usage 요청은 현재 화면에서 호출하는 곳이 없어 API 직접 호출이다. 등록·분류 변경·삭제는 거래 화면이
# 쓰는 것과 같은 /transactions API(POST/PATCH/DELETE) 호출이며 브라우저 실행은 아니다.


def _pre(cond, msg):
    """고정 자료·상태 준비 확인. AssertionError가 아니어서 xfail에 가려지지 않는다."""
    if not cond:
        raise RuntimeError(f"D026 사전조건 오류(제품 결함 아님): {msg}")


async def _d026_world(client, db_session, clock, *, tx_before_period=False, tx_category="용돈",
                      spend=True, confirm=True, legacy_unlinked=False):
    """12/10~1/9 용돈 100,000(이월) 한 개 배정 + (선택) 20,000원 지출 한 건. confirm이면 1/10에 이월 확정."""
    from app.models.category import Category
    clock(date(2026, 12, 10))
    ids = {}
    for name in ("용돈", "식비"):
        c = Category(name=name, kind="expense")
        db_session.add(c)
        await db_session.commit()
        await db_session.refresh(c)
        ids[name] = c.id
    acc = (await client.post(f"{BASE}/accounts", json={
        "name": "급여통장", "kind": "checking", "opening_balance": 1_000_000, "opening_date": "2026-01-01"})).json()["id"]

    async def make_spend():
        r = await client.post(f"{BASE}/transactions", json={
            "kind": "expense", "amount": 20_000, "occurred_on": "2026-12-20", "account_id": acc,
            "category_id": ids[tx_category]})
        _pre(r.status_code == 201, f"지출 등록 {r.status_code} {r.text}")
        return r.json()["id"]

    tx_id = await make_spend() if (spend and tx_before_period) else None
    r = await client.post(f"{BASE}/budget-periods", json={
        "start_date": "2026-12-10", "end_date": "2027-01-09",
        "allocations": [{"category_id": ids["용돈"], "allocated": 100_000, "protection_policy": "carryover"}]})
    _pre(r.status_code == 201, f"기간 생성 {r.status_code} {r.text}")
    source = r.json()
    if spend and not tx_before_period:
        tx_id = await make_spend()
    if legacy_unlinked:
        # 합성 레거시 상태: 자동 연결이 없던 시절 만들어져 사용 연결이 빠진 거래.
        # 금액·마감·이월 보호 assertion은 그대로 둔다.
        from sqlalchemy import delete
        from app.models.budget import BudgetMovement, BudgetMovementKind
        await db_session.execute(delete(BudgetMovement).where(
            BudgetMovement.transaction_id == tx_id, BudgetMovement.kind == BudgetMovementKind.usage))
        await db_session.commit()
        source = (await client.get(f"{BASE}/budget-periods/{source['id']}")).json()
    out = None
    if confirm:
        clock(date(2027, 1, 10))
        rr = await _rollover(client, source["id"], {
            "start_date": "2027-01-10", "end_date": "2027-02-09",
            "allocations": [{"category_id": ids["용돈"], "allocated": 100_000, "protection_policy": "carryover"}]})
        _pre(rr.status_code == 201, f"확정 이월 {rr.status_code} {rr.text}")
        out = rr.json()
    return ids, acc, source, tx_id, out


async def _carry_view(client, source_id, next_id, cat_id):
    """원기간·다음 기간을 새로 읽어 용돈 배정의 사용·잔여·보낸/받은 이월을 정리한다."""
    src = (await client.get(f"{BASE}/budget-periods/{source_id}")).json()
    nxt = (await client.get(f"{BASE}/budget-periods/{next_id}")).json()
    s, n = _alloc(src, cat_id), _alloc(nxt, cat_id)
    return {
        "src_net_usage": s["recognized_expense"], "src_remaining": s["remaining"],
        "carry_out": sum(m["amount"] for m in s["movements"] if m["kind"] == "carry_out"),
        "next_carry_in": n["carry_in"],
        "next_carry_in_moves": sum(m["amount"] for m in n["movements"] if m["kind"] == "carry_in"),
        "src_status": src["stored_status"],
    }


def _carry_consistent(v):
    """D026 옛 불변식(보낸 이월 = 받은 이월 = 원기간 잔여). D027 이후에는 정상 기대가 아니다.

    확정 이월 원본은 바뀌지 않으므로 원기간 잔여가 바뀌면 이 값은 일부러 달라진다. 옛 선실패 근거로만 남긴다."""
    return v["carry_out"] == v["next_carry_in"] == v["next_carry_in_moves"] == v["src_remaining"]


# ── D027: 원본 보존 + 정정 기준 + 현재 열린 기간 반영 (고정 시계, 모두 합성 예시) ───────────

async def _cview(client, source_id, next_id, cat_id):
    """원기간·다음 기간을 새로 읽어 원본/정정/유효 값을 정리한다. 없는 필드는 None(옛 제품에서 단언 실패로 드러남)."""
    src = _alloc((await client.get(f"{BASE}/budget-periods/{source_id}")).json(), cat_id)
    nxt = _alloc((await client.get(f"{BASE}/budget-periods/{next_id}")).json(), cat_id)
    return {
        "src_usage": src["recognized_expense"], "src_live_remaining": src["remaining"], "src_overrun": src["overrun"],
        "src_carry_out": sum(m["amount"] for m in src["movements"] if m["kind"] == "carry_out"),
        "src_snapshot": src.get("close_snapshot"),
        "next_carry_in": nxt["carry_in"],
        "next_carry_in_moves": sum(m["amount"] for m in nxt["movements"] if m["kind"] == "carry_in"),
        "next_j": nxt.get("correction_total"), "next_eff_carry_in": nxt.get("effective_carry_in"),
        "next_total": nxt["total_budget"], "next_usage": nxt["recognized_expense"],
        "next_remaining": nxt["remaining"], "next_overrun": nxt["overrun"],
        "next_kinds": sorted(m["kind"] for m in nxt["movements"]),
    }


def _assert_corrected(v, *, usage, orig_out, j, next_a=100_000, next_usage=0, kinds=None):
    """원본(보낸/받은 이월·마감 스냅샷) 불변 + 정정 기준 이월 + 현재 유효 예산·잔여 + 추가 이월 원장 없음."""
    assert v["src_usage"] == usage, v
    assert v["src_carry_out"] == orig_out, v                                  # 보낸 이월 원본 불변
    assert v["next_carry_in"] == orig_out == v["next_carry_in_moves"], v      # 받은 이월 원본 불변
    eff_total = next_a + orig_out + j
    assert v["next_total"] == eff_total, v                                    # 현재 유효 예산(누락/중복/오부호를 금액으로 잡는다)
    assert v["next_remaining"] == max(eff_total - next_usage, 0), v
    assert v["next_overrun"] == max(next_usage - eff_total, 0), v
    assert v["next_j"] == j, v                                                # 정정 합(부호 있음)
    assert v["next_eff_carry_in"] == orig_out + j, v                          # 정정 기준 이월
    assert v["src_snapshot"] is not None and v["src_snapshot"]["carry_out"] == orig_out, v
    base = ["allocation", "carry_in"] if orig_out > 0 else ["allocation"]
    assert v["next_kinds"] == (kinds if kinds is not None else base), v        # 정정 때문에 추가된 이월/조정 원장 없음


def _evs(body):
    return ((body or {}).get("budget_correction") or {}).get("events") or []


async def _hist(client, **params):
    r = await client.get(f"{BASE}/budget-periods/corrections", params=params)
    assert r.status_code == 200, r.text
    return r.json()


# --- 대조군: 현재 기간의 정상 첫 연결 / 확정 전에 연결된 거래의 같은 요청 재전송 ---

async def test_D026_control_current_period_first_usage_link_is_normal(client: AsyncClient, db_session, clock):
    ids, acc, source, tx, _ = await _d026_world(client, db_session, clock, tx_before_period=True, confirm=False)
    clock(date(2026, 12, 25))   # 아직 진행 중인 기간
    alloc_id = _alloc(source, ids["용돈"])["id"]
    ledger_before = await _ledger_snapshot(client, db_session)
    r = await _post_usage(client, source["id"], alloc_id, tx, 20_000)
    assert r.status_code == 201, r.text
    cur = _alloc((await client.get(f"{BASE}/budget-periods/{source['id']}")).json(), ids["용돈"])
    assert (cur["recognized_expense"], cur["remaining"]) == (20_000, 80_000)
    assert not [m for m in cur["movements"] if m["kind"] == "carry_out"]    # 아직 보낸 이월 없음
    assert await _ledger_snapshot(client, db_session) == ledger_before       # 요청만으로 원장 불변


async def test_D026_control_resend_of_already_linked_usage_after_confirm_changes_nothing(client: AsyncClient, db_session, clock):
    ids, acc, source, tx, out = await _d026_world(client, db_session, clock)   # 확정 전에 자동 연결된 거래
    nxt_id = out["next_period"]["id"]
    before = await _carry_view(client, source["id"], nxt_id, ids["용돈"])
    _pre(before["src_remaining"] == 80_000 and before["carry_out"] == 80_000, f"전제 {before}")
    ledger_before, budget_before = await _ledger_snapshot(client, db_session), await _budget_snapshot(client)
    r = await _post_usage(client, source["id"], _alloc(source, ids["용돈"])["id"], tx, 20_000)
    assert r.status_code == 201, r.text
    assert await _carry_view(client, source["id"], nxt_id, ids["용돈"]) == before
    assert await _budget_snapshot(client) == budget_before
    assert await _ledger_snapshot(client, db_session) == ledger_before


# --- B-1 확정 후 뒤늦은 /usage 연결 (API 직접 호출, 화면 호출처 없음) ---

async def _obs_late_usage(client, db_session, clock):
    ids, acc, source, tx, out = await _d026_world(client, db_session, clock, tx_before_period=True, legacy_unlinked=True)
    nxt_id = out["next_period"]["id"]
    before = await _carry_view(client, source["id"], nxt_id, ids["용돈"])
    ledger_before = await _ledger_snapshot(client, db_session)
    r = await _post_usage(client, source["id"], _alloc(source, ids["용돈"])["id"], tx, 20_000)
    after = await _carry_view(client, source["id"], nxt_id, ids["용돈"])
    return before, after, r, ledger_before, await _ledger_snapshot(client, db_session)


async def test_D026_B1_late_usage_after_confirm_ledger_untouched(client: AsyncClient, db_session, clock):
    before, after, r, lb, la = await _obs_late_usage(client, db_session, clock)
    _pre(before == {"src_net_usage": 0, "src_remaining": 100_000, "carry_out": 100_000,
                    "next_carry_in": 100_000, "next_carry_in_moves": 100_000, "src_status": "closed"}, f"전제 {before}")
    assert la == lb      # 거래·원장·계좌는 요청만으로 바뀌지 않는다


async def test_D026_B1_late_usage_after_confirm_keeps_carry_consistent(client: AsyncClient, db_session, clock):
    ids, acc, source, tx, out = await _d026_world(client, db_session, clock, tx_before_period=True, legacy_unlinked=True)
    nxt_id, cat = out["next_period"]["id"], ids["용돈"]
    ledger_before = await _ledger_snapshot(client, db_session)
    r = await _post_usage(client, source["id"], _alloc(source, cat)["id"], tx, 20_000)
    assert r.status_code == 201, r.text
    _assert_corrected(await _cview(client, source["id"], nxt_id, cat), usage=20_000, orig_out=100_000, j=-20_000)
    evs = _evs(r.json())
    assert len(evs) == 1, r.text
    e = evs[0]
    assert (e["status"], e["category_id"], e["period_id"], e["target_period_id"]) == ("applied", cat, source["id"], nxt_id)
    assert (e["usage_before"], e["usage_after"], e["delta_usage"], e["applied_amount"]) == (0, 20_000, 20_000, -20_000)
    assert (e["balance_at_close"], e["carry_out_at_close"], e["corrected_balance"], e["corrected_carry_out"]) == \
        (100_000, 100_000, 80_000, 80_000)
    assert await _ledger_snapshot(client, db_session) == ledger_before      # 요청만으로 원장·계좌 불변


# --- B-2 확정 후 과거 날짜(12/20) 지출 등록 (거래 화면과 같은 POST /transactions) ---

async def _obs_register_past_expense(client, db_session, clock):
    ids, acc, source, _tx, out = await _d026_world(client, db_session, clock, spend=False)
    nxt_id = out["next_period"]["id"]
    before = await _carry_view(client, source["id"], nxt_id, ids["용돈"])
    ledger_before = await _ledger_snapshot(client, db_session)
    r = await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 20_000, "occurred_on": "2026-12-20", "account_id": acc, "category_id": ids["용돈"]})
    after = await _carry_view(client, source["id"], nxt_id, ids["용돈"])
    return before, after, r, ledger_before, await _ledger_snapshot(client, db_session)


async def test_D026_B2_register_past_expense_after_confirm_ledger_records_only_that_expense(client: AsyncClient, db_session, clock):
    before, after, r, lb, la = await _obs_register_past_expense(client, db_session, clock)
    _pre(r.status_code == 201, f"등록 {r.status_code} {r.text}")
    _pre(before["src_net_usage"] == 0 and before["carry_out"] == 100_000, f"전제 {before}")
    # 지출 등록이므로 거래 1건·원장 1건·계좌 -20,000만 바뀐다 (그 밖의 변경 없음)
    assert la[1] == lb[1] + 1 and la[2][0] == lb[2][0] + 1 and la[2][1] == lb[2][1] - 20_000
    assert sorted(la[0].values()) == sorted(v - 20_000 for v in lb[0].values())


async def test_D026_B2_register_past_expense_after_confirm_keeps_carry_consistent(client: AsyncClient, db_session, clock):
    ids, acc, source, _tx, out = await _d026_world(client, db_session, clock, spend=False)
    nxt_id, cat = out["next_period"]["id"], ids["용돈"]
    lb = await _ledger_snapshot(client, db_session)
    r = await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 20_000, "occurred_on": "2026-12-20", "account_id": acc, "category_id": cat})
    assert r.status_code == 201, r.text
    _assert_corrected(await _cview(client, source["id"], nxt_id, cat), usage=20_000, orig_out=100_000, j=-20_000)
    evs = _evs(r.json())
    assert [(e["status"], e["applied_amount"], e["transaction_id"]) for e in evs] == [("applied", -20_000, r.json()["id"])]
    la = await _ledger_snapshot(client, db_session)
    assert la[1] == lb[1] + 1 and la[2][0] == lb[2][0] + 1 and la[2][1] == lb[2][1] - 20_000   # 지출 자체만 반영


# --- B-3 확정 후 분류 변경 (식비 → 용돈, PATCH /transactions/{id}) ---

async def _obs_reclassify(client, db_session, clock):
    ids, acc, source, tx, out = await _d026_world(client, db_session, clock, tx_category="식비")
    nxt_id = out["next_period"]["id"]
    before = await _carry_view(client, source["id"], nxt_id, ids["용돈"])
    ledger_before = await _ledger_snapshot(client, db_session)
    r = await client.patch(f"{BASE}/transactions/{tx}", json={"category_id": ids["용돈"]})
    after = await _carry_view(client, source["id"], nxt_id, ids["용돈"])
    return before, after, r, ledger_before, await _ledger_snapshot(client, db_session)


async def test_D026_B3_reclassify_after_confirm_ledger_untouched(client: AsyncClient, db_session, clock):
    before, after, r, lb, la = await _obs_reclassify(client, db_session, clock)
    _pre(r.status_code == 200, f"분류 변경 {r.status_code} {r.text}")
    _pre(before["src_net_usage"] == 0 and before["carry_out"] == 100_000, f"전제 {before}")
    assert la == lb      # 분류만 바뀌므로 거래·원장·계좌 불변


async def test_D026_B3_reclassify_after_confirm_keeps_carry_consistent(client: AsyncClient, db_session, clock):
    ids, acc, source, tx, out = await _d026_world(client, db_session, clock, tx_category="식비")
    nxt_id, cat = out["next_period"]["id"], ids["용돈"]
    lb = await _ledger_snapshot(client, db_session)
    r = await client.patch(f"{BASE}/transactions/{tx}", json={"category_id": cat})
    assert r.status_code == 200, r.text
    _assert_corrected(await _cview(client, source["id"], nxt_id, cat), usage=20_000, orig_out=100_000, j=-20_000)
    assert [(e["status"], e["category_id"], e["applied_amount"]) for e in _evs(r.json())] == [("applied", cat, -20_000)]
    assert await _ledger_snapshot(client, db_session) == lb               # 분류만 바뀌므로 원장·계좌 불변
    # 식비에는 배정이 없었으므로 배정·보호자금이 새로 생기지 않는다
    assert [a["category_id"] for a in (await client.get(f"{BASE}/budget-periods/{source['id']}")).json()["allocations"]] == [cat]


# --- B-4 확정 후 삭제 (확정 전에 용돈으로 연결돼 있던 20,000원 삭제) ---

async def _obs_delete(client, db_session, clock):
    ids, acc, source, tx, out = await _d026_world(client, db_session, clock)
    nxt_id = out["next_period"]["id"]
    before = await _carry_view(client, source["id"], nxt_id, ids["용돈"])
    ledger_before = await _ledger_snapshot(client, db_session)
    r = await client.delete(f"{BASE}/transactions/{tx}")
    after = await _carry_view(client, source["id"], nxt_id, ids["용돈"])
    return before, after, r, ledger_before, await _ledger_snapshot(client, db_session)


async def test_D026_B4_delete_after_confirm_ledger_removes_only_that_expense(client: AsyncClient, db_session, clock):
    before, after, r, lb, la = await _obs_delete(client, db_session, clock)
    _pre(r.status_code == 204, f"삭제 {r.status_code} {r.text}")
    _pre(before["src_remaining"] == 80_000 and before["carry_out"] == 80_000, f"전제 {before}")
    assert la[1] == lb[1] - 1 and la[2][0] == lb[2][0] - 1 and la[2][1] == lb[2][1] + 20_000
    assert sorted(la[0].values()) == sorted(v + 20_000 for v in lb[0].values())


async def test_D026_B4_delete_after_confirm_keeps_carry_consistent(client: AsyncClient, db_session, clock):
    ids, acc, source, tx, out = await _d026_world(client, db_session, clock)
    nxt_id, cat = out["next_period"]["id"], ids["용돈"]
    lb = await _ledger_snapshot(client, db_session)
    r = await client.delete(f"{BASE}/transactions/{tx}")
    assert r.status_code == 204, r.text
    v = await _cview(client, source["id"], nxt_id, cat)
    _assert_corrected(v, usage=0, orig_out=80_000, j=20_000)
    assert v["src_live_remaining"] == 100_000
    # 삭제 응답은 본문이 없으므로 저장 작업 이력 조회로 결과를 확인한다
    evs = await _hist(client, transaction_id=tx)
    assert [(e["status"], e["delta_usage"], e["applied_amount"], e["operation"]) for e in evs] == [("applied", -20_000, 20_000, "delete")]
    la = await _ledger_snapshot(client, db_session)
    assert la[1] == lb[1] - 1 and la[2][0] == lb[2][0] - 1 and la[2][1] == lb[2][1] + 20_000


# ── D027: 마감 뒤 정정 추가 시험 (모두 합성 예시, 고정 시계) ──────────────────────────────

async def _w(client, db_session, clock, allocs=None, spends=(), confirm=True, rollover_allocs=None):
    """12/10~1/9 기간(기본: 용돈 100,000 이월)과 지출 목록. confirm이면 1/10에 다음 기간으로 이월 확정."""
    from app.models.category import Category
    allocs = allocs or {"용돈": (100_000, "carryover")}
    clock(date(2026, 12, 10))
    ids = {}
    for name in ("용돈", "식비", "적금"):
        c = Category(name=name, kind="expense")
        db_session.add(c)
        await db_session.commit()
        await db_session.refresh(c)
        ids[name] = c.id
    acc = (await client.post(f"{BASE}/accounts", json={
        "name": "급여통장", "kind": "checking", "opening_balance": 1_000_000, "opening_date": "2026-01-01"})).json()["id"]
    r = await client.post(f"{BASE}/budget-periods", json={
        "start_date": "2026-12-10", "end_date": "2027-01-09",
        "allocations": [{"category_id": ids[n], "allocated": a, "protection_policy": p} for n, (a, p) in allocs.items()]})
    _pre(r.status_code == 201, f"기간 생성 {r.status_code} {r.text}")
    source, txs = r.json(), []
    for cat, amt, on in spends:
        tr = await client.post(f"{BASE}/transactions", json={
            "kind": "expense", "amount": amt, "occurred_on": on, "account_id": acc, "category_id": ids[cat]})
        _pre(tr.status_code == 201, f"지출 {tr.status_code} {tr.text}")
        txs.append(tr.json()["id"])
    out = None
    if confirm:
        clock(date(2027, 1, 10))
        ra = rollover_allocs or allocs
        rr = await _rollover(client, source["id"], {
            "start_date": "2027-01-10", "end_date": "2027-02-09",
            "allocations": [{"category_id": ids[n], "allocated": a, "protection_policy": p} for n, (a, p) in ra.items()]})
        _pre(rr.status_code == 201, f"확정 이월 {rr.status_code} {rr.text}")
        out = rr.json()
    return ids, acc, source, txs, out


async def _spend(client, acc, ids, cat, amount, on, key=None):
    body = {"kind": "expense", "amount": amount, "occurred_on": on, "account_id": acc, "category_id": ids[cat]}
    if key:
        body["request_key"] = key
    return await client.post(f"{BASE}/transactions", json=body)


async def _count(db_session, table, where=""):
    from sqlalchemy import text
    return (await db_session.execute(text(f"SELECT COUNT(*) FROM {table} {where}"))).scalar()


async def test_D027_zero_boundary_only_surviving_balance_is_lost_and_regained(client: AsyncClient, db_session, clock):
    ids, acc, source, txs, out = await _w(client, db_session, clock, spends=[("용돈", 90_000, "2026-12-20")])
    nid, cat = out["next_period"]["id"], ids["용돈"]
    # 잔액 10,000원 → 사용 20,000원 증가: 이월 차액은 -10,000원(-20,000원 아님), 부족 10,000원은 표시만
    r = await _spend(client, acc, ids, "용돈", 20_000, "2026-12-22")
    assert r.status_code == 201, r.text
    late = r.json()["id"]
    e = _evs(r.json())[0]
    assert (e["status"], e["applied_amount"], e["balance_at_close"], e["corrected_balance"], e["corrected_carry_out"]) == \
        ("applied", -10_000, 10_000, -10_000, 0)
    v = await _cview(client, source["id"], nid, cat)
    _assert_corrected(v, usage=110_000, orig_out=10_000, j=-10_000)
    assert (v["src_live_remaining"], v["src_overrun"], v["next_remaining"]) == (0, 10_000, 100_000)   # 부족 표시, 다른 재원 전용 없음
    # 이미 초과 상태에서 사용만 더 늘면 이월 차액 0원, 부족 변화만 이력에 남는다
    r2 = await _spend(client, acc, ids, "용돈", 5_000, "2026-12-23")
    e2 = _evs(r2.json())[0]
    assert (e2["status"], e2["applied_amount"], e2["corrected_balance"]) == ("no_carry_effect", 0, -15_000)
    v = await _cview(client, source["id"], nid, cat)
    _assert_corrected(v, usage=115_000, orig_out=10_000, j=-10_000)
    assert v["src_overrun"] == 15_000
    # 20,000원 지출을 지우면 잔액 5,000원이 되살아난다: 새로 생긴 양수 부분(+5,000원)만 반영
    assert (await client.delete(f"{BASE}/transactions/{late}")).status_code == 204
    ev = (await _hist(client, transaction_id=late))
    assert [(x["operation"], x["status"], x["applied_amount"], x["corrected_carry_out"]) for x in ev] == \
        [("delete", "applied", 5_000, 5_000), ("create", "applied", -10_000, 0)]      # 최신순
    _assert_corrected(await _cview(client, source["id"], nid, cat), usage=95_000, orig_out=10_000, j=-5_000)


async def test_D027_two_category_move_is_computed_per_category_and_protected_self_correction_allowed(client: AsyncClient, db_session, clock):
    allocs = {"용돈": (100_000, "carryover"), "식비": (100_000, "carryover"), "적금": (50_000, "protected")}
    ids, acc, source, txs, out = await _w(client, db_session, clock, allocs=allocs,
                                          spends=[("식비", 30_000, "2026-12-20"), ("적금", 20_000, "2026-12-21")],
                                          rollover_allocs={"용돈": (100_000, "carryover"), "식비": (100_000, "carryover"), "적금": (50_000, "protected")})
    nid = out["next_period"]["id"]
    lb = await _ledger_snapshot(client, db_session)
    r = await client.patch(f"{BASE}/transactions/{txs[0]}", json={"category_id": ids["용돈"]})
    assert r.status_code == 200, r.text
    evs = {e["category_id"]: e for e in _evs(r.json())}
    assert set(evs) == {ids["식비"], ids["용돈"]}
    assert (evs[ids["식비"]]["applied_amount"], evs[ids["식비"]]["delta_usage"]) == (30_000, -30_000)
    assert (evs[ids["용돈"]]["applied_amount"], evs[ids["용돈"]]["delta_usage"]) == (-30_000, 30_000)
    nxt = (await client.get(f"{BASE}/budget-periods/{nid}")).json()
    assert (_alloc(nxt, ids["식비"])["correction_total"], _alloc(nxt, ids["용돈"])["correction_total"]) == (30_000, -30_000)
    assert _alloc(nxt, ids["적금"])["correction_total"] == 0
    # 보호 분류 자기 예산 정정은 허용(자기 부족/잔액만 기록), 다른 분류·구매재원으로 자동 전용은 없음
    r = await client.patch(f"{BASE}/transactions/{txs[1]}", json={"category_id": ids["용돈"]})
    assert r.status_code == 200, r.text
    evs = {e["category_id"]: e for e in _evs(r.json())}
    assert (evs[ids["적금"]]["status"], evs[ids["적금"]]["applied_amount"], evs[ids["적금"]]["corrected_balance"]) == ("no_carry_effect", 0, 50_000)
    assert evs[ids["용돈"]]["applied_amount"] == -20_000
    nxt = (await client.get(f"{BASE}/budget-periods/{nid}")).json()
    assert _alloc(nxt, ids["적금"])["correction_total"] == 0 and _alloc(nxt, ids["적금"])["total_budget"] == 50_000
    assert await _ledger_snapshot(client, db_session) == lb


async def test_D027_reclassify_to_unallocated_category_adds_back_only_and_creates_no_allocation(client: AsyncClient, db_session, clock):
    ids, acc, source, txs, out = await _w(client, db_session, clock, spends=[("용돈", 20_000, "2026-12-20")])
    r = await client.patch(f"{BASE}/transactions/{txs[0]}", json={"category_id": ids["식비"]})
    assert r.status_code == 200, r.text
    assert [(e["category_id"], e["applied_amount"]) for e in _evs(r.json())] == [(ids["용돈"], 20_000)]
    assert [a["category_id"] for a in (await client.get(f"{BASE}/budget-periods/{source['id']}")).json()["allocations"]] == [ids["용돈"]]
    assert [a["category_id"] for a in (await client.get(f"{BASE}/budget-periods/{out['next_period']['id']}")).json()["allocations"]] == [ids["용돈"]]


async def test_D027_repeat_noop_and_reverse_corrections_do_not_duplicate(client: AsyncClient, db_session, clock):
    ids, acc, source, txs, out = await _w(client, db_session, clock, spends=[("식비", 20_000, "2026-12-20")])
    nid, cat, tx = out["next_period"]["id"], ids["용돈"], txs[0]
    assert (await client.patch(f"{BASE}/transactions/{tx}", json={"category_id": cat})).status_code == 200
    base_hist = len(await _hist(client, transaction_id=tx))
    for body in ({"category_id": cat}, {"memo": "메모만"}, {"merchant": "가게"}):
        r = await client.patch(f"{BASE}/transactions/{tx}", json=body)
        assert r.status_code == 200 and _evs(r.json()) == [], r.text           # 실질 기여 변화 없음 → 새 정정 없음
    assert len(await _hist(client, transaction_id=tx)) == base_hist
    _assert_corrected(await _cview(client, source["id"], nid, cat), usage=20_000, orig_out=100_000, j=-20_000)
    # 원래 분류로 되돌리면 같은 금액만큼 상쇄(추가 기록, 덮어쓰기 없음)
    r = await client.patch(f"{BASE}/transactions/{tx}", json={"category_id": ids["식비"]})
    assert [e["applied_amount"] for e in _evs(r.json())] == [20_000]
    _assert_corrected(await _cview(client, source["id"], nid, cat), usage=0, orig_out=100_000, j=0)
    assert sorted(e["applied_amount"] for e in await _hist(client, transaction_id=tx)) == [-20_000, 20_000]
    assert await _count(db_session, "budget_correction_entries") == 2


async def test_D027_same_amount_separate_expenses_are_not_merged(client: AsyncClient, db_session, clock):
    ids, acc, source, txs, out = await _w(client, db_session, clock)
    a = await _spend(client, acc, ids, "용돈", 20_000, "2026-12-20")
    b = await _spend(client, acc, ids, "용돈", 20_000, "2026-12-20")        # 요청 키 없는 같은 내용: 서로 다른 두 지출
    assert a.status_code == b.status_code == 201 and a.json()["id"] != b.json()["id"]
    _assert_corrected(await _cview(client, source["id"], out["next_period"]["id"], ids["용돈"]), usage=40_000, orig_out=100_000, j=-40_000)
    assert await _count(db_session, "budget_correction_events") == 2


async def test_D027_request_key_replay_conflict_and_late_resend(client: AsyncClient, db_session, clock):
    ids, acc, source, txs, out = await _w(client, db_session, clock, spends=[("식비", 10_000, "2026-12-19")])
    nid, cat = out["next_period"]["id"], ids["용돈"]
    lb = await _ledger_snapshot(client, db_session)
    r1 = await _spend(client, acc, ids, "용돈", 20_000, "2026-12-20", key="k-create-1")
    assert r1.status_code == 201 and r1.json()["budget_correction"]["replayed"] is False
    after_first = await _ledger_snapshot(client, db_session)
    # 응답 유실 후 같은 키·같은 내용 재전송 → 같은 거래·같은 결과, 새 거래/원장/정정 없음
    r2 = await _spend(client, acc, ids, "용돈", 20_000, "2026-12-20", key="k-create-1")
    assert r2.status_code == 200 and r2.json()["id"] == r1.json()["id"] and r2.json()["budget_correction"]["replayed"] is True
    assert [e["id"] for e in _evs(r2.json())] == [e["id"] for e in _evs(r1.json())]
    assert await _ledger_snapshot(client, db_session) == after_first
    # 같은 키·다른 내용 → 충돌, 아무것도 저장하지 않음
    r3 = await _spend(client, acc, ids, "용돈", 30_000, "2026-12-20", key="k-create-1")
    assert r3.status_code == 409, r3.text
    assert await _ledger_snapshot(client, db_session) == after_first
    _assert_corrected(await _cview(client, source["id"], nid, cat), usage=20_000, orig_out=100_000, j=-20_000)
    # PATCH 키: 오래된 요청의 뒤늦은 재전송이 최신 상태를 되돌리지 않는다
    tx = r1.json()["id"]
    p1 = await client.patch(f"{BASE}/transactions/{tx}", json={"category_id": ids["식비"], "request_key": "k-patch-1"})
    p2 = await client.patch(f"{BASE}/transactions/{tx}", json={"category_id": cat, "request_key": "k-patch-2"})
    assert p1.status_code == p2.status_code == 200
    stale = await client.patch(f"{BASE}/transactions/{tx}", json={"category_id": ids["식비"], "request_key": "k-patch-1"})
    assert stale.status_code == 200 and stale.json()["category_id"] == cat and stale.json()["budget_correction"]["replayed"] is True
    conflict = await client.patch(f"{BASE}/transactions/{tx}", json={"category_id": cat, "request_key": "k-patch-1"})
    assert conflict.status_code == 409
    _assert_corrected(await _cview(client, source["id"], nid, cat), usage=20_000, orig_out=100_000, j=-20_000)
    # DELETE 키: 재전송은 204, 정정은 한 번만. 응답 본문이 없으므로 키로 작업 이력을 조회한다
    assert (await client.delete(f"{BASE}/transactions/{tx}", params={"request_key": "k-del-1"})).status_code == 204
    assert (await client.delete(f"{BASE}/transactions/{tx}", params={"request_key": "k-del-1"})).status_code == 204
    op = await client.get(f"{BASE}/budget-periods/corrections/operations/k-del-1")
    assert op.status_code == 200 and op.json()["operation"] == "delete" and [e["applied_amount"] for e in op.json()["events"]] == [20_000]
    assert (await client.get(f"{BASE}/budget-periods/corrections/operations/없는키")).status_code == 404
    _assert_corrected(await _cview(client, source["id"], nid, cat), usage=0, orig_out=100_000, j=0)
    lt = await _ledger_snapshot(client, db_session)
    assert lt[1] == lb[1]                                                      # 거래 수는 처음과 같다(만들고 지움)


async def test_D027_stale_expected_category_is_rechecked_before_change(client: AsyncClient, db_session, clock):
    ids, acc, source, txs, out = await _w(client, db_session, clock, spends=[("용돈", 20_000, "2026-12-20")])
    before = await _ledger_snapshot(client, db_session), await _budget_snapshot(client)
    r = await client.patch(f"{BASE}/transactions/{txs[0]}", json={"category_id": ids["식비"], "expected_category_id": ids["식비"]})
    assert r.status_code == 409, r.text                                        # 오래된 화면: 실제 분류는 용돈
    assert (await _ledger_snapshot(client, db_session), await _budget_snapshot(client)) == before
    r = await client.patch(f"{BASE}/transactions/{txs[0]}", json={"category_id": ids["식비"], "expected_category_id": ids["용돈"]})
    assert r.status_code == 200 and [e["applied_amount"] for e in _evs(r.json())] == [20_000]


async def test_D027_multi_close_absorbed_by_middle_period_then_restore_is_symmetric(client: AsyncClient, db_session, clock):
    ids, acc, source, txs, out1 = await _w(client, db_session, clock)
    cat, p1, p2 = ids["용돈"], source["id"], out1["next_period"]["id"]
    assert (await _spend(client, acc, ids, "용돈", 195_000, "2027-01-20")).status_code == 201     # P2: 200,000 중 195,000 사용 → 5,000 이월
    clock(date(2027, 2, 10))
    out2 = (await _rollover(client, p2, {"start_date": "2027-02-10", "end_date": "2027-03-09",
            "allocations": [{"category_id": cat, "allocated": 100_000, "protection_policy": "carryover"}]})).json()
    p3 = out2["next_period"]["id"]
    assert _alloc(out2["next_period"], cat)["carry_in"] == 5_000
    late = await _spend(client, acc, ids, "용돈", 20_000, "2026-12-20")
    assert late.status_code == 201, late.text
    e = _evs(late.json())[0]
    assert (e["status"], e["period_id"], e["target_period_id"], e["applied_amount"]) == ("applied", p1, p3, -5_000)   # -20,000이 아니라 -5,000
    n3 = _alloc((await client.get(f"{BASE}/budget-periods/{p3}")).json(), cat)
    assert (n3["carry_in"], n3["correction_total"], n3["effective_carry_in"], n3["total_budget"]) == (5_000, -5_000, 0, 100_000)
    # 중간 기간(P2)의 마감 원본은 그대로
    p2v = _alloc((await client.get(f"{BASE}/budget-periods/{p2}")).json(), cat)
    assert (p2v["carry_in"], p2v["correction_total"], p2v["close_snapshot"]["carry_out"]) == (100_000, 0, 5_000)
    # 되돌리면 +5,000원(+20,000원 아님)만 추가되어 합이 0
    assert (await client.delete(f"{BASE}/transactions/{late.json()['id']}")).status_code == 204
    n3 = _alloc((await client.get(f"{BASE}/budget-periods/{p3}")).json(), cat)
    assert (n3["correction_total"], n3["total_budget"]) == (0, 105_000)
    assert sorted(x["applied_amount"] for x in await _hist(client, transaction_id=late.json()["id"])) == [-5_000, 5_000]


async def test_D027_multi_close_already_included_in_middle_close_is_not_applied_twice(client: AsyncClient, db_session, clock):
    ids, acc, source, txs, out1 = await _w(client, db_session, clock)
    cat, p2 = ids["용돈"], out1["next_period"]["id"]
    clock(date(2027, 1, 20))
    late = await _spend(client, acc, ids, "용돈", 20_000, "2026-12-20")        # P2가 열린 동안 P1 정정 → P2에 -20,000
    assert [e["applied_amount"] for e in _evs(late.json())] == [-20_000]
    clock(date(2027, 2, 10))
    out2 = (await _rollover(client, p2, {"start_date": "2027-02-10", "end_date": "2027-03-09",
            "allocations": [{"category_id": cat, "allocated": 100_000, "protection_policy": "carryover"}]})).json()
    p3 = out2["next_period"]["id"]
    n2 = _alloc((await client.get(f"{BASE}/budget-periods/{p2}")).json(), cat)
    assert (n2["close_snapshot"]["correction_total"], n2["close_snapshot"]["carry_out"]) == (-20_000, 180_000)   # 마감 스냅샷에 J 고정
    n3 = _alloc((await client.get(f"{BASE}/budget-periods/{p3}")).json(), cat)
    assert (n3["carry_in"], n3["correction_total"], n3["total_budget"]) == (180_000, 0, 280_000)               # P3에 같은 -20,000 재반영 없음
    assert await _count(db_session, "budget_correction_entries") == 1
    # P3에서 원상복구: 살아남아야 할 증가분(+20,000)만 P3에 추가, 닫힌 원본은 그대로
    assert (await client.delete(f"{BASE}/transactions/{late.json()['id']}")).status_code == 204
    n3 = _alloc((await client.get(f"{BASE}/budget-periods/{p3}")).json(), cat)
    assert (n3["carry_in"], n3["correction_total"], n3["effective_carry_in"], n3["total_budget"]) == (180_000, 20_000, 200_000, 300_000)
    n2 = _alloc((await client.get(f"{BASE}/budget-periods/{p2}")).json(), cat)
    assert (n2["correction_total"], n2["close_snapshot"]["carry_out"]) == (-20_000, 180_000)


async def test_D027_no_target_holds_budget_not_transaction_then_recheck_reflects_once(client: AsyncClient, db_session, clock):
    ids, acc, source, txs, out = await _w(client, db_session, clock)
    cat, p2 = ids["용돈"], out["next_period"]["id"]
    clock(date(2027, 1, 15))
    ov = await client.post(f"{BASE}/budget-periods", json={"start_date": "2027-01-12", "end_date": "2027-01-20",
                           "allocations": [{"category_id": ids["식비"], "allocated": 10_000}]})
    assert ov.status_code == 201, ov.text
    lb = await _ledger_snapshot(client, db_session)
    r = await _spend(client, acc, ids, "용돈", 20_000, "2026-12-20")
    assert r.status_code == 201, r.text                                        # 거래는 저장
    ed = _evs(r.json())[0]
    assert (ed["status"], ed["hold_reason"], ed["applied_amount"], ed["target_period_id"]) == ("held", "overlapping_periods", 0, None)
    assert (await _ledger_snapshot(client, db_session))[1] == lb[1] + 1
    v = await _cview(client, source["id"], p2, cat)
    assert v["next_j"] == 0 and v["next_total"] == 200_000 and v["src_usage"] == 20_000                   # 임의 반영 0건
    held = await _hist(client, status="held")
    assert [h["id"] for h in held] == [ed["id"]]
    rc = await client.post(f"{BASE}/budget-periods/corrections/recheck", json={})
    assert rc.status_code == 200 and (rc.json()["checked"], rc.json()["applied"], rc.json()["still_held"]) == (1, 0, 1), rc.text
    assert (await _cview(client, source["id"], p2, cat))["next_j"] == 0
    assert (await client.delete(f"{BASE}/budget-periods/{ov.json()['id']}")).status_code == 204          # 원인 해결
    rc = await client.post(f"{BASE}/budget-periods/corrections/recheck", json={})
    assert (rc.json()["checked"], rc.json()["applied"], rc.json()["still_held"]) == (1, 1, 0), rc.text
    _assert_corrected(await _cview(client, source["id"], p2, cat), usage=20_000, orig_out=100_000, j=-20_000)
    rc = await client.post(f"{BASE}/budget-periods/corrections/recheck", json={})                        # 두 번째 재확인은 할 일 없음
    assert (rc.json()["checked"], rc.json()["applied"]) == (0, 0)
    _assert_corrected(await _cview(client, source["id"], p2, cat), usage=20_000, orig_out=100_000, j=-20_000)
    assert await _hist(client, status="held") == []
    assert await _count(db_session, "budget_correction_entries") == 1


async def test_D027_no_current_period_or_no_link_hold_without_guessing(client: AsyncClient, db_session, clock):
    ids, acc, source, txs, out = await _w(client, db_session, clock)
    cat, p2 = ids["용돈"], out["next_period"]["id"]
    clock(date(2027, 3, 1))                                                    # 어떤 기간에도 속하지 않는 날
    r = await _spend(client, acc, ids, "용돈", 20_000, "2026-12-20")
    assert r.status_code == 201
    assert [(e["status"], e["hold_reason"]) for e in _evs(r.json())] == [("held", "no_current_period")]
    assert (await _cview(client, source["id"], p2, cat))["next_j"] == 0
    # 확정 연결 없이 닫힌(close) 기간: 이월 경로 자체가 없으므로 보류, 이월 없는 분류는 보류 없이 자기 예산만 정정
    clock(date(2025, 12, 10))
    r = await client.post(f"{BASE}/budget-periods", json={"start_date": "2025-12-10", "end_date": "2026-01-09", "allocations": [
        {"category_id": cat, "allocated": 100_000, "protection_policy": "carryover"},
        {"category_id": ids["식비"], "allocated": 50_000, "protection_policy": "spendable"},
        {"category_id": ids["적금"], "allocated": 50_000, "protection_policy": "protected"}]})
    assert r.status_code == 201, r.text
    manual = r.json()
    assert (await client.post(f"{BASE}/budget-periods/{manual['id']}/close")).status_code == 200
    got = {}
    for name, amt in (("용돈", 20_000), ("식비", 10_000), ("적금", 5_000)):
        rr = await _spend(client, acc, ids, name, amt, "2025-12-20")
        assert rr.status_code == 201, rr.text
        got[name] = _evs(rr.json())[0]
    assert (got["용돈"]["status"], got["용돈"]["hold_reason"]) == ("held", "no_link")
    assert (got["식비"]["status"], got["식비"]["corrected_balance"]) == ("no_carry_effect", 40_000)
    assert (got["적금"]["status"], got["적금"]["corrected_balance"]) == ("no_carry_effect", 45_000)
    m = (await client.get(f"{BASE}/budget-periods/{manual['id']}")).json()
    assert all(a["correction_total"] == 0 for a in m["allocations"])           # 자동 전용·자동 반영 없음
    # 정정 이력이 걸린 배정/기간은 삭제해서 이력을 잃지 않는다
    assert (await client.delete(f"{BASE}/budget-periods/allocations/{m['allocations'][0]['id']}")).status_code == 409
    assert (await client.delete(f"{BASE}/budget-periods/{manual['id']}")).status_code == 409
    assert len((await client.get(f"{BASE}/budget-periods/{manual['id']}")).json()["allocations"]) == 3


async def test_D027_legacy_closed_rows_baseline_only_when_verified_and_never_repaired(client: AsyncClient, db_session, clock):
    from sqlalchemy import text
    ids, acc, source, txs, out = await _w(client, db_session, clock, spends=[("용돈", 20_000, "2026-12-20")])
    cat, nid = ids["용돈"], out["next_period"]["id"]
    # D027 이전 마감처럼 스냅샷이 없는 상태를 만든다
    await db_session.execute(text("DELETE FROM budget_close_snapshots"))
    await db_session.commit()
    r = await _spend(client, acc, ids, "용돈", 10_000, "2026-12-21")
    e = _evs(r.json())[0]
    assert (e["status"], e["applied_amount"], e["balance_at_close"], e["carry_out_at_close"]) == ("applied", -10_000, 80_000, 80_000)
    snap = _alloc((await client.get(f"{BASE}/budget-periods/{source['id']}")).json(), cat)["close_snapshot"]
    assert (snap["source"], snap["usage"], snap["carry_out"]) == ("baseline", 20_000, 80_000)         # 마감 스냅샷이 아닌 '정정 개시 기준'
    _assert_corrected(await _cview(client, source["id"], nid, cat), usage=30_000, orig_out=80_000, j=-10_000)

    # 기존 불일치(보낸 이월 원장이 현재 산식과 다름): 거래는 저장, 이력·수선·반영 없음
    ids2 = None
    await db_session.execute(text("DELETE FROM budget_close_snapshots"))
    await db_session.execute(text("DELETE FROM budget_correction_entries"))
    await db_session.execute(text("DELETE FROM budget_correction_events"))
    await db_session.execute(text("DELETE FROM budget_correction_operations"))
    await db_session.execute(text("UPDATE budget_allocations SET correction_total = 0"))
    await db_session.execute(text("UPDATE budget_movements SET amount = 90000 WHERE kind = 'carry_out'"))
    await db_session.commit()
    r = await _spend(client, acc, ids, "용돈", 10_000, "2026-12-22")
    assert r.status_code == 201, r.text
    e = _evs(r.json())[0]
    assert (e["status"], e["hold_reason"], e["applied_amount"]) == ("held", "legacy_unverified", 0)
    assert await _count(db_session, "budget_close_snapshots") == 0           # 소급 이력 만들지 않음
    assert await _count(db_session, "budget_correction_entries") == 0
    v = await _cview(client, source["id"], nid, cat)
    assert (v["src_carry_out"], v["next_carry_in"], v["next_j"]) == (90_000, 80_000, 0)               # 불일치 원본을 고치지 않음


async def test_D027_failures_roll_back_transaction_ledger_usage_and_corrections_together(client: AsyncClient, db_session, clock, monkeypatch):
    from app.services import budget_correction_service as corr
    from sqlalchemy.ext.asyncio import AsyncSession
    allocs = {"용돈": (100_000, "carryover"), "식비": (100_000, "carryover")}
    ids, acc, source, txs, out = await _w(client, db_session, clock, allocs=allocs, spends=[("식비", 30_000, "2026-12-20")])

    async def state():
        return (await _ledger_snapshot(client, db_session), await _budget_snapshot(client),
                await _count(db_session, "budget_correction_events"), await _count(db_session, "budget_correction_entries"),
                await _count(db_session, "budget_correction_operations"))
    before = await state()
    real = corr._process_alloc
    calls = {"n": 0}

    async def fail_second(*a, **k):
        calls["n"] += 1
        if calls["n"] == 2:
            raise RuntimeError("두 번째 분류 처리 중 실패(주입)")
        return await real(*a, **k)
    monkeypatch.setattr(corr, "_process_alloc", fail_second)
    with pytest.raises(RuntimeError):
        await client.patch(f"{BASE}/transactions/{txs[0]}", json={"category_id": ids["용돈"], "request_key": "k-fail"})
    assert calls["n"] == 2
    monkeypatch.setattr(corr, "_process_alloc", real)
    assert await state() == before
    assert (await client.get(f"{BASE}/transactions")).json()[0]["category_id"] == ids["식비"]
    # 등록 중 실패: 거래·원장·usage·정정 모두 없음
    calls["n"] = 0
    async def fail_first(*a, **k):
        raise RuntimeError("정정 처리 실패(주입)")
    monkeypatch.setattr(corr, "_process_alloc", fail_first)
    with pytest.raises(RuntimeError):
        await _spend(client, acc, ids, "용돈", 20_000, "2026-12-20", key="k-fail-2")
    monkeypatch.setattr(corr, "_process_alloc", real)
    assert await state() == before
    # 커밋 직전 실패
    real_commit = AsyncSession.commit
    boom = {"on": True}

    async def bad_commit(self):
        if boom["on"]:
            boom["on"] = False
            raise RuntimeError("커밋 실패(주입)")
        return await real_commit(self)
    monkeypatch.setattr(AsyncSession, "commit", bad_commit)
    with pytest.raises(RuntimeError):
        await client.delete(f"{BASE}/transactions/{txs[0]}")
    monkeypatch.setattr(AsyncSession, "commit", real_commit)
    assert await state() == before
    # 실패 뒤 같은 키로 순차 재전송하면 한 번만 반영된다
    ok = await _spend(client, acc, ids, "용돈", 20_000, "2026-12-20", key="k-fail-2")
    again = await _spend(client, acc, ids, "용돈", 20_000, "2026-12-20", key="k-fail-2")
    assert ok.status_code == 201 and again.status_code == 200 and again.json()["id"] == ok.json()["id"]
    assert await _count(db_session, "budget_correction_entries") == 1


async def test_D027_refund_in_current_period_counts_once_and_linked_original_stays_protected(client: AsyncClient, db_session, clock):
    ids, acc, source, txs, out = await _w(client, db_session, clock, spends=[("용돈", 20_000, "2026-12-20")])
    cat, nid = ids["용돈"], out["next_period"]["id"]
    clock(date(2027, 1, 12))
    rf = await client.post(f"{BASE}/transactions/{txs[0]}/reverse", json={"occurred_on": "2027-01-12", "amount": 5_000, "expected_remaining": 20_000})
    assert rf.status_code == 201 and rf.json()["budget_applied"] is True, rf.text
    late = await _spend(client, acc, ids, "용돈", 10_000, "2026-12-21")
    assert [e["applied_amount"] for e in _evs(late.json())] == [-10_000]
    n = _alloc((await client.get(f"{BASE}/budget-periods/{nid}")).json(), cat)
    # 100,000 + 이월 80,000 - 정정 10,000 + 환불 5,000(한 번) = 175,000
    assert (n["total_budget"], n["recognized_expense"], n["remaining"]) == (170_000, -5_000, 175_000)
    snap = len(await _hist(client))
    r = await client.patch(f"{BASE}/transactions/{txs[0]}", json={"category_id": ids["식비"]})
    assert r.status_code == 409                                                # 환불 연결 거래 단독 정정 보호 유지
    assert len(await _hist(client)) == snap


async def test_D027_history_blocks_budget_deletion_and_export_separates_original_effective_and_history(client: AsyncClient, db_session, clock):
    ids, acc, source, txs, out = await _w(client, db_session, clock, spends=[("용돈", 20_000, "2026-12-20")])
    cat = ids["용돈"]
    await _spend(client, acc, ids, "용돈", 10_000, "2026-12-21")
    ex = (await client.get(f"{BASE}/export")).json()
    by_id = {p["id"]: p for p in ex["budget_periods"]}
    src_a = by_id[source["id"]]["allocations"][0]
    nxt_a = by_id[out["next_period"]["id"]]["allocations"][0]
    assert (nxt_a["carry_in"], nxt_a["correction_total"], nxt_a["effective_budget"], nxt_a["remaining"]) == (80_000, -10_000, 170_000, 170_000)
    assert src_a["close_snapshot"]["carry_out"] == 80_000 and src_a["recognized_expense"] == 30_000
    assert [(c["status"], c["applied_amount"]) for c in ex["budget_corrections"]] == [("applied", -10_000)]
    assert all(k in nxt_a for k in ("allocated", "recognized_expense", "remaining"))                  # 기존 필드 유지
    # 확정 연결 기간은 기존 규칙대로 삭제 거절(새 이력 보호는 위 no_link 시험에서 연결 없는 기간으로 확인)
    assert (await client.delete(f"{BASE}/budget-periods/allocations/{nxt_a['id']}")).status_code == 409
    assert (await client.delete(f"{BASE}/budget-periods/{out['next_period']['id']}")).status_code == 409
    assert await _count(db_session, "budget_correction_entries") == 1


def _load_0012():
    import importlib.util
    import pathlib
    path = pathlib.Path(__file__).resolve().parents[1] / "migrations/versions/0012_budget_corrections.py"
    spec = importlib.util.spec_from_file_location("m0012", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


async def test_migration_0012_upgrade_preserves_rows_constraints_and_downgrade_guard():
    """0011 상태를 합성해 0012만 적용한다(옛 0001~0011 전체 체인은 SQLite에서 0008의 ALTER TYPE 때문에 불가)."""
    from sqlalchemy import create_engine, text
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    mod = _load_0012()
    assert (mod.revision, mod.down_revision) == ("0012", "0011")
    eng = create_engine("sqlite://")
    with eng.begin() as c:
        c.execute(text("CREATE TABLE categories (id INTEGER PRIMARY KEY, name VARCHAR(100))"))
        c.execute(text("CREATE TABLE budget_periods (id INTEGER PRIMARY KEY, start_date DATE, end_date DATE, status VARCHAR(20), "
                       "created_at DATETIME, rollover_source_id INTEGER REFERENCES budget_periods(id), "
                       "CONSTRAINT uq_budget_period_rollover_source UNIQUE (rollover_source_id))"))
        c.execute(text("CREATE TABLE budget_allocations (id INTEGER PRIMARY KEY, period_id INTEGER NOT NULL REFERENCES budget_periods(id), "
                       "category_id INTEGER NOT NULL REFERENCES categories(id), allocated BIGINT, carry_in BIGINT, protection_policy VARCHAR(20), "
                       "CONSTRAINT uq_alloc_period_category UNIQUE (period_id, category_id))"))
        c.execute(text("INSERT INTO categories VALUES (1, '용돈')"))
        c.execute(text("INSERT INTO budget_periods VALUES (1, '2026-12-10', '2027-01-09', 'closed', '2026-12-10', NULL)"))
        c.execute(text("INSERT INTO budget_periods VALUES (2, '2027-01-10', '2027-02-09', 'open', '2027-01-10', 1)"))
        c.execute(text("INSERT INTO budget_allocations VALUES (1, 1, 1, 100000, 0, 'carryover')"))
        c.execute(text("INSERT INTO budget_allocations VALUES (2, 2, 1, 100000, 80000, 'carryover')"))
        legacy = lambda: (c.execute(text("SELECT id, period_id, category_id, allocated, carry_in, protection_policy FROM budget_allocations ORDER BY id")).all(),
                          c.execute(text("SELECT id, rollover_source_id FROM budget_periods ORDER BY id")).all())
        before = legacy()
        with Operations.context(MigrationContext.configure(c)):
            mod.upgrade()
        assert legacy() == before                                              # 기존 행·원본 이월 불변
        for t in ("budget_close_snapshots", "budget_correction_operations", "budget_correction_events", "budget_correction_entries"):
            assert c.execute(text(f"SELECT COUNT(*) FROM {t}")).scalar() == 0     # 추정 이력 없음
        assert c.execute(text("SELECT correction_total FROM budget_allocations ORDER BY id")).scalars().all() == [0, 0]
    with eng.begin() as c:
        c.execute(text("INSERT INTO budget_correction_operations (request_key, operation, transaction_id, fingerprint, created_at) "
                       "VALUES ('k1', 'create', 7, 'f', '2027-01-12')"))
        with pytest.raises(Exception):                                         # 요청 키 고유 제약
            with c.begin_nested():
                c.execute(text("INSERT INTO budget_correction_operations (request_key, operation, transaction_id, fingerprint, created_at) "
                               "VALUES ('k1', 'create', 8, 'g', '2027-01-12')"))
        c.execute(text("INSERT INTO budget_correction_operations (request_key, operation, transaction_id, fingerprint, created_at) "
                       "VALUES (NULL, 'create', 9, 'h', '2027-01-12')"))
        c.execute(text("INSERT INTO budget_correction_operations (request_key, operation, transaction_id, fingerprint, created_at) "
                       "VALUES (NULL, 'create', 10, 'i', '2027-01-12')"))       # 키 없는 요청은 서로 합쳐지지 않는다
        c.execute(text("INSERT INTO budget_close_snapshots (allocation_id, period_id, category_id, allocated, carry_in, correction_total, usage, "
                       "balance, protection_policy, carry_out, source, created_at) VALUES (1, 1, 1, 100000, 0, 0, 20000, 80000, 'carryover', 80000, 'close', '2027-01-10')"))
        with pytest.raises(Exception):                                         # 배정당 스냅샷 1개
            with c.begin_nested():
                c.execute(text("INSERT INTO budget_close_snapshots (allocation_id, period_id, category_id, allocated, carry_in, correction_total, usage, "
                               "balance, protection_policy, carry_out, source, created_at) VALUES (1, 1, 1, 1, 0, 0, 0, 1, 'carryover', 1, 'close', '2027-01-10')"))
    # 새 증거가 있으면 역이관 거절, 데이터 그대로
    with pytest.raises(Exception, match="정정"):
        with eng.begin() as c, Operations.context(MigrationContext.configure(c)):
            mod.downgrade()
    with eng.begin() as c:
        assert c.execute(text("SELECT COUNT(*) FROM budget_close_snapshots")).scalar() == 1
        assert c.execute(text("SELECT COUNT(*) FROM budget_correction_operations")).scalar() == 3
        c.execute(text("UPDATE budget_allocations SET correction_total = -5000 WHERE id = 2"))
        c.execute(text("DELETE FROM budget_close_snapshots"))
        c.execute(text("DELETE FROM budget_correction_operations"))
    with pytest.raises(Exception, match="정정"):                               # 반영 합계만 남아 있어도 거절
        with eng.begin() as c, Operations.context(MigrationContext.configure(c)):
            mod.downgrade()
    with eng.begin() as c:
        c.execute(text("UPDATE budget_allocations SET correction_total = 0"))
        with Operations.context(MigrationContext.configure(c)):
            mod.downgrade()
        names = {r[0] for r in c.execute(text("SELECT name FROM sqlite_master WHERE type='table'"))}
        assert not names & {"budget_close_snapshots", "budget_correction_operations", "budget_correction_events", "budget_correction_entries"}
        assert "correction_total" not in {r[1] for r in c.execute(text("PRAGMA table_info(budget_allocations)"))}
        assert c.execute(text("SELECT id, allocated, carry_in FROM budget_allocations ORDER BY id")).all() == [(1, 100000, 0), (2, 100000, 80000)]


# ── 검수 수정: 실제 마감 원본 보호·당시 정책·연속 이월 ─────────────────────────────────────────

async def test_manual_close_snapshot_blocks_allocation_changes_and_period_delete(client: AsyncClient, db_session, clock):
    from app.models.budget import BudgetCloseSnapshot
    ids, acc, source = await _m3_setup(client, db_session, clock)
    closed = await client.post(f"{BASE}/budget-periods/{source['id']}/close")
    assert closed.status_code == 200, closed.text
    n = (await db_session.execute(select(func.count()).select_from(BudgetCloseSnapshot))).scalar_one()
    assert n == 4
    alloc = _alloc(closed.json(), ids["식비"])
    assert (await client.delete(f"{BASE}/budget-periods/{source['id']}")).status_code == 409
    assert (await client.delete(f"{BASE}/budget-periods/allocations/{alloc['id']}")).status_code == 409
    assert (await client.patch(f"{BASE}/budget-periods/allocations/{alloc['id']}", json={"allocated": 1})).status_code == 409
    r = await client.post(f"{BASE}/budget-periods/{source['id']}/allocations",
                          json={"category_id": ids["식비"], "allocated": 5})
    assert r.status_code == 409
    db_session.expire_all()
    assert (await db_session.execute(select(func.count()).select_from(BudgetCloseSnapshot))).scalar_one() == n


async def test_plain_past_period_without_close_record_is_still_editable_and_deletable(client: AsyncClient, db_session, clock):
    ids, acc, source = await _m3_setup(client, db_session, clock, spend=False)
    clock(date(2027, 3, 1))                                 # 날짜상 지난 기간이지만 마감 기록은 없다
    alloc = _alloc(source, ids["식비"])
    assert (await client.patch(f"{BASE}/budget-periods/allocations/{alloc['id']}", json={"allocated": 90_000})).status_code == 200
    assert (await client.delete(f"{BASE}/budget-periods/{source['id']}")).status_code == 204


async def test_second_consecutive_rollover_is_offered_and_accepted(client: AsyncClient, db_session, clock):
    ids, acc, source = await _m3_setup(client, db_session, clock)
    clock(date(2027, 1, 10))
    first = await _rollover(client, source["id"], _rollover_body(ids))
    assert first.status_code == 201, first.text
    nxt = first.json()["next_period"]
    clock(date(2027, 2, 10))
    listed = {p["id"]: p for p in (await client.get(f"{BASE}/budget-periods")).json()}
    assert listed[nxt["id"]]["rollover_source_id"] == source["id"]
    assert listed[nxt["id"]]["rollover_eligible"] is True, listed[nxt["id"]]["rollover_reason"]
    second = await _rollover(client, nxt["id"], _rollover_body(ids, start="2027-02-10", end="2027-03-09"))
    assert second.status_code == 201, second.text


async def test_correction_uses_the_snapshot_policy_not_the_editable_current_one(client: AsyncClient, db_session, clock):
    """마감 뒤 배정 정책이 (직접 DB 수정 등으로) 바뀌어도 정정 계산은 마감 당시 정책을 쓴다."""
    from app.models.budget import BudgetAllocation, ProtectionPolicy
    ids, acc, source = await _m3_setup(client, db_session, clock, spend=False)
    clock(date(2027, 1, 10))
    r = await _rollover(client, source["id"], _rollover_body(ids))
    assert r.status_code == 201, r.text
    src_alloc = _alloc((await client.get(f"{BASE}/budget-periods/{source['id']}")).json(), ids["용돈"])
    row = (await db_session.execute(select(BudgetAllocation).where(BudgetAllocation.id == src_alloc["id"]))).scalar_one()
    row.protection_policy = ProtectionPolicy.spendable        # 현재 값만 바꾼다(스냅샷은 carryover)
    await db_session.commit()
    tx = await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 50_000, "occurred_on": "2026-12-31", "account_id": acc, "category_id": ids["용돈"]})
    assert tx.status_code == 201, tx.text
    ev = tx.json()["budget_correction"]["events"][0]
    assert ev["carry_out_at_close"] == 200_000 and ev["corrected_carry_out"] == 150_000   # carryover 규칙(당시 정책)
