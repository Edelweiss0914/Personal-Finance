"""
T04: 동일 승인 알림 2회 수신 → 거래 1건만 반영
T15: idempotent POST — same external_key returns same record, no duplicate transaction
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


async def test_T04_duplicate_notification_deduplicated(client: AsyncClient):
    """Same external_key twice → only 1 transaction created."""
    acc_id = await _acc(client, "삼성카드 채무")

    payload = {
        "source": "samsung_card",
        "external_key": "APPROVAL-2026121200001",
        "merchant": "식당ABC",
        "amount": 25_000,
        "approved_at": "2026-12-12T19:00:00+09:00",
        "is_cancel": False,
        "account_id": acc_id,
    }

    # First POST
    r1 = await client.post(f"{BASE}/ingestion/notifications", json=payload)
    assert r1.status_code == 200
    assert r1.json()["status"] == "processed"
    event_id = r1.json()["id"]

    # Second POST — same external_key
    r2 = await client.post(f"{BASE}/ingestion/notifications", json=payload)
    assert r2.status_code == 200
    assert r2.json()["id"] == event_id, "Same event returned"

    # Only 1 expense transaction
    txs = (await client.get(f"{BASE}/transactions")).json()
    expense_txs = [t for t in txs if t["kind"] == "expense"]
    assert len(expense_txs) == 1, f"Expected 1, got {len(expense_txs)}"


async def test_T15_missing_account_goes_to_review(client: AsyncClient):
    """Notification without account_id → status=review, no transaction."""
    r = await client.post(f"{BASE}/ingestion/notifications", json={
        "source": "kakao",
        "external_key": "KAKAO-20261215-001",
        "merchant": "편의점",
        "amount": 3_200,
        "is_cancel": False,
        # No account_id
    })
    assert r.status_code == 200
    assert r.json()["status"] == "review"
    assert r.json()["created_transaction_id"] is None

    # No transaction created
    txs = (await client.get(f"{BASE}/transactions")).json()
    assert all(t["kind"] != "expense" for t in txs)


async def test_T15_cancel_goes_to_review(client: AsyncClient):
    """Cancellation notification → status=review (manual matching needed)."""
    acc_id = await _acc(client, "토스", 100_000)
    r = await client.post(f"{BASE}/ingestion/notifications", json={
        "source": "samsung_card",
        "external_key": "CANCEL-2026121200002",
        "merchant": "식당ABC",
        "amount": 25_000,
        "is_cancel": True,
        "account_id": acc_id,
    })
    assert r.status_code == 200
    assert r.json()["status"] == "review"


async def test_export_returns_all_data(client: AsyncClient):
    """GET /export returns accounts, transactions, budget_periods, purchase_goals."""
    # Seed some data
    acc_id = await _acc(client, "KB국민", 500_000)
    await client.post(f"{BASE}/purchase-goals", json={"name": "키보드", "price": 80_000})

    r = await client.get(f"{BASE}/export")
    assert r.status_code == 200
    data = r.json()
    assert "accounts" in data
    assert "transactions" in data
    assert "budget_periods" in data
    assert "purchase_goals" in data
    assert any(a["name"] == "KB국민" for a in data["accounts"])
    assert any(g["name"] == "키보드" for g in data["purchase_goals"])
