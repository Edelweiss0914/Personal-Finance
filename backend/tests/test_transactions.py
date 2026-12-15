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
