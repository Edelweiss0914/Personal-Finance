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
    r = await client.patch(f"/api/v1/transactions/{ok_id}", json={"memo": "x"})
    assert r.status_code == 409, r.text
    movs = await _usage_movements(client, p["id"])
    assert len(movs) == 1 and movs[0]["transaction_id"] == ok_id
