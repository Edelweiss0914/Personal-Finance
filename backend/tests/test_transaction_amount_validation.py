"""
backend/tests/test_transaction_amount_validation.py

FIN-INPUT-001 — amount must be a strict positive integer on TransactionCreate
and TransferCreate. These tests are designed to FAIL on the old schema
(amount: int) and PASS after the fix (amount: StrictInt = Field(gt=0)).

Fixtures `client` and `db_session` come from conftest.py.
"""
import uuid
import pytest
import pytest_asyncio
from sqlalchemy import select
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import Base
from app.models.category import Category

pytestmark = pytest.mark.asyncio

TX_DATE = "2026-12-15"
BUDGET_START = "2026-12-10"
BUDGET_END = "2027-01-09"
INVALID_AMOUNTS = [0, -1, True, False, 1.5, 10.0, "100", None, [], {}]


# ── shared helpers ────────────────────────────────────────────────────────────

async def _create_account(client, name, kind, opening=0):
    r = await client.post("/api/v1/accounts", json={
        "name": name, "kind": kind,
        "opening_balance": opening, "opening_date": "2026-12-01",
    })
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _balance(client, account_id):
    r = await client.get("/api/v1/accounts")
    assert r.status_code == 200
    for acc in r.json():
        if acc["id"] == account_id:
            return acc["balance"]
    raise AssertionError(f"account {account_id} not found")


async def _snapshot(db_session: AsyncSession) -> dict:
    """Full Core snapshot of every table ordered by PK — avoids ORM identity-cache."""
    result = {}
    for name, table in sorted(Base.metadata.tables.items()):
        pk_cols = list(table.primary_key.columns)
        rows = (await db_session.execute(select(table).order_by(*pk_cols))).fetchall()
        result[name] = [dict(r._mapping) for r in rows]
    return result


def _tx_body(kind: str, s: dict, amount=None, missing: bool = False) -> dict:
    base: dict = {"kind": kind, "occurred_on": TX_DATE}
    if kind == "income":
        base["account_id"] = s["checking_id"]
    elif kind == "expense":
        base.update(account_id=s["checking_id"], category_id=s["cat_id"])
    elif kind == "internal_transfer":
        base.update(from_account_id=s["checking_id"], to_account_id=s["to_id"])
    elif kind == "card_payment":
        base.update(from_account_id=s["checking_id"], card_account_id=s["card_id"])
    if not missing:
        base["amount"] = amount
    return base


# ── seed fixture ──────────────────────────────────────────────────────────────

@pytest_asyncio.fixture
async def seeded(client: AsyncClient, db_session: AsyncSession):
    checking_id = await _create_account(client, "Checking", "checking", 100_000)
    card_id = await _create_account(client, "Card Debt", "card", 0)
    to_id = await _create_account(client, "Savings", "checking", 0)

    cat = Category(name="synthetic", kind="expense")
    db_session.add(cat)
    await db_session.commit()
    await db_session.refresh(cat)
    cat_id = cat.id

    bp = await client.post("/api/v1/budget-periods", json={
        "start_date": BUDGET_START, "end_date": BUDGET_END,
        "allocations": [{"category_id": cat_id, "allocated": 50_000}],
    })
    assert bp.status_code == 201, bp.text

    seed = await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": 1_000, "occurred_on": TX_DATE,
        "account_id": checking_id, "category_id": cat_id,
        "request_key": "fin-input-001-seed",
    })
    assert seed.status_code == 201, seed.text

    return dict(
        checking_id=checking_id,
        card_id=card_id, to_id=to_id,
        cat_id=cat_id, seed_tx_id=seed.json()["id"],
    )


# ── rejection matrix: /api/v1/transactions ───────────────────────────────────

@pytest.mark.parametrize("kind", ["income", "expense", "internal_transfer", "card_payment"])
@pytest.mark.parametrize("bad_amount", INVALID_AMOUNTS)
async def test_transaction_invalid_amount_422(kind, bad_amount, client, seeded, db_session):
    rk = f"rk-{kind}-{bad_amount!r}-{uuid.uuid4()}"
    snap = await _snapshot(db_session)
    bal = await _balance(client, seeded["checking_id"])

    body = {**_tx_body(kind, seeded, bad_amount), "request_key": rk}
    r = await client.post("/api/v1/transactions", json=body)

    assert r.status_code == 422, (
        f"kind={kind} amount={bad_amount!r}: expected 422, got {r.status_code}\n{r.text}"
    )
    assert await _snapshot(db_session) == snap, f"DB mutated after rejected {kind} amount={bad_amount!r}"
    assert await _balance(client, seeded["checking_id"]) == bal


@pytest.mark.parametrize("kind", ["income", "expense", "internal_transfer", "card_payment"])
async def test_transaction_missing_amount_422(kind, client, seeded, db_session):
    snap = await _snapshot(db_session)
    r = await client.post("/api/v1/transactions", json=_tx_body(kind, seeded, missing=True))
    assert r.status_code == 422, f"kind={kind} missing amount: expected 422, got {r.status_code}"
    assert await _snapshot(db_session) == snap


# ── rejection matrix: /api/v1/transfers ──────────────────────────────────────

@pytest.mark.parametrize("bad_amount", INVALID_AMOUNTS)
async def test_transfer_invalid_amount_422(bad_amount, client, seeded, db_session):
    snap = await _snapshot(db_session)
    body = {
        "occurred_on": TX_DATE,
        "from_account_id": seeded["checking_id"],
        "to_account_id": seeded["to_id"],
        "amount": bad_amount,
    }
    r = await client.post("/api/v1/transfers", json=body)
    assert r.status_code == 422, f"transfer amount={bad_amount!r}: expected 422, got {r.status_code}"
    assert await _snapshot(db_session) == snap


async def test_transfer_missing_amount_422(client, seeded, db_session):
    snap = await _snapshot(db_session)
    r = await client.post("/api/v1/transfers", json={
        "occurred_on": TX_DATE,
        "from_account_id": seeded["checking_id"],
        "to_account_id": seeded["to_id"],
    })
    assert r.status_code == 422
    assert await _snapshot(db_session) == snap


# ── valid positive integer — correct signed ledger / account effects ──────────

async def test_income_201_positive_ledger(client, seeded):
    s = seeded
    bal = await _balance(client, s["checking_id"])
    r = await client.post("/api/v1/transactions", json={
        "kind": "income", "amount": 5_000, "occurred_on": TX_DATE,
        "account_id": s["checking_id"],
    })
    assert r.status_code == 201
    entries = {e["account_id"]: e["signed_amount"] for e in r.json()["ledger_entries"]}
    assert entries[s["checking_id"]] > 0, "income must produce positive ledger entry"
    assert await _balance(client, s["checking_id"]) == bal + 5_000


async def test_expense_201_negative_ledger(client, seeded):
    s = seeded
    bal = await _balance(client, s["checking_id"])
    r = await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": 2_000, "occurred_on": TX_DATE,
        "account_id": s["checking_id"], "category_id": s["cat_id"],
    })
    assert r.status_code == 201
    entries = {e["account_id"]: e["signed_amount"] for e in r.json()["ledger_entries"]}
    assert entries[s["checking_id"]] < 0, "expense must produce negative ledger entry"
    assert await _balance(client, s["checking_id"]) == bal - 2_000


async def test_internal_transfer_201_zero_net_ledger(client, seeded):
    s = seeded
    r = await client.post("/api/v1/transactions", json={
        "kind": "internal_transfer", "amount": 3_000, "occurred_on": TX_DATE,
        "from_account_id": s["checking_id"], "to_account_id": s["to_id"],
    })
    assert r.status_code == 201
    total_signed = sum(e["signed_amount"] for e in r.json()["ledger_entries"])
    assert total_signed == 0, "internal_transfer net ledger must be zero"
    assert await _balance(client, s["checking_id"]) == 100_000 - 1_000 - 3_000
    assert await _balance(client, s["to_id"]) == 3_000


async def test_card_payment_201_reduces_cash_and_clears_debt(client, seeded):
    s = seeded
    await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": 5_000, "occurred_on": TX_DATE,
        "account_id": s["card_id"],
    })
    bal_cash = await _balance(client, s["checking_id"])
    bal_card = await _balance(client, s["card_id"])
    r = await client.post("/api/v1/transactions", json={
        "kind": "card_payment", "amount": 5_000, "occurred_on": TX_DATE,
        "from_account_id": s["checking_id"], "card_account_id": s["card_id"],
    })
    assert r.status_code == 201
    assert await _balance(client, s["checking_id"]) == bal_cash - 5_000
    assert await _balance(client, s["card_id"]) == bal_card + 5_000  # debt reduced toward 0


async def test_transfer_endpoint_201(client, seeded):
    s = seeded
    bal_from = await _balance(client, s["checking_id"])
    bal_to = await _balance(client, s["to_id"])
    r = await client.post("/api/v1/transfers", json={
        "amount": 7_000, "occurred_on": TX_DATE,
        "from_account_id": s["checking_id"], "to_account_id": s["to_id"],
    })
    assert r.status_code == 201
    assert await _balance(client, s["checking_id"]) == bal_from - 7_000
    assert await _balance(client, s["to_id"]) == bal_to + 7_000


# ── request_key replay ────────────────────────────────────────────────────────

async def test_request_key_replay_200_same_id_no_extra_rows(client, seeded, db_session):
    s = seeded
    rk = f"replay-{uuid.uuid4()}"
    body = {
        "kind": "expense", "amount": 500, "occurred_on": TX_DATE,
        "account_id": s["checking_id"], "category_id": s["cat_id"],
        "request_key": rk,
    }
    r1 = await client.post("/api/v1/transactions", json=body)
    assert r1.status_code == 201
    snap1 = await _snapshot(db_session)

    r2 = await client.post("/api/v1/transactions", json=body)
    assert r2.status_code == 200, f"replay expected 200, got {r2.status_code}"
    assert r2.json()["id"] == r1.json()["id"], "replay must return same transaction id"
    assert await _snapshot(db_session) == snap1, "replay must not create extra rows"


# ── unbudgeted negative expense balance regression ────────────────────────────

async def test_unbudgeted_positive_expense_decreases_balance(client, seeded):
    """Regression: expense with no category_id must still decrease the account balance.
    Previously a known bug allowed negative amounts to increase balance instead."""
    s = seeded
    bal = await _balance(client, s["checking_id"])
    r = await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": 300, "occurred_on": TX_DATE,
        "account_id": s["checking_id"],
        # intentionally no category_id — unbudgeted path
    })
    assert r.status_code == 201
    entries = {e["account_id"]: e["signed_amount"] for e in r.json()["ledger_entries"]}
    assert entries[s["checking_id"]] == -300, "unbudgeted expense signed_amount must be negative"
    assert await _balance(client, s["checking_id"]) == bal - 300, (
        "unbudgeted expense must decrease balance (not increase via sign bug)"
    )


# ── refund negative period_amount regression ──────────────────────────────────

async def test_partial_refund_negative_period_amount_and_remaining_refundable(client, seeded, db_session):
    """Partial refund row must have period_amount -1000 (reduces period spending);
    original expense must retain remaining_refundable = original - refunded."""
    s = seeded
    r_exp = await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": 4_000, "occurred_on": TX_DATE,
        "account_id": s["checking_id"], "category_id": s["cat_id"],
    })
    assert r_exp.status_code == 201
    exp_id = r_exp.json()["id"]

    r_ref = await client.post(f"/api/v1/transactions/{exp_id}/reverse", json={
        "occurred_on": TX_DATE, "amount": 1_000,
    })
    assert r_ref.status_code == 201
    ref_data = r_ref.json()
    assert ref_data["period_amount"] == -1_000, (
        f"Refund period_amount must be -1000, got {ref_data['period_amount']}"
    )

    r_orig = await client.get("/api/v1/transactions")
    assert r_orig.status_code == 200
    orig = next(row for row in r_orig.json() if row["id"] == exp_id)
    movements = Base.metadata.tables["budget_movements"]
    refund_usage = (await db_session.execute(select(movements.c.amount).where(
        movements.c.transaction_id == ref_data["id"]
    ))).scalars().all()
    assert refund_usage == [-1_000]
    assert orig["remaining_refundable"] == 3_000, (
        f"remaining_refundable after 1000 partial refund of 4000 must be 3000, "
        f"got {orig['remaining_refundable']}"
    )


# ── card opening negative balance valid ───────────────────────────────────────

async def test_card_account_opening_negative_balance_valid(client):
    """Card account with negative opening_balance (pre-existing debt) must be accepted."""
    r = await client.post("/api/v1/accounts", json={
        "name": "PreExisting Debt", "kind": "card",
        "opening_balance": -50_000, "opening_date": "2026-12-01",
    })
    assert r.status_code == 201, r.text
    acc_id = r.json()["id"]
    assert await _balance(client, acc_id) == -50_000


async def test_unbudgeted_negative_expense_is_rejected_without_balance_increase(client, seeded, db_session):
    before = await _snapshot(db_session)
    balance = await _balance(client, seeded["checking_id"])
    response = await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": -100, "occurred_on": TX_DATE,
        "account_id": seeded["checking_id"], "request_key": "unbudgeted-negative",
    })
    assert response.status_code == 422, response.text
    assert await _snapshot(db_session) == before
    assert await _balance(client, seeded["checking_id"]) == balance


@pytest.mark.parametrize("kind", ["income", "expense", "internal_transfer", "card_payment", "transfer_endpoint"])
async def test_minimum_positive_amount_remains_valid(kind, client, seeded):
    if kind == "card_payment":
        charge = await client.post("/api/v1/transactions", json={
            "kind": "expense", "amount": 1, "occurred_on": TX_DATE,
            "account_id": seeded["card_id"],
        })
        assert charge.status_code == 201, charge.text
    if kind == "transfer_endpoint":
        endpoint = "/api/v1/transfers"
        body = {"amount": 1, "occurred_on": TX_DATE,
                "from_account_id": seeded["checking_id"], "to_account_id": seeded["to_id"]}
    else:
        endpoint = "/api/v1/transactions"
        body = _tx_body(kind, seeded, 1)
    response = await client.post(endpoint, json=body)
    assert response.status_code == 201, response.text
    assert response.json()["amount"] == 1
