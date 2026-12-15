"""
T12: 예정 구독료와 실제 승인 연결 → 같은 의무 중복 예약/차감 없음
     - Create subscription (expected/pending)
     - Record actual transaction
     - Link transaction to subscription
     - Verify subscription.linked_transaction_id set, only one transaction exists

Also covers card statement lifecycle:
     - Card approved → statement item added
     - Card payment recorded → statement status = paid, remaining = 0
     - Expense count unchanged after payment (not a new expense)
"""
import pytest
from httpx import AsyncClient

pytestmark = pytest.mark.asyncio

BASE = "/api/v1"


async def _acc(client, name="KB", opening=1_000_000):
    r = await client.post(f"{BASE}/accounts", json={
        "name": name, "kind": "checking",
        "opening_balance": opening, "opening_date": "2026-12-01"
    })
    assert r.status_code == 201
    return r.json()["id"]


async def _card_acc(client, name="삼성카드 채무"):
    r = await client.post(f"{BASE}/accounts", json={
        "name": name, "kind": "card",
        "opening_balance": 0, "opening_date": "2026-12-01"
    })
    assert r.status_code == 201
    return r.json()["id"]


# ── T12: subscription dedup ───────────────────────────────────────────────────

async def test_T12_subscription_link_no_double_reservation(client: AsyncClient):
    acc_id = await _acc(client, "토스", 100_000)

    # Create subscription (pending reservation)
    r = await client.post(f"{BASE}/subscriptions", json={
        "name": "YouTube Premium",
        "expected_amount": 14_900,
        "recurrence": "monthly",
        "next_due": "2026-12-13",
        "payment_day": 13,
        "account_id": acc_id,
    })
    assert r.status_code == 201
    sub_id = r.json()["id"]
    assert r.json()["linked_transaction_id"] is None, "not yet linked"

    # Actual charge comes in
    tx_r = await client.post(f"{BASE}/transactions", json={
        "kind": "expense",
        "amount": 14_900,
        "occurred_on": "2026-12-13",
        "account_id": acc_id,
        "merchant": "YouTube Premium",
    })
    assert tx_r.status_code == 201
    tx_id = tx_r.json()["id"]

    # Link transaction to subscription
    link_r = await client.post(f"{BASE}/subscriptions/{sub_id}/link", params={"transaction_id": tx_id})
    assert link_r.status_code == 200
    assert link_r.json()["linked_transaction_id"] == tx_id

    # Only one transaction exists
    txs_r = await client.get(f"{BASE}/transactions")
    expense_txs = [t for t in txs_r.json() if t["kind"] == "expense"]
    assert len(expense_txs) == 1, "no double-booking"

    # Link again (idempotent — same tx_id)
    link2_r = await client.post(f"{BASE}/subscriptions/{sub_id}/link", params={"transaction_id": tx_id})
    assert link2_r.status_code == 200
    assert link2_r.json()["linked_transaction_id"] == tx_id
    # Still only one transaction
    txs_r2 = await client.get(f"{BASE}/transactions")
    assert len([t for t in txs_r2.json() if t["kind"] == "expense"]) == 1


# ── Card statement lifecycle ──────────────────────────────────────────────────

async def test_card_statement_lifecycle(client: AsyncClient):
    cash_id = await _acc(client, "KB국민", 500_000)
    card_id = await _card_acc(client, "삼성카드 채무")

    # Create card
    card_r = await client.post(f"{BASE}/cards", json={
        "name": "삼성카드",
        "liability_account_id": card_id,
        "settlement_account_id": cash_id,
        "payment_day": 13,
    })
    assert card_r.status_code == 201
    card_obj_id = card_r.json()["id"]

    # Card expense (승인)
    tx_r = await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 45_000,
        "occurred_on": "2026-12-12", "account_id": card_id,
        "merchant": "식당"
    })
    tx_id = tx_r.json()["id"]

    # Create statement
    stmt_r = await client.post(f"{BASE}/card-statements", json={
        "card_id": card_obj_id,
        "cycle_start": "2026-11-14",
        "cycle_end": "2026-12-13",
        "due_date": "2027-01-13",
        "billed_amount": 0,
    })
    assert stmt_r.status_code == 201
    stmt_id = stmt_r.json()["id"]

    # Add item to statement
    item_r = await client.post(
        f"{BASE}/card-statements/{stmt_id}/items",
        params={"transaction_id": tx_id, "amount": 45_000}
    )
    assert item_r.status_code == 201
    assert item_r.json()["billed_amount"] == 45_000
    assert item_r.json()["status"] == "billed"

    # Card payment transaction (settlement)
    pay_tx_r = await client.post(f"{BASE}/transactions", json={
        "kind": "card_payment", "amount": 45_000,
        "occurred_on": "2027-01-13",
        "from_account_id": cash_id,
        "card_account_id": card_id,
    })
    assert pay_tx_r.status_code == 201
    pay_tx_id = pay_tx_r.json()["id"]

    # Record payment on statement
    paid_r = await client.post(
        f"{BASE}/card-statements/{stmt_id}/payments",
        json={"amount": 45_000, "payment_transaction_id": pay_tx_id}
    )
    assert paid_r.status_code == 200
    assert paid_r.json()["status"] == "paid"
    assert paid_r.json()["remaining_amount"] == 0

    # Expense count unchanged (card_payment is NOT expense)
    all_txs = (await client.get(f"{BASE}/transactions")).json()
    expense_count = sum(1 for t in all_txs if t["kind"] == "expense")
    assert expense_count == 1, "card_payment does not add to expense count"
