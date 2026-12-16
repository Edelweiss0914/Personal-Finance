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

    monkeypatch.setattr(budget_service, "date", FakeDate)
    monkeypatch.setattr(dashboard_service, "date", FakeDate)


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
