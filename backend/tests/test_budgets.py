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
        "occurred_on": "2026-12-15", "account_id": acc_id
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
        "occurred_on": "2026-12-15", "account_id": acc_id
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
