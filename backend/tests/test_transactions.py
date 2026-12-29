"""
T02: 삼성카드 식비 12,000원 승인
     → 소비(expense) 반영, 카드 채무 계좌 +12,000, 현금 계좌 변화 없음

T03: T02 카드대금 납부
     → 현금 계좌 -12,000, 카드 채무 계좌 -12,000, 소비/예산 변화 없음

T05: 계좌 간 350,000원 이체
     → 총 현금 유지, 수입·소비 합계 변화 없음
"""
import pytest
from datetime import date
from httpx import AsyncClient


pytestmark = pytest.mark.asyncio


async def _create_account(client: AsyncClient, name: str, kind: str, opening: int = 0) -> int:
    r = await client.post("/api/v1/accounts", json={
        "name": name, "kind": kind,
        "opening_balance": opening, "opening_date": "2026-12-01"
    })
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _balance(client: AsyncClient, account_id: int) -> int:
    r = await client.get("/api/v1/accounts")
    assert r.status_code == 200
    for acc in r.json():
        if acc["id"] == account_id:
            return acc["balance"]
    raise AssertionError(f"account {account_id} not found")


async def _expense_count(client: AsyncClient) -> int:
    r = await client.get("/api/v1/transactions")
    assert r.status_code == 200
    return sum(1 for t in r.json() if t["kind"] == "expense")


# ── T02 ──────────────────────────────────────────────────────────────────────

async def test_T02_card_expense(client: AsyncClient):
    """Card expense: card liability increases, cash unchanged."""
    cash_id = await _create_account(client, "KB국민", "checking", 500_000)
    card_id = await _create_account(client, "삼성카드 채무", "card", 0)

    # Card expense: account_id = card liability account (debt increases = negative ledger on card)
    # We model card expense as expense kind, account_id = card_id (liability increases)
    r = await client.post("/api/v1/transactions", json={
        "kind": "expense",
        "amount": 12_000,
        "occurred_on": "2026-12-12",
        "account_id": card_id,
        "merchant": "식당",
    })
    assert r.status_code == 201

    cash_balance = await _balance(client, cash_id)
    card_balance = await _balance(client, card_id)

    assert cash_balance == 500_000, "현금 변화 없음"
    assert card_balance == -12_000, "카드 채무 증가 (음수)"
    assert await _expense_count(client) == 1, "소비 1건"


# ── T03 ──────────────────────────────────────────────────────────────────────

async def test_T03_card_payment(client: AsyncClient):
    """Card payment: cash -12000, card liability +12000 (debt reduced), no new expense."""
    cash_id = await _create_account(client, "KB국민", "checking", 500_000)
    card_id = await _create_account(client, "삼성카드 채무", "card", 0)

    # First: card expense
    await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": 12_000, "occurred_on": "2026-12-12",
        "account_id": card_id,
    })

    expense_count_before = await _expense_count(client)

    # Then: pay card bill
    r = await client.post("/api/v1/transactions", json={
        "kind": "card_payment",
        "amount": 12_000,
        "occurred_on": "2026-12-13",
        "from_account_id": cash_id,
        "card_account_id": card_id,
    })
    assert r.status_code == 201

    cash_balance = await _balance(client, cash_id)
    card_balance = await _balance(client, card_id)
    expense_count_after = await _expense_count(client)

    assert cash_balance == 488_000, "현금 12,000 감소"
    assert card_balance == 0, "카드 채무 소멸"
    assert expense_count_after == expense_count_before, "소비 건수 변화 없음 (card_payment는 expense 아님)"


# ── T05 ──────────────────────────────────────────────────────────────────────

async def test_T05_internal_transfer(client: AsyncClient):
    """Internal transfer: total cash unchanged, no income/expense created."""
    kb_id = await _create_account(client, "KB국민", "checking", 2_000_000)
    toss_id = await _create_account(client, "토스", "checking", 0)

    r = await client.post("/api/v1/transfers", json={
        "amount": 350_000,
        "occurred_on": "2026-12-11",
        "from_account_id": kb_id,
        "to_account_id": toss_id,
    })
    assert r.status_code == 201

    kb_bal = await _balance(client, kb_id)
    toss_bal = await _balance(client, toss_id)

    assert kb_bal + toss_bal == 2_000_000, "총 잔액 불변"
    assert kb_bal == 1_650_000
    assert toss_bal == 350_000

    # No income or expense created
    r2 = await client.get("/api/v1/transactions")
    txs = r2.json()
    assert all(t["kind"] == "internal_transfer" for t in txs), "수입·소비 없음"


# ── A: 카드 납부 중복 제거 (PLAN R1, P0-1) ─────────────────────────────────────

async def _seed_category(db_session, name: str = "식비") -> int:
    from app.models.category import Category
    cat = Category(name=name, kind="expense")
    db_session.add(cat)
    await db_session.commit()
    await db_session.refresh(cat)
    return cat.id


async def _make_budget(client: AsyncClient, cat_id: int, allocated: int = 30_000,
                       start: str = "2026-12-10", end: str = "2027-01-09") -> dict:
    r = await client.post("/api/v1/budget-periods", json={
        "start_date": start, "end_date": end,
        "allocations": [{"category_id": cat_id, "allocated": allocated}],
    })
    assert r.status_code == 201, r.text
    return r.json()


async def _recognized(client: AsyncClient, period_id: int) -> int:
    r = await client.get(f"/api/v1/budget-periods/{period_id}")
    assert r.status_code == 200
    return sum(a["recognized_expense"] for a in r.json()["allocations"])


async def _usage_movements(client: AsyncClient, period_id: int) -> list[dict]:
    r = await client.get(f"/api/v1/budget-periods/{period_id}")
    return [m for a in r.json()["allocations"] for m in a["movements"] if m["kind"] == "usage"]


async def test_A_R1_card_payment_not_counted_as_spending(client: AsyncClient, db_session):
    """R1: 승인 12,000 → 같은 분류 부분납부 5,000 → 잔액 7,000. 소비·예산 사용은 12,000 고정."""
    cat_id = await _seed_category(db_session)
    cash_id = await _create_account(client, "현금계좌", "checking", 100_000)
    card_id = await _create_account(client, "카드채무", "card", 0)
    period = await _make_budget(client, cat_id)
    pid = period["id"]

    r = await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": 12_000, "occurred_on": "2026-12-12",
        "account_id": card_id, "category_id": cat_id,
    })
    assert r.status_code == 201
    assert await _balance(client, cash_id) == 100_000
    assert await _balance(client, card_id) == -12_000
    assert await _recognized(client, pid) == 12_000

    r = await client.post("/api/v1/transactions", json={
        "kind": "card_payment", "amount": 5_000, "occurred_on": "2026-12-13",
        "from_account_id": cash_id, "card_account_id": card_id, "category_id": cat_id,
    })
    assert r.status_code == 201
    pay1 = r.json()["id"]
    assert await _balance(client, cash_id) == 95_000
    assert await _balance(client, card_id) == -7_000
    assert await _recognized(client, pid) == 12_000, "분류가 있는 부분납부가 예산 사용을 늘리면 안 됨"

    r = await client.post("/api/v1/transactions", json={
        "kind": "card_payment", "amount": 7_000, "occurred_on": "2026-12-14",
        "from_account_id": cash_id, "card_account_id": card_id, "category_id": cat_id,
    })
    assert r.status_code == 201
    assert await _balance(client, cash_id) == 88_000
    assert await _balance(client, card_id) == 0
    assert await _recognized(client, pid) == 12_000

    # 분류 편집 후에도 납부는 예산 사용을 만들지 않는다 (재연결 경로)
    r = await client.patch(f"/api/v1/transactions/{pay1}", json={"category_id": cat_id})
    assert r.status_code == 200
    assert await _recognized(client, pid) == 12_000
    assert len(await _usage_movements(client, pid)) == 1


async def test_A_payment_in_next_period_has_no_usage(client: AsyncClient, db_session):
    """다음 기간에 분류가 있는 납부만 있으면 그 기간의 예산 사용은 0."""
    cat_id = await _seed_category(db_session)
    cash_id = await _create_account(client, "현금계좌", "checking", 100_000)
    card_id = await _create_account(client, "카드채무", "card", 0)
    # 두 기간 모두 기준일(오늘) 이전 또는 진행 중이어야 자동 연결 대상이 된다
    p_now = await _make_budget(client, cat_id, start="2026-11-10", end="2026-12-09")
    p_next = await _make_budget(client, cat_id, start="2026-12-10", end="2027-01-09")

    await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": 12_000, "occurred_on": "2026-11-20",
        "account_id": card_id, "category_id": cat_id,
    })
    r = await client.post("/api/v1/transactions", json={
        "kind": "card_payment", "amount": 12_000, "occurred_on": "2026-12-12",
        "from_account_id": cash_id, "card_account_id": card_id, "category_id": cat_id,
    })
    assert r.status_code == 201
    assert await _recognized(client, p_now["id"]) == 12_000
    assert await _recognized(client, p_next["id"]) == 0


async def test_A_internal_transfer_with_category_has_no_usage(client: AsyncClient, db_session):
    cat_id = await _seed_category(db_session)
    a = await _create_account(client, "A", "checking", 100_000)
    b = await _create_account(client, "B", "checking", 0)
    p = await _make_budget(client, cat_id)
    r = await client.post("/api/v1/transactions", json={
        "kind": "internal_transfer", "amount": 10_000, "occurred_on": "2026-12-12",
        "from_account_id": a, "to_account_id": b, "category_id": cat_id,
    })
    assert r.status_code == 201
    assert await _recognized(client, p["id"]) == 0


async def test_A_expense_category_edit_relinks_once(client: AsyncClient, db_session):
    """정상 지출의 분류 편집은 기존 연결을 지우고 한 번만 다시 연결한다."""
    cat_id = await _seed_category(db_session)
    cash_id = await _create_account(client, "현금계좌", "checking", 100_000)
    p = await _make_budget(client, cat_id)
    r = await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": 4_000, "occurred_on": "2026-12-12", "account_id": cash_id,
    })
    tx_id = r.json()["id"]
    assert await _recognized(client, p["id"]) == 0
    for _ in range(2):
        r = await client.patch(f"/api/v1/transactions/{tx_id}", json={"category_id": cat_id})
        assert r.status_code == 200
        assert await _recognized(client, p["id"]) == 4_000
    assert len(await _usage_movements(client, p["id"])) == 1


# ── A 후속 1: 기간·배정 없음 / 모호한 중복 배정 ─────────────────────────────────

async def _ledger_total(client: AsyncClient, tx_id: int) -> list[int]:
    r = await client.get("/api/v1/transactions", params={"limit": 500})
    return [e["signed_amount"] for t in r.json() if t["id"] == tx_id for e in t["ledger_entries"]]


async def test_A1_no_period_or_no_allocation_keeps_transaction_without_usage(client: AsyncClient, db_session):
    from app.models.category import Category
    cat_id = await _seed_category(db_session)
    other = Category(name="기타", kind="expense")
    db_session.add(other)
    await db_session.commit()
    await db_session.refresh(other)
    cash_id = await _create_account(client, "현금계좌", "checking", 100_000)
    # 기간 없음
    r = await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": 1_000, "occurred_on": "2026-12-12",
        "account_id": cash_id, "category_id": cat_id})
    assert r.status_code == 201
    assert await _ledger_total(client, r.json()["id"]) == [-1_000]
    # 기간은 있으나 해당 분류 배정 없음
    p = await _make_budget(client, other.id)
    r = await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": 2_000, "occurred_on": "2026-12-12",
        "account_id": cash_id, "category_id": cat_id})
    assert r.status_code == 201
    assert await _ledger_total(client, r.json()["id"]) == [-2_000]
    assert await _usage_movements(client, p["id"]) == []


async def _drop_unique_allocation_constraint(db_session):
    """테스트 전용: 제약이 없는 과거 자료 상태를 메모리 SQLite에서 재현한다."""
    import re
    from sqlalchemy import text
    sql = (await db_session.execute(text(
        "SELECT sql FROM sqlite_master WHERE name='budget_allocations'"))).scalar_one()
    new_sql = re.sub(r",\s*CONSTRAINT uq_alloc_period_category UNIQUE \([^)]*\)", "", sql)
    assert new_sql != sql, "unique constraint not found in DDL"
    await db_session.execute(text("CREATE TABLE _alloc_copy AS SELECT * FROM budget_allocations"))
    await db_session.execute(text("DROP TABLE budget_allocations"))
    await db_session.execute(text(new_sql))
    await db_session.execute(text("INSERT INTO budget_allocations SELECT * FROM _alloc_copy"))
    await db_session.execute(text("DROP TABLE _alloc_copy"))
    await db_session.commit()


async def test_A1_ambiguous_duplicate_allocation_rejects_with_full_rollback(client: AsyncClient, db_session):
    from app.models.budget import BudgetAllocation
    cat_id = await _seed_category(db_session)
    cash_id = await _create_account(client, "현금계좌", "checking", 100_000)
    p = await _make_budget(client, cat_id)
    # 정상 지출 1건을 먼저 연결해 둔다 (편집 거부 시 보존 대상)
    ok = await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": 4_000, "occurred_on": "2026-12-12",
        "account_id": cash_id, "category_id": cat_id})
    ok_id = ok.json()["id"]
    plain = await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": 3_000, "occurred_on": "2026-12-12", "account_id": cash_id})
    plain_id = plain.json()["id"]
    assert len(await _usage_movements(client, p["id"])) == 1

    await _drop_unique_allocation_constraint(db_session)
    db_session.add(BudgetAllocation(period_id=p["id"], category_id=cat_id, allocated=5_000,
                                    carry_in=0, protection_policy="spendable"))
    await db_session.commit()

    before = (await client.get("/api/v1/transactions", params={"limit": 500})).json()
    # 생성 거부: 새 거래·분개 없음
    r = await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": 1_500, "occurred_on": "2026-12-12",
        "account_id": cash_id, "category_id": cat_id})
    assert r.status_code == 409, r.text
    after = (await client.get("/api/v1/transactions", params={"limit": 500})).json()
    assert len(after) == len(before)
    # 편집 거부: 분류·원장·기존 usage 보존
    r = await client.patch(f"/api/v1/transactions/{plain_id}", json={"category_id": cat_id})
    assert r.status_code == 409, r.text
    tx = next(t for t in (await client.get("/api/v1/transactions", params={"limit": 500})).json() if t["id"] == plain_id)
    assert tx["category_id"] is None and [e["signed_amount"] for e in tx["ledger_entries"]] == [-3_000]
    # 메모만 편집은 사용 기록을 건드리지 않으므로(재연결 판정 없음) 중복 배정이어도 저장되고 사용 기록은 그대로
    r = await client.patch(f"/api/v1/transactions/{ok_id}", json={"memo": "x"})
    assert r.status_code == 200, r.text
    # 분류를 실제로 바꾸는 편집은 모호한 배정을 고르지 않고 거부
    r = await client.patch(f"/api/v1/transactions/{ok_id}", json={"category_id": cat_id})
    assert r.status_code == 200, r.text            # 같은 분류 재전송 = 변경 없음
    movs = await _usage_movements(client, p["id"])
    assert len(movs) == 1 and movs[0]["transaction_id"] == ok_id


# ── M1-3: 원거래에 연결하는 취소·환불 (모든 금액·계좌는 합성 예시) ─────────────────

from datetime import timedelta

from app.core.business_date import korea_today
TODAY = korea_today()


def _d(offset: int = 0) -> str:
    return (TODAY + timedelta(days=offset)).isoformat()


async def _open_budget(client, cat_id: int, allocated: int = 100_000) -> dict:
    """오늘을 포함하는 진행 중 기간 (오늘 -3일 ~ +25일)."""
    return await _make_budget(client, cat_id, allocated=allocated, start=_d(-3), end=_d(25))


async def _tx(client, tx_id: int) -> dict:
    r = await client.get("/api/v1/transactions", params={"limit": 500})
    return next(t for t in r.json() if t["id"] == tx_id)


async def _all_txs(client) -> list[dict]:
    return (await client.get("/api/v1/transactions", params={"limit": 500})).json()


async def _spend(client, account_id: int, amount: int, cat_id: int | None = None, day: str | None = None) -> int:
    body = {"kind": "expense", "amount": amount, "occurred_on": day or _d(), "account_id": account_id}
    if cat_id:
        body["category_id"] = cat_id
    r = await client.post("/api/v1/transactions", json=body)
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _refund(client, tx_id: int, **body):
    body.setdefault("occurred_on", _d())
    return await client.post(f"/api/v1/transactions/{tx_id}/reverse", json=body)


async def _snapshot(client, *account_ids: int) -> tuple:
    txs = await _all_txs(client)
    return (
        len(txs),
        tuple(sorted((t["id"], t["status"], t["amount"], tuple(e["signed_amount"] for e in t["ledger_entries"])) for t in txs)),
        tuple([await _balance(client, a) for a in account_ids]),
    )


async def _dash_period(client) -> dict:
    r = await client.get("/api/v1/dashboard")
    assert r.status_code == 200, r.text
    return r.json()["current_period"]


# 인수 1: 같은 달·같은 진행 중 기간의 전액취소
async def test_M13_1_full_cancel_cash_restores_balance_and_zeroes_spending(client, db_session):
    cat_id = await _seed_category(db_session)
    cash = await _create_account(client, "체크", "checking", 100_000)
    p = await _open_budget(client, cat_id)
    tx_id = await _spend(client, cash, 30_000, cat_id)
    other_id = await _spend(client, cash, 5_000, cat_id)
    assert await _balance(client, cash) == 65_000
    assert await _recognized(client, p["id"]) == 35_000

    r = await _refund(client, tx_id)
    assert r.status_code == 201, r.text
    row = r.json()
    assert row["amount"] == 30_000 and row["original_id"] == tx_id
    assert row["occurred_on"] == _d()
    assert [e["signed_amount"] for e in row["ledger_entries"]] == [30_000]

    assert await _balance(client, cash) == 95_000
    orig = await _tx(client, tx_id)
    assert orig["status"] == "cancelled" and orig["amount"] == 30_000
    assert [e["signed_amount"] for e in orig["ledger_entries"]] == [-30_000]  # 원장 유지
    assert orig["refunded_amount"] == 30_000 and orig["remaining_refundable"] == 0 and orig["net_amount"] == 0
    # 예산: 해당 사용액만 0, 다른 사용액은 그대로
    assert await _recognized(client, p["id"]) == 5_000
    # M1-4: 원거래 사용 행은 보존하고 환불 행에 연결된 음수 사용이 생긴다 (순사용액은 종전과 동일)
    movs = await _usage_movements(client, p["id"])
    assert sorted((m["transaction_id"], m["amount"]) for m in movs) == sorted(
        [(tx_id, 30_000), (other_id, 5_000), (row["id"], -30_000)])
    # 기간 요약: 환불 행이 양수 소비나 수입으로 더해지지 않는다
    summ = await _dash_period(client)
    assert summ["total_expense"] == 5_000 and summ["total_income"] == 0
    assert summ["unconfirmed_cancelled_count"] == 0
    # 연결 이력
    hist = (await client.get(f"/api/v1/transactions/{tx_id}/refunds")).json()
    assert [(h["id"], h["amount"], h["original_id"]) for h in hist] == [(row["id"], 30_000, tx_id)]
    assert (await client.get("/api/v1/transactions/99999/refunds")).status_code == 404


# 인수 2: 카드 부분환불은 카드 채무만 줄인다 / 체크·현금도 원래 계좌만 복구
async def test_M13_2_partial_refund_card_and_cash(client, db_session):
    cat_id = await _seed_category(db_session)
    cash = await _create_account(client, "현금계좌", "checking", 100_000)
    card = await _create_account(client, "카드채무", "card", 0)
    p = await _open_budget(client, cat_id)
    card_tx = await _spend(client, card, 30_000, cat_id)
    assert await _balance(client, card) == -30_000

    r = await _refund(client, card_tx, amount=10_000, expected_remaining=30_000, occurred_on=_d())
    assert r.status_code == 201, r.text
    assert await _balance(client, card) == -20_000
    assert await _balance(client, cash) == 100_000
    orig = await _tx(client, card_tx)
    assert orig["status"] == "partial_refund" and orig["amount"] == 30_000
    assert orig["refunded_amount"] == 10_000 and orig["remaining_refundable"] == 20_000
    assert orig["net_amount"] == 20_000
    assert await _recognized(client, p["id"]) == 20_000
    assert (await _dash_period(client))["total_expense"] == 20_000
    row = r.json()
    assert row["original_id"] == card_tx and row["amount"] == 10_000 and row["occurred_on"] == _d()

    cash_tx = await _spend(client, cash, 7_000, cat_id)
    r = await _refund(client, cash_tx, amount=2_000, expected_remaining=7_000)
    assert r.status_code == 201, r.text
    assert await _balance(client, cash) == 100_000 - 7_000 + 2_000
    assert await _balance(client, card) == -20_000
    assert (await _tx(client, cash_tx))["net_amount"] == 5_000
    assert await _recognized(client, p["id"]) == 25_000
    assert (await _dash_period(client))["total_expense"] == 25_000


# 인수 3: 순차 재전송 / 새 잔여액 확인 후 별개 환불 / 초과 / 재취소 / 단독 편집·삭제 차단
async def test_M13_3_resend_new_confirmation_overrefund_and_protection(client, db_session):
    cat_id = await _seed_category(db_session)
    cash = await _create_account(client, "체크", "checking", 100_000)
    p = await _open_budget(client, cat_id)
    tx_id = await _spend(client, cash, 30_000, cat_id)

    body = dict(amount=10_000, expected_remaining=30_000)
    first = await _refund(client, tx_id, **body)
    assert first.status_code == 201
    snap = await _snapshot(client, cash)
    rec = await _recognized(client, p["id"])
    again = await _refund(client, tx_id, **body)  # 같은 확인 잔여액 재전송
    assert again.status_code == 409, again.text
    assert await _snapshot(client, cash) == snap and await _recognized(client, p["id"]) == rec

    # 이미 부분환불된 원거래는 확인 잔여액 없이 처리하지 않는다
    assert (await _refund(client, tx_id)).status_code in (409, 422)
    assert (await _refund(client, tx_id, amount=1_000)).status_code in (409, 422)
    assert await _snapshot(client, cash) == snap

    second = await _refund(client, tx_id, amount=10_000, expected_remaining=20_000)
    assert second.status_code == 201, second.text
    orig = await _tx(client, tx_id)
    assert orig["refunded_amount"] == 20_000 and orig["remaining_refundable"] == 10_000 and orig["net_amount"] == 10_000
    assert len((await client.get(f"/api/v1/transactions/{tx_id}/refunds")).json()) == 2

    snap = await _snapshot(client, cash)
    over = await _refund(client, tx_id, amount=10_001, expected_remaining=10_000)
    assert over.status_code == 422, over.text
    assert await _snapshot(client, cash) == snap

    final = await _refund(client, tx_id, expected_remaining=10_000)  # 남은 전액
    assert final.status_code == 201 and final.json()["amount"] == 10_000
    orig = await _tx(client, tx_id)
    assert orig["status"] == "cancelled" and orig["net_amount"] == 0 and orig["remaining_refundable"] == 0
    assert await _balance(client, cash) == 100_000
    assert await _recognized(client, p["id"]) == 0

    # 완료 원거래 재취소 / 환불 행 재취소 / 연결 기록 단독 편집·삭제
    snap = await _snapshot(client, cash)
    assert (await _refund(client, tx_id)).status_code == 409
    for rid in (first.json()["id"], second.json()["id"], final.json()["id"]):
        assert (await _refund(client, rid)).status_code == 409
        assert (await client.patch(f"/api/v1/transactions/{rid}", json={"memo": "x"})).status_code == 409
        assert (await client.delete(f"/api/v1/transactions/{rid}")).status_code == 409
    assert (await client.patch(f"/api/v1/transactions/{tx_id}", json={"memo": "x"})).status_code == 409
    assert (await client.delete(f"/api/v1/transactions/{tx_id}")).status_code == 409
    assert await _snapshot(client, cash) == snap
    # 미연결 일반 거래의 편집·삭제는 유지
    plain = await _spend(client, cash, 1_000)
    assert (await client.patch(f"/api/v1/transactions/{plain}", json={"memo": "ok"})).status_code == 200
    assert (await client.delete(f"/api/v1/transactions/{plain}")).status_code == 204


# 인수 4: 잘못된 입력은 거절하고 아무것도 저장하지 않는다
async def test_M13_4_invalid_requests_leave_nothing_saved(client, db_session):
    cat_id = await _seed_category(db_session)
    cash = await _create_account(client, "체크", "checking", 100_000)
    other = await _create_account(client, "다른계좌", "checking", 0)
    p = await _open_budget(client, cat_id)
    tx_id = await _spend(client, cash, 30_000, cat_id)
    snap = await _snapshot(client, cash, other)

    for bad in (0, -5, 1.5, "abc", True):
        r = await _refund(client, tx_id, amount=bad, expected_remaining=30_000)
        assert r.status_code == 422, (bad, r.text)
    for bad_day in ("2026-02-30", "내일", ""):
        assert (await _refund(client, tx_id, occurred_on=bad_day, amount=1_000)).status_code == 422
    assert (await _refund(client, tx_id, amount=1_000, expected_remaining=-1)).status_code == 422
    assert (await _refund(client, 99_999, amount=1_000)).status_code == 404
    # 확인 잔여액 불일치
    assert (await _refund(client, tx_id, amount=1_000, expected_remaining=29_999)).status_code == 409
    # 원거래보다 이른 환불일
    assert (await _refund(client, tx_id, amount=1_000, occurred_on=_d(-1))).status_code == 422
    # 원장이 어긋난 원거래 (테스트 전용: 원장 금액을 바꿔 둔다)
    from sqlalchemy import text
    bad_id = await _spend(client, cash, 4_000)
    await db_session.execute(text("UPDATE ledger_entries SET signed_amount=-3999 WHERE transaction_id=:i"), {"i": bad_id})
    await db_session.commit()
    snap_bad = await _snapshot(client, cash, other)
    assert (await _refund(client, bad_id)).status_code == 409
    assert await _snapshot(client, cash, other) == snap_bad
    snap2 = await _snapshot(client, cash, other)
    assert snap2[0] == snap[0] + 1 and await _recognized(client, p["id"]) == 30_000
    assert (await _tx(client, tx_id))["status"] == "normal"

    # 정정된 입력으로 다시 처리할 수 있다
    ok = await _refund(client, tx_id, amount=1_000, expected_remaining=30_000)
    assert ok.status_code == 201


async def test_M13_4_cross_month_and_cross_period_now_allowed_but_closed_and_overlap_rejected(client, db_session, frozen_today):
    # M1-4: 이전에 일괄 거절하던 교차 달·교차 급여기간은 정상 허용, 마감·겹침·진행 중 아님은 별도 거절 조건
    cat_id = await _seed_category(db_session)
    cash = await _create_account(client, "체크", "checking", 100_000)

    # 월만 다름 (기간 없음): 11/30 지출 → 12/01 환불 — 허용, 예산 사용은 만들지 않음
    t1 = await _spend(client, cash, 3_000, day="2026-11-30")
    r = await _refund(client, t1, occurred_on="2026-12-01", amount=1_000, expected_remaining=3_000)
    assert r.status_code == 201, r.text
    assert r.json()["budget_applied"] is False and r.json()["occurred_on"] == "2026-12-01"
    # 같은 달·기간 없음도 기존대로 허용
    t2 = await _spend(client, cash, 3_000, day="2026-11-10")
    assert (await _refund(client, t2, occurred_on="2026-11-12", amount=1_000, expected_remaining=3_000)).status_code == 201

    # 환불일 자체가 마감된 기간: 사유 안내 후 저장하지 않음
    pc = await _make_budget(client, cat_id, start="2026-10-01", end="2026-10-31")
    t3 = await _spend(client, cash, 3_000, cat_id, day="2026-10-05")
    snap = await _snapshot(client, cash)
    r = await _refund(client, t3, occurred_on="2026-10-06", amount=1_000, expected_remaining=3_000)
    assert r.status_code == 409 and "마감" in r.json()["detail"], r.text
    assert await _snapshot(client, cash) == snap and await _recognized(client, pc["id"]) == 3_000

    # 급여주기만 다름 (같은 달): 원지출만 마감, 환불일이 유일한 열린 기간이면 허용
    pa = await _make_budget(client, cat_id, start="2026-12-01", end="2026-12-04")
    pb = await _make_budget(client, cat_id, start="2026-12-05", end="2026-12-31")
    t4 = await _spend(client, cash, 6_000, cat_id, day="2026-12-03")
    r = await _refund(client, t4, occurred_on="2026-12-06", amount=1_000, expected_remaining=6_000)
    assert r.status_code == 201, r.text
    assert await _recognized(client, pa["id"]) == 6_000 and await _recognized(client, pb["id"]) == -1_000

    # 겹쳐 모호한 기간
    await _make_budget(client, cat_id, start="2026-12-20", end="2026-12-28")
    t5 = await _spend(client, cash, 2_000, day="2026-12-22")
    snap = await _snapshot(client, cash)
    r = await _refund(client, t5, occurred_on="2026-12-23", amount=500, expected_remaining=2_000)
    assert r.status_code == 409 and "겹" in r.json()["detail"], r.text
    assert await _snapshot(client, cash) == snap


# 인수 5: 수입·이체·카드대금은 전액취소만, 소비/예산에 영향 없음
async def test_M13_5_income_transfer_card_payment_full_cancel_only(client, db_session):
    cat_id = await _seed_category(db_session)
    a = await _create_account(client, "A", "checking", 100_000)
    b = await _create_account(client, "B", "checking", 0)
    card = await _create_account(client, "카드", "card", 0)
    p = await _open_budget(client, cat_id)
    exp = await _spend(client, card, 12_000, cat_id)
    base_rec = await _recognized(client, p["id"])

    inc = (await client.post("/api/v1/transactions", json={
        "kind": "income", "amount": 50_000, "occurred_on": _d(), "account_id": a})).json()["id"]
    assert (await _dash_period(client))["total_income"] == 50_000
    assert (await _refund(client, inc, amount=10_000, expected_remaining=50_000)).status_code == 422
    r = await _refund(client, inc, expected_remaining=50_000)
    assert r.status_code == 201 and r.json()["kind"] == "income"
    assert await _balance(client, a) == 100_000
    assert (await _dash_period(client))["total_income"] == 0
    assert (await _tx(client, inc))["net_amount"] == 0

    tr = (await client.post("/api/v1/transfers", json={
        "amount": 20_000, "occurred_on": _d(), "from_account_id": a, "to_account_id": b})).json()["id"]
    assert (await _refund(client, tr, amount=5_000)).status_code == 422
    r = await _refund(client, tr)
    assert r.status_code == 201
    assert sorted(e["signed_amount"] for e in r.json()["ledger_entries"]) == [-20_000, 20_000]
    assert (await _balance(client, a), await _balance(client, b)) == (100_000, 0)

    pay = (await client.post("/api/v1/transactions", json={
        "kind": "card_payment", "amount": 12_000, "occurred_on": _d(),
        "from_account_id": a, "card_account_id": card, "category_id": cat_id})).json()["id"]
    assert (await _balance(client, a), await _balance(client, card)) == (88_000, 0)
    r = await _refund(client, pay)
    assert r.status_code == 201
    assert sorted(e["signed_amount"] for e in r.json()["ledger_entries"]) == [-12_000, 12_000]
    assert (await _balance(client, a), await _balance(client, card)) == (100_000, -12_000)

    assert await _recognized(client, p["id"]) == base_rec == 12_000
    assert (await _dash_period(client))["total_expense"] == 12_000
    assert (await _tx(client, exp))["status"] == "normal"


# 인수 6: 페이지 제한과 무관한 서버 순액 / 미연결 옛 취소는 0원으로 확정하지 않음
async def test_M13_6_paging_independent_net_and_unlinked_legacy_cancel(client, db_session):
    from app.models.transaction import Transaction, LedgerEntry, TransactionKind, TransactionStatus
    from datetime import datetime, timezone
    cat_id = await _seed_category(db_session)
    cash = await _create_account(client, "체크", "checking", 1_000_000)
    ids = [await _spend(client, cash, 10_000 * (i + 1), cat_id) for i in range(4)]
    for i, tid in enumerate(ids[:3]):
        assert (await _refund(client, tid, amount=1_000, expected_remaining=10_000 * (i + 1))).status_code == 201
    expected_net = {tid: 10_000 * (i + 1) - (1_000 if i < 3 else 0) for i, tid in enumerate(ids)}

    seen: dict[int, dict] = {}
    for offset in range(0, 20, 2):  # 한 페이지 2건씩
        page = (await client.get("/api/v1/transactions", params={"limit": 2, "offset": offset})).json()
        for t in page:
            seen[t["id"]] = t
    for tid, net in expected_net.items():
        assert seen[tid]["net_amount"] == net
    assert sum(t["net_amount"] for t in seen.values() if t["kind"] == "expense") == sum(expected_net.values())
    assert all(t["net_amount"] == 0 for t in seen.values() if t["original_id"] is not None)
    assert (await _dash_period_or_none(client, cat_id))["total_expense"] == sum(expected_net.values())

    # 미연결 옛 취소 (옛 reverse가 남긴 형태): 자동 연결·정정·0원 확정 없음
    old = Transaction(kind=TransactionKind.expense, amount=7_000, occurred_on=TODAY, merchant="옛",
                      memo="취소/환불 — 원거래 #1", status=TransactionStatus.cancelled,
                      created_at=datetime.now(timezone.utc))
    db_session.add(old)
    await db_session.flush()
    db_session.add(LedgerEntry(transaction_id=old.id, account_id=cash, signed_amount=7_000))
    await db_session.commit()
    old_id = old.id
    row = await _tx(client, old_id)
    assert row["original_id"] is None and row["status"] == "cancelled"
    assert row["unconfirmed_cancel"] is True
    assert (await _balance(client, cash)) == 1_000_000 - 100_000 + 3_000 + 7_000
    summ = await _dash_period(client)
    assert summ["unconfirmed_cancelled_count"] == 1 and summ["totals_unconfirmed"] is True
    assert summ["total_expense"] == sum(expected_net.values())  # 미확정 행은 확정 합계에서 분리
    assert (await _refund(client, old_id)).status_code == 409
    # 미연결 일반 거래 편집·삭제는 유지
    assert (await client.patch(f"/api/v1/transactions/{old_id}", json={"memo": "정리"})).status_code == 200


async def _dash_period_or_none(client, cat_id):
    # 대시보드는 진행 중 기간이 있어야 요약을 준다
    await _open_budget(client, cat_id)
    return await _dash_period(client)


# 한 트랜잭션: 저장 도중 실패하면 원장·상태·링크·예산이 모두 되돌아간다
async def test_M13_atomic_rollback_on_failure(client, db_session, monkeypatch):
    from app.services import transaction_service as svc
    cat_id = await _seed_category(db_session)
    cash = await _create_account(client, "체크", "checking", 100_000)
    p = await _open_budget(client, cat_id)
    tx_id = await _spend(client, cash, 30_000, cat_id)
    snap = await _snapshot(client, cash)

    async def boom(*a, **k):
        raise RuntimeError("synthetic failure")

    monkeypatch.setattr(svc, "_apply_refund_budget", boom)
    with pytest.raises(RuntimeError):
        await _refund(client, tx_id, amount=10_000, expected_remaining=30_000)
    monkeypatch.undo()
    assert await _snapshot(client, cash) == snap
    assert await _recognized(client, p["id"]) == 30_000
    assert (await _tx(client, tx_id))["status"] == "normal"
    assert (await client.get(f"/api/v1/transactions/{tx_id}/refunds")).json() == []


# ── M1-4: 교차 달·교차 급여기간 환불 (날짜 고정 2026-12-16, 금액·계좌는 모두 합성 예시) ─────────

@pytest.fixture
def frozen_today(monkeypatch):
    """예산 기간 상태(진행 중/마감)와 대시보드 기준일을 2026-12-16으로 고정한다."""
    from app.services import budget_service, dashboard_service

    class FakeDate(date):
        @classmethod
        def today(cls):
            return date(2026, 12, 16)

    monkeypatch.setattr(budget_service, "_today", FakeDate.today)
    monkeypatch.setattr(dashboard_service, "korea_today", FakeDate.today)


async def _period(client, period_id: int) -> dict:
    r = await client.get(f"/api/v1/budget-periods/{period_id}")
    assert r.status_code == 200
    return r.json()


async def _usage(client, period_id: int) -> list[tuple[int | None, int]]:
    return sorted((m["transaction_id"], m["amount"]) for m in await _usage_movements(client, period_id))


async def _nets(db_session, start: str, end: str) -> tuple[int, int, int]:
    from app.services.transaction_service import net_totals
    return await net_totals(db_session, date.fromisoformat(start), date.fromisoformat(end))


async def _two_periods(client, cat_id: int):
    p1 = await _make_budget(client, cat_id, 100_000, start="2026-11-10", end="2026-12-09")  # 날짜상 종료 = 마감
    p2 = await _make_budget(client, cat_id, 100_000, start="2026-12-10", end="2027-01-09")  # 진행 중
    return p1, p2


# 인수 1: 마감된 원기간의 지출을 열린 기간에 부분환불 — 원기간·이월은 그대로, 환불 기간만 차감
async def test_M14_1_closed_original_period_untouched_refund_in_open_period(client, db_session, frozen_today):
    cat_id = await _seed_category(db_session)
    cash = await _create_account(client, "체크", "checking", 100_000)
    card = await _create_account(client, "카드채무", "card", 0)
    p1, p2 = await _two_periods(client, cat_id)
    orig = await _spend(client, card, 30_000, cat_id, day="2026-11-20")
    other = await _spend(client, cash, 5_000, cat_id, day="2026-12-11")
    assert await _usage(client, p1["id"]) == [(orig, 30_000)]
    p1_before = await _period(client, p1["id"])

    r = await _refund(client, orig, occurred_on="2026-12-12", amount=10_000, expected_remaining=30_000)
    assert r.status_code == 201, r.text
    row = r.json()
    assert row["original_id"] == orig and row["amount"] == 10_000 and row["occurred_on"] == "2026-12-12"
    assert [e["signed_amount"] for e in row["ledger_entries"]] == [10_000]
    assert row["budget_applied"] is True and row["budget_note"] is None

    # 원기간: 소비·예산 사용·상태·이월 모두 저장 전과 같다
    assert await _period(client, p1["id"]) == p1_before
    assert await _usage(client, p1["id"]) == [(orig, 30_000)]
    # 환불 기간: 원 분류 배정에 환불 행과 연결된 음수 사용 1건
    assert await _usage(client, p2["id"]) == sorted([(other, 5_000), (row["id"], -10_000)])
    assert await _recognized(client, p2["id"]) == -5_000
    # 원장: 원래 카드 채무만 줄고 현금은 그대로
    assert await _balance(client, card) == -20_000
    assert await _balance(client, cash) == 95_000
    o = await _tx(client, orig)
    assert (o["status"], o["amount"], o["refunded_amount"], o["remaining_refundable"], o["net_amount"]) == \
        ("partial_refund", 30_000, 10_000, 20_000, 20_000)
    assert [e["signed_amount"] for e in o["ledger_entries"]] == [-30_000]
    assert o["period_amount"] == 30_000 and (await _tx(client, row["id"]))["period_amount"] == -10_000
    hist = (await client.get(f"/api/v1/transactions/{orig}/refunds")).json()
    assert [(h["id"], h["amount"], h["occurred_on"]) for h in hist] == [(row["id"], 10_000, "2026-12-12")]
    # 환불은 새 수입이 아니다
    assert await _nets(db_session, "2026-12-01", "2026-12-31") == (0, 5_000 - 10_000, 0)


# 인수 2: 달력월/급여기간 독립 축
async def test_M14_2a_same_month_different_period(client, db_session, frozen_today):
    cat_id = await _seed_category(db_session)
    cash = await _create_account(client, "체크", "checking", 100_000)
    await _make_budget(client, cat_id, 100_000, start="2026-12-01", end="2026-12-09")
    await _make_budget(client, cat_id, 100_000, start="2026-12-10", end="2026-12-31")
    orig = await _spend(client, cash, 30_000, cat_id, day="2026-12-03")
    assert (await _refund(client, orig, occurred_on="2026-12-12", amount=10_000, expected_remaining=30_000)).status_code == 201
    assert (await _nets(db_session, "2026-12-01", "2026-12-31"))[1] == 20_000       # 달: 상계
    assert (await _nets(db_session, "2026-12-01", "2026-12-09"))[1] == 30_000       # 지난 급여기간
    assert (await _nets(db_session, "2026-12-10", "2026-12-31"))[1] == -10_000      # 환불 급여기간
    assert (await _dash_period(client))["total_expense"] == -10_000


async def test_M14_2b_different_month_same_period_and_year_change(client, db_session, frozen_today):
    cat_id = await _seed_category(db_session)
    cash = await _create_account(client, "체크", "checking", 100_000)
    p = await _make_budget(client, cat_id, 100_000, start="2026-12-10", end="2027-01-09")
    orig = await _spend(client, cash, 30_000, cat_id, day="2026-12-31")
    r = await _refund(client, orig, occurred_on="2027-01-01", amount=10_000, expected_remaining=30_000)
    assert r.status_code == 201, r.text
    assert r.json()["budget_applied"] is True
    assert (await _nets(db_session, "2026-12-01", "2026-12-31"))[1] == 30_000
    assert (await _nets(db_session, "2027-01-01", "2027-01-31"))[1] == -10_000
    assert (await _nets(db_session, "2026-12-10", "2027-01-09"))[1] == 20_000       # 같은 급여기간: 상계
    # 첫날·마지막 날 경계
    assert (await _nets(db_session, "2026-12-31", "2026-12-31"))[1] == 30_000
    assert (await _nets(db_session, "2027-01-01", "2027-01-01"))[1] == -10_000
    assert (await _dash_period(client))["total_expense"] == 20_000
    assert await _recognized(client, p["id"]) == 20_000  # 같은 기간 순사용액은 종전과 같다
    assert await _usage(client, p["id"]) == sorted([(orig, 30_000), (r.json()["id"], -10_000)])


async def test_M14_2c_both_differ_and_2d_both_same(client, db_session, frozen_today):
    cat_id = await _seed_category(db_session)
    cash = await _create_account(client, "체크", "checking", 200_000)
    await _two_periods(client, cat_id)
    diff = await _spend(client, cash, 30_000, cat_id, day="2026-11-20")
    assert (await _refund(client, diff, occurred_on="2026-12-12", amount=10_000, expected_remaining=30_000)).status_code == 201
    assert (await _nets(db_session, "2026-11-01", "2026-11-30"))[1] == 30_000       # 달
    assert (await _nets(db_session, "2026-12-01", "2026-12-31"))[1] == -10_000
    assert (await _nets(db_session, "2026-11-10", "2026-12-09"))[1] == 30_000       # 급여기간
    assert (await _nets(db_session, "2026-12-10", "2027-01-09"))[1] == -10_000
    # 둘 다 같음
    same = await _spend(client, cash, 20_000, cat_id, day="2026-12-11")
    assert (await _refund(client, same, occurred_on="2026-12-12", amount=5_000, expected_remaining=20_000)).status_code == 201
    assert (await _nets(db_session, "2026-12-10", "2027-01-09"))[1] == -10_000 + 15_000
    # 원거래가 조회 범위 밖이어도 범위 안 환불은 포함, 서버 목록 페이지가 갈라져도 같다
    pages = []
    for offset in range(0, 6, 2):
        pages += (await client.get("/api/v1/transactions", params={"limit": 2, "offset": offset})).json()
    assert sum(t["period_amount"] for t in pages if t["kind"] == "expense" and "2026-12-01" <= t["occurred_on"] <= "2026-12-31") == 5_000


# 인수 3: 환불만 있는 기간 / 순액 0 / 거래 없음 구분, 예산 없음·분류 없음·배정 없음 처리
async def test_M14_3_refund_only_zero_and_unbudgeted(client, db_session, frozen_today):
    from app.models.category import Category
    cat_id = await _seed_category(db_session)
    other = Category(name="기타", kind="expense")
    db_session.add(other)
    await db_session.commit()
    await db_session.refresh(other)
    other_id = other.id
    cash = await _create_account(client, "체크", "checking", 100_000)
    p1 = await _make_budget(client, cat_id, 100_000, start="2026-11-10", end="2026-12-09")
    orig = await _spend(client, cash, 30_000, cat_id, day="2026-11-20")
    p1_before = await _period(client, p1["id"])

    # 환불일에 예산 기간이 없다: 원장·이력·소비는 정상 저장, 예산에는 미반영 안내
    r = await _refund(client, orig, occurred_on="2026-12-12", amount=10_000, expected_remaining=30_000)
    assert r.status_code == 201, r.text
    assert r.json()["budget_applied"] is False and "예산" in r.json()["budget_note"] and "반영" in r.json()["budget_note"]
    assert await _balance(client, cash) == 100_000 - 30_000 + 10_000
    assert await _period(client, p1["id"]) == p1_before
    assert (await _nets(db_session, "2026-12-01", "2026-12-31"))[1] == -10_000       # 환불만 있는 달 = 마이너스 그대로
    assert (await _nets(db_session, "2027-03-01", "2027-03-31")) == (0, 0, 0)       # 거래 없는 달

    # 기간은 있으나 원 분류 배정이 없다: 임의 분류·소급 연결 없이 미반영
    p2 = await _make_budget(client, other_id, 50_000, start="2026-12-10", end="2027-01-09")
    r = await _refund(client, orig, occurred_on="2026-12-13", amount=5_000, expected_remaining=20_000)
    assert r.status_code == 201 and r.json()["budget_applied"] is False
    assert await _usage(client, p2["id"]) == []
    assert (await _nets(db_session, "2026-12-01", "2026-12-31"))[1] == -15_000

    # 분류 없는 지출의 환불도 임의 배정하지 않는다
    nocat = await _spend(client, cash, 8_000, day="2026-11-21")
    r = await _refund(client, nocat, occurred_on="2026-12-14", amount=1_000, expected_remaining=8_000)
    assert r.status_code == 201 and r.json()["budget_applied"] is False
    assert await _usage(client, p2["id"]) == []

    # 같은 날 실제 지출과 환불이 같아 순액만 0원
    await _spend(client, cash, 16_000, day="2026-12-20")
    assert (await _nets(db_session, "2026-12-20", "2026-12-20"))[1] == 16_000
    assert (await _nets(db_session, "2026-12-14", "2026-12-14"))[1] == -1_000


# 인수 3: 거절 조건 (겹침 / 환불일 자체가 마감 / 진행 중 아님 / 중복 배정) — 아무것도 저장하지 않는다
async def test_M14_3_rejections_save_nothing(client, db_session, frozen_today):
    cat_id = await _seed_category(db_session)
    cash = await _create_account(client, "체크", "checking", 100_000)
    p1, p2 = await _two_periods(client, cat_id)
    closed_orig = await _spend(client, cash, 9_000, cat_id, day="2026-11-12")
    orig = await _spend(client, cash, 30_000, cat_id, day="2026-11-20")
    snap = await _snapshot(client, cash)
    p1_before, p2_before = await _period(client, p1["id"]), await _period(client, p2["id"])

    # 환불일 자체가 마감된 과거 기간
    r = await _refund(client, closed_orig, occurred_on="2026-11-25", amount=1_000, expected_remaining=9_000)
    assert r.status_code == 409 and "마감" in r.json()["detail"], r.text
    # 아직 시작하지 않은 기간
    pending = await _make_budget(client, cat_id, 1_000, start="2027-02-01", end="2027-02-28")
    r = await _refund(client, orig, occurred_on="2027-02-05", amount=1_000, expected_remaining=30_000)
    assert r.status_code == 409 and "진행" in r.json()["detail"], r.text
    # 겹친 기간
    await _make_budget(client, cat_id, 1_000, start="2026-12-20", end="2026-12-28")
    r = await _refund(client, orig, occurred_on="2026-12-22", amount=1_000, expected_remaining=30_000)
    assert r.status_code == 409 and "겹" in r.json()["detail"], r.text
    assert await _snapshot(client, cash) == snap
    assert await _period(client, p1["id"]) == p1_before and await _period(client, p2["id"]) == p2_before
    assert await _usage(client, pending["id"]) == []

    # 환불 기간에 같은 분류 배정이 중복 (과거 자료 상태)
    from app.models.budget import BudgetAllocation
    await _drop_unique_allocation_constraint(db_session)
    db_session.add(BudgetAllocation(period_id=p2["id"], category_id=cat_id, allocated=5_000,
                                    carry_in=0, protection_policy="spendable"))
    await db_session.commit()
    p2_before = await _period(client, p2["id"])
    r = await _refund(client, orig, occurred_on="2026-12-12", amount=1_000, expected_remaining=30_000)
    assert r.status_code == 409, r.text
    assert await _snapshot(client, cash) == snap
    assert await _period(client, p2["id"]) == p2_before
    assert (await client.get(f"/api/v1/transactions/{orig}/refunds")).json() == []


# 인수 4: M1-3 옛 부분환불(원거래 사용액이 이미 줄어 있음)에 다른 기간 추가환불 — 이중 차감 없음
async def test_M14_4_legacy_partial_then_cross_period_no_double_deduction(client, db_session, frozen_today):
    from sqlalchemy import text
    from app.models.transaction import Transaction, LedgerEntry, TransactionKind, TransactionStatus
    from datetime import datetime, timezone
    cat_id = await _seed_category(db_session)
    card = await _create_account(client, "카드채무", "card", 0)
    p1, p2 = await _two_periods(client, cat_id)
    orig = await _spend(client, card, 30_000, cat_id, day="2026-11-20")
    # M1-3 방식으로 남은 상태 재현: 연결 환불 10,000 + 원거래 사용액 30,000 → 20,000, 환불 행에는 사용 행 없음
    legacy = Transaction(kind=TransactionKind.expense, amount=10_000, occurred_on=date(2026, 11, 25),
                         category_id=cat_id, memo="옛 부분환불", status=TransactionStatus.cancelled,
                         original_id=orig, created_at=datetime.now(timezone.utc))
    db_session.add(legacy)
    await db_session.flush()
    db_session.add(LedgerEntry(transaction_id=legacy.id, account_id=card, signed_amount=10_000))
    await db_session.execute(text("UPDATE transactions SET status='partial_refund' WHERE id=:i"), {"i": orig})
    await db_session.execute(text("UPDATE budget_movements SET amount=20000 WHERE transaction_id=:i"), {"i": orig})
    await db_session.commit()
    assert await _balance(client, card) == -20_000
    assert await _recognized(client, p1["id"]) == 20_000
    p1_before = await _period(client, p1["id"])

    r = await _refund(client, orig, occurred_on="2026-12-12", amount=5_000, expected_remaining=20_000)
    assert r.status_code == 201, r.text
    assert await _period(client, p1["id"]) == p1_before            # 옛 환불을 다시 빼거나 되돌리지 않는다
    assert await _recognized(client, p1["id"]) == 20_000
    assert await _recognized(client, p2["id"]) == -5_000
    assert await _recognized(client, p1["id"]) + await _recognized(client, p2["id"]) == 30_000 - 10_000 - 5_000
    o = await _tx(client, orig)
    assert (o["refunded_amount"], o["remaining_refundable"], o["status"]) == (15_000, 15_000, "partial_refund")

    snap = await _snapshot(client, card)
    assert (await _refund(client, orig, occurred_on="2026-12-12", amount=5_000, expected_remaining=20_000)).status_code == 409  # 순차 재전송
    assert (await _refund(client, orig, occurred_on="2026-12-12", amount=15_001, expected_remaining=15_000)).status_code == 422  # 초과
    assert await _snapshot(client, card) == snap
    last = await _refund(client, orig, occurred_on="2026-12-13", expected_remaining=15_000)  # 남은 전액
    assert last.status_code == 201 and last.json()["amount"] == 15_000
    assert (await _tx(client, orig))["status"] == "cancelled"
    assert await _balance(client, card) == 0
    assert await _recognized(client, p2["id"]) == -20_000
    for rid in (r.json()["id"], last.json()["id"]):  # 환불 행 재취소·단독 편집/삭제 차단
        assert (await _refund(client, rid)).status_code == 409
        assert (await client.patch(f"/api/v1/transactions/{rid}", json={"memo": "x"})).status_code == 409
        assert (await client.delete(f"/api/v1/transactions/{rid}")).status_code == 409


# 인수 4: 예산 기록을 쓴 직후 실패해도 원장·이력·상태·두 기간 예산이 모두 되돌아간다
async def test_M14_4_rollback_after_budget_write_leaves_both_periods_unchanged(client, db_session, frozen_today, monkeypatch):
    from app.services import transaction_service as svc
    cat_id = await _seed_category(db_session)
    card = await _create_account(client, "카드채무", "card", 0)
    p1, p2 = await _two_periods(client, cat_id)
    orig = await _spend(client, card, 30_000, cat_id, day="2026-11-20")
    snap = await _snapshot(client, card)
    before = (await _period(client, p1["id"]), await _period(client, p2["id"]))

    real = svc._apply_refund_budget

    async def write_then_fail(*a, **k):
        await real(*a, **k)
        raise RuntimeError("synthetic failure after budget write")

    monkeypatch.setattr(svc, "_apply_refund_budget", write_then_fail)
    with pytest.raises(RuntimeError):
        await _refund(client, orig, occurred_on="2026-12-12", amount=10_000, expected_remaining=30_000)
    monkeypatch.undo()
    assert await _snapshot(client, card) == snap
    assert (await _period(client, p1["id"]), await _period(client, p2["id"])) == before
    assert (await _tx(client, orig))["status"] == "normal"
    assert (await client.get(f"/api/v1/transactions/{orig}/refunds")).json() == []
    assert (await _refund(client, orig, occurred_on="2026-12-12", amount=10_000, expected_remaining=30_000)).status_code == 201


# 인수 5: 수입 취소는 기존 방식(원래 날짜에서 순액)을 유지하고, 환불이 수입으로 중복 반영되지 않는다
async def test_M14_5_income_cancel_and_refund_not_double_counted(client, db_session, frozen_today):
    cat_id = await _seed_category(db_session)
    cash = await _create_account(client, "체크", "checking", 100_000)
    await _two_periods(client, cat_id)
    inc = (await client.post("/api/v1/transactions", json={
        "kind": "income", "amount": 50_000, "occurred_on": "2026-11-25", "account_id": cash})).json()["id"]
    assert (await _refund(client, inc, occurred_on="2026-12-12", expected_remaining=50_000)).status_code == 201
    assert await _nets(db_session, "2026-11-01", "2026-12-31") == (0, 0, 0)
    exp = await _spend(client, cash, 30_000, cat_id, day="2026-11-20")
    assert (await _refund(client, exp, occurred_on="2026-12-12", amount=10_000, expected_remaining=30_000)).status_code == 201
    assert (await _nets(db_session, "2026-11-01", "2026-12-31"))[:2] == (0, 20_000)
    assert (await _dash_period(client))["total_income"] == 0


# ── 2단계: 분류 이력 조회(include_inactive opt-in) ──────────────

async def test_categories_include_inactive_is_opt_in_and_keeps_history_ids(client):
    base = "/api/v1"
    acc = (await client.post(f"{base}/accounts", json={
        "name": "분류이력계좌", "kind": "checking", "opening_balance": 100_000, "opening_date": "2026-12-01"})).json()["id"]
    cat = (await client.post(f"{base}/categories", json={"name": "옛취미", "kind": "expense", "is_essential": True})).json()
    tx = (await client.post(f"{base}/transactions", json={
        "kind": "expense", "amount": 5_000, "occurred_on": "2026-12-05", "account_id": acc, "category_id": cat["id"]})).json()
    assert (await client.patch(f"{base}/categories/{cat['id']}", json={"active": False})).status_code == 200
    # 기본 조회는 활성 목록 그대로 — 새 선택에 비활성 분류가 나오지 않는다
    assert cat["id"] not in [c["id"] for c in (await client.get(f"{base}/categories")).json()]
    # 이력용 opt-in: ID·이름·필수 속성이 보존된 채 비활성으로 나온다
    hist = {c["id"]: c for c in (await client.get(f"{base}/categories?include_inactive=true")).json()}
    assert hist[cat["id"]]["name"] == "옛취미" and hist[cat["id"]]["active"] is False
    assert hist[cat["id"]]["is_essential"] is True
    # kind 필터와 함께 쓸 수 있다
    only_income = (await client.get(f"{base}/categories?kind=income&include_inactive=true")).json()
    assert cat["id"] not in [c["id"] for c in only_income]
    # 비활성화가 과거 거래를 미분류로 바꾸지 않는다
    again = [t for t in (await client.get(f"{base}/transactions")).json() if t["id"] == tx["id"]][0]
    assert again["category_id"] == cat["id"]


# ── 검수 수정: 분류 비우기(명시 null) / 변경 안 함(생략) / 기대한 미분류(expected null) ────────────

async def test_category_clear_omit_and_expected_null_are_distinguished(client: AsyncClient, db_session):
    cat_id = await _seed_category(db_session)
    other_id = await _seed_category(db_session, "교통")
    acc = await _create_account(client, "분류시험", "checking", 100_000)
    period = await _make_budget(client, cat_id)
    r = await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": 8_000, "occurred_on": "2026-12-15", "account_id": acc, "category_id": cat_id})
    assert r.status_code == 201, r.text
    tx_id = r.json()["id"]
    usage = await _usage_movements(client, period["id"])
    assert len(usage) == 1
    # 메모만(분류 생략): 사용 기록 id·금액 유지
    assert (await client.patch(f"/api/v1/transactions/{tx_id}", json={"memo": "m"})).status_code == 200
    assert await _usage_movements(client, period["id"]) == usage
    # 명시 null: 분류를 비우고 사용 기록 제거(원장 불변)
    bal = await _balance(client, acc)
    cleared = await client.patch(f"/api/v1/transactions/{tx_id}", json={"category_id": None, "expected_category_id": cat_id})
    assert cleared.status_code == 200 and cleared.json()["category_id"] is None
    assert await _usage_movements(client, period["id"]) == []
    assert await _balance(client, acc) == bal
    # 오래된 화면이 '원래 미분류'(expected null)로 저장하려는데 다른 곳에서 이미 분류가 붙음 → 409
    assert (await client.patch(f"/api/v1/transactions/{tx_id}", json={"category_id": other_id})).status_code == 200
    stale = await client.patch(f"/api/v1/transactions/{tx_id}", json={"category_id": cat_id, "expected_category_id": None})
    assert stale.status_code == 409
    got = [t for t in (await client.get("/api/v1/transactions")).json() if t["id"] == tx_id][0]
    assert got["category_id"] == other_id
