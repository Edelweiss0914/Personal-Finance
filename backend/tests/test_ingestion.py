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


# ── M1-1: 내부이체 후보는 검토 대기로만 보낸다 (합성 데이터) ──────────────

TRANSFER_CODE = "internal_transfer_candidate"


async def _balances(client):
    accs = (await client.get(f"{BASE}/accounts")).json()
    return accs


async def _two_accounts(client):
    a = await _acc(client, "합성A", 100_000)
    b = await _acc(client, "합성B", 20_000)
    return a, b


async def _total(client):
    r = await client.get(f"{BASE}/accounts")
    return sum(x.get("balance", x.get("current_balance", 0)) for x in r.json())


def _transfer_payload(key, acc, **kw):
    p = {
        "source": "kb_bank", "external_key": key, "merchant": "합성B",
        "amount": 50_000, "is_cancel": False, "is_internal_transfer": True,
        "account_id": acc,
    }
    p.update(kw)
    return p


async def test_I1_internal_transfer_goes_to_review_without_ledger(client: AsyncClient):
    a, b = await _two_accounts(client)
    before = await _balances(client)
    r = await client.post(f"{BASE}/ingestion/notifications", json=_transfer_payload("T-1", a))
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "review"
    assert body["created_transaction_id"] is None
    assert TRANSFER_CODE in [p.strip() for p in body["review_note"].split(";")]
    assert (await client.get(f"{BASE}/transactions")).json() == []
    assert await _balances(client) == before


async def test_I2_duplicate_transfer_returns_same_event(client: AsyncClient):
    a, _ = await _two_accounts(client)
    r1 = await client.post(f"{BASE}/ingestion/notifications", json=_transfer_payload("T-2", a))
    r2 = await client.post(f"{BASE}/ingestion/notifications", json=_transfer_payload("T-2", a))
    assert r1.json()["id"] == r2.json()["id"]
    assert (await client.get(f"{BASE}/transactions")).json() == []
    assert len((await client.get(f"{BASE}/ingestion/notifications?status=review")).json()) == 1


async def test_I3_both_sides_not_paired_or_booked(client: AsyncClient):
    a, b = await _two_accounts(client)
    before = await _balances(client)
    out = await client.post(f"{BASE}/ingestion/notifications", json=_transfer_payload("T-3a", a))
    inc = await client.post(f"{BASE}/ingestion/notifications",
                            json=_transfer_payload("T-3b", b, is_income=True, merchant="합성A"))
    assert out.json()["status"] == inc.json()["status"] == "review"
    assert out.json()["id"] != inc.json()["id"]
    assert (await client.get(f"{BASE}/transactions")).json() == []
    assert await _balances(client) == before


async def test_I4_raw_path_transfer_goes_to_review(client: AsyncClient):
    await _acc(client, "토스뱅크 통장", 100_000)
    await _acc(client, "국민은행", 20_000)
    r = await client.post(f"{BASE}/ingestion/raw", json={
        "title": "출금", "text": "50,000원 출금\n국민은행\n잔액 50,000원",
        "app_package": "viva.republica.toss",
    })
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "review"
    assert body["created_transaction_id"] is None
    assert TRANSFER_CODE in [p.strip() for p in body["review_note"].split(";")]
    assert (await client.get(f"{BASE}/transactions")).json() == []


async def test_I7_normal_expense_and_income_still_processed(client: AsyncClient):
    a, _ = await _two_accounts(client)
    e = await client.post(f"{BASE}/ingestion/notifications", json={
        "source": "kb_bank", "external_key": "N-exp", "merchant": "식당",
        "amount": 10_000, "account_id": a})
    i = await client.post(f"{BASE}/ingestion/notifications", json={
        "source": "kb_bank", "external_key": "N-inc", "merchant": "회사",
        "amount": 20_000, "is_income": True, "account_id": a})
    assert e.json()["status"] == i.json()["status"] == "processed"
    txs = (await client.get(f"{BASE}/transactions")).json()
    by_kind = {t["kind"]: t for t in txs}
    assert by_kind["expense"]["ledger_entries"][0]["signed_amount"] == -10_000
    assert by_kind["income"]["ledger_entries"][0]["signed_amount"] == 20_000


async def test_I9_cancel_and_missing_account_notes_unchanged(client: AsyncClient):
    a, _ = await _two_accounts(client)
    c = await client.post(f"{BASE}/ingestion/notifications", json={
        "source": "kb_bank", "external_key": "N-c", "amount": 1000,
        "is_cancel": True, "account_id": a})
    m = await client.post(f"{BASE}/ingestion/notifications", json={
        "source": "kb_bank", "external_key": "N-m", "amount": 1000})
    assert c.json()["status"] == m.json()["status"] == "review"
    assert TRANSFER_CODE not in (c.json()["review_note"] or "")
    assert "cancellation" in c.json()["review_note"]
    assert "account_id missing" in m.json()["review_note"]
