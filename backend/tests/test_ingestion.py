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
        "amount": 10_000, "approved_at": "2026-12-12T09:00:00+09:00", "account_id": a})
    i = await client.post(f"{BASE}/ingestion/notifications", json={
        "source": "kb_bank", "external_key": "N-inc", "merchant": "회사",
        "amount": 20_000, "approved_at": "2026-12-12T09:00:00+09:00", "is_income": True, "account_id": a})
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


# ── M1-2: 내부이체 검토 확정 및 기존 거래 연결 (합성 데이터) ───────────────

async def _event(client, key, acc, **kw):
    r = await client.post(f"{BASE}/ingestion/notifications", json=_transfer_payload(key, acc, **kw))
    assert r.status_code == 200
    return r.json()


def _confirm_body(a, b, **kw):
    body = {"from_account_id": a, "to_account_id": b, "amount": 50_000,
            "occurred_on": "2026-12-12", "mode": "create"}
    body.update(kw)
    return body


async def _confirm(client, event_id, body):
    return await client.post(f"{BASE}/ingestion/notifications/{event_id}/confirm-transfer", json=body)


async def _bal(client):
    return {x["id"]: x["balance"] for x in (await client.get(f"{BASE}/accounts")).json()}


async def _txs(client):
    return (await client.get(f"{BASE}/transactions")).json()


async def _state(client, event_id):
    evs = (await client.get(f"{BASE}/ingestion/notifications")).json()
    return next(e for e in evs if e["id"] == event_id)


async def _manual_transfer(client, a, b, amount=50_000, day="2026-12-12"):
    r = await client.post(f"{BASE}/transfers", json={
        "from_account_id": a, "to_account_id": b, "amount": amount, "occurred_on": day})
    assert r.status_code == 201
    return r.json()


async def test_T1_candidate_waits_with_total_unchanged(client: AsyncClient):
    a, b = await _two_accounts(client)
    ev = await _event(client, "M2-1", a)
    assert ev["status"] == "review" and ev["created_transaction_id"] is None
    assert await _txs(client) == []
    bal = await _bal(client)
    assert (bal[a], bal[b], sum(bal.values())) == (100_000, 20_000, 120_000)


async def test_T2_T3_confirm_creates_one_transfer_and_links_event(client: AsyncClient):
    a, b = await _two_accounts(client)
    ev = await _event(client, "M2-2", a)
    r = await _confirm(client, ev["id"], _confirm_body(a, b))
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "processed"
    txs = await _txs(client)
    assert len(txs) == 1
    tx = txs[0]
    assert tx["kind"] == "internal_transfer" and tx["status"] == "normal"
    assert tx["amount"] == 50_000 and tx["occurred_on"] == "2026-12-12"
    entries = {e["account_id"]: e["signed_amount"] for e in tx["ledger_entries"]}
    assert len(tx["ledger_entries"]) == 2
    assert entries == {a: -50_000, b: 50_000}
    assert body["created_transaction_id"] == tx["id"]
    bal = await _bal(client)
    assert (bal[a], bal[b], sum(bal.values())) == (50_000, 70_000, 120_000)
    assert all(t["kind"] not in ("income", "expense") for t in txs)
    # T3: 재조회
    assert (await client.get(f"{BASE}/ingestion/notifications?status=review")).json() == []
    again = await _state(client, ev["id"])
    assert again["status"] == "processed" and again["created_transaction_id"] == tx["id"]
    # 원래 알림 내용은 덮어쓰지 않는다
    assert again["amount"] == 50_000 and again["merchant"] == "합성B"


async def test_T2_user_confirmed_amount_is_used_without_overwriting_event(client: AsyncClient):
    a, b = await _two_accounts(client)
    ev = await _event(client, "M2-2b", a, amount=None)
    r = await _confirm(client, ev["id"], _confirm_body(a, b, amount=30_000))
    assert r.status_code == 200
    assert (await _txs(client))[0]["amount"] == 30_000
    assert (await _state(client, ev["id"]))["amount"] is None


async def test_T4_repeat_confirm_adds_nothing(client: AsyncClient):
    a, b = await _two_accounts(client)
    ev = await _event(client, "M2-4", a)
    first = await _confirm(client, ev["id"], _confirm_body(a, b))
    tx_id = first.json()["created_transaction_id"]
    bal = await _bal(client)
    for body in (_confirm_body(a, b), _confirm_body(a, b, allow_duplicate=True)):
        r = await _confirm(client, ev["id"], body)
        assert r.status_code == 409
        assert "이미" in r.json()["detail"]
    assert len(await _txs(client)) == 1
    assert await _bal(client) == bal
    assert (await _state(client, ev["id"]))["created_transaction_id"] == tx_id


async def test_T5_two_sided_alerts_link_to_one_transaction(client: AsyncClient):
    a, b = await _two_accounts(client)
    out = await _event(client, "M2-5a", a)
    inc = await _event(client, "M2-5b", b, is_income=True, merchant="합성A")
    # 사전 자동 짝짓기 없음
    assert out["status"] == inc["status"] == "review" and await _txs(client) == []
    r1 = await _confirm(client, out["id"], _confirm_body(a, b))
    tx_id = r1.json()["created_transaction_id"]
    # 두 번째 알림은 새로 만들려 하면 기존 이체가 제시된다
    r2 = await _confirm(client, inc["id"], _confirm_body(a, b))
    assert r2.status_code == 409
    detail = r2.json()["detail"]
    assert detail["code"] == "existing_transfer"
    assert [c["id"] for c in detail["candidates"]] == [tx_id]
    c = detail["candidates"][0]
    assert (c["from_account_id"], c["to_account_id"], c["amount"], c["occurred_on"]) == (a, b, 50_000, "2026-12-12")
    assert (await _state(client, inc["id"]))["status"] == "review"
    r3 = await _confirm(client, inc["id"], _confirm_body(a, b, mode="link", existing_transaction_id=tx_id))
    assert r3.status_code == 200 and r3.json()["created_transaction_id"] == tx_id
    assert (await _state(client, out["id"]))["created_transaction_id"] == tx_id
    txs = await _txs(client)
    assert len(txs) == 1 and len(txs[0]["ledger_entries"]) == 2
    bal = await _bal(client)
    assert (bal[a], bal[b]) == (50_000, 70_000)


async def test_T6_link_to_manual_transfer_changes_nothing_else(client: AsyncClient):
    a, b = await _two_accounts(client)
    manual = await _manual_transfer(client, a, b)
    bal = await _bal(client)
    ev = await _event(client, "M2-6", a)
    r = await _confirm(client, ev["id"], _confirm_body(a, b, mode="link", existing_transaction_id=manual["id"]))
    assert r.status_code == 200
    assert r.json()["status"] == "processed" and r.json()["created_transaction_id"] == manual["id"]
    txs = await _txs(client)
    assert len(txs) == 1 and len(txs[0]["ledger_entries"]) == 2
    assert await _bal(client) == bal
    assert (await client.get(f"{BASE}/ingestion/notifications?status=review")).json() == []


async def test_T7_existing_transfer_blocks_silent_duplicate_until_reconfirmed(client: AsyncClient):
    a, b = await _two_accounts(client)
    manual = await _manual_transfer(client, a, b)
    ev = await _event(client, "M2-7", a)
    bal = await _bal(client)
    r = await _confirm(client, ev["id"], _confirm_body(a, b))
    assert r.status_code == 409
    assert r.json()["detail"]["candidates"][0]["id"] == manual["id"]
    assert len(await _txs(client)) == 1 and await _bal(client) == bal
    assert (await _state(client, ev["id"]))["status"] == "review"
    # 실제 별개 이체임을 재확인하면 생성
    r2 = await _confirm(client, ev["id"], _confirm_body(a, b, allow_duplicate=True))
    assert r2.status_code == 200
    assert r2.json()["created_transaction_id"] != manual["id"]
    assert len(await _txs(client)) == 2
    bal2 = await _bal(client)
    assert (bal2[a], bal2[b]) == (0, 120_000)


async def test_T7_other_amount_date_or_direction_is_not_a_duplicate(client: AsyncClient):
    a, b = await _two_accounts(client)
    await _manual_transfer(client, b, a, amount=50_000)           # 반대 방향
    await _manual_transfer(client, a, b, amount=40_000)           # 다른 금액
    await _manual_transfer(client, a, b, day="2026-12-11")         # 다른 날짜
    ev = await _event(client, "M2-7b", a)
    r = await _confirm(client, ev["id"], _confirm_body(a, b))
    assert r.status_code == 200
    assert len(await _txs(client)) == 4


@pytest.mark.parametrize("case", [
    "same", "missing_from", "missing_to", "inactive_to", "zero", "negative", "no_date", "bad_date", "no_amount",
])
async def test_T8_invalid_input_rejected_and_state_kept(client: AsyncClient, case):
    a, b = await _two_accounts(client)
    ev = await _event(client, "M2-8-" + case, a)
    body = _confirm_body(a, b)
    if case == "same":
        body["to_account_id"] = a
    elif case == "missing_from":
        body["from_account_id"] = 9999
    elif case == "missing_to":
        body["to_account_id"] = 9999
    elif case == "inactive_to":
        assert (await client.patch(f"{BASE}/accounts/{b}", json={"active": False})).status_code == 200
    elif case == "zero":
        body["amount"] = 0
    elif case == "negative":
        body["amount"] = -5
    elif case == "no_date":
        del body["occurred_on"]
    elif case == "bad_date":
        body["occurred_on"] = "2026-13-40"
    elif case == "no_amount":
        del body["amount"]
    bal = await _bal(client)
    r = await _confirm(client, ev["id"], body)
    assert r.status_code in (400, 422)
    assert await _txs(client) == []
    assert await _bal(client) == bal
    s = await _state(client, ev["id"])
    assert s["status"] == "review" and s["created_transaction_id"] is None


async def test_T8_inactive_from_account_rejected(client: AsyncClient):
    a, b = await _two_accounts(client)
    ev = await _event(client, "M2-8-if", a)
    await client.patch(f"{BASE}/accounts/{a}", json={"active": False})
    r = await _confirm(client, ev["id"], _confirm_body(a, b))
    assert r.status_code == 422 and await _txs(client) == []


async def test_T9_non_candidates_cannot_be_confirmed(client: AsyncClient):
    a, b = await _two_accounts(client)
    # 일반 지출(처리 완료)
    exp = (await client.post(f"{BASE}/ingestion/notifications", json={
        "source": "kb_bank", "external_key": "M2-9-exp", "merchant": "식당", "amount": 10_000, "approved_at": "2026-12-12T09:00:00+09:00", "account_id": a})).json()
    assert exp["status"] == "processed"
    # 계좌 미확인 일반 검토 항목
    gen = (await client.post(f"{BASE}/ingestion/notifications", json={
        "source": "kb_bank", "external_key": "M2-9-gen", "amount": 1000})).json()
    # 취소 표시가 있는 이체 후보
    can = await _event(client, "M2-9-can", a, is_cancel=True)
    # 무시된 후보
    ign = await _event(client, "M2-9-ign", a)
    assert (await client.patch(f"{BASE}/ingestion/notifications/{ign['id']}/ignore")).status_code == 200
    txs_before, bal = await _txs(client), await _bal(client)
    expected = {exp["id"]: 409, gen["id"]: 422, can["id"]: 422, ign["id"]: 409}
    for eid, code in expected.items():
        r = await _confirm(client, eid, _confirm_body(a, b))
        assert r.status_code == code, (eid, r.text)
    assert (await _confirm(client, 99999, _confirm_body(a, b))).status_code == 404
    assert await _txs(client) == txs_before and await _bal(client) == bal
    assert (await _state(client, ign["id"]))["status"] == "failed"
    assert (await _state(client, can["id"]))["status"] == "review"
    assert (await _state(client, exp["id"]))["status"] == "processed"


async def test_T9_ignore_does_not_overwrite_confirmed_transfer(client: AsyncClient):
    a, b = await _two_accounts(client)
    ev = await _event(client, "M2-9-ig2", a)
    tx_id = (await _confirm(client, ev["id"], _confirm_body(a, b))).json()["created_transaction_id"]
    r = await client.patch(f"{BASE}/ingestion/notifications/{ev['id']}/ignore")
    assert r.status_code == 409
    s = await _state(client, ev["id"])
    assert s["status"] == "processed" and s["created_transaction_id"] == tx_id
    # 일반 검토 항목 무시는 그대로 동작
    gen = (await client.post(f"{BASE}/ingestion/notifications", json={
        "source": "kb_bank", "external_key": "M2-9-g", "amount": 1000})).json()
    assert (await client.patch(f"{BASE}/ingestion/notifications/{gen['id']}/ignore")).json()["status"] == "failed"


async def test_T10_link_rejects_wrong_transactions(client: AsyncClient):
    a, b = await _two_accounts(client)
    exp = (await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 50_000, "occurred_on": "2026-12-12", "account_id": a})).json()
    good = await _manual_transfer(client, a, b)
    reverse = (await client.post(f"{BASE}/transactions/{good['id']}/reverse",
                                 json={"occurred_on": "2026-12-12"})).json()
    opposite = await _manual_transfer(client, b, a)
    other_amt = await _manual_transfer(client, a, b, amount=40_000)
    other_day = await _manual_transfer(client, a, b, day="2026-12-13")
    ev = await _event(client, "M2-10", a)
    count, bal = len(await _txs(client)), await _bal(client)
    for tid in (exp["id"], good["id"], reverse["id"], opposite["id"], other_amt["id"], other_day["id"], 99999):
        r = await _confirm(client, ev["id"], _confirm_body(a, b, mode="link", existing_transaction_id=tid))
        assert r.status_code in (404, 422), (tid, r.text)
    # 연결 모드는 거래 번호가 필요
    r = await _confirm(client, ev["id"], _confirm_body(a, b, mode="link"))
    assert r.status_code == 422
    assert len(await _txs(client)) == count and await _bal(client) == bal
    s = await _state(client, ev["id"])
    assert s["status"] == "review" and s["created_transaction_id"] is None


async def test_T10_create_mode_rejects_existing_transaction_id(client: AsyncClient):
    a, b = await _two_accounts(client)
    ev = await _event(client, "M2-10b", a)
    r = await _confirm(client, ev["id"], _confirm_body(a, b, existing_transaction_id=1))
    assert r.status_code == 422 and await _txs(client) == []


async def test_T11_failed_save_leaves_no_partial_transfer(client: AsyncClient, monkeypatch):
    from sqlalchemy.ext.asyncio import AsyncSession
    a, b = await _two_accounts(client)
    ev = await _event(client, "M2-11", a)
    bal = await _bal(client)
    real_commit = AsyncSession.commit

    async def boom(self):
        raise RuntimeError("synthetic save failure")

    monkeypatch.setattr(AsyncSession, "commit", boom)
    with pytest.raises(RuntimeError):
        await _confirm(client, ev["id"], _confirm_body(a, b))
    monkeypatch.setattr(AsyncSession, "commit", real_commit)
    assert await _txs(client) == []
    assert await _bal(client) == bal
    s = await _state(client, ev["id"])
    assert s["status"] == "review" and s["created_transaction_id"] is None
    # 이후 정상 확정 가능
    assert (await _confirm(client, ev["id"], _confirm_body(a, b))).status_code == 200


async def test_T13_normal_flow_and_lookalike_unchanged(client: AsyncClient):
    a, b = await _two_accounts(client)
    exp = await client.post(f"{BASE}/ingestion/notifications", json={
        "source": "kb_bank", "external_key": "M2-13e", "amount": 7_000, "approved_at": "2026-12-12T09:00:00+09:00", "account_id": a})
    inc = await client.post(f"{BASE}/ingestion/notifications", json={
        "source": "kb_bank", "external_key": "M2-13i", "amount": 9_000, "approved_at": "2026-12-12T09:00:00+09:00", "is_income": True, "account_id": b})
    noacc = await client.post(f"{BASE}/ingestion/notifications", json={
        "source": "kb_bank", "external_key": "M2-13n", "amount": 9_000})
    assert exp.json()["status"] == inc.json()["status"] == "processed"
    assert noacc.json()["status"] == "review"
    kinds = sorted(t["kind"] for t in await _txs(client))
    assert kinds == ["expense", "income"]
    bal = await _bal(client)
    assert (bal[a], bal[b]) == (93_000, 29_000)


async def test_T14_manual_transfer_and_reingest_dedup_kept(client: AsyncClient):
    a, b = await _two_accounts(client)
    manual = await _manual_transfer(client, a, b)
    assert sorted(e["signed_amount"] for e in manual["ledger_entries"]) == [-50_000, 50_000]
    ev = await _event(client, "M2-14", a)
    await _confirm(client, ev["id"], _confirm_body(a, b, mode="link", existing_transaction_id=manual["id"]))
    again = await _event(client, "M2-14", a)
    assert again["id"] == ev["id"] and again["status"] == "processed"
    assert len(await _txs(client)) == 1


# ── 2단계: 알림 검토 수동 등록(confirm-manual) 및 날짜 없는 알림 (합성 데이터) ──────────────

async def _review_event(client, key, acc, **kw):
    p = {"source": "kakao", "external_key": key, "merchant": "합성편의점", "amount": 3_200,
         "approved_at": "2026-12-12T09:00:00+09:00", "is_cancel": False}
    p.update(kw)
    r = await client.post(f"{BASE}/ingestion/notifications", json=p)
    assert r.status_code == 200
    return r.json()


def _manual_body(acc, **kw):
    body = {"kind": "expense", "occurred_on": "2026-12-12", "account_id": acc, "amount": 3_200}
    body.update(kw)
    return body


async def _manual(client, event_id, body):
    return await client.post(f"{BASE}/ingestion/notifications/{event_id}/confirm-manual", json=body)


async def test_M2_manual_confirm_expense_closes_event_with_one_transaction(client: AsyncClient):
    acc = await _acc(client)
    ev = await _review_event(client, "MAN-1", None)
    assert ev["status"] == "review"
    before = (await _bal(client))[acc]
    r = await _manual(client, ev["id"], _manual_body(acc))
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "processed"
    txs = await _txs(client)
    assert len(txs) == 1 and txs[0]["kind"] == "expense" and txs[0]["merchant"] == "합성편의점"
    assert txs[0]["occurred_on"] == "2026-12-12"
    assert r.json()["created_transaction_id"] == txs[0]["id"]
    assert (await _bal(client))[acc] == before - 3_200
    assert (await client.get(f"{BASE}/ingestion/notifications?status=review")).json() == []


async def test_M2_manual_confirm_income_is_not_forced_to_expense(client: AsyncClient):
    acc = await _acc(client)
    ev = await _review_event(client, "MAN-2", None, amount=None)
    before = (await _bal(client))[acc]
    r = await _manual(client, ev["id"], _manual_body(acc, kind="income", amount=70_000))
    assert r.status_code == 200, r.text
    tx = (await _txs(client))[0]
    assert tx["kind"] == "income" and tx["amount"] == 70_000
    assert (await _bal(client))[acc] == before + 70_000


async def test_M2_manual_confirm_repeat_creates_nothing_more(client: AsyncClient):
    acc = await _acc(client)
    ev = await _review_event(client, "MAN-3", None)
    assert (await _manual(client, ev["id"], _manual_body(acc))).status_code == 200
    bal = await _bal(client)
    r2 = await _manual(client, ev["id"], _manual_body(acc))
    assert r2.status_code == 409
    assert len(await _txs(client)) == 1 and await _bal(client) == bal


async def test_M2_manual_confirm_sends_category_and_validates_it(client: AsyncClient):
    acc = await _acc(client)
    cat = (await client.post(f"{BASE}/categories", json={"name": "간식", "kind": "expense"})).json()["id"]
    ev = await _review_event(client, "MAN-4", None)
    bad = await _manual(client, ev["id"], _manual_body(acc, category_id=99_999))
    assert bad.status_code == 422 and await _txs(client) == []
    ok = await _manual(client, ev["id"], _manual_body(acc, category_id=cat))
    assert ok.status_code == 200
    assert (await _txs(client))[0]["category_id"] == cat


@pytest.mark.parametrize("bad", [
    {"kind": "internal_transfer"}, {"kind": "card_payment"}, {"amount": 0},
    {"account_id": 99_999}, {"occurred_on": None},
])
async def test_M2_manual_confirm_rejects_invalid_input(client: AsyncClient, bad):
    acc = await _acc(client)
    ev = await _review_event(client, "MAN-5", None)
    body = _manual_body(acc)
    body.update(bad)
    r = await _manual(client, ev["id"], body)
    assert r.status_code in (400, 422)
    assert await _txs(client) == []
    assert (await _state(client, ev["id"]))["status"] == "review"


async def test_M2_manual_confirm_refuses_transfer_candidate_and_cancel(client: AsyncClient):
    a, b = await _two_accounts(client)
    cand = await _event(client, "MAN-6", a)
    r = await _manual(client, cand["id"], _manual_body(a))
    assert r.status_code == 422
    cancel = await _review_event(client, "MAN-7", a, is_cancel=True)
    assert cancel["status"] == "review"
    r2 = await _manual(client, cancel["id"], _manual_body(a))
    assert r2.status_code == 422
    assert "환불" in r2.json()["detail"] or "원거래" in r2.json()["detail"]
    assert await _txs(client) == []
    assert (await _state(client, cancel["id"]))["status"] == "review"


async def test_M2_manual_confirm_unknown_event_404(client: AsyncClient):
    acc = await _acc(client)
    assert (await _manual(client, 424242, _manual_body(acc))).status_code == 404


async def test_M2_failed_save_leaves_event_and_ledger_untouched(client: AsyncClient, monkeypatch):
    from sqlalchemy.ext.asyncio import AsyncSession
    acc = await _acc(client)
    ev = await _review_event(client, "MAN-8", None)
    bal = await _bal(client)
    real_commit = AsyncSession.commit

    async def boom(self):
        raise RuntimeError("synthetic save failure")

    monkeypatch.setattr(AsyncSession, "commit", boom)
    with pytest.raises(RuntimeError):
        await _manual(client, ev["id"], _manual_body(acc))
    monkeypatch.setattr(AsyncSession, "commit", real_commit)
    assert await _txs(client) == [] and await _bal(client) == bal
    assert (await _state(client, ev["id"]))["status"] == "review"
    assert (await _manual(client, ev["id"], _manual_body(acc))).status_code == 200


async def test_M2_notification_without_date_waits_for_review_not_today(client: AsyncClient):
    acc = await _acc(client)
    r = await client.post(f"{BASE}/ingestion/notifications", json={
        "source": "kakao", "external_key": "NODATE-1", "merchant": "날짜없음", "amount": 4_000,
        "is_cancel": False, "account_id": acc})
    assert r.status_code == 200
    assert r.json()["status"] == "review" and r.json()["created_transaction_id"] is None
    assert "approved_at missing" in r.json()["review_note"]
    assert await _txs(client) == []
    # 사용자가 일자를 입력해 확정한다
    done = await _manual(client, r.json()["id"], _manual_body(acc, occurred_on="2026-12-05", amount=4_000))
    assert done.status_code == 200
    assert (await _txs(client))[0]["occurred_on"] == "2026-12-05"


# ── 검수 수정: 처리 완료된 수동확정 알림은 무시로 덮어쓰지 않고, 예산 충돌은 409로 알린다 ───────

async def test_ignore_cannot_overwrite_a_manually_confirmed_event(client: AsyncClient):
    acc = await _acc(client)
    ev = await _review_event(client, "IGN-1", None)
    r = await _manual(client, ev["id"], _manual_body(acc))
    assert r.status_code == 200, r.text
    tx_id = r.json()["created_transaction_id"]
    ig = await client.patch(f"{BASE}/ingestion/notifications/{ev['id']}/ignore")
    assert ig.status_code == 409, ig.text
    now = await _state(client, ev["id"])
    assert now["status"] == "processed" and now["created_transaction_id"] == tx_id
    assert any(t["id"] == tx_id for t in await _txs(client))


async def test_ignore_still_works_for_a_review_event(client: AsyncClient):
    await _acc(client)
    ev = await _review_event(client, "IGN-2", None)
    ig = await client.patch(f"{BASE}/ingestion/notifications/{ev['id']}/ignore")
    assert ig.status_code == 200 and ig.json()["status"] == "failed"


async def test_confirm_manual_budget_conflict_is_a_409_and_leaves_event_in_review(client: AsyncClient, monkeypatch):
    from app.services import ingestion_service, transaction_service
    from app.services.budget_service import BudgetConflict
    acc = await _acc(client)
    ev = await _review_event(client, "BC-1", None)

    async def boom(*a, **k):
        raise BudgetConflict("같은 분류의 배정이 중복되어 있습니다")
    monkeypatch.setattr(transaction_service, "create_transaction", boom)
    r = await _manual(client, ev["id"], _manual_body(acc))
    assert r.status_code == 409 and "검토 대기" in r.text
    monkeypatch.undo()
    assert (await _state(client, ev["id"]))["status"] == "review"
    assert len(await _txs(client)) == 0
