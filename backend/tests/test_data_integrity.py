"""
T14: Data integrity — ledger + budgets + purchase goals survive full API round-trip.
     (Simulates what backup/restore would preserve)
"""
import pytest
from httpx import AsyncClient
from datetime import date

pytestmark = pytest.mark.asyncio

BASE = "/api/v1"


async def test_T14_ledger_integrity(client: AsyncClient):
    """After multiple transactions, account balance matches ledger sum."""
    # Create accounts
    kb_r = await client.post(f"{BASE}/accounts", json={
        "name": "KB국민", "kind": "checking",
        "opening_balance": 2_554_850, "opening_date": "2026-12-10"
    })
    toss_r = await client.post(f"{BASE}/accounts", json={
        "name": "토스", "kind": "checking",
        "opening_balance": 0, "opening_date": "2026-12-10"
    })
    card_r = await client.post(f"{BASE}/accounts", json={
        "name": "삼성카드 채무", "kind": "card",
        "opening_balance": 0, "opening_date": "2026-12-10"
    })
    kb_id = kb_r.json()["id"]
    toss_id = toss_r.json()["id"]
    card_id = card_r.json()["id"]

    # Transfer 350,000 KB → Toss (T05)
    await client.post(f"{BASE}/transfers", json={
        "amount": 350_000, "occurred_on": "2026-12-11",
        "from_account_id": kb_id, "to_account_id": toss_id
    })

    # Card expense 45,000 (T02)
    await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 45_000,
        "occurred_on": "2026-12-12", "account_id": card_id
    })

    # Card payment 45,000 (T03)
    await client.post(f"{BASE}/transactions", json={
        "kind": "card_payment", "amount": 45_000,
        "occurred_on": "2027-01-13",
        "from_account_id": kb_id, "card_account_id": card_id
    })

    # Check balances
    accs = {a["id"]: a for a in (await client.get(f"{BASE}/accounts")).json()}

    assert accs[kb_id]["balance"] == 2_554_850 - 350_000 - 45_000  # 2_159_850
    assert accs[toss_id]["balance"] == 350_000
    assert accs[card_id]["balance"] == 0  # expense then payment nets to 0

    # Total cash (non-card accounts)
    total = accs[kb_id]["balance"] + accs[toss_id]["balance"]
    assert total == 2_554_850 - 45_000  # 2_509_850 (card paid from cash)


async def test_T14_purchase_goal_persists(client: AsyncClient):
    """Purchase goal survives create + update round-trip."""
    r = await client.post(f"{BASE}/purchase-goals", json={
        "name": "MX Master 4", "price": 130_000, "priority": 0
    })
    assert r.status_code == 201
    goal_id = r.json()["id"]

    r2 = await client.patch(f"{BASE}/purchase-goals/{goal_id}", json={"status": "planned"})
    assert r2.json()["status"] == "planned"
    assert r2.json()["price"] == 130_000

    # Confirm listing returns it
    goals = (await client.get(f"{BASE}/purchase-goals")).json()
    matched = [g for g in goals if g["id"] == goal_id]
    assert len(matched) == 1
    assert matched[0]["status"] == "planned"
