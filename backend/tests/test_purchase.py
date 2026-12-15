"""
T08: available=400,000, price=130,000, reserve=100,000
     → after_purchase=270,000, 余_after_reserve=170,000, can_purchase=True, deficit=0

T09: available=80,000, price=130,000, reserve=0
     → after_purchase=-50,000, can_purchase=False, deficit=50,000, savings_touched=False
"""
import pytest
from httpx import AsyncClient

pytestmark = pytest.mark.asyncio

BASE = "/api/v1"


async def test_T08_purchase_simulation_sufficient_funds(client: AsyncClient):
    r = await client.post(f"{BASE}/purchase-goals/simulate", json={
        "purchase_price": 130_000,
        "available_allowance": 400_000,
        "reserve_daily": 100_000,
    })
    assert r.status_code == 200
    data = r.json()
    assert data["after_purchase"] == 270_000
    assert data["余_after_reserve"] == 170_000
    assert data["can_purchase"] is True
    assert data["deficit"] == 0
    assert data["savings_touched"] is False


async def test_T09_purchase_simulation_insufficient_funds(client: AsyncClient):
    r = await client.post(f"{BASE}/purchase-goals/simulate", json={
        "purchase_price": 130_000,
        "available_allowance": 80_000,
        "reserve_daily": 0,
    })
    assert r.status_code == 200
    data = r.json()
    assert data["after_purchase"] == -50_000
    assert data["can_purchase"] is False
    assert data["deficit"] == 50_000
    assert data["savings_touched"] is False, "저축 전용 없음"


async def test_purchase_goal_crud(client: AsyncClient):
    # Create
    r = await client.post(f"{BASE}/purchase-goals", json={
        "name": "MX Master 4",
        "price": 130_000,
        "priority": 1,
    })
    assert r.status_code == 201
    goal_id = r.json()["id"]
    assert r.json()["status"] == "wishlist"

    # Update status
    r2 = await client.patch(f"{BASE}/purchase-goals/{goal_id}", json={"status": "planned"})
    assert r2.status_code == 200
    assert r2.json()["status"] == "planned"

    # List (cancelled excluded)
    r3 = await client.get(f"{BASE}/purchase-goals")
    assert any(g["id"] == goal_id for g in r3.json())


async def test_dashboard_endpoint(client: AsyncClient):
    r = await client.get(f"{BASE}/dashboard")
    assert r.status_code == 200
    data = r.json()
    assert "total_balance" in data
    assert "accounts" in data
    assert "active_subscriptions_count" in data
